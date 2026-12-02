package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
	"github.com/gray0128/agent-hub/internal/runner"
)

func TestFinishRunRetriesTransientErrors(t *testing.T) {
	t.Parallel()
	t.Run("retries_5xx_until_success", func(t *testing.T) {
		t.Parallel()
		var attempts atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !strings.HasSuffix(r.URL.Path, "/complete") {
				http.NotFound(w, r)
				return
			}
			n := attempts.Add(1)
			w.Header().Set("Content-Type", "application/json")
			if n < 3 {
				w.WriteHeader(http.StatusBadGateway)
				_, _ = w.Write([]byte(`{"ok":false,"error":{"code":"UPSTREAM_ERROR","message":"temporary 502"}}`))
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"ok":  true,
				"run": api.RunRecord{ID: "run_retry_502", Status: "done"},
			})
		}))
		defer srv.Close()

		d := New(&config.NodeConfig{
			NodeID:         "macmini",
			HubURL:         srv.URL,
			MaxConcurrency: 1,
		}, "ahub_nod_test", "0.3.1")
		defer d.batcher.Close()

		d.finishRun(context.Background(), "run_retry_502", "macmini:n1", runner.Result{
			Status:   "done",
			Summary:  "all good",
			OutputMD: "completed output",
		})

		if got := attempts.Load(); got != 3 {
			t.Fatalf("expected finishRun to retry 502 and succeed on attempt 3, got %d attempt(s)", got)
		}
	})

	t.Run("retries_network_error_until_success", func(t *testing.T) {
		t.Parallel()
		var attempts atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !strings.HasSuffix(r.URL.Path, "/complete") {
				http.NotFound(w, r)
				return
			}
			n := attempts.Add(1)
			if n == 1 {
				// Simulate abrupt connection drop on first attempt.
				if hj, ok := w.(http.Hijacker); ok {
					conn, _, err := hj.Hijack()
					if err == nil {
						_ = conn.Close()
						return
					}
				}
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"ok":  true,
				"run": api.RunRecord{ID: "run_retry_net", Status: "done"},
			})
		}))
		defer srv.Close()

		d := New(&config.NodeConfig{
			NodeID:         "macmini",
			HubURL:         srv.URL,
			MaxConcurrency: 1,
		}, "ahub_nod_test", "0.3.1")
		defer d.batcher.Close()

		d.finishRun(context.Background(), "run_retry_net", "macmini:n1", runner.Result{
			Status:  "done",
			Summary: "ok",
		})

		if got := attempts.Load(); got != 2 {
			t.Fatalf("expected finishRun to retry network error and succeed on attempt 2, got %d attempt(s)", got)
		}
	})

	for _, status := range []int{400, 401, 403, 404, 409} {
		status := status
		t.Run("no_retry_on_permanent_4xx_"+http.StatusText(status), func(t *testing.T) {
			var attempts atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if !strings.HasSuffix(r.URL.Path, "/complete") {
					http.NotFound(w, r)
					return
				}
				attempts.Add(1)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(status)
				_, _ = w.Write([]byte(`{"ok":false,"error":{"code":"CONFLICT","message":"permanent client error"}}`))
			}))
			defer srv.Close()

			d := New(&config.NodeConfig{
				NodeID:         "macmini",
				HubURL:         srv.URL,
				MaxConcurrency: 1,
			}, "ahub_nod_test", "0.3.1")
			defer d.batcher.Close()

			d.finishRun(context.Background(), "run_no_retry_4xx", "macmini:n1", runner.Result{
				Status:  "done",
				Summary: "ok",
			})

			if got := attempts.Load(); got != 1 {
				t.Fatalf("expected 1 attempt (no retry) for HTTP %d, got %d", status, got)
			}
		})
	}

	t.Run("bounded_retry_stops_after_max_attempts", func(t *testing.T) {
		var attempts atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !strings.HasSuffix(r.URL.Path, "/complete") {
				http.NotFound(w, r)
				return
			}
			attempts.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"ok":false,"error":{"code":"UNAVAILABLE","message":"still down"}}`))
		}))
		defer srv.Close()

		d := New(&config.NodeConfig{
			NodeID:         "macmini",
			HubURL:         srv.URL,
			MaxConcurrency: 1,
		}, "ahub_nod_test", "0.3.1")
		defer d.batcher.Close()
		d.finishRetryBaseDelay = 10 * time.Millisecond
		d.finishRetryMaxDelay = 40 * time.Millisecond

		d.finishRun(context.Background(), "run_retry_exhaust", "macmini:n1", runner.Result{
			Status:  "done",
			Summary: "ok",
		})

		if got := attempts.Load(); got != 5 {
			t.Fatalf("expected finishRun to stop after 5 bounded attempts, got %d", got)
		}
	})
}

func TestReconnectBackoffResetsAfterHandshake(t *testing.T) {
	t.Parallel()
	var attempts atomic.Int32
	closedAt := make(chan time.Time, 8)
	connectedAt := make(chan time.Time, 8)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/claim") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"claimed_runs":[]}`))
			return
		}
		if r.URL.Path != "/ws/node" {
			http.NotFound(w, r)
			return
		}
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()

		connectedAt <- time.Now()
		n := attempts.Add(1)

		_, _, err = c.Read(r.Context())
		if err != nil {
			return
		}
		welcome, _ := json.Marshal(map[string]interface{}{
			"type":                  "hub.welcome",
			"node_id":               "macmini",
			"heartbeat_interval_ms": 25000,
			"has_pending_runs":      false,
		})
		if err := c.Write(r.Context(), websocket.MessageText, welcome); err != nil {
			return
		}
		if n < 3 {
			// Drop connection shortly after successful handshake.
			_ = c.Close(websocket.StatusGoingAway, "server restart")
			closedAt <- time.Now()
			return
		}
		// Keep attempt 3 alive until test cancels daemon.
		_, _, _ = c.Read(r.Context())
	}))
	defer srv.Close()

	d := New(&config.NodeConfig{
		NodeID:         "macmini",
		HubURL:         srv.URL,
		MaxConcurrency: 1,
	}, "ahub_nod_test", "0.3.1")
	d.handshakeTimeout = time.Second
	d.workspaceScanFn = func(roots, skipDirs []string) []api.WorkspaceEntry {
		return []api.WorkspaceEntry{}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- d.Run(ctx)
	}()

	// Wait for 3 connections:
	// conn 1 -> handshake ok -> close 1 -> wait ~1s..1.5s -> conn 2 -> handshake ok -> close 2 -> wait ~1s..1.5s -> conn 3.
	// Without backoff reset, wait before conn 3 is 2s..2.5s!
	<-connectedAt
	close1 := <-closedAt
	conn2 := <-connectedAt
	close2 := <-closedAt

	var conn3 time.Time
	select {
	case conn3 = <-connectedAt:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for conn 3 (gap1=%v)", conn2.Sub(close1))
	}

	cancel()
	<-done

	gap1 := conn2.Sub(close1)
	gap2 := conn3.Sub(close2)
	// Initial backoff is 1s + up to 500ms jitter; without reset, gap2 is >= 2s.
	if gap2 >= 1800*time.Millisecond {
		t.Fatalf("expected reconnect backoff to reset to initial ~1s after successful handshake, got gap1=%v gap2=%v", gap1, gap2)
	}
}

func TestReconnectBackoffEscalatesOnFailureThenResetsAfterHandshake(t *testing.T) {
	t.Parallel()
	var attempts atomic.Int32
	eventTimes := make(chan struct {
		attempt int32
		ts      time.Time
		kind    string
	}, 16)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/claim") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"claimed_runs":[]}`))
			return
		}
		if r.URL.Path != "/ws/node" {
			http.NotFound(w, r)
			return
		}
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()

		n := attempts.Add(1)
		eventTimes <- struct {
			attempt int32
			ts      time.Time
			kind    string
		}{attempt: n, ts: time.Now(), kind: "connect"}

		_, _, err = c.Read(r.Context())
		if err != nil {
			return
		}
		if n <= 3 {
			// Fail handshake 3 times so backoff escalates: 30ms -> 60ms -> 120ms (would be 240ms next without reset).
			_ = c.Close(websocket.StatusInternalError, "handshake fail")
			eventTimes <- struct {
				attempt int32
				ts      time.Time
				kind    string
			}{attempt: n, ts: time.Now(), kind: "close"}
			return
		}
		welcome, _ := json.Marshal(map[string]interface{}{
			"type":                  "hub.welcome",
			"node_id":               "macmini",
			"heartbeat_interval_ms": 25000,
			"has_pending_runs":      false,
		})
		if err := c.Write(r.Context(), websocket.MessageText, welcome); err != nil {
			return
		}
		if n == 4 {
			// Succeed handshake, then disconnect -> backoff must reset to 30ms!
			_ = c.Close(websocket.StatusGoingAway, "restart")
			eventTimes <- struct {
				attempt int32
				ts      time.Time
				kind    string
			}{attempt: n, ts: time.Now(), kind: "close"}
			return
		}
		_, _, _ = c.Read(r.Context())
	}))
	defer srv.Close()

	d := New(&config.NodeConfig{
		NodeID:         "macmini",
		HubURL:         srv.URL,
		MaxConcurrency: 1,
	}, "ahub_nod_test", "0.3.1")
	d.handshakeTimeout = time.Second
	d.reconnectBaseBackoff = 30 * time.Millisecond
	d.reconnectMaxBackoff = 500 * time.Millisecond
	d.reconnectJitterDisabled = true
	d.workspaceScanFn = func(roots, skipDirs []string) []api.WorkspaceEntry {
		return []api.WorkspaceEntry{}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- d.Run(ctx)
	}()

	connects := make(map[int32]time.Time)
	closes := make(map[int32]time.Time)
	for len(connects) < 5 {
		select {
		case ev := <-eventTimes:
			if ev.kind == "connect" {
				connects[ev.attempt] = ev.ts
			} else {
				closes[ev.attempt] = ev.ts
			}
		case <-ctx.Done():
			t.Fatalf("timed out waiting for 5 attempts (got %d)", len(connects))
		}
	}
	cancel()
	<-done

	gapAfterFail3 := connects[4].Sub(closes[3])
	gapAfterSuccess4 := connects[5].Sub(closes[4])
	if gapAfterFail3 < 100*time.Millisecond {
		t.Fatalf("expected backoff after 3 failures to have escalated (~120ms), got %v", gapAfterFail3)
	}
	if gapAfterSuccess4 >= 100*time.Millisecond {
		t.Fatalf("expected backoff after successful handshake on attempt 4 to reset (~30ms), got %v (prior fail3 gap=%v)", gapAfterSuccess4, gapAfterFail3)
	}
}
