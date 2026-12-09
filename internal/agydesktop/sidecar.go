package agydesktop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

const maxSidecarRequestBytes = 2 << 20

type SidecarOptions struct {
	SocketPath   string
	RegistryPath string
	Backend      DesktopBackend
	Stderr       io.Writer
	OnReady      func(socketPath string)
}

type SidecarHandler struct {
	backend           DesktopBackend
	registry          *ManagedRegistry
	pid               int
	mu                sync.Mutex
	emptyPlaceholders map[string]struct{}
}

func NewSidecarHandler(backend DesktopBackend, registry *ManagedRegistry) *SidecarHandler {
	return &SidecarHandler{
		backend:           backend,
		registry:          registry,
		pid:               os.Getpid(),
		emptyPlaceholders: make(map[string]struct{}),
	}
}

func (h *SidecarHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/v1/health" {
		if r.Method != http.MethodGet {
			writeBridgeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "GET required")
			return
		}
		h.handleHealth(w, r)
		return
	}
	if r.URL.Path == "/v1/conversations" {
		if r.Method != http.MethodPost {
			writeBridgeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "POST required")
			return
		}
		h.handleCreateConversation(w, r)
		return
	}
	if strings.HasPrefix(r.URL.Path, "/v1/conversations/") {
		tail := strings.TrimPrefix(r.URL.Path, "/v1/conversations/")
		parts := strings.Split(tail, "/")
		convID := strings.TrimSpace(parts[0])
		if convID == "" || strings.Contains(convID, "..") {
			writeBridgeError(w, http.StatusBadRequest, "INVALID_CONVERSATION_ID", "valid conversation_id is required")
			return
		}
		switch len(parts) {
		case 1:
			if r.Method == http.MethodDelete {
				h.handleDeletePlaceholder(w, r, convID)
				return
			}
			writeBridgeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "DELETE required")
			return
		case 2:
			switch parts[1] {
			case "send":
				if r.Method != http.MethodPost {
					writeBridgeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "POST required")
					return
				}
				h.handleSend(w, r, convID)
				return
			case "poll":
				if r.Method != http.MethodGet {
					writeBridgeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "GET required")
					return
				}
				h.handlePoll(w, r, convID)
				return
			case "detach":
				if r.Method != http.MethodPost {
					writeBridgeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "POST required")
					return
				}
				h.handleDetach(w, r, convID)
				return
			}
		}
	}
	writeBridgeError(w, http.StatusNotFound, "NOT_FOUND", "unknown endpoint")
}

func (h *SidecarHandler) handleHealth(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	err := h.backend.HealthCheck(ctx)
	resp := HealthResponse{
		OK:          err == nil,
		LSReachable: err == nil,
		LSVersion:   h.backend.LSVersion(),
		AppDataDir:  h.backend.AppDataDir(),
		PID:         h.pid,
	}
	if err != nil {
		resp.Error = err.Error()
		writeBridgeJSON(w, http.StatusServiceUnavailable, resp)
		return
	}
	writeBridgeJSON(w, http.StatusOK, resp)
}

func (h *SidecarHandler) handleCreateConversation(w http.ResponseWriter, r *http.Request) {
	var req CreateConversationRequest
	if err := decodeBridgeBody(w, r, &req); err != nil {
		writeBridgeError(w, http.StatusBadRequest, "BAD_REQUEST", err.Error())
		return
	}
	req.ProjectID = strings.TrimSpace(req.ProjectID)
	if req.ProjectID == "" {
		writeBridgeError(w, http.StatusBadRequest, "BAD_REQUEST", "project_id is required")
		return
	}

	meta, err := h.backend.CreateConversation(r.Context(), req.ProjectID, []string{"ahub-managed"})
	if err != nil {
		writeBridgeError(w, http.StatusBadGateway, "LS_CREATE_FAILED", err.Error())
		return
	}

	h.mu.Lock()
	h.emptyPlaceholders[meta.ID] = struct{}{}
	h.mu.Unlock()

	writeBridgeJSON(w, http.StatusOK, CreateConversationResponse{
		ConversationID: meta.ID,
		ProjectID:      firstNonEmptyString(meta.ProjectID, req.ProjectID),
	})
}

func (h *SidecarHandler) handleDeletePlaceholder(w http.ResponseWriter, r *http.Request, convID string) {
	h.mu.Lock()
	_, isPlaceholder := h.emptyPlaceholders[convID]
	if isPlaceholder {
		delete(h.emptyPlaceholders, convID)
	}
	h.mu.Unlock()

	if !isPlaceholder {
		writeBridgeError(w, http.StatusConflict, "NOT_EMPTY_PLACEHOLDER", ErrNotEmptyPlaceholder.Error())
		return
	}

	if err := h.backend.DeleteConversation(r.Context(), convID); err != nil {
		if errors.Is(err, ErrConversationNotFound) {
			writeBridgeJSON(w, http.StatusOK, map[string]bool{"ok": true})
			return
		}
		h.mu.Lock()
		h.emptyPlaceholders[convID] = struct{}{}
		h.mu.Unlock()
		writeBridgeError(w, http.StatusBadGateway, "LS_DELETE_FAILED", err.Error())
		return
	}
	writeBridgeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (h *SidecarHandler) handleSend(w http.ResponseWriter, r *http.Request, convID string) {
	var req SendRequest
	if err := decodeBridgeBody(w, r, &req); err != nil {
		writeBridgeError(w, http.StatusBadRequest, "BAD_REQUEST", err.Error())
		return
	}
	req.ProjectID = strings.TrimSpace(req.ProjectID)
	req.Model = strings.TrimSpace(req.Model)
	req.Title = strings.TrimSpace(req.Title)
	req.RunID = strings.TrimSpace(req.RunID)
	if req.ProjectID == "" || strings.TrimSpace(req.Prompt) == "" {
		writeBridgeError(w, http.StatusBadRequest, "BAD_REQUEST", "project_id and prompt are required")
		return
	}

	h.mu.Lock()
	delete(h.emptyPlaceholders, convID)
	h.mu.Unlock()

	transcriptFile := TranscriptPath(h.backend.AppDataDir(), convID)
	baselineStep := MaxTranscriptStep(transcriptFile)

	if h.registry != nil {
		_ = h.registry.RecordActive(convID, req.RunID)
	}
	if req.IsFirstTurn && req.Title != "" {
		_ = h.backend.UpdateConversationTitle(r.Context(), convID, req.Title)
	}
	if err := h.backend.SendMessageAsUser(r.Context(), convID, req.ProjectID, req.Model, req.Prompt); err != nil {
		if h.registry != nil {
			_, _ = h.registry.Detach(convID, DefaultSuppressCooldown)
		}
		writeBridgeError(w, http.StatusBadGateway, "SEND_FAILED", err.Error())
		return
	}

	writeBridgeJSON(w, http.StatusOK, SendResponse{
		OK:           true,
		BaselineStep: baselineStep,
	})
}

func (h *SidecarHandler) handlePoll(w http.ResponseWriter, r *http.Request, convID string) {
	afterStep := 0
	if rawAfter := strings.TrimSpace(r.URL.Query().Get("after_step")); rawAfter != "" {
		parsed, err := strconv.Atoi(rawAfter)
		if err != nil || parsed < 0 {
			writeBridgeError(w, http.StatusBadRequest, "BAD_REQUEST", "after_step must be a non-negative integer")
			return
		}
		afterStep = parsed
	}

	meta, err := h.backend.GetConversation(r.Context(), convID)
	if err != nil {
		if errors.Is(err, ErrConversationNotFound) {
			writeBridgeError(w, http.StatusNotFound, "NOT_FOUND", err.Error())
			return
		}
		writeBridgeError(w, http.StatusBadGateway, "LS_GET_FAILED", err.Error())
		return
	}

	steps, _, err := ReadTranscriptSteps(TranscriptPath(h.backend.AppDataDir(), convID), afterStep)
	if err != nil {
		writeBridgeError(w, http.StatusInternalServerError, "TRANSCRIPT_READ_FAILED", err.Error())
		return
	}
	if steps == nil {
		steps = []TranscriptStep{}
	}

	writeBridgeJSON(w, http.StatusOK, PollResponse{
		ConversationID: meta.ID,
		ProjectID:      meta.ProjectID,
		RunState:       meta.RunState,
		UpdateTime:     meta.UpdateTime,
		Summary:        meta.Summary,
		Steps:          steps,
	})
}

func (h *SidecarHandler) handleDetach(w http.ResponseWriter, r *http.Request, convID string) {
	var req DetachRequest
	if r.Body != nil {
		raw, err := io.ReadAll(io.LimitReader(r.Body, 4096))
		if err == nil && len(strings.TrimSpace(string(raw))) > 0 {
			if err := json.Unmarshal(raw, &req); err != nil {
				writeBridgeError(w, http.StatusBadRequest, "BAD_REQUEST", "invalid detach JSON")
				return
			}
		}
	}
	cooldown := DefaultSuppressCooldown
	if req.CooldownSec > 0 {
		cooldown = time.Duration(req.CooldownSec) * time.Second
	}
	var until time.Time
	if h.registry != nil {
		var err error
		until, err = h.registry.Detach(convID, cooldown)
		if err != nil {
			writeBridgeError(w, http.StatusInternalServerError, "REGISTRY_WRITE_FAILED", err.Error())
			return
		}
	} else {
		until = time.Now().UTC().Add(cooldown)
	}
	writeBridgeJSON(w, http.StatusOK, DetachResponse{
		OK:            true,
		SuppressUntil: until.Format(time.RFC3339Nano),
	})
}

func RunSidecar(ctx context.Context, opts SidecarOptions) error {
	socketPath := strings.TrimSpace(opts.SocketPath)
	if socketPath == "" {
		socketPath = DefaultSocketPath()
	}
	registryPath := strings.TrimSpace(opts.RegistryPath)
	if registryPath == "" {
		registryPath = DefaultRegistryPath()
	}
	stderr := opts.Stderr
	if stderr == nil {
		stderr = os.Stderr
	}

	backend := opts.Backend
	if backend == nil {
		var err error
		backend, err = NewDesktopLSClientFromEnv()
		if err != nil {
			return err
		}
	}

	ln, cleanupSocket, err := ListenUDS(socketPath)
	if err != nil {
		return err
	}
	defer cleanupSocket()

	registry := NewManagedRegistry(registryPath, nil)
	handler := NewSidecarHandler(backend, registry)
	srv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		errCh <- srv.Serve(ln)
	}()

	if opts.OnReady != nil {
		opts.OnReady(socketPath)
	}
	fmt.Fprintf(stderr, "[agy-desktop sidecar] listening on %s (pid=%d)\n", socketPath, os.Getpid())

	select {
	case <-ctx.Done():
		shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_ = srv.Shutdown(shutCtx)
		cancel()
		_ = registry.DetachAll(DefaultSuppressCooldown)
		return nil
	case serveErr := <-errCh:
		_ = registry.DetachAll(DefaultSuppressCooldown)
		if errors.Is(serveErr, http.ErrServerClosed) {
			return nil
		}
		return serveErr
	}
}

func decodeBridgeBody(w http.ResponseWriter, r *http.Request, dst interface{}) error {
	r.Body = http.MaxBytesReader(w, r.Body, maxSidecarRequestBytes)
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(dst); err != nil {
		return fmt.Errorf("invalid JSON body: %w", err)
	}
	return nil
}

func writeBridgeJSON(w http.ResponseWriter, status int, v interface{}) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}

func writeBridgeError(w http.ResponseWriter, status int, code, msg string) {
	writeBridgeJSON(w, status, ErrorResponse{
		OK:    false,
		Code:  code,
		Error: msg,
	})
}

func firstNonEmptyString(vals ...string) string {
	for _, v := range vals {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}
