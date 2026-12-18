package runner

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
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

	arg1 := os.Getenv("ACP_MOCK_ARG1")
	arg2 := os.Getenv("ACP_MOCK_ARG2")
	if arg1 == "models" || arg1 == "--help" {
		logEvent(map[string]interface{}{
			"event": "cli_catalog_exec",
			"arg1":  arg1,
			"arg2":  arg2,
		})
		switch mode {
		case "agy":
			_, _ = os.Stderr.WriteString("Fetching available models...\n")
			_, _ = os.Stdout.WriteString(strings.Join([]string{
				"gemini-4-neon-high\tGemini 4 Neon (High)",
				"gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
				"gemini-4-neon-low\tGemini 4 Neon (Low)",
				"gemini-4-carbon-low\tGemini 4 Carbon (Low)",
				"gemini-4-carbon-high\tGemini 4 Carbon (High)",
				"gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
				"gemini-pro-orchestrator\tOrchestrator (Carbon)",
			}, "\n") + "\n")
			os.Exit(0)
		case "agy_models_error":
			_, _ = os.Stderr.WriteString("error getting token source: You are not logged into Antigravity.\n")
			os.Exit(1)
		case "agy_models_empty":
			_, _ = os.Stderr.WriteString("Fetching available models...\n")
			os.Exit(0)
		case "codebuddy":
			_, _ = os.Stdout.WriteString(strings.Join([]string{
				"Usage: codebuddy [options]",
				"  --model <model>   Model for the current session. Currently supported: (deepseek-v4.1-flash, glm-5.4, hy4std)",
				"  --effort <level>  Reasoning effort level (low, high, max)",
			}, "\n") + "\n")
			os.Exit(0)
		case "opencode_cli_models":
			_, _ = os.Stdout.WriteString("opencode-go/deepseek-v4.1-flash\nopencode-go/claude-haiku-5-5\n")
			os.Exit(0)
		case "opencode_models_error":
			_, _ = os.Stderr.WriteString("opencode models unavailable\n")
			os.Exit(1)
		case "omp_cli_models":
			_, _ = os.Stdout.WriteString(`{"models":[{"provider":"cliproxyapi","id":"deepseek-v4.1-flash","name":"DeepSeek V4.1 Flash","thinking":["low","high","max"]}]}` + "\n")
			os.Exit(0)
		}
	}

	if mode == "slow_eof_exit" || mode == "stubborn_eof" {
		sigCh := make(chan os.Signal, 2)
		signal.Notify(sigCh, syscall.SIGTERM)
		go func() {
			<-sigCh
			logEvent(map[string]interface{}{"event": "sigterm_received"})
			os.Exit(143)
		}()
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
			if mode == "agy" || mode == "agy_models_error" || mode == "agy_models_empty" || mode == "agy_slow_exit_before_models" {
				writeLine(map[string]interface{}{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"result": map[string]interface{}{
						"protocolVersion": 1,
						"agentInfo":       map[string]interface{}{"name": "Antigravity ACP Server", "version": "1.6.0"},
						"agentCapabilities": map[string]interface{}{
							"loadSession":         true,
							"sessionCapabilities": map[string]interface{}{"close": map[string]interface{}{}},
						},
					},
				})
				continue
			}
			if mode == "opencode_cli_models" || mode == "opencode_models_error" || mode == "omp_cli_models" || mode == "generic_no_delete" {
				writeLine(map[string]interface{}{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"result": map[string]interface{}{
						"protocolVersion": 1,
						"agentInfo":       map[string]interface{}{"name": "NoInitModelsACP", "version": "1.0.0"},
						"agentCapabilities": map[string]interface{}{
							"loadSession": true,
							"sessionCapabilities": map[string]interface{}{
								"delete": false,
							},
						},
					},
				})
				continue
			}
			if mode == "generic_with_delete" || mode == "auth_required" || mode == "session_new_eof" || mode == "session_new_timeout" || mode == "session_new_rpc_error" || mode == "session_new_method_not_found" {
				writeLine(map[string]interface{}{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"result": map[string]interface{}{
						"protocolVersion": 1,
						"agentInfo":       map[string]interface{}{"name": "DeletableSessionACP", "version": "1.0.0"},
						"agentCapabilities": map[string]interface{}{
							"loadSession": true,
							"sessionCapabilities": map[string]interface{}{
								"delete": map[string]interface{}{},
								"close":  map[string]interface{}{},
							},
						},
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
			if mode == "session_new_eof" {
				os.Exit(1)
			}
			if mode == "session_new_timeout" {
				time.Sleep(10 * time.Second)
				continue
			}
			if mode == "session_new_rpc_error" {
				writeLine(map[string]interface{}{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"error":   map[string]interface{}{"code": -32603, "message": "internal server error during oauth refresh"},
				})
				continue
			}
			if mode == "session_new_method_not_found" {
				writeLine(map[string]interface{}{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"error":   map[string]interface{}{"code": -32601, "message": "Method not found"},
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
			if mode == "generic_with_delete" {
				writeLine(map[string]interface{}{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"result": map[string]interface{}{
						"sessionId": activeSessionID,
						"models": map[string]interface{}{
							"currentModelId": "custom/model-1",
							"availableModels": []map[string]interface{}{
								{"modelId": "custom/model-1", "name": "Custom Model 1"},
							},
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

		case "session/delete":
			logEvent(map[string]interface{}{"event": "session_delete_received"})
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
	if mode == "slow_eof_exit" {
		time.Sleep(650 * time.Millisecond)
		logEvent(map[string]interface{}{"event": "clean_eof_exit"})
	} else if mode == "stubborn_eof" {
		time.Sleep(10 * time.Second)
	} else if mode == "agy_slow_exit_before_models" {
		logEvent(map[string]interface{}{"event": "acp_eof_waiting"})
		time.Sleep(10 * time.Second)
	} else if mode == "agy" {
		logEvent(map[string]interface{}{"event": "acp_process_exiting"})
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
export ACP_MOCK_ARG1="${1:-}"
export ACP_MOCK_ARG2="${2:-}"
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
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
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
	tmpDir := t.TempDir()

	// 1. CodeBuddy ACP: Probe uses initialize + non-persistent --help (NEVER session/new),
	// while Execute still uses session/new + set_config_option.
	cbCfgDir := filepath.Join(tmpDir, "cb-config")
	if err := os.MkdirAll(cbCfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cbCfgDir, "settings.json"), []byte(`{"model":"deepseek-v4.1-flash"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CODEBUDDY_CONFIG_DIR", cbCfgDir)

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
	if len(cbCap.Models[0].Efforts) != 3 {
		t.Fatalf("unexpected codebuddy efforts from --help: %+v", cbCap.Models)
	}
	cbProbeLog, _ := os.ReadFile(cbLog)
	if strings.Contains(string(cbProbeLog), `"method":"session/new"`) {
		t.Fatalf("codebuddy probe must NEVER invoke session/new (leaks persistent empty .jsonl files), log=%s", string(cbProbeLog))
	}
	if !strings.Contains(string(cbProbeLog), `"arg1":"--help","arg2":"","event":"cli_catalog_exec"`) {
		t.Fatalf("expected codebuddy probe to query --help catalog, log=%s", string(cbProbeLog))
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

	// 2. Agy ACP: Probe uses initialize (0 persistent sessions) -> exits ACP child -> runs `agy models`
	// sequentially, NEVER invoking session/new.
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
	if !agyCap.Available || agyCap.DefaultModel != "gemini-4-neon" || agyCap.DefaultEffort != "high" || len(agyCap.Models) != 4 {
		t.Fatalf("unexpected agy ACP cap: %+v", agyCap)
	}
	if len(agyCap.Models[0].Efforts) != 3 || len(agyCap.Models[1].Efforts) != 2 || len(agyCap.Models[2].Efforts) != 0 || agyCap.Models[2].ID != "gemini-pro-orchestrator-neon" || len(agyCap.Models[3].Efforts) != 0 {
		t.Fatalf("expected per-model efforts [neon=3, carbon=2, orchestrator-neon=0, orchestrator=0], got %+v", agyCap.Models)
	}
	agyLogText := string(mustReadFile(t, agyLog))
	if strings.Contains(agyLogText, `"method":"session/new"`) {
		t.Fatalf("agy probe must NEVER invoke session/new (leaks persistent empty conversations), log=%s", agyLogText)
	}
	exitIdx := strings.Index(agyLogText, `"event":"acp_process_exiting"`)
	modelsIdx := strings.Index(agyLogText, `"arg1":"models","arg2":"","event":"cli_catalog_exec"`)
	if exitIdx < 0 || modelsIdx < 0 || exitIdx > modelsIdx {
		t.Fatalf("expected agy acp process to exit BEFORE agy models executes, log=%s", agyLogText)
	}

	// 2b. Agy models error or empty output fails probe (triggers daemon backoff instead of poisoning 30m cache).
	agyErrWrapper := writeACPMockWrapper(t, tmpDir, "agy_models_error", "", "")
	agyErrCap, _, err := NewACPDriver("agy").ProbeWithInfo(context.Background(), config.AgentConfig{
		Enabled:  true,
		Protocol: config.AgentProtocolACP,
		Command:  agyErrWrapper,
	})
	if err == nil || agyErrCap.Available || agyErrCap.CatalogStatus != "fallback" {
		t.Fatalf("expected agy models error to fail probe with fallback, got cap=%+v err=%v", agyErrCap, err)
	}

	agyEmptyWrapper := writeACPMockWrapper(t, tmpDir, "agy_models_empty", "", "")
	agyEmptyCap, _, err := NewACPDriver("agy").ProbeWithInfo(context.Background(), config.AgentConfig{
		Enabled:  true,
		Protocol: config.AgentProtocolACP,
		Command:  agyEmptyWrapper,
	})
	if err == nil || agyEmptyCap.Available || agyEmptyCap.CatalogStatus != "fallback" {
		t.Fatalf("expected empty agy models output to fail probe with fallback, got cap=%+v err=%v", agyEmptyCap, err)
	}

	// 3. OpenCode & OMP ACP probes use non-persistent CLI model listing (NEVER session/new).
	ocLog := filepath.Join(tmpDir, "oc.log")
	ocWrapper := writeACPMockWrapper(t, tmpDir, "opencode_cli_models", ocLog, "")
	ocCap, _, err := NewACPDriver("opencode").ProbeWithInfo(context.Background(), config.AgentConfig{
		Enabled:  true,
		Protocol: config.AgentProtocolACP,
		Command:  ocWrapper,
	})
	if err != nil || !ocCap.Available || len(ocCap.Models) != 2 || ocCap.Models[0].ID != "opencode-go/deepseek-v4.1-flash" {
		t.Fatalf("unexpected opencode ACP cap: cap=%+v err=%v", ocCap, err)
	}
	if strings.Contains(string(mustReadFile(t, ocLog)), `"method":"session/new"`) {
		t.Fatalf("opencode probe must NEVER invoke session/new, log=%s", string(mustReadFile(t, ocLog)))
	}

	ocErrWrapper := writeACPMockWrapper(t, tmpDir, "opencode_models_error", "", "")
	ocErrCap, _, err := NewACPDriver("opencode").ProbeWithInfo(context.Background(), config.AgentConfig{
		Enabled:  true,
		Protocol: config.AgentProtocolACP,
		Command:  ocErrWrapper,
	})
	if err == nil || ocErrCap.Available || ocErrCap.CatalogStatus != "fallback" {
		t.Fatalf("expected opencode models failure to return fallback+error, got cap=%+v err=%v", ocErrCap, err)
	}

	// 3b. Cancelled context during ACP teardown must abort cleanly and NEVER spawn `agy models`.
	abortedLog := filepath.Join(tmpDir, "agy-aborted.log")
	abortedWrapper := writeACPMockWrapper(t, tmpDir, "agy_slow_exit_before_models", abortedLog, "")
	abortedDrv := NewACPDriver("agy")
	abortedDrv.probeExitGrace = 2 * time.Second
	abortedCtx, cancelAborted := context.WithCancel(context.Background())
	defer cancelAborted()

	cancelDone := make(chan struct{})
	go func() {
		defer close(cancelDone)
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if raw, readErr := os.ReadFile(abortedLog); readErr == nil && strings.Contains(string(raw), `"event":"acp_eof_waiting"`) {
				cancelAborted()
				return
			}
			time.Sleep(15 * time.Millisecond)
		}
		cancelAborted()
	}()

	abortedCap, _, err := abortedDrv.ProbeWithInfo(abortedCtx, config.AgentConfig{
		Enabled:  true,
		Protocol: config.AgentProtocolACP,
		Command:  abortedWrapper,
	})
	<-cancelDone
	if err == nil || !strings.Contains(err.Error(), "catalog probe aborted") {
		t.Fatalf("expected post-cleanup catalog probe aborted error, got cap=%+v err=%v", abortedCap, err)
	}
	if abortedCap.Available || abortedCap.CatalogStatus != "fallback" {
		t.Fatalf("expected cancelled probe context to return fallback, got cap=%+v", abortedCap)
	}
	abortedLogText := string(mustReadFile(t, abortedLog))
	if !strings.Contains(abortedLogText, `"event":"acp_eof_waiting"`) {
		t.Fatalf("expected probe to finish initialize and enter stdin-EOF teardown before cancel, log=%s", abortedLogText)
	}
	if strings.Contains(abortedLogText, `"event":"cli_catalog_exec"`) {
		t.Fatalf("cancelled probe context must NEVER spawn CLI catalog binary (`agy models`), log=%s", abortedLogText)
	}

	ompLog := filepath.Join(tmpDir, "omp.log")
	ompWrapper := writeACPMockWrapper(t, tmpDir, "omp_cli_models", ompLog, "")
	ompCap, _, err := NewACPDriver("omp").ProbeWithInfo(context.Background(), config.AgentConfig{
		Enabled:  true,
		Protocol: config.AgentProtocolACP,
		Command:  ompWrapper,
	})
	if err != nil || !ompCap.Available || len(ompCap.Models) != 1 || ompCap.Models[0].ID != "cliproxyapi/deepseek-v4.1-flash" {
		t.Fatalf("unexpected omp ACP cap: cap=%+v err=%v", ompCap, err)
	}
	if strings.Contains(string(mustReadFile(t, ompLog)), `"method":"session/new"`) {
		t.Fatalf("omp probe must NEVER invoke session/new, log=%s", string(mustReadFile(t, ompLog)))
	}

	// 4. Generic ACP server WITHOUT sessionCapabilities.delete must NEVER call session/new during Probe.
	noDelLog := filepath.Join(tmpDir, "nodel.log")
	noDelWrapper := writeACPMockWrapper(t, tmpDir, "generic_no_delete", noDelLog, "")
	noDelCap, _, err := NewACPDriver("custom-acp").ProbeWithInfo(context.Background(), config.AgentConfig{
		Enabled:  true,
		Protocol: config.AgentProtocolACP,
		Command:  noDelWrapper,
		Models:   []string{"custom/static-1"},
	})
	if err != nil || !noDelCap.Available || noDelCap.CatalogStatus != "ready" || len(noDelCap.Models) != 1 {
		t.Fatalf("unexpected generic non-deletable ACP cap: cap=%+v err=%v", noDelCap, err)
	}
	if strings.Contains(string(mustReadFile(t, noDelLog)), `"method":"session/new"`) {
		t.Fatalf("generic ACP without sessionCapabilities.delete must NEVER call session/new, log=%s", string(mustReadFile(t, noDelLog)))
	}

	// 5. Generic ACP server WITH sessionCapabilities.delete calls session/new and cleans up with session/delete.
	delLog := filepath.Join(tmpDir, "del.log")
	delWrapper := writeACPMockWrapper(t, tmpDir, "generic_with_delete", delLog, "")
	delCap, _, err := NewACPDriver("custom-acp").ProbeWithInfo(context.Background(), config.AgentConfig{
		Enabled:  true,
		Protocol: config.AgentProtocolACP,
		Command:  delWrapper,
	})
	if err != nil || !delCap.Available || len(delCap.Models) != 1 || delCap.Models[0].ID != "custom/model-1" {
		t.Fatalf("unexpected generic deletable ACP cap: cap=%+v err=%v", delCap, err)
	}
	if !strings.Contains(string(mustReadFile(t, delLog)), `"event":"session_delete_received"`) {
		t.Fatalf("expected session/delete cleanup for deletable generic ACP probe, log=%s", string(mustReadFile(t, delLog)))
	}

	// 6. Unauthenticated deletable generic ACP server (-32000 on session/new) surfaces Available=false fallback.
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

func mustReadFile(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return b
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

func TestACPDriverProbeCleanEOFExitDoesNotSendSIGTERM(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX SIGTERM probe test skipped on windows")
	}
	t.Parallel()

	t.Run("clean_eof_exit_within_grace_avoids_sigterm", func(t *testing.T) {
		t.Parallel()
		tmpDir := t.TempDir()
		logPath := filepath.Join(tmpDir, "slow-eof.log")
		wrapper := writeACPMockWrapper(t, tmpDir, "slow_eof_exit", logPath, "")

		drv := NewACPDriver("agy")
		cap, _, err := drv.ProbeWithInfo(context.Background(), config.AgentConfig{
			Enabled:  true,
			Protocol: config.AgentProtocolACP,
			Command:  wrapper,
		})
		if err != nil {
			t.Fatalf("ProbeWithInfo failed: %v", err)
		}
		if !cap.Available || cap.CatalogStatus != "ready" {
			t.Fatalf("unexpected capability: %+v", cap)
		}

		raw, err := os.ReadFile(logPath)
		if err != nil {
			t.Fatalf("read helper log: %v", err)
		}
		logText := string(raw)
		if strings.Contains(logText, `"event":"sigterm_received"`) {
			t.Fatalf("expected clean EOF exit without SIGTERM, got log:\n%s", logText)
		}
		if !strings.Contains(logText, `"event":"clean_eof_exit"`) {
			t.Fatalf("expected child to finish clean EOF teardown, got log:\n%s", logText)
		}
	})

	t.Run("stubborn_eof_escalates_to_sigterm_within_bound", func(t *testing.T) {
		t.Parallel()
		tmpDir := t.TempDir()
		logPath := filepath.Join(tmpDir, "stubborn-eof.log")
		wrapper := writeACPMockWrapper(t, tmpDir, "stubborn_eof", logPath, "")

		drv := NewACPDriver("agy")
		drv.probeExitGrace = 100 * time.Millisecond
		start := time.Now()
		cap, _, err := drv.ProbeWithInfo(context.Background(), config.AgentConfig{
			Enabled:  true,
			Protocol: config.AgentProtocolACP,
			Command:  wrapper,
		})
		elapsed := time.Since(start)
		if err != nil {
			t.Fatalf("ProbeWithInfo failed: %v", err)
		}
		if !cap.Available || cap.CatalogStatus != "ready" {
			t.Fatalf("unexpected capability: %+v", cap)
		}
		if elapsed > 3*time.Second {
			t.Fatalf("expected stubborn child to be terminated promptly after probeExitGrace, took %s", elapsed)
		}
		raw, err := os.ReadFile(logPath)
		if err != nil {
			t.Fatalf("read helper log: %v", err)
		}
		if !strings.Contains(string(raw), `"event":"sigterm_received"`) {
			t.Fatalf("expected SIGTERM escalation for stubborn child, got log:\n%s", string(raw))
		}
	})
}

func TestACPDriverProbeSessionNewErrorsAndMethodNotFound(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("wrapper test skipped on windows")
	}
	t.Parallel()

	t.Run("session_new_eof_returns_fallback_and_error", func(t *testing.T) {
		t.Parallel()
		tmpDir := t.TempDir()
		wrapper := writeACPMockWrapper(t, tmpDir, "session_new_eof", "", "")

		cap, _, err := NewACPDriver("custom-acp").ProbeWithInfo(context.Background(), config.AgentConfig{
			Enabled:  true,
			Protocol: config.AgentProtocolACP,
			Command:  wrapper,
		})
		if err == nil {
			t.Fatalf("expected error on session/new EOF, got cap=%+v", cap)
		}
		if cap.Available || cap.CatalogStatus != "fallback" {
			t.Fatalf("expected Available=false and CatalogStatus=fallback on session/new EOF, got %+v", cap)
		}
	})

	t.Run("session_new_timeout_returns_fallback_and_error", func(t *testing.T) {
		t.Parallel()
		tmpDir := t.TempDir()
		wrapper := writeACPMockWrapper(t, tmpDir, "session_new_timeout", "", "")

		ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
		defer cancel()
		cap, _, err := NewACPDriver("custom-acp").ProbeWithInfo(ctx, config.AgentConfig{
			Enabled:  true,
			Protocol: config.AgentProtocolACP,
			Command:  wrapper,
		})
		if err == nil {
			t.Fatalf("expected timeout error on hung session/new, got cap=%+v", cap)
		}
		if cap.Available || cap.CatalogStatus != "fallback" {
			t.Fatalf("expected Available=false and CatalogStatus=fallback on session/new timeout, got %+v", cap)
		}
	})

	t.Run("session_new_internal_rpc_error_returns_fallback_and_error", func(t *testing.T) {
		t.Parallel()
		tmpDir := t.TempDir()
		wrapper := writeACPMockWrapper(t, tmpDir, "session_new_rpc_error", "", "")

		cap, _, err := NewACPDriver("custom-acp").ProbeWithInfo(context.Background(), config.AgentConfig{
			Enabled:  true,
			Protocol: config.AgentProtocolACP,
			Command:  wrapper,
		})
		if err == nil || !strings.Contains(err.Error(), "-32603") {
			t.Fatalf("expected -32603 RPC error from session/new, got cap=%+v err=%v", cap, err)
		}
		if cap.Available || cap.CatalogStatus != "fallback" {
			t.Fatalf("expected Available=false and CatalogStatus=fallback on -32603 RPC error, got %+v", cap)
		}
	})

	t.Run("session_new_method_not_found_is_tolerated", func(t *testing.T) {
		t.Parallel()
		tmpDir := t.TempDir()
		wrapper := writeACPMockWrapper(t, tmpDir, "session_new_method_not_found", "", "")

		cap, _, err := NewACPDriver("custom-acp").ProbeWithInfo(context.Background(), config.AgentConfig{
			Enabled:  true,
			Protocol: config.AgentProtocolACP,
			Command:  wrapper,
		})
		if err != nil {
			t.Fatalf("expected -32601 Method not found to be tolerated, got err=%v", err)
		}
		if !cap.Available || cap.CatalogStatus != "ready" {
			t.Fatalf("expected Available=true and CatalogStatus=ready when server returns -32601, got %+v", cap)
		}
	})
}

func TestACPDriverExecuteCleanEOFExitDoesNotSendSIGTERM(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX SIGTERM execute test skipped on windows")
	}
	t.Parallel()

	t.Run("clean_eof_exit_within_grace_avoids_sigterm", func(t *testing.T) {
		t.Parallel()
		tmpDir := t.TempDir()
		logPath := filepath.Join(tmpDir, "exec-slow-eof.log")
		wrapper := writeACPMockWrapper(t, tmpDir, "slow_eof_exit", logPath, "")

		res := NewACPDriver("agy").Execute(context.Background(), RunSpec{
			Run: api.RunRecord{
				ID:         "run_exec_slow_eof",
				Agent:      "agy",
				Workdir:    tmpDir,
				Sandbox:    false,
				Prompt:     "Finish cleanly",
				TimeoutSec: 15,
			},
			AgentName:   "agy",
			AgentConfig: config.AgentConfig{Enabled: true, Protocol: config.AgentProtocolACP, Command: wrapper},
			Workdir:     tmpDir,
		}, nil)
		if res.Status != "done" {
			t.Fatalf("expected done, got %+v", res)
		}

		raw, err := os.ReadFile(logPath)
		if err != nil {
			t.Fatalf("read helper log: %v", err)
		}
		logText := string(raw)
		if strings.Contains(logText, `"event":"sigterm_received"`) {
			t.Fatalf("expected Execute clean EOF exit without SIGTERM, got log:\n%s", logText)
		}
		if !strings.Contains(logText, `"event":"clean_eof_exit"`) {
			t.Fatalf("expected Execute child to finish clean EOF teardown, got log:\n%s", logText)
		}
	})

	t.Run("stubborn_eof_escalates_to_sigterm_within_bound", func(t *testing.T) {
		t.Parallel()
		tmpDir := t.TempDir()
		logPath := filepath.Join(tmpDir, "exec-stubborn-eof.log")
		wrapper := writeACPMockWrapper(t, tmpDir, "stubborn_eof", logPath, "")

		drv := NewACPDriver("agy")
		drv.cleanExitGrace = 100 * time.Millisecond
		start := time.Now()
		res := drv.Execute(context.Background(), RunSpec{
			Run: api.RunRecord{
				ID:         "run_exec_stubborn_eof",
				Agent:      "agy",
				Workdir:    tmpDir,
				Sandbox:    false,
				Prompt:     "Finish stubbornly",
				TimeoutSec: 15,
			},
			AgentName:   "agy",
			AgentConfig: config.AgentConfig{Enabled: true, Protocol: config.AgentProtocolACP, Command: wrapper},
			Workdir:     tmpDir,
		}, nil)
		elapsed := time.Since(start)
		if res.Status != "done" {
			t.Fatalf("expected done, got %+v", res)
		}
		if elapsed > 3*time.Second {
			t.Fatalf("expected stubborn Execute child terminated promptly after cleanExitGrace, took %s", elapsed)
		}

		raw, err := os.ReadFile(logPath)
		if err != nil {
			t.Fatalf("read helper log: %v", err)
		}
		if !strings.Contains(string(raw), `"event":"sigterm_received"`) {
			t.Fatalf("expected SIGTERM escalation for stubborn Execute child, got log:\n%s", string(raw))
		}
	})
}

func TestNonPersistentACPCatalogHelpers(t *testing.T) {
	t.Parallel()

	// 1. RunCommandOutputBounded with cancelled context must never spawn child.
	tmpDir := t.TempDir()
	marker := filepath.Join(tmpDir, "spawned.txt")
	if runtime.GOOS != "windows" {
		script := filepath.Join(tmpDir, "touch-marker.sh")
		if err := os.WriteFile(script, []byte("#!/usr/bin/env bash\necho ran > "+marker+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		cancelledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		if _, err := RunCommandOutputBounded(cancelledCtx, time.Second, BuildBaseSanitizedEnv(), script); err == nil {
			t.Fatal("expected error for already-cancelled context")
		}
		if _, err := os.Stat(marker); !os.IsNotExist(err) {
			t.Fatalf("expected cancelled context to skip spawning command, but marker exists: %v", err)
		}
	}

	// 2. knownACPCatalogKind resolves agentName and binary basename (including Windows extensions).
	if got := knownACPCatalogKind("custom-agent", "/usr/local/bin/agy.exe"); got != "agy" {
		t.Fatalf("expected basename agy.exe -> agy, got %q", got)
	}
	if got := knownACPCatalogKind("agy-desktop", "/Users/demo/.local/bin/ahub"); got != "" {
		t.Fatalf("expected agy-desktop -> empty kind, got %q", got)
	}

	// 3. acpCapabilityEnabled rejects empty/null/false and accepts object/true.
	for _, falsy := range []string{"", " ", "null", "false"} {
		if acpCapabilityEnabled(json.RawMessage(falsy)) {
			t.Fatalf("expected acpCapabilityEnabled(%q) == false", falsy)
		}
	}
	for _, truthy := range []string{"{}", "true"} {
		if !acpCapabilityEnabled(json.RawMessage(truthy)) {
			t.Fatalf("expected acpCapabilityEnabled(%q) == true", truthy)
		}
	}

	// 4. loadCodeBuddySettingsDefaults supports reasoningEffort and last-wins env lookup.
	cbFirst := filepath.Join(tmpDir, "cb-first")
	cbLast := filepath.Join(tmpDir, "cb-last")
	if err := os.MkdirAll(cbFirst, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(cbLast, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cbFirst, "settings.json"), []byte(`{"model":"old-model","effort":"low"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cbLast, "settings.json"), []byte(`{"model":"custom-unlisted-model","reasoningEffort":"xhigh"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	defModel, defEffort := loadCodeBuddySettingsDefaults([]string{
		"CODEBUDDY_CONFIG_DIR=" + cbFirst,
		"codebuddy_config_dir=" + cbLast,
	})
	if defModel != "custom-unlisted-model" || defEffort != "xhigh" {
		t.Fatalf("expected last-wins settings (custom-unlisted-model, xhigh), got (%q, %q)", defModel, defEffort)
	}
}
