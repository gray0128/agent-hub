package agydesktop

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
	"github.com/gray0128/agent-hub/internal/runner"
)

const (
	defaultACPPollInterval      = 300 * time.Millisecond
	defaultACPNeverStartTimeout = 15 * time.Second
	defaultACPIdleGraceWindow   = 1500 * time.Millisecond
)

type BridgeClient interface {
	Health(ctx context.Context) (HealthResponse, error)
	CreateConversation(ctx context.Context, projectID string) (CreateConversationResponse, error)
	DeletePlaceholder(ctx context.Context, convID string) error
	Send(ctx context.Context, convID string, req SendRequest) (SendResponse, error)
	Poll(ctx context.Context, convID string, afterStep int) (PollResponse, error)
	Detach(ctx context.Context, convID string) (DetachResponse, error)
}

type BridgeHTTPError struct {
	Status int
	Code   string
	Msg    string
}

func (e *BridgeHTTPError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("bridge error (%d %s): %s", e.Status, e.Code, e.Msg)
	}
	return fmt.Sprintf("bridge error (%d): %s", e.Status, e.Msg)
}

type UDSBridgeClient struct {
	httpClient *http.Client
}

func NewUDSBridgeClient(socketPath string) *UDSBridgeClient {
	return &UDSBridgeClient{
		httpClient: NewUDSHTTPClient(socketPath, 40*time.Second),
	}
}

func (c *UDSBridgeClient) doJSON(ctx context.Context, method, path string, reqBody interface{}, respBody interface{}) (int, error) {
	var bodyReader io.Reader
	if reqBody != nil {
		raw, err := json.Marshal(reqBody)
		if err != nil {
			return 0, err
		}
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://unix"+path, bodyReader)
	if err != nil {
		return 0, err
	}
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()

	rawResp, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return resp.StatusCode, err
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var errEnv ErrorResponse
		if json.Unmarshal(rawResp, &errEnv) == nil && errEnv.Error != "" {
			if resp.StatusCode == http.StatusNotFound {
				return resp.StatusCode, ErrConversationNotFound
			}
			return resp.StatusCode, &BridgeHTTPError{Status: resp.StatusCode, Code: errEnv.Code, Msg: errEnv.Error}
		}
		if resp.StatusCode == http.StatusServiceUnavailable && respBody != nil {
			if json.Unmarshal(rawResp, respBody) == nil {
				return resp.StatusCode, nil
			}
		}
		return resp.StatusCode, &BridgeHTTPError{
			Status: resp.StatusCode,
			Msg:    firstNonEmptyString(strings.TrimSpace(string(rawResp)), http.StatusText(resp.StatusCode)),
		}
	}

	if respBody != nil && len(bytes.TrimSpace(rawResp)) > 0 {
		if err := json.Unmarshal(rawResp, respBody); err != nil {
			return resp.StatusCode, err
		}
	}
	return resp.StatusCode, nil
}

func (c *UDSBridgeClient) Health(ctx context.Context) (HealthResponse, error) {
	var resp HealthResponse
	_, err := c.doJSON(ctx, http.MethodGet, "/v1/health", nil, &resp)
	return resp, err
}

func (c *UDSBridgeClient) CreateConversation(ctx context.Context, projectID string) (CreateConversationResponse, error) {
	var resp CreateConversationResponse
	_, err := c.doJSON(ctx, http.MethodPost, "/v1/conversations", CreateConversationRequest{ProjectID: projectID}, &resp)
	return resp, err
}

func (c *UDSBridgeClient) DeletePlaceholder(ctx context.Context, convID string) error {
	_, err := c.doJSON(ctx, http.MethodDelete, "/v1/conversations/"+url.PathEscape(convID), nil, nil)
	return err
}

func (c *UDSBridgeClient) Send(ctx context.Context, convID string, req SendRequest) (SendResponse, error) {
	var resp SendResponse
	_, err := c.doJSON(ctx, http.MethodPost, "/v1/conversations/"+url.PathEscape(convID)+"/send", req, &resp)
	return resp, err
}

func (c *UDSBridgeClient) Poll(ctx context.Context, convID string, afterStep int) (PollResponse, error) {
	var resp PollResponse
	path := fmt.Sprintf("/v1/conversations/%s/poll?after_step=%d", url.PathEscape(convID), afterStep)
	_, err := c.doJSON(ctx, http.MethodGet, path, nil, &resp)
	return resp, err
}

func (c *UDSBridgeClient) Detach(ctx context.Context, convID string) (DetachResponse, error) {
	var resp DetachResponse
	_, err := c.doJSON(ctx, http.MethodPost, "/v1/conversations/"+url.PathEscape(convID)+"/detach", DetachRequest{
		CooldownSec: int(DefaultSuppressCooldown.Seconds()),
	}, &resp)
	return resp, err
}

type ACPServerOptions struct {
	Bridge                     BridgeClient
	Version                    string
	AllowDesktopPolicyOnSandbox bool
	PollInterval               time.Duration
	NeverStartTimeout          time.Duration
	IdleGraceWindow            time.Duration
	ResolveProject             func(cwd string) (runner.AgyProjectMatch, bool)
	ProbeModels                func(ctx context.Context) []api.ModelCapability
	RunIDFunc                  func() string
	Stderr                     io.Writer
}

type acpSession struct {
	id               string
	projectID        string
	cwd              string
	projectExact     bool
	isNew            bool
	hasSent          bool
	model            string
	effort           string
	sandboxRequested bool
	cancelPrompt     context.CancelFunc
}

type acpInboundMsg struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type ACPServer struct {
	opts ACPServerOptions

	stdoutMu sync.Mutex
	out      io.Writer

	mu       sync.Mutex
	sessions map[string]*acpSession
	models   []api.ModelCapability
	wg       sync.WaitGroup
}

func NewACPServer(opts ACPServerOptions) *ACPServer {
	if opts.PollInterval <= 0 {
		opts.PollInterval = defaultACPPollInterval
	}
	if opts.NeverStartTimeout <= 0 {
		opts.NeverStartTimeout = defaultACPNeverStartTimeout
	}
	if opts.IdleGraceWindow <= 0 {
		opts.IdleGraceWindow = defaultACPIdleGraceWindow
	}
	if opts.ResolveProject == nil {
		opts.ResolveProject = runner.ResolveAgyProject
	}
	if opts.ProbeModels == nil {
		opts.ProbeModels = defaultProbeAgyDesktopModels
	}
	if opts.RunIDFunc == nil {
		opts.RunIDFunc = func() string { return strings.TrimSpace(os.Getenv("AHUB_RUN_ID")) }
	}
	if opts.Stderr == nil {
		opts.Stderr = os.Stderr
	}
	if strings.TrimSpace(opts.Version) == "" {
		opts.Version = "dev"
	}
	return &ACPServer{
		opts:     opts,
		sessions: make(map[string]*acpSession),
	}
}

func defaultProbeAgyDesktopModels(ctx context.Context) []api.ModelCapability {
	if bin, err := exec.LookPath("agy"); err == nil && strings.TrimSpace(bin) != "" {
		probeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		out, cmdErr := runner.RunCommandOutputBounded(probeCtx, 3*time.Second, runner.BuildBaseSanitizedEnv(), bin, "models")
		cancel()
		if cmdErr == nil {
			if parsed := runner.ParseAgyModelsOutput(string(out)); len(parsed) > 0 {
				return parsed
			}
		}
	}
	return runner.FallbackModelsForAgent("agy", config.DefaultAgyModel)
}

func (s *ACPServer) writeLine(v interface{}) error {
	payload, err := json.Marshal(v)
	if err != nil {
		return err
	}
	payload = append(payload, '\n')
	s.stdoutMu.Lock()
	defer s.stdoutMu.Unlock()
	if s.out == nil {
		return io.ErrClosedPipe
	}
	_, err = s.out.Write(payload)
	return err
}

func (s *ACPServer) replyResult(id json.RawMessage, result interface{}) {
	if len(id) == 0 || string(id) == "null" {
		return
	}
	_ = s.writeLine(struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Result  interface{}     `json:"result"`
	}{
		JSONRPC: "2.0",
		ID:      id,
		Result:  result,
	})
}

func (s *ACPServer) replyError(id json.RawMessage, code int, message string) {
	if len(id) == 0 || string(id) == "null" {
		return
	}
	_ = s.writeLine(struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Error   struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}{
		JSONRPC: "2.0",
		ID:      id,
		Error: struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		}{
			Code:    code,
			Message: message,
		},
	})
}

func (s *ACPServer) notify(method string, params interface{}) {
	_ = s.writeLine(map[string]interface{}{
		"jsonrpc": "2.0",
		"method":  method,
		"params":  params,
	})
}

func (s *ACPServer) Serve(ctx context.Context, stdin io.Reader, stdout io.Writer) error {
	s.stdoutMu.Lock()
	s.out = stdout
	s.stdoutMu.Unlock()

	defer func() {
		s.cancelAllPrompts()
		s.wg.Wait()
		s.stdoutMu.Lock()
		s.out = nil
		s.stdoutMu.Unlock()
	}()

	err := runner.ReadLinesBounded(stdin, func(line []byte) {
		if ctx.Err() != nil {
			return
		}
		trimmed := strings.TrimSpace(string(line))
		if trimmed == "" || !strings.HasPrefix(trimmed, "{") {
			return
		}
		var msg acpInboundMsg
		if json.Unmarshal([]byte(trimmed), &msg) != nil || msg.Method == "" {
			return
		}
		idCopy := append(json.RawMessage(nil), msg.ID...)
		paramsCopy := append(json.RawMessage(nil), msg.Params...)
		s.dispatch(ctx, idCopy, msg.Method, paramsCopy)
	})
	if err != nil && !errors.Is(err, io.EOF) && ctx.Err() == nil {
		return err
	}
	return nil
}

func (s *ACPServer) cancelAllPrompts() {
	s.mu.Lock()
	cancels := make([]context.CancelFunc, 0, len(s.sessions))
	for _, sess := range s.sessions {
		if sess.cancelPrompt != nil {
			cancels = append(cancels, sess.cancelPrompt)
		}
	}
	s.mu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
}

func (s *ACPServer) dispatch(ctx context.Context, id json.RawMessage, method string, params json.RawMessage) {
	switch method {
	case "initialize":
		s.handleInitialize(ctx, id)
	case "session/new":
		s.handleSessionNew(ctx, id, params)
	case "session/load":
		s.handleSessionLoad(ctx, id, params)
	case "session/set_config_option":
		s.handleSetConfigOption(ctx, id, params)
	case "session/set_model":
		s.handleSetModel(id, params)
	case "session/close":
		s.handleSessionClose(id, params)
	case "session/cancel":
		s.handleSessionCancel(params)
	case "session/prompt":
		s.handleSessionPrompt(ctx, id, params)
	default:
		s.replyError(id, -32601, fmt.Sprintf("unsupported ACP method %q", method))
	}
}

func (s *ACPServer) handleInitialize(ctx context.Context, id json.RawMessage) {
	healthCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	health, err := s.opts.Bridge.Health(healthCtx)
	if err != nil || !health.OK || !health.LSReachable {
		reason := "agy-desktop sidecar is unreachable"
		if err != nil {
			reason = err.Error()
		} else if health.Error != "" {
			reason = health.Error
		}
		s.replyError(id, -32000, fmt.Sprintf("%s (ensure Antigravity Desktop is running and ahub node agy-desktop install succeeded)", reason))
		return
	}

	models := s.opts.ProbeModels(ctx)
	if len(models) == 0 {
		models = runner.FallbackModelsForAgent("agy", config.DefaultAgyModel)
	}
	s.mu.Lock()
	s.models = models
	s.mu.Unlock()

	avail := make([]map[string]interface{}, 0, len(models))
	for _, m := range models {
		avail = append(avail, map[string]interface{}{
			"modelId": m.ID,
			"name":    m.Label,
			"efforts": m.Efforts,
		})
	}

	s.replyResult(id, map[string]interface{}{
		"protocolVersion": 1,
		"agentInfo": map[string]interface{}{
			"name":    AgentName,
			"version": s.opts.Version,
		},
		"agentCapabilities": map[string]interface{}{
			"loadSession": true,
		},
		"models": map[string]interface{}{
			"currentModelId":  "gemini-4-hydrogen",
			"availableModels": avail,
		},
	})
}

func (s *ACPServer) buildConfigOptions(sess *acpSession) []map[string]interface{} {
	s.mu.Lock()
	models := append([]api.ModelCapability(nil), s.models...)
	s.mu.Unlock()
	if len(models) == 0 {
		models = runner.FallbackModelsForAgent("agy", config.DefaultAgyModel)
	}

	modelEntries := make([]map[string]interface{}, 0, len(models))
	for _, m := range models {
		modelEntries = append(modelEntries, map[string]interface{}{
			"value": m.ID,
			"name":  firstNonEmptyString(m.Label, m.ID),
		})
	}

	sandboxVal := "false"
	if sess.sandboxRequested {
		sandboxVal = "true"
	}

	return []map[string]interface{}{
		{
			"id":           "model",
			"name":         "Model",
			"category":     "model",
			"type":         "select",
			"currentValue": sess.model,
			"options":      modelEntries,
		},
		{
			"id":           "thought_level",
			"name":         "Thinking Level",
			"category":     "thought_level",
			"type":         "select",
			"currentValue": sess.effort,
			"options": []map[string]interface{}{
				{"value": "low", "name": "Low"},
				{"value": "medium", "name": "Medium"},
				{"value": "high", "name": "High"},
				{"value": "xhigh", "name": "Extra High"},
				{"value": "max", "name": "Max"},
			},
		},
		{
			"id":           "sandbox",
			"name":         "Sandbox",
			"category":     "sandbox",
			"type":         "select",
			"currentValue": sandboxVal,
			"options": []map[string]interface{}{
				{"value": "false", "name": "Desktop Project Policy"},
				{"value": "true", "name": "Require Per-Run Sandbox"},
			},
		},
	}
}

func (s *ACPServer) handleSessionNew(ctx context.Context, id json.RawMessage, params json.RawMessage) {
	var p struct {
		CWD string `json:"cwd"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		s.replyError(id, -32602, "invalid session/new params")
		return
	}
	cwd := strings.TrimSpace(p.CWD)
	match, ok := s.opts.ResolveProject(cwd)
	if !ok || strings.TrimSpace(match.ID) == "" {
		s.replyError(id, -32002, fmt.Sprintf("no Antigravity Desktop project matches workdir %q; open this folder as a Project in Antigravity Desktop first", cwd))
		return
	}

	createCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	created, err := s.opts.Bridge.CreateConversation(createCtx, match.ID)
	if err != nil {
		s.replyError(id, -32000, fmt.Sprintf("create Desktop conversation failed: %v", err))
		return
	}

	sess := &acpSession{
		id:           created.ConversationID,
		projectID:    firstNonEmptyString(created.ProjectID, match.ID),
		cwd:          cwd,
		projectExact: match.Exact,
		isNew:        true,
		hasSent:      false,
		model:        "gemini-4-hydrogen",
		effort:       "high",
	}
	s.mu.Lock()
	s.sessions[sess.id] = sess
	s.mu.Unlock()

	s.replyResult(id, map[string]interface{}{
		"sessionId":     sess.id,
		"configOptions": s.buildConfigOptions(sess),
	})
}

func (s *ACPServer) handleSessionLoad(ctx context.Context, id json.RawMessage, params json.RawMessage) {
	var p struct {
		SessionID string `json:"sessionId"`
		CWD       string `json:"cwd"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		s.replyError(id, -32602, "invalid session/load params")
		return
	}
	sid := strings.TrimSpace(p.SessionID)
	if sid == "" {
		s.replyError(id, -32602, "sessionId is required")
		return
	}

	pollCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	poll, err := s.opts.Bridge.Poll(pollCtx, sid, 0)
	if err != nil {
		code := -32000
		if errors.Is(err, ErrConversationNotFound) {
			code = -32002
		}
		s.replyError(id, code, fmt.Sprintf("load Desktop conversation %q failed: %v", sid, err))
		return
	}

	cwd := strings.TrimSpace(p.CWD)
	projectID := strings.TrimSpace(poll.ProjectID)
	projectExact := true
	if cwd != "" {
		if match, ok := s.opts.ResolveProject(cwd); ok {
			projectID = match.ID
			projectExact = match.Exact
		}
	}
	if projectID == "" {
		s.replyError(id, -32002, fmt.Sprintf("cannot determine Desktop projectId for conversation %q", sid))
		return
	}

	sess := &acpSession{
		id:           sid,
		projectID:    projectID,
		cwd:          cwd,
		projectExact: projectExact,
		isNew:        false,
		hasSent:      true,
		model:        "gemini-4-hydrogen",
		effort:       "high",
	}
	s.mu.Lock()
	s.sessions[sess.id] = sess
	s.mu.Unlock()

	s.replyResult(id, map[string]interface{}{
		"sessionId":     sess.id,
		"configOptions": s.buildConfigOptions(sess),
	})
}

func (s *ACPServer) handleSetConfigOption(ctx context.Context, id json.RawMessage, params json.RawMessage) {
	var p struct {
		SessionID string `json:"sessionId"`
		ConfigID  string `json:"configId"`
		Value     string `json:"value"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		s.replyError(id, -32602, "invalid session/set_config_option params")
		return
	}

	s.mu.Lock()
	sess, ok := s.sessions[strings.TrimSpace(p.SessionID)]
	if !ok {
		s.mu.Unlock()
		s.replyError(id, -32002, fmt.Sprintf("unknown session %q", p.SessionID))
		return
	}

	switch strings.TrimSpace(p.ConfigID) {
	case "model":
		applyACPModelConfig(sess, p.Value)
		s.mu.Unlock()
		s.replyResult(id, map[string]interface{}{})
	case "thought_level", "thinking", "reasoning_effort":
		if eff := runner.SanitizeCapabilityEffort(p.Value); eff != "" {
			sess.effort = eff
		}
		s.mu.Unlock()
		s.replyResult(id, map[string]interface{}{})
	case "sandbox":
		wantSandbox := strings.EqualFold(strings.TrimSpace(p.Value), "true")
		sess.sandboxRequested = wantSandbox
		shouldRollback := wantSandbox && !s.opts.AllowDesktopPolicyOnSandbox && sess.isNew && !sess.hasSent
		convID := sess.id
		s.mu.Unlock()

		if wantSandbox {
			if !s.opts.AllowDesktopPolicyOnSandbox {
				if shouldRollback {
					delCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
					_ = s.opts.Bridge.DeletePlaceholder(delCtx, convID)
					cancel()
					s.mu.Lock()
					delete(s.sessions, convID)
					s.mu.Unlock()
				}
				s.replyError(id, -32001, "agy-desktop cannot enforce per-run sandbox isolation (Desktop sessions follow Antigravity Desktop Project policy); rerun with --no-sandbox, use --agent agy, or configure --allow-desktop-policy-on-sandbox")
				return
			}
			fmt.Fprintf(s.opts.Stderr, "[agy-desktop] sandbox=true permitted via --allow-desktop-policy-on-sandbox (following Antigravity Desktop Project policy)\n")
		}
		s.replyResult(id, map[string]interface{}{})
	default:
		s.mu.Unlock()
		s.replyResult(id, map[string]interface{}{})
	}
}

func (s *ACPServer) handleSetModel(id json.RawMessage, params json.RawMessage) {
	var p struct {
		SessionID string `json:"sessionId"`
		ModelID   string `json:"modelId"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		s.replyError(id, -32602, "invalid session/set_model params")
		return
	}
	s.mu.Lock()
	sess, ok := s.sessions[strings.TrimSpace(p.SessionID)]
	if !ok {
		s.mu.Unlock()
		s.replyError(id, -32002, fmt.Sprintf("unknown session %q", p.SessionID))
		return
	}
	applyACPModelConfig(sess, p.ModelID)
	s.mu.Unlock()
	s.replyResult(id, map[string]interface{}{})
}

func applyACPModelConfig(sess *acpSession, rawVal string) {
	trimmed := strings.TrimSpace(rawVal)
	if trimmed == "" {
		return
	}
	modelPart, effPart := runner.SplitModelAndEffort(trimmed, "")
	if stem, suf, hasSuf := runner.SplitAgyEffortSuffix(modelPart); hasSuf {
		modelPart = stem
		if effPart == "" {
			effPart = suf
		}
	}
	if modelPart != "" {
		sess.model = modelPart
	}
	if effPart != "" {
		if norm := runner.SanitizeCapabilityEffort(effPart); norm != "" {
			sess.effort = norm
		}
	}
}

func (s *ACPServer) handleSessionClose(id json.RawMessage, params json.RawMessage) {
	var p struct {
		SessionID string `json:"sessionId"`
	}
	_ = json.Unmarshal(params, &p)
	sid := strings.TrimSpace(p.SessionID)
	if sid != "" {
		s.mu.Lock()
		sess := s.sessions[sid]
		if sess != nil && sess.cancelPrompt != nil {
			sess.cancelPrompt()
		}
		delete(s.sessions, sid)
		s.mu.Unlock()
	}
	s.replyResult(id, map[string]interface{}{})
}

func (s *ACPServer) handleSessionCancel(params json.RawMessage) {
	var p struct {
		SessionID string `json:"sessionId"`
	}
	if json.Unmarshal(params, &p) != nil {
		return
	}
	sid := strings.TrimSpace(p.SessionID)
	if sid == "" {
		return
	}
	s.mu.Lock()
	sess := s.sessions[sid]
	var cancel context.CancelFunc
	if sess != nil {
		cancel = sess.cancelPrompt
	}
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (s *ACPServer) handleSessionPrompt(ctx context.Context, id json.RawMessage, params json.RawMessage) {
	var p struct {
		SessionID string `json:"sessionId"`
		Prompt    []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"prompt"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		s.replyError(id, -32602, "invalid session/prompt params")
		return
	}

	var promptBuilder strings.Builder
	for _, item := range p.Prompt {
		if item.Text != "" {
			promptBuilder.WriteString(item.Text)
		}
	}
	rawPrompt := promptBuilder.String()

	s.mu.Lock()
	sess, ok := s.sessions[strings.TrimSpace(p.SessionID)]
	if !ok {
		s.mu.Unlock()
		s.replyError(id, -32002, fmt.Sprintf("unknown session %q", p.SessionID))
		return
	}
	if sess.sandboxRequested && !s.opts.AllowDesktopPolicyOnSandbox {
		shouldRollback := sess.isNew && !sess.hasSent
		convID := sess.id
		if shouldRollback {
			delete(s.sessions, convID)
		}
		s.mu.Unlock()
		if shouldRollback {
			delCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
			_ = s.opts.Bridge.DeletePlaceholder(delCtx, convID)
			cancel()
		}
		s.replyError(id, -32001, "agy-desktop cannot enforce per-run sandbox isolation; rerun with --no-sandbox or use --agent agy")
		return
	}

	isFirstTurn := sess.isNew && !sess.hasSent
	projectID := sess.projectID
	cwd := sess.cwd
	projectExact := sess.projectExact
	expandedModel, _ := runner.ExpandAgyModel(sess.model, sess.effort)
	promptCtx, cancelPrompt := context.WithCancel(ctx)
	sess.cancelPrompt = cancelPrompt
	sess.hasSent = true
	convID := sess.id
	s.mu.Unlock()

	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer cancelPrompt()
		defer func() {
			s.mu.Lock()
			if cur, exists := s.sessions[convID]; exists {
				cur.cancelPrompt = nil
			}
			s.mu.Unlock()
		}()

		effectivePrompt := rawPrompt
		if !projectExact && strings.TrimSpace(cwd) != "" {
			effectivePrompt = fmt.Sprintf("[ahub workdir: %s]\n\n%s", cwd, rawPrompt)
		}
		title := ""
		if isFirstTurn {
			title = deriveConversationTitle(rawPrompt)
		}

		sendCtx, cancelSend := context.WithTimeout(promptCtx, 35*time.Second)
		sendResp, sendErr := s.opts.Bridge.Send(sendCtx, convID, SendRequest{
			ProjectID:   projectID,
			Model:       expandedModel,
			Prompt:      effectivePrompt,
			Title:       title,
			RunID:       s.opts.RunIDFunc(),
			IsFirstTurn: isFirstTurn,
		})
		cancelSend()
		if sendErr != nil {
			if promptCtx.Err() != nil {
				s.replyResult(id, map[string]interface{}{"stopReason": "cancelled"})
				return
			}
			s.replyError(id, -32000, fmt.Sprintf("send message to Desktop failed: %v", sendErr))
			return
		}

		defer func() {
			detachCtx, cancelDetach := context.WithTimeout(context.Background(), 2*time.Second)
			_, _ = s.opts.Bridge.Detach(detachCtx, convID)
			cancelDetach()
		}()

		s.pollTurnLoop(promptCtx, id, convID, sendResp.BaselineStep)
	}()
}

func (s *ACPServer) pollTurnLoop(ctx context.Context, promptMsgID json.RawMessage, convID string, baselineStep int) {
	cursor := baselineStep
	emittedPlannerSteps := make(map[int]bool)
	emittedToolCalls := make(map[string]bool)
	emittedStepErrors := make(map[int]bool)
	notifiedAskStep := 0
	emittedAnyChunk := false
	sawRunning := false
	sawNewStep := false
	sawNewPlannerDone := false
	idleStreak := 0
	startTime := time.Now()

	ticker := time.NewTicker(s.opts.PollInterval)
	defer ticker.Stop()

	for {
		pollCtx, cancelPoll := context.WithTimeout(ctx, 5*time.Second)
		poll, err := s.opts.Bridge.Poll(pollCtx, convID, cursor)
		cancelPoll()

		if ctx.Err() != nil {
			fmt.Fprintf(s.opts.Stderr, "[agy-desktop] detached from Desktop conversation %s (best-effort cancel: Desktop conversation may continue running until it finishes)\n", convID)
			s.replyResult(promptMsgID, map[string]interface{}{"stopReason": "cancelled"})
			return
		}

		if err == nil {
			if poll.RunState == "RUN_STATE_RUNNING" {
				sawRunning = true
			}
			sort.Slice(poll.Steps, func(i, j int) bool {
				return poll.Steps[i].StepIndex < poll.Steps[j].StepIndex
			})

			maxReturnedStep := 0
			for _, step := range poll.Steps {
				if step.StepIndex > maxReturnedStep {
					maxReturnedStep = step.StepIndex
				}
			}

			canAdvanceCursor := true
			for _, step := range poll.Steps {
				if step.StepIndex > baselineStep {
					sawNewStep = true
				}
				for idx, tc := range step.ToolCalls {
					tcKey := strconv.Itoa(step.StepIndex) + ":" + strconv.Itoa(idx)
					if emittedToolCalls[tcKey] {
						continue
					}
					emittedToolCalls[tcKey] = true
					s.notify("session/update", map[string]interface{}{
						"sessionId": convID,
						"update": map[string]interface{}{
							"sessionUpdate": "tool_call",
							"toolCallId":    "tc_" + tcKey,
							"title":         tc.Name,
							"kind":          "tool",
							"status":        "completed",
							"rawInput": map[string]interface{}{
								"summary": tc.Summary,
							},
						},
					})
				}

				if step.Error != "" && !emittedStepErrors[step.StepIndex] {
					emittedStepErrors[step.StepIndex] = true
					fmt.Fprintf(s.opts.Stderr, "[agy-desktop] step %d warning: %s\n", step.StepIndex, step.Error)
				}

				isFinalized := strings.EqualFold(step.Status, "DONE") ||
					(step.Type != "PLANNER_RESPONSE" && !strings.EqualFold(step.Status, "RUNNING") && !strings.EqualFold(step.Status, "PENDING"))

				if step.Type == "PLANNER_RESPONSE" && strings.EqualFold(step.Status, "DONE") {
					if strings.TrimSpace(step.Content) != "" && !emittedPlannerSteps[step.StepIndex] {
						text := step.Content
						if emittedAnyChunk {
							text = "\n\n" + text
						}
						s.notify("session/update", map[string]interface{}{
							"sessionId": convID,
							"update": map[string]interface{}{
								"sessionUpdate": "agent_message_chunk",
								"content": map[string]interface{}{
									"type": "text",
									"text": text,
								},
							},
						})
						emittedPlannerSteps[step.StepIndex] = true
						emittedAnyChunk = true
						sawNewPlannerDone = true
					}
					if step.StepIndex == maxReturnedStep && poll.RunState == "RUN_STATE_RUNNING" && notifiedAskStep != step.StepIndex {
						for idx, tc := range step.ToolCalls {
							if tc.Name == "ask_question" || tc.Name == "notify_user" {
								tcID := "tc_" + strconv.Itoa(step.StepIndex) + ":" + strconv.Itoa(idx)
								s.notify("session/update", map[string]interface{}{
									"sessionId": convID,
									"update": map[string]interface{}{
										"sessionUpdate": "tool_call_update",
										"toolCallId":    tcID,
										"title":         tc.Name,
										"status":        "waiting_input",
									},
								})
								qPreview := tc.Summary
								if len(tc.Questions) > 0 {
									qPreview = strings.Join(tc.Questions, " | ")
								}
								fmt.Fprintf(s.opts.Stderr, "[agy-desktop] waiting for user response to %s in Antigravity Desktop (conversation %s): %s\n", tc.Name, convID, qPreview)
								notifiedAskStep = step.StepIndex
								break
							}
						}
					}
				}

				if canAdvanceCursor && isFinalized && step.StepIndex > cursor {
					cursor = step.StepIndex
				} else if !isFinalized {
					canAdvanceCursor = false
				}
			}

			if poll.RunState == "RUN_STATE_IDLE" {
				if sawNewPlannerDone || (sawRunning && time.Since(startTime) >= s.opts.IdleGraceWindow) {
					idleStreak++
					if idleStreak >= 2 {
						s.replyResult(promptMsgID, map[string]interface{}{"stopReason": "end_turn"})
						return
					}
				} else if !sawRunning && !sawNewStep && time.Since(startTime) >= s.opts.NeverStartTimeout {
					s.replyError(promptMsgID, -32003, fmt.Sprintf("Antigravity Desktop conversation %s did not start within %s", convID, s.opts.NeverStartTimeout))
					return
				}
			} else {
				idleStreak = 0
			}
		}

		select {
		case <-ctx.Done():
			fmt.Fprintf(s.opts.Stderr, "[agy-desktop] detached from Desktop conversation %s (best-effort cancel: Desktop conversation may continue running until it finishes)\n", convID)
			s.replyResult(promptMsgID, map[string]interface{}{"stopReason": "cancelled"})
			return
		case <-ticker.C:
		}
	}
}

func deriveConversationTitle(prompt string) string {
	for _, line := range strings.Split(prompt, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed != "" {
			return truncateRunes(trimmed, 80)
		}
	}
	return ""
}
