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
			if mode == "codebuddy" {
				writeLine(map[string]interface{}{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"result": map[string]interface{}{
						"protocolVersion": 1,
						"agentCapabilities": map[string]interface{}{
							"loadSession": true,
						},
					},
				})
				continue
			}
			if mode == "agy" {
				writeLine(map[string]interface{}{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"result": map[string]interface{}{
						"protocolVersion": 1,
						"agentInfo":       map[string]interface{}{"name": "Antigravity ACP Server", "version": "1.5.24"},
						"agentCapabilities": map[string]interface{}{
							"loadSession":         true,
							"sessionCapabilities": map[string]interface{}{"close": map[string]interface{}{}},
						},
					},
				})
				continue
			}
			if mode == "auth_required" {
				writeLine(map[string]interface{}{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"result": map[string]interface{}{
						"protocolVersion": 1,
						"agentInfo":       map[string]interface{}{"name": "AuthRequiredACP", "version": "1.0.0"},
					},
				})
				continue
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
			if mode == "auth_required" {
				writeLine(map[string]interface{}{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"error":   map[string]interface{}{"code": -32000, "message": "Authentication required"},
				})
				continue
			}
			if mode == "codebuddy" {
				writeLine(map[string]interface{}{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"result": map[string]interface{}{
						"sessionId": activeSessionID,
						"models": map[string]interface{}{
							"currentModelId": "deepseek-v4.1-flash",
							"availableModels": []map[string]interface{}{
								{"modelId": "deepseek-v4.1-flash", "name": "DeepSeek-V4.1-Flash", "_meta": map[string]interface{}{"supportsReasoning": true}},
								{"modelId": "glm-5.4", "name": "GLM-5.4", "_meta": map[string]interface{}{"supportsReasoning": true}},
								{"modelId": "no-reason", "name": "No Reason", "_meta": map[string]interface{}{"supportsReasoning": false}},
							},
						},
						"configOptions": []map[string]interface{}{
							{"id": "mode", "name": "Permission Mode", "category": "mode", "type": "select", "currentValue": "fullAccess", "options": []map[string]interface{}{
								{"value": "default", "name": "Always Ask"},
								{"value": "auto", "name": "Auto"},
								{"value": "fullAccess", "name": "Full Access"},
							}},
							{"id": "model", "name": "Model", "category": "model", "type": "select", "currentValue": "deepseek-v4.1-flash", "options": []map[string]interface{}{
								{"value": "deepseek-v4.1-flash", "name": "DeepSeek-V4.1-Flash"},
								{"value": "glm-5.4", "name": "GLM-5.4"},
								{"value": "no-reason", "name": "No Reason"},
							}},
							{"id": "thought_level", "name": "Thought", "category": "thought_level", "type": "select", "currentValue": "enabled", "options": []map[string]interface{}{
								{"value": "low", "name": "Low"},
								{"value": "high", "name": "High"},
								{"value": "max", "name": "Max"},
								{"value": "enabled", "name": "On"},
							}},
							{"id": "sandbox", "name": "Sandbox", "category": "sandbox", "type": "select", "currentValue": "false", "options": []map[string]interface{}{
								{"value": "true", "name": "Sandbox"},
								{"value": "false", "name": "Local"},
							}},
							{"id": "multitask", "name": "Multitask", "category": "_codebuddy.ai/multitask", "type": "boolean", "currentValue": false},
						},
					},
				})
				continue
			}
			if mode == "agy" {
				writeLine(map[string]interface{}{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"result": map[string]interface{}{
						"sessionId": activeSessionID,
						"models": map[string]interface{}{
							"currentModelId": "gemini-4-neon-high",
							"availableModels": []map[string]interface{}{
								{"modelId": "gemini-4-neon-low", "name": "Gemini 4 Neon (Low)"},
								{"modelId": "gemini-4-neon-high", "name": "Gemini 4 Neon (High)"},
								{"modelId": "gemini-4-neon-xhigh", "name": "Gemini 4 Neon (XHigh)"},
								{"modelId": "gemini-4-carbon-low", "name": "Gemini 4 Carbon (Low)"},
								{"modelId": "gemini-4-carbon-high", "name": "Gemini 4 Carbon (High)"},
								{"modelId": "gemini-pro-orchestrator", "name": "Orchestrator"},
							},
						},
						"configOptions": []map[string]interface{}{
							{"id": "model", "name": "Model", "category": "model", "type": "select", "currentValue": "gemini-4-neon", "options": []map[string]interface{}{
								{"value": "gemini-4-neon", "name": "Gemini 4 Neon"},
								{"value": "gemini-4-carbon", "name": "Gemini 4 Carbon"},
								{"value": "gemini-pro-orchestrator", "name": "Orchestrator"},
							}},
							{"id": "thought_level", "name": "Thinking Level", "category": "thought_level", "type": "select", "currentValue": "high", "options": []map[string]interface{}{
								{"value": "low", "name": "Low"},
								{"value": "medium", "name": "Medium"},
								{"value": "high", "name": "High"},
								{"value": "xhigh", "name": "Extra"},
							}},
						},
					},
				})
				continue
			}
			if mode == "sandbox_reject" {
				writeLine(map[string]interface{}{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"result": map[string]interface{}{
						"sessionId": activeSessionID,
						"configOptions": []map[string]interface{}{
							{"id": "sandbox", "name": "Sandbox", "category": "sandbox", "type": "select", "currentValue": "false", "options": []map[string]interface{}{
								{"value": "false", "name": "Local"},
								{"value": "true", "name": "Sandbox"},
							}},
						},
					},
				})
				continue
			}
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
			if mode == "sandbox_reject" {
				var p struct {
					ConfigID string `json:"configId"`
					Value    string `json:"value"`
				}
				_ = json.Unmarshal(msg.Params, &p)
				if p.ConfigID == "sandbox" && p.Value == "true" {
					writeLine(map[string]interface{}{
						"jsonrpc": "2.0",
						"id":      msg.ID,
						"error": map[string]interface{}{
							"code":    -32001,
							"message": "sandbox not supported",
						},
					})
					continue
				}
			}
			writeLine(map[string]interface{}{
				"jsonrpc": "2.0",
				"id":      msg.ID,
				"result":  map[string]interface{}{},
			})

		case "session/close":
			logEvent(map[string]interface{}{"event": "session_close_received"})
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
			if mode == "sandbox_reject" {
				logEvent(map[string]interface{}{"event": "unexpected_prompt_after_sandbox_reject"})
			}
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

			if mode == "coalesce" {
				for i := 0; i < 25; i++ {
					writeLine(map[string]interface{}{
						"jsonrpc": "2.0",
						"method":  "session/update",
						"params": map[string]interface{}{
							"sessionId": activeSessionID,
							"update": map[string]interface{}{
								"sessionUpdate": "agent_thought_chunk",
								"content":       map[string]interface{}{"type": "text", "text": fmt.Sprintf("thought-%02d ", i)},
							},
						},
					})
				}
				for i := 0; i < 3; i++ {
					writeLine(map[string]interface{}{
						"jsonrpc": "2.0",
						"method":  "session/update",
						"params": map[string]interface{}{
							"sessionId": activeSessionID,
							"update": map[string]interface{}{
								"sessionUpdate": "tool_call_update",
								"toolCallId":    "tc_empty",
							},
						},
					})
				}
				writeLine(map[string]interface{}{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]interface{}{
						"sessionId": activeSessionID,
						"update": map[string]interface{}{
							"sessionUpdate": "tool_call_update",
							"toolCallId":    "tc_real",
							"title":         "bash",
							"status":        "completed",
						},
					},
				})
				for i := 0; i < 25; i++ {
					writeLine(map[string]interface{}{
						"jsonrpc": "2.0",
						"method":  "session/update",
						"params": map[string]interface{}{
							"sessionId": activeSessionID,
							"update": map[string]interface{}{
								"sessionUpdate": "agent_message_chunk",
								"content":       map[string]interface{}{"type": "text", "text": fmt.Sprintf("word-%02d ", i)},
							},
						},
					})
				}
				writeLine(map[string]interface{}{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"result":  map[string]interface{}{"stopReason": "end_turn"},
				})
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

func TestACPDriverLiveExecuteFromEnv(t *testing.T) {
	cmdPath := strings.TrimSpace(os.Getenv("AHUB_LIVE_ACP_EXEC_CMD"))
	if cmdPath == "" {
		t.Skip("set AHUB_LIVE_ACP_EXEC_CMD (and optional AHUB_LIVE_ACP_ARGS / AHUB_LIVE_ACP_AGENT / AHUB_LIVE_ACP_MODEL / AHUB_LIVE_ACP_EFFORT) to run live ACP execute")
	}
	var args []string
	if rawArgs := strings.TrimSpace(os.Getenv("AHUB_LIVE_ACP_ARGS")); rawArgs != "" {
		args = strings.Fields(rawArgs)
	}
	agentName := strings.TrimSpace(os.Getenv("AHUB_LIVE_ACP_AGENT"))
	if agentName == "" {
		agentName = "codebuddy"
	}
	model := strings.TrimSpace(os.Getenv("AHUB_LIVE_ACP_MODEL"))
	effort := strings.TrimSpace(os.Getenv("AHUB_LIVE_ACP_EFFORT"))
	prompt := strings.TrimSpace(os.Getenv("AHUB_LIVE_ACP_PROMPT"))
	if prompt == "" {
		prompt = "Run `git rev-parse --short HEAD` via Bash tool and reply with only the hash."
	}
	workdir := strings.TrimSpace(os.Getenv("AHUB_LIVE_ACP_WORKDIR"))
	if workdir == "" {
		workdir, _ = os.Getwd()
	}

	var mu sync.Mutex
	var events []string
	res := NewACPDriver(agentName).Execute(context.Background(), RunSpec{
		Run: api.RunRecord{
			ID:         "run_live_acp_exec",
			Agent:      agentName,
			Workdir:    workdir,
			Model:      model,
			Effort:     effort,
			Sandbox:    true,
			Prompt:     prompt,
			TimeoutSec: 45,
		},
		AgentName: agentName,
		AgentConfig: config.AgentConfig{
			Enabled:  true,
			Protocol: config.AgentProtocolACP,
			Command:  cmdPath,
			Args:     args,
		},
		Workdir: workdir,
	}, SinkFromCallbacks(Callbacks{
		OnEvent: func(kind string, payload map[string]interface{}) {
			b, _ := json.Marshal(payload)
			mu.Lock()
			events = append(events, fmt.Sprintf("%s %s", kind, string(b)))
			mu.Unlock()
		},
	}))

	t.Logf("live ACP exec result: status=%s errCode=%s errMsg=%q durationMs=%d events=%d sid=%s output=%q",
		res.Status, res.ErrorCode, res.ErrorMessage, res.DurationMs, len(events), res.NativeSessionID, res.OutputMD)
	for i, ev := range events {
		t.Logf("  event %02d: %s", i+1, ev)
	}
	if res.Status != "done" {
		t.Fatalf("expected live ACP run done, got %+v", res)
	}
	if len(events) > 15 {
		t.Fatalf("expected compact coalesced events (<=15), got %d", len(events))
	}
}

func TestACPDriverSessionCatalogCodeBuddyAgyAndAuthFailure(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("wrapper test skipped on windows")
	}
	t.Parallel()
	tmpDir := t.TempDir()

	// 1. CodeBuddy ACP: bool multitask currentValue, session/new catalog + efforts, and sandbox/thought/mode set_config_option
	cbLog := filepath.Join(tmpDir, "cb.log")
	cbWrapper := writeACPMockWrapper(t, tmpDir, "codebuddy", cbLog, "")
	cbDrv := NewACPDriver("codebuddy")
	cbCap, _, err := cbDrv.ProbeWithInfo(context.Background(), config.AgentConfig{
		Enabled:  true,
		Protocol: config.AgentProtocolACP,
		Command:  cbWrapper,
	})
	if err != nil {
		t.Fatalf("codebuddy ACP probe failed: %v", err)
	}
	if !cbCap.Available || cbCap.DefaultModel != "deepseek-v4.1-flash" || len(cbCap.Models) != 3 {
		t.Fatalf("unexpected codebuddy ACP cap: %+v", cbCap)
	}
	if len(cbCap.Models[0].Efforts) != 3 || cbCap.Models[2].ID != "no-reason" || len(cbCap.Models[2].Efforts) != 0 {
		t.Fatalf("unexpected codebuddy per-model efforts: %+v", cbCap.Models)
	}

	cbRes := cbDrv.Execute(context.Background(), RunSpec{
		Run: api.RunRecord{
			ID:         "run_cb_acp",
			Agent:      "codebuddy",
			Workdir:    tmpDir,
			Model:      "glm-5.4",
			Effort:     "max",
			Sandbox:    true,
			Prompt:     "Verify codebuddy ACP options",
			TimeoutSec: 15,
		},
		AgentName:   "codebuddy",
		AgentConfig: config.AgentConfig{Enabled: true, Protocol: config.AgentProtocolACP, Command: cbWrapper},
		Workdir:     tmpDir,
	}, nil)
	if cbRes.Status != "done" || cbRes.ResolvedModel != "glm-5.4" || cbRes.ResolvedEffort != "max" {
		t.Fatalf("unexpected codebuddy ACP exec result: %+v", cbRes)
	}
	cbLogText, _ := os.ReadFile(cbLog)
	for _, wantSub := range []string{
		`"configId":"model","sessionId":"ses_new_001","value":"glm-5.4"`,
		`"configId":"thought_level","sessionId":"ses_new_001","value":"max"`,
		`"configId":"sandbox","sessionId":"ses_new_001","value":"true"`,
		`"configId":"mode","sessionId":"ses_new_001","value":"auto"`,
	} {
		if !strings.Contains(string(cbLogText), wantSub) {
			t.Fatalf("expected codebuddy log to contain %s, log=%s", wantSub, string(cbLogText))
		}
	}
	if strings.Contains(string(cbLogText), `"configId":"mode","sessionId":"ses_new_001","value":"default"`) {
		t.Fatalf("did not expect sandbox mode to downgrade to interactive default, log=%s", string(cbLogText))
	}

	// 2. Agy ACP: expanded stem-effort derivation, session/close during probe, compound default split on execute
	agyLog := filepath.Join(tmpDir, "agy.log")
	agyWrapper := writeACPMockWrapper(t, tmpDir, "agy", agyLog, "")
	agyDrv := NewACPDriver("agy")
	agyCap, _, err := agyDrv.ProbeWithInfo(context.Background(), config.AgentConfig{
		Enabled:      true,
		Protocol:     config.AgentProtocolACP,
		Command:      agyWrapper,
		DefaultModel: "gemini-4-neon-high",
	})
	if err != nil {
		t.Fatalf("agy ACP probe failed: %v", err)
	}
	if !agyCap.Available || agyCap.DefaultModel != "gemini-4-neon" || agyCap.DefaultEffort != "high" || len(agyCap.Models) != 3 {
		t.Fatalf("unexpected agy ACP cap: %+v", agyCap)
	}
	if len(agyCap.Models[0].Efforts) != 3 || len(agyCap.Models[1].Efforts) != 2 || len(agyCap.Models[2].Efforts) != 0 {
		t.Fatalf("expected per-model efforts [neon=3, carbon=2, orchestrator=0], got %+v", agyCap.Models)
	}
	agyLogText, _ := os.ReadFile(agyLog)
	if !strings.Contains(string(agyLogText), `"event":"session_close_received"`) {
		t.Fatalf("expected session/close invoked during agy probe, log=%s", string(agyLogText))
	}

	// 3. Unauthenticated ACP server (-32000 on session/new) surfaces Available=false fallback
	authWrapper := writeACPMockWrapper(t, tmpDir, "auth_required", "", "")
	authCap, _, err := NewACPDriver("qwen").ProbeWithInfo(context.Background(), config.AgentConfig{
		Enabled:  true,
		Protocol: config.AgentProtocolACP,
		Command:  authWrapper,
	})
	if err == nil || authCap.Available || authCap.CatalogStatus != "fallback" {
		t.Fatalf("expected -32000 auth error to mark probe unavailable/fallback, got cap=%+v err=%v", authCap, err)
	}
}

func TestACPDriverSelectSandboxMode(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name        string
		currentMode string
		options     []acpConfigOptionEntry
		sandbox     bool
		want        string
	}{
		{
			name:        "codebuddy_sandbox_picks_auto_over_default",
			currentMode: "fullAccess",
			options: []acpConfigOptionEntry{
				{Value: "default"},
				{Value: "acceptEdits"},
				{Value: "auto"},
				{Value: "fullAccess"},
			},
			sandbox: true,
			want:    "auto",
		},
		{
			name:        "agy_sandbox_picks_auto",
			currentMode: "default",
			options: []acpConfigOptionEntry{
				{Value: "default"},
				{Value: "accept-edits"},
				{Value: "auto"},
				{Value: "plan"},
			},
			sandbox: true,
			want:    "auto",
		},
		{
			name:        "opencode_sandbox_keeps_build",
			currentMode: "build",
			options: []acpConfigOptionEntry{
				{Value: "build"},
				{Value: "plan"},
			},
			sandbox: true,
			want:    "",
		},
		{
			name:        "fullAccess_falls_back_to_acceptEdits_when_no_auto",
			currentMode: "fullAccess",
			options: []acpConfigOptionEntry{
				{Value: "default"},
				{Value: "acceptEdits"},
				{Value: "fullAccess"},
			},
			sandbox: true,
			want:    "acceptEdits",
		},
		{
			name:        "fullAccess_with_only_default_never_downgrades_to_default",
			currentMode: "fullAccess",
			options: []acpConfigOptionEntry{
				{Value: "default"},
				{Value: "fullAccess"},
			},
			sandbox: true,
			want:    "",
		},
		{
			name:        "no_sandbox_leaves_mode_unchanged",
			currentMode: "fullAccess",
			options: []acpConfigOptionEntry{
				{Value: "default"},
				{Value: "auto"},
				{Value: "fullAccess"},
			},
			sandbox: false,
			want:    "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := selectACPSandboxMode(tc.currentMode, tc.options, tc.sandbox)
			if got != tc.want {
				t.Fatalf("selectACPSandboxMode(%q, ..., %v) = %q, want %q", tc.currentMode, tc.sandbox, got, tc.want)
			}
		})
	}
}

func TestACPDriverCoalescesStreamingChunksAndSkipsEmptyToolUpdates(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("wrapper test skipped on windows")
	}
	t.Parallel()
	tmpDir := t.TempDir()
	wrapper := writeACPMockWrapper(t, tmpDir, "coalesce", "", "")

	var thoughtEvents int
	var deltaEvents int
	var toolResultEvents int
	res := NewACPDriver("codebuddy").Execute(context.Background(), RunSpec{
		Run: api.RunRecord{
			ID:         "run_coalesce",
			Agent:      "codebuddy",
			Workdir:    tmpDir,
			Sandbox:    true,
			Prompt:     "Emit rapid streaming chunks",
			TimeoutSec: 15,
		},
		AgentName:   "codebuddy",
		AgentConfig: config.AgentConfig{Enabled: true, Protocol: config.AgentProtocolACP, Command: wrapper},
		Workdir:     tmpDir,
	}, SinkFromCallbacks(Callbacks{
		OnEvent: func(kind string, payload map[string]interface{}) {
			if kind != "status" {
				return
			}
			switch payload["stage"] {
			case "thought":
				thoughtEvents++
			case "text_delta":
				deltaEvents++
			case "tool_result":
				toolResultEvents++
			}
		},
	}))

	if res.Status != "done" {
		t.Fatalf("expected done, got %+v", res)
	}
	var wantOut strings.Builder
	for i := 0; i < 25; i++ {
		wantOut.WriteString(fmt.Sprintf("word-%02d ", i))
	}
	if res.OutputMD != wantOut.String() {
		t.Fatalf("expected lossless OutputMD %q, got %q", wantOut.String(), res.OutputMD)
	}
	if thoughtEvents < 1 || thoughtEvents > 3 {
		t.Fatalf("expected 1..3 coalesced thought events, got %d", thoughtEvents)
	}
	if deltaEvents < 1 || deltaEvents > 3 {
		t.Fatalf("expected 1..3 coalesced text_delta events, got %d", deltaEvents)
	}
	if toolResultEvents != 1 {
		t.Fatalf("expected 1 completed tool_result event (empty updates skipped), got %d", toolResultEvents)
	}
}

func TestACPDriverSandboxRejectionFailsClosedWithoutNativeSessionID(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("wrapper test skipped on windows")
	}
	t.Parallel()
	tmpDir := t.TempDir()
	logPath := filepath.Join(tmpDir, "sandbox-reject.log")
	wrapper := writeACPMockWrapper(t, tmpDir, "sandbox_reject", logPath, "")

	res := NewACPDriver("agy-desktop").Execute(context.Background(), RunSpec{
		Run: api.RunRecord{
			ID:         "run_sbx_reject",
			Agent:      "agy-desktop",
			Workdir:    tmpDir,
			Sandbox:    true,
			Prompt:     "Should fail before prompt",
			TimeoutSec: 15,
		},
		AgentName:   "agy-desktop",
		AgentConfig: config.AgentConfig{Enabled: true, Protocol: config.AgentProtocolACP, Command: wrapper},
		Workdir:     tmpDir,
	}, nil)

	if res.Status != "failed" || res.ErrorCode != "SANDBOX_UNSUPPORTED" {
		t.Fatalf("expected failed/SANDBOX_UNSUPPORTED, got %+v", res)
	}
	if res.NativeSessionID != "" {
		t.Fatalf("expected empty NativeSessionID when sandbox rejected, got %q", res.NativeSessionID)
	}
	logText, _ := os.ReadFile(logPath)
	if strings.Contains(string(logText), "unexpected_prompt_after_sandbox_reject") {
		t.Fatalf("session/prompt should not be called after sandbox rejection, log=%s", string(logText))
	}
}
