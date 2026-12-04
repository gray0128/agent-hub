import type {
  ACTIVE_DELIVERY_CHANNEL_KINDS,
  ACTIVE_NOTIFY_ROUTE_MODES,
  AGENT_CATALOG_STATUSES,
  AGENT_PROTOCOLS,
  API_SCOPES,
  ATTENTION_STATES,
  AUTH_PRINCIPAL_KINDS,
  BLOCKED_REASONS,
  BOARD_ACTOR_SCOPES,
  BOARD_EVENT_TYPES,
  BOARD_MESSAGE_KINDS,
  BOARD_POSTABLE_MESSAGE_KINDS,
  BOARD_PREVIOUS_STATUSES,
  BOARD_QUESTION_STATES,
  BOARD_TOPIC_STATUSES,
  DELIVERY_CHANNEL_KINDS,
  DELIVERY_SOURCE_KINDS,
  DELIVERY_STATUSES,
  DELIVERY_TRIGGER_EVENTS,
  DISCORD_APP_KEY_SCOPES,
  DISCORD_TRANSPORTS,
  EFFORT_LEVELS,
  ERROR_CODES,
  EXTERNAL_NOTIFY_CHANNEL_KINDS,
  KNOWN_BUILTIN_AGENTS,
  KNOWN_NATIVE_EVENT_AGENTS,
  LEGACY_NOTIFY_ROUTE_MODES,
  NATIVE_EVENT_KINDS,
  NATIVE_EVENT_NOTIFY_STATUSES,
  NODE_STATUSES,
  NOTIFY_STATUSES,
  NOTIFY_TARGETS,
  PUSH_EVENT_FILTER_KEYS,
  ROUTE_CHANNEL_KINDS,
  RUN_EVENT_KINDS,
  RUN_NOTIFY_EVENTS,
  RUN_STATUSES,
  THREAD_STATUSES
} from "./constants";

export type NodeStatus = (typeof NODE_STATUSES)[number];
export type ApiScope = (typeof API_SCOPES)[number];
export type ApiKeyScope = ApiScope;
export type AuthPrincipalKind = (typeof AUTH_PRINCIPAL_KINDS)[number];
export type KnownBuiltinAgentName = (typeof KNOWN_BUILTIN_AGENTS)[number];
export type KnownNativeEventAgentName = (typeof KNOWN_NATIVE_EVENT_AGENTS)[number];
/** Dynamic agent identifier matching `AGENT_NAME_RE`, admitted against target node `capabilities.agents`. */
export type AgentName = string;
/** Dynamic native-event agent identifier matching `AGENT_NAME_RE`. */
export type NativeEventAgentName = string;
export type AgentProtocol = (typeof AGENT_PROTOCOLS)[number];
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
export type AgentCatalogStatus = (typeof AGENT_CATALOG_STATUSES)[number];
export type ThreadStatus = (typeof THREAD_STATUSES)[number];
export type RunStatus = (typeof RUN_STATUSES)[number];
export type BlockedReason = (typeof BLOCKED_REASONS)[number];
export type RunBlockedReason = BlockedReason;
export type RunEventKind = (typeof RUN_EVENT_KINDS)[number];

export type NotifyTarget = (typeof NOTIFY_TARGETS)[number];
export type NotifyEvent = (typeof RUN_NOTIFY_EVENTS)[number];
export type RunNotifyEvent = NotifyEvent;
export type NotifyStatus = (typeof NOTIFY_STATUSES)[number];
export type NativeEventKind = (typeof NATIVE_EVENT_KINDS)[number];
export type NativeEventNotifyStatus = (typeof NATIVE_EVENT_NOTIFY_STATUSES)[number];
export type ActiveNotificationRouteMode = (typeof ACTIVE_NOTIFY_ROUTE_MODES)[number];
export type LegacyNotificationRouteMode = (typeof LEGACY_NOTIFY_ROUTE_MODES)[number];
/** Read-only delivery ledger route_mode union; new writes only emit ActiveNotificationRouteMode. */
export type NotificationRouteMode = ActiveNotificationRouteMode | LegacyNotificationRouteMode;
export type NotifyRouteMode = NotificationRouteMode;
export type AttentionState = (typeof ATTENTION_STATES)[number];
export type DeliverySourceKind = (typeof DELIVERY_SOURCE_KINDS)[number];
export type ActiveDeliveryChannelKind = (typeof ACTIVE_DELIVERY_CHANNEL_KINDS)[number];
/** Read-only delivery ledger channel_kind union; new writes only emit ActiveDeliveryChannelKind. */
export type DeliveryChannelKind = (typeof DELIVERY_CHANNEL_KINDS)[number];
export type ExternalNotifyChannelKind = (typeof EXTERNAL_NOTIFY_CHANNEL_KINDS)[number];
export type RouteChannelKind = (typeof ROUTE_CHANNEL_KINDS)[number];
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];
export type DeliveryTriggerEvent = (typeof DELIVERY_TRIGGER_EVENTS)[number];
export type PushEventFilterKey = (typeof PUSH_EVENT_FILTER_KEYS)[number];
export type DiscordTransport = (typeof DISCORD_TRANSPORTS)[number];
export type DiscordAppKeyScope = (typeof DISCORD_APP_KEY_SCOPES)[number];

export type BoardTopicStatus = (typeof BOARD_TOPIC_STATUSES)[number];
export type BoardPreviousStatus = (typeof BOARD_PREVIOUS_STATUSES)[number];
export type BoardTopicPreviousStatus = BoardPreviousStatus;
export type BoardMessageKind = (typeof BOARD_MESSAGE_KINDS)[number];
export type BoardPostableMessageKind = (typeof BOARD_POSTABLE_MESSAGE_KINDS)[number];
export type BoardQuestionState = (typeof BOARD_QUESTION_STATES)[number];
export type BoardActorScope = (typeof BOARD_ACTOR_SCOPES)[number];
export type BoardEventType = (typeof BOARD_EVENT_TYPES)[number];

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface WorkspaceEntry {
  key: string;
  path: string;
  default_branch?: string;
}

export interface AgentModelOption {
  id: string;
  label: string;
  efforts: EffortLevel[];
  default_effort?: EffortLevel;
}

export type ModelCapability = AgentModelOption;

export interface AgentCapability {
  enabled?: boolean;
  available?: boolean;
  protocol?: AgentProtocol;
  default_model?: string;
  default_effort?: EffortLevel;
  catalog_status?: AgentCatalogStatus;
  models?: AgentModelOption[];
}

export interface NodeCapabilities {
  agents?: Record<string, AgentCapability>;
  aliases?: Record<string, string>;
  [key: string]: unknown;
}

export interface NodeRecord {
  id: string;
  display_name: string;
  os: string;
  arch: string;
  version: string;
  capabilities: NodeCapabilities;
  workspaces: WorkspaceEntry[];
  status: NodeStatus;
  max_concurrency: number;
  active_runs_count: number;
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeliveriesSummary {
  total: number;
  sent: number;
  queued: number;
  failed: number;
}

export interface NotificationDeliveryRecord {
  id: string;
  source_kind: DeliverySourceKind;
  source_id: string;
  trigger_event: DeliveryTriggerEvent;
  node_id: string;
  channel_kind: DeliveryChannelKind;
  channel_id: string;
  channel_label: string;
  target_host: string;
  route_mode: NotificationRouteMode;
  status: DeliveryStatus;
  attempts: number;
  http_status: number | null;
  error_code: string;
  error_message: string;
  sent_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface WebPushSubscriptionRecord {
  id: string;
  label: string;
  endpoint_host: string;
  endpoint_sha256_prefix: string;
  node_filter: string[];
  event_filter: PushEventFilterKey[];
  enabled: boolean;
  failure_count: number;
  last_sent_at: string | null;
  last_error_code: string;
  last_error_message: string;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PushConfigRecord {
  enabled: boolean;
  vapid_public_key: string | null;
  reason?: "VAPID_NOT_CONFIGURED";
}

export interface NotifyChannelBaseRecord {
  id: string;
  name: string;
  target_host: string;
  has_secret: boolean;
  enabled: boolean;
  failure_count: number;
  last_sent_at: string | null;
  last_error_code: string;
  last_error_message: string;
  created_at: string;
  updated_at: string;
}

export interface BarkNotifyChannelRecord extends NotifyChannelBaseRecord {
  kind: "bark";
  bark_group: string;
  bark_sound: string;
  has_auth_header: boolean;
}

export interface DiscordWebhookNotifyChannelRecord extends NotifyChannelBaseRecord {
  kind: "discord";
  discord_transport: "webhook";
  discord_username: string;
}

export interface DiscordBotNotifyChannelRecord extends NotifyChannelBaseRecord {
  kind: "discord";
  discord_transport: "bot";
  /** `null` once the referenced Bot is deleted (FK `ON DELETE SET NULL`); the channel is then invalid. */
  discord_app_id: string | null;
  discord_app_name: string;
}

export type DiscordNotifyChannelRecord =
  | DiscordWebhookNotifyChannelRecord
  | DiscordBotNotifyChannelRecord;

export type NotifyChannelRecord = BarkNotifyChannelRecord | DiscordNotifyChannelRecord;
export type NotificationChannelRecord = NotifyChannelRecord;

export interface NotifyRouteRecord {
  id: string;
  name: string;
  node_id: string;
  project_match: string;
  channel_kind: RouteChannelKind;
  channel_id: string;
  channel_label: string;
  channel_target_host: string;
  channel_valid: boolean;
  event_filter: PushEventFilterKey[];
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export type NotificationRouteRecord = NotifyRouteRecord;

export interface DiscordAppRecord {
  application_id: string;
  name: string;
  key_id: string;
  key_name: string;
  key_scope: DiscordAppKeyScope;
  allowed_user_ids: string[];
  command_name: string;
  enabled: boolean;
  /** `discord_app_valid`: enabled and the bound key is not revoked. */
  valid: boolean;
  interactions_url: string;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface NativeEventRecord {
  id: string;
  node_id: string;
  event_id: string;
  agent: NativeEventAgentName;
  event_kind: NativeEventKind;
  native_session_id: string;
  workdir: string;
  title: string;
  summary: string;
  source: string;
  notify_key_id: string | null;
  notify_status: NativeEventNotifyStatus;
  notify_error: string;
  ack_at: string | null;
  attention_state: AttentionState | null;
  deliveries_summary?: DeliveriesSummary;
  created_at: string;
  updated_at: string;
}

export type NativeEventView = NativeEventRecord;

export interface ThreadRecord {
  id: string;
  title: string;
  node_id: string;
  workdir: string;
  project_key: string;
  agent: AgentName;
  native_session_id: string | null;
  status: ThreadStatus;
  pinned: boolean;
  sort_order: number;
  last_run_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface RunRecord {
  id: string;
  thread_id: string;
  root_run_id: string;
  parent_run_id: string | null;
  depth: number;
  max_depth: number;
  node_id: string;
  workdir: string;
  agent: AgentName;
  model: string;
  effort: EffortLevel;
  sandbox: boolean;
  timeout_sec: number;
  prompt?: string;
  status: RunStatus;
  plan_id?: string | null;
  plan_key?: string | null;
  scheduled_at?: string | null;
  retry_of_run_id?: string | null;
  actor_profile?: string;
  board_topic_id?: string | null;
  depends_on_run_ids?: string[];
  blocked_reason?: BlockedReason | null;
  labels?: Record<string, string>;
  result_schema?: Record<string, unknown> | null;
  result?: unknown | null;
  priority_order: number;
  resolved_model: string;
  resolved_effort: string;
  native_session_id: string | null;
  remote_control_url: string;
  summary: string;
  output_preview?: string;
  output_md?: string;
  output_bytes: number;
  truncated?: boolean;
  webhook_armed?: boolean;
  error_code: string;
  error_message: string;
  notify_status: NotifyStatus;
  deliveries_summary?: DeliveriesSummary;
  lease_expires_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number;
  created_at: string;
  updated_at: string;
}

export interface RunEventRecord {
  id?: number;
  run_id: string;
  seq: number;
  kind: RunEventKind;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface RunEventItem {
  seq: number;
  kind: RunEventKind;
  payload: Record<string, unknown>;
  ts?: string;
  created_at?: string;
}

export interface ApiKeyRecord {
  id: string;
  name: string;
  scope: ApiScope;
  bound_node_id: string | null;
  key_prefix: string;
  allowed_nodes: string[];
  allowed_board_prefixes: string[];
  allow_unsandboxed: boolean;
  max_depth_limit: number;
  notify_webhook_host: string;
  has_webhook: boolean;
  revoked_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

/** Wire representation returned by `GET /api/v1/auth/me`. */
export interface AuthPrincipalView {
  kind: AuthPrincipalKind | string;
  scope: ApiScope;
  bound_node_id?: string | null;
  allowed_nodes?: string[];
  allowed_board_prefixes?: string[];
  allow_unsandboxed?: boolean;
  max_depth_limit?: number;
}

export interface BoardHandoffSnapshot {
  id: string;
  actor_profile: string;
  source_node: string;
  text_md: string;
  data: Record<string, unknown>;
  created_at: string;
}

export interface BoardChannelSummary {
  channel: string;
  active_topic_count: number;
  open_question_count: number;
  total_topic_count?: number;
  updated_at?: string | null;
}

export type BoardChannelRecord = BoardChannelSummary;

export interface BoardTopic {
  id: string;
  channel: string;
  title: string;
  external_ref: string;
  status: BoardTopicStatus;
  previous_status: BoardPreviousStatus;
  pinned: boolean;
  sort_order: number;
  labels: Record<string, string>;
  created_by_key_id: string | null;
  last_message_id: string;
  last_handoff_message_id: string;
  last_event_cursor: number;
  open_question_count?: number;
  message_count?: number;
  latest_handoff?: BoardHandoffSnapshot | null;
  created_at: string;
  updated_at: string;
}

export type BoardTopicRecord = BoardTopic;

export interface BoardMessage {
  id: string;
  topic_id: string;
  channel: string;
  seq: number;
  kind: BoardMessageKind;
  reply_to_id: string | null;
  actor_scope: BoardActorScope;
  actor_key_id: string | null;
  actor_profile: string;
  source_node: string;
  text_md: string;
  data: Record<string, unknown>;
  question_state: BoardQuestionState;
  question_options: string[];
  question_expires_at: string | null;
  answered_message_id: string | null;
  answered_at: string | null;
  deliveries_summary?: DeliveriesSummary;
  created_at: string;
}

export type BoardMessageRecord = BoardMessage;

export interface BoardEvent {
  cursor: number;
  channel: string;
  topic_id: string;
  message_id: string | null;
  event_type: BoardEventType;
  actor_profile: string;
  created_at: string;
}

export interface NotifyPolicy {
  target: NotifyTarget;
  channel_id?: string;
  events?: NotifyEvent[];
}
