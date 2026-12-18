package agydesktop

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
	"github.com/gray0128/agent-hub/internal/runner"
)

func TestAgyDesktopACPHelperProcess(t *testing.T) {
	helperIdx := -1
	for i, arg := range os.Args {
		if arg == "--helper-acp" {
			helperIdx = i
			break
		}
	}
	if helperIdx == -1 {
		return
	}

	fs := flag.NewFlagSet("helper-acp", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	var socketPath, projectsDir string
	var allowSandbox, useDefaultProbe bool
	fs.StringVar(&socketPath, "socket", "", "uds path")
	fs.StringVar(&projectsDir, "projects-dir", "", "projects dir")
	fs.BoolVar(&allowSandbox, "allow-desktop-policy-on-sandbox", false, "allow sandbox")
	fs.BoolVar(&useDefaultProbe, "default-probe", false, "use default ProbeModels")
	if err := fs.Parse(os.Args[helperIdx+1:]); err != nil {
		fmt.Fprintf(os.Stderr, "helper flag parse error: %v\n", err)
		os.Exit(2)
	}

	opts := ACPServerOptions{
		Bridge:                      NewUDSBridgeClient(socketPath),
		Version:                     "test-v1",
		AllowDesktopPolicyOnSandbox: allowSandbox,
		PollInterval:                20 * time.Millisecond,
		NeverStartTimeout:           2 * time.Second,
		IdleGraceWindow:             40 * time.Millisecond,
		ResolveProject: func(cwd string) (runner.AgyProjectMatch, bool) {
			return runner.ResolveAgyProjectFromDir(cwd, projectsDir)
		},
		RunIDFunc: func() string { return strings.TrimSpace(os.Getenv("AHUB_RUN_ID")) },
		Stderr:    os.Stderr,
	}
	if !useDefaultProbe {
		opts.ProbeModels = func(_ context.Context) []api.ModelCapability {
			return runner.FallbackModelsForAgent("agy", config.DefaultAgyModel)
		}
	}
	srv := NewACPServer(opts)
	if err := srv.Serve(context.Background(), os.Stdin, os.Stdout); err != nil {
		fmt.Fprintf(os.Stderr, "helper serve error: %v\n", err)
		os.Exit(1)
	}
	os.Exit(0)
}

type mockDesktopConv struct {
	meta       ConversationMeta
	stepCursor int
}

type mockDesktopBackend struct {
	mu           sync.Mutex
	appDataDir   string
	lsHealthy    bool
	nextID       int
	convs        map[string]*mockDesktopConv
	createCalls  int
	deleteCalls  []string
	sendCalls    []mockSendCall
	onSend       func(b *mockDesktopBackend, convID, projectID, model, prompt string)
}

type mockSendCall struct {
	ConvID    string
	ProjectID string
	Model     string
	Prompt    string
}

func newMockDesktopBackend(appDataDir string) *mockDesktopBackend {
	return &mockDesktopBackend{
		appDataDir: appDataDir,
		lsHealthy:  true,
		convs:      make(map[string]*mockDesktopConv),
	}
}

func (b *mockDesktopBackend) AppDataDir() string { return b.appDataDir }
func (b *mockDesktopBackend) LSVersion() string  { return "hub-test-2.39.0" }

func (b *mockDesktopBackend) HealthCheck(_ context.Context) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.lsHealthy {
		return errors.New("desktop language server unavailable")
	}
	return nil
}

func (b *mockDesktopBackend) CreateConversation(_ context.Context, projectID string, _ []string) (ConversationMeta, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.createCalls++
	b.nextID++
	id := fmt.Sprintf("conv_mock_%d", b.nextID)
	meta := ConversationMeta{
		ID:         id,
		ProjectID:  projectID,
		RunState:   "RUN_STATE_IDLE",
		UpdateTime: time.Now().UTC().Format(time.RFC3339Nano),
	}
	b.convs[id] = &mockDesktopConv{meta: meta}
	return meta, nil
}

func (b *mockDesktopBackend) GetConversation(_ context.Context, convID string) (ConversationMeta, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	c, ok := b.convs[convID]
	if !ok {
		return ConversationMeta{}, ErrConversationNotFound
	}
	return c.meta, nil
}

func (b *mockDesktopBackend) UpdateConversationTitle(_ context.Context, convID, title string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	c, ok := b.convs[convID]
	if !ok {
		return ErrConversationNotFound
	}
	c.meta.Summary = title
	return nil
}

func (b *mockDesktopBackend) DeleteConversation(_ context.Context, convID string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.deleteCalls = append(b.deleteCalls, convID)
	if _, ok := b.convs[convID]; !ok {
		return ErrConversationNotFound
	}
	delete(b.convs, convID)
	return nil
}

func (b *mockDesktopBackend) SendMessageAsUser(_ context.Context, convID, projectID, model, prompt string) error {
	b.mu.Lock()
	c, ok := b.convs[convID]
	if !ok {
		b.mu.Unlock()
		return ErrConversationNotFound
	}
	b.sendCalls = append(b.sendCalls, mockSendCall{
		ConvID:    convID,
		ProjectID: projectID,
		Model:     model,
		Prompt:    prompt,
	})
	c.meta.RunState = "RUN_STATE_RUNNING"
	c.meta.UpdateTime = time.Now().UTC().Format(time.RFC3339Nano)
	handler := b.onSend
	b.mu.Unlock()

	if handler != nil {
		handler(b, convID, projectID, model, prompt)
	}
	return nil
}

func (b *mockDesktopBackend) setRunState(convID, state string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if c, ok := b.convs[convID]; ok {
		c.meta.RunState = state
		c.meta.UpdateTime = time.Now().UTC().Format(time.RFC3339Nano)
	}
}

func (b *mockDesktopBackend) appendTranscriptRow(convID string, row map[string]interface{}) int {
	b.mu.Lock()
	c := b.convs[convID]
	c.stepCursor++
	stepIdx := c.stepCursor
	b.mu.Unlock()

	row["step_index"] = stepIdx
	p := TranscriptPath(b.appDataDir, convID)
	_ = os.MkdirAll(filepath.Dir(p), 0o700)
	f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		panic(err)
	}
	defer f.Close()
	raw, _ := json.Marshal(row)
	_, _ = f.Write(append(raw, '\n'))
	return stepIdx
}

func writeTestAgyProject(t *testing.T, projectsDir, projID, workdir string) {
	t.Helper()
	if err := os.MkdirAll(projectsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	slashed := filepath.ToSlash(workdir)
	if !strings.HasPrefix(slashed, "/") {
		slashed = "/" + slashed
	}
	uri := (&url.URL{Scheme: "file", Path: slashed}).String()
	doc := map[string]interface{}{
		"id":              projID,
		"name":            filepath.Base(workdir),
		"isWorkspaceOnly": false,
		"projectResources": map[string]interface{}{
			"resources": []map[string]interface{}{
				{"folderUri": uri},
			},
		},
	}
	raw, _ := json.MarshalIndent(doc, "", "  ")
	if err := os.WriteFile(filepath.Join(projectsDir, projID+".json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

func newShortUDSTestDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "ahub-ad-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func writeACPHelperWrapper(t *testing.T, dir string) string {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	wrapper := filepath.Join(dir, "acp-helper.sh")
	script := fmt.Sprintf("#!/bin/sh\nexec %q -test.run=^TestAgyDesktopACPHelperProcess$ -- \"$@\"\n", exe)
	if err := os.WriteFile(wrapper, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return wrapper
}

func startTestSidecar(t *testing.T, backend DesktopBackend) (socketPath, registryPath string, stop func()) {
	t.Helper()
	udsDir := newShortUDSTestDir(t)
	socketPath = filepath.Join(udsDir, "bridge.sock")
	registryPath = filepath.Join(t.TempDir(), "managed.json")

	ctx, cancel := context.WithCancel(context.Background())
	readyCh := make(chan struct{})
	doneCh := make(chan error, 1)
	go func() {
		doneCh <- RunSidecar(ctx, SidecarOptions{
			SocketPath:   socketPath,
			RegistryPath: registryPath,
			Backend:      backend,
			Stderr:       os.Stderr,
			OnReady: func(string) {
				close(readyCh)
			},
		})
	}()

	select {
	case <-readyCh:
	case err := <-doneCh:
		t.Fatalf("sidecar exited prematurely: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for sidecar ready")
	}

	stopFn := func() {
		cancel()
		select {
		case <-doneCh:
		case <-time.After(3 * time.Second):
		}
	}
	t.Cleanup(stopFn)
	return socketPath, registryPath, stopFn
}

func TestACPDriverLoopbackWithRealUDSAndTranscript(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix UDS test skipped on windows")
	}
	tmpDir := t.TempDir()
	appDataDir := filepath.Join(tmpDir, "appdata")
	projectsDir := filepath.Join(tmpDir, "projects")
	wsExact := filepath.Join(tmpDir, "repo-main")
	wsSub := filepath.Join(wsExact, "packages", "sub")
	wsUnmatched := filepath.Join(tmpDir, "unmatched-repo")
	for _, d := range []string{appDataDir, wsExact, wsSub, wsUnmatched} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	const projectUUID = "11111111-2222-3333-4444-555555555555"
	writeTestAgyProject(t, projectsDir, projectUUID, wsExact)

	backend := newMockDesktopBackend(appDataDir)
	backend.onSend = func(b *mockDesktopBackend, convID, _, model, prompt string) {
		switch {
		case strings.Contains(prompt, "ASK_QUESTION_FLOW"):
			b.appendTranscriptRow(convID, map[string]interface{}{
				"type":    "USER_INPUT",
				"status":  "DONE",
				"content": prompt,
			})
			b.appendTranscriptRow(convID, map[string]interface{}{
				"type":   "PLANNER_RESPONSE",
				"status": "DONE",
				"model":  model,
				"tool_calls": []map[string]interface{}{
					{
						"name": "ask_question",
						"args": map[string]interface{}{
							"questions": []map[string]string{{"question": "Proceed with deploy?"}},
						},
					},
				},
			})
			// Probe 4: runState stays RUN_STATE_RUNNING while waiting for user answer
			go func() {
				time.Sleep(150 * time.Millisecond)
				b.appendTranscriptRow(convID, map[string]interface{}{
					"type":    "USER_INPUT",
					"status":  "DONE",
					"content": "Yes, proceed",
				})
				b.appendTranscriptRow(convID, map[string]interface{}{
					"type":    "PLANNER_RESPONSE",
					"status":  "DONE",
					"model":   model,
					"content": "ASK_RESOLVED_DONE",
				})
				b.setRunState(convID, "RUN_STATE_IDLE")
			}()

		case strings.Contains(prompt, "CANCEL_FLOW"):
			b.appendTranscriptRow(convID, map[string]interface{}{
				"type":    "USER_INPUT",
				"status":  "DONE",
				"content": prompt,
			})
			// Stay running until cancelled

		default:
			go func() {
				b.appendTranscriptRow(convID, map[string]interface{}{
					"type":    "USER_INPUT",
					"status":  "DONE",
					"content": prompt,
				})
				b.appendTranscriptRow(convID, map[string]interface{}{
					"type":    "PLANNER_RESPONSE",
					"status":  "DONE",
					"model":   model,
					"content": "RESP_FOR:" + model + ":" + prompt,
					"tool_calls": []map[string]interface{}{
						{"name": "run_command", "args": map[string]string{"CommandLine": "git status"}},
					},
				})
				// Probe 3: PLANNER_RESPONSE:DONE lands before RUN_STATE_IDLE
				time.Sleep(60 * time.Millisecond)
				b.setRunState(convID, "RUN_STATE_IDLE")
			}()
		}
	}

	sockPath, regPath, stopSidecar := startTestSidecar(t, backend)
	wrapper := writeACPHelperWrapper(t, tmpDir)
	drv := runner.NewACPDriver(AgentName)
	agentCfg := config.AgentConfig{
		Enabled:      true,
		Protocol:     config.AgentProtocolACP,
		Command:      wrapper,
		Args:         []string{"--helper-acp", "--socket", sockPath, "--projects-dir", projectsDir},
		DefaultModel: DefaultModelSpec,
	}

	// 1. Probe succeeds with zero CreateConversation calls
	cap1, _, err := drv.ProbeWithInfo(context.Background(), agentCfg)
	if err != nil {
		t.Fatalf("ProbeWithInfo failed: %v", err)
	}
	if !cap1.Available || cap1.CatalogStatus != "ready" || len(cap1.Models) == 0 || cap1.DefaultModel != "gemini-4-hydrogen" || cap1.DefaultEffort != "high" {
		t.Fatalf("unexpected Probe capability: %+v", cap1)
	}
	backend.mu.Lock()
	createsAfterProbe := backend.createCalls
	backend.mu.Unlock()
	if createsAfterProbe != 0 {
		t.Fatalf("expected 0 CreateConversation calls during Probe, got %d", createsAfterProbe)
	}

	// 2. When LS health fails, Probe marks Available=false
	backend.mu.Lock()
	backend.lsHealthy = false
	backend.mu.Unlock()
	capUnhealthy, _, err := drv.ProbeWithInfo(context.Background(), agentCfg)
	if err == nil || capUnhealthy.Available {
		t.Fatalf("expected probe failure when LS unhealthy, got cap=%+v err=%v", capUnhealthy, err)
	}
	backend.mu.Lock()
	backend.lsHealthy = true
	backend.mu.Unlock()

	// 3. Sandbox=true default fails closed, rolls back empty placeholder, and returns empty NativeSessionID
	sbxRes := drv.Execute(context.Background(), runner.RunSpec{
		Run: api.RunRecord{
			ID:         "run_sbx_fail",
			Agent:      AgentName,
			Workdir:    wsExact,
			Sandbox:    true,
			Prompt:     "Should reject",
			TimeoutSec: 15,
		},
		AgentName:   AgentName,
		AgentConfig: agentCfg,
		Workdir:     wsExact,
	}, nil)
	if sbxRes.Status != "failed" || sbxRes.ErrorCode != "SANDBOX_UNSUPPORTED" {
		t.Fatalf("expected failed/SANDBOX_UNSUPPORTED, got %+v", sbxRes)
	}
	if sbxRes.NativeSessionID != "" {
		t.Fatalf("expected empty NativeSessionID after sandbox rejection, got %q", sbxRes.NativeSessionID)
	}
	backend.mu.Lock()
	delCount := len(backend.deleteCalls)
	sendCount := len(backend.sendCalls)
	backend.mu.Unlock()
	if delCount != 1 || sendCount != 0 {
		t.Fatalf("expected 1 placeholder delete and 0 sends on sandbox rejection, got del=%d send=%d", delCount, sendCount)
	}

	// 4. Turn 1 with neon@low + exact project match + streaming events + managed registry cooldown
	var eventsTurn1 []string
	res1 := drv.Execute(context.Background(), runner.RunSpec{
		Run: api.RunRecord{
			ID:         "run_turn_1",
			Agent:      AgentName,
			Workdir:    wsExact,
			Model:      "neon",
			Effort:     "low",
			Sandbox:    false,
			Prompt:     "TURN_1_HELLO",
			TimeoutSec: 15,
		},
		AgentName:   AgentName,
		AgentConfig: agentCfg,
		Workdir:     wsExact,
	}, runner.SinkFromCallbacks(runner.Callbacks{
		OnEvent: func(kind string, payload map[string]interface{}) {
			eventsTurn1 = append(eventsTurn1, kind)
		},
	}))
	if res1.Status != "done" || res1.NativeSessionID == "" {
		t.Fatalf("Turn 1 failed: %+v", res1)
	}
	if !strings.Contains(res1.OutputMD, "RESP_FOR:gemini-4-neon-low:TURN_1_HELLO") {
		t.Fatalf("unexpected Turn 1 OutputMD: %q", res1.OutputMD)
	}
	if !IsConversationSuppressed(regPath, res1.NativeSessionID, time.Now()) {
		t.Fatalf("expected conversation %s to be in post-turn cooldown", res1.NativeSessionID)
	}

	// Refusing to delete already-sent conversation over UDS (must return 409)
	udsClient := NewUDSBridgeClient(sockPath)
	delSentErr := udsClient.DeletePlaceholder(context.Background(), res1.NativeSessionID)
	var httpErr *BridgeHTTPError
	if !errors.As(delSentErr, &httpErr) || httpErr.Status != http.StatusConflict {
		t.Fatalf("expected 409 Conflict when deleting already-sent conversation, got %v", delSentErr)
	}

	// 5. Turn 2 continuation (session/load) with compound model gemini-4-neon-low and no replay of Turn 1
	convID := res1.NativeSessionID
	res2 := drv.Execute(context.Background(), runner.RunSpec{
		Run: api.RunRecord{
			ID:              "run_turn_2",
			Agent:           AgentName,
			Workdir:         wsExact,
			Model:           "gemini-4-neon-low",
			Sandbox:         false,
			NativeSessionID: &convID,
			Prompt:          "TURN_2_CONTINUE",
			TimeoutSec:      15,
		},
		AgentName:   AgentName,
		AgentConfig: agentCfg,
		Workdir:     wsExact,
	}, nil)
	if res2.Status != "done" || res2.NativeSessionID != convID {
		t.Fatalf("Turn 2 failed: %+v", res2)
	}
	if strings.Contains(res2.OutputMD, "TURN_1_HELLO") || !strings.Contains(res2.OutputMD, "RESP_FOR:gemini-4-neon-low:TURN_2_CONTINUE") {
		t.Fatalf("expected Turn 2 OutputMD to contain only Turn 2 response, got %q", res2.OutputMD)
	}

	// 6. Ancestor directory injects [ahub workdir: <wsSub>] and unmatched fails closed
	resSub := drv.Execute(context.Background(), runner.RunSpec{
		Run: api.RunRecord{
			ID:         "run_sub_1",
			Agent:      AgentName,
			Workdir:    wsSub,
			Model:      "gemini-pro-orchestrator",
			Sandbox:    false,
			Prompt:     "SUB_WORK",
			TimeoutSec: 15,
		},
		AgentName:   AgentName,
		AgentConfig: agentCfg,
		Workdir:     wsSub,
	}, nil)
	if resSub.Status != "done" {
		t.Fatalf("ancestor workdir run failed: %+v", resSub)
	}
	if !strings.Contains(resSub.OutputMD, "RESP_FOR:gemini-pro-orchestrator:[ahub workdir: "+wsSub+"]") {
		t.Fatalf("expected ancestor workdir prefix + orchestrator model, got %q", resSub.OutputMD)
	}

	resUnmatched := drv.Execute(context.Background(), runner.RunSpec{
		Run: api.RunRecord{
			ID:         "run_unmatched",
			Agent:      AgentName,
			Workdir:    wsUnmatched,
			Sandbox:    false,
			Prompt:     "NO_PROJ",
			TimeoutSec: 15,
		},
		AgentName:   AgentName,
		AgentConfig: agentCfg,
		Workdir:     wsUnmatched,
	}, nil)
	if resUnmatched.Status != "failed" {
		t.Fatalf("expected unmatched workdir to fail closed, got %+v", resUnmatched)
	}

	// 7. ask_question blocking state emits waiting_input + stderr_warn, then continues until user responds
	var sawWaitingInput bool
	var sawAskHint bool
	resAsk := drv.Execute(context.Background(), runner.RunSpec{
		Run: api.RunRecord{
			ID:         "run_ask",
			Agent:      AgentName,
			Workdir:    wsExact,
			Sandbox:    false,
			Prompt:     "ASK_QUESTION_FLOW",
			TimeoutSec: 15,
		},
		AgentName:   AgentName,
		AgentConfig: agentCfg,
		Workdir:     wsExact,
	}, runner.SinkFromCallbacks(runner.Callbacks{
		OnEvent: func(kind string, payload map[string]interface{}) {
			if kind == "status" && payload["stage"] == "tool_result" && payload["status"] == "waiting_input" {
				sawWaitingInput = true
			}
			if kind == "stderr_warn" {
				if line, _ := payload["line"].(string); strings.Contains(line, "Proceed with deploy?") {
					sawAskHint = true
				}
			}
		},
	}))
	if resAsk.Status != "done" || !sawWaitingInput || !sawAskHint || !strings.Contains(resAsk.OutputMD, "ASK_RESOLVED_DONE") {
		t.Fatalf("ask_question flow mismatch: res=%+v sawWaiting=%v sawAskHint=%v", resAsk, sawWaitingInput, sawAskHint)
	}

	// 8. --allow-desktop-policy-on-sandbox permits sandbox=true
	allowCfg := agentCfg
	allowCfg.Args = append(append([]string(nil), agentCfg.Args...), "--allow-desktop-policy-on-sandbox")
	resAllow := drv.Execute(context.Background(), runner.RunSpec{
		Run: api.RunRecord{
			ID:         "run_sbx_allow",
			Agent:      AgentName,
			Workdir:    wsExact,
			Sandbox:    true,
			Prompt:     "ALLOW_SBX",
			TimeoutSec: 15,
		},
		AgentName:   AgentName,
		AgentConfig: allowCfg,
		Workdir:     wsExact,
	}, nil)
	if resAllow.Status != "done" || !strings.Contains(resAllow.OutputMD, "ALLOW_SBX") {
		t.Fatalf("expected sandbox=true with allow flag to succeed, got %+v", resAllow)
	}

	// 9. Cancellation triggers best-effort detach
	cancelCtx, cancelRun := context.WithCancel(context.Background())
	go func() {
		time.Sleep(150 * time.Millisecond)
		cancelRun()
	}()
	resCancel := drv.Execute(cancelCtx, runner.RunSpec{
		Run: api.RunRecord{
			ID:         "run_cancel",
			Agent:      AgentName,
			Workdir:    wsExact,
			Sandbox:    false,
			Prompt:     "CANCEL_FLOW",
			TimeoutSec: 15,
		},
		AgentName:   AgentName,
		AgentConfig: agentCfg,
		Workdir:     wsExact,
	}, nil)
	if resCancel.Status != "cancelled" || resCancel.NativeSessionID == "" {
		t.Fatalf("expected cancelled with NativeSessionID, got %+v", resCancel)
	}

	stopSidecar()
	if _, err := os.Lstat(sockPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected sidecar shutdown to remove UDS socket, stat err=%v", err)
	}
}

func TestTranscriptStreamingAndLSClientSanitization(t *testing.T) {
	dir := t.TempDir()
	tp := filepath.Join(dir, "transcript.jsonl")
	content := strings.Join([]string{
		`{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"hi"}`,
		`{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon-low","content":"hello","tool_calls":[{"name":"read_file","args":{"AbsolutePath":"/tmp/a"}}]}`,
		`{"step_index":3,"type":"PLANNER_RESPONSE","status":"RUNNING","content":"partial`, // incomplete trailing JSON line
	}, "\n")
	if err := os.WriteFile(tp, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	steps, maxStep, err := ReadTranscriptSteps(tp, 1)
	if err != nil {
		t.Fatalf("ReadTranscriptSteps failed: %v", err)
	}
	if maxStep != 2 || len(steps) != 1 || steps[0].StepIndex != 2 || len(steps[0].ToolCalls) != 1 || steps[0].ToolCalls[0].Summary != "/tmp/a" {
		t.Fatalf("unexpected transcript parse result: max=%d steps=%+v", maxStep, steps)
	}

	client := &DesktopLSClient{csrfToken: "super_secret_csrf_token_123456"}
	sanitized := client.sanitizeText("failed with token super_secret_csrf_token_123456 and ahub_cli_secret999")
	if strings.Contains(sanitized, "super_secret_csrf_token_123456") || strings.Contains(sanitized, "ahub_cli_secret999") {
		t.Fatalf("secret leaked in sanitized text: %q", sanitized)
	}
}

func TestUnusedExecHelperGuard(t *testing.T) {
	// Sanity check that helper binary path exists cleanly.
	if _, err := exec.LookPath("sh"); err != nil && runtime.GOOS != "windows" {
		t.Fatalf("sh missing: %v", err)
	}
}

func TestAgyDesktopDefaultInitializeNeverSpawnsAgyCLI(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix UDS and shell PATH test skipped on windows")
	}

	tmpDir := t.TempDir()
	fakeBinDir := filepath.Join(tmpDir, "bin")
	appDataDir := filepath.Join(tmpDir, "appdata")
	projectsDir := filepath.Join(tmpDir, "projects")
	wsExact := filepath.Join(tmpDir, "repo-main")
	for _, d := range []string{fakeBinDir, appDataDir, wsExact} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	markerFile := filepath.Join(tmpDir, "agy-spawned.log")
	fakeAgy := filepath.Join(fakeBinDir, "agy")
	fakeScript := "#!/bin/sh\necho \"spawned $*\" >> \"" + markerFile + "\"\nprintf 'gemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)\\n'\n"
	if err := os.WriteFile(fakeAgy, []byte(fakeScript), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", fakeBinDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	const projectUUID = "22222222-3333-4444-5555-666666666666"
	writeTestAgyProject(t, projectsDir, projectUUID, wsExact)

	backend := newMockDesktopBackend(appDataDir)
	backend.onSend = func(b *mockDesktopBackend, convID, _, model, prompt string) {
		go func() {
			b.appendTranscriptRow(convID, map[string]interface{}{
				"type":    "USER_INPUT",
				"status":  "DONE",
				"content": prompt,
			})
			b.appendTranscriptRow(convID, map[string]interface{}{
				"type":    "PLANNER_RESPONSE",
				"status":  "DONE",
				"model":   model,
				"content": "OK:" + model,
			})
			b.setRunState(convID, "RUN_STATE_IDLE")
		}()
	}

	sockPath, _, _ := startTestSidecar(t, backend)

	wrapper := writeACPHelperWrapper(t, tmpDir)
	drv := runner.NewACPDriver(AgentName)
	agentCfg := config.AgentConfig{
		Enabled:      true,
		Protocol:     config.AgentProtocolACP,
		Command:      wrapper,
		Args:         []string{"--helper-acp", "--default-probe", "--socket", sockPath, "--projects-dir", projectsDir},
		DefaultModel: DefaultModelSpec,
	}

	// 1. Probe (initialize) must not spawn agy CLI and must still expose the Antigravity model family.
	cap, _, err := drv.ProbeWithInfo(context.Background(), agentCfg)
	if err != nil {
		t.Fatalf("ProbeWithInfo failed: %v", err)
	}
	if raw, readErr := os.ReadFile(markerFile); readErr == nil {
		t.Fatalf("expected zero agy CLI executions during agy-desktop Probe, got:\n%s", string(raw))
	} else if !errors.Is(readErr, os.ErrNotExist) {
		t.Fatalf("unexpected error checking agy marker file: %v", readErr)
	}
	if !cap.Available || cap.CatalogStatus != "ready" || len(cap.Models) == 0 {
		t.Fatalf("unexpected capability from default agy-desktop probe: %+v", cap)
	}
	if cap.Models[0].ID != "gemini-4-hydrogen" {
		t.Fatalf("expected first fallback model gemini-4-hydrogen, got %q", cap.Models[0].ID)
	}
	gotIDs := make(map[string]bool, len(cap.Models))
	for _, m := range cap.Models {
		gotIDs[m.ID] = true
	}
	for _, wantID := range []string{
		"gemini-4-hydrogen",
		"gemini-4-carbon",
		"gemini-4-argon",
		"gemini-4-neon",
		"gemini-3.8-flash",
		"claude-opus-5-5",
		"claude-sonnet-5-5",
		"gemini-pro-orchestrator",
	} {
		if !gotIDs[wantID] {
			t.Fatalf("expected default agy-desktop catalog to include %q, got %+v", wantID, cap.Models)
		}
	}

	// 2. Execute (initialize + session/new + session/prompt) must also not spawn agy CLI.
	res := drv.Execute(context.Background(), runner.RunSpec{
		Run: api.RunRecord{
			ID:         "run_no_agy_spawn",
			Agent:      AgentName,
			Workdir:    wsExact,
			Sandbox:    false,
			Prompt:     "hello",
			TimeoutSec: 15,
		},
		AgentName:   AgentName,
		AgentConfig: agentCfg,
		Workdir:     wsExact,
	}, nil)
	if res.Status != "done" {
		t.Fatalf("expected Execute done, got %+v", res)
	}

	if raw, err := os.ReadFile(markerFile); err == nil {
		t.Fatalf("expected zero agy CLI executions during agy-desktop Probe and Execute, got:\n%s", string(raw))
	} else if !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected error checking agy marker file: %v", err)
	}
}
