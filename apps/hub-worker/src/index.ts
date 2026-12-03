import { authenticateRequest, requireScope } from "./auth";
import {
  countOpenBoardQuestions,
  expireOpenBoardQuestions,
  getBoardTopicById,
  pruneExpiredBoardEvents
} from "./domains/board/repo";
import { handleBoardRoutes } from "./domains/board/routes";
import { handleDiscordInteraction, pruneExpiredDiscordRunDrafts } from "./domains/discord/interactions";
import { handleDiscordRoutes } from "./domains/discord/routes";
import { handleKeyRoutes } from "./domains/keys/routes";
import { pruneExpiredNativeActivity } from "./domains/native-activity/repo";
import { handleNativeActivityRoutes } from "./domains/native-activity/routes";
import { reapStaleOnlineNodes } from "./domains/nodes/repo";
import { handleNodeRoutes } from "./domains/nodes/routes";
import { processNotifyBatch } from "./domains/notifications/queue";
import { requeueStuckDeliveries } from "./domains/notifications/repo";
import { handleNotificationRoutes } from "./domains/notifications/routes";
import { handlePlanRoutes } from "./domains/plans/routes";
import {
  getRunById,
  hydrateRunRecords,
  reapExpiredLeases,
  wakeDueWaitingRuns
} from "./domains/runs/repo";
import { handleRunRoutes } from "./domains/runs/routes";
import { handleThreadRoutes } from "./domains/threads/routes";
import {
  handleBinaryDownload,
  handleBootstrapMd,
  handleClientBootstrapMd,
  handleInstallSh,
  handleSkillMd,
  handleSkillReference,
  handleVersionJson
} from "./downloads";
import { NodeHub } from "./node-hub";
import {
  broadcastBoardMessage,
  broadcastBoardTopic,
  broadcastNode,
  broadcastRun,
  getNodeHubStub,
  wakeNodesCoalesced
} from "./shared/do-client";
import { getLeaseTtl, jsonError } from "./shared/errors";
import { decodePathSegment } from "./shared/ids";
import type { DomainRouteHandler, RouteContext } from "./shared/route-context";
import { type Env, HubError, type NotifyQueueMessage } from "./types";

export { NodeHub };

const DOMAIN_ROUTE_HANDLERS: readonly DomainRouteHandler[] = [
  handleNodeRoutes,
  handleNativeActivityRoutes,
  handleThreadRoutes,
  handlePlanRoutes,
  handleRunRoutes,
  handleKeyRoutes,
  handleNotificationRoutes,
  handleDiscordRoutes,
  handleBoardRoutes
];

function getNativeEventsRetentionDays(env: Env): number {
  const raw = env.NATIVE_EVENTS_RETENTION_DAYS?.trim() ?? "";
  if (!/^\d+$/.test(raw)) {
    return 30;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return 30;
  }
  return Math.min(parsed, 3650);
}

function getBoardEventsRetentionDays(env: Env): number {
  const raw = env.BOARD_EVENTS_RETENTION_DAYS?.trim() ?? "";
  if (!/^\d+$/.test(raw)) {
    return 90;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return 90;
  }
  return Math.min(parsed, 3650);
}

function cloneHeadersWithoutInternal(source: Headers): Headers {
  const out = new Headers();
  source.forEach((value, key) => {
    if (!key.toLowerCase().startsWith("x-ahub-")) {
      out.append(key, value);
    }
  });
  return out;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    try {
      // Public bootstrap & skill distribution endpoints
      if (request.method === "GET" && pathname === "/skill/SKILL.md") {
        return handleSkillMd();
      }
      if (pathname.startsWith("/skill/references/")) {
        const rawRefName = pathname.slice("/skill/references/".length);
        const decodedRefName = rawRefName ? decodePathSegment(rawRefName) : "";
        if (
          request.method !== "GET" ||
          !decodedRefName ||
          rawRefName.includes("/") ||
          decodedRefName.includes("/") ||
          decodedRefName.includes("..")
        ) {
          throw new HubError(404, "NOT_FOUND", `Skill reference route ${request.method} ${pathname} not found.`);
        }
        return handleSkillReference(decodedRefName);
      }
      if (request.method === "GET" && pathname === "/dl/bootstrap.md") {
        return handleBootstrapMd(request, env);
      }
      if (request.method === "GET" && pathname === "/dl/client-bootstrap.md") {
        return handleClientBootstrapMd(request, env);
      }
      if (request.method === "GET" && pathname === "/dl/install.sh") {
        return handleInstallSh(request, env);
      }
      if (request.method === "GET" && pathname === "/dl/version.json") {
        return handleVersionJson(request, env);
      }
      if (request.method === "GET" && pathname.startsWith("/dl/")) {
        const assetName = pathname.slice("/dl/".length);
        return await handleBinaryDownload(assetName, env);
      }

      // WebSocket endpoints
      if (pathname === "/ws/node") {
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
          throw new HubError(426, "BAD_REQUEST", "Expected WebSocket upgrade.");
        }
        const principal = await authenticateRequest(request, env, ctx, false);
        requireScope(principal, ["node"]);
        if (!principal.boundNodeId) {
          throw new HubError(403, "FORBIDDEN_SCOPE", "Node key has no bound_node_id.");
        }
        const stub = getNodeHubStub(env);
        const headers = cloneHeadersWithoutInternal(request.headers);
        headers.set("x-ahub-node-id", principal.boundNodeId);
        if (principal.keyId) headers.set("x-ahub-key-id", principal.keyId);
        return stub.fetch("https://node-hub/internal/ws/node", {
          headers,
          method: request.method
        });
      }

      if (pathname === "/ws/stream") {
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
          throw new HubError(426, "BAD_REQUEST", "Expected WebSocket upgrade.");
        }
        const principal = await authenticateRequest(request, env, ctx, true);
        requireScope(principal, ["admin", "client"]);
        const runIdParam = url.searchParams.get("run_id");
        const topicIdParam = url.searchParams.get("topic_id");
        const afterCursorParam = url.searchParams.get("after_cursor");

        if (runIdParam && topicIdParam) {
          throw new HubError(400, "BAD_REQUEST", "Cannot combine run_id and topic_id on /ws/stream.");
        }
        if (principal.scope === "client" && !runIdParam && !topicIdParam) {
          throw new HubError(
            403,
            "FORBIDDEN_SCOPE",
            "Client key must pass ?run_id=<id> or ?topic_id=<id> when subscribing to /ws/stream."
          );
        }
        if (runIdParam) {
          await getRunById(env.DB, principal, runIdParam, "summary", 1024);
        }
        if (topicIdParam) {
          await getBoardTopicById(env.DB, principal, topicIdParam);
        }
        if (afterCursorParam !== null && afterCursorParam !== "") {
          if (!/^\d+$/.test(afterCursorParam) || !Number.isSafeInteger(Number.parseInt(afterCursorParam, 10))) {
            throw new HubError(400, "BAD_REQUEST", "Query 'after_cursor' must be a non-negative integer.");
          }
        }

        const stub = getNodeHubStub(env);
        const headers = cloneHeadersWithoutInternal(request.headers);
        headers.set("x-ahub-scope", principal.scope);
        if (principal.keyId) headers.set("x-ahub-key-id", principal.keyId);
        if (principal.boundNodeId) headers.set("x-ahub-bound-node-id", principal.boundNodeId);
        headers.set("x-ahub-allowed-nodes", JSON.stringify(principal.allowedNodes));
        headers.set("x-ahub-allowed-board-prefixes", JSON.stringify(principal.allowedBoardPrefixes));
        const forwardUrl = new URL("https://node-hub/internal/ws/stream");
        if (runIdParam) forwardUrl.searchParams.set("run_id", runIdParam);
        if (topicIdParam) forwardUrl.searchParams.set("topic_id", topicIdParam);
        if (topicIdParam && afterCursorParam !== null && afterCursorParam !== "") {
          forwardUrl.searchParams.set("after_cursor", afterCursorParam);
        }
        return stub.fetch(forwardUrl.toString(), {
          headers,
          method: request.method
        });
      }

      // Discord interactions: Ed25519 signature verified pre-auth.
      const discordInteractionMatch = /^\/api\/v1\/discord\/interactions\/([^/]+)$/.exec(pathname);
      if (discordInteractionMatch) {
        return await handleDiscordInteraction(
          request,
          env,
          ctx,
          decodePathSegment(discordInteractionMatch[1]!)
        );
      }

      // Authenticated REST API
      if (pathname.startsWith("/api/v1/")) {
        const principal = await authenticateRequest(request, env, ctx, false);

        if (request.method === "GET" && pathname === "/api/v1/auth/me") {
          return Response.json({
            ok: true,
            principal: {
              kind: principal.kind,
              scope: principal.scope,
              bound_node_id: principal.boundNodeId,
              allowed_nodes: principal.allowedNodes,
              allowed_board_prefixes: principal.allowedBoardPrefixes,
              allow_unsandboxed: principal.allowUnsandboxed,
              max_depth_limit: principal.maxDepthLimit
            }
          });
        }

        const rc: RouteContext = { request, url, pathname, env, ctx, principal };
        for (const handler of DOMAIN_ROUTE_HANDLERS) {
          const response = await handler(rc);
          if (response !== null) {
            return response;
          }
        }

        // Deterministic admin helper to trigger lease reaping on demand
        if (request.method === "POST" && pathname === "/api/v1/admin/reap-leases") {
          requireScope(principal, ["admin"]);
          const reapRes = await reapExpiredLeases(env.DB, env);
          const [reapedRecords, waitingDepRecords] = await Promise.all([
            hydrateRunRecords(env.DB, reapRes.reapedRuns, { view: "summary", includeDeliveries: true }),
            hydrateRunRecords(env.DB, reapRes.waitingDependents, { view: "summary", includeDeliveries: true })
          ]);
          for (const r of reapedRecords) {
            await broadcastRun(env, r);
          }
          for (const handoff of reapRes.boardHandoffs) {
            await broadcastBoardMessage(
              env,
              handoff.message,
              handoff.topic,
              handoff.cursor,
              handoff.openBoardQuestionCount
            );
          }
          for (const depRec of waitingDepRecords) {
            await broadcastRun(env, depRec);
          }
          return Response.json({
            ok: true,
            reaped_count: reapRes.reapedRuns.length,
            reaped_ids: reapRes.reapedRuns.map((r) => r.id)
          });
        }

        throw new HubError(404, "NOT_FOUND", `Route ${request.method} ${pathname} not found.`);
      }

      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return new Response("Not Found", { status: 404 });
    } catch (err) {
      return jsonError(err);
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    try {
      const reapRes = await reapExpiredLeases(env.DB, env);
      if (reapRes.reapedRuns.length > 0 || reapRes.waitingDependents.length > 0) {
        const [reapedRecords, waitingDepRecords] = await Promise.all([
          hydrateRunRecords(env.DB, reapRes.reapedRuns, { view: "summary", includeDeliveries: true }),
          hydrateRunRecords(env.DB, reapRes.waitingDependents, { view: "summary", includeDeliveries: true })
        ]);
        for (const r of reapedRecords) {
          ctx.waitUntil(broadcastRun(env, r));
        }
        for (const depRec of waitingDepRecords) {
          ctx.waitUntil(broadcastRun(env, depRec));
        }
      }
      for (const handoff of reapRes.boardHandoffs) {
        ctx.waitUntil(
          broadcastBoardMessage(
            env,
            handoff.message,
            handoff.topic,
            handoff.cursor,
            handoff.openBoardQuestionCount
          )
        );
      }
    } catch (err) {
      console.error("[cron] reapExpiredLeases failed:", err);
    }

    // Fallback ①: Wake both scheduled-due and orphan pure-dependency `waiting` runs
    try {
      const wokenRuns = await wakeDueWaitingRuns(env.DB);
      if (wokenRuns.length > 0) {
        ctx.waitUntil(wakeNodesCoalesced(env, wokenRuns));
        const wokenRecords = await hydrateRunRecords(env.DB, wokenRuns, {
          view: "summary",
          includeDeliveries: true
        });
        for (const r of wokenRecords) {
          ctx.waitUntil(broadcastRun(env, r));
        }
      }
    } catch (err) {
      console.error("[cron] wakeDueWaitingRuns failed:", err);
    }

    // Fallback ②: Reap stale `online` nodes whose last_seen_at exceeded 2 * LEASE_TTL_SECONDS
    try {
      const reapedNodes = await reapStaleOnlineNodes(env.DB, getLeaseTtl(env) * 2);
      for (const node of reapedNodes) {
        ctx.waitUntil(broadcastNode(env, node));
      }
    } catch (err) {
      console.error("[cron] reapStaleOnlineNodes failed:", err);
    }

    // Fallback ③: Re-enqueue stuck `queued` notification deliveries older than 120s (attempts < 5)
    try {
      await requeueStuckDeliveries(env.DB, env, { stuckAfterSec: 120, limit: 50 });
    } catch (err) {
      console.error("[cron] requeueStuckDeliveries failed:", err);
    }

    try {
      await pruneExpiredNativeActivity(env.DB, getNativeEventsRetentionDays(env), 500);
    } catch (err) {
      console.error("[cron] pruneExpiredNativeActivity failed:", err);
    }

    try {
      const expiredQuestions = await expireOpenBoardQuestions(env.DB, Date.now(), env);
      if (expiredQuestions.length > 0) {
        const openCount = await countOpenBoardQuestions(env.DB);
        for (const item of expiredQuestions) {
          ctx.waitUntil(broadcastBoardTopic(env, item.topic, item.cursor, openCount));
          ctx.waitUntil(
            broadcastBoardMessage(env, item.message, item.topic, item.cursor, openCount)
          );
        }
      }
    } catch (err) {
      console.error("[cron] expireOpenBoardQuestions failed:", err);
    }

    try {
      await pruneExpiredBoardEvents(env.DB, getBoardEventsRetentionDays(env), 500);
    } catch (err) {
      console.error("[cron] pruneExpiredBoardEvents failed:", err);
    }

    try {
      await pruneExpiredDiscordRunDrafts(env.DB, 500);
    } catch (err) {
      console.error("[cron] pruneExpiredDiscordRunDrafts failed:", err);
    }
  },

  async queue(batch: MessageBatch<NotifyQueueMessage>, env: Env): Promise<void> {
    await processNotifyBatch(batch, env);
  }
};
