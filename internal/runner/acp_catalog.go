package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

const maxCodeBuddySettingsBytes = 2 << 20

var (
	agyLabelTierRe         = regexp.MustCompile(`(?i)\s*\((low|medium|high|xhigh|max)\)\s*$`)
	codeBuddyHelpModelsRe  = regexp.MustCompile(`(?s)--model\b[^\n]*?Currently supported:\s*\(([^)]+)\)`)
	codeBuddyHelpEffortsRe = regexp.MustCompile(`(?s)--effort\b[^\n]*?Reasoning effort level\s*\(([^)]+)\)`)
)

func knownACPCatalogKind(agentName, bin string) string {
	switch strings.ToLower(strings.TrimSpace(agentName)) {
	case "agy", "codebuddy", "opencode", "omp":
		return strings.ToLower(strings.TrimSpace(agentName))
	}
	base := strings.ToLower(filepath.Base(config.ExpandPath(strings.TrimSpace(bin))))
	base = strings.TrimSuffix(base, ".exe")
	base = strings.TrimSuffix(base, ".cmd")
	base = strings.TrimSuffix(base, ".bat")
	switch base {
	case "agy", "codebuddy", "opencode", "omp":
		return base
	default:
		return ""
	}
}

func probeNonPersistentACPCatalog(
	ctx context.Context,
	kind, bin string,
	env []string,
) ([]api.ModelCapability, string, string, error) {
	if err := ctx.Err(); err != nil {
		return nil, "", "", err
	}
	timeout := probeTimeoutFromContext(ctx)
	switch kind {
	case "agy":
		out, err := RunCommandOutputBounded(ctx, timeout, env, bin, "models")
		if err != nil {
			return nil, "", "", fmt.Errorf("agy models failed: %w", err)
		}
		parsed := parseAgyModelsOutput(string(out))
		if len(parsed) == 0 {
			return nil, "", "", errors.New("agy models returned no models")
		}
		return parsed, "", "", nil

	case "codebuddy":
		out, err := RunCommandOutputBounded(ctx, timeout, env, bin, "--help")
		if err != nil {
			return nil, "", "", fmt.Errorf("codebuddy --help failed: %w", err)
		}
		parsed := parseCodeBuddyHelpCatalog(string(out))
		defModel, defEffort := loadCodeBuddySettingsDefaults(env)
		return parsed, defModel, defEffort, nil

	case "opencode":
		out, err := RunCommandOutputBounded(ctx, timeout, env, bin, "models")
		if err != nil {
			return nil, "", "", fmt.Errorf("opencode models failed: %w", err)
		}
		return parseOpenCodeModelsOutput(string(out)), "", "", nil

	case "omp":
		out, err := RunCommandOutputBounded(ctx, timeout, env, bin, "models", "--json")
		if err != nil {
			return nil, "", "", fmt.Errorf("omp models --json failed: %w", err)
		}
		return parseOmpModelsJSON(out), "", "", nil

	default:
		return nil, "", "", nil
	}
}

func parseAgyModelsOutput(raw string) []api.ModelCapability {
	lines := strings.Split(raw, "\n")
	order := []string{}
	grouped := make(map[string]*api.ModelCapability)

	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(strings.ToLower(trimmed), "fetching ") {
			continue
		}

		var rawID, rawLabel string
		if strings.Contains(trimmed, "\t") {
			parts := strings.SplitN(trimmed, "\t", 2)
			rawID = strings.TrimSpace(parts[0])
			if len(parts) > 1 {
				rawLabel = strings.TrimSpace(parts[1])
			}
		} else {
			fields := strings.Fields(trimmed)
			if len(fields) == 0 {
				continue
			}
			rawID = fields[0]
			if len(fields) > 1 {
				rawLabel = strings.Join(fields[1:], " ")
			}
		}
		if rawID == "" || strings.ContainsAny(rawID, " \t") {
			continue
		}

		stem, effort, hasSuffix := SplitAgyEffortSuffix(rawID)
		if !hasSuffix {
			if _, exists := grouped[rawID]; !exists {
				label := strings.TrimSpace(rawLabel)
				if label == "" {
					label = rawID
				}
				order = append(order, rawID)
				grouped[rawID] = &api.ModelCapability{
					ID:      rawID,
					Label:   label,
					Efforts: []string{},
				}
			}
			continue
		}

		entry, exists := grouped[stem]
		if !exists {
			label := cleanAgyGroupLabel(rawLabel, stem)
			order = append(order, stem)
			entry = &api.ModelCapability{
				ID:      stem,
				Label:   label,
				Efforts: []string{},
			}
			grouped[stem] = entry
		}
		if !sliceContains(entry.Efforts, effort) {
			entry.Efforts = append(entry.Efforts, effort)
		}
	}

	out := make([]api.ModelCapability, 0, len(order))
	for _, id := range order {
		entry := grouped[id]
		if len(entry.Efforts) > 0 {
			sortCapabilityEfforts(entry.Efforts)
			entry.DefaultEffort = pickPreferredEffort(entry.Efforts, "high", "medium")
		}
		out = append(out, *entry)
	}
	return SanitizeModelCapabilities(out)
}

func cleanAgyGroupLabel(rawLabel, fallbackStem string) string {
	cleaned := strings.TrimSpace(agyLabelTierRe.ReplaceAllString(rawLabel, ""))
	if cleaned == "" {
		return fallbackStem
	}
	return cleaned
}

func parseCodeBuddyHelpCatalog(raw string) []api.ModelCapability {
	modelMatch := codeBuddyHelpModelsRe.FindStringSubmatch(raw)
	if len(modelMatch) < 2 {
		return []api.ModelCapability{}
	}

	efforts := []string{}
	if effMatch := codeBuddyHelpEffortsRe.FindStringSubmatch(raw); len(effMatch) >= 2 {
		for _, tok := range strings.Split(effMatch[1], ",") {
			if eff := SanitizeCapabilityEffort(tok); eff != "" && !sliceContains(efforts, eff) {
				efforts = append(efforts, eff)
			}
		}
	}
	if len(efforts) == 0 {
		efforts, _ = DefaultEffortsForAgentModel("codebuddy", "")
	}
	sortCapabilityEfforts(efforts)
	defEffort := pickPreferredEffort(efforts, "high", "medium")

	rawModels := strings.Split(modelMatch[1], ",")
	out := make([]api.ModelCapability, 0, len(rawModels))
	for _, tok := range rawModels {
		id := strings.TrimSpace(tok)
		if id == "" || strings.ContainsAny(id, " \t\r\n") {
			continue
		}
		out = append(out, api.ModelCapability{
			ID:            id,
			Label:         id,
			Efforts:       append([]string(nil), efforts...),
			DefaultEffort: defEffort,
		})
	}
	return SanitizeModelCapabilities(out)
}

func loadCodeBuddySettingsDefaults(env []string) (string, string) {
	cbDir := lookupEnvValue(env, "CODEBUDDY_CONFIG_DIR")
	if cbDir == "" {
		home := firstNonEmptyStr(lookupEnvValue(env, "HOME"), lookupEnvValue(env, "USERPROFILE"))
		if home == "" {
			home, _ = os.UserHomeDir()
		}
		if strings.TrimSpace(home) == "" {
			return "", ""
		}
		cbDir = filepath.Join(home, ".codebuddy")
	} else {
		cbDir = config.ExpandPath(cbDir)
	}

	f, err := os.Open(filepath.Join(cbDir, "settings.json"))
	if err != nil {
		return "", ""
	}
	defer f.Close()

	raw, err := io.ReadAll(io.LimitReader(f, maxCodeBuddySettingsBytes+1))
	if err != nil || len(raw) == 0 || len(raw) > maxCodeBuddySettingsBytes {
		return "", ""
	}
	var settings struct {
		Model           string `json:"model"`
		Effort          string `json:"effort"`
		EffortLevel     string `json:"effortLevel"`
		ReasoningEffort string `json:"reasoningEffort"`
	}
	if json.Unmarshal(raw, &settings) != nil {
		return "", ""
	}
	defModel := TruncateUTF16Units(strings.TrimSpace(settings.Model), MaxCapabilityDefaultModelLen)
	defEffort := SanitizeCapabilityEffort(firstNonEmptyStr(settings.Effort, settings.EffortLevel, settings.ReasoningEffort))
	return defModel, defEffort
}

func lookupEnvValue(env []string, key string) string {
	for i := len(env) - 1; i >= 0; i-- {
		kv := env[i]
		idx := strings.IndexByte(kv, '=')
		if idx <= 0 {
			continue
		}
		if strings.EqualFold(kv[:idx], key) {
			return strings.TrimSpace(kv[idx+1:])
		}
	}
	return ""
}

func parseOpenCodeModelsOutput(raw string) []api.ModelCapability {
	lines := strings.Split(raw, "\n")
	out := make([]api.ModelCapability, 0, len(lines))
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.ContainsAny(trimmed, " \t\x1b") {
			continue
		}
		out = append(out, api.ModelCapability{
			ID:      trimmed,
			Label:   trimmed,
			Efforts: []string{},
		})
	}
	return SanitizeModelCapabilities(out)
}

func parseOmpModelsJSON(raw []byte) []api.ModelCapability {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return []api.ModelCapability{}
	}
	if idx := strings.IndexAny(trimmed, "{["); idx > 0 {
		trimmed = trimmed[idx:]
	}

	type ompModelItem struct {
		Provider  string   `json:"provider"`
		ID        string   `json:"id"`
		Selector  string   `json:"selector"`
		Name      string   `json:"name"`
		Reasoning bool     `json:"reasoning"`
		Thinking  []string `json:"thinking"`
	}

	var items []ompModelItem
	var wrapper struct {
		Models []ompModelItem `json:"models"`
	}
	if json.Unmarshal([]byte(trimmed), &wrapper) == nil && wrapper.Models != nil {
		items = wrapper.Models
	} else {
		var bare []ompModelItem
		if json.Unmarshal([]byte(trimmed), &bare) != nil {
			return []api.ModelCapability{}
		}
		items = bare
	}

	out := make([]api.ModelCapability, 0, len(items))
	for _, item := range items {
		id := strings.TrimSpace(item.Selector)
		if id == "" {
			prov := strings.TrimSpace(item.Provider)
			rawID := strings.TrimSpace(item.ID)
			if prov != "" && rawID != "" && !strings.Contains(rawID, "/") {
				id = prov + "/" + rawID
			} else {
				id = rawID
			}
		}
		if id == "" {
			continue
		}
		label := strings.TrimSpace(item.Name)
		if label == "" {
			label = id
		}
		efforts := []string{}
		for _, rawEff := range item.Thinking {
			if eff := SanitizeCapabilityEffort(rawEff); eff != "" && !sliceContains(efforts, eff) {
				efforts = append(efforts, eff)
			}
		}
		if len(efforts) == 0 && item.Reasoning {
			efforts, _ = DefaultEffortsForAgentModel("omp", id)
		}
		sortCapabilityEfforts(efforts)
		defEffort := ""
		if len(efforts) > 0 {
			defEffort = pickPreferredEffort(efforts, "high", "medium")
		}
		out = append(out, api.ModelCapability{
			ID:            id,
			Label:         label,
			Efforts:       efforts,
			DefaultEffort: defEffort,
		})
	}
	return SanitizeModelCapabilities(out)
}
