import { requireScope } from "../../auth";
import { requireWebhookEncryptionKey } from "../../shared/errors";
import { decodePathSegment, sha256Hex } from "../../shared/ids";
import { readJsonBody } from "../../shared/json";
import type { RouteContext } from "../../shared/route-context";
import { HubError, type WebPushSubscriptionSecret } from "../../types";
import { getVapidConfig, isLoopbackPushAllowed, sendWebPushNotification } from "../../web-push";
import { decryptJsonSecret, encryptJsonSecret, getEnvKeyRing } from "../../webhook-crypto";
import { sendExternalNotification } from "../discord/delivery";
import { getDiscordApiHost } from "../discord/protocol";
import {
  createNotifyChannel,
  createNotifyRoute,
  decryptNotifyChannelTarget,
  deleteNotifyChannel,
  deleteNotifyRoute,
  getNotifyChannelWithSecret,
  getPushSubscriptionByIdWithSecret,
  listNotifyChannels,
  listNotifyRoutes,
  listPushSubscriptions,
  patchNotifyChannel,
  patchNotifyRoute,
  patchPushSubscription,
  recordNotifyChannelSendResult,
  recordPushSubscriptionTestResult,
  revokePushSubscription,
  upsertPushSubscription
} from "./repo";
import {
  parseCreateNotifyChannelRequest,
  parseCreateNotifyRouteRequest,
  parseCreatePushSubscriptionRequest,
  parseIncludeRevokedQuery,
  parsePatchNotifyChannelRequest,
  parsePatchNotifyRouteRequest,
  parsePatchPushSubscriptionRequest
} from "./schema";

export async function handleNotificationRoutes(rc: RouteContext): Promise<Response | null> {
  const { request, url, pathname, env, principal } = rc;

  // Web Push Subscriptions (admin only)
  if (request.method === "GET" && pathname === "/api/v1/push/config") {
    requireScope(principal, ["admin"]);
    const vapid = getVapidConfig(env);
    if (!vapid.enabled) {
      return Response.json({
        ok: true,
        enabled: false,
        vapid_public_key: null,
        reason: vapid.reason
      });
    }
    return Response.json({
      ok: true,
      enabled: true,
      vapid_public_key: vapid.config.publicKey
    });
  }

  if (request.method === "GET" && pathname === "/api/v1/push-subscriptions") {
    requireScope(principal, ["admin"]);
    const includeRevoked = parseIncludeRevokedQuery(url.searchParams);
    const subscriptions = await listPushSubscriptions(env.DB, includeRevoked);
    return Response.json({ ok: true, subscriptions });
  }

  if (request.method === "POST" && pathname === "/api/v1/push-subscriptions") {
    requireScope(principal, ["admin"]);
    const body = parseCreatePushSubscriptionRequest(
      await readJsonBody(request),
      isLoopbackPushAllowed(env)
    );
    const subscriptionCiphertext = await encryptJsonSecret(
      requireWebhookEncryptionKey(env),
      body.subscription
    );
    const endpointSha256 = await sha256Hex(body.subscription.endpoint);
    const { subscription, created } = await upsertPushSubscription(env.DB, {
      label: body.label,
      endpointSha256,
      endpointHost: body.endpointHost,
      subscriptionCiphertext,
      nodeFilter: body.nodeFilter,
      eventFilter: body.eventFilter
    });
    return Response.json({ ok: true, subscription }, { status: created ? 201 : 200 });
  }

  const pushSubTestMatch = /^\/api\/v1\/push-subscriptions\/([^/]+)\/test$/.exec(pathname);
  if (request.method === "POST" && pushSubTestMatch) {
    requireScope(principal, ["admin"]);
    const subId = decodePathSegment(pushSubTestMatch[1]!);
    const found = await getPushSubscriptionByIdWithSecret(env.DB, subId);
    if (!found) {
      throw new HubError(404, "NOT_FOUND", `Push subscription '${subId}' not found.`);
    }
    if (found.record.revoked_at !== null) {
      throw new HubError(
        409,
        "INVALID_STATE_TRANSITION",
        "Cannot test a revoked push subscription."
      );
    }
    const vapid = getVapidConfig(env);
    if (!vapid.enabled) {
      throw new HubError(400, "BAD_REQUEST", "VAPID keys are not configured on Worker.");
    }
    requireWebhookEncryptionKey(env);
    const secretSub = await decryptJsonSecret<WebPushSubscriptionSecret>(
      getEnvKeyRing(env),
      found.subscriptionCiphertext
    );
    const sendResult = await sendWebPushNotification({
      subscription: secretSub,
      payload: {
        v: 1,
        kind: "test",
        id: subId,
        tag: `ahub-test-${subId}`,
        urgent: false,
        title: "agent-hub 测试通知",
        body: `设备 ${found.record.label} Web Push 通道连通正常`,
        target_url: "/?pane=native",
        ts: new Date().toISOString()
      },
      vapid: vapid.config,
      urgency: "normal",
      ttlSeconds: 86400,
      allowLoopbackForTest: isLoopbackPushAllowed(env)
    });
    const subscription = await recordPushSubscriptionTestResult(env.DB, subId, sendResult);
    return Response.json({
      ok: true,
      delivered: sendResult.ok,
      http_status: sendResult.httpStatus,
      error_code: sendResult.errorCode,
      error_message: sendResult.errorMessage,
      subscription
    });
  }

  const pushSubMatch = /^\/api\/v1\/push-subscriptions\/([^/]+)$/.exec(pathname);
  if (request.method === "PATCH" && pushSubMatch) {
    requireScope(principal, ["admin"]);
    const subId = decodePathSegment(pushSubMatch[1]!);
    const body = parsePatchPushSubscriptionRequest(await readJsonBody(request));
    const subscription = await patchPushSubscription(env.DB, subId, body);
    return Response.json({ ok: true, subscription });
  }

  if (request.method === "DELETE" && pushSubMatch) {
    requireScope(principal, ["admin"]);
    const subId = decodePathSegment(pushSubMatch[1]!);
    const res = await revokePushSubscription(env.DB, subId);
    return Response.json({ ok: true, revoked_at: res.revokedAt });
  }

  // External Notification Channels (Bark / Discord) & Routes (admin only)
  if (request.method === "GET" && pathname === "/api/v1/notify-channels") {
    requireScope(principal, ["admin"]);
    const channels = await listNotifyChannels(env.DB);
    return Response.json({ ok: true, channels });
  }

  if (request.method === "POST" && pathname === "/api/v1/notify-channels") {
    requireScope(principal, ["admin"]);
    const body = parseCreateNotifyChannelRequest(await readJsonBody(request));
    const channel = await createNotifyChannel(
      env.DB,
      requireWebhookEncryptionKey(env),
      body,
      getDiscordApiHost(env)
    );
    return Response.json({ ok: true, channel }, { status: 201 });
  }

  const notifyChannelTestMatch = /^\/api\/v1\/notify-channels\/([^/]+)\/test$/.exec(pathname);
  if (request.method === "POST" && notifyChannelTestMatch) {
    requireScope(principal, ["admin"]);
    const chId = decodePathSegment(notifyChannelTestMatch[1]!);
    const found = await getNotifyChannelWithSecret(env.DB, chId);
    if (!found) {
      throw new HubError(404, "NOT_FOUND", `Notification channel '${chId}' not found.`);
    }
    requireWebhookEncryptionKey(env);
    const target = await decryptNotifyChannelTarget(
      getEnvKeyRing(env),
      found.record,
      found.configCiphertext
    );
    const testEvent = {
      sourceKind: "test" as const,
      sourceId: chId,
      triggerEvent: "test",
      nodeId: "hub",
      projectLabel: "agent-hub",
      agentLabel: "test",
      title: "agent-hub 测试通知",
      body: `渠道 ${found.record.name} 连通测试正常`,
      targetPath: "/?pane=native",
      urgent: false,
      color: 0x10b981,
      ts: new Date().toISOString(),
      card: { kind: "test" as const }
    };
    const sendResult = await sendExternalNotification(env, target, testEvent);
    const channel = await recordNotifyChannelSendResult(env.DB, chId, sendResult);
    return Response.json({
      ok: true,
      delivered: sendResult.ok,
      http_status: sendResult.httpStatus,
      error_code: sendResult.errorCode,
      error_message: sendResult.errorMessage,
      channel
    });
  }

  const notifyChannelMatch = /^\/api\/v1\/notify-channels\/([^/]+)$/.exec(pathname);
  if (request.method === "PATCH" && notifyChannelMatch) {
    requireScope(principal, ["admin"]);
    const chId = decodePathSegment(notifyChannelMatch[1]!);
    const body = parsePatchNotifyChannelRequest(await readJsonBody(request));
    requireWebhookEncryptionKey(env);
    const channel = await patchNotifyChannel(env.DB, getEnvKeyRing(env), chId, body);
    return Response.json({ ok: true, channel });
  }

  if (request.method === "DELETE" && notifyChannelMatch) {
    requireScope(principal, ["admin"]);
    const chId = decodePathSegment(notifyChannelMatch[1]!);
    const res = await deleteNotifyChannel(env.DB, chId);
    return Response.json({
      ok: true,
      deleted_id: res.deletedId,
      deleted_routes_count: res.deletedRoutesCount
    });
  }

  if (request.method === "GET" && pathname === "/api/v1/notify-routes") {
    requireScope(principal, ["admin"]);
    const routes = await listNotifyRoutes(env.DB);
    return Response.json({ ok: true, routes });
  }

  if (request.method === "POST" && pathname === "/api/v1/notify-routes") {
    requireScope(principal, ["admin"]);
    const body = parseCreateNotifyRouteRequest(await readJsonBody(request));
    const route = await createNotifyRoute(env.DB, body);
    return Response.json({ ok: true, route }, { status: 201 });
  }

  const notifyRouteMatch = /^\/api\/v1\/notify-routes\/([^/]+)$/.exec(pathname);
  if (request.method === "PATCH" && notifyRouteMatch) {
    requireScope(principal, ["admin"]);
    const routeId = decodePathSegment(notifyRouteMatch[1]!);
    const body = parsePatchNotifyRouteRequest(await readJsonBody(request));
    const route = await patchNotifyRoute(env.DB, routeId, body);
    return Response.json({ ok: true, route });
  }

  if (request.method === "DELETE" && notifyRouteMatch) {
    requireScope(principal, ["admin"]);
    const routeId = decodePathSegment(notifyRouteMatch[1]!);
    const res = await deleteNotifyRoute(env.DB, routeId);
    return Response.json({ ok: true, deleted_id: res.deletedId });
  }

  return null;
}
