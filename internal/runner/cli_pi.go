package runner

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

type piCLIAdapter struct{}

func (piCLIAdapter) Name() string                     { return "pi" }
func (piCLIAdapter) SupportsRemoteControlProbe() bool { return false }
func (piCLIAdapter) NewParser() cliOutputParser       { return &piV3OutputParser{} }

func (piCLIAdapter) BuildCommand(run api.RunRecord, agentCfg config.AgentConfig) (cliCommandSpec, error) {
	bin := resolveCLIBinary("pi", agentCfg)
	args := make([]string, 0, len(agentCfg.Args)+16)
	args = append(args, agentCfg.Args...)

	model, effort := resolveCLIModelAndEffort("pi", run, agentCfg)
	nativeSession := resolveRunNativeSession(run)

	args = append(args, "--mode", "json", "-p")
	if !run.Sandbox {
		args = append(args, "--approve")
	}
	if model != "" {
		args = append(args, "--model", model)
	}
	if effort != "" && effort != "auto" {
		args = append(args, "--thinking", effort)
	}
	if nativeSession != "" {
		args = append(args, "--session", nativeSession)
	}

	// Pi reads piped stdin natively when stdin is non-TTY (--mode json -p).
	return cliCommandSpec{
		Bin:         bin,
		Args:        args,
		StdinPrompt: run.Prompt,
	}, nil
}

func (piCLIAdapter) ProbeCatalog(ctx context.Context, bin string, env []string, _ config.AgentConfig) ([]api.ModelCapability, string, string, bool, error) {
	out, err := RunCommandOutputBounded(ctx, probeTimeoutFromContext(ctx), env, bin, "--list-models")
	if err != nil {
		return nil, "", "", false, err
	}
	parsed := ParsePiListModelsOutput(string(out))
	if len(parsed) == 0 {
		return parsed, "", "", false, errors.New("pi --list-models returned no models")
	}
	settingsModel, settingsEffort, perModelEfforts := LoadPiSettingsDefaults()
	cfgModel := matchPiCatalogModel(parsed, settingsModel)
	cfgEffort := settingsEffort
	if cfgModel != "" && cfgEffort != "" {
		ApplyActiveModelDefaultEffort(parsed, cfgModel, cfgEffort)
	}
	for i := range parsed {
		if perEff, ok := perModelEfforts[parsed[i].ID]; ok && sliceContains(parsed[i].Efforts, perEff) {
			parsed[i].DefaultEffort = perEff
			if parsed[i].ID == cfgModel {
				cfgEffort = perEff
			}
		}
	}
	return parsed, cfgModel, cfgEffort, true, nil
}

func matchPiCatalogModel(models []api.ModelCapability, candidate string) string {
	trimmed := strings.TrimSpace(candidate)
	if trimmed == "" || len(models) == 0 {
		return ""
	}
	for _, m := range models {
		if m.ID == trimmed {
			return m.ID
		}
	}
	bare := trimmed
	if !strings.Contains(bare, "/") {
		suffix := "/" + bare
		var matched string
		count := 0
		for _, m := range models {
			if strings.HasSuffix(m.ID, suffix) {
				matched = m.ID
				count++
			}
		}
		if count == 1 {
			return matched
		}
	}
	return ""
}

// LoadPiSettingsDefaults reads whitelisted model and thinking defaults from ~/.pi/agent/settings.json without exposing secrets.
func LoadPiSettingsDefaults() (defaultModel, defaultEffort string, perModelEfforts map[string]string) {
	piDir := strings.TrimSpace(os.Getenv("PI_CODING_AGENT_DIR"))
	if piDir == "" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return "", "", nil
		}
		piDir = filepath.Join(home, ".pi", "agent")
	} else {
		piDir = config.ExpandPath(piDir)
	}

	raw, err := os.ReadFile(filepath.Join(piDir, "settings.json"))
	if err != nil {
		return "", "", nil
	}

	var settings struct {
		DefaultProvider      string            `json:"defaultProvider"`
		DefaultModel         string            `json:"defaultModel"`
		DefaultThinkingLevel string            `json:"defaultThinkingLevel"`
		ModelThinkingLevels  map[string]string `json:"modelThinkingLevels"`
	}
	if err := json.Unmarshal(raw, &settings); err != nil {
		return "", "", nil
	}

	prov := strings.TrimSpace(settings.DefaultProvider)
	mod := strings.TrimSpace(settings.DefaultModel)
	if mod != "" {
		if prov != "" && !strings.Contains(mod, "/") {
			defaultModel = prov + "/" + mod
		} else {
			defaultModel = mod
		}
	}
	defaultEffort = SanitizeCapabilityEffort(settings.DefaultThinkingLevel)
	if len(settings.ModelThinkingLevels) > 0 {
		perModelEfforts = make(map[string]string, len(settings.ModelThinkingLevels))
		for k, v := range settings.ModelThinkingLevels {
			id := strings.TrimSpace(k)
			eff := SanitizeCapabilityEffort(v)
			if id != "" && eff != "" {
				perModelEfforts[id] = eff
			}
		}
	}
	return defaultModel, defaultEffort, perModelEfforts
}

// piV3OutputParser parses Pi/OMP v3 NDJSON event streams using typed structs and strict noise filtering.
type piV3OutputParser struct{}

type piV3ContentPart struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type piV3Message struct {
	Role           string                 `json:"role"`
	Provider       string                 `json:"provider"`
	Model          string                 `json:"model"`
	ResolvedModel  string                 `json:"resolved_model"`
	StopReason     string                 `json:"stopReason"`
	StopReasonSnk  string                 `json:"stop_reason"`
	ErrorMessage   string                 `json:"errorMessage"`
	Error          interface{}            `json:"error"`
	Text           string                 `json:"text"`
	Content        json.RawMessage        `json:"content"`
	Usage          map[string]interface{} `json:"usage"`
}

type piV3AssistantDelta struct {
	Type  string `json:"type"`
	Delta string `json:"delta"`
}

type piV3Event struct {
	Type                  string                 `json:"type"`
	ID                    string                 `json:"id"`
	SessionID             string                 `json:"session_id"`
	CWD                   string                 `json:"cwd"`
	Provider              string                 `json:"provider"`
	Model                 string                 `json:"model"`
	ResolvedModel         string                 `json:"resolved_model"`
	ResolvedEffort        string                 `json:"resolved_effort"`
	RemoteControlURL      string                 `json:"remote_control_url"`
	Thinking              string                 `json:"thinking"`
	ToolName              string                 `json:"toolName"`
	Tool                  string                 `json:"tool"`
	Name                  string                 `json:"name"`
	ToolCallID            string                 `json:"toolCallId"`
	ToolCallIDSnk         string                 `json:"tool_call_id"`
	Args                  map[string]interface{} `json:"args"`
	Arguments             map[string]interface{} `json:"arguments"`
	IsError               bool                   `json:"isError"`
	Result                interface{}            `json:"result"`
	Response              string                 `json:"response"`
	Summary               string                 `json:"summary"`
	Reason                string                 `json:"reason"`
	ErrorMessage          string                 `json:"errorMessage"`
	Error                 interface{}            `json:"error"`
	Attempt               *int                   `json:"attempt"`
	Message               *piV3Message           `json:"message"`
	Messages              []piV3Message          `json:"messages"`
	AssistantMessageEvent *piV3AssistantDelta    `json:"assistantMessageEvent"`
	Usage                 map[string]interface{} `json:"usage"`
}

func (p *piV3OutputParser) ParseLine(trimmed string, state *cliOutputState) ([]cliEvent, *cliStateUpdate, bool) {
	if !strings.HasPrefix(trimmed, "{") {
		if state.FinalOutput.Len() > 0 {
			state.FinalOutput.WriteByte('\n')
		}
		state.FinalOutput.WriteString(trimmed)
		return nil, nil, false
	}

	var ev piV3Event
	if err := json.Unmarshal([]byte(trimmed), &ev); err != nil {
		if state.FinalOutput.Len() > 0 {
			state.FinalOutput.WriteByte('\n')
		}
		state.FinalOutput.WriteString(trimmed)
		return nil, nil, false
	}

	if ev.Type != "" || ev.SessionID != "" || ev.Response != "" || ev.Error != nil {
		state.SawStructured = true
	}
	if sid := strings.TrimSpace(ev.SessionID); sid != "" {
		state.NativeSessionID = sid
	} else if ev.Type == "session" && strings.TrimSpace(ev.ID) != "" {
		state.NativeSessionID = strings.TrimSpace(ev.ID)
	}
	updatePiResolvedModel(&state.ResolvedModel, ev.Provider, ev.ResolvedModel, ev.Model)
	if re := firstNonEmptyStr(ev.ResolvedEffort, ev.Thinking); re != "" {
		state.ResolvedEffort = re
	}
	if rcu := strings.TrimSpace(ev.RemoteControlURL); rcu != "" {
		state.RemoteControlURL = rcu
	}
	if sum := strings.TrimSpace(ev.Summary); sum != "" {
		state.Summary = sum
	}

	var events []cliEvent
	var stateUpdate *cliStateUpdate

	switch ev.Type {
	case "session":
		payload := map[string]interface{}{"stage": "session"}
		if state.NativeSessionID != "" {
			payload["session_id"] = state.NativeSessionID
		}
		if strings.TrimSpace(ev.CWD) != "" {
			payload["cwd"] = ev.CWD
		}
		if state.ResolvedModel != "" {
			payload["resolved_model"] = state.ResolvedModel
		}
		events = append(events, cliEvent{Kind: "status", Payload: payload})

	case "agent_start", "turn_start", "tool_execution_update":
		// High-frequency lifecycle/streaming noise silently filtered.

	case "message_start":
		if ev.Message != nil && strings.TrimSpace(ev.Message.Role) == "assistant" {
			state.StreamedText.Reset()
		}

	case "message_update":
		if ev.AssistantMessageEvent != nil && ev.AssistantMessageEvent.Type == "text_delta" && ev.AssistantMessageEvent.Delta != "" {
			state.StreamedText.WriteString(ev.AssistantMessageEvent.Delta)
		}

	case "message_end":
		if ev.Message != nil {
			role := strings.TrimSpace(ev.Message.Role)
			if role == "" || role == "assistant" {
				updatePiResolvedModel(&state.ResolvedModel, ev.Message.Provider, ev.Message.ResolvedModel, ev.Message.Model)
				if txt, ok := extractPiAssistantText(*ev.Message); ok {
					state.FinalOutput.Reset()
					state.FinalOutput.WriteString(txt)
				}
				if role == "assistant" {
					state.StreamedText.Reset()
				}
				if sr := firstNonEmptyStr(ev.Message.StopReason, ev.Message.StopReasonSnk); sr == "error" {
					if em := firstNonEmptyStr(ev.Message.ErrorMessage, extractErrorMessage(ev.Message.Error)); em != "" {
						state.ErrorMessage = em
						events = append(events, cliEvent{Kind: "stderr_warn", Payload: map[string]interface{}{"line": truncateStr(em, 512)}})
					}
				}
			}
		}

	case "tool_execution_start":
		toolName := firstNonEmptyStr(ev.ToolName, ev.Tool, ev.Name)
		toolCallID := firstNonEmptyStr(ev.ToolCallID, ev.ToolCallIDSnk, ev.ID)
		args := ev.Args
		if args == nil {
			args = ev.Arguments
		}
		events = append(events, cliEvent{
			Kind:    "tool_use",
			Payload: buildCompactToolUsePayload(toolName, toolCallID, args),
		})

	case "tool_execution_end":
		if ev.IsError {
			errLine := extractPiToolResultError(ev.Result)
			if errLine == "" {
				errLine = "tool execution failed"
				if tn := firstNonEmptyStr(ev.ToolName, ev.Tool); tn != "" {
					errLine = tn + " failed"
				}
			}
			events = append(events, cliEvent{Kind: "stderr_warn", Payload: map[string]interface{}{"line": truncateStr(errLine, 512)}})
		}

	case "turn_end":
		payload := map[string]interface{}{}
		var stopReason string
		var usage map[string]interface{}
		if ev.Message != nil {
			role := strings.TrimSpace(ev.Message.Role)
			if role == "" || role == "assistant" {
				updatePiResolvedModel(&state.ResolvedModel, ev.Message.Provider, ev.Message.ResolvedModel, ev.Message.Model)
			}
			stopReason = firstNonEmptyStr(ev.Message.StopReason, ev.Message.StopReasonSnk)
			if len(ev.Message.Usage) > 0 {
				usage = compactUsageMap(ev.Message.Usage)
			}
		}
		if usage == nil && len(ev.Usage) > 0 {
			usage = compactUsageMap(ev.Usage)
		}
		if state.ResolvedModel != "" {
			payload["resolved_model"] = state.ResolvedModel
		}
		if stopReason != "" {
			payload["stop_reason"] = stopReason
		}
		if usage != nil {
			payload["usage"] = usage
		}
		events = append(events, cliEvent{Kind: "turn_end", Payload: payload})

	case "compaction_start", "compaction_end", "auto_retry_start", "auto_retry_end":
		payload := map[string]interface{}{"stage": ev.Type}
		if reason := firstNonEmptyStr(ev.Reason, ev.ErrorMessage); reason != "" {
			payload["reason"] = truncateStr(reason, 256)
		}
		if ev.Attempt != nil {
			payload["attempt"] = *ev.Attempt
		}
		events = append(events, cliEvent{Kind: "status", Payload: payload})

	case "agent_end":
		if len(ev.Messages) > 0 {
			if model, sr, errMsg := inspectLastPiAssistantMeta(ev.Messages); model != "" || sr != "" {
				if model != "" && state.ResolvedModel == "" {
					state.ResolvedModel = model
				}
				if sr == "error" && errMsg != "" && state.ErrorMessage == "" {
					state.ErrorMessage = errMsg
				}
			}
			if extracted := extractLastPiAssistantText(ev.Messages); extracted != "" {
				state.FinalOutput.Reset()
				state.FinalOutput.WriteString(extracted)
			} else if state.ErrorMessage != "" && state.FinalOutput.Len() == 0 {
				state.HasError = true
			}
		} else if strings.TrimSpace(ev.Response) != "" {
			state.FinalOutput.Reset()
			state.FinalOutput.WriteString(ev.Response)
		}
		payload := map[string]interface{}{"stage": "agent_end"}
		if state.ResolvedModel != "" {
			payload["resolved_model"] = state.ResolvedModel
		}
		events = append(events, cliEvent{Kind: "status", Payload: payload})

	case "approval_needed", "resumed":
		appEvents, appUpdate := handleCLIApprovalLifecycle(ev.Type, state)
		events = append(events, appEvents...)
		stateUpdate = appUpdate

	case "error":
		state.HasError = true
		errMsg := firstNonEmptyStr(extractErrorMessage(ev.Error), ev.ErrorMessage)
		if errMsg != "" {
			state.ErrorMessage = errMsg
			events = append(events, cliEvent{Kind: "stderr_warn", Payload: map[string]interface{}{"line": truncateStr(errMsg, 512)}})
		}
	}

	return events, stateUpdate, false
}

func updatePiResolvedModel(target *string, provider, resolvedModel, model string) {
	if rm := firstNonEmptyStr(resolvedModel, model); rm != "" {
		*target = rm
	}
	if prov := strings.TrimSpace(provider); prov != "" && *target != "" && !strings.Contains(*target, "/") {
		*target = prov + "/" + *target
	}
}

func extractPiAssistantText(m piV3Message) (string, bool) {
	if role := strings.TrimSpace(m.Role); role != "" && role != "assistant" {
		return "", false
	}
	if strings.TrimSpace(m.Text) != "" {
		return m.Text, true
	}
	if len(m.Content) == 0 {
		return "", false
	}
	var rawStr string
	if json.Unmarshal(m.Content, &rawStr) == nil && strings.TrimSpace(rawStr) != "" {
		return rawStr, true
	}
	var parts []piV3ContentPart
	if json.Unmarshal(m.Content, &parts) == nil {
		var sb strings.Builder
		for _, p := range parts {
			if p.Type != "" && p.Type != "text" {
				continue
			}
			sb.WriteString(p.Text)
		}
		if strings.TrimSpace(sb.String()) != "" {
			return sb.String(), true
		}
	}
	return "", false
}

func inspectLastPiAssistantMeta(msgs []piV3Message) (model string, stopReason string, errMsg string) {
	for i := len(msgs) - 1; i >= 0; i-- {
		m := msgs[i]
		if role := strings.TrimSpace(m.Role); role != "" && role != "assistant" {
			continue
		}
		updatePiResolvedModel(&model, m.Provider, m.ResolvedModel, m.Model)
		stopReason = firstNonEmptyStr(m.StopReason, m.StopReasonSnk)
		errMsg = firstNonEmptyStr(m.ErrorMessage, extractErrorMessage(m.Error))
		return model, stopReason, errMsg
	}
	return "", "", ""
}

func extractLastPiAssistantText(msgs []piV3Message) string {
	for i := len(msgs) - 1; i >= 0; i-- {
		if txt, ok := extractPiAssistantText(msgs[i]); ok {
			return txt
		}
	}
	return ""
}

func extractPiToolResultError(raw interface{}) string {
	switch v := raw.(type) {
	case string:
		return strings.TrimSpace(v)
	case map[string]interface{}:
		if msg, ok := stringField(v, "error", "message", "text"); ok {
			return msg
		}
		if parts, ok := v["content"].([]interface{}); ok {
			for _, p := range parts {
				if pm, ok := p.(map[string]interface{}); ok {
					if t, ok := stringField(pm, "text"); ok {
						return t
					}
				}
			}
		}
	}
	return ""
}

// ParsePiListModelsOutput parses `pi --list-models` tabular output into normalized model capabilities.
func ParsePiListModelsOutput(raw string) []api.ModelCapability {
	lines := strings.Split(raw, "\n")
	out := []api.ModelCapability{}
	seen := make(map[string]struct{})

	for _, line := range lines {
		fields := strings.Fields(strings.TrimSpace(line))
		if len(fields) < 5 {
			continue
		}
		if strings.EqualFold(fields[0], "provider") && strings.EqualFold(fields[1], "model") {
			continue
		}
		provider := strings.TrimSpace(fields[0])
		model := strings.TrimSpace(fields[1])
		thinking := strings.ToLower(strings.TrimSpace(fields[4]))
		if provider == "" || model == "" {
			continue
		}

		id := provider + "/" + model
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}

		efforts := []string{}
		defEffort := ""
		if thinking == "yes" || thinking == "true" {
			efforts = []string{"off", "minimal", "low", "medium", "high", "xhigh", "max"}
			defEffort = "medium"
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
