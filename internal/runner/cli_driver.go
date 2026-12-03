package runner

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

const (
	defaultProbeCommandTimeout = 15 * time.Second
	maxRawStdoutCaptureBytes   = 64 * 1024
	maxRawStderrCaptureBytes   = maxRawStdoutCaptureBytes
)

type cliCommandSpec struct {
	Bin         string
	Args        []string
	StdinPrompt string
}

type cliEvent struct {
	Kind    string
	Payload map[string]interface{}
}

type cliStateUpdate struct {
	Status           string
	RemoteControlURL string
	ResolvedModel    string
	ResolvedEffort   string
}

type cliOutputState struct {
	NativeSessionID                string
	ResolvedModel                  string
	ResolvedEffort                 string
	RemoteControlURL               string
	RemoteControlUnavailableReason string
	Summary                        string
	FinalOutput                    strings.Builder
	StreamedText                   strings.Builder
	SawStructured                  bool
	NeedsApproval                  bool
	InApproval                     bool
	HasError                       bool
	ErrorMessage                   string
}

type cliOutputParser interface {
	ParseLine(trimmed string, state *cliOutputState) (events []cliEvent, stateUpdate *cliStateUpdate, needApprovalProbe bool)
}

type cliAdapter interface {
	Name() string
	BuildCommand(run api.RunRecord, cfg config.AgentConfig) (cliCommandSpec, error)
	NewParser() cliOutputParser
	ProbeCatalog(ctx context.Context, bin string, env []string, cfg config.AgentConfig) (models []api.ModelCapability, cfgModel, cfgEffort string, ok bool)
	SupportsRemoteControlProbe() bool
}

// CLIDriver implements Driver for headless CLI coding agents.
type CLIDriver struct {
	agentName string
	adapter   cliAdapter
}

// NewCLIDriver returns a CLIDriver wired to the dedicated adapter for agentName.
func NewCLIDriver(agentName string) *CLIDriver {
	name := strings.TrimSpace(agentName)
	return &CLIDriver{
		agentName: name,
		adapter:   cliAdapterFor(name),
	}
}

func cliAdapterFor(agentName string) cliAdapter {
	switch strings.TrimSpace(agentName) {
	case "agy":
		return agyCLIAdapter{}
	case "codex":
		return codexCLIAdapter{}
	case "claude":
		return claudeCLIAdapter{}
	case "codebuddy":
		return codebuddyCLIAdapter{}
	case "pi":
		return piCLIAdapter{}
	case "omp":
		return ompCLIAdapter{}
	default:
		if config.IsValidAgentName(strings.TrimSpace(agentName)) {
			return genericCLIAdapter{name: strings.TrimSpace(agentName)}
		}
		return nil
	}
}

// BuildCommandSpec builds the executable path, argv slice, and optional stdin prompt for a CLI run.
func BuildCommandSpec(run api.RunRecord, agentCfg config.AgentConfig) (string, []string, string, error) {
	adapter := cliAdapterFor(run.Agent)
	if adapter == nil {
		return "", nil, "", fmt.Errorf("unsupported agent %q", run.Agent)
	}
	spec, err := adapter.BuildCommand(run, agentCfg)
	if err != nil {
		return "", nil, "", err
	}
	return spec.Bin, spec.Args, spec.StdinPrompt, nil
}

func resolveCLIBinary(agentName string, cfg config.AgentConfig) string {
	bin := strings.TrimSpace(cfg.Command)
	if bin == "" {
		bin = agentName
	}
	return config.ExpandPath(bin)
}

func resolveCLIModelAndEffort(agentName string, run api.RunRecord, cfg config.AgentConfig) (string, string) {
	model, effort := SplitModelAndEffort(run.Model, run.Effort)
	defaultModel := cfg.DefaultModel
	if agentName == "agy" && strings.TrimSpace(defaultModel) == "" {
		defaultModel = config.DefaultAgyModel
	}
	if model == "" && defaultModel != "" {
		model, effort = SplitModelAndEffort(defaultModel, effort)
	}
	return model, effort
}

func resolveRunNativeSession(run api.RunRecord) string {
	if run.NativeSessionID == nil {
		return ""
	}
	return strings.TrimSpace(*run.NativeSessionID)
}

func handleCLIApprovalLifecycle(evType string, state *cliOutputState) ([]cliEvent, *cliStateUpdate) {
	switch evType {
	case "approval_needed":
		state.InApproval = true
		return []cliEvent{
			{
				Kind: "approval_needed",
				Payload: map[string]interface{}{
					"remote_control_url":       state.RemoteControlURL,
					"remote_control_available": state.RemoteControlURL != "",
				},
			},
		}, &cliStateUpdate{
			Status:           "needs_approval",
			RemoteControlURL: state.RemoteControlURL,
			ResolvedModel:    state.ResolvedModel,
			ResolvedEffort:   state.ResolvedEffort,
		}
	case "resumed":
		if !state.InApproval {
			return nil, nil
		}
		state.InApproval = false
		return []cliEvent{
			{
				Kind:    "status",
				Payload: map[string]interface{}{"stage": "resumed"},
			},
		}, &cliStateUpdate{
			Status:           "running",
			RemoteControlURL: state.RemoteControlURL,
			ResolvedModel:    state.ResolvedModel,
			ResolvedEffort:   state.ResolvedEffort,
		}
	default:
		return nil, nil
	}
}

func probeTimeoutFromContext(ctx context.Context) time.Duration {
	if deadline, ok := ctx.Deadline(); ok {
		remaining := time.Until(deadline)
		if remaining > 0 {
			return remaining
		}
	}
	return defaultProbeCommandTimeout
}

// Probe checks binary availability and collects normalized model capabilities for a CLI agent.
func (d *CLIDriver) Probe(ctx context.Context, cfg config.AgentConfig) (api.AgentCapability, error) {
	defModel, defEffort := ResolveConfiguredDefaults(d.agentName, cfg)
	if d.adapter == nil {
		return SanitizeAgentCapability(api.AgentCapability{
			Enabled:       cfg.Enabled,
			Available:     false,
			Protocol:      config.AgentProtocolCLI,
			DefaultModel:  defModel,
			DefaultEffort: defEffort,
			CatalogStatus: "fallback",
			Models:        []api.ModelCapability{},
		}), fmt.Errorf("unsupported agent %q", d.agentName)
	}

	available := LookupAgentAvailable(d.agentName, cfg)
	if !available {
		return SanitizeAgentCapability(api.AgentCapability{
			Enabled:       cfg.Enabled,
			Available:     false,
			Protocol:      config.AgentProtocolCLI,
			DefaultModel:  defModel,
			DefaultEffort: defEffort,
			CatalogStatus: "fallback",
			Models:        []api.ModelCapability{},
		}), fmt.Errorf("agent %q command %q not found in PATH", d.agentName, resolveCLIBinary(d.agentName, cfg))
	}

	bin := resolveCLIBinary(d.agentName, cfg)
	env := BuildBaseSanitizedEnv()
	models, cfgModel, cfgEffort, probeOK := d.adapter.ProbeCatalog(ctx, bin, env, cfg)
	if defModel == "" && cfgModel != "" {
		defModel = cfgModel
	}
	if defEffort == "" && cfgEffort != "" {
		defEffort = cfgEffort
	}

	models = MergeConfiguredModels(d.agentName, models, cfg)
	models = SanitizeModelCapabilities(models)
	if len(models) == 0 {
		models = SanitizeModelCapabilities(FallbackModelsForAgent(d.agentName, defModel))
	}

	defModel = TruncateUTF16Units(strings.TrimSpace(defModel), MaxCapabilityDefaultModelLen)
	defEffort = SanitizeCapabilityEffort(defEffort)
	if defModel == "" && len(models) > 0 {
		defModel = models[0].ID
	}
	if defEffort != "" && defModel != "" {
		ApplyActiveModelDefaultEffort(models, defModel, defEffort)
	} else if defEffort == "" && defModel != "" {
		for _, m := range models {
			if m.ID == defModel && m.DefaultEffort != "" {
				defEffort = m.DefaultEffort
				break
			}
		}
	}

	status := "fallback"
	if probeOK {
		status = "ready"
	}

	return SanitizeAgentCapability(api.AgentCapability{
		Enabled:       cfg.Enabled,
		Available:     true,
		Protocol:      config.AgentProtocolCLI,
		DefaultModel:  defModel,
		DefaultEffort: defEffort,
		CatalogStatus: status,
		Models:        models,
	}), nil
}

// Execute runs a single CLI agent invocation with sanitized env, 0700 result sandbox,
// bounded stream parsing, and cross-platform process-group/Job-Object cancellation.
func (d *CLIDriver) Execute(ctx context.Context, spec RunSpec, sink EventSink) Result {
	startedAt := time.Now()
	if d.adapter == nil {
		return Result{
			Status:       "failed",
			DurationMs:   time.Since(startedAt).Milliseconds(),
			ErrorCode:    "AGENT_UNSUPPORTED",
			ErrorMessage: fmt.Sprintf("unsupported agent %q", spec.effectiveAgentName()),
		}
	}

	cmdSpec, err := d.adapter.BuildCommand(spec.Run, spec.AgentConfig)
	if err != nil {
		return Result{
			Status:       "failed",
			DurationMs:   time.Since(startedAt).Milliseconds(),
			ErrorCode:    "AGENT_UNSUPPORTED",
			ErrorMessage: err.Error(),
		}
	}

	resultFile, env, cleanupSandbox, err := prepareRunSandbox(spec)
	if err != nil {
		return Result{
			Status:       "failed",
			DurationMs:   time.Since(startedAt).Milliseconds(),
			ErrorCode:    "SPAWN_FAILED",
			ErrorMessage: err.Error(),
		}
	}
	defer cleanupSandbox()

	timeout := spec.effectiveTimeout()
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	cmd := exec.Command(cmdSpec.Bin, cmdSpec.Args...)
	cmd.Dir = spec.effectiveWorkdir()
	cmd.Env = env
	if cmdSpec.StdinPrompt != "" {
		cmd.Stdin = strings.NewReader(cmdSpec.StdinPrompt)
	}

	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		return Result{
			Status:       "failed",
			DurationMs:   time.Since(startedAt).Milliseconds(),
			ErrorCode:    "SPAWN_FAILED",
			ErrorMessage: err.Error(),
		}
	}
	stderrR, stderrW, err := os.Pipe()
	if err != nil {
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		return Result{
			Status:       "failed",
			DurationMs:   time.Since(startedAt).Milliseconds(),
			ErrorCode:    "SPAWN_FAILED",
			ErrorMessage: err.Error(),
		}
	}
	cmd.Stdout = stdoutW
	cmd.Stderr = stderrW

	proc, err := startManagedProcess(cmd)
	if err != nil {
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		_ = stderrR.Close()
		_ = stderrW.Close()
		return Result{
			Status:       "failed",
			DurationMs:   time.Since(startedAt).Milliseconds(),
			ErrorCode:    "SPAWN_FAILED",
			ErrorMessage: err.Error(),
		}
	}
	defer proc.Close()
	_ = stdoutW.Close()
	_ = stderrW.Close()

	parser := d.adapter.NewParser()
	var mu sync.Mutex
	var rawStdoutLines []string
	var rawStdoutBytes int
	var rawStderrLines []string
	var rawStderrBytes int
	var state cliOutputState

	emitEvent := func(kind string, payload map[string]interface{}) {
		if sink != nil {
			sink.OnEvent(kind, payload)
		}
	}
	emitState := func(st *cliStateUpdate) {
		if sink != nil && st != nil {
			sink.OnState(st.Status, st.RemoteControlURL, st.ResolvedModel, st.ResolvedEffort)
		}
	}

	var wg sync.WaitGroup
	wg.Add(2)

	go func() {
		defer wg.Done()
		_ = ReadLinesBounded(stdoutR, func(line []byte) {
			trimmed := strings.TrimSpace(string(line))
			if trimmed == "" {
				return
			}

			mu.Lock()
			if rawStdoutBytes < maxRawStdoutCaptureBytes {
				rawStdoutLines = append(rawStdoutLines, trimmed)
				rawStdoutBytes += len(trimmed) + 1
			}
			events, stateUpdate, needApprovalProbe := parser.ParseLine(trimmed, &state)
			mu.Unlock()

			if needApprovalProbe && d.adapter.SupportsRemoteControlProbe() {
				probedURL, probedReason := probeRemoteControlURL(ctx, spec.AgentConfig)
				mu.Lock()
				if state.RemoteControlURL == "" {
					state.RemoteControlURL = probedURL
					state.RemoteControlUnavailableReason = probedReason
				}
				curURL := state.RemoteControlURL
				curReason := state.RemoteControlUnavailableReason
				curModel := state.ResolvedModel
				curEffort := state.ResolvedEffort
				mu.Unlock()

				payload := map[string]interface{}{
					"remote_control_url":       curURL,
					"remote_control_available": curURL != "",
				}
				if curURL == "" && curReason != "" {
					payload["reason"] = curReason
					events = append(events, cliEvent{
						Kind: "system",
						Payload: map[string]interface{}{
							"stage":  "remote_control_unavailable",
							"reason": curReason,
						},
					})
				}
				events = append(events, cliEvent{
					Kind:    "approval_needed",
					Payload: payload,
				})
				stateUpdate = &cliStateUpdate{
					Status:           "needs_approval",
					RemoteControlURL: curURL,
					ResolvedModel:    curModel,
					ResolvedEffort:   curEffort,
				}
			}

			for _, ev := range events {
				emitEvent(ev.Kind, ev.Payload)
			}
			emitState(stateUpdate)
		})
	}()

	go func() {
		defer wg.Done()
		_ = ReadLinesBounded(stderrR, func(line []byte) {
			trimmed := strings.TrimSpace(string(line))
			if trimmed == "" {
				return
			}
			mu.Lock()
			if rawStderrBytes < maxRawStderrCaptureBytes {
				sepBytes := 0
				if len(rawStderrLines) > 0 {
					sepBytes = 1
				}
				remaining := maxRawStderrCaptureBytes - rawStderrBytes - sepBytes
				if remaining > 0 {
					captured := trimmed
					if len(captured) > remaining {
						captured = truncateUTF8Bytes(captured, remaining)
					}
					if captured != "" {
						rawStderrLines = append(rawStderrLines, captured)
						rawStderrBytes += len(captured) + sepBytes
					}
				}
			}
			mu.Unlock()
			emitEvent("stderr_warn", map[string]interface{}{"line": truncateStr(trimmed, 1024)})
		})
	}()

	waitDone := make(chan error, 1)
	go func() {
		waitDone <- cmd.Wait()
	}()

	var waitErr error
	killedByContext := false
	select {
	case waitErr = <-waitDone:
	case <-runCtx.Done():
		killedByContext = true
		proc.Kill(5 * time.Second)
		waitErr = <-waitDone
	}

	readersDone := make(chan struct{})
	go func() {
		wg.Wait()
		close(readersDone)
	}()
	select {
	case <-readersDone:
	case <-time.After(2 * time.Second):
		_ = stdoutR.Close()
		_ = stderrR.Close()
		<-readersDone
	}
	_ = stdoutR.Close()
	_ = stderrR.Close()
	durationMs := time.Since(startedAt).Milliseconds()

	mu.Lock()
	defer mu.Unlock()

	outputMD := state.FinalOutput.String()
	if outputMD == "" && state.StreamedText.Len() > 0 {
		outputMD = state.StreamedText.String()
	}
	if outputMD == "" && !state.SawStructured && len(rawStdoutLines) > 0 {
		outputMD = strings.Join(rawStdoutLines, "\n")
	}
	if outputMD == "" && !errors.Is(ctx.Err(), context.Canceled) && len(rawStderrLines) > 0 {
		outputMD = strings.Join(rawStderrLines, "\n")
	}

	if killedByContext {
		if errors.Is(ctx.Err(), context.Canceled) {
			return Result{
				Status:           "cancelled",
				NativeSessionID:  state.NativeSessionID,
				ResolvedModel:    state.ResolvedModel,
				ResolvedEffort:   state.ResolvedEffort,
				RemoteControlURL: state.RemoteControlURL,
				Summary:          buildSummary(outputMD, "Cancelled by user"),
				OutputMD:         outputMD,
				OutputBytes:      len(outputMD),
				DurationMs:       durationMs,
				ErrorCode:        "CANCELLED",
				ErrorMessage:     "Cancelled by hub.abort",
			}
		}
		timeoutSec := int(timeout.Seconds())
		if spec.Run.TimeoutSec > 0 {
			timeoutSec = spec.Run.TimeoutSec
		}
		return Result{
			Status:           "failed",
			NativeSessionID:  state.NativeSessionID,
			ResolvedModel:    state.ResolvedModel,
			ResolvedEffort:   state.ResolvedEffort,
			RemoteControlURL: state.RemoteControlURL,
			Summary:          buildSummary(outputMD, "Execution timed out"),
			OutputMD:         outputMD,
			OutputBytes:      len(outputMD),
			DurationMs:       durationMs,
			ErrorCode:        "RUN_TIMEOUT",
			ErrorMessage:     fmt.Sprintf("Execution exceeded timeout (%ds)", timeoutSec),
		}
	}

	if state.NeedsApproval {
		if state.RemoteControlURL == "" && d.adapter.SupportsRemoteControlProbe() {
			state.RemoteControlURL, state.RemoteControlUnavailableReason = probeRemoteControlURL(ctx, spec.AgentConfig)
		}
		summary := buildSummary(state.FinalOutput.String(), "Waiting for human approval via remote-control")
		if state.RemoteControlURL == "" && state.RemoteControlUnavailableReason != "" {
			if strings.TrimSpace(state.FinalOutput.String()) == "" {
				summary = fmt.Sprintf("Waiting for human approval (remote-control unavailable: %s)", state.RemoteControlUnavailableReason)
			} else {
				summary = truncateStr(fmt.Sprintf("%s (remote-control unavailable: %s)", summary, state.RemoteControlUnavailableReason), 280)
			}
		}
		return Result{
			Status:           "needs_approval",
			NativeSessionID:  state.NativeSessionID,
			ResolvedModel:    state.ResolvedModel,
			ResolvedEffort:   state.ResolvedEffort,
			RemoteControlURL: state.RemoteControlURL,
			Summary:          summary,
			OutputMD:         outputMD,
			OutputBytes:      len(outputMD),
			DurationMs:       durationMs,
		}
	}

	if waitErr != nil {
		errMsg := waitErr.Error()
		if state.ErrorMessage != "" {
			errMsg = state.ErrorMessage
		} else if len(rawStderrLines) > 0 {
			errMsg = rawStderrLines[len(rawStderrLines)-1]
		}
		return Result{
			Status:           "failed",
			NativeSessionID:  state.NativeSessionID,
			ResolvedModel:    state.ResolvedModel,
			ResolvedEffort:   state.ResolvedEffort,
			RemoteControlURL: state.RemoteControlURL,
			Summary:          buildSummary(outputMD, errMsg),
			OutputMD:         outputMD,
			OutputBytes:      len(outputMD),
			DurationMs:       durationMs,
			ErrorCode:        "AGENT_EXIT_NONZERO",
			ErrorMessage:     truncateStr(errMsg, 2000),
		}
	}

	if state.HasError {
		return Result{
			Status:           "failed",
			NativeSessionID:  state.NativeSessionID,
			ResolvedModel:    state.ResolvedModel,
			ResolvedEffort:   state.ResolvedEffort,
			RemoteControlURL: state.RemoteControlURL,
			Summary:          buildSummary(outputMD, state.ErrorMessage),
			OutputMD:         outputMD,
			OutputBytes:      len(outputMD),
			DurationMs:       durationMs,
			ErrorCode:        "AGENT_ERROR",
			ErrorMessage:     truncateStr(state.ErrorMessage, 2000),
		}
	}

	finalSummary := state.Summary
	if finalSummary == "" {
		finalSummary = buildSummary(outputMD, "Completed")
	}

	structuredResult, resultErr := readResultFile(resultFile)

	return Result{
		Status:           "done",
		NativeSessionID:  state.NativeSessionID,
		ResolvedModel:    state.ResolvedModel,
		ResolvedEffort:   state.ResolvedEffort,
		RemoteControlURL: state.RemoteControlURL,
		Summary:          finalSummary,
		OutputMD:         outputMD,
		OutputBytes:      len(outputMD),
		DurationMs:       durationMs,
		StructuredResult: structuredResult,
		ResultError:      resultErr,
	}
}

// RunCommandOutputBounded executes bin in an isolated process group / Job Object and returns stdout within timeout.
func RunCommandOutputBounded(ctx context.Context, timeout time.Duration, env []string, bin string, args ...string) ([]byte, error) {
	if timeout <= 0 {
		timeout = defaultProbeCommandTimeout
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	cmd := exec.Command(bin, args...)
	if len(env) > 0 {
		cmd.Env = env
	}

	var stdout bytes.Buffer
	var stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	proc, err := startManagedProcess(cmd)
	if err != nil {
		return nil, err
	}
	defer proc.Close()

	waitDone := make(chan error, 1)
	go func() {
		waitDone <- cmd.Wait()
	}()

	var waitErr error
	select {
	case waitErr = <-waitDone:
	case <-runCtx.Done():
		proc.Kill(2 * time.Second)
		select {
		case waitErr = <-waitDone:
		case <-time.After(3 * time.Second):
			return nil, runCtx.Err()
		}
		if err := runCtx.Err(); err != nil {
			return nil, err
		}
	}

	if waitErr != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg != "" {
			return stdout.Bytes(), fmt.Errorf("%w: %s", waitErr, msg)
		}
		return stdout.Bytes(), waitErr
	}
	return stdout.Bytes(), nil
}
