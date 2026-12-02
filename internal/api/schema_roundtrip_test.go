package api

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func loadSchemaDoc(t *testing.T, filename string) map[string]interface{} {
	t.Helper()
	p := filepath.Join("..", "..", "docs", "schemas", filename)
	raw, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("read schema %s: %v", p, err)
	}
	var doc map[string]interface{}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse schema %s: %v", p, err)
	}
	return doc
}

func schemaDef(t *testing.T, doc map[string]interface{}, name string) map[string]interface{} {
	t.Helper()
	defs, _ := doc["$defs"].(map[string]interface{})
	def, ok := defs[name].(map[string]interface{})
	if !ok {
		t.Fatalf("schema missing $defs.%s", name)
	}
	return def
}

func resolveRef(doc map[string]interface{}, ref string) (map[string]interface{}, error) {
	if !strings.HasPrefix(ref, "#/") {
		return nil, fmt.Errorf("unsupported $ref %q", ref)
	}
	cur := interface{}(doc)
	for _, seg := range strings.Split(strings.TrimPrefix(ref, "#/"), "/") {
		m, ok := cur.(map[string]interface{})
		if !ok {
			return nil, fmt.Errorf("cannot traverse $ref %q at %q", ref, seg)
		}
		cur, ok = m[seg]
		if !ok {
			return nil, fmt.Errorf("$ref %q not found at %q", ref, seg)
		}
	}
	out, ok := cur.(map[string]interface{})
	if !ok {
		return nil, fmt.Errorf("$ref %q did not resolve to schema object", ref)
	}
	return out, nil
}

var ecmaUnicodeEscapeRe = regexp.MustCompile(`\\u([0-9a-fA-F]{4})`)

func compileSchemaPattern(pat string) (*regexp.Regexp, error) {
	translated := ecmaUnicodeEscapeRe.ReplaceAllString(pat, `\x{$1}`)
	return regexp.Compile(translated)
}

func validateValueAgainstSchema(doc, schema map[string]interface{}, val interface{}, loc string) []string {
	if ref, ok := schema["$ref"].(string); ok {
		target, err := resolveRef(doc, ref)
		if err != nil {
			return []string{fmt.Sprintf("%s: %v", loc, err)}
		}
		return validateValueAgainstSchema(doc, target, val, loc)
	}

	var errs []string

	if rawAllOf, ok := schema["allOf"].([]interface{}); ok {
		for i, item := range rawAllOf {
			sub, _ := item.(map[string]interface{})
			errs = append(errs, validateValueAgainstSchema(doc, sub, val, fmt.Sprintf("%s.allOf[%d]", loc, i))...)
		}
	}

	if rawIf, ok := schema["if"].(map[string]interface{}); ok {
		if len(validateValueAgainstSchema(doc, rawIf, val, loc+".if")) == 0 {
			if rawThen, ok := schema["then"].(map[string]interface{}); ok {
				errs = append(errs, validateValueAgainstSchema(doc, rawThen, val, loc+".then")...)
			}
		} else if rawElse, ok := schema["else"].(map[string]interface{}); ok {
			errs = append(errs, validateValueAgainstSchema(doc, rawElse, val, loc+".else")...)
		}
	}

	if rawNot, ok := schema["not"].(map[string]interface{}); ok {
		if len(validateValueAgainstSchema(doc, rawNot, val, loc+".not")) == 0 {
			errs = append(errs, fmt.Sprintf("%s: matched forbidden 'not' schema", loc))
		}
	}

	if rawOneOf, ok := schema["oneOf"].([]interface{}); ok {
		matched := 0
		for _, item := range rawOneOf {
			sub, _ := item.(map[string]interface{})
			if len(validateValueAgainstSchema(doc, sub, val, loc)) == 0 {
				matched++
			}
		}
		if matched != 1 {
			errs = append(errs, fmt.Sprintf("%s: expected exactly 1 oneOf match, got %d", loc, matched))
		}
	}

	if rawAnyOf, ok := schema["anyOf"].([]interface{}); ok {
		matched := 0
		for _, item := range rawAnyOf {
			sub, _ := item.(map[string]interface{})
			if len(validateValueAgainstSchema(doc, sub, val, loc)) == 0 {
				matched++
			}
		}
		if matched == 0 {
			errs = append(errs, fmt.Sprintf("%s: matched 0 anyOf branches", loc))
		}
	}

	if wantConst, ok := schema["const"]; ok {
		if !reflect.DeepEqual(val, wantConst) {
			errs = append(errs, fmt.Sprintf("%s: const mismatch: got %#v want %#v", loc, val, wantConst))
		}
	}

	if rawEnum, ok := schema["enum"].([]interface{}); ok {
		found := false
		for _, candidate := range rawEnum {
			if reflect.DeepEqual(val, candidate) {
				found = true
				break
			}
		}
		if !found {
			errs = append(errs, fmt.Sprintf("%s: value %#v not in enum %v", loc, val, rawEnum))
		}
	}

	if rawType, ok := schema["type"]; ok {
		var allowed []string
		switch tt := rawType.(type) {
		case string:
			allowed = []string{tt}
		case []interface{}:
			for _, item := range tt {
				if s, ok := item.(string); ok {
					allowed = append(allowed, s)
				}
			}
		}
		if !matchesAnyJSONType(val, allowed) {
			errs = append(errs, fmt.Sprintf("%s: type mismatch: got %T (%#v), want %v", loc, val, val, allowed))
			return errs
		}
	}

	switch v := val.(type) {
	case string:
		runeLen := utf8.RuneCountInString(v)
		if minL, ok := schema["minLength"].(float64); ok && runeLen < int(minL) {
			errs = append(errs, fmt.Sprintf("%s: string len %d < minLength %d", loc, runeLen, int(minL)))
		}
		if maxL, ok := schema["maxLength"].(float64); ok && runeLen > int(maxL) {
			errs = append(errs, fmt.Sprintf("%s: string len %d > maxLength %d", loc, runeLen, int(maxL)))
		}
		if pat, ok := schema["pattern"].(string); ok {
			re, err := compileSchemaPattern(pat)
			if err != nil {
				errs = append(errs, fmt.Sprintf("%s: invalid regex %q: %v", loc, pat, err))
			} else if !re.MatchString(v) {
				errs = append(errs, fmt.Sprintf("%s: value %q does not match pattern %q", loc, v, pat))
			}
		}
		if format, ok := schema["format"].(string); ok && format == "date-time" {
			if _, err := time.Parse(time.RFC3339Nano, v); err != nil {
				errs = append(errs, fmt.Sprintf("%s: invalid RFC3339 date-time %q: %v", loc, v, err))
			}
		}

	case float64:
		if minV, ok := schema["minimum"].(float64); ok && v < minV {
			errs = append(errs, fmt.Sprintf("%s: number %v < minimum %v", loc, v, minV))
		}
		if maxV, ok := schema["maximum"].(float64); ok && v > maxV {
			errs = append(errs, fmt.Sprintf("%s: number %v > maximum %v", loc, v, maxV))
		}

	case []interface{}:
		if minItems, ok := schema["minItems"].(float64); ok && len(v) < int(minItems) {
			errs = append(errs, fmt.Sprintf("%s: array len %d < minItems %d", loc, len(v), int(minItems)))
		}
		if maxItems, ok := schema["maxItems"].(float64); ok && len(v) > int(maxItems) {
			errs = append(errs, fmt.Sprintf("%s: array len %d > maxItems %d", loc, len(v), int(maxItems)))
		}
		if uniq, ok := schema["uniqueItems"].(bool); ok && uniq {
			seen := make(map[string]struct{}, len(v))
			for i, item := range v {
				b, _ := json.Marshal(item)
				key := string(b)
				if _, dup := seen[key]; dup {
					errs = append(errs, fmt.Sprintf("%s[%d]: duplicate item %s", loc, i, key))
				}
				seen[key] = struct{}{}
			}
		}
		if itemSchema, ok := schema["items"].(map[string]interface{}); ok {
			for i, item := range v {
				errs = append(errs, validateValueAgainstSchema(doc, itemSchema, item, fmt.Sprintf("%s[%d]", loc, i))...)
			}
		}

	case map[string]interface{}:
		if minProps, ok := schema["minProperties"].(float64); ok && len(v) < int(minProps) {
			errs = append(errs, fmt.Sprintf("%s: object props %d < minProperties %d", loc, len(v), int(minProps)))
		}
		if maxProps, ok := schema["maxProperties"].(float64); ok && len(v) > int(maxProps) {
			errs = append(errs, fmt.Sprintf("%s: object props %d > maxProperties %d", loc, len(v), int(maxProps)))
		}
		if reqRaw, ok := schema["required"].([]interface{}); ok {
			for _, rk := range reqRaw {
				key, _ := rk.(string)
				if _, exists := v[key]; !exists {
					errs = append(errs, fmt.Sprintf("%s: missing required property %q", loc, key))
				}
			}
		}
		props, _ := schema["properties"].(map[string]interface{})
		addProps := schema["additionalProperties"]
		propNamesSchema, hasPropNames := schema["propertyNames"].(map[string]interface{})
		for k, propVal := range v {
			if hasPropNames {
				errs = append(errs, validateValueAgainstSchema(doc, propNamesSchema, k, fmt.Sprintf("%s.<key %q>", loc, k))...)
			}
			if propSchema, defined := props[k].(map[string]interface{}); defined {
				errs = append(errs, validateValueAgainstSchema(doc, propSchema, propVal, loc+"."+k)...)
				continue
			}
			switch ap := addProps.(type) {
			case bool:
				if !ap {
					errs = append(errs, fmt.Sprintf("%s: unexpected additional property %q", loc, k))
				}
			case map[string]interface{}:
				errs = append(errs, validateValueAgainstSchema(doc, ap, propVal, loc+"."+k)...)
			}
		}
	}

	return errs
}

func matchesAnyJSONType(val interface{}, allowed []string) bool {
	for _, want := range allowed {
		switch want {
		case "null":
			if val == nil {
				return true
			}
		case "boolean":
			if _, ok := val.(bool); ok {
				return true
			}
		case "string":
			if _, ok := val.(string); ok {
				return true
			}
		case "number":
			if _, ok := val.(float64); ok {
				return true
			}
		case "integer":
			if f, ok := val.(float64); ok && math.Trunc(f) == f {
				return true
			}
		case "array":
			if _, ok := val.([]interface{}); ok {
				return true
			}
		case "object":
			if _, ok := val.(map[string]interface{}); ok {
				return true
			}
		}
	}
	return false
}

func assertValidAgainstSchema(t *testing.T, doc, schema map[string]interface{}, rawJSON []byte, label string) map[string]interface{} {
	t.Helper()
	var decoded interface{}
	if err := json.Unmarshal(rawJSON, &decoded); err != nil {
		t.Fatalf("%s: unmarshal JSON failed: %v\nraw=%s", label, err, string(rawJSON))
	}
	if errs := validateValueAgainstSchema(doc, schema, decoded, label); len(errs) > 0 {
		t.Fatalf("%s: schema validation failed:\n  %s\njson=%s", label, strings.Join(errs, "\n  "), string(rawJSON))
	}
	obj, _ := decoded.(map[string]interface{})
	return obj
}

func assertInvalidAgainstSchema(t *testing.T, doc, schema map[string]interface{}, rawJSON []byte, label string) {
	t.Helper()
	var decoded interface{}
	if err := json.Unmarshal(rawJSON, &decoded); err != nil {
		t.Fatalf("%s: unmarshal JSON failed: %v", label, err)
	}
	if errs := validateValueAgainstSchema(doc, schema, decoded, label); len(errs) == 0 {
		t.Fatalf("%s: expected schema validation to fail, but it passed:\njson=%s", label, string(rawJSON))
	}
}

type structTagInfo struct {
	name      string
	omitempty bool
}

func inspectStructJSONTags(t *testing.T, typ reflect.Type) map[string]structTagInfo {
	t.Helper()
	if typ.Kind() == reflect.Ptr {
		typ = typ.Elem()
	}
	if typ.Kind() != reflect.Struct {
		t.Fatalf("expected struct type, got %s", typ)
	}
	out := make(map[string]structTagInfo, typ.NumField())
	for i := 0; i < typ.NumField(); i++ {
		f := typ.Field(i)
		if !f.IsExported() {
			continue
		}
		tag := f.Tag.Get("json")
		if tag == "" || tag == "-" {
			continue
		}
		parts := strings.Split(tag, ",")
		name := parts[0]
		omit := false
		for _, opt := range parts[1:] {
			if opt == "omitempty" {
				omit = true
			}
		}
		out[name] = structTagInfo{name: name, omitempty: omit}
	}
	return out
}

func assertStructTagsMatchSchema(
	t *testing.T,
	label string,
	typ reflect.Type,
	schema map[string]interface{},
	allowedGoOnly map[string]bool,
) {
	t.Helper()
	goTags := inspectStructJSONTags(t, typ)
	props, _ := schema["properties"].(map[string]interface{})
	if len(props) == 0 {
		t.Fatalf("%s: schema has no properties", label)
	}

	for schemaProp := range props {
		if _, ok := goTags[schemaProp]; !ok {
			t.Errorf("%s: schema property %q is missing from Go struct %s", label, schemaProp, typ.Name())
		}
	}
	for goProp, info := range goTags {
		if _, ok := props[goProp]; !ok {
			if allowedGoOnly[goProp] {
				if !info.omitempty {
					t.Errorf("%s: Go-only field %q on %s must carry omitempty so public envelopes remain schema-valid", label, goProp, typ.Name())
				}
				continue
			}
			t.Errorf("%s: Go struct %s has extra JSON tag %q not present in schema", label, typ.Name(), goProp)
		}
	}

	if reqRaw, ok := schema["required"].([]interface{}); ok {
		for _, rk := range reqRaw {
			key, _ := rk.(string)
			if _, ok := goTags[key]; !ok {
				t.Errorf("%s: required schema key %q missing from Go struct %s", label, key, typ.Name())
			}
		}
	}
}

func assertRoundTrip[T any](t *testing.T, label string, in T) []byte {
	t.Helper()
	raw1, err := json.Marshal(in)
	if err != nil {
		t.Fatalf("%s: marshal 1 failed: %v", label, err)
	}
	var out T
	if err := json.Unmarshal(raw1, &out); err != nil {
		t.Fatalf("%s: unmarshal failed: %v\nraw=%s", label, err, string(raw1))
	}
	raw2, err := json.Marshal(out)
	if err != nil {
		t.Fatalf("%s: marshal 2 failed: %v", label, err)
	}
	var norm1, norm2 interface{}
	if err := json.Unmarshal(raw1, &norm1); err != nil {
		t.Fatalf("%s: canonical decode 1: %v", label, err)
	}
	if err := json.Unmarshal(raw2, &norm2); err != nil {
		t.Fatalf("%s: canonical decode 2: %v", label, err)
	}
	if !reflect.DeepEqual(norm1, norm2) {
		t.Fatalf("%s: JSON round-trip drift:\n  want=%s\n  got =%s", label, string(raw1), string(raw2))
	}
	return raw1
}

func strPtr(s string) *string    { return &s }
func boolPtr(b bool) *bool       { return &b }
func intPtr(i int) *int          { return &i }
func floatPtr(f float64) *float64 { return &f }

func TestStructTagsMatchSchemas(t *testing.T) {
	runRecordDoc := loadSchemaDoc(t, "run-record.schema.json")
	runCreateDoc := loadSchemaDoc(t, "run-create.schema.json")
	planCreateDoc := loadSchemaDoc(t, "plan-create.schema.json")
	nativeEventDoc := loadSchemaDoc(t, "native-event.schema.json")
	boardDoc := loadSchemaDoc(t, "board.schema.json")
	wsFramesDoc := loadSchemaDoc(t, "ws-frames.schema.json")

	// RunRecord allows claim-only lease_owner with omitempty so public envelopes stay schema-strict.
	assertStructTagsMatchSchema(t, "RunRecord", reflect.TypeOf(RunRecord{}), runRecordDoc, map[string]bool{"lease_owner": true})
	assertStructTagsMatchSchema(t, "ws-frames#RunRecord", reflect.TypeOf(RunRecord{}), schemaDef(t, wsFramesDoc, "RunRecord"), map[string]bool{"lease_owner": true})
	assertStructTagsMatchSchema(t, "DeliveriesSummary", reflect.TypeOf(DeliveriesSummary{}), schemaDef(t, runRecordDoc, "DeliveriesSummary"), nil)
	assertStructTagsMatchSchema(t, "CreateRunRequest", reflect.TypeOf(CreateRunRequest{}), runCreateDoc, nil)
	assertStructTagsMatchSchema(t, "NotifyConfig", reflect.TypeOf(NotifyConfig{}), runCreateDoc["properties"].(map[string]interface{})["notify"].(map[string]interface{}), nil)
	assertStructTagsMatchSchema(t, "CreatePlanRequest", reflect.TypeOf(CreatePlanRequest{}), planCreateDoc, nil)
	assertStructTagsMatchSchema(t, "PlanNodeSpec", reflect.TypeOf(PlanNodeSpec{}), schemaDef(t, planCreateDoc, "PlanNodeSpec"), nil)
	assertStructTagsMatchSchema(t, "NativeEventRecord", reflect.TypeOf(NativeEventRecord{}), nativeEventDoc, nil)
	assertStructTagsMatchSchema(t, "ws-frames#NativeEventView", reflect.TypeOf(NativeEventRecord{}), schemaDef(t, wsFramesDoc, "NativeEventView"), nil)
	assertStructTagsMatchSchema(t, "ws-frames#NotificationDeliveryRecord", reflect.TypeOf(NotificationDeliveryRecord{}), schemaDef(t, wsFramesDoc, "NotificationDeliveryRecord"), nil)
	assertStructTagsMatchSchema(t, "ws-frames#NodeRecord", reflect.TypeOf(NodeRecord{}), schemaDef(t, wsFramesDoc, "NodeRecord"), nil)

	boardPairs := []struct {
		def string
		typ reflect.Type
	}{
		{"DeliveriesSummary", reflect.TypeOf(DeliveriesSummary{})},
		{"BoardHandoffSnapshot", reflect.TypeOf(BoardHandoffSnapshot{})},
		{"BoardChannelSummary", reflect.TypeOf(BoardChannelSummary{})},
		{"BoardTopic", reflect.TypeOf(BoardTopic{})},
		{"BoardMessage", reflect.TypeOf(BoardMessage{})},
		{"BoardEvent", reflect.TypeOf(BoardEvent{})},
		{"CreateBoardTopicRequest", reflect.TypeOf(CreateBoardTopicRequest{})},
		{"PatchBoardTopicRequest", reflect.TypeOf(PatchBoardTopicRequest{})},
		{"ReorderBoardTopicsRequest", reflect.TypeOf(ReorderBoardTopicsRequest{})},
		{"CreateBoardMessageRequest", reflect.TypeOf(CreateBoardMessageRequest{})},
		{"AnswerBoardQuestionRequest", reflect.TypeOf(AnswerBoardQuestionRequest{})},
		{"BoardChannelsResponse", reflect.TypeOf(BoardChannelsResponse{})},
		{"BoardTopicsResponse", reflect.TypeOf(BoardTopicsResponse{})},
		{"BoardTopicResponse", reflect.TypeOf(BoardTopicResponse{})},
		{"BoardMessagesResponse", reflect.TypeOf(BoardMessagesResponse{})},
		{"BoardMessagePostResponse", reflect.TypeOf(BoardMessagePostResponse{})},
		{"AnswerBoardQuestionResponse", reflect.TypeOf(AnswerBoardQuestionResponse{})},
		{"BoardEventsResponse", reflect.TypeOf(BoardEventsResponse{})},
		{"ErrorEnvelope", reflect.TypeOf(ErrorEnvelope{})},
	}
	for _, pair := range boardPairs {
		assertStructTagsMatchSchema(t, "board#"+pair.def, pair.typ, schemaDef(t, boardDoc, pair.def), nil)
	}
	errObjSchema := schemaDef(t, boardDoc, "ErrorEnvelope")["properties"].(map[string]interface{})["error"].(map[string]interface{})
	assertStructTagsMatchSchema(t, "board#ErrorBody", reflect.TypeOf(ErrorBody{}), errObjSchema, nil)

	// WS node.hello nested capability & workspace types
	oneOf := wsFramesDoc["oneOf"].([]interface{})
	nodeHelloProps := oneOf[0].(map[string]interface{})["properties"].(map[string]interface{})
	agentCapSchema := nodeHelloProps["capabilities"].(map[string]interface{})["properties"].(map[string]interface{})["agents"].(map[string]interface{})["additionalProperties"].(map[string]interface{})
	modelCapSchema := agentCapSchema["properties"].(map[string]interface{})["models"].(map[string]interface{})["items"].(map[string]interface{})
	wsEntrySchema := nodeHelloProps["workspaces"].(map[string]interface{})["items"].(map[string]interface{})
	runEventsItemSchema := oneOf[3].(map[string]interface{})["properties"].(map[string]interface{})["events"].(map[string]interface{})["items"].(map[string]interface{})

	assertStructTagsMatchSchema(t, "AgentCapability", reflect.TypeOf(AgentCapability{}), agentCapSchema, nil)
	assertStructTagsMatchSchema(t, "ModelCapability", reflect.TypeOf(ModelCapability{}), modelCapSchema, nil)
	assertStructTagsMatchSchema(t, "WorkspaceEntry", reflect.TypeOf(WorkspaceEntry{}), wsEntrySchema, nil)
	assertStructTagsMatchSchema(t, "RunEventItem", reflect.TypeOf(RunEventItem{}), runEventsItemSchema, nil)
}

func TestRunRecordGoldenRoundTrip(t *testing.T) {
	schema := loadSchemaDoc(t, "run-record.schema.json")

	minimal := RunRecord{
		ID:         "run_01JABCDEF123456789",
		ThreadID:   "thr_01JABCDEF123456789",
		RootRunID:  "run_01JABCDEF123456789",
		Depth:      0,
		MaxDepth:   1,
		NodeID:     "macmini",
		Workdir:    "/workspace/demo",
		Agent:      "agy",
		Sandbox:    true,
		TimeoutSec: 900,
		Status:     "queued",
		CreatedAt:  "2026-12-01T08:00:00.000Z",
		UpdatedAt:  "2026-12-01T08:00:00.000Z",
	}
	minRaw := assertRoundTrip(t, "RunRecord minimal", minimal)
	minObj := assertValidAgainstSchema(t, schema, schema, minRaw, "RunRecord minimal")
	for _, omitted := range []string{
		"parent_run_id", "model", "effort", "prompt", "plan_id", "plan_key",
		"scheduled_at", "retry_of_run_id", "actor_profile", "board_topic_id",
		"depends_on_run_ids", "blocked_reason", "labels", "result_schema", "result",
		"priority_order", "lease_owner", "resolved_model", "resolved_effort",
		"native_session_id", "remote_control_url", "summary", "output_preview",
		"output_md", "output_bytes", "truncated", "webhook_armed", "error_code",
		"error_message", "notify_status", "deliveries_summary", "lease_expires_at",
		"started_at", "finished_at", "duration_ms",
	} {
		if _, exists := minObj[omitted]; exists {
			t.Errorf("minimal RunRecord must omit %q, got %v", omitted, minObj[omitted])
		}
	}

	full := RunRecord{
		ID:               "run_01JABCDEF123456790",
		ThreadID:         "thr_01JABCDEF123456790",
		RootRunID:        "run_01JABCDEF123456789",
		ParentRunID:      strPtr("run_01JABCDEF123456789"),
		Depth:            1,
		MaxDepth:         1,
		NodeID:           "mbp",
		Workdir:          "/workspace/demo",
		Agent:            "codex",
		Model:            "gpt-5.6-sol",
		Effort:           "high",
		Sandbox:          true,
		TimeoutSec:       1200,
		Prompt:           "Verify Wave 1 contracts",
		Status:           "done",
		PlanID:           strPtr("pln_01JABCDEF123456789"),
		PlanKey:          strPtr("verify"),
		ScheduledAt:      strPtr("2026-12-01T08:05:00.000Z"),
		RetryOfRunID:     strPtr("run_01JABCDEF123456788"),
		ActorProfile:     "codex-orchestrator@mbp",
		BoardTopicID:     strPtr("top_01JABCDEF123456789"),
		DependsOnRunIDs:  []string{"run_01JABCDEF123456789"},
		BlockedReason:    strPtr("DEPENDENCY_PENDING"),
		Labels:           map[string]string{"env": "eval", "ahub.plan_id": "pln_01JABCDEF123456789"},
		ResultSchema:     json.RawMessage(`{"type":"object","required":["ok"],"properties":{"ok":{"type":"boolean"}}}`),
		Result:           json.RawMessage(`{"ok":true}`),
		PriorityOrder:    100.5,
		ResolvedModel:    "gpt-5.6-sol",
		ResolvedEffort:   "high",
		NativeSessionID:  strPtr("sess_01"),
		RemoteControlURL: "https://ahub.bobocai.win/runs/run_01JABCDEF123456790",
		Summary:          "All checks passed.",
		OutputPreview:    "All checks passed.",
		OutputMD:         "All checks passed.",
		OutputBytes:      18,
		Truncated:        boolPtr(false),
		WebhookArmed:     boolPtr(true),
		ErrorCode:        "",
		ErrorMessage:     "",
		NotifyStatus:     "sent",
		DeliveriesSummary: &DeliveriesSummary{
			Total:  2,
			Sent:   2,
			Queued: 0,
			Failed: 0,
		},
		LeaseExpiresAt: strPtr("2026-12-01T08:06:00.000Z"),
		StartedAt:      strPtr("2026-12-01T08:05:01.000Z"),
		FinishedAt:     strPtr("2026-12-01T08:05:10.000Z"),
		DurationMs:     9000,
		CreatedAt:      "2026-12-01T08:00:00.000Z",
		UpdatedAt:      "2026-12-01T08:05:10.000Z",
	}
	fullRaw := assertRoundTrip(t, "RunRecord full", full)
	assertValidAgainstSchema(t, schema, schema, fullRaw, "RunRecord full")

	// Claim-only lease_owner round-trips for daemon usage and is caught by strict public schema.
	claimed := minimal
	claimed.LeaseOwner = "macmini:nonce-12345678"
	claimedRaw := assertRoundTrip(t, "RunRecord claimed", claimed)
	assertInvalidAgainstSchema(t, schema, schema, claimedRaw, "RunRecord with lease_owner rejected by public schema")
}

func TestCreateRunRequestGoldenRoundTrip(t *testing.T) {
	schema := loadSchemaDoc(t, "run-create.schema.json")

	newThread := CreateRunRequest{
		NodeID:  "macmini",
		Workdir: "demo",
		Agent:   "agy",
		Prompt:  "Inspect architecture",
	}
	rawNew := assertRoundTrip(t, "CreateRunRequest new thread", newThread)
	newObj := assertValidAgainstSchema(t, schema, schema, rawNew, "CreateRunRequest new thread")
	for _, omitted := range []string{
		"thread_id", "model", "effort", "sandbox", "timeout_sec", "title",
		"parent_run_id", "idempotency_key", "depends_on", "scheduled_at",
		"board_topic_id", "actor_profile", "labels", "result_schema", "notify",
	} {
		if _, exists := newObj[omitted]; exists {
			t.Errorf("CreateRunRequest new thread must omit %q", omitted)
		}
	}

	followUp := CreateRunRequest{
		ThreadID: "thr_01JABCDEF123456789",
		Prompt:   "Continue with patch",
	}
	rawFollow := assertRoundTrip(t, "CreateRunRequest follow-up", followUp)
	followObj := assertValidAgainstSchema(t, schema, schema, rawFollow, "CreateRunRequest follow-up")
	for _, omitted := range []string{"node_id", "workdir", "agent"} {
		if _, exists := followObj[omitted]; exists {
			t.Errorf("CreateRunRequest follow-up must omit %q", omitted)
		}
	}

	full := CreateRunRequest{
		NodeID:         "mbp",
		Workdir:        "/workspace/demo",
		Agent:          "codex",
		Model:          "gpt-5.6-sol",
		Effort:         "ultra",
		Sandbox:        boolPtr(false),
		TimeoutSec:     1800,
		Prompt:         "Run Wave 1 audit",
		Title:          "Wave 1 audit",
		ParentRunID:    "run_01JABCDEF123456789",
		IdempotencyKey: "run-idem-wave1-0001",
		DependsOn:      []string{"run_01JABCDEF123456789"},
		ScheduledAt:    "2026-12-01T10:00:00.000Z",
		BoardTopicID:   "top_01JABCDEF123456789",
		ActorProfile:   "codex@mbp",
		Labels:         map[string]string{"env": "eval", "team/owner": "core"},
		ResultSchema:   json.RawMessage(`{"type":"object","required":["ok"],"properties":{"ok":{"type":"boolean"}}}`),
		Notify:         &NotifyConfig{Target: "grok", Events: []string{"done", "failed"}},
	}
	rawFull := assertRoundTrip(t, "CreateRunRequest full", full)
	assertValidAgainstSchema(t, schema, schema, rawFull, "CreateRunRequest full")

	// Missing node_id/workdir/agent without thread_id must fail allOf if/then.
	invalidMissingTarget, _ := json.Marshal(CreateRunRequest{Prompt: "Missing target"})
	assertInvalidAgainstSchema(t, schema, schema, invalidMissingTarget, "CreateRunRequest missing target without thread_id")
}

func TestCreatePlanRequestGoldenRoundTrip(t *testing.T) {
	schema := loadSchemaDoc(t, "plan-create.schema.json")

	minimal := CreatePlanRequest{
		Nodes: []PlanNodeSpec{
			{
				Key:     "step-1",
				NodeID:  "macmini",
				Workdir: "demo",
				Agent:   "agy",
				Prompt:  "Check repo",
			},
		},
	}
	minRaw := assertRoundTrip(t, "CreatePlanRequest minimal", minimal)
	minObj := assertValidAgainstSchema(t, schema, schema, minRaw, "CreatePlanRequest minimal")
	for _, omitted := range []string{"idempotency_key", "board_topic_id", "actor_profile", "parent_run_id"} {
		if _, exists := minObj[omitted]; exists {
			t.Errorf("minimal CreatePlanRequest must omit %q", omitted)
		}
	}
	nodeObj := minObj["nodes"].([]interface{})[0].(map[string]interface{})
	for _, omitted := range []string{
		"model", "effort", "sandbox", "timeout_sec", "title", "depends_on",
		"scheduled_at", "in_sec", "priority_order", "labels", "result_schema", "notify",
	} {
		if _, exists := nodeObj[omitted]; exists {
			t.Errorf("minimal PlanNodeSpec must omit %q", omitted)
		}
	}

	full := CreatePlanRequest{
		IdempotencyKey: "plan-idem-wave1-0001",
		BoardTopicID:   "top_01JABCDEF123456789",
		ActorProfile:   "codex-orchestrator@mbp",
		ParentRunID:    "run_01JABCDEF123456780",
		Nodes: []PlanNodeSpec{
			{
				Key:         "build",
				NodeID:      "macmini",
				Workdir:     "demo",
				Agent:       "codex",
				Model:       "gpt-5.6-sol",
				Effort:      "high",
				Sandbox:     boolPtr(true),
				TimeoutSec:  600,
				Prompt:      "Build artifacts",
				Title:       "Build",
				ScheduledAt: "2026-12-01T10:00:00.000Z",
				Labels:      map[string]string{"stage": "build"},
			},
			{
				Key:           "verify",
				NodeID:        "mbp",
				Workdir:       "/workspace/demo",
				Agent:         "pi",
				DependsOn:     []string{"build", "run_01JABCDEF123456789"},
				InSec:         intPtr(120),
				PriorityOrder: floatPtr(50.5),
				Prompt:        "Run integration checks",
				Labels:        map[string]string{"stage": "verify", "team/area": "e2e"},
				ResultSchema:  json.RawMessage(`{"type":"object","required":["passed"],"properties":{"passed":{"type":"boolean"}}}`),
				Notify:        &NotifyConfig{Target: "webhook", Events: []string{"done", "failed"}},
			},
		},
	}
	fullRaw := assertRoundTrip(t, "CreatePlanRequest full", full)
	assertValidAgainstSchema(t, schema, schema, fullRaw, "CreatePlanRequest full")

	// scheduled_at + in_sec together violates PlanNodeSpec `not` constraint.
	conflict, _ := json.Marshal(CreatePlanRequest{
		Nodes: []PlanNodeSpec{
			{
				Key:         "bad",
				NodeID:      "macmini",
				Workdir:     "demo",
				Agent:       "pi",
				ScheduledAt: "2026-12-01T10:00:00.000Z",
				InSec:       intPtr(120),
				Prompt:      "Conflicting schedule",
			},
		},
	})
	assertInvalidAgainstSchema(t, schema, schema, conflict, "CreatePlanRequest scheduled_at + in_sec conflict")
}

func goldenBoardTopic() BoardTopic {
	return BoardTopic{
		ID:                   "top_01JABCDEF123456789",
		Channel:              "proj/demo",
		Title:                "Wave 1 contract consolidation",
		ExternalRef:          "cnb:org/demo#42",
		Status:               "blocked",
		PreviousStatus:       "in_progress",
		Pinned:               true,
		SortOrder:            100.5,
		Labels:               map[string]string{"area": "contracts", "priority": "p1"},
		CreatedByKeyID:       strPtr("key_01JABCDEF123456789"),
		LastMessageID:        "msg_01JABCDEF123456790",
		LastHandoffMessageID: "msg_01JABCDEF123456789",
		LastEventCursor:      12,
		OpenQuestionCount:    intPtr(1),
		MessageCount:         intPtr(3),
		LatestHandoff: &BoardHandoffSnapshot{
			ID:           "msg_01JABCDEF123456789",
			ActorProfile: "codex@mbp",
			SourceNode:   "mbp",
			TextMD:       "Handoff ready.",
			Data:         map[string]interface{}{"branch": "wave1"},
			CreatedAt:    "2026-12-01T08:01:00.000Z",
		},
		CreatedAt: "2026-12-01T08:00:00.000Z",
		UpdatedAt: "2026-12-01T08:05:00.000Z",
	}
}

func goldenBoardQuestion() BoardMessage {
	return BoardMessage{
		ID:                "msg_01JABCDEF123456790",
		TopicID:           "top_01JABCDEF123456789",
		Channel:           "proj/demo",
		Seq:               2,
		Kind:              "question",
		ReplyToID:         nil,
		ActorScope:        "client",
		ActorKeyID:        strPtr("key_01JABCDEF123456789"),
		ActorProfile:      "agy@macmini",
		SourceNode:        "macmini",
		TextMD:            "Proceed with Option A or B?",
		Data:              map[string]interface{}{"slice": "w1"},
		QuestionState:     "open",
		QuestionOptions:   []string{"Option A", "Option B"},
		QuestionExpiresAt: strPtr("2026-12-02T08:05:00.000Z"),
		AnsweredMessageID: nil,
		AnsweredAt:        nil,
		DeliveriesSummary: &DeliveriesSummary{Total: 1, Sent: 1, Queued: 0, Failed: 0},
		CreatedAt:         "2026-12-01T08:05:00.000Z",
	}
}

func goldenBoardAnswer() BoardMessage {
	return BoardMessage{
		ID:                "msg_01JABCDEF123456791",
		TopicID:           "top_01JABCDEF123456789",
		Channel:           "proj/demo",
		Seq:               3,
		Kind:              "answer",
		ReplyToID:         strPtr("msg_01JABCDEF123456790"),
		ActorScope:        "admin",
		ActorKeyID:        nil,
		ActorProfile:      "admin-web",
		SourceNode:        "",
		TextMD:            "Option A",
		Data:              map[string]interface{}{"selected_option": "Option A"},
		QuestionState:     "",
		QuestionOptions:   []string{},
		QuestionExpiresAt: nil,
		AnsweredMessageID: nil,
		AnsweredAt:        nil,
		CreatedAt:         "2026-12-01T08:06:00.000Z",
	}
}

func TestBoardTypesGoldenRoundTrip(t *testing.T) {
	doc := loadSchemaDoc(t, "board.schema.json")
	topic := goldenBoardTopic()
	question := goldenBoardQuestion()
	answer := goldenBoardAnswer()
	ev := BoardEvent{
		Cursor:       12,
		Channel:      "proj/demo",
		TopicID:      topic.ID,
		MessageID:    strPtr(question.ID),
		EventType:    "question.opened",
		ActorProfile: "agy@macmini",
		CreatedAt:    "2026-12-01T08:05:00.000Z",
	}
	chSummary := BoardChannelSummary{
		Channel:           "proj/demo",
		ActiveTopicCount:  2,
		OpenQuestionCount: 1,
		TotalTopicCount:   intPtr(3),
		UpdatedAt:         strPtr("2026-12-01T08:05:00.000Z"),
	}

	// Minimal BoardTopic omits optional open_question_count, message_count, latest_handoff.
	minTopic := BoardTopic{
		ID:                   topic.ID,
		Channel:              "proj/demo",
		Title:                "Minimal topic",
		ExternalRef:          "",
		Status:               "todo",
		PreviousStatus:       "",
		Pinned:               false,
		SortOrder:            0,
		Labels:               map[string]string{},
		CreatedByKeyID:       nil,
		LastMessageID:        "",
		LastHandoffMessageID: "",
		LastEventCursor:      0,
		CreatedAt:            "2026-12-01T08:00:00.000Z",
		UpdatedAt:            "2026-12-01T08:00:00.000Z",
	}
	minTopicRaw := assertRoundTrip(t, "BoardTopic minimal", minTopic)
	minTopicObj := assertValidAgainstSchema(t, doc, schemaDef(t, doc, "BoardTopic"), minTopicRaw, "BoardTopic minimal")
	assertValidAgainstSchema(t, doc, doc, minTopicRaw, "BoardTopic minimal (root oneOf)")
	for _, omitted := range []string{"open_question_count", "message_count", "latest_handoff"} {
		if _, exists := minTopicObj[omitted]; exists {
			t.Errorf("minimal BoardTopic must omit %q", omitted)
		}
	}

	cases := []struct {
		def string
		val interface{}
	}{
		{"BoardChannelSummary", chSummary},
		{"BoardTopic", topic},
		{"BoardMessage", question},
		{"BoardMessage", answer},
		{"BoardEvent", ev},
		{"CreateBoardTopicRequest", CreateBoardTopicRequest{
			Channel:     "proj/demo",
			Title:       "New topic",
			ExternalRef: "cnb:org/demo#42",
			Status:      "in_progress",
			Pinned:      boolPtr(false),
			Labels:      map[string]string{"k": "v"},
			Upsert:      true,
		}},
		{"PatchBoardTopicRequest", PatchBoardTopicRequest{
			Status:    "done",
			Pinned:    boolPtr(false),
			SortOrder: floatPtr(12.5),
		}},
		{"ReorderBoardTopicsRequest", ReorderBoardTopicsRequest{
			Channel:         "proj/demo",
			Status:          "todo",
			OrderedTopicIDs: []string{"top_01JABCDEF123456789", "top_01JABCDEF123456790"},
		}},
		{"CreateBoardMessageRequest", CreateBoardMessageRequest{
			Kind:               "question",
			TextMD:             "Pick release option?",
			Data:               map[string]interface{}{"pr": 12},
			ActorProfile:       "agy@macmini",
			SourceNode:         "macmini",
			TopicStatus:        "blocked",
			QuestionOptions:    []string{"Canary", "Full"},
			QuestionExpiresSec: 3600,
			IdempotencyKey:     "board-msg-idem-0001",
		}},
		{"AnswerBoardQuestionRequest", AnswerBoardQuestionRequest{
			SelectedOption: "Option A",
			AnswerText:     "Option A",
			ActorProfile:   "admin-web",
		}},
		{"BoardChannelsResponse", BoardChannelsResponse{OK: true, Channels: []BoardChannelSummary{chSummary}}},
		{"BoardTopicsResponse", BoardTopicsResponse{OK: true, Topics: []BoardTopic{topic}}},
		{"BoardTopicResponse", BoardTopicResponse{OK: true, Topic: topic, Created: boolPtr(true)}},
		{"BoardMessagesResponse", BoardMessagesResponse{OK: true, Topic: topic, Messages: []BoardMessage{question, answer}, Cursor: 12}},
		{"BoardMessagePostResponse", BoardMessagePostResponse{OK: true, Topic: minTopic, Message: question, Cursor: 12, Deduplicated: boolPtr(false)}},
		{"AnswerBoardQuestionResponse", AnswerBoardQuestionResponse{OK: true, Topic: topic, Question: question, Answer: answer, Cursor: 13}},
		{"BoardEventsResponse", BoardEventsResponse{OK: true, Events: []BoardEvent{ev}, NextCursor: 12}},
		{"ErrorEnvelope", ErrorEnvelope{
			OK: false,
			Error: ErrorBody{
				Code:    "WORKDIR_AMBIGUOUS",
				Message: "Multiple workspaces matched 'demo'.",
				Details: map[string]interface{}{"candidates": []string{"workspace/demo", "archive/demo"}},
				Next:    []string{"ahub nodes --online --json"},
			},
		}},
	}

	for _, tc := range cases {
		raw, err := json.Marshal(tc.val)
		if err != nil {
			t.Fatalf("marshal %s: %v", tc.def, err)
		}
		assertValidAgainstSchema(t, doc, schemaDef(t, doc, tc.def), raw, "board#"+tc.def)
		assertValidAgainstSchema(t, doc, doc, raw, "board#"+tc.def+" (root oneOf)")

		// Round-trip into a fresh instance of the exact concrete Go struct.
		ptr := reflect.New(reflect.TypeOf(tc.val))
		if err := json.Unmarshal(raw, ptr.Interface()); err != nil {
			t.Fatalf("unmarshal %s: %v", tc.def, err)
		}
		raw2, err := json.Marshal(ptr.Elem().Interface())
		if err != nil {
			t.Fatalf("remarshal %s: %v", tc.def, err)
		}
		var n1, n2 interface{}
		_ = json.Unmarshal(raw, &n1)
		_ = json.Unmarshal(raw2, &n2)
		if !reflect.DeepEqual(n1, n2) {
			t.Fatalf("board#%s round-trip drift:\n  want=%s\n  got =%s", tc.def, string(raw), string(raw2))
		}
	}
}

func TestNativeEventAndDeliveryGoldenRoundTrip(t *testing.T) {
	nativeSchema := loadSchemaDoc(t, "native-event.schema.json")
	wsSchema := loadSchemaDoc(t, "ws-frames.schema.json")

	minimalNative := NativeEventRecord{
		ID:              "evt_01JABCDEF123456789",
		NodeID:          "mbp",
		EventID:         "cli:sess_2:progress:1a2b3c4d",
		Agent:           "grok",
		EventKind:       "progress",
		NativeSessionID: "sess_2",
		Workdir:         "~/workspace/demo",
		Title:           "Stage 1 complete",
		Summary:         "Unit tests passed.",
		Source:          "cli",
		NotifyKeyID:     nil,
		NotifyStatus:    "skipped",
		NotifyError:     "",
		AckAt:           nil,
		AttentionState:  nil,
		CreatedAt:       "2026-12-01T08:00:00.000Z",
		UpdatedAt:       "2026-12-01T08:00:00.000Z",
	}
	minRaw := assertRoundTrip(t, "NativeEventRecord minimal", minimalNative)
	minObj := assertValidAgainstSchema(t, nativeSchema, nativeSchema, minRaw, "NativeEventRecord minimal")
	if _, exists := minObj["deliveries_summary"]; exists {
		t.Errorf("minimal NativeEventRecord must omit deliveries_summary")
	}

	fullNative := NativeEventRecord{
		ID:                "evt_01JABCDEF123456790",
		NodeID:            "macmini",
		EventID:           "claude:sess_1:Notification:9f8e7d6c5b4a",
		Agent:             "claude",
		EventKind:         "interaction_needed",
		NativeSessionID:   "sess_1",
		Workdir:           "~/workspace/demo",
		Title:             "Need confirmation",
		Summary:           "Approve schema check?",
		Source:            "claude-hook",
		NotifyKeyID:       strPtr("key_01JABCDEF123456789"),
		NotifyStatus:      "partial",
		NotifyError:       "",
		AckAt:             strPtr("2026-12-01T08:02:00.000Z"),
		AttentionState:    strPtr("acked"),
		DeliveriesSummary: &DeliveriesSummary{Total: 2, Sent: 1, Queued: 0, Failed: 1},
		CreatedAt:         "2026-12-01T08:00:00.000Z",
		UpdatedAt:         "2026-12-01T08:02:00.000Z",
	}
	fullRaw := assertRoundTrip(t, "NativeEventRecord full", fullNative)
	assertValidAgainstSchema(t, nativeSchema, nativeSchema, fullRaw, "NativeEventRecord full")
	assertValidAgainstSchema(t, wsSchema, schemaDef(t, wsSchema, "NativeEventView"), fullRaw, "NativeEventRecord vs ws-frames")

	delivery := NotificationDeliveryRecord{
		ID:           "dlv_01JABCDEF123456789",
		SourceKind:   "native_event",
		SourceID:     fullNative.ID,
		TriggerEvent: "interaction_needed",
		NodeID:       "macmini",
		ChannelKind:  "discord",
		ChannelID:    "chn_01JABCDEF123456789",
		ChannelLabel: "Ops Discord Bot",
		TargetHost:   "discord.com",
		RouteMode:    "rule",
		Status:       "sent",
		Attempts:     1,
		HTTPStatus:   intPtr(200),
		ErrorCode:    "",
		ErrorMessage: "",
		SentAt:       strPtr("2026-12-01T08:00:02.000Z"),
		CreatedAt:    "2026-12-01T08:00:00.000Z",
		UpdatedAt:    "2026-12-01T08:00:02.000Z",
	}
	delRaw := assertRoundTrip(t, "NotificationDeliveryRecord", delivery)
	assertValidAgainstSchema(t, wsSchema, schemaDef(t, wsSchema, "NotificationDeliveryRecord"), delRaw, "NotificationDeliveryRecord")
}

// Golden Go representations of every WebSocket frame variant in docs/schemas/ws-frames.schema.json.
type wsNodeHelloFrame struct {
	Type           string                 `json:"type"`
	ConnNonce      string                 `json:"conn_nonce"`
	Version        string                 `json:"version"`
	OS             string                 `json:"os"`
	Arch           string                 `json:"arch"`
	MaxConcurrency int                    `json:"max_concurrency"`
	Capabilities   wsNodeCapabilities     `json:"capabilities"`
	Workspaces     []WorkspaceEntry       `json:"workspaces"`
}

type wsNodeCapabilities struct {
	Agents  map[string]AgentCapability `json:"agents,omitempty"`
	Aliases map[string]string          `json:"aliases,omitempty"`
}

type wsNodePingFrame struct {
	Type         string   `json:"type"`
	ActiveRunIDs []string `json:"active_run_ids"`
	TS           string   `json:"ts"`
}

type wsRunEventFrame struct {
	Type    string                 `json:"type"`
	RunID   string                 `json:"run_id"`
	Seq     int                    `json:"seq"`
	Kind    string                 `json:"kind"`
	Payload map[string]interface{} `json:"payload"`
	TS      string                 `json:"ts"`
}

type wsRunEventsFrame struct {
	Type   string         `json:"type"`
	RunID  string         `json:"run_id"`
	Events []RunEventItem `json:"events"`
}

type wsRunStateFrame struct {
	Type             string `json:"type"`
	RunID            string `json:"run_id"`
	LeaseOwner       string `json:"lease_owner"`
	Status           string `json:"status"`
	RemoteControlURL string `json:"remote_control_url,omitempty"`
	ResolvedModel    string `json:"resolved_model,omitempty"`
	ResolvedEffort   string `json:"resolved_effort,omitempty"`
	TS               string `json:"ts"`
}

type wsHubWelcomeFrame struct {
	Type                string `json:"type"`
	NodeID              string `json:"node_id"`
	HeartbeatIntervalMs int    `json:"heartbeat_interval_ms"`
	HasPendingRuns      bool   `json:"has_pending_runs"`
}

type wsHubWakeFrame struct {
	Type   string `json:"type"`
	Reason string `json:"reason"`
	RunID  string `json:"run_id,omitempty"`
}

type wsHubAbortFrame struct {
	Type   string `json:"type"`
	RunID  string `json:"run_id"`
	Reason string `json:"reason"`
}

type wsSnapshotFrame struct {
	Type                   string              `json:"type"`
	Nodes                  []NodeRecord        `json:"nodes"`
	Threads                []ThreadRecord      `json:"threads,omitempty"`
	Runs                   []RunRecord         `json:"runs,omitempty"`
	NativeEvents           []NativeEventRecord `json:"native_events,omitempty"`
	OpenInteractionCount   *int                `json:"open_interaction_count,omitempty"`
	OpenBoardQuestionCount *int                `json:"open_board_question_count,omitempty"`
	Topic                  *BoardTopic         `json:"topic,omitempty"`
	TS                     string              `json:"ts"`
}

type wsNodeStatusFrame struct {
	Type string     `json:"type"`
	Node NodeRecord `json:"node"`
}

type wsRunUpdatedFrame struct {
	Type string    `json:"type"`
	Run  RunRecord `json:"run"`
}

type wsErrorFrame struct {
	Type    string `json:"type"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

type wsNativeEventUpsertedFrame struct {
	Type                 string            `json:"type"`
	Event                NativeEventRecord `json:"event"`
	OpenInteractionCount int               `json:"open_interaction_count"`
}

type wsDeliveryUpdatedFrame struct {
	Type     string                     `json:"type"`
	Delivery NotificationDeliveryRecord `json:"delivery"`
}

type wsBoardTopicUpdatedFrame struct {
	Type                   string     `json:"type"`
	Topic                  BoardTopic `json:"topic"`
	Cursor                 int64      `json:"cursor,omitempty"`
	OpenBoardQuestionCount *int       `json:"open_board_question_count,omitempty"`
}

type wsBoardMessageCreatedFrame struct {
	Type                   string       `json:"type"`
	Message                BoardMessage `json:"message"`
	Topic                  *BoardTopic  `json:"topic,omitempty"`
	Cursor                 int64        `json:"cursor"`
	OpenBoardQuestionCount *int         `json:"open_board_question_count,omitempty"`
}

type wsBoardQuestionAnsweredFrame struct {
	Type                   string       `json:"type"`
	Question               BoardMessage `json:"question"`
	Answer                 BoardMessage `json:"answer"`
	Topic                  *BoardTopic  `json:"topic,omitempty"`
	Cursor                 int64        `json:"cursor"`
	OpenBoardQuestionCount *int         `json:"open_board_question_count,omitempty"`
}

func TestWSFramesGoldenRoundTrip(t *testing.T) {
	wsSchema := loadSchemaDoc(t, "ws-frames.schema.json")
	topic := goldenBoardTopic()
	question := goldenBoardQuestion()
	answer := goldenBoardAnswer()
	run := RunRecord{
		ID:         "run_01JABCDEF123456789",
		ThreadID:   "thr_01JABCDEF123456789",
		RootRunID:  "run_01JABCDEF123456789",
		Depth:      0,
		MaxDepth:   1,
		NodeID:     "macmini",
		Workdir:    "/workspace/demo",
		Agent:      "agy",
		Sandbox:    true,
		TimeoutSec: 900,
		Status:     "running",
		CreatedAt:  "2026-12-01T08:00:00.000Z",
		UpdatedAt:  "2026-12-01T08:00:05.000Z",
	}
	node := NodeRecord{
		ID:              "macmini",
		DisplayName:     "macmini",
		OS:              "darwin",
		Arch:            "arm64",
		Version:         "0.3.1",
		Capabilities:    map[string]interface{}{"agents": map[string]interface{}{}},
		Workspaces:      []WorkspaceEntry{{Key: "demo", Path: "/workspace/demo", DefaultBranch: "main"}},
		Status:          "online",
		MaxConcurrency:  4,
		ActiveRunsCount: 1,
		LastSeenAt:      strPtr("2026-12-01T08:00:05.000Z"),
		CreatedAt:       "2026-12-01T07:00:00.000Z",
		UpdatedAt:       "2026-12-01T08:00:05.000Z",
	}
	thread := ThreadRecord{
		ID:              "thr_01JABCDEF123456789",
		Title:           "Wave 1",
		NodeID:          "macmini",
		Workdir:         "/workspace/demo",
		ProjectKey:      "demo",
		Agent:           "agy",
		NativeSessionID: strPtr("sess_1"),
		Status:          "active",
		Pinned:          false,
		SortOrder:       1,
		LastRunID:       strPtr(run.ID),
		CreatedAt:       "2026-12-01T08:00:00.000Z",
		UpdatedAt:       "2026-12-01T08:00:05.000Z",
	}
	nativeEv := NativeEventRecord{
		ID:              "evt_01JABCDEF123456789",
		NodeID:          "macmini",
		EventID:         "claude:sess_1:Notification:123456",
		Agent:           "claude",
		EventKind:       "interaction_needed",
		NativeSessionID: "sess_1",
		Workdir:         "~/workspace/demo",
		Title:           "Approve",
		Summary:         "Approve check?",
		Source:          "claude-hook",
		NotifyKeyID:     nil,
		NotifyStatus:    "sent",
		NotifyError:     "",
		AckAt:           nil,
		AttentionState:  strPtr("open"),
		CreatedAt:       "2026-12-01T08:00:00.000Z",
		UpdatedAt:       "2026-12-01T08:00:01.000Z",
	}
	delivery := NotificationDeliveryRecord{
		ID:           "dlv_01JABCDEF123456789",
		SourceKind:   "run",
		SourceID:     run.ID,
		TriggerEvent: "done",
		NodeID:       "macmini",
		ChannelKind:  "bark",
		ChannelID:    "chn_01JABCDEF123456789",
		ChannelLabel: "iPhone Bark",
		TargetHost:   "bark.example.com",
		RouteMode:    "rule",
		Status:       "sent",
		Attempts:     1,
		HTTPStatus:   intPtr(200),
		ErrorCode:    "",
		ErrorMessage: "",
		SentAt:       strPtr("2026-12-01T08:00:06.000Z"),
		CreatedAt:    "2026-12-01T08:00:05.000Z",
		UpdatedAt:    "2026-12-01T08:00:06.000Z",
	}

	frames := []struct {
		name string
		val  interface{}
	}{
		{"node.hello", wsNodeHelloFrame{
			Type:           "node.hello",
			ConnNonce:      "nonce-12345678",
			Version:        "0.3.1",
			OS:             "darwin",
			Arch:           "arm64",
			MaxConcurrency: 4,
			Capabilities: wsNodeCapabilities{
				Agents: map[string]AgentCapability{
					"agy": {
						Enabled:       true,
						Available:     true,
						DefaultModel:  "gemini-4-hydrogen",
						DefaultEffort: "high",
						CatalogStatus: "ready",
						Models: []ModelCapability{
							{ID: "gemini-4-hydrogen", Label: "Gemini 4 Hydrogen", Efforts: []string{"low", "medium", "high"}, DefaultEffort: "high"},
						},
					},
				},
				Aliases: map[string]string{"carbon": "gemini-4-carbon"},
			},
			Workspaces: []WorkspaceEntry{{Key: "demo", Path: "/workspace/demo", DefaultBranch: "main"}},
		}},
		{"node.ping", wsNodePingFrame{
			Type:         "node.ping",
			ActiveRunIDs: []string{run.ID},
			TS:           "2026-12-01T08:00:10.000Z",
		}},
		{"run.event", wsRunEventFrame{
			Type:    "run.event",
			RunID:   run.ID,
			Seq:     1,
			Kind:    "tool_use",
			Payload: map[string]interface{}{"tool": "read_file"},
			TS:      "2026-12-01T08:00:02.000Z",
		}},
		{"run.events", wsRunEventsFrame{
			Type:  "run.events",
			RunID: run.ID,
			Events: []RunEventItem{
				{Seq: 1, Kind: "status", Payload: map[string]interface{}{"msg": "started"}, TS: "2026-12-01T08:00:01.000Z"},
				{Seq: 2, Kind: "turn_end", Payload: map[string]interface{}{"ok": true}, TS: "2026-12-01T08:00:05.000Z"},
			},
		}},
		{"run.state", wsRunStateFrame{
			Type:             "run.state",
			RunID:            run.ID,
			LeaseOwner:       "macmini:nonce-12345678",
			Status:           "needs_approval",
			RemoteControlURL: "https://ahub.bobocai.win/approval/1",
			ResolvedModel:    "gemini-4-hydrogen",
			ResolvedEffort:   "high",
			TS:               "2026-12-01T08:00:03.000Z",
		}},
		{"hub.welcome", wsHubWelcomeFrame{
			Type:                "hub.welcome",
			NodeID:              "macmini",
			HeartbeatIntervalMs: 25000,
			HasPendingRuns:      true,
		}},
		{"hub.wake (run_queued)", wsHubWakeFrame{
			Type:   "hub.wake",
			Reason: "run_queued",
			RunID:  run.ID,
		}},
		{"hub.wake (reconcile omitempty)", wsHubWakeFrame{
			Type:   "hub.wake",
			Reason: "reconcile",
		}},
		{"hub.abort", wsHubAbortFrame{
			Type:   "hub.abort",
			RunID:  run.ID,
			Reason: "cancelled by operator",
		}},
		{"snapshot", wsSnapshotFrame{
			Type:                   "snapshot",
			Nodes:                  []NodeRecord{node},
			Threads:                []ThreadRecord{thread},
			Runs:                   []RunRecord{run},
			NativeEvents:           []NativeEventRecord{nativeEv},
			OpenInteractionCount:   intPtr(1),
			OpenBoardQuestionCount: intPtr(1),
			Topic:                  &topic,
			TS:                     "2026-12-01T08:00:06.000Z",
		}},
		{"node.status", wsNodeStatusFrame{
			Type: "node.status",
			Node: node,
		}},
		{"run.updated", wsRunUpdatedFrame{
			Type: "run.updated",
			Run:  run,
		}},
		{"error", wsErrorFrame{
			Type:    "error",
			Code:    "BAD_REQUEST",
			Message: "Malformed frame",
		}},
		{"native_event.upserted", wsNativeEventUpsertedFrame{
			Type:                 "native_event.upserted",
			Event:                nativeEv,
			OpenInteractionCount: 1,
		}},
		{"delivery.updated", wsDeliveryUpdatedFrame{
			Type:     "delivery.updated",
			Delivery: delivery,
		}},
		{"board.topic_updated", wsBoardTopicUpdatedFrame{
			Type:                   "board.topic_updated",
			Topic:                  topic,
			Cursor:                 12,
			OpenBoardQuestionCount: intPtr(1),
		}},
		{"board.message_created (with topic)", wsBoardMessageCreatedFrame{
			Type:                   "board.message_created",
			Message:                question,
			Topic:                  &topic,
			Cursor:                 12,
			OpenBoardQuestionCount: intPtr(1),
		}},
		{"board.message_created (without topic)", wsBoardMessageCreatedFrame{
			Type:    "board.message_created",
			Message: question,
			Cursor:  12,
		}},
		{"board.question_answered", wsBoardQuestionAnsweredFrame{
			Type:                   "board.question_answered",
			Question:               question,
			Answer:                 answer,
			Topic:                  &topic,
			Cursor:                 13,
			OpenBoardQuestionCount: intPtr(0),
		}},
	}

	// Verify we covered every single discriminated frame type declared in ws-frames.schema.json.
	coveredTypes := make(map[string]bool, len(frames))
	for _, tc := range frames {
		raw, err := json.Marshal(tc.val)
		if err != nil {
			t.Fatalf("marshal WS frame %s: %v", tc.name, err)
		}
		obj := assertValidAgainstSchema(t, wsSchema, wsSchema, raw, "ws-frames/"+tc.name)
		frameType, _ := obj["type"].(string)
		coveredTypes[frameType] = true

		if tc.name == "hub.wake (reconcile omitempty)" {
			if _, exists := obj["run_id"]; exists {
				t.Errorf("reconcile hub.wake must omit run_id")
			}
		}
		if tc.name == "board.message_created (without topic)" {
			if _, exists := obj["topic"]; exists {
				t.Errorf("board.message_created without topic must omit topic")
			}
		}

		// Round-trip back into the concrete Go struct.
		ptr := reflect.New(reflect.TypeOf(tc.val))
		if err := json.Unmarshal(raw, ptr.Interface()); err != nil {
			t.Fatalf("unmarshal WS frame %s: %v", tc.name, err)
		}
		raw2, err := json.Marshal(ptr.Elem().Interface())
		if err != nil {
			t.Fatalf("remarshal WS frame %s: %v", tc.name, err)
		}
		var n1, n2 interface{}
		_ = json.Unmarshal(raw, &n1)
		_ = json.Unmarshal(raw2, &n2)
		if !reflect.DeepEqual(n1, n2) {
			t.Fatalf("WS frame %s round-trip drift:\n  want=%s\n  got =%s", tc.name, string(raw), string(raw2))
		}
	}

	oneOf := wsSchema["oneOf"].([]interface{})
	for i, branch := range oneOf {
		props := branch.(map[string]interface{})["properties"].(map[string]interface{})
		wantType := props["type"].(map[string]interface{})["const"].(string)
		if !coveredTypes[wantType] {
			t.Errorf("ws-frames.schema.json oneOf[%d] type %q is not covered by Go golden round-trip tests", i, wantType)
		}
	}

	// Negative boundary checks confirming schema validator rejects unknown frame types and extra keys.
	assertInvalidAgainstSchema(t, wsSchema, wsSchema, []byte(`{"type":"hub.unknown","run_id":"run_1"}`), "unknown WS frame type")
	assertInvalidAgainstSchema(t, wsSchema, wsSchema, []byte(`{"type":"hub.wake","reason":"run_queued","extra":true}`), "hub.wake extra property")

	// Retired node default_notify_* fields must be rejected by NodeRecord schema and dropped on Go unmarshal.
	legacyNodeRaw := []byte(`{"id":"macmini","display_name":"macmini","os":"darwin","arch":"arm64","version":"0.3.1","capabilities":{},"workspaces":[],"status":"online","max_concurrency":4,"active_runs_count":0,"default_notify_key_id":"key_01JABCDEF123456789","last_seen_at":"2026-12-01T08:00:05.000Z","created_at":"2026-12-01T07:00:00.000Z","updated_at":"2026-12-01T08:00:05.000Z"}`)
	assertInvalidAgainstSchema(t, wsSchema, schemaDef(t, wsSchema, "NodeRecord"), legacyNodeRaw, "NodeRecord with retired default_notify_key_id")
	var decodedNode NodeRecord
	if err := json.Unmarshal(legacyNodeRaw, &decodedNode); err != nil {
		t.Fatalf("NodeRecord rolling-upgrade unmarshal with retired key failed: %v", err)
	}
	remarshaledNode, err := json.Marshal(decodedNode)
	if err != nil {
		t.Fatalf("NodeRecord remarshal failed: %v", err)
	}
	assertValidAgainstSchema(t, wsSchema, schemaDef(t, wsSchema, "NodeRecord"), remarshaledNode, "NodeRecord remarshaled without retired fields")
}

func TestWave3DynamicAgentsAndACPProtocolRoundTrip(t *testing.T) {
	wsSchema := loadSchemaDoc(t, "ws-frames.schema.json")
	runCreateSchema := loadSchemaDoc(t, "run-create.schema.json")
	runRecordSchema := loadSchemaDoc(t, "run-record.schema.json")
	planCreateSchema := loadSchemaDoc(t, "plan-create.schema.json")
	nativeEventSchema := loadSchemaDoc(t, "native-event.schema.json")

	// 1. node.hello with dynamic agent key + protocol: "acp" & protocol: "cli"
	hello := wsNodeHelloFrame{
		Type:           "node.hello",
		ConnNonce:      "nonce-w3-123456",
		Version:        "0.4.0",
		OS:             "darwin",
		Arch:           "arm64",
		MaxConcurrency: 4,
		Capabilities: wsNodeCapabilities{
			Agents: map[string]AgentCapability{
				"agy": {
					Enabled:       true,
					Available:     true,
					Protocol:      "cli",
					DefaultModel:  "gemini-4-hydrogen",
					DefaultEffort: "high",
					CatalogStatus: "ready",
					Models:        []ModelCapability{},
				},
				"opencode_acp-1": {
					Enabled:       true,
					Available:     true,
					Protocol:      "acp",
					DefaultModel:  "opencode/iceman-free",
					CatalogStatus: "ready",
					Models: []ModelCapability{
						{ID: "opencode/iceman-free", Label: "Iceman Free", Efforts: []string{}},
					},
				},
			},
			Aliases: map[string]string{},
		},
		Workspaces: []WorkspaceEntry{{Key: "demo", Path: "/workspace/demo"}},
	}
	helloRaw := assertRoundTrip(t, "node.hello dynamic acp", hello)
	assertValidAgainstSchema(t, wsSchema, wsSchema, helloRaw, "node.hello dynamic acp")

	// Reject invalid agent key and invalid protocol in node.hello
	badHelloKey := hello
	badHelloKey.Capabilities.Agents = map[string]AgentCapability{
		"InvalidAgent!": {Enabled: true, Available: true, Protocol: "acp", DefaultModel: "m"},
	}
	badHelloKeyRaw, _ := json.Marshal(badHelloKey)
	assertInvalidAgainstSchema(t, wsSchema, wsSchema, badHelloKeyRaw, "node.hello invalid agent key")

	badHelloProto := hello
	badHelloProto.Capabilities.Agents = map[string]AgentCapability{
		"opencode": {Enabled: true, Available: true, Protocol: "grpc", DefaultModel: "m"},
	}
	badHelloProtoRaw, _ := json.Marshal(badHelloProto)
	assertInvalidAgainstSchema(t, wsSchema, wsSchema, badHelloProtoRaw, "node.hello invalid protocol")

	// 2. Dynamic agent names across CreateRunRequest, RunRecord, CreatePlanRequest, and NativeEventRecord
	dynRunReq := CreateRunRequest{
		NodeID:  "macmini",
		Workdir: "demo",
		Agent:   "opencode",
		Prompt:  "Inspect via ACP",
	}
	dynRunReqRaw := assertRoundTrip(t, "CreateRunRequest dynamic agent", dynRunReq)
	assertValidAgainstSchema(t, runCreateSchema, runCreateSchema, dynRunReqRaw, "CreateRunRequest dynamic agent")

	badRunReqRaw, _ := json.Marshal(CreateRunRequest{NodeID: "macmini", Workdir: "demo", Agent: "-bad", Prompt: "x"})
	assertInvalidAgainstSchema(t, runCreateSchema, runCreateSchema, badRunReqRaw, "CreateRunRequest invalid agent")

	dynRunRec := RunRecord{
		ID:         "run_01JABCDEF123456799",
		ThreadID:   "thr_01JABCDEF123456799",
		RootRunID:  "run_01JABCDEF123456799",
		Depth:      0,
		MaxDepth:   1,
		NodeID:     "macmini",
		Workdir:    "/workspace/demo",
		Agent:      "acp_pilot-1",
		Sandbox:    true,
		TimeoutSec: 900,
		Status:     "queued",
		CreatedAt:  "2026-12-01T08:00:00.000Z",
		UpdatedAt:  "2026-12-01T08:00:00.000Z",
	}
	dynRunRecRaw := assertRoundTrip(t, "RunRecord dynamic agent", dynRunRec)
	assertValidAgainstSchema(t, runRecordSchema, runRecordSchema, dynRunRecRaw, "RunRecord dynamic agent")

	dynPlan := CreatePlanRequest{
		Nodes: []PlanNodeSpec{{
			Key:     "acp-step",
			NodeID:  "macmini",
			Workdir: "demo",
			Agent:   "opencode",
			Prompt:  "Verify",
		}},
	}
	dynPlanRaw := assertRoundTrip(t, "CreatePlanRequest dynamic agent", dynPlan)
	assertValidAgainstSchema(t, planCreateSchema, planCreateSchema, dynPlanRaw, "CreatePlanRequest dynamic agent")

	dynNative := NativeEventRecord{
		ID:              "evt_01JABCDEF123456799",
		NodeID:          "macmini",
		EventID:         "cli:sess_acp:progress:1234",
		Agent:           "custom_agent-2",
		EventKind:       "progress",
		NativeSessionID: "sess_acp",
		Workdir:         "~/workspace/demo",
		Title:           "Progress",
		Summary:         "Running custom agent",
		Source:          "cli",
		NotifyKeyID:     nil,
		NotifyStatus:    "skipped",
		NotifyError:     "",
		AckAt:           nil,
		AttentionState:  nil,
		CreatedAt:       "2026-12-01T08:00:00.000Z",
		UpdatedAt:       "2026-12-01T08:00:00.000Z",
	}
	dynNativeRaw := assertRoundTrip(t, "NativeEventRecord dynamic agent", dynNative)
	assertValidAgainstSchema(t, nativeEventSchema, nativeEventSchema, dynNativeRaw, "NativeEventRecord dynamic agent")
}
