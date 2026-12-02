package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

type directive struct {
	Op              string          `json:"op"`
	Ms              int             `json:"ms,omitempty"`
	HoldMs          int             `json:"hold_ms,omitempty"`
	Count           int             `json:"count,omitempty"`
	Interval        int             `json:"interval_ms,omitempty"`
	Kind            string          `json:"kind,omitempty"`
	Cmd             []string        `json:"cmd,omitempty"`
	PIDFile         string          `json:"pid_file,omitempty"`
	Keys            []string        `json:"keys,omitempty"`
	URL             string          `json:"url,omitempty"`
	Then            string          `json:"then,omitempty"`
	Bytes           int             `json:"bytes,omitempty"`
	Code            int             `json:"code,omitempty"`
	Message         string          `json:"message,omitempty"`
	AhubBin         string          `json:"ahub_bin,omitempty"`
	Node            string          `json:"target_node,omitempty"`
	Workdir         string          `json:"workdir,omitempty"`
	Line            string          `json:"line,omitempty"`
	Result          json.RawMessage `json:"result,omitempty"`
	RawContent      string          `json:"raw_content,omitempty"`
	OversizeBytes   int             `json:"oversize_bytes,omitempty"`
	MissingEnvError bool            `json:"missing_env_error,omitempty"`
	MarkerFile      string          `json:"marker_file,omitempty"`
	AltResult       json.RawMessage `json:"alt_result,omitempty"`
}

type scriptPayload struct {
	SessionID  string      `json:"session_id,omitempty"`
	Summary    string      `json:"summary,omitempty"`
	Response   string      `json:"response,omitempty"`
	Directives []directive `json:"directives"`
}

func maybeHandleCatalogQuery(args []string) bool {
	hasModels := false
	hasJSON := false
	hasListModels := false
	for _, a := range args {
		switch a {
		case "models":
			hasModels = true
		case "--json":
			hasJSON = true
		case "--list-models":
			hasListModels = true
		}
	}
	if hasListModels {
		fmt.Println("provider   model               context   max-out   thinking   images")
		fmt.Println("openai     gpt-5.4             200K      64K       yes        yes")
		fmt.Println("anthropic  claude-haiku-4-5    200K      16K       no         no")
		return true
	}
	if hasModels && hasJSON {
		fmt.Println(`{"models":[{"provider":"anthropic","id":"claude-sonnet-4-5","selector":"anthropic/claude-sonnet-4-5","name":"Claude Sonnet 4.5","reasoning":true,"thinking":["off","minimal","low","medium","high","xhigh"]},{"provider":"openai","id":"gpt-5.4","selector":"openai/gpt-5.4","name":"GPT-5.4","reasoning":true,"thinking":["low","medium","high"]}]}`)
		return true
	}
	if hasModels {
		fmt.Println("Fetching available models...")
		fmt.Println("gemini-4-carbon-low\tGemini 4 Carbon (Low)")
		fmt.Println("gemini-4-carbon-medium\tGemini 4 Carbon (Medium)")
		fmt.Println("gemini-4-carbon-high\tGemini 4 Carbon (High)")
		fmt.Println("gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)")
		fmt.Println("gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)")
		fmt.Println("gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)")
		fmt.Println("gemini-3.8-flash-low\tGemini 3.8 Flash (Low)")
		fmt.Println("gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)")
		fmt.Println("gemini-3.8-flash-high\tGemini 3.8 Flash (High)")
		fmt.Println("gemini-pro-orchestrator\tGemini Pro Orchestrator")
		return true
	}
	return false
}

func stripFakeAgentInternalFlags(rawArgs []string) ([]string, string) {
	planDir := strings.TrimSpace(os.Getenv("FAKEAGENT_PLAN_DIR"))
	filtered := make([]string, 0, len(rawArgs))
	for i := 0; i < len(rawArgs); i++ {
		a := rawArgs[i]
		if a == "--plan-dir" && i+1 < len(rawArgs) {
			planDir = strings.TrimSpace(rawArgs[i+1])
			i++
			continue
		}
		if strings.HasPrefix(a, "--plan-dir=") {
			planDir = strings.TrimSpace(strings.TrimPrefix(a, "--plan-dir="))
			continue
		}
		filtered = append(filtered, a)
	}
	return filtered, planDir
}

func claimNextPlanScript(planDir string) (scriptPayload, bool) {
	if planDir == "" {
		return scriptPayload{}, false
	}
	entries, err := os.ReadDir(planDir)
	if err != nil {
		return scriptPayload{}, false
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		names = append(names, entry.Name())
	}
	sort.Strings(names)
	for _, name := range names {
		src := filepath.Join(planDir, name)
		claimed := src + ".claimed"
		if err := os.Rename(src, claimed); err != nil {
			continue
		}
		raw, err := os.ReadFile(claimed)
		if err != nil {
			continue
		}
		var script scriptPayload
		if err := json.Unmarshal(raw, &script); err == nil {
			return script, true
		}
	}
	return scriptPayload{}, false
}

func main() {
	args, planDir := stripFakeAgentInternalFlags(os.Args[1:])
	for _, a := range args {
		if a == "--acp" {
			runACPServer(args, planDir)
			return
		}
	}
	if maybeHandleCatalogQuery(args) {
		return
	}
	prompt := ""
	readStdin := false
	hasPromptFlag := false
	passedSession := ""
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "-" {
			readStdin = true
		} else if strings.HasPrefix(a, "-p=") {
			prompt = strings.TrimPrefix(a, "-p=")
			hasPromptFlag = true
		} else if (a == "--conversation" || a == "--session" || a == "--session-id") && i+1 < len(args) {
			passedSession = args[i+1]
		} else if strings.HasPrefix(a, "--resume=") {
			passedSession = strings.TrimPrefix(a, "--resume=")
		} else if i > 0 && args[i-1] == "resume" {
			passedSession = a
		}
	}
	if readStdin {
		raw, _ := io.ReadAll(os.Stdin)
		prompt = strings.TrimSpace(string(raw))
	} else if !hasPromptFlag {
		if st, err := os.Stdin.Stat(); err == nil && (st.Mode()&os.ModeCharDevice) == 0 {
			raw, _ := io.ReadAll(os.Stdin)
			prompt = strings.TrimSpace(string(raw))
		}
		if prompt == "" && len(args) > 0 {
			prompt = args[len(args)-1]
		}
	}

	appendFakeLog(map[string]interface{}{
		"mode":           "cli",
		"args":           args,
		"passed_session": passedSession,
		"cwd":            mustGetwd(),
	})

	sessionID := passedSession
	if sessionID == "" {
		sessionID = fmt.Sprintf("sess_%d", time.Now().UnixNano())
	}

	var script scriptPayload
	scriptedFromPrompt := false
	if strings.HasPrefix(strings.TrimSpace(prompt), "{") {
		if err := json.Unmarshal([]byte(prompt), &script); err == nil &&
			(len(script.Directives) > 0 || script.Summary != "" || script.Response != "" || script.SessionID != "") {
			scriptedFromPrompt = true
		}
	}
	if !scriptedFromPrompt {
		if planned, ok := claimNextPlanScript(planDir); ok {
			script = planned
		}
	}
	if script.SessionID != "" {
		sessionID = script.SessionID
	}

	// Emit initial session line so ahub extracts native_session_id & resolved_model
	writeJSONLine(map[string]interface{}{
		"type":            "session",
		"session_id":      sessionID,
		"resolved_model":  "fake/ahub-fakeagent-v1",
		"resolved_effort": "high",
	})

	if len(script.Directives) == 0 && script.Response == "" && script.Summary == "" {
		msg := "fakeagent completed"
		if prompt != "" {
			msg = fmt.Sprintf("fakeagent completed (passed_session=%s prompt_sha256=%x): %s", passedSession, sha256.Sum256([]byte(prompt)), prompt)
		}
		writeJSONLine(map[string]interface{}{
			"type":       "agent_end",
			"session_id": sessionID,
			"summary":    "fakeagent summary",
			"response":   msg,
		})
		return
	}

	var responseParts []string
	summary := script.Summary
	if summary == "" {
		summary = "fakeagent scripted run completed"
	}

	for _, d := range script.Directives {
		switch d.Op {
		case "sleep":
			if d.Ms > 0 {
				time.Sleep(time.Duration(d.Ms) * time.Millisecond)
			}
		case "emit_ndjson":
			count := d.Count
			if count <= 0 {
				count = 1
			}
			kind := d.Kind
			if kind == "" {
				kind = "tool_use"
			}
			for i := 1; i <= count; i++ {
				writeJSONLine(map[string]interface{}{
					"type":  kind,
					"index": i,
					"tool":  "fake_tool",
					"text":  fmt.Sprintf("chunk %d/%d", i, count),
				})
				if d.Interval > 0 {
					time.Sleep(time.Duration(d.Interval) * time.Millisecond)
				}
			}
		case "emit_line":
			fmt.Println(d.Line)
		case "spawn_grandchild":
			execSpawnGrandchild(d)
		case "dump_env":
			responseParts = append(responseParts, execDumpEnv(d))
		case "soft_approval":
			url := d.URL
			if url == "" {
				url = "https://claude.ai/code/session_01FAKE"
			}
			writeJSONLine(map[string]interface{}{
				"type":               "approval_needed",
				"session_id":         sessionID,
				"remote_control_url": url,
			})
			hold := d.HoldMs
			if hold <= 0 {
				hold = 200
			}
			time.Sleep(time.Duration(hold) * time.Millisecond)
			if d.Then == "" || d.Then == "resume" {
				writeJSONLine(map[string]interface{}{
					"type":       "resumed",
					"session_id": sessionID,
				})
			}
		case "exit_approval":
			url := d.URL
			if url == "" {
				url = "https://ahub.bobocai.win/rc/fake_exit_approval"
			}
			msg := d.Message
			if msg == "" {
				msg = "Waiting for manual approval on exited agy process"
			}
			writeJSONLine(map[string]interface{}{
				"status":             "NEEDS_HUMAN_APPROVAL",
				"conversation_id":    sessionID,
				"remote_control_url": url,
				"response":           msg,
			})
			os.Exit(0)
		case "recurse_run":
			ahubBin := d.AhubBin
			if ahubBin == "" {
				ahubBin = "ahub"
			}
			c := exec.Command(ahubBin, "--json", "run", "--node", d.Node, "--dir", d.Workdir, "--agent", "agy", "nested child test")
			out, err := c.CombinedOutput()
			exitCode := 0
			if err != nil {
				if ee, ok := err.(*exec.ExitError); ok {
					exitCode = ee.ExitCode()
				} else {
					exitCode = 1
				}
			}
			resObj, _ := json.Marshal(map[string]interface{}{
				"child_exit_code": exitCode,
				"child_output":    strings.TrimSpace(string(out)),
			})
			responseParts = append(responseParts, string(resObj))
		case "corrupt_stdout":
			n := d.Bytes
			if n <= 0 {
				n = 131072
			}
			fmt.Println("RAW_NON_JSON_" + strings.Repeat("X", n))
		case "big_output":
			n := d.Bytes
			if n <= 0 {
				n = 131072
			}
			responseParts = append(responseParts, strings.Repeat("B", n))
		case "write_result_file":
			execWriteResultFile(d, &responseParts)
		case "exit":
			execExit(d)
		}
	}

	finalResp := script.Response
	if len(responseParts) > 0 {
		finalResp = strings.Join(responseParts, "\n")
	}
	if finalResp == "" {
		finalResp = fmt.Sprintf("scripted ok (session=%s)", sessionID)
	}

	writeJSONLine(map[string]interface{}{
		"type":       "agent_end",
		"session_id": sessionID,
		"summary":    summary,
		"response":   finalResp,
	})
}

var fakeLogPathOverride string

func appendFakeLog(entry map[string]interface{}) {
	logPath := fakeLogPathOverride
	if logPath == "" {
		logPath = os.Getenv("AHUB_FAKEAGENT_LOG")
	}
	if logPath == "" {
		return
	}
	rec, err := json.Marshal(entry)
	if err != nil {
		return
	}
	f, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err == nil {
		_, _ = f.Write(append(rec, '\n'))
		_ = f.Close()
	}
}

func execSpawnGrandchild(d directive) {
	if len(d.Cmd) == 0 {
		return
	}
	c := exec.Command(d.Cmd[0], d.Cmd[1:]...)
	if err := c.Start(); err != nil {
		fmt.Fprintf(os.Stderr, "spawn_grandchild error: %v\n", err)
		os.Exit(1)
	}
	if d.PIDFile != "" {
		_ = os.WriteFile(d.PIDFile, []byte(fmt.Sprintf("%d\n", c.Process.Pid)), 0o644)
	}
}

func execDumpEnv(d directive) string {
	dumped := map[string]string{}
	for _, k := range d.Keys {
		if v, ok := os.LookupEnv(k); ok {
			dumped[k] = v
		} else {
			dumped[k] = "__MISSING__"
		}
	}
	raw, _ := json.Marshal(dumped)
	return string(raw)
}

func execWriteResultFile(d directive, responseParts *[]string) {
	resPath := os.Getenv("AHUB_RESULT_FILE")
	if resPath == "" {
		if d.MissingEnvError {
			fmt.Fprintln(os.Stderr, "AHUB_RESULT_FILE is not set")
			os.Exit(1)
		}
		*responseParts = append(*responseParts, "AHUB_RESULT_FILE=__MISSING__")
		return
	}
	var payload []byte
	if d.MarkerFile != "" {
		if _, statErr := os.Stat(d.MarkerFile); os.IsNotExist(statErr) {
			if err := os.WriteFile(d.MarkerFile, []byte("1\n"), 0o644); err != nil {
				fmt.Fprintf(os.Stderr, "write marker_file error: %v\n", err)
				os.Exit(1)
			}
		} else if len(d.AltResult) > 0 {
			payload = []byte(d.AltResult)
		}
	}
	if payload == nil {
		switch {
		case d.OversizeBytes > 0:
			if d.OversizeBytes >= 10 {
				payload = []byte(`{"pad":"` + strings.Repeat("X", d.OversizeBytes-10) + `"}`)
			} else {
				payload = []byte(strings.Repeat("X", d.OversizeBytes))
			}
		case d.RawContent != "":
			payload = []byte(d.RawContent)
		case len(d.Result) > 0:
			payload = []byte(d.Result)
		default:
			payload = []byte(`{}`)
		}
	}
	if err := os.WriteFile(resPath, payload, 0o600); err != nil {
		fmt.Fprintf(os.Stderr, "write AHUB_RESULT_FILE error: %v\n", err)
		os.Exit(1)
	}
}

func execExit(d directive) {
	code := d.Code
	if code == 0 {
		code = 1
	}
	msg := d.Message
	if msg == "" {
		msg = "fakeagent exited with non-zero code"
	}
	fmt.Fprintln(os.Stderr, msg)
	os.Exit(code)
}

type acpInboundMsg struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
}

func sleepWithContext(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		return ctx.Err() == nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

func runACPServer(args []string, planDir string) {
	for i := 0; i < len(args); i++ {
		if args[i] == "--log" && i+1 < len(args) {
			fakeLogPathOverride = args[i+1]
		} else if strings.HasPrefix(args[i], "--log=") {
			fakeLogPathOverride = strings.TrimPrefix(args[i], "--log=")
		}
	}
	var writeMu sync.Mutex
	writeRPC := func(v interface{}) {
		b, err := json.Marshal(v)
		if err != nil {
			return
		}
		writeMu.Lock()
		_, _ = os.Stdout.Write(append(b, '\n'))
		writeMu.Unlock()
	}

	replyResult := func(id json.RawMessage, result interface{}) {
		writeRPC(struct {
			JSONRPC string          `json:"jsonrpc"`
			ID      json.RawMessage `json:"id"`
			Result  interface{}     `json:"result"`
		}{
			JSONRPC: "2.0",
			ID:      id,
			Result:  result,
		})
	}

	replyError := func(id json.RawMessage, code int, message string) {
		writeRPC(struct {
			JSONRPC string          `json:"jsonrpc"`
			ID      json.RawMessage `json:"id"`
			Error   map[string]interface{} `json:"error"`
		}{
			JSONRPC: "2.0",
			ID:      id,
			Error:   map[string]interface{}{"code": code, "message": message},
		})
	}

	emitUpdate := func(sessionID string, update map[string]interface{}) {
		writeRPC(map[string]interface{}{
			"jsonrpc": "2.0",
			"method":  "session/update",
			"params": map[string]interface{}{
				"sessionId": sessionID,
				"update":    update,
			},
		})
	}

	var stateMu sync.Mutex
	activeSessionID := ""
	loadedSessionID := ""
	sessionResumed := false
	activeModel := "fake-acp/model-default"
	var promptCancel context.CancelFunc
	var promptWG sync.WaitGroup

	cancelActivePrompt := func() {
		stateMu.Lock()
		fn := promptCancel
		stateMu.Unlock()
		if fn != nil {
			fn()
		}
	}

	reader := bufio.NewReaderSize(os.Stdin, 64*1024)
	for {
		line, err := reader.ReadString('\n')
		if len(line) == 0 && err != nil {
			break
		}
		trimmed := strings.TrimSpace(line)
		if trimmed != "" {
			var msg acpInboundMsg
			if jsonErr := json.Unmarshal([]byte(trimmed), &msg); jsonErr == nil {
				hasID := len(msg.ID) > 0 && string(msg.ID) != "null"
				switch msg.Method {
				case "initialize":
					appendFakeLog(map[string]interface{}{
						"mode":   "acp",
						"method": "initialize",
						"args":   args,
						"cwd":    mustGetwd(),
					})
					replyResult(msg.ID, map[string]interface{}{
						"protocolVersion": 1,
						"agentInfo": map[string]interface{}{
							"name":    "ahub-fakeagent-acp",
							"version": "1.0.0",
						},
						"agentCapabilities": map[string]interface{}{
							"loadSession": true,
						},
						"models": map[string]interface{}{
							"currentModelId": "fake-acp/model-default",
							"availableModels": []map[string]interface{}{
								{
									"id":      "fake-acp/model-default",
									"name":    "Fake ACP Default",
									"efforts": []string{"low", "medium", "high"},
								},
								{
									"id":      "fake-acp/model-fast",
									"name":    "Fake ACP Fast",
									"efforts": []string{"low", "medium"},
								},
							},
						},
					})

				case "session/new":
					sid := fmt.Sprintf("acp_sess_%d", time.Now().UnixNano())
					stateMu.Lock()
					activeSessionID = sid
					loadedSessionID = ""
					sessionResumed = false
					curModel := activeModel
					stateMu.Unlock()
					appendFakeLog(map[string]interface{}{
						"mode":       "acp",
						"method":     "session/new",
						"session_id": sid,
						"cwd":        mustGetwd(),
					})
					replyResult(msg.ID, map[string]interface{}{
						"sessionId": sid,
						"configOptions": []map[string]interface{}{
							{
								"id":           "model",
								"name":         "Model",
								"category":     "model",
								"type":         "select",
								"currentValue": curModel,
								"options": []map[string]interface{}{
									{"value": "fake-acp/model-default", "name": "Fake ACP Default"},
									{"value": "fake-acp/model-fast", "name": "Fake ACP Fast"},
								},
							},
						},
					})

				case "session/load":
					var p struct {
						SessionID string `json:"sessionId"`
					}
					_ = json.Unmarshal(msg.Params, &p)
					sid := strings.TrimSpace(p.SessionID)
					if sid == "" {
						sid = fmt.Sprintf("acp_sess_%d", time.Now().UnixNano())
					}
					stateMu.Lock()
					activeSessionID = sid
					loadedSessionID = sid
					sessionResumed = true
					curModel := activeModel
					stateMu.Unlock()
					appendFakeLog(map[string]interface{}{
						"mode":           "acp",
						"method":         "session/load",
						"session_id":     sid,
						"passed_session": sid,
						"cwd":            mustGetwd(),
					})
					replyResult(msg.ID, map[string]interface{}{
						"sessionId": sid,
						"configOptions": []map[string]interface{}{
							{
								"id":           "model",
								"name":         "Model",
								"category":     "model",
								"type":         "select",
								"currentValue": curModel,
							},
						},
					})

				case "session/set_config_option":
					var p struct {
						ConfigID string `json:"configId"`
						Value    string `json:"value"`
					}
					_ = json.Unmarshal(msg.Params, &p)
					if p.ConfigID == "model" && strings.TrimSpace(p.Value) != "" {
						stateMu.Lock()
						activeModel = strings.TrimSpace(p.Value)
						stateMu.Unlock()
					}
					replyResult(msg.ID, map[string]interface{}{})

				case "session/cancel":
					appendFakeLog(map[string]interface{}{
						"mode":   "acp",
						"method": "session/cancel",
						"cwd":    mustGetwd(),
					})
					cancelActivePrompt()

				case "session/prompt":
					var p struct {
						SessionID string `json:"sessionId"`
						Prompt    []struct {
							Type string `json:"type"`
							Text string `json:"text"`
						} `json:"prompt"`
					}
					_ = json.Unmarshal(msg.Params, &p)
					var sb strings.Builder
					for _, blk := range p.Prompt {
						if blk.Type == "" || blk.Type == "text" {
							sb.WriteString(blk.Text)
						}
					}
					promptText := sb.String()

					idCopy := append(json.RawMessage(nil), msg.ID...)
					stateMu.Lock()
					sid := strings.TrimSpace(p.SessionID)
					if sid == "" {
						sid = activeSessionID
					}
					loaded := loadedSessionID
					resumed := sessionResumed
					model := activeModel
					if promptCancel != nil {
						promptCancel()
					}
					pCtx, pCancel := context.WithCancel(context.Background())
					promptCancel = pCancel
					stateMu.Unlock()

					appendFakeLog(map[string]interface{}{
						"mode":           "acp",
						"method":         "session/prompt",
						"session_id":     sid,
						"passed_session": loaded,
						"resumed":        resumed,
						"model":          model,
						"cwd":            mustGetwd(),
					})

					promptWG.Add(1)
					go func(ctx context.Context, reqID json.RawMessage, sessionID, passedSess string, isResumed bool, curModel, prompt string) {
						defer promptWG.Done()
						var script scriptPayload
						scriptedFromPrompt := false
						if strings.HasPrefix(strings.TrimSpace(prompt), "{") {
							if err := json.Unmarshal([]byte(prompt), &script); err == nil &&
								(len(script.Directives) > 0 || script.Summary != "" || script.Response != "" || script.SessionID != "") {
								scriptedFromPrompt = true
							}
						}
						if !scriptedFromPrompt {
							if planned, ok := claimNextPlanScript(planDir); ok {
								script = planned
							}
						}

						if len(script.Directives) == 0 && script.Response == "" && script.Summary == "" {
							msgText := "fakeagent acp completed"
							if prompt != "" {
								msgText = fmt.Sprintf(
									"fakeagent acp completed (passed_session=%s resumed=%v model=%s prompt_sha256=%x): %s",
									passedSess,
									isResumed,
									curModel,
									sha256.Sum256([]byte(prompt)),
									prompt,
								)
							}
							emitUpdate(sessionID, map[string]interface{}{
								"sessionUpdate": "agent_message_chunk",
								"content":       map[string]interface{}{"type": "text", "text": msgText},
							})
							replyResult(reqID, map[string]interface{}{"stopReason": "end_turn"})
							return
						}

						var responseParts []string
						for _, d := range script.Directives {
							if ctx.Err() != nil {
								replyResult(reqID, map[string]interface{}{"stopReason": "cancelled"})
								return
							}
							switch d.Op {
							case "sleep":
								if !sleepWithContext(ctx, time.Duration(d.Ms)*time.Millisecond) {
									replyResult(reqID, map[string]interface{}{"stopReason": "cancelled"})
									return
								}
							case "emit_ndjson":
								count := d.Count
								if count <= 0 {
									count = 1
								}
								kind := d.Kind
								if kind == "" {
									kind = "tool_use"
								}
								for i := 1; i <= count; i++ {
									if ctx.Err() != nil {
										replyResult(reqID, map[string]interface{}{"stopReason": "cancelled"})
										return
									}
									if kind == "status" {
										emitUpdate(sessionID, map[string]interface{}{
											"sessionUpdate": "agent_thought_chunk",
											"content":       map[string]interface{}{"type": "text", "text": fmt.Sprintf("chunk %d/%d", i, count)},
										})
									} else {
										emitUpdate(sessionID, map[string]interface{}{
											"sessionUpdate": "tool_call",
											"toolCallId":    fmt.Sprintf("tc_%d", i),
											"title":         "fake_tool",
											"kind":          "execute",
											"status":        "in_progress",
											"rawInput": map[string]interface{}{
												"index": i,
												"text":  fmt.Sprintf("chunk %d/%d", i, count),
											},
										})
									}
									if d.Interval > 0 {
										if !sleepWithContext(ctx, time.Duration(d.Interval)*time.Millisecond) {
											replyResult(reqID, map[string]interface{}{"stopReason": "cancelled"})
											return
										}
									}
								}
							case "emit_line":
								emitUpdate(sessionID, map[string]interface{}{
									"sessionUpdate": "agent_message_chunk",
									"content":       map[string]interface{}{"type": "text", "text": d.Line + "\n"},
								})
							case "spawn_grandchild":
								execSpawnGrandchild(d)
							case "dump_env":
								responseParts = append(responseParts, execDumpEnv(d))
							case "big_output":
								n := d.Bytes
								if n <= 0 {
									n = 131072
								}
								responseParts = append(responseParts, strings.Repeat("B", n))
							case "write_result_file":
								execWriteResultFile(d, &responseParts)
							case "exit":
								execExit(d)
							}
						}

						if ctx.Err() != nil {
							replyResult(reqID, map[string]interface{}{"stopReason": "cancelled"})
							return
						}

						finalResp := script.Response
						if len(responseParts) > 0 {
							finalResp = strings.Join(responseParts, "\n")
						}
						if finalResp == "" {
							finalResp = fmt.Sprintf("scripted acp ok (session=%s passed_session=%s resumed=%v)", sessionID, passedSess, isResumed)
						}
						emitUpdate(sessionID, map[string]interface{}{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]interface{}{"type": "text", "text": finalResp},
						})
						replyResult(reqID, map[string]interface{}{"stopReason": "end_turn"})
					}(pCtx, idCopy, sid, loaded, resumed, model, promptText)

				default:
					if hasID {
						replyError(msg.ID, -32601, fmt.Sprintf("method %q not found", msg.Method))
					}
				}
			}
		}
		if err != nil {
			break
		}
	}

	cancelActivePrompt()
	done := make(chan struct{})
	go func() {
		promptWG.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(250 * time.Millisecond):
	}
}

func writeJSONLine(v interface{}) {
	b, _ := json.Marshal(v)
	fmt.Println(string(b))
}

func mustGetwd() string {
	wd, err := os.Getwd()
	if err != nil {
		return ""
	}
	return wd
}
