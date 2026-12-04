import { isDesktopViewport } from "@/hooks/useIsDesktop";
import { apiClient, ApiClientError } from "@/lib/api-client";
import {
  getAvailableAgents,
  resolveBoardTopicDispatchTarget,
  resolveInitialComposerModelAndEffort
} from "@/lib/capabilities";
import { loadUnloadedRunAndSelect } from "@/lib/session-sync";
import { type BoardTopicFilter, useBoardStore } from "@/stores/board-store";
import { useFleetStore } from "@/stores/fleet-store";
import {
  getDeliverySourceKey,
  getNativeSessionKey,
  useNativeActivityStore
} from "@/stores/native-activity-store";
import { useTaskStore } from "@/stores/task-store";
import {
  hasAuthenticatedSession,
  type LeftRailTab,
  MAX_LABEL_FILTERS,
  parseLabelFilterKv,
  useWorkbenchStore
} from "@/stores/workbench-store";
import type {
  AgentName,
  AnswerBoardQuestionPayload,
  AuthPrincipal,
  BoardTopic,
  BoardTopicStatus,
  CreateBoardMessagePayload,
  CreateBoardTopicPayload,
  CreateRunPayload,
  DeliverySourceKind,
  NativeEventView,
  NodeRecord,
  RunRecord,
  ThreadRecord
} from "@/types";

export function syncDefaultSelection(): void {
  const fleet = useFleetStore.getState();
  const task = useTaskStore.getState();
  const wb = useWorkbenchStore.getState();
  const curNodes = fleet.nodes;
  const curThreads = task.threads;
  const curRuns = task.runs;
  const curComposer = wb.composer;

  if (!fleet.selectedNodeId && curNodes.length > 0) {
    fleet.selectNode(curNodes[0].id);
  }

  if (!curComposer.nodeId && curNodes.length > 0) {
    const online = curNodes.find((n) => n.status === "online") ?? curNodes[0];
    const onlineAgents = getAvailableAgents(online);
    wb.patchComposer({
      nodeId: online.id,
      workdir: online.workspaces?.[0]?.path ?? "",
      ...(curComposer.agent ? {} : { agent: onlineAgents[0] ?? "" })
    });
  }

  if (!task.selectedThreadId && curThreads.length > 0) {
    const first = curThreads[0];
    task.selectThread(first.id);
    wb.patchComposer({
      mode: "reply",
      nodeId: first.node_id,
      workdir: first.workdir,
      agent: first.agent,
      model: "",
      effort: ""
    });
    const firstRun = curRuns.find((r) => r.thread_id === first.id);
    if (firstRun) task.selectRun(firstRun.id);
  } else if (!task.selectedRunId && curRuns.length > 0) {
    task.selectRun(curRuns[0].id);
  }
}

export async function hydrateBoardSafe(
  principal: Pick<AuthPrincipal, "scope" | "allowed_board_prefixes">,
  tokenOverride?: string
): Promise<void> {
  const token = tokenOverride ?? useWorkbenchStore.getState().token;
  const board = useBoardStore.getState();
  if (principal.scope === "node") {
    board.reset();
    board.setBoardPermissionDenied(true);
    return;
  }
  if (
    principal.scope === "client" &&
    Array.isArray(principal.allowed_board_prefixes) &&
    principal.allowed_board_prefixes.length === 0
  ) {
    board.reset();
    board.setBoardPermissionDenied(true);
    return;
  }
  try {
    const [chRes, topicsRes] = await Promise.all([
      apiClient.fetchBoardChannels(token),
      apiClient.fetchBoardTopics(token, { limit: 200 })
    ]);
    useBoardStore.getState().hydrateBoard({
      channels: chRes.channels,
      topics: topicsRes.topics
    });
  } catch (err) {
    if (err instanceof ApiClientError && err.status === 403) {
      const currentBoard = useBoardStore.getState();
      currentBoard.reset();
      currentBoard.setBoardPermissionDenied(true);
    }
  }
}

let boardHydrationInFlight: Promise<void> | null = null;

export async function ensureBoardHydrated(): Promise<void> {
  const board = useBoardStore.getState();
  if (board.boardHydrated || board.boardPermissionDenied) {
    return;
  }
  const wb = useWorkbenchStore.getState();
  if (!hasAuthenticatedSession(wb.authStatus)) {
    return;
  }
  if (boardHydrationInFlight) {
    return boardHydrationInFlight;
  }
  const principal: Pick<AuthPrincipal, "scope" | "allowed_board_prefixes"> = {
    scope: wb.authScope ?? "client",
    allowed_board_prefixes: wb.allowedBoardPrefixes
  };
  boardHydrationInFlight = (async () => {
    try {
      await hydrateBoardSafe(principal, wb.token);
      const latestBoard = useBoardStore.getState();
      if (!latestBoard.boardPermissionDenied && !latestBoard.boardHydrated) {
        latestBoard.setBoardHydrated(true);
      }
    } finally {
      boardHydrationInFlight = null;
    }
  })();
  return boardHydrationInFlight;
}

export function openAndEnsureRunLoaded(runId: string, threadIdHint?: string | null): void {
  const token = useWorkbenchStore.getState().token;
  void loadUnloadedRunAndSelect({
    runId,
    threadIdHint,
    isAuthenticated: () => hasAuthenticatedSession(useWorkbenchStore.getState().authStatus),
    getState: () => useTaskStore.getState(),
    fetchRunDetail: (id) => apiClient.fetchRunDetail(token, id, "summary"),
    fetchRunEvents: (id) => apiClient.fetchRunEvents(token, id, 0, 200),
    fetchThreads: () => apiClient.fetchThreads(token),
    fetchThreadRuns: (tid) => apiClient.fetchRuns(token, { thread_id: tid, limit: 50 }),
    onError: (msg) => useWorkbenchStore.getState().setErrorBanner(msg)
  });
}

export function selectThreadById(threadId: string): void {
  const task = useTaskStore.getState();
  const thread = task.threads.find((t) => t.id === threadId);
  if (!thread) return;
  const wb = useWorkbenchStore.getState();
  task.selectThread(thread.id);
  useFleetStore.getState().selectNode(thread.node_id);
  wb.setCenterMode("controlled");
  wb.setComposerNotice(null);
  const sameBinding =
    thread.node_id === wb.composer.nodeId && thread.agent === wb.composer.agent;
  wb.patchComposer({
    mode: "reply",
    nodeId: thread.node_id,
    workdir: thread.workdir,
    agent: thread.agent,
    ...(sameBinding ? {} : { model: "", effort: "" })
  });
  const latest = task.runs.find((r) => r.thread_id === thread.id);
  if (latest) task.selectRun(latest.id);
  wb.setMobileLeftOpen(false);
}

export function pickWorkspace(nodeId: string, workdir: string): void {
  const wb = useWorkbenchStore.getState();
  useFleetStore.getState().selectNode(nodeId);
  wb.setCenterMode("controlled");
  wb.setComposerNotice(null);
  const sameNode = nodeId === wb.composer.nodeId;
  wb.patchComposer({
    mode: "new",
    nodeId,
    workdir,
    ...(sameNode ? {} : { model: "", effort: "" })
  });
  wb.setMobileLeftOpen(false);
  wb.setMobileRightOpen(false);
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    window.requestAnimationFrame(() => {
      document.getElementById("prompt-input")?.focus();
    });
  }
}

export function startNewThread(): void {
  const fleet = useFleetStore.getState();
  const wb = useWorkbenchStore.getState();
  useTaskStore.getState().selectThread(null);
  wb.setLeftTab("threads");
  wb.setCenterMode("controlled");
  wb.setComposerNotice(null);
  const targetNode =
    fleet.nodes.find((n) => n.id === (wb.composer.nodeId || fleet.selectedNodeId)) ?? fleet.nodes[0];
  const sameNode = Boolean(targetNode && targetNode.id === wb.composer.nodeId);
  const available = getAvailableAgents(targetNode);
  const nextAgent = available.includes(wb.composer.agent)
    ? wb.composer.agent
    : (available[0] ?? "");
  wb.patchComposer({
    mode: "new",
    nodeId: targetNode?.id ?? "",
    workdir: wb.composer.workdir || targetNode?.workspaces?.[0]?.path || "",
    ...(sameNode ? {} : { agent: nextAgent, model: "", effort: "" })
  });
  wb.setMobileLeftOpen(false);
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    window.requestAnimationFrame(() => {
      document.getElementById("prompt-input")?.focus();
    });
  }
}

export function switchLeftRailTab(nextTab: LeftRailTab): void {
  const wb = useWorkbenchStore.getState();
  wb.setLeftTab(nextTab);
  if (nextTab === "native" && wb.authScope === "admin") {
    wb.setCenterMode("native");
  } else if (nextTab === "threads") {
    wb.setCenterMode("controlled");
  }
}

export function selectNativeSessionByKey(sessionKey: string): void {
  const native = useNativeActivityStore.getState();
  const wb = useWorkbenchStore.getState();
  native.selectSession(sessionKey);
  const match = native.events.find((ev) => getNativeSessionKey(ev) === sessionKey);
  if (match) {
    native.selectEvent(match.id);
    useFleetStore.getState().selectNode(match.node_id);
  }
  wb.setLeftTab("native");
  wb.setCenterMode("native");
  wb.setMobileLeftOpen(false);
}

export function selectNativeEventById(eventId: string): void {
  const native = useNativeActivityStore.getState();
  const wb = useWorkbenchStore.getState();
  native.selectEvent(eventId);
  const match = native.events.find((ev) => ev.id === eventId);
  if (match) {
    native.selectSession(getNativeSessionKey(match));
    useFleetStore.getState().selectNode(match.node_id);
  }
  wb.setLeftTab("native");
  wb.setCenterMode("native");
  wb.setMobileLeftOpen(false);
}

export async function ackNativeEvent(eventId: string, scope: "single" | "session"): Promise<void> {
  const wb = useWorkbenchStore.getState();
  if (!hasAuthenticatedSession(wb.authStatus) || wb.authScope !== "admin") return;
  wb.setAcknowledging(eventId, true);
  try {
    const res = await apiClient.ackNativeEvent(wb.token, eventId, scope);
    useNativeActivityStore.getState().applySessionAck(res.event, scope, res.open_interaction_count);
  } catch (err) {
    useWorkbenchStore
      .getState()
      .setErrorBanner(err instanceof ApiClientError ? err.message : "确认原生活动失败");
  } finally {
    useWorkbenchStore.getState().setAcknowledging(eventId, false);
  }
}

export function openNativeDeliveries(eventId: string): void {
  useNativeActivityStore.getState().selectEvent(eventId);
  const wb = useWorkbenchStore.getState();
  wb.setCenterMode("native");
  wb.setActiveTab("deliveries");
  wb.setNativeInspectorPinned(true);
  if (!isDesktopViewport()) {
    wb.setMobileRightOpen(true);
  }
}

export function selectRunFromInspector(runId: string): void {
  openAndEnsureRunLoaded(runId);
  const wb = useWorkbenchStore.getState();
  wb.setCenterMode("controlled");
  if (!isDesktopViewport()) {
    wb.setMobileRightOpen(false);
  }
}

export function openRunEvents(runId: string): void {
  const task = useTaskStore.getState();
  const targetRun = task.runs.find((r) => r.id === runId);
  if (targetRun) {
    task.selectThread(targetRun.thread_id);
  }
  task.selectRun(runId);
  const wb = useWorkbenchStore.getState();
  wb.setActiveTab("events");
  if (!isDesktopViewport()) {
    wb.setMobileRightOpen(true);
  }
}

export function openRunDeliveries(runId: string): void {
  const wb = useWorkbenchStore.getState();
  if (wb.authScope !== "admin") return;
  const task = useTaskStore.getState();
  const targetRun = task.runs.find((r) => r.id === runId);
  if (targetRun) {
    task.selectThread(targetRun.thread_id);
  }
  task.selectRun(runId);
  wb.setActiveTab("deliveries");
  if (!isDesktopViewport()) {
    wb.setMobileRightOpen(true);
  }
}

export function openLineageInspector(): void {
  const wb = useWorkbenchStore.getState();
  wb.setActiveTab("lineage");
  if (!isDesktopViewport()) {
    wb.setMobileRightOpen(true);
  }
}

export async function redeliverChannel(
  sourceKind: DeliverySourceKind,
  sourceId: string,
  deliveryId?: string
): Promise<void> {
  const wb = useWorkbenchStore.getState();
  if (!hasAuthenticatedSession(wb.authStatus) || wb.authScope !== "admin") return;
  const busyKey = deliveryId || sourceId;
  wb.setRedelivering(busyKey, true);
  try {
    switch (sourceKind) {
      case "native_event": {
        const res = await apiClient.redeliverNativeEvent(wb.token, sourceId, deliveryId);
        const native = useNativeActivityStore.getState();
        native.upsertNativeEvent(res.event);
        native.setDeliveries(getDeliverySourceKey("native_event", sourceId), res.deliveries);
        break;
      }
      case "run": {
        const res = await apiClient.redeliverRun(wb.token, sourceId, deliveryId);
        useTaskStore.getState().upsertRun(res.run);
        useNativeActivityStore
          .getState()
          .setDeliveries(getDeliverySourceKey("run", sourceId), res.deliveries);
        break;
      }
      case "board_message":
        break;
      default: {
        const _exhaustive: never = sourceKind;
        void _exhaustive;
        break;
      }
    }
  } catch (err) {
    useWorkbenchStore
      .getState()
      .setErrorBanner(err instanceof ApiClientError ? err.message : "重推通知失败");
  } finally {
    useWorkbenchStore.getState().setRedelivering(busyKey, false);
  }
}

export function createControlledRunFromNative(
  anchorEvent: NativeEventView,
  sessionEvents: NativeEventView[]
): void {
  const fleet = useFleetStore.getState();
  const wb = useWorkbenchStore.getState();
  const targetNode = fleet.nodes.find((n) => n.id === anchorEvent.node_id) ?? null;
  const available = getAvailableAgents(targetNode);
  const nativeAgentAvailable = available.includes(anchorEvent.agent);
  const nextAgent: AgentName = nativeAgentAvailable ? anchorEvent.agent : (available[0] ?? "");
  const { model, effort } = resolveInitialComposerModelAndEffort(targetNode, nextAgent);
  const latestWithSummary =
    [...sessionEvents].reverse().find((ev) => ev.summary.trim() || ev.title.trim()) ?? anchorEvent;
  const summaryBlock = [latestWithSummary.title, latestWithSummary.summary]
    .filter((s) => Boolean(s && s.trim()))
    .join("\n\n")
    .slice(0, 1200);
  const prefilledPrompt = [
    `请基于以下本机原生会话摘要继续处理（来源：${anchorEvent.node_id} · ${anchorEvent.agent}${anchorEvent.workdir ? ` · ${anchorEvent.workdir}` : ""}）：`,
    "",
    summaryBlock
  ]
    .join("\n")
    .trim();

  useTaskStore.getState().selectThread(null);
  fleet.selectNode(anchorEvent.node_id);
  wb.setLeftTab("threads");
  wb.setCenterMode("controlled");
  wb.patchComposer({
    mode: "new",
    nodeId: anchorEvent.node_id,
    workdir: anchorEvent.workdir || targetNode?.workspaces?.[0]?.path || "",
    agent: nextAgent,
    model,
    effort,
    prompt: prefilledPrompt
  });
  wb.setComposerNotice(
    nativeAgentAvailable
      ? null
      : nextAgent
        ? `\`${anchorEvent.agent}\` 未在目标节点启用受控执行，已自动切换为可用 Agent \`${nextAgent}\`。`
        : `\`${anchorEvent.agent}\` 未在目标节点启用受控执行，且目标节点暂无可用受控 Agent。`
  );
  wb.setMobileLeftOpen(false);
  wb.setMobileRightOpen(false);
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    window.requestAnimationFrame(() => {
      document.getElementById("prompt-input")?.focus();
    });
  }
}

export async function togglePinThread(thread: ThreadRecord): Promise<void> {
  const wb = useWorkbenchStore.getState();
  if (!hasAuthenticatedSession(wb.authStatus)) return;
  try {
    const res = await apiClient.patchThread(wb.token, thread.id, {
      pinned: !thread.pinned
    });
    useTaskStore.getState().upsertThread(res.thread);
  } catch (err) {
    useWorkbenchStore
      .getState()
      .setErrorBanner(err instanceof ApiClientError ? err.message : "置顶线程失败");
  }
}

export async function forkThread(thread: ThreadRecord): Promise<void> {
  const wb = useWorkbenchStore.getState();
  if (!hasAuthenticatedSession(wb.authStatus)) return;
  try {
    const res = await apiClient.forkThread(wb.token, thread.id, {
      node_id: thread.node_id,
      workdir: thread.workdir,
      agent: thread.agent,
      title: `${thread.title} (分支)`
    });
    const task = useTaskStore.getState();
    task.upsertThread(res.thread);
    task.upsertRun(res.run);
    task.selectThread(res.thread.id);
    task.selectRun(res.run.id);
    const curWb = useWorkbenchStore.getState();
    curWb.setCenterMode("controlled");
    curWb.patchComposer({
      mode: "reply",
      nodeId: res.thread.node_id,
      workdir: res.thread.workdir,
      agent: res.thread.agent,
      model: "",
      effort: ""
    });
    curWb.setMobileLeftOpen(false);
  } catch (err) {
    useWorkbenchStore
      .getState()
      .setErrorBanner(err instanceof ApiClientError ? err.message : "分叉线程失败");
  }
}

export async function loadFullOutput(runId: string): Promise<void> {
  const wb = useWorkbenchStore.getState();
  if (!hasAuthenticatedSession(wb.authStatus)) return;
  try {
    const res = await apiClient.fetchRunDetail(wb.token, runId, "full");
    const task = useTaskStore.getState();
    task.upsertRun(res.run);
    if (res.run.output_md !== undefined) {
      task.setFullOutput(runId, res.run.output_md);
    }
  } catch (err) {
    useWorkbenchStore
      .getState()
      .setErrorBanner(err instanceof ApiClientError ? err.message : "加载完整输出失败");
  }
}

export async function cancelRun(runId: string, cascade: boolean): Promise<void> {
  const wb = useWorkbenchStore.getState();
  if (!hasAuthenticatedSession(wb.authStatus)) return;
  try {
    const res = await apiClient.cancelRun(wb.token, runId, cascade);
    useTaskStore.getState().upsertRuns(res.cancelled_runs);
    if (wb.authScope === "client") {
      const cancelledIds = new Set(res.cancelled_runs.map((r) => r.id));
      const affectedWaiting = useTaskStore
        .getState()
        .runs.filter(
          (r) =>
            r.status === "waiting" &&
            !cancelledIds.has(r.id) &&
            r.depends_on_run_ids?.some((depId) => cancelledIds.has(depId) || depId === runId)
        );
      if (affectedWaiting.length > 0) {
        const refreshed = await Promise.allSettled(
          affectedWaiting.map((r) => apiClient.fetchRunDetail(wb.token, r.id, "summary"))
        );
        const nextRuns = refreshed
          .filter(
            (item): item is PromiseFulfilledResult<{ ok: true; run: RunRecord }> =>
              item.status === "fulfilled"
          )
          .map((item) => item.value.run);
        if (nextRuns.length > 0) {
          useTaskStore.getState().upsertRuns(nextRuns);
        }
      }
    }
  } catch (err) {
    useWorkbenchStore
      .getState()
      .setErrorBanner(err instanceof ApiClientError ? err.message : "终止运行失败");
  }
}

export async function retryRun(runId: string): Promise<void> {
  const wb = useWorkbenchStore.getState();
  if (!hasAuthenticatedSession(wb.authStatus)) return;
  wb.setRetryingRun(runId, true);
  wb.setErrorBanner(null);
  try {
    const res = await apiClient.retryRun(wb.token, runId);
    const task = useTaskStore.getState();
    task.upsertRun(res.run);
    task.selectThread(res.run.thread_id);
    task.selectRun(res.run.id);
    useWorkbenchStore.getState().setCenterMode("controlled");
    if (!useTaskStore.getState().threads.some((t) => t.id === res.run.thread_id)) {
      void apiClient
        .fetchThreads(wb.token)
        .then((tRes) => useTaskStore.getState().setThreads(tRes.threads))
        .catch(() => {});
    }
    if (res.rebound_run_ids.length > 0) {
      const refreshed = await Promise.allSettled(
        res.rebound_run_ids.map((id) => apiClient.fetchRunDetail(wb.token, id, "summary"))
      );
      const nextRuns = refreshed
        .filter(
          (item): item is PromiseFulfilledResult<{ ok: true; run: RunRecord }> =>
            item.status === "fulfilled"
        )
        .map((item) => item.value.run);
      if (nextRuns.length > 0) {
        useTaskStore.getState().upsertRuns(nextRuns);
      }
    }
  } catch (err) {
    useWorkbenchStore
      .getState()
      .setErrorBanner(err instanceof ApiClientError ? err.message : "重试任务失败");
  } finally {
    useWorkbenchStore.getState().setRetryingRun(runId, false);
  }
}

export async function resolveRun(runId: string): Promise<void> {
  const wb = useWorkbenchStore.getState();
  if (!hasAuthenticatedSession(wb.authStatus)) return;
  try {
    const res = await apiClient.resolveRun(wb.token, runId, "Resolved from web console");
    useTaskStore.getState().upsertRun(res.run);
  } catch (err) {
    useWorkbenchStore
      .getState()
      .setErrorBanner(err instanceof ApiClientError ? err.message : "放行确认失败");
  }
}

export async function toggleNodeDrain(node: NodeRecord): Promise<void> {
  const wb = useWorkbenchStore.getState();
  if (!hasAuthenticatedSession(wb.authStatus)) return;
  try {
    const nextStatus = node.status === "draining" ? "online" : "draining";
    const res = await apiClient.patchNode(wb.token, node.id, { status: nextStatus });
    useFleetStore.getState().upsertNode(res.node);
  } catch (err) {
    useWorkbenchStore
      .getState()
      .setErrorBanner(err instanceof ApiClientError ? err.message : "更新节点状态失败");
  }
}

export async function updateNodeConcurrency(
  nodeId: string,
  maxConcurrency: number
): Promise<void> {
  const wb = useWorkbenchStore.getState();
  if (!hasAuthenticatedSession(wb.authStatus)) return;
  try {
    const res = await apiClient.patchNode(wb.token, nodeId, {
      max_concurrency: maxConcurrency
    });
    useFleetStore.getState().upsertNode(res.node);
  } catch (err) {
    useWorkbenchStore
      .getState()
      .setErrorBanner(err instanceof ApiClientError ? err.message : "更新并发上限失败");
  }
}

export async function createBoardTopic(
  payload: CreateBoardTopicPayload
): Promise<BoardTopic | null> {
  const wb = useWorkbenchStore.getState();
  if (!hasAuthenticatedSession(wb.authStatus)) return null;
  try {
    const res = await apiClient.createBoardTopic(wb.token, payload);
    const board = useBoardStore.getState();
    board.upsertTopic(res.topic);
    board.selectChannel(res.topic.channel);
    board.selectTopic(res.topic.id);
    return res.topic;
  } catch (err) {
    useWorkbenchStore
      .getState()
      .setErrorBanner(err instanceof ApiClientError ? err.message : "创建协同主题失败");
    return null;
  }
}

export async function updateBoardTopicStatus(
  topicId: string,
  status: BoardTopicStatus
): Promise<void> {
  const wb = useWorkbenchStore.getState();
  if (!hasAuthenticatedSession(wb.authStatus)) return;
  wb.setUpdatingBoardTopic(true);
  try {
    const res = await apiClient.patchBoardTopic(wb.token, topicId, { status });
    useBoardStore.getState().upsertTopic(res.topic);
  } catch (err) {
    useWorkbenchStore
      .getState()
      .setErrorBanner(err instanceof ApiClientError ? err.message : "更新主题状态失败");
  } finally {
    useWorkbenchStore.getState().setUpdatingBoardTopic(false);
  }
}

export async function toggleBoardTopicPin(topic: BoardTopic): Promise<void> {
  const wb = useWorkbenchStore.getState();
  if (!hasAuthenticatedSession(wb.authStatus)) return;
  wb.setUpdatingBoardTopic(true);
  try {
    const res = await apiClient.patchBoardTopic(wb.token, topic.id, { pinned: !topic.pinned });
    useBoardStore.getState().upsertTopic(res.topic);
  } catch (err) {
    useWorkbenchStore
      .getState()
      .setErrorBanner(err instanceof ApiClientError ? err.message : "切换置顶失败");
  } finally {
    useWorkbenchStore.getState().setUpdatingBoardTopic(false);
  }
}

export async function postBoardMessage(
  topicId: string,
  payload: CreateBoardMessagePayload
): Promise<boolean> {
  const wb = useWorkbenchStore.getState();
  if (!hasAuthenticatedSession(wb.authStatus)) return false;
  wb.setSubmittingBoardMessage(true);
  try {
    const res = await apiClient.postBoardMessage(wb.token, topicId, payload);
    const board = useBoardStore.getState();
    board.upsertTopic(res.topic);
    board.appendMessage(res.topic.id, res.message, res.cursor, { topicUpdated: true });
    return true;
  } catch (err) {
    useWorkbenchStore
      .getState()
      .setErrorBanner(err instanceof ApiClientError ? err.message : "发布协同板消息失败");
    return false;
  } finally {
    useWorkbenchStore.getState().setSubmittingBoardMessage(false);
  }
}

export async function answerBoardQuestion(
  messageId: string,
  payload: AnswerBoardQuestionPayload
): Promise<boolean> {
  const wb = useWorkbenchStore.getState();
  if (!hasAuthenticatedSession(wb.authStatus) || wb.authScope !== "admin") return false;
  wb.setAnsweringQuestion(messageId, true);
  try {
    const res = await apiClient.answerBoardQuestion(wb.token, messageId, payload);
    useBoardStore.getState().applyQuestionAnswered({
      question: res.question,
      answer: res.answer,
      topic: res.topic,
      cursor: res.cursor
    });
    return true;
  } catch (err) {
    useWorkbenchStore
      .getState()
      .setErrorBanner(err instanceof ApiClientError ? err.message : "提交答复失败");
    return false;
  } finally {
    useWorkbenchStore.getState().setAnsweringQuestion(messageId, false);
  }
}

export function selectBoardView(channel: string | null, filter: BoardTopicFilter): void {
  const board = useBoardStore.getState();
  const wb = useWorkbenchStore.getState();
  board.selectChannel(channel);
  board.setTopicFilter(filter);
  if (
    filter === "recent" &&
    hasAuthenticatedSession(wb.authStatus) &&
    !board.boardPermissionDenied
  ) {
    void apiClient
      .fetchBoardTopics(wb.token, { sort: "recent", limit: 200 })
      .then((res) => useBoardStore.getState().upsertTopics(res.topics))
      .catch(() => {});
  }
}

export function openBoardTopicFromInbox(topicId: string): void {
  useBoardStore.getState().selectTopic(topicId);
  const wb = useWorkbenchStore.getState();
  wb.setPendingDrawerOpen(false);
  wb.setWorkspaceMode("board");
  void ensureBoardHydrated();
  if (!isDesktopViewport()) {
    wb.setBoardMobileShowDetail(true);
  }
}

export function openRunFromInbox(run: RunRecord): void {
  const task = useTaskStore.getState();
  task.selectThread(run.thread_id);
  task.selectRun(run.id);
  const wb = useWorkbenchStore.getState();
  wb.setPendingDrawerOpen(false);
  wb.setLeftTab("threads");
  wb.setCenterMode("controlled");
  wb.setWorkspaceMode("runs");
}

export function openNativeFromInbox(event: NativeEventView): void {
  const wb = useWorkbenchStore.getState();
  if (wb.authScope !== "admin") return;
  const native = useNativeActivityStore.getState();
  native.selectSession(getNativeSessionKey(event));
  native.selectEvent(event.id);
  wb.setPendingDrawerOpen(false);
  wb.setLeftTab("native");
  wb.setCenterMode("native");
  wb.setWorkspaceMode("runs");
}

export function jumpToRunFromBoard(runId: string, threadId?: string | null): void {
  const wb = useWorkbenchStore.getState();
  wb.setPendingDrawerOpen(false);
  wb.setWorkspaceMode("runs");
  wb.setLeftTab("threads");
  wb.setCenterMode("controlled");
  wb.setBoardMobileLeftOpen(false);
  wb.setBoardMobileRightOpen(false);
  wb.setMobileLeftOpen(false);
  wb.setMobileRightOpen(false);
  openAndEnsureRunLoaded(runId, threadId);
}

export function jumpToBoardTopic(topicId: string): void {
  const board = useBoardStore.getState();
  const wb = useWorkbenchStore.getState();
  const target = board.topics.find((t) => t.id === topicId);
  if (target) {
    if (board.selectedChannel && board.selectedChannel !== target.channel) {
      board.selectChannel(target.channel);
    }
    if (board.topicFilter === "open_questions" && (target.open_question_count ?? 0) <= 0) {
      board.setTopicFilter("active");
    }
  } else {
    if (board.selectedChannel) {
      board.selectChannel(null);
    }
    if (board.topicFilter === "open_questions") {
      board.setTopicFilter("active");
    }
    if (hasAuthenticatedSession(wb.authStatus) && !board.boardPermissionDenied) {
      void apiClient
        .fetchBoardTopicMessages(wb.token, topicId, { limit: 100 })
        .then((res) => {
          const curBoard = useBoardStore.getState();
          curBoard.upsertTopic(res.topic);
          curBoard.setTopicMessages(res.topic.id, res.messages, res.cursor);
        })
        .catch(() => {});
    }
  }
  if (board.searchQuery.trim()) {
    board.setSearchQuery("");
  }
  board.selectTopic(topicId);
  wb.setPendingDrawerOpen(false);
  wb.setWorkspaceMode("board");
  void ensureBoardHydrated();
  if (!isDesktopViewport()) {
    wb.setBoardMobileShowDetail(true);
  }
  wb.setMobileLeftOpen(false);
  wb.setMobileRightOpen(false);
}

export async function quickDispatchFromBoardTopic(
  payload: CreateRunPayload
): Promise<RunRecord | null> {
  const wb = useWorkbenchStore.getState();
  if (!hasAuthenticatedSession(wb.authStatus)) {
    wb.setOnboardingOpen(true);
    return null;
  }
  wb.setBoardDispatchingRun(true);
  wb.setErrorBanner(null);
  try {
    const res = await apiClient.createRun(wb.token, payload);
    if (res.run) {
      const task = useTaskStore.getState();
      task.upsertRun(res.run);
      if (!task.threads.some((t) => t.id === res.run.thread_id)) {
        const threadsRes = await apiClient.fetchThreads(wb.token);
        useTaskStore.getState().setThreads(threadsRes.threads);
      }
      return res.run;
    }
    return null;
  } catch (err) {
    useWorkbenchStore
      .getState()
      .setErrorBanner(err instanceof ApiClientError ? err.message : "派发受控任务失败");
    return null;
  } finally {
    useWorkbenchStore.getState().setBoardDispatchingRun(false);
  }
}

export function prefillRunComposerFromTopic(topic: BoardTopic): void {
  const fleet = useFleetStore.getState();
  const wb = useWorkbenchStore.getState();
  const resolved = resolveBoardTopicDispatchTarget(
    fleet.nodes,
    topic,
    wb.composer.nodeId || fleet.selectedNodeId
  );
  const targetNode = resolved.node;
  const sameNodeCurrentWorkdir =
    !resolved.matchedWorkspace &&
    targetNode &&
    wb.composer.nodeId === targetNode.id &&
    wb.composer.workdir &&
    targetNode.workspaces.some((ws) => ws.path === wb.composer.workdir)
      ? wb.composer.workdir
      : "";
  useTaskStore.getState().selectThread(null);
  wb.setPendingDrawerOpen(false);
  wb.setWorkspaceMode("runs");
  wb.setLeftTab("threads");
  wb.setCenterMode("controlled");
  wb.setBoardMobileLeftOpen(false);
  wb.setBoardMobileRightOpen(false);
  wb.setMobileLeftOpen(false);
  wb.setMobileRightOpen(false);
  const sameNode = Boolean(targetNode && targetNode.id === wb.composer.nodeId);
  const available = getAvailableAgents(targetNode);
  const nextAgent = available.includes(wb.composer.agent)
    ? wb.composer.agent
    : (available[0] ?? "");
  wb.patchComposer({
    mode: "new",
    nodeId: targetNode?.id ?? wb.composer.nodeId,
    workdir: sameNodeCurrentWorkdir || resolved.workdir,
    boardTopicId: topic.id,
    ...(sameNode ? {} : { agent: nextAgent, model: "", effort: "" })
  });
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    window.requestAnimationFrame(() => {
      document.getElementById("prompt-input")?.focus();
    });
  }
}

export async function submitComposerPrompt(): Promise<void> {
  const wb = useWorkbenchStore.getState();
  if (!hasAuthenticatedSession(wb.authStatus)) {
    wb.setOnboardingOpen(true);
    return;
  }
  const promptText = wb.composer.prompt.trim();
  if (!promptText) return;
  const task = useTaskStore.getState();
  const selectedThread = task.threads.find((t) => t.id === task.selectedThreadId) ?? null;
  const useThread = wb.composer.mode === "reply" && selectedThread;
  if (!useThread && !wb.composer.agent) {
    wb.setErrorBanner("目标节点暂无可用 Agent，无法创建任务");
    return;
  }

  wb.setSubmittingRun(true);
  wb.setErrorBanner(null);
  try {
    const res = await apiClient.createRun(wb.token, {
      ...(useThread
        ? { thread_id: useThread.id }
        : { node_id: wb.composer.nodeId || undefined, workdir: wb.composer.workdir || undefined }),
      agent: wb.composer.agent,
      model: wb.composer.model.trim() || undefined,
      effort: wb.composer.effort || undefined,
      sandbox: wb.composer.sandbox,
      board_topic_id: wb.composer.boardTopicId || undefined,
      notify:
        wb.composer.notifyTarget === "channel" && wb.composer.notifyChannelId
          ? { target: "channel", channel_id: wb.composer.notifyChannelId }
          : { target: wb.composer.notifyTarget },
      prompt: promptText
    });

    if (res.run) {
      const curTask = useTaskStore.getState();
      curTask.upsertRun(res.run);
      curTask.selectThread(res.run.thread_id);
      curTask.selectRun(res.run.id);
      const threadsRes = await apiClient.fetchThreads(wb.token);
      useTaskStore.getState().setThreads(threadsRes.threads);
    }
    useWorkbenchStore.getState().patchComposer({ mode: "reply", prompt: "", boardTopicId: null });
  } catch (err) {
    useWorkbenchStore
      .getState()
      .setErrorBanner(err instanceof ApiClientError ? err.message : "创建运行失败");
  } finally {
    useWorkbenchStore.getState().setSubmittingRun(false);
  }
}

export function addWorkbenchLabelFilter(rawKv: string): boolean {
  const wb = useWorkbenchStore.getState();
  const parsed = parseLabelFilterKv(rawKv);
  if (!parsed.ok) {
    wb.setLabelFilterError(parsed.error);
    return false;
  }
  if (wb.labelFilters.includes(parsed.kv)) {
    wb.setLabelFilterError(null);
    return true;
  }
  if (wb.labelFilters.length >= MAX_LABEL_FILTERS) {
    wb.setLabelFilterError(`最多同时筛选 ${MAX_LABEL_FILTERS} 个标签`);
    return false;
  }
  wb.setLabelFilterError(null);
  wb.addLabelFilter(parsed.kv);
  return true;
}

export function removeWorkbenchLabelFilter(kv: string): void {
  const wb = useWorkbenchStore.getState();
  wb.setLabelFilterError(null);
  wb.removeLabelFilter(kv);
}

export function clearWorkbenchLabelFilters(): void {
  const wb = useWorkbenchStore.getState();
  wb.setLabelFilterError(null);
  wb.clearLabelFilters();
}

export function toggleWorkbenchLabelFilter(kv: string): void {
  const wb = useWorkbenchStore.getState();
  if (wb.labelFilters.includes(kv)) {
    removeWorkbenchLabelFilter(kv);
  } else {
    addWorkbenchLabelFilter(kv);
  }
  if (useWorkbenchStore.getState().leftTab !== "threads") {
    useWorkbenchStore.getState().setLeftTab("threads");
  }
}
