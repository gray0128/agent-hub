import { useEffect } from "react";
import { apiClient } from "@/lib/api-client";
import { ensureBoardHydrated, openAndEnsureRunLoaded } from "@/lib/workbench-actions";
import { type BoardViewMode, useBoardStore } from "@/stores/board-store";
import {
  getDeliverySourceKey,
  getNativeSessionKey,
  useNativeActivityStore
} from "@/stores/native-activity-store";
import { useTaskStore } from "@/stores/task-store";
import {
  hasAuthenticatedSession,
  type WorkspaceMode,
  useWorkbenchStore
} from "@/stores/workbench-store";

export type DeepLinkTarget =
  | {
      kind: "inbox";
      source: string | null;
      id: string | null;
    }
  | {
      kind: "board";
      channel: string | null;
      topic: string | null;
      viewMode: BoardViewMode | null;
    }
  | {
      kind: "runs";
    }
  | {
      kind: "native";
      session: string | null;
      eventId: string | null;
    }
  | {
      kind: "run";
      runId: string | null;
      threadId: string | null;
    };

function parseWorkspaceModeParam(raw: string | null): WorkspaceMode | null {
  if (raw === "board" || raw === "inbox" || raw === "runs") {
    return raw;
  }
  return null;
}

function parseBoardViewModeParam(raw: string | null): BoardViewMode | null {
  if (raw === "timeline" || raw === "list" || raw === "kanban") {
    return raw;
  }
  return null;
}

export function parseDeepLinkTarget(
  targetUrl: string,
  baseOrigin: string = typeof window !== "undefined" ? window.location.origin : "https://ahub.bobocai.win"
): DeepLinkTarget | null {
  try {
    const url = new URL(targetUrl, baseOrigin);
    const viewParam = url.searchParams.get("view");
    const workspace =
      parseWorkspaceModeParam(url.searchParams.get("workspace")) ??
      parseWorkspaceModeParam(viewParam);
    const boardViewMode = parseBoardViewModeParam(viewParam);
    const source = url.searchParams.get("source");
    const id = url.searchParams.get("id");
    const channel = url.searchParams.get("channel");
    const topic = url.searchParams.get("topic");
    const pane = url.searchParams.get("pane");
    const session = url.searchParams.get("session");
    const eventId = url.searchParams.get("event");
    const runId = url.searchParams.get("run");
    const threadId = url.searchParams.get("thread");

    if (workspace === "inbox" || (source === "board" && id)) {
      return { kind: "inbox", source, id };
    }

    if (workspace === "board" || (!workspace && !pane && !runId && !threadId && (channel || topic || boardViewMode))) {
      return { kind: "board", channel, topic, viewMode: boardViewMode };
    }

    if (workspace === "runs" && !pane && !runId && !threadId) {
      return { kind: "runs" };
    }

    if (pane === "native") {
      return { kind: "native", session, eventId };
    }

    if (runId || threadId) {
      return { kind: "run", runId, threadId };
    }

    return null;
  } catch {
    return null;
  }
}

export function applyTargetUrlNavigation(targetUrl: string): void {
  const target = parseDeepLinkTarget(targetUrl);
  if (!target) return;

  const wb = useWorkbenchStore.getState();
  const board = useBoardStore.getState();
  const token = wb.token;

  switch (target.kind) {
    case "inbox": {
      if (wb.workspaceMode === "inbox") {
        wb.setWorkspaceMode("runs");
      }
      wb.setPendingDrawerOpen(true);
      void ensureBoardHydrated();
      if (target.source === "board" && target.id) {
        wb.setSelectedInboxItemKey(`board:${target.id}`);
        const currentMessages = board.messagesByTopicId;
        const foundTopicEntry = Object.entries(currentMessages).find(([, list]) =>
          list.some((m) => m.id === target.id)
        );
        if (
          !foundTopicEntry &&
          !board.boardPermissionDenied &&
          hasAuthenticatedSession(wb.authStatus)
        ) {
          void apiClient
            .fetchBoardTopics(token, { has_open_question: true, limit: 50 })
            .then(async (res) => {
              for (const t of res.topics) {
                useBoardStore.getState().upsertTopic(t);
                try {
                  const msgRes = await apiClient.fetchBoardTopicMessages(token, t.id, {
                    limit: 100
                  });
                  useBoardStore
                    .getState()
                    .setTopicMessages(msgRes.topic.id, msgRes.messages, msgRes.cursor);
                } catch {
                  // ignore individual topic failures
                }
              }
            })
            .catch(() => {});
        }
      } else if (target.source === "run" && target.id) {
        wb.setSelectedInboxItemKey(`run:${target.id}`);
      } else if (target.source === "native" && target.id) {
        wb.setSelectedInboxItemKey(`native:${target.id}`);
      }
      wb.setMobileLeftOpen(false);
      wb.setBoardMobileLeftOpen(false);
      return;
    }

    case "board": {
      wb.setWorkspaceMode("board");
      wb.setPendingDrawerOpen(false);
      void ensureBoardHydrated();
      if (target.viewMode) {
        board.setViewMode(target.viewMode);
      }
      if (target.channel) {
        board.selectChannel(target.channel);
      }
      if (target.topic) {
        board.selectTopic(target.topic);
        wb.setBoardMobileShowDetail(true);
      }
      wb.setMobileLeftOpen(false);
      wb.setBoardMobileLeftOpen(false);
      return;
    }

    case "runs": {
      wb.setWorkspaceMode("runs");
      wb.setPendingDrawerOpen(false);
      wb.setMobileLeftOpen(false);
      return;
    }

    case "native": {
      if (wb.authScope !== "admin") return;
      const native = useNativeActivityStore.getState();
      wb.setWorkspaceMode("runs");
      wb.setPendingDrawerOpen(false);
      wb.setLeftTab("native");
      wb.setCenterMode("native");
      if (target.session) native.selectSession(target.session);
      if (target.eventId) {
        native.selectEvent(target.eventId);
        const matchedEvent = native.events.find((ev) => ev.id === target.eventId);
        if (matchedEvent) {
          if (!target.session) {
            native.selectSession(getNativeSessionKey(matchedEvent));
          }
        } else {
          void apiClient
            .fetchNativeEventDetail(token, target.eventId)
            .then((res) => {
              const curNative = useNativeActivityStore.getState();
              curNative.upsertNativeEvent(res.event);
              curNative.selectSession(target.session || getNativeSessionKey(res.event));
              curNative.setDeliveries(
                getDeliverySourceKey("native_event", res.event.id),
                res.deliveries
              );
            })
            .catch(() => {});
        }
      }
      wb.setMobileLeftOpen(false);
      return;
    }

    case "run": {
      wb.setWorkspaceMode("runs");
      wb.setPendingDrawerOpen(false);
      wb.setLeftTab("threads");
      wb.setCenterMode("controlled");
      if (target.runId) {
        openAndEnsureRunLoaded(target.runId, target.threadId);
      } else if (target.threadId) {
        useTaskStore.getState().selectThread(target.threadId);
        if (
          hasAuthenticatedSession(wb.authStatus) &&
          !useTaskStore.getState().runs.some((r) => r.thread_id === target.threadId)
        ) {
          void apiClient
            .fetchRuns(token, { thread_id: target.threadId, limit: 50 })
            .then((res) => useTaskStore.getState().upsertRuns(res.runs))
            .catch(() => {});
        }
      }
      wb.setMobileLeftOpen(false);
      return;
    }

    default: {
      const _exhaustive: never = target;
      void _exhaustive;
    }
  }
}

export function isSwNavigateMessage(
  data: unknown
): data is { type: "ahub:navigate"; target_url: string } {
  if (typeof data !== "object" || data === null) return false;
  const candidate = data as Record<string, unknown>;
  return candidate.type === "ahub:navigate" && typeof candidate.target_url === "string";
}

export function useUrlSync(): (targetUrl: string) => void {
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
      return;
    }
    const onSwMessage = (evt: MessageEvent) => {
      if (isSwNavigateMessage(evt.data)) {
        applyTargetUrlNavigation(evt.data.target_url);
      }
    };
    navigator.serviceWorker.addEventListener("message", onSwMessage);
    return () => {
      navigator.serviceWorker.removeEventListener("message", onSwMessage);
    };
  }, []);

  return applyTargetUrlNavigation;
}
