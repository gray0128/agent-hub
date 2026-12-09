import { randomFillSync } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  ApprovalRow,
  ApprovalStatus,
  ProactiveDeliveryMode,
  ProactiveEventRow,
  ProactiveEventSource,
  ProactiveEventStatus,
  RoutineMissedPolicy,
  RoutinePolicy,
  RoutineRow,
  RoutineRunRow,
  RoutineRunStatus,
  RoutineScheduleKind,
  RoutineSyncStatus,
  RunWatchRow,
  RunWatchStatus,
  ThinkingLevel,
  ThreadKind,
  ThreadRow
} from "../types";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
let lastUlidTime = -1;
const lastUlidRand = new Uint8Array(10);

export function newUlid(): string {
  const now = Date.now();
  let tsPart = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    tsPart = CROCKFORD[t % 32]! + tsPart;
    t = Math.floor(t / 32);
  }
  if (now === lastUlidTime) {
    let carry = 1;
    for (let i = lastUlidRand.length - 1; i >= 0 && carry > 0; i--) {
      const next = (lastUlidRand[i]! + carry) & 0xff;
      carry = lastUlidRand[i]! + carry > 0xff ? 1 : 0;
      lastUlidRand[i] = next;
    }
    if (carry > 0) {
      randomFillSync(lastUlidRand);
    }
  } else {
    lastUlidTime = now;
    randomFillSync(lastUlidRand);
  }
  let randPart = "";
  let buffer = 0;
  let bits = 0;
  for (const b of lastUlidRand) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      randPart += CROCKFORD[(buffer >> bits) & 31]!;
    }
  }
  return tsPart + randPart;
}

export function newBotId(prefix: "rtn" | "rtr" | "pev"): string {
  return `${prefix}_${newUlid()}`;
}

export function nowIso(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

export function routineSyntheticChannelId(routineId: string, slotKey: string): string {
  return `routine:${routineId}:${slotKey}`;
}

export function eventSyntheticChannelId(proactiveEventId: string): string {
  return `event:${proactiveEventId}`;
}

interface RawThreadRow {
  discord_channel_id: string;
  guild_id: string | null;
  parent_channel_id: string | null;
  pi_conversation_id: string;
  owner_user_id: string;
  kind: ThreadKind;
  routine_id: string | null;
  proactive_source: string | null;
  upgraded_to_chat_at: string | null;
  pending_context_note: string | null;
  model_provider: string | null;
  model_id: string | null;
  thinking_level: string | null;
  last_discord_message_id: string | null;
  created_at: string;
  updated_at: string;
}

interface RawRoutineRow {
  id: string;
  name: string;
  cron_expr: string;
  timezone: string;
  prompt: string;
  target_channel_id: string;
  enabled: number;
  policy: RoutinePolicy;
  schedule_kind: RoutineScheduleKind;
  run_at: string | null;
  delivery_mode: ProactiveDeliveryMode;
  silent_if_noop: number;
  respect_quiet_hours: number;
  pinned_node_id: string | null;
  pinned_workdir: string | null;
  pinned_agent: string | null;
  model_provider: string | null;
  model_id: string | null;
  thinking_level: string | null;
  missed_policy: RoutineMissedPolicy;
  created_by_user_id: string;
  mynote_block_id: string | null;
  mynote_heads_json: string | null;
  spec_hash: string | null;
  approved_pinned_fingerprint: string | null;
  pending_pinned_fingerprint: string | null;
  pending_approval_id: string | null;
  pending_approval_message_id: string | null;
  sync_status: RoutineSyncStatus;
  sync_error: string;
  last_slot_key: string | null;
  last_run_at: string | null;
  last_status: RoutineRunStatus | null;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
}

interface RawProactiveEventRow {
  id: string;
  dedup_key: string;
  source: ProactiveEventSource;
  entity_key: string;
  day_key: string;
  urgent: number;
  status: ProactiveEventStatus;
  suppress_reason: string;
  pi_conversation_id: string | null;
  discord_channel_id: string | null;
  discord_message_id: string | null;
  error_message: string;
  created_at: string;
  finished_at: string | null;
}

function mapThreadRow(raw: RawThreadRow): ThreadRow {
  return {
    discord_channel_id: raw.discord_channel_id,
    guild_id: raw.guild_id,
    parent_channel_id: raw.parent_channel_id,
    pi_conversation_id: raw.pi_conversation_id,
    owner_user_id: raw.owner_user_id,
    kind: raw.kind,
    routine_id: raw.routine_id,
    proactive_source: raw.proactive_source ?? null,
    upgraded_to_chat_at: raw.upgraded_to_chat_at ?? null,
    pending_context_note: raw.pending_context_note ?? null,
    model_provider: raw.model_provider,
    model_id: raw.model_id,
    thinking_level: raw.thinking_level as ThinkingLevel | null,
    last_discord_message_id: raw.last_discord_message_id,
    created_at: raw.created_at,
    updated_at: raw.updated_at
  };
}

function mapRoutineRow(raw: RawRoutineRow): RoutineRow {
  return {
    id: raw.id,
    name: raw.name,
    cron_expr: raw.cron_expr,
    timezone: raw.timezone,
    prompt: raw.prompt,
    target_channel_id: raw.target_channel_id,
    enabled: raw.enabled === 1,
    policy: raw.policy,
    schedule_kind: raw.schedule_kind ?? "cron",
    run_at: raw.run_at ?? null,
    delivery_mode: raw.delivery_mode ?? "thread",
    silent_if_noop: raw.silent_if_noop !== 0,
    respect_quiet_hours: raw.respect_quiet_hours !== 0,
    pinned_node_id: raw.pinned_node_id,
    pinned_workdir: raw.pinned_workdir,
    pinned_agent: raw.pinned_agent,
    model_provider: raw.model_provider,
    model_id: raw.model_id,
    thinking_level: raw.thinking_level as ThinkingLevel | null,
    missed_policy: raw.missed_policy,
    created_by_user_id: raw.created_by_user_id,
    mynote_block_id: raw.mynote_block_id ?? null,
    mynote_heads_json: raw.mynote_heads_json ?? null,
    spec_hash: raw.spec_hash ?? null,
    approved_pinned_fingerprint: raw.approved_pinned_fingerprint ?? null,
    pending_pinned_fingerprint: raw.pending_pinned_fingerprint ?? null,
    pending_approval_id: raw.pending_approval_id ?? null,
    pending_approval_message_id: raw.pending_approval_message_id ?? null,
    sync_status: raw.sync_status ?? "local",
    sync_error: raw.sync_error ?? "",
    last_slot_key: raw.last_slot_key,
    last_run_at: raw.last_run_at,
    last_status: raw.last_status,
    next_run_at: raw.next_run_at,
    created_at: raw.created_at,
    updated_at: raw.updated_at
  };
}

function mapProactiveEventRow(raw: RawProactiveEventRow): ProactiveEventRow {
  return {
    id: raw.id,
    dedup_key: raw.dedup_key,
    source: raw.source,
    entity_key: raw.entity_key,
    day_key: raw.day_key,
    urgent: raw.urgent === 1,
    status: raw.status,
    suppress_reason: raw.suppress_reason,
    pi_conversation_id: raw.pi_conversation_id,
    discord_channel_id: raw.discord_channel_id,
    discord_message_id: raw.discord_message_id,
    error_message: raw.error_message,
    created_at: raw.created_at,
    finished_at: raw.finished_at
  };
}

function mapRunWatchRow(raw: RunWatchRow): RunWatchRow {
  return { ...raw };
}

function mapApprovalRow(raw: ApprovalRow): ApprovalRow {
  return { ...raw };
}

function mapRoutineRunRow(raw: RoutineRunRow): RoutineRunRow {
  return { ...raw };
}

export interface UpsertChatThreadInput {
  readonly discordChannelId: string;
  readonly guildId: string | null;
  readonly parentChannelId: string | null;
  readonly piConversationId: string;
  readonly ownerUserId: string;
  readonly modelProvider?: string | null;
  readonly modelId?: string | null;
  readonly thinkingLevel?: ThinkingLevel | null;
  readonly lastDiscordMessageId?: string | null;
  readonly now?: string;
}

export interface CreateRoutineThreadInput {
  readonly routineId: string;
  readonly slotKey: string;
  readonly targetChannelId: string;
  readonly piConversationId: string;
  readonly ownerUserId: string;
  readonly proactiveSource?: string | null;
  readonly modelProvider?: string | null;
  readonly modelId?: string | null;
  readonly thinkingLevel?: ThinkingLevel | null;
  readonly now?: string;
}

export interface CreateEventThreadInput {
  readonly proactiveEventId: string;
  readonly targetChannelId: string;
  readonly piConversationId: string;
  readonly ownerUserId: string;
  readonly source: ProactiveEventSource;
  readonly modelProvider?: string | null;
  readonly modelId?: string | null;
  readonly thinkingLevel?: ThinkingLevel | null;
  readonly now?: string;
}

export interface BindProactiveThreadInput {
  readonly piConversationId: string;
  readonly discordChannelId: string;
  readonly guildId: string | null;
  readonly parentChannelId: string | null;
  readonly lastDiscordMessageId?: string | null;
  readonly now?: string;
}

export interface InsertRunWatchInput {
  readonly ahubRunId: string;
  readonly piTaskId: string;
  readonly piConversationId: string;
  readonly discordChannelId: string;
  readonly signalKey: string;
  readonly pollAttempt?: number;
  readonly lastHubStatus?: string;
  readonly now?: string;
}

export interface InsertApprovalInput {
  readonly approvalId: string;
  readonly piTaskId: string;
  readonly piConversationId: string;
  readonly signalKey: string;
  readonly toolName: string;
  readonly requesterUserId: string;
  readonly discordChannelId: string;
  readonly discordMessageId?: string | null;
  readonly summaryJson: string;
  readonly expiresAt: string;
  readonly now?: string;
}

export interface ResolveApprovalCasInput {
  readonly approvalId: string;
  readonly nextStatus: Exclude<ApprovalStatus, "pending">;
  readonly resolvedByUserId: string | null;
  readonly expectedRequesterUserId?: string;
  readonly now?: string;
}

export type ResolveApprovalCasResult =
  | { readonly ok: true; readonly row: ApprovalRow }
  | {
      readonly ok: false;
      readonly reason: "not_found" | "already_resolved" | "requester_mismatch" | "expired";
      readonly row?: ApprovalRow;
    };

export interface CreateRoutineInput {
  readonly name: string;
  readonly cronExpr: string;
  readonly timezone: string;
  readonly prompt: string;
  readonly targetChannelId: string;
  readonly enabled?: boolean;
  readonly policy?: RoutinePolicy;
  readonly scheduleKind?: RoutineScheduleKind;
  readonly runAt?: string | null;
  readonly deliveryMode?: ProactiveDeliveryMode;
  readonly silentIfNoop?: boolean;
  readonly respectQuietHours?: boolean;
  readonly pinnedNodeId?: string | null;
  readonly pinnedWorkdir?: string | null;
  readonly pinnedAgent?: string | null;
  readonly modelProvider?: string | null;
  readonly modelId?: string | null;
  readonly thinkingLevel?: ThinkingLevel | null;
  readonly missedPolicy?: RoutineMissedPolicy;
  readonly createdByUserId: string;
  readonly mynoteBlockId?: string | null;
  readonly mynoteHeadsJson?: string | null;
  readonly specHash?: string | null;
  readonly approvedPinnedFingerprint?: string | null;
  readonly pendingPinnedFingerprint?: string | null;
  readonly pendingApprovalId?: string | null;
  readonly pendingApprovalMessageId?: string | null;
  readonly syncStatus?: RoutineSyncStatus;
  readonly syncError?: string;
  readonly nextRunAt: string | null;
  readonly now?: string;
}

export interface UpsertSyncedRoutineInput {
  readonly existingId?: string;
  readonly mynoteBlockId: string;
  readonly mynoteHeadsJson: string;
  readonly specHash: string;
  readonly name: string;
  readonly cronExpr: string;
  readonly timezone: string;
  readonly prompt: string;
  readonly targetChannelId: string;
  readonly enabled: boolean;
  readonly policy: RoutinePolicy;
  readonly deliveryMode: ProactiveDeliveryMode;
  readonly silentIfNoop: boolean;
  readonly respectQuietHours: boolean;
  readonly pinnedNodeId: string | null;
  readonly pinnedWorkdir: string | null;
  readonly pinnedAgent: string | null;
  readonly modelProvider: string | null;
  readonly modelId: string | null;
  readonly thinkingLevel: ThinkingLevel | null;
  readonly missedPolicy: RoutineMissedPolicy;
  readonly createdByUserId: string;
  readonly approvedPinnedFingerprint: string | null;
  readonly pendingPinnedFingerprint: string | null;
  readonly pendingApprovalId: string | null;
  readonly pendingApprovalMessageId: string | null;
  readonly syncStatus: RoutineSyncStatus;
  readonly syncError: string;
  readonly nextRunAt: string | null;
  readonly now?: string;
}

export interface BindRoutineMynoteBlockInput {
  readonly routineId: string;
  readonly mynoteBlockId: string;
  readonly mynoteHeadsJson: string;
  readonly specHash: string;
  readonly approvedPinnedFingerprint?: string | null;
  readonly pendingPinnedFingerprint?: string | null;
  readonly pendingApprovalId?: string | null;
  readonly pendingApprovalMessageId?: string | null;
  readonly syncStatus?: RoutineSyncStatus;
  readonly syncError?: string;
  readonly now?: string;
}

export interface MarkRoutineSyncStatePatch {
  readonly mynoteHeadsJson?: string | null;
  readonly specHash?: string | null;
  readonly approvedPinnedFingerprint?: string | null;
  readonly pendingPinnedFingerprint?: string | null;
  readonly pendingApprovalId?: string | null;
  readonly pendingApprovalMessageId?: string | null;
  readonly syncStatus?: RoutineSyncStatus;
  readonly syncError?: string;
  readonly enabled?: boolean;
  readonly nextRunAt?: string | null;
  readonly now?: string;
}

export type ResolvePinnedApprovalCasResult =
  | { readonly ok: true; readonly routine: RoutineRow }
  | { readonly ok: false; readonly reason: "not_found" | "already_resolved" };

export interface SyncAlertRow {
  readonly alert_key: string;
  readonly error_hash: string;
  readonly notified_at: string;
}

export interface UpdateRoutinePatch {
  readonly cronExpr?: string;
  readonly timezone?: string;
  readonly prompt?: string;
  readonly targetChannelId?: string;
  readonly enabled?: boolean;
  readonly policy?: RoutinePolicy;
  readonly scheduleKind?: RoutineScheduleKind;
  readonly runAt?: string | null;
  readonly deliveryMode?: ProactiveDeliveryMode;
  readonly silentIfNoop?: boolean;
  readonly respectQuietHours?: boolean;
  readonly pinnedNodeId?: string | null;
  readonly pinnedWorkdir?: string | null;
  readonly pinnedAgent?: string | null;
  readonly modelProvider?: string | null;
  readonly modelId?: string | null;
  readonly thinkingLevel?: ThinkingLevel | null;
  readonly missedPolicy?: RoutineMissedPolicy;
  readonly nextRunAt?: string | null;
  readonly now?: string;
}

export interface TryInsertProactiveEventInput {
  readonly dedupKey: string;
  readonly source: ProactiveEventSource;
  readonly entityKey: string;
  readonly dayKey: string;
  readonly urgent?: boolean;
  readonly status?: ProactiveEventStatus;
  readonly suppressReason?: string;
  readonly piConversationId?: string | null;
  readonly now?: string;
}

export interface FinishProactiveEventInput {
  readonly id: string;
  readonly status: Exclude<ProactiveEventStatus, "running">;
  readonly suppressReason?: string;
  readonly piConversationId?: string | null;
  readonly discordChannelId?: string | null;
  readonly discordMessageId?: string | null;
  readonly errorMessage?: string;
  readonly now?: string;
}

export interface TryClaimRoutineSlotInput {
  readonly routineId: string;
  readonly slotKey: string;
  readonly piConversationId: string;
  readonly nextRunAt: string | null;
  readonly now?: string;
  readonly staleRunningTimeoutMs?: number;
}

export type TryClaimRoutineSlotResult =
  | { readonly claimed: true; readonly routineRun: RoutineRunRow }
  | {
      readonly claimed: false;
      readonly reason: "routine_not_found" | "duplicate_slot" | "previous_run_active";
      readonly routineRun?: RoutineRunRow;
    };

export interface FinishRoutineRunInput {
  readonly routineRunId: string;
  readonly routineId: string;
  readonly status: Exclude<RoutineRunStatus, "running">;
  readonly piSubmissionId?: string | null;
  readonly discordMessageId?: string | null;
  readonly errorMessage?: string;
  readonly now?: string;
}

const DEFAULT_STALE_RUNNING_MS = 30 * 60_000;

export class BotStateRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  vacuumInto(destPath: string): void {
    this.db.prepare("VACUUM INTO ?").run(destPath);
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  // --- bot_threads ---

  getThreadByChannelId(discordChannelId: string): ThreadRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM bot_threads WHERE discord_channel_id = ?")
      .get(discordChannelId) as RawThreadRow | undefined;
    return row ? mapThreadRow(row) : undefined;
  }

  getThreadByConversationId(piConversationId: string): ThreadRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM bot_threads WHERE pi_conversation_id = ?")
      .get(piConversationId) as RawThreadRow | undefined;
    return row ? mapThreadRow(row) : undefined;
  }

  upsertChatThread(input: UpsertChatThreadInput): ThreadRow {
    const ts = input.now ?? nowIso();
    const row = this.db
      .prepare(
        `INSERT INTO bot_threads (
          discord_channel_id, guild_id, parent_channel_id, pi_conversation_id,
          owner_user_id, kind, routine_id, model_provider, model_id, thinking_level,
          last_discord_message_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'chat', NULL, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(discord_channel_id) DO UPDATE SET
          guild_id = excluded.guild_id,
          parent_channel_id = excluded.parent_channel_id,
          owner_user_id = excluded.owner_user_id,
          last_discord_message_id = COALESCE(excluded.last_discord_message_id, bot_threads.last_discord_message_id),
          updated_at = excluded.updated_at
        RETURNING *`
      )
      .get(
        input.discordChannelId,
        input.guildId,
        input.parentChannelId,
        input.piConversationId,
        input.ownerUserId,
        input.modelProvider ?? null,
        input.modelId ?? null,
        input.thinkingLevel ?? null,
        input.lastDiscordMessageId ?? null,
        ts,
        ts
      ) as unknown as RawThreadRow;
    return mapThreadRow(row);
  }

  createRoutineThread(input: CreateRoutineThreadInput): ThreadRow {
    const ts = input.now ?? nowIso();
    const syntheticId = routineSyntheticChannelId(input.routineId, input.slotKey);
    const row = this.db
      .prepare(
        `INSERT INTO bot_threads (
          discord_channel_id, guild_id, parent_channel_id, pi_conversation_id,
          owner_user_id, kind, routine_id, proactive_source, upgraded_to_chat_at,
          pending_context_note, model_provider, model_id, thinking_level,
          last_discord_message_id, created_at, updated_at
        ) VALUES (?, NULL, ?, ?, ?, 'routine', ?, ?, NULL, NULL, ?, ?, ?, NULL, ?, ?)
        RETURNING *`
      )
      .get(
        syntheticId,
        input.targetChannelId,
        input.piConversationId,
        input.ownerUserId,
        input.routineId,
        input.proactiveSource ?? null,
        input.modelProvider ?? null,
        input.modelId ?? null,
        input.thinkingLevel ?? null,
        ts,
        ts
      ) as unknown as RawThreadRow;
    return mapThreadRow(row);
  }

  createEventThread(input: CreateEventThreadInput): ThreadRow {
    const ts = input.now ?? nowIso();
    const syntheticId = eventSyntheticChannelId(input.proactiveEventId);
    const row = this.db
      .prepare(
        `INSERT INTO bot_threads (
          discord_channel_id, guild_id, parent_channel_id, pi_conversation_id,
          owner_user_id, kind, routine_id, proactive_source, upgraded_to_chat_at,
          pending_context_note, model_provider, model_id, thinking_level,
          last_discord_message_id, created_at, updated_at
        ) VALUES (?, NULL, ?, ?, ?, 'event', NULL, ?, NULL, NULL, ?, ?, ?, NULL, ?, ?)
        RETURNING *`
      )
      .get(
        syntheticId,
        input.targetChannelId,
        input.piConversationId,
        input.ownerUserId,
        input.source,
        input.modelProvider ?? null,
        input.modelId ?? null,
        input.thinkingLevel ?? null,
        ts,
        ts
      ) as unknown as RawThreadRow;
    return mapThreadRow(row);
  }

  bindProactiveThread(input: BindProactiveThreadInput): ThreadRow | undefined {
    const ts = input.now ?? nowIso();
    return this.runInTransaction(() => {
      const existing = this.getThreadByConversationId(input.piConversationId);
      if (!existing) {
        return undefined;
      }
      const oldChannelId = existing.discord_channel_id;
      const updated = this.db
        .prepare(
          `UPDATE bot_threads
           SET discord_channel_id = ?,
               guild_id = ?,
               parent_channel_id = ?,
               last_discord_message_id = COALESCE(?, last_discord_message_id),
               updated_at = ?
           WHERE pi_conversation_id = ?
           RETURNING *`
        )
        .get(
          input.discordChannelId,
          input.guildId,
          input.parentChannelId,
          input.lastDiscordMessageId ?? null,
          ts,
          input.piConversationId
        ) as RawThreadRow | undefined;

      if (oldChannelId !== input.discordChannelId) {
        this.db
          .prepare(
            `UPDATE bot_run_watches
             SET discord_channel_id = ?, updated_at = ?
             WHERE pi_conversation_id = ? AND discord_channel_id = ?`
          )
          .run(input.discordChannelId, ts, input.piConversationId, oldChannelId);
      }

      return updated ? mapThreadRow(updated) : undefined;
    });
  }

  upgradeThreadToChat(discordChannelId: string, now = nowIso()): ThreadRow | undefined {
    const row = this.db
      .prepare(
        `UPDATE bot_threads
         SET kind = 'chat',
             upgraded_to_chat_at = COALESCE(upgraded_to_chat_at, ?),
             updated_at = ?
         WHERE discord_channel_id = ? AND kind != 'chat'
         RETURNING *`
      )
      .get(now, now, discordChannelId) as RawThreadRow | undefined;
    return row ? mapThreadRow(row) : undefined;
  }

  setThreadPendingContext(discordChannelId: string, note: string, now = nowIso()): boolean {
    const trimmed = note.trim().slice(0, 2000);
    if (!trimmed) return false;
    const res = this.db
      .prepare(
        `UPDATE bot_threads
         SET pending_context_note = CASE
               WHEN pending_context_note IS NULL OR pending_context_note = '' THEN ?
               ELSE substr(pending_context_note || char(10) || '---' || char(10) || ?, 1, 2000)
             END,
             updated_at = ?
         WHERE discord_channel_id = ?`
      )
      .run(trimmed, trimmed, now, discordChannelId);
    return Number(res.changes) > 0;
  }

  consumeThreadPendingContext(discordChannelId: string, now = nowIso()): string | null {
    return this.runInTransaction(() => {
      const row = this.db
        .prepare("SELECT pending_context_note FROM bot_threads WHERE discord_channel_id = ?")
        .get(discordChannelId) as { pending_context_note: string | null } | undefined;
      if (!row || !row.pending_context_note) {
        return null;
      }
      this.db
        .prepare(
          "UPDATE bot_threads SET pending_context_note = NULL, updated_at = ? WHERE discord_channel_id = ?"
        )
        .run(now, discordChannelId);
      return row.pending_context_note;
    });
  }

  updateThreadModel(
    discordChannelId: string,
    patch: {
      readonly modelProvider: string | null;
      readonly modelId: string | null;
      readonly thinkingLevel: ThinkingLevel | null;
    },
    now = nowIso()
  ): ThreadRow | undefined {
    const row = this.db
      .prepare(
        `UPDATE bot_threads
         SET model_provider = ?, model_id = ?, thinking_level = ?, updated_at = ?
         WHERE discord_channel_id = ?
         RETURNING *`
      )
      .get(
        patch.modelProvider,
        patch.modelId,
        patch.thinkingLevel,
        now,
        discordChannelId
      ) as RawThreadRow | undefined;
    return row ? mapThreadRow(row) : undefined;
  }

  touchThreadMessage(
    discordChannelId: string,
    lastDiscordMessageId: string,
    now = nowIso()
  ): void {
    this.db
      .prepare(
        `UPDATE bot_threads
         SET last_discord_message_id = ?, updated_at = ?
         WHERE discord_channel_id = ?`
      )
      .run(lastDiscordMessageId, now, discordChannelId);
  }

  // --- bot_run_watches ---

  insertRunWatch(input: InsertRunWatchInput): RunWatchRow {
    const ts = input.now ?? nowIso();
    const row = this.db
      .prepare(
        `INSERT INTO bot_run_watches (
          ahub_run_id, pi_task_id, pi_conversation_id, discord_channel_id,
          signal_key, poll_attempt, status, last_hub_status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'watching', ?, ?, ?)
        ON CONFLICT(ahub_run_id) DO UPDATE SET
          pi_task_id = excluded.pi_task_id,
          pi_conversation_id = excluded.pi_conversation_id,
          discord_channel_id = excluded.discord_channel_id,
          signal_key = excluded.signal_key,
          poll_attempt = excluded.poll_attempt,
          status = 'watching',
          last_hub_status = excluded.last_hub_status,
          updated_at = excluded.updated_at
        RETURNING *`
      )
      .get(
        input.ahubRunId,
        input.piTaskId,
        input.piConversationId,
        input.discordChannelId,
        input.signalKey,
        input.pollAttempt ?? 0,
        input.lastHubStatus ?? "queued",
        ts,
        ts
      ) as unknown as RunWatchRow;
    return mapRunWatchRow(row);
  }

  getRunWatch(ahubRunId: string): RunWatchRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM bot_run_watches WHERE ahub_run_id = ?")
      .get(ahubRunId) as RunWatchRow | undefined;
    return row ? mapRunWatchRow(row) : undefined;
  }

  listActiveRunWatches(): RunWatchRow[] {
    const rows = this.db
      .prepare("SELECT * FROM bot_run_watches WHERE status = 'watching' ORDER BY created_at ASC")
      .all() as unknown as RunWatchRow[];
    return rows.map(mapRunWatchRow);
  }

  listActiveRunWatchesByChannel(discordChannelId: string): RunWatchRow[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM bot_run_watches WHERE status = 'watching' AND discord_channel_id = ? ORDER BY created_at ASC"
      )
      .all(discordChannelId) as unknown as RunWatchRow[];
    return rows.map(mapRunWatchRow);
  }

  advanceRunWatchPoll(
    ahubRunId: string,
    nextSignalKey: string,
    pollAttempt: number,
    lastHubStatus?: string,
    now = nowIso()
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE bot_run_watches
         SET signal_key = ?,
             poll_attempt = ?,
             last_hub_status = COALESCE(?, last_hub_status),
             updated_at = ?
         WHERE ahub_run_id = ? AND status = 'watching'`
      )
      .run(nextSignalKey, pollAttempt, lastHubStatus ?? null, now, ahubRunId);
    return Number(res.changes) > 0;
  }

  settleRunWatch(
    ahubRunId: string,
    status: Exclude<RunWatchStatus, "watching">,
    lastHubStatus?: string,
    now = nowIso()
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE bot_run_watches
         SET status = ?,
             last_hub_status = COALESCE(?, last_hub_status),
             updated_at = ?
         WHERE ahub_run_id = ? AND status = 'watching'`
      )
      .run(status, lastHubStatus ?? null, now, ahubRunId);
    return Number(res.changes) > 0;
  }

  updateRunWatchHubStatus(ahubRunId: string, lastHubStatus: string, now = nowIso()): void {
    this.db
      .prepare(
        `UPDATE bot_run_watches
         SET last_hub_status = ?, updated_at = ?
         WHERE ahub_run_id = ? AND status = 'watching'`
      )
      .run(lastHubStatus, now, ahubRunId);
  }

  // --- bot_approvals ---

  insertApproval(input: InsertApprovalInput): ApprovalRow {
    const ts = input.now ?? nowIso();
    const row = this.db
      .prepare(
        `INSERT INTO bot_approvals (
          approval_id, pi_task_id, pi_conversation_id, signal_key, tool_name,
          requester_user_id, discord_channel_id, discord_message_id, summary_json,
          status, resolved_by_user_id, expires_at, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, NULL)
        ON CONFLICT(approval_id) DO NOTHING
        RETURNING *`
      )
      .get(
        input.approvalId,
        input.piTaskId,
        input.piConversationId,
        input.signalKey,
        input.toolName,
        input.requesterUserId,
        input.discordChannelId,
        input.discordMessageId ?? null,
        input.summaryJson,
        input.expiresAt,
        ts
      ) as ApprovalRow | undefined;
    if (row) return mapApprovalRow(row);
    const existing = this.getApproval(input.approvalId);
    if (!existing) {
      throw new Error(`Failed to insert or load approval ${input.approvalId}`);
    }
    return existing;
  }

  getApproval(approvalId: string): ApprovalRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM bot_approvals WHERE approval_id = ?")
      .get(approvalId) as ApprovalRow | undefined;
    return row ? mapApprovalRow(row) : undefined;
  }

  setApprovalDiscordMessageId(approvalId: string, discordMessageId: string): void {
    this.db
      .prepare("UPDATE bot_approvals SET discord_message_id = ? WHERE approval_id = ?")
      .run(discordMessageId, approvalId);
  }

  listExpiredPendingApprovals(now = nowIso()): ApprovalRow[] {
    const rows = this.db
      .prepare("SELECT * FROM bot_approvals WHERE status = 'pending' AND expires_at <= ?")
      .all(now) as unknown as ApprovalRow[];
    return rows.map(mapApprovalRow);
  }

  resolveCas(input: ResolveApprovalCasInput): ResolveApprovalCasResult {
    const ts = input.now ?? nowIso();

    if (input.nextStatus === "expired") {
      const updated = this.db
        .prepare(
          `UPDATE bot_approvals
           SET status = 'expired', resolved_by_user_id = ?, resolved_at = ?
           WHERE approval_id = ? AND status = 'pending'
           RETURNING *`
        )
        .get(input.resolvedByUserId, ts, input.approvalId) as ApprovalRow | undefined;
      if (updated) {
        return { ok: true, row: mapApprovalRow(updated) };
      }
      const existing = this.getApproval(input.approvalId);
      if (!existing) return { ok: false, reason: "not_found" };
      return { ok: false, reason: "already_resolved", row: existing };
    }

    const expectedRequester = input.expectedRequesterUserId ?? null;
    const updated = this.db
      .prepare(
        `UPDATE bot_approvals
         SET status = ?, resolved_by_user_id = ?, resolved_at = ?
         WHERE approval_id = ?
           AND status = 'pending'
           AND expires_at > ?
           AND (? IS NULL OR requester_user_id = ?)
         RETURNING *`
      )
      .get(
        input.nextStatus,
        input.resolvedByUserId,
        ts,
        input.approvalId,
        ts,
        expectedRequester,
        expectedRequester
      ) as ApprovalRow | undefined;

    if (updated) {
      return { ok: true, row: mapApprovalRow(updated) };
    }

    const existing = this.getApproval(input.approvalId);
    if (!existing) {
      return { ok: false, reason: "not_found" };
    }
    if (existing.status !== "pending") {
      return { ok: false, reason: "already_resolved", row: existing };
    }
    if (expectedRequester !== null && existing.requester_user_id !== expectedRequester) {
      return { ok: false, reason: "requester_mismatch", row: existing };
    }
    return { ok: false, reason: "expired", row: existing };
  }

  // --- bot_routines & bot_routine_runs ---

  createRoutine(input: CreateRoutineInput): RoutineRow {
    const id = newBotId("rtn");
    const ts = input.now ?? nowIso();
    const scheduleKind: RoutineScheduleKind = input.scheduleKind ?? "cron";
    const row = this.db
      .prepare(
        `INSERT INTO bot_routines (
          id, name, cron_expr, timezone, prompt, target_channel_id, enabled, policy,
          schedule_kind, run_at, delivery_mode, silent_if_noop, respect_quiet_hours,
          pinned_node_id, pinned_workdir, pinned_agent, model_provider, model_id,
          thinking_level, missed_policy, created_by_user_id,
          mynote_block_id, mynote_heads_json, spec_hash,
          approved_pinned_fingerprint, pending_pinned_fingerprint,
          pending_approval_id, pending_approval_message_id, sync_status, sync_error,
          last_slot_key, last_run_at, last_status, next_run_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)
        RETURNING *`
      )
      .get(
        id,
        input.name,
        input.cronExpr,
        input.timezone,
        input.prompt,
        input.targetChannelId,
        input.enabled === false ? 0 : 1,
        input.policy ?? "read_only",
        scheduleKind,
        input.runAt ?? null,
        input.deliveryMode ?? "thread",
        input.silentIfNoop === false ? 0 : 1,
        input.respectQuietHours === false ? 0 : 1,
        input.pinnedNodeId ?? null,
        input.pinnedWorkdir ?? null,
        input.pinnedAgent ?? null,
        input.modelProvider ?? null,
        input.modelId ?? null,
        input.thinkingLevel ?? null,
        input.missedPolicy ?? (scheduleKind === "once" ? "catch_up_once" : "skip"),
        input.createdByUserId,
        input.mynoteBlockId ?? null,
        input.mynoteHeadsJson ?? null,
        input.specHash ?? null,
        input.approvedPinnedFingerprint ?? null,
        input.pendingPinnedFingerprint ?? null,
        input.pendingApprovalId ?? null,
        input.pendingApprovalMessageId ?? null,
        input.syncStatus ?? "local",
        input.syncError ?? "",
        input.nextRunAt,
        ts,
        ts
      ) as unknown as RawRoutineRow;
    return mapRoutineRow(row);
  }

  getRoutineByMynoteBlockId(blockId: string): RoutineRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM bot_routines WHERE mynote_block_id = ?")
      .get(blockId) as unknown as RawRoutineRow | undefined;
    return row ? mapRoutineRow(row) : undefined;
  }

  getRoutineByPendingApprovalId(token: string): RoutineRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM bot_routines WHERE pending_approval_id = ?")
      .get(token) as unknown as RawRoutineRow | undefined;
    return row ? mapRoutineRow(row) : undefined;
  }

  listMynoteBackedRoutines(): RoutineRow[] {
    const rows = this.db
      .prepare("SELECT * FROM bot_routines WHERE mynote_block_id IS NOT NULL ORDER BY created_at ASC")
      .all() as unknown as RawRoutineRow[];
    return rows.map(mapRoutineRow);
  }

  upsertSyncedRoutine(input: UpsertSyncedRoutineInput): RoutineRow {
    const ts = input.now ?? nowIso();
    return this.runInTransaction(() => {
      const existing =
        (input.existingId ? this.getRoutineById(input.existingId) : undefined) ??
        this.getRoutineByMynoteBlockId(input.mynoteBlockId);

      if (existing) {
        const updated = this.db
          .prepare(
            `UPDATE bot_routines SET
              name = ?,
              cron_expr = ?,
              timezone = ?,
              prompt = ?,
              target_channel_id = ?,
              enabled = ?,
              policy = ?,
              schedule_kind = 'cron',
              run_at = NULL,
              delivery_mode = ?,
              silent_if_noop = ?,
              respect_quiet_hours = ?,
              pinned_node_id = ?,
              pinned_workdir = ?,
              pinned_agent = ?,
              model_provider = ?,
              model_id = ?,
              thinking_level = ?,
              missed_policy = ?,
              mynote_block_id = ?,
              mynote_heads_json = ?,
              spec_hash = ?,
              approved_pinned_fingerprint = ?,
              pending_pinned_fingerprint = ?,
              pending_approval_id = ?,
              pending_approval_message_id = ?,
              sync_status = ?,
              sync_error = ?,
              next_run_at = ?,
              updated_at = ?
            WHERE id = ?
            RETURNING *`
          )
          .get(
            input.name,
            input.cronExpr,
            input.timezone,
            input.prompt,
            input.targetChannelId,
            input.enabled ? 1 : 0,
            input.policy,
            input.deliveryMode,
            input.silentIfNoop ? 1 : 0,
            input.respectQuietHours ? 1 : 0,
            input.pinnedNodeId,
            input.pinnedWorkdir,
            input.pinnedAgent,
            input.modelProvider,
            input.modelId,
            input.thinkingLevel,
            input.missedPolicy,
            input.mynoteBlockId,
            input.mynoteHeadsJson,
            input.specHash,
            input.approvedPinnedFingerprint,
            input.pendingPinnedFingerprint,
            input.pendingApprovalId,
            input.pendingApprovalMessageId,
            input.syncStatus,
            input.syncError,
            input.nextRunAt,
            ts,
            existing.id
          ) as unknown as RawRoutineRow;
        return mapRoutineRow(updated);
      }

      const id = newBotId("rtn");
      const inserted = this.db
        .prepare(
          `INSERT INTO bot_routines (
            id, name, cron_expr, timezone, prompt, target_channel_id, enabled, policy,
            schedule_kind, run_at, delivery_mode, silent_if_noop, respect_quiet_hours,
            pinned_node_id, pinned_workdir, pinned_agent, model_provider, model_id,
            thinking_level, missed_policy, created_by_user_id,
            mynote_block_id, mynote_heads_json, spec_hash,
            approved_pinned_fingerprint, pending_pinned_fingerprint,
            pending_approval_id, pending_approval_message_id, sync_status, sync_error,
            last_slot_key, last_run_at, last_status, next_run_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'cron', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)
          RETURNING *`
        )
        .get(
          id,
          input.name,
          input.cronExpr,
          input.timezone,
          input.prompt,
          input.targetChannelId,
          input.enabled ? 1 : 0,
          input.policy,
          input.deliveryMode,
          input.silentIfNoop ? 1 : 0,
          input.respectQuietHours ? 1 : 0,
          input.pinnedNodeId,
          input.pinnedWorkdir,
          input.pinnedAgent,
          input.modelProvider,
          input.modelId,
          input.thinkingLevel,
          input.missedPolicy,
          input.createdByUserId,
          input.mynoteBlockId,
          input.mynoteHeadsJson,
          input.specHash,
          input.approvedPinnedFingerprint,
          input.pendingPinnedFingerprint,
          input.pendingApprovalId,
          input.pendingApprovalMessageId,
          input.syncStatus,
          input.syncError,
          input.nextRunAt,
          ts,
          ts
        ) as unknown as RawRoutineRow;
      return mapRoutineRow(inserted);
    });
  }

  bindRoutineMynoteBlock(input: BindRoutineMynoteBlockInput): RoutineRow | undefined {
    const ts = input.now ?? nowIso();
    const row = this.db
      .prepare(
        `UPDATE bot_routines SET
          mynote_block_id = ?,
          mynote_heads_json = ?,
          spec_hash = ?,
          approved_pinned_fingerprint = CASE WHEN ? IS NOT NULL THEN ? ELSE approved_pinned_fingerprint END,
          pending_pinned_fingerprint = ?,
          pending_approval_id = ?,
          pending_approval_message_id = ?,
          sync_status = ?,
          sync_error = ?,
          updated_at = ?
        WHERE id = ?
        RETURNING *`
      )
      .get(
        input.mynoteBlockId,
        input.mynoteHeadsJson,
        input.specHash,
        input.approvedPinnedFingerprint ?? null,
        input.approvedPinnedFingerprint ?? null,
        input.pendingPinnedFingerprint ?? null,
        input.pendingApprovalId ?? null,
        input.pendingApprovalMessageId ?? null,
        input.syncStatus ?? "synced",
        input.syncError ?? "",
        ts,
        input.routineId
      ) as unknown as RawRoutineRow | undefined;
    return row ? mapRoutineRow(row) : undefined;
  }

  markRoutineSyncState(routineId: string, patch: MarkRoutineSyncStatePatch): RoutineRow | undefined {
    const existing = this.getRoutineById(routineId);
    if (!existing) return undefined;
    const ts = patch.now ?? nowIso();
    const row = this.db
      .prepare(
        `UPDATE bot_routines SET
          mynote_heads_json = ?,
          spec_hash = ?,
          approved_pinned_fingerprint = ?,
          pending_pinned_fingerprint = ?,
          pending_approval_id = ?,
          pending_approval_message_id = ?,
          sync_status = ?,
          sync_error = ?,
          enabled = ?,
          next_run_at = ?,
          updated_at = ?
        WHERE id = ?
        RETURNING *`
      )
      .get(
        patch.mynoteHeadsJson !== undefined ? patch.mynoteHeadsJson : existing.mynote_heads_json,
        patch.specHash !== undefined ? patch.specHash : existing.spec_hash,
        patch.approvedPinnedFingerprint !== undefined
          ? patch.approvedPinnedFingerprint
          : existing.approved_pinned_fingerprint,
        patch.pendingPinnedFingerprint !== undefined
          ? patch.pendingPinnedFingerprint
          : existing.pending_pinned_fingerprint,
        patch.pendingApprovalId !== undefined
          ? patch.pendingApprovalId
          : existing.pending_approval_id,
        patch.pendingApprovalMessageId !== undefined
          ? patch.pendingApprovalMessageId
          : existing.pending_approval_message_id,
        patch.syncStatus ?? existing.sync_status,
        patch.syncError !== undefined ? patch.syncError : existing.sync_error,
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
        patch.nextRunAt !== undefined ? patch.nextRunAt : existing.next_run_at,
        ts,
        routineId
      ) as unknown as RawRoutineRow | undefined;
    return row ? mapRoutineRow(row) : undefined;
  }

  resolvePinnedApprovalCas(input: {
    readonly pendingApprovalId: string;
    readonly approve: boolean;
    readonly nextRunAt: string | null;
    readonly now?: string;
  }): ResolvePinnedApprovalCasResult {
    const ts = input.now ?? nowIso();
    return this.runInTransaction(() => {
      const existing = this.getRoutineByPendingApprovalId(input.pendingApprovalId);
      if (!existing || !existing.pending_pinned_fingerprint || existing.sync_status !== "pending_approval") {
        return { ok: false, reason: existing ? "already_resolved" : "not_found" };
      }

      if (input.approve) {
        const updated = this.db
          .prepare(
            `UPDATE bot_routines SET
              approved_pinned_fingerprint = pending_pinned_fingerprint,
              pending_pinned_fingerprint = NULL,
              pending_approval_id = NULL,
              enabled = 1,
              sync_status = 'synced',
              sync_error = '',
              next_run_at = ?,
              updated_at = ?
            WHERE id = ? AND pending_approval_id = ? AND sync_status = 'pending_approval'
            RETURNING *`
          )
          .get(input.nextRunAt, ts, existing.id, input.pendingApprovalId) as unknown as RawRoutineRow | undefined;
        if (!updated) return { ok: false, reason: "already_resolved" };
        return { ok: true, routine: mapRoutineRow(updated) };
      }

      const updated = this.db
        .prepare(
          `UPDATE bot_routines SET
            pending_approval_id = NULL,
            enabled = 0,
            sync_status = 'denied',
            sync_error = 'Pinned dispatch change denied by user.',
            updated_at = ?
          WHERE id = ? AND pending_approval_id = ? AND sync_status = 'pending_approval'
          RETURNING *`
        )
        .get(ts, existing.id, input.pendingApprovalId) as unknown as RawRoutineRow | undefined;
      if (!updated) return { ok: false, reason: "already_resolved" };
      return { ok: true, routine: mapRoutineRow(updated) };
    });
  }

  getSyncAlert(alertKey: string): SyncAlertRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM bot_routine_sync_alerts WHERE alert_key = ?")
      .get(alertKey) as unknown as SyncAlertRow | undefined;
    return row ? { ...row } : undefined;
  }

  recordSyncAlert(alertKey: string, errorHash: string, now = nowIso()): void {
    this.db
      .prepare(
        `INSERT INTO bot_routine_sync_alerts (alert_key, error_hash, notified_at)
         VALUES (?, ?, ?)
         ON CONFLICT(alert_key) DO UPDATE SET
           error_hash = excluded.error_hash,
           notified_at = excluded.notified_at`
      )
      .run(alertKey, errorHash, now);
  }

  clearSyncAlert(alertKey: string): void {
    this.db.prepare("DELETE FROM bot_routine_sync_alerts WHERE alert_key = ?").run(alertKey);
  }

  getRoutineById(id: string): RoutineRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM bot_routines WHERE id = ?")
      .get(id) as unknown as RawRoutineRow | undefined;
    return row ? mapRoutineRow(row) : undefined;
  }

  getRoutineByName(name: string): RoutineRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM bot_routines WHERE name = ?")
      .get(name) as unknown as RawRoutineRow | undefined;
    return row ? mapRoutineRow(row) : undefined;
  }

  listRoutines(options?: { readonly enabledOnly?: boolean; readonly scheduleKind?: RoutineScheduleKind }): RoutineRow[] {
    const clauses: string[] = [];
    const args: string[] = [];
    if (options?.enabledOnly) {
      clauses.push("enabled = 1");
    }
    if (options?.scheduleKind) {
      clauses.push("schedule_kind = ?");
      args.push(options.scheduleKind);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const sql = `SELECT * FROM bot_routines ${where} ORDER BY created_at ASC`;
    const rows = this.db.prepare(sql).all(...args) as unknown as RawRoutineRow[];
    return rows.map(mapRoutineRow);
  }

  countEnabledRoutines(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM bot_routines WHERE enabled = 1 AND schedule_kind = 'cron'")
      .get() as { cnt: number };
    return Number(row.cnt);
  }

  countEnabledOneShotRoutines(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM bot_routines WHERE enabled = 1 AND schedule_kind = 'once'")
      .get() as { cnt: number };
    return Number(row.cnt);
  }

  updateRoutineByName(name: string, patch: UpdateRoutinePatch): RoutineRow | undefined {
    const existing = this.getRoutineByName(name);
    if (!existing) return undefined;
    const ts = patch.now ?? nowIso();
    const row = this.db
      .prepare(
        `UPDATE bot_routines SET
          cron_expr = ?,
          timezone = ?,
          prompt = ?,
          target_channel_id = ?,
          enabled = ?,
          policy = ?,
          schedule_kind = ?,
          run_at = ?,
          delivery_mode = ?,
          silent_if_noop = ?,
          respect_quiet_hours = ?,
          pinned_node_id = ?,
          pinned_workdir = ?,
          pinned_agent = ?,
          model_provider = ?,
          model_id = ?,
          thinking_level = ?,
          missed_policy = ?,
          next_run_at = ?,
          updated_at = ?
        WHERE id = ?
        RETURNING *`
      )
      .get(
        patch.cronExpr ?? existing.cron_expr,
        patch.timezone ?? existing.timezone,
        patch.prompt ?? existing.prompt,
        patch.targetChannelId ?? existing.target_channel_id,
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        patch.policy ?? existing.policy,
        patch.scheduleKind ?? existing.schedule_kind,
        patch.runAt !== undefined ? patch.runAt : existing.run_at,
        patch.deliveryMode ?? existing.delivery_mode,
        (patch.silentIfNoop ?? existing.silent_if_noop) ? 1 : 0,
        (patch.respectQuietHours ?? existing.respect_quiet_hours) ? 1 : 0,
        patch.pinnedNodeId !== undefined ? patch.pinnedNodeId : existing.pinned_node_id,
        patch.pinnedWorkdir !== undefined ? patch.pinnedWorkdir : existing.pinned_workdir,
        patch.pinnedAgent !== undefined ? patch.pinnedAgent : existing.pinned_agent,
        patch.modelProvider !== undefined ? patch.modelProvider : existing.model_provider,
        patch.modelId !== undefined ? patch.modelId : existing.model_id,
        patch.thinkingLevel !== undefined ? patch.thinkingLevel : existing.thinking_level,
        patch.missedPolicy ?? existing.missed_policy,
        patch.nextRunAt !== undefined ? patch.nextRunAt : existing.next_run_at,
        ts,
        existing.id
      ) as unknown as RawRoutineRow | undefined;
    return row ? mapRoutineRow(row) : undefined;
  }

  setRoutineEnabled(
    idOrName: string,
    enabled: boolean,
    nextRunAt?: string | null,
    now = nowIso()
  ): RoutineRow | undefined {
    const row = this.db
      .prepare(
        `UPDATE bot_routines
         SET enabled = ?,
             next_run_at = CASE WHEN ? IS NOT NULL THEN ? ELSE next_run_at END,
             updated_at = ?
         WHERE id = ? OR name = ?
         RETURNING *`
      )
      .get(
        enabled ? 1 : 0,
        nextRunAt ?? null,
        nextRunAt ?? null,
        now,
        idOrName,
        idOrName
      ) as unknown as RawRoutineRow | undefined;
    return row ? mapRoutineRow(row) : undefined;
  }

  deleteRoutine(idOrName: string): boolean {
    const res = this.db
      .prepare("DELETE FROM bot_routines WHERE id = ? OR name = ?")
      .run(idOrName, idOrName);
    return Number(res.changes) > 0;
  }

  listDueRoutines(now = nowIso()): RoutineRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM bot_routines
         WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
         ORDER BY next_run_at ASC`
      )
      .all(now) as unknown as RawRoutineRow[];
    return rows.map(mapRoutineRow);
  }

  advanceRoutineNextRun(routineId: string, nextRunAt: string | null, now = nowIso()): void {
    this.db
      .prepare("UPDATE bot_routines SET next_run_at = ?, updated_at = ? WHERE id = ?")
      .run(nextRunAt, now, routineId);
  }

  tryClaimRoutineSlot(input: TryClaimRoutineSlotInput): TryClaimRoutineSlotResult {
    const ts = input.now ?? nowIso();
    const staleTimeoutMs = input.staleRunningTimeoutMs ?? DEFAULT_STALE_RUNNING_MS;

    return this.runInTransaction(() => {
      const routine = this.getRoutineById(input.routineId);
      if (!routine) {
        return { claimed: false, reason: "routine_not_found" };
      }

      const activeRun = this.db
        .prepare(
          "SELECT * FROM bot_routine_runs WHERE routine_id = ? AND status = 'running' LIMIT 1"
        )
        .get(input.routineId) as RoutineRunRow | undefined;

      if (activeRun) {
        const startedMs = Date.parse(activeRun.started_at);
        const nowMs = Date.parse(ts);
        if (Number.isFinite(startedMs) && Number.isFinite(nowMs) && nowMs - startedMs >= staleTimeoutMs) {
          this.db
            .prepare(
              `UPDATE bot_routine_runs
               SET status = 'failed', error_message = 'STALE_RUNNING_TIMEOUT', finished_at = ?
               WHERE id = ? AND status = 'running'`
            )
            .run(ts, activeRun.id);
        } else {
          const skipId = newBotId("rtr");
          const skipped = this.db
            .prepare(
              `INSERT OR IGNORE INTO bot_routine_runs (
                id, routine_id, slot_key, pi_conversation_id, pi_submission_id,
                discord_message_id, status, error_message, started_at, finished_at
              ) VALUES (?, ?, ?, ?, NULL, NULL, 'skipped', 'PREVIOUS_RUN_ACTIVE', ?, ?)
              RETURNING *`
            )
            .get(
              skipId,
              input.routineId,
              input.slotKey,
              input.piConversationId,
              ts,
              ts
            ) as RoutineRunRow | undefined;

          this.db
            .prepare("UPDATE bot_routines SET next_run_at = ?, updated_at = ? WHERE id = ?")
            .run(input.nextRunAt, ts, input.routineId);

          if (!skipped) {
            return { claimed: false, reason: "duplicate_slot" };
          }
          return {
            claimed: false,
            reason: "previous_run_active",
            routineRun: mapRoutineRunRow(skipped)
          };
        }
      }

      const runId = newBotId("rtr");
      const inserted = this.db
        .prepare(
          `INSERT OR IGNORE INTO bot_routine_runs (
            id, routine_id, slot_key, pi_conversation_id, pi_submission_id,
            discord_message_id, status, error_message, started_at, finished_at
          ) VALUES (?, ?, ?, ?, NULL, NULL, 'running', '', ?, NULL)
          RETURNING *`
        )
        .get(
          runId,
          input.routineId,
          input.slotKey,
          input.piConversationId,
          ts
        ) as RoutineRunRow | undefined;

      if (!inserted) {
        this.db
          .prepare("UPDATE bot_routines SET next_run_at = ?, updated_at = ? WHERE id = ?")
          .run(input.nextRunAt, ts, input.routineId);
        return { claimed: false, reason: "duplicate_slot" };
      }

      const isOneShot = routine.schedule_kind === "once";
      this.db
        .prepare(
          `UPDATE bot_routines
           SET last_slot_key = ?,
               last_run_at = ?,
               last_status = 'running',
               next_run_at = ?,
               enabled = CASE WHEN ? = 1 THEN 0 ELSE enabled END,
               updated_at = ?
           WHERE id = ?`
        )
        .run(input.slotKey, ts, isOneShot ? null : input.nextRunAt, isOneShot ? 1 : 0, ts, input.routineId);

      return { claimed: true, routineRun: mapRoutineRunRow(inserted) };
    });
  }

  finishRoutineRun(input: FinishRoutineRunInput): void {
    const ts = input.now ?? nowIso();
    this.runInTransaction(() => {
      this.db
        .prepare(
          `UPDATE bot_routine_runs
           SET status = ?,
               pi_submission_id = COALESCE(?, pi_submission_id),
               discord_message_id = COALESCE(?, discord_message_id),
               error_message = ?,
               finished_at = ?
           WHERE id = ?`
        )
        .run(
          input.status,
          input.piSubmissionId ?? null,
          input.discordMessageId ?? null,
          input.errorMessage ?? "",
          ts,
          input.routineRunId
        );

      this.db
        .prepare(
          `UPDATE bot_routines
           SET last_status = ?,
               enabled = CASE WHEN schedule_kind = 'once' THEN 0 ELSE enabled END,
               next_run_at = CASE WHEN schedule_kind = 'once' THEN NULL ELSE next_run_at END,
               updated_at = ?
           WHERE id = ?`
        )
        .run(input.status, ts, input.routineId);
    });
  }

  listRoutineRuns(routineId: string, limit = 20): RoutineRunRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM bot_routine_runs
         WHERE routine_id = ?
         ORDER BY started_at DESC
         LIMIT ?`
      )
      .all(routineId, limit) as unknown as RoutineRunRow[];
    return rows.map(mapRoutineRunRow);
  }

  // --- bot_proactive_events ---

  tryInsertProactiveEvent(input: TryInsertProactiveEventInput): ProactiveEventRow | undefined {
    const id = newBotId("pev");
    const ts = input.now ?? nowIso();
    const status = input.status ?? "running";
    const finishedAt = status === "running" ? null : ts;
    const row = this.db
      .prepare(
        `INSERT OR IGNORE INTO bot_proactive_events (
          id, dedup_key, source, entity_key, day_key, urgent, status,
          suppress_reason, pi_conversation_id, discord_channel_id,
          discord_message_id, error_message, created_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, '', ?, ?)
        RETURNING *`
      )
      .get(
        id,
        input.dedupKey,
        input.source,
        input.entityKey,
        input.dayKey,
        input.urgent ? 1 : 0,
        status,
        input.suppressReason ?? "",
        input.piConversationId ?? null,
        ts,
        finishedAt
      ) as unknown as RawProactiveEventRow | undefined;
    return row ? mapProactiveEventRow(row) : undefined;
  }

  finishProactiveEvent(input: FinishProactiveEventInput): void {
    const ts = input.now ?? nowIso();
    this.db
      .prepare(
        `UPDATE bot_proactive_events
         SET status = ?,
             suppress_reason = COALESCE(?, suppress_reason),
             pi_conversation_id = COALESCE(?, pi_conversation_id),
             discord_channel_id = COALESCE(?, discord_channel_id),
             discord_message_id = COALESCE(?, discord_message_id),
             error_message = COALESCE(?, error_message),
             finished_at = ?
         WHERE id = ?`
      )
      .run(
        input.status,
        input.suppressReason ?? null,
        input.piConversationId ?? null,
        input.discordChannelId ?? null,
        input.discordMessageId ?? null,
        input.errorMessage ?? null,
        ts,
        input.id
      );
  }

  hasRecentEntityEvent(source: ProactiveEventSource, entityKey: string, sinceIso: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS hit FROM bot_proactive_events
         WHERE source = ? AND entity_key = ?
           AND status IN ('running', 'notified', 'silent')
           AND created_at >= ?
         LIMIT 1`
      )
      .get(source, entityKey, sinceIso) as { hit: number } | undefined;
    return Boolean(row);
  }

  countDailyProactiveEvents(dayKey: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM bot_proactive_events
         WHERE day_key = ? AND status IN ('running', 'notified')`
      )
      .get(dayKey) as { cnt: number };
    return Number(row.cnt);
  }

  listRecentProactiveEvents(limit = 20): ProactiveEventRow[] {
    const rows = this.db
      .prepare("SELECT * FROM bot_proactive_events ORDER BY created_at DESC LIMIT ?")
      .all(limit) as unknown as RawProactiveEventRow[];
    return rows.map(mapProactiveEventRow);
  }
}
