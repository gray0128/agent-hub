package runner

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

// TestACPHelperProcess runs a deterministic JSON-RPC 2.0 ACP mock server when invoked
// as a subprocess with GO_WANT_ACP_MOCK_SERVER=1. Works cross-platform with zero external tools.
func TestACPHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_ACP_MOCK_SERVER") != "1" {
		return
	}
	mode := os.Getenv("ACP_MOCK_MODE")
	logPath := os.Getenv("ACP_MOCK_LOG")
	pidPath := os.Getenv("ACP_MOCK_GRANDCHILD_PID")

	logEvent := func(entry map[string]interface{}) {
		if logPath == "" {
			return
		}
		b, _ := json.Marshal(entry)
		f, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
		if err == nil {
			_, _ = f.Write(append(b, '\n'))
			_ = f.Close()
		}
	}

	writeLine := func(v interface{}) {
		b, _ := json.Marshal(v)
		_, _ = os.Stdout.Write(append(b, '\n'))
	}

	if mode == "env_dump" {
		logEvent(map[string]interface{}{
			"event":            "env",
			"ahub_token":       os.Getenv("AHUB_TOKEN"),
			"ahub_run_id":      os.Getenv("AHUB_RUN_ID"),
			"ahub_thread_id":   os.Getenv("AHUB_THREAD_ID"),
			"ahub_root_run_id": os.Getenv("AHUB_ROOT_RUN_ID"),
			"ahub_depth":       os.Getenv("AHUB_DEPTH"),
			"ahub_result_file": os.Getenv("AHUB_RESULT_FILE"),
		})
	}

	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)

	var pendingPermPromptID json.RawMessage
	var activeSessionID string

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var msg acpRPCMessage
		if err := json.Unmarshal([]byte(line), &msg); err != nil {
			continue
		}

		// Handle response to our server-to-client permission request
		if msg.Method == "" && len(msg.ID) > 0 && len(pendingPermPromptID) > 0 {
			logEvent(map[string]interface{}{
				"event":  "permission_response",
				"result": json.RawMessage(msg.Result),
			})
			writeLine(map[string]interface{}{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]interface{}{
					"sessionId": activeSessionID,
					"update": map[string]interface{}{
						"sessionUpdate": "agent_message_chunk",
						"content":       map[string]interface{}{"type": "text", "text": "Permission flow handled: " + string(msg.Result)},
					},
				},
			})
			writeLine(map[string]interface{}{
				"jsonrpc": "2.0",
				"id":      pendingPermPromptID,
				"result":  map[string]interface{}{"stopReason": "end_turn"},
			})
			pendingPermPromptID = nil
			continue
		}

		logEvent(map[string]interface{}{
			"event":  "rpc_in",
			"method": msg.Method,
			"params": json.RawMessage(msg.Params),
		})

		switch msg.Method {
		case "initialize":
			if mode == "init_error" {
				writeLine(map[string]interface{}{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"error":   map[string]interface{}{"code": -32000, "message": "init rejected"},
				})
				os.Exit(0)
			}
			writeLine(map[string]interface{}{
				"jsonrpc": "2.0",
				"id":      msg.ID,
				"result": map[string]interface{}{
					"protocolVersion": 1,
					"agentInfo": map[string]interface{}{
						"name":    "MockACP",
						"version": "1.2.3",
					},
					"agentCapabilities": map[string]interface{}{
						"loadSession": true,
					},
					"models": map[string]interface{}{
						"currentModelId": "mock/model-alpha",
						"availableModels": []map[string]interface{}{
							{"id": "mock/model-alpha", "name": "Mock Alpha"},
							{"id": "mock/model-beta", "name": "Mock Beta"},
						},
					},
				},
			})

		case "session/new":
			activeSessionID = "ses_new_001"
			writeLine(map[string]interface{}{
				"jsonrpc": "2.0",
				"id":      msg.ID,
				"result": map[string]interface{}{
					"sessionId": activeSessionID,
					"configOptions": []map[string]interface{}{
						{
							"id":           "model",
							"name":         "Model",
							"category":     "model",
							"type":         "select",
							"currentValue": "mock/model-alpha",
						},
					},
				},
			})

		case "session/load":
			var p struct {
				SessionID string `json:"sessionId"`
			}
			_ = json.Unmarshal(msg.Params, &p)
			activeSessionID = p.SessionID
			writeLine(map[string]interface{}{
				"jsonrpc": "2.0",
				"id":      msg.ID,
				"result": map[string]interface{}{
					"sessionId": activeSessionID,
				},
			})

		case "session/set_config_option":
			writeLine(map[string]interface{}{
				"jsonrpc": "2.0",
				"id":      msg.ID,
				"result":  map[string]interface{}{},
			})

		case "session/cancel":
			logEvent(map[string]interface{}{"event": "session_cancel_received"})
			if mode == "cancel_stubborn" {
				// Intentionally ignore cancel to exercise process-group kill
				continue
			}
			os.Exit(0)

		case "session/prompt":
			if mode == "permission" {
				pendingPermPromptID = append(json.RawMessage(nil), msg.ID...)
				writeLine(map[string]interface{}{
					"jsonrpc": "2.0",
					"id":      99,
					"method":  "session/request_permission",
					"params": map[string]interface{}{
						"sessionId": activeSessionID,
						"toolCall": map[string]interface{}{
							"toolCallId": "tc_perm_1",
							"title":      "run_shell",
							"kind":       "execute",
						},
						"options": []map[string]interface{}{
							{"optionId": "allow-once", "name": "Allow once", "kind": "allow_once"},
							{"optionId": "reject-once", "name": "Reject once", "kind": "reject_once"},
						},
					},
				})
				continue
			}

			if mode == "cancel_clean" || mode == "cancel_stubborn" {
				if mode == "cancel_stubborn" && pidPath != "" && runtime.GOOS != "windows" {
					gc := exec.Command("sleep", "30")
					if err := gc.Start(); err == nil {
						_ = os.WriteFile(pidPath, []byte(strconv.Itoa(gc.Process.Pid)), 0o600)
					}
				}
				writeLine(map[string]interface{}{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]interface{}{
						"sessionId": activeSessionID,
						"update": map[string]interface{}{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]interface{}{"type": "text", "text": "Partial ACP text"},
						},
					},
				})
				// Block waiting for session/cancel or kill
				continue
			}

			// Normal streaming turn with all ACP update types + AHUB_RESULT_FILE write
			writeLine(map[string]interface{}{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]interface{}{
					"sessionId": activeSessionID,
					"update": map[string]interface{}{
						"sessionUpdate": "agent_thought_chunk",
						"content":       map[string]interface{}{"type": "text", "text": "Analyzing repository"},
					},
				},
			})
			writeLine(map[string]interface{}{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]interface{}{
					"sessionId": activeSessionID,
					"update": map[string]interface{}{
						"sessionUpdate": "plan",
						"entries":       []map[string]interface{}{{"content": "Step 1", "status": "in_progress"}},
					},
				},
			})
			writeLine(map[string]interface{}{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]interface{}{
					"sessionId": activeSessionID,
					"update": map[string]interface{}{
						"sessionUpdate": "current_mode_update",
						"currentModeId": "code",
					},
				},
			})
			writeLine(map[string]interface{}{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]interface{}{
					"sessionId": activeSessionID,
					"update": map[string]interface{}{
						"sessionUpdate": "tool_call",
						"toolCallId":    "tc_1",
						"title":         "bash",
						"kind":          "execute",
						"status":        "in_progress",
						"rawInput":      map[string]interface{}{"command": "go test ./..."},
					},
				},
			})
			writeLine(map[string]interface{}{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]interface{}{
					"sessionId": activeSessionID,
					"update": map[string]interface{}{
						"sessionUpdate": "tool_call_update",
						"toolCallId":    "tc_1",
						"title":         "bash",
						"status":        "completed",
					},
				},
			})
			writeLine(map[string]interface{}{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]interface{}{
					"sessionId": activeSessionID,
					"update": map[string]interface{}{
						"sessionUpdate": "agent_message_chunk",
						"content":       map[string]interface{}{"type": "text", "text": "Hello from "},
					},
				},
			})
			writeLine(map[string]interface{}{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]interface{}{
					"sessionId": activeSessionID,
					"update": map[string]interface{}{
						"sessionUpdate": "agent_message_chunk",
						"content":       map[string]interface{}{"type": "text", "text": "ACP driver!"},
					},
				},
			})

			if rf := os.Getenv("AHUB_RESULT_FILE"); rf != "" {
				_ = os.WriteFile(rf, []byte(`{"acp_ok":true,"items":[1,2]}`), 0o600)
			}

			writeLine(map[string]interface{}{
				"jsonrpc": "2.0",
				"id":      msg.ID,
				"result":  map[string]interface{}{"stopReason": "end_turn"},
			})
		}
	}
	os.Exit(0)
}

func writeACPMockWrapper(t *testing.T, dir, mode, logPath, gcPIDPath string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("shell wrapper test skipped on windows")
	}
	testBin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	wrapper := filepath.Join(dir, "mock-acp-"+mode+".sh")
	script := fmt.Sprintf(`#!/usr/bin/env bash
export GO_WANT_ACP_MOCK_SERVER=1
export ACP_MOCK_MODE=%q
export ACP_MOCK_LOG=%q
export ACP_MOCK_GRANDCHILD_PID=%q
exec %q -test.run=^TestACPHelperProcess$
`, mode, logPath, gcPIDPath, testBin)
	if err := os.WriteFile(wrapper, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return wrapper
}

func TestACPDriverProbeSuccessAndErrors(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("wrapper test skipped on windows")
	}
	t.Parallel()
	tmpDir := t.TempDir()
	okWrapper := writeACPMockWrapper(t, tmpDir, "ok", "", "")
	errWrapper := writeACPMockWrapper(t, tmpDir, "init_error", "", "")

	driver := NewACPDriver("opencode")
	cap, info, err := driver.ProbeWithInfo(context.Background(), config.AgentConfig{
		Enabled:  true,
		Protocol: config.AgentProtocolACP,
		Command:  okWrapper,
	})
	if err != nil {
		t.Fatalf("ACPDriver.ProbeWithInfo failed: %v", err)
	}
	if !cap.Available || !cap.Enabled || cap.Protocol != config.AgentProtocolACP || cap.CatalogStatus != "ready" {
		t.Fatalf("unexpected ACP capability: %+v", cap)
	}
	if info.ProtocolVersion != 1 || info.AgentName != "MockACP" || info.AgentVersion != "1.2.3" || !info.LoadSession {
		t.Fatalf("unexpected ACP initialize info: %+v", info)
	}
	if cap.DefaultModel != "mock/model-alpha" || len(cap.Models) != 2 {
		t.Fatalf("expected 2 models with default mock/model-alpha, got %+v", cap)
	}

	// Failed initialize returns fallback capability with Available=false and error.
	failCap, err := driver.Probe(context.Background(), config.AgentConfig{
		Enabled:  true,
		Protocol: config.AgentProtocolACP,
		Command:  errWrapper,
	})
	if err == nil {
		t.Fatalf("expected error on initialize failure")
	}
	if failCap.Available || failCap.Protocol != config.AgentProtocolACP || failCap.CatalogStatus != "fallback" {
		t.Fatalf("unexpected fallback cap on init error: %+v", failCap)
	}

	// Missing binary returns fallback capability with Available=false and error.
	missingCap, err := driver.Probe(context.Background(), config.AgentConfig{
		Enabled:  true,
		Protocol: config.AgentProtocolACP,
		Command:  filepath.Join(tmpDir, "does-not-exist-acp-bin"),
	})
	if err == nil || missingCap.Available || missingCap.Protocol != config.AgentProtocolACP {
		t.Fatalf("expected missing binary probe failure, got cap=%+v err=%v", missingCap, err)
	}
}

func TestACPDriverExecuteNewSessionResumeEnvAndResultFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("wrapper test skipped on windows")
	}
	t.Setenv("AHUB_TOKEN", "ahub_adm_must_be_stripped_in_acp")

	tmpDir := t.TempDir()
	workdir := filepath.Join(tmpDir, "repo")
	if err := os.MkdirAll(workdir, 0o755); err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(tmpDir, "acp.log")
	wrapper := writeACPMockWrapper(t, tmpDir, "env_dump", logPath, "")

	var mu sync.Mutex
	var events []capturedEvent
	cfg := config.AgentConfig{Enabled: true, Protocol: config.AgentProtocolACP, Command: wrapper}
	driver := DriverFor("opencode", cfg)

	res := driver.Execute(context.Background(), RunSpec{
		Run: api.RunRecord{
			ID:         "run_acp_1",
			ThreadID:   "thr_acp_1",
			RootRunID:  "run_acp_1",
			Depth:      1,
			Agent:      "opencode",
			Workdir:    workdir,
			Sandbox:    true,
			Prompt:     "Run checks",
			TimeoutSec: 15,
		},
		AgentName:   "opencode",
		AgentConfig: cfg,
		Workdir:     workdir,
		HubURL:      "https://ahub.bobocai.win",
	}, SinkFromCallbacks(Callbacks{
		OnEvent: func(kind string, payload map[string]interface{}) {
			mu.Lock()
			events = append(events, capturedEvent{kind: kind, payload: payload})
			mu.Unlock()
		},
	}))

	if res.Status != "done" || res.ResultError != "" {
		t.Fatalf("expected done with no ResultError, got %+v", res)
	}
	if res.NativeSessionID != "ses_new_001" {
		t.Fatalf("expected NativeSessionID ses_new_001, got %q", res.NativeSessionID)
	}
	if res.ResolvedModel != "mock/model-alpha" {
		t.Fatalf("expected ResolvedModel mock/model-alpha, got %q", res.ResolvedModel)
	}
	if res.OutputMD != "Hello from ACP driver!" {
		t.Fatalf("expected streamed output 'Hello from ACP driver!', got %q", res.OutputMD)
	}
	if string(res.StructuredResult) != `{"acp_ok":true,"items":[1,2]}` {
		t.Fatalf("unexpected StructuredResult: %s", string(res.StructuredResult))
	}

	// Verify all emitted event kinds are valid WS RunEventItem kinds and expected stages arrived.
	validKinds := map[string]bool{
		"status": true, "tool_use": true, "turn_end": true,
		"approval_needed": true, "stderr_warn": true, "system": true,
	}
	seenStages := map[string]bool{}
	seenToolUse := false
	seenTurnEnd := false
	for _, ev := range events {
		if !validKinds[ev.kind] {
			t.Fatalf("emitted invalid RunEventItem kind %q", ev.kind)
		}
		if st, _ := ev.payload["stage"].(string); st != "" {
			seenStages[st] = true
		}
		if ev.kind == "tool_use" && ev.payload["tool"] == "bash" && ev.payload["command"] == "go test ./..." {
			seenToolUse = true
		}
		if ev.kind == "turn_end" && ev.payload["stop_reason"] == "end_turn" {
			seenTurnEnd = true
		}
	}
	for _, stage := range []string{"acp_initialized", "session", "thought", "plan", "current_mode_update", "tool_result", "text_delta"} {
		if !seenStages[stage] {
			t.Fatalf("missing expected ACP stage %q in events: %+v", stage, events)
		}
	}
	if !seenToolUse || !seenTurnEnd {
		t.Fatalf("expected tool_use and turn_end events, got %+v", events)
	}

	// Verify sanitized env stripped AHUB_TOKEN, injected lineage + AHUB_RESULT_FILE, and temp dir was cleaned up.
	logRaw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	var observedRF string
	for _, line := range strings.Split(strings.TrimSpace(string(logRaw)), "\n") {
		var rec map[string]interface{}
		if json.Unmarshal([]byte(line), &rec) == nil && rec["event"] == "env" {
			if rec["ahub_token"] != "" {
				t.Fatalf("AHUB_TOKEN leaked into ACP child env: %+v", rec)
			}
			if rec["ahub_run_id"] != "run_acp_1" || rec["ahub_thread_id"] != "thr_acp_1" || rec["ahub_root_run_id"] != "run_acp_1" || rec["ahub_depth"] != "1" {
				t.Fatalf("lineage env mismatch in ACP child: %+v", rec)
			}
			observedRF, _ = rec["ahub_result_file"].(string)
		}
	}
	if observedRF == "" || !strings.Contains(observedRF, "ahub-result-") {
		t.Fatalf("expected AHUB_RESULT_FILE injected in ACP child, got %q", observedRF)
	}
	if _, err := os.Stat(filepath.Dir(observedRF)); !os.IsNotExist(err) {
		t.Fatalf("expected ACP AHUB_RESULT_FILE temp dir cleaned up, stat err=%v", err)
	}

	// Resume existing session via session/load when server advertises loadSession: true.
	resumeLog := filepath.Join(tmpDir, "acp-resume.log")
	resumeWrapper := writeACPMockWrapper(t, tmpDir, "resume", resumeLog, "")
	prevSess := "ses_existing_999"
	res2 := NewACPDriver("opencode").Execute(context.Background(), RunSpec{
		Run: api.RunRecord{
			ID:              "run_acp_2",
			ThreadID:        "thr_acp_1",
			RootRunID:       "run_acp_1",
			Agent:           "opencode",
			Workdir:         workdir,
			NativeSessionID: &prevSess,
			Sandbox:         true,
			Prompt:          "Continue session",
			TimeoutSec:      15,
		},
		AgentName:   "opencode",
		AgentConfig: config.AgentConfig{Enabled: true, Protocol: config.AgentProtocolACP, Command: resumeWrapper},
		Workdir:     workdir,
	}, nil)
	if res2.Status != "done" || res2.NativeSessionID != prevSess {
		t.Fatalf("expected resume done with session %q, got %+v", prevSess, res2)
	}
	resumeLogBytes, _ := os.ReadFile(resumeLog)
	if !strings.Contains(string(resumeLogBytes), `"method":"session/load"`) || strings.Contains(string(resumeLogBytes), `"method":"session/new"`) {
		t.Fatalf("expected session/load instead of session/new on resume, log=%s", string(resumeLogBytes))
	}
}

func TestACPDriverPermissionHandlingSandboxVsNoSandbox(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("wrapper test skipped on windows")
	}
	t.Parallel()
	tmpDir := t.TempDir()

	for _, tc := range []struct {
		name           string
		sandbox        bool
		wantOptionID   string
		wantStageEvent string
	}{
		{name: "no_sandbox_auto_allows", sandbox: false, wantOptionID: "allow-once", wantStageEvent: "permission_auto_approved"},
		{name: "sandbox_rejects_cleanly", sandbox: true, wantOptionID: "reject-once", wantStageEvent: "permission_rejected_sandbox"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			logPath := filepath.Join(tmpDir, tc.name+".log")
			wrapper := writeACPMockWrapper(t, tmpDir, "permission", logPath, "")
			var stages []string
			res := NewACPDriver("opencode").Execute(context.Background(), RunSpec{
				Run: api.RunRecord{
					ID:         "run_perm_" + tc.name,
					Agent:      "opencode",
					Workdir:    tmpDir,
					Sandbox:    tc.sandbox,
					Prompt:     "Run privileged tool",
					TimeoutSec: 15,
				},
				AgentName:   "opencode",
				AgentConfig: config.AgentConfig{Enabled: true, Protocol: config.AgentProtocolACP, Command: wrapper},
				Workdir:     tmpDir,
			}, SinkFromCallbacks(Callbacks{
				OnEvent: func(kind string, payload map[string]interface{}) {
					if st, _ := payload["stage"].(string); st != "" {
						stages = append(stages, st)
					}
				},
			}))
			if res.Status != "done" {
				t.Fatalf("expected done (never hang), got %+v", res)
			}
			if !strings.Contains(res.OutputMD, tc.wantOptionID) {
				t.Fatalf("expected server to receive optionId %q, output=%q", tc.wantOptionID, res.OutputMD)
			}
			if !sliceContains(stages, tc.wantStageEvent) {
				t.Fatalf("expected stage %q in %v", tc.wantStageEvent, stages)
			}
		})
	}
}

func TestACPDriverCancelSendsSessionCancelAndKillsProcessGroup(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("wrapper test skipped on windows")
	}
	t.Parallel()
	tmpDir := t.TempDir()
	logPath := filepath.Join(tmpDir, "cancel.log")
	gcPIDPath := filepath.Join(tmpDir, "grandchild.pid")
	wrapper := writeACPMockWrapper(t, tmpDir, "cancel_stubborn", logPath, gcPIDPath)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	gotPartial := make(chan struct{}, 1)
	resCh := make(chan Result, 1)
	go func() {
		resCh <- NewACPDriver("opencode").Execute(ctx, RunSpec{
			Run: api.RunRecord{
				ID:         "run_acp_cancel",
				Agent:      "opencode",
				Workdir:    tmpDir,
				Sandbox:    true,
				Prompt:     "Long task",
				TimeoutSec: 30,
			},
			AgentName:   "opencode",
			AgentConfig: config.AgentConfig{Enabled: true, Protocol: config.AgentProtocolACP, Command: wrapper},
			Workdir:     tmpDir,
		}, SinkFromCallbacks(Callbacks{
			OnEvent: func(kind string, payload map[string]interface{}) {
				if payload["stage"] == "text_delta" {
					select {
					case gotPartial <- struct{}{}:
					default:
					}
				}
			},
		}))
	}()

	select {
	case <-gotPartial:
		cancel()
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for partial ACP text_delta before cancel")
	}

	res := <-resCh
	if res.Status != "cancelled" || res.ErrorCode != "CANCELLED" {
		t.Fatalf("expected cancelled/CANCELLED, got %+v", res)
	}
	if res.NativeSessionID != "ses_new_001" || res.OutputMD != "Partial ACP text" {
		t.Fatalf("expected session ID and partial text preserved on cancel, got %+v", res)
	}

	logBytes, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(logBytes), `"event":"session_cancel_received"`) {
		t.Fatalf("expected session/cancel notification sent before process-group kill, log=%s", string(logBytes))
	}

	// Verify stubborn grandchild process in child's process group was terminated.
	rawPID, err := os.ReadFile(gcPIDPath)
	if err != nil {
		t.Fatalf("expected grandchild pid file %s: %v", gcPIDPath, err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(rawPID)))
	if err != nil || pid <= 0 {
		t.Fatalf("invalid grandchild pid %q: %v", string(rawPID), err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if !processAlive(pid) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if processAlive(pid) {
		t.Fatalf("expected grandchild process %d terminated via process-group kill", pid)
	}
}

func TestACPDriverLiveProbeFromEnv(t *testing.T) {
	cmdPath := strings.TrimSpace(os.Getenv("AHUB_LIVE_ACP_CMD"))
	if cmdPath == "" {
		t.Skip("set AHUB_LIVE_ACP_CMD (and optional AHUB_LIVE_ACP_ARGS) to run live ACP probe")
	}
	var args []string
	if rawArgs := strings.TrimSpace(os.Getenv("AHUB_LIVE_ACP_ARGS")); rawArgs != "" {
		args = strings.Fields(rawArgs)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()

	drv := NewACPDriver("acp_live")
	cap, info, err := drv.ProbeWithInfo(ctx, config.AgentConfig{
		Enabled:  true,
		Protocol: config.AgentProtocolACP,
		Command:  cmdPath,
		Args:     args,
	})
	if err != nil {
		t.Fatalf("live ACP probe failed: %v", err)
	}
	if !cap.Available || cap.Protocol != config.AgentProtocolACP || cap.CatalogStatus != "ready" {
		t.Fatalf("unexpected live ACP capability: %+v", cap)
	}
	t.Logf("live ACP probe succeeded: protocolVersion=%d agentInfo=%s/%s loadSession=%v cap=%+v",
		info.ProtocolVersion, info.AgentName, info.AgentVersion, info.LoadSession, cap)
}
