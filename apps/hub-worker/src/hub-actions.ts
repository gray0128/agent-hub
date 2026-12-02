import { requireScope } from "./auth";
import { answerBoardQuestion } from "./domains/board/repo";
import type { ParsedAnswerBoardQuestion } from "./domains/board/schema";
import { ackNativeEvent } from "./domains/native-activity/repo";
import { retryRun } from "./domains/plans/repo";
import type { ParsedRetryRun } from "./domains/plans/schema";
import {
  cancelRun,
  createRun,
  hydrateRunRecord,
  hydrateRunRecords,
  resolveRunApproval
} from "./domains/runs/repo";
import type { ParsedCreateRun, ResolveRunInput } from "./domains/runs/schema";
import type { RunRow } from "./shared/db-helpers";
import {
  abortRunsInDo,
  broadcastBoardAnswer,
  broadcastBoardMessage,
  broadcastBoardTopic,
  broadcastDelivery,
  broadcastNativeEvent,
  broadcastNode,
  broadcastRun,
  doPost,
  getNodeHubStub,
  wakeNodeInDo,
  wakeNodesCoalesced
} from "./shared/do-client";
import type { AuthPrincipal, Env, RunRecord } from "./types";

export {
  broadcastBoardAnswer,
  broadcastBoardMessage,
  broadcastBoardTopic,
  broadcastDelivery,
  broadcastNativeEvent,
  broadcastNode,
  broadcastRun,
  doPost,
  getNodeHubStub,
  wakeNodesCoalesced
};

// Domain actions shared by REST routes and the Discord interactions endpoint.
// All post-D1-commit DO calls use bestEffortDoPost so transient DO failures never convert
// committed D1 writes into HTTP 500.

export async function performCreateRun(
  env: Env,
  principal: AuthPrincipal,
  body: ParsedCreateRun,
  headerIdempotencyKey?: string
): Promise<{ run: RunRow; record: RunRecord; deduplicated: boolean }> {
  const { run, deduplicated } = await createRun(env.DB, env, principal, body, headerIdempotencyKey);
  const record = await hydrateRunRecord(env.DB, run, {
    view: "summary",
    tailBytes: 16384,
    includeDeliveries: true
  });
  if (!deduplicated) {
    if (run.status !== "waiting") {
      await wakeNodeInDo(env, run.node_id, "run_queued", run.id);
    }
    await broadcastRun(env, record);
  }
  return { run, record, deduplicated };
}

export async function performResolveRun(
  env: Env,
  principal: AuthPrincipal,
  runId: string,
  body: ResolveRunInput
): Promise<{ record: RunRecord; alreadyTerminal: boolean }> {
  const resolveRes = await resolveRunApproval(env.DB, env, principal, runId, body);
  if (!resolveRes.alreadyTerminal) {
    await abortRunsInDo(
      env,
      [{ nodeId: resolveRes.run.node_id, runId: resolveRes.run.id }],
      "approval_resolved"
    );
  }
  const [record, wokenRecords, waitingDepRecords] = await Promise.all([
    hydrateRunRecord(env.DB, resolveRes.run, {
      view: "summary",
      tailBytes: 16384,
      includeDeliveries: true
    }),
    hydrateRunRecords(env.DB, resolveRes.wokenRuns, {
      view: "summary",
      tailBytes: 16384,
      includeDeliveries: true
    }),
    hydrateRunRecords(env.DB, resolveRes.waitingDependents, {
      view: "summary",
      tailBytes: 16384,
      includeDeliveries: true
    })
  ]);
  await broadcastRun(env, record);
  if (resolveRes.boardHandoff) {
    await broadcastBoardMessage(
      env,
      resolveRes.boardHandoff.message,
      resolveRes.boardHandoff.topic,
      resolveRes.boardHandoff.cursor,
      resolveRes.boardHandoff.openBoardQuestionCount
    );
  }
  if (resolveRes.wokenRuns.length > 0) {
    await wakeNodesCoalesced(env, resolveRes.wokenRuns);
    for (const wRec of wokenRecords) {
      await broadcastRun(env, wRec);
    }
  }
  for (const depRec of waitingDepRecords) {
    await broadcastRun(env, depRec);
  }
  return { record, alreadyTerminal: resolveRes.alreadyTerminal };
}

export async function performCancelRun(
  env: Env,
  principal: AuthPrincipal,
  runId: string,
  body: { cascade: boolean; reason: string }
): Promise<{ cancelledRuns: RunRecord[]; targetRun: RunRecord }> {
  const { cancelledRuns, targetRun, abortTargets, waitingDependents, boardHandoffs } = await cancelRun(
    env.DB,
    env,
    principal,
    runId,
    body
  );
  if (abortTargets.length > 0) {
    await abortRunsInDo(env, abortTargets, body.reason);
  }
  const [mapped, waitingDepRecords] = await Promise.all([
    hydrateRunRecords(env.DB, cancelledRuns, { view: "summary", includeDeliveries: true }),
    hydrateRunRecords(env.DB, waitingDependents, { view: "summary", includeDeliveries: true })
  ]);
  const targetRecord =
    mapped.find((r) => r.id === targetRun.id) ??
    (await hydrateRunRecord(env.DB, targetRun, { view: "summary", includeDeliveries: true }));
  for (const r of mapped) {
    await broadcastRun(env, r);
  }
  for (const handoff of boardHandoffs) {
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
  return { cancelledRuns: mapped, targetRun: targetRecord };
}

export async function performRetryRun(
  env: Env,
  principal: AuthPrincipal,
  runId: string,
  body: ParsedRetryRun,
  headerIdempotencyKey?: string
): Promise<Awaited<ReturnType<typeof retryRun>>> {
  const res = await retryRun(env.DB, env, principal, runId, body, headerIdempotencyKey);
  if (!res.deduplicated) {
    if (res.newRunRow.status === "queued") {
      await wakeNodeInDo(env, res.newRunRow.node_id, "run_queued", res.newRunRow.id);
    }
    await broadcastRun(env, res.run);
    for (const depRec of res.reboundRuns) {
      await broadcastRun(env, depRec);
    }
  }
  return res;
}

export async function performAnswerBoardQuestion(
  env: Env,
  ctx: ExecutionContext,
  principal: AuthPrincipal,
  messageId: string,
  body: ParsedAnswerBoardQuestion
): Promise<Awaited<ReturnType<typeof answerBoardQuestion>>> {
  const res = await answerBoardQuestion(env.DB, principal, messageId, body, env);
  ctx.waitUntil(
    broadcastBoardAnswer(env, res.question, res.answer, res.topic, res.cursor, res.openBoardQuestionCount)
  );
  return res;
}

export async function performAckNativeEvent(
  env: Env,
  ctx: ExecutionContext,
  principal: AuthPrincipal,
  eventId: string,
  scope: "single" | "session"
): Promise<Awaited<ReturnType<typeof ackNativeEvent>>> {
  requireScope(principal, ["admin"]);
  const res = await ackNativeEvent(env.DB, eventId, scope, env);
  ctx.waitUntil(broadcastNativeEvent(env, res.event, res.openInteractionCount));
  return res;
}
