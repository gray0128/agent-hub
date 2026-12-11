import type {
  AgentName,
  AuthPrincipalKind,
  CreateRunPayload,
  EffortLevel,
  NativeEventKind,
  NativeEventRecord,
  NodeRecord,
  RunEventItem,
  RunRecord,
  RunStatus,
  ThreadRecord,
  ThreadStatus
} from "@ahub/contracts";
import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";

export type ThinkingLevel = ModelThinkingLevel;
export type BusyMode = "steer" | "followUp";

export interface ModelSpec {
  readonly provider: string;
  readonly modelId: string;
}

export interface BotConfig {
  readonly discordBotToken: string;
  readonly allowedUserIds: readonly string[];
  readonly allowedGuildIds: readonly string[];
  readonly allowedChannelIds: readonly string[];
  readonly autoThreadChannelIds?: readonly string[];
  readonly allowDm: boolean;
  readonly threadAutoArchiveMinutes: 1440 | 10080;
  readonly ahubUrl: string;
  readonly ahubToken: string;
  readonly minimaxCnApiKey: string | undefined;
  readonly minimaxCnBaseUrl: string;
  readonly omcBaseUrl: string | undefined;
  readonly omcApiKey: string | undefined;
  readonly omcModelsTtlSec: number;
  readonly omcProtocolRulesRaw: string | undefined;
  readonly defaultModel: ModelSpec;
  readonly defaultThinkingLevel: ThinkingLevel;
  readonly defaultBusyMode: BusyMode;
  readonly dataDir: string;
  readonly memctlEnabled: boolean;
  readonly memctlBin: string;
  readonly memctlDevice: string;
  readonly memctlSyncIntervalSec?: number;
  readonly agentMemoryDir: string | undefined;
  readonly agentMemoryState: string | undefined;
  readonly mynoteEnabled?: boolean;
  readonly mynoteBin?: string;
  readonly mynoteDataDir?: string | undefined;
  readonly mynoteConfigDir?: string | undefined;
  readonly mynoteActor?: string;
  readonly mynotePullTtlSec?: number;
  readonly mynoteAssistantBuffer?: string;
  readonly mynoteSoulBlockId?: string;
  readonly mynotePersonaTtlSec?: number;
  readonly mynoteRoutinesBuffer?: string;
  readonly mynoteRoutinesSyncIntervalSec?: number;
  readonly personaSoulMaxChars?: number;
  readonly personaMemoryMaxChars?: number;
  readonly botTimezone: string;
  readonly approvalTtlSec: number;
  readonly maxRoutines: number;
  readonly maxOneShotRoutines?: number;
  readonly proactiveDefaultChannelId?: string;
  readonly proactiveDmUserId?: string;
  readonly proactiveMentionUser?: boolean;
  readonly quietHours?: string;
  readonly maxProactiveEventsPerDay?: number;
  readonly maxProactiveConcurrency?: number;
  readonly proactiveEventsEnabled?: boolean;
  readonly proactiveEventSources?: readonly ProactiveEventSource[];
  readonly proactiveEventCooldownSec?: number;
  readonly proactiveNodeOfflineDebounceSec?: number;
  readonly proactiveEventModel?: ModelSpec;
}

export type HubAuthMode =
  | {
      readonly scope: "admin";
      readonly principalKind: AuthPrincipalKind | string;
      readonly allowUnsandboxed: boolean;
      readonly maxDepthLimit: number;
    }
  | {
      readonly scope: "client";
      readonly principalKind: AuthPrincipalKind | string;
      readonly boundNodeId: string | null;
      readonly allowedNodes: readonly string[];
      readonly allowUnsandboxed: boolean;
      readonly maxDepthLimit: number;
    };

export type ThreadKind = "chat" | "routine" | "event";

export interface ThreadRow {
  readonly discord_channel_id: string;
  readonly guild_id: string | null;
  readonly parent_channel_id: string | null;
  readonly pi_conversation_id: string;
  readonly owner_user_id: string;
  readonly kind: ThreadKind;
  readonly routine_id: string | null;
  readonly proactive_source: string | null;
  readonly upgraded_to_chat_at: string | null;
  readonly pending_context_note: string | null;
  readonly model_provider: string | null;
  readonly model_id: string | null;
  readonly thinking_level: ThinkingLevel | null;
  readonly last_discord_message_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export type RunWatchStatus = "watching" | "settled" | "detached" | "timed_out";

export interface RunWatchRow {
  readonly ahub_run_id: string;
  readonly pi_task_id: string;
  readonly pi_conversation_id: string;
  readonly discord_channel_id: string;
  readonly signal_key: string;
  readonly poll_attempt: number;
  readonly status: RunWatchStatus;
  readonly last_hub_status: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export type ApprovalToolName =
  | "dispatch_run"
  | "cancel_run"
  | "fork_thread"
  | "ack_native_event"
  | "schedule_routine"
  | "toggle_routine"
  | "delete_routine"
  | "memory_write"
  | "mynote_update_block"
  | "mynote_delete_block"
  | "mynote_ext_run";

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";

export interface ApprovalRow {
  readonly approval_id: string;
  readonly pi_task_id: string;
  readonly pi_conversation_id: string;
  readonly signal_key: string;
  readonly tool_name: string;
  readonly requester_user_id: string;
  readonly discord_channel_id: string;
  readonly discord_message_id: string | null;
  readonly summary_json: string;
  readonly status: ApprovalStatus;
  readonly resolved_by_user_id: string | null;
  readonly expires_at: string;
  readonly created_at: string;
  readonly resolved_at: string | null;
}

export type RoutinePolicy = "read_only" | "pinned_dispatch";
export type RoutineMissedPolicy = "skip" | "catch_up_once";
export type RoutineRunStatus = "running" | "ok" | "failed" | "skipped";
export type RoutineScheduleKind = "cron" | "once";
export type ProactiveDeliveryMode = "thread" | "dm" | "channel";
export type RoutineSyncStatus =
  | "local"
  | "synced"
  | "pending_approval"
  | "denied"
  | "error"
  | "conflict";
export type ProactiveEventSource =
  | "run_failed"
  | "run_needs_approval"
  | "native_interaction_needed"
  | "node_offline"
  | "board_question";
export type ProactiveEventStatus = "running" | "notified" | "silent" | "suppressed" | "failed";

export interface RoutineRow {
  readonly id: string;
  readonly name: string;
  readonly cron_expr: string;
  readonly timezone: string;
  readonly prompt: string;
  readonly target_channel_id: string;
  readonly enabled: boolean;
  readonly policy: RoutinePolicy;
  readonly schedule_kind: RoutineScheduleKind;
  readonly run_at: string | null;
  readonly delivery_mode: ProactiveDeliveryMode;
  readonly silent_if_noop: boolean;
  readonly respect_quiet_hours: boolean;
  readonly pinned_node_id: string | null;
  readonly pinned_workdir: string | null;
  readonly pinned_agent: string | null;
  readonly model_provider: string | null;
  readonly model_id: string | null;
  readonly thinking_level: ThinkingLevel | null;
  readonly missed_policy: RoutineMissedPolicy;
  readonly created_by_user_id: string;
  readonly mynote_block_id: string | null;
  readonly mynote_heads_json: string | null;
  readonly spec_hash: string | null;
  readonly approved_pinned_fingerprint: string | null;
  readonly pending_pinned_fingerprint: string | null;
  readonly pending_approval_id: string | null;
  readonly pending_approval_message_id: string | null;
  readonly sync_status: RoutineSyncStatus;
  readonly sync_error: string;
  readonly last_slot_key: string | null;
  readonly last_run_at: string | null;
  readonly last_status: RoutineRunStatus | null;
  readonly next_run_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ProactiveEventRow {
  readonly id: string;
  readonly dedup_key: string;
  readonly source: ProactiveEventSource;
  readonly entity_key: string;
  readonly day_key: string;
  readonly urgent: boolean;
  readonly status: ProactiveEventStatus;
  readonly suppress_reason: string;
  readonly pi_conversation_id: string | null;
  readonly discord_channel_id: string | null;
  readonly discord_message_id: string | null;
  readonly error_message: string;
  readonly created_at: string;
  readonly finished_at: string | null;
}

export type PersonaBlockClass = "soul" | "assistant_memory" | "other" | "unknown";

export interface PersonaBlockSummary {
  readonly id: string;
  readonly preview: string;
}

export interface PersonaSnapshot {
  readonly enabled: boolean;
  readonly bufferName: string;
  readonly bufferId: string | null;
  readonly soulBlockIds: readonly string[];
  readonly soulText: string | null;
  readonly soulTruncated: boolean;
  readonly memoryBlockId: string | null;
  readonly memoryText: string | null;
  readonly memoryTruncated: boolean;
  readonly otherBlocks: readonly PersonaBlockSummary[];
  readonly loadedAtMs: number;
  readonly lastError: string | null;
}

export interface PersonaWriteInput {
  readonly mode: "append_memory" | "replace_memory" | "add_journal";
  readonly content: string;
  readonly title?: string;
}

export interface PersonaStorePort {
  readonly enabled: boolean;
  getSnapshot(signal?: AbortSignal): Promise<PersonaSnapshot>;
  refresh(signal?: AbortSignal): Promise<PersonaSnapshot>;
  invalidate(): void;
  isAssistantBufferTarget(bufArg: string): boolean;
  classifyBlock(blockId: string, signal?: AbortSignal): Promise<PersonaBlockClass>;
  writeMemory(
    input: PersonaWriteInput,
    signal?: AbortSignal
  ): Promise<{ readonly ok: boolean; readonly text: string }>;
  initWorkspace(signal?: AbortSignal): Promise<{ readonly ok: boolean; readonly text: string }>;
}

export interface ProactiveEventEngineStatus {
  readonly enabled: boolean;
  readonly activeCount: number;
  readonly todayNotified: number;
  readonly dailyCap: number;
  readonly sources: readonly ProactiveEventSource[];
}

export interface ProactiveEventEnginePort {
  handleStreamFrame(frame: import("@ahub/contracts").StreamFrame): void;
  stop(): Promise<void>;
  status(): ProactiveEventEngineStatus;
}

export interface RoutineRunRow {
  readonly id: string;
  readonly routine_id: string;
  readonly slot_key: string;
  readonly pi_conversation_id: string;
  readonly pi_submission_id: string | null;
  readonly discord_message_id: string | null;
  readonly status: RoutineRunStatus;
  readonly error_message: string;
  readonly started_at: string;
  readonly finished_at: string | null;
}

export interface LoggerPort {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export interface ModelCatalogEntry {
  readonly provider: string;
  readonly id: string;
  readonly name: string;
  readonly api: string;
  readonly reasoning: boolean;
  readonly contextWindow: number;
  readonly maxTokens: number;
}

export interface ProviderRegistryPort {
  readonly models: Models;
  refreshOmc(force?: boolean): Promise<{ readonly ok: boolean; readonly count: number; readonly error?: string }>;
  listAvailableModels(): readonly ModelCatalogEntry[];
  hasModel(provider: string, modelId: string): boolean;
  resolveModelSpec(spec?: Partial<ModelSpec> | null): ModelSpec;
}

export interface ListRunsQuery {
  readonly nodeId?: string;
  readonly threadId?: string;
  readonly status?: RunStatus;
  readonly label?: string;
  readonly limit?: number;
}

export interface ListThreadsQuery {
  readonly nodeId?: string;
  readonly status?: ThreadStatus;
  readonly q?: string;
  readonly limit?: number;
}

export interface ListNativeEventsQuery {
  readonly nodeId?: string;
  readonly agent?: string;
  readonly eventKind?: NativeEventKind;
  readonly unackedOnly?: boolean;
  readonly q?: string;
  readonly limit?: number;
}

export interface ForkThreadInput {
  readonly node_id: string;
  readonly workdir: string;
  readonly agent?: AgentName;
  readonly title?: string;
}

/** Strict K0 run creation payload; Gate B1 frozen fields (depends_on, scheduled_at, board_topic_id, result_schema) are excluded. */
export type DispatchRunRequest = Omit<
  CreateRunPayload,
  "depends_on" | "scheduled_at" | "board_topic_id" | "result_schema"
> & {
  readonly model?: string;
  readonly effort?: EffortLevel;
};

export interface HubClientPort {
  getAuthMe(signal?: AbortSignal): Promise<HubAuthMode>;
  listNodes(signal?: AbortSignal): Promise<readonly NodeRecord[]>;
  listRuns(query?: ListRunsQuery, signal?: AbortSignal): Promise<readonly RunRecord[]>;
  getRun(
    runId: string,
    opts?: { readonly view?: "summary" | "full"; readonly tailBytes?: number },
    signal?: AbortSignal
  ): Promise<RunRecord>;
  getRunEvents(
    runId: string,
    opts?: { readonly afterSeq?: number; readonly limit?: number },
    signal?: AbortSignal
  ): Promise<{ readonly events: readonly RunEventItem[]; readonly next_seq: number }>;
  createRun(payload: DispatchRunRequest, signal?: AbortSignal): Promise<RunRecord>;
  cancelRun(
    runId: string,
    payload?: { readonly cascade?: boolean; readonly reason?: string },
    signal?: AbortSignal
  ): Promise<{ readonly cancelled_runs: readonly RunRecord[] }>;
  listThreads(query?: ListThreadsQuery, signal?: AbortSignal): Promise<readonly ThreadRecord[]>;
  forkThread(
    threadId: string,
    payload: ForkThreadInput,
    signal?: AbortSignal
  ): Promise<{ readonly thread: ThreadRecord; readonly run: RunRecord }>;
  listNativeEvents(
    query?: ListNativeEventsQuery,
    signal?: AbortSignal
  ): Promise<{ readonly events: readonly NativeEventRecord[]; readonly open_interaction_count: number }>;
  ackNativeEvent(
    eventId: string,
    payload?: { readonly scope?: "single" | "session" },
    signal?: AbortSignal
  ): Promise<{
    readonly event: NativeEventRecord;
    readonly acked_count: number;
    readonly open_interaction_count: number;
  }>;
}

export interface HubStreamStatus {
  readonly mode: "global" | "per_run";
  readonly connected: boolean;
  readonly watchedRuns: number;
  readonly reconnectCount: number;
  readonly lastConnectedAt: string | null;
  readonly lastError: string | null;
}

export interface HubStreamPort {
  start(): Promise<void>;
  stop(): Promise<void>;
  watchRun(runId: string): void;
  unwatchRun(runId: string): void;
  status(): HubStreamStatus;
}

export type MemctlAllowedToolName = "memory_entries" | "memory_read" | "memory_append" | "memory_write";

export interface MemctlToolSpec {
  readonly name: MemctlAllowedToolName;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface MemctlBridgePort {
  readonly enabled: boolean;
  isHealthy(): boolean;
  listToolSpecs(): readonly MemctlToolSpec[];
  callTool(
    name: MemctlAllowedToolName,
    args: Record<string, unknown>,
    sid: string,
    signal?: AbortSignal
  ): Promise<{ readonly text: string; readonly isError: boolean }>;
  syncWait(signal?: AbortSignal): Promise<{ readonly ok: boolean; readonly output: string }>;
  close(): Promise<void>;
}

export interface MynoteCliEnvelope {
  readonly ok: boolean;
  readonly data?: unknown;
  readonly error?: unknown;
  readonly meta?: Record<string, unknown>;
}

export interface MynoteExecResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly rawJson: string;
  readonly envelope?: MynoteCliEnvelope;
  readonly syncNote?: string;
}

export interface MynoteBridgePort {
  readonly enabled: boolean;
  isHealthy(): boolean;
  execJson(
    args: readonly string[],
    opts?: {
      readonly stdin?: string;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
      readonly pullBefore?: boolean;
      readonly forcePull?: boolean;
      readonly pushAfter?: boolean;
    }
  ): Promise<MynoteExecResult>;
  syncNow(signal?: AbortSignal): Promise<{ readonly ok: boolean; readonly output: string }>;
}

export interface UpsertRoutineBlockInput {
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
  readonly nextRunAt: string;
  readonly approvePinnedDispatch?: boolean;
  readonly nowIso?: string;
}

export interface RoutineSyncSummary {
  readonly ok: boolean;
  readonly bufferFound: boolean;
  readonly syncedCount: number;
  readonly unchangedCount: number;
  readonly createdCount: number;
  readonly updatedCount: number;
  readonly deletedCount: number;
  readonly pendingApprovalCount: number;
  readonly conflictCount: number;
  readonly errorCount: number;
  readonly message: string;
}

export interface RoutineSyncStatusSnapshot {
  readonly enabled: boolean;
  readonly bufferName: string;
  readonly bufferId: string | null;
  readonly lastSyncAt: string | null;
  readonly lastOk: boolean | null;
  readonly lastError: string | null;
  readonly pendingApprovalCount: number;
  readonly conflictCount: number;
  readonly errorCount: number;
}

export interface RoutineSyncPort {
  readonly enabled: boolean;
  readonly bufferName: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  syncNow(opts?: {
    readonly forcePull?: boolean;
    readonly reason?: string;
    readonly signal?: AbortSignal;
  }): Promise<RoutineSyncSummary>;
  initWorkspace(signal?: AbortSignal): Promise<{ readonly ok: boolean; readonly text: string }>;
  isRoutinesBufferTarget(bufArg: string): boolean;
  isRoutinesBlock(blockId: string, signal?: AbortSignal): Promise<boolean>;
  upsertRoutineBlock(
    input: UpsertRoutineBlockInput,
    signal?: AbortSignal
  ): Promise<{ readonly action: "created" | "updated"; readonly routine: RoutineRow }>;
  toggleRoutineBlock(
    routine: RoutineRow,
    enabled: boolean,
    nextRunAt: string | undefined,
    signal?: AbortSignal
  ): Promise<RoutineRow>;
  deleteRoutineBlock(routine: RoutineRow, signal?: AbortSignal): Promise<boolean>;
  resolvePinnedApprovalButton(
    interaction: {
      readonly channelId: string;
      readonly user: { readonly id: string };
      reply(options: {
        readonly content: string;
        readonly allowedMentions: { readonly parse: readonly string[] };
        readonly flags?: number;
      }): Promise<unknown>;
      update(options: {
        readonly content?: string;
        readonly allowedMentions: { readonly parse: readonly string[] };
        readonly components?: readonly unknown[];
      }): Promise<unknown>;
    },
    decoded: { readonly action: "approve_rtn_fp" | "deny_rtn_fp"; readonly token: string }
  ): Promise<void>;
  status(): RoutineSyncStatusSnapshot;
}

export interface ApprovalRequestUiInput {
  readonly approvalId: string;
  readonly toolName: string;
  readonly requesterUserId: string;
  readonly discordChannelId: string;
  readonly summary: Record<string, unknown>;
  readonly warnings: readonly string[];
  readonly expiresAt: string;
}

export interface ApprovalResolutionUiInput {
  readonly approvalId: string;
  readonly discordChannelId: string;
  readonly discordMessageId: string | null;
  readonly status: "approved" | "denied" | "expired";
  readonly resolvedByUserId: string | null;
}

export interface ApprovalUiPort {
  requestApproval(input: ApprovalRequestUiInput): Promise<{ readonly discordMessageId: string | null }>;
  markApprovalResolved(input: ApprovalResolutionUiInput): Promise<void>;
}

export interface RoutineSchedulerPort {
  start(): Promise<void>;
  stop(): Promise<void>;
  reload(): Promise<void>;
  validateSchedule(cronExpr: string, timezone: string): { readonly nextRunAt: string };
  listRoutines(): readonly RoutineRow[];
  status?(): { readonly activeExecutions: number };
}
