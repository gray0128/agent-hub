import type {
  BoardMessage,
  BoardTopic,
  Env,
  NativeEventRecord,
  NodeRecord,
  NotificationDeliveryRecord,
  RunRecord,
  RunStatus
} from "../types";

export function getNodeHubStub(env: Pick<Env, "NODE_HUB">): DurableObjectStub {
  const id = env.NODE_HUB.idFromName("global");
  return env.NODE_HUB.get(id);
}

export async function doFetch(
  env: Pick<Env, "NODE_HUB">,
  url: string,
  init?: RequestInit
): Promise<Response> {
  const stub = getNodeHubStub(env);
  return stub.fetch(url, init);
}

export async function doPost(
  env: Pick<Env, "NODE_HUB">,
  path: string,
  body: unknown
): Promise<Response> {
  return doFetch(env, `https://node-hub${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}

/**
 * Post-D1-commit DO push helper (RFC-0003 §4.2): catches transient DO / network failures and
 * non-2xx responses, logs structured diagnostics, and NEVER converts an already-committed D1
 * write into an HTTP 500.
 */
export async function bestEffortDoPost(
  env: Partial<Pick<Env, "NODE_HUB">>,
  path: string,
  body: unknown
): Promise<boolean> {
  if (!env.NODE_HUB) return false;
  try {
    const resp = await doPost({ NODE_HUB: env.NODE_HUB }, path, body);
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => undefined);
      console.error("[do-client] bestEffortDoPost non-2xx response", {
        path,
        status: resp.status
      });
      return false;
    }
    return true;
  } catch (err) {
    console.error("[do-client] bestEffortDoPost failed", {
      path,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}

export async function wakeNodeInDo(
  env: Partial<Pick<Env, "NODE_HUB">>,
  nodeId: string,
  reason: "run_queued" | "reconcile",
  runId?: string
): Promise<void> {
  await bestEffortDoPost(env, "/internal/wake", {
    node_id: nodeId,
    reason,
    ...(runId ? { run_id: runId } : {})
  });
}

export async function wakeNodesCoalesced(
  env: Partial<Pick<Env, "NODE_HUB">>,
  runs: ReadonlyArray<{ id: string; node_id: string; status: RunStatus }>
): Promise<void> {
  const firstRunByNode = new Map<string, string>();
  for (const r of runs) {
    if (r.status === "queued" && !firstRunByNode.has(r.node_id)) {
      firstRunByNode.set(r.node_id, r.id);
    }
  }
  for (const [nodeId, runId] of firstRunByNode) {
    await wakeNodeInDo(env, nodeId, "run_queued", runId);
  }
}

export async function abortRunsInDo(
  env: Partial<Pick<Env, "NODE_HUB">>,
  targets: ReadonlyArray<{ nodeId: string; runId: string }>,
  reason: string
): Promise<void> {
  if (targets.length === 0) return;
  await bestEffortDoPost(env, "/internal/abort", { targets, reason });
}

export async function revokeKeyInDo(
  env: Partial<Pick<Env, "NODE_HUB">>,
  payload: {
    key_id: string;
    bound_node_id: string | null;
    stream_only?: boolean;
    reason?: string;
  }
): Promise<void> {
  await bestEffortDoPost(env, "/internal/revoke-key", payload);
}

export async function broadcastRun(
  env: Partial<Pick<Env, "NODE_HUB">>,
  run: RunRecord
): Promise<void> {
  await bestEffortDoPost(env, "/internal/broadcast-run", { run });
}

export async function broadcastNode(
  env: Partial<Pick<Env, "NODE_HUB">>,
  node: NodeRecord
): Promise<void> {
  await bestEffortDoPost(env, "/internal/broadcast-node", { node });
}

export async function broadcastNativeEvent(
  env: Partial<Pick<Env, "NODE_HUB">>,
  event: NativeEventRecord,
  openInteractionCount?: number
): Promise<void> {
  await bestEffortDoPost(env, "/internal/broadcast-native-event", {
    event,
    ...(openInteractionCount !== undefined ? { open_interaction_count: openInteractionCount } : {})
  });
}

export async function broadcastDelivery(
  env: Partial<Pick<Env, "NODE_HUB">>,
  delivery: NotificationDeliveryRecord
): Promise<void> {
  await bestEffortDoPost(env, "/internal/broadcast-delivery", { delivery });
}

export async function broadcastBoardTopic(
  env: Partial<Pick<Env, "NODE_HUB">>,
  topic: BoardTopic,
  cursor?: number,
  openBoardQuestionCount?: number
): Promise<void> {
  await bestEffortDoPost(env, "/internal/broadcast-board-topic", {
    topic,
    ...(cursor !== undefined ? { cursor } : {}),
    ...(openBoardQuestionCount !== undefined
      ? { open_board_question_count: openBoardQuestionCount }
      : {})
  });
}

export async function broadcastBoardMessage(
  env: Partial<Pick<Env, "NODE_HUB">>,
  message: BoardMessage,
  topic: BoardTopic | undefined,
  cursor: number,
  openBoardQuestionCount?: number
): Promise<void> {
  await bestEffortDoPost(env, "/internal/broadcast-board-message", {
    message,
    ...(topic ? { topic } : {}),
    cursor,
    ...(openBoardQuestionCount !== undefined
      ? { open_board_question_count: openBoardQuestionCount }
      : {})
  });
}

export async function broadcastBoardAnswer(
  env: Partial<Pick<Env, "NODE_HUB">>,
  question: BoardMessage,
  answer: BoardMessage,
  topic: BoardTopic | undefined,
  cursor: number,
  openBoardQuestionCount?: number
): Promise<void> {
  await bestEffortDoPost(env, "/internal/broadcast-board-answer", {
    question,
    answer,
    ...(topic ? { topic } : {}),
    cursor,
    ...(openBoardQuestionCount !== undefined
      ? { open_board_question_count: openBoardQuestionCount }
      : {})
  });
}
