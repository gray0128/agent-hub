import type {
  ActiveNotificationRouteMode,
  AgentProtocol,
  ApiScope,
  AuthPrincipalKind,
  BoardPostableMessageKind,
  BoardTopicStatus,
  CreateNotifyChannelPayload,
  DiscordTransport,
  NodePatch,
  NotifyTarget,
  RunStateFrame,
  RunStatus
} from "../src/index";

// Compile-time negative contract locks: TypeScript fails with TS2578 if any
// negative directive below stops rejecting an illegal status, scope, or retired field.

// @ts-expect-error "pending" is not a valid 8-state RunStatus
const invalidRunStatus: RunStatus = "pending";

// @ts-expect-error "superadmin" is not a valid ApiScope
const invalidApiScope: ApiScope = "superadmin";

// @ts-expect-error "oauth" is not a valid AuthPrincipalKind
const invalidPrincipalKind: AuthPrincipalKind = "oauth";

// @ts-expect-error "grpc" is not a valid AgentProtocol
const invalidProtocol: AgentProtocol = "grpc";

// @ts-expect-error "node_default" was retired in Wave 2 0013 and must not be an ActiveNotificationRouteMode
const retiredRouteMode: ActiveNotificationRouteMode = "node_default";

// @ts-expect-error "global_legacy" was retired in Wave 2 0013 and must not be an ActiveNotificationRouteMode
const retiredGlobalLegacyMode: ActiveNotificationRouteMode = "global_legacy";

// @ts-expect-error "slack" is not a valid NotifyTarget
const invalidNotifyTarget: NotifyTarget = "slack";

// @ts-expect-error "gateway_ws" is not a valid DiscordTransport
const invalidDiscordTransport: DiscordTransport = "gateway_ws";

// @ts-expect-error "backlog" is not a valid BoardTopicStatus
const invalidBoardTopicStatus: BoardTopicStatus = "backlog";

// @ts-expect-error "answer" is only posted via /answer endpoint, never via generic post message
const invalidPostableKind: BoardPostableMessageKind = "answer";

// @ts-expect-error NodePatch must reject retired default_notify_key_id field
const invalidNodePatch: NodePatch = { default_notify_key_id: "key_12345678" };

const invalidDiscordBotChannel: CreateNotifyChannelPayload = {
  kind: "discord",
  discord_transport: "bot",
  name: "bad-bot-channel",
  // @ts-expect-error Discord bot channel requires discord_app_id and channel_id, not webhook_url
  webhook_url: "https://discord.com/api/webhooks/1/x"
};

const invalidRunStateFrame: RunStateFrame = {
  type: "run.state",
  run_id: "run_01J00000000000000000000000",
  lease_owner: "lease_1",
  // @ts-expect-error RunStateFrame cannot transition a run backward to "queued" or "waiting"
  status: "waiting",
  ts: "2026-12-02T00:00:00.000Z"
};

export const NEGATIVE_TYPE_LOCKS = [
  invalidRunStatus,
  invalidApiScope,
  invalidPrincipalKind,
  invalidProtocol,
  retiredRouteMode,
  retiredGlobalLegacyMode,
  invalidNotifyTarget,
  invalidDiscordTransport,
  invalidBoardTopicStatus,
  invalidPostableKind,
  invalidNodePatch,
  invalidDiscordBotChannel,
  invalidRunStateFrame
] as const;
