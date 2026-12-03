package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

type recordedClaim struct {
	at  time.Time
	req api.ClaimRequest
}

func TestServeClaimsImmediatelyAfterHello(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(context.Background())
	var runErr error
	var runDone chan struct{}
	var srv *httptest.Server
	t.Cleanup(func() {
		cancel()
		if runDone != nil {
			select {
			case <-runDone:
			case <-time.After(3 * time.Second):
			}
		}
		if srv != nil {
			srv.Close()
		}
	})

	workdir := t.TempDir()
	pendingRun := api.RunRecord{
		ID:         "run_m2_1",
		ThreadID:   "thr_m2_1",
		RootRunID:  "run_m2_1",
		NodeID:     "macmini",
		Agent:      "agy",
		Workdir:    workdir,
		Prompt:     "claim after hello",
		TimeoutSec: 30,
	}

	var queueMu sync.Mutex
	pending := []api.RunRecord{pendingRun}

	helloNonceCh := make(chan string, 1)
	welcomeSentAtCh := make(chan time.Time, 1)
	claimCh := make(chan recordedClaim, 4)
	completeCh := make(chan api.CompleteRunRequest, 1)
	wsErrCh := make(chan error, 4)

	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/ws/node":
			c, err := websocket.Accept(w, r, nil)
			if err != nil {
				wsErrCh <- err
				return
			}
			defer c.CloseNow()

			_, data, err := c.Read(r.Context())
			if err != nil {
				return
			}
			var hello struct {
				Type      string `json:"type"`
				ConnNonce string `json:"conn_nonce"`
			}
			if err := json.Unmarshal(data, &hello); err != nil {
				wsErrCh <- err
				return
			}
			if hello.Type == "node.hello" {
				select {
				case helloNonceCh <- hello.ConnNonce:
				default:
				}
			}

			welcome, _ := json.Marshal(map[string]interface{}{
				"type":                  "hub.welcome",
				"heartbeat_interval_ms": 25000,
				"has_pending_runs":      false,
			})
			sentAt := time.Now()
			if err := c.Write(r.Context(), websocket.MessageText, welcome); err != nil {
				return
			}
			select {
			case welcomeSentAtCh <- sentAt:
			default:
			}

			for {
				if _, _, err := c.Read(r.Context()); err != nil {
					return
				}
			}

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/nodes/macmini/claim":
			at := time.Now()
			var req api.ClaimRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			queueMu.Lock()
			claimed := pending
			pending = nil
			queueMu.Unlock()
			if claimed == nil {
				claimed = []api.RunRecord{}
			}
			claimCh <- recordedClaim{at: at, req: req}

			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"ok":           true,
				"claimed_runs": claimed,
			})

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/runs/run_m2_1/complete":
			var body api.CompleteRunRequest
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"ok": true,
				"run": api.RunRecord{
					ID:     "run_m2_1",
					Status: body.Status,
				},
			})
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case completeCh <- body:
			default:
			}

		default:
			http.NotFound(w, r)
		}
	}))

	cfg := &config.NodeConfig{
		NodeID:               "macmini",
		HubURL:               srv.URL,
		MaxConcurrency:       2,
		HeartbeatIntervalSec: 25,
		Agents:               map[string]config.AgentConfig{},
	}
	d := New(cfg, "node_tok", "0.1.0")
	d.workspaceScanFn = func(_, _ []string) []api.WorkspaceEntry { return nil }
	d.orphanResultTempDir = t.TempDir()

	runDone = make(chan struct{})
	go func() {
		defer close(runDone)
		runErr = d.Run(ctx)
	}()

	var helloNonce string
	select {
	case helloNonce = <-helloNonceCh:
	case err := <-wsErrCh:
		t.Fatalf("ws server error: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for node.hello")
	}

	var welcomeAt time.Time
	select {
	case welcomeAt = <-welcomeSentAtCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for hub.welcome send")
	}

	var claim recordedClaim
	select {
	case claim = <-claimCh:
	case <-time.After(1 * time.Second):
		t.Fatal("timed out waiting for POST /claim after hub.welcome")
	}

	if claim.req.ConnNonce != helloNonce {
		t.Fatalf("claim conn_nonce = %q, want %q", claim.req.ConnNonce, helloNonce)
	}
	if delta := claim.at.Sub(welcomeAt); delta > 500*time.Millisecond {
		t.Fatalf("POST /claim arrived %s after hub.welcome, want <= 500ms", delta)
	}

	var completeReq api.CompleteRunRequest
	select {
	case completeReq = <-completeCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for POST /runs/run_m2_1/complete")
	}
	if completeReq.Status != "failed" || completeReq.ErrorCode != "AGENT_DISABLED" {
		t.Fatalf("unexpected complete payload: %+v", completeReq)
	}

	cancel()
	select {
	case <-runDone:
		if runErr != nil {
			t.Fatalf("Daemon.Run returned unexpected error: %v", runErr)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Daemon.Run did not exit cleanly after cancel")
	}
	srv.Close()
}

func TestServeClaimsImmediatelyOnHubWake(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(context.Background())
	var runErr error
	var runDone chan struct{}
	var srv *httptest.Server
	t.Cleanup(func() {
		cancel()
		if runDone != nil {
			select {
			case <-runDone:
			case <-time.After(3 * time.Second):
			}
		}
		if srv != nil {
			srv.Close()
		}
	})

	helloNonceCh := make(chan string, 1)
	initialClaimDone := make(chan struct{})
	var initialClaimOnce sync.Once
	wakeSentAtCh := make(chan time.Time, 1)
	claimCh := make(chan recordedClaim, 4)
	wsErrCh := make(chan error, 4)

	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/ws/node":
			c, err := websocket.Accept(w, r, nil)
			if err != nil {
				wsErrCh <- err
				return
			}
			defer c.CloseNow()

			_, data, err := c.Read(r.Context())
			if err != nil {
				return
			}
			var hello struct {
				Type      string `json:"type"`
				ConnNonce string `json:"conn_nonce"`
			}
			if err := json.Unmarshal(data, &hello); err != nil {
				wsErrCh <- err
				return
			}
			if hello.Type == "node.hello" {
				select {
				case helloNonceCh <- hello.ConnNonce:
				default:
				}
			}

			welcome, _ := json.Marshal(map[string]interface{}{
				"type":                  "hub.welcome",
				"heartbeat_interval_ms": 25000,
				"has_pending_runs":      false,
			})
			if err := c.Write(r.Context(), websocket.MessageText, welcome); err != nil {
				return
			}

			readClosed := make(chan struct{})
			go func() {
				defer close(readClosed)
				for {
					if _, _, err := c.Read(r.Context()); err != nil {
						return
					}
				}
			}()

			select {
			case <-initialClaimDone:
			case <-readClosed:
				return
			case <-r.Context().Done():
				return
			}

			wakeFrame := []byte(`{"type":"hub.wake","reason":"run_enqueued"}`)
			wakeSentAt := time.Now()
			if err := c.Write(r.Context(), websocket.MessageText, wakeFrame); err != nil {
				return
			}
			select {
			case wakeSentAtCh <- wakeSentAt:
			default:
			}

			select {
			case <-readClosed:
			case <-r.Context().Done():
			}

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/nodes/macmini/claim":
			at := time.Now()
			var req api.ClaimRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"ok":           true,
				"claimed_runs": []api.RunRecord{},
			})
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			claimCh <- recordedClaim{at: at, req: req}
			initialClaimOnce.Do(func() { close(initialClaimDone) })

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/runs/run_unused/complete":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))

		default:
			http.NotFound(w, r)
		}
	}))

	cfg := &config.NodeConfig{
		NodeID:               "macmini",
		HubURL:               srv.URL,
		MaxConcurrency:       2,
		HeartbeatIntervalSec: 25,
		Agents:               map[string]config.AgentConfig{},
	}
	d := New(cfg, "node_tok", "0.1.0")
	d.workspaceScanFn = func(_, _ []string) []api.WorkspaceEntry { return nil }
	d.orphanResultTempDir = t.TempDir()

	runDone = make(chan struct{})
	go func() {
		defer close(runDone)
		runErr = d.Run(ctx)
	}()

	var helloNonce string
	select {
	case helloNonce = <-helloNonceCh:
	case err := <-wsErrCh:
		t.Fatalf("ws server error: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for node.hello")
	}

	var firstClaim recordedClaim
	select {
	case firstClaim = <-claimCh:
	case <-time.After(1 * time.Second):
		t.Fatal("timed out waiting for initial POST /claim")
	}
	if firstClaim.req.ConnNonce != helloNonce {
		t.Fatalf("initial claim conn_nonce = %q, want %q", firstClaim.req.ConnNonce, helloNonce)
	}

	var wakeAt time.Time
	select {
	case wakeAt = <-wakeSentAtCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for hub.wake send")
	}

	var secondClaim recordedClaim
	select {
	case secondClaim = <-claimCh:
	case <-time.After(1 * time.Second):
		t.Fatal("timed out waiting for 2nd POST /claim after hub.wake")
	}
	if secondClaim.req.ConnNonce != helloNonce {
		t.Fatalf("2nd claim conn_nonce = %q, want %q", secondClaim.req.ConnNonce, helloNonce)
	}
	if delta := secondClaim.at.Sub(wakeAt); delta > 500*time.Millisecond {
		t.Fatalf("2nd POST /claim arrived %s after hub.wake, want <= 500ms", delta)
	}

	cancel()
	select {
	case <-runDone:
		if runErr != nil {
			t.Fatalf("Daemon.Run returned unexpected error: %v", runErr)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Daemon.Run did not exit cleanly after cancel")
	}
	srv.Close()
}
