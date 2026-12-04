import {
  ensureBoardChannelAllowed,
  ensureNodeAllowedForClient,
  ensureRunAccessible,
  isNodeVisibleToPrincipal
} from "../../auth";
import { deepEqualJson, validateValueAgainstSchema } from "../../json-schema-subset";
import { buildPromptPreview, redactJsonValue, redactSecrets } from "../../redact";
import {
  assertNodeAllowsAgent,
  deriveThreadTitle,
  HUB_RUN_EVENT_SEQ_BASE,
  makeInsertHubRunEventStmt,
  makeRecalcNodeActiveRunsStmt,
  type NodeRow,
  parseNodeCapabilitiesJson,
  resolveWorkspace,
  type RunRow,
  type ThreadRow
} from "../../shared/db-helpers";
import {
  codePointLength,
  newId,
  nowIso,
  sanitizeTailPreview,
  truncateUtf8Bytes,
  utf8ByteLength
} from "../../shared/ids";
import {
  normalizeLocalFileMarkdownLinks,
  truncateMarkdownSafe
} from "../../shared/notify-formatting";
import {
  parseJsonObject,
  parseNullableJsonObject,
  parseNullableRedactedJsonValue,
  parseRunLabelsJson,
  parseWorkspaces
} from "../../shared/json";
import {
  type AgentName,
  type ApiScope,
  type AuthPrincipal,
  type BlockedReason,
  type DeliveriesSummary,
  type EffortLevel,
  type Env,
  HubError,
  type NodeStatus,
  type RunEventInput,
  type RunEventKind,
  type RunEventRecord,
  type RunRecord,
  type RunStatus
} from "../../types";
import { postSystemRunHandoffToBoard, type SystemRunHandoffResult } from "../board/repo";
import {
  assertExplicitNotifyChannelAllowed,
  enqueueDiscordCardSync,
  enqueueRunNotificationIfNeeded,
  getDeliveriesSummaryMap
} from "../notifications/repo";
import type { ApprovalCheckpointInput, ParsedCreateRun, ResolveRunInput } from "./schema";

const MAX_OUTPUT_MD_BYTES = 900 * 1024;
const MAX_RESULT_JSON_BYTES = 65536;

export type RunPromptMode = "preview" | "full_redacted" | "raw" | "none";

function basenameOf(p: string): string {
  const cleaned = p.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

export async function ensureThreadAccessible(
  db: D1Database,
  principal: AuthPrincipal,
  thread: { id: string; node_id: string }
): Promise<void> {
  if (principal.scope === "admin") return;
  ensureNodeAllowedForClient(principal, thread.node_id);
  if (principal.keyId) {
    const owned = await db
      .prepare(`SELECT 1 AS ok FROM runs WHERE thread_id = ?1 AND created_by_key_id = ?2 LIMIT 1`)
      .bind(thread.id, principal.keyId)
      .first<{ ok: number }>();
    if (!owned) {
      throw new HubError(403, "FORBIDDEN_SCOPE", "Client key cannot access another key's thread.");
    }
  }
}

export async function ensureParentRunDelegatable(
  db: D1Database,
  principal: AuthPrincipal,
  parent: { node_id: string; created_by_key_id: string | null }
): Promise<void> {
  if (principal.scope === "admin") return;
  ensureNodeAllowedForClient(principal, parent.node_id);
  if (parent.created_by_key_id !== null && parent.created_by_key_id !== principal.keyId) {
    const owner = await db
      .prepare(`SELECT scope FROM api_keys WHERE id = ?1 LIMIT 1`)
      .bind(parent.created_by_key_id)
      .first<{ scope: ApiScope }>();
    if (!owner || owner.scope !== "admin") {
      throw new HubError(
        403,
        "FORBIDDEN_SCOPE",
        "Client key cannot delegate from a parent run created by another client key."
      );
    }
  }
}

export async function assertNoDelegationCycle(
  db: D1Database,
  parentRunId: string,
  targetNodeId: string,
  targetWorkdir: string
): Promise<void> {
  const cycleHit = await db
    .prepare(
      `WITH RECURSIVE ancestors(id, parent_run_id, node_id, workdir) AS (
         SELECT id, parent_run_id, node_id, workdir FROM runs WHERE id = ?1
         UNION ALL
         SELECT r.id, r.parent_run_id, r.node_id, r.workdir
         FROM runs r JOIN ancestors a ON r.id = a.parent_run_id
       )
       SELECT id FROM ancestors WHERE node_id = ?2 AND workdir = ?3 LIMIT 1`
    )
    .bind(parentRunId, targetNodeId, targetWorkdir)
    .first<{ id: string }>();

  if (cycleHit) {
    throw new HubError(
      409,
      "DELEGATION_CYCLE_DETECTED",
      `Delegation to (${targetNodeId}, ${targetWorkdir}) forms a cycle with ancestor run '${cycleHit.id}'.`
    );
  }
}

export function deriveBlockedReason(
  status: RunStatus,
  scheduledAt: string | null | undefined,
  upstreamStatuses: ReadonlyArray<RunStatus | null>,
  nowIsoStr = nowIso()
): BlockedReason | null {
  if (status !== "waiting") {
    return null;
  }
  if (upstreamStatuses.some((s) => s === "failed")) {
    return "UPSTREAM_FAILED";
  }
  if (upstreamStatuses.some((s) => s === "cancelled")) {
    return "UPSTREAM_CANCELLED";
  }
  if (upstreamStatuses.some((s) => s !== "done")) {
    return "DEPENDENCY_PENDING";
  }
  if (scheduledAt && scheduledAt > nowIsoStr) {
    return "SCHEDULED";
  }
  if (scheduledAt) {
    return "SCHEDULED";
  }
  return "DEPENDENCY_PENDING";
}

export async function getRunDependencyInfoMap(
  db: D1Database,
  runIds: string[]
): Promise<Map<string, { dependsOnRunIds: string[]; upstreamStatuses: Array<RunStatus | null> }>> {
  const out = new Map<string, { dependsOnRunIds: string[]; upstreamStatuses: Array<RunStatus | null> }>();
  const uniqueIds = Array.from(new Set(runIds.filter((id) => Boolean(id))));
  if (uniqueIds.length === 0) {
    return out;
  }
  const chunkSize = 50;
  for (let i = 0; i < uniqueIds.length; i += chunkSize) {
    const chunk = uniqueIds.slice(i, i + chunkSize);
    const placeholders = chunk.map((_, idx) => `?${idx + 1}`).join(", ");
    const res = await db
      .prepare(
        `SELECT d.run_id, d.depends_on_run_id, up.status AS upstream_status
         FROM run_dependencies d
         LEFT JOIN runs up ON up.id = d.depends_on_run_id
         WHERE d.run_id IN (${placeholders})
         ORDER BY d.created_at ASC, d.depends_on_run_id ASC`
      )
      .bind(...chunk)
      .all<{ run_id: string; depends_on_run_id: string; upstream_status: RunStatus | null }>();
    for (const row of res.results ?? []) {
      let entry = out.get(row.run_id);
      if (!entry) {
        entry = { dependsOnRunIds: [], upstreamStatuses: [] };
        out.set(row.run_id, entry);
      }
      if (!entry.dependsOnRunIds.includes(row.depends_on_run_id)) {
        entry.dependsOnRunIds.push(row.depends_on_run_id);
        entry.upstreamStatuses.push(row.upstream_status ?? null);
      }
    }
  }
  return out;
}

export async function dependencySetsMatchWithRetryLineage(
  db: D1Database,
  expectedDepIds: readonly string[],
  actualDepIds: readonly string[]
): Promise<boolean> {
  const expectedUnique = Array.from(new Set(expectedDepIds));
  const actualUnique = Array.from(new Set(actualDepIds));
  if (expectedUnique.length !== actualUnique.length) {
    return false;
  }
  if (expectedUnique.length === 0) {
    return true;
  }

  const expectedSet = new Set(expectedUnique);
  const matchedExpected = new Set<string>();
  const unmatchedActual: string[] = [];

  for (const actualId of actualUnique) {
    if (expectedSet.has(actualId)) {
      matchedExpected.add(actualId);
    } else {
      unmatchedActual.push(actualId);
    }
  }

  if (unmatchedActual.length === 0) {
    return matchedExpected.size === expectedUnique.length;
  }

  const retryParentCache = new Map<string, string | null>();
  const visited = new Set<string>(unmatchedActual);
  let frontier = [...unmatchedActual];
  const chunkSize = 50;

  while (frontier.length > 0) {
    const toFetch = frontier.filter((id) => !retryParentCache.has(id));
    for (let i = 0; i < toFetch.length; i += chunkSize) {
      const chunk = toFetch.slice(i, i + chunkSize);
      const placeholders = chunk.map((_, idx) => `?${idx + 1}`).join(", ");
      const res = await db
        .prepare(`SELECT id, retry_of_run_id FROM runs WHERE id IN (${placeholders})`)
        .bind(...chunk)
        .all<{ id: string; retry_of_run_id: string | null }>();
      const foundIds = new Set<string>();
      for (const row of res.results ?? []) {
        retryParentCache.set(row.id, row.retry_of_run_id ?? null);
        foundIds.add(row.id);
      }
      for (const id of chunk) {
        if (!foundIds.has(id)) {
          retryParentCache.set(id, null);
        }
      }
    }

    const nextFrontier: string[] = [];
    for (const id of frontier) {
      const parentId = retryParentCache.get(id) ?? null;
      if (!parentId || visited.has(parentId)) {
        continue;
      }
      if (expectedSet.has(parentId)) {
        matchedExpected.add(parentId);
      } else {
        visited.add(parentId);
        nextFrontier.push(parentId);
      }
    }
    frontier = nextFrontier;
  }

  return matchedExpected.size === expectedUnique.length;
}

export function mapRunRow(
  row: RunRow,
  options: {
    view?: "summary" | "full" | "list";
    tailBytes?: number;
    promptMode?: RunPromptMode;
    webhookArmed?: boolean;
    deliveriesSummary?: DeliveriesSummary;
    dependsOnRunIds?: string[];
    blockedReason?: BlockedReason | null;
  } = {}
): RunRecord {
  const view = options.view ?? "summary";
  const tailBytes = options.tailBytes ?? 16384;
  const promptMode = options.promptMode ?? "preview";
  const scheduledAt = row.scheduled_at ?? null;
  const blockedReason =
    options.blockedReason !== undefined
      ? options.blockedReason
      : row.status === "waiting"
        ? scheduledAt && scheduledAt > nowIso()
          ? "SCHEDULED"
          : "DEPENDENCY_PENDING"
        : null;
  const record: RunRecord = {
    id: row.id,
    thread_id: row.thread_id,
    root_run_id: row.root_run_id,
    parent_run_id: row.parent_run_id,
    depth: row.depth,
    max_depth: row.max_depth,
    node_id: row.node_id,
    workdir: row.workdir,
    agent: row.agent,
    model: row.model,
    effort: row.effort,
    sandbox: row.sandbox === 1,
    timeout_sec: row.timeout_sec,
    status: row.status,
    plan_id: row.plan_id ?? null,
    plan_key: row.plan_key ?? null,
    scheduled_at: scheduledAt,
    retry_of_run_id: row.retry_of_run_id ?? null,
    actor_profile: row.actor_profile ?? "",
    board_topic_id: row.board_topic_id ?? null,
    depends_on_run_ids: options.dependsOnRunIds ?? [],
    blocked_reason: blockedReason,
    labels: parseRunLabelsJson(row.labels_json),
    result_schema: parseNullableJsonObject(row.result_schema_json),
    result: parseNullableRedactedJsonValue(row.result_json),
    priority_order: row.priority_order,
    resolved_model: row.resolved_model,
    resolved_effort: row.resolved_effort,
    native_session_id: row.native_session_id,
    remote_control_url: redactSecrets(row.remote_control_url),
    summary: redactSecrets(row.summary),
    output_bytes: row.output_bytes,
    error_code: row.error_code,
    error_message: redactSecrets(row.error_message),
    notify_status: row.notify_status,
    lease_expires_at: row.lease_expires_at,
    started_at: row.started_at,
    finished_at: row.finished_at,
    duration_ms: row.duration_ms,
    created_at: row.created_at,
    updated_at: row.updated_at
  };

  if (promptMode === "raw") {
    record.prompt = row.prompt;
  } else if (promptMode === "full_redacted") {
    record.prompt = redactSecrets(row.prompt);
  } else if (promptMode === "preview") {
    record.prompt = buildPromptPreview(row.prompt, 1200).promptPreview;
  }
  if (options.webhookArmed !== undefined) {
    record.webhook_armed = options.webhookArmed;
  }
  if (options.deliveriesSummary !== undefined) {
    record.deliveries_summary = options.deliveriesSummary;
  }
  if (view === "full") {
    record.output_md = redactSecrets(row.output_md);
    record.truncated = false;
  } else if (view === "summary") {
    const tail = sanitizeTailPreview(redactSecrets(row.output_md), tailBytes);
    record.output_preview = tail.preview;
    record.truncated = tail.truncated || row.output_bytes > tail.totalBytes;
  }
  return record;
}

export async function hydrateRunRecords(
  db: D1Database,
  rows: RunRow[],
  options: {
    view?: "summary" | "full" | "list";
    tailBytes?: number;
    promptMode?: RunPromptMode;
    includeDeliveries?: boolean;
    deliveriesSummaryMap?: Map<string, DeliveriesSummary>;
  } = {}
): Promise<RunRecord[]> {
  if (rows.length === 0) return [];
  const runIds = rows.map((r) => r.id);
  const [depInfoMap, deliveriesMap] = await Promise.all([
    getRunDependencyInfoMap(db, runIds),
    options.deliveriesSummaryMap
      ? Promise.resolve(options.deliveriesSummaryMap)
      : options.includeDeliveries
        ? getDeliveriesSummaryMap(db, "run", runIds)
        : Promise.resolve(new Map<string, DeliveriesSummary>())
  ]);
  const nowStr = nowIso();
  return rows.map((row) => {
    const depInfo = depInfoMap.get(row.id);
    const dependsOnRunIds = depInfo?.dependsOnRunIds ?? [];
    const blockedReason = deriveBlockedReason(
      row.status,
      row.scheduled_at,
      depInfo?.upstreamStatuses ?? [],
      nowStr
    );
    return mapRunRow(row, {
      view: options.view,
      tailBytes: options.tailBytes,
      promptMode: options.promptMode,
      deliveriesSummary: deliveriesMap.get(row.id),
      dependsOnRunIds,
      blockedReason
    });
  });
}

export async function hydrateRunRecord(
  db: D1Database,
  row: RunRow,
  options: {
    view?: "summary" | "full" | "list";
    tailBytes?: number;
    promptMode?: RunPromptMode;
    webhookArmed?: boolean;
    includeDeliveries?: boolean;
    deliveriesSummary?: DeliveriesSummary;
  } = {}
): Promise<RunRecord> {
  const deliveriesMap =
    options.deliveriesSummary !== undefined
      ? new Map([[row.id, options.deliveriesSummary]])
      : undefined;
  const [record] = await hydrateRunRecords(db, [row], {
    view: options.view,
    tailBytes: options.tailBytes,
    promptMode: options.promptMode,
    includeDeliveries: options.includeDeliveries,
    deliveriesSummaryMap: deliveriesMap
  });
  if (options.webhookArmed !== undefined) {
    record!.webhook_armed = options.webhookArmed;
  }
  return record!;
}

const WAKE_WAITING_CAS_SQL = `UPDATE runs
  SET status = 'queued',
      updated_at = ?1
  WHERE id = ?2
    AND status = 'waiting'
    AND (scheduled_at IS NULL OR scheduled_at <= ?1)
    AND NOT EXISTS (
      SELECT 1
      FROM run_dependencies d
      JOIN runs up ON up.id = d.depends_on_run_id
      WHERE d.run_id = runs.id
        AND up.status != 'done'
    )`;

export async function listDirectWaitingDependentsForRuns(
  db: D1Database,
  upstreamRunIds: string[]
): Promise<RunRow[]> {
  const uniqueIds = Array.from(new Set(upstreamRunIds.filter((id) => Boolean(id))));
  if (uniqueIds.length === 0) return [];
  const outById = new Map<string, RunRow>();
  const chunkSize = 50;
  for (let i = 0; i < uniqueIds.length; i += chunkSize) {
    const chunk = uniqueIds.slice(i, i + chunkSize);
    const placeholders = chunk.map((_, idx) => `?${idx + 1}`).join(", ");
    const res = await db
      .prepare(
        `SELECT DISTINCT r.*
         FROM run_dependencies d
         JOIN runs r ON r.id = d.run_id
         WHERE d.depends_on_run_id IN (${placeholders})
           AND r.status = 'waiting'
         ORDER BY r.priority_order ASC, r.created_at ASC`
      )
      .bind(...chunk)
      .all<RunRow>();
    for (const row of res.results ?? []) {
      outById.set(row.id, row);
    }
  }
  return Array.from(outById.values());
}

export async function wakeWaitingRunsIfReady(
  db: D1Database,
  runIds: readonly string[],
  now = nowIso()
): Promise<RunRow[]> {
  const wokenRuns: RunRow[] = [];
  for (const candId of runIds) {
    const casRes = await db.prepare(WAKE_WAITING_CAS_SQL).bind(now, candId).run();
    if ((casRes.meta.changes ?? 0) === 1) {
      await makeInsertHubRunEventStmt(
        db,
        candId,
        "status",
        { status: "queued", reason: "dependencies_satisfied" },
        now
      ).run();
      const fresh = await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(candId).first<RunRow>();
      if (fresh) {
        wokenRuns.push(fresh);
      }
    }
  }
  return wokenRuns;
}

export async function wakeReadyWaitingDependents(
  db: D1Database,
  completedRunId: string,
  now = nowIso()
): Promise<{ wokenRuns: RunRow[]; remainingWaitingRuns: RunRow[] }> {
  const candidatesRes = await db
    .prepare(
      `SELECT r.id
       FROM run_dependencies d
       JOIN runs r ON r.id = d.run_id
       WHERE d.depends_on_run_id = ?1
         AND r.status = 'waiting'
       ORDER BY r.priority_order ASC, r.created_at ASC`
    )
    .bind(completedRunId)
    .all<{ id: string }>();

  const candidateIds = (candidatesRes.results ?? []).map((r) => r.id);
  const wokenRuns = await wakeWaitingRunsIfReady(db, candidateIds, now);
  const wokenSet = new Set(wokenRuns.map((r) => r.id));

  const remainingIds = candidateIds.filter((id) => !wokenSet.has(id));
  const remainingWaitingRuns: RunRow[] = [];
  if (remainingIds.length > 0) {
    const placeholders = remainingIds.map((_, idx) => `?${idx + 1}`).join(", ");
    const remRes = await db
      .prepare(`SELECT * FROM runs WHERE id IN (${placeholders}) AND status = 'waiting'`)
      .bind(...remainingIds)
      .all<RunRow>();
    for (const row of remRes.results ?? []) {
      remainingWaitingRuns.push(row);
    }
  }

  return { wokenRuns, remainingWaitingRuns };
}

/**
 * Cron fallback ①: Wakes BOTH timed `waiting` runs (`scheduled_at <= now`) AND orphan pure-dependency
 * `waiting` runs (`scheduled_at IS NULL` with all upstream dependencies `done`).
 */
export async function wakeDueWaitingRuns(
  db: D1Database,
  nowMs = Date.now()
): Promise<RunRow[]> {
  const now = new Date(nowMs).toISOString();
  const dueRes = await db
    .prepare(
      `SELECT id, scheduled_at
       FROM runs
       WHERE status = 'waiting'
         AND (scheduled_at IS NULL OR scheduled_at <= ?1)
         AND NOT EXISTS (
           SELECT 1
           FROM run_dependencies d
           JOIN runs up ON up.id = d.depends_on_run_id
           WHERE d.run_id = runs.id
             AND up.status != 'done'
         )
       ORDER BY COALESCE(scheduled_at, created_at) ASC, created_at ASC
       LIMIT 100`
    )
    .bind(now)
    .all<{ id: string; scheduled_at: string | null }>();

  const wokenRuns: RunRow[] = [];
  for (const row of dueRes.results ?? []) {
    const casRes = await db.prepare(WAKE_WAITING_CAS_SQL).bind(now, row.id).run();
    if ((casRes.meta.changes ?? 0) === 1) {
      const reason = row.scheduled_at !== null ? "scheduled_due" : "dependencies_satisfied";
      await makeInsertHubRunEventStmt(db, row.id, "status", { status: "queued", reason }, now).run();
      const fresh = await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(row.id).first<RunRow>();
      if (fresh) {
        wokenRuns.push(fresh);
      }
    }
  }
  return wokenRuns;
}

export async function createRun(
  db: D1Database,
  env: Env,
  principal: AuthPrincipal,
  input: ParsedCreateRun,
  headerIdempotencyKey?: string
): Promise<{ run: RunRow; deduplicated: boolean }> {
  if (!input.sandbox && principal.scope === "client" && !principal.allowUnsandboxed) {
    throw new HubError(
      403,
      "FORBIDDEN_SCOPE",
      "Client key is not permitted to disable sandbox (--no-sandbox)."
    );
  }
  await assertExplicitNotifyChannelAllowed(db, principal, input.notify);

  if (headerIdempotencyKey !== undefined) {
    const hdrLen = codePointLength(headerIdempotencyKey);
    if (hdrLen < 8 || hdrLen > 128) {
      throw new HubError(400, "BAD_REQUEST", "Idempotency-Key header must have length 8..128.");
    }
  }
  const effectiveIdemKey = input.idempotencyKey ?? headerIdempotencyKey;
  const dbIdemKey = effectiveIdemKey ? `run:${effectiveIdemKey}` : null;

  if (input.boardTopicId) {
    const topicRow = await db
      .prepare(`SELECT id, channel FROM board_topics WHERE id = ?1 LIMIT 1`)
      .bind(input.boardTopicId)
      .first<{ id: string; channel: string }>();
    if (!topicRow) {
      throw new HubError(404, "NOT_FOUND", `Board topic '${input.boardTopicId}' not found.`);
    }
    ensureBoardChannelAllowed(principal, topicRow.channel);
  }

  let threadRow: ThreadRow | null = null;
  let targetNodeId: string;
  let resolvedWorkdir: string;
  let projectKey: string;
  let agent: AgentName;

  if (input.threadId) {
    threadRow = await db
      .prepare(`SELECT * FROM threads WHERE id = ?1`)
      .bind(input.threadId)
      .first<ThreadRow>();
    if (!threadRow) {
      throw new HubError(404, "NOT_FOUND", `Thread '${input.threadId}' not found.`);
    }
    await ensureThreadAccessible(db, principal, threadRow);
    targetNodeId = threadRow.node_id;
    resolvedWorkdir = threadRow.workdir;
    projectKey = threadRow.project_key;
    agent = input.agent ?? threadRow.agent;
  } else {
    targetNodeId = input.nodeId!;
    agent = input.agent!;
    if (principal.scope === "client") {
      ensureNodeAllowedForClient(principal, targetNodeId);
    }
    const nodeRow = await db.prepare(`SELECT * FROM nodes WHERE id = ?1`).bind(targetNodeId).first<NodeRow>();
    if (!nodeRow) {
      throw new HubError(404, "NODE_NOT_FOUND", `Node '${targetNodeId}' not found.`, undefined, [
        "ahub nodes --json"
      ]);
    }
    if (nodeRow.status === "draining") {
      throw new HubError(409, "NODE_DRAINING", `Node '${targetNodeId}' is draining.`);
    }
    assertNodeAllowsAgent(
      {
        id: nodeRow.id,
        status: nodeRow.status,
        capabilities: parseNodeCapabilitiesJson(nodeRow.capabilities_json)
      },
      agent
    );
    const resolved = resolveWorkspace(parseWorkspaces(nodeRow.workspaces_json), input.workdir!);
    resolvedWorkdir = resolved.path;
    projectKey = resolved.projectKey;
  }

  if (principal.scope === "client") {
    ensureNodeAllowedForClient(principal, targetNodeId);
  }

  if (input.threadId) {
    const nodeRow = await db
      .prepare(`SELECT * FROM nodes WHERE id = ?1`)
      .bind(targetNodeId)
      .first<NodeRow>();
    if (!nodeRow) {
      throw new HubError(404, "NODE_NOT_FOUND", `Node '${targetNodeId}' not found.`, undefined, [
        "ahub nodes --json"
      ]);
    }
    if (nodeRow.status === "draining") {
      throw new HubError(409, "NODE_DRAINING", `Node '${targetNodeId}' is draining.`);
    }
    assertNodeAllowsAgent(
      {
        id: nodeRow.id,
        status: nodeRow.status,
        capabilities: parseNodeCapabilitiesJson(nodeRow.capabilities_json)
      },
      agent
    );
  }

  const depRunIds = input.dependsOn ?? [];
  let hasUnmetDeps = false;
  if (depRunIds.length > 0) {
    const placeholders = depRunIds.map((_, idx) => `?${idx + 1}`).join(", ");
    const depRes = await db
      .prepare(`SELECT id, node_id, created_by_key_id, status FROM runs WHERE id IN (${placeholders})`)
      .bind(...depRunIds)
      .all<{ id: string; node_id: string; created_by_key_id: string | null; status: RunStatus }>();
    const depById = new Map((depRes.results ?? []).map((r) => [r.id, r]));
    for (const depId of depRunIds) {
      const depRow = depById.get(depId);
      if (!depRow) {
        throw new HubError(400, "BAD_REQUEST", `Dependency run '${depId}' not found.`);
      }
      ensureRunAccessible(principal, depRow);
      if (depRow.status !== "done") {
        hasUnmetDeps = true;
      }
    }
  }

  const defaultMaxDepth = Number.parseInt(env.DEFAULT_MAX_DEPTH || "1", 10);
  const baseMaxDepth = Number.isFinite(defaultMaxDepth) ? Math.min(Math.max(defaultMaxDepth, 0), 3) : 1;

  const runId = newId("run");
  let rootRunId = runId;
  let parentRunId: string | null = null;
  let depth = 0;
  let maxDepth =
    principal.scope === "client" ? Math.min(baseMaxDepth, principal.maxDepthLimit) : baseMaxDepth;

  if (input.parentRunId) {
    const parent = await db
      .prepare(
        `SELECT id, root_run_id, depth, max_depth, node_id, workdir, created_by_key_id
         FROM runs WHERE id = ?1`
      )
      .bind(input.parentRunId)
      .first<{
        id: string;
        root_run_id: string;
        depth: number;
        max_depth: number;
        node_id: string;
        workdir: string;
        created_by_key_id: string | null;
      }>();
    if (!parent) {
      throw new HubError(400, "BAD_REQUEST", `Parent run '${input.parentRunId}' not found.`);
    }
    await ensureParentRunDelegatable(db, principal, parent);
    parentRunId = parent.id;
    rootRunId = parent.root_run_id;
    depth = parent.depth + 1;
    maxDepth =
      principal.scope === "client" ? Math.min(parent.max_depth, principal.maxDepthLimit) : parent.max_depth;

    if (depth > maxDepth) {
      throw new HubError(
        409,
        "DEPTH_LIMIT_EXCEEDED",
        `Delegation depth ${depth} exceeds max_depth ${maxDepth}.`
      );
    }

    await assertNoDelegationCycle(db, parent.id, targetNodeId, resolvedWorkdir);
  }

  const checkExistingIdempotency = async (existing: RunRow): Promise<{ run: RunRow; deduplicated: boolean }> => {
    ensureRunAccessible(principal, existing);
    if (existing.plan_id !== null || existing.retry_of_run_id !== null) {
      throw new HubError(
        409,
        "IDEMPOTENCY_CONFLICT",
        "Idempotency-Key already used by a plan or retry run."
      );
    }
    const existingDepsRes = await db
      .prepare(`SELECT depends_on_run_id FROM run_dependencies WHERE run_id = ?1`)
      .bind(existing.id)
      .all<{ depends_on_run_id: string }>();
    const actualDeps = (existingDepsRes.results ?? []).map((r) => r.depends_on_run_id);
    const depsEqual = await dependencySetsMatchWithRetryLineage(db, depRunIds, actualDeps);
    const labelsEqual = deepEqualJson(parseRunLabelsJson(existing.labels_json), input.labels ?? {});
    const schemaEqual = deepEqualJson(
      parseNullableJsonObject(existing.result_schema_json),
      input.resultSchema ?? null
    );
    if (
      existing.node_id !== targetNodeId ||
      existing.workdir !== resolvedWorkdir ||
      existing.agent !== agent ||
      existing.model !== input.model ||
      existing.effort !== input.effort ||
      (existing.sandbox === 1) !== input.sandbox ||
      existing.timeout_sec !== input.timeoutSec ||
      existing.prompt !== input.prompt ||
      existing.notify_policy_json !== JSON.stringify(input.notify) ||
      (existing.parent_run_id ?? null) !== (input.parentRunId ?? null) ||
      (input.threadId !== undefined && existing.thread_id !== input.threadId) ||
      (existing.board_topic_id ?? null) !== (input.boardTopicId ?? null) ||
      (existing.actor_profile ?? "") !== (input.actorProfile ?? "") ||
      (existing.scheduled_at ?? null) !== (input.scheduledAt ?? null) ||
      !depsEqual ||
      !labelsEqual ||
      !schemaEqual
    ) {
      throw new HubError(
        409,
        "IDEMPOTENCY_CONFLICT",
        "Idempotency-Key already used with different run parameters."
      );
    }
    return { run: existing, deduplicated: true };
  };

  if (dbIdemKey) {
    const existing = await db
      .prepare(`SELECT * FROM runs WHERE idempotency_key = ?1 LIMIT 1`)
      .bind(dbIdemKey)
      .first<RunRow>();
    if (existing) {
      return checkExistingIdempotency(existing);
    }
  }

  const now = nowIso();
  const scheduledAt = input.scheduledAt ?? null;
  const initialStatus: RunStatus =
    hasUnmetDeps || (scheduledAt !== null && scheduledAt > now) ? "waiting" : "queued";
  const statements: D1PreparedStatement[] = [];

  let threadId = threadRow?.id;
  if (!threadId) {
    threadId = newId("thr");
    const derivedTitle = deriveThreadTitle(input.title, input.prompt);
    statements.push(
      db
        .prepare(
          `INSERT INTO threads (id, title, node_id, workdir, project_key, agent, native_session_id, status, pinned, sort_order, last_run_id, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, 'active', 0, 0, ?7, ?8, ?8)`
        )
        .bind(threadId, derivedTitle, targetNodeId, resolvedWorkdir, projectKey, agent, runId, now)
    );
  } else {
    statements.push(
      db
        .prepare(`UPDATE threads SET last_run_id = ?1, updated_at = ?2 WHERE id = ?3`)
        .bind(runId, now, threadId)
    );
  }

  const priorityRow = await db
    .prepare(`SELECT COALESCE(MAX(priority_order), 0) AS max_p FROM runs WHERE node_id = ?1 AND status = 'queued'`)
    .bind(targetNodeId)
    .first<{ max_p: number }>();
  const nextPriority = (priorityRow?.max_p ?? 0) + 100;

  const labelsJson = JSON.stringify(input.labels ?? {});
  const resultSchemaJson = input.resultSchema ? JSON.stringify(input.resultSchema) : null;

  statements.push(
    db
      .prepare(
        `INSERT INTO runs (
           id, thread_id, root_run_id, parent_run_id, depth, max_depth,
           node_id, workdir, agent, model, effort, sandbox, timeout_sec, prompt,
           status, priority_order, idempotency_key, created_by_key_id,
           native_session_id, notify_policy_json, notify_status, created_at, updated_at,
           plan_id, plan_key, scheduled_at, retry_of_run_id, actor_profile, board_topic_id,
           labels_json, result_schema_json, result_json
         ) VALUES (
           ?1, ?2, ?3, ?4, ?5, ?6,
           ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
           ?15, ?16, ?17, ?18,
           ?19, ?20, 'none', ?21, ?21,
           NULL, NULL, ?22, NULL, ?23, ?24,
           ?25, ?26, NULL
         )`
      )
      .bind(
        runId,
        threadId,
        rootRunId,
        parentRunId,
        depth,
        maxDepth,
        targetNodeId,
        resolvedWorkdir,
        agent,
        input.model,
        input.effort,
        input.sandbox ? 1 : 0,
        input.timeoutSec,
        input.prompt,
        initialStatus,
        nextPriority,
        dbIdemKey,
        principal.keyId,
        threadRow?.native_session_id ?? null,
        JSON.stringify(input.notify),
        now,
        scheduledAt,
        input.actorProfile ?? "",
        input.boardTopicId ?? null,
        labelsJson,
        resultSchemaJson
      )
  );

  for (const depId of depRunIds) {
    statements.push(
      db
        .prepare(
          `INSERT INTO run_dependencies (run_id, depends_on_run_id, created_at)
           VALUES (?1, ?2, ?3)`
        )
        .bind(runId, depId, now)
    );
  }

  try {
    await db.batch(statements);
  } catch (err) {
    if (dbIdemKey) {
      const raced = await db
        .prepare(`SELECT * FROM runs WHERE idempotency_key = ?1 LIMIT 1`)
        .bind(dbIdemKey)
        .first<RunRow>();
      if (raced) {
        return checkExistingIdempotency(raced);
      }
    }
    throw err;
  }

  if (
    initialStatus === "waiting" &&
    depRunIds.length > 0 &&
    (scheduledAt === null || scheduledAt <= now)
  ) {
    await wakeWaitingRunsIfReady(db, [runId], now);
  }

  const created = await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(runId).first<RunRow>();
  return { run: created!, deduplicated: false };
}

export async function claimRunsForNode(
  db: D1Database,
  nodeId: string,
  connNonce: string,
  busyWorkdirs: string[],
  leaseTtlSeconds: number
): Promise<RunRow[]> {
  const node = await db
    .prepare(`SELECT status, max_concurrency FROM nodes WHERE id = ?1`)
    .bind(nodeId)
    .first<{ status: NodeStatus; max_concurrency: number }>();
  if (!node) {
    throw new HubError(404, "NODE_NOT_FOUND", `Node '${nodeId}' not found.`, undefined, [
      "ahub nodes --json"
    ]);
  }
  const now = nowIso();
  if (node.status === "draining") {
    await db
      .prepare(`UPDATE nodes SET last_seen_at = ?1, updated_at = ?1 WHERE id = ?2`)
      .bind(now, nodeId)
      .run();
    return [];
  }

  const candidatesRes = await db
    .prepare(
      `SELECT r.*, t.native_session_id AS thread_native_session_id
       FROM runs r
       JOIN threads t ON t.id = r.thread_id
       WHERE r.node_id = ?1 AND r.status = 'queued'
       ORDER BY r.priority_order ASC, r.created_at ASC
       LIMIT 32`
    )
    .bind(nodeId)
    .all<RunRow & { thread_native_session_id: string | null }>();

  const candidates = candidatesRes.results ?? [];
  const busySet = new Set(busyWorkdirs);
  const leaseOwner = `${nodeId}:${connNonce}`;
  const leaseExpiresAt = nowIso(leaseTtlSeconds * 1000);
  const claimed: RunRow[] = [];

  for (const cand of candidates) {
    if (claimed.length >= node.max_concurrency) break;
    if (busySet.has(cand.workdir)) continue;

    const updateRes = await db
      .prepare(
        `UPDATE runs
         SET status = 'claimed',
             lease_owner = ?1,
             lease_expires_at = ?2,
             native_session_id = COALESCE(native_session_id, ?3),
             updated_at = ?4
         WHERE id = ?5
           AND status = 'queued'
           AND NOT EXISTS (
             SELECT 1 FROM runs a
             WHERE a.node_id = runs.node_id
               AND a.workdir = runs.workdir
               AND a.status IN ('claimed', 'running', 'needs_approval')
           )
           AND (
             SELECT COUNT(*) FROM runs c
             WHERE c.node_id = runs.node_id
               AND c.status IN ('claimed', 'running', 'needs_approval')
           ) < (
             SELECT max_concurrency FROM nodes n
             WHERE n.id = runs.node_id AND n.status != 'draining'
           )`
      )
      .bind(leaseOwner, leaseExpiresAt, cand.thread_native_session_id, now, cand.id)
      .run();

    if ((updateRes.meta.changes ?? 0) === 1) {
      busySet.add(cand.workdir);
      const locked = await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(cand.id).first<RunRow>();
      if (locked) {
        claimed.push(locked);
      }
    }
  }

  await db
    .prepare(
      `UPDATE nodes
       SET active_runs_count = (
             SELECT COUNT(*) FROM runs WHERE node_id = ?1 AND status IN ('claimed', 'running', 'needs_approval')
           ),
           last_seen_at = ?2,
           updated_at = ?2
       WHERE id = ?1`
    )
    .bind(nodeId, now)
    .run();

  return claimed;
}

export async function renewNodePingLeases(
  db: D1Database,
  nodeId: string,
  leaseOwner: string,
  activeRunIds: string[],
  leaseTtlSeconds: number
): Promise<void> {
  const now = nowIso();
  const nextExpiry = nowIso(leaseTtlSeconds * 1000);
  const stmts: D1PreparedStatement[] = [
    db.prepare(`UPDATE nodes SET last_seen_at = ?1, updated_at = ?1 WHERE id = ?2`).bind(now, nodeId)
  ];
  if (leaseOwner) {
    for (const runId of activeRunIds) {
      stmts.push(
        db
          .prepare(
            `UPDATE runs
             SET lease_expires_at = ?1, updated_at = ?2
             WHERE id = ?3 AND node_id = ?4 AND lease_owner = ?5 AND status IN ('claimed', 'running', 'needs_approval')`
          )
          .bind(nextExpiry, now, runId, nodeId, leaseOwner)
      );
    }
  }
  await db.batch(stmts);
}

export async function heartbeatRun(
  db: D1Database,
  runId: string,
  nodeId: string,
  leaseOwner: string,
  leaseTtlSeconds: number
): Promise<{ status: RunStatus; shouldAbort: boolean; leaseExpiresAt: string | null }> {
  const now = nowIso();
  const nextExpiry = nowIso(leaseTtlSeconds * 1000);
  const res = await db
    .prepare(
      `UPDATE runs
       SET lease_expires_at = ?1, updated_at = ?2
       WHERE id = ?3 AND node_id = ?4 AND lease_owner = ?5 AND status IN ('claimed', 'running', 'needs_approval')`
    )
    .bind(nextExpiry, now, runId, nodeId, leaseOwner)
    .run();

  const row = await db
    .prepare(`SELECT status, lease_expires_at FROM runs WHERE id = ?1 AND node_id = ?2`)
    .bind(runId, nodeId)
    .first<{ status: RunStatus; lease_expires_at: string | null }>();
  if (!row) {
    throw new HubError(404, "NOT_FOUND", `Run '${runId}' not found.`);
  }
  if ((res.meta.changes ?? 0) === 0) {
    return {
      status: row.status,
      shouldAbort: row.status === "cancelled" || row.status === "failed",
      leaseExpiresAt: row.lease_expires_at
    };
  }
  return {
    status: row.status,
    shouldAbort: false,
    leaseExpiresAt: row.lease_expires_at
  };
}

export async function applyRunStateFrame(
  db: D1Database,
  nodeId: string,
  runId: string,
  leaseOwner: string,
  targetStatus: "running" | "needs_approval" | "done" | "failed" | "cancelled",
  extra: {
    remoteControlUrl?: string;
    resolvedModel?: string;
    resolvedEffort?: string;
    leaseTtlSeconds: number;
  }
): Promise<RunRow | null> {
  const now = nowIso();
  const nextExpiry = nowIso(extra.leaseTtlSeconds * 1000);

  if (targetStatus === "running") {
    const res = await db
      .prepare(
        `UPDATE runs
         SET status = 'running',
             started_at = COALESCE(started_at, ?1),
             lease_expires_at = ?2,
             resolved_model = COALESCE(NULLIF(?3, ''), resolved_model),
             resolved_effort = COALESCE(NULLIF(?4, ''), resolved_effort),
             updated_at = ?1
         WHERE id = ?5 AND node_id = ?6 AND lease_owner = ?7 AND status IN ('claimed', 'needs_approval')`
      )
      .bind(
        now,
        nextExpiry,
        extra.resolvedModel ?? "",
        extra.resolvedEffort ?? "",
        runId,
        nodeId,
        leaseOwner
      )
      .run();
    if ((res.meta.changes ?? 0) === 0) return null;
  } else if (targetStatus === "needs_approval") {
    const redactedRemoteControlUrl = redactSecrets(extra.remoteControlUrl ?? "");
    const res = await db
      .prepare(
        `UPDATE runs
         SET status = 'needs_approval',
             remote_control_url = COALESCE(NULLIF(?1, ''), remote_control_url),
             lease_expires_at = ?2,
             updated_at = ?3
         WHERE id = ?4 AND node_id = ?5 AND lease_owner = ?6 AND status IN ('claimed', 'running')`
      )
      .bind(redactedRemoteControlUrl, nextExpiry, now, runId, nodeId, leaseOwner)
      .run();
    if ((res.meta.changes ?? 0) === 0) return null;
  } else {
    return null;
  }

  return db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(runId).first<RunRow>();
}

export async function appendRunEvents(
  db: D1Database,
  nodeId: string,
  runId: string,
  events: RunEventInput[]
): Promise<boolean> {
  const ownerRow = await db
    .prepare(`SELECT id FROM runs WHERE id = ?1 AND node_id = ?2`)
    .bind(runId, nodeId)
    .first<{ id: string }>();
  if (!ownerRow || events.length === 0) {
    return false;
  }
  const stmts = events.map((ev) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO run_events (run_id, seq, kind, payload_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)`
      )
      .bind(runId, ev.seq, ev.kind, JSON.stringify(redactJsonValue(ev.payload)), ev.ts)
  );
  await db.batch(stmts);
  return true;
}

export async function completeRun(
  db: D1Database,
  env: Env,
  runId: string,
  nodeId: string,
  input: {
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
    hasResult?: boolean;
    result?: unknown;
    resultError?: string;
  }
): Promise<{
  run: RunRow;
  wokenRuns: RunRow[];
  waitingDependents: RunRow[];
  boardHandoff: SystemRunHandoffResult | null;
}> {
  const existingPre = await db
    .prepare(`SELECT status, node_id, lease_owner, result_schema_json FROM runs WHERE id = ?1 LIMIT 1`)
    .bind(runId)
    .first<{
      status: RunStatus;
      node_id: string;
      lease_owner: string | null;
      result_schema_json: string | null;
    }>();
  if (!existingPre) {
    throw new HubError(404, "NOT_FOUND", `Run '${runId}' not found.`);
  }
  if (existingPre.node_id !== nodeId) {
    throw new HubError(403, "FORBIDDEN_SCOPE", "Node key cannot complete another node's run.");
  }
  if (
    existingPre.lease_owner !== input.leaseOwner ||
    (existingPre.status !== "claimed" &&
      existingPre.status !== "running" &&
      existingPre.status !== "needs_approval")
  ) {
    throw new HubError(
      409,
      "INVALID_STATE_TRANSITION",
      `Run '${runId}' cannot transition from '${existingPre.status}' to '${input.status}' with provided lease.`
    );
  }

  let finalStatus: "done" | "failed" | "cancelled" = input.status;
  let finalErrorCode = input.errorCode;
  let finalErrorMessage = Array.from(redactSecrets(input.errorMessage)).slice(0, 4096).join("");
  let finalResultJson: string | null = null;

  if (input.status === "done") {
    const schema = parseNullableJsonObject(existingPre.result_schema_json);
    const hasResult = input.hasResult ?? input.result !== undefined;
    const trimmedResultError = (input.resultError ?? "").trim();

    let redactedResult: unknown = undefined;
    let serializedResult: string | null = null;
    let resultBytes = 0;
    let serializeError = "";

    if (hasResult) {
      redactedResult = redactJsonValue(input.result);
      try {
        const s = JSON.stringify(redactedResult);
        if (typeof s === "string") {
          serializedResult = s;
          resultBytes = utf8ByteLength(s);
        } else {
          serializeError = "Structured result is not JSON-serializable.";
        }
      } catch {
        serializeError = "Structured result is not JSON-serializable.";
      }
    }

    if (schema !== null) {
      let mismatchReason = "";
      if (trimmedResultError !== "") {
        mismatchReason = trimmedResultError;
      } else if (!hasResult) {
        mismatchReason = "Structured result is required by result_schema, but no result was provided.";
      } else if (serializeError !== "") {
        mismatchReason = serializeError;
      } else if (resultBytes > MAX_RESULT_JSON_BYTES) {
        mismatchReason = `Structured result exceeds ${MAX_RESULT_JSON_BYTES} UTF-8 byte limit after redaction (${resultBytes} bytes).`;
      } else {
        const check = validateValueAgainstSchema(schema, redactedResult);
        if (!check.valid) {
          mismatchReason = `Structured result failed schema validation: ${check.errors.join("; ")}`;
        }
      }

      if (mismatchReason !== "") {
        finalStatus = "failed";
        finalErrorCode = "RESULT_SCHEMA_MISMATCH";
        finalErrorMessage = Array.from(redactSecrets(mismatchReason)).slice(0, 4096).join("");
        finalResultJson = null;
      } else {
        finalResultJson = serializedResult;
      }
    } else if (
      trimmedResultError === "" &&
      hasResult &&
      serializeError === "" &&
      serializedResult !== null &&
      resultBytes <= MAX_RESULT_JSON_BYTES
    ) {
      finalResultJson = serializedResult;
    }
  }

  const now = nowIso();
  const redactedSummary = truncateMarkdownSafe(
    normalizeLocalFileMarkdownLinks(redactSecrets(input.summary)),
    8192
  );
  const redactedOutputMd = redactSecrets(input.outputMd);
  const truncatedOut = truncateUtf8Bytes(redactedOutputMd, MAX_OUTPUT_MD_BYTES);
  const storedBytes = Math.max(input.outputBytes, truncatedOut.originalBytes);
  const res = await db
    .prepare(
      `UPDATE runs
       SET status = ?1,
           lease_owner = NULL,
           lease_expires_at = NULL,
           native_session_id = COALESCE(NULLIF(?2, ''), native_session_id),
           resolved_model = COALESCE(NULLIF(?3, ''), resolved_model),
           resolved_effort = COALESCE(NULLIF(?4, ''), resolved_effort),
           summary = ?5,
           output_md = ?6,
           output_bytes = ?7,
           duration_ms = ?8,
           error_code = ?9,
           error_message = ?10,
           result_json = ?11,
           started_at = COALESCE(started_at, ?12),
           finished_at = ?12,
           updated_at = ?12
       WHERE id = ?13
         AND node_id = ?14
         AND lease_owner = ?15
         AND status IN ('claimed', 'running', 'needs_approval')`
    )
    .bind(
      finalStatus,
      input.nativeSessionId ?? "",
      input.resolvedModel,
      input.resolvedEffort,
      redactedSummary,
      truncatedOut.value,
      storedBytes,
      input.durationMs,
      finalErrorCode,
      finalErrorMessage,
      finalResultJson,
      now,
      runId,
      nodeId,
      input.leaseOwner
    )
    .run();

  if ((res.meta.changes ?? 0) === 0) {
    const existing = await db.prepare(`SELECT status, node_id FROM runs WHERE id = ?1`).bind(runId).first<{
      status: RunStatus;
      node_id: string;
    }>();
    if (!existing) {
      throw new HubError(404, "NOT_FOUND", `Run '${runId}' not found.`);
    }
    if (existing.node_id !== nodeId) {
      throw new HubError(403, "FORBIDDEN_SCOPE", "Node key cannot complete another node's run.");
    }
    throw new HubError(
      409,
      "INVALID_STATE_TRANSITION",
      `Run '${runId}' cannot transition from '${existing.status}' to '${input.status}' with provided lease.`
    );
  }

  const updated = await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(runId).first<RunRow>();
  if (!updated) {
    throw new HubError(404, "NOT_FOUND", `Run '${runId}' not found after update.`);
  }

  await db.batch([
    db
      .prepare(
        `UPDATE threads
         SET native_session_id = COALESCE(NULLIF(?1, ''), native_session_id),
             last_run_id = ?2,
             updated_at = ?3
         WHERE id = ?4`
      )
      .bind(input.nativeSessionId ?? "", runId, now, updated.thread_id),
    makeRecalcNodeActiveRunsStmt(db, nodeId, now)
  ]);

  await enqueueRunNotificationIfNeeded(db, env, updated, finalStatus);
  await enqueueDiscordCardSync(env, "run", runId);

  const finalRow = (await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(runId).first<RunRow>())!;
  const boardHandoff = await postSystemRunHandoffToBoard(db, finalRow);

  let wokenRuns: RunRow[] = [];
  let waitingDependents: RunRow[] = [];
  if (finalStatus === "done") {
    const wakeResult = await wakeReadyWaitingDependents(db, runId, now);
    wokenRuns = wakeResult.wokenRuns;
    waitingDependents = wakeResult.remainingWaitingRuns;
  } else {
    waitingDependents = await listDirectWaitingDependentsForRuns(db, [runId]);
  }

  return {
    run: finalRow,
    wokenRuns,
    waitingDependents,
    boardHandoff
  };
}

export async function checkpointRunApproval(
  db: D1Database,
  env: Env,
  principal: AuthPrincipal,
  runId: string,
  leaseTtlSeconds: number,
  input: ApprovalCheckpointInput
): Promise<RunRow> {
  if (principal.scope !== "node" || !principal.boundNodeId) {
    throw new HubError(403, "FORBIDDEN_SCOPE", "Only node keys may checkpoint run approvals.");
  }

  const existing = await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(runId).first<RunRow>();
  if (!existing) {
    throw new HubError(404, "NOT_FOUND", `Run '${runId}' not found.`);
  }
  if (existing.node_id !== principal.boundNodeId) {
    throw new HubError(403, "FORBIDDEN_SCOPE", "Node key cannot checkpoint another node's run.");
  }
  if (existing.status === "done" || existing.status === "failed" || existing.status === "cancelled") {
    throw new HubError(
      409,
      "INVALID_STATE_TRANSITION",
      `Run '${runId}' is already terminal ('${existing.status}').`
    );
  }
  if (existing.lease_owner !== input.leaseOwner) {
    throw new HubError(
      409,
      "LEASE_CONFLICT",
      `Lease owner mismatch while checkpointing approval for '${runId}'.`
    );
  }

  const now = nowIso();
  const nextExpiry = nowIso(leaseTtlSeconds * 1000);
  const redactedRemoteControlUrl = redactSecrets(input.remoteControlUrl);
  const redactedSummary = truncateMarkdownSafe(
    normalizeLocalFileMarkdownLinks(redactSecrets(input.summary)),
    16384
  );
  const redactedOutputMd = redactSecrets(input.outputMd);
  const truncatedOut = truncateUtf8Bytes(redactedOutputMd, MAX_OUTPUT_MD_BYTES);
  const storedBytes = redactedOutputMd
    ? Math.max(input.outputBytes, truncatedOut.originalBytes)
    : input.outputBytes;
  const firstTransition = existing.status !== "needs_approval";

  const res = await db
    .prepare(
      `UPDATE runs
       SET status = 'needs_approval',
           lease_expires_at = ?1,
           remote_control_url = COALESCE(NULLIF(?2, ''), remote_control_url),
           native_session_id = COALESCE(NULLIF(?3, ''), native_session_id),
           resolved_model = COALESCE(NULLIF(?4, ''), resolved_model),
           resolved_effort = COALESCE(NULLIF(?5, ''), resolved_effort),
           summary = CASE WHEN ?6 != '' THEN ?6 ELSE summary END,
           output_md = CASE WHEN ?7 != '' THEN ?7 ELSE output_md END,
           output_bytes = CASE WHEN ?8 > 0 THEN ?8 ELSE output_bytes END,
           duration_ms = CASE WHEN ?9 > 0 THEN ?9 ELSE duration_ms END,
           started_at = COALESCE(started_at, ?10),
           updated_at = ?10
       WHERE id = ?11
         AND node_id = ?12
         AND lease_owner = ?13
         AND status IN ('claimed', 'running', 'needs_approval')`
    )
    .bind(
      nextExpiry,
      redactedRemoteControlUrl,
      input.nativeSessionId ?? "",
      input.resolvedModel,
      input.resolvedEffort,
      redactedSummary,
      truncatedOut.value,
      storedBytes,
      input.durationMs,
      now,
      runId,
      principal.boundNodeId,
      input.leaseOwner
    )
    .run();

  if ((res.meta.changes ?? 0) === 0) {
    const fresh = await db.prepare(`SELECT status, lease_owner FROM runs WHERE id = ?1`).bind(runId).first<{
      status: RunStatus;
      lease_owner: string | null;
    }>();
    if (!fresh) {
      throw new HubError(404, "NOT_FOUND", `Run '${runId}' not found.`);
    }
    if (fresh.status === "done" || fresh.status === "failed" || fresh.status === "cancelled") {
      throw new HubError(
        409,
        "INVALID_STATE_TRANSITION",
        `Run '${runId}' transitioned to '${fresh.status}'.`
      );
    }
    throw new HubError(409, "LEASE_CONFLICT", `Lease owner conflict while checkpointing '${runId}'.`);
  }

  const updated = (await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(runId).first<RunRow>())!;
  await db.batch([
    db
      .prepare(
        `UPDATE threads
         SET native_session_id = COALESCE(NULLIF(?1, ''), native_session_id),
             last_run_id = ?2,
             updated_at = ?3
         WHERE id = ?4`
      )
      .bind(input.nativeSessionId ?? "", runId, now, updated.thread_id),
    makeRecalcNodeActiveRunsStmt(db, principal.boundNodeId, now)
  ]);

  if (firstTransition) {
    await enqueueRunNotificationIfNeeded(db, env, updated, "needs_approval");
  }
  return (await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(runId).first<RunRow>())!;
}

export async function resolveRunApproval(
  db: D1Database,
  env: Env,
  principal: AuthPrincipal,
  runId: string,
  input: ResolveRunInput
): Promise<{
  run: RunRow;
  alreadyTerminal: boolean;
  wokenRuns: RunRow[];
  waitingDependents: RunRow[];
  boardHandoff: SystemRunHandoffResult | null;
}> {
  if (principal.scope !== "admin" && principal.scope !== "client") {
    throw new HubError(403, "FORBIDDEN_SCOPE", "Node keys cannot resolve approvals.");
  }
  const existing = await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(runId).first<RunRow>();
  if (!existing) {
    throw new HubError(404, "NOT_FOUND", `Run '${runId}' not found.`);
  }
  ensureRunAccessible(principal, existing);

  if (existing.status === "done") {
    return {
      run: existing,
      alreadyTerminal: true,
      wokenRuns: [],
      waitingDependents: [],
      boardHandoff: null
    };
  }
  if (existing.status !== "needs_approval") {
    throw new HubError(
      409,
      "INVALID_STATE_TRANSITION",
      `Run '${runId}' is '${existing.status}' and can only be resolved from 'needs_approval'.`
    );
  }

  const now = nowIso();
  const nextSummary = truncateMarkdownSafe(
    normalizeLocalFileMarkdownLinks(
      redactSecrets(
        input.summary?.trim() ? input.summary.trim() : existing.summary || "远控审批已完成并放行"
      )
    ),
    4096
  );

  const res = await db
    .prepare(
      `UPDATE runs
       SET status = 'done',
           lease_owner = NULL,
           lease_expires_at = NULL,
           summary = ?1,
           finished_at = ?2,
           updated_at = ?2
       WHERE id = ?3 AND status = 'needs_approval'`
    )
    .bind(nextSummary, now, runId)
    .run();

  if ((res.meta.changes ?? 0) === 0) {
    const fresh = await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(runId).first<RunRow>();
    if (!fresh) {
      throw new HubError(404, "NOT_FOUND", `Run '${runId}' not found.`);
    }
    if (fresh.status === "done") {
      return {
        run: fresh,
        alreadyTerminal: true,
        wokenRuns: [],
        waitingDependents: [],
        boardHandoff: null
      };
    }
    throw new HubError(
      409,
      "INVALID_STATE_TRANSITION",
      `Run '${runId}' transitioned to '${fresh.status}' before resolution.`
    );
  }

  await db.batch([
    makeInsertHubRunEventStmt(db, runId, "status", { status: "done", reason: "approval_resolved" }, now),
    makeRecalcNodeActiveRunsStmt(db, existing.node_id, now)
  ]);

  const updated = (await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(runId).first<RunRow>())!;
  await enqueueRunNotificationIfNeeded(db, env, updated, "done");
  await enqueueDiscordCardSync(env, "run", runId);

  const finalRow = (await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(runId).first<RunRow>())!;
  const boardHandoff = await postSystemRunHandoffToBoard(db, finalRow);
  const wakeRes = await wakeReadyWaitingDependents(db, runId, now);
  return {
    run: finalRow,
    alreadyTerminal: false,
    wokenRuns: wakeRes.wokenRuns,
    waitingDependents: wakeRes.remainingWaitingRuns,
    boardHandoff
  };
}

export async function cancelRun(
  db: D1Database,
  env: Env,
  principal: AuthPrincipal,
  runId: string,
  options: { cascade: boolean; reason: string }
): Promise<{
  cancelledRuns: RunRow[];
  targetRun: RunRow;
  abortTargets: Array<{ nodeId: string; runId: string }>;
  waitingDependents: RunRow[];
  boardHandoffs: SystemRunHandoffResult[];
}> {
  const target = await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(runId).first<RunRow>();
  if (!target) {
    throw new HubError(404, "NOT_FOUND", `Run '${runId}' not found.`);
  }
  ensureRunAccessible(principal, target);

  const candidates: RunRow[] = [];
  const seenCandidateIds = new Set<string>();
  const addCandidate = (row: RunRow) => {
    if (!seenCandidateIds.has(row.id)) {
      seenCandidateIds.add(row.id);
      candidates.push(row);
    }
  };

  if (options.cascade) {
    const treeRes = await db
      .prepare(`SELECT * FROM runs WHERE root_run_id = ?1 ORDER BY depth ASC, created_at ASC`)
      .bind(target.root_run_id)
      .all<RunRow>();
    const treeRows = (treeRes.results ?? []).filter(
      (r) =>
        principal.scope === "admin" ||
        (isNodeVisibleToPrincipal(principal, r.node_id) && r.created_by_key_id === principal.keyId)
    );
    if (treeRows.length === 0) {
      addCandidate(target);
    } else {
      for (const r of treeRows) addCandidate(r);
    }

    let frontier = candidates.map((r) => r.id);
    while (frontier.length > 0) {
      const nextWaiting = await listDirectWaitingDependentsForRuns(db, frontier);
      const nextFrontier: string[] = [];
      for (const depRow of nextWaiting) {
        if (seenCandidateIds.has(depRow.id)) continue;
        if (
          principal.scope !== "admin" &&
          (!isNodeVisibleToPrincipal(principal, depRow.node_id) ||
            depRow.created_by_key_id !== principal.keyId)
        ) {
          continue;
        }
        addCandidate(depRow);
        nextFrontier.push(depRow.id);
      }
      frontier = nextFrontier;
    }
  } else {
    addCandidate(target);
  }

  const now = nowIso();
  const redactedReason = redactSecrets(options.reason);
  const cancelledRuns: RunRow[] = [];
  const cancelledIds: string[] = [];
  const abortTargets: Array<{ nodeId: string; runId: string }> = [];
  const affectedNodes = new Set<string>();
  const boardHandoffs: SystemRunHandoffResult[] = [];

  for (const r of candidates) {
    if (r.status === "done" || r.status === "failed" || r.status === "cancelled") {
      continue;
    }
    let cancelledThisRun = false;
    let cancelledFromActive = false;

    const passiveRes = await db
      .prepare(
        `UPDATE runs
         SET status = 'cancelled',
             lease_owner = NULL,
             lease_expires_at = NULL,
             finished_at = ?1,
             updated_at = ?1,
             error_code = 'CANCELLED',
             error_message = ?2
         WHERE id = ?3 AND status IN ('waiting', 'queued')`
      )
      .bind(now, redactedReason, r.id)
      .run();

    if ((passiveRes.meta.changes ?? 0) === 1) {
      cancelledThisRun = true;
    } else {
      const activeRes = await db
        .prepare(
          `UPDATE runs
           SET status = 'cancelled',
               lease_owner = NULL,
               lease_expires_at = NULL,
               finished_at = ?1,
               updated_at = ?1,
               error_code = 'CANCELLED',
               error_message = ?2
           WHERE id = ?3 AND status IN ('claimed', 'running', 'needs_approval')`
        )
        .bind(now, redactedReason, r.id)
        .run();
      if ((activeRes.meta.changes ?? 0) === 1) {
        cancelledThisRun = true;
        cancelledFromActive = true;
      }
    }

    if (cancelledThisRun) {
      if (cancelledFromActive) {
        affectedNodes.add(r.node_id);
        abortTargets.push({ nodeId: r.node_id, runId: r.id });
      }
      const fresh = await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(r.id).first<RunRow>();
      if (fresh) {
        await enqueueRunNotificationIfNeeded(db, env, fresh, "cancelled");
        await enqueueDiscordCardSync(env, "run", fresh.id);
        const finalRow = await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(r.id).first<RunRow>();
        if (finalRow) {
          cancelledRuns.push(finalRow);
          cancelledIds.push(finalRow.id);
          const handoff = await postSystemRunHandoffToBoard(db, finalRow);
          if (handoff) {
            boardHandoffs.push(handoff);
          }
        }
      }
    }
  }

  if (affectedNodes.size > 0) {
    const stmts = Array.from(affectedNodes).map((nid) => makeRecalcNodeActiveRunsStmt(db, nid, now));
    await db.batch(stmts);
  }

  const waitingDependents =
    cancelledIds.length > 0 ? await listDirectWaitingDependentsForRuns(db, cancelledIds) : [];

  const targetRun =
    cancelledRuns.find((r) => r.id === runId) ??
    (await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(runId).first<RunRow>()) ??
    target;

  return { cancelledRuns, targetRun, abortTargets, waitingDependents, boardHandoffs };
}

export async function patchQueuedRun(
  db: D1Database,
  principal: AuthPrincipal,
  runId: string,
  patch: {
    nodeId?: string;
    workdir?: string;
    model?: string;
    effort?: EffortLevel;
    priorityOrder?: number;
  }
): Promise<RunRow> {
  const existing = await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(runId).first<RunRow>();
  if (!existing) {
    throw new HubError(404, "NOT_FOUND", `Run '${runId}' not found.`);
  }
  ensureRunAccessible(principal, existing);
  if (existing.status !== "queued" && existing.status !== "waiting") {
    throw new HubError(
      409,
      "INVALID_STATE_TRANSITION",
      `Run '${runId}' is '${existing.status}' and can only be modified while 'queued' or 'waiting'.`
    );
  }

  const nextNodeId = patch.nodeId ?? existing.node_id;
  let nextWorkdir = patch.workdir ?? existing.workdir;
  let nextProjectKey: string | null = null;
  let threadChanged = false;

  if (patch.nodeId !== undefined || patch.workdir !== undefined) {
    if (principal.scope === "client") {
      ensureNodeAllowedForClient(principal, nextNodeId);
    }
    const node = await db.prepare(`SELECT * FROM nodes WHERE id = ?1`).bind(nextNodeId).first<NodeRow>();
    if (!node) {
      throw new HubError(404, "NODE_NOT_FOUND", `Node '${nextNodeId}' not found.`, undefined, [
        "ahub nodes --json"
      ]);
    }
    if (node.status === "draining") {
      throw new HubError(409, "NODE_DRAINING", `Node '${nextNodeId}' is draining.`);
    }
    if (patch.nodeId !== undefined) {
      assertNodeAllowsAgent(
        {
          id: node.id,
          status: node.status,
          capabilities: parseNodeCapabilitiesJson(node.capabilities_json)
        },
        existing.agent
      );
    }
    const threadRow = await db
      .prepare(`SELECT * FROM threads WHERE id = ?1`)
      .bind(existing.thread_id)
      .first<ThreadRow>();
    const workspaces = parseWorkspaces(node.workspaces_json);
    const lookupKey = patch.workdir ?? threadRow?.project_key ?? basenameOf(existing.workdir);
    const resolved = resolveWorkspace(workspaces, lookupKey);
    nextWorkdir = resolved.path;
    nextProjectKey = resolved.projectKey;
    threadChanged = nextNodeId !== existing.node_id || nextWorkdir !== existing.workdir;

    if (threadChanged) {
      const countRow = await db
        .prepare(`SELECT COUNT(*) AS cnt FROM runs WHERE thread_id = ?1`)
        .bind(existing.thread_id)
        .first<{ cnt: number }>();
      if ((threadRow && threadRow.native_session_id !== null) || (countRow?.cnt ?? 0) > 1) {
        throw new HubError(
          409,
          "INVALID_STATE_TRANSITION",
          "Cannot reassign node or workdir of an established thread; fork the thread instead."
        );
      }
      if (existing.parent_run_id) {
        await assertNoDelegationCycle(db, existing.parent_run_id, nextNodeId, nextWorkdir);
      }
    }
  }

  const now = nowIso();
  const res = await db
    .prepare(
      `UPDATE runs
       SET node_id = ?1,
           workdir = ?2,
           model = ?3,
           effort = ?4,
           priority_order = ?5,
           updated_at = ?6
       WHERE id = ?7 AND status IN ('queued', 'waiting')`
    )
    .bind(
      nextNodeId,
      nextWorkdir,
      patch.model ?? existing.model,
      patch.effort ?? existing.effort,
      patch.priorityOrder ?? existing.priority_order,
      now,
      runId
    )
    .run();

  if ((res.meta.changes ?? 0) === 0) {
    throw new HubError(
      409,
      "INVALID_STATE_TRANSITION",
      `Run '${runId}' left 'queued'/'waiting' state during update.`
    );
  }
  if (threadChanged && nextProjectKey !== null) {
    await db
      .prepare(
        `UPDATE threads
         SET node_id = ?1, workdir = ?2, project_key = ?3, updated_at = ?4
         WHERE id = ?5`
      )
      .bind(nextNodeId, nextWorkdir, nextProjectKey, now, existing.thread_id)
      .run();
  }
  return (await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(runId).first<RunRow>())!;
}

export async function reorderQueuedRuns(
  db: D1Database,
  principal: AuthPrincipal,
  nodeId: string,
  orderedRunIds: string[]
): Promise<RunRow[]> {
  if (principal.scope === "client") {
    ensureNodeAllowedForClient(principal, nodeId);
  }
  if (orderedRunIds.length === 0) {
    return [];
  }

  const now = nowIso();
  const idsJson = JSON.stringify(orderedRunIds);
  const isClient = principal.scope === "client";
  const updateRes = isClient
    ? await db
        .prepare(
          `UPDATE runs
           SET priority_order = (
                 SELECT (CAST(je.key AS INTEGER) + 1) * 100
                 FROM json_each(?1) je
                 WHERE je.value = runs.id
               ),
               updated_at = ?2
           WHERE id IN (SELECT value FROM json_each(?1))
             AND node_id = ?3
             AND status = 'queued'
             AND created_by_key_id = ?5
             AND (
               SELECT COUNT(*)
               FROM runs r
               WHERE r.id IN (SELECT value FROM json_each(?1))
                 AND r.node_id = ?3
                 AND r.status = 'queued'
                 AND r.created_by_key_id = ?5
             ) = ?4`
        )
        .bind(idsJson, now, nodeId, orderedRunIds.length, principal.keyId)
        .run()
    : await db
        .prepare(
          `UPDATE runs
           SET priority_order = (
                 SELECT (CAST(je.key AS INTEGER) + 1) * 100
                 FROM json_each(?1) je
                 WHERE je.value = runs.id
               ),
               updated_at = ?2
           WHERE id IN (SELECT value FROM json_each(?1))
             AND node_id = ?3
             AND status = 'queued'
             AND (
               SELECT COUNT(*)
               FROM runs r
               WHERE r.id IN (SELECT value FROM json_each(?1))
                 AND r.node_id = ?3
                 AND r.status = 'queued'
             ) = ?4`
        )
        .bind(idsJson, now, nodeId, orderedRunIds.length)
        .run();

  if ((updateRes.meta.changes ?? 0) !== orderedRunIds.length) {
    const validRes = isClient
      ? await db
          .prepare(
            `SELECT id FROM runs
             WHERE id IN (SELECT value FROM json_each(?1))
               AND node_id = ?2
               AND status = 'queued'
               AND created_by_key_id = ?3`
          )
          .bind(idsJson, nodeId, principal.keyId)
          .all<{ id: string }>()
      : await db
          .prepare(
            `SELECT id FROM runs
             WHERE id IN (SELECT value FROM json_each(?1))
               AND node_id = ?2
               AND status = 'queued'`
          )
          .bind(idsJson, nodeId)
          .all<{ id: string }>();
    const validSet = new Set((validRes.results ?? []).map((r) => r.id));
    const missingId = orderedRunIds.find((id) => !validSet.has(id)) ?? orderedRunIds[0];
    throw new HubError(
      409,
      "INVALID_STATE_TRANSITION",
      `Run '${missingId}' is no longer queued on '${nodeId}' or not owned by key.`
    );
  }

  if (principal.scope === "client" && principal.keyId) {
    const rowsRes = await db
      .prepare(
        `SELECT * FROM runs
         WHERE node_id = ?1 AND status = 'queued' AND created_by_key_id = ?2
         ORDER BY priority_order ASC, created_at ASC`
      )
      .bind(nodeId, principal.keyId)
      .all<RunRow>();
    return rowsRes.results ?? [];
  }

  const rowsRes = await db
    .prepare(
      `SELECT * FROM runs WHERE node_id = ?1 AND status = 'queued' ORDER BY priority_order ASC, created_at ASC`
    )
    .bind(nodeId)
    .all<RunRow>();
  return rowsRes.results ?? [];
}

export async function listRuns(
  db: D1Database,
  principal: AuthPrincipal,
  filters: {
    nodeId?: string;
    threadId?: string;
    status?: RunStatus;
    rootRunId?: string;
    planId?: string;
    boardTopicId?: string;
    labels?: Array<{ key: string; value: string }>;
    limit: number;
  }
): Promise<RunRecord[]> {
  const where: string[] = [];
  const binds: unknown[] = [];

  if (filters.nodeId) {
    binds.push(filters.nodeId);
    where.push(`node_id = ?${binds.length}`);
  }
  if (filters.threadId) {
    binds.push(filters.threadId);
    where.push(`thread_id = ?${binds.length}`);
  }
  if (filters.status) {
    binds.push(filters.status);
    where.push(`status = ?${binds.length}`);
  }
  if (filters.rootRunId) {
    binds.push(filters.rootRunId);
    where.push(`root_run_id = ?${binds.length}`);
  }
  if (filters.planId) {
    binds.push(filters.planId);
    where.push(`plan_id = ?${binds.length}`);
  }
  if (filters.boardTopicId) {
    binds.push(filters.boardTopicId);
    where.push(`board_topic_id = ?${binds.length}`);
  }
  if (filters.labels && filters.labels.length > 0) {
    for (const label of filters.labels) {
      binds.push(label.key, label.value);
      const kIdx = binds.length - 1;
      const vIdx = binds.length;
      where.push(
        `EXISTS (SELECT 1 FROM json_each(runs.labels_json) AS j WHERE j.key = ?${kIdx} AND j.type = 'text' AND j.value = ?${vIdx})`
      );
    }
  }
  if (principal.scope === "client") {
    if (principal.keyId) {
      binds.push(principal.keyId);
      where.push(`created_by_key_id = ?${binds.length}`);
    } else {
      where.push(`1 = 0`);
    }
  }

  binds.push(filters.limit);
  const sql = `SELECT * FROM runs ${where.length ? "WHERE " + where.join(" AND ") : ""}
               ORDER BY created_at DESC
               LIMIT ?${binds.length}`;
  const res = await db.prepare(sql).bind(...binds).all<RunRow>();
  const visible = (res.results ?? []).filter((r) => isNodeVisibleToPrincipal(principal, r.node_id));
  return hydrateRunRecords(db, visible, {
    view: "list",
    promptMode: "preview",
    includeDeliveries: true
  });
}

export async function getRunById(
  db: D1Database,
  principal: AuthPrincipal,
  runId: string,
  view: "summary" | "full",
  tailBytes: number
): Promise<RunRecord> {
  const row = await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(runId).first<RunRow>();
  if (!row) {
    throw new HubError(404, "NOT_FOUND", `Run '${runId}' not found.`);
  }
  ensureRunAccessible(principal, row);
  return hydrateRunRecord(db, row, {
    view,
    tailBytes,
    promptMode: view === "full" ? "full_redacted" : "preview",
    includeDeliveries: true
  });
}

export async function listRunEvents(
  db: D1Database,
  principal: AuthPrincipal,
  runId: string,
  afterSeq: number,
  limit: number
): Promise<{ events: RunEventRecord[]; nextSeq: number }> {
  const runRow = await db
    .prepare(`SELECT id, node_id, created_by_key_id FROM runs WHERE id = ?1`)
    .bind(runId)
    .first<{ id: string; node_id: string; created_by_key_id: string | null }>();
  if (!runRow) {
    throw new HubError(404, "NOT_FOUND", `Run '${runId}' not found.`);
  }
  ensureRunAccessible(principal, runRow);

  const res = await db
    .prepare(
      `SELECT id, run_id, seq, kind, payload_json, created_at
       FROM run_events
       WHERE run_id = ?1 AND seq > ?2
       ORDER BY seq ASC
       LIMIT ?3`
    )
    .bind(runId, afterSeq, limit)
    .all<{
      id: number;
      run_id: string;
      seq: number;
      kind: RunEventKind;
      payload_json: string;
      created_at: string;
    }>();

  const rows = res.results ?? [];
  const events: RunEventRecord[] = rows.map((r) => ({
    id: r.id,
    run_id: r.run_id,
    seq: r.seq,
    kind: r.kind,
    payload: parseJsonObject(r.payload_json),
    created_at: r.created_at
  }));
  const nodeEvents = events.filter((e) => e.seq < HUB_RUN_EVENT_SEQ_BASE);
  const nextSeq =
    afterSeq >= HUB_RUN_EVENT_SEQ_BASE
      ? events.length > 0
        ? events[events.length - 1]!.seq
        : afterSeq
      : nodeEvents.length > 0
        ? nodeEvents[nodeEvents.length - 1]!.seq
        : afterSeq;
  return { events, nextSeq };
}

export async function reapExpiredLeases(
  db: D1Database,
  env: Env
): Promise<{
  reapedRuns: RunRow[];
  waitingDependents: RunRow[];
  boardHandoffs: SystemRunHandoffResult[];
}> {
  const now = nowIso();
  const expiredRes = await db
    .prepare(
      `SELECT * FROM runs
       WHERE status IN ('claimed', 'running', 'needs_approval')
         AND lease_expires_at IS NOT NULL
         AND lease_expires_at < ?1`
    )
    .bind(now)
    .all<RunRow>();

  const expired = expiredRes.results ?? [];
  const reapedRuns: RunRow[] = [];
  const reapedIds: string[] = [];
  const affectedNodes = new Set<string>();
  const boardHandoffs: SystemRunHandoffResult[] = [];

  for (const r of expired) {
    const res = await db
      .prepare(
        `UPDATE runs
         SET status = 'failed',
             lease_owner = NULL,
             lease_expires_at = NULL,
             finished_at = ?1,
             updated_at = ?1,
             error_code = 'NODE_LEASE_EXPIRED',
             error_message = 'Node lease expired without heartbeat'
         WHERE id = ?2 AND status IN ('claimed', 'running', 'needs_approval') AND lease_expires_at < ?1`
      )
      .bind(now, r.id)
      .run();

    if ((res.meta.changes ?? 0) === 1) {
      affectedNodes.add(r.node_id);
      const updated = await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(r.id).first<RunRow>();
      if (updated) {
        await enqueueRunNotificationIfNeeded(db, env, updated, "failed");
        await enqueueDiscordCardSync(env, "run", updated.id);
        const finalRow = await db.prepare(`SELECT * FROM runs WHERE id = ?1`).bind(r.id).first<RunRow>();
        if (finalRow) {
          reapedRuns.push(finalRow);
          reapedIds.push(finalRow.id);
          const handoff = await postSystemRunHandoffToBoard(db, finalRow);
          if (handoff) {
            boardHandoffs.push(handoff);
          }
        }
      }
    }
  }

  if (affectedNodes.size > 0) {
    const stmts = Array.from(affectedNodes).map((nid) => makeRecalcNodeActiveRunsStmt(db, nid, now));
    await db.batch(stmts);
  }

  const waitingDependents =
    reapedIds.length > 0 ? await listDirectWaitingDependentsForRuns(db, reapedIds) : [];

  return { reapedRuns, waitingDependents, boardHandoffs };
}
