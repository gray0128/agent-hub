import { requireScope } from "./auth";
import { answerBoardQuestion } from "./board";
import {
  ackNativeEvent,
  cancelRun,
  createRun,
  hydrateRunRecord,
  hydrateRunRecords,
  resolveRunApproval,
  type RunRow
} from "./db";
import { retryRun } from "./plans";
import type {
  AuthPrincipal,
  BoardMessage,
  BoardTopic,
  Env,
  NativeEventRecord,
  NodeRecord,
  NotificationDeliveryRecord,
  RunRecord,
  RunStatus
} from "./types";
import type {
  ParsedAnswerBoardQuestion,
  ParsedCreateRun,
  ParsedRetryRun,
  ResolveRunInput
} from "./validation";

// Domain actions that every entry point (REST routes and the Discord interactions endpoint) must run with the
// same side effects: node wake-ups, process-group aborts and NodeHub broadcasts. Keeping them here is what
// guarantees a Discord click and a Web click converge on identical D1 + stream state.

export function getNodeHubStub(env: Env): DurableObjectStub {
  const id = env.NODE_HUB.idFromName("global");
  return env.NODE_HUB.get(id);
}

export async function doPost(env: Env, path: string, body: unknown): Promise<void> {
  const stub = getNodeHubStub(env);
  await stub.fetch(`https://node-hub${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}

export async function broadcastRun(env: Env, run: RunRecord): Promise<void> {
  await doPost(env, "/internal/broadcast-run", { run }).catch(() => undefined);
}

export async function wakeNodesCoalesced(
  env: Env,
  runs: ReadonlyArray<{ id: string; node_id: string; status: RunStatus }>
): Promise<void> {
  const firstRunByNode = new Map<string, string>();
  for (const r of runs) {
    if (r.status === "queued" && !firstRunByNode.has(r.node_id)) {
      firstRunByNode.set(r.node_id, r.id);
    }
  }
  for (const [nodeId, runId] of firstRunByNode) {
    await doPost(env, "/internal/wake", {
      node_id: nodeId,
      reason: "run_queued",
      run_id: runId
    }).catch(() => undefined);
  }
}

export async function broadcastNode(env: Env, node: NodeRecord): Promise<void> {
  await doPost(env, "/internal/broadcast-node", { node }).catch(() => undefined);
}

export async function broadcastNativeEvent(
  env: Env,
  event: NativeEventRecord,
  openInteractionCount?: number
): Promise<void> {
  await doPost(env, "/internal/broadcast-native-event", {
    event,
    ...(openInteractionCount !== undefined ? { open_interaction_count: openInteractionCount } : {})
  }).catch(() => undefined);
}

export async function broadcastDelivery(env: Env, delivery: NotificationDeliveryRecord): Promise<void> {
  await doPost(env, "/internal/broadcast-delivery", { delivery }).catch(() => undefined);
}

export async function broadcastBoardTopic(
  env: Env,
  topic: BoardTopic,
  cursor?: number,
  openBoardQuestionCount?: number
): Promise<void> {
  await doPost(env, "/internal/broadcast-board-topic", {
    topic,
    ...(cursor !== undefined ? { cursor } : {}),
    ...(openBoardQuestionCount !== undefined
      ? { open_board_question_count: openBoardQuestionCount }
      : {})
  }).catch(() => undefined);
}

export async function broadcastBoardMessage(
  env: Env,
  message: BoardMessage,
  topic: BoardTopic | undefined,
  cursor: number,
  openBoardQuestionCount?: number
): Promise<void> {
  await doPost(env, "/internal/broadcast-board-message", {
    message,
    ...(topic ? { topic } : {}),
    cursor,
    ...(openBoardQuestionCount !== undefined
      ? { open_board_question_count: openBoardQuestionCount }
      : {})
  }).catch(() => undefined);
}

export async function broadcastBoardAnswer(
  env: Env,
  question: BoardMessage,
  answer: BoardMessage,
  topic: BoardTopic | undefined,
  cursor: number,
  openBoardQuestionCount?: number
): Promise<void> {
  await doPost(env, "/internal/broadcast-board-answer", {
    question,
    answer,
    ...(topic ? { topic } : {}),
    cursor,
    ...(openBoardQuestionCount !== undefined
      ? { open_board_question_count: openBoardQuestionCount }
      : {})
  }).catch(() => undefined);
}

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
      await doPost(env, "/internal/wake", {
        node_id: run.node_id,
        reason: "run_queued",
        run_id: run.id
      });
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
    await doPost(env, "/internal/abort", {
      targets: [{ nodeId: resolveRes.run.node_id, runId: resolveRes.run.id }],
      reason: "approval_resolved"
    }).catch(() => undefined);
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
): Promise<RunRecord[]> {
  const { cancelledRuns, abortTargets, waitingDependents, boardHandoffs } = await cancelRun(
    env.DB,
    env,
    principal,
    runId,
    body
  );
  if (abortTargets.length > 0) {
    await doPost(env, "/internal/abort", { targets: abortTargets, reason: body.reason });
  }
  const [mapped, waitingDepRecords] = await Promise.all([
    hydrateRunRecords(env.DB, cancelledRuns, { view: "summary", includeDeliveries: true }),
    hydrateRunRecords(env.DB, waitingDependents, { view: "summary", includeDeliveries: true })
  ]);
  for (const r of mapped) {
    await broadcastRun(env, r);
  }
  for (const handoff of boardHandoffs) {
    await broadcastBoardMessage(env, handoff.message, handoff.topic, handoff.cursor, handoff.openBoardQuestionCount);
  }
  for (const depRec of waitingDepRecords) {
    await broadcastRun(env, depRec);
  }
  return mapped;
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
      await doPost(env, "/internal/wake", {
        node_id: res.newRunRow.node_id,
        reason: "run_queued",
        run_id: res.newRunRow.id
      });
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
  const res = await answerBoardQuestion(env.DB, principal, messageId, body);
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
  const res = await ackNativeEvent(env.DB, eventId, scope);
  ctx.waitUntil(broadcastNativeEvent(env, res.event, res.openInteractionCount));
  return res;
}
