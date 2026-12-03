//go:build unix

package runner

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

func TestProcGroupHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_PROCGROUP_HELPER") != "1" {
		return
	}

	pidFile := os.Getenv("PROCGROUP_PID_FILE")
	if os.Getenv("PROCGROUP_ROLE") == "grandchild" {
		if os.Getenv("PROCGROUP_IGNORE_TERM") == "1" {
			signal.Ignore(syscall.SIGTERM)
		}
		if pidFile != "" {
			tmp := pidFile + ".tmp"
			if err := os.WriteFile(tmp, []byte(strconv.Itoa(os.Getpid())), 0o600); err != nil {
				os.Exit(3)
			}
			if err := os.Rename(tmp, pidFile); err != nil {
				os.Exit(4)
			}
		}
		time.Sleep(30 * time.Second)
		os.Exit(0)
	}

	exe, err := os.Executable()
	if err != nil {
		os.Exit(2)
	}
	child := exec.Command(exe, "-test.run=^TestProcGroupHelperProcess$")
	child.Env = append(os.Environ(), "PROCGROUP_ROLE=grandchild")
	if err := child.Start(); err != nil {
		os.Exit(5)
	}
	_ = child.Wait()
	os.Exit(0)
}

func waitForPIDFile(t *testing.T, pidFile string, timeout time.Duration) int {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		raw, err := os.ReadFile(pidFile)
		if err == nil {
			pid, convErr := strconv.Atoi(strings.TrimSpace(string(raw)))
			if convErr == nil && pid > 0 {
				return pid
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for grandchild pid file %s", pidFile)
	return 0
}

func waitForProcessESRCH(pid int, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	var lastErr error
	for {
		lastErr = syscall.Kill(pid, 0)
		if errors.Is(lastErr, syscall.ESRCH) {
			return lastErr
		}
		if time.Now().After(deadline) {
			return lastErr
		}
		time.Sleep(15 * time.Millisecond)
	}
}

func TestStartManagedProcessKillsGrandchildProcessGroup(t *testing.T) {
	t.Parallel()

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	pidFile := filepath.Join(t.TempDir(), "grandchild.pid")

	cmd := exec.Command(exe, "-test.run=^TestProcGroupHelperProcess$")
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"),
		"GO_WANT_PROCGROUP_HELPER=1",
		"PROCGROUP_PID_FILE=" + pidFile,
		"PROCGROUP_IGNORE_TERM=1",
	}

	proc, err := startManagedProcess(cmd)
	if err != nil {
		t.Fatalf("startManagedProcess: %v", err)
	}
	t.Cleanup(func() {
		if cmd.Process != nil && cmd.Process.Pid > 0 {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
	})

	waitDone := make(chan error, 1)
	go func() {
		waitDone <- cmd.Wait()
	}()

	gcPID := waitForPIDFile(t, pidFile, 3*time.Second)
	t.Cleanup(func() { _ = syscall.Kill(gcPID, syscall.SIGKILL) })

	proc.Kill(150 * time.Millisecond)

	select {
	case <-waitDone:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("parent process did not exit within 500ms after proc.Kill")
	}

	if err := waitForProcessESRCH(gcPID, 500*time.Millisecond); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("expected grandchild pid %d to return ESRCH within 500ms, got %v", gcPID, err)
	}
}

func TestCLIDriverCancelKillsGrandchildProcessGroup(t *testing.T) {
	t.Parallel()

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	tmpDir := t.TempDir()
	pidFile := filepath.Join(tmpDir, "grandchild.pid")

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	spec := RunSpec{
		Run: api.RunRecord{
			ID:         "run_procgroup_1",
			ThreadID:   "thr_procgroup_1",
			RootRunID:  "run_procgroup_1",
			Agent:      "procgroup-test",
			Workdir:    tmpDir,
			TimeoutSec: 30,
		},
		AgentName: "procgroup-test",
		AgentConfig: config.AgentConfig{
			Enabled: true,
			Command: exe,
			Args:    []string{"-test.run=^TestProcGroupHelperProcess$"},
		},
		Workdir: tmpDir,
		Env: []string{
			"PATH=" + os.Getenv("PATH"),
			"GO_WANT_PROCGROUP_HELPER=1",
			"PROCGROUP_PID_FILE=" + pidFile,
		},
	}

	resCh := make(chan Result, 1)
	go func() {
		resCh <- NewCLIDriver("procgroup-test").Execute(ctx, spec, nil)
	}()

	gcPID := waitForPIDFile(t, pidFile, 3*time.Second)
	t.Cleanup(func() { _ = syscall.Kill(gcPID, syscall.SIGKILL) })

	cancel()

	var res Result
	select {
	case res = <-resCh:
	case <-time.After(2 * time.Second):
		t.Fatal("CLIDriver.Execute did not return promptly after cancel")
	}

	if res.Status != "cancelled" {
		t.Fatalf("Execute status = %q, want %q (error=%q)", res.Status, "cancelled", res.ErrorMessage)
	}
	if res.ErrorCode != "CANCELLED" {
		t.Fatalf("Execute error_code = %q, want %q", res.ErrorCode, "CANCELLED")
	}

	if err := waitForProcessESRCH(gcPID, 1*time.Second); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("expected grandchild pid %d to return ESRCH within 1s, got %v", gcPID, err)
	}
}
