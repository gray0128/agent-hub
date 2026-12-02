import { useMemo, useState } from "react";
import { useDraggable } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  Bell,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FolderGit2,
  GitBranch,
  GripVertical,
  Layers,
  List,
  Pin,
  Plus,
  Search,
  Server,
  Tag,
  X
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { getAgentProtocol, getReadyAgentEntries } from "@/lib/capabilities";
import { cn, formatShortTime } from "@/lib/utils";
import {
  addWorkbenchLabelFilter,
  clearWorkbenchLabelFilters,
  forkThread,
  pickWorkspace,
  removeWorkbenchLabelFilter,
  selectNativeEventById,
  selectNativeSessionByKey,
  selectThreadById,
  startNewThread,
  switchLeftRailTab,
  togglePinThread
} from "@/lib/workbench-actions";
import { useFleetStore } from "@/stores/fleet-store";
import {
  getNativeSessionKey,
  groupNativeSessions,
  useNativeActivityStore
} from "@/stores/native-activity-store";
import { useTaskStore } from "@/stores/task-store";
import {
  type LeftRailTab,
  MAX_LABEL_FILTERS,
  parseLabelFilterKv,
  useWorkbenchStore
} from "@/stores/workbench-store";
import type {
  AgentProtocol,
  RunRecord,
  RunStatus,
  ThreadRecord,
  WorkspaceEntry
} from "@/types";
import { NodeStatusDot } from "./StatusBadge";

type ThreadFilterMode = "all" | "active" | "needs_approval";

function statusDotClass(status?: RunStatus): string {
  switch (status) {
    case "running":
    case "claimed":
      return "bg-[var(--status-running)] animate-pulse";
    case "needs_approval":
      return "bg-[var(--status-approval)]";
    case "failed":
      return "bg-[var(--status-failed)]";
    case "done":
      return "bg-[var(--status-done)]";
    case "waiting":
      return "bg-muted-foreground/60";
    case "queued":
    case "cancelled":
    default:
      return "bg-muted-foreground/50";
  }
}

function statusShortLabel(status?: RunStatus): string | null {
  switch (status) {
    case "running":
    case "claimed":
      return "执行中";
    case "needs_approval":
      return "待审批";
    case "waiting":
      return "等待中";
    case "queued":
      return "排队";
    case "failed":
      return "失败";
    default:
      return null;
  }
}

function DraggableWorkspaceChip({
  nodeId,
  ws,
  active,
  disableDrag = false,
  onSelect
}: {
  nodeId: string;
  ws: WorkspaceEntry;
  active: boolean;
  disableDrag?: boolean;
  onSelect: () => void;
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `ws:${nodeId}:${ws.path}`,
    data: { type: "workspace", nodeId, workdir: ws.path },
    disabled: disableDrag
  });

  return (
    <button
      ref={setNodeRef}
      type="button"
      onClick={onSelect}
      {...(disableDrag ? {} : listeners)}
      {...(disableDrag ? {} : attributes)}
      data-testid={`workspace-chip-${nodeId}-${ws.key}`}
      title={disableDrag ? `${ws.path}（点击选中）` : `${ws.path}（点击选中或拖拽至派发台）`}
      className={cn(
        "inline-flex min-h-11 md:min-h-0 max-w-full items-center gap-1 rounded-[5px] border px-2.5 md:px-2 py-1 text-xs md:text-[11px] font-mono transition-[color,background-color,border-color] duration-150 cursor-pointer",
        active
          ? "border-[var(--status-running)] bg-[var(--status-running)]/12 text-foreground"
          : "border-border bg-background/60 text-muted-foreground hover:border-foreground/30 hover:text-foreground",
        isDragging && "opacity-40"
      )}
    >
      <FolderGit2 className="h-3 w-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
      <span className="truncate max-w-[150px]">{ws.key}</span>
    </button>
  );
}

function SortableThreadRow({
  thread,
  agentProtocol,
  latestRunStatus,
  selected,
  onSelect,
  onTogglePin,
  onFork
}: {
  thread: ThreadRecord;
  agentProtocol?: AgentProtocol;
  latestRunStatus?: RunStatus;
  selected: boolean;
  onSelect: () => void;
  onTogglePin: () => void;
  onFork: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: `thread:${thread.id}`,
    data: { type: "thread", threadId: thread.id, pinned: thread.pinned }
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition
  };

  const stateHint = statusShortLabel(latestRunStatus);

  return (
    <div
      ref={setNodeRef}
      style={style}
      data-testid={`thread-item-${thread.id}`}
      className={cn(
        "group flex items-start gap-1.5 border-b border-border px-2.5 py-2 transition-colors duration-150",
        selected
          ? "border-l-2 border-l-[var(--status-running)] bg-accent/80 pl-2"
          : "hover:bg-accent/40",
        isDragging && "opacity-40"
      )}
    >
      {/* 1st button child: drag handle (must remain 1st <button> for CDP eval selector) */}
      <button
        type="button"
        aria-label="拖拽排序会话"
        {...attributes}
        {...listeners}
        className="touch-none inline-flex h-11 w-8 md:mt-0.5 md:h-6 md:w-5 shrink-0 items-center justify-center rounded text-muted-foreground/60 hover:text-foreground cursor-grab active:cursor-grabbing"
      >
        <GripVertical className="h-4 w-4 md:h-3.5 md:w-3.5" strokeWidth={1.75} aria-hidden="true" />
      </button>

      {/* 2nd button child: select thread (must remain 2nd <button> for CDP eval selector) */}
      <button
        type="button"
        onClick={onSelect}
        className="min-h-11 py-1 md:min-h-0 md:py-0 min-w-0 flex-1 text-left cursor-pointer"
      >
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn("h-2 w-2 shrink-0 rounded-full", statusDotClass(latestRunStatus))}
              aria-hidden="true"
            />
            <span className="truncate text-xs font-medium text-foreground">
              {thread.title || thread.project_key || thread.id}
            </span>
          </div>
          <span className="shrink-0 text-[10px] text-muted-foreground tabular-nums">
            {formatShortTime(thread.updated_at)}
          </span>
        </div>
        <div className="mt-0.5 flex items-center justify-between gap-1.5 text-[11px] font-mono text-muted-foreground">
          <span className="inline-flex min-w-0 items-center gap-1 truncate">
            <span className="truncate">
              {thread.node_id} / {thread.project_key} · {thread.agent}
            </span>
            {agentProtocol === "acp" ? (
              <span className="shrink-0 rounded-[3px] border border-border bg-muted/60 px-1 py-px text-[9px] font-medium uppercase tracking-wider text-muted-foreground">
                ACP
              </span>
            ) : null}
          </span>
          {stateHint ? (
            <span
              className={cn(
                "shrink-0 font-sans text-[10px] font-medium",
                latestRunStatus === "needs_approval" && "text-[var(--status-approval)]",
                (latestRunStatus === "running" || latestRunStatus === "claimed") && "text-[var(--status-running)]",
                latestRunStatus === "failed" && "text-[var(--status-failed)]"
              )}
            >
              {stateHint}
            </span>
          ) : null}
        </div>
      </button>

      <div className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          onClick={onTogglePin}
          aria-label={thread.pinned ? "取消置顶会话" : "置顶会话"}
          title={thread.pinned ? "取消置顶" : "置顶会话"}
          className={cn(
            "inline-flex h-11 w-11 md:h-7 md:w-7 items-center justify-center rounded-[5px] transition-colors duration-150 cursor-pointer",
            thread.pinned
              ? "text-[var(--status-approval)] bg-[var(--status-approval)]/10"
              : "text-muted-foreground hover:bg-accent hover:text-foreground"
          )}
        >
          <Pin className="h-4 w-4 md:h-3.5 md:w-3.5" strokeWidth={1.75} aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={onFork}
          aria-label="分叉会话"
          title="分叉会话"
          className="inline-flex h-11 w-11 md:h-7 md:w-7 items-center justify-center rounded-[5px] text-muted-foreground hover:bg-accent hover:text-foreground transition-colors duration-150 cursor-pointer"
        >
          <GitBranch className="h-4 w-4 md:h-3.5 md:w-3.5" strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

export interface FleetThreadsPaneProps {
  inDrawer?: boolean;
}

export function FleetThreadsPane({ inDrawer = false }: FleetThreadsPaneProps) {
  const { nodes, selectedNodeId, onSelectNode } = useFleetStore(
    useShallow((s) => ({
      nodes: s.nodes,
      selectedNodeId: s.selectedNodeId,
      onSelectNode: s.selectNode
    }))
  );
  const { threads, runs, selectedThreadId } = useTaskStore(
    useShallow((s) => ({
      threads: s.threads,
      runs: s.runs,
      selectedThreadId: s.selectedThreadId
    }))
  );
  const {
    activeWorkdir,
    activeTargetNodeId,
    threadQuery,
    canViewNative,
    leftTab,
    labelFilters,
    labelMatchedRunIds,
    labelFilterLoading,
    labelFilterError,
    onThreadQueryChange
  } = useWorkbenchStore(
    useShallow((s) => ({
      activeWorkdir: s.composer.workdir,
      activeTargetNodeId: s.composer.nodeId,
      threadQuery: s.threadQuery,
      canViewNative: s.authScope === "admin",
      leftTab: s.leftTab,
      labelFilters: s.labelFilters,
      labelMatchedRunIds: s.labelMatchedRunIds,
      labelFilterLoading: s.labelFilterLoading,
      labelFilterError: s.labelFilterError,
      onThreadQueryChange: s.setThreadQuery
    }))
  );
  const {
    nativeEvents,
    openInteractionCount,
    selectedNativeSessionKey,
    selectedNativeEventId,
    nativeViewMode,
    nativeFilterMode,
    nativeOnlySelectedNode,
    nativeSearchQuery,
    onNativeViewModeChange,
    onNativeFilterModeChange,
    onNativeOnlySelectedNodeChange,
    onNativeSearchQueryChange
  } = useNativeActivityStore(
    useShallow((s) => ({
      nativeEvents: s.events,
      openInteractionCount: s.openInteractionCount,
      selectedNativeSessionKey: s.selectedSessionKey,
      selectedNativeEventId: s.selectedEventId,
      nativeViewMode: s.viewMode,
      nativeFilterMode: s.filterMode,
      nativeOnlySelectedNode: s.onlySelectedNode,
      nativeSearchQuery: s.searchQuery,
      onNativeViewModeChange: s.setViewMode,
      onNativeFilterModeChange: s.setFilterMode,
      onNativeOnlySelectedNodeChange: s.setOnlySelectedNode,
      onNativeSearchQueryChange: s.setSearchQuery
    }))
  );

  const onLeftTabChange = switchLeftRailTab;
  const onSelectNativeSession = selectNativeSessionByKey;
  const onSelectNativeEvent = selectNativeEventById;
  const onAddLabelFilter = addWorkbenchLabelFilter;
  const onRemoveLabelFilter = removeWorkbenchLabelFilter;
  const onClearLabelFilters = clearWorkbenchLabelFilters;
  const onPickWorkspace = pickWorkspace;
  const onSelectThread = selectThreadById;
  const onNewThread = startNewThread;
  const onTogglePinThread = togglePinThread;
  const onForkThread = forkThread;

  const labelMatchedThreadIds = useMemo(() => {
    if (labelMatchedRunIds === null) return null;
    const matched = new Set<string>();
    for (const r of runs) {
      if (labelMatchedRunIds.has(r.id)) {
        matched.add(r.thread_id);
      }
    }
    return matched;
  }, [labelMatchedRunIds, runs]);
  const [collapsedNodes, setCollapsedNodes] = useState<Record<string, boolean>>({});
  const [statusFilter, setStatusFilter] = useState<ThreadFilterMode>("all");
  const [onlySelectedNode, setOnlySelectedNode] = useState(false);
  const [labelDraft, setLabelDraft] = useState("");
  const [localLabelError, setLocalLabelError] = useState<string | null>(null);
  const effectiveLabelError = localLabelError ?? labelFilterError ?? null;

  const nodesById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const latestRunByThread = useMemo(() => {
    const map = new Map<string, RunRecord>();
    for (const run of runs) {
      const prev = map.get(run.thread_id);
      if (!prev || run.created_at > prev.created_at) {
        map.set(run.thread_id, run);
      }
    }
    return map;
  }, [runs]);

  const { activeCount, approvalCount } = useMemo(() => {
    let active = 0;
    let approval = 0;
    for (const t of threads) {
      const st = latestRunByThread.get(t.id)?.status;
      if (st === "needs_approval") {
        approval += 1;
        active += 1;
      } else if (st === "running" || st === "claimed" || st === "queued" || st === "waiting") {
        active += 1;
      }
    }
    return { activeCount: active, approvalCount: approval };
  }, [latestRunByThread, threads]);

  const filteredThreads = useMemo(() => {
    const q = threadQuery.trim().toLowerCase();
    return threads.filter((t) => {
      if (labelMatchedThreadIds !== null && !labelMatchedThreadIds.has(t.id)) {
        return false;
      }
      if (onlySelectedNode && selectedNodeId && t.node_id !== selectedNodeId) {
        return false;
      }
      const st = latestRunByThread.get(t.id)?.status;
      if (statusFilter === "active") {
        if (
          st !== "running" &&
          st !== "claimed" &&
          st !== "queued" &&
          st !== "waiting" &&
          st !== "needs_approval"
        ) {
          return false;
        }
      } else if (statusFilter === "needs_approval") {
        if (st !== "needs_approval") {
          return false;
        }
      }
      if (!q) return true;
      return (
        t.title.toLowerCase().includes(q) ||
        t.node_id.toLowerCase().includes(q) ||
        t.project_key.toLowerCase().includes(q) ||
        t.agent.toLowerCase().includes(q)
      );
    });
  }, [
    labelMatchedThreadIds,
    latestRunByThread,
    onlySelectedNode,
    selectedNodeId,
    statusFilter,
    threadQuery,
    threads
  ]);

  const onlineNodeCount = useMemo(
    () => nodes.filter((n) => n.status === "online").length,
    [nodes]
  );
  const totalWorkspaceCount = useMemo(
    () => nodes.reduce((sum, n) => sum + n.workspaces.length, 0),
    [nodes]
  );
  const nodesWithWorkspaces = useMemo(
    () => nodes.filter((n) => n.workspaces.length > 0),
    [nodes]
  );
  const hasExpandedNode = nodesWithWorkspaces.some((n) => !collapsedNodes[n.id]);
  const hasActiveFilter = Boolean(
    threadQuery.trim() || statusFilter !== "all" || onlySelectedNode || labelFilters.length > 0
  );

  const filteredNativeEvents = useMemo(() => {
    const q = nativeSearchQuery.trim().toLowerCase();
    return nativeEvents.filter((ev) => {
      if (nativeOnlySelectedNode && selectedNodeId && ev.node_id !== selectedNodeId) {
        return false;
      }
      if (nativeFilterMode === "unacked" && ev.attention_state !== "open") {
        return false;
      }
      if (
        nativeFilterMode === "failed" &&
        ev.notify_status !== "failed" &&
        ev.notify_status !== "partial"
      ) {
        return false;
      }
      if (!q) return true;
      return (
        ev.title.toLowerCase().includes(q) ||
        ev.summary.toLowerCase().includes(q) ||
        ev.node_id.toLowerCase().includes(q) ||
        ev.agent.toLowerCase().includes(q) ||
        ev.workdir.toLowerCase().includes(q) ||
        ev.native_session_id.toLowerCase().includes(q)
      );
    });
  }, [nativeEvents, nativeFilterMode, nativeOnlySelectedNode, nativeSearchQuery, selectedNodeId]);

  const nativeSessions = useMemo(
    () => groupNativeSessions(filteredNativeEvents),
    [filteredNativeEvents]
  );

  const nativeFailedCount = useMemo(
    () =>
      nativeEvents.filter((ev) => ev.notify_status === "failed" || ev.notify_status === "partial")
        .length,
    [nativeEvents]
  );

  const hasNativeFilter = Boolean(
    nativeSearchQuery.trim() || nativeFilterMode !== "all" || nativeOnlySelectedNode
  );

  return (
    <aside
      aria-label="节点与会话列表"
      data-testid="fleet-threads-pane"
      className="relative flex h-full flex-col bg-surface-elevated overflow-hidden"
    >
      <Tabs
        value={leftTab}
        onValueChange={(v) => onLeftTabChange(v as LeftRailTab)}
        className="flex h-full flex-col overflow-hidden"
      >
        <div className="shrink-0 space-y-1.5 border-b border-border px-2.5 py-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">工作区导航</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onNewThread}
              data-testid="new-thread-btn"
              className={cn(
                "shrink-0 px-2.5 md:px-2 text-xs md:text-[11px]",
                inDrawer ? "min-h-11" : "min-h-11 md:min-h-0 md:h-7"
              )}
            >
              <Plus className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
              新建会话
            </Button>
          </div>

          <TabsList
            className={cn(
              "grid w-full p-0.5",
              canViewNative ? "grid-cols-3" : "grid-cols-2",
              inDrawer ? "h-auto min-h-12" : "h-auto min-h-12 md:min-h-0 md:h-8"
            )}
          >
            <TabsTrigger
              value="threads"
              data-testid="fleet-tab-threads"
              className="min-h-11 md:min-h-0 gap-1 px-1.5 text-xs md:text-[11px] tabular-nums"
            >
              <span>受控会话</span>
              <span className="inline-block min-w-[1.1rem] rounded px-0.5 text-center text-[10px] leading-tight text-muted-foreground tabular-nums">
                {threads.length}
              </span>
            </TabsTrigger>
            {canViewNative ? (
              <TabsTrigger
                value="native"
                data-testid="fleet-tab-native"
                className="min-h-11 md:min-h-0 gap-1 px-1.5 text-xs md:text-[11px] tabular-nums"
              >
                <span>原生活动</span>
                {openInteractionCount > 0 ? (
                  <span
                    data-testid="fleet-native-open-badge"
                    className="inline-block min-w-[1.1rem] rounded bg-[var(--status-approval)]/15 px-1 text-center text-[10px] font-medium leading-tight text-[var(--status-approval)] tabular-nums"
                  >
                    {openInteractionCount}
                  </span>
                ) : null}
              </TabsTrigger>
            ) : null}
            <TabsTrigger
              value="nodes"
              data-testid="fleet-tab-nodes"
              className="min-h-11 md:min-h-0 gap-1 px-1.5 text-xs md:text-[11px] tabular-nums"
            >
              <span>节点</span>
              <span className="inline-block min-w-[1.1rem] rounded px-0.5 text-center text-[10px] leading-tight text-muted-foreground tabular-nums">
                {onlineNodeCount}/{nodes.length}
              </span>
            </TabsTrigger>
          </TabsList>
        </div>

        {/* Tab 1: Threads (search + status filter + sortable list) */}
        <TabsContent value="threads" className="mt-0 min-h-0 flex-1 flex flex-col overflow-hidden">
          <div className="shrink-0 space-y-1.5 border-b border-border px-2.5 py-2">
            <div className="relative flex items-center">
              <Search
                className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground"
                strokeWidth={1.75}
                aria-hidden="true"
              />
              <Input
                aria-label="筛选会话"
                data-testid="thread-search-input"
                value={threadQuery}
                onChange={(e) => onThreadQueryChange(e.target.value)}
                placeholder="搜索会话标题、节点或目录..."
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="search"
                className="pl-8"
              />
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!labelDraft) {
                  setLocalLabelError("请输入 key=value 格式标签");
                  return;
                }
                const parsed = parseLabelFilterKv(labelDraft);
                if (!parsed.ok) {
                  setLocalLabelError(parsed.error);
                  return;
                }
                if (labelFilters.length >= MAX_LABEL_FILTERS && !labelFilters.includes(parsed.kv)) {
                  setLocalLabelError(`最多同时筛选 ${MAX_LABEL_FILTERS} 个标签`);
                  return;
                }
                setLocalLabelError(null);
                const added = onAddLabelFilter ? onAddLabelFilter(parsed.kv) : true;
                if (added) {
                  setLabelDraft("");
                }
              }}
              className="flex items-center gap-1.5"
            >
              <div className="relative flex min-w-0 flex-1 items-center">
                <Tag
                  className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <Input
                  aria-label="按标签筛选任务"
                  data-testid="thread-label-filter-input"
                  value={labelDraft}
                  onChange={(e) => {
                    setLabelDraft(e.target.value);
                    if (localLabelError) setLocalLabelError(null);
                  }}
                  placeholder="按标签筛选 (k=v)..."
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="search"
                  className="pl-8 font-mono"
                />
              </div>
              <Button
                type="submit"
                size="sm"
                variant="outline"
                data-testid="thread-label-filter-apply"
                disabled={labelFilterLoading}
                className="min-h-11 min-w-11 md:min-h-0 md:min-w-0 md:h-8 shrink-0 px-2.5 md:px-2 text-xs md:text-[11px]"
              >
                筛选
              </Button>
            </form>

            {effectiveLabelError ? (
              <p
                role="alert"
                data-testid="thread-label-filter-error"
                className="text-[11px] text-[var(--status-failed)] text-pretty"
              >
                {effectiveLabelError}
              </p>
            ) : null}

            {labelFilters.length > 0 ? (
              <div
                data-testid="active-label-filters"
                className="flex flex-wrap items-center gap-1"
              >
                {labelFilters.map((kv) => (
                  <button
                    key={kv}
                    type="button"
                    data-testid={`active-label-filter-${kv}`}
                    onClick={() => {
                      setLocalLabelError(null);
                      onRemoveLabelFilter?.(kv);
                    }}
                    title={`移除标签筛选：${kv}`}
                    className="inline-flex min-h-11 min-w-11 md:min-h-0 md:min-w-0 md:h-6 max-w-full items-center gap-1 rounded-[4px] border border-[var(--status-running)]/50 bg-[var(--status-running)]/12 px-2.5 md:px-2 font-mono text-xs md:text-[10px] text-foreground transition-[color,background-color,border-color] duration-150 hover:bg-[var(--status-running)]/20 cursor-pointer"
                  >
                    <span className="truncate">{kv}</span>
                    <X className="h-3 w-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                  </button>
                ))}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                aria-pressed={statusFilter === "all"}
                onClick={() => setStatusFilter("all")}
                className={cn(
                  "inline-flex min-h-11 px-2.5 md:min-h-0 md:h-6 md:px-2 items-center rounded-[4px] border text-xs md:text-[10px] font-medium transition-colors duration-150 cursor-pointer tabular-nums",
                  statusFilter === "all"
                    ? "border-[var(--status-running)]/50 bg-[var(--status-running)]/12 text-foreground"
                    : "border-border bg-background/50 text-muted-foreground hover:text-foreground"
                )}
              >
                全部 {threads.length}
              </button>
              <button
                type="button"
                aria-pressed={statusFilter === "active"}
                onClick={() => setStatusFilter((prev) => (prev === "active" ? "all" : "active"))}
                className={cn(
                  "inline-flex min-h-11 px-2.5 md:min-h-0 md:h-6 md:px-2 items-center rounded-[4px] border text-xs md:text-[10px] font-medium transition-colors duration-150 cursor-pointer tabular-nums",
                  statusFilter === "active"
                    ? "border-[var(--status-running)]/50 bg-[var(--status-running)]/12 text-foreground"
                    : "border-border bg-background/50 text-muted-foreground hover:text-foreground"
                )}
              >
                进行中 {activeCount}
              </button>
              <button
                type="button"
                aria-pressed={statusFilter === "needs_approval"}
                onClick={() =>
                  setStatusFilter((prev) => (prev === "needs_approval" ? "all" : "needs_approval"))
                }
                className={cn(
                  "inline-flex min-h-11 px-2.5 md:min-h-0 md:h-6 md:px-2 items-center rounded-[4px] border text-xs md:text-[10px] font-medium transition-colors duration-150 cursor-pointer tabular-nums",
                  statusFilter === "needs_approval"
                    ? "border-[var(--status-approval)]/60 bg-[var(--status-approval)]/15 text-[var(--status-approval)]"
                    : "border-border bg-background/50 text-muted-foreground hover:text-foreground"
                )}
              >
                待审批 {approvalCount}
              </button>
              {selectedNodeId ? (
                <button
                  type="button"
                  aria-pressed={onlySelectedNode}
                  onClick={() => setOnlySelectedNode((prev) => !prev)}
                  className={cn(
                    "ml-auto inline-flex min-h-11 px-2.5 md:min-h-0 md:h-6 md:px-2 items-center rounded-[4px] border text-xs md:text-[10px] font-mono transition-colors duration-150 cursor-pointer",
                    onlySelectedNode
                      ? "border-foreground/40 bg-accent text-foreground"
                      : "border-border bg-background/50 text-muted-foreground hover:text-foreground"
                  )}
                >
                  仅 {selectedNodeId}
                </button>
              ) : null}
            </div>
          </div>

          <div className="relative min-h-0 flex-1 overflow-y-auto">
            {filteredThreads.length === 0 ? (
              <div className="space-y-2 px-3 py-6 text-center text-xs text-muted-foreground text-pretty">
                <p>
                  {hasActiveFilter
                    ? "当前筛选条件下没有匹配的会话或任务。尝试清除节点或状态筛选条件。"
                    : "暂无历史会话"}
                </p>
                {hasActiveFilter ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      onThreadQueryChange("");
                      setStatusFilter("all");
                      setOnlySelectedNode(false);
                      setLabelDraft("");
                      setLocalLabelError(null);
                      onClearLabelFilters?.();
                    }}
                    className="min-h-11 md:min-h-0 md:h-7"
                  >
                    清除筛选
                  </Button>
                ) : null}
              </div>
            ) : (
              <SortableContext
                items={filteredThreads.map((t) => `thread:${t.id}`)}
                strategy={verticalListSortingStrategy}
              >
                {filteredThreads.map((thread) => (
                  <SortableThreadRow
                    key={thread.id}
                    thread={thread}
                    agentProtocol={getAgentProtocol(nodesById.get(thread.node_id), thread.agent)}
                    latestRunStatus={latestRunByThread.get(thread.id)?.status}
                    selected={selectedThreadId === thread.id}
                    onSelect={() => onSelectThread(thread.id)}
                    onTogglePin={() => onTogglePinThread(thread)}
                    onFork={() => onForkThread(thread)}
                  />
                ))}
              </SortableContext>
            )}
          </div>
        </TabsContent>

        {/* Tab 2 (admin): Native Activity (session-grouped or flat chronological stream) */}
        {canViewNative ? (
          <TabsContent value="native" className="mt-0 min-h-0 flex-1 flex flex-col overflow-hidden">
            <div className="shrink-0 space-y-1.5 border-b border-border px-2.5 py-2">
              <div className="flex items-center gap-1.5">
                <div className="relative flex flex-1 items-center">
                  <Search
                    className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  <Input
                    aria-label="筛选原生活动"
                    data-testid="native-search-input"
                    value={nativeSearchQuery}
                    onChange={(e) => onNativeSearchQueryChange?.(e.target.value)}
                    placeholder="搜索标题、摘要、节点或目录..."
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    enterKeyHint="search"
                    className="pl-8"
                  />
                </div>
                <button
                  type="button"
                  data-testid="native-view-mode-toggle"
                  onClick={() =>
                    onNativeViewModeChange?.(nativeViewMode === "sessions" ? "timeline" : "sessions")
                  }
                  title={nativeViewMode === "sessions" ? "切换为按时间平铺流" : "切换为按会话聚合"}
                  className="inline-flex min-h-11 md:min-h-0 md:h-8 shrink-0 items-center gap-1 rounded-[5px] border border-border bg-background/70 px-2.5 md:px-2 text-xs md:text-[11px] font-medium text-foreground hover:bg-accent cursor-pointer"
                >
                  {nativeViewMode === "sessions" ? (
                    <>
                      <Layers className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                      按会话
                    </>
                  ) : (
                    <>
                      <List className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                      平铺流
                    </>
                  )}
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  data-testid="native-filter-all"
                  aria-pressed={nativeFilterMode === "all"}
                  onClick={() => onNativeFilterModeChange?.("all")}
                  className={cn(
                    "inline-flex min-h-11 px-2.5 md:min-h-0 md:h-6 md:px-2 items-center rounded-[4px] border text-xs md:text-[10px] font-medium transition-colors duration-150 cursor-pointer tabular-nums",
                    nativeFilterMode === "all"
                      ? "border-[var(--status-running)]/50 bg-[var(--status-running)]/12 text-foreground"
                      : "border-border bg-background/50 text-muted-foreground hover:text-foreground"
                  )}
                >
                  全部 {nativeEvents.length}
                </button>
                <button
                  type="button"
                  data-testid="native-filter-unacked"
                  aria-pressed={nativeFilterMode === "unacked"}
                  onClick={() =>
                    onNativeFilterModeChange?.(
                      nativeFilterMode === "unacked" ? "all" : "unacked"
                    )
                  }
                  className={cn(
                    "inline-flex min-h-11 px-2.5 md:min-h-0 md:h-6 md:px-2 items-center rounded-[4px] border text-xs md:text-[10px] font-medium transition-colors duration-150 cursor-pointer tabular-nums",
                    nativeFilterMode === "unacked"
                      ? "border-[var(--status-approval)]/60 bg-[var(--status-approval)]/15 text-[var(--status-approval)]"
                      : "border-border bg-background/50 text-muted-foreground hover:text-foreground"
                  )}
                >
                  待互动 {openInteractionCount}
                </button>
                <button
                  type="button"
                  data-testid="native-filter-failed"
                  aria-pressed={nativeFilterMode === "failed"}
                  onClick={() =>
                    onNativeFilterModeChange?.(nativeFilterMode === "failed" ? "all" : "failed")
                  }
                  className={cn(
                    "inline-flex min-h-11 px-2.5 md:min-h-0 md:h-6 md:px-2 items-center rounded-[4px] border text-xs md:text-[10px] font-medium transition-colors duration-150 cursor-pointer tabular-nums",
                    nativeFilterMode === "failed"
                      ? "border-[var(--status-failed)]/60 bg-[var(--status-failed)]/15 text-[var(--status-failed)]"
                      : "border-border bg-background/50 text-muted-foreground hover:text-foreground"
                  )}
                >
                  投递失败 {nativeFailedCount}
                </button>
                {selectedNodeId ? (
                  <button
                    type="button"
                    data-testid="native-filter-node"
                    aria-pressed={nativeOnlySelectedNode}
                    onClick={() => onNativeOnlySelectedNodeChange?.(!nativeOnlySelectedNode)}
                    className={cn(
                      "ml-auto inline-flex min-h-11 px-2.5 md:min-h-0 md:h-6 md:px-2 items-center rounded-[4px] border text-xs md:text-[10px] font-mono transition-colors duration-150 cursor-pointer",
                      nativeOnlySelectedNode
                        ? "border-foreground/40 bg-accent text-foreground"
                        : "border-border bg-background/50 text-muted-foreground hover:text-foreground"
                    )}
                  >
                    仅 {selectedNodeId}
                  </button>
                ) : null}
              </div>
            </div>

            <div className="relative min-h-0 flex-1 overflow-y-auto divide-y divide-border">
              {filteredNativeEvents.length === 0 ? (
                <div className="space-y-2 px-3 py-6 text-center text-xs text-muted-foreground text-pretty">
                  <p>
                    {hasNativeFilter
                      ? "当前筛选条件下没有匹配的原生活动记录。尝试切换筛选条件或清除搜索关键字。"
                      : "暂无本地原生会话记录。请在节点 `node.json` 中启用 `native_notify.enabled` 并安装官方 Hook。"}
                  </p>
                  {hasNativeFilter ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        onNativeSearchQueryChange?.("");
                        onNativeFilterModeChange?.("all");
                        onNativeOnlySelectedNodeChange?.(false);
                      }}
                      className="min-h-11 md:min-h-0 md:h-7"
                    >
                      清除筛选
                    </Button>
                  ) : null}
                </div>
              ) : nativeViewMode === "sessions" ? (
                nativeSessions.map((group) => {
                  const isSelected = selectedNativeSessionKey === group.sessionKey;
                  const dirTail = group.workdir.split("/").filter(Boolean).pop() || group.workdir;
                  return (
                    <button
                      key={group.sessionKey}
                      type="button"
                      data-testid={`native-session-item-${group.sessionKey}`}
                      onClick={() => onSelectNativeSession?.(group.sessionKey)}
                      className={cn(
                        "min-h-11 md:min-h-0 w-full px-3 py-2.5 md:py-2 text-left transition-colors duration-150 cursor-pointer",
                        isSelected
                          ? "border-l-2 border-l-[var(--status-running)] bg-accent/80 pl-2.5"
                          : "hover:bg-accent/40"
                      )}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span
                            className={cn(
                              "h-2 w-2 shrink-0 rounded-full",
                              group.openInteractionCount > 0
                                ? "bg-[var(--status-approval)]"
                                : group.failedDeliveryCount > 0
                                  ? "bg-[var(--status-failed)]"
                                  : "bg-[var(--status-done)]"
                            )}
                            aria-hidden="true"
                          />
                          <span className="truncate text-xs font-medium text-foreground">
                            {group.latestEvent.title || dirTail || group.agent}
                          </span>
                        </div>
                        <span className="shrink-0 text-[10px] text-muted-foreground tabular-nums">
                          {formatShortTime(group.latestEvent.created_at)}
                        </span>
                      </div>

                      <div className="mt-0.5 flex items-center justify-between gap-1.5 text-[11px] font-mono text-muted-foreground">
                        <span className="min-w-0 truncate">
                          {group.nodeId} · {group.agent}
                          {dirTail ? ` / ${dirTail}` : ""}
                        </span>
                        <span className="flex shrink-0 items-center gap-1 font-sans text-[10px] tabular-nums">
                          {group.openInteractionCount > 0 ? (
                            <span className="font-medium text-[var(--status-approval)]">
                              待互动 {group.openInteractionCount}
                            </span>
                          ) : null}
                          <span className="text-muted-foreground">{group.events.length} 条</span>
                        </span>
                      </div>
                    </button>
                  );
                })
              ) : (
                filteredNativeEvents.map((ev) => {
                  const isSelected = selectedNativeEventId === ev.id;
                  const sKey = getNativeSessionKey(ev);
                  return (
                    <button
                      key={ev.id}
                      type="button"
                      data-testid={`native-timeline-item-${ev.id}`}
                      onClick={() => {
                        onSelectNativeSession?.(sKey);
                        onSelectNativeEvent?.(ev.id);
                      }}
                      className={cn(
                        "min-h-11 md:min-h-0 w-full px-3 py-2.5 md:py-2 text-left transition-colors duration-150 cursor-pointer",
                        isSelected
                          ? "border-l-2 border-l-[var(--status-running)] bg-accent/80 pl-2.5"
                          : "hover:bg-accent/40"
                      )}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          {ev.attention_state === "open" ? (
                            <Badge variant="approval" className="text-[10px]">
                              待互动
                            </Badge>
                          ) : (
                            <Badge variant="outline" className="font-mono text-[10px]">
                              {ev.event_kind}
                            </Badge>
                          )}
                          <span className="truncate text-xs font-medium text-foreground">
                            {ev.title || ev.id}
                          </span>
                        </div>
                        <span className="shrink-0 text-[10px] text-muted-foreground tabular-nums">
                          {formatShortTime(ev.created_at)}
                        </span>
                      </div>
                      <div className="mt-0.5 flex items-center justify-between gap-1.5 text-[11px] font-mono text-muted-foreground tabular-nums">
                        <span className="truncate">
                          {ev.node_id} · {ev.agent}
                        </span>
                        <span className="inline-flex shrink-0 items-center gap-1 text-[10px]">
                          <Bell className="h-2.5 w-2.5" strokeWidth={1.75} aria-hidden="true" />
                          {ev.notify_status}
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </TabsContent>
        ) : null}

        {/* Tab 3: Nodes (per-node collapsible workspaces + drag/pick target) */}
        <TabsContent value="nodes" className="mt-0 min-h-0 flex-1 flex flex-col overflow-hidden">
          {nodes.length > 0 ? (
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5 text-[11px] text-muted-foreground tabular-nums">
              <span>
                {onlineNodeCount}/{nodes.length} 在线 · {totalWorkspaceCount} 目录
              </span>
              {nodesWithWorkspaces.length > 0 ? (
                <button
                  type="button"
                  data-testid="toggle-all-node-ws"
                  onClick={() => {
                    const nextCollapsed: Record<string, boolean> = {};
                    for (const n of nodesWithWorkspaces) {
                      nextCollapsed[n.id] = hasExpandedNode;
                    }
                    setCollapsedNodes(nextCollapsed);
                  }}
                  className="inline-flex min-h-11 px-2.5 md:min-h-0 md:px-2 md:py-0.5 items-center gap-1 rounded-[4px] border border-border bg-background/60 text-[11px] md:text-[10px] font-medium text-foreground hover:bg-accent transition-colors duration-150 cursor-pointer"
                >
                  {hasExpandedNode ? (
                    <>
                      全部收起
                      <ChevronUp className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                    </>
                  ) : (
                    <>
                      全部展开
                      <ChevronDown className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                    </>
                  )}
                </button>
              ) : null}
            </div>
          ) : null}

          <div className="relative min-h-0 flex-1 overflow-y-auto divide-y divide-border">
            {nodes.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs text-muted-foreground">暂无在线或历史节点</div>
            ) : (
              nodes.map((node) => {
                const isSelected = selectedNodeId === node.id;
                const totalWs = node.workspaces.length;
                const isWsCollapsed = Boolean(collapsedNodes[node.id]);
                const readyAgentEntries = getReadyAgentEntries(node);

                return (
                  <div
                    key={node.id}
                    data-testid={`node-row-${node.id}`}
                    data-node-status={node.status}
                    className={cn(
                      "px-3 py-2.5 transition-colors duration-150",
                      isSelected ? "bg-accent/60" : "hover:bg-accent/30"
                    )}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <button
                        type="button"
                        data-testid={`select-node-${node.id}`}
                        onClick={() => onSelectNode(node.id)}
                        className="flex min-h-11 py-1 md:min-h-0 md:py-0 min-w-0 flex-1 items-center justify-between gap-2 text-left cursor-pointer"
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <NodeStatusDot status={node.status} />
                          <Server className="h-3.5 w-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
                          <span className="truncate text-xs font-medium text-foreground">
                            {node.display_name || node.id}
                          </span>
                          {node.display_name && node.display_name !== node.id ? (
                            <span className="truncate text-[10px] text-muted-foreground font-mono">
                              {node.id}
                            </span>
                          ) : null}
                        </div>
                        <span className="shrink-0 text-[11px] font-mono text-muted-foreground tabular-nums">
                          {node.active_runs_count}/{node.max_concurrency}
                        </span>
                      </button>

                      {totalWs > 0 ? (
                        <button
                          type="button"
                          data-testid={`toggle-ws-${node.id}`}
                          aria-expanded={!isWsCollapsed}
                          aria-label={isWsCollapsed ? `展开 ${node.id} 工作目录` : `收起 ${node.id} 工作目录`}
                          onClick={() =>
                            setCollapsedNodes((prev) => ({
                              ...prev,
                              [node.id]: !isWsCollapsed
                            }))
                          }
                          className="inline-flex min-h-11 px-2.5 md:min-h-0 md:px-2 md:py-0.5 shrink-0 items-center gap-1 rounded-[5px] border border-border bg-background/60 text-[11px] md:text-[10px] font-mono text-muted-foreground hover:border-foreground/30 hover:text-foreground transition-colors duration-150 tabular-nums cursor-pointer"
                        >
                          <span>{totalWs} 目录</span>
                          {isWsCollapsed ? (
                            <ChevronRight className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                          ) : (
                            <ChevronDown className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                          )}
                        </button>
                      ) : null}
                    </div>

                    {readyAgentEntries.length > 0 ? (
                      <div className="mt-1 flex flex-wrap items-center gap-1 pl-5 font-mono text-[10px] text-muted-foreground">
                        {readyAgentEntries.map(([agentName, cap], idx) => (
                          <span key={agentName} className="inline-flex items-center gap-1">
                            {idx > 0 ? <span aria-hidden="true">·</span> : null}
                            <span>{agentName}</span>
                            {cap.protocol === "acp" ? (
                              <span className="rounded-[3px] border border-border bg-muted/60 px-1 py-px text-[9px] font-medium uppercase tracking-wider text-muted-foreground">
                                ACP
                              </span>
                            ) : null}
                          </span>
                        ))}
                      </div>
                    ) : null}

                    {!isWsCollapsed && totalWs > 0 ? (
                      <div
                        data-testid={`node-workspaces-${node.id}`}
                        className="mt-2 flex flex-wrap items-center gap-1.5 md:gap-1"
                      >
                        {node.workspaces.map((ws) => (
                          <DraggableWorkspaceChip
                            key={`${node.id}-${ws.path}`}
                            nodeId={node.id}
                            ws={ws}
                            active={activeTargetNodeId === node.id && activeWorkdir === ws.path}
                            disableDrag={inDrawer}
                            onSelect={() => onPickWorkspace(node.id, ws.path)}
                          />
                        ))}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
        </TabsContent>
      </Tabs>
    </aside>
  );
}
