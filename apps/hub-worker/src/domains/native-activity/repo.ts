import { deriveNativeAttentionState, INTERACTION_STALE_MS } from "@ahub/contracts";
import { redactSecrets } from "../../redact";
import { type NativeEventRow, resolveWorkspaceProjectKey } from "../../shared/db-helpers";
import { newId, nowIso } from "../../shared/ids";
import {
  type AttentionState,
  type DeliveriesSummary,
  type Env,
  HubError,
  type NativeEventAgentName,
  type NativeEventKind,
  type NativeEventNotifyStatus,
  type NativeEventRecord,
  type NotificationDeliveryRecord
} from "../../types";
import { getNodeById } from "../nodes/repo";
import {
  enqueueDiscordCardSync,
  enqueueNativeEventNotifications,
  getDeliveriesSummaryMap,
  getDeliveryById,
  recomputeSourceNotifyStatus
} from "../notifications/repo";
import type { ParsedNativeEventCreate } from "./schema";

export const computeAttentionState = deriveNativeAttentionState;

export function mapNativeEventRow(
  row: NativeEventRow,
  options?: {
    attentionState?: AttentionState | null;
    deliveriesSummary?: DeliveriesSummary;
  }
): NativeEventRecord {
  const ackAt = row.ack_at ?? null;
  const attentionState =
    options?.attentionState !== undefined
      ? options.attentionState
      : computeAttentionState(
          {
            id: row.id,
            node_id: row.node_id,
            agent: row.agent,
            event_kind: row.event_kind,
            native_session_id: row.native_session_id,
            ack_at: ackAt,
            created_at: row.created_at
          },
          []
        );
  const record: NativeEventRecord = {
    id: row.id,
    node_id: row.node_id,
    event_id: row.event_id,
    agent: row.agent,
    event_kind: row.event_kind,
    native_session_id: row.native_session_id,
    workdir: row.workdir,
    title: row.title,
    summary: row.summary,
    source: row.source,
    notify_key_id: row.notify_key_id ?? null,
    notify_status: row.notify_status,
    notify_error: row.notify_error,
    ack_at: ackAt,
    attention_state: attentionState,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
  if (options?.deliveriesSummary !== undefined) {
    record.deliveries_summary = options.deliveriesSummary;
  }
  return record;
}

async function hasSupersedingNativeEvent(db: D1Database, row: NativeEventRow): Promise<boolean> {
  if (row.event_kind !== "interaction_needed" || (row.ack_at ?? null) !== null || !row.native_session_id) {
    return false;
  }
  const hit = await db
    .prepare(
      `SELECT 1 AS hit
       FROM native_events
       WHERE node_id = ?1
         AND agent = ?2
         AND native_session_id = ?3
         AND (created_at > ?4 OR (created_at = ?4 AND id > ?5))
       LIMIT 1`
    )
    .bind(row.node_id, row.agent, row.native_session_id, row.created_at, row.id)
    .first<{ hit: number }>();
  return Boolean(hit);
}

export async function hydrateNativeEventRow(
  db: D1Database,
  row: NativeEventRow,
  nowMs = Date.now()
): Promise<NativeEventRecord> {
  const [superseded, summaryMap] = await Promise.all([
    hasSupersedingNativeEvent(db, row),
    getDeliveriesSummaryMap(db, "native_event", [row.id])
  ]);
  const ackAt = row.ack_at ?? null;
  const attentionState = computeAttentionState(
    {
      id: row.id,
      node_id: row.node_id,
      agent: row.agent,
      event_kind: row.event_kind,
      native_session_id: row.native_session_id,
      ack_at: ackAt,
      created_at: row.created_at
    },
    superseded
      ? [
          {
            id: `${row.id}Z`,
            node_id: row.node_id,
            agent: row.agent,
            native_session_id: row.native_session_id,
            created_at: "9999-12-31T23:59:59.999Z"
          }
        ]
      : [],
    nowMs
  );
  return mapNativeEventRow(row, {
    attentionState,
    deliveriesSummary: summaryMap.get(row.id)
  });
}

export async function countOpenNativeInteractions(
  db: D1Database,
  nowMs = Date.now()
): Promise<number> {
  const cutoffIso = new Date(nowMs - INTERACTION_STALE_MS).toISOString();
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM native_events e
       WHERE e.event_kind = 'interaction_needed'
         AND e.ack_at IS NULL
         AND e.created_at >= ?1
         AND NOT EXISTS (
           SELECT 1 FROM native_events newer
           WHERE e.native_session_id != ''
             AND newer.node_id = e.node_id
             AND newer.agent = e.agent
             AND newer.native_session_id = e.native_session_id
             AND (
               newer.created_at > e.created_at
               OR (newer.created_at = e.created_at AND newer.id > e.id)
             )
         )`
    )
    .bind(cutoffIso)
    .first<{ cnt: number }>();
  return Number(row?.cnt ?? 0);
}

export async function getNativeEventById(
  db: D1Database,
  id: string,
  nowMs = Date.now()
): Promise<NativeEventRecord | null> {
  const row = await db
    .prepare(`SELECT * FROM native_events WHERE id = ?1 LIMIT 1`)
    .bind(id)
    .first<NativeEventRow>();
  if (!row) {
    return null;
  }
  return hydrateNativeEventRow(db, row, nowMs);
}

export async function listNativeEvents(
  db: D1Database,
  filters: {
    nodeId?: string;
    agent?: NativeEventAgentName;
    eventKind?: NativeEventKind;
    notifyStatus?: NativeEventNotifyStatus;
    unackedOnly?: boolean;
    q?: string;
    limit?: number;
    beforeTs?: string;
    beforeId?: string;
    nowMs?: number;
  } = {}
): Promise<{
  events: NativeEventRecord[];
  openInteractionCount: number;
  nextCursor: { before_ts: string; before_id: string } | null;
}> {
  const nowMs = filters.nowMs ?? Date.now();
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 100);
  const where: string[] = [];
  const binds: unknown[] = [];

  if (filters.nodeId) {
    binds.push(filters.nodeId);
    where.push(`e.node_id = ?${binds.length}`);
  }
  if (filters.agent) {
    binds.push(filters.agent);
    where.push(`e.agent = ?${binds.length}`);
  }
  if (filters.eventKind) {
    binds.push(filters.eventKind);
    where.push(`e.event_kind = ?${binds.length}`);
  }
  if (filters.notifyStatus) {
    binds.push(filters.notifyStatus);
    where.push(`e.notify_status = ?${binds.length}`);
  }
  if (filters.unackedOnly) {
    const cutoffIso = new Date(nowMs - INTERACTION_STALE_MS).toISOString();
    binds.push(cutoffIso);
    where.push(`e.event_kind = 'interaction_needed'`);
    where.push(`e.ack_at IS NULL`);
    where.push(`e.created_at >= ?${binds.length}`);
    where.push(
      `NOT EXISTS (
         SELECT 1 FROM native_events newer
         WHERE e.native_session_id != ''
           AND newer.node_id = e.node_id
           AND newer.agent = e.agent
           AND newer.native_session_id = e.native_session_id
           AND (
             newer.created_at > e.created_at
             OR (newer.created_at = e.created_at AND newer.id > e.id)
           )
       )`
    );
  }
  if (filters.q) {
    binds.push(`%${filters.q}%`);
    const p = `?${binds.length}`;
    where.push(`(e.title LIKE ${p} OR e.summary LIKE ${p} OR e.workdir LIKE ${p} OR e.native_session_id LIKE ${p})`);
  }
  if (filters.beforeTs && filters.beforeId) {
    binds.push(filters.beforeTs, filters.beforeId);
    const tsParam = `?${binds.length - 1}`;
    const idParam = `?${binds.length}`;
    where.push(`(e.created_at < ${tsParam} OR (e.created_at = ${tsParam} AND e.id < ${idParam}))`);
  } else if (filters.beforeTs) {
    binds.push(filters.beforeTs);
    where.push(`e.created_at < ?${binds.length}`);
  }

  binds.push(limit + 1);
  const sql = `SELECT e.*,
                      CASE WHEN e.event_kind = 'interaction_needed'
                                AND e.ack_at IS NULL
                                AND e.native_session_id != ''
                                AND EXISTS (
                                  SELECT 1 FROM native_events newer
                                  WHERE newer.node_id = e.node_id
                                    AND newer.agent = e.agent
                                    AND newer.native_session_id = e.native_session_id
                                    AND (
                                      newer.created_at > e.created_at
                                      OR (newer.created_at = e.created_at AND newer.id > e.id)
                                    )
                                )
                           THEN 1 ELSE 0 END AS is_superseded
               FROM native_events e
               ${where.length ? "WHERE " + where.join(" AND ") : ""}
               ORDER BY e.created_at DESC, e.id DESC
               LIMIT ?${binds.length}`;

  const [res, openInteractionCount] = await Promise.all([
    db.prepare(sql).bind(...binds).all<NativeEventRow & { is_superseded?: number }>(),
    countOpenNativeInteractions(db, nowMs)
  ]);

  const rawRows = res.results ?? [];
  const hasMore = rawRows.length > limit;
  const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
  const summaryMap = await getDeliveriesSummaryMap(
    db,
    "native_event",
    pageRows.map((r) => r.id)
  );

  const events = pageRows.map((row) => {
    const ackAt = row.ack_at ?? null;
    const attentionState = computeAttentionState(
      {
        id: row.id,
        node_id: row.node_id,
        agent: row.agent,
        event_kind: row.event_kind,
        native_session_id: row.native_session_id,
        ack_at: ackAt,
        created_at: row.created_at
      },
      row.is_superseded === 1
        ? [
            {
              id: `${row.id}Z`,
              node_id: row.node_id,
              agent: row.agent,
              native_session_id: row.native_session_id,
              created_at: "9999-12-31T23:59:59.999Z"
            }
          ]
        : [],
      nowMs
    );
    return mapNativeEventRow(row, {
      attentionState,
      deliveriesSummary: summaryMap.get(row.id)
    });
  });

  const last = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && last
      ? {
          before_ts: last.created_at,
          before_id: last.id
        }
      : null;

  return { events, openInteractionCount, nextCursor };
}

export async function createNativeEvent(
  db: D1Database,
  env: Env,
  nodeId: string,
  input: ParsedNativeEventCreate
): Promise<{
  event: NativeEventRecord;
  deduplicated: boolean;
  supersededEvents?: NativeEventRecord[];
  supersededDeliveries?: NotificationDeliveryRecord[];
}> {
  const existing = await db
    .prepare(`SELECT * FROM native_events WHERE node_id = ?1 AND event_id = ?2 LIMIT 1`)
    .bind(nodeId, input.eventId)
    .first<NativeEventRow>();
  if (existing) {
    return { event: await hydrateNativeEventRow(db, existing), deduplicated: true };
  }

  const node = await getNodeById(db, nodeId);
  if (!node) {
    throw new HubError(404, "NODE_NOT_FOUND", `Node '${nodeId}' not found.`, undefined, [
      "ahub nodes --json"
    ]);
  }

  const sanitizedTitle = redactSecrets(input.title).slice(0, 200);
  const sanitizedSummary = redactSecrets(input.summary).slice(0, 4000);
  const id = newId("evt");
  const now = nowIso();

  const insertRes = await db
    .prepare(
      `INSERT OR IGNORE INTO native_events (
         id, node_id, event_id, agent, event_kind, native_session_id, workdir,
         title, summary, source, notify_key_id, notify_status, notify_error, ack_at, created_at, updated_at
       ) VALUES (
         ?1, ?2, ?3, ?4, ?5, ?6, ?7,
         ?8, ?9, ?10, NULL, 'skipped', 'NO_MATCHING_CHANNELS', NULL, ?11, ?11
       )`
    )
    .bind(
      id,
      nodeId,
      input.eventId,
      input.agent,
      input.eventKind,
      input.nativeSessionId,
      input.workdir,
      sanitizedTitle,
      sanitizedSummary,
      input.source,
      now
    )
    .run();

  if ((insertRes.meta.changes ?? 0) === 0) {
    const raced = await db
      .prepare(`SELECT * FROM native_events WHERE node_id = ?1 AND event_id = ?2 LIMIT 1`)
      .bind(nodeId, input.eventId)
      .first<NativeEventRow>();
    if (raced) {
      return { event: await hydrateNativeEventRow(db, raced), deduplicated: true };
    }
  }

  const supersededDeliveries: NotificationDeliveryRecord[] = [];
  const supersededEvents: NativeEventRecord[] = [];
  if (input.nativeSessionId !== "") {
    const staleRes = await db
      .prepare(
        `SELECT d.id, d.source_id
         FROM notification_deliveries d
         JOIN native_events e ON e.id = d.source_id
         WHERE d.source_kind = 'native_event'
           AND d.status = 'queued'
           AND d.trigger_event IN ('turn_summary', 'progress')
           AND e.node_id = ?1
           AND e.agent = ?2
           AND e.native_session_id = ?3
           AND (e.created_at < ?4 OR (e.created_at = ?4 AND e.id < ?5))`
      )
      .bind(nodeId, input.agent, input.nativeSessionId, now, id)
      .all<{ id: string; source_id: string }>();

    const staleRows = staleRes.results ?? [];
    if (staleRows.length > 0) {
      const supersededSourceIds = new Set<string>();
      for (const stale of staleRows) {
        const upd = await db
          .prepare(
            `UPDATE notification_deliveries
             SET status = 'skipped',
                 error_code = 'SUPERSEDED_BY_NEWER_TURN',
                 error_message = 'Superseded by newer event in the same session during quiet window',
                 updated_at = ?1
             WHERE id = ?2 AND status = 'queued'`
          )
          .bind(now, stale.id)
          .run();
        if ((upd.meta.changes ?? 0) === 1) {
          supersededSourceIds.add(stale.source_id);
          const refreshedDelivery = await getDeliveryById(db, stale.id);
          if (refreshedDelivery) {
            supersededDeliveries.push(refreshedDelivery);
          }
        }
      }
      for (const oldSourceId of supersededSourceIds) {
        await recomputeSourceNotifyStatus(db, "native_event", oldSourceId);
        const refreshedEvent = await getNativeEventById(db, oldSourceId);
        if (refreshedEvent) {
          supersededEvents.push(refreshedEvent);
        }
      }
    }
  }

  const projectKey = resolveWorkspaceProjectKey(node.workspaces, input.workdir);
  await enqueueNativeEventNotifications(db, env, {
    eventRowId: id,
    nodeId,
    eventKind: input.eventKind,
    agent: input.agent,
    nativeSessionId: input.nativeSessionId,
    workdir: input.workdir,
    projectKey
  });

  const created = await db
    .prepare(`SELECT * FROM native_events WHERE id = ?1 LIMIT 1`)
    .bind(id)
    .first<NativeEventRow>();
  return {
    event: await hydrateNativeEventRow(db, created!),
    deduplicated: false,
    ...(supersededEvents.length > 0 ? { supersededEvents } : {}),
    ...(supersededDeliveries.length > 0 ? { supersededDeliveries } : {})
  };
}

export async function ackNativeEvent(
  db: D1Database,
  eventId: string,
  scope: "single" | "session",
  env?: Env
): Promise<{ event: NativeEventRecord; ackedCount: number; openInteractionCount: number }> {
  const target = await db
    .prepare(`SELECT * FROM native_events WHERE id = ?1 LIMIT 1`)
    .bind(eventId)
    .first<NativeEventRow>();
  if (!target) {
    throw new HubError(404, "NOT_FOUND", `Native event '${eventId}' not found.`);
  }

  const now = nowIso();
  const ackedIds: string[] = [];

  if (scope === "session" && target.native_session_id !== "") {
    const candRes = await db
      .prepare(
        `SELECT id FROM native_events
         WHERE node_id = ?1
           AND agent = ?2
           AND native_session_id = ?3
           AND event_kind = 'interaction_needed'
           AND ack_at IS NULL`
      )
      .bind(target.node_id, target.agent, target.native_session_id)
      .all<{ id: string }>();

    for (const cand of candRes.results ?? []) {
      const upd = await db
        .prepare(
          `UPDATE native_events
           SET ack_at = ?1, updated_at = ?1
           WHERE id = ?2 AND event_kind = 'interaction_needed' AND ack_at IS NULL`
        )
        .bind(now, cand.id)
        .run();
      if ((upd.meta.changes ?? 0) === 1) {
        ackedIds.push(cand.id);
      }
    }
  } else {
    const upd = await db
      .prepare(
        `UPDATE native_events
         SET ack_at = ?1, updated_at = ?1
         WHERE id = ?2
           AND event_kind = 'interaction_needed'
           AND ack_at IS NULL`
      )
      .bind(now, eventId)
      .run();
    if ((upd.meta.changes ?? 0) === 1) {
      ackedIds.push(eventId);
    }
  }

  if (env && ackedIds.length > 0) {
    for (const ackedId of ackedIds) {
      await enqueueDiscordCardSync(env, "native_event", ackedId);
    }
  }

  const [event, openInteractionCount] = await Promise.all([
    getNativeEventById(db, eventId),
    countOpenNativeInteractions(db)
  ]);
  return {
    event: event!,
    ackedCount: ackedIds.length,
    openInteractionCount
  };
}

export async function pruneExpiredNativeActivity(
  db: D1Database,
  retentionDays = 30,
  batchLimit = 500,
  nowMs = Date.now()
): Promise<{ deletedEvents: number; deletedDeliveries: number }> {
  const days =
    Number.isFinite(retentionDays) && retentionDays >= 1
      ? Math.min(Math.floor(retentionDays), 3650)
      : 30;
  const limit =
    Number.isFinite(batchLimit) && batchLimit >= 1
      ? Math.min(Math.floor(batchLimit), 1000)
      : 500;
  const cutoffIso = new Date(nowMs - days * 86_400_000).toISOString();

  const results = await db.batch([
    db
      .prepare(
        `DELETE FROM notification_deliveries
         WHERE source_kind = 'native_event'
           AND source_id IN (
             SELECT id FROM native_events
             WHERE created_at < ?1
             ORDER BY created_at ASC, id ASC
             LIMIT ?2
           )`
      )
      .bind(cutoffIso, limit),
    db
      .prepare(
        `DELETE FROM native_events
         WHERE id IN (
           SELECT id FROM native_events
           WHERE created_at < ?1
           ORDER BY created_at ASC, id ASC
           LIMIT ?2
         )`
      )
      .bind(cutoffIso, limit),
    db
      .prepare(
        `DELETE FROM notification_deliveries
         WHERE id IN (
           SELECT id FROM notification_deliveries
           WHERE created_at < ?1
           ORDER BY created_at ASC, id ASC
           LIMIT ?2
         )`
      )
      .bind(cutoffIso, limit)
  ]);

  const deletedNativeDeliveries = Number(results[0]?.meta?.changes ?? 0);
  const deletedEvents = Number(results[1]?.meta?.changes ?? 0);
  const deletedOlderDeliveries = Number(results[2]?.meta?.changes ?? 0);
  return {
    deletedEvents,
    deletedDeliveries: deletedNativeDeliveries + deletedOlderDeliveries
  };
}
