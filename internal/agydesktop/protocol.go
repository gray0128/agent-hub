package agydesktop

import "errors"

var (
	ErrUnsupportedPlatform   = errors.New("agy-desktop sidecar bridge is not supported on Windows")
	ErrSocketInUse           = errors.New("agy-desktop socket is already in use by another process")
	ErrConversationNotFound  = errors.New("conversation not found")
	ErrNotEmptyPlaceholder   = errors.New("refusing to delete conversation not created as unsent placeholder")
)

type HealthResponse struct {
	OK          bool   `json:"ok"`
	LSReachable bool   `json:"ls_reachable"`
	LSVersion   string `json:"ls_version,omitempty"`
	AppDataDir  string `json:"app_data_dir,omitempty"`
	PID         int    `json:"pid"`
	Error       string `json:"error,omitempty"`
}

type CreateConversationRequest struct {
	ProjectID string `json:"project_id"`
}

type CreateConversationResponse struct {
	ConversationID string `json:"conversation_id"`
	ProjectID      string `json:"project_id"`
}

type SendRequest struct {
	ProjectID   string `json:"project_id"`
	Model       string `json:"model,omitempty"`
	Prompt      string `json:"prompt"`
	Title       string `json:"title,omitempty"`
	RunID       string `json:"run_id,omitempty"`
	IsFirstTurn bool   `json:"is_first_turn,omitempty"`
}

type SendResponse struct {
	OK           bool `json:"ok"`
	BaselineStep int  `json:"baseline_step"`
}

type ToolCallInfo struct {
	Name      string   `json:"name"`
	Summary   string   `json:"summary,omitempty"`
	Questions []string `json:"questions,omitempty"`
}

type TranscriptStep struct {
	StepIndex int            `json:"step_index"`
	Source    string         `json:"source,omitempty"`
	Type      string         `json:"type"`
	Status    string         `json:"status,omitempty"`
	Model     string         `json:"model,omitempty"`
	Content   string         `json:"content,omitempty"`
	ToolCalls []ToolCallInfo `json:"tool_calls,omitempty"`
	Error     string         `json:"error,omitempty"`
}

type PollResponse struct {
	ConversationID string           `json:"conversation_id"`
	ProjectID      string           `json:"project_id,omitempty"`
	RunState       string           `json:"run_state"`
	UpdateTime     string           `json:"update_time,omitempty"`
	Summary        string           `json:"summary,omitempty"`
	Steps          []TranscriptStep `json:"steps"`
}

type DetachRequest struct {
	CooldownSec int `json:"cooldown_sec,omitempty"`
}

type DetachResponse struct {
	OK            bool   `json:"ok"`
	SuppressUntil string `json:"suppress_until"`
}

type ErrorResponse struct {
	OK    bool   `json:"ok"`
	Code  string `json:"code,omitempty"`
	Error string `json:"error"`
}
