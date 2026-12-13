package hub_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
	"github.com/gray0128/agent-hub/internal/daemon"
	"github.com/gray0128/agent-hub/internal/hub"
)

type testHubEnv struct {
	t          *testing.T
	store      *hub.Store
	srv        *hub.Server
	httpSrv    *httptest.Server
	adminToken string
	clientTok  string
	nodeToken  string
	nodeID     string
}

func startTestHub(t *testing.T, leaseTTL time.Duration) *testHubEnv {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "hub.db")
	store, err := hub.OpenStore(dbPath, leaseTTL)
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })

	ctx := context.Background()
	_, adminTok, err := store.CreateAPIKey(ctx, "test-admin", "admin", "", false)
	if err != nil {
		t.Fatalf("create admin key: %v", err)
	}
	_, clientTok, err := store.CreateAPIKey(ctx, "test-client", "client", "", false)
	if err != nil {
		t.Fatalf("create client key: %v", err)
	}
	_, nodeTok, err := store.CreateAPIKey(ctx, "test-node", "node", "macmini", false)
	if err != nil {
		t.Fatalf("create node key: %v", err)
	}

	srv := hub.NewServer(store, hub.Config{
		LeaseTTL:       leaseTTL,
		NodeStaleAfter: 90 * time.Second,
	})
	httpSrv := httptest.NewServer(srv.Handler())
	t.Cleanup(func() {
		srv.Close()
		httpSrv.Close()
	})

	return &testHubEnv{
		t:          t,
		store:      store,
		srv:        srv,
		httpSrv:    httpSrv,
		adminToken: adminTok,
		clientTok:  clientTok,
		nodeToken:  nodeTok,
		nodeID:     "macmini",
	}
}

func (e *testHubEnv) doJSON(method, path, token string, body interface{}) (*http.Response, map[string]interface{}) {
	e.t.Helper()
	var r io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			e.t.Fatalf("marshal body: %v", err)
		}
		r = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, e.httpSrv.URL+path, r)
	if err != nil {
		e.t.Fatalf("new request: %v", err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatalf("do request %s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var out map[string]interface{}
	_ = json.Unmarshal(raw, &out)
	return resp, out
}

func (e *testHubEnv) registerNodeHello(maxConcurrency int) {
	e.t.Helper()
	_, err := e.store.UpsertNodeHello(context.Background(), hub.NodeHelloInput{
		NodeID:         e.nodeID,
		DisplayName:    "Mac mini",
		OS:             "darwin",
		Arch:           "arm64",
		Version:        "test",
		MaxConcurrency: maxConcurrency,
		Capabilities: map[string]interface{}{
			"agents": map[string]interface{}{
				"pi": map[string]interface{}{"enabled": true, "available": true},
			},
		},
		Workspaces: []api.WorkspaceEntry{{Key: "demo", Path: "/tmp/demo"}},
	})
	if err != nil {
		e.t.Fatalf("UpsertNodeHello: %v", err)
	}
}

// TestInvariant_I1_TerminalImmutability proves that once a run reaches a terminal state,
// late or duplicate completions are rejected with HTTP 409 INVALID_STATE_TRANSITION.
func TestInvariant_I1_TerminalImmutability(t *testing.T) {
	env := startTestHub(t, 90*time.Second)
	env.registerNodeHello(4)

	resp, created := env.doJSON(http.MethodPost, "/api/v1/runs", env.adminToken, map[string]interface{}{
		"node_id": env.nodeID,
		"workdir": "/tmp/demo",
		"agent":   "pi",
		"prompt":  "hello",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %v", resp.StatusCode, created)
	}
	runID := created["run"].(map[string]interface{})["id"].(string)

	// Claim as node
	resp, claimRes := env.doJSON(http.MethodPost, "/api/v1/nodes/macmini/claim", env.nodeToken, map[string]interface{}{
		"conn_nonce": "nonce-1",
	})
	if resp.StatusCode != http.StatusOK || len(claimRes["claimed_runs"].([]interface{})) != 1 {
		t.Fatalf("claim failed: %d %v", resp.StatusCode, claimRes)
	}

	// First completion succeeds
	resp, _ = env.doJSON(http.MethodPost, "/api/v1/runs/"+runID+"/complete", env.nodeToken, api.CompleteRunRequest{
		LeaseOwner: "nonce-1",
		Status:     "done",
		Summary:    "first outcome",
		OutputMD:   "ORIGINAL_OUTPUT",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("first complete expected 200, got %d", resp.StatusCode)
	}

	// Second completion attempting to overwrite outcome MUST fail with 409
	resp, errBody := env.doJSON(http.MethodPost, "/api/v1/runs/"+runID+"/complete", env.nodeToken, api.CompleteRunRequest{
		LeaseOwner: "nonce-1",
		Status:     "failed",
		Summary:    "stale overwrite",
		OutputMD:   "CORRUPTED",
	})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("late complete expected 409, got %d: %v", resp.StatusCode, errBody)
	}
	errObj := errBody["error"].(map[string]interface{})
	if errObj["code"] != "INVALID_STATE_TRANSITION" {
		t.Fatalf("expected INVALID_STATE_TRANSITION, got %v", errObj["code"])
	}

	// Verify original output remained intact
	_, got := env.doJSON(http.MethodGet, "/api/v1/runs/"+runID+"?view=full", env.adminToken, nil)
	runObj := got["run"].(map[string]interface{})
	if runObj["status"] != "done" || runObj["output_md"] != "ORIGINAL_OUTPUT" {
		t.Fatalf("terminal run mutated: %v", runObj)
	}
}

// TestInvariant_I2_ExpiredLeaseFailsNoReplay proves expired active leases transition to failed
// with NODE_LEASE_EXPIRED and are never re-claimed automatically.
func TestInvariant_I2_ExpiredLeaseFailsNoReplay(t *testing.T) {
	env := startTestHub(t, 20*time.Second)
	env.registerNodeHello(4)

	baseTime := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)
	env.store.SetClock(func() time.Time { return baseTime })

	_, created := env.doJSON(http.MethodPost, "/api/v1/runs", env.adminToken, map[string]interface{}{
		"node_id": env.nodeID,
		"workdir": "/tmp/demo",
		"agent":   "pi",
		"prompt":  "non-idempotent write",
	})
	runID := created["run"].(map[string]interface{})["id"].(string)

	_, claimRes := env.doJSON(http.MethodPost, "/api/v1/nodes/macmini/claim", env.nodeToken, map[string]interface{}{
		"conn_nonce": "nonce-dead",
	})
	if len(claimRes["claimed_runs"].([]interface{})) != 1 {
		t.Fatalf("expected 1 claimed run")
	}

	// Advance clock past lease TTL and trigger maintenance sweep
	env.store.SetClock(func() time.Time { return baseTime.Add(30 * time.Second) })
	env.srv.RunMaintenanceOnce(context.Background(), false)

	_, got := env.doJSON(http.MethodGet, "/api/v1/runs/"+runID, env.adminToken, nil)
	runObj := got["run"].(map[string]interface{})
	if runObj["status"] != "failed" || runObj["error_code"] != "NODE_LEASE_EXPIRED" {
		t.Fatalf("expected failed/NODE_LEASE_EXPIRED, got %v", runObj)
	}

	// Reconnecting node must NOT reclaim the expired run
	_, claim2 := env.doJSON(http.MethodPost, "/api/v1/nodes/macmini/claim", env.nodeToken, map[string]interface{}{
		"conn_nonce": "nonce-new",
	})
	if len(claim2["claimed_runs"].([]interface{})) != 0 {
		t.Fatalf("expired run was replayed: %v", claim2)
	}

	// Late completion from dead lease must return 409
	resp, _ := env.doJSON(http.MethodPost, "/api/v1/runs/"+runID+"/complete", env.nodeToken, api.CompleteRunRequest{
		LeaseOwner: "nonce-dead",
		Status:     "done",
		Summary:    "too late",
	})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 on stale lease completion, got %d", resp.StatusCode)
	}
}

// TestInvariant_I3_WorkdirMutexAndConcurrency proves exclusive workdir locking and max_concurrency enforcement.
func TestInvariant_I3_WorkdirMutexAndConcurrency(t *testing.T) {
	env := startTestHub(t, 90*time.Second)
	env.registerNodeHello(2) // max_concurrency = 2

	// Queue 2 runs in /tmp/same, plus 2 runs in distinct dirs (/tmp/dir2, /tmp/dir3)
	for _, wd := range []string{"/tmp/same", "/tmp/same", "/tmp/dir2", "/tmp/dir3"} {
		resp, _ := env.doJSON(http.MethodPost, "/api/v1/runs", env.adminToken, map[string]interface{}{
			"node_id": env.nodeID,
			"workdir": wd,
			"agent":   "pi",
			"prompt":  "task in " + wd,
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create run failed: %d", resp.StatusCode)
		}
	}

	_, claimRes := env.doJSON(http.MethodPost, "/api/v1/nodes/macmini/claim", env.nodeToken, map[string]interface{}{
		"conn_nonce": "nonce-1",
	})
	runs := claimRes["claimed_runs"].([]interface{})
	if len(runs) != 2 {
		t.Fatalf("expected exactly 2 claimed runs (max_concurrency=2), got %d", len(runs))
	}
	wd0 := runs[0].(map[string]interface{})["workdir"].(string)
	wd1 := runs[1].(map[string]interface{})["workdir"].(string)
	if wd0 == wd1 {
		t.Fatalf("workdir mutex violated: both claimed runs share %q", wd0)
	}
	if wd0 != "/tmp/same" || wd1 != "/tmp/dir2" {
		t.Fatalf("expected FIFO skip of duplicate /tmp/same -> (/tmp/same, /tmp/dir2), got (%s, %s)", wd0, wd1)
	}
}

// TestAuthAndK0ContractParity verifies auth boundaries, Sec-WebSocket-Protocol bearer stream,
// idempotent createRun, forkThread, native events, and embedded HTML UI.
func TestAuthAndK0ContractParity(t *testing.T) {
	env := startTestHub(t, 90*time.Second)
	env.registerNodeHello(4)

	// 1. Missing / bad token -> 401
	resp, _ := env.doJSON(http.MethodGet, "/api/v1/nodes", "", nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", resp.StatusCode)
	}

	// 2. /api/v1/auth/me shape expected by ahub-assistant
	resp, me := env.doJSON(http.MethodGet, "/api/v1/auth/me", env.adminToken, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("auth/me expected 200, got %d", resp.StatusCode)
	}
	principal := me["principal"].(map[string]interface{})
	if principal["scope"] != "admin" || principal["allow_unsandboxed"] != false {
		t.Fatalf("unexpected principal: %v", principal)
	}

	// 3. allow_unsandboxed=false blocks sandbox=false with 403
	resp, _ = env.doJSON(http.MethodPost, "/api/v1/runs", env.adminToken, map[string]interface{}{
		"node_id": env.nodeID,
		"workdir": "/tmp/demo",
		"agent":   "pi",
		"sandbox": false,
		"prompt":  "escape attempt",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unsandboxed run, got %d", resp.StatusCode)
	}

	// 4. Reserved ahub.* label rejected with 400
	resp, _ = env.doJSON(http.MethodPost, "/api/v1/runs", env.adminToken, map[string]interface{}{
		"node_id": env.nodeID,
		"workdir": "/tmp/demo",
		"agent":   "pi",
		"prompt":  "label check",
		"labels":  map[string]string{"ahub.internal": "1"},
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for reserved ahub.* label, got %d", resp.StatusCode)
	}

	// 5. Idempotency key deduplicates POST /api/v1/runs
	reqBody := map[string]interface{}{
		"node_id":         env.nodeID,
		"workdir":         "/tmp/demo",
		"agent":           "pi",
		"prompt":          "idempotent run",
		"idempotency_key": "idem-key-123",
		"labels":          map[string]string{"discord.thread": "12345"},
	}
	_, r1 := env.doJSON(http.MethodPost, "/api/v1/runs", env.adminToken, reqBody)
	_, r2 := env.doJSON(http.MethodPost, "/api/v1/runs", env.adminToken, reqBody)
	id1 := r1["run"].(map[string]interface{})["id"].(string)
	id2 := r2["run"].(map[string]interface{})["id"].(string)
	thr1 := r1["run"].(map[string]interface{})["thread_id"].(string)
	if id1 != id2 {
		t.Fatalf("idempotency failed: %s != %s", id1, id2)
	}

	// 6. Fork thread creates new thread + queued run
	resp, forkRes := env.doJSON(http.MethodPost, "/api/v1/threads/"+thr1+"/fork", env.adminToken, map[string]interface{}{
		"node_id": env.nodeID,
		"workdir": "/tmp/demo-fork",
		"title":   "forked work",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("fork expected 201, got %d: %v", resp.StatusCode, forkRes)
	}
	if forkRes["thread"].(map[string]interface{})["id"] == thr1 {
		t.Fatalf("fork must allocate a new thread id")
	}

	// 7. Native events ingest + dedup + list + ack (client scope forbidden on /native-events)
	resp, _ = env.doJSON(http.MethodGet, "/api/v1/native-events", env.clientTok, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("client scope must be 403 on GET /api/v1/native-events, got %d", resp.StatusCode)
	}
	resp, nev1 := env.doJSON(http.MethodPost, "/api/v1/nodes/macmini/native-events", env.nodeToken, api.NativeEventRequest{
		EventID:   "evt-1",
		Agent:     "agy",
		EventKind: "interaction_needed",
		Title:     "Need input",
		Summary:   "Please confirm",
	})
	if resp.StatusCode != http.StatusOK || nev1["deduplicated"] != false {
		t.Fatalf("native event ingest failed: %d %v", resp.StatusCode, nev1)
	}
	_, nev2 := env.doJSON(http.MethodPost, "/api/v1/nodes/macmini/native-events", env.nodeToken, api.NativeEventRequest{
		EventID:   "evt-1",
		Agent:     "agy",
		EventKind: "interaction_needed",
		Title:     "Need input",
		Summary:   "Please confirm",
	})
	if nev2["deduplicated"] != true {
		t.Fatalf("expected deduplicated=true, got %v", nev2)
	}
	nevID := nev1["event"].(map[string]interface{})["id"].(string)
	_, ackRes := env.doJSON(http.MethodPost, "/api/v1/native-events/"+nevID+"/ack", env.adminToken, map[string]string{"scope": "event"})
	if ackRes["open_interaction_count"].(float64) != 0 {
		t.Fatalf("expected open_interaction_count=0 after ack, got %v", ackRes)
	}

	// 8. /ws/stream with Node 22 style Sec-WebSocket-Protocol: bearer, <token>
	wsURL := "ws" + strings.TrimPrefix(env.httpSrv.URL, "http") + "/ws/stream"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, wsResp, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		Subprotocols: []string{"bearer", env.adminToken},
	})
	if err != nil {
		t.Fatalf("ws dial failed: %v", err)
	}
	defer conn.CloseNow()
	if wsResp.Header.Get("Sec-WebSocket-Protocol") != "bearer" {
		t.Fatalf("expected echoed Sec-WebSocket-Protocol=bearer, got %q", wsResp.Header.Get("Sec-WebSocket-Protocol"))
	}
	_, snapRaw, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("read snapshot: %v", err)
	}
	var snap map[string]interface{}
	if err := json.Unmarshal(snapRaw, &snap); err != nil || snap["type"] != "snapshot" {
		t.Fatalf("expected snapshot frame, got %s", string(snapRaw))
	}

	// 9. Embedded UI GET / returns 200 HTML
	uiResp, err := http.Get(env.httpSrv.URL + "/")
	if err != nil {
		t.Fatalf("GET /: %v", err)
	}
	defer uiResp.Body.Close()
	uiBody, _ := io.ReadAll(uiResp.Body)
	if uiResp.StatusCode != http.StatusOK || !strings.Contains(string(uiBody), "<title>ahub</title>") {
		t.Fatalf("unexpected UI response: status=%d", uiResp.StatusCode)
	}
}

// TestEndToEnd_RealDaemonDisconnectAndCancel exercises a real internal/daemon.Daemon against hub.Server:
// - Invariant I4: queued run created BEFORE node connects is claimed immediately after node.hello
// - Invariant I5/I6: real child process executes cleanly without inheriting AHUB_TOKEN, and hub.abort cancels active run.
func TestEndToEnd_RealDaemonDisconnectAndCancel(t *testing.T) {
	env := startTestHub(t, 90*time.Second)

	// Pre-seed node record so we can enqueue a run BEFORE daemon connects (tests zero-starvation on hello).
	env.registerNodeHello(2)

	workDir := t.TempDir()
	// Verify child process cannot see AHUB_TOKEN even if parent env has it.
	t.Setenv("AHUB_TOKEN", "ahub_adm_supersecret_must_not_leak")

	// Queue a run while node is offline
	resp, created := env.doJSON(http.MethodPost, "/api/v1/runs", env.adminToken, map[string]interface{}{
		"node_id": env.nodeID,
		"workdir": workDir,
		"agent":   "echo-sh",
		"prompt":  "hello-from-hub",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("enqueue run before connect failed: %d %v", resp.StatusCode, created)
	}
	runID := created["run"].(map[string]interface{})["id"].(string)

	// Write a tiny real script as the custom agent that checks AHUB_TOKEN is empty and prints output.
	scriptPath := filepath.Join(t.TempDir(), "fake-agent.sh")
	script := "#!/bin/sh\nif [ -n \"$AHUB_TOKEN\" ]; then echo LEAKED_TOKEN; exit 1; fi\necho \"E2E_OK:$AHUB_RUN_ID\"\n"
	if err := os.WriteFile(scriptPath, []byte(script), 0o755); err != nil {
		t.Fatalf("write script: %v", err)
	}

	cfg := &config.NodeConfig{
		NodeID:               env.nodeID,
		DisplayName:          "Mac mini",
		HubURL:               env.httpSrv.URL,
		MaxConcurrency:       2,
		HeartbeatIntervalSec: 5,
		ProjectRoots:         []string{workDir},
		Agents: map[string]config.AgentConfig{
			"echo-sh": {
				Enabled: true,
				Command: scriptPath,
			},
		},
	}

	d := daemon.New(cfg, env.nodeToken, "test-v1")
	dCtx, cancelDaemon := context.WithCancel(context.Background())
	doneCh := make(chan error, 1)
	go func() {
		doneCh <- d.Run(dCtx)
	}()
	defer func() {
		cancelDaemon()
		select {
		case <-doneCh:
		case <-time.After(3 * time.Second):
		}
	}()

	// Wait for the pre-queued run to complete (proves I4 hello->claim zero-starvation + I6 clean env)
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		_, got := env.doJSON(http.MethodGet, "/api/v1/runs/"+runID+"?view=full", env.adminToken, nil)
		runObj := got["run"].(map[string]interface{})
		st := runObj["status"].(string)
		if st == "done" {
			outMD, _ := runObj["output_md"].(string)
			if !strings.Contains(outMD, "E2E_OK:"+runID) {
				t.Fatalf("unexpected output_md: %q", outMD)
			}
			break
		}
		if st == "failed" || st == "cancelled" {
			t.Fatalf("run unexpectedly ended in %s: %v", st, runObj)
		}
		time.Sleep(50 * time.Millisecond)
	}
	if time.Now().After(deadline) {
		t.Fatalf("timed out waiting for pre-queued run %s to finish", runID)
	}

	// Now prove Invariant I5: POST /cancel delivers hub.abort over WS and terminates a running child process.
	sleepScript := filepath.Join(t.TempDir(), "sleep-agent.sh")
	markerFile := filepath.Join(t.TempDir(), "started")
	if err := os.WriteFile(sleepScript, []byte("#!/bin/sh\ntouch \""+markerFile+"\"\nsleep 60\n"), 0o755); err != nil {
		t.Fatalf("write sleep script: %v", err)
	}
	cfg.Agents["sleep-sh"] = config.AgentConfig{Enabled: true, Command: sleepScript}

	resp, sleepCreated := env.doJSON(http.MethodPost, "/api/v1/runs", env.adminToken, map[string]interface{}{
		"node_id": env.nodeID,
		"workdir": workDir,
		"agent":   "sleep-sh",
		"prompt":  "long running task",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create sleep run failed: %d", resp.StatusCode)
	}
	sleepRunID := sleepCreated["run"].(map[string]interface{})["id"].(string)

	// Wait until child actually started
	startDeadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(startDeadline) {
		if _, err := os.Stat(markerFile); err == nil {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if _, err := os.Stat(markerFile); err != nil {
		t.Fatalf("sleep-agent never started")
	}

	cancelResp, cancelBody := env.doJSON(http.MethodPost, "/api/v1/runs/"+sleepRunID+"/cancel", env.adminToken, map[string]string{
		"reason": "e2e abort test",
	})
	if cancelResp.StatusCode != http.StatusOK {
		t.Fatalf("cancel failed: %d %v", cancelResp.StatusCode, cancelBody)
	}

	// Verify run stays cancelled and workdir slot is released quickly so another run can execute
	resp, followCreated := env.doJSON(http.MethodPost, "/api/v1/runs", env.adminToken, map[string]interface{}{
		"node_id": env.nodeID,
		"workdir": workDir,
		"agent":   "echo-sh",
		"prompt":  "after-cancel",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create follow-up run failed: %d", resp.StatusCode)
	}
	followID := followCreated["run"].(map[string]interface{})["id"].(string)

	followDeadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(followDeadline) {
		_, got := env.doJSON(http.MethodGet, "/api/v1/runs/"+followID, env.adminToken, nil)
		st := got["run"].(map[string]interface{})["status"].(string)
		if st == "done" {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("follow-up run %s did not finish after cancel (workdir lock may not have been released)", followID)
}

// TestWorkspaceDispatch replays short-key dispatch through the real API and SQLite.
func TestWorkspaceDispatch(t *testing.T) {
	e := startTestHub(t, time.Minute)
	ctx := context.Background()
	_, err := e.store.UpsertNodeHello(ctx, hub.NodeHelloInput{NodeID: e.nodeID, OS: "darwin", MaxConcurrency: 2, Workspaces: []api.WorkspaceEntry{
		{Key: "github/agent-hub", Path: "/projects/github/agent-hub"},
		{Key: "a/demo", Path: "/a/demo"}, {Key: "b/demo", Path: "/b/demo"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	create := func(dir string, thread string, status int) map[string]interface{} {
		t.Helper()
		resp, out := e.doJSON("POST", "/api/v1/runs", e.adminToken, map[string]interface{}{"node_id": e.nodeID, "workdir": dir, "thread_id": thread, "agent": "pi", "prompt": "test"})
		if resp.StatusCode != status {
			t.Fatalf("%q: got %d %v", dir, resp.StatusCode, out)
		}
		if status == 400 {
			return out["error"].(map[string]interface{})
		}
		return out["run"].(map[string]interface{})
	}
	for dir, code := range map[string]string{"missing": "WORKDIR_NOT_FOUND", "demo": "WORKDIR_AMBIGUOUS", "../agent-hub": "WORKDIR_NOT_FOUND"} {
		fail := create(dir, "", 400)
		if fail["code"] != code {
			t.Fatal(fail)
		}
		if code == "WORKDIR_AMBIGUOUS" && len(fail["details"].(map[string]interface{})["candidates"].([]interface{})) != 2 {
			t.Fatal(fail)
		}
	}
	if runs, err := e.store.ListRuns(ctx, hub.ListRunsFilter{}); err != nil || len(runs) != 0 {
		t.Fatalf("rejected runs persisted: %v %v", runs, err)
	}
	first := create("agent-hub", "", 201)
	tid := first["thread_id"].(string)
	thr, err := e.store.GetThread(ctx, tid)
	if err != nil || thr.Workdir != "/projects/github/agent-hub" || thr.ProjectKey != "github/agent-hub" {
		t.Fatal(thr, err)
	}
	for _, r := range []map[string]interface{}{first, create("github/agent-hub", tid, 201), create("/projects/github/agent-hub", "", 201)} {
		if r["workdir"] != thr.Workdir {
			t.Fatal(r)
		}
	}
	if create("a/demo", tid, 400)["code"] != "BAD_REQUEST" {
		t.Fatal("changed thread directory")
	}
	claimed, err := e.store.ClaimRunsForNode(ctx, e.nodeID, "conn", nil)
	if err != nil || len(claimed) != 1 {
		t.Fatal(claimed, err)
	}
}

func TestTargetNodeWorkspace(t *testing.T) {
	e := startTestHub(t, time.Minute)
	ctx := context.Background()
	_, err := e.store.UpsertNodeHello(ctx, hub.NodeHelloInput{NodeID: "win", OS: "windows", Workspaces: []api.WorkspaceEntry{
		{Key: "demo", Path: `D:\projects\demo`},
		{Key: "fork/demo", Path: `D:\fork\demo`},
	}})
	if err != nil {
		t.Fatal(err)
	}
	for dir, want := range map[string]string{
		"demo": `D:\projects\demo`, "D:/projects/demo/": `D:\projects\demo`, "D:/": `D:\`, "//server/share/proj": `\\server\share\proj`,
	} {
		r, err := e.store.CreateRun(ctx, hub.CreateRunInput{NodeID: "win", Workdir: dir, Agent: "pi", Prompt: "eval"}, nil)
		if err != nil || r.Workdir != want {
			t.Fatalf("%q: got %q, %v", dir, r.Workdir, err)
		}
	}
}

func TestWorkspaceExecution(t *testing.T) {
	e := startTestHub(t, time.Minute)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	dir := t.TempDir()
	file := filepath.Join(dir, "agent")
	if err := os.WriteFile(file, []byte("#!/bin/sh\necho WORKSPACE_OK\n"), 0755); err != nil {
		t.Fatal(err)
	}
	_, err := e.store.UpsertNodeHello(ctx, hub.NodeHelloInput{NodeID: e.nodeID, Workspaces: []api.WorkspaceEntry{{Key: "agent-hub", Path: dir}}})
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct{ workdir, agent, code string }{
		{"agent-hub", "echo-sh", ""},
		{file, "echo-sh", "WORKDIR_INVALID"},
		{filepath.Join(dir, "missing"), "echo-sh", "WORKDIR_NOT_FOUND"},
		{dir, "absent-sh", "SPAWN_FAILED"},
	}
	ids := make([]string, len(cases))
	for i, c := range cases {
		r, err := e.store.CreateRun(ctx, hub.CreateRunInput{NodeID: e.nodeID, Workdir: c.workdir, Agent: c.agent, Prompt: "check"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		ids[i] = r.ID
	}
	cfg := &config.NodeConfig{NodeID: e.nodeID, HubURL: e.httpSrv.URL, MaxConcurrency: 2, HeartbeatIntervalSec: 5, Agents: map[string]config.AgentConfig{
		"echo-sh":   {Enabled: true, Command: file},
		"absent-sh": {Enabled: true, Command: filepath.Join(dir, "missing-binary")},
	}}
	d := daemon.New(cfg, e.nodeToken, "test")
	done := make(chan error, 1)
	go func() { done <- d.Run(ctx) }()
	defer func() { cancel(); <-done }()
	for i, id := range ids {
		for {
			r, err := e.store.GetRun(ctx, id, "full", 0)
			if err != nil {
				t.Fatal(err)
			}
			if r.Status == "failed" || r.Status == "done" {
				if r.ErrorCode != cases[i].code || cases[i].code == "" && (r.Status != "done" || !strings.Contains(r.OutputMD, "WORKSPACE_OK")) {
					t.Fatalf("%s: %s %s %s", cases[i].workdir, r.Status, r.ErrorCode, r.ErrorMessage)
				}
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
}
