import { ensureNodeAllowedForClient, requireScope } from "../../auth";
import { broadcastRun, wakeNodeInDo } from "../../shared/do-client";
import { decodePathSegment } from "../../shared/ids";
import { parseOptionalQueryInt, readJsonBody } from "../../shared/json";
import type { RouteContext } from "../../shared/route-context";
import type { ThreadStatus } from "../../types";
import { hydrateRunRecord } from "../runs/repo";
import { forkThread, listThreads, patchThread } from "./repo";
import { parseForkThreadRequest, parsePatchThreadRequest } from "./schema";

export async function handleThreadRoutes(rc: RouteContext): Promise<Response | null> {
  const { request, url, pathname, env, ctx, principal } = rc;

  if (request.method === "GET" && pathname === "/api/v1/threads") {
    requireScope(principal, ["admin", "client"]);
    const nodeId = url.searchParams.get("node_id") || undefined;
    const statusRaw = url.searchParams.get("status") || undefined;
    const status = statusRaw === "active" || statusRaw === "archived" ? (statusRaw as ThreadStatus) : undefined;
    const q = url.searchParams.get("q") || undefined;
    const limit = parseOptionalQueryInt(url.searchParams, "limit", {
      defaultValue: 50,
      min: 1,
      max: 200
    });
    const threads = await listThreads(env.DB, principal, { nodeId, status, q, limit });
    return Response.json({ ok: true, threads });
  }

  const patchThreadMatch = /^\/api\/v1\/threads\/([^/]+)$/.exec(pathname);
  if (request.method === "PATCH" && patchThreadMatch) {
    requireScope(principal, ["admin", "client"]);
    const threadId = decodePathSegment(patchThreadMatch[1]!);
    const body = parsePatchThreadRequest(await readJsonBody(request));
    const thread = await patchThread(env.DB, principal, threadId, body);
    return Response.json({ ok: true, thread });
  }

  const forkThreadMatch = /^\/api\/v1\/threads\/([^/]+)\/fork$/.exec(pathname);
  if (request.method === "POST" && forkThreadMatch) {
    requireScope(principal, ["admin", "client"]);
    const threadId = decodePathSegment(forkThreadMatch[1]!);
    const body = parseForkThreadRequest(await readJsonBody(request));
    ensureNodeAllowedForClient(principal, body.nodeId);
    const { thread, seedRun } = await forkThread(env.DB, env, principal, threadId, body);
    const runRecord = await hydrateRunRecord(env.DB, seedRun, { view: "summary" });
    await wakeNodeInDo(env, seedRun.node_id, "run_queued", seedRun.id);
    ctx.waitUntil(broadcastRun(env, runRecord));
    return Response.json({ ok: true, thread, run: runRecord }, { status: 202 });
  }

  return null;
}
