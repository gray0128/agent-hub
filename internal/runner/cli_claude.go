package runner

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

var claudeModelEnvWhitelist = []string{
	"ANTHROPIC_MODEL",
	"ANTHROPIC_REASONING_MODEL",
	"ANTHROPIC_DEFAULT_OPUS_MODEL",
	"ANTHROPIC_DEFAULT_SONNET_MODEL",
	"ANTHROPIC_DEFAULT_HAIKU_MODEL",
}

type claudeCLIAdapter struct{}

func (claudeCLIAdapter) Name() string                     { return "claude" }
func (claudeCLIAdapter) SupportsRemoteControlProbe() bool { return false }
func (claudeCLIAdapter) NewParser() cliOutputParser       { return &claudeOutputParser{} }

func (claudeCLIAdapter) BuildCommand(run api.RunRecord, agentCfg config.AgentConfig) (cliCommandSpec, error) {
	bin := resolveCLIBinary("claude", agentCfg)
	args := make([]string, 0, len(agentCfg.Args)+16)
	args = append(args, agentCfg.Args...)

	model, effort := resolveCLIModelAndEffort("claude", run, agentCfg)
	nativeSession := resolveRunNativeSession(run)

	args = append(args, "-p", "--output-format", "json")
	if !run.Sandbox {
		args = append(args, "--dangerously-skip-permissions")
	}
	if model != "" {
		args = append(args, "--model", model)
	}
	if effort != "" && effort != "auto" && effort != "off" && !hasClaudeEffortOverride(agentCfg.Args) {
		args = append(args, "--effort", effort)
	}
	if nativeSession != "" {
		args = append(args, "--session-id", nativeSession)
	}

	// Pass prompt via stdin pipe (EOF after write) to avoid ARG_MAX truncation and ps leakage.
	return cliCommandSpec{
		Bin:         bin,
		Args:        args,
		StdinPrompt: run.Prompt,
	}, nil
}

func (claudeCLIAdapter) ProbeCatalog(_ context.Context, _ string, _ []string, cfg config.AgentConfig) ([]api.ModelCapability, string, string, bool) {
	return LoadClaudeModelsWithEffort(cfg)
}

type claudeOutputParser struct{}

type claudeResultEnvelope struct {
	Type             string      `json:"type"`
	Subtype          string      `json:"subtype"`
	Status           string      `json:"status"`
	SessionID        string      `json:"session_id"`
	Result           string      `json:"result"`
	Summary          string      `json:"summary"`
	Model            string      `json:"model"`
	ResolvedModel    string      `json:"resolved_model"`
	ResolvedEffort   string      `json:"resolved_effort"`
	RemoteControlURL string      `json:"remote_control_url"`
	IsError          bool        `json:"is_error"`
	Error            interface{} `json:"error"`
	Message          string      `json:"message"`
}

func (p *claudeOutputParser) ParseLine(trimmed string, state *cliOutputState) ([]cliEvent, *cliStateUpdate, bool) {
	if !strings.HasPrefix(trimmed, "{") {
		if state.FinalOutput.Len() > 0 {
			state.FinalOutput.WriteByte('\n')
		}
		state.FinalOutput.WriteString(trimmed)
		return nil, nil, false
	}

	var env claudeResultEnvelope
	if err := json.Unmarshal([]byte(trimmed), &env); err != nil {
		if state.FinalOutput.Len() > 0 {
			state.FinalOutput.WriteByte('\n')
		}
		state.FinalOutput.WriteString(trimmed)
		return nil, nil, false
	}

	if env.Type != "" || env.Status != "" || env.SessionID != "" || env.Result != "" || env.Error != nil {
		state.SawStructured = true
	}
	if sid := strings.TrimSpace(env.SessionID); sid != "" {
		state.NativeSessionID = sid
	}
	if rm := firstNonEmptyStr(env.ResolvedModel, env.Model); rm != "" {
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
	if errMsg := extractErrorMessage(env.Error); errMsg != "" {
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
	case "result", "":
		if strings.TrimSpace(env.Result) != "" {
			state.FinalOutput.Reset()
			state.FinalOutput.WriteString(env.Result)
		}
		if env.IsError {
			state.HasError = true
			if state.ErrorMessage == "" {
				state.ErrorMessage = firstNonEmptyStr(env.Result, extractErrorMessage(env.Error), env.Message)
			}
		}
		if env.Type == "result" {
			payload := map[string]interface{}{"stage": "agent_end"}
			if state.ResolvedModel != "" {
				payload["resolved_model"] = state.ResolvedModel
			}
			events = append(events, cliEvent{Kind: "status", Payload: payload})
		}

	case "status":
		var rawObj map[string]interface{}
		if json.Unmarshal([]byte(trimmed), &rawObj) == nil {
			events = append(events, cliEvent{Kind: "status", Payload: rawObj})
		}

	case "approval_needed", "resumed":
		appEvents, appUpdate := handleCLIApprovalLifecycle(env.Type, state)
		events = append(events, appEvents...)
		stateUpdate = appUpdate

	case "error":
		state.HasError = true
		errMsg := firstNonEmptyStr(extractErrorMessage(env.Error), env.Message)
		if errMsg != "" {
			state.ErrorMessage = errMsg
			events = append(events, cliEvent{Kind: "stderr_warn", Payload: map[string]interface{}{"line": truncateStr(errMsg, 512)}})
		}
	}

	return events, stateUpdate, false
}

func hasClaudeEffortOverride(args []string) bool {
	for _, raw := range args {
		arg := strings.TrimSpace(raw)
		if arg == "--effort" || strings.HasPrefix(arg, "--effort=") {
			return true
		}
	}
	return false
}

// LoadClaudeModels reads whitelisted model settings from ~/.claude/settings.json without exposing secrets.
func LoadClaudeModels(cfg config.AgentConfig) ([]api.ModelCapability, string, bool) {
	models, defModel, _, ok := LoadClaudeModelsWithEffort(cfg)
	return models, defModel, ok
}

// LoadClaudeModelsWithEffort reads whitelisted model and effort settings from ~/.claude/settings.json without exposing secrets.
func LoadClaudeModelsWithEffort(cfg config.AgentConfig) ([]api.ModelCapability, string, string, bool) {
	claudeDir := strings.TrimSpace(os.Getenv("CLAUDE_CONFIG_DIR"))
	if claudeDir == "" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return []api.ModelCapability{}, "", "", false
		}
		claudeDir = filepath.Join(home, ".claude")
	} else {
		claudeDir = config.ExpandPath(claudeDir)
	}

	raw, err := os.ReadFile(filepath.Join(claudeDir, "settings.json"))
	if err != nil {
		return []api.ModelCapability{}, "", "", false
	}

	var settings struct {
		Model       string            `json:"model"`
		EffortLevel string            `json:"effortLevel"`
		Env         map[string]string `json:"env"`
	}
	if err := json.Unmarshal(raw, &settings); err != nil {
		return []api.ModelCapability{}, "", "", false
	}

	seen := make(map[string]struct{})
	candidates := []string{}
	addModel := func(v string) {
		m := strings.TrimSpace(v)
		if m == "" {
			return
		}
		if _, dup := seen[m]; dup {
			return
		}
		seen[m] = struct{}{}
		candidates = append(candidates, m)
	}

	defaultModel := strings.TrimSpace(settings.Model)
	addModel(defaultModel)
	for _, key := range claudeModelEnvWhitelist {
		if val := strings.TrimSpace(settings.Env[key]); val != "" {
			if defaultModel == "" && key == "ANTHROPIC_MODEL" {
				defaultModel = val
			}
			addModel(val)
		}
	}
	if defaultModel == "" && len(candidates) > 0 {
		defaultModel = candidates[0]
	}

	claudeEfforts := []string{"low", "medium", "high", "max"}
	cfgEffort := SanitizeCapabilityEffort(firstNonEmptyStr(settings.Env["CLAUDE_CODE_EFFORT_LEVEL"], settings.EffortLevel))
	if !sliceContains(claudeEfforts, cfgEffort) {
		cfgEffort = ""
	}
	modelDefEffort := "high"
	if cfgEffort != "" {
		modelDefEffort = cfgEffort
	}

	out := make([]api.ModelCapability, 0, len(candidates))
	for _, id := range candidates {
		out = append(out, api.ModelCapability{
			ID:            id,
			Label:         id,
			Efforts:       append([]string(nil), claudeEfforts...),
			DefaultEffort: modelDefEffort,
		})
	}
	out = SanitizeModelCapabilities(out)
	if len(out) == 0 && len(cfg.Models) == 0 {
		return []api.ModelCapability{}, TruncateUTF16Units(defaultModel, MaxCapabilityDefaultModelLen), cfgEffort, false
	}
	return out, TruncateUTF16Units(defaultModel, MaxCapabilityDefaultModelLen), cfgEffort, len(out) > 0
}
