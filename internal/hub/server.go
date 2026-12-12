package hub

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"

	"github.com/gray0128/agent-hub/internal/api"
)

//go:embed ui.html
var embeddedUIHTML []byte

// Config controls ahub-hub runtime behavior.
type Config struct {
	ListenAddr           string
	DBPath               string
	AdminToken           string
	LeaseTTL             time.Duration
	NodeStaleAfter       time.Duration
	ReaperInterval       time.Duration
	RunEventRetention    time.Duration
	NativeEventRetention time.Duration
	Logger               *log.Logger
}

// Server is the self-contained single-binary Hub HTTP + WebSocket server.
type Server struct {
	cfg      Config
	store    *Store
	broker   *Broker
	mux      *http.ServeMux
	logger   *log.Logger
	stopReap context.CancelFunc
}

// NewServer creates a Hub server backed by the provided Store and Broker.
func NewServer(store *Store, cfg Config) *Server {
	if cfg.LeaseTTL <= 0 {
		cfg.LeaseTTL = 90 * time.Second
	}
	if cfg.NodeStaleAfter <= 0 {
		cfg.NodeStaleAfter = 90 * time.Second
	}
	if cfg.ReaperInterval <= 0 {
		cfg.ReaperInterval = 30 * time.Second
	}
	if cfg.RunEventRetention <= 0 {
		cfg.RunEventRetention = 14 * 24 * time.Hour
	}
	if cfg.NativeEventRetention <= 0 {
		cfg.NativeEventRetention = 7 * 24 * time.Hour
	}
	logger := cfg.Logger
	if logger == nil {
		logger = log.Default()
	}

	s := &Server{
		cfg:    cfg,
		store:  store,
		broker: NewBroker(),
		mux:    http.NewServeMux(),
		logger: logger,
	}
	s.registerRoutes()
	return s
}

func (s *Server) Handler() http.Handler {
	return s.mux
}

func (s *Server) Broker() *Broker {
	return s.broker
}

func (s *Server) Store() *Store {
	return s.store
}

// StartReaper starts the periodic background goroutine for lease expiry, stale node detection, and event pruning.
func (s *Server) StartReaper(ctx context.Context) {
	rctx, cancel := context.WithCancel(ctx)
	s.stopReap = cancel
	go func() {
		ticker := time.NewTicker(s.cfg.ReaperInterval)
		defer ticker.Stop()
		var tickCount int
		for {
			select {
			case <-rctx.Done():
				return
			case <-ticker.C:
				tickCount++
				s.RunMaintenanceOnce(rctx, tickCount%120 == 0)
			}
		}
	}()
}

// RunMaintenanceOnce executes one deterministic pass of lease reaping, stale node detection, and optional pruning.
func (s *Server) RunMaintenanceOnce(ctx context.Context, prune bool) {
	if reaped, err := s.store.ReapExpiredLeases(ctx); err != nil {
		s.logger.Printf("[hub] reap expired leases error: %v", err)
	} else {
		for _, run := range reaped {
			s.broker.BroadcastRunUpdated(run)
		}
	}

	if offlined, err := s.store.ReapStaleNodes(ctx, s.cfg.NodeStaleAfter, s.broker.ConnectedNodeIDs()); err != nil {
		s.logger.Printf("[hub] reap stale nodes error: %v", err)
	} else {
		for _, node := range offlined {
			s.broker.BroadcastNodeStatus(node)
		}
	}

	if prune {
		if err := s.store.PruneOldEvents(ctx, s.cfg.RunEventRetention, s.cfg.NativeEventRetention); err != nil {
			s.logger.Printf("[hub] prune old events error: %v", err)
		}
	}
}

func (s *Server) Close() {
	if s.stopReap != nil {
		s.stopReap()
	}
	s.broker.CloseAll()
}

func (s *Server) registerRoutes() {
	s.mux.HandleFunc("GET /{$}", s.handleUI)
	s.mux.HandleFunc("GET /healthz", s.handleHealthz)

	s.mux.HandleFunc("GET /api/v1/auth/me", s.withAuth(s.handleAuthMe))
	s.mux.HandleFunc("GET /api/v1/nodes", s.withScope(s.handleListNodes, "admin", "client"))
	s.mux.HandleFunc("POST /api/v1/nodes/{id}/claim", s.withScope(s.handleClaimRuns, "node"))
	s.mux.HandleFunc("POST /api/v1/nodes/{id}/native-events", s.withScope(s.handleIngestNativeEvent, "node", "admin"))

	s.mux.HandleFunc("GET /api/v1/threads", s.withScope(s.handleListThreads, "admin", "client"))
	s.mux.HandleFunc("POST /api/v1/threads/{id}/fork", s.withScope(s.handleForkThread, "admin", "client"))

	s.mux.HandleFunc("GET /api/v1/runs", s.withScope(s.handleListRuns, "admin", "client"))
	s.mux.HandleFunc("POST /api/v1/runs", s.withScope(s.handleCreateRun, "admin", "client"))
	s.mux.HandleFunc("GET /api/v1/runs/{id}", s.withScope(s.handleGetRun, "admin", "client"))
	s.mux.HandleFunc("GET /api/v1/runs/{id}/events", s.withScope(s.handleGetRunEvents, "admin", "client"))
	s.mux.HandleFunc("POST /api/v1/runs/{id}/heartbeat", s.withScope(s.handleHeartbeatRun, "node"))
	s.mux.HandleFunc("POST /api/v1/runs/{id}/complete", s.withScope(s.handleCompleteRun, "node"))
	s.mux.HandleFunc("POST /api/v1/runs/{id}/cancel", s.withScope(s.handleCancelRun, "admin", "client"))

	s.mux.HandleFunc("GET /api/v1/native-events", s.withScope(s.handleListNativeEvents, "admin"))
	s.mux.HandleFunc("POST /api/v1/native-events/{id}/ack", s.withScope(s.handleAckNativeEvent, "admin"))

	s.mux.HandleFunc("GET /ws/node", s.handleNodeWS)
	s.mux.HandleFunc("GET /ws/stream", s.handleStreamWS)
}

// --- Auth & Envelope Helpers ---

func (s *Server) authenticate(r *http.Request, allowWSProtocol bool) (*Principal, string, error) {
	token, usedSubproto := extractToken(r, allowWSProtocol)
	if token == "" {
		return nil, "", &Error{Status: 401, Code: "UNAUTHORIZED", Message: "Missing authentication token."}
	}
	if s.cfg.AdminToken != "" && token == s.cfg.AdminToken {
		return &Principal{
			Kind:             "env_admin",
			KeyID:            nil,
			Scope:            "admin",
			BoundNodeID:      nil,
			AllowedNodes:     []string{},
			AllowUnsandboxed: true,
			MaxDepthLimit:    1,
		}, usedSubproto, nil
	}
	p, err := s.store.AuthenticateToken(r.Context(), token)
	if err != nil {
		return nil, "", err
	}
	return p, usedSubproto, nil
}

func extractToken(r *http.Request, allowWSProtocol bool) (token string, subproto string) {
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); auth != "" {
		if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
			return strings.TrimSpace(auth[7:]), ""
		}
	}
	if allowWSProtocol {
		if proto := r.Header.Get("Sec-WebSocket-Protocol"); proto != "" {
			parts := strings.Split(proto, ",")
			for i := 0; i < len(parts)-1; i++ {
				if strings.EqualFold(strings.TrimSpace(parts[i]), "bearer") {
					tok := strings.TrimSpace(parts[i+1])
					if tok != "" {
						return tok, "bearer"
					}
				}
			}
		}
	}
	return "", ""
}

type authedHandler func(http.ResponseWriter, *http.Request, *Principal)

func (s *Server) withAuth(h authedHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		p, _, err := s.authenticate(r, false)
		if err != nil {
			writeError(w, err)
			return
		}
		h(w, r, p)
	}
}

func (s *Server) withScope(h authedHandler, scopes ...string) http.HandlerFunc {
	allowed := make(map[string]bool, len(scopes))
	for _, sc := range scopes {
		allowed[sc] = true
	}
	return s.withAuth(func(w http.ResponseWriter, r *http.Request, p *Principal) {
		if !allowed[p.Scope] {
			writeError(w, &Error{Status: 403, Code: "FORBIDDEN_SCOPE", Message: fmt.Sprintf("scope %q is not allowed for this endpoint", p.Scope)})
			return
		}
		h(w, r, p)
	})
}

func writeJSON(w http.ResponseWriter, status int, payload interface{}) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, err error) {
	var hubErr *Error
	if errors.As(err, &hubErr) {
		writeJSON(w, hubErr.Status, api.ErrorEnvelope{
			OK: false,
			Error: api.ErrorBody{
				Code:    hubErr.Code,
				Message: hubErr.Message,
				Details: hubErr.Details,
			},
		})
		return
	}
	writeJSON(w, http.StatusInternalServerError, api.ErrorEnvelope{
		OK: false,
		Error: api.ErrorBody{
			Code:    "INTERNAL_ERROR",
			Message: err.Error(),
		},
	})
}

func decodeJSON(r *http.Request, dst interface{}, maxBytes int64) error {
	if maxBytes <= 0 {
		maxBytes = 2 << 20
	}
	body := io.LimitReader(r.Body, maxBytes+1)
	raw, err := io.ReadAll(body)
	if err != nil {
		return &Error{Status: 400, Code: "BAD_REQUEST", Message: "failed to read request body"}
	}
	if int64(len(raw)) > maxBytes {
		return &Error{Status: 413, Code: "PAYLOAD_TOO_LARGE", Message: "request body exceeds size limit"}
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return nil
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return &Error{Status: 400, Code: "BAD_REQUEST", Message: "invalid JSON body"}
	}
	return nil
}

// --- REST Handlers ---

func (s *Server) handleUI(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(embeddedUIHTML)
}

func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok":   true,
		"time": nowUTC(),
	})
}

func (s *Server) handleAuthMe(w http.ResponseWriter, r *http.Request, p *Principal) {
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok":        true,
		"principal": p,
	})
}

func (s *Server) handleListNodes(w http.ResponseWriter, r *http.Request, p *Principal) {
	nodes, err := s.store.ListNodes(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok":    true,
		"nodes": nodes,
	})
}

func (s *Server) handleClaimRuns(w http.ResponseWriter, r *http.Request, p *Principal) {
	nodeID := r.PathValue("id")
	if p.BoundNodeID == nil || *p.BoundNodeID != nodeID {
		writeError(w, &Error{Status: 403, Code: "FORBIDDEN_SCOPE", Message: "node token is not bound to this node_id"})
		return
	}
	var req api.ClaimRequest
	if err := decodeJSON(r, &req, 256<<10); err != nil {
		writeError(w, err)
		return
	}
	runs, err := s.store.ClaimRunsForNode(r.Context(), nodeID, req.ConnNonce, req.BusyWorkdirs)
	if err != nil {
		writeError(w, err)
		return
	}
	for _, run := range runs {
		s.broker.BroadcastRunUpdated(run)
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok":           true,
		"claimed_runs": runs,
	})
}

func (s *Server) handleListThreads(w http.ResponseWriter, r *http.Request, p *Principal) {
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	threads, err := s.store.ListThreads(r.Context(), ListThreadsFilter{
		NodeID: q.Get("node_id"),
		Status: q.Get("status"),
		Query:  q.Get("q"),
		Limit:  limit,
	})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok":      true,
		"threads": threads,
	})
}

func (s *Server) handleForkThread(w http.ResponseWriter, r *http.Request, p *Principal) {
	threadID := r.PathValue("id")
	var req struct {
		NodeID  string `json:"node_id"`
		Workdir string `json:"workdir"`
		Agent   string `json:"agent"`
		Title   string `json:"title"`
	}
	if err := decodeJSON(r, &req, 64<<10); err != nil {
		writeError(w, err)
		return
	}
	thr, run, err := s.store.ForkThread(r.Context(), threadID, ForkThreadInput{
		NodeID:  req.NodeID,
		Workdir: req.Workdir,
		Agent:   req.Agent,
		Title:   req.Title,
	}, p)
	if err != nil {
		writeError(w, err)
		return
	}
	s.broker.BroadcastRunUpdated(run)
	s.broker.WakeNode(run.NodeID, "run_queued", run.ID)
	writeJSON(w, http.StatusCreated, map[string]interface{}{
		"ok":     true,
		"thread": thr,
		"run":    run,
	})
}

func (s *Server) handleListRuns(w http.ResponseWriter, r *http.Request, p *Principal) {
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	runs, err := s.store.ListRuns(r.Context(), ListRunsFilter{
		NodeID:   q.Get("node_id"),
		ThreadID: q.Get("thread_id"),
		Status:   q.Get("status"),
		Labels:   q["label"],
		Limit:    limit,
	})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok":   true,
		"runs": runs,
	})
}

func (s *Server) handleCreateRun(w http.ResponseWriter, r *http.Request, p *Principal) {
	var req api.CreateRunRequest
	if err := decodeJSON(r, &req, 2<<20); err != nil {
		writeError(w, err)
		return
	}
	idem := strings.TrimSpace(req.IdempotencyKey)
	if hdr := strings.TrimSpace(r.Header.Get("Idempotency-Key")); hdr != "" {
		idem = hdr
	}
	run, err := s.store.CreateRun(r.Context(), CreateRunInput{
		ThreadID:       req.ThreadID,
		NodeID:         req.NodeID,
		Workdir:        req.Workdir,
		Agent:          req.Agent,
		Model:          req.Model,
		Effort:         req.Effort,
		Sandbox:        req.Sandbox,
		TimeoutSec:     req.TimeoutSec,
		Prompt:         req.Prompt,
		Title:          req.Title,
		IdempotencyKey: idem,
		Labels:         req.Labels,
	}, p)
	if err != nil {
		writeError(w, err)
		return
	}
	s.broker.BroadcastRunUpdated(run)
	if run.Status == "queued" {
		s.broker.WakeNode(run.NodeID, "run_queued", run.ID)
	}
	writeJSON(w, http.StatusCreated, map[string]interface{}{
		"ok":  true,
		"run": run,
	})
}

func (s *Server) handleGetRun(w http.ResponseWriter, r *http.Request, p *Principal) {
	runID := r.PathValue("id")
	q := r.URL.Query()
	view := q.Get("view")
	if view != "full" {
		view = "summary"
	}
	tailBytes, _ := strconv.Atoi(q.Get("tail_bytes"))
	run, err := s.store.GetRun(r.Context(), runID, view, tailBytes)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok":  true,
		"run": run,
	})
}

func (s *Server) handleGetRunEvents(w http.ResponseWriter, r *http.Request, p *Principal) {
	runID := r.PathValue("id")
	if _, err := s.store.GetRun(r.Context(), runID, "summary", 0); err != nil {
		writeError(w, err)
		return
	}
	q := r.URL.Query()
	afterSeq, _ := strconv.Atoi(q.Get("after_seq"))
	limit, _ := strconv.Atoi(q.Get("limit"))
	events, nextSeq, err := s.store.ListRunEvents(r.Context(), runID, afterSeq, limit)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok":       true,
		"events":   events,
		"next_seq": nextSeq,
	})
}

func (s *Server) handleHeartbeatRun(w http.ResponseWriter, r *http.Request, p *Principal) {
	if p.BoundNodeID == nil {
		writeError(w, &Error{Status: 403, Code: "FORBIDDEN_SCOPE", Message: "missing bound node"})
		return
	}
	runID := r.PathValue("id")
	var req struct {
		LeaseOwner string `json:"lease_owner"`
	}
	if err := decodeJSON(r, &req, 16<<10); err != nil {
		writeError(w, err)
		return
	}
	resp, err := s.store.HeartbeatRun(r.Context(), runID, *p.BoundNodeID, req.LeaseOwner)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleCompleteRun(w http.ResponseWriter, r *http.Request, p *Principal) {
	if p.BoundNodeID == nil {
		writeError(w, &Error{Status: 403, Code: "FORBIDDEN_SCOPE", Message: "missing bound node"})
		return
	}
	runID := r.PathValue("id")
	var req api.CompleteRunRequest
	if err := decodeJSON(r, &req, 8<<20); err != nil {
		writeError(w, err)
		return
	}
	run, err := s.store.CompleteRun(r.Context(), runID, *p.BoundNodeID, req)
	if err != nil {
		writeError(w, err)
		return
	}
	s.broker.BroadcastRunUpdated(run)
	// Trigger wake so any queued run waiting on this workdir can start immediately.
	s.broker.WakeNode(run.NodeID, "reconcile", "")
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok":  true,
		"run": run,
	})
}

func (s *Server) handleCancelRun(w http.ResponseWriter, r *http.Request, p *Principal) {
	runID := r.PathValue("id")
	var req api.CancelRunRequest
	if err := decodeJSON(r, &req, 32<<10); err != nil {
		writeError(w, err)
		return
	}
	cancelled, err := s.store.CancelRun(r.Context(), runID, req.Reason)
	if err != nil {
		writeError(w, err)
		return
	}
	for _, run := range cancelled {
		s.broker.BroadcastRunUpdated(run)
		s.broker.AbortRun(run.NodeID, run.ID, req.Reason)
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok":             true,
		"cancelled_runs": cancelled,
	})
}

func (s *Server) handleIngestNativeEvent(w http.ResponseWriter, r *http.Request, p *Principal) {
	nodeID := r.PathValue("id")
	if p.Scope == "node" && (p.BoundNodeID == nil || *p.BoundNodeID != nodeID) {
		writeError(w, &Error{Status: 403, Code: "FORBIDDEN_SCOPE", Message: "node token is not bound to this node_id"})
		return
	}
	var req api.NativeEventRequest
	if err := decodeJSON(r, &req, 256<<10); err != nil {
		writeError(w, err)
		return
	}
	rec, dedup, openCnt, err := s.store.IngestNativeEvent(r.Context(), nodeID, req)
	if err != nil {
		writeError(w, err)
		return
	}
	if !dedup {
		s.broker.BroadcastNativeEvent(rec, openCnt)
	}
	writeJSON(w, http.StatusOK, api.NativeEventResponse{
		OK:           true,
		Event:        rec,
		Deduplicated: dedup,
	})
}

func (s *Server) handleListNativeEvents(w http.ResponseWriter, r *http.Request, p *Principal) {
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	events, openCnt, err := s.store.ListNativeEvents(r.Context(), api.ListNativeEventsOptions{
		NodeID:      q.Get("node_id"),
		Agent:       q.Get("agent"),
		EventKind:   q.Get("event_kind"),
		UnackedOnly: q.Get("unacked_only") == "true" || q.Get("unacked_only") == "1",
		Query:       q.Get("q"),
		Limit:       limit,
	})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, api.ListNativeEventsResponse{
		OK:                   true,
		Events:               events,
		OpenInteractionCount: openCnt,
	})
}

func (s *Server) handleAckNativeEvent(w http.ResponseWriter, r *http.Request, p *Principal) {
	id := r.PathValue("id")
	var req struct {
		Scope string `json:"scope"`
	}
	if err := decodeJSON(r, &req, 16<<10); err != nil {
		writeError(w, err)
		return
	}
	rec, ackedCnt, openCnt, err := s.store.AckNativeEvent(r.Context(), id, req.Scope)
	if err != nil {
		writeError(w, err)
		return
	}
	s.broker.BroadcastNativeEvent(rec, openCnt)
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok":                     true,
		"event":                  rec,
		"acked_count":            ackedCnt,
		"open_interaction_count": openCnt,
	})
}

// --- WebSocket Handlers ---

func (s *Server) acceptWS(w http.ResponseWriter, r *http.Request, subproto string) (*websocket.Conn, error) {
	opts := &websocket.AcceptOptions{
		InsecureSkipVerify: true, // Loopback / Tailnet private hub
	}
	if subproto != "" {
		opts.Subprotocols = []string{subproto}
	}
	conn, err := websocket.Accept(w, r, opts)
	if err != nil {
		return nil, err
	}
	conn.SetReadLimit(2 << 20)
	return conn, nil
}

func (s *Server) handleNodeWS(w http.ResponseWriter, r *http.Request) {
	p, subproto, err := s.authenticate(r, true)
	if err != nil {
		writeError(w, err)
		return
	}
	if p.Scope != "node" || p.BoundNodeID == nil || *p.BoundNodeID == "" {
		writeError(w, &Error{Status: 403, Code: "FORBIDDEN_SCOPE", Message: "/ws/node requires a node-scoped token"})
		return
	}
	nodeID := *p.BoundNodeID

	conn, err := s.acceptWS(w, r, subproto)
	if err != nil {
		return
	}
	defer conn.CloseNow()

	ctx := r.Context()
	// First frame must be node.hello within 15s.
	hsCtx, cancelHS := context.WithTimeout(ctx, 15*time.Second)
	_, rawHello, err := conn.Read(hsCtx)
	cancelHS()
	if err != nil {
		return
	}

	var hello struct {
		Type           string                 `json:"type"`
		ConnNonce      string                 `json:"conn_nonce"`
		DisplayName    string                 `json:"display_name"`
		Version        string                 `json:"version"`
		OS             string                 `json:"os"`
		Arch           string                 `json:"arch"`
		MaxConcurrency int                    `json:"max_concurrency"`
		Capabilities   map[string]interface{} `json:"capabilities"`
		Workspaces     []api.WorkspaceEntry   `json:"workspaces"`
	}
	if err := json.Unmarshal(rawHello, &hello); err != nil || hello.Type != "node.hello" {
		_ = conn.Close(websocket.StatusPolicyViolation, "expected node.hello")
		return
	}

	nodeRec, err := s.store.UpsertNodeHello(ctx, NodeHelloInput{
		NodeID:         nodeID,
		DisplayName:    hello.DisplayName,
		OS:             hello.OS,
		Arch:           hello.Arch,
		Version:        hello.Version,
		MaxConcurrency: hello.MaxConcurrency,
		Capabilities:   hello.Capabilities,
		Workspaces:     hello.Workspaces,
	})
	if err != nil {
		_ = conn.Close(websocket.StatusInternalError, "failed to persist hello")
		return
	}
	hasPending, _ := s.store.HasQueuedRunsForNode(ctx, nodeID)

	sess := s.broker.RegisterNode(nodeID, hello.ConnNonce, conn)
	pumpCtx, cancelPump := context.WithCancel(ctx)
	go func() {
		runWritePump(pumpCtx, conn, sess.sendCh)
	}()
	defer func() {
		cancelPump()
		if s.broker.UnregisterNode(sess) {
			if offRec, changed, err := s.store.MarkNodeOffline(context.Background(), nodeID); err == nil && changed {
				s.broker.BroadcastNodeStatus(offRec)
			}
		}
		sess.close(websocket.StatusNormalClosure, "session ended")
	}()

	welcomeBytes, _ := json.Marshal(map[string]interface{}{
		"type":                  "hub.welcome",
		"node_id":               nodeID,
		"heartbeat_interval_ms": 25000,
		"has_pending_runs":      hasPending,
	})
	sess.enqueue(welcomeBytes)
	s.broker.BroadcastNodeStatus(nodeRec)

	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		s.handleNodeInboundFrame(ctx, nodeID, data)
	}
}

func (s *Server) handleNodeInboundFrame(ctx context.Context, nodeID string, data []byte) {
	var envelope struct {
		Type string `json:"type"`
	}
	if json.Unmarshal(data, &envelope) != nil {
		return
	}

	switch envelope.Type {
	case "node.hello":
		var h struct {
			DisplayName    string                 `json:"display_name"`
			Version        string                 `json:"version"`
			OS             string                 `json:"os"`
			Arch           string                 `json:"arch"`
			MaxConcurrency int                    `json:"max_concurrency"`
			Capabilities   map[string]interface{} `json:"capabilities"`
			Workspaces     []api.WorkspaceEntry   `json:"workspaces"`
		}
		if json.Unmarshal(data, &h) == nil {
			if rec, err := s.store.UpsertNodeHello(ctx, NodeHelloInput{
				NodeID:         nodeID,
				DisplayName:    h.DisplayName,
				OS:             h.OS,
				Arch:           h.Arch,
				Version:        h.Version,
				MaxConcurrency: h.MaxConcurrency,
				Capabilities:   h.Capabilities,
				Workspaces:     h.Workspaces,
			}); err == nil {
				s.broker.BroadcastNodeStatus(rec)
			}
		}

	case "node.ping":
		_ = s.store.TouchNodeHeartbeat(ctx, nodeID)

	case "run.state":
		var st struct {
			RunID          string `json:"run_id"`
			LeaseOwner     string `json:"lease_owner"`
			Status         string `json:"status"`
			ResolvedModel  string `json:"resolved_model"`
			ResolvedEffort string `json:"resolved_effort"`
		}
		if json.Unmarshal(data, &st) == nil && st.RunID != "" {
			if rec, changed, err := s.store.UpdateRunState(ctx, st.RunID, nodeID, st.LeaseOwner, st.Status, st.ResolvedModel, st.ResolvedEffort); err == nil && changed {
				s.broker.BroadcastRunUpdated(rec)
			}
		}

	case "run.event":
		var ev struct {
			RunID   string                 `json:"run_id"`
			Seq     int                    `json:"seq"`
			Kind    string                 `json:"kind"`
			Payload map[string]interface{} `json:"payload"`
			TS      string                 `json:"ts"`
		}
		if json.Unmarshal(data, &ev) == nil && ev.RunID != "" {
			item := api.RunEventItem{Seq: ev.Seq, Kind: ev.Kind, Payload: ev.Payload, TS: ev.TS}
			_ = s.store.AppendRunEvents(ctx, ev.RunID, []api.RunEventItem{item})
			s.broker.BroadcastRunEvents(ev.RunID, []api.RunEventItem{item})
		}

	case "run.events":
		var batch struct {
			RunID  string             `json:"run_id"`
			Events []api.RunEventItem `json:"events"`
		}
		if json.Unmarshal(data, &batch) == nil && batch.RunID != "" && len(batch.Events) > 0 {
			_ = s.store.AppendRunEvents(ctx, batch.RunID, batch.Events)
			s.broker.BroadcastRunEvents(batch.RunID, batch.Events)
		}
	}
}

func (s *Server) handleStreamWS(w http.ResponseWriter, r *http.Request) {
	p, subproto, err := s.authenticate(r, true)
	if err != nil {
		writeError(w, err)
		return
	}
	scopeRunID := strings.TrimSpace(r.URL.Query().Get("run_id"))
	if p.Scope == "node" {
		writeError(w, &Error{Status: 403, Code: "FORBIDDEN_SCOPE", Message: "node tokens cannot subscribe to /ws/stream"})
		return
	}
	if p.Scope == "client" && scopeRunID == "" {
		writeError(w, &Error{Status: 403, Code: "FORBIDDEN_SCOPE", Message: "client tokens require ?run_id= on /ws/stream"})
		return
	}

	conn, err := s.acceptWS(w, r, subproto)
	if err != nil {
		return
	}
	defer conn.CloseNow()

	ctx := r.Context()
	sub := s.broker.RegisterStream(scopeRunID, conn)
	pumpCtx, cancelPump := context.WithCancel(ctx)
	go runWritePump(pumpCtx, conn, sub.sendCh)
	defer func() {
		cancelPump()
		s.broker.UnregisterStream(sub)
		sub.close(websocket.StatusNormalClosure, "stream closed")
	}()

	// Initial snapshot frame matching @ahub/contracts StreamSnapshotFrame.
	snapshot := s.buildStreamSnapshot(ctx, scopeRunID)
	if raw, err := json.Marshal(snapshot); err == nil {
		sub.enqueue(raw)
	}

	// Keep reading until peer disconnects (ignoring ping/client messages).
	for {
		if _, _, err := conn.Read(ctx); err != nil {
			return
		}
	}
}

func (s *Server) buildStreamSnapshot(ctx context.Context, scopeRunID string) map[string]interface{} {
	nodes, _ := s.store.ListNodes(ctx)
	if nodes == nil {
		nodes = []api.NodeRecord{}
	}
	snap := map[string]interface{}{
		"type":  "snapshot",
		"nodes": nodes,
		"ts":    nowUTC(),
	}
	if scopeRunID != "" {
		if run, err := s.store.GetRun(ctx, scopeRunID, "summary", 0); err == nil {
			snap["runs"] = []api.RunRecord{run}
		} else {
			snap["runs"] = []api.RunRecord{}
		}
		return snap
	}
	threads, _ := s.store.ListThreads(ctx, ListThreadsFilter{Limit: 50})
	runs, _ := s.store.ListRuns(ctx, ListRunsFilter{Limit: 100})
	nativeEvents, openCnt, _ := s.store.ListNativeEvents(ctx, api.ListNativeEventsOptions{Limit: 50})
	snap["threads"] = threads
	snap["runs"] = runs
	snap["native_events"] = nativeEvents
	snap["open_interaction_count"] = openCnt
	return snap
}
