import { requireScope } from "../../auth";
import { performRetryRun } from "../../hub-actions";
import { broadcastRun, wakeNodesCoalesced } from "../../shared/do-client";
import { decodePathSegment } from "../../shared/ids";
import { readJsonBody, readOptionalJsonBody } from "../../shared/json";
import type { RouteContext } from "../../shared/route-context";
import { createPlan } from "./repo";
import { parseCreatePlanRequest, parseRetryRunRequest } from "./schema";

export async function handlePlanRoutes(rc: RouteContext): Promise<Response | null> {
  const { request, pathname, env, principal } = rc;

  if (request.method === "POST" && pathname === "/api/v1/plans") {
    requireScope(principal, ["admin", "client"]);
    const nowMs = Date.now();
    const body = parseCreatePlanRequest(await readJsonBody(request), nowMs);
    const headerIdem = request.headers.get("Idempotency-Key") || undefined;
    const res = await createPlan(env.DB, env, principal, body, headerIdem, nowMs);
    if (!res.deduplicated) {
      if (res.queuedRunRows.length > 0) {
        await wakeNodesCoalesced(env, res.queuedRunRows);
      }
      for (const runRecord of res.runs) {
        await broadcastRun(env, runRecord);
      }
      return Response.json({ ok: true, plan_id: res.planId, runs: res.runs }, { status: 201 });
    }
    return Response.json(
      { ok: true, plan_id: res.planId, deduplicated: true, runs: res.runs },
      { status: 200 }
    );
  }

  const runRetryMatch = /^\/api\/v1\/runs\/([^/]+)\/retry$/.exec(pathname);
  if (request.method === "POST" && runRetryMatch) {
    requireScope(principal, ["admin", "client"]);
    const runId = decodePathSegment(runRetryMatch[1]!);
    const rawBody = await readOptionalJsonBody(request, "Retry");
    const body = parseRetryRunRequest(rawBody);
    const headerIdem = request.headers.get("Idempotency-Key") || undefined;
    const res = await performRetryRun(env, principal, runId, body, headerIdem);
    return Response.json(
      {
        ok: true,
        run: res.run,
        rebound_run_ids: res.reboundRunIds,
        ...(res.deduplicated ? { deduplicated: true } : {})
      },
      { status: res.deduplicated ? 200 : 201 }
    );
  }

  return null;
}
