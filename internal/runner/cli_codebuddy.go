package runner

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

const maxCodeBuddyStorageFileBytes = 2 << 20

var (
	codeBuddyHelpModelsRe  = regexp.MustCompile(`(?s)--model\b[^\n]*?Currently supported:\s*\(([^)]+)\)`)
	codeBuddyHelpEffortsRe = regexp.MustCompile(`(?s)--effort\b[^\n]*?Reasoning effort level\s*\(([^)]+)\)`)
)

type codebuddyCLIAdapter struct{}

func (codebuddyCLIAdapter) Name() string                     { return "codebuddy" }
func (codebuddyCLIAdapter) SupportsRemoteControlProbe() bool { return false }
func (codebuddyCLIAdapter) NewParser() cliOutputParser       { return &codebuddyOutputParser{} }

func (codebuddyCLIAdapter) BuildCommand(run api.RunRecord, agentCfg config.AgentConfig) (cliCommandSpec, error) {
	bin := resolveCLIBinary("codebuddy", agentCfg)
	args := make([]string, 0, len(agentCfg.Args)+16)
	args = append(args, agentCfg.Args...)

	model, effort := resolveCLIModelAndEffort("codebuddy", run, agentCfg)
	nativeSession := resolveRunNativeSession(run)

	args = append(args, "-p", "--output-format", "stream-json")
	if !run.Sandbox && !hasCodeBuddyPermissionOverride(agentCfg.Args) {
		args = append(args, "--dangerously-skip-permissions")
	}
	if model != "" {
		args = append(args, "--model", model)
	}
	if effort != "" && effort != "auto" && effort != "off" && !hasCodeBuddyEffortOverride(agentCfg.Args) {
		args = append(args, "--effort", effort)
	}
	if nativeSession != "" {
		args = append(args, "--resume", nativeSession)
	}

	// Pass prompt via stdin pipe (EOF after write) to avoid ARG_MAX truncation and ps exposure.
	return cliCommandSpec{
		Bin:         bin,
		Args:        args,
		StdinPrompt: run.Prompt,
	}, nil
}

func (codebuddyCLIAdapter) ProbeCatalog(ctx context.Context, bin string, env []string, cfg config.AgentConfig) ([]api.ModelCapability, string, string, bool) {
	models, defModel, defEffort, ok := LoadCodeBuddyModels(cfg)
	if ok {
		return models, defModel, defEffort, true
	}
	out, err := RunCommandOutputBounded(ctx, probeTimeoutFromContext(ctx), env, bin, "--help")
	if err != nil {
		return models, defModel, defEffort, false
	}
	parsed := ParseCodeBuddyHelpModels(string(out))
	return parsed, defModel, defEffort, len(parsed) > 0
}

func hasCodeBuddyPermissionOverride(args []string) bool {
	for _, raw := range args {
		arg := strings.TrimSpace(raw)
		if arg == "-y" ||
			arg == "--dangerously-skip-permissions" ||
			arg == "--permission-mode" ||
			strings.HasPrefix(arg, "--permission-mode=") {
			return true
		}
	}
	return false
}

func hasCodeBuddyEffortOverride(args []string) bool {
	for _, raw := range args {
		arg := strings.TrimSpace(raw)
		if arg == "--effort" || strings.HasPrefix(arg, "--effort=") {
			return true
		}
	}
	return false
}

type codebuddyOutputParser struct {
	sawInit bool
}

type codeBuddyContentBlock struct {
	Type      string                 `json:"type"`
	ID        string                 `json:"id"`
	Name      string                 `json:"name"`
	Input     map[string]interface{} `json:"input"`
	Text      string                 `json:"text"`
	Content   json.RawMessage        `json:"content"`
	ToolUseID string                 `json:"tool_use_id"`
	IsError   bool                   `json:"is_error"`
}

type codeBuddyMessage struct {
	Role    string                  `json:"role"`
	Model   string                  `json:"model"`
	Content []codeBuddyContentBlock `json:"content"`
}

type codeBuddyStreamEnvelope struct {
	Type             string                 `json:"type"`
	Subtype          string                 `json:"subtype"`
	Status           string                 `json:"status"`
	SessionID        string                 `json:"session_id"`
	CWD              string                 `json:"cwd"`
	Model            string                 `json:"model"`
	ResolvedModel    string                 `json:"resolved_model"`
	ResolvedEffort   string                 `json:"resolved_effort"`
	RemoteControlURL string                 `json:"remote_control_url"`
	Result           string                 `json:"result"`
	Summary          string                 `json:"summary"`
	IsError          bool                   `json:"is_error"`
	Error            interface{}            `json:"error"`
	Errors           []string               `json:"errors"`
	MessageText      string                 `json:"-"`
	RawMessage       json.RawMessage        `json:"message"`
	Usage            map[string]interface{} `json:"usage"`
}

func (p *codebuddyOutputParser) ParseLine(trimmed string, state *cliOutputState) ([]cliEvent, *cliStateUpdate, bool) {
	if !strings.HasPrefix(trimmed, "{") {
		if state.FinalOutput.Len() > 0 {
			state.FinalOutput.WriteByte('\n')
		}
		state.FinalOutput.WriteString(trimmed)
		return nil, nil, false
	}

	var env codeBuddyStreamEnvelope
	if err := json.Unmarshal([]byte(trimmed), &env); err != nil {
		if state.FinalOutput.Len() > 0 {
			state.FinalOutput.WriteByte('\n')
		}
		state.FinalOutput.WriteString(trimmed)
		return nil, nil, false
	}

	var msg codeBuddyMessage
	hasMsgObj := false
	if len(env.RawMessage) > 0 && string(env.RawMessage) != "null" {
		if json.Unmarshal(env.RawMessage, &msg) == nil {
			hasMsgObj = true
		} else {
			var strMsg string
			if json.Unmarshal(env.RawMessage, &strMsg) == nil {
				env.MessageText = strMsg
			}
		}
	}

	if env.Type != "" || env.Status != "" || env.SessionID != "" || env.Result != "" || env.Error != nil || len(env.Errors) > 0 {
		state.SawStructured = true
	}
	if sid := strings.TrimSpace(env.SessionID); sid != "" {
		state.NativeSessionID = sid
	}
	msgModel := ""
	if hasMsgObj {
		msgModel = msg.Model
	}
	if rm := firstNonEmptyStr(env.ResolvedModel, env.Model, msgModel); rm != "" {
		state.ResolvedModel = rm
	}
	if re := strings.TrimSpace(env.ResolvedEffort); re != "" {
		state.ResolvedEffort = re
	}
	if rcu := strings.TrimSpace(env.RemoteControlURL); rcu != "" {
		state.RemoteControlURL = rcu
	}
	if sum := strings.TrimSpace(env.Summary); sum != "" {
		state.Summary = sum
	}
	if errMsg := firstNonEmptyStr(joinNonEmptyStrings(env.Errors), extractErrorMessage(env.Error)); errMsg != "" {
		state.ErrorMessage = errMsg
	}

	if strings.EqualFold(env.Status, "NEEDS_HUMAN_APPROVAL") {
		state.NeedsApproval = true
	} else if strings.EqualFold(env.Status, "ERROR") {
		state.HasError = true
	}

	var events []cliEvent
	var stateUpdate *cliStateUpdate

	switch env.Type {
	case "system":
		if env.Subtype == "init" && !p.sawInit {
			p.sawInit = true
			payload := map[string]interface{}{"stage": "session"}
			if state.NativeSessionID != "" {
				payload["session_id"] = state.NativeSessionID
			}
			if strings.TrimSpace(env.CWD) != "" {
				payload["cwd"] = env.CWD
			}
			if state.ResolvedModel != "" {
				payload["resolved_model"] = state.ResolvedModel
			}
			events = append(events, cliEvent{Kind: "status", Payload: payload})
		}

	case "assistant":
		if hasMsgObj {
			var textParts []string
			for _, block := range msg.Content {
				switch block.Type {
				case "tool_use":
					events = append(events, cliEvent{
						Kind:    "tool_use",
						Payload: buildCompactToolUsePayload(block.Name, block.ID, block.Input),
					})
				case "text":
					if block.Text != "" {
						textParts = append(textParts, block.Text)
					}
				}
			}
			if len(textParts) > 0 {
				state.StreamedText.Reset()
				state.StreamedText.WriteString(strings.Join(textParts, ""))
			}
		}

	case "user":
		if hasMsgObj {
			for _, block := range msg.Content {
				if block.Type == "tool_result" && block.IsError {
					errText := extractCodeBuddyContentText(block.Content)
					if errText == "" {
						errText = "tool execution failed"
					}
					events = append(events, cliEvent{
						Kind:    "stderr_warn",
						Payload: map[string]interface{}{"line": truncateStr(errText, 512)},
					})
				}
			}
		}

	case "result":
		if strings.TrimSpace(env.Result) != "" {
			state.FinalOutput.Reset()
			state.FinalOutput.WriteString(env.Result)
		}
		if env.IsError || strings.HasPrefix(strings.ToLower(strings.TrimSpace(env.Subtype)), "error") {
			state.HasError = true
			if msg := firstNonEmptyStr(joinNonEmptyStrings(env.Errors), env.Result, extractErrorMessage(env.Error), env.MessageText); msg != "" {
				state.ErrorMessage = msg
			}
		}
		if u := compactUsageMap(env.Usage); u != nil {
			turnPayload := map[string]interface{}{"usage": u}
			if state.ResolvedModel != "" {
				turnPayload["resolved_model"] = state.ResolvedModel
			}
			events = append(events, cliEvent{Kind: "turn_end", Payload: turnPayload})
		}
		endPayload := map[string]interface{}{"stage": "agent_end"}
		if state.ResolvedModel != "" {
			endPayload["resolved_model"] = state.ResolvedModel
		}
		events = append(events, cliEvent{Kind: "status", Payload: endPayload})

	case "approval_needed", "resumed":
		appEvents, appUpdate := handleCLIApprovalLifecycle(env.Type, state)
		events = append(events, appEvents...)
		stateUpdate = appUpdate

	case "error":
		state.HasError = true
		errMsg := firstNonEmptyStr(joinNonEmptyStrings(env.Errors), extractErrorMessage(env.Error), env.MessageText)
		if errMsg != "" {
			state.ErrorMessage = errMsg
			events = append(events, cliEvent{
				Kind:    "stderr_warn",
				Payload: map[string]interface{}{"line": truncateStr(errMsg, 512)},
			})
		}
	}

	return events, stateUpdate, false
}

func extractCodeBuddyContentText(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return strings.TrimSpace(s)
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &parts) == nil {
		var sb strings.Builder
		for _, p := range parts {
			if p.Text != "" {
				if sb.Len() > 0 {
					sb.WriteByte('\n')
				}
				sb.WriteString(p.Text)
			}
		}
		return strings.TrimSpace(sb.String())
	}
	return ""
}

func joinNonEmptyStrings(items []string) string {
	out := make([]string, 0, len(items))
	for _, s := range items {
		if t := strings.TrimSpace(s); t != "" {
			out = append(out, t)
		}
	}
	return strings.Join(out, "\n")
}

type codeBuddyStorageAgent struct {
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Models      []string `json:"models"`
}

type codeBuddyStorageReasoning struct {
	Effort           string   `json:"effort"`
	DefaultEffort    string   `json:"defaultEffort"`
	SupportedEfforts []string `json:"supportedEfforts"`
}

type codeBuddyStorageModel struct {
	ID               string                     `json:"id"`
	Name             string                     `json:"name"`
	IsDefault        bool                       `json:"isDefault"`
	SupportsToolCall *bool                      `json:"supportsToolCall"`
	Reasoning        *codeBuddyStorageReasoning `json:"reasoning"`
}

type codeBuddyStorageData struct {
	Agents []codeBuddyStorageAgent `json:"agents"`
	Models []codeBuddyStorageModel `json:"models"`
}

type codeBuddyStorageEntry struct {
	Data codeBuddyStorageData `json:"data"`
	TS   float64              `json:"ts"`
}

// LoadCodeBuddyModels reads whitelisted model settings and local_storage catalog from ~/.codebuddy without exposing secrets.
func LoadCodeBuddyModels(cfg config.AgentConfig) ([]api.ModelCapability, string, string, bool) {
	cbDir := strings.TrimSpace(os.Getenv("CODEBUDDY_CONFIG_DIR"))
	if cbDir == "" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return []api.ModelCapability{}, "", "", false
		}
		cbDir = filepath.Join(home, ".codebuddy")
	} else {
		cbDir = config.ExpandPath(cbDir)
	}

	var defModel, defEffort string
	if rawSettings, err := os.ReadFile(filepath.Join(cbDir, "settings.json")); err == nil {
		var settings struct {
			Model           string `json:"model"`
			Effort          string `json:"effort"`
			EffortLevel     string `json:"effortLevel"`
			ReasoningEffort string `json:"reasoningEffort"`
		}
		if json.Unmarshal(rawSettings, &settings) == nil {
			defModel = strings.TrimSpace(settings.Model)
			defEffort = SanitizeCapabilityEffort(firstNonEmptyStr(settings.Effort, settings.EffortLevel, settings.ReasoningEffort))
		}
	}

	bestData, found := loadLatestCodeBuddyStorageData(filepath.Join(cbDir, "local_storage"))
	if !found {
		return []api.ModelCapability{}, TruncateUTF16Units(defModel, MaxCapabilityDefaultModelLen), defEffort, false
	}

	metaByID := make(map[string]codeBuddyStorageModel, len(bestData.Models))
	for _, m := range bestData.Models {
		id := strings.TrimSpace(m.ID)
		if id == "" {
			continue
		}
		if _, exists := metaByID[id]; !exists {
			metaByID[id] = m
		}
	}

	cliModelIDs := selectCodeBuddyCLIModels(bestData.Agents)
	if len(cliModelIDs) == 0 {
		for _, m := range bestData.Models {
			id := strings.TrimSpace(m.ID)
			if id == "" || id == "default" {
				continue
			}
			if m.SupportsToolCall != nil && !*m.SupportsToolCall {
				continue
			}
			cliModelIDs = append(cliModelIDs, id)
		}
	}

	out := make([]api.ModelCapability, 0, len(cliModelIDs))
	var catalogDefaultModel string
	for _, rawID := range cliModelIDs {
		id := strings.TrimSpace(rawID)
		if id == "" || id == "default" {
			continue
		}
		meta, hasMeta := metaByID[id]
		label := id
		efforts := []string{}
		modelDefEffort := ""

		if hasMeta {
			if n := strings.TrimSpace(meta.Name); n != "" {
				label = n
			}
			if meta.IsDefault && catalogDefaultModel == "" {
				catalogDefaultModel = id
			}
			if meta.Reasoning != nil {
				for _, rawEff := range meta.Reasoning.SupportedEfforts {
					eff := SanitizeCapabilityEffort(rawEff)
					if eff != "" && !sliceContains(efforts, eff) {
						efforts = append(efforts, eff)
					}
				}
				if len(efforts) > 0 {
					candDef := SanitizeCapabilityEffort(meta.Reasoning.DefaultEffort)
					if candDef != "" && sliceContains(efforts, candDef) {
						modelDefEffort = candDef
					} else {
						modelDefEffort = pickPreferredEffort(efforts, "high", "medium")
					}
				}
			}
		}

		out = append(out, api.ModelCapability{
			ID:            id,
			Label:         label,
			Efforts:       efforts,
			DefaultEffort: modelDefEffort,
		})
	}

	if defModel == "" {
		defModel = catalogDefaultModel
	}
	out = SanitizeModelCapabilities(out)
	ApplyActiveModelDefaultEffort(out, defModel, defEffort)
	if len(out) == 0 && len(cfg.Models) == 0 {
		return []api.ModelCapability{}, TruncateUTF16Units(defModel, MaxCapabilityDefaultModelLen), defEffort, false
	}
	return out, TruncateUTF16Units(defModel, MaxCapabilityDefaultModelLen), defEffort, len(out) > 0
}

func loadLatestCodeBuddyStorageData(dir string) (codeBuddyStorageData, bool) {
	paths, err := filepath.Glob(filepath.Join(dir, "*.info"))
	if err != nil || len(paths) == 0 {
		return codeBuddyStorageData{}, false
	}
	sort.Strings(paths)

	var best codeBuddyStorageData
	var bestTS float64
	var bestMod time.Time
	hasBest := false

	for _, p := range paths {
		info, err := os.Stat(p)
		if err != nil || info.IsDir() || info.Size() <= 0 || info.Size() > maxCodeBuddyStorageFileBytes {
			continue
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var entries []codeBuddyStorageEntry
		if json.Unmarshal(raw, &entries) != nil {
			var single codeBuddyStorageEntry
			if json.Unmarshal(raw, &single) != nil {
				continue
			}
			entries = []codeBuddyStorageEntry{single}
		}
		for _, entry := range entries {
			if len(entry.Data.Models) == 0 {
				continue
			}
			if !hasBest || entry.TS > bestTS || (entry.TS == bestTS && info.ModTime().After(bestMod)) {
				best = entry.Data
				bestTS = entry.TS
				bestMod = info.ModTime()
				hasBest = true
			}
		}
	}
	return best, hasBest
}

func selectCodeBuddyCLIModels(agents []codeBuddyStorageAgent) []string {
	for _, a := range agents {
		if len(a.Models) == 0 {
			continue
		}
		if strings.EqualFold(strings.TrimSpace(a.Name), "cli") ||
			strings.Contains(strings.ToLower(a.Description), "cli") {
			return append([]string(nil), a.Models...)
		}
	}
	for _, a := range agents {
		if len(a.Models) > 0 {
			return append([]string(nil), a.Models...)
		}
	}
	return nil
}

// ParseCodeBuddyHelpModels extracts supported models and reasoning effort levels from `codebuddy --help`.
func ParseCodeBuddyHelpModels(raw string) []api.ModelCapability {
	mMatch := codeBuddyHelpModelsRe.FindStringSubmatch(raw)
	if len(mMatch) < 2 {
		return []api.ModelCapability{}
	}

	var parsedEfforts []string
	if eMatch := codeBuddyHelpEffortsRe.FindStringSubmatch(raw); len(eMatch) >= 2 {
		for _, item := range strings.Split(eMatch[1], ",") {
			if eff := SanitizeCapabilityEffort(item); eff != "" && !sliceContains(parsedEfforts, eff) {
				parsedEfforts = append(parsedEfforts, eff)
			}
		}
	}

	parts := strings.Split(mMatch[1], ",")
	out := make([]api.ModelCapability, 0, len(parts))
	for _, part := range parts {
		id := strings.TrimSpace(part)
		if id == "" {
			continue
		}
		efforts := parsedEfforts
		defEffort := ""
		if len(efforts) > 0 {
			defEffort = pickPreferredEffort(efforts, "high", "medium")
		} else {
			efforts, defEffort = DefaultEffortsForAgentModel("codebuddy", id)
		}
		out = append(out, api.ModelCapability{
			ID:            id,
			Label:         id,
			Efforts:       efforts,
			DefaultEffort: defEffort,
		})
	}
	return SanitizeModelCapabilities(out)
}
