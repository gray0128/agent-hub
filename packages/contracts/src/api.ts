import type {
  AgentName,
  BoardPostableMessageKind,
  BoardTopicStatus,
  EffortLevel,
  ErrorCode,
  NodeStatus,
  NotifyChannelRecord,
  NotifyEvent,
  NotifyTarget,
  PushEventFilterKey,
  RouteChannelKind,
  RunRecord,
  WebPushSubscriptionRecord
} from "./domain";

export interface PatchNodePayload {
  display_name?: string;
  status?: NodeStatus;
  max_concurrency?: number;
}

export type NodePatch = PatchNodePayload;

export interface ApiErrorEnvelope {
  ok: false;
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
    next?: string[];
  };
}

export interface PushSubscriptionTestResponse {
  ok: true;
  delivered: boolean;
  http_status: number | null;
  error_code: string;
  error_message: string;
  subscription: WebPushSubscriptionRecord;
}

export type CreateNotifyChannelPayload =
  | {
      kind: "bark";
      name: string;
      server_url: string;
      device_key?: string;
      group?: string;
      sound?: string;
      auth_header?: string;
      enabled?: boolean;
    }
  | {
      kind: "discord";
      discord_transport?: "webhook";
      name: string;
      webhook_url: string;
      username?: string;
      enabled?: boolean;
    }
  | {
      kind: "discord";
      discord_transport: "bot";
      name: string;
      discord_app_id: string;
      channel_id: string;
      enabled?: boolean;
    };

export interface PatchBarkNotifyChannelPayload {
  name?: string;
  enabled?: boolean;
  server_url?: string;
  device_key?: string;
  group?: string;
  sound?: string;
  auth_header?: string;
  clear_auth_header?: boolean;
}

export interface PatchDiscordNotifyChannelPayload {
  name?: string;
  enabled?: boolean;
  webhook_url?: string;
  username?: string;
}

export interface PatchDiscordBotNotifyChannelPayload {
  name?: string;
  enabled?: boolean;
  discord_app_id?: string;
  channel_id?: string;
}

export type PatchNotifyChannelPayload =
  | PatchBarkNotifyChannelPayload
  | PatchDiscordNotifyChannelPayload
  | PatchDiscordBotNotifyChannelPayload;

export interface CreateDiscordAppPayload {
  application_id: string;
  public_key: string;
  bot_token: string;
  key_id: string;
  allowed_user_ids: string[];
  command_name?: string;
}

export interface PatchDiscordAppPayload {
  key_id?: string;
  bot_token?: string;
  allowed_user_ids?: string[];
  command_name?: string;
  enabled?: boolean;
  name?: string;
}

export interface DiscordCommandsSyncResponse {
  ok: true;
  application_id: string;
  command_name: string;
  synced_count: number;
}

export interface NotifyChannelTestResponse {
  ok: true;
  delivered: boolean;
  http_status: number | null;
  error_code: string;
  error_message: string;
  channel: NotifyChannelRecord | null;
}

export interface CreateNotifyRoutePayload {
  name?: string;
  node_id?: string;
  project_match?: string;
  channel_kind: RouteChannelKind;
  channel_id: string;
  event_filter?: PushEventFilterKey[];
  enabled?: boolean;
}

export interface PatchNotifyRoutePayload {
  name?: string;
  node_id?: string;
  project_match?: string;
  channel_kind?: RouteChannelKind;
  channel_id?: string;
  event_filter?: PushEventFilterKey[];
  enabled?: boolean;
}

export interface CreateBoardTopicPayload {
  channel: string;
  title: string;
  external_ref?: string;
  status?: BoardTopicStatus;
  pinned?: boolean;
  labels?: Record<string, string>;
  upsert?: boolean;
}

export interface PatchBoardTopicPayload {
  title?: string;
  status?: BoardTopicStatus;
  pinned?: boolean;
  sort_order?: number;
  labels?: Record<string, string>;
}

export interface ReorderBoardTopicsPayload {
  channel: string;
  status: BoardTopicStatus;
  ordered_topic_ids: string[];
}

export interface CreateBoardMessagePayload {
  kind: BoardPostableMessageKind;
  text_md: string;
  data?: Record<string, unknown>;
  actor_profile?: string;
  source_node?: string;
  topic_status?: BoardTopicStatus;
  question_options?: string[];
  question_expires_sec?: number;
  idempotency_key?: string;
}

export interface AnswerBoardQuestionPayload {
  selected_option?: string;
  answer_text?: string;
  actor_profile?: string;
}

export interface CreateRunPayload {
  thread_id?: string;
  node_id?: string;
  workdir?: string;
  agent?: AgentName;
  model?: string;
  effort?: EffortLevel;
  sandbox?: boolean;
  timeout_sec?: number;
  prompt: string;
  title?: string;
  parent_run_id?: string;
  idempotency_key?: string;
  depends_on?: string[];
  scheduled_at?: string;
  board_topic_id?: string;
  actor_profile?: string;
  labels?: Record<string, string>;
  result_schema?: Record<string, unknown>;
  notify?: { target: NotifyTarget; channel_id?: string; events?: NotifyEvent[] };
}

export interface PlanNodeSpec {
  key: string;
  node_id: string;
  workdir: string;
  agent: AgentName;
  model?: string;
  effort?: EffortLevel;
  sandbox?: boolean;
  timeout_sec?: number;
  prompt: string;
  title?: string;
  depends_on?: string[];
  scheduled_at?: string;
  in_sec?: number;
  priority_order?: number;
  labels?: Record<string, string>;
  result_schema?: Record<string, unknown>;
  notify?: { target?: NotifyTarget; channel_id?: string; events?: NotifyEvent[] };
}

export interface CreatePlanPayload {
  idempotency_key?: string;
  board_topic_id?: string;
  actor_profile?: string;
  parent_run_id?: string;
  nodes: PlanNodeSpec[];
}

export interface CreatePlanResponse {
  ok: true;
  plan_id: string;
  deduplicated?: boolean;
  runs: RunRecord[];
}

export interface RetryRunPayload {
  idempotency_key?: string;
  model?: string;
  effort?: EffortLevel;
  timeout_sec?: number;
  actor_profile?: string;
}

export interface RetryRunResponse {
  ok: true;
  run: RunRecord;
  rebound_run_ids: string[];
  deduplicated?: boolean;
}
