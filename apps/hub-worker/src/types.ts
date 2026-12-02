import type {
  ActiveDeliveryChannelKind,
  ActiveNotificationRouteMode,
  ApiScope,
  AuthPrincipalKind,
  DeliveryChannelKind,
  DeliverySourceKind,
  ErrorCode,
  NotifyRouteMode
} from "@ahub/contracts";

export type {
  ActiveDeliveryChannelKind,
  ActiveNotificationRouteMode,
  AgentCapability,
  AgentCatalogStatus,
  AgentModelOption,
  AgentName,
  AgentProtocol,
  ApiErrorEnvelope,
  ApiKeyRecord,
  ApiKeyScope,
  ApiScope,
  AttentionState,
  AuthPrincipalKind,
  AuthPrincipalView,
  BarkNotifyChannelRecord,
  BlockedReason,
  BoardActorScope,
  BoardChannelRecord,
  BoardChannelSummary,
  BoardEvent,
  BoardEventType,
  BoardHandoffSnapshot,
  BoardMessage,
  BoardMessageKind,
  BoardMessageRecord,
  BoardPostableMessageKind,
  BoardPreviousStatus,
  BoardQuestionState,
  BoardTopic,
  BoardTopicPreviousStatus,
  BoardTopicRecord,
  BoardTopicStatus,
  DeliveriesSummary,
  DeliveryChannelKind,
  DeliverySourceKind,
  DeliveryStatus,
  DeliveryTriggerEvent,
  DiscordAppKeyScope,
  DiscordAppRecord,
  DiscordBotNotifyChannelRecord,
  DiscordNotifyChannelRecord,
  DiscordTransport,
  DiscordWebhookNotifyChannelRecord,
  EffortLevel,
  ErrorCode,
  ExternalNotifyChannelKind,
  HubAbortFrame,
  HubToNodeFrame,
  HubWakeFrame,
  HubWelcomeFrame,
  LegacyNotificationRouteMode,
  ModelCapability,
  NativeEventAgentName,
  NativeEventKind,
  NativeEventNotifyStatus,
  NativeEventRecord,
  NativeEventView,
  NodeCapabilities,
  NodeHelloFrame,
  NodeInboundFrame,
  NodePingFrame,
  NodeRecord,
  NodeStatus,
  NotificationChannelRecord,
  NotificationDeliveryRecord,
  NotificationRouteMode,
  NotificationRouteRecord,
  NotifyChannelBaseRecord,
  NotifyChannelRecord,
  NotifyEvent,
  NotifyPolicy,
  NotifyRouteMode,
  NotifyRouteRecord,
  NotifyStatus,
  NotifyTarget,
  PushConfigRecord,
  PushEventFilterKey,
  RouteChannelKind,
  RunBlockedReason,
  RunEventFrame,
  RunEventInput,
  RunEventItem,
  RunEventKind,
  RunEventRecord,
  RunEventsBatchFrame,
  RunNotifyEvent,
  RunRecord,
  RunStateFrame,
  RunStatus,
  StreamFrame,
  StreamSnapshotFrame,
  ThreadRecord,
  ThreadStatus,
  WebPushSubscriptionRecord,
  WorkspaceEntry,
  WsErrorFrame,
  WsFrame
} from "@ahub/contracts";

export class HubError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;
  readonly next?: string[];

  constructor(
    status: number,
    code: ErrorCode,
    message: string,
    details?: Record<string, unknown>,
    next?: string[]
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.next = next;
  }
}

export interface WebPushSubscriptionSecret {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface BarkChannelSecret {
  kind: "bark";
  server_url: string;
  device_key: string;
  group?: string;
  sound?: string;
  auth_header?: string;
}

export interface DiscordWebhookChannelSecret {
  kind: "discord";
  transport: "webhook";
  webhook_url: string;
  username?: string;
}

export interface DiscordBotChannelSecret {
  kind: "discord";
  transport: "bot";
  channel_id: string;
}

export type DiscordChannelSecret = DiscordWebhookChannelSecret | DiscordBotChannelSecret;

export type ExternalNotifyChannelSecret = BarkChannelSecret | DiscordChannelSecret;

export interface DeliveryCandidate {
  channelKind: ActiveDeliveryChannelKind;
  channelId: string;
  channelLabel: string;
  targetHost: string;
  routeMode: ActiveNotificationRouteMode;
}

export interface AuthPrincipal {
  kind: AuthPrincipalKind;
  keyId: string | null;
  scope: ApiScope;
  boundNodeId: string | null;
  allowedNodes: string[];
  allowedBoardPrefixes: string[];
  allowUnsandboxed: boolean;
  maxDepthLimit: number;
}

export interface DeliveryNotifyQueueMessage {
  kind: "delivery";
  delivery_id: string;
  bypass_coalesce?: boolean;
}

export interface DiscordCardSyncQueueMessage {
  kind: "discord_card_sync";
  source_kind: DeliverySourceKind;
  source_id: string;
}

export type NotifyQueueMessage = DeliveryNotifyQueueMessage | DiscordCardSyncQueueMessage;

export interface Env {
  ASSETS?: Fetcher;
  DB: D1Database;
  NODE_HUB: DurableObjectNamespace;
  NOTIFY_QUEUE: Queue<NotifyQueueMessage>;
  HUB_PUBLIC_URL: string;
  DEFAULT_MAX_DEPTH: string;
  LEASE_TTL_SECONDS: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  BOOTSTRAP_ADMIN_TOKEN_SHA256?: string;
  WEBHOOK_ENCRYPTION_KEY?: string;
  WEBHOOK_ENCRYPTION_KEY_PREV?: string;
  RELEASE_BASE_URL?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_JWK?: string;
  VAPID_SUBJECT?: string;
  NATIVE_EVENTS_RETENTION_DAYS?: string;
  BOARD_EVENTS_RETENTION_DAYS?: string;
  NATIVE_NOTIFY_QUIET_SEC?: string;
  NATIVE_NOTIFY_COOLDOWN_SEC?: string;
  ALLOW_LOOPBACK_PUSH_FOR_TEST?: string;
  DISCORD_API_BASE?: string;
}
