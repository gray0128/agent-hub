package runner

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

type codexCLIAdapter struct{}

func (codexCLIAdapter) Name() string                     { return "codex" }
func (codexCLIAdapter) SupportsRemoteControlProbe() bool { return false }
func (codexCLIAdapter) NewParser() cliOutputParser       { return &codexOutputParser{} }

func (codexCLIAdapter) BuildCommand(run api.RunRecord, agentCfg config.AgentConfig) (cliCommandSpec, error) {
	bin := resolveCLIBinary("codex", agentCfg)
	args := make([]string, 0, len(agentCfg.Args)+16)
	args = append(args, agentCfg.Args...)

	model, effort := resolveCLIModelAndEffort("codex", run, agentCfg)
	nativeSession := resolveRunNativeSession(run)

	if nativeSession != "" {
		args = append(args, "exec", "resume", "--json")
	} else {
		args = append(args, "exec", "--json")
	}
	if model != "" {
		args = append(args, "-m", model)
	}
	if effort != "" && effort != "auto" && !hasCodexReasoningEffortOverride(agentCfg.Args) {
		args = append(args, "-c", fmt.Sprintf("model_reasoning_effort=%q", effort))
	}
	if run.Sandbox {
		args = append(args, "-s", "workspace-write")
	} else {
		args = append(args, "--dangerously-bypass-approvals-and-sandbox")
	}
	if nativeSession != "" {
		args = append(args, nativeSession, "-")
	} else {
		args = append(args, "-")
	}

	return cliCommandSpec{
		Bin:         bin,
		Args:        args,
		StdinPrompt: run.Prompt,
	}, nil
}

func (codexCLIAdapter) ProbeCatalog(_ context.Context, _ string, _ []string, cfg config.AgentConfig) ([]api.ModelCapability, string, string, bool) {
	return LoadCodexModels(cfg)
}

type codexOutputParser struct{}

type codexChangeEntry struct {
	Path string `json:"path"`
	File string `json:"file"`
}

type codexItem struct {
	ID        string                 `json:"id"`
	Type      string                 `json:"type"`
	Text      string                 `json:"text"`
	Command   string                 `json:"command"`
	Cmd       string                 `json:"cmd"`
	ExitCode  *int                   `json:"exit_code"`
	Server    string                 `json:"server"`
	Tool      string                 `json:"tool"`
	Name      string                 `json:"name"`
	Arguments map[string]interface{} `json:"arguments"`
	Path      string                 `json:"path"`
	File      string                 `json:"file"`
	Changes   []codexChangeEntry     `json:"changes"`
	Query     string                 `json:"query"`
	Message   string                 `json:"message"`
	Error     interface{}            `json:"error"`
}

type codexEvent struct {
	Type          string                 `json:"type"`
	ThreadID      string                 `json:"thread_id"`
	SessionID     string                 `json:"session_id"`
	CWD           string                 `json:"cwd"`
	Model            string                 `json:"model"`
	ResolvedModel    string                 `json:"resolved_model"`
	RemoteControlURL string                 `json:"remote_control_url"`
	Item             *codexItem             `json:"item"`
	Usage         map[string]interface{} `json:"usage"`
	Error         interface{}            `json:"error"`
	Message       string                 `json:"message"`
	Response      string                 `json:"response"`
	Summary       string                 `json:"summary"`
}

func (p *codexOutputParser) ParseLine(trimmed string, state *cliOutputState) ([]cliEvent, *cliStateUpdate, bool) {
	if !strings.HasPrefix(trimmed, "{") {
		if state.FinalOutput.Len() > 0 {
			state.FinalOutput.WriteByte('\n')
		}
		state.FinalOutput.WriteString(trimmed)
		return nil, nil, false
	}

	var ev codexEvent
	if err := json.Unmarshal([]byte(trimmed), &ev); err != nil {
		if state.FinalOutput.Len() > 0 {
			state.FinalOutput.WriteByte('\n')
		}
		state.FinalOutput.WriteString(trimmed)
		return nil, nil, false
	}

	if ev.Type != "" || ev.ThreadID != "" || ev.Error != nil {
		state.SawStructured = true
	}
	if sid := firstNonEmptyStr(ev.ThreadID, ev.SessionID); sid != "" {
		state.NativeSessionID = sid
	}
	if rm := firstNonEmptyStr(ev.ResolvedModel, ev.Model); rm != "" {
		state.ResolvedModel = rm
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
	case "thread.started", "session":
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

	case "item.started":
		if ev.Item != nil {
			if payload := buildCodexToolStartPayload(ev.Item); payload != nil {
				events = append(events, cliEvent{Kind: "tool_use", Payload: payload})
			}
		}

	case "item.updated":
		if ev.Item != nil && ev.Item.Type == "agent_message" && ev.Item.Text != "" {
			state.StreamedText.Reset()
			state.StreamedText.WriteString(ev.Item.Text)
		}

	case "item.completed":
		if ev.Item != nil {
			switch ev.Item.Type {
			case "agent_message":
				if strings.TrimSpace(ev.Item.Text) != "" {
					state.FinalOutput.Reset()
					state.FinalOutput.WriteString(ev.Item.Text)
					state.StreamedText.Reset()
				}
			case "command_execution":
				if ev.Item.ExitCode != nil && *ev.Item.ExitCode != 0 {
					line := fmt.Sprintf("command exited %d", *ev.Item.ExitCode)
					if cmd := firstNonEmptyStr(ev.Item.Command, ev.Item.Cmd); cmd != "" {
						line = fmt.Sprintf("command exited %d: %s", *ev.Item.ExitCode, truncateStr(cmd, 240))
					}
					events = append(events, cliEvent{Kind: "stderr_warn", Payload: map[string]interface{}{"line": truncateStr(line, 512)}})
				}
			case "error":
				if msg := firstNonEmptyStr(ev.Item.Message, extractErrorMessage(ev.Item.Error)); msg != "" {
					events = append(events, cliEvent{Kind: "stderr_warn", Payload: map[string]interface{}{"line": truncateStr(msg, 512)}})
				}
			}
		}

	case "turn.completed":
		payload := map[string]interface{}{}
		if state.ResolvedModel != "" {
			payload["resolved_model"] = state.ResolvedModel
		}
		if u := compactUsageMap(ev.Usage); u != nil {
			payload["usage"] = u
		}
		events = append(events, cliEvent{Kind: "turn_end", Payload: payload})

	case "turn.failed", "error":
		state.HasError = true
		errMsg := firstNonEmptyStr(extractErrorMessage(ev.Error), ev.Message)
		if errMsg != "" {
			state.ErrorMessage = errMsg
			events = append(events, cliEvent{Kind: "stderr_warn", Payload: map[string]interface{}{"line": truncateStr(errMsg, 512)}})
		}

	case "approval_needed", "resumed":
		appEvents, appUpdate := handleCLIApprovalLifecycle(ev.Type, state)
		events = append(events, appEvents...)
		stateUpdate = appUpdate

	case "agent_end":
		if strings.TrimSpace(ev.Response) != "" {
			state.FinalOutput.Reset()
			state.FinalOutput.WriteString(ev.Response)
		}
		payload := map[string]interface{}{"stage": "agent_end"}
		if state.ResolvedModel != "" {
			payload["resolved_model"] = state.ResolvedModel
		}
		events = append(events, cliEvent{Kind: "status", Payload: payload})
	}

	return events, stateUpdate, false
}

func buildCodexToolStartPayload(item *codexItem) map[string]interface{} {
	switch item.Type {
	case "command_execution":
		cmd := firstNonEmptyStr(item.Command, item.Cmd)
		return buildCompactToolUsePayload("bash", item.ID, map[string]interface{}{"command": cmd})
	case "mcp_tool_call":
		tool := firstNonEmptyStr(item.Tool, item.Name)
		if srv := strings.TrimSpace(item.Server); srv != "" && tool != "" {
			tool = srv + "." + tool
		} else if tool == "" {
			tool = "mcp_tool"
		}
		return buildCompactToolUsePayload(tool, item.ID, item.Arguments)
	case "file_change":
		args := map[string]interface{}{}
		if p := firstNonEmptyStr(item.Path, item.File); p != "" {
			args["path"] = p
		} else if len(item.Changes) > 0 {
			firstPath := firstNonEmptyStr(item.Changes[0].Path, item.Changes[0].File)
			if firstPath != "" {
				if len(item.Changes) > 1 {
					args["summary"] = fmt.Sprintf("%s (+%d files)", firstPath, len(item.Changes)-1)
				} else {
					args["path"] = firstPath
				}
			}
		}
		return buildCompactToolUsePayload("file_change", item.ID, args)
	case "web_search":
		return buildCompactToolUsePayload("web_search", item.ID, map[string]interface{}{"query": item.Query})
	default:
		return nil
	}
}

func hasCodexReasoningEffortOverride(args []string) bool {
	for i := 0; i < len(args); i++ {
		arg := strings.TrimSpace(args[i])
		if arg == "-c" || arg == "--config" {
			if i+1 < len(args) && strings.HasPrefix(strings.TrimSpace(args[i+1]), "model_reasoning_effort") {
				return true
			}
			i++
			continue
		}
		if strings.HasPrefix(arg, "--config=") {
			val := strings.TrimSpace(strings.TrimPrefix(arg, "--config="))
			if strings.HasPrefix(val, "model_reasoning_effort") {
				return true
			}
		}
	}
	return false
}

// LoadCodexModels reads local Codex configuration and models_cache.json without exposing secrets or provider URLs.
func LoadCodexModels(cfg config.AgentConfig) ([]api.ModelCapability, string, string, bool) {
	codexHome := strings.TrimSpace(os.Getenv("CODEX_HOME"))
	if codexHome == "" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return []api.ModelCapability{}, "", "", false
		}
		codexHome = filepath.Join(home, ".codex")
	} else {
		codexHome = config.ExpandPath(codexHome)
	}

	tomlModel, tomlEffort, catalogPath := parseCodexConfigTOML(filepath.Join(codexHome, "config.toml"))
	if catalogPath == "" {
		catalogPath = filepath.Join(codexHome, "models_cache.json")
	} else {
		catalogPath = config.ExpandPath(catalogPath)
		if !filepath.IsAbs(catalogPath) {
			catalogPath = filepath.Join(codexHome, catalogPath)
		}
	}

	raw, err := os.ReadFile(catalogPath)
	if err != nil {
		return []api.ModelCapability{}, tomlModel, tomlEffort, false
	}

	var catalog struct {
		Models []struct {
			Slug                     string `json:"slug"`
			DisplayName              string `json:"display_name"`
			Visibility               string `json:"visibility"`
			DefaultReasoningLevel    string `json:"default_reasoning_level"`
			SupportedReasoningLevels []struct {
				Effort string `json:"effort"`
			} `json:"supported_reasoning_levels"`
		} `json:"models"`
	}
	if err := json.Unmarshal(raw, &catalog); err != nil {
		return []api.ModelCapability{}, tomlModel, tomlEffort, false
	}

	cfgDefModel, _ := SplitModelAndEffort(cfg.DefaultModel, "")
	out := make([]api.ModelCapability, 0, len(catalog.Models))
	seen := make(map[string]struct{})
	for _, m := range catalog.Models {
		slug := strings.TrimSpace(m.Slug)
		if slug == "" {
			continue
		}
		vis := strings.TrimSpace(m.Visibility)
		isListed := vis == "" || strings.EqualFold(vis, "list")
		isActive := slug == tomlModel || (cfgDefModel != "" && slug == cfgDefModel)
		if !isListed && !isActive {
			continue
		}
		if _, dup := seen[slug]; dup {
			continue
		}
		seen[slug] = struct{}{}

		efforts := []string{}
		for _, lvl := range m.SupportedReasoningLevels {
			e := strings.ToLower(strings.TrimSpace(lvl.Effort))
			if e != "" && !sliceContains(efforts, e) {
				efforts = append(efforts, e)
			}
		}

		label := strings.TrimSpace(m.DisplayName)
		if label == "" {
			label = slug
		}

		out = append(out, api.ModelCapability{
			ID:            slug,
			Label:         label,
			Efforts:       efforts,
			DefaultEffort: strings.ToLower(strings.TrimSpace(m.DefaultReasoningLevel)),
		})
	}

	out = SanitizeModelCapabilities(out)
	normEffort := SanitizeCapabilityEffort(tomlEffort)
	if tomlModel != "" && normEffort != "" {
		ApplyActiveModelDefaultEffort(out, tomlModel, normEffort)
	} else if cfgDefModel != "" && normEffort != "" {
		ApplyActiveModelDefaultEffort(out, cfgDefModel, normEffort)
	}
	if len(out) == 0 {
		return []api.ModelCapability{}, TruncateUTF16Units(tomlModel, MaxCapabilityDefaultModelLen), normEffort, false
	}
	return out, TruncateUTF16Units(tomlModel, MaxCapabilityDefaultModelLen), normEffort, true
}

func parseCodexConfigTOML(path string) (model, reasoningEffort, catalogJSON string) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", "", ""
	}
	section := ""
	for _, line := range strings.Split(string(raw), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if strings.HasPrefix(trimmed, "[") && strings.HasSuffix(trimmed, "]") {
			section = strings.TrimSpace(trimmed[1 : len(trimmed)-1])
			continue
		}
		if section != "" {
			continue
		}
		eq := strings.Index(trimmed, "=")
		if eq <= 0 {
			continue
		}
		key := strings.TrimSpace(trimmed[:eq])
		val := parseTOMLStringValue(trimmed[eq+1:])
		switch key {
		case "model":
			model = val
		case "model_reasoning_effort":
			reasoningEffort = strings.ToLower(val)
		case "model_catalog_json":
			catalogJSON = val
		}
	}
	return model, reasoningEffort, catalogJSON
}

func parseTOMLStringValue(raw string) string {
	inSingle := false
	inDouble := false
	cleaned := raw
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if c == '\\' && inDouble {
			i++
			continue
		}
		if c == '\'' && !inDouble {
			inSingle = !inSingle
		} else if c == '"' && !inSingle {
			inDouble = !inDouble
		} else if c == '#' && !inSingle && !inDouble {
			cleaned = raw[:i]
			break
		}
	}
	cleaned = strings.TrimSpace(cleaned)
	if len(cleaned) >= 2 {
		if (cleaned[0] == '"' && cleaned[len(cleaned)-1] == '"') ||
			(cleaned[0] == '\'' && cleaned[len(cleaned)-1] == '\'') {
			return strings.TrimSpace(cleaned[1 : len(cleaned)-1])
		}
	}
	return cleaned
}
