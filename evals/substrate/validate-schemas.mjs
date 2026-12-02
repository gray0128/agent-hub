import fs from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const rootDir = process.cwd();
const schemasDir = path.join(rootDir, "docs", "schemas");

const ajv = new Ajv2020({ strict: true, strictRequired: false, allErrors: true });
addFormats(ajv);

const files = [
  "plan-create.schema.json",
  "run-create.schema.json",
  "run-record.schema.json",
  "native-event.schema.json",
  "board.schema.json",
  "discord.schema.json",
  "ws-frames.schema.json"
];
const validators = {};

for (const file of files) {
  const fullPath = path.join(schemasDir, file);
  const schema = JSON.parse(fs.readFileSync(fullPath, "utf8"));
  validators[file] = ajv.compile(schema);
}

// Compact canonical fixture builders eliminate copy-pasted static payload walls;
// real Worker HTTP/WS runtime outputs are validated separately in hub-worker/test/schema-runtime.test.mjs,
// and Go struct wire shapes are validated in internal/api/schema_roundtrip_test.go.
const ULID = "01JABCDEF123456789";
const TS = "2026-11-30T09:00:00.000Z";
const TS2 = "2026-11-30T09:05:00.000Z";

const makeRunRecord = (overrides = {}) => ({
  id: `run_${ULID}`,
  thread_id: `thr_${ULID}`,
  root_run_id: `run_${ULID}`,
  parent_run_id: null,
  depth: 0,
  max_depth: 1,
  node_id: "macmini",
  workdir: "/workspace/demo",
  agent: "agy",
  status: "done",
  created_at: TS,
  updated_at: TS2,
  ...overrides
});

const makePlanNode = (overrides = {}) => ({
  key: "step-1",
  node_id: "macmini",
  workdir: "demo",
  agent: "pi",
  prompt: "Run checks",
  ...overrides
});

const makeNativeEvent = (overrides = {}) => ({
  id: `evt_${ULID}`,
  node_id: "macmini",
  event_id: "claude:sess_1:Notification:9f8e7d6c5b4a",
  agent: "claude",
  event_kind: "interaction_needed",
  native_session_id: "sess_1",
  workdir: "~/workspace/demo",
  title: "Need confirmation",
  summary: "Allow running migration check?",
  source: "claude-hook",
  notify_key_id: null,
  notify_status: "sent",
  notify_error: "",
  ack_at: null,
  attention_state: "open",
  created_at: TS,
  updated_at: TS2,
  ...overrides
});

const makeDelivery = (overrides = {}) => ({
  id: `dlv_${ULID}`,
  source_kind: "native_event",
  source_id: `evt_${ULID}`,
  trigger_event: "interaction_needed",
  node_id: "macmini",
  channel_kind: "web_push",
  channel_id: `wps_${ULID}`,
  channel_label: "MacBook Safari",
  target_host: "web.push.apple.com",
  route_mode: "web_push",
  status: "sent",
  attempts: 1,
  http_status: 201,
  error_code: "",
  error_message: "",
  sent_at: TS2,
  created_at: TS,
  updated_at: TS2,
  ...overrides
});

const makeBoardTopic = (overrides = {}) => ({
  id: `top_${ULID}`,
  channel: "proj/demo",
  title: "Coordination topic",
  external_ref: "cnb:org/demo#123",
  status: "todo",
  previous_status: "",
  pinned: false,
  sort_order: 0,
  labels: {},
  created_by_key_id: null,
  last_message_id: "",
  last_handoff_message_id: "",
  last_event_cursor: 1,
  created_at: TS,
  updated_at: TS2,
  ...overrides
});

const makeBoardMessage = (overrides = {}) => ({
  id: `msg_${ULID}`,
  topic_id: `top_${ULID}`,
  channel: "proj/demo",
  seq: 1,
  kind: "note",
  reply_to_id: null,
  actor_scope: "admin",
  actor_key_id: null,
  actor_profile: "",
  source_node: "",
  text_md: "Status update.",
  data: {},
  question_state: "",
  question_options: [],
  question_expires_at: null,
  answered_message_id: null,
  answered_at: null,
  created_at: TS2,
  ...overrides
});

const c = (name, schema, valid, payload, def) => (def ? { name, schema, def, valid, payload } : { name, schema, valid, payload });

function runCreateCases() {
  const s = "run-create.schema.json";
  const base = { node_id: "macmini", workdir: "demo", agent: "pi", prompt: "Verify release" };
  return [
    c("run-create valid full new thread with 16 labels, deps, schedule, result_schema", s, true, {
      node_id: "macmini",
      workdir: "demo",
      agent: "codex",
      model: "gpt-5.6-sol",
      effort: "ultra",
      prompt: "Run deep analysis",
      depends_on: Array.from({ length: 10 }, (_, i) => `run_01JABCDEF12345678${i}`),
      scheduled_at: TS2,
      board_topic_id: `top_${ULID}`,
      actor_profile: "pi-runner@macmini",
      labels: {
        env: "prod",
        "team/owner": "core",
        "svc.tier": "gold",
        ...Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`k_${i + 3}`, `v-${i + 3}`]))
      },
      result_schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } }, additionalProperties: false },
      notify: { target: "grok", events: ["done", "failed"] }
    }),
    c("run-create valid thread follow-up", s, true, { thread_id: `thr_${ULID}`, prompt: "Continue" }),
    c("run-create valid dynamic agent opencode", s, true, { ...base, agent: "opencode" }),
    c("run-create valid dynamic agent custom-acp", s, true, { ...base, agent: "custom-acp" }),
    c("run-create invalid dynamic agent uppercase OpenCode", s, false, { ...base, agent: "OpenCode" }),
    c("run-create invalid dynamic agent leading hyphen -bad", s, false, { ...base, agent: "-bad" }),
    c("run-create invalid dynamic agent slash bad/agent", s, false, { ...base, agent: "bad/agent" }),
    c("run-create invalid missing node_id without thread_id", s, false, { workdir: "demo", agent: "agy", prompt: "Missing node" }),
    c("run-create invalid in_sec rejected on REST endpoint", s, false, { ...base, in_sec: 120 }),
    c("run-create invalid bad depends_on run id", s, false, { ...base, depends_on: ["not_a_run_id"] }),
    c("run-create invalid duplicate depends_on", s, false, { ...base, depends_on: [`run_${ULID}`, `run_${ULID}`] }),
    c("run-create invalid >10 depends_on", s, false, {
      ...base,
      depends_on: Array.from({ length: 11 }, (_, i) => `run_01JABCDEF1234567${i}`)
    }),
    c("run-create invalid scheduled_at date-time format", s, false, { ...base, scheduled_at: "not-a-date" }),
    c("run-create invalid board_topic_id pattern", s, false, { ...base, board_topic_id: "bad_topic" }),
    c("run-create invalid actor_profile", s, false, { ...base, actor_profile: "INVALID PROFILE!" }),
    c("run-create invalid ahub.* reserved label key", s, false, { ...base, labels: { "ahub.plan_id": `pln_${ULID}` } }),
    c("run-create invalid 17 labels exceeding maxProperties", s, false, {
      ...base,
      labels: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k-${i}`, "v"]))
    }),
    c("run-create invalid uppercase label key", s, false, { ...base, labels: { BadKey: "val" } }),
    c("run-create invalid label value with control char", s, false, { ...base, labels: { env: "line1\nline2" } }),
    c("run-create invalid label value exceeding 128 chars", s, false, { ...base, labels: { env: "x".repeat(129) } }),
    c("run-create invalid non-object result_schema", s, false, { ...base, result_schema: ["not", "an", "object"] })
  ];
}

function planCreateCases() {
  const s = "plan-create.schema.json";
  return [
    c("plan-create valid multi-node DAG with in_sec, depends_on, labels, result_schema", s, true, {
      idempotency_key: "plan-idem-0001",
      board_topic_id: `top_${ULID}`,
      actor_profile: "a" + "b".repeat(39),
      nodes: [
        makePlanNode({
          key: "review",
          node_id: "mbp",
          agent: "codex",
          model: "gpt-5.6-sol",
          effort: "high",
          scheduled_at: TS2
        }),
        makePlanNode({
          key: "verify",
          node_id: "linux-dev",
          workdir: "/workspace/agent-hub",
          depends_on: ["review", `run_${ULID}`],
          in_sec: 604800,
          priority_order: 100,
          labels: { stage: "verify", "team/area": "e2e" },
          result_schema: { type: "object", required: ["passed"], properties: { passed: { type: "boolean" } } },
          notify: { target: "grok", events: ["done", "failed"] }
        })
      ]
    }),
    c("plan-create valid boundary 20 nodes and 10 depends_on", s, true, {
      nodes: [
        ...Array.from({ length: 19 }, (_, i) => makePlanNode({ key: `step-${i + 1}`, in_sec: 60 })),
        makePlanNode({ key: "fan-in", depends_on: Array.from({ length: 10 }, (_, i) => `step-${i + 1}`) })
      ]
    }),
    c("plan-create invalid empty nodes", s, false, { nodes: [] }),
    c("plan-create invalid >20 nodes", s, false, {
      nodes: Array.from({ length: 21 }, (_, i) => makePlanNode({ key: `step-${i + 1}` }))
    }),
    c("plan-create invalid scheduled_at and in_sec together", s, false, {
      nodes: [makePlanNode({ scheduled_at: TS2, in_sec: 120 })]
    }),
    c("plan-create invalid in_sec below 60", s, false, { nodes: [makePlanNode({ in_sec: 30 })] }),
    c("plan-create invalid in_sec above 604800", s, false, { nodes: [makePlanNode({ in_sec: 604801 })] }),
    c("plan-create invalid uppercase key", s, false, { nodes: [makePlanNode({ key: "StepOne" })] }),
    c("plan-create invalid duplicate depends_on", s, false, { nodes: [makePlanNode({ depends_on: ["a", "a"] })] }),
    c("plan-create invalid >10 depends_on", s, false, {
      nodes: [makePlanNode({ depends_on: Array.from({ length: 11 }, (_, i) => `dep-${i + 1}`) })]
    }),
    c("plan-create invalid extra root property", s, false, { unknown_prop: true, nodes: [makePlanNode()] }),
    c("plan-create invalid board_topic_id", s, false, { board_topic_id: "bad_top", nodes: [makePlanNode()] }),
    c("plan-create invalid actor_profile", s, false, { actor_profile: "Bad Profile", nodes: [makePlanNode()] }),
    c("plan-create invalid idempotency_key shorter than 8 chars", s, false, {
      idempotency_key: "short7",
      nodes: [makePlanNode()]
    }),
    c("PlanNodeSpec invalid extra unknown property", s, false, makePlanNode({ extra_node_prop: true }), "PlanNodeSpec"),
    c("PlanNodeSpec invalid 65-char key", s, false, makePlanNode({ key: "k".repeat(65) }), "PlanNodeSpec"),
    c("PlanNodeSpec invalid timeout_sec below 10", s, false, makePlanNode({ timeout_sec: 9 }), "PlanNodeSpec"),
    c("PlanNodeSpec invalid timeout_sec above 7200", s, false, makePlanNode({ timeout_sec: 7201 }), "PlanNodeSpec"),
    c("PlanNodeSpec invalid ahub.* reserved label key", s, false, makePlanNode({ labels: { "ahub.source": "caller" } }), "PlanNodeSpec"),
    c(
      "PlanNodeSpec invalid 17 labels exceeding maxProperties",
      s,
      false,
      makePlanNode({ labels: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`n-${i}`, "v"])) }),
      "PlanNodeSpec"
    ),
    c("PlanNodeSpec valid dynamic agent custom-acp", s, true, makePlanNode({ agent: "custom-acp" }), "PlanNodeSpec"),
    c("PlanNodeSpec invalid dynamic agent uppercase OpenCode", s, false, makePlanNode({ agent: "OpenCode" }), "PlanNodeSpec"),
    c("PlanNodeSpec invalid dynamic agent leading hyphen -bad", s, false, makePlanNode({ agent: "-bad" }), "PlanNodeSpec"),
    c("PlanNodeSpec invalid dynamic agent slash bad/agent", s, false, makePlanNode({ agent: "bad/agent" }), "PlanNodeSpec"),
    c("PlanNodeSpec invalid non-object result_schema", s, false, makePlanNode({ result_schema: "not-object" }), "PlanNodeSpec")
  ];
}

function runRecordCases() {
  const s = "run-record.schema.json";
  return [
    c("run-record valid done envelope with deliveries_summary, ahub.* label, and result", s, true, makeRunRecord({
      prompt: "Inspect repo without leaking ahub_cli_[REDACTED]",
      output_bytes: 120,
      truncated: false,
      webhook_armed: false,
      notify_status: "sent",
      deliveries_summary: { total: 3, sent: 2, queued: 0, failed: 1 },
      labels: { env: "prod", "ahub.plan_id": `pln_${ULID}` },
      result_schema: { type: "object", properties: { ok: { type: "boolean" } } },
      result: { ok: true, items: [1] }
    })),
    c("run-record valid waiting run with plan, retry, deps, and blocked_reason", s, true, makeRunRecord({
      status: "waiting",
      plan_id: `pln_${ULID}`,
      plan_key: "verify",
      scheduled_at: TS2,
      retry_of_run_id: `run_01JABCDEF123456788`,
      actor_profile: "codex-orchestrator@mbp",
      board_topic_id: `top_${ULID}`,
      depends_on_run_ids: [`run_01JABCDEF123456787`],
      blocked_reason: "DEPENDENCY_PENDING"
    })),
    c("run-record valid RESULT_SCHEMA_MISMATCH with null result and preserved output_md", s, true, makeRunRecord({
      status: "failed",
      error_code: "RESULT_SCHEMA_MISMATCH",
      error_message: "Structured result did not match schema.",
      result_schema: { type: "object", required: ["ok"] },
      result: null,
      output_md: "preserved",
      output_bytes: 9
    })),
    c("run-record invalid unknown field", s, false, makeRunRecord({ extra_field: true })),
    c("run-record invalid notify_status partial", s, false, makeRunRecord({ notify_status: "partial" })),
    c("run-record invalid negative deliveries_summary count", s, false, makeRunRecord({
      deliveries_summary: { total: 1, sent: 0, queued: 0, failed: -1 }
    })),
    c("run-record invalid extra field in deliveries_summary", s, false, makeRunRecord({
      deliveries_summary: { total: 1, sent: 1, queued: 0, failed: 0, skipped: 0 }
    })),
    c("run-record invalid blocked_reason BAD_REASON", s, false, makeRunRecord({ status: "waiting", blocked_reason: "BAD_REASON" })),
    c("run-record invalid plan_id pattern", s, false, makeRunRecord({ status: "waiting", plan_id: "plan_bad" })),
    c("run-record invalid plan_key pattern", s, false, makeRunRecord({ status: "waiting", plan_key: "BadKey" })),
    c("run-record invalid retry_of_run_id pattern", s, false, makeRunRecord({ status: "queued", retry_of_run_id: "bad_run" })),
    c("run-record invalid >10 depends_on_run_ids", s, false, makeRunRecord({
      status: "waiting",
      depends_on_run_ids: Array.from({ length: 11 }, (_, i) => `run_01JABCDEF1234567${i}`)
    })),
    c("run-record invalid 17 labels exceeding maxProperties", s, false, makeRunRecord({
      labels: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`r-${i}`, "v"]))
    })),
    c("run-record invalid label value with control char and >128 chars", s, false, makeRunRecord({
      labels: { bad_ctrl: "a\u0007b", too_long: "y".repeat(129) }
    })),
    c("run-record valid dynamic agent opencode", s, true, makeRunRecord({ agent: "opencode" })),
    c("run-record valid dynamic agent custom-acp", s, true, makeRunRecord({ agent: "custom-acp" })),
    c("run-record invalid dynamic agent OpenCode", s, false, makeRunRecord({ agent: "OpenCode" })),
    c("run-record invalid dynamic agent -bad", s, false, makeRunRecord({ agent: "-bad" })),
    c("run-record invalid dynamic agent bad/agent", s, false, makeRunRecord({ agent: "bad/agent" })),
    c("run-record invalid array result_schema", s, false, makeRunRecord({ result_schema: [] }))
  ];
}

function nativeEventCases() {
  const s = "native-event.schema.json";
  return [
    c("native-event valid interaction_needed partial with deliveries_summary", s, true, makeNativeEvent({
      notify_key_id: `key_${ULID}`,
      notify_status: "partial",
      deliveries_summary: { total: 2, sent: 1, queued: 0, failed: 1 }
    })),
    c("native-event valid grok progress skipped", s, true, makeNativeEvent({
      agent: "grok",
      event_kind: "progress",
      source: "cli",
      notify_status: "skipped",
      notify_error: "NO_MATCHING_CHANNELS",
      attention_state: null
    })),
    c("native-event valid dynamic agent opencode", s, true, makeNativeEvent({ agent: "opencode" })),
    c("native-event invalid dynamic agent OpenCode", s, false, makeNativeEvent({ agent: "OpenCode" })),
    c("native-event invalid dynamic agent -bad", s, false, makeNativeEvent({ agent: "-bad" })),
    c("native-event invalid dynamic agent bad/agent", s, false, makeNativeEvent({ agent: "bad/agent" })),
    c("native-event invalid extra field", s, false, makeNativeEvent({ extra_field: "unexpected" })),
    c("native-event invalid attention_state pending", s, false, makeNativeEvent({ attention_state: "pending" })),
    c("native-event invalid event_kind tool_use", s, false, makeNativeEvent({ event_kind: "tool_use" }))
  ];
}

function boardCases() {
  const s = "board.schema.json";
  const topic = makeBoardTopic({
    status: "blocked",
    previous_status: "in_progress",
    pinned: true,
    sort_order: 100.5,
    labels: { area: "api", priority: "p0" },
    created_by_key_id: `key_${ULID}`,
    last_message_id: `msg_${ULID}`,
    open_question_count: 1,
    message_count: 2,
    latest_handoff: null
  });
  const question = makeBoardMessage({
    seq: 2,
    kind: "question",
    actor_scope: "client",
    actor_key_id: `key_${ULID}`,
    actor_profile: "agy-worker@linux-dev",
    source_node: "linux-dev",
    text_md: "Proceed with Option A or Option B?",
    question_state: "open",
    question_options: ["Option A", "Option B"],
    question_expires_at: TS2,
    deliveries_summary: { total: 1, sent: 1, queued: 0, failed: 0 }
  });
  const answer = makeBoardMessage({
    id: "msg_01JABCDEF123456791",
    seq: 3,
    kind: "answer",
    reply_to_id: question.id,
    actor_profile: "admin-web",
    text_md: "Option A",
    data: { selected_option: "Option A" }
  });

  return [
    c("board valid BoardChannelSummary (def)", s, true, {
      channel: "proj/demo",
      active_topic_count: 3,
      open_question_count: 1,
      total_topic_count: 4,
      updated_at: TS
    }, "BoardChannelSummary"),
    c("board valid BoardTopic (root oneOf)", s, true, topic),
    c("board invalid BoardTopic previous_status blocked", s, false, makeBoardTopic({ status: "blocked", previous_status: "blocked" }), "BoardTopic"),
    c("board valid BoardMessage question (root oneOf)", s, true, question),
    c("board valid BoardEvent (root oneOf)", s, true, {
      cursor: 42,
      channel: "proj/demo",
      topic_id: topic.id,
      message_id: null,
      event_type: "topic.created",
      actor_profile: "",
      created_at: TS
    }),
    c("board valid CreateBoardTopicRequest (root oneOf)", s, true, {
      channel: "proj/demo",
      title: "Issue #123",
      external_ref: "cnb:org/demo#123",
      upsert: true
    }),
    c("board invalid CreateBoardTopicRequest uppercase channel", s, false, { channel: "Proj/Bad", title: "Bad" }, "CreateBoardTopicRequest"),
    c("board invalid CreateBoardTopicRequest empty segment channel", s, false, { channel: "proj//bad", title: "Bad" }, "CreateBoardTopicRequest"),
    c("board invalid CreateBoardTopicRequest trailing slash channel", s, false, { channel: "proj/", title: "Bad" }, "CreateBoardTopicRequest"),
    c("board invalid CreateBoardTopicRequest leading slash channel", s, false, { channel: "/proj", title: "Bad" }, "CreateBoardTopicRequest"),
    c("board invalid CreateBoardTopicRequest > 64 char channel", s, false, { channel: "a".repeat(65), title: "Bad" }, "CreateBoardTopicRequest"),
    c("board valid PatchBoardTopicRequest (root oneOf)", s, true, { status: "done", pinned: false }),
    c("board invalid PatchBoardTopicRequest empty object", s, false, {}, "PatchBoardTopicRequest"),
    c("board valid ReorderBoardTopicsRequest (root oneOf)", s, true, {
      channel: "proj/demo",
      status: "in_progress",
      ordered_topic_ids: [`top_${ULID}`, "top_01JABCDEF123456790"]
    }),
    c("board invalid ReorderBoardTopicsRequest duplicate topic ids", s, false, {
      channel: "proj/demo",
      status: "in_progress",
      ordered_topic_ids: [`top_${ULID}`, `top_${ULID}`]
    }, "ReorderBoardTopicsRequest"),
    c("board valid CreateBoardMessageRequest question (root oneOf)", s, true, {
      kind: "question",
      text_md: "Pick release strategy?",
      actor_profile: "codex-reviewer",
      source_node: "mbp",
      question_options: ["Canary first", "Full rollout"],
      question_expires_sec: 86400,
      idempotency_key: "idem-board-q-01"
    }),
    c("board invalid CreateBoardMessageRequest kind answer", s, false, { kind: "answer", text_md: "Via /answer only" }, "CreateBoardMessageRequest"),
    c("board invalid CreateBoardMessageRequest text_md > 8192", s, false, { kind: "note", text_md: "a".repeat(8193) }, "CreateBoardMessageRequest"),
    c("board invalid CreateBoardMessageRequest > 8 question_options", s, false, {
      kind: "question",
      text_md: "Too many",
      question_options: ["1", "2", "3", "4", "5", "6", "7", "8", "9"]
    }, "CreateBoardMessageRequest"),
    c("board invalid CreateBoardMessageRequest bad actor_profile", s, false, {
      kind: "note",
      text_md: "Hello",
      actor_profile: "INVALID!"
    }, "CreateBoardMessageRequest"),
    c("board valid AnswerBoardQuestionRequest option-only (root oneOf)", s, true, {
      selected_option: "Option A",
      actor_profile: "admin-web"
    }),
    c("board invalid AnswerBoardQuestionRequest empty object", s, false, {}, "AnswerBoardQuestionRequest"),
    c("board valid AnswerBoardQuestionResponse (root oneOf)", s, true, {
      ok: true,
      cursor: 5,
      topic,
      question: { ...question, question_state: "answered", answered_message_id: answer.id, answered_at: TS2 },
      answer
    }),
    c("board valid ErrorEnvelope with details & next (root oneOf)", s, true, {
      ok: false,
      error: {
        code: "WORKDIR_AMBIGUOUS",
        message: "Multiple workspaces matched project key 'demo'.",
        details: { candidates: ["cnb/demo", "github/demo"] },
        next: ["ahub nodes --online --json"]
      }
    }),
    c("board valid ErrorEnvelope DEPENDENCY_CYCLE_DETECTED (root oneOf)", s, true, {
      ok: false,
      error: { code: "DEPENDENCY_CYCLE_DETECTED", message: "Cycle detected: a -> b -> a." }
    }),
    c("board invalid ErrorEnvelope unknown code", s, false, {
      ok: false,
      error: { code: "UNKNOWN_CODE", message: "Bad code" }
    }, "ErrorEnvelope"),
    c("board invalid ErrorEnvelope non-string next item", s, false, {
      ok: false,
      error: { code: "NODE_NOT_FOUND", message: "Missing", next: [123] }
    }, "ErrorEnvelope"),
    c("board invalid ErrorEnvelope next > 8 items", s, false, {
      ok: false,
      error: { code: "BAD_REQUEST", message: "Too many", next: Array.from({ length: 9 }, () => "ahub nodes --json") }
    }, "ErrorEnvelope"),
    c("board invalid ErrorEnvelope next hint > 512 chars", s, false, {
      ok: false,
      error: { code: "BAD_REQUEST", message: "Too long", next: ["ahub " + "x".repeat(508)] }
    }, "ErrorEnvelope")
  ];
}

function wsFrameCases() {
  const s = "ws-frames.schema.json";
  const topic = makeBoardTopic({ status: "blocked", previous_status: "in_progress" });
  const question = makeBoardMessage({ seq: 2, kind: "question", question_state: "answered" });
  const answer = makeBoardMessage({ id: "msg_01JABCDEF123456791", seq: 3, kind: "answer", reply_to_id: question.id });
  const discordDelivery = makeDelivery({
    source_kind: "board_message",
    source_id: `msg_${ULID}`,
    trigger_event: "question_opened",
    node_id: "board",
    channel_kind: "discord",
    channel_id: `chn_${ULID}`,
    channel_label: "Ops Discord Bot",
    target_host: "discord.com",
    route_mode: "rule",
    http_status: 200
  });

  return [
    c("ws-frames valid node.hello with capabilities catalog", s, true, {
      type: "node.hello",
      conn_nonce: "nonce-12345678",
      version: "0.3.1",
      os: "darwin",
      arch: "arm64",
      max_concurrency: 4,
      capabilities: {
        agents: {
          agy: {
            enabled: true,
            available: true,
            default_model: "gemini-4-hydrogen",
            default_effort: "high",
            catalog_status: "ready",
            models: [
              { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", efforts: ["low", "medium", "high", "xhigh"], default_effort: "high" },
              { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", efforts: [] }
            ]
          },
          "custom-acp": {
            enabled: true,
            available: true,
            protocol: "acp",
            default_model: "opencode/model-1",
            catalog_status: "ready",
            models: [{ id: "opencode/model-1", label: "OpenCode Model 1", efforts: ["low", "high"] }]
          }
        }
      },
      workspaces: []
    }),
    c("ws-frames invalid node.hello unknown agent protocol", s, false, {
      type: "node.hello",
      conn_nonce: "nonce-12345678",
      version: "0.3.1",
      os: "darwin",
      arch: "arm64",
      max_concurrency: 4,
      capabilities: {
        agents: {
          opencode: { enabled: true, available: true, protocol: "grpc", catalog_status: "ready", models: [] }
        }
      },
      workspaces: []
    }),
    c("ws-frames invalid node.hello uppercase agent key OpenCode", s, false, {
      type: "node.hello",
      conn_nonce: "nonce-12345678",
      version: "0.3.1",
      os: "darwin",
      arch: "arm64",
      max_concurrency: 4,
      capabilities: {
        agents: {
          OpenCode: { enabled: true, available: true, protocol: "acp", catalog_status: "ready", models: [] }
        }
      },
      workspaces: []
    }),
    c("ws-frames invalid node.hello slash agent key bad/agent", s, false, {
      type: "node.hello",
      conn_nonce: "nonce-12345678",
      version: "0.3.1",
      os: "darwin",
      arch: "arm64",
      max_concurrency: 4,
      capabilities: {
        agents: {
          "bad/agent": { enabled: true, available: true, protocol: "acp", catalog_status: "ready", models: [] }
        }
      },
      workspaces: []
    }),
    c("ws-frames invalid node.hello unknown model effort", s, false, {
      type: "node.hello",
      conn_nonce: "nonce-12345678",
      version: "0.3.1",
      os: "darwin",
      arch: "arm64",
      max_concurrency: 4,
      capabilities: {
        agents: { agy: { enabled: true, available: true, catalog_status: "ready", models: [{ id: "m1", label: "M1", efforts: ["turbo"] }] } }
      },
      workspaces: []
    }),
    c("ws-frames valid hub.welcome", s, true, {
      type: "hub.welcome",
      node_id: "macmini",
      heartbeat_interval_ms: 25000,
      has_pending_runs: true
    }),
    c("ws-frames valid run.events batch", s, true, {
      type: "run.events",
      run_id: `run_${ULID}`,
      events: [{ seq: 1, kind: "tool_use", payload: { tool: "bash" }, ts: TS }]
    }),
    c("ws-frames invalid empty run.events", s, false, { type: "run.events", run_id: `run_${ULID}`, events: [] }),
    c("ws-frames valid snapshot with runs, native_events, topic, and counts", s, true, {
      type: "snapshot",
      nodes: [],
      threads: [],
      runs: [makeRunRecord({ labels: { "svc.tier": "gold" }, result_schema: null, result: "scalar-result" })],
      native_events: [makeNativeEvent({ deliveries_summary: { total: 1, sent: 1, queued: 0, failed: 0 } })],
      open_interaction_count: 1,
      open_board_question_count: 2,
      topic,
      ts: TS2
    }),
    c("ws-frames invalid snapshot negative open_interaction_count", s, false, {
      type: "snapshot",
      nodes: [],
      open_interaction_count: -1,
      ts: TS2
    }),
    c("ws-frames invalid snapshot negative open_board_question_count", s, false, {
      type: "snapshot",
      nodes: [],
      open_board_question_count: -1,
      ts: TS2
    }),
    c("ws-frames valid node.status without retired default_notify fields", s, true, {
      type: "node.status",
      node: {
        id: "macmini",
        display_name: "Mac Mini",
        os: "darwin",
        arch: "arm64",
        version: "0.3.1",
        capabilities: {},
        workspaces: [{ key: "demo", path: "~/workspace/demo" }],
        status: "online",
        max_concurrency: 4,
        active_runs_count: 0,
        last_seen_at: TS2,
        created_at: TS,
        updated_at: TS2
      }
    }),
    c("ws-frames invalid node.status with retired default_notify_key_id", s, false, {
      type: "node.status",
      node: {
        id: "macmini",
        display_name: "Mac Mini",
        os: "darwin",
        arch: "arm64",
        version: "0.3.1",
        capabilities: {},
        workspaces: [],
        status: "online",
        max_concurrency: 4,
        active_runs_count: 0,
        default_notify_key_id: `key_${ULID}`,
        last_seen_at: TS2,
        created_at: TS,
        updated_at: TS2
      }
    }),
    c("ws-frames invalid node.status with retired default_notify_events", s, false, {
      type: "node.status",
      node: {
        id: "macmini",
        display_name: "Mac Mini",
        os: "darwin",
        arch: "arm64",
        version: "0.3.1",
        capabilities: {},
        workspaces: [],
        status: "online",
        max_concurrency: 4,
        active_runs_count: 0,
        default_notify_events: ["run_failed"],
        last_seen_at: TS2,
        created_at: TS,
        updated_at: TS2
      }
    }),
    c("ws-frames valid run.updated with labels, result, and waiting blocked_reason", s, true, {
      type: "run.updated",
      run: makeRunRecord({
        status: "waiting",
        retry_of_run_id: "run_01JABCDEF123456788",
        blocked_reason: "UPSTREAM_CANCELLED",
        depends_on_run_ids: [`run_${ULID}`],
        labels: { env: "eval", "ahub.plan_id": `pln_${ULID}` },
        result_schema: { type: "object" },
        result: { ok: true }
      })
    }),
    c("ws-frames invalid run.updated unknown status paused", s, false, { type: "run.updated", run: makeRunRecord({ status: "paused" }) }),
    c("ws-frames invalid run.updated unknown blocked_reason", s, false, {
      type: "run.updated",
      run: makeRunRecord({ status: "waiting", blocked_reason: "UNKNOWN_BLOCK" })
    }),
    c("ws-frames invalid run.updated with 17 labels", s, false, {
      type: "run.updated",
      run: makeRunRecord({ labels: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`w-${i}`, "v"])) })
    }),
    c("ws-frames invalid run.updated with string result_schema", s, false, {
      type: "run.updated",
      run: makeRunRecord({ result_schema: "bad" })
    }),
    c("ws-frames valid native_event.upserted", s, true, {
      type: "native_event.upserted",
      event: makeNativeEvent(),
      open_interaction_count: 1
    }),
    c("ws-frames invalid native_event.upserted missing open_interaction_count", s, false, {
      type: "native_event.upserted",
      event: makeNativeEvent()
    }),
    c("ws-frames valid delivery.updated bark rule", s, true, {
      type: "delivery.updated",
      delivery: makeDelivery({ channel_kind: "bark", channel_id: `chn_${ULID}`, target_host: "bark.example.com", route_mode: "rule", http_status: 200 })
    }),
    c("ws-frames valid delivery.updated discord bot card", s, true, { type: "delivery.updated", delivery: discordDelivery }),
    c("ws-frames invalid delivery.updated exposing internal external_message_id", s, false, {
      type: "delivery.updated",
      delivery: { ...discordDelivery, external_message_id: "100000000000000004" }
    }),
    c("ws-frames invalid delivery.updated unknown route_mode", s, false, {
      type: "delivery.updated",
      delivery: makeDelivery({ route_mode: "custom_unknown" })
    }),
    c("ws-frames invalid delivery.updated unknown channel_kind", s, false, {
      type: "delivery.updated",
      delivery: makeDelivery({ channel_kind: "email" })
    }),
    c("ws-frames invalid delivery.updated empty node_id", s, false, {
      type: "delivery.updated",
      delivery: makeDelivery({ source_kind: "board_message", source_id: `msg_${ULID}`, trigger_event: "question_opened", node_id: "" })
    }),
    c("ws-frames valid board.topic_updated", s, true, { type: "board.topic_updated", cursor: 10, open_board_question_count: 1, topic }),
    c("ws-frames invalid board.topic_updated trailing slash channel", s, false, {
      type: "board.topic_updated",
      cursor: 10,
      topic: makeBoardTopic({ channel: "proj/" })
    }),
    c("ws-frames valid board.message_created", s, true, {
      type: "board.message_created",
      cursor: 11,
      message: makeBoardMessage({ kind: "handoff", actor_profile: "codex@mbp", source_node: "mbp", data: { branch: "main" } })
    }),
    c("ws-frames valid board.question_answered", s, true, {
      type: "board.question_answered",
      cursor: 12,
      open_board_question_count: 0,
      question,
      answer
    }),
    c("ws-frames invalid board.question_answered cursor 0", s, false, {
      type: "board.question_answered",
      cursor: 0,
      question,
      answer
    })
  ];
}

function discordCases() {
  const s = "discord.schema.json";
  const appId = "100000000000000001";
  const userId = "100000000000000002";
  const channelId = "100000000000000003";
  const publicKey = "a".repeat(64);
  const botToken = "placeholder.bot.token";
  const create = {
    application_id: appId,
    public_key: publicKey,
    bot_token: botToken,
    key_id: `key_${ULID}`,
    allowed_user_ids: [userId]
  };
  const record = {
    application_id: appId,
    name: "ahub-ops",
    key_id: `key_${ULID}`,
    key_name: "discord-owner",
    key_scope: "admin",
    allowed_user_ids: [userId],
    command_name: "ahub",
    enabled: true,
    valid: true,
    interactions_url: `https://ahub.bobocai.win/api/v1/discord/interactions/${appId}`,
    last_used_at: null,
    created_at: TS,
    updated_at: TS
  };
  const dc = (name, def, valid, payload) => c(name, s, valid, payload, def);
  return [
    dc("discord valid app create", "DiscordAppCreateRequest", true, { ...create, command_name: "mac" }),
    dc("discord invalid app create empty whitelist", "DiscordAppCreateRequest", false, { ...create, allowed_user_ids: [] }),
    dc("discord invalid app create 11 users", "DiscordAppCreateRequest", false, {
      ...create,
      allowed_user_ids: Array.from({ length: 11 }, (_, i) => `1000000000000001${String(i).padStart(2, "0")}`)
    }),
    dc("discord invalid app create duplicate users", "DiscordAppCreateRequest", false, { ...create, allowed_user_ids: [userId, userId] }),
    dc("discord invalid app create non-snowflake user", "DiscordAppCreateRequest", false, { ...create, allowed_user_ids: ["12345"] }),
    dc("discord invalid app create short public key", "DiscordAppCreateRequest", false, { ...create, public_key: "a".repeat(63) }),
    dc("discord invalid app create uppercase command", "DiscordAppCreateRequest", false, { ...create, command_name: "Ahub" }),
    dc("discord invalid app create missing bot_token", "DiscordAppCreateRequest", false, { ...create, bot_token: undefined }),
    dc("discord invalid app create unknown field", "DiscordAppCreateRequest", false, { ...create, scope: "admin" }),
    dc("discord valid app patch rotate token", "DiscordAppPatchRequest", true, { bot_token: botToken }),
    dc("discord invalid app patch empty", "DiscordAppPatchRequest", false, {}),
    dc("discord invalid app patch empty whitelist", "DiscordAppPatchRequest", false, { allowed_user_ids: [] }),
    dc("discord invalid app patch public_key immutable", "DiscordAppPatchRequest", false, { public_key: publicKey }),
    dc("discord valid app record", "DiscordAppRecord", true, record),
    dc("discord invalid app record leaks bot_token", "DiscordAppRecord", false, { ...record, bot_token: botToken }),
    dc("discord invalid app record node scope", "DiscordAppRecord", false, { ...record, key_scope: "node" }),
    dc("discord valid channel webhook default transport", "DiscordChannelCreateRequest", true, {
      kind: "discord",
      name: "Ops Webhook",
      webhook_url: "https://discord.com/api/webhooks/1/placeholder"
    }),
    dc("discord valid channel bot transport", "DiscordChannelCreateRequest", true, {
      kind: "discord",
      discord_transport: "bot",
      name: "Ops Bot",
      discord_app_id: appId,
      channel_id: channelId
    }),
    dc("discord invalid channel bot transport missing channel_id", "DiscordChannelCreateRequest", false, {
      kind: "discord",
      discord_transport: "bot",
      name: "Ops Bot",
      discord_app_id: appId
    }),
    dc("discord invalid channel bot transport with webhook_url", "DiscordChannelCreateRequest", false, {
      kind: "discord",
      discord_transport: "bot",
      name: "Ops Bot",
      discord_app_id: appId,
      channel_id: channelId,
      webhook_url: "https://discord.com/api/webhooks/1/placeholder"
    }),
    dc("discord invalid channel webhook transport with discord_app_id", "DiscordChannelCreateRequest", false, {
      kind: "discord",
      discord_transport: "webhook",
      name: "Ops Webhook",
      webhook_url: "https://discord.com/api/webhooks/1/placeholder",
      discord_app_id: appId
    }),
    dc("discord invalid channel unknown transport", "DiscordChannelCreateRequest", false, {
      kind: "discord",
      discord_transport: "gateway",
      name: "Ops",
      discord_app_id: appId,
      channel_id: channelId
    }),
    ...[
      `ahub:v1:ans:msg_${ULID}:7`,
      `ahub:v1:ansm:msg_${ULID}`,
      `ahub:v1:res:run_${ULID}`,
      `ahub:v1:can:run_${ULID}`,
      `ahub:v1:can:run_${ULID}:confirm`,
      `ahub:v1:rty:run_${ULID}`,
      `ahub:v1:ack:evt_${ULID}`,
      `ahub:v1:run:${appId}:confirm`,
      `ahub:v1:runp:${appId}`
    ].map((id) => dc(`discord valid custom_id ${id.split(":")[2]}${id.endsWith(":confirm") ? " confirm" : ""}`, "DiscordCustomIdV1", true, id)),
    ...[
      `ahub:v2:res:run_${ULID}`,
      `ahub:v1:ans:msg_${ULID}:8`,
      `ahub:v1:ans:msg_${ULID}`,
      `ahub:v1:run:${appId}`,
      `ahub:v1:res:msg_${ULID}`,
      `ahub:v1:can:run_${ULID}:force`,
      `ahub:v1:del:run_${ULID}`,
      `ahub:v1:res:run_${"A".repeat(90)}`
    ].map((id) => dc(`discord invalid custom_id ${id.slice(0, 40)}`, "DiscordCustomIdV1", false, id))
  ];
}

const cases = [
  ...runCreateCases(),
  ...planCreateCases(),
  ...runRecordCases(),
  ...nativeEventCases(),
  ...boardCases(),
  ...wsFrameCases(),
  ...discordCases()
];

let failures = 0;
for (const tc of cases) {
  const validate = tc.def
    ? ajv.getSchema(`https://ahub.bobocai.win/schemas/${tc.schema}#/$defs/${tc.def}`)
    : validators[tc.schema];
  if (!validate) {
    failures++;
    console.error(`FAIL [${tc.name}]: schema not found (${tc.schema}${tc.def ? `#/$defs/${tc.def}` : ""})`);
    continue;
  }
  const ok = validate(tc.payload);
  if (ok !== tc.valid) {
    failures++;
    console.error(`FAIL [${tc.name}]: expected valid=${tc.valid}, got ${ok}`, validate.errors);
  }
}

if (failures > 0) {
  process.exit(1);
}

console.log(`SCHEMA_VALIDATION_PASSED (${files.length} schemas, ${cases.length} cases)`);
