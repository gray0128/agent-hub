import { isNodeAllowedForClientKey } from "../../auth";
import { extractProjectBasename, normalizeWorkdirPath } from "../../shared/ids";
import type {
  ActiveDeliveryChannelKind,
  ActiveNotificationRouteMode,
  ApiScope,
  ExternalNotifyChannelKind,
  NativeEventKind,
  NotifyEvent,
  NotifyPolicy,
  PushEventFilterKey,
  RouteChannelKind
} from "../../types";

export interface NotifyRouteMatchContext {
  nodeId: string | null;
  workdir?: string;
  projectKey?: string;
  boardChannel?: string;
  filterKey: PushEventFilterKey;
}

export type NotificationEventInput =
  | {
      sourceKind: "run";
      sourceId: string;
      triggerEvent: NotifyEvent;
      nodeId: string;
      workdir: string;
      projectKey: string;
      depth: number;
      createdByKeyId: string | null;
      creatorKeyScope: ApiScope | null;
    }
  | {
      sourceKind: "native_event";
      sourceId: string;
      triggerEvent: NativeEventKind;
      nodeId: string;
      workdir: string;
      projectKey: string;
    }
  | {
      sourceKind: "board_message";
      sourceId: string;
      triggerEvent: "question_opened";
      nodeId: string | null;
      boardChannel: string;
    };

export interface NotificationPlanPolicy {
  runNotify?: NotifyPolicy;
}

export interface NotificationCreatorKeyInput {
  id: string;
  name: string;
  scope: ApiScope;
  revoked_at: string | null;
  notify_webhook_host: string;
  has_webhook: boolean;
}

export interface NotificationRouteCandidateInput {
  id: string;
  name: string;
  node_id: string;
  project_match: string;
  channel_kind: RouteChannelKind;
  channel_id: string;
  channel_label: string;
  channel_target_host: string;
  channel_valid: boolean;
  event_filter: readonly PushEventFilterKey[];
  enabled: boolean;
  bot_key_bound_node_id?: string | null;
  bot_key_allowed_nodes_json?: string | null;
}

export interface NotificationWebPushSubInput {
  id: string;
  label: string;
  endpoint_host: string;
  node_filter: readonly string[];
  event_filter: readonly PushEventFilterKey[];
  enabled: boolean;
  revoked_at: string | null;
}

export interface NotificationExplicitChannelInput {
  id: string;
  kind: ExternalNotifyChannelKind;
  name: string;
  target_host: string;
  valid: boolean;
}

export interface NotificationPlanContext {
  creatorKey?: NotificationCreatorKeyInput | null;
  explicitChannel?: NotificationExplicitChannelInput | null;
  routes: readonly NotificationRouteCandidateInput[];
  webPushSubscriptions: readonly NotificationWebPushSubInput[];
}

export interface PlannedDelivery {
  channelKind: ActiveDeliveryChannelKind;
  channelId: string;
  channelLabel: string;
  targetHost: string;
  routeMode: ActiveNotificationRouteMode;
  initialStatus: "queued" | "failed";
  errorCode: string;
  errorMessage: string;
}

export interface NotificationPlanResult {
  filterKey: PushEventFilterKey;
  deliveries: PlannedDelivery[];
  explicitNotifyFailedClosed: boolean;
}

export function shouldNotifyOnEvent(policy: NotifyPolicy, event: NotifyEvent): boolean {
  if (policy.target === "none" || policy.target === "mute") return false;
  if (!policy.events || policy.events.length === 0) return true;
  return policy.events.includes(event);
}

export function matchesProjectFilter(
  projectMatch: string,
  ctx: { workdir?: string; projectKey?: string; boardChannel?: string }
): boolean {
  const p = normalizeWorkdirPath(projectMatch);
  if (!p) return true;

  const normWorkdir = normalizeWorkdirPath(ctx.workdir ?? "");
  const normProjectKey = normalizeWorkdirPath(ctx.projectKey ?? "");
  const normChan = normalizeWorkdirPath(ctx.boardChannel ?? "");

  if (p.includes("/")) {
    const isAbsolute = p.startsWith("/") || p.startsWith("~/") || /^[A-Za-z]:\//.test(p);
    if (isAbsolute) {
      if (!normWorkdir) return false;
      if (p === "/") return normWorkdir.startsWith("/");
      return normWorkdir === p || normWorkdir.startsWith(`${p}/`);
    }

    const workdirMatches =
      Boolean(normWorkdir) &&
      (normWorkdir === p || normWorkdir.endsWith(`/${p}`) || normWorkdir.includes(`/${p}/`));
    const projectKeyMatches =
      Boolean(normProjectKey) &&
      (normProjectKey === p || normProjectKey.endsWith(`/${p}`) || normProjectKey.startsWith(`${p}/`));
    const chanMatches = Boolean(normChan) && (normChan === p || normChan.startsWith(`${p}/`));
    return workdirMatches || projectKeyMatches || chanMatches;
  }

  const basename = extractProjectBasename(normWorkdir);
  const projectKeyBase = extractProjectBasename(normProjectKey);
  const chanBase = normChan ? (normChan.split("/").pop() ?? "") : "";
  return (
    (Boolean(normProjectKey) && (normProjectKey === p || projectKeyBase === p)) ||
    (Boolean(basename) && basename === p) ||
    (Boolean(normChan) && (normChan === p || chanBase === p))
  );
}

export function matchesNotifyRoute(
  route: {
    enabled: boolean;
    node_id: string;
    project_match: string;
    event_filter: readonly PushEventFilterKey[];
  },
  ctx: NotifyRouteMatchContext
): boolean {
  if (!route.enabled) return false;
  if (!route.event_filter.includes(ctx.filterKey)) return false;
  if (route.node_id !== "") {
    if (!ctx.nodeId || ctx.nodeId !== route.node_id) return false;
  }
  return matchesProjectFilter(route.project_match, ctx);
}

function eventToFilterKey(event: NotificationEventInput): PushEventFilterKey {
  switch (event.sourceKind) {
    case "run":
      return `run_${event.triggerEvent}` as PushEventFilterKey;
    case "native_event":
      return `native_${event.triggerEvent}` as PushEventFilterKey;
    case "board_message":
      return "board_question_opened";
    default: {
      const _exhaustive: never = event;
      throw new Error(`Unsupported notification source: ${String(_exhaustive)}`);
    }
  }
}

/**
 * Single pure 3-track notification decision engine (RFC-0003 §4.3.1 / docs/02 §5.3):
 *   Track 1 (`key`)      — client API Key callback for controlled runs with explicit `--notify`.
 *   Track 2 (`rule`)     — notification_routes matching `(node_id, project_match, filterKey)` for Bark,
 *                          Discord (Webhook/Bot), and `bot_webhook` client keys.
 *   Track 3 (`web_push`) — active admin browser push subscriptions.
 *
 * Enforces:
 * - Zero `global_legacy` or `node_default` emissions.
 * - `notify.target === 'none'` only disables Track 1 (`key`); Tracks 2 & 3 remain independent.
 * - Deduplication precedence `key` > `rule` by `(channelKind, channelId)`.
 * - Fail-Closed error surfacing: broken/revoked/unbound matched channels produce explicit `failed`
 *   deliveries (`CHANNEL_UNBOUND_OR_REVOKED`) even when other healthy channels succeed.
 * - Sub-task storm guard: runs with `depth >= 1` are silent on Track 2 (`rule`) and Track 3 (`web_push`).
 */
export function planNotificationDeliveries(
  event: NotificationEventInput,
  policy: NotificationPlanPolicy,
  ctx: NotificationPlanContext
): NotificationPlanResult {
  const filterKey = eventToFilterKey(event);
  const deliveries: PlannedDelivery[] = [];
  const seen = new Set<string>();
  let explicitNotifyFailedClosed = false;

  const pushUnique = (item: PlannedDelivery) => {
    const dedupKey = `${item.channelKind}:${item.channelId}`;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    deliveries.push(item);
  };

  // Track 1: Per-Key callback (`route_mode = 'key'`) or Admin explicit channel (`target = 'channel'`)
  let suppressTrack2RulesForExplicitChannel = false;
  if (event.sourceKind === "run") {
    const runPolicy: NotifyPolicy = policy.runNotify ?? { target: "none" };
    if (runPolicy.target === "mute") {
      return {
        filterKey,
        deliveries: [],
        explicitNotifyFailedClosed: false
      };
    }
    if (runPolicy.target === "channel") {
      suppressTrack2RulesForExplicitChannel = true;
      if (shouldNotifyOnEvent(runPolicy, event.triggerEvent)) {
        const ch = ctx.explicitChannel ?? null;
        if (ch && ch.valid) {
          pushUnique({
            channelKind: ch.kind,
            channelId: ch.id,
            channelLabel: ch.name || ch.id,
            targetHost: ch.target_host || "",
            routeMode: "rule",
            initialStatus: "queued",
            errorCode: "",
            errorMessage: ""
          });
        } else {
          explicitNotifyFailedClosed = true;
          const fallbackId = runPolicy.channel_id || ch?.id || "unbound_channel";
          pushUnique({
            channelKind: ch?.kind ?? "discord",
            channelId: fallbackId,
            channelLabel: ch?.name || fallbackId,
            targetHost: ch?.target_host || "",
            routeMode: "rule",
            initialStatus: "failed",
            errorCode: "CHANNEL_UNBOUND_OR_REVOKED",
            errorMessage:
              "Selected external notification channel is missing, disabled, or invalid."
          });
        }
      }
    } else if (shouldNotifyOnEvent(runPolicy, event.triggerEvent)) {
      const creatorKey = ctx.creatorKey ?? null;
      const isClientCreator =
        event.createdByKeyId !== null &&
        creatorKey !== null &&
        creatorKey.id === event.createdByKeyId &&
        creatorKey.scope === "client";

      if (isClientCreator) {
        if (creatorKey.revoked_at === null && creatorKey.has_webhook) {
          pushUnique({
            channelKind: "bot_webhook",
            channelId: creatorKey.id,
            channelLabel: creatorKey.name || creatorKey.id,
            targetHost: creatorKey.notify_webhook_host || "",
            routeMode: "key",
            initialStatus: "queued",
            errorCode: "",
            errorMessage: ""
          });
        } else {
          explicitNotifyFailedClosed = true;
          pushUnique({
            channelKind: "bot_webhook",
            channelId: creatorKey.id,
            channelLabel: creatorKey.name || creatorKey.id,
            targetHost: creatorKey.notify_webhook_host || "",
            routeMode: "key",
            initialStatus: "failed",
            errorCode: "CHANNEL_UNBOUND_OR_REVOKED",
            errorMessage: "Creator client API key is revoked or has no configured webhook."
          });
        }
      } else {
        explicitNotifyFailedClosed = true;
        const fallbackId = event.createdByKeyId || "unbound_key";
        pushUnique({
          channelKind: "bot_webhook",
          channelId: fallbackId,
          channelLabel: creatorKey?.name || fallbackId,
          targetHost: "",
          routeMode: "key",
          initialStatus: "failed",
          errorCode: "CHANNEL_UNBOUND_OR_REVOKED",
          errorMessage:
            "Explicit --notify requires an active client API key with a configured webhook (global_legacy and node_default are retired)."
        });
      }
    }
  }

  // Track 2: Unified routing rules (`route_mode = 'rule'`)
  const allowRules =
    event.sourceKind !== "run" || (event.depth === 0 && !suppressTrack2RulesForExplicitChannel);
  if (allowRules) {
    const matchCtx: NotifyRouteMatchContext =
      event.sourceKind === "board_message"
        ? {
            nodeId: event.nodeId,
            boardChannel: event.boardChannel,
            filterKey
          }
        : {
            nodeId: event.nodeId,
            workdir: event.workdir,
            projectKey: event.projectKey,
            filterKey
          };

    for (const route of ctx.routes) {
      if (!matchesNotifyRoute(route, matchCtx)) continue;

      // Wildcard node (`route.node_id === ""`) targeting a healthy node-scoped client key acts as
      // a scope filter rather than a broken channel when an event occurs on another node.
      if (route.channel_kind === "bot_webhook" && route.channel_valid && route.node_id === "") {
        const permitted = isNodeAllowedForClientKey(
          {
            bound_node_id: route.bot_key_bound_node_id,
            allowed_nodes_json: route.bot_key_allowed_nodes_json
          },
          matchCtx.nodeId
        );
        if (!permitted) continue;
      }

      let channelHealthy = route.channel_valid;
      if (channelHealthy && route.channel_kind === "bot_webhook") {
        channelHealthy = isNodeAllowedForClientKey(
          {
            bound_node_id: route.bot_key_bound_node_id,
            allowed_nodes_json: route.bot_key_allowed_nodes_json
          },
          matchCtx.nodeId
        );
      }

      if (channelHealthy) {
        pushUnique({
          channelKind: route.channel_kind,
          channelId: route.channel_id,
          channelLabel: route.channel_label,
          targetHost: route.channel_target_host,
          routeMode: "rule",
          initialStatus: "queued",
          errorCode: "",
          errorMessage: ""
        });
      } else {
        pushUnique({
          channelKind: route.channel_kind,
          channelId: route.channel_id,
          channelLabel: route.channel_label || route.channel_id,
          targetHost: route.channel_target_host || "",
          routeMode: "rule",
          initialStatus: "failed",
          errorCode: "CHANNEL_UNBOUND_OR_REVOKED",
          errorMessage:
            "Matched notification route channel is disabled, unbound, revoked, or not permitted for this node."
        });
      }
    }
  }

  // Track 3: Browser Web Push (`route_mode = 'web_push'`)
  let allowWebPush = true;
  if (event.sourceKind === "run") {
    const isAdminOrHuman = event.createdByKeyId === null || event.creatorKeyScope === "admin";
    allowWebPush =
      event.depth === 0 &&
      (isAdminOrHuman || event.triggerEvent === "needs_approval" || event.triggerEvent === "failed");
  }

  if (allowWebPush) {
    const eventNodeId = event.nodeId;
    for (const sub of ctx.webPushSubscriptions) {
      if (!sub.enabled || sub.revoked_at !== null) continue;
      if (!sub.event_filter.includes(filterKey)) continue;
      const nodeMatch =
        sub.node_filter.length === 0 ||
        (eventNodeId !== null && eventNodeId !== "" && sub.node_filter.includes(eventNodeId));
      if (!nodeMatch) continue;

      pushUnique({
        channelKind: "web_push",
        channelId: sub.id,
        channelLabel: sub.label,
        targetHost: sub.endpoint_host,
        routeMode: "web_push",
        initialStatus: "queued",
        errorCode: "",
        errorMessage: ""
      });
    }
  }

  return {
    filterKey,
    deliveries,
    explicitNotifyFailedClosed
  };
}
