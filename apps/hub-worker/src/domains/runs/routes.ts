import { requireScope } from "../../auth";
import { performCancelRun, performCreateRun, performResolveRun } from "../../hub-actions";
import type { RunRow } from "../../shared/db-helpers";
import {
  broadcastBoardMessage,
  broadcastDelivery,
  broadcastRun,
  getNodeHubStub,
  wakeNodeInDo,
  wakeNodesCoalesced
} from "../../shared/do-client";
import { getLeaseTtl } from "../../shared/errors";
import { decodePathSegment } from "../../shared/ids";
import {
  parseOptionalQueryInt,
  readJsonBody,
  readOptionalJsonBody
} from "../../shared/json";
import type { RouteContext } from "../../shared/route-context";
import { HubError, type RunRecord } from "../../types";
import {
  getDeliveriesSummaryMap,
  listDeliveriesForRun,
  redeliverSourceDeliveries
} from "../notifications/repo";
import { parseRedeliverRequest } from "../notifications/schema";
import {
  checkpointRunApproval,
  completeRun,
  getRunById,
  heartbeatRun,
  hydrateRunRecord,
  hydrateRunRecords,
  listRunEvents,
  listRuns,
  patchQueuedRun,
  reorderQueuedRuns
} from "./repo";
import {
  parseApprovalCheckpointRequest,
  parseCancelRunRequest,
  parseCompleteRequest,
  parseCreateRunRequest,
  parseHeartbeatRequest,
  parseListRunsQuery,
  parsePatchRunRequest,
  parseReorderRunsRequest,
  parseResolveRunRequest
} from "./schema";

export async function handleRunRoutes(rc: RouteContext): Promise<Response | null> {
  const { request, url, pathname, env, ctx, principal } = rc;

  const heartbeatMatch = /^\/api\/v1\/runs\/([^/]+)\/heartbeat$/.exec(pathname);
  if (request.method === "POST" && heartbeatMatch) {
    requireScope(principal, ["node"]);
    if (!principal.boundNodeId) {
      throw new HubError(403, "FORBIDDEN_SCOPE", "Missing bound_node_id on node key.");
    }
    const runId = decodePathSegment(heartbeatMatch[1]!);
    const body = parseHeartbeatRequest(await readJsonBody(request));
    const res = await heartbeatRun(
      env.DB,
      runId,
      principal.boundNodeId,
      body.leaseOwner,
      getLeaseTtl(env)
    );
    return Response.json({
      ok: true,
      status: res.status,
      should_abort: res.shouldAbort,
      lease_expires_at: res.leaseExpiresAt
    });
  }

  const approvalMatch = /^\/api\/v1\/runs\/([^/]+)\/approval$/.exec(pathname);
  if (request.method === "POST" && approvalMatch) {
    requireScope(principal, ["node"]);
    if (!principal.boundNodeId) {
      throw new HubError(403, "FORBIDDEN_SCOPE", "Missing bound_node_id on node key.");
    }
    const runId = decodePathSegment(approvalMatch[1]!);
    const body = parseApprovalCheckpointRequest(await readJsonBody(request));
    const updatedRow = await checkpointRunApproval(
      env.DB,
      env,
      principal,
      runId,
      getLeaseTtl(env),
      body
    );
    const runRecord = await hydrateRunRecord(env.DB, updatedRow, {
      view: "summary",
      tailBytes: 16384,
      includeDeliveries: true
    });
    await broadcastRun(env, runRecord);
    return Response.json({ ok: true, run: runRecord });
  }

  const completeMatch = /^\/api\/v1\/runs\/([^/]+)\/complete$/.exec(pathname);
  if (request.method === "POST" && completeMatch) {
    requireScope(principal, ["node"]);
    if (!principal.boundNodeId) {
      throw new HubError(403, "FORBIDDEN_SCOPE", "Missing bound_node_id on node key.");
    }
    const runId = decodePathSegment(completeMatch[1]!);
    const body = parseCompleteRequest(await readJsonBody(request));
    const completeRes = await completeRun(env.DB, env, runId, principal.boundNodeId, body);
    const [runRecord, wokenRecords, waitingDepRecords] = await Promise.all([
      hydrateRunRecord(env.DB, completeRes.run, {
        view: "summary",
        tailBytes: 16384,
        includeDeliveries: true
      }),
      hydrateRunRecords(env.DB, completeRes.wokenRuns, {
        view: "summary",
        tailBytes: 16384,
        includeDeliveries: true
      }),
      hydrateRunRecords(env.DB, completeRes.waitingDependents, {
        view: "summary",
        tailBytes: 16384,
        includeDeliveries: true
      })
    ]);
    await broadcastRun(env, runRecord);
    if (completeRes.boardHandoff) {
      await broadcastBoardMessage(
        env,
        completeRes.boardHandoff.message,
        completeRes.boardHandoff.topic,
        completeRes.boardHandoff.cursor,
        completeRes.boardHandoff.openBoardQuestionCount
      );
    }
    if (completeRes.wokenRuns.length > 0) {
      await wakeNodesCoalesced(env, completeRes.wokenRuns);
      for (const wRec of wokenRecords) {
        await broadcastRun(env, wRec);
      }
    }
    for (const depRec of waitingDepRecords) {
      await broadcastRun(env, depRec);
    }
    return Response.json({ ok: true, run: runRecord });
  }

  if (request.method === "POST" && pathname === "/api/v1/runs") {
    requireScope(principal, ["admin", "client"]);
    const waitMs = parseOptionalQueryInt(url.searchParams, "wait_ms", {
      defaultValue: 0,
      min: 0,
      max: 45000
    });
    const nowMs = Date.now();
    const body = parseCreateRunRequest(await readJsonBody(request), nowMs);
    const headerIdem = request.headers.get("Idempotency-Key") || undefined;
    const { run, record: initialRecord } = await performCreateRun(env, principal, body, headerIdem);

    if (run.status === "waiting") {
      return Response.json({ ok: true, run: initialRecord }, { status: 202 });
    }

    if (waitMs > 0) {
      let waitData: { run: RunRecord | null } = { run: null };
      try {
        const stub = getNodeHubStub(env);
        const waitPromise = stub.fetch(
          `https://node-hub/internal/wait-run?run_id=${encodeURIComponent(run.id)}&timeout_ms=${waitMs}`
        );
        const freshImmediate = await getRunById(env.DB, principal, run.id, "summary", 16384);
        if (
          freshImmediate.status === "done" ||
          freshImmediate.status === "failed" ||
          freshImmediate.status === "cancelled" ||
          freshImmediate.status === "needs_approval"
        ) {
          return Response.json({ ok: true, run: freshImmediate }, { status: 200 });
        }
        const waitResp = await waitPromise;
        if (waitResp.ok) {
          waitData = (await waitResp.json()) as { run: RunRecord | null };
        }
      } catch (err) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "do_wait_run_failed",
            run_id: run.id,
            error: err instanceof Error ? err.message : String(err)
          })
        );
      }
      const finalRun = waitData.run ?? (await getRunById(env.DB, principal, run.id, "summary", 16384));
      if (
        finalRun.status === "done" ||
        finalRun.status === "failed" ||
        finalRun.status === "cancelled" ||
        finalRun.status === "needs_approval"
      ) {
        return Response.json({ ok: true, run: finalRun }, { status: 200 });
      }
      const armed =
        body.notify.target === "webhook" ||
        body.notify.target === "grok" ||
        body.notify.target === "channel";
      return Response.json({ ok: true, run: { ...finalRun, webhook_armed: armed } }, { status: 202 });
    }

    return Response.json({ ok: true, run: initialRecord }, { status: 202 });
  }

  if (request.method === "GET" && pathname === "/api/v1/runs") {
    requireScope(principal, ["admin", "client"]);
    const filters = parseListRunsQuery(url.searchParams);
    const runs = await listRuns(env.DB, principal, filters);
    return Response.json({ ok: true, runs });
  }

  if (request.method === "POST" && pathname === "/api/v1/runs/reorder") {
    requireScope(principal, ["admin", "client"]);
    const body = parseReorderRunsRequest(await readJsonBody(request));
    const runs = await reorderQueuedRuns(env.DB, principal, body.nodeId, body.orderedRunIds);
    return Response.json({
      ok: true,
      runs: await hydrateRunRecords(env.DB, runs, { view: "list" })
    });
  }

  const runDetailMatch = /^\/api\/v1\/runs\/([^/]+)$/.exec(pathname);
  if (request.method === "GET" && runDetailMatch) {
    requireScope(principal, ["admin", "client"]);
    const runId = decodePathSegment(runDetailMatch[1]!);
    const view = url.searchParams.get("view") === "full" ? "full" : "summary";
    const tailBytes = parseOptionalQueryInt(url.searchParams, "tail_bytes", {
      defaultValue: 16384,
      min: 256,
      max: 900 * 1024
    });
    const run = await getRunById(env.DB, principal, runId, view, tailBytes);
    return Response.json({ ok: true, run });
  }

  if (request.method === "PATCH" && runDetailMatch) {
    requireScope(principal, ["admin", "client"]);
    const runId = decodePathSegment(runDetailMatch[1]!);
    const body = parsePatchRunRequest(await readJsonBody(request));
    const updated = await patchQueuedRun(env.DB, principal, runId, body);
    const runRecord = await hydrateRunRecord(env.DB, updated, {
      view: "summary",
      includeDeliveries: true
    });
    await broadcastRun(env, runRecord);
    if (updated.status === "queued") {
      await wakeNodeInDo(env, updated.node_id, "run_queued", updated.id);
    }
    return Response.json({ ok: true, run: runRecord });
  }

  const runEventsMatch = /^\/api\/v1\/runs\/([^/]+)\/events$/.exec(pathname);
  if (request.method === "GET" && runEventsMatch) {
    requireScope(principal, ["admin", "client"]);
    const runId = decodePathSegment(runEventsMatch[1]!);
    const afterSeq = parseOptionalQueryInt(url.searchParams, "after_seq", {
      defaultValue: 0,
      min: 0
    });
    const limit = parseOptionalQueryInt(url.searchParams, "limit", {
      defaultValue: 200,
      min: 1,
      max: 500
    });
    const res = await listRunEvents(env.DB, principal, runId, afterSeq, limit);
    return Response.json({ ok: true, events: res.events, next_seq: res.nextSeq });
  }

  const runResolveMatch = /^\/api\/v1\/runs\/([^/]+)\/resolve$/.exec(pathname);
  if (request.method === "POST" && runResolveMatch) {
    requireScope(principal, ["admin", "client"]);
    const runId = decodePathSegment(runResolveMatch[1]!);
    const rawBody = await readOptionalJsonBody(request, "Resolve");
    const body = parseResolveRunRequest(rawBody);
    const { record: runRecord } = await performResolveRun(env, principal, runId, body);
    return Response.json({ ok: true, run: runRecord });
  }

  const runCancelMatch = /^\/api\/v1\/runs\/([^/]+)\/cancel$/.exec(pathname);
  if (request.method === "POST" && runCancelMatch) {
    requireScope(principal, ["admin", "client"]);
    const runId = decodePathSegment(runCancelMatch[1]!);
    const rawBody = await readOptionalJsonBody(request, "Cancel");
    const body = parseCancelRunRequest(rawBody);
    const { cancelledRuns, targetRun } = await performCancelRun(env, principal, runId, body);
    return Response.json({
      ok: true,
      cancelled_runs: cancelledRuns.length > 0 ? cancelledRuns : [targetRun]
    });
  }

  const runDeliveriesMatch = /^\/api\/v1\/runs\/([^/]+)\/deliveries$/.exec(pathname);
  if (request.method === "GET" && runDeliveriesMatch) {
    requireScope(principal, ["admin"]);
    const runId = decodePathSegment(runDeliveriesMatch[1]!);
    const deliveries = await listDeliveriesForRun(env.DB, runId);
    return Response.json({ ok: true, deliveries });
  }

  const runRedeliverMatch = /^\/api\/v1\/runs\/([^/]+)\/redeliver$/.exec(pathname);
  if (request.method === "POST" && runRedeliverMatch) {
    requireScope(principal, ["admin"]);
    const runId = decodePathSegment(runRedeliverMatch[1]!);
    const body = parseRedeliverRequest(await readOptionalJsonBody(request, "RedeliverRun"));
    const res = await redeliverSourceDeliveries(env.DB, env, "run", runId, body.deliveryId);
    const [freshRun, summaryMap] = await Promise.all([
      env.DB.prepare(`SELECT * FROM runs WHERE id = ?1 LIMIT 1`).bind(runId).first<RunRow>(),
      getDeliveriesSummaryMap(env.DB, "run", [runId])
    ]);
    const run = await hydrateRunRecord(env.DB, freshRun!, {
      view: "summary",
      tailBytes: 16384,
      promptMode: "preview",
      deliveriesSummary: summaryMap.get(runId)
    });
    if (res.requeuedCount > 0) {
      for (const d of res.requeuedDeliveries) {
        ctx.waitUntil(broadcastDelivery(env, d));
      }
      ctx.waitUntil(broadcastRun(env, run));
    }
    return Response.json({
      ok: true,
      run,
      deliveries: res.deliveries,
      requeued_count: res.requeuedCount
    });
  }

  return null;
}
