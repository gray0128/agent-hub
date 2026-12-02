import { useCallback, useState } from "react";
import {
  closestCorners,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
  KeyboardSensor,
  MouseSensor,
  pointerWithin,
  rectIntersection,
  TouchSensor,
  useSensor,
  useSensors
} from "@dnd-kit/core";
import { arrayMove, sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { apiClient, ApiClientError } from "@/lib/api-client";
import {
  reorderQueuedRunsWithRollback,
  reorderThreadsWithRollback
} from "@/lib/session-sync";
import { pickWorkspace } from "@/lib/workbench-actions";
import {
  type BoardKanbanColumnStatus,
  compareTopicsKanban,
  useBoardStore
} from "@/stores/board-store";
import { useTaskStore } from "@/stores/task-store";
import { hasAuthenticatedSession, useWorkbenchStore } from "@/stores/workbench-store";
import type { BoardTopic } from "@/types";

function isKanbanColumnStatus(value: unknown): value is BoardKanbanColumnStatus {
  return value === "todo" || value === "in_progress" || value === "blocked" || value === "done";
}

export const boardAwareCollisionDetection: CollisionDetection = (args) => {
  const activeType = args.active.data.current?.type;
  if (activeType === "board-topic") {
    const boardArgs = {
      ...args,
      droppableContainers: args.droppableContainers.filter((c) => {
        const idStr = String(c.id);
        return idStr.startsWith("board-topic:") || idStr.startsWith("board-col:");
      })
    };
    const pointerHits = pointerWithin(boardArgs);
    const cardHits = pointerHits.filter((c) => String(c.id).startsWith("board-topic:"));
    if (cardHits.length > 0) {
      return cardHits;
    }
    const colHits = pointerHits.filter((c) => String(c.id).startsWith("board-col:"));
    if (colHits.length > 0) {
      return colHits;
    }
    return closestCorners(boardArgs);
  }
  return rectIntersection(args);
};

export function useWorkbenchDnd() {
  const [dragLabel, setDragLabel] = useState<string | null>(null);
  const [isDraggingBoardTopic, setIsDraggingBoardTopic] = useState(false);

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 220, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const handleDragStart = useCallback((event: DragStartEvent) => {
    const data = event.active.data.current as
      | {
          type?: string;
          nodeId?: string;
          workdir?: string;
          threadId?: string;
          runId?: string;
          topicId?: string;
        }
      | undefined;
    if (data?.type === "board-topic" && data.topicId) {
      const t = useBoardStore.getState().topics.find((item) => item.id === data.topicId);
      setDragLabel(t?.title || data.topicId);
      setIsDraggingBoardTopic(true);
    } else if (data?.type === "workspace" && data.workdir) {
      const key = data.workdir.split("/").pop() || data.workdir;
      setDragLabel(`${data.nodeId ?? "node"}:${key}`);
    } else if (data?.type === "queued" && data.runId) {
      setDragLabel(`队列 ${data.runId}`);
    } else if (data?.type === "thread" && data.threadId) {
      const t = useTaskStore.getState().threads.find((item) => item.id === data.threadId);
      setDragLabel(t?.title || t?.project_key || data.threadId);
    } else {
      setDragLabel(null);
    }
  }, []);

  const handleDragCancel = useCallback(() => {
    setDragLabel(null);
    setIsDraggingBoardTopic(false);
  }, []);

  const handleDragEnd = useCallback((event: DragEndEvent) => {
    setDragLabel(null);
    setIsDraggingBoardTopic(false);
    const { active, over } = event;
    if (!over) return;

    const wb = useWorkbenchStore.getState();
    const hasSession = hasAuthenticatedSession(wb.authStatus);
    const token = wb.token;
    const activeData = active.data.current as
      | {
          type?: string;
          nodeId?: string;
          workdir?: string;
          threadId?: string;
          runId?: string;
          topicId?: string;
          channel?: string;
        }
      | undefined;

    if (activeData?.type === "board-topic" && activeData.topicId) {
      const board = useBoardStore.getState();
      const selectedBoardChannel = board.selectedChannel;
      const boardTopics = board.topics;
      if (selectedBoardChannel === null) return;
      const activeTopic = boardTopics.find((t) => t.id === activeData.topicId);
      if (!activeTopic || activeTopic.channel !== selectedBoardChannel) return;

      const overData = over.data.current as
        | { type?: string; status?: unknown; topicId?: string }
        | undefined;

      let targetStatus: BoardKanbanColumnStatus | null = null;
      if (overData?.type === "board-column" && isKanbanColumnStatus(overData.status)) {
        targetStatus = overData.status;
      } else if (overData?.type === "board-topic" && overData.topicId) {
        const overTopic = boardTopics.find((t) => t.id === overData.topicId);
        if (overTopic && isKanbanColumnStatus(overTopic.status)) {
          targetStatus = overTopic.status;
        } else if (isKanbanColumnStatus(overData.status)) {
          targetStatus = overData.status;
        }
      }
      if (!targetStatus) return;

      let orderedTopics: BoardTopic[];
      if (activeTopic.status === targetStatus) {
        const colTopics = boardTopics
          .filter((t) => t.channel === activeTopic.channel && t.status === targetStatus)
          .sort(compareTopicsKanban);
        const pinnedCol = colTopics.filter((t) => Boolean(t.pinned));
        const unpinnedCol = colTopics.filter((t) => !t.pinned);
        const activeGroup = activeTopic.pinned ? pinnedCol : unpinnedCol;
        const oldIdx = activeGroup.findIndex((t) => t.id === activeTopic.id);
        if (oldIdx < 0) return;

        let newIdx: number;
        if (overData?.type === "board-topic" && overData.topicId) {
          const overTopic = colTopics.find((t) => t.id === overData.topicId);
          if (!overTopic || Boolean(overTopic.pinned) !== Boolean(activeTopic.pinned)) {
            return;
          }
          newIdx = activeGroup.findIndex((t) => t.id === overTopic.id);
        } else {
          newIdx = activeGroup.length - 1;
        }
        if (newIdx < 0 || oldIdx === newIdx) return;
        const movedGroup = arrayMove(activeGroup, oldIdx, newIdx);
        orderedTopics = activeTopic.pinned
          ? [...movedGroup, ...unpinnedCol]
          : [...pinnedCol, ...movedGroup];
      } else {
        const destTopics = boardTopics
          .filter(
            (t) =>
              t.channel === activeTopic.channel &&
              t.status === targetStatus &&
              t.id !== activeTopic.id
          )
          .sort(compareTopicsKanban);
        const destPinned = destTopics.filter((t) => Boolean(t.pinned));
        const destUnpinned = destTopics.filter((t) => !t.pinned);
        const nextPreviousStatus: BoardTopic["previous_status"] =
          targetStatus === "blocked"
            ? activeTopic.status === "todo" || activeTopic.status === "in_progress"
              ? activeTopic.status
              : activeTopic.previous_status
            : "";
        const movedTopic: BoardTopic = {
          ...activeTopic,
          status: targetStatus,
          previous_status: nextPreviousStatus
        };

        if (movedTopic.pinned) {
          let insertIdx = destPinned.length;
          if (overData?.type === "board-topic" && overData.topicId) {
            const foundIdx = destPinned.findIndex((t) => t.id === overData.topicId);
            if (foundIdx >= 0) {
              insertIdx = foundIdx;
            }
          }
          orderedTopics = [
            ...destPinned.slice(0, insertIdx),
            movedTopic,
            ...destPinned.slice(insertIdx),
            ...destUnpinned
          ];
        } else {
          let insertIdx = destUnpinned.length;
          if (overData?.type === "board-topic" && overData.topicId) {
            const foundIdx = destUnpinned.findIndex((t) => t.id === overData.topicId);
            if (foundIdx >= 0) {
              insertIdx = foundIdx;
            } else if (destPinned.some((t) => t.id === overData.topicId)) {
              insertIdx = 0;
            }
          }
          orderedTopics = [
            ...destPinned,
            ...destUnpinned.slice(0, insertIdx),
            movedTopic,
            ...destUnpinned.slice(insertIdx)
          ];
        }
      }

      const snapshotTopics = orderedTopics
        .map((item) => boardTopics.find((orig) => orig.id === item.id))
        .filter((item): item is BoardTopic => Boolean(item));
      const optimisticTopics = orderedTopics.map((item, idx) => ({
        ...item,
        sort_order: (idx + 1) * 100
      }));

      board.upsertTopics(optimisticTopics);
      board.selectTopic(activeTopic.id);
      board.setFocusedTopicId(activeTopic.id);

      if (hasSession) {
        void apiClient
          .reorderBoardTopics(token, {
            channel: activeTopic.channel,
            status: targetStatus,
            ordered_topic_ids: optimisticTopics.map((t) => t.id)
          })
          .then((res) => {
            useBoardStore.getState().upsertTopics(res.topics);
          })
          .catch((err) => {
            useBoardStore.getState().upsertTopics(snapshotTopics);
            useWorkbenchStore
              .getState()
              .setErrorBanner(err instanceof ApiClientError ? err.message : "看板排序保存失败");
          });
      }
      return;
    }

    if (activeData?.type === "workspace" && over.id === "composer-workdir-dropzone") {
      if (activeData.nodeId && activeData.workdir) {
        pickWorkspace(activeData.nodeId, activeData.workdir);
      }
      return;
    }

    if (activeData?.type === "thread" && activeData.threadId) {
      const overData = over.data.current as { type?: string; threadId?: string } | undefined;
      if (
        !hasSession ||
        overData?.type !== "thread" ||
        !overData.threadId ||
        activeData.threadId === overData.threadId
      ) {
        return;
      }
      const task = useTaskStore.getState();
      void reorderThreadsWithRollback({
        activeThreadId: activeData.threadId,
        overThreadId: overData.threadId,
        getThreads: () => useTaskStore.getState().threads,
        applyThreads: task.setThreads,
        restoreSortOrders: task.restoreThreadSortOrders,
        upsertThreads: task.upsertThreads,
        persistThreadOrder: (threadId, sortOrder) =>
          apiClient.patchThread(token, threadId, { sort_order: sortOrder }),
        onError: (msg) => useWorkbenchStore.getState().setErrorBanner(msg)
      });
      return;
    }

    if (activeData?.type === "queued") {
      const overData = over.data.current as
        | { type?: string; runId?: string; nodeId?: string }
        | undefined;
      if (
        !hasSession ||
        overData?.type !== "queued" ||
        !activeData.runId ||
        !overData.runId ||
        activeData.runId === overData.runId ||
        !activeData.nodeId ||
        activeData.nodeId !== overData.nodeId
      ) {
        return;
      }
      const task = useTaskStore.getState();
      void reorderQueuedRunsWithRollback({
        nodeId: activeData.nodeId,
        activeRunId: activeData.runId,
        overRunId: overData.runId,
        getRuns: () => useTaskStore.getState().runs,
        applyQueuedPriorities: task.updateQueuedPriorities,
        upsertRuns: task.upsertRuns,
        persistQueuedOrder: (nodeId, orderedRunIds) =>
          apiClient.reorderQueuedRuns(token, nodeId, orderedRunIds),
        onError: (msg) => useWorkbenchStore.getState().setErrorBanner(msg)
      });
    }
  }, []);

  return {
    sensors,
    dragLabel,
    isDraggingBoardTopic,
    handleDragStart,
    handleDragCancel,
    handleDragEnd
  };
}
