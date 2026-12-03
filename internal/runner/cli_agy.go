package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

var (
	urlRegex       = regexp.MustCompile(`https?://[^\s"']+`)
	agyLabelTierRe = regexp.MustCompile(`(?i)\s*\((low|medium|high|xhigh|max)\)\s*$`)
)

type agyCLIAdapter struct{}

func (agyCLIAdapter) Name() string                     { return "agy" }
func (agyCLIAdapter) SupportsRemoteControlProbe() bool { return true }
func (agyCLIAdapter) NewParser() cliOutputParser       { return &agyOutputParser{} }

func (agyCLIAdapter) BuildCommand(run api.RunRecord, agentCfg config.AgentConfig) (cliCommandSpec, error) {
	bin := resolveCLIBinary("agy", agentCfg)
	args := make([]string, 0, len(agentCfg.Args)+16)
	args = append(args, agentCfg.Args...)

	model, effort := resolveCLIModelAndEffort("agy", run, agentCfg)
	nativeSession := resolveRunNativeSession(run)
	expandedModel, expandedEffort := ExpandAgyModel(model, effort)

	args = append(args, "--output-format", "json")
	if run.Sandbox {
		args = append(args, "--sandbox")
	} else {
		args = append(args, "--dangerously-skip-permissions")
	}
	if !hasAgyProjectFlag(agentCfg.Args) {
		if projectID := ResolveAgyProjectID(run.Workdir); projectID != "" {
			args = append(args, "--project", projectID)
		}
	}
	if expandedModel != "" {
		args = append(args, "--model", expandedModel)
	}
	if expandedEffort != "" && expandedEffort != "auto" {
		args = append(args, "--effort", expandedEffort)
	}
	if run.TimeoutSec > 0 {
		args = append(args, "--print-timeout", fmt.Sprintf("%ds", run.TimeoutSec))
	}
	if nativeSession != "" {
		args = append(args, "--conversation", nativeSession)
	}
	// agy headless print mode accepts the prompt via -p=<prompt> flag.
	args = append(args, "-p="+run.Prompt)

	return cliCommandSpec{
		Bin:  bin,
		Args: args,
	}, nil
}

func (agyCLIAdapter) ProbeCatalog(ctx context.Context, bin string, env []string, _ config.AgentConfig) ([]api.ModelCapability, string, string, bool) {
	out, err := RunCommandOutputBounded(ctx, probeTimeoutFromContext(ctx), env, bin, "models")
	if err != nil {
		return nil, "", "", false
	}
	parsed := ParseAgyModelsOutput(string(out))
	return parsed, "", "", len(parsed) > 0
}

type agyOutputParser struct{}

type agyEnvelope struct {
	Type             string                 `json:"type"`
	Status           string                 `json:"status"`
	ConversationID   string                 `json:"conversation_id"`
	SessionID        string                 `json:"session_id"`
	ID               string                 `json:"id"`
	CWD              string                 `json:"cwd"`
	ResolvedModel    string                 `json:"resolved_model"`
	Model            string                 `json:"model"`
	Provider         string                 `json:"provider"`
	ResolvedEffort   string                 `json:"resolved_effort"`
	Effort           string                 `json:"effort"`
	RemoteControlURL string                 `json:"remote_control_url"`
	Response         string                 `json:"response"`
	Summary          string                 `json:"summary"`
	Error            interface{}            `json:"error"`
	Message          string                 `json:"message"`
	Usage            map[string]interface{} `json:"usage"`
}

func (p *agyOutputParser) ParseLine(trimmed string, state *cliOutputState) ([]cliEvent, *cliStateUpdate, bool) {
	if !strings.HasPrefix(trimmed, "{") {
		if state.FinalOutput.Len() > 0 {
			state.FinalOutput.WriteByte('\n')
		}
		state.FinalOutput.WriteString(trimmed)
		return nil, nil, false
	}

	var env agyEnvelope
	if err := json.Unmarshal([]byte(trimmed), &env); err != nil {
		if state.FinalOutput.Len() > 0 {
			state.FinalOutput.WriteByte('\n')
		}
		state.FinalOutput.WriteString(trimmed)
		return nil, nil, false
	}

	if env.Type != "" || env.Status != "" || env.ConversationID != "" || env.SessionID != "" || env.Response != "" || env.Error != nil {
		state.SawStructured = true
	}

	if sid := firstNonEmptyStr(env.ConversationID, env.SessionID); sid != "" {
		state.NativeSessionID = sid
	} else if env.Type == "session" && strings.TrimSpace(env.ID) != "" {
		state.NativeSessionID = strings.TrimSpace(env.ID)
	}

	if rm := firstNonEmptyStr(env.ResolvedModel, env.Model); rm != "" {
		if prov := strings.TrimSpace(env.Provider); prov != "" && !strings.Contains(rm, "/") {
			state.ResolvedModel = prov + "/" + rm
		} else {
			state.ResolvedModel = rm
		}
	}
	if re := firstNonEmptyStr(env.ResolvedEffort, env.Effort); re != "" {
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

	if (env.Type == "" || env.Type == "agent_end" || env.Type == "result") && strings.TrimSpace(env.Response) != "" {
		state.FinalOutput.Reset()
		state.FinalOutput.WriteString(env.Response)
	}

	var events []cliEvent
	var stateUpdate *cliStateUpdate

	switch env.Type {
	case "session":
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

	case "tool_use":
		var rawObj map[string]interface{}
		if json.Unmarshal([]byte(trimmed), &rawObj) == nil {
			events = append(events, cliEvent{Kind: "tool_use", Payload: rawObj})
		}

	case "status":
		var rawObj map[string]interface{}
		if json.Unmarshal([]byte(trimmed), &rawObj) == nil {
			events = append(events, cliEvent{Kind: "status", Payload: rawObj})
		}

	case "turn_end":
		payload := map[string]interface{}{}
		if state.ResolvedModel != "" {
			payload["resolved_model"] = state.ResolvedModel
		}
		if u := compactUsageMap(env.Usage); u != nil {
			payload["usage"] = u
		}
		events = append(events, cliEvent{Kind: "turn_end", Payload: payload})

	case "agent_end":
		payload := map[string]interface{}{"stage": "agent_end"}
		if state.ResolvedModel != "" {
			payload["resolved_model"] = state.ResolvedModel
		}
		events = append(events, cliEvent{Kind: "status", Payload: payload})

	case "approval_needed":
		state.InApproval = true
		if state.RemoteControlURL == "" {
			return events, nil, true
		}
		events = append(events, cliEvent{
			Kind: "approval_needed",
			Payload: map[string]interface{}{
				"remote_control_url":       state.RemoteControlURL,
				"remote_control_available": true,
			},
		})
		stateUpdate = &cliStateUpdate{
			Status:           "needs_approval",
			RemoteControlURL: state.RemoteControlURL,
			ResolvedModel:    state.ResolvedModel,
			ResolvedEffort:   state.ResolvedEffort,
		}

	case "resumed":
		if state.InApproval {
			state.InApproval = false
			events = append(events, cliEvent{Kind: "status", Payload: map[string]interface{}{"stage": "resumed"}})
			stateUpdate = &cliStateUpdate{
				Status:           "running",
				RemoteControlURL: state.RemoteControlURL,
				ResolvedModel:    state.ResolvedModel,
				ResolvedEffort:   state.ResolvedEffort,
			}
		}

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

// ParseAgyModelsOutput parses `agy models` output into grouped base models and effort tiers.
func ParseAgyModelsOutput(raw string) []api.ModelCapability {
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

type localAuthHealthSnapshot struct {
	Status       string `json:"status"`
	CircuitState string `json:"circuit_state"`
	RemainingSec int64  `json:"remaining_seconds"`
	ZombieUnauth bool   `json:"zombie_unauthenticated_detected"`
}

func ensureRemoteControlURL(ctx context.Context, agentCfg config.AgentConfig) string {
	url, _ := probeRemoteControlURL(ctx, agentCfg)
	return url
}

// probeRemoteControlURL inspects local auth-health snapshot and `agy remote-control status` in read-only mode.
// It never invokes `agy remote-control start`, preventing LaunchAgent plist overwrites.
func probeRemoteControlURL(ctx context.Context, agentCfg config.AgentConfig) (string, string) {
	return probeRemoteControlURLWithHealthPath(ctx, agentCfg, "")
}

func probeRemoteControlURLWithHealthPath(ctx context.Context, agentCfg config.AgentConfig, healthOverride string) (string, string) {
	if reason := checkLocalAuthHealthSnapshot(healthOverride); reason != "" {
		return "", reason
	}
	bin := resolveCLIBinary("agy", agentCfg)
	checkCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(checkCtx, bin, "remote-control", "status").CombinedOutput()
	text := strings.TrimSpace(string(out))
	if err != nil {
		if errors.Is(checkCtx.Err(), context.DeadlineExceeded) {
			return "", "status_probe_timeout"
		}
		return "", "daemon_not_running"
	}
	lower := strings.ToLower(text)
	if strings.Contains(lower, "not running") || strings.Contains(lower, "stopped") || strings.Contains(lower, "not signed in") {
		return "", "daemon_not_running"
	}
	if match := urlRegex.FindString(text); match != "" {
		cleaned := strings.TrimRight(match, ").,:;]>")
		if cleaned != "" {
			return cleaned, ""
		}
	}
	return "", "url_not_reported"
}

func checkLocalAuthHealthSnapshot(overridePath string) string {
	healthPath := overridePath
	if healthPath == "" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return ""
		}
		healthPath = filepath.Join(home, ".gemini", "antigravity-cli", "auth-health.json")
	}
	raw, err := os.ReadFile(healthPath)
	if err != nil {
		return ""
	}
	var snap localAuthHealthSnapshot
	if json.Unmarshal(raw, &snap) != nil {
		return ""
	}
	if strings.EqualFold(snap.CircuitState, "OPEN") {
		return "auth_circuit_open"
	}
	if snap.Status == "expired" || snap.RemainingSec < -60 {
		return "oauth_token_expired"
	}
	if snap.ZombieUnauth {
		return "daemon_auth_lost"
	}
	return ""
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}
