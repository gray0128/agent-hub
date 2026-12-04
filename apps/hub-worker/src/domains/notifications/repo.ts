import { CHANNEL_ID_RE, KEY_ID_RE, ROUTE_ID_RE } from "@ahub/contracts";
import { isDiscordAppValid, isNodeAllowedForClientKey } from "../../auth";
import { redactSecrets } from "../../redact";
import {
  type DeliveryRow,
  resolveWorkspaceProjectKey,
  type RunRow,
  type WebPushSubscriptionRow
} from "../../shared/db-helpers";
import { newId, normalizeHubPublicUrl, nowIso, truncateChars } from "../../shared/ids";
import { parseEventFilterJson, parseNotifyPolicy, parseStringArray } from "../../shared/json";
import {
  buildDiscordEmbed,
  type ExternalChannelSendResult,
  type ExternalNotifyEvent
} from "../../shared/notify-formatting";
import {
  type ApiScope,
  type AuthPrincipal,
  type BarkChannelSecret,
  type BarkNotifyChannelRecord,
  type DeliveriesSummary,
  type DeliveryCandidate,
  type DeliveryChannelKind,
  type DeliverySourceKind,
  type DeliveryStatus,
  type DeliveryTriggerEvent,
  type DiscordBotChannelSecret,
  type DiscordBotNotifyChannelRecord,
  type DiscordTransport,
  type DiscordWebhookChannelSecret,
  type DiscordWebhookNotifyChannelRecord,
  type Env,
  type ExternalNotifyChannelKind,
  HubError,
  type NativeEventKind,
  type NativeEventNotifyStatus,
  type NotificationDeliveryRecord,
  type NotifyChannelRecord,
  type NotifyEvent,
  type NotifyPolicy,
  type NotifyRouteRecord,
  type NotifyStatus,
  type PushEventFilterKey,
  type RouteChannelKind,
  type WebPushSubscriptionRecord
} from "../../types";
import type { WebPushSendResult } from "../../web-push";
import {
  decryptJsonSecret,
  type EncryptionKeyInput,
  encryptJsonSecret
} from "../../webhook-crypto";
import { getNodeById } from "../nodes/repo";
import {
  matchesNotifyRoute,
  type NotificationCreatorKeyInput,
  type NotificationEventInput,
  type NotificationExplicitChannelInput,
  type NotificationPlanPolicy,
  type NotificationRouteCandidateInput,
  type NotificationWebPushSubInput,
  type NotifyRouteMatchContext,
  planNotificationDeliveries
} from "./planner";
import {
  type CreateNotifyChannelInput,
  type CreateNotifyRouteInput,
  normalizeBarkConfig,
  type NormalizedBarkConfig,
  normalizeDiscordConfig,
  type NormalizedDiscordConfig,
  type PatchNotifyChannelInput,
  type PatchNotifyRouteInput
} from "./schema";

export interface WebPushSubscriptionMatch {
  id: string;
  label: string;
  endpoint_host: string;
}

interface NotifyChannelRow {
  id: string;
  kind: ExternalNotifyChannelKind;
  name: string;
  target_host: string;
  config_ciphertext: string;
  bark_group: string;
  bark_sound: string;
  has_auth_header: number;
  discord_username: string;
  discord_transport: DiscordTransport;
  discord_app_id: string | null;
  discord_app_name: string | null;
  enabled: number;
  failure_count: number;
  last_sent_at: string | null;
  last_error_code: string;
  last_error_message: string;
  created_at: string;
  updated_at: string;
}

interface NotifyRouteJoinedRow {
  id: string;
  name: string;
  node_id: string;
  project_match: string;
  channel_kind: RouteChannelKind;
  channel_id: string;
  event_filter_json: string;
  enabled: number;
  created_at: string;
  updated_at: string;
  ext_channel_kind: ExternalNotifyChannelKind | null;
  ext_channel_name: string | null;
  ext_channel_host: string | null;
  ext_channel_enabled: number | null;
  ext_discord_transport: DiscordTransport | null;
  ext_discord_app_id: string | null;
  ext_app_enabled: number | null;
  ext_app_key_revoked_at: string | null;
  ext_app_key_scope: ApiScope | null;
  bot_key_name: string | null;
  bot_key_scope: ApiScope | null;
  bot_key_revoked_at: string | null;
  bot_key_bound_node_id: string | null;
  bot_key_allowed_nodes_json: string | null;
  bot_key_webhook_host: string | null;
  bot_key_has_webhook: number | null;
}

export type ExternalNotifyTarget =
  | { transport: "bark"; record: BarkNotifyChannelRecord; secret: BarkChannelSecret }
  | {
      transport: "discord_webhook";
      record: DiscordWebhookNotifyChannelRecord;
      secret: DiscordWebhookChannelSecret;
    }
  | {
      transport: "discord_bot";
      record: DiscordBotNotifyChannelRecord;
      secret: DiscordBotChannelSecret;
    };

const ROUTE_SELECT_SQL = `SELECT r.id, r.name, r.node_id, r.project_match, r.channel_kind, r.channel_id,
       r.event_filter_json, r.enabled, r.created_at, r.updated_at,
       c.kind AS ext_channel_kind,
       c.name AS ext_channel_name,
       c.target_host AS ext_channel_host,
       c.enabled AS ext_channel_enabled,
       c.discord_transport AS ext_discord_transport,
       c.discord_app_id AS ext_discord_app_id,
       da.enabled AS ext_app_enabled,
       dk.revoked_at AS ext_app_key_revoked_at,
       dk.scope AS ext_app_key_scope,
       k.name AS bot_key_name,
       k.scope AS bot_key_scope,
       k.revoked_at AS bot_key_revoked_at,
       k.bound_node_id AS bot_key_bound_node_id,
       k.allowed_nodes_json AS bot_key_allowed_nodes_json,
       k.notify_webhook_host AS bot_key_webhook_host,
       CASE WHEN k.notify_webhook_ciphertext IS NOT NULL AND k.notify_webhook_ciphertext != '' THEN 1 ELSE 0 END AS bot_key_has_webhook
FROM notification_routes r
LEFT JOIN notification_channels c ON r.channel_kind IN ('bark', 'discord') AND c.id = r.channel_id
LEFT JOIN discord_apps da ON da.application_id = c.discord_app_id
LEFT JOIN api_keys dk ON dk.id = da.key_id
LEFT JOIN api_keys k ON r.channel_kind = 'bot_webhook' AND k.id = r.channel_id`;

const CHANNEL_SELECT_SQL = `SELECT c.*, da.name AS discord_app_name
FROM notification_channels c
LEFT JOIN discord_apps da ON da.application_id = c.discord_app_id`;

export function getNativeNotifyQuietSec(env: Partial<Env>): number {
  const raw = env.NATIVE_NOTIFY_QUIET_SEC?.trim() ?? "";
  if (!/^\d+$/.test(raw)) {
    return 60;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return 60;
  }
  return Math.min(parsed, 3600);
}

export function getNativeNotifyCooldownSec(env: Partial<Env>): number {
  const raw = env.NATIVE_NOTIFY_COOLDOWN_SEC?.trim() ?? "";
  if (!/^\d+$/.test(raw)) {
    return 300;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return 300;
  }
  return Math.min(parsed, 86400);
}

/**
 * Enqueues a non-blocking cross-entry Discord card sync message (RFC-0002 Slice D / M1).
 * Never throws so committed D1 state transitions are never turned into HTTP 500.
 */
export async function enqueueDiscordCardSync(
  env: Env,
  sourceKind: DeliverySourceKind,
  sourceId: string
): Promise<void> {
  if (!env.NOTIFY_QUEUE) return;
  try {
    await env.NOTIFY_QUEUE.send({
      kind: "discord_card_sync",
      source_kind: sourceKind,
      source_id: sourceId
    });
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "discord_card_sync_enqueue_failed",
        source_kind: sourceKind,
        source_id: sourceId,
        error: err instanceof Error ? err.message : String(err)
      })
    );
  }
}

export function summarizeDeliveries(
  deliveries: ReadonlyArray<{ status: DeliveryStatus }>
): DeliveriesSummary {
  let sent = 0;
  let queued = 0;
  let failed = 0;
  for (const d of deliveries) {
    if (d.status === "sent") sent += 1;
    else if (d.status === "queued") queued += 1;
    else if (d.status === "failed") failed += 1;
  }
  return {
    total: deliveries.length,
    sent,
    queued,
    failed
  };
}

export function computeAggregateNotifyStatus(
  sourceKind: "native_event",
  deliveries: ReadonlyArray<{ status: DeliveryStatus; error_code?: string }>
): { notifyStatus: NativeEventNotifyStatus; notifyError: string; deliveriesSummary: DeliveriesSummary };
export function computeAggregateNotifyStatus(
  sourceKind: "run",
  deliveries: ReadonlyArray<{ status: DeliveryStatus; error_code?: string }>,
  options?: {
    currentNotifyStatus?: NotifyStatus;
    failClosedWithoutDeliveries?: boolean;
  }
): { notifyStatus: NotifyStatus; notifyError: string; deliveriesSummary: DeliveriesSummary };
export function computeAggregateNotifyStatus(
  sourceKind: DeliverySourceKind,
  deliveries: ReadonlyArray<{ status: DeliveryStatus; error_code?: string }>,
  options: {
    currentNotifyStatus?: NotifyStatus;
    failClosedWithoutDeliveries?: boolean;
  } = {}
): {
  notifyStatus: NativeEventNotifyStatus | NotifyStatus;
  notifyError: string;
  deliveriesSummary: DeliveriesSummary;
} {
  const deliveriesSummary = summarizeDeliveries(deliveries);
  if (deliveriesSummary.total === 0) {
    if (sourceKind === "native_event") {
      return {
        notifyStatus: "skipped",
        notifyError: "NO_MATCHING_CHANNELS",
        deliveriesSummary
      };
    }
    return {
      notifyStatus: options.failClosedWithoutDeliveries ? "failed" : (options.currentNotifyStatus ?? "none"),
      notifyError: "",
      deliveriesSummary
    };
  }

  if (deliveriesSummary.queued > 0) {
    return { notifyStatus: "queued", notifyError: "", deliveriesSummary };
  }
  if (deliveriesSummary.sent > 0 && deliveriesSummary.failed === 0) {
    return { notifyStatus: "sent", notifyError: "", deliveriesSummary };
  }
  if (deliveriesSummary.sent > 0 && deliveriesSummary.failed > 0) {
    return {
      notifyStatus: sourceKind === "native_event" ? "partial" : "sent",
      notifyError: "",
      deliveriesSummary
    };
  }
  if (deliveriesSummary.sent === 0 && deliveriesSummary.failed > 0) {
    const firstErr =
      deliveries.find((d) => d.status === "failed" && d.error_code)?.error_code || "DELIVERY_FAILED";
    return {
      notifyStatus: "failed",
      notifyError: firstErr,
      deliveriesSummary
    };
  }
  const firstSkipErr = deliveries.find((d) => d.status === "skipped" && d.error_code)?.error_code || "";
  return {
    notifyStatus: sourceKind === "native_event" ? "skipped" : "none",
    notifyError: sourceKind === "native_event" ? firstSkipErr : "",
    deliveriesSummary
  };
}

/** Strictly omits `external_message_id` (03 §4.6 privacy invariant). */
export function mapDeliveryRow(row: DeliveryRow): NotificationDeliveryRecord {
  return {
    id: row.id,
    source_kind: row.source_kind,
    source_id: row.source_id,
    trigger_event: row.trigger_event,
    node_id: row.node_id,
    channel_kind: row.channel_kind,
    channel_id: row.channel_id,
    channel_label: row.channel_label,
    target_host: row.target_host,
    route_mode: row.route_mode,
    status: row.status,
    attempts: row.attempts,
    http_status: row.http_status ?? null,
    error_code: row.error_code,
    error_message: row.error_message,
    sent_at: row.sent_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

export async function getDeliveriesSummaryMap(
  db: D1Database,
  sourceKind: DeliverySourceKind,
  sourceIds: string[]
): Promise<Map<string, DeliveriesSummary>> {
  const map = new Map<string, DeliveriesSummary>();
  const uniqueIds = Array.from(new Set(sourceIds.filter((id) => Boolean(id))));
  if (uniqueIds.length === 0) {
    return map;
  }
  const chunkSize = 50;
  for (let i = 0; i < uniqueIds.length; i += chunkSize) {
    const chunk = uniqueIds.slice(i, i + chunkSize);
    const placeholders = chunk.map((_, idx) => `?${idx + 2}`).join(", ");
    const res = await db
      .prepare(
        `SELECT source_id,
                COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END), 0) AS sent,
                COALESCE(SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END), 0) AS queued,
                COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed
         FROM notification_deliveries
         WHERE source_kind = ?1 AND source_id IN (${placeholders})
         GROUP BY source_id`
      )
      .bind(sourceKind, ...chunk)
      .all<{
        source_id: string;
        total: number;
        sent: number;
        queued: number;
        failed: number;
      }>();
    for (const row of res.results ?? []) {
      map.set(row.source_id, {
        total: Number(row.total ?? 0),
        sent: Number(row.sent ?? 0),
        queued: Number(row.queued ?? 0),
        failed: Number(row.failed ?? 0)
      });
    }
  }
  return map;
}

export async function listDeliveriesForSource(
  db: D1Database,
  sourceKind: DeliverySourceKind,
  sourceId: string
): Promise<NotificationDeliveryRecord[]> {
  const res = await db
    .prepare(
      `SELECT id, source_kind, source_id, trigger_event, node_id,
              channel_kind, channel_id, channel_label, target_host, route_mode,
              status, attempts, http_status, error_code, error_message, sent_at, created_at, updated_at
       FROM notification_deliveries
       WHERE source_kind = ?1 AND source_id = ?2
       ORDER BY created_at ASC, id ASC`
    )
    .bind(sourceKind, sourceId)
    .all<DeliveryRow>();
  return (res.results ?? []).map(mapDeliveryRow);
}

export async function listDeliveriesForRun(
  db: D1Database,
  runId: string
): Promise<NotificationDeliveryRecord[]> {
  const runRow = await db
    .prepare(`SELECT id FROM runs WHERE id = ?1 LIMIT 1`)
    .bind(runId)
    .first<{ id: string }>();
  if (!runRow) {
    throw new HubError(404, "NOT_FOUND", `Run '${runId}' not found.`);
  }
  return listDeliveriesForSource(db, "run", runId);
}

export async function getDeliveryById(
  db: D1Database,
  deliveryId: string
): Promise<NotificationDeliveryRecord | null> {
  const row = await db
    .prepare(
      `SELECT id, source_kind, source_id, trigger_event, node_id,
              channel_kind, channel_id, channel_label, target_host, route_mode,
              status, attempts, http_status, error_code, error_message, sent_at, created_at, updated_at
       FROM notification_deliveries WHERE id = ?1 LIMIT 1`
    )
    .bind(deliveryId)
    .first<DeliveryRow>();
  return row ? mapDeliveryRow(row) : null;
}

export async function recomputeSourceNotifyStatus(
  db: D1Database,
  sourceKind: DeliverySourceKind,
  sourceId: string
): Promise<{ notifyStatus: string; notifyError: string; deliveriesSummary: DeliveriesSummary }> {
  const deliveriesRes = await db
    .prepare(
      `SELECT status, error_code
       FROM notification_deliveries
       WHERE source_kind = ?1 AND source_id = ?2
       ORDER BY created_at ASC, id ASC`
    )
    .bind(sourceKind, sourceId)
    .all<{ status: DeliveryStatus; error_code: string }>();
  const deliveries = deliveriesRes.results ?? [];
  const now = nowIso();

  if (sourceKind === "native_event") {
    const agg = computeAggregateNotifyStatus("native_event", deliveries);
    await db
      .prepare(
        `UPDATE native_events
         SET notify_status = ?1, notify_error = ?2, updated_at = ?3
         WHERE id = ?4`
      )
      .bind(agg.notifyStatus, agg.notifyError, now, sourceId)
      .run();
    return agg;
  }

  if (sourceKind === "board_message") {
    return computeAggregateNotifyStatus("run", deliveries, {
      currentNotifyStatus: "none"
    });
  }

  const runRow = await db
    .prepare(`SELECT notify_status FROM runs WHERE id = ?1 LIMIT 1`)
    .bind(sourceId)
    .first<{ notify_status: NotifyStatus }>();
  const agg = computeAggregateNotifyStatus("run", deliveries, {
    currentNotifyStatus: runRow?.notify_status ?? "none"
  });
  await db
    .prepare(`UPDATE runs SET notify_status = ?1, updated_at = ?2 WHERE id = ?3`)
    .bind(agg.notifyStatus, now, sourceId)
    .run();
  return agg;
}

export async function hasRecentNonUrgentSessionDelivery(
  db: D1Database,
  nodeId: string,
  agent: string,
  nativeSessionId: string,
  channelKind: DeliveryChannelKind,
  channelId: string,
  cutoffIso: string
): Promise<boolean> {
  if (!nativeSessionId) {
    return false;
  }
  const hit = await db
    .prepare(
      `SELECT 1 AS cooldown_hit
       FROM notification_deliveries d
       JOIN native_events e ON e.id = d.source_id
       WHERE d.source_kind = 'native_event'
         AND d.status = 'sent'
         AND d.trigger_event IN ('turn_summary', 'progress')
         AND d.channel_kind = ?1
         AND d.channel_id = ?2
         AND d.sent_at IS NOT NULL
         AND d.sent_at >= ?3
         AND e.node_id = ?4
         AND e.agent = ?5
         AND e.native_session_id = ?6
       LIMIT 1`
    )
    .bind(channelKind, channelId, cutoffIso, nodeId, agent, nativeSessionId)
    .first<{ cooldown_hit: number }>();
  return Boolean(hit);
}

export async function redeliverSourceDeliveries(
  db: D1Database,
  env: Env,
  sourceKind: "native_event" | "run",
  sourceId: string,
  deliveryId?: string
): Promise<{
  deliveries: NotificationDeliveryRecord[];
  requeuedCount: number;
  requeuedDeliveries: NotificationDeliveryRecord[];
}> {
  if (sourceKind === "native_event") {
    const evRow = await db
      .prepare(`SELECT id FROM native_events WHERE id = ?1 LIMIT 1`)
      .bind(sourceId)
      .first<{ id: string }>();
    if (!evRow) {
      throw new HubError(404, "NOT_FOUND", `Native event '${sourceId}' not found.`);
    }
  } else {
    const runRow = await db
      .prepare(`SELECT id FROM runs WHERE id = ?1 LIMIT 1`)
      .bind(sourceId)
      .first<{ id: string }>();
    if (!runRow) {
      throw new HubError(404, "NOT_FOUND", `Run '${sourceId}' not found.`);
    }
  }

  let targets: DeliveryRow[];
  if (deliveryId) {
    const one = await db
      .prepare(
        `SELECT id, source_kind, source_id, trigger_event, node_id,
                channel_kind, channel_id, channel_label, target_host, route_mode,
                status, attempts, http_status, error_code, error_message, sent_at, created_at, updated_at
         FROM notification_deliveries
         WHERE id = ?1 AND source_kind = ?2 AND source_id = ?3
         LIMIT 1`
      )
      .bind(deliveryId, sourceKind, sourceId)
      .first<DeliveryRow>();
    if (!one) {
      throw new HubError(
        404,
        "NOT_FOUND",
        `Delivery '${deliveryId}' for ${sourceKind} '${sourceId}' not found.`
      );
    }
    targets = [one];
  } else {
    const failedRes = await db
      .prepare(
        `SELECT id, source_kind, source_id, trigger_event, node_id,
                channel_kind, channel_id, channel_label, target_host, route_mode,
                status, attempts, http_status, error_code, error_message, sent_at, created_at, updated_at
         FROM notification_deliveries
         WHERE source_kind = ?1 AND source_id = ?2 AND status = 'failed'
         ORDER BY created_at ASC, id ASC`
      )
      .bind(sourceKind, sourceId)
      .all<DeliveryRow>();
    targets = failedRes.results ?? [];
  }

  const targetIdSet = new Set(targets.map((t) => t.id));
  if (targets.length > 0) {
    const now = nowIso();
    for (const row of targets) {
      await db
        .prepare(
          `UPDATE notification_deliveries
           SET status = 'queued',
               http_status = NULL,
               error_code = '',
               error_message = '',
               updated_at = ?1
           WHERE id = ?2`
        )
        .bind(now, row.id)
        .run();
      await env.NOTIFY_QUEUE.send(
        sourceKind === "native_event"
          ? { kind: "delivery", delivery_id: row.id, bypass_coalesce: true }
          : { kind: "delivery", delivery_id: row.id }
      );
    }
    await recomputeSourceNotifyStatus(db, sourceKind, sourceId);
  }

  const deliveries = await listDeliveriesForSource(db, sourceKind, sourceId);
  const requeuedDeliveries = deliveries.filter((d) => targetIdSet.has(d.id));
  return {
    deliveries,
    requeuedCount: targets.length,
    requeuedDeliveries
  };
}

/**
 * Cron fallback ③: Re-enqueue stuck `queued` notification_deliveries whose `updated_at` is older than
 * `stuckAfterSec` (plus `NATIVE_NOTIFY_QUIET_SEC` for non-urgent native events), with `attempts < 5`
 * and bounded batch size (`limit`, default 50). Bumps `updated_at` atomically to avoid minute storms.
 */
export async function requeueStuckDeliveries(
  db: D1Database,
  env: Env,
  options: { stuckAfterSec?: number; limit?: number; nowMs?: number } = {}
): Promise<{ requeuedIds: string[] }> {
  const stuckAfterSec =
    options.stuckAfterSec !== undefined && Number.isFinite(options.stuckAfterSec) && options.stuckAfterSec >= 1
      ? Math.floor(options.stuckAfterSec)
      : 120;
  const limit =
    options.limit !== undefined && Number.isFinite(options.limit) && options.limit >= 1
      ? Math.min(Math.floor(options.limit), 200)
      : 50;
  const nowMs = options.nowMs ?? Date.now();
  const quietSec = getNativeNotifyQuietSec(env);
  const now = new Date(nowMs).toISOString();
  const normalCutoff = new Date(nowMs - stuckAfterSec * 1000).toISOString();
  const nonUrgentNativeCutoff = new Date(nowMs - (stuckAfterSec + quietSec) * 1000).toISOString();

  const stuckRes = await db
    .prepare(
      `SELECT id, source_kind, trigger_event
       FROM notification_deliveries
       WHERE status = 'queued'
         AND attempts < 5
         AND (
           (source_kind = 'native_event' AND trigger_event IN ('turn_summary', 'progress') AND updated_at <= ?1)
           OR (NOT (source_kind = 'native_event' AND trigger_event IN ('turn_summary', 'progress')) AND updated_at <= ?2)
         )
       ORDER BY updated_at ASC, id ASC
       LIMIT ?3`
    )
    .bind(nonUrgentNativeCutoff, normalCutoff, limit)
    .all<{ id: string; source_kind: DeliverySourceKind; trigger_event: DeliveryTriggerEvent }>();

  const requeuedIds: string[] = [];
  for (const row of stuckRes.results ?? []) {
    const isNonUrgentNative =
      row.source_kind === "native_event" &&
      (row.trigger_event === "turn_summary" || row.trigger_event === "progress");
    const cutoff = isNonUrgentNative ? nonUrgentNativeCutoff : normalCutoff;
    const upd = await db
      .prepare(
        `UPDATE notification_deliveries
         SET updated_at = ?1
         WHERE id = ?2
           AND status = 'queued'
           AND attempts < 5
           AND updated_at <= ?3`
      )
      .bind(now, row.id, cutoff)
      .run();
    if ((upd.meta.changes ?? 0) === 1) {
      await env.NOTIFY_QUEUE.send({ kind: "delivery", delivery_id: row.id });
      requeuedIds.push(row.id);
    }
  }
  return { requeuedIds };
}

// ---------------------------------------------------------------------------
// Web Push subscriptions
// ---------------------------------------------------------------------------

function mapWebPushSubscriptionRow(row: WebPushSubscriptionRow): WebPushSubscriptionRecord {
  return {
    id: row.id,
    label: row.label,
    endpoint_host: row.endpoint_host,
    endpoint_sha256_prefix: row.endpoint_sha256.slice(0, 12),
    node_filter: parseStringArray(row.node_filter_json),
    event_filter: parseStringArray(row.event_filter_json) as PushEventFilterKey[],
    enabled: row.enabled === 1,
    failure_count: Number(row.failure_count ?? 0),
    last_sent_at: row.last_sent_at ?? null,
    last_error_code: row.last_error_code ?? "",
    last_error_message: row.last_error_message ?? "",
    revoked_at: row.revoked_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

export async function listActiveWebPushSubscriptionsForPlanner(
  db: D1Database
): Promise<NotificationWebPushSubInput[]> {
  const res = await db
    .prepare(
      `SELECT id, label, endpoint_host, node_filter_json, event_filter_json, enabled, revoked_at
       FROM web_push_subscriptions
       WHERE enabled = 1 AND revoked_at IS NULL
       ORDER BY created_at ASC`
    )
    .all<{
      id: string;
      label: string;
      endpoint_host: string;
      node_filter_json: string;
      event_filter_json: string;
      enabled: number;
      revoked_at: string | null;
    }>();
  return (res.results ?? []).map((row) => ({
    id: row.id,
    label: row.label,
    endpoint_host: row.endpoint_host,
    node_filter: parseStringArray(row.node_filter_json),
    event_filter: parseEventFilterJson(row.event_filter_json),
    enabled: row.enabled === 1,
    revoked_at: row.revoked_at
  }));
}

export async function listMatchingWebPushSubscriptions(
  db: D1Database,
  nodeId: string | null,
  filterKey: PushEventFilterKey
): Promise<WebPushSubscriptionMatch[]> {
  const subs = await listActiveWebPushSubscriptionsForPlanner(db);
  const matches: WebPushSubscriptionMatch[] = [];
  for (const sub of subs) {
    const nodeMatch =
      sub.node_filter.length === 0 || (nodeId !== null && nodeId !== "" && sub.node_filter.includes(nodeId));
    if (nodeMatch && sub.event_filter.includes(filterKey)) {
      matches.push({ id: sub.id, label: sub.label, endpoint_host: sub.endpoint_host });
    }
  }
  return matches;
}

export async function listPushSubscriptions(
  db: D1Database,
  includeRevoked = false
): Promise<WebPushSubscriptionRecord[]> {
  const sql = includeRevoked
    ? `SELECT * FROM web_push_subscriptions ORDER BY created_at DESC, id DESC`
    : `SELECT * FROM web_push_subscriptions WHERE revoked_at IS NULL ORDER BY created_at DESC, id DESC`;
  const res = await db.prepare(sql).all<WebPushSubscriptionRow>();
  return (res.results ?? []).map(mapWebPushSubscriptionRow);
}

export async function upsertPushSubscription(
  db: D1Database,
  input: {
    label: string;
    endpointSha256: string;
    endpointHost: string;
    subscriptionCiphertext: string;
    nodeFilter: string[];
    eventFilter: PushEventFilterKey[];
  }
): Promise<{ subscription: WebPushSubscriptionRecord; created: boolean }> {
  const now = nowIso();
  const nodeFilterJson = JSON.stringify(input.nodeFilter);
  const eventFilterJson = JSON.stringify(input.eventFilter);

  const existing = await db
    .prepare(`SELECT id FROM web_push_subscriptions WHERE endpoint_sha256 = ?1 LIMIT 1`)
    .bind(input.endpointSha256)
    .first<{ id: string }>();

  if (existing) {
    await db
      .prepare(
        `UPDATE web_push_subscriptions
         SET label = ?1,
             endpoint_host = ?2,
             subscription_ciphertext = ?3,
             node_filter_json = ?4,
             event_filter_json = ?5,
             enabled = 1,
             failure_count = 0,
             last_error_code = '',
             last_error_message = '',
             revoked_at = NULL,
             updated_at = ?6
         WHERE id = ?7`
      )
      .bind(
        input.label,
        input.endpointHost,
        input.subscriptionCiphertext,
        nodeFilterJson,
        eventFilterJson,
        now,
        existing.id
      )
      .run();
    const updated = await db
      .prepare(`SELECT * FROM web_push_subscriptions WHERE id = ?1 LIMIT 1`)
      .bind(existing.id)
      .first<WebPushSubscriptionRow>();
    return {
      subscription: mapWebPushSubscriptionRow(updated!),
      created: false
    };
  }

  const id = newId("wps");
  await db
    .prepare(
      `INSERT INTO web_push_subscriptions (
         id, label, endpoint_sha256, endpoint_host, subscription_ciphertext,
         node_filter_json, event_filter_json, enabled, failure_count,
         last_sent_at, last_error_code, last_error_message, revoked_at, created_at, updated_at
       ) VALUES (
         ?1, ?2, ?3, ?4, ?5,
         ?6, ?7, 1, 0,
         NULL, '', '', NULL, ?8, ?8
       )
       ON CONFLICT(endpoint_sha256) DO UPDATE SET
         label = excluded.label,
         endpoint_host = excluded.endpoint_host,
         subscription_ciphertext = excluded.subscription_ciphertext,
         node_filter_json = excluded.node_filter_json,
         event_filter_json = excluded.event_filter_json,
         enabled = 1,
         failure_count = 0,
         last_error_code = '',
         last_error_message = '',
         revoked_at = NULL,
         updated_at = excluded.updated_at`
    )
    .bind(
      id,
      input.label,
      input.endpointSha256,
      input.endpointHost,
      input.subscriptionCiphertext,
      nodeFilterJson,
      eventFilterJson,
      now
    )
    .run();

  const row = await db
    .prepare(`SELECT * FROM web_push_subscriptions WHERE endpoint_sha256 = ?1 LIMIT 1`)
    .bind(input.endpointSha256)
    .first<WebPushSubscriptionRow>();
  return {
    subscription: mapWebPushSubscriptionRow(row!),
    created: row!.id === id
  };
}

export async function patchPushSubscription(
  db: D1Database,
  id: string,
  patch: {
    label?: string;
    enabled?: boolean;
    nodeFilter?: string[];
    eventFilter?: PushEventFilterKey[];
  }
): Promise<WebPushSubscriptionRecord> {
  const existing = await db
    .prepare(`SELECT * FROM web_push_subscriptions WHERE id = ?1 LIMIT 1`)
    .bind(id)
    .first<WebPushSubscriptionRow>();
  if (!existing) {
    throw new HubError(404, "NOT_FOUND", `Push subscription '${id}' not found.`);
  }
  if (existing.revoked_at !== null) {
    throw new HubError(409, "INVALID_STATE_TRANSITION", "Cannot modify a revoked push subscription.");
  }

  const now = nowIso();
  const sets: string[] = [];
  const binds: unknown[] = [];

  if (patch.label !== undefined) {
    binds.push(patch.label);
    sets.push(`label = ?${binds.length}`);
  }
  if (patch.enabled !== undefined) {
    binds.push(patch.enabled ? 1 : 0);
    sets.push(`enabled = ?${binds.length}`);
  }
  if (patch.nodeFilter !== undefined) {
    binds.push(JSON.stringify(patch.nodeFilter));
    sets.push(`node_filter_json = ?${binds.length}`);
  }
  if (patch.eventFilter !== undefined) {
    binds.push(JSON.stringify(patch.eventFilter));
    sets.push(`event_filter_json = ?${binds.length}`);
  }

  binds.push(now);
  sets.push(`updated_at = ?${binds.length}`);
  binds.push(id);

  await db
    .prepare(
      `UPDATE web_push_subscriptions
       SET ${sets.join(", ")}
       WHERE id = ?${binds.length} AND revoked_at IS NULL`
    )
    .bind(...binds)
    .run();

  const updated = await db
    .prepare(`SELECT * FROM web_push_subscriptions WHERE id = ?1 LIMIT 1`)
    .bind(id)
    .first<WebPushSubscriptionRow>();
  return mapWebPushSubscriptionRow(updated!);
}

export async function revokePushSubscription(
  db: D1Database,
  id: string
): Promise<{ revokedAt: string }> {
  const existing = await db
    .prepare(`SELECT id, revoked_at FROM web_push_subscriptions WHERE id = ?1 LIMIT 1`)
    .bind(id)
    .first<{ id: string; revoked_at: string | null }>();
  if (!existing) {
    throw new HubError(404, "NOT_FOUND", `Push subscription '${id}' not found.`);
  }
  const now = existing.revoked_at ?? nowIso();
  if (!existing.revoked_at) {
    await db
      .prepare(
        `UPDATE web_push_subscriptions
         SET revoked_at = ?1, enabled = 0, updated_at = ?1
         WHERE id = ?2`
      )
      .bind(now, id)
      .run();
  }
  return { revokedAt: now };
}

export async function getPushSubscriptionByIdWithSecret(
  db: D1Database,
  id: string
): Promise<{ record: WebPushSubscriptionRecord; subscriptionCiphertext: string } | null> {
  const row = await db
    .prepare(`SELECT * FROM web_push_subscriptions WHERE id = ?1 LIMIT 1`)
    .bind(id)
    .first<WebPushSubscriptionRow>();
  if (!row) {
    return null;
  }
  return {
    record: mapWebPushSubscriptionRow(row),
    subscriptionCiphertext: row.subscription_ciphertext
  };
}

export async function recordPushSubscriptionTestResult(
  db: D1Database,
  id: string,
  result: WebPushSendResult
): Promise<WebPushSubscriptionRecord> {
  const now = nowIso();
  const snippet = result.errorMessage.slice(0, 300);

  if (result.outcome === "sent") {
    await db
      .prepare(
        `UPDATE web_push_subscriptions
         SET failure_count = 0,
             last_sent_at = ?1,
             last_error_code = '',
             last_error_message = '',
             updated_at = ?1
         WHERE id = ?2`
      )
      .bind(now, id)
      .run();
  } else if (result.outcome === "expired") {
    await db
      .prepare(
        `UPDATE web_push_subscriptions
         SET revoked_at = COALESCE(revoked_at, ?1),
             enabled = 0,
             last_error_code = 'SUBSCRIPTION_EXPIRED',
             last_error_message = ?2,
             updated_at = ?1
         WHERE id = ?3`
      )
      .bind(now, snippet, id)
      .run();
  } else {
    await db
      .prepare(
        `UPDATE web_push_subscriptions
         SET failure_count = failure_count + 1,
             last_error_code = ?1,
             last_error_message = ?2,
             updated_at = ?3
         WHERE id = ?4`
      )
      .bind(result.errorCode, snippet, now, id)
      .run();
  }

  const updated = await db
    .prepare(`SELECT * FROM web_push_subscriptions WHERE id = ?1 LIMIT 1`)
    .bind(id)
    .first<WebPushSubscriptionRow>();
  return mapWebPushSubscriptionRow(updated!);
}

// ---------------------------------------------------------------------------
// External Notification Channels (Bark / Discord Webhook / Discord Bot)
// ---------------------------------------------------------------------------

export async function sendBarkNotification(
  secret: BarkChannelSecret,
  event: ExternalNotifyEvent,
  hubPublicUrl?: string
): Promise<ExternalChannelSendResult> {
  const baseUrl = normalizeHubPublicUrl(hubPublicUrl);
  const title = truncateChars(redactSecrets(event.title).trim(), 120) || "agent-hub";
  const body = truncateChars(redactSecrets(event.body).trim(), 1000) || title;
  const payload: Record<string, unknown> = {
    device_key: secret.device_key,
    title,
    body,
    group: secret.group?.trim() || "agent-hub",
    url: `${baseUrl}${event.targetPath}`,
    icon: `${baseUrl}/icons/icon-192.png`,
    level: event.urgent ? "timeSensitive" : "active",
    ...(secret.sound?.trim() ? { sound: secret.sound.trim() } : {})
  };

  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8"
  };
  if (secret.auth_header?.trim()) {
    headers["Authorization"] = secret.auth_header.trim();
  }

  try {
    const resp = await fetch(`${secret.server_url}/push`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000)
    });
    const text = await resp.text().catch(() => "");
    let jsonCode: number | null = null;
    let jsonMessage = "";
    if (text.trim()) {
      try {
        const parsed = JSON.parse(text) as { code?: unknown; message?: unknown };
        if (parsed && typeof parsed === "object") {
          if (typeof parsed.code === "number" && Number.isFinite(parsed.code)) {
            jsonCode = parsed.code;
          }
          if (typeof parsed.message === "string") {
            jsonMessage = parsed.message.trim();
          }
        }
      } catch {
        // Non-JSON response body is fine when HTTP status is 2xx
      }
    }

    if (resp.ok) {
      if (jsonCode === null || jsonCode === 200) {
        return {
          ok: true,
          outcome: "sent",
          httpStatus: resp.status,
          errorCode: "",
          errorMessage: ""
        };
      }
      const msg = (jsonMessage || text.trim() || `Bark returned code ${jsonCode}.`).slice(0, 300);
      return {
        ok: false,
        outcome: jsonCode >= 400 ? "rejected" : "retry",
        httpStatus: resp.status,
        errorCode: "BARK_DELIVERY_FAILED",
        errorMessage: msg
      };
    }

    const msg = (jsonMessage || text.trim() || `Bark returned HTTP ${resp.status}.`).slice(0, 300);
    if (resp.status === 429 || resp.status >= 500) {
      return {
        ok: false,
        outcome: "retry",
        httpStatus: resp.status,
        errorCode: "BARK_DELIVERY_FAILED",
        errorMessage: msg
      };
    }
    return {
      ok: false,
      outcome: "rejected",
      httpStatus: resp.status,
      errorCode: "BARK_DELIVERY_FAILED",
      errorMessage: msg
    };
  } catch (err) {
    return {
      ok: false,
      outcome: "retry",
      httpStatus: null,
      errorCode: "BARK_DELIVERY_FAILED",
      errorMessage: (err instanceof Error ? err.message : String(err)).slice(0, 300)
    };
  }
}

export async function sendDiscordNotification(
  secret: DiscordWebhookChannelSecret,
  event: ExternalNotifyEvent,
  hubPublicUrl?: string
): Promise<ExternalChannelSendResult> {
  const payload = {
    username: secret.username?.trim() || "agent-hub",
    embeds: [buildDiscordEmbed(event, hubPublicUrl)]
  };

  try {
    const resp = await fetch(secret.webhook_url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000)
    });
    if (resp.ok) {
      await resp.body?.cancel().catch(() => undefined);
      return {
        ok: true,
        outcome: "sent",
        httpStatus: resp.status,
        errorCode: "",
        errorMessage: ""
      };
    }
    const text = await resp.text().catch(() => "");
    const msg = (text.trim() || `Discord returned HTTP ${resp.status}.`).slice(0, 300);
    if (resp.status === 429 || resp.status >= 500) {
      return {
        ok: false,
        outcome: "retry",
        httpStatus: resp.status,
        errorCode: "DISCORD_DELIVERY_FAILED",
        errorMessage: msg
      };
    }
    return {
      ok: false,
      outcome: "rejected",
      httpStatus: resp.status,
      errorCode: "DISCORD_DELIVERY_FAILED",
      errorMessage: msg
    };
  } catch (err) {
    return {
      ok: false,
      outcome: "retry",
      httpStatus: null,
      errorCode: "DISCORD_DELIVERY_FAILED",
      errorMessage: (err instanceof Error ? err.message : String(err)).slice(0, 300)
    };
  }
}

function mapNotifyChannelRow(row: NotifyChannelRow): NotifyChannelRecord {
  const base = {
    id: row.id,
    name: row.name,
    target_host: row.target_host,
    has_secret: Boolean(row.config_ciphertext && row.config_ciphertext.trim() !== ""),
    enabled: row.enabled === 1,
    failure_count: Number(row.failure_count ?? 0),
    last_sent_at: row.last_sent_at ?? null,
    last_error_code: row.last_error_code ?? "",
    last_error_message: row.last_error_message ?? "",
    created_at: row.created_at,
    updated_at: row.updated_at
  };

  if (row.kind === "bark") {
    return {
      ...base,
      kind: "bark",
      bark_group: row.bark_group ?? "",
      bark_sound: row.bark_sound ?? "",
      has_auth_header: row.has_auth_header === 1
    };
  }
  if (row.discord_transport === "bot") {
    return {
      ...base,
      kind: "discord",
      discord_transport: "bot",
      discord_app_id: row.discord_app_id,
      discord_app_name: row.discord_app_name ?? ""
    };
  }
  return {
    ...base,
    kind: "discord",
    discord_transport: "webhook",
    discord_username: row.discord_username ?? ""
  };
}

function isExternalChannelValid(row: NotifyRouteJoinedRow): boolean {
  if (row.ext_channel_enabled !== 1) return false;
  if (row.ext_channel_kind !== "discord" || row.ext_discord_transport !== "bot") return true;
  return (
    row.ext_discord_app_id !== null &&
    isDiscordAppValid({
      enabled: row.ext_app_enabled,
      key_revoked_at: row.ext_app_key_revoked_at,
      scope: row.ext_app_key_scope
    })
  );
}

function mapNotifyRouteJoinedRow(row: NotifyRouteJoinedRow): NotifyRouteRecord {
  let channelLabel = row.channel_id;
  let channelTargetHost = "";
  let channelValid = false;

  if (row.channel_kind === "bark" || row.channel_kind === "discord") {
    if (row.ext_channel_kind === row.channel_kind) {
      channelLabel = row.ext_channel_name || row.channel_id;
      channelTargetHost = row.ext_channel_host || "";
      channelValid = isExternalChannelValid(row);
    }
  } else if (row.channel_kind === "bot_webhook") {
    if (row.bot_key_name !== null || row.bot_key_scope !== null) {
      channelLabel = row.bot_key_name || row.channel_id;
      channelTargetHost = row.bot_key_webhook_host || "";
      channelValid =
        row.bot_key_scope === "client" &&
        row.bot_key_revoked_at === null &&
        row.bot_key_has_webhook === 1 &&
        isNodeAllowedForClientKey(
          {
            bound_node_id: row.bot_key_bound_node_id,
            allowed_nodes_json: row.bot_key_allowed_nodes_json
          },
          row.node_id || null,
          { allowWildcardRouteDefinition: true }
        );
    }
  }

  return {
    id: row.id,
    name: row.name ?? "",
    node_id: row.node_id ?? "",
    project_match: row.project_match ?? "",
    channel_kind: row.channel_kind,
    channel_id: row.channel_id,
    channel_label: channelLabel,
    channel_target_host: channelTargetHost,
    channel_valid: channelValid,
    event_filter: parseEventFilterJson(row.event_filter_json),
    enabled: row.enabled === 1,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

export async function listNotifyChannels(db: D1Database): Promise<NotifyChannelRecord[]> {
  const res = await db
    .prepare(`${CHANNEL_SELECT_SQL} ORDER BY c.created_at DESC, c.id DESC`)
    .all<NotifyChannelRow>();
  return (res.results ?? []).map(mapNotifyChannelRow);
}

export async function getNotifyChannelById(
  db: D1Database,
  id: string
): Promise<NotifyChannelRecord | null> {
  if (!CHANNEL_ID_RE.test(id)) return null;
  const row = await db
    .prepare(`${CHANNEL_SELECT_SQL} WHERE c.id = ?1 LIMIT 1`)
    .bind(id)
    .first<NotifyChannelRow>();
  return row ? mapNotifyChannelRow(row) : null;
}

export async function getNotifyChannelWithSecret(
  db: D1Database,
  id: string
): Promise<{ record: NotifyChannelRecord; configCiphertext: string } | null> {
  if (!CHANNEL_ID_RE.test(id)) return null;
  const row = await db
    .prepare(`${CHANNEL_SELECT_SQL} WHERE c.id = ?1 LIMIT 1`)
    .bind(id)
    .first<NotifyChannelRow>();
  if (!row) return null;
  return {
    record: mapNotifyChannelRow(row),
    configCiphertext: row.config_ciphertext
  };
}

async function decryptSecretObject(
  secretMaterial: EncryptionKeyInput,
  ciphertext: string
): Promise<Record<string, unknown>> {
  const raw = await decryptJsonSecret<unknown>(secretMaterial, ciphertext);
  if (!raw || typeof raw !== "object") {
    throw new Error("Decrypted notification channel payload is not an object.");
  }
  return raw as Record<string, unknown>;
}

function parseBarkSecret(obj: Record<string, unknown>): BarkChannelSecret {
  if (obj["kind"] !== "bark" || typeof obj["server_url"] !== "string" || typeof obj["device_key"] !== "string") {
    throw new Error("Decrypted Bark channel payload is malformed.");
  }
  return {
    kind: "bark",
    server_url: obj["server_url"],
    device_key: obj["device_key"],
    ...(typeof obj["group"] === "string" && obj["group"] ? { group: obj["group"] } : {}),
    ...(typeof obj["sound"] === "string" && obj["sound"] ? { sound: obj["sound"] } : {}),
    ...(typeof obj["auth_header"] === "string" && obj["auth_header"]
      ? { auth_header: obj["auth_header"] }
      : {})
  };
}

function parseDiscordWebhookSecret(obj: Record<string, unknown>): DiscordWebhookChannelSecret {
  if (obj["kind"] !== "discord" || typeof obj["webhook_url"] !== "string") {
    throw new Error("Decrypted Discord channel payload is malformed.");
  }
  return {
    kind: "discord",
    transport: "webhook",
    webhook_url: obj["webhook_url"],
    ...(typeof obj["username"] === "string" && obj["username"] ? { username: obj["username"] } : {})
  };
}

function parseDiscordBotSecret(obj: Record<string, unknown>): DiscordBotChannelSecret {
  if (obj["kind"] !== "discord" || typeof obj["channel_id"] !== "string") {
    throw new Error("Decrypted Discord Bot channel payload is malformed.");
  }
  return { kind: "discord", transport: "bot", channel_id: obj["channel_id"] };
}

export async function decryptNotifyChannelTarget(
  secretMaterial: EncryptionKeyInput,
  record: NotifyChannelRecord,
  ciphertext: string
): Promise<ExternalNotifyTarget> {
  const obj = await decryptSecretObject(secretMaterial, ciphertext);
  switch (record.kind) {
    case "bark":
      return { transport: "bark", record, secret: parseBarkSecret(obj) };
    case "discord": {
      switch (record.discord_transport) {
        case "webhook":
          return { transport: "discord_webhook", record, secret: parseDiscordWebhookSecret(obj) };
        case "bot":
          return { transport: "discord_bot", record, secret: parseDiscordBotSecret(obj) };
        default: {
          const _exhaustive: never = record;
          throw new Error(`Unsupported Discord transport: ${String(_exhaustive)}`);
        }
      }
    }
    default: {
      const _exhaustive: never = record;
      throw new Error(`Unsupported channel kind: ${String(_exhaustive)}`);
    }
  }
}

async function assertDiscordAppExists(db: D1Database, applicationId: string): Promise<void> {
  const row = await db
    .prepare(`SELECT application_id FROM discord_apps WHERE application_id = ?1 LIMIT 1`)
    .bind(applicationId)
    .first();
  if (!row) {
    throw new HubError(400, "BAD_REQUEST", `discord_app_id '${applicationId}' is not a registered Discord app.`);
  }
}

export async function createNotifyChannel(
  db: D1Database,
  secretMaterial: EncryptionKeyInput,
  input: CreateNotifyChannelInput,
  discordApiHost: string
): Promise<NotifyChannelRecord> {
  const id = newId("chn");
  const now = nowIso();
  const enabledInt = input.enabled ? 1 : 0;

  if (input.kind === "bark") {
    const ciphertext = await encryptJsonSecret(secretMaterial, input.normalized.secret);
    await db
      .prepare(
        `INSERT INTO notification_channels (
           id, kind, name, target_host, config_ciphertext,
           bark_group, bark_sound, has_auth_header, discord_username,
           enabled, failure_count, last_sent_at, last_error_code, last_error_message,
           created_at, updated_at
         ) VALUES (
           ?1, 'bark', ?2, ?3, ?4,
           ?5, ?6, ?7, '',
           ?8, 0, NULL, '', '',
           ?9, ?9
         )`
      )
      .bind(
        id,
        input.name,
        input.normalized.targetHost,
        ciphertext,
        input.normalized.barkGroup,
        input.normalized.barkSound,
        input.normalized.hasAuthHeader ? 1 : 0,
        enabledInt,
        now
      )
      .run();
  } else if (input.transport === "bot") {
    await assertDiscordAppExists(db, input.discordAppId);
    const secret: DiscordBotChannelSecret = { kind: "discord", transport: "bot", channel_id: input.channelId };
    const ciphertext = await encryptJsonSecret(secretMaterial, secret);
    await db
      .prepare(
        `INSERT INTO notification_channels (
           id, kind, name, target_host, config_ciphertext,
           bark_group, bark_sound, has_auth_header, discord_username, discord_transport, discord_app_id,
           enabled, failure_count, last_sent_at, last_error_code, last_error_message,
           created_at, updated_at
         ) VALUES (
           ?1, 'discord', ?2, ?3, ?4,
           '', '', 0, '', 'bot', ?5,
           ?6, 0, NULL, '', '',
           ?7, ?7
         )`
      )
      .bind(id, input.name, discordApiHost, ciphertext, input.discordAppId, enabledInt, now)
      .run();
  } else {
    const ciphertext = await encryptJsonSecret(secretMaterial, input.normalized.secret);
    await db
      .prepare(
        `INSERT INTO notification_channels (
           id, kind, name, target_host, config_ciphertext,
           bark_group, bark_sound, has_auth_header, discord_username,
           enabled, failure_count, last_sent_at, last_error_code, last_error_message,
           created_at, updated_at
         ) VALUES (
           ?1, 'discord', ?2, ?3, ?4,
           '', '', 0, ?5,
           ?6, 0, NULL, '', '',
           ?7, ?7
         )`
      )
      .bind(
        id,
        input.name,
        input.normalized.targetHost,
        ciphertext,
        input.normalized.discordUsername,
        enabledInt,
        now
      )
      .run();
  }

  const created = await getNotifyChannelById(db, id);
  return created!;
}

export async function patchNotifyChannel(
  db: D1Database,
  secretMaterial: EncryptionKeyInput,
  id: string,
  patch: PatchNotifyChannelInput
): Promise<NotifyChannelRecord> {
  if (!CHANNEL_ID_RE.test(id)) {
    throw new HubError(404, "NOT_FOUND", `Notification channel '${id}' not found.`);
  }
  const existing = await db
    .prepare(`SELECT * FROM notification_channels WHERE id = ?1 LIMIT 1`)
    .bind(id)
    .first<NotifyChannelRow>();
  if (!existing) {
    throw new HubError(404, "NOT_FOUND", `Notification channel '${id}' not found.`);
  }
  if (
    patch.discordTransport !== undefined &&
    (existing.kind !== "discord" || patch.discordTransport !== existing.discord_transport)
  ) {
    throw new HubError(400, "BAD_REQUEST", "discord_transport cannot be changed after a channel is created.");
  }
  const hasBotPatch = patch.discordAppId !== undefined || patch.channelId !== undefined;
  const isBotChannel = existing.kind === "discord" && existing.discord_transport === "bot";
  if (hasBotPatch && !isBotChannel) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      "Fields 'discord_app_id' and 'channel_id' only apply to Discord Bot channels."
    );
  }

  const hasBarkPatch =
    patch.serverUrl !== undefined ||
    patch.deviceKey !== undefined ||
    patch.group !== undefined ||
    patch.sound !== undefined ||
    patch.authHeader !== undefined ||
    patch.clearAuthHeader !== undefined;
  const hasDiscordPatch = patch.webhookUrl !== undefined || patch.username !== undefined;

  if (existing.kind === "bark" && hasDiscordPatch) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      "Discord fields ('webhook_url', 'username') cannot be updated on a Bark channel."
    );
  }
  if (isBotChannel && hasDiscordPatch) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      "Webhook fields ('webhook_url', 'username') cannot be updated on a Discord Bot channel."
    );
  }
  if (existing.kind === "discord" && hasBarkPatch) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      "Bark fields ('server_url', 'device_key', 'group', 'sound', 'auth_header', 'clear_auth_header') cannot be updated on a Discord channel."
    );
  }

  const nextName = patch.name ?? existing.name;
  const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;
  let nextTargetHost = existing.target_host;
  let nextCiphertext = existing.config_ciphertext;
  let nextBarkGroup = existing.bark_group;
  let nextBarkSound = existing.bark_sound;
  let nextHasAuthHeader = existing.has_auth_header;
  let nextDiscordUsername = existing.discord_username;
  let nextDiscordAppId = existing.discord_app_id;

  if (existing.kind === "bark" && hasBarkPatch) {
    let currentSecret: BarkChannelSecret | null = null;
    try {
      currentSecret = parseBarkSecret(await decryptSecretObject(secretMaterial, existing.config_ciphertext));
    } catch {
      currentSecret = null;
    }

    if (!currentSecret && patch.serverUrl === undefined) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        "Stored Bark configuration cannot be decrypted with the current key ring; provide full 'server_url' (and 'device_key' if not embedded) to overwrite."
      );
    }

    const nextAuthHeader =
      patch.clearAuthHeader === true
        ? ""
        : patch.authHeader !== undefined
          ? patch.authHeader
          : (currentSecret?.auth_header ?? "");

    let normalized: NormalizedBarkConfig;
    try {
      normalized = normalizeBarkConfig({
        serverUrl: patch.serverUrl ?? currentSecret!.server_url,
        deviceKey:
          patch.deviceKey !== undefined && patch.deviceKey.trim() !== ""
            ? patch.deviceKey
            : currentSecret?.device_key,
        group: patch.group !== undefined ? patch.group : (currentSecret?.group ?? existing.bark_group),
        sound: patch.sound !== undefined ? patch.sound : (currentSecret?.sound ?? existing.bark_sound),
        authHeader: nextAuthHeader
      });
    } catch (err) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        err instanceof Error ? err.message : "Invalid Bark channel configuration."
      );
    }

    nextTargetHost = normalized.targetHost;
    nextCiphertext = await encryptJsonSecret(secretMaterial, normalized.secret);
    nextBarkGroup = normalized.barkGroup;
    nextBarkSound = normalized.barkSound;
    nextHasAuthHeader = normalized.hasAuthHeader ? 1 : 0;
  } else if (existing.kind === "discord" && hasDiscordPatch) {
    let currentSecret: DiscordWebhookChannelSecret | null = null;
    try {
      currentSecret = parseDiscordWebhookSecret(
        await decryptSecretObject(secretMaterial, existing.config_ciphertext)
      );
    } catch {
      currentSecret = null;
    }

    if (!currentSecret && patch.webhookUrl === undefined) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        "Stored Discord webhook configuration cannot be decrypted with the current key ring; provide 'webhook_url' to overwrite."
      );
    }

    let normalized: NormalizedDiscordConfig;
    try {
      normalized = normalizeDiscordConfig({
        webhookUrl: patch.webhookUrl ?? currentSecret!.webhook_url,
        username:
          patch.username !== undefined
            ? patch.username
            : (currentSecret?.username ?? existing.discord_username)
      });
    } catch (err) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        err instanceof Error ? err.message : "Invalid Discord channel configuration."
      );
    }

    nextTargetHost = normalized.targetHost;
    nextCiphertext = await encryptJsonSecret(secretMaterial, normalized.secret);
    nextDiscordUsername = normalized.discordUsername;
  } else if (isBotChannel && hasBotPatch) {
    if (patch.discordAppId !== undefined) {
      await assertDiscordAppExists(db, patch.discordAppId);
      nextDiscordAppId = patch.discordAppId;
    }
    if (patch.channelId !== undefined) {
      const secret: DiscordBotChannelSecret = { kind: "discord", transport: "bot", channel_id: patch.channelId };
      nextCiphertext = await encryptJsonSecret(secretMaterial, secret);
    }
  }

  const now = nowIso();
  await db
    .prepare(
      `UPDATE notification_channels
       SET name = ?1,
           target_host = ?2,
           config_ciphertext = ?3,
           bark_group = ?4,
           bark_sound = ?5,
           has_auth_header = ?6,
           discord_username = ?7,
           enabled = ?8,
           updated_at = ?9,
           discord_app_id = ?11
       WHERE id = ?10`
    )
    .bind(
      nextName,
      nextTargetHost,
      nextCiphertext,
      nextBarkGroup,
      nextBarkSound,
      nextHasAuthHeader,
      nextDiscordUsername,
      nextEnabled,
      now,
      id,
      nextDiscordAppId
    )
    .run();

  const updated = await getNotifyChannelById(db, id);
  return updated!;
}

export async function deleteNotifyChannel(
  db: D1Database,
  id: string
): Promise<{ deletedId: string; deletedRoutesCount: number }> {
  if (!CHANNEL_ID_RE.test(id)) {
    throw new HubError(404, "NOT_FOUND", `Notification channel '${id}' not found.`);
  }
  const existing = await db
    .prepare(`SELECT id FROM notification_channels WHERE id = ?1 LIMIT 1`)
    .bind(id)
    .first<{ id: string }>();
  if (!existing) {
    throw new HubError(404, "NOT_FOUND", `Notification channel '${id}' not found.`);
  }

  const delRoutes = await db
    .prepare(
      `DELETE FROM notification_routes
       WHERE channel_kind IN ('bark', 'discord') AND channel_id = ?1`
    )
    .bind(id)
    .run();

  await db.prepare(`DELETE FROM notification_channels WHERE id = ?1`).bind(id).run();

  return {
    deletedId: id,
    deletedRoutesCount: Number(delRoutes.meta.changes ?? 0)
  };
}

export async function recordNotifyChannelSendResult(
  db: D1Database,
  id: string,
  result: ExternalChannelSendResult
): Promise<NotifyChannelRecord | null> {
  const now = nowIso();
  if (result.ok) {
    await db
      .prepare(
        `UPDATE notification_channels
         SET failure_count = 0,
             last_sent_at = ?1,
             last_error_code = '',
             last_error_message = '',
             updated_at = ?1
         WHERE id = ?2`
      )
      .bind(now, id)
      .run();
  } else {
    await db
      .prepare(
        `UPDATE notification_channels
         SET failure_count = failure_count + 1,
             last_error_code = ?1,
             last_error_message = ?2,
             updated_at = ?3
         WHERE id = ?4`
      )
      .bind(result.errorCode, result.errorMessage.slice(0, 300), now, id)
      .run();
  }
  return getNotifyChannelById(db, id);
}

// ---------------------------------------------------------------------------
// Notification Routing Rules
// ---------------------------------------------------------------------------

async function validateRouteTargetChannel(
  db: D1Database,
  target: { channelKind: RouteChannelKind; channelId: string; nodeId: string }
): Promise<void> {
  if (target.channelKind === "bark" || target.channelKind === "discord") {
    if (!CHANNEL_ID_RE.test(target.channelId)) {
      throw new HubError(400, "BAD_REQUEST", "External channel route requires a valid 'chn_*' channel_id.");
    }
    const ch = await db
      .prepare(`SELECT id, kind FROM notification_channels WHERE id = ?1 LIMIT 1`)
      .bind(target.channelId)
      .first<{ id: string; kind: ExternalNotifyChannelKind }>();
    if (!ch) {
      throw new HubError(404, "NOT_FOUND", `Notification channel '${target.channelId}' not found.`);
    }
    if (ch.kind !== target.channelKind) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        `Channel '${target.channelId}' has kind '${ch.kind}', not '${target.channelKind}'.`
      );
    }
    return;
  }

  if (!KEY_ID_RE.test(target.channelId)) {
    throw new HubError(400, "BAD_REQUEST", "Bot webhook route requires a valid 'key_*' channel_id.");
  }
  const keyRow = await db
    .prepare(
      `SELECT id, scope, bound_node_id, allowed_nodes_json, notify_webhook_ciphertext, revoked_at
       FROM api_keys WHERE id = ?1 LIMIT 1`
    )
    .bind(target.channelId)
    .first<{
      id: string;
      scope: ApiScope;
      bound_node_id: string | null;
      allowed_nodes_json: string;
      notify_webhook_ciphertext: string;
      revoked_at: string | null;
    }>();
  if (!keyRow) {
    throw new HubError(404, "NOT_FOUND", `API key '${target.channelId}' not found.`);
  }
  if (keyRow.revoked_at !== null) {
    throw new HubError(
      409,
      "INVALID_STATE_TRANSITION",
      `API key '${target.channelId}' is revoked and cannot be used in a notification route.`
    );
  }
  if (keyRow.scope !== "client") {
    throw new HubError(
      400,
      "BAD_REQUEST",
      "Bot webhook route must reference a client scope API key."
    );
  }
  if (!keyRow.notify_webhook_ciphertext?.trim()) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      `Client key '${target.channelId}' has no configured Bot Webhook.`
    );
  }
  if (target.nodeId !== "" && !isNodeAllowedForClientKey(keyRow, target.nodeId)) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      `Client key '${target.channelId}' does not allow node '${target.nodeId}'.`
    );
  }
}

export async function listNotifyRoutes(db: D1Database): Promise<NotifyRouteRecord[]> {
  const res = await db
    .prepare(`${ROUTE_SELECT_SQL} ORDER BY r.created_at DESC, r.id DESC`)
    .all<NotifyRouteJoinedRow>();
  return (res.results ?? []).map(mapNotifyRouteJoinedRow);
}

export async function getNotifyRouteById(
  db: D1Database,
  id: string
): Promise<NotifyRouteRecord | null> {
  if (!ROUTE_ID_RE.test(id)) return null;
  const row = await db
    .prepare(`${ROUTE_SELECT_SQL} WHERE r.id = ?1 LIMIT 1`)
    .bind(id)
    .first<NotifyRouteJoinedRow>();
  return row ? mapNotifyRouteJoinedRow(row) : null;
}

export async function createNotifyRoute(
  db: D1Database,
  input: CreateNotifyRouteInput
): Promise<NotifyRouteRecord> {
  await validateRouteTargetChannel(db, {
    channelKind: input.channelKind,
    channelId: input.channelId,
    nodeId: input.nodeId
  });

  const id = newId("nrt");
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO notification_routes (
         id, name, node_id, project_match, channel_kind, channel_id,
         event_filter_json, enabled, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)`
    )
    .bind(
      id,
      input.name,
      input.nodeId,
      input.projectMatch,
      input.channelKind,
      input.channelId,
      JSON.stringify(input.eventFilter),
      input.enabled ? 1 : 0,
      now
    )
    .run();

  const created = await getNotifyRouteById(db, id);
  return created!;
}

export async function patchNotifyRoute(
  db: D1Database,
  id: string,
  patch: PatchNotifyRouteInput
): Promise<NotifyRouteRecord> {
  if (!ROUTE_ID_RE.test(id)) {
    throw new HubError(404, "NOT_FOUND", `Notification route '${id}' not found.`);
  }
  const existing = await db
    .prepare(`SELECT * FROM notification_routes WHERE id = ?1 LIMIT 1`)
    .bind(id)
    .first<{
      id: string;
      name: string;
      node_id: string;
      project_match: string;
      channel_kind: RouteChannelKind;
      channel_id: string;
      event_filter_json: string;
      enabled: number;
    }>();
  if (!existing) {
    throw new HubError(404, "NOT_FOUND", `Notification route '${id}' not found.`);
  }

  const nextName = patch.name ?? existing.name;
  const nextNodeId = patch.nodeId ?? existing.node_id;
  const nextProjectMatch = patch.projectMatch ?? existing.project_match;
  const nextChannelKind = patch.channelKind ?? existing.channel_kind;
  const nextChannelId = patch.channelId ?? existing.channel_id;
  const nextEventFilterJson =
    patch.eventFilter !== undefined ? JSON.stringify(patch.eventFilter) : existing.event_filter_json;
  const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;

  const targetChanged =
    patch.nodeId !== undefined ||
    patch.channelKind !== undefined ||
    patch.channelId !== undefined;
  const enablingRoute = patch.enabled === true && existing.enabled === 0;

  if (targetChanged || enablingRoute) {
    await validateRouteTargetChannel(db, {
      channelKind: nextChannelKind,
      channelId: nextChannelId,
      nodeId: nextNodeId
    });
  }

  const now = nowIso();
  await db
    .prepare(
      `UPDATE notification_routes
       SET name = ?1,
           node_id = ?2,
           project_match = ?3,
           channel_kind = ?4,
           channel_id = ?5,
           event_filter_json = ?6,
           enabled = ?7,
           updated_at = ?8
       WHERE id = ?9`
    )
    .bind(
      nextName,
      nextNodeId,
      nextProjectMatch,
      nextChannelKind,
      nextChannelId,
      nextEventFilterJson,
      nextEnabled,
      now,
      id
    )
    .run();

  const updated = await getNotifyRouteById(db, id);
  return updated!;
}

export async function deleteNotifyRoute(
  db: D1Database,
  id: string
): Promise<{ deletedId: string }> {
  if (!ROUTE_ID_RE.test(id)) {
    throw new HubError(404, "NOT_FOUND", `Notification route '${id}' not found.`);
  }
  const res = await db.prepare(`DELETE FROM notification_routes WHERE id = ?1`).bind(id).run();
  if ((res.meta.changes ?? 0) === 0) {
    throw new HubError(404, "NOT_FOUND", `Notification route '${id}' not found.`);
  }
  return { deletedId: id };
}

export async function loadEnabledRoutesForPlanner(
  db: D1Database,
  nodeId: string | null
): Promise<NotificationRouteCandidateInput[]> {
  const res = nodeId
    ? await db
        .prepare(
          `${ROUTE_SELECT_SQL}
           WHERE r.enabled = 1 AND (r.node_id = '' OR r.node_id = ?1)
           ORDER BY r.created_at ASC, r.id ASC`
        )
        .bind(nodeId)
        .all<NotifyRouteJoinedRow>()
    : await db
        .prepare(
          `${ROUTE_SELECT_SQL}
           WHERE r.enabled = 1 AND r.node_id = ''
           ORDER BY r.created_at ASC, r.id ASC`
        )
        .all<NotifyRouteJoinedRow>();

  return (res.results ?? []).map((row) => {
    const mapped = mapNotifyRouteJoinedRow(row);
    return {
      id: mapped.id,
      name: mapped.name,
      node_id: mapped.node_id,
      project_match: mapped.project_match,
      channel_kind: mapped.channel_kind,
      channel_id: mapped.channel_id,
      channel_label: mapped.channel_label,
      channel_target_host: mapped.channel_target_host,
      channel_valid: mapped.channel_valid,
      event_filter: mapped.event_filter,
      enabled: mapped.enabled,
      bot_key_bound_node_id: row.bot_key_bound_node_id,
      bot_key_allowed_nodes_json: row.bot_key_allowed_nodes_json
    };
  });
}

export async function listMatchingRouteDeliveryCandidates(
  db: D1Database,
  ctx: NotifyRouteMatchContext
): Promise<DeliveryCandidate[]> {
  const routes = await loadEnabledRoutesForPlanner(db, ctx.nodeId);
  const candidates: DeliveryCandidate[] = [];
  const seen = new Set<string>();
  for (const route of routes) {
    if (!route.channel_valid) continue;
    if (route.channel_kind === "bot_webhook") {
      if (
        !isNodeAllowedForClientKey(
          {
            bound_node_id: route.bot_key_bound_node_id,
            allowed_nodes_json: route.bot_key_allowed_nodes_json
          },
          ctx.nodeId
        )
      ) {
        continue;
      }
    }
    if (!matchesNotifyRoute(route, ctx)) continue;
    const dedupKey = `${route.channel_kind}:${route.channel_id}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    candidates.push({
      channelKind: route.channel_kind,
      channelId: route.channel_id,
      channelLabel: route.channel_label,
      targetHost: route.channel_target_host,
      routeMode: "rule"
    });
  }
  return candidates;
}

// ---------------------------------------------------------------------------
// Unified Notification Fan-Out Executor (Single Planner: planNotificationDeliveries)
// ---------------------------------------------------------------------------

export async function assertExplicitNotifyChannelAllowed(
  db: D1Database,
  principal: AuthPrincipal,
  notify: NotifyPolicy
): Promise<void> {
  if (notify.target !== "channel") {
    return;
  }
  if (principal.scope !== "admin") {
    throw new HubError(
      403,
      "FORBIDDEN_SCOPE",
      "Explicit external notification channel selection requires admin scope."
    );
  }
  const channelId = notify.channel_id ?? "";
  if (!CHANNEL_ID_RE.test(channelId)) {
    throw new HubError(400, "BAD_REQUEST", `Invalid notification channel ID '${channelId}'.`);
  }
  const row = await db
    .prepare(`SELECT id FROM notification_channels WHERE id = ?1 LIMIT 1`)
    .bind(channelId)
    .first<{ id: string }>();
  if (!row) {
    throw new HubError(400, "BAD_REQUEST", `Notification channel '${channelId}' not found.`);
  }
}

async function loadExplicitExternalChannelForPlanner(
  db: D1Database,
  channelId: string
): Promise<NotificationExplicitChannelInput | null> {
  if (!CHANNEL_ID_RE.test(channelId)) {
    return null;
  }
  const row = await db
    .prepare(
      `SELECT c.id, c.kind, c.name, c.target_host, c.enabled,
              c.discord_transport, c.discord_app_id,
              da.enabled AS app_enabled, dk.revoked_at AS app_key_revoked_at, dk.scope AS app_key_scope
       FROM notification_channels c
       LEFT JOIN discord_apps da ON da.application_id = c.discord_app_id
       LEFT JOIN api_keys dk ON dk.id = da.key_id
       WHERE c.id = ?1 LIMIT 1`
    )
    .bind(channelId)
    .first<{
      id: string;
      kind: ExternalNotifyChannelKind;
      name: string;
      target_host: string;
      enabled: number;
      discord_transport: DiscordTransport;
      discord_app_id: string | null;
      app_enabled: number | null;
      app_key_revoked_at: string | null;
      app_key_scope: ApiScope | null;
    }>();
  if (!row) {
    return null;
  }
  let valid = row.enabled === 1;
  if (valid && row.kind === "discord" && row.discord_transport === "bot") {
    valid =
      row.discord_app_id !== null &&
      isDiscordAppValid({
        enabled: row.app_enabled,
        key_revoked_at: row.app_key_revoked_at,
        scope: row.app_key_scope
      });
  }
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    target_host: row.target_host,
    valid
  };
}

async function executePlannedDeliveries(
  db: D1Database,
  env: Env,
  params: {
    event: NotificationEventInput;
    policy: NotificationPlanPolicy;
    creatorKey?: NotificationCreatorKeyInput | null;
    explicitChannel?: NotificationExplicitChannelInput | null;
    nativeCooldown?: {
      agent: string;
      nativeSessionId: string;
    };
  }
): Promise<{ enqueuedAny: boolean; insertedCount: number }> {
  const [routes, webPushSubscriptions] = await Promise.all([
    loadEnabledRoutesForPlanner(db, params.event.nodeId),
    listActiveWebPushSubscriptionsForPlanner(db)
  ]);

  const plan = planNotificationDeliveries(params.event, params.policy, {
    creatorKey: params.creatorKey ?? null,
    explicitChannel: params.explicitChannel ?? null,
    routes,
    webPushSubscriptions
  });

  if (plan.deliveries.length === 0) {
    return { enqueuedAny: false, insertedCount: 0 };
  }

  const now = nowIso();
  const isNonUrgentNative =
    params.event.sourceKind === "native_event" &&
    (params.event.triggerEvent === "turn_summary" || params.event.triggerEvent === "progress");
  const quietSec = isNonUrgentNative ? getNativeNotifyQuietSec(env) : 0;
  const cooldownSec = isNonUrgentNative ? getNativeNotifyCooldownSec(env) : 0;
  const cooldownCutoffIso =
    isNonUrgentNative && cooldownSec > 0
      ? new Date(Date.now() - cooldownSec * 1000).toISOString()
      : "";

  let enqueuedAny = false;
  let insertedCount = 0;

  for (const cand of plan.deliveries) {
    const dlvId = newId("dlv");
    const nodeIdForRow =
      params.event.nodeId || (params.event.sourceKind === "board_message" ? "board" : "");

    if (cand.initialStatus === "failed") {
      const failRes = await db
        .prepare(
          `INSERT OR IGNORE INTO notification_deliveries (
             id, source_kind, source_id, trigger_event, node_id,
             channel_kind, channel_id, channel_label, target_host, route_mode,
             status, attempts, http_status, error_code, error_message, sent_at, created_at, updated_at
           ) VALUES (
             ?1, ?2, ?3, ?4, ?5,
             ?6, ?7, ?8, ?9, ?10,
             'failed', 0, NULL, ?11, ?12, NULL, ?13, ?13
           )`
        )
        .bind(
          dlvId,
          params.event.sourceKind,
          params.event.sourceId,
          params.event.triggerEvent as DeliveryTriggerEvent,
          nodeIdForRow,
          cand.channelKind,
          cand.channelId,
          cand.channelLabel,
          cand.targetHost,
          cand.routeMode,
          cand.errorCode,
          cand.errorMessage,
          now
        )
        .run();
      if ((failRes.meta.changes ?? 0) === 1) {
        insertedCount += 1;
      }
      continue;
    }

    if (
      isNonUrgentNative &&
      params.nativeCooldown &&
      params.nativeCooldown.nativeSessionId !== "" &&
      cooldownSec > 0
    ) {
      const hitCooldown = await hasRecentNonUrgentSessionDelivery(
        db,
        nodeIdForRow,
        params.nativeCooldown.agent,
        params.nativeCooldown.nativeSessionId,
        cand.channelKind,
        cand.channelId,
        cooldownCutoffIso
      );
      if (hitCooldown) {
        const skipRes = await db
          .prepare(
            `INSERT OR IGNORE INTO notification_deliveries (
               id, source_kind, source_id, trigger_event, node_id,
               channel_kind, channel_id, channel_label, target_host, route_mode,
               status, attempts, http_status, error_code, error_message, sent_at, created_at, updated_at
             ) VALUES (
               ?1, ?2, ?3, ?4, ?5,
               ?6, ?7, ?8, ?9, ?10,
               'skipped', 0, NULL, 'SESSION_COOLDOWN_ACTIVE', 'Skipped: session cooldown window active', NULL, ?11, ?11
             )`
          )
          .bind(
            dlvId,
            params.event.sourceKind,
            params.event.sourceId,
            params.event.triggerEvent as DeliveryTriggerEvent,
            nodeIdForRow,
            cand.channelKind,
            cand.channelId,
            cand.channelLabel,
            cand.targetHost,
            cand.routeMode,
            now
          )
          .run();
        if ((skipRes.meta.changes ?? 0) === 1) {
          insertedCount += 1;
        }
        continue;
      }
    }

    const res = await db
      .prepare(
        `INSERT OR IGNORE INTO notification_deliveries (
           id, source_kind, source_id, trigger_event, node_id,
           channel_kind, channel_id, channel_label, target_host, route_mode,
           status, attempts, http_status, error_code, error_message, sent_at, created_at, updated_at
         ) VALUES (
           ?1, ?2, ?3, ?4, ?5,
           ?6, ?7, ?8, ?9, ?10,
           'queued', 0, NULL, '', '', NULL, ?11, ?11
         )`
      )
      .bind(
        dlvId,
        params.event.sourceKind,
        params.event.sourceId,
        params.event.triggerEvent as DeliveryTriggerEvent,
        nodeIdForRow,
        cand.channelKind,
        cand.channelId,
        cand.channelLabel,
        cand.targetHost,
        cand.routeMode,
        now
      )
      .run();

    if ((res.meta.changes ?? 0) === 1) {
      insertedCount += 1;
      if (isNonUrgentNative && quietSec > 0) {
        await env.NOTIFY_QUEUE.send({ kind: "delivery", delivery_id: dlvId }, { delaySeconds: quietSec });
      } else {
        await env.NOTIFY_QUEUE.send({ kind: "delivery", delivery_id: dlvId });
      }
      enqueuedAny = true;
    }
  }

  return { enqueuedAny, insertedCount };
}

export async function enqueueRunNotificationIfNeeded(
  db: D1Database,
  env: Env,
  run: RunRow,
  event: NotifyEvent
): Promise<boolean> {
  const policy = parseNotifyPolicy(run.notify_policy_json);

  let creatorKey: NotificationCreatorKeyInput | null = null;
  if (run.created_by_key_id) {
    const row = await db
      .prepare(
        `SELECT id, name, scope, revoked_at, notify_webhook_host,
                CASE WHEN notify_webhook_ciphertext IS NOT NULL AND notify_webhook_ciphertext != '' THEN 1 ELSE 0 END AS has_webhook
         FROM api_keys WHERE id = ?1 LIMIT 1`
      )
      .bind(run.created_by_key_id)
      .first<{
        id: string;
        name: string;
        scope: ApiScope;
        revoked_at: string | null;
        notify_webhook_host: string;
        has_webhook: number;
      }>();
    if (row) {
      creatorKey = {
        id: row.id,
        name: row.name,
        scope: row.scope,
        revoked_at: row.revoked_at,
        notify_webhook_host: row.notify_webhook_host ?? "",
        has_webhook: row.has_webhook === 1
      };
    }
  }

  const explicitChannel =
    policy.target === "channel" && policy.channel_id
      ? await loadExplicitExternalChannelForPlanner(db, policy.channel_id)
      : null;

  const node = await getNodeById(db, run.node_id);
  const projectKey = resolveWorkspaceProjectKey(node?.workspaces ?? [], run.workdir);

  const result = await executePlannedDeliveries(db, env, {
    event: {
      sourceKind: "run",
      sourceId: run.id,
      triggerEvent: event,
      nodeId: run.node_id,
      workdir: run.workdir,
      projectKey,
      depth: run.depth,
      createdByKeyId: run.created_by_key_id,
      creatorKeyScope: creatorKey?.scope ?? null
    },
    policy: { runNotify: policy },
    creatorKey,
    explicitChannel
  });

  if (result.insertedCount > 0) {
    await recomputeSourceNotifyStatus(db, "run", run.id);
  }
  return result.enqueuedAny;
}

export async function enqueueNativeEventNotifications(
  db: D1Database,
  env: Env,
  params: {
    eventRowId: string;
    nodeId: string;
    eventKind: NativeEventKind;
    agent: string;
    nativeSessionId: string;
    workdir: string;
    projectKey: string;
  }
): Promise<void> {
  await executePlannedDeliveries(db, env, {
    event: {
      sourceKind: "native_event",
      sourceId: params.eventRowId,
      triggerEvent: params.eventKind,
      nodeId: params.nodeId,
      workdir: params.workdir,
      projectKey: params.projectKey
    },
    policy: {},
    nativeCooldown: {
      agent: params.agent,
      nativeSessionId: params.nativeSessionId
    }
  });
  await recomputeSourceNotifyStatus(db, "native_event", params.eventRowId);
}

export async function enqueueBoardQuestionNotification(
  db: D1Database,
  env: Env,
  params: {
    messageId: string;
    sourceNode: string;
    boardChannel: string;
  }
): Promise<boolean> {
  const result = await executePlannedDeliveries(db, env, {
    event: {
      sourceKind: "board_message",
      sourceId: params.messageId,
      triggerEvent: "question_opened",
      nodeId: params.sourceNode || null,
      boardChannel: params.boardChannel
    },
    policy: {}
  });
  return result.enqueuedAny;
}
