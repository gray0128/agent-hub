package agydesktop

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
)

const maxTranscriptLineBytes = 4 * 1024 * 1024

var toolSummaryKeys = []string{
	"CommandLine",
	"command",
	"Path",
	"TargetFile",
	"AbsolutePath",
	"file",
	"query",
	"Query",
	"summary",
	"url",
}

// MaxTranscriptStep returns the highest observed step_index in transcriptPath, or 0 if unavailable.
func MaxTranscriptStep(transcriptPath string) int {
	_, maxStep, err := ReadTranscriptSteps(transcriptPath, 0)
	if err != nil {
		return 0
	}
	return maxStep
}

// ReadTranscriptSteps incrementally reads a transcript.jsonl file with a 4 MiB per-line cap
// and returns parsed steps whose step_index is strictly greater than afterStep along with maxStep.
func ReadTranscriptSteps(transcriptPath string, afterStep int) ([]TranscriptStep, int, error) {
	if strings.TrimSpace(transcriptPath) == "" {
		return nil, 0, nil
	}
	f, err := os.Open(transcriptPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, 0, nil
		}
		return nil, 0, err
	}
	defer f.Close()

	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() {
		return nil, 0, nil
	}

	reader := bufio.NewReaderSize(f, 64*1024)
	var lineBuf []byte
	oversized := false
	var steps []TranscriptStep
	maxStep := 0

	for {
		frag, readErr := reader.ReadSlice('\n')
		if readErr == bufio.ErrBufferFull {
			if !oversized {
				if len(lineBuf)+len(frag) > maxTranscriptLineBytes {
					oversized = true
					lineBuf = lineBuf[:0]
				} else {
					lineBuf = append(lineBuf, frag...)
				}
			}
			continue
		}
		if readErr != nil && readErr != io.EOF {
			return steps, maxStep, readErr
		}

		if len(frag) > 0 || len(lineBuf) > 0 {
			if !oversized && len(lineBuf)+len(frag) <= maxTranscriptLineBytes {
				line := frag
				if len(lineBuf) > 0 {
					line = append(lineBuf, frag...)
				}
				if step, ok := parseTranscriptRow(line); ok {
					if step.StepIndex > maxStep {
						maxStep = step.StepIndex
					}
					if step.StepIndex > afterStep {
						steps = append(steps, step)
					}
				}
			}
		}

		lineBuf = lineBuf[:0]
		oversized = false
		if readErr == io.EOF {
			break
		}
	}

	return steps, maxStep, nil
}

func parseTranscriptRow(line []byte) (TranscriptStep, bool) {
	trimmed := strings.TrimSpace(string(line))
	if trimmed == "" || !strings.HasPrefix(trimmed, "{") {
		return TranscriptStep{}, false
	}
	var raw struct {
		StepIndex int    `json:"step_index"`
		Source    string `json:"source"`
		Type      string `json:"type"`
		Status    string `json:"status"`
		Model     string `json:"model"`
		Content   string `json:"content"`
		Error     string `json:"error"`
		ToolCalls []struct {
			Name string          `json:"name"`
			Args json.RawMessage `json:"args"`
		} `json:"tool_calls"`
	}
	if json.Unmarshal([]byte(trimmed), &raw) != nil {
		return TranscriptStep{}, false
	}
	if raw.Type == "" && raw.StepIndex == 0 {
		return TranscriptStep{}, false
	}

	step := TranscriptStep{
		StepIndex: raw.StepIndex,
		Source:    strings.TrimSpace(raw.Source),
		Type:      strings.TrimSpace(raw.Type),
		Status:    strings.TrimSpace(raw.Status),
		Model:     strings.TrimSpace(raw.Model),
		Content:   raw.Content,
		Error:     strings.TrimSpace(raw.Error),
	}

	if len(raw.ToolCalls) > 0 {
		step.ToolCalls = make([]ToolCallInfo, 0, len(raw.ToolCalls))
		for _, tc := range raw.ToolCalls {
			name := strings.TrimSpace(tc.Name)
			if name == "" {
				continue
			}
			info := ToolCallInfo{
				Name:    name,
				Summary: extractToolSummary(tc.Args),
			}
			if name == "ask_question" {
				info.Questions = extractAskQuestions(tc.Args)
				if info.Summary == "" && len(info.Questions) > 0 {
					info.Summary = truncateRunes(strings.Join(info.Questions, " | "), 256)
				}
			}
			step.ToolCalls = append(step.ToolCalls, info)
		}
	}

	return step, true
}

func extractToolSummary(rawArgs json.RawMessage) string {
	if len(rawArgs) == 0 || string(rawArgs) == "null" {
		return ""
	}
	var obj map[string]interface{}
	if json.Unmarshal(rawArgs, &obj) != nil {
		return ""
	}
	for _, key := range toolSummaryKeys {
		if val, ok := obj[key]; ok {
			if s, ok := val.(string); ok {
				if trimmed := strings.TrimSpace(s); trimmed != "" {
					return truncateRunes(trimmed, 256)
				}
			}
		}
	}
	return ""
}

func extractAskQuestions(rawArgs json.RawMessage) []string {
	if len(rawArgs) == 0 || string(rawArgs) == "null" {
		return nil
	}
	var parsed struct {
		Questions []struct {
			Question string `json:"question"`
		} `json:"questions"`
	}
	if json.Unmarshal(rawArgs, &parsed) != nil {
		return nil
	}
	var out []string
	for _, q := range parsed.Questions {
		if qs := strings.TrimSpace(q.Question); qs != "" {
			out = append(out, qs)
		}
	}
	return out
}

func truncateRunes(s string, max int) string {
	trimmed := strings.TrimSpace(s)
	if max <= 0 {
		return trimmed
	}
	r := []rune(trimmed)
	if len(r) <= max {
		return trimmed
	}
	return string(r[:max])
}
