package runner

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

type capturedEvent struct {
	kind    string
	payload map[string]interface{}
}

func TestReadLinesBoundedHandlesOver128KB(t *testing.T) {
	huge := strings.Repeat("a", 256*1024)
	input := "short-1\n" + huge + "\nshort-2\n"
	var lines []string
	err := ReadLinesBounded(strings.NewReader(input), func(line []byte) {
		lines = append(lines, string(line))
	})
	if err != nil {
		t.Fatalf("ReadLinesBounded failed: %v", err)
	}
	if len(lines) != 3 {
		t.Fatalf("expected 3 lines, got %d", len(lines))
	}
	if lines[0] != "short-1" || len(lines[1]) != 256*1024 || lines[2] != "short-2" {
		t.Fatalf("unexpected line lengths: %d, %d, %d", len(lines[0]), len(lines[1]), len(lines[2]))
	}
}

func TestExecuteRunPiStreamingFiltersNoiseAndMapsTools(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script test skipped on windows")
	}
	tmpDir := t.TempDir()
	ndjsonPath := filepath.Join(tmpDir, "pi-stream.jsonl")

	marshalLine := func(v interface{}) string {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}

	var lines []string
	lines = append(lines, marshalLine(map[string]interface{}{
		"type":      "session",
		"version":   3,
		"id":        "01a1da3b-test-uuid",
		"cwd":       tmpDir,
		"timestamp": "2026-11-15T10:00:00Z",
	}))
	lines = append(lines, `{"type":"agent_start"}`, `{"type":"turn_start"}`)
	lines = append(lines, marshalLine(map[string]interface{}{
		"type": "message_start",
		"message": map[string]interface{}{
			"role":    "assistant",
			"content": []interface{}{},
		},
	}))
	for i := 0; i < 150; i++ {
		deltaType := "thinking_delta"
		delta := fmt.Sprintf("thought-%d ", i)
		if i >= 120 {
			deltaType = "toolcall_delta"
			delta = fmt.Sprintf("arg-%d", i)
		}
		lines = append(lines, marshalLine(map[string]interface{}{
			"type": "message_update",
			"assistantMessageEvent": map[string]interface{}{
				"type":  deltaType,
				"delta": delta,
			},
		}))
	}
	lines = append(lines, marshalLine(map[string]interface{}{
		"type": "message_end",
		"message": map[string]interface{}{
			"role":     "assistant",
			"provider": "openai-codex",
			"model":    "gpt-5.4",
			"content": []interface{}{
				map[string]interface{}{"type": "thinking", "thinking": "internal thought"},
				map[string]interface{}{"type": "toolCall", "id": "call_1", "name": "bash"},
			},
		},
	}))
	lines = append(lines, marshalLine(map[string]interface{}{
		"type":       "tool_execution_start",
		"toolCallId": "call_1",
		"toolName":   "bash",
		"args":       map[string]interface{}{"command": "git status --short"},
	}))
	for i := 0; i < 20; i++ {
		lines = append(lines, marshalLine(map[string]interface{}{
			"type":       "tool_execution_update",
			"toolCallId": "call_1",
			"toolName":   "bash",
			"partialResult": map[string]interface{}{
				"content": []interface{}{map[string]interface{}{"type": "text", "text": fmt.Sprintf("line %d", i)}},
			},
		}))
	}
	lines = append(lines, marshalLine(map[string]interface{}{
		"type":       "tool_execution_end",
		"toolCallId": "call_1",
		"toolName":   "bash",
		"isError":    false,
		"result":     strings.Repeat("stdout ", 2000),
	}))
	lines = append(lines, marshalLine(map[string]interface{}{
		"type": "turn_end",
		"message": map[string]interface{}{
			"role":       "assistant",
			"provider":   "openai-codex",
			"model":      "gpt-5.4",
			"stopReason": "toolUse",
			"usage":      map[string]interface{}{"input": 100, "output": 20},
		},
		"toolResults": []interface{}{strings.Repeat("huge-tool-result-", 3000)},
	}))

	// Turn 2 streams actual assistant markdown answer
	lines = append(lines, `{"type":"turn_start"}`)
	lines = append(lines, marshalLine(map[string]interface{}{
		"type":    "message_start",
		"message": map[string]interface{}{"role": "assistant", "content": []interface{}{}},
	}))
	lines = append(lines,
		marshalLine(map[string]interface{}{"type": "message_update", "assistantMessageEvent": map[string]interface{}{"type": "text_delta", "delta": "Hello **world**"}}),
		marshalLine(map[string]interface{}{"type": "message_update", "assistantMessageEvent": map[string]interface{}{"type": "text_delta", "delta": "\nDone."}}),
	)
	assistantMsg2 := map[string]interface{}{
		"role":       "assistant",
		"provider":   "openai-codex",
		"model":      "gpt-5.4",
		"stopReason": "stop",
		"content": []interface{}{
			map[string]interface{}{"type": "thinking", "thinking": "secret reasoning"},
			map[string]interface{}{"type": "text", "text": "Hello **world**\nDone."},
		},
	}
	lines = append(lines, marshalLine(map[string]interface{}{"type": "message_end", "message": assistantMsg2}))
	lines = append(lines, marshalLine(map[string]interface{}{"type": "turn_end", "message": assistantMsg2, "toolResults": []interface{}{}}))
	lines = append(lines, marshalLine(map[string]interface{}{
		"type": "agent_end",
		"messages": []interface{}{
			map[string]interface{}{"role": "user", "content": []interface{}{map[string]interface{}{"type": "text", "text": "user prompt"}}},
			assistantMsg2,
			map[string]interface{}{"role": "toolResult", "content": []interface{}{map[string]interface{}{"type": "text", "text": "tool stdout should not leak"}}},
		},
	}))

	if err := os.WriteFile(ndjsonPath, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	fakePi := filepath.Join(tmpDir, "fake-pi")
	script := "#!/usr/bin/env bash\ncat \"" + ndjsonPath + "\"\n"
	if err := os.WriteFile(fakePi, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var events []capturedEvent
	res := ExecuteRun(
		context.Background(),
		api.RunRecord{ID: "run_pi_1", Agent: "pi", Workdir: tmpDir, Prompt: "inspect", TimeoutSec: 15},
		&config.NodeConfig{HubURL: "https://ahub.bobocai.win"},
		config.AgentConfig{Command: fakePi},
		Callbacks{
			OnEvent: func(kind string, payload map[string]interface{}) {
				mu.Lock()
				events = append(events, capturedEvent{kind: kind, payload: payload})
				mu.Unlock()
			},
		},
	)

	if res.Status != "done" {
		t.Fatalf("expected status done, got %q (err=%s)", res.Status, res.ErrorMessage)
	}
	if res.NativeSessionID != "01a1da3b-test-uuid" {
		t.Fatalf("expected session.id extracted as 01a1da3b-test-uuid, got %q", res.NativeSessionID)
	}
	if res.ResolvedModel != "openai-codex/gpt-5.4" {
		t.Fatalf("expected ResolvedModel=openai-codex/gpt-5.4, got %q", res.ResolvedModel)
	}
	if res.OutputMD != "Hello **world**\nDone." {
		t.Fatalf("expected clean assistant OutputMD, got %q", res.OutputMD)
	}
	if len(events) > 6 {
		t.Fatalf("expected streaming noise filtered (<=6 events), got %d events: %+v", len(events), events)
	}

	var sawToolUse, sawTurnEnd bool
	for _, ev := range events {
		if rawType, _ := ev.payload["type"].(string); rawType == "message_update" || rawType == "tool_execution_update" || rawType == "turn_start" || rawType == "agent_start" {
			t.Fatalf("unexpected unfiltered streaming event %q: %+v", rawType, ev.payload)
		}
		if ev.kind == "tool_use" {
			sawToolUse = true
			if ev.payload["tool"] != "bash" || ev.payload["command"] != "git status --short" || ev.payload["tool_call_id"] != "call_1" {
				t.Fatalf("unexpected compact tool_use payload: %+v", ev.payload)
			}
		}
		if ev.kind == "turn_end" {
			sawTurnEnd = true
			if _, exists := ev.payload["toolResults"]; exists {
				t.Fatalf("expected turn_end toolResults stripped: %+v", ev.payload)
			}
			if _, exists := ev.payload["message"]; exists {
				t.Fatalf("expected turn_end message body stripped: %+v", ev.payload)
			}
		}
	}
	if !sawToolUse || !sawTurnEnd {
		t.Fatalf("expected both tool_use and turn_end events, got %+v", events)
	}
}

func TestExecuteRunPiCancelledMidStreamDoesNotDumpNDJSON(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script test skipped on windows")
	}
	t.Parallel()

	t.Run("cancelled_during_thinking_has_empty_output", func(t *testing.T) {
		t.Parallel()
		tmpDir := t.TempDir()
		fakePi := filepath.Join(tmpDir, "fake-pi")
		script := `#!/usr/bin/env bash
printf '{"type":"session","version":3,"id":"sess-cancel-1","cwd":"/tmp"}\n'
printf '{"type":"agent_start"}\n'
for i in $(seq 1 30); do
  printf '{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"thinking step %d"}}\n' "$i"
done
printf '{"type":"tool_execution_start","toolCallId":"call_hold","toolName":"bash","args":{"command":"sleep 10"}}\n'
sleep 10
`
		if err := os.WriteFile(fakePi, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		readyToCancel := make(chan struct{}, 1)
		resCh := make(chan Result, 1)
		go func() {
			resCh <- ExecuteRun(
				ctx,
				api.RunRecord{ID: "run_cancel_think", Agent: "pi", Workdir: tmpDir, Prompt: "hi", TimeoutSec: 15},
				&config.NodeConfig{HubURL: "https://ahub.bobocai.win"},
				config.AgentConfig{Command: fakePi},
				Callbacks{
					OnEvent: func(kind string, payload map[string]interface{}) {
						if kind == "tool_use" {
							select {
							case readyToCancel <- struct{}{}:
							default:
							}
						}
					},
				},
			)
		}()

		select {
		case <-readyToCancel:
			cancel()
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for fake-pi events")
		}

		res := <-resCh
		if res.Status != "cancelled" {
			t.Fatalf("expected status cancelled, got %q (err=%s)", res.Status, res.ErrorMessage)
		}
		if res.NativeSessionID != "sess-cancel-1" {
			t.Fatalf("expected NativeSessionID=sess-cancel-1, got %q", res.NativeSessionID)
		}
		if res.OutputMD != "" {
			t.Fatalf("expected empty OutputMD when cancelled without assistant text (must not dump NDJSON), got %q", res.OutputMD)
		}
		if res.Summary != "Cancelled by user" {
			t.Fatalf("expected summary 'Cancelled by user', got %q", res.Summary)
		}
	})

	t.Run("cancelled_mid_text_delta_preserves_streamed_text", func(t *testing.T) {
		t.Parallel()
		tmpDir := t.TempDir()
		fakePi := filepath.Join(tmpDir, "fake-pi")
		script := `#!/usr/bin/env bash
printf '{"type":"session","version":3,"id":"sess-cancel-2","cwd":"/tmp"}\n'
printf '{"type":"message_start","message":{"role":"assistant","content":[]}}\n'
printf '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Partial "}}\n'
printf '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"answer"}}\n'
printf '{"type":"tool_execution_start","toolCallId":"call_hold","toolName":"bash","args":{"command":"sleep 10"}}\n'
sleep 10
`
		if err := os.WriteFile(fakePi, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		readyToCancel := make(chan struct{}, 1)
		resCh := make(chan Result, 1)
		go func() {
			resCh <- ExecuteRun(
				ctx,
				api.RunRecord{ID: "run_cancel_text", Agent: "pi", Workdir: tmpDir, Prompt: "hi", TimeoutSec: 15},
				&config.NodeConfig{HubURL: "https://ahub.bobocai.win"},
				config.AgentConfig{Command: fakePi},
				Callbacks{
					OnEvent: func(kind string, payload map[string]interface{}) {
						if kind == "tool_use" {
							select {
							case readyToCancel <- struct{}{}:
							default:
							}
						}
					},
				},
			)
		}()

		select {
		case <-readyToCancel:
			cancel()
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for fake-pi events")
		}

		res := <-resCh
		if res.Status != "cancelled" {
			t.Fatalf("expected status cancelled, got %q", res.Status)
		}
		if res.OutputMD != "Partial answer" {
			t.Fatalf("expected streamed partial text 'Partial answer', got %q", res.OutputMD)
		}
	})
}

func TestBuildSummaryExtractsLeadParagraph(t *testing.T) {
	cases := []struct {
		name     string
		outputMD string
		fallback string
		want     string
	}{
		{
			name: "structured report picks lead conclusion over trailing footnote",
			outputMD: strings.Join([]string{
				"已为三台主机全局安装 lencx/skills 中的两个 skill。",
				"",
				"### 安装与验证结果",
				"",
				"| 主机 | 状态 |",
				"| --- | --- |",
				"| MacMini | tracked |",
				"",
				"- 该避坑经验已通过 memctl 追加记录至 [antigravity-skills-path.md](file:///Users/demo/memory/notes/antigravity-skills-path.md)。",
			}, "\n"),
			fallback: "Completed",
			want:     "已为三台主机全局安装 lencx/skills 中的两个 skill。",
		},
		{
			name:     "skips leading heading and picks first prose paragraph",
			outputMD: "## 结论\n\n任务已完成，全部测试通过。\n\n## 附注\n\n次要信息。",
			fallback: "Completed",
			want:     "任务已完成，全部测试通过。",
		},
		{
			name:     "skips leading fenced code block before prose",
			outputMD: "```bash\necho debug\n```\n\n部署成功，版本 v0.3.1 已上线。",
			fallback: "Completed",
			want:     "部署成功，版本 v0.3.1 已上线。",
		},
		{
			name:     "cleans local file links and bullet prefixes",
			outputMD: "- 已更新 [adapters.go](file:///Volumes/demo/internal/runner/adapters.go) 中的摘要提取。",
			fallback: "Completed",
			want:     "已更新 `adapters.go` 中的摘要提取。",
		},
		{
			name:     "normalizes uppercase FILE:// and file://host links to inline code",
			outputMD: "已生成 [report.md](FILE:///Users/demo/report.md) 与 [readme.txt](File://localhost/Users/demo/readme.txt)，参考 [线上文档](https://example.com/docs)。",
			fallback: "Completed",
			want:     "已生成 `report.md` 与 `readme.txt`，参考 [线上文档](https://example.com/docs)。",
		},
		{
			name:     "heading only falls back to heading text",
			outputMD: "# 部署完成",
			fallback: "Completed",
			want:     "部署完成",
		},
		{
			name:     "empty output uses fallback",
			outputMD: "   \n\n  ",
			fallback: "Completed",
			want:     "Completed",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := buildSummary(tc.outputMD, tc.fallback)
			if got != tc.want {
				t.Fatalf("buildSummary() = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestExecuteRunStderrCaptureBounded(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script test skipped on windows")
	}
	t.Parallel()
	tmpDir := t.TempDir()
	fakeBin := filepath.Join(tmpDir, "noisy-stderr")
	// Emit ~200 KB of stderr (200 lines x 1024 bytes) and zero stdout so OutputMD falls back to rawStderrLines.
	script := `#!/usr/bin/env bash
line="$(printf '%01024d' 0)"
for i in $(seq 1 200); do
  printf '%s\n' "$line" >&2
done
`
	if err := os.WriteFile(fakeBin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	res := ExecuteRun(
		context.Background(),
		api.RunRecord{
			ID:         "run_stderr_cap",
			Agent:      "custom_cli",
			Workdir:    tmpDir,
			Prompt:     "noisy",
			TimeoutSec: 15,
		},
		&config.NodeConfig{HubURL: "https://ahub.bobocai.win"},
		config.AgentConfig{Command: fakeBin},
		Callbacks{},
	)

	const maxAllowed = 64 * 1024
	if res.Status != "done" {
		t.Fatalf("expected done status, got %q (%s)", res.Status, res.ErrorMessage)
	}
	if len(res.OutputMD) == 0 {
		t.Fatalf("expected non-empty stderr fallback OutputMD")
	}
	if len(res.OutputMD) > maxAllowed || res.OutputBytes > maxAllowed {
		t.Fatalf("expected rawStderrLines capped at <= %d bytes, got len=%d OutputBytes=%d", maxAllowed, len(res.OutputMD), res.OutputBytes)
	}
}

func TestExecuteRunReleasesMutexBeforeOnEvent(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script test skipped on windows")
	}
	t.Parallel()
	tmpDir := t.TempDir()
	triggerPath := filepath.Join(tmpDir, "go-stderr")
	fakeBin := filepath.Join(tmpDir, "mutex-check")
	script := `#!/usr/bin/env bash
printf '{"type":"turn_start"}\n'
for i in $(seq 1 200); do
  if [[ -f "` + triggerPath + `" ]]; then
    break
  fi
  sleep 0.01
done
printf 'stderr-unblocked\n' >&2
`
	if err := os.WriteFile(fakeBin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	stderrSeen := make(chan struct{})
	var closeOnce sync.Once
	var blockedTimedOut bool

	res := ExecuteRun(
		context.Background(),
		api.RunRecord{
			ID:         "run_mutex_release",
			Agent:      "pi",
			Workdir:    tmpDir,
			Prompt:     "mutex test",
			TimeoutSec: 15,
		},
		&config.NodeConfig{HubURL: "https://ahub.bobocai.win"},
		config.AgentConfig{Command: fakeBin},
		Callbacks{
			OnEvent: func(kind string, payload map[string]interface{}) {
				if kind == "status" || kind == "thought" {
					_ = os.WriteFile(triggerPath, []byte("go"), 0o600)
					select {
					case <-stderrSeen:
					case <-time.After(1 * time.Second):
						blockedTimedOut = true
					}
				} else if kind == "stderr_warn" {
					closeOnce.Do(func() { close(stderrSeen) })
				}
			},
		},
	)

	if res.Status != "done" {
		t.Fatalf("expected done status, got %q (%s)", res.Status, res.ErrorMessage)
	}
	if blockedTimedOut {
		t.Fatalf("DEADLOCK: parser mutex was still held while invoking OnEvent callback, blocking concurrent stderr goroutine")
	}
}

func TestSplitCLIAdaptersStdinPromptDeliveryAndGenericAdapter(t *testing.T) {
	t.Parallel()
	longSecretPrompt := "multiline prompt\nline 2\n" + strings.Repeat("p", 4096)

	// 1. Verify stdin-capable adapters (codex, claude, codebuddy, pi, omp, generic custom) put prompt on stdin and NOT in argv.
	for _, agentName := range []string{"pi", "custom_cli-1"} {
		t.Run("stdin_off_argv_"+agentName, func(t *testing.T) {
			_, args, stdinPrompt, err := BuildCommandSpec(api.RunRecord{
				Agent:   agentName,
				Sandbox: true,
				Prompt:  longSecretPrompt,
			}, config.AgentConfig{Command: agentName})
			if err != nil {
				t.Fatalf("BuildCommandSpec(%s) error: %v", agentName, err)
			}
			if stdinPrompt != longSecretPrompt {
				t.Fatalf("%s expected prompt delivered via stdin, got len=%d want len=%d", agentName, len(stdinPrompt), len(longSecretPrompt))
			}
			for _, a := range args {
				if strings.Contains(a, "multiline prompt") || strings.Contains(a, "pppppp") {
					t.Fatalf("%s leaked prompt into argv: %q", agentName, a)
				}
			}
		})
	}

	if runtime.GOOS == "windows" {
		return
	}

	// 2. End-to-end execution via CLIDriver verifying child receives exact prompt on stdin for claude, pi, omp, and custom_cli.
	tmpDir := t.TempDir()
	stdinDump := filepath.Join(tmpDir, "stdin.txt")
	argvDump := filepath.Join(tmpDir, "argv.txt")

	makeEchoScript := func(name, stdoutJSON string) string {
		p := filepath.Join(tmpDir, name)
		script := "#!/usr/bin/env bash\nset -euo pipefail\n" +
			`printf '%s\n' "$@" > "` + argvDump + `"` + "\n" +
			`cat > "` + stdinDump + `"` + "\n" +
			stdoutJSON + "\n"
		if err := os.WriteFile(p, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		return p
	}

	cases := []struct {
		agent       string
		stdoutCmd   string
		wantOutput  string
		wantSession string
	}{
		{
			agent:       "pi",
			stdoutCmd:   `printf '{"type":"session","id":"pi_sess_1"}\n{"type":"agent_end","messages":[{"role":"assistant","content":[{"type":"text","text":"pi stdin ok"}]}]}\n'`,
			wantOutput:  "pi stdin ok",
			wantSession: "pi_sess_1",
		},
		{
			agent:       "custom_cli-1",
			stdoutCmd:   `printf 'plain custom stdout line 1\nplain custom stdout line 2\n'`,
			wantOutput:  "plain custom stdout line 1\nplain custom stdout line 2",
			wantSession: "",
		},
	}

	for _, tc := range cases {
		t.Run("execute_stdin_"+tc.agent, func(t *testing.T) {
			bin := makeEchoScript("fake-"+tc.agent+".sh", tc.stdoutCmd)
			prompt := "exact stdin payload for " + tc.agent + "\nline2"
			driver := DriverFor(tc.agent, config.AgentConfig{Enabled: true, Command: bin})
			res := driver.Execute(context.Background(), RunSpec{
				Run: api.RunRecord{
					ID:         "run_stdin_" + tc.agent,
					ThreadID:   "thr_stdin",
					RootRunID:  "run_stdin_" + tc.agent,
					Agent:      tc.agent,
					Workdir:    tmpDir,
					Sandbox:    true,
					Prompt:     prompt,
					TimeoutSec: 15,
				},
				AgentName:   tc.agent,
				AgentConfig: config.AgentConfig{Enabled: true, Command: bin},
				Workdir:     tmpDir,
				HubURL:      "https://ahub.bobocai.win",
			}, SinkFromCallbacks(Callbacks{}))

			if res.Status != "done" {
				t.Fatalf("%s expected done, got %+v", tc.agent, res)
			}
			if res.OutputMD != tc.wantOutput {
				t.Fatalf("%s OutputMD = %q, want %q", tc.agent, res.OutputMD, tc.wantOutput)
			}
			if res.NativeSessionID != tc.wantSession {
				t.Fatalf("%s NativeSessionID = %q, want %q", tc.agent, res.NativeSessionID, tc.wantSession)
			}
			gotStdin, err := os.ReadFile(stdinDump)
			if err != nil {
				t.Fatal(err)
			}
			if string(gotStdin) != prompt {
				t.Fatalf("%s child stdin = %q, want %q", tc.agent, string(gotStdin), prompt)
			}
			gotArgv, _ := os.ReadFile(argvDump)
			if strings.Contains(string(gotArgv), "exact stdin payload") {
				t.Fatalf("%s prompt leaked into child argv: %q", tc.agent, string(gotArgv))
			}
		})
	}
}

func TestTruncateStrLinkAndBacktickSafe(t *testing.T) {
	cases := []struct {
		name     string
		input    string
		maxChars int
		want     string
	}{
		{
			name:     "mid_link_url_backtracks_before_open_bracket",
			input:    "查看报告 [report.md](https://example.com/very/long/path) 获取详情",
			maxChars: 20, // lands inside (https://...
			want:     "查看报告...",
		},
		{
			name:     "mid_link_label_backtracks_before_open_bracket",
			input:    "查看报告 [very-long-report-name.md](https://example.com/path) 获取详情",
			maxChars: 14, // lands inside [very-long-...
			want:     "查看报告...",
		},
		{
			name:     "closed_link_before_cut_is_preserved",
			input:    "查看 [a.md](https://a.co) 以及后续很长的一段说明文本",
			maxChars: 25,
			want:     "查看 [a.md](https://a.co) 以...",
		},
		{
			name:     "mid_backtick_backtracks_before_opening_tick",
			input:    "已更新 `internal/runner/adapters.go` 中的摘要提取逻辑",
			maxChars: 18, // lands inside `internal/runner/...`
			want:     "已更新...",
		},
		{
			name:     "closed_backtick_before_cut_is_preserved",
			input:    "已更新 `a.go` 以及后续很长的一段说明文本",
			maxChars: 15,
			want:     "已更新 `a.go` 以及后续...",
		},
		{
			name:     "non_link_brackets_are_not_treated_as_markdown_links",
			input:    "[INFO] 任务执行完成，正在整理输出摘要信息",
			maxChars: 12,
			want:     "[INFO] 任务执行完...",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := truncateStr(tc.input, tc.maxChars)
			if got != tc.want {
				t.Fatalf("truncateStr(%q, %d) = %q, want %q", tc.input, tc.maxChars, got, tc.want)
			}
		})
	}
}

func TestCLIDriverProbeDistinguishesStaticFallbackFromDynamicFailure(t *testing.T) {
	t.Parallel()

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	t.Run("codex_generic_static_fallback_returns_nil_error", func(t *testing.T) {
		t.Parallel()
		cap, probeErr := NewCLIDriver("codex").Probe(context.Background(), config.AgentConfig{
			Enabled: true,
			Command: exe,
		})
		if probeErr != nil {
			t.Fatalf("expected nil error for static genericCLIAdapter fallback, got %v", probeErr)
		}
		if !cap.Available || cap.CatalogStatus != "fallback" {
			t.Fatalf("expected available=true catalog_status=fallback, got %+v", cap)
		}
	})

	if runtime.GOOS == "windows" {
		return
	}

	t.Run("pi_command_failure_returns_error", func(t *testing.T) {
		t.Parallel()
		tmpDir := t.TempDir()
		failPi := filepath.Join(tmpDir, "fail-pi.sh")
		if err := os.WriteFile(failPi, []byte("#!/bin/sh\necho boom >&2\nexit 1\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		cap, probeErr := NewCLIDriver("pi").Probe(context.Background(), config.AgentConfig{
			Enabled: true,
			Command: failPi,
		})
		if probeErr == nil {
			t.Fatalf("expected non-nil error for failing pi --list-models probe, got cap=%+v", cap)
		}
		if !cap.Available || cap.CatalogStatus != "fallback" {
			t.Fatalf("expected available=true catalog_status=fallback on failing pi probe, got %+v", cap)
		}
	})

	t.Run("pi_empty_output_returns_error", func(t *testing.T) {
		t.Parallel()
		tmpDir := t.TempDir()
		emptyPi := filepath.Join(tmpDir, "empty-pi.sh")
		if err := os.WriteFile(emptyPi, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		cap, probeErr := NewCLIDriver("pi").Probe(context.Background(), config.AgentConfig{
			Enabled: true,
			Command: emptyPi,
		})
		if probeErr == nil {
			t.Fatalf("expected non-nil error for empty pi --list-models output, got cap=%+v", cap)
		}
		if cap.CatalogStatus != "fallback" {
			t.Fatalf("expected catalog_status=fallback on empty pi output, got %+v", cap)
		}
	})

	t.Run("pi_valid_output_returns_ready_nil_error", func(t *testing.T) {
		t.Parallel()
		tmpDir := t.TempDir()
		okPi := filepath.Join(tmpDir, "ok-pi.sh")
		script := "#!/bin/sh\nprintf 'provider model context max-out thinking\\nopenai gpt-5 128k 16k yes\\n'\n"
		if err := os.WriteFile(okPi, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		cap, probeErr := NewCLIDriver("pi").Probe(context.Background(), config.AgentConfig{
			Enabled: true,
			Command: okPi,
		})
		if probeErr != nil {
			t.Fatalf("expected nil error for valid pi probe, got %v", probeErr)
		}
		if !cap.Available || cap.CatalogStatus != "ready" || len(cap.Models) != 1 || cap.Models[0].ID != "openai/gpt-5" {
			t.Fatalf("unexpected valid pi capability: %+v", cap)
		}
	})
}
