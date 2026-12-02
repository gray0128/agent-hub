package service

import (
	"errors"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestWindowsServicePathsAndRunnerScript(t *testing.T) {
	home := filepath.Join("C:", "Users", "demo")
	gotDefault, err := ServiceFilePathForOS("windows", home, "")
	if err != nil {
		t.Fatalf("ServiceFilePathForOS default windows failed: %v", err)
	}
	wantDefault := filepath.Join(home, ".config", "ahub", WindowsRunner)
	if gotDefault != wantDefault {
		t.Fatalf("expected default windows path %q, got %q", wantDefault, gotDefault)
	}

	targetDir := filepath.Join("C:", "ahub-svc")
	gotTarget, err := ServiceFilePathForOS("windows", home, targetDir)
	if err != nil {
		t.Fatalf("ServiceFilePathForOS target windows failed: %v", err)
	}
	wantTarget := filepath.Join(targetDir, WindowsRunner)
	if gotTarget != wantTarget {
		t.Fatalf("expected target windows path %q, got %q", wantTarget, gotTarget)
	}

	script := RenderWindowsRunnerScript(
		`C:\Users\demo\.config\ahub\ahub-shim.exe`,
		`C:\bin\ahub.exe`,
		`C:\Users\demo\.config\ahub\node.json`,
		`C:\Users\demo\.config\ahub\logs\ahub-node.log`,
	)
	for _, needle := range []string{
		"@echo off",
		"node shim --bin",
		`ahub-shim.exe`,
		`C:\bin\ahub.exe`,
		`node.json`,
		`ahub-node.log`,
	} {
		if !strings.Contains(script, needle) {
			t.Fatalf("expected windows runner script to contain %q, got:\n%s", needle, script)
		}
	}
}

func TestWindowsShimGracefulShutdownWindow(t *testing.T) {
	if windowsShimGracefulTimeout < 5*time.Second {
		t.Fatalf("expected windowsShimGracefulTimeout >= 5s, got %v", windowsShimGracefulTimeout)
	}

	t.Run("exits_gracefully_within_window_without_force_kill", func(t *testing.T) {
		waitCh := make(chan error, 1)
		var gracefulCalled, killCalled atomic.Bool

		start := time.Now()
		waitErr, forced := stopChildWithGrace(
			waitCh,
			300*time.Millisecond,
			100*time.Millisecond,
			func() {
				gracefulCalled.Store(true)
				go func() {
					time.Sleep(30 * time.Millisecond)
					waitCh <- nil
				}()
			},
			func() {
				killCalled.Store(true)
			},
		)
		elapsed := time.Since(start)

		if !gracefulCalled.Load() {
			t.Fatal("expected requestGraceful to be called")
		}
		if killCalled.Load() || forced {
			t.Fatalf("expected child exiting within grace window NOT to be force-killed (killCalled=%v forced=%v)", killCalled.Load(), forced)
		}
		if waitErr != nil {
			t.Fatalf("expected nil waitErr, got %v", waitErr)
		}
		if elapsed >= 250*time.Millisecond {
			t.Fatalf("expected early return when child exits gracefully, took %v", elapsed)
		}
	})

	t.Run("waits_full_grace_window_before_force_kill", func(t *testing.T) {
		waitCh := make(chan error, 1)
		var gracefulAt, killAt atomic.Int64
		killedErr := errors.New("process killed")

		grace := 80 * time.Millisecond
		waitErr, forced := stopChildWithGrace(
			waitCh,
			grace,
			200*time.Millisecond,
			func() {
				gracefulAt.Store(time.Now().UnixNano())
			},
			func() {
				killAt.Store(time.Now().UnixNano())
				waitCh <- killedErr
			},
		)

		if !forced {
			t.Fatal("expected forced=true when child hangs past grace window")
		}
		if !errors.Is(waitErr, killedErr) {
			t.Fatalf("expected killedErr propagated, got %v", waitErr)
		}
		if gracefulAt.Load() == 0 || killAt.Load() == 0 {
			t.Fatalf("expected both graceful and kill callbacks called (graceful=%d kill=%d)", gracefulAt.Load(), killAt.Load())
		}
		waited := time.Duration(killAt.Load() - gracefulAt.Load())
		if waited < grace-15*time.Millisecond {
			t.Fatalf("forceKill invoked too early after %v (expected >= %v grace wait)", waited, grace)
		}
	})
}
