import { memo, useEffect, useRef } from "react";
import {
  apiClient,
  ApiClientError,
  isAccessSessionExpiredError,
  setApiAuthErrorHandler
} from "@/lib/api-client";
import {
  getCurrentDevicePushInfo,
  initBrowserNotifyCoordinator,
  mapNativeKindToFilterKey,
  mapRunStatusToFilterKey,
  notifyInPageWithDedup
} from "@/lib/browser-notify";
import {
  OnboardingDialogLazy,
  preloadManagementDialogs,
  preloadSecondaryWorkspaces
} from "@/lib/lazy-views";
import { createReconnectHydrator } from "@/lib/session-sync";
import { hydrateBoardSafe, syncDefaultSelection } from "@/lib/workbench-actions";
import { HubStreamClient } from "@/lib/ws-client";
import {
  type BoardKanbanColumnStatus,
  type BoardViewMode,
  useBoardStore
} from "@/stores/board-store";
import { useFleetStore } from "@/stores/fleet-store";
import {
  getNativeSessionKey,
  useNativeActivityStore
} from "@/stores/native-activity-store";
import { useTaskStore } from "@/stores/task-store";
import {
  areLabelFiltersEqual,
  type AuthScope,
  type CenterPaneMode,
  computeMatchedRunIds,
  hasAuthenticatedSession,
  type InspectorTab,
  type LeftRailTab,
  type WorkspaceMode,
  useWorkbenchStore
} from "@/stores/workbench-store";
import type { BoardMessage, BoardTopic, RunRecord } from "@/types";
import { applyTargetUrlNavigation, useUrlSync } from "./useUrlSync";

export interface EvalStateSnapshot {
  nodes: ReturnType<typeof useFleetStore.getState>["nodes"];
  threads: ReturnType<typeof useTaskStore.getState>["threads"];
  runs: ReturnType<typeof useTaskStore.getState>["runs"];
  eventsByRunId: ReturnType<typeof useTaskStore.getState>["eventsByRunId"];
  selectedThreadId: string | null;
  selectedRunId: string | null;
  composer: ReturnType<typeof useWorkbenchStore.getState>["composer"];
  theme: string;
  streamStatus: string;
  authStatus: string;
  authKind: string | null;
  authScope: string | null;
  workspaceMode: WorkspaceMode;
  pendingDrawerOpen: boolean;
  leftTab: LeftRailTab;
  centerMode: CenterPaneMode;
  activeTab: InspectorTab;
  labelFilters: string[];
  nativeEvents: ReturnType<typeof useNativeActivityStore.getState>["events"];
  openInteractionCount: number;
  selectedNativeSessionKey: string | null;
  selectedNativeEventId: string | null;
  deliveriesBySourceKey: ReturnType<
    typeof useNativeActivityStore.getState
  >["deliveriesBySourceKey"];
  pushConfig: ReturnType<typeof useNativeActivityStore.getState>["pushConfig"];
  pushSubscriptions: ReturnType<typeof useNativeActivityStore.getState>["subscriptions"];
  boardChannels: ReturnType<typeof useBoardStore.getState>["channels"];
  boardTopics: ReturnType<typeof useBoardStore.getState>["topics"];
  boardMessagesByTopicId: ReturnType<typeof useBoardStore.getState>["messagesByTopicId"];
  boardEventsCursor: number;
  openBoardQuestionCount: number;
  selectedBoardChannel: string | null;
  selectedBoardTopicId: string | null;
  focusedBoardTopicId: string | null;
  boardTopicFilter: ReturnType<typeof useBoardStore.getState>["topicFilter"];
  boardViewMode: BoardViewMode;
  boardKanbanMobileStatus: BoardKanbanColumnStatus;
  boardPermissionDenied: boolean;
}

declare global {
  interface Window {
    __AHUB_EVAL__?: {
      getState: () => EvalStateSnapshot;
    };
  }
}

export function buildEvalStateSnapshot(): EvalStateSnapshot {
  const fleet = useFleetStore.getState();
  const task = useTaskStore.getState();
  const wb = useWorkbenchStore.getState();
  const native = useNativeActivityStore.getState();
  const board = useBoardStore.getState();
  return {
    nodes: fleet.nodes,
    threads: task.threads,
    runs: task.runs,
    eventsByRunId: task.eventsByRunId,
    selectedThreadId: task.selectedThreadId,
    selectedRunId: task.selectedRunId,
    composer: wb.composer,
    theme: wb.theme,
    streamStatus: wb.streamStatus,
    authStatus: wb.authStatus,
    authKind: wb.authKind,
    authScope: wb.authScope,
    workspaceMode: wb.workspaceMode,
    pendingDrawerOpen: wb.pendingDrawerOpen,
    leftTab: wb.leftTab,
    centerMode: wb.centerMode,
    activeTab: wb.activeTab,
    labelFilters: wb.labelFilters,
    nativeEvents: native.events,
    openInteractionCount: native.openInteractionCount,
    selectedNativeSessionKey: native.selectedSessionKey,
    selectedNativeEventId: native.selectedEventId,
    deliveriesBySourceKey: native.deliveriesBySourceKey,
    pushConfig: native.pushConfig,
    pushSubscriptions: native.subscriptions,
    boardChannels: board.channels,
    boardTopics: board.topics,
    boardMessagesByTopicId: board.messagesByTopicId,
    boardEventsCursor: board.eventsCursor,
    openBoardQuestionCount: board.openBoardQuestionCount,
    selectedBoardChannel: board.selectedChannel,
    selectedBoardTopicId: board.selectedTopicId,
    focusedBoardTopicId: board.focusedTopicId,
    boardTopicFilter: board.topicFilter,
    boardViewMode: board.viewMode,
    boardKanbanMobileStatus: board.kanbanMobileStatus,
    boardPermissionDenied: board.boardPermissionDenied
  };
}

export function collectTopicsNeedingOpenQuestionHydration(
  topics: BoardTopic[],
  messagesByTopicId: Record<string, BoardMessage[]>,
  inFlightTopicIds: ReadonlySet<string>,
  hydratedOpenKeys: ReadonlyMap<string, string>
): BoardTopic[] {
  return topics.filter((t) => {
    const serverOpenCount = t.open_question_count ?? 0;
    if (inFlightTopicIds.has(t.id)) return false;
    const cached = messagesByTopicId[t.id];
    const cachedOpenCount =
      cached?.filter((m) => m.kind === "question" && m.question_state === "open").length ?? 0;
    const missingLatest =
      serverOpenCount > 0 &&
      Boolean(cached && t.last_message_id && !cached.some((m) => m.id === t.last_message_id));
    if (cachedOpenCount === serverOpenCount && !missingLatest) return false;
    if (serverOpenCount <= 0 && cachedOpenCount === 0) return false;
    const stateKey = `${t.id}:${t.last_message_id}:${serverOpenCount}`;
    return hydratedOpenKeys.get(t.id) !== stateKey;
  });
}

export const VERSION_CHECK_THROTTLE_MS = 10 * 60 * 1000;

export function normalizeReleaseVersion(v?: string | null): string {
  if (typeof v !== "string") return "";
  return v.trim().replace(/^v/i, "");
}

export function shouldPromptVersionDrift(
  localVer?: string | null,
  remoteVer?: string | null
): boolean {
  const local = normalizeReleaseVersion(localVer);
  const remote = normalizeReleaseVersion(remoteVer);
  if (!local || !remote || local === "dev" || remote === "dev") {
    return false;
  }
  return local !== remote;
}

export function createVersionDriftChecker(options: {
  localVersion: string;
  fetchManifest: () => Promise<{ version: string; released_at?: string } | null>;
  onDrift: (targetVersion: string | null) => void;
  now?: () => number;
  throttleMs?: number;
}) {
  const now = options.now ?? (() => Date.now());
  const throttleMs = options.throttleMs ?? VERSION_CHECK_THROTTLE_MS;
  let lastCheckedAt = -Infinity;
  let inFlight = false;

  return async function checkVersionDrift(): Promise<boolean> {
    const localNormalized = normalizeReleaseVersion(options.localVersion);
    if (!localNormalized || localNormalized === "dev") {
      return false;
    }
    const currentNow = now();
    if (currentNow - lastCheckedAt < throttleMs) {
      return false;
    }
    if (inFlight) {
      return false;
    }
    inFlight = true;
    lastCheckedAt = currentNow;
    try {
      const manifest = await options.fetchManifest();
      if (!manifest) {
        return false;
      }
      if (shouldPromptVersionDrift(options.localVersion, manifest.version)) {
        options.onDrift(normalizeReleaseVersion(manifest.version));
      } else {
        options.onDrift(null);
      }
      return true;
    } finally {
      inFlight = false;
    }
  };
}

export function shouldHydrateBoardState(params: {
  boardHydrated: boolean;
  workspaceMode: WorkspaceMode;
  pendingDrawerOpen: boolean;
}): boolean {
  return (
    params.boardHydrated ||
    params.workspaceMode === "board" ||
    params.pendingDrawerOpen
  );
}

export function shouldFetchSelectedRunEvents(params: {
  hasSession: boolean;
  workspaceMode: WorkspaceMode;
  authScope: AuthScope | null;
  centerMode: CenterPaneMode;
  selectedRunId: string | null;
}): boolean {
  return (
    params.hasSession &&
    params.workspaceMode === "runs" &&
    !(params.authScope === "admin" && params.centerMode === "native") &&
    Boolean(params.selectedRunId)
  );
}

export function useHubSession(): void {
  const token = useWorkbenchStore((s) => s.token);
  const authRevision = useWorkbenchStore((s) => s.authRevision);
  const authStatus = useWorkbenchStore((s) => s.authStatus);
  const authScope = useWorkbenchStore((s) => s.authScope);
  const workspaceMode = useWorkbenchStore((s) => s.workspaceMode);
  const pendingDrawerOpen = useWorkbenchStore((s) => s.pendingDrawerOpen);
  const centerMode = useWorkbenchStore((s) => s.centerMode);
  const labelFilters = useWorkbenchStore((s) => s.labelFilters);
  const selectedRunId = useTaskStore((s) => s.selectedRunId);
  const selectedBoardTopicId = useBoardStore((s) => s.selectedTopicId);
  const boardPermissionDenied = useBoardStore((s) => s.boardPermissionDenied);
  const boardHydrated = useBoardStore((s) => s.boardHydrated);
  const boardTopics = useBoardStore((s) => s.topics);
  const boardMessagesByTopicId = useBoardStore((s) => s.messagesByTopicId);

  const wsClientRef = useRef<HubStreamClient | null>(null);
  const hasConnectedOnceRef = useRef<boolean>(false);
  const boardInFlightTopicMsgRef = useRef<Set<string>>(new Set());
  const boardHydratedOpenKeyRef = useRef<Map<string, string>>(new Map());
  const hydrationGenRef = useRef<number>(0);

  const hasSession = hasAuthenticatedSession(authStatus);

  useUrlSync();

  useEffect(() => {
    setApiAuthErrorHandler((err) => {
      wsClientRef.current?.stop();
      const wb = useWorkbenchStore.getState();
      wb.setStreamStatus("disconnected");
      wb.markSessionExpired(err.message);
    });
    return () => {
      setApiAuthErrorHandler(null);
    };
  }, []);

  // Expose read-only runtime state only when built with VITE_AHUB_EVAL=1 for CDP verification
  useEffect(() => {
    if (import.meta.env.VITE_AHUB_EVAL === "1") {
      window.__AHUB_EVAL__ = {
        getState: buildEvalStateSnapshot
      };
      return () => {
        delete window.__AHUB_EVAL__;
      };
    }
    return undefined;
  }, []);

  // Initial REST hydrate (supports Cloudflare Access same-origin cookie or Bearer token) + live WebSocket subscription
  useEffect(() => {
    let cancelled = false;
    let client: HubStreamClient | null = null;
    let reconnectHydrator: ReturnType<typeof createReconnectHydrator> | null = null;
    hasConnectedOnceRef.current = false;
    boardInFlightTopicMsgRef.current.clear();
    boardHydratedOpenKeyRef.current.clear();
    hydrationGenRef.current += 1;

    const wbInit = useWorkbenchStore.getState();
    wbInit.setAuthState("checking", null, null);
    wbInit.setStreamStatus("connecting");

    const applyFetchedLabelRuns = (fetchedRuns: RunRecord[], expectedFilters: string[]) => {
      if (cancelled) return;
      const wb = useWorkbenchStore.getState();
      const currentFilters = wb.labelFilters;
      if (
        currentFilters.length === 0 ||
        !areLabelFiltersEqual(currentFilters, expectedFilters)
      ) {
        return;
      }
      useTaskStore.getState().upsertRuns(fetchedRuns);
      const nextIds = computeMatchedRunIds(
        fetchedRuns,
        useTaskStore.getState().runs,
        currentFilters
      );
      wb.setLabelMatchedRunIds(nextIds);
      wb.setLabelFilterError(null);
    };

    async function hydrateAndConnect() {
      try {
        // Authenticate first so an invalid token or expired Cloudflare Access session
        // terminates in a single request without firing a multi-endpoint 401 burst.
        const meRes = await apiClient.fetchMe(token);
        if (cancelled) return;
        const wb = useWorkbenchStore.getState();
        wb.setAuthState(
          "authenticated",
          meRes.principal.kind,
          meRes.principal.scope,
          meRes.principal.allowed_board_prefixes
        );
        wb.setErrorBanner(null);

        const shouldHydrateBoard = shouldHydrateBoardState({
          boardHydrated: useBoardStore.getState().boardHydrated,
          workspaceMode: wb.workspaceMode,
          pendingDrawerOpen: wb.pendingDrawerOpen
        });

        const corePromise = Promise.all([
          apiClient.fetchNodes(token),
          apiClient.fetchThreads(token),
          apiClient.fetchRuns(token, { limit: 200 })
        ]);

        const adminExtrasPromise =
          meRes.principal.scope === "admin"
            ? Promise.allSettled([
                apiClient.fetchNativeEvents(token, { limit: 100 }),
                apiClient.fetchPushConfig(token),
                apiClient.fetchPushSubscriptions(token, false),
                apiClient.fetchNotifyChannels(token),
                ...(shouldHydrateBoard ? [hydrateBoardSafe(meRes.principal, token)] : [])
              ])
            : null;

        const nonAdminBoardPromise =
          meRes.principal.scope !== "admin" && shouldHydrateBoard
            ? hydrateBoardSafe(meRes.principal, token)
            : null;

        const [nodesRes, threadsRes, runsRes] = await corePromise;
        if (cancelled) return;
        useFleetStore.getState().setNodes(nodesRes.nodes);
        const taskInit = useTaskStore.getState();
        taskInit.setThreads(threadsRes.threads);
        taskInit.setRuns(runsRes.runs);
        syncDefaultSelection();

        if (meRes.principal.scope === "admin") {
          initBrowserNotifyCoordinator();
          void getCurrentDevicePushInfo().then((info) => {
            if (!cancelled) {
              useNativeActivityStore
                .getState()
                .setLocalEndpointShaPrefix(info?.endpointSha256Prefix ?? null);
            }
          });
          void adminExtrasPromise?.then(([nativeRes, cfgRes, subsRes, channelsRes]) => {
            if (cancelled) return;
            const nativeStore = useNativeActivityStore.getState();
            if (nativeRes.status === "fulfilled") {
              nativeStore.hydrateNativeEvents(
                nativeRes.value.events,
                nativeRes.value.open_interaction_count
              );
            }
            if (cfgRes.status === "fulfilled") {
              nativeStore.setPushConfig({
                enabled: cfgRes.value.enabled,
                vapid_public_key: cfgRes.value.vapid_public_key,
                ...(cfgRes.value.reason ? { reason: cfgRes.value.reason } : {})
              });
            }
            if (subsRes.status === "fulfilled") {
              nativeStore.setSubscriptions(subsRes.value.subscriptions);
            }
            if (channelsRes.status === "fulfilled") {
              nativeStore.setNotifyChannels(channelsRes.value.channels);
            }
            if (window.location.search) {
              applyTargetUrlNavigation(window.location.href);
            }
          });

          // On WS reconnect, the snapshot frame already refreshes nodes, threads,
          // top-100 runs, and native events directly from D1. Only coalesce catch-up
          // for non-snapshot resources (board data + active topic + active label filters).
          reconnectHydrator = createReconnectHydrator(
            async () => {
              if (cancelled) return;
              const curWb = useWorkbenchStore.getState();
              const curBoard = useBoardStore.getState();
              const activeLabelFilters = [...curWb.labelFilters];
              const activeTopicId = curBoard.selectedTopicId;
              const boardDenied = curBoard.boardPermissionDenied;
              const shouldSyncBoard = shouldHydrateBoardState({
                boardHydrated: curBoard.boardHydrated,
                workspaceMode: curWb.workspaceMode,
                pendingDrawerOpen: curWb.pendingDrawerOpen
              });
              const tasks: Promise<void>[] = [];

              if (!boardDenied && shouldSyncBoard) {
                tasks.push(hydrateBoardSafe(meRes.principal, token));
                if (activeTopicId) {
                  tasks.push(
                    apiClient
                      .fetchBoardTopicMessages(token, activeTopicId, { limit: 100 })
                      .then((mRes) => {
                        if (!cancelled) {
                          const b = useBoardStore.getState();
                          b.upsertTopic(mRes.topic);
                          b.setTopicMessages(mRes.topic.id, mRes.messages, mRes.cursor);
                        }
                      })
                      .catch(() => {})
                  );
                }
              }

              if (activeLabelFilters.length > 0) {
                tasks.push(
                  apiClient
                    .fetchRuns(token, { limit: 200, labels: activeLabelFilters })
                    .then((lblRes) => {
                      applyFetchedLabelRuns(lblRes.runs, activeLabelFilters);
                    })
                    .catch(() => {})
                );
              }

              if (tasks.length > 0) {
                await Promise.allSettled(tasks);
              }
            },
            { minIntervalMs: 2000 }
          );

          client = new HubStreamClient(token, {
            onStatusChange: (status) => {
              if (!cancelled) useWorkbenchStore.getState().setStreamStatus(status);
            },
            onFrame: (frame) => {
              if (cancelled) return;
              switch (frame.type) {
                case "snapshot": {
                  useFleetStore.getState().setNodes(frame.nodes ?? []);
                  const task = useTaskStore.getState();
                  if (frame.threads) task.upsertThreads(frame.threads);
                  task.mergeSnapshotRuns(frame.runs ?? [], { snapshotTs: frame.ts });
                  if (frame.native_events) {
                    useNativeActivityStore
                      .getState()
                      .hydrateNativeEvents(frame.native_events, frame.open_interaction_count);
                  }
                  const board = useBoardStore.getState();
                  if (frame.topic) {
                    board.upsertTopic(frame.topic);
                  }
                  if (typeof frame.open_board_question_count === "number") {
                    board.setOpenBoardQuestionCount(frame.open_board_question_count);
                  }
                  syncDefaultSelection();
                  const isReconnect = hasConnectedOnceRef.current;
                  hasConnectedOnceRef.current = true;
                  if (isReconnect) {
                    void reconnectHydrator?.trigger();
                  }
                  break;
                }
                case "node.status":
                  useFleetStore.getState().upsertNode(frame.node);
                  break;
                case "run.updated": {
                  const taskBefore = useTaskStore.getState();
                  const prevRun = taskBefore.runs.find((r) => r.id === frame.run.id);
                  taskBefore.upsertRun(frame.run);
                  const mergedRun =
                    useTaskStore.getState().runs.find((r) => r.id === frame.run.id) ?? frame.run;
                  useWorkbenchStore.getState().syncRunInLabelMatches(mergedRun);

                  const filterKey = mapRunStatusToFilterKey(frame.run.status);
                  if (
                    filterKey &&
                    prevRun?.status !== frame.run.status &&
                    (frame.run.status === "needs_approval" || frame.run.status === "failed")
                  ) {
                    const nativeState = useNativeActivityStore.getState();
                    void notifyInPageWithDedup({
                      eventKey: `ahub-run-${frame.run.id}-${frame.run.status}`,
                      title: `[${frame.run.node_id} · ${frame.run.agent}] ${
                        frame.run.status === "needs_approval" ? "等待人工审批" : "任务执行失败"
                      }`,
                      body: frame.run.summary || frame.run.error_message || frame.run.id,
                      targetUrl: `/?run=${encodeURIComponent(frame.run.id)}`,
                      nodeId: frame.run.node_id,
                      filterKey,
                      pushConfig: nativeState.pushConfig,
                      subscriptions: nativeState.subscriptions,
                      localEndpointSha256Prefix: nativeState.localEndpointShaPrefix,
                      inPageEnabled: nativeState.inPageFallbackEnabled,
                      onNavigate: applyTargetUrlNavigation
                    });
                  }
                  if (!useTaskStore.getState().threads.some((t) => t.id === frame.run.thread_id)) {
                    void apiClient
                      .fetchThreads(token)
                      .then((res) => {
                        if (!cancelled) useTaskStore.getState().setThreads(res.threads);
                      })
                      .catch(() => {});
                  }
                  break;
                }
                case "run.event":
                  useTaskStore.getState().appendEvents(frame.run_id, [
                    {
                      seq: frame.seq,
                      kind: frame.kind,
                      payload: frame.payload,
                      ts: frame.ts
                    }
                  ]);
                  break;
                case "run.events":
                  useTaskStore.getState().appendEvents(frame.run_id, frame.events);
                  break;
                case "native_event.upserted": {
                  const nativeBefore = useNativeActivityStore.getState();
                  const prevEv = nativeBefore.events.find((e) => e.id === frame.event.id);
                  nativeBefore.upsertNativeEvent(frame.event, frame.open_interaction_count);
                  if (!prevEv && frame.event.event_kind === "interaction_needed") {
                    const nativeState = useNativeActivityStore.getState();
                    const sKey = getNativeSessionKey(frame.event);
                    void notifyInPageWithDedup({
                      eventKey: `ahub-native-${frame.event.id}`,
                      title: `[${frame.event.node_id} · ${frame.event.agent}] ${
                        frame.event.title || "需要终端互动确认"
                      }`,
                      body: frame.event.summary || frame.event.workdir,
                      targetUrl: `/?pane=native&session=${encodeURIComponent(sKey)}&event=${encodeURIComponent(frame.event.id)}`,
                      nodeId: frame.event.node_id,
                      filterKey: mapNativeKindToFilterKey(frame.event.event_kind),
                      pushConfig: nativeState.pushConfig,
                      subscriptions: nativeState.subscriptions,
                      localEndpointSha256Prefix: nativeState.localEndpointShaPrefix,
                      inPageEnabled: nativeState.inPageFallbackEnabled,
                      onNavigate: applyTargetUrlNavigation
                    });
                  }
                  break;
                }
                case "delivery.updated":
                  useNativeActivityStore.getState().upsertDelivery(frame.delivery);
                  break;
                case "board.topic_updated": {
                  const board = useBoardStore.getState();
                  board.upsertTopic(frame.topic);
                  if (typeof frame.open_board_question_count === "number") {
                    board.setOpenBoardQuestionCount(frame.open_board_question_count);
                  }
                  break;
                }
                case "board.message_created": {
                  const boardBefore = useBoardStore.getState();
                  const prevMsgs = boardBefore.messagesByTopicId[frame.message.topic_id] ?? [];
                  const alreadySeen = prevMsgs.some((m) => m.id === frame.message.id);
                  if (frame.topic) {
                    boardBefore.upsertTopic(frame.topic);
                  }
                  useBoardStore
                    .getState()
                    .appendMessage(frame.message.topic_id, frame.message, frame.cursor, {
                      topicUpdated: Boolean(frame.topic),
                      openQuestionCount: frame.open_board_question_count
                    });
                  if (
                    !alreadySeen &&
                    frame.message.kind === "question" &&
                    frame.message.question_state === "open"
                  ) {
                    const nativeState = useNativeActivityStore.getState();
                    const actorLabel = `${frame.message.actor_profile || frame.message.actor_scope}${
                      frame.message.source_node ? `@${frame.message.source_node}` : ""
                    }`;
                    void notifyInPageWithDedup({
                      eventKey: `ahub-board-${frame.message.id}`,
                      title: `[${frame.message.channel}] ${actorLabel} 请求确认`,
                      body: frame.message.text_md.slice(0, 200),
                      targetUrl: `/?workspace=inbox&source=board&id=${encodeURIComponent(frame.message.id)}`,
                      nodeId: frame.message.source_node || "board",
                      filterKey: "board_question_opened",
                      pushConfig: nativeState.pushConfig,
                      subscriptions: nativeState.subscriptions,
                      localEndpointSha256Prefix: nativeState.localEndpointShaPrefix,
                      inPageEnabled: nativeState.inPageFallbackEnabled,
                      onNavigate: applyTargetUrlNavigation
                    });
                  }
                  break;
                }
                case "board.question_answered":
                  useBoardStore.getState().applyQuestionAnswered({
                    question: frame.question,
                    answer: frame.answer,
                    topic: frame.topic,
                    cursor: frame.cursor,
                    openQuestionCount: frame.open_board_question_count
                  });
                  break;
              }
            }
          });
          wsClientRef.current = client;
          client.start();
        } else {
          useNativeActivityStore.getState().reset();
          const nonAdminWb = useWorkbenchStore.getState();
          nonAdminWb.setLeftTab("threads");
          nonAdminWb.setCenterMode("controlled");
          if (nonAdminWb.activeTab === "deliveries") {
            nonAdminWb.setActiveTab("events");
          }
          nonAdminWb.setStreamStatus("disconnected");
          const runNonAdminUrlNav = () => {
            if (!cancelled && window.location.search) {
              applyTargetUrlNavigation(window.location.href);
            }
          };
          if (nonAdminBoardPromise) {
            void nonAdminBoardPromise.then(runNonAdminUrlNav);
          } else {
            runNonAdminUrlNav();
          }
        }
      } catch (err) {
        if (cancelled) return;
        const wb = useWorkbenchStore.getState();
        wb.setStreamStatus("disconnected");
        if (isAccessSessionExpiredError(err)) {
          wb.markSessionExpired(err.message);
          return;
        }
        if (err instanceof ApiClientError && (err.status === 401 || err.status === 403)) {
          wb.setAuthState("unauthenticated", null, null);
          wb.setErrorBanner(
            err.status === 403
              ? err.message || "当前凭证无权访问控制台，请更换有效访问 Token。"
              : token
                ? "访问 Token 无效或已吊销，请重新输入。"
                : "未检测到 Cloudflare Access 登录态，请在「接入节点 -> Token 登录」配置访问 Token。"
          );
          return;
        }
        wb.setErrorBanner(
          err instanceof ApiClientError ? err.message : "无法连接到 Hub API，请检查网络或配置。"
        );
      }
    }

    void hydrateAndConnect();

    return () => {
      cancelled = true;
      reconnectHydrator?.cancel();
      hydrationGenRef.current += 1;
      boardInFlightTopicMsgRef.current.clear();
      boardHydratedOpenKeyRef.current.clear();
      if (client) {
        client.stop();
      }
      wsClientRef.current = null;
    };
  }, [authRevision, token]);

  // Fetch runs matching active ?label=k=v filters (without restarting WebSocket)
  useEffect(() => {
    const wb = useWorkbenchStore.getState();
    if (labelFilters.length === 0) {
      wb.setLabelMatchedRunIds(null);
      wb.setLabelFilterLoading(false);
      wb.setLabelFilterError(null);
      return;
    }
    if (!hasSession || authStatus !== "authenticated") {
      return;
    }
    let cancelled = false;
    wb.setLabelMatchedRunIds(null);
    wb.setLabelFilterLoading(true);
    wb.setLabelFilterError(null);
    void apiClient
      .fetchRuns(token, { limit: 200, labels: labelFilters })
      .then((res) => {
        if (cancelled) return;
        const curWb = useWorkbenchStore.getState();
        if (!areLabelFiltersEqual(curWb.labelFilters, labelFilters)) return;
        useTaskStore.getState().upsertRuns(res.runs);
        const nextIds = computeMatchedRunIds(
          res.runs,
          useTaskStore.getState().runs,
          labelFilters
        );
        curWb.setLabelMatchedRunIds(nextIds);
        curWb.setLabelFilterError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        useWorkbenchStore
          .getState()
          .setLabelFilterError(
            err instanceof ApiClientError ? err.message : "按标签筛选任务失败"
          );
      })
      .finally(() => {
        if (!cancelled) {
          useWorkbenchStore.getState().setLabelFilterLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [authStatus, hasSession, labelFilters, token]);

  // Hydrate messages for topics with open questions so Unified Pending Inbox has full payloads
  useEffect(() => {
    if (
      !hasSession ||
      authStatus !== "authenticated" ||
      boardPermissionDenied ||
      !shouldHydrateBoardState({ boardHydrated, workspaceMode, pendingDrawerOpen })
    ) {
      return;
    }
    const topicsNeedingMessages = collectTopicsNeedingOpenQuestionHydration(
      boardTopics,
      boardMessagesByTopicId,
      boardInFlightTopicMsgRef.current,
      boardHydratedOpenKeyRef.current
    );
    if (topicsNeedingMessages.length === 0) return;

    const gen = hydrationGenRef.current;
    for (const t of topicsNeedingMessages.slice(0, 10)) {
      const stateKey = `${t.id}:${t.last_message_id}:${t.open_question_count ?? 0}`;
      boardHydratedOpenKeyRef.current.set(t.id, stateKey);
      boardInFlightTopicMsgRef.current.add(t.id);
      void apiClient
        .fetchBoardTopicMessages(token, t.id, { limit: 100 })
        .then((res) => {
          if (hydrationGenRef.current !== gen) return;
          const b = useBoardStore.getState();
          b.upsertTopic(res.topic);
          b.setTopicMessages(res.topic.id, res.messages, res.cursor);
        })
        .catch(() => {
          // non-fatal background sync
        })
        .finally(() => {
          boardInFlightTopicMsgRef.current.delete(t.id);
        });
    }
  }, [
    authStatus,
    boardHydrated,
    boardMessagesByTopicId,
    boardPermissionDenied,
    boardTopics,
    hasSession,
    pendingDrawerOpen,
    token,
    workspaceMode
  ]);

  // Client scope: optional topic-scoped WS subscription (NEVER global /ws/stream)
  useEffect(() => {
    if (
      !hasSession ||
      authStatus !== "authenticated" ||
      authScope !== "client" ||
      boardPermissionDenied ||
      !selectedBoardTopicId ||
      workspaceMode === "runs"
    ) {
      if (authScope === "client") {
        useWorkbenchStore.getState().setStreamStatus("disconnected");
      }
      return;
    }

    let cancelled = false;
    const topicId = selectedBoardTopicId;
    const topicClient = new HubStreamClient(token, {
      getPath: () =>
        `/ws/stream?topic_id=${encodeURIComponent(topicId)}&after_cursor=${useBoardStore.getState().eventsCursor}`,
      onStatusChange: (status) => {
        if (!cancelled) useWorkbenchStore.getState().setStreamStatus(status);
      },
      onFrame: (frame) => {
        if (cancelled) return;
        const board = useBoardStore.getState();
        switch (frame.type) {
          case "snapshot":
            if (frame.topic) {
              board.upsertTopic(frame.topic);
            }
            break;
          case "board.topic_updated":
            board.upsertTopic(frame.topic);
            break;
          case "board.message_created":
            if (frame.topic) board.upsertTopic(frame.topic);
            useBoardStore
              .getState()
              .appendMessage(frame.message.topic_id, frame.message, frame.cursor, {
                topicUpdated: Boolean(frame.topic)
              });
            break;
          case "board.question_answered":
            board.applyQuestionAnswered({
              question: frame.question,
              answer: frame.answer,
              topic: frame.topic,
              cursor: frame.cursor
            });
            break;
        }
      }
    });
    topicClient.start();

    return () => {
      cancelled = true;
      topicClient.stop();
    };
  }, [
    authScope,
    authStatus,
    boardPermissionDenied,
    hasSession,
    selectedBoardTopicId,
    token,
    workspaceMode
  ]);

  // Post-auth non-blocking prefetch of secondary workspace & dialog chunks so
  // switching tabs or opening dialogs mounts synchronously without hitting
  // React 19's 300ms Suspense fallback throttle, while keeping initial boot slim.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (authStatus === "unauthenticated") {
      void OnboardingDialogLazy.preload().catch(() => {});
      return;
    }
    if (!hasSession) return;
    const secondaryTimer = window.setTimeout(() => {
      preloadSecondaryWorkspaces();
    }, 0);
    const dialogTimer = window.setTimeout(() => {
      preloadManagementDialogs();
    }, 80);
    return () => {
      window.clearTimeout(secondaryTimer);
      window.clearTimeout(dialogTimer);
    };
  }, [authStatus, hasSession]);

  // Fetch events for selected run when switched
  useEffect(() => {
    if (
      !shouldFetchSelectedRunEvents({
        hasSession,
        workspaceMode,
        authScope,
        centerMode,
        selectedRunId
      }) ||
      !selectedRunId
    ) {
      return;
    }
    let cancelled = false;
    void apiClient
      .fetchRunEvents(token, selectedRunId, 0, 200)
      .then((res) => {
        if (!cancelled && res.events.length > 0) {
          useTaskStore.getState().appendEvents(selectedRunId, res.events);
        }
      })
      .catch(() => {
        // non-fatal background sync
      });
    return () => {
      cancelled = true;
    };
  }, [authScope, centerMode, hasSession, selectedRunId, token, workspaceMode]);

  // Check web release version drift once after authentication and on visible tab focus (>= 10 min throttle)
  useEffect(() => {
    if (!hasSession || authStatus !== "authenticated") return;
    if (typeof document === "undefined") return;

    let cancelled = false;
    const localVersion =
      typeof __AHUB_WEB_VERSION__ === "string" ? __AHUB_WEB_VERSION__ : "dev";
    const checkVersionDrift = createVersionDriftChecker({
      localVersion,
      fetchManifest: () => apiClient.fetchVersionManifest(),
      onDrift: (targetVersion) => {
        if (!cancelled) {
          useWorkbenchStore.getState().setVersionDriftTarget(targetVersion);
        }
      }
    });

    void checkVersionDrift();

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void checkVersionDrift();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [authStatus, hasSession]);
}

/**
 * Zero-DOM sibling component hosting useHubSession() so background sync
 * subscriptions never re-render App or workspace layout panels.
 */
export const HubSessionBridge = memo(function HubSessionBridge() {
  useHubSession();
  return null;
});
