import {
  ACTOR_PROFILE_RE,
  AGENT_NAME_RE,
  BOARD_TOPIC_ID_RE,
  EFFORT_LEVELS,
  MAX_SCHEDULE_SEC,
  MIN_SCHEDULE_SEC,
  NODE_ID_RE,
  PLAN_KEY_RE,
  RUN_ID_RE
} from "@ahub/contracts";
import { validateResultSchemaDefinition } from "../../json-schema-subset";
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
  type NotifyPolicy
} from "../../types";
import { parseRunLabels, parseScheduledAtIso } from "../runs/schema";

const EFFORTS = new Set<EffortLevel>(EFFORT_LEVELS);

export interface ParsedPlanNodeSpec {
  key: string;
  nodeId: string;
  workdir: string;
  agent: AgentName;
  model: string;
  effort: EffortLevel;
  sandbox: boolean;
  timeoutSec: number;
  prompt: string;
  title?: string;
  dependsOn: string[];
  scheduledAt?: string;
  inSec?: number;
  priorityOrder?: number;
  labels: Record<string, string>;
  resultSchema?: Record<string, unknown>;
  notify: NotifyPolicy;
}

export interface ParsedCreatePlan {
  idempotencyKey?: string;
  boardTopicId?: string;
  actorProfile: string;
  parentRunId?: string;
  nodes: ParsedPlanNodeSpec[];
}

export function parseCreatePlanRequest(raw: unknown, nowMs = Date.now()): ParsedCreatePlan {
  const obj = asRecord(raw, "CreatePlanRequest");
  rejectUnknownKeys(
    obj,
    ["idempotency_key", "board_topic_id", "actor_profile", "parent_run_id", "nodes"],
    "CreatePlanRequest"
  );

  const idempotencyKey = asOptionalString(obj, "idempotency_key", 128);
  if (idempotencyKey !== undefined && idempotencyKey.length < 8) {
    throw new HubError(400, "BAD_REQUEST", "idempotency_key must have length >= 8.");
  }

  const boardTopicId = asOptionalString(obj, "board_topic_id", 64);
  if (boardTopicId !== undefined && !BOARD_TOPIC_ID_RE.test(boardTopicId)) {
    throw new HubError(400, "BAD_REQUEST", "Invalid board_topic_id format.");
  }

  const actorProfileRaw = asOptionalString(obj, "actor_profile", 40);
  if (
    actorProfileRaw !== undefined &&
    (codePointLength(actorProfileRaw) < 1 ||
      codePointLength(actorProfileRaw) > 40 ||
      !ACTOR_PROFILE_RE.test(actorProfileRaw))
  ) {
    throw new HubError(400, "BAD_REQUEST", "Invalid actor_profile format.");
  }
  const actorProfile = actorProfileRaw ?? "";

  const parentRunId = asOptionalString(obj, "parent_run_id");
  if (parentRunId !== undefined && !RUN_ID_RE.test(parentRunId)) {
    throw new HubError(400, "BAD_REQUEST", "Invalid parent_run_id format.");
  }

  const rawNodes = obj["nodes"];
  if (!Array.isArray(rawNodes) || rawNodes.length < 1 || rawNodes.length > 20) {
    throw new HubError(400, "BAD_REQUEST", "nodes must be an array of 1..20 plan node specs.");
  }

  const seenKeys = new Set<string>();
  const nodes: ParsedPlanNodeSpec[] = [];
  let totalEdges = 0;

  for (let i = 0; i < rawNodes.length; i++) {
    const ctxLabel = `nodes[${i}]`;
    const nObj = asRecord(rawNodes[i], ctxLabel);
    rejectUnknownKeys(
      nObj,
      [
        "key",
        "node_id",
        "workdir",
        "agent",
        "model",
        "effort",
        "sandbox",
        "timeout_sec",
        "prompt",
        "title",
        "depends_on",
        "scheduled_at",
        "in_sec",
        "priority_order",
        "labels",
        "result_schema",
        "notify"
      ],
      ctxLabel
    );

    const key = asRequiredString(nObj, "key", 1, 64);
    if (!PLAN_KEY_RE.test(key)) {
      throw new HubError(400, "BAD_REQUEST", `Invalid plan node key '${key}' in ${ctxLabel}.`);
    }
    if (seenKeys.has(key)) {
      throw new HubError(400, "BAD_REQUEST", `Duplicate plan node key '${key}'.`);
    }
    seenKeys.add(key);

    const nodeId = asRequiredString(nObj, "node_id", 1, 64);
    if (!NODE_ID_RE.test(nodeId)) {
      throw new HubError(400, "BAD_REQUEST", `Invalid node_id '${nodeId}' in ${ctxLabel}.`);
    }

    const workdir = asRequiredString(nObj, "workdir", 1, 512);
    const agentRaw = asRequiredString(nObj, "agent", 1);
    if (!AGENT_NAME_RE.test(agentRaw)) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        `Invalid agent '${agentRaw}' in ${ctxLabel}: must match ${AGENT_NAME_RE.source}.`
      );
    }
    const agent: AgentName = agentRaw;

    const model = asOptionalString(nObj, "model", 128) ?? "";
    const effortRaw = asOptionalString(nObj, "effort") ?? "";
    if (effortRaw !== "" && !EFFORTS.has(effortRaw as EffortLevel)) {
      throw new HubError(400, "BAD_REQUEST", `Unsupported effort '${effortRaw}' in ${ctxLabel}.`);
    }
    const effort = effortRaw as EffortLevel;
    const sandbox = asOptionalBoolean(nObj, "sandbox") ?? true;
    const timeoutSec = asOptionalInt(nObj, "timeout_sec", 10, 7200) ?? 900;
    const prompt = asRequiredString(nObj, "prompt", 1, 200000);
    const title = asOptionalString(nObj, "title", 160);

    const dependsOn: string[] = [];
    if (nObj["depends_on"] !== undefined) {
      if (!Array.isArray(nObj["depends_on"])) {
        throw new HubError(400, "BAD_REQUEST", `${ctxLabel}.depends_on must be an array.`);
      }
      if (nObj["depends_on"].length > 10) {
        throw new HubError(400, "BAD_REQUEST", `${ctxLabel}.depends_on exceeds maxItems 10.`);
      }
      const seenDeps = new Set<string>();
      for (const dep of nObj["depends_on"]) {
        if (typeof dep !== "string" || (!PLAN_KEY_RE.test(dep) && !RUN_ID_RE.test(dep))) {
          throw new HubError(
            400,
            "BAD_REQUEST",
            `Invalid dependency '${String(dep)}' in ${ctxLabel}.depends_on.`
          );
        }
        if (seenDeps.has(dep)) {
          throw new HubError(
            400,
            "BAD_REQUEST",
            `Duplicate dependency '${dep}' in ${ctxLabel}.depends_on.`
          );
        }
        seenDeps.add(dep);
        dependsOn.push(dep);
      }
      totalEdges += dependsOn.length;
      if (totalEdges > 60) {
        throw new HubError(400, "BAD_REQUEST", "Total dependency edges across plan nodes exceeds 60.");
      }
    }

    if (nObj["scheduled_at"] !== undefined && nObj["in_sec"] !== undefined) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        `${ctxLabel} cannot specify both scheduled_at and in_sec.`
      );
    }

    const scheduledAtRaw = asOptionalString(nObj, "scheduled_at", 64);
    const inSec = asOptionalInt(nObj, "in_sec", MIN_SCHEDULE_SEC, MAX_SCHEDULE_SEC);
    let scheduledAt: string | undefined;
    if (scheduledAtRaw !== undefined) {
      scheduledAt = parseScheduledAtIso(scheduledAtRaw, nowMs);
    } else if (inSec !== undefined) {
      scheduledAt = new Date(nowMs + inSec * 1000).toISOString();
    }

    const priorityOrder = asOptionalNumber(nObj, "priority_order");
    const labels =
      nObj["labels"] !== undefined ? parseRunLabels(nObj["labels"], `${ctxLabel}.labels`) : {};
    const resultSchema =
      nObj["result_schema"] !== undefined
        ? validateResultSchemaDefinition(nObj["result_schema"])
        : undefined;
    const notify = parseNotifyPolicyField(nObj["notify"]);

    nodes.push({
      key,
      nodeId,
      workdir,
      agent,
      model,
      effort,
      sandbox,
      timeoutSec,
      prompt,
      title,
      dependsOn,
      scheduledAt,
      inSec,
      priorityOrder,
      labels,
      resultSchema,
      notify
    });
  }

  return {
    idempotencyKey,
    boardTopicId,
    actorProfile,
    parentRunId,
    nodes
  };
}

export interface ParsedRetryRun {
  idempotencyKey?: string;
  model?: string;
  effort?: EffortLevel;
  timeoutSec?: number;
  actorProfile?: string;
}

export function parseRetryRunRequest(raw: unknown): ParsedRetryRun {
  if (raw === undefined || raw === null) {
    return {};
  }
  const obj = asRecord(raw, "RetryRunRequest");
  rejectUnknownKeys(
    obj,
    ["idempotency_key", "model", "effort", "timeout_sec", "actor_profile"],
    "RetryRunRequest"
  );

  const idempotencyKey = asOptionalString(obj, "idempotency_key", 128);
  if (idempotencyKey !== undefined && idempotencyKey.length < 8) {
    throw new HubError(400, "BAD_REQUEST", "idempotency_key must have length >= 8.");
  }

  const model = asOptionalString(obj, "model", 128);
  const effortRaw = asOptionalString(obj, "effort");
  let effort: EffortLevel | undefined;
  if (effortRaw !== undefined) {
    if (!EFFORTS.has(effortRaw as EffortLevel)) {
      throw new HubError(400, "BAD_REQUEST", `Unsupported effort '${effortRaw}'.`);
    }
    effort = effortRaw as EffortLevel;
  }
  const timeoutSec = asOptionalInt(obj, "timeout_sec", 10, 7200);
  const actorProfile = asOptionalString(obj, "actor_profile", 40);
  if (
    actorProfile !== undefined &&
    (codePointLength(actorProfile) < 1 ||
      codePointLength(actorProfile) > 40 ||
      !ACTOR_PROFILE_RE.test(actorProfile))
  ) {
    throw new HubError(400, "BAD_REQUEST", "Invalid actor_profile format.");
  }

  return {
    idempotencyKey,
    model,
    effort,
    timeoutSec,
    actorProfile
  };
}
