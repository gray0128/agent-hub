package main

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"testing"

	"github.com/gray0128/agent-hub/internal/cli"
)

func TestMainVersionAndJSONErrorEnvelope(t *testing.T) {
	if version == "" {
		t.Fatalf("expected default non-empty version in cmd/ahub, got empty string")
	}

	origStdout := os.Stdout
	origStderr := os.Stderr
	rOut, wOut, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	rErr, wErr, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout = wOut
	os.Stderr = wErr

	code := cli.Execute([]string{"--json", "unknown-subcommand-check"}, version)

	_ = wOut.Close()
	_ = wErr.Close()
	os.Stdout = origStdout
	os.Stderr = origStderr

	var outBuf, errBuf bytes.Buffer
	_, _ = io.Copy(&outBuf, rOut)
	_, _ = io.Copy(&errBuf, rErr)
	_ = rOut.Close()
	_ = rErr.Close()

	if code == 0 {
		t.Fatalf("expected non-zero exit code for unknown subcommand, got 0")
	}
	var env map[string]interface{}
	if err := json.Unmarshal(outBuf.Bytes(), &env); err != nil {
		t.Fatalf("expected single valid JSON object on stdout, got %q: %v", outBuf.String(), err)
	}
	if env["ok"] != false {
		t.Fatalf("expected ok=false envelope, got %v", env)
	}
}
