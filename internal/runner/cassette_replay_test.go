package runner

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

func cassettesDir(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "evals", "fixtures", "cassettes"))
}

// TestCassetteReplayCLIDirtyAndOversizeStream replays sanitized real-format dirty CLI NDJSON
// (ANSI banner noise, truncated JSON fragment, tool noise, plus a >128KB single-line NDJSON frame)
// through ReadLinesBounded + piCLIAdapter parser without panic or raw-NDJSON leakage.
func TestCassetteReplayCLIDirtyAndOversizeStream(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile(filepath.Join(cassettesDir(t), "cli-dirty-stream.ndjson"))
	if err != nil {
		t.Fatalf("read cli-dirty-stream.ndjson: %v", err)
	}

	// Append a >128KB single-line tool_execution_end frame to stress ReadLinesBounded buffer growth.
	oversizeFrame, err := json.Marshal(map[string]interface{}{
		"type":       "tool_execution_end",
		"toolCallId": "call_oversize_160kb",
		"toolName":   "bash",
		"isError":    false,
		"result":     strings.Repeat("x", 160*1024),
	})
	if err != nil {
		t.Fatal(err)
	}

	var combined bytes.Buffer
	combined.Write(raw)
	combined.Write(oversizeFrame)
	combined.WriteByte('\n')

	adapter := cliAdapterFor("pi")
	if adapter == nil {
		t.Fatal("missing pi adapter")
	}
	parser := adapter.NewParser()
	var state cliOutputState
	var emitted []cliEvent

	if err := ReadLinesBounded(&combined, func(line []byte) {
		trimmed := strings.TrimSpace(string(line))
		if trimmed == "" {
			return
		}
		evs, _, _ := parser.ParseLine(trimmed, &state)
		emitted = append(emitted, evs...)
	}); err != nil {
		t.Fatalf("ReadLinesBounded failed on cassette + 160KB frame: %v", err)
	}

	if state.NativeSessionID != "019af0c8-cassette-pi-session" {
		t.Fatalf("NativeSessionID = %q, want 019af0c8-cassette-pi-session", state.NativeSessionID)
	}
	if state.ResolvedModel != "openai-codex/gpt-5.4" {
		t.Fatalf("ResolvedModel = %q, want openai-codex/gpt-5.4", state.ResolvedModel)
	}
	if got := state.FinalOutput.String(); got != "All cassette checks **passed**." {
		t.Fatalf("FinalOutput = %q, want clean assistant markdown", got)
	}
	if !state.SawStructured {
		t.Fatal("expected SawStructured=true")
	}
	for _, ev := range emitted {
		if rawStr, _ := json.Marshal(ev.Payload); len(rawStr) > 32*1024 {
			t.Fatalf("oversize 160KB tool result leaked into emitted event payload (%d bytes)", len(rawStr))
		}
	}
}

// TestCassetteReplayOpenCodeACPHandshakeAndLocationError replays the recorded OpenCode v2.3.0 ACP
// initialize, session/new configOptions catalog, session/update chunks, and -32603 LocationNotFoundError
// frames through ACPDriver over a real subprocess stdio pipe.
func TestCassetteReplayOpenCodeACPHandshakeAndLocationError(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("cassette replay helper uses python3/sh on unix")
	}
	t.Parallel()

	cassettePath := filepath.Join(cassettesDir(t), "opencode-acp-handshake.ndjson")
	rawBytes, err := os.ReadFile(cassettePath)
	if err != nil {
		t.Fatalf("read opencode-acp-handshake.ndjson: %v", err)
	}

	var frames []map[string]interface{}
	sc := bufio.NewScanner(bytes.NewReader(rawBytes))
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var m map[string]interface{}
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatalf("invalid JSON line in opencode cassette: %v", err)
		}
		frames = append(frames, m)
	}
	if len(frames) < 8 {
		t.Fatalf("expected >=8 recorded frames in opencode cassette, got %d", len(frames))
	}

	tmpDir := t.TempDir()
	replayBin := filepath.Join(tmpDir, "replay-opencode-acp.py")
	pyScript := `#!/usr/bin/env python3
import json, os, sys

cassette_path = os.environ["CASSETTE_PATH"]
mode = os.environ.get("CASSETTE_MODE", "success")
frames = [json.loads(line) for line in open(cassette_path, encoding="utf-8") if line.strip()]
init_frame = frames[0]
sess_ok_frame = frames[1]
updates = [f for f in frames if f.get("method") == "session/update"]
prompt_done = frames[6]
sess_err_frame = frames[7]

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    req = json.loads(raw)
    method = req.get("method", "")
    req_id = req.get("id")
    if method == "initialize":
        out = dict(init_frame, id=req_id)
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()
    elif method == "session/new":
        if mode == "location_error":
            out = dict(sess_err_frame, id=req_id)
        else:
            out = dict(sess_ok_frame, id=req_id)
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()
    elif method == "session/prompt":
        for u in updates:
            sys.stdout.write(json.dumps(u) + "\n")
        out = dict(prompt_done, id=req_id)
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()
`
	if err := os.WriteFile(replayBin, []byte(pyScript), 0o755); err != nil {
		t.Fatal(err)
	}

	wrapScript := func(name, mode string) string {
		p := filepath.Join(tmpDir, name)
		body := "#!/bin/sh\nexport CASSETTE_PATH=" + shellQuoteTest(cassettePath) +
			"\nexport CASSETTE_MODE=" + shellQuoteTest(mode) +
			"\nexec python3 " + shellQuoteTest(replayBin) + "\n"
		if err := os.WriteFile(p, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
		return p
	}

	okCmd := wrapScript("opencode-ok.sh", "success")
	drv := NewACPDriver("opencode")
	capInfo, initInfo, err := drv.ProbeWithInfo(context.Background(), config.AgentConfig{
		Enabled:  true,
		Protocol: config.AgentProtocolACP,
		Command:  okCmd,
	})
	if err != nil {
		t.Fatalf("ProbeWithInfo on recorded OpenCode cassette failed: %v", err)
	}
	if initInfo.AgentName != "OpenCode" || initInfo.AgentVersion != "2.3.0" || !initInfo.LoadSession {
		t.Fatalf("unexpected OpenCode initInfo: %+v", initInfo)
	}
	if !capInfo.Available || capInfo.Protocol != config.AgentProtocolACP {
		t.Fatalf("unexpected OpenCode capability: %+v", capInfo)
	}

	// Execute full session/new + session/prompt turn from recorded OpenCode frames.
	res := drv.Execute(context.Background(), RunSpec{
		Run: api.RunRecord{
			ID:         "run_cassette_acp_ok",
			Agent:      "opencode",
			Workdir:    tmpDir,
			Sandbox:    true,
			Prompt:     "check status",
			TimeoutSec: 15,
		},
		AgentName:   "opencode",
		AgentConfig: config.AgentConfig{Enabled: true, Protocol: config.AgentProtocolACP, Command: okCmd},
		Workdir:     tmpDir,
	}, nil)
	if res.Status != "done" {
		t.Fatalf("expected done on recorded OpenCode session, got %+v", res)
	}
	if res.NativeSessionID != "ses_dca9e8a52ffeMg7y0hgBd16Y4O" {
		t.Fatalf("NativeSessionID = %q, want ses_dca9e8a52ffeMg7y0hgBd16Y4O", res.NativeSessionID)
	}
	if res.ResolvedModel != "opencode/iceman-free" {
		t.Fatalf("ResolvedModel = %q, want opencode/iceman-free (extracted from configOptions)", res.ResolvedModel)
	}
	if res.OutputMD != "Repository check complete: zero untracked drift." {
		t.Fatalf("OutputMD = %q", res.OutputMD)
	}

	// Execute recorded -32603 LocationNotFoundError on session/new -> must fail cleanly without hanging.
	errCmd := wrapScript("opencode-err.sh", "location_error")
	errRes := drv.Execute(context.Background(), RunSpec{
		Run: api.RunRecord{
			ID:         "run_cassette_acp_err",
			Agent:      "opencode",
			Workdir:    tmpDir,
			Sandbox:    true,
			Prompt:     "check missing dir",
			TimeoutSec: 15,
		},
		AgentName:   "opencode",
		AgentConfig: config.AgentConfig{Enabled: true, Protocol: config.AgentProtocolACP, Command: errCmd},
		Workdir:     tmpDir,
	}, nil)
	if errRes.Status != "failed" || !strings.Contains(errRes.ErrorMessage, "Internal service failure") {
		t.Fatalf("expected clean failed Result surfacing -32603 message, got %+v", errRes)
	}
}

func shellQuoteTest(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
