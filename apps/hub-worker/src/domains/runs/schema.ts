import {
  ACTOR_PROFILE_RE,
  AGENT_NAME_RE,
  BOARD_TOPIC_ID_RE,
  EFFORT_LEVELS,
  MAX_RUN_LABEL_FILTERS,
  MAX_RUN_LABEL_VALUE_CHARS,
  MAX_RUN_LABELS,
  MAX_SCHEDULE_SEC,
  MIN_SCHEDULE_SEC,
  NODE_ID_RE,
  PLAN_ID_RE,
  RFC3339_DATE_TIME_RE,
  RUN_ID_RE,
  RUN_LABEL_KEY_RE,
  RUN_LABEL_VALUE_RE,
  RUN_STATUSES as RUN_STATUS_LIST,
  THREAD_ID_RE
} from "@ahub/contracts";
import { validateResultSchemaDefinition } from "../../json-schema-subset";
import { redactSecrets } from "../../redact";
import { codePointLength } from "../../shared/ids";
import {
  asOptionalBoolean,
  asOptionalInt,
  asOptionalNumber,
  asOptionalString,
  asRecord,
  asRequiredString,
  parseNotifyPolicyField,
  rejectUnknownKeys
} from "../../shared/json";
import {
  type AgentName,
  type EffortLevel,
  HubError,
  type NotifyPolicy,
  type RunStatus
} from "../../types";

const EFFORTS = new Set<EffortLevel>(EFFORT_LEVELS);
const RUN_STATUSES = new Set<RunStatus>(RUN_STATUS_LIST);

export function parseScheduledAtIso(raw: string, nowMs = Date.now()): string {
  const m = RFC3339_DATE_TIME_RE.exec(raw);
  if (!m) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      "scheduled_at must be a valid RFC 3339 UTC/offset timestamp."
    );
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    throw new HubError(400, "BAD_REQUEST", "scheduled_at contains an invalid calendar date or time.");
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new HubError(400, "BAD_REQUEST", "scheduled_at must be a valid RFC 3339 timestamp.");
  }
  const minMs = nowMs + (MIN_SCHEDULE_SEC * 1000 - 500);
  const maxMs = nowMs + MAX_SCHEDULE_SEC * 1000;
  if (ms < minMs || ms > maxMs) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      `scheduled_at must be between +${MIN_SCHEDULE_SEC}s and +${MAX_SCHEDULE_SEC}s from now.`
    );
  }
  return new Date(ms).toISOString();
}

export function parseRunLabels(raw: unknown, fieldName = "labels"): Record<string, string> {
  const obj = asRecord(raw, fieldName);
  const entries = Object.entries(obj);
  if (entries.length > MAX_RUN_LABELS) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      `Field '${fieldName}' exceeds maxProperties ${MAX_RUN_LABELS}.`
    );
  }
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    const kLen = codePointLength(k);
    if (kLen < 1 || kLen > 64 || !RUN_LABEL_KEY_RE.test(k)) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        `Invalid label key '${k}' in '${fieldName}': must match ^[a-z0-9][a-z0-9._/-]{0,63}$.`
      );
    }
    if (k.startsWith("ahub.")) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        `Label key '${k}' uses reserved 'ahub.' prefix.`
      );
    }
    if (typeof v !== "string") {
      throw new HubError(400, "BAD_REQUEST", `Label '${k}' value must be a string.`);
    }
    if (!RUN_LABEL_VALUE_RE.test(v)) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        `Label '${k}' value contains forbidden control characters.`
      );
    }
    if (codePointLength(v) > MAX_RUN_LABEL_VALUE_CHARS) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        `Label '${k}' value exceeds max length ${MAX_RUN_LABEL_VALUE_CHARS}.`
      );
    }
    const clean = redactSecrets(v);
    if (codePointLength(clean) > MAX_RUN_LABEL_VALUE_CHARS) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        `Label '${k}' value exceeds max length ${MAX_RUN_LABEL_VALUE_CHARS} after redaction.`
      );
    }
    Object.defineProperty(out, k, {
      value: clean,
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return out;
}

export function parseRunLabelFilters(
  rawFilters: string[]
): Array<{ key: string; value: string }> {
  if (rawFilters.length > MAX_RUN_LABEL_FILTERS) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      `Query 'label' exceeds max filter count ${MAX_RUN_LABEL_FILTERS}.`
    );
  }
  const out: Array<{ key: string; value: string }> = [];
  for (const raw of rawFilters) {
    const eqIdx = raw.indexOf("=");
    if (eqIdx <= 0) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        "Query 'label' filter must use 'key=value' format."
      );
    }
    const key = raw.slice(0, eqIdx);
    const value = raw.slice(eqIdx + 1);
    const kLen = codePointLength(key);
    if (kLen < 1 || kLen > 64 || !RUN_LABEL_KEY_RE.test(key)) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        `Invalid label filter key '${key}': must match ^[a-z0-9][a-z0-9._/-]{0,63}$.`
      );
    }
    if (!RUN_LABEL_VALUE_RE.test(value) || codePointLength(value) > MAX_RUN_LABEL_VALUE_CHARS) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        `Invalid label filter value for '${key}'.`
      );
    }
    out.push({ key, value });
  }
  return out;
}

export interface ParsedCreateRun {
  threadId?: string;
  nodeId?: string;
  workdir?: string;
  agent?: AgentName;
  model: string;
  effort: EffortLevel;
  sandbox: boolean;
  timeoutSec: number;
  prompt: string;
  title?: string;
  parentRunId?: string;
  idempotencyKey?: string;
  dependsOn?: string[];
  scheduledAt?: string;
  boardTopicId?: string;
  actorProfile?: string;
  labels?: Record<string, string>;
  resultSchema?: Record<string, unknown>;
  notify: NotifyPolicy;
}

export function parseCreateRunRequest(raw: unknown, nowMs = Date.now()): ParsedCreateRun {
  const obj = asRecord(raw, "CreateRunRequest");
  rejectUnknownKeys(
    obj,
    [
      "thread_id",
      "node_id",
      "workdir",
      "agent",
      "model",
      "effort",
      "sandbox",
      "timeout_sec",
      "prompt",
      "title",
      "parent_run_id",
      "idempotency_key",
      "depends_on",
      "scheduled_at",
      "board_topic_id",
      "actor_profile",
      "labels",
      "result_schema",
      "notify"
    ],
    "CreateRunRequest"
  );

  const threadId = asOptionalString(obj, "thread_id");
  if (threadId !== undefined && !THREAD_ID_RE.test(threadId)) {
    throw new HubError(400, "BAD_REQUEST", "Invalid thread_id format.");
  }

  const nodeId = asOptionalString(obj, "node_id", 64);
  if (nodeId !== undefined && !NODE_ID_RE.test(nodeId)) {
    throw new HubError(400, "BAD_REQUEST", "Invalid node_id format.");
  }

  const workdir = asOptionalString(obj, "workdir", 512);
  if (workdir !== undefined && workdir.length < 1) {
    throw new HubError(400, "BAD_REQUEST", "workdir must not be empty.");
  }

  const agentRaw = asOptionalString(obj, "agent");
  let agent: AgentName | undefined;
  if (agentRaw !== undefined) {
    if (!AGENT_NAME_RE.test(agentRaw)) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        `Invalid agent '${agentRaw}': must match ${AGENT_NAME_RE.source}.`
      );
    }
    agent = agentRaw;
  }

  if (threadId === undefined && (!nodeId || !workdir || !agent)) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      "node_id, workdir, and agent are required when thread_id is omitted."
    );
  }

  const model = asOptionalString(obj, "model", 128) ?? "";
  const effortRaw = asOptionalString(obj, "effort") ?? "";
  if (effortRaw !== "" && !EFFORTS.has(effortRaw as EffortLevel)) {
    throw new HubError(400, "BAD_REQUEST", `Unsupported effort '${effortRaw}'.`);
  }
  const effort = effortRaw as EffortLevel;
  const sandbox = asOptionalBoolean(obj, "sandbox") ?? true;
  const timeoutSec = asOptionalInt(obj, "timeout_sec", 10, 7200) ?? 900;
  const prompt = asRequiredString(obj, "prompt", 1, 200000);
  const title = asOptionalString(obj, "title", 160);

  const parentRunId = asOptionalString(obj, "parent_run_id");
  if (parentRunId !== undefined && !RUN_ID_RE.test(parentRunId)) {
    throw new HubError(400, "BAD_REQUEST", "Invalid parent_run_id format.");
  }

  const idempotencyKey = asOptionalString(obj, "idempotency_key", 128);
  if (idempotencyKey !== undefined && idempotencyKey.length < 8) {
    throw new HubError(400, "BAD_REQUEST", "idempotency_key must have length >= 8.");
  }

  let dependsOn: string[] | undefined;
  if (obj["depends_on"] !== undefined) {
    if (!Array.isArray(obj["depends_on"])) {
      throw new HubError(400, "BAD_REQUEST", "depends_on must be an array.");
    }
    if (obj["depends_on"].length > 10) {
      throw new HubError(400, "BAD_REQUEST", "depends_on exceeds maxItems 10.");
    }
    const seen = new Set<string>();
    dependsOn = [];
    for (const item of obj["depends_on"]) {
      if (typeof item !== "string" || !RUN_ID_RE.test(item)) {
        throw new HubError(400, "BAD_REQUEST", "depends_on items must be valid run_... IDs.");
      }
      if (seen.has(item)) {
        throw new HubError(400, "BAD_REQUEST", `Duplicate run ID '${item}' in depends_on.`);
      }
      seen.add(item);
      dependsOn.push(item);
    }
  }

  const scheduledAtRaw = asOptionalString(obj, "scheduled_at", 64);
  const scheduledAt =
    scheduledAtRaw !== undefined ? parseScheduledAtIso(scheduledAtRaw, nowMs) : undefined;

  const boardTopicId = asOptionalString(obj, "board_topic_id", 64);
  if (boardTopicId !== undefined && !BOARD_TOPIC_ID_RE.test(boardTopicId)) {
    throw new HubError(400, "BAD_REQUEST", "Invalid board_topic_id format.");
  }

  const actorProfile = asOptionalString(obj, "actor_profile", 40);
  if (
    actorProfile !== undefined &&
    (codePointLength(actorProfile) < 1 ||
      codePointLength(actorProfile) > 40 ||
      !ACTOR_PROFILE_RE.test(actorProfile))
  ) {
    throw new HubError(400, "BAD_REQUEST", "Invalid actor_profile format.");
  }

  const labels = obj["labels"] !== undefined ? parseRunLabels(obj["labels"]) : undefined;
  const resultSchema =
    obj["result_schema"] !== undefined
      ? validateResultSchemaDefinition(obj["result_schema"])
      : undefined;

  const notify = parseNotifyPolicyField(obj["notify"]);

  return {
    threadId,
    nodeId,
    workdir,
    agent,
    model,
    effort,
    sandbox,
    timeoutSec,
    prompt,
    title,
    parentRunId,
    idempotencyKey,
    dependsOn,
    scheduledAt,
    boardTopicId,
    actorProfile,
    labels,
    resultSchema,
    notify
  };
}

export function parseListRunsQuery(searchParams: URLSearchParams): {
  nodeId?: string;
  threadId?: string;
  status?: RunStatus;
  rootRunId?: string;
  planId?: string;
  boardTopicId?: string;
  labels?: Array<{ key: string; value: string }>;
  limit: number;
} {
  const nodeId = searchParams.get("node_id")?.trim() || undefined;
  const threadId = searchParams.get("thread_id")?.trim() || undefined;
  const statusRaw = searchParams.get("status")?.trim() || undefined;
  let status: RunStatus | undefined;
  if (statusRaw !== undefined) {
    if (!RUN_STATUSES.has(statusRaw as RunStatus)) {
      throw new HubError(400, "BAD_REQUEST", `Invalid run status '${statusRaw}'.`);
    }
    status = statusRaw as RunStatus;
  }
  const rootRunId = searchParams.get("root_run_id")?.trim() || undefined;
  const planId = searchParams.get("plan_id")?.trim() || undefined;
  if (planId !== undefined && !PLAN_ID_RE.test(planId)) {
    throw new HubError(400, "BAD_REQUEST", "Invalid plan_id format.");
  }
  const boardTopicId = searchParams.get("board_topic_id")?.trim() || undefined;
  if (boardTopicId !== undefined && !BOARD_TOPIC_ID_RE.test(boardTopicId)) {
    throw new HubError(400, "BAD_REQUEST", "Invalid board_topic_id format.");
  }
  const labels = parseRunLabelFilters(searchParams.getAll("label"));
  const limitRaw = searchParams.get("limit")?.trim();
  let limit = 50;
  if (limitRaw !== undefined && limitRaw !== "") {
    if (!/^-?\d+$/.test(limitRaw)) {
      throw new HubError(400, "BAD_REQUEST", "Query 'limit' must be an integer.");
    }
    const parsed = Number.parseInt(limitRaw, 10);
    if (!Number.isSafeInteger(parsed)) {
      throw new HubError(400, "BAD_REQUEST", "Query 'limit' must be a finite integer.");
    }
    limit = Math.min(Math.max(parsed, 1), 200);
  }
  return {
    nodeId,
    threadId,
    status,
    rootRunId,
    planId,
    boardTopicId,
    ...(labels.length > 0 ? { labels } : {}),
    limit
  };
}

export function parseHeartbeatRequest(raw: unknown): { leaseOwner: string } {
  const obj = asRecord(raw, "HeartbeatRequest");
  rejectUnknownKeys(obj, ["lease_owner"], "HeartbeatRequest");
  return { leaseOwner: asRequiredString(obj, "lease_owner", 4, 256) };
}

export interface ApprovalCheckpointInput {
  leaseOwner: string;
  remoteControlUrl: string;
  nativeSessionId?: string;
  resolvedModel: string;
  resolvedEffort: string;
  summary: string;
  outputMd: string;
  outputBytes: number;
  durationMs: number;
}

export function parseApprovalCheckpointRequest(raw: unknown): ApprovalCheckpointInput {
  const obj = asRecord(raw, "ApprovalCheckpointRequest");
  rejectUnknownKeys(
    obj,
    [
      "lease_owner",
      "remote_control_url",
      "native_session_id",
      "resolved_model",
      "resolved_effort",
      "summary",
      "output_md",
      "output_bytes",
      "duration_ms"
    ],
    "ApprovalCheckpointRequest"
  );
  const leaseOwner = asRequiredString(obj, "lease_owner", 1, 256);
  const remoteControlUrl = asOptionalString(obj, "remote_control_url", 2048) ?? "";
  const nativeSessionId = asOptionalString(obj, "native_session_id", 256);
  const resolvedModel = asOptionalString(obj, "resolved_model", 256) ?? "";
  const resolvedEffort = asOptionalString(obj, "resolved_effort", 64) ?? "";
  const summary = asOptionalString(obj, "summary", 16384) ?? "";
  const outputMd = asOptionalString(obj, "output_md") ?? "";
  const outputBytes =
    asOptionalInt(obj, "output_bytes", 0, 100_000_000) ??
    new TextEncoder().encode(outputMd).length;
  const durationMs = asOptionalInt(obj, "duration_ms", 0, 86_400_000) ?? 0;
  return {
    leaseOwner,
    remoteControlUrl,
    nativeSessionId,
    resolvedModel,
    resolvedEffort,
    summary,
    outputMd,
    outputBytes,
    durationMs
  };
}

export interface ResolveRunInput {
  summary?: string;
}

export function parseResolveRunRequest(raw: unknown): ResolveRunInput {
  if (raw === undefined || raw === null) {
    return {};
  }
  const obj = asRecord(raw, "ResolveRunRequest");
  rejectUnknownKeys(obj, ["summary"], "ResolveRunRequest");
  const summary = asOptionalString(obj, "summary", 4096);
  return { summary };
}

export function parseCompleteRequest(raw: unknown): {
  leaseOwner: string;
  status: "done" | "failed" | "cancelled";
  nativeSessionId?: string;
  resolvedModel: string;
  resolvedEffort: string;
  summary: string;
  outputMd: string;
  outputBytes: number;
  durationMs: number;
  errorCode: string;
  errorMessage: string;
  hasResult: boolean;
  result?: unknown;
  resultError: string;
} {
  const obj = asRecord(raw, "CompleteRunRequest");
  rejectUnknownKeys(
    obj,
    [
      "lease_owner",
      "status",
      "native_session_id",
      "resolved_model",
      "resolved_effort",
      "summary",
      "output_md",
      "output_bytes",
      "duration_ms",
      "error_code",
      "error_message",
      "result",
      "result_error"
    ],
    "CompleteRunRequest"
  );
  const leaseOwner = asRequiredString(obj, "lease_owner", 4, 256);
  const statusRaw = asRequiredString(obj, "status");
  if (statusRaw !== "done" && statusRaw !== "failed" && statusRaw !== "cancelled") {
    throw new HubError(400, "BAD_REQUEST", `Invalid completion status '${statusRaw}'.`);
  }
  const nativeSessionId = asOptionalString(obj, "native_session_id", 256);
  const resolvedModel = asOptionalString(obj, "resolved_model", 256) ?? "";
  const resolvedEffort = asOptionalString(obj, "resolved_effort", 64) ?? "";
  const summary = asOptionalString(obj, "summary", 8192) ?? "";
  const outputMd = asOptionalString(obj, "output_md") ?? "";
  const outputBytes =
    asOptionalInt(obj, "output_bytes", 0, 100_000_000) ??
    new TextEncoder().encode(outputMd).length;
  const durationMs = asOptionalInt(obj, "duration_ms", 0, 86_400_000) ?? 0;
  const errorCode = asOptionalString(obj, "error_code", 128) ?? "";
  const errorMessage = asOptionalString(obj, "error_message", 4096) ?? "";
  const hasResult =
    Object.prototype.hasOwnProperty.call(obj, "result") && obj["result"] !== undefined;
  const result = hasResult ? obj["result"] : undefined;
  const resultError = asOptionalString(obj, "result_error", 4096) ?? "";
  return {
    leaseOwner,
    status: statusRaw,
    nativeSessionId,
    resolvedModel,
    resolvedEffort,
    summary,
    outputMd,
    outputBytes,
    durationMs,
    errorCode,
    errorMessage,
    hasResult,
    result,
    resultError
  };
}

export function parsePatchRunRequest(raw: unknown): {
  nodeId?: string;
  workdir?: string;
  model?: string;
  effort?: EffortLevel;
  priorityOrder?: number;
} {
  const obj = asRecord(raw, "PatchRunRequest");
  rejectUnknownKeys(
    obj,
    ["node_id", "workdir", "model", "effort", "priority_order"],
    "PatchRunRequest"
  );
  const nodeId = asOptionalString(obj, "node_id", 64);
  if (nodeId !== undefined && !NODE_ID_RE.test(nodeId)) {
    throw new HubError(400, "BAD_REQUEST", "Invalid node_id format.");
  }
  const workdir = asOptionalString(obj, "workdir", 512);
  const model = asOptionalString(obj, "model", 128);
  const effortRaw = asOptionalString(obj, "effort");
  let effort: EffortLevel | undefined;
  if (effortRaw !== undefined) {
    if (!EFFORTS.has(effortRaw as EffortLevel)) {
      throw new HubError(400, "BAD_REQUEST", `Invalid effort '${effortRaw}'.`);
    }
    effort = effortRaw as EffortLevel;
  }
  const priorityOrder = asOptionalNumber(obj, "priority_order");
  return { nodeId, workdir, model, effort, priorityOrder };
}

export function parseReorderRunsRequest(raw: unknown): {
  nodeId: string;
  orderedRunIds: string[];
} {
  const obj = asRecord(raw, "ReorderRunsRequest");
  rejectUnknownKeys(obj, ["node_id", "ordered_run_ids"], "ReorderRunsRequest");
  const nodeId = asRequiredString(obj, "node_id", 1, 64);
  if (!Array.isArray(obj["ordered_run_ids"])) {
    throw new HubError(400, "BAD_REQUEST", "ordered_run_ids must be an array.");
  }
  const orderedRunIds: string[] = [];
  const seen = new Set<string>();
  for (const id of obj["ordered_run_ids"]) {
    if (typeof id !== "string" || !RUN_ID_RE.test(id)) {
      throw new HubError(400, "BAD_REQUEST", "ordered_run_ids must contain valid run IDs.");
    }
    if (seen.has(id)) {
      throw new HubError(400, "BAD_REQUEST", `Duplicate run_id '${id}' in ordered_run_ids.`);
    }
    seen.add(id);
    orderedRunIds.push(id);
  }
  return { nodeId, orderedRunIds };
}

export function parseCancelRunRequest(raw: unknown): {
  cascade: boolean;
  reason: string;
} {
  if (raw === undefined || raw === null) {
    return { cascade: false, reason: "Cancelled by user" };
  }
  const obj = asRecord(raw, "CancelRunRequest");
  rejectUnknownKeys(obj, ["cascade", "reason"], "CancelRunRequest");
  return {
    cascade: asOptionalBoolean(obj, "cascade") ?? false,
    reason: asOptionalString(obj, "reason", 512) ?? "Cancelled by user"
  };
}
