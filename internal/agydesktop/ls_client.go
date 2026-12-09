package agydesktop

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/gray0128/agent-hub/internal/redact"
)

const defaultAgentAPITimeout = 30 * time.Second

type ConversationMeta struct {
	ID         string
	ProjectID  string
	RunState   string
	UpdateTime string
	Summary    string
}

type DesktopBackend interface {
	HealthCheck(ctx context.Context) error
	CreateConversation(ctx context.Context, projectID string, tags []string) (ConversationMeta, error)
	GetConversation(ctx context.Context, convID string) (ConversationMeta, error)
	UpdateConversationTitle(ctx context.Context, convID, title string) error
	DeleteConversation(ctx context.Context, convID string) error
	SendMessageAsUser(ctx context.Context, convID, projectID, model, prompt string) error
	AppDataDir() string
	LSVersion() string
}

type DesktopLSClient struct {
	lsAddress   string
	csrfToken   string
	agentAPIExe string
	appDataDir  string
	lsVersion   string
	httpClient  *http.Client
}

func NewDesktopLSClientFromEnv() (*DesktopLSClient, error) {
	lsAddr := strings.TrimSpace(os.Getenv("ANTIGRAVITY_LS_ADDRESS"))
	csrf := strings.TrimSpace(os.Getenv("ANTIGRAVITY_CSRF_TOKEN"))
	if lsAddr == "" {
		return nil, errors.New("ANTIGRAVITY_LS_ADDRESS is not set (must be launched as an Antigravity Desktop sidecar)")
	}
	if csrf == "" {
		return nil, errors.New("ANTIGRAVITY_CSRF_TOKEN is not set (must be launched as an Antigravity Desktop sidecar)")
	}
	return &DesktopLSClient{
		lsAddress:   lsAddr,
		csrfToken:   csrf,
		agentAPIExe: strings.TrimSpace(os.Getenv("ANTIGRAVITY_AGENTAPI_EXE")),
		appDataDir:  DefaultAppDataDir(),
		lsVersion:   strings.TrimSpace(os.Getenv("ANTIGRAVITY_LS_VERSION")),
		httpClient:  &http.Client{Timeout: 10 * time.Second},
	}, nil
}

func (c *DesktopLSClient) AppDataDir() string {
	return c.appDataDir
}

func (c *DesktopLSClient) LSVersion() string {
	return c.lsVersion
}

type lsConversation struct {
	ID       string `json:"id"`
	Metadata struct {
		ProjectID string `json:"projectId"`
	} `json:"metadata"`
	State struct {
		Summary    string `json:"summary"`
		RunState   string `json:"runState"`
		UpdateTime string `json:"updateTime"`
	} `json:"state"`
}

func (conv lsConversation) toMeta() ConversationMeta {
	return ConversationMeta{
		ID:         strings.TrimSpace(conv.ID),
		ProjectID:  strings.TrimSpace(conv.Metadata.ProjectID),
		RunState:   strings.TrimSpace(conv.State.RunState),
		UpdateTime: strings.TrimSpace(conv.State.UpdateTime),
		Summary:    strings.TrimSpace(conv.State.Summary),
	}
}

func (c *DesktopLSClient) sanitizeText(raw string) string {
	s := raw
	if c.csrfToken != "" {
		s = strings.ReplaceAll(s, c.csrfToken, "<REDACTED_CSRF>")
	}
	return redact.Text(s)
}

func (c *DesktopLSClient) callLS(ctx context.Context, method string, body interface{}, out interface{}) (int, error) {
	payload, err := json.Marshal(body)
	if err != nil {
		return 0, err
	}
	endpoint := fmt.Sprintf("http://%s/product.v1.ConversationService/%s", c.lsAddress, method)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return 0, errors.New(c.sanitizeText(err.Error()))
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Connect-Protocol-Version", "1")
	req.Header.Set("x-antigravity-csrf-token", c.csrfToken)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return 0, errors.New(c.sanitizeText(err.Error()))
	}
	defer resp.Body.Close()

	rawBody, readErr := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if readErr != nil {
		return resp.StatusCode, errors.New(c.sanitizeText(readErr.Error()))
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var connectErr struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		}
		if json.Unmarshal(rawBody, &connectErr) == nil && (connectErr.Code == "not_found" || resp.StatusCode == http.StatusNotFound) {
			return resp.StatusCode, ErrConversationNotFound
		}
		msg := strings.TrimSpace(string(rawBody))
		if msg == "" {
			msg = http.StatusText(resp.StatusCode)
		}
		return resp.StatusCode, fmt.Errorf("ConversationService/%s HTTP %d: %s", method, resp.StatusCode, c.sanitizeText(truncateRunes(msg, 400)))
	}

	if out != nil && len(bytes.TrimSpace(rawBody)) > 0 {
		if err := json.Unmarshal(rawBody, out); err != nil {
			return resp.StatusCode, fmt.Errorf("ConversationService/%s decode: %w", method, err)
		}
	}
	return resp.StatusCode, nil
}

func (c *DesktopLSClient) HealthCheck(ctx context.Context) error {
	_, err := c.callLS(ctx, "ListConversations", map[string]interface{}{"pageSize": 1}, nil)
	return err
}

func (c *DesktopLSClient) CreateConversation(ctx context.Context, projectID string, tags []string) (ConversationMeta, error) {
	reqBody := map[string]interface{}{
		"projectId": projectID,
	}
	if len(tags) > 0 {
		reqBody["tags"] = tags
	}
	var resp struct {
		Conversation lsConversation `json:"conversation"`
	}
	if _, err := c.callLS(ctx, "CreateConversation", reqBody, &resp); err != nil {
		return ConversationMeta{}, err
	}
	meta := resp.Conversation.toMeta()
	if meta.ID == "" {
		return ConversationMeta{}, errors.New("ConversationService/CreateConversation returned empty conversation id")
	}
	return meta, nil
}

func (c *DesktopLSClient) GetConversation(ctx context.Context, convID string) (ConversationMeta, error) {
	var resp struct {
		lsConversation
		Conversation *lsConversation `json:"conversation,omitempty"`
	}
	if _, err := c.callLS(ctx, "GetConversation", map[string]interface{}{"conversationId": convID}, &resp); err != nil {
		return ConversationMeta{}, err
	}
	if strings.TrimSpace(resp.ID) == "" && resp.Conversation != nil {
		return resp.Conversation.toMeta(), nil
	}
	meta := resp.toMeta()
	if meta.ID == "" {
		return ConversationMeta{}, ErrConversationNotFound
	}
	return meta, nil
}

func (c *DesktopLSClient) UpdateConversationTitle(ctx context.Context, convID, title string) error {
	trimmed := strings.TrimSpace(title)
	if trimmed == "" {
		return nil
	}
	_, err := c.callLS(ctx, "UpdateConversation", map[string]interface{}{
		"conversationId": convID,
		"annotations": map[string]interface{}{
			"title": trimmed,
		},
	}, nil)
	return err
}

func (c *DesktopLSClient) DeleteConversation(ctx context.Context, convID string) error {
	_, err := c.callLS(ctx, "DeleteConversation", map[string]interface{}{"conversationId": convID}, nil)
	return err
}

func (c *DesktopLSClient) SendMessageAsUser(ctx context.Context, convID, projectID, model, prompt string) error {
	var bin string
	var args []string
	if c.agentAPIExe != "" {
		bin = c.agentAPIExe
		args = []string{"agentapi", "send-message", "--as-user"}
	} else {
		resolved, err := exec.LookPath("agentapi")
		if err != nil {
			return fmt.Errorf("agentapi executable unavailable (ANTIGRAVITY_AGENTAPI_EXE unset and agentapi not in PATH): %w", err)
		}
		bin = resolved
		args = []string{"send-message", "--as-user"}
	}
	if m := strings.TrimSpace(model); m != "" {
		args = append(args, "--model="+m)
	}
	args = append(args, "--", convID, prompt)

	cmdCtx, cancel := context.WithTimeout(ctx, defaultAgentAPITimeout)
	defer cancel()

	cmd := exec.CommandContext(cmdCtx, bin, args...)
	cmd.Env = replaceOrAppendEnv(os.Environ(), "ANTIGRAVITY_PROJECT_ID", projectID)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		errOut := strings.TrimSpace(stderr.String())
		if errOut == "" {
			errOut = strings.TrimSpace(stdout.String())
		}
		if errOut != "" {
			return fmt.Errorf("agentapi send-message failed: %v (%s)", err, c.sanitizeText(truncateRunes(errOut, 400)))
		}
		return fmt.Errorf("agentapi send-message failed: %w", err)
	}
	return nil
}

func replaceOrAppendEnv(environ []string, key, value string) []string {
	prefix := key + "="
	out := make([]string, 0, len(environ)+1)
	replaced := false
	for _, entry := range environ {
		if strings.HasPrefix(entry, prefix) {
			if !replaced {
				out = append(out, prefix+value)
				replaced = true
			}
			continue
		}
		out = append(out, entry)
	}
	if !replaced {
		out = append(out, prefix+value)
	}
	return out
}
