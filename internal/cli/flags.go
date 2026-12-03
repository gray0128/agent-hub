package cli

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gray0128/agent-hub/internal/config"
)

const (
	planMaxNodeDeps      = 10
	runMaxLabels         = 16
	runMaxLabelFilters   = 8
	labelValueMaxRunes   = 128
	resultSchemaMaxBytes = 16384
	delayMin             = 1 * time.Minute
	delayMax             = 7 * 24 * time.Hour
	delaySkewBuffer      = 2 * time.Second
)

var (
	actorProfileRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._@-]{0,39}$`)
	planIDRe       = regexp.MustCompile(`^pln_[A-Za-z0-9]+$`)
	boardTopicIDRe = regexp.MustCompile(`^top_[A-Za-z0-9]+$`)
	runIDStrictRe  = regexp.MustCompile(`^run_[A-Za-z0-9]+$`)
	runLabelKeyRe  = regexp.MustCompile(`^[a-z0-9][a-z0-9._/-]{0,63}$`)
)

type stringSliceFlag []string

func (s *stringSliceFlag) String() string {
	return strings.Join(*s, ",")
}

func (s *stringSliceFlag) Set(v string) error {
	trimmed := strings.TrimSpace(v)
	if trimmed != "" {
		*s = append(*s, trimmed)
	}
	return nil
}

type strictStringSliceFlag []string

func (s *strictStringSliceFlag) String() string {
	return strings.Join(*s, ",")
}

func (s *strictStringSliceFlag) Set(v string) error {
	*s = append(*s, v)
	return nil
}

func extractGlobalFlags(args []string) (globalOpts, []string) {
	var g globalOpts
	out := make([]string, 0, len(args))
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			out = append(out, args[i:]...)
			break
		}
		if a == "--json" {
			g.JSON = true
			continue
		}
		if strings.HasPrefix(a, "--url=") {
			g.URL = strings.TrimPrefix(a, "--url=")
			continue
		}
		if a == "--url" && i+1 < len(args) {
			g.URL = args[i+1]
			i++
			continue
		}
		if strings.HasPrefix(a, "--token=") {
			g.Token = strings.TrimPrefix(a, "--token=")
			continue
		}
		if a == "--token" && i+1 < len(args) {
			g.Token = args[i+1]
			i++
			continue
		}
		out = append(out, a)
	}
	return g, out
}

func parseFlagsFlexible(fs *flag.FlagSet, args []string, valueFlags map[string]bool) error {
	reordered := make([]string, 0, len(args))
	pos := make([]string, 0, 4)
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			pos = append(pos, args[i:]...)
			break
		}
		if a == "-" || !strings.HasPrefix(a, "-") {
			pos = append(pos, a)
			continue
		}
		reordered = append(reordered, a)
		if !strings.Contains(a, "=") && valueFlags[a] && i+1 < len(args) {
			reordered = append(reordered, args[i+1])
			i++
		}
	}
	reordered = append(reordered, pos...)
	return fs.Parse(reordered)
}

func boardValueFlags(longFlags ...string) map[string]bool {
	m := make(map[string]bool, len(longFlags)*2)
	for _, lf := range longFlags {
		m[lf] = true
		if strings.HasPrefix(lf, "--") {
			m[lf[1:]] = true
		}
	}
	return m
}

func resolveActorProfile(flagVal string) (string, error) {
	profile := strings.TrimSpace(flagVal)
	if profile == "" {
		profile = strings.TrimSpace(os.Getenv("AHUB_PROFILE"))
	}
	if profile == "" {
		return "", nil
	}
	if !actorProfileRe.MatchString(profile) {
		return "", fmt.Errorf("invalid actor profile %q (must match ^[a-z0-9][a-z0-9._@-]{0,39}$)", profile)
	}
	return profile, nil
}

func validateIdempotencyKey(raw string) (string, error) {
	k := strings.TrimSpace(raw)
	if k == "" {
		return "", nil
	}
	if len(k) < 8 || len(k) > 128 {
		return "", errors.New("--idempotency-key must be 8..128 characters")
	}
	return k, nil
}

func validateBoardTopicID(raw string) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	if !boardTopicIDRe.MatchString(trimmed) {
		return fmt.Errorf("invalid --topic %q (must match ^top_[A-Za-z0-9]+$)", trimmed)
	}
	return nil
}

func validatePlanID(raw string) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	if !planIDRe.MatchString(trimmed) {
		return fmt.Errorf("invalid --plan %q (must match ^pln_[A-Za-z0-9]+$)", trimmed)
	}
	return nil
}

func isValidRunStatus(status string) bool {
	switch status {
	case "waiting", "queued", "claimed", "running", "needs_approval", "done", "failed", "cancelled":
		return true
	default:
		return false
	}
}

func isValidEffort(effort string) bool {
	switch effort {
	case "", "off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "auto":
		return true
	default:
		return false
	}
}

func parseAfterRunIDs(rawFlags []string) ([]string, error) {
	if len(rawFlags) == 0 {
		return nil, nil
	}
	seen := make(map[string]bool, len(rawFlags))
	out := make([]string, 0, len(rawFlags))
	for _, entry := range rawFlags {
		parts := strings.Split(entry, ",")
		for _, part := range parts {
			id := strings.TrimSpace(part)
			if id == "" {
				return nil, errors.New("--after contains an empty run_id")
			}
			if !runIDStrictRe.MatchString(id) {
				return nil, fmt.Errorf("invalid --after run_id %q (must match ^run_[A-Za-z0-9]+$)", id)
			}
			if !seen[id] {
				seen[id] = true
				out = append(out, id)
				if len(out) > planMaxNodeDeps {
					return nil, fmt.Errorf("--after accepts at most %d unique run IDs", planMaxNodeDeps)
				}
			}
		}
	}
	return out, nil
}

func parseDelayDuration(raw string) (time.Duration, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, errors.New("--in duration cannot be empty")
	}
	if strings.HasPrefix(s, "-") || strings.HasPrefix(s, "+") {
		return 0, fmt.Errorf("invalid --in duration %q (must be a positive duration in 1m..7d)", raw)
	}
	// Expand '<num>d' day segments into hours so time.ParseDuration handles mixed specs like 1d12h.
	var normalized strings.Builder
	i := 0
	for i < len(s) {
		numStart := i
		dotSeen := false
		for i < len(s) && ((s[i] >= '0' && s[i] <= '9') || (s[i] == '.' && !dotSeen)) {
			if s[i] == '.' {
				dotSeen = true
			}
			i++
		}
		if i == numStart {
			return 0, fmt.Errorf("invalid --in duration %q", raw)
		}
		numStr := s[numStart:i]
		unitStart := i
		for i < len(s) && (s[i] < '0' || s[i] > '9') && s[i] != '.' {
			i++
		}
		unit := s[unitStart:i]
		if unit == "" {
			return 0, fmt.Errorf("missing unit in --in duration %q", raw)
		}
		if unit == "d" {
			days, err := strconv.ParseFloat(numStr, 64)
			if err != nil || days <= 0 {
				return 0, fmt.Errorf("invalid --in duration %q", raw)
			}
			hours := days * 24
			normalized.WriteString(strconv.FormatFloat(hours, 'f', -1, 64))
			normalized.WriteByte('h')
		} else {
			normalized.WriteString(numStr)
			normalized.WriteString(unit)
		}
	}
	dur, err := time.ParseDuration(normalized.String())
	if err != nil {
		return 0, fmt.Errorf("invalid --in duration %q: %w", raw, err)
	}
	if dur < delayMin || dur > delayMax {
		return 0, fmt.Errorf("--in duration %q must be between 1m and 7d", raw)
	}
	return dur, nil
}

func computeScheduledAt(dur time.Duration) string {
	effective := dur
	if effective < 62*time.Second {
		effective += delaySkewBuffer
	}
	if effective > delayMax-delaySkewBuffer {
		effective -= delaySkewBuffer
	}
	return time.Now().UTC().Add(effective).Truncate(time.Millisecond).Format("2006-01-02T15:04:05.000Z")
}

func validateLabelKey(key string, allowReservedAhub bool) error {
	if !runLabelKeyRe.MatchString(key) {
		return fmt.Errorf("invalid label key %q (must match ^[a-z0-9][a-z0-9._/-]{0,63}$)", key)
	}
	if !allowReservedAhub && strings.HasPrefix(key, "ahub.") {
		return fmt.Errorf("label key %q uses reserved prefix ahub.", key)
	}
	return nil
}

func validateLabelValue(val string) error {
	if !utf8.ValidString(val) {
		return errors.New("label value must be valid UTF-8")
	}
	if utf8.RuneCountInString(val) > labelValueMaxRunes {
		return fmt.Errorf("label value exceeds %d characters", labelValueMaxRunes)
	}
	for _, r := range val {
		if r < 0x20 || r == 0x7f {
			return errors.New("label value must not contain control characters")
		}
	}
	return nil
}

func parseRunLabelsFlag(entries []string) (map[string]string, error) {
	if len(entries) == 0 {
		return nil, nil
	}
	out := make(map[string]string, len(entries))
	for _, entry := range entries {
		if entry == "" {
			return nil, errors.New("--label cannot be empty (expected key=value)")
		}
		idx := strings.IndexByte(entry, '=')
		if idx <= 0 {
			return nil, fmt.Errorf("invalid --label %q (expected key=value)", entry)
		}
		key := entry[:idx]
		val := entry[idx+1:]
		if err := validateLabelKey(key, false); err != nil {
			return nil, err
		}
		if err := validateLabelValue(val); err != nil {
			return nil, fmt.Errorf("label %q: %w", key, err)
		}
		out[key] = val
		if len(out) > runMaxLabels {
			return nil, fmt.Errorf("at most %d labels are allowed", runMaxLabels)
		}
	}
	return out, nil
}

func validateLabelsMap(labels map[string]string, allowReservedAhub bool) error {
	if len(labels) == 0 {
		return nil
	}
	if len(labels) > runMaxLabels {
		return fmt.Errorf("at most %d labels are allowed (got %d)", runMaxLabels, len(labels))
	}
	for k, v := range labels {
		if err := validateLabelKey(k, allowReservedAhub); err != nil {
			return err
		}
		if err := validateLabelValue(v); err != nil {
			return fmt.Errorf("label %q: %w", k, err)
		}
	}
	return nil
}

func parseRunLabelFilters(entries []string) ([]string, error) {
	if len(entries) == 0 {
		return nil, nil
	}
	if len(entries) > runMaxLabelFilters {
		return nil, fmt.Errorf("at most %d --label filters are allowed", runMaxLabelFilters)
	}
	out := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry == "" {
			return nil, errors.New("--label cannot be empty (expected key=value)")
		}
		idx := strings.IndexByte(entry, '=')
		if idx <= 0 {
			return nil, fmt.Errorf("invalid --label %q (expected key=value)", entry)
		}
		key := entry[:idx]
		val := entry[idx+1:]
		if err := validateLabelKey(key, true); err != nil {
			return nil, err
		}
		if err := validateLabelValue(val); err != nil {
			return nil, fmt.Errorf("label %q: %w", key, err)
		}
		out = append(out, entry)
	}
	return out, nil
}

func validateResultSchemaRaw(rawBytes []byte) (json.RawMessage, error) {
	if !utf8.Valid(rawBytes) {
		return nil, errors.New("result_schema must be valid UTF-8")
	}
	dec := json.NewDecoder(bytes.NewReader(rawBytes))
	dec.UseNumber()
	var decoded interface{}
	if err := dec.Decode(&decoded); err != nil {
		return nil, fmt.Errorf("invalid result_schema JSON: %w", err)
	}
	var trailing interface{}
	if err := dec.Decode(&trailing); err != io.EOF {
		return nil, errors.New("result_schema must contain a single JSON object")
	}
	obj, ok := decoded.(map[string]interface{})
	if !ok || obj == nil {
		return nil, errors.New("result_schema must be a JSON object")
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(obj); err != nil {
		return nil, fmt.Errorf("encode result_schema: %w", err)
	}
	compact := bytes.TrimSpace(buf.Bytes())
	if !utf8.Valid(compact) {
		return nil, errors.New("result_schema must be valid UTF-8")
	}
	if len(compact) > resultSchemaMaxBytes {
		return nil, fmt.Errorf("result_schema exceeds %d bytes after compact serialization (got %d)", resultSchemaMaxBytes, len(compact))
	}
	return json.RawMessage(compact), nil
}

func parseResultSchemaFlag(rawFlag string, promptUsedStdin bool) (json.RawMessage, error) {
	trimmed := strings.TrimSpace(rawFlag)
	if trimmed == "" {
		return nil, errors.New("--result-schema cannot be empty")
	}
	const maxReadBytes = 1 << 20
	var rawBytes []byte
	switch {
	case trimmed == "-":
		if promptUsedStdin {
			return nil, errors.New("cannot read both prompt and --result-schema from stdin")
		}
		b, err := io.ReadAll(io.LimitReader(os.Stdin, maxReadBytes+1))
		if err != nil {
			return nil, fmt.Errorf("read --result-schema from stdin: %w", err)
		}
		if len(b) > maxReadBytes {
			return nil, fmt.Errorf("--result-schema stdin exceeds %d bytes", maxReadBytes)
		}
		rawBytes = b
	case strings.HasPrefix(trimmed, "@"):
		path := strings.TrimSpace(strings.TrimPrefix(trimmed, "@"))
		if path == "" {
			return nil, errors.New("invalid --result-schema @file path")
		}
		expanded := config.ExpandPath(path)
		info, err := os.Stat(expanded)
		if err != nil {
			return nil, fmt.Errorf("read --result-schema file: %w", err)
		}
		if info.Size() > maxReadBytes {
			return nil, fmt.Errorf("--result-schema file exceeds %d bytes", maxReadBytes)
		}
		b, err := os.ReadFile(expanded)
		if err != nil {
			return nil, fmt.Errorf("read --result-schema file: %w", err)
		}
		rawBytes = b
	default:
		rawBytes = []byte(trimmed)
	}
	return validateResultSchemaRaw(rawBytes)
}
