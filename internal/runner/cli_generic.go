package runner

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

type genericCLIAdapter struct {
	name string
}

func (a genericCLIAdapter) Name() string                     { return a.name }
func (a genericCLIAdapter) SupportsRemoteControlProbe() bool { return false }
func (a genericCLIAdapter) NewParser() cliOutputParser       { return &genericCLIParser{} }

func (a genericCLIAdapter) BuildCommand(run api.RunRecord, agentCfg config.AgentConfig) (cliCommandSpec, error) {
	bin := resolveCLIBinary(a.name, agentCfg)
	args := make([]string, 0, len(agentCfg.Args))
	args = append(args, agentCfg.Args...)

	// Deliver prompt on stdin so custom CLI agents never risk ARG_MAX truncation or ps exposure.
	return cliCommandSpec{
		Bin:         bin,
		Args:        args,
		StdinPrompt: run.Prompt,
	}, nil
}

func (a genericCLIAdapter) ProbeCatalog(_ context.Context, _ string, _ []string, cfg config.AgentConfig) ([]api.ModelCapability, string, string, bool, error) {
	defModel, defEffort := ResolveConfiguredDefaults(a.name, cfg)
	return nil, defModel, defEffort, len(cfg.Models) > 0 || defModel != "", nil
}

type genericCLIParser struct{}

type genericCLIEnvelope struct {
	Type          string                 `json:"type"`
	SessionID     string                 `json:"session_id"`
	ResolvedModel    string                 `json:"resolved_model"`
	Model            string                 `json:"model"`
	RemoteControlURL string                 `json:"remote_control_url"`
	Summary          string                 `json:"summary"`
	Response      string                 `json:"response"`
	Result        string                 `json:"result"`
	Text          string                 `json:"text"`
	Output        string                 `json:"output"`
	Error         interface{}            `json:"error"`
	Message       string                 `json:"message"`
	IsError       bool                   `json:"is_error"`
	Tool          string                 `json:"tool"`
	ToolCallID    string                 `json:"tool_call_id"`
	Args          map[string]interface{} `json:"args"`
}

func (p *genericCLIParser) ParseLine(trimmed string, state *cliOutputState) ([]cliEvent, *cliStateUpdate, bool) {
	if !strings.HasPrefix(trimmed, "{") {
		if state.FinalOutput.Len() > 0 {
			state.FinalOutput.WriteByte('\n')
		}
		state.FinalOutput.WriteString(trimmed)
		return nil, nil, false
	}

	var env genericCLIEnvelope
	if err := json.Unmarshal([]byte(trimmed), &env); err != nil {
		if state.FinalOutput.Len() > 0 {
			state.FinalOutput.WriteByte('\n')
		}
		state.FinalOutput.WriteString(trimmed)
		return nil, nil, false
	}

	// Only treat JSON objects as structured protocol frames when they carry recognized envelope keys.
	if env.Type == "" && env.SessionID == "" && env.Response == "" && env.Result == "" && env.Text == "" && env.Output == "" && env.Error == nil {
		if state.FinalOutput.Len() > 0 {
			state.FinalOutput.WriteByte('\n')
		}
		state.FinalOutput.WriteString(trimmed)
		return nil, nil, false
	}

	state.SawStructured = true
	if sid := strings.TrimSpace(env.SessionID); sid != "" {
		state.NativeSessionID = sid
	}
	if rm := firstNonEmptyStr(env.ResolvedModel, env.Model); rm != "" {
		state.ResolvedModel = rm
	}
	if rcu := strings.TrimSpace(env.RemoteControlURL); rcu != "" {
		state.RemoteControlURL = rcu
	}
	if sum := strings.TrimSpace(env.Summary); sum != "" {
		state.Summary = sum
	}
	if text := firstNonEmptyStr(env.Response, env.Result, env.Text, env.Output); text != "" && (env.Type == "" || env.Type == "result" || env.Type == "agent_end") {
		state.FinalOutput.Reset()
		state.FinalOutput.WriteString(text)
	}

	var events []cliEvent
	var stateUpdate *cliStateUpdate
	switch env.Type {
	case "status":
		var rawObj map[string]interface{}
		if json.Unmarshal([]byte(trimmed), &rawObj) == nil {
			events = append(events, cliEvent{Kind: "status", Payload: rawObj})
		}
	case "tool_use":
		events = append(events, cliEvent{Kind: "tool_use", Payload: buildCompactToolUsePayload(env.Tool, env.ToolCallID, env.Args)})
	case "turn_end":
		payload := map[string]interface{}{}
		if state.ResolvedModel != "" {
			payload["resolved_model"] = state.ResolvedModel
		}
		events = append(events, cliEvent{Kind: "turn_end", Payload: payload})
	case "approval_needed", "resumed":
		appEvents, appUpdate := handleCLIApprovalLifecycle(env.Type, state)
		events = append(events, appEvents...)
		stateUpdate = appUpdate
	case "result", "agent_end":
		if env.IsError {
			state.HasError = true
			state.ErrorMessage = firstNonEmptyStr(extractErrorMessage(env.Error), env.Message, env.Result)
		}
		events = append(events, cliEvent{Kind: "status", Payload: map[string]interface{}{"stage": "agent_end"}})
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
