import { requireScope } from "../../auth";
import { broadcastNode, broadcastRun } from "../../shared/do-client";
import { getLeaseTtl } from "../../shared/errors";
import { decodePathSegment } from "../../shared/ids";
import { readJsonBody } from "../../shared/json";
import type { RouteContext } from "../../shared/route-context";
import { HubError } from "../../types";
import { claimRunsForNode, hydrateRunRecords } from "../runs/repo";
import { listNodes, patchNode } from "./repo";
import { parseClaimRequest, parsePatchNodeRequest } from "./schema";

export async function handleNodeRoutes(rc: RouteContext): Promise<Response | null> {
  const { request, pathname, env, ctx, principal } = rc;

  if (request.method === "GET" && pathname === "/api/v1/nodes") {
    requireScope(principal, ["admin", "client"]);
    const nodes = await listNodes(env.DB, principal);
    return Response.json({ ok: true, nodes });
  }

  const patchNodeMatch = /^\/api\/v1\/nodes\/([^/]+)$/.exec(pathname);
  if (request.method === "PATCH" && patchNodeMatch) {
    requireScope(principal, ["admin"]);
    const nodeId = decodePathSegment(patchNodeMatch[1]!);
    const body = parsePatchNodeRequest(await readJsonBody(request));
    const node = await patchNode(env.DB, nodeId, body);
    ctx.waitUntil(broadcastNode(env, node));
    return Response.json({ ok: true, node });
  }

  const claimMatch = /^\/api\/v1\/nodes\/([^/]+)\/claim$/.exec(pathname);
  if (request.method === "POST" && claimMatch) {
    requireScope(principal, ["node"]);
    const nodeId = decodePathSegment(claimMatch[1]!);
    if (principal.boundNodeId !== nodeId) {
      throw new HubError(403, "FORBIDDEN_SCOPE", "Node key cannot claim runs for another node.");
    }
    const body = parseClaimRequest(await readJsonBody(request));
    const claimedRows = await claimRunsForNode(
      env.DB,
      nodeId,
      body.connNonce,
      body.busyWorkdirs,
      getLeaseTtl(env)
    );
    const [claimedRuns, previewRuns] = await Promise.all([
      hydrateRunRecords(env.DB, claimedRows, { view: "list", promptMode: "raw" }),
      hydrateRunRecords(env.DB, claimedRows, { view: "list", promptMode: "preview" })
    ]);
    for (const runRecord of previewRuns) {
      ctx.waitUntil(broadcastRun(env, runRecord));
    }
    return Response.json({ ok: true, claimed_runs: claimedRuns });
  }

  return null;
}
