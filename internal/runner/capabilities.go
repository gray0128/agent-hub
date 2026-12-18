package runner

import (
	"os/exec"
	"sort"
	"strings"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

const (
	MaxCapabilityModels          = 500
	MaxCapabilityDefaultModelLen = 128
	MaxCapabilityModelIDLen      = 128
	MaxCapabilityModelLabelLen   = 160
)

func IsAllowedCapabilityEffort(effort string) bool {
	switch effort {
	case "off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "auto":
		return true
	default:
		return false
	}
}

func SanitizeCapabilityEffort(raw string) string {
	norm := strings.ToLower(strings.TrimSpace(raw))
	if IsAllowedCapabilityEffort(norm) {
		return norm
	}
	return ""
}

func SanitizeCatalogStatus(raw string) string {
	switch strings.TrimSpace(raw) {
	case "pending", "ready", "fallback":
		return strings.TrimSpace(raw)
	default:
		return "fallback"
	}
}

func SanitizeAgentProtocol(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case config.AgentProtocolACP:
		return config.AgentProtocolACP
	case config.AgentProtocolCLI:
		return config.AgentProtocolCLI
	default:
		return ""
	}
}

// TruncateUTF16Units bounds s to at most maxUnits UTF-16 code units (matching Worker JS string.length)
// while preserving valid UTF-8 rune boundaries.
func TruncateUTF16Units(s string, maxUnits int) string {
	if maxUnits <= 0 || s == "" {
		return ""
	}
	units := 0
	for idx, r := range s {
		need := 1
		if r > 0xFFFF {
			need = 2
		}
		if units+need > maxUnits {
			return s[:idx]
		}
		units += need
	}
	return s
}

func SanitizeModelCapabilities(models []api.ModelCapability) []api.ModelCapability {
	if len(models) == 0 {
		return []api.ModelCapability{}
	}
	capLen := len(models)
	if capLen > MaxCapabilityModels {
		capLen = MaxCapabilityModels
	}
	out := make([]api.ModelCapability, 0, capLen)
	seen := make(map[string]struct{}, capLen)
	for _, m := range models {
		if len(out) >= MaxCapabilityModels {
			break
		}
		id := TruncateUTF16Units(strings.TrimSpace(m.ID), MaxCapabilityModelIDLen)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}

		label := TruncateUTF16Units(strings.TrimSpace(m.Label), MaxCapabilityModelLabelLen)
		if label == "" {
			label = TruncateUTF16Units(id, MaxCapabilityModelLabelLen)
		}

		efforts := []string{}
		for _, rawEff := range m.Efforts {
			eff := SanitizeCapabilityEffort(rawEff)
			if eff != "" && !sliceContains(efforts, eff) {
				efforts = append(efforts, eff)
			}
		}

		defEffort := strings.TrimSpace(m.DefaultEffort)
		if defEffort != "" {
			defEffort = SanitizeCapabilityEffort(defEffort)
			if defEffort == "" && len(efforts) > 0 {
				defEffort = pickPreferredEffort(efforts, "high", "medium")
			}
		}

		out = append(out, api.ModelCapability{
			ID:            id,
			Label:         label,
			Efforts:       efforts,
			DefaultEffort: defEffort,
		})
	}
	return out
}

func SanitizeAgentCapability(cap api.AgentCapability) api.AgentCapability {
	cap.Protocol = SanitizeAgentProtocol(cap.Protocol)
	cap.DefaultModel = TruncateUTF16Units(strings.TrimSpace(cap.DefaultModel), MaxCapabilityDefaultModelLen)
	cap.DefaultEffort = SanitizeCapabilityEffort(cap.DefaultEffort)
	cap.CatalogStatus = SanitizeCatalogStatus(cap.CatalogStatus)
	cap.Models = SanitizeModelCapabilities(cap.Models)
	return cap
}

func LookupAgentAvailable(name string, cfg config.AgentConfig) bool {
	cmd := strings.TrimSpace(cfg.Command)
	if cmd == "" {
		cmd = name
	}
	_, err := exec.LookPath(config.ExpandPath(cmd))
	return err == nil
}

func ResolveConfiguredDefaults(agent string, cfg config.AgentConfig) (string, string) {
	rawDefault := cfg.DefaultModel
	if agent == "agy" && strings.TrimSpace(rawDefault) == "" {
		rawDefault = config.DefaultAgyModel
	}
	model, effort := SplitModelAndEffort(rawDefault, "")
	if model == "" {
		return "", effort
	}
	if agent == "agy" {
		return normalizeAgyDefaultModel(model, effort)
	}
	return model, effort
}

func normalizeAgyDefaultModel(model, effort string) (string, string) {
	if strings.Contains(strings.ToLower(model), "orchestrator") {
		return model, ""
	}
	if stem, suf, hasSuffix := SplitAgyEffortSuffix(model); hasSuffix {
		if effort == "" {
			effort = suf
		}
		return stem, effort
	}
	expanded, _ := ExpandAgyModel(model, effort)
	if stem, suf, hasSuffix := SplitAgyEffortSuffix(expanded); hasSuffix {
		if effort == "" {
			effort = suf
		}
		return stem, effort
	}
	return model, effort
}

func MergeConfiguredModels(agent string, base []api.ModelCapability, cfg config.AgentConfig) []api.ModelCapability {
	out := ensureNonNilEffortsSlice(base)
	seen := make(map[string]struct{}, len(out))
	for _, m := range out {
		seen[m.ID] = struct{}{}
	}
	for _, raw := range cfg.Models {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		if _, exists := seen[id]; exists {
			continue
		}
		seen[id] = struct{}{}
		efforts, defEffort := DefaultEffortsForAgentModel(agent, id)
		out = append(out, api.ModelCapability{
			ID:            id,
			Label:         id,
			Efforts:       efforts,
			DefaultEffort: defEffort,
		})
	}
	return SanitizeModelCapabilities(out)
}

func FallbackModelsForAgent(agent, defaultModel string) []api.ModelCapability {
	candidates := []string{}
	if trimmed := strings.TrimSpace(defaultModel); trimmed != "" {
		model, _ := SplitModelAndEffort(trimmed, "")
		if agent == "agy" && model != "" {
			model, _ = normalizeAgyDefaultModel(model, "")
		}
		if model != "" {
			candidates = append(candidates, model)
		}
	}
	switch agent {
	case "agy":
		for _, id := range []string{
			"gemini-4-hydrogen",
			"gemini-4-carbon",
			"gemini-4-argon",
			"gemini-4-neon",
			"gemini-3.8-flash",
			"claude-opus-5-5",
			"claude-sonnet-5-5",
			"gemini-pro-orchestrator-neon",
			"gemini-pro-orchestrator",
		} {
			if !sliceContains(candidates, id) {
				candidates = append(candidates, id)
			}
		}
	case "claude":
		for _, id := range []string{"sonnet", "opus", "haiku"} {
			if !sliceContains(candidates, id) {
				candidates = append(candidates, id)
			}
		}
	}
	out := make([]api.ModelCapability, 0, len(candidates))
	for _, id := range candidates {
		efforts, defEffort := DefaultEffortsForAgentModel(agent, id)
		out = append(out, api.ModelCapability{
			ID:            id,
			Label:         id,
			Efforts:       efforts,
			DefaultEffort: defEffort,
		})
	}
	return SanitizeModelCapabilities(out)
}

func DefaultEffortsForAgentModel(agent, modelID string) ([]string, string) {
	switch agent {
	case "agy":
		lowerID := strings.ToLower(modelID)
		if strings.Contains(lowerID, "orchestrator") {
			return []string{}, ""
		}
		if strings.Contains(lowerID, "hydrogen") || strings.Contains(lowerID, "neon") {
			return []string{"low", "medium", "high", "xhigh"}, "high"
		}
		return []string{"low", "medium", "high"}, "high"
	case "pi":
		return []string{"off", "minimal", "low", "medium", "high", "xhigh", "max"}, "medium"
	case "omp":
		return []string{"off", "minimal", "low", "medium", "high", "xhigh"}, "high"
	case "codex":
		return []string{"low", "medium", "high", "xhigh"}, "medium"
	case "claude":
		return []string{"low", "medium", "high", "max"}, "high"
	case "codebuddy":
		return []string{"minimal", "low", "medium", "high", "xhigh", "max"}, "high"
	default:
		return []string{}, ""
	}
}

func ensureNonNilEffortsSlice(in []api.ModelCapability) []api.ModelCapability {
	out := make([]api.ModelCapability, len(in))
	for i, m := range in {
		efforts := []string{}
		if len(m.Efforts) > 0 {
			efforts = append([]string(nil), m.Efforts...)
		}
		m.Efforts = efforts
		out[i] = m
	}
	return out
}

func effortCanonicalRank(effort string) int {
	switch effort {
	case "off":
		return 0
	case "minimal":
		return 1
	case "low":
		return 2
	case "medium":
		return 3
	case "high":
		return 4
	case "xhigh":
		return 5
	case "max":
		return 6
	case "ultra":
		return 7
	case "auto":
		return 8
	default:
		return 99
	}
}

func sortCapabilityEfforts(efforts []string) {
	if len(efforts) <= 1 {
		return
	}
	sort.SliceStable(efforts, func(i, j int) bool {
		ri, rj := effortCanonicalRank(efforts[i]), effortCanonicalRank(efforts[j])
		if ri != rj {
			return ri < rj
		}
		return efforts[i] < efforts[j]
	})
}

// ApplyActiveModelDefaultEffort aligns the active default model's per-model DefaultEffort
// with an explicitly resolved agent-level default effort when that effort is supported.
func ApplyActiveModelDefaultEffort(models []api.ModelCapability, defModel, defEffort string) {
	targetModel := strings.TrimSpace(defModel)
	targetEffort := SanitizeCapabilityEffort(defEffort)
	if targetModel == "" || targetEffort == "" {
		return
	}
	for i := range models {
		if models[i].ID == targetModel && sliceContains(models[i].Efforts, targetEffort) {
			models[i].DefaultEffort = targetEffort
			return
		}
	}
}

func pickPreferredEffort(efforts []string, preferred ...string) string {
	for _, p := range preferred {
		if sliceContains(efforts, p) {
			return p
		}
	}
	if len(efforts) > 0 {
		return efforts[0]
	}
	return ""
}

func sliceContains(slice []string, target string) bool {
	for _, item := range slice {
		if item == target {
			return true
		}
	}
	return false
}
