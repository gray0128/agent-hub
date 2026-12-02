import { requireScope } from "../../auth";
import { performAckNativeEvent } from "../../hub-actions";
import { broadcastDelivery, broadcastNativeEvent } from "../../shared/do-client";
import { decodePathSegment } from "../../shared/ids";
import { readJsonBody, readOptionalJsonBody } from "../../shared/json";
import type { RouteContext } from "../../shared/route-context";
import { HubError } from "../../types";
import {
  listDeliveriesForSource,
  redeliverSourceDeliveries
} from "../notifications/repo";
import { parseRedeliverRequest } from "../notifications/schema";
import {
  countOpenNativeInteractions,
  createNativeEvent,
  getNativeEventById,
  listNativeEvents
} from "./repo";
import {
  parseAckNativeEventRequest,
  parseListNativeEventsQuery,
  parseNativeEventCreateRequest
} from "./schema";

export async function handleNativeActivityRoutes(rc: RouteContext): Promise<Response | null> {
  const { request, url, pathname, env, ctx, principal } = rc;

  const nativeEventsMatch = /^\/api\/v1\/nodes\/([^/]+)\/native-events$/.exec(pathname);
  if (request.method === "POST" && nativeEventsMatch) {
    requireScope(principal, ["node"]);
    const nodeId = decodePathSegment(nativeEventsMatch[1]!);
    if (principal.boundNodeId !== nodeId) {
      throw new HubError(403, "FORBIDDEN_SCOPE", "Node key cannot emit native events for another node.");
    }
    const body = parseNativeEventCreateRequest(await readJsonBody(request));
    const { supersededEvents, supersededDeliveries, ...publicResult } = await createNativeEvent(
      env.DB,
      env,
      nodeId,
      body
    );
    if (!publicResult.deduplicated) {
      for (const d of supersededDeliveries ?? []) {
        ctx.waitUntil(broadcastDelivery(env, d));
      }
      for (const ev of supersededEvents ?? []) {
        ctx.waitUntil(broadcastNativeEvent(env, ev));
      }
      if (publicResult.event.deliveries_summary && publicResult.event.deliveries_summary.total > 0) {
        const deliveries = await listDeliveriesForSource(
          env.DB,
          "native_event",
          publicResult.event.id
        );
        for (const d of deliveries) {
          ctx.waitUntil(broadcastDelivery(env, d));
        }
      }
      ctx.waitUntil(broadcastNativeEvent(env, publicResult.event));
    }
    const status = publicResult.deduplicated
      ? 200
      : publicResult.event.notify_status === "queued"
        ? 202
        : 200;
    return Response.json({ ok: true, ...publicResult }, { status });
  }

  if (request.method === "GET" && pathname === "/api/v1/native-events") {
    requireScope(principal, ["admin"]);
    const filters = parseListNativeEventsQuery(url.searchParams);
    const res = await listNativeEvents(env.DB, filters);
    return Response.json({
      ok: true,
      events: res.events,
      open_interaction_count: res.openInteractionCount,
      next_cursor: res.nextCursor
    });
  }

  const nativeEventDetailMatch = /^\/api\/v1\/native-events\/([^/]+)$/.exec(pathname);
  if (request.method === "GET" && nativeEventDetailMatch) {
    requireScope(principal, ["admin"]);
    const eventId = decodePathSegment(nativeEventDetailMatch[1]!);
    const event = await getNativeEventById(env.DB, eventId);
    if (!event) {
      throw new HubError(404, "NOT_FOUND", `Native event '${eventId}' not found.`);
    }
    const deliveries = await listDeliveriesForSource(env.DB, "native_event", eventId);
    return Response.json({ ok: true, event, deliveries });
  }

  const nativeEventAckMatch = /^\/api\/v1\/native-events\/([^/]+)\/ack$/.exec(pathname);
  if (request.method === "POST" && nativeEventAckMatch) {
    requireScope(principal, ["admin"]);
    const eventId = decodePathSegment(nativeEventAckMatch[1]!);
    const body = parseAckNativeEventRequest(await readOptionalJsonBody(request, "AckNativeEvent"));
    const res = await performAckNativeEvent(env, ctx, principal, eventId, body.scope);
    return Response.json({
      ok: true,
      event: res.event,
      acked_count: res.ackedCount,
      open_interaction_count: res.openInteractionCount
    });
  }

  const nativeEventRedeliverMatch = /^\/api\/v1\/native-events\/([^/]+)\/redeliver$/.exec(pathname);
  if (request.method === "POST" && nativeEventRedeliverMatch) {
    requireScope(principal, ["admin"]);
    const eventId = decodePathSegment(nativeEventRedeliverMatch[1]!);
    const body = parseRedeliverRequest(await readOptionalJsonBody(request, "RedeliverNativeEvent"));
    const res = await redeliverSourceDeliveries(env.DB, env, "native_event", eventId, body.deliveryId);
    const [event, openInteractionCount] = await Promise.all([
      getNativeEventById(env.DB, eventId),
      countOpenNativeInteractions(env.DB)
    ]);
    if (res.requeuedCount > 0) {
      for (const d of res.requeuedDeliveries) {
        ctx.waitUntil(broadcastDelivery(env, d));
      }
      if (event) {
        ctx.waitUntil(broadcastNativeEvent(env, event, openInteractionCount));
      }
    }
    return Response.json({
      ok: true,
      event: event!,
      deliveries: res.deliveries,
      requeued_count: res.requeuedCount
    });
  }

  return null;
}
