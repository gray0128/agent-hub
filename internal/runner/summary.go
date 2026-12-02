package runner

import (
	"encoding/json"
	"regexp"
	"strings"
	"unicode/utf8"
)

var (
	summaryLocalFileLinkRe = regexp.MustCompile(`\[([^\]]+)\]\(file:///[^)]+\)`)
	summaryHRRe            = regexp.MustCompile(`^\s*([-*_]\s*){3,}$`)
	summaryFenceRe         = regexp.MustCompile("^\\s*(`{3,}|~{3,})")
	summaryHeadingRe       = regexp.MustCompile(`^#{1,6}\s+(.*)$`)
	summaryListPrefixRe    = regexp.MustCompile(`^(?:[-*+]|\d+[.)])\s+`)
	summaryTableSepCellRe  = regexp.MustCompile(`^:?-{3,}:?$`)
)

func stripSummaryLocalLinks(s string) string {
	return summaryLocalFileLinkRe.ReplaceAllString(s, "$1")
}

func splitSummaryTableRow(line string) ([]string, bool) {
	trimmed := strings.TrimSpace(line)
	if !strings.Contains(trimmed, "|") {
		return nil, false
	}
	body := strings.TrimPrefix(trimmed, "|")
	if strings.HasSuffix(body, "|") && !strings.HasSuffix(body, `\|`) {
		body = strings.TrimSuffix(body, "|")
	}
	var cells []string
	var cur strings.Builder
	for i := 0; i < len(body); i++ {
		if body[i] == '\\' && i+1 < len(body) && body[i+1] == '|' {
			cur.WriteByte('|')
			i++
			continue
		}
		if body[i] == '|' {
			cells = append(cells, strings.TrimSpace(cur.String()))
			cur.Reset()
			continue
		}
		cur.WriteByte(body[i])
	}
	cells = append(cells, strings.TrimSpace(cur.String()))
	if len(cells) < 2 {
		return nil, false
	}
	return cells, true
}

func isSummaryTableSeparator(line string) bool {
	cells, ok := splitSummaryTableRow(line)
	if !ok {
		return false
	}
	for _, c := range cells {
		if !summaryTableSepCellRe.MatchString(c) {
			return false
		}
	}
	return true
}

func buildSummary(outputMD, fallback string) string {
	normalized := strings.ReplaceAll(strings.ReplaceAll(outputMD, "\r\n", "\n"), "\r", "\n")
	trimmed := strings.TrimSpace(normalized)
	if trimmed == "" {
		return truncateStr(fallback, 280)
	}
	lines := strings.Split(trimmed, "\n")
	var prose []string
	var headingFallback string
	var firstFallback string
	var fenceChar byte
	fenceLen := 0

	for _, rawLine := range lines {
		if m := summaryFenceRe.FindStringSubmatch(rawLine); len(m) > 1 {
			marker := m[1]
			if fenceLen == 0 {
				fenceChar = marker[0]
				fenceLen = len(marker)
				if len(prose) > 0 {
					break
				}
				continue
			}
			if marker[0] == fenceChar && len(marker) >= fenceLen && strings.TrimSpace(rawLine) == marker {
				fenceChar = 0
				fenceLen = 0
				continue
			}
		}

		line := strings.TrimSpace(rawLine)
		if line == "" {
			if len(prose) > 0 {
				break
			}
			continue
		}
		if fenceLen > 0 {
			if firstFallback == "" {
				firstFallback = line
			}
			continue
		}
		if summaryHRRe.MatchString(line) || isSummaryTableSeparator(line) {
			if len(prose) > 0 {
				break
			}
			continue
		}
		if hm := summaryHeadingRe.FindStringSubmatch(line); len(hm) > 1 {
			if len(prose) > 0 {
				break
			}
			cleanHeading := strings.TrimSpace(stripSummaryLocalLinks(hm[1]))
			if headingFallback == "" && cleanHeading != "" {
				headingFallback = cleanHeading
			}
			continue
		}
		if cells, ok := splitSummaryTableRow(line); ok {
			if len(prose) > 0 {
				break
			}
			var nonEmpty []string
			for _, c := range cells {
				if c != "" {
					nonEmpty = append(nonEmpty, c)
				}
			}
			joined := strings.TrimSpace(stripSummaryLocalLinks(strings.Join(nonEmpty, " · ")))
			if firstFallback == "" && joined != "" {
				firstFallback = joined
			}
			continue
		}

		cleaned := line
		for strings.HasPrefix(cleaned, ">") {
			cleaned = strings.TrimSpace(strings.TrimPrefix(cleaned, ">"))
		}
		cleaned = strings.TrimSpace(summaryListPrefixRe.ReplaceAllString(cleaned, ""))
		cleaned = strings.TrimSpace(stripSummaryLocalLinks(cleaned))
		if cleaned == "" {
			continue
		}
		if firstFallback == "" {
			firstFallback = cleaned
		}
		prose = append(prose, cleaned)
		if utf8.RuneCountInString(strings.Join(prose, " ")) >= 280 {
			break
		}
	}

	if len(prose) > 0 {
		return truncateStr(strings.Join(prose, " "), 280)
	}
	if headingFallback != "" {
		return truncateStr(headingFallback, 280)
	}
	if firstFallback != "" {
		return truncateStr(firstFallback, 280)
	}
	return truncateStr(fallback, 280)
}

func truncateStr(s string, maxChars int) string {
	r := []rune(s)
	if len(r) <= maxChars {
		return s
	}
	return string(r[:maxChars]) + "..."
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

func buildCompactToolUsePayload(toolName, toolCallID string, args map[string]interface{}) map[string]interface{} {
	tool := strings.TrimSpace(toolName)
	if tool == "" {
		tool = "tool"
	}
	payload := map[string]interface{}{
		"tool": tool,
	}
	if id := strings.TrimSpace(toolCallID); id != "" {
		payload["tool_call_id"] = id
	}
	if len(args) > 0 {
		if cmd, ok := stringField(args, "command", "cmd"); ok {
			payload["command"] = truncateStr(cmd, 512)
		} else if p, ok := stringField(args, "path", "file_path", "filePath", "TargetFile", "Path"); ok {
			payload["path"] = truncateStr(p, 512)
		} else if f, ok := stringField(args, "file"); ok {
			payload["file"] = truncateStr(f, 512)
		} else if s, ok := stringField(args, "query", "url", "pattern", "prompt", "description", "toolSummary"); ok {
			payload["summary"] = truncateStr(s, 512)
		} else if b, err := json.Marshal(args); err == nil {
			raw := strings.TrimSpace(string(b))
			if raw != "" && raw != "{}" {
				payload["summary"] = truncateStr(raw, 256)
			}
		}
	}
	return payload
}

func compactUsageMap(raw interface{}) map[string]interface{} {
	m, ok := raw.(map[string]interface{})
	if !ok {
		return nil
	}
	out := map[string]interface{}{}
	for k, v := range m {
		switch n := v.(type) {
		case float64, int, int64:
			out[k] = n
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func extractErrorMessage(raw interface{}) string {
	switch v := raw.(type) {
	case string:
		return strings.TrimSpace(v)
	case map[string]interface{}:
		if msg, ok := stringField(v, "message", "error", "detail"); ok {
			return msg
		}
	}
	return ""
}

func stringField(obj map[string]interface{}, keys ...string) (string, bool) {
	for _, k := range keys {
		if raw, exists := obj[k]; exists {
			if s, ok := raw.(string); ok && strings.TrimSpace(s) != "" {
				return s, true
			}
		}
	}
	return "", false
}

func intField(obj map[string]interface{}, keys ...string) (int, bool) {
	for _, k := range keys {
		raw, exists := obj[k]
		if !exists {
			continue
		}
		switch v := raw.(type) {
		case float64:
			return int(v), true
		case int:
			return v, true
		case int64:
			return int(v), true
		}
	}
	return 0, false
}
