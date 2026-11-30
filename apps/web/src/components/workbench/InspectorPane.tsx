import { useEffect, useMemo, useRef, useState } from "react";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  Activity,
  Bell,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  GitFork,
  GripVertical,
  Link2,
  ListOrdered,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Sliders,
  XCircle
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DEFAULT_NODE_NOTIFY_EVENTS, PUSH_EVENT_FILTER_OPTIONS } from "@/lib/browser-notify";
import {
  cn,
  type EventTone,
  formatBlockedReason,
  formatLeaseRemainingSec,
  formatShortDateTime,
  formatShortTime,
  summarizeRunEvent
} from "@/lib/utils";
import type { InspectorTab } from "@/stores/workbench-store";
import type {
  ApiKeyRecord,
  DeliveryChannelKind,
  DeliverySourceKind,
  NativeEventView,
  NodeRecord,
  NotificationDeliveryRecord,
  NotifyRouteMode,
  PushEventFilterKey,
  RunEventItem,
  RunRecord
} from "@/types";
import type { NotifyDialogTab } from "./BrowserNotifyDialog";
import { CopyButton } from "./CopyButton";
import { NodeStatusDot, RunStatusBadge } from "./StatusBadge";

function formatDeliveryChannelKind(kind: DeliveryChannelKind): string {
  switch (kind) {
    case "bark":
      return "Bark";
    case "discord":
      return "Discord";
    case "bot_webhook":
      return "Bot Webhook";
    case "web_push":
      return "Web Push";
    case "legacy_webhook":
      return "全局 Webhook";
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

function formatNotifyRouteMode(mode: NotifyRouteMode): string {
  switch (mode) {
    case "rule":
      return "规则路由";
    case "node_default":
      return "节点默认";
    case "key":
      return "凭证专属";
    case "web_push":
      return "浏览器推送";
    case "global_legacy":
      return "全局兜底";
    default: {
      const _exhaustive: never = mode;
      return _exhaustive;
    }
  }
}

function toneBadgeClass(tone: EventTone): string {
  switch (tone) {
    case "running":
      return "border-[var(--status-running)]/35 bg-[var(--status-running)]/10 text-[var(--status-running)]";
    case "warn":
      return "border-[var(--status-failed)]/35 bg-[var(--status-failed)]/10 text-[var(--status-failed)]";
    case "approval":
      return "border-[var(--status-approval)]/40 bg-[var(--status-approval)]/12 text-[var(--status-approval)]";
    case "done":
      return "border-[var(--status-done)]/35 bg-[var(--status-done)]/10 text-[var(--status-done)]";
    case "neutral":
    default:
      return "border-border bg-muted/60 text-muted-foreground";
  }
}

function SortableQueuedRunRow({
  run,
  onSelect
}: {
  run: RunRecord;
  onSelect: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: `queued:${run.id}`,
    data: { type: "queued", runId: run.id, nodeId: run.node_id }
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      data-testid={`queued-item-${run.id}`}
      className={cn(
        "flex items-center gap-2 border-b border-border px-2.5 py-2 hover:bg-accent/40 transition-colors duration-150",
        isDragging && "opacity-40"
      )}
    >
      <button
        type="button"
        aria-label="拖拽调整队列优先级"
        {...attributes}
        {...listeners}
        className="touch-none inline-flex h-11 w-8 md:h-7 md:w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground cursor-grab active:cursor-grabbing"
      >
        <GripVertical className="h-4 w-4 md:h-3.5 md:w-3.5" strokeWidth={1.75} aria-hidden="true" />
      </button>

      <button
        type="button"
        onClick={onSelect}
        className="min-h-11 py-1 md:min-h-0 md:py-0 min-w-0 flex-1 text-left cursor-pointer"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-xs font-mono text-foreground">{run.id}</span>
          <span className="text-[10px] font-mono text-muted-foreground tabular-nums">
            prio {run.priority_order}
          </span>
        </div>
        <div className="truncate text-[11px] text-muted-foreground font-mono">
          {run.node_id} · {run.agent} · {run.workdir.split("/").pop()}
        </div>
      </button>
    </div>
  );
}

export interface InspectorPaneProps {
  activeTab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  inDrawer?: boolean;
  selectedRun: RunRecord | null;
  allRuns: RunRecord[];
  selectedNode: NodeRecord | null;
  botKeys?: ApiKeyRecord[];
  events: RunEventItem[];
  canViewDeliveries?: boolean;
  deliveryTarget?:
    | { kind: "native_event"; event: NativeEventView }
    | { kind: "run"; run: RunRecord }
    | null;
  deliveries?: NotificationDeliveryRecord[];
  deliveriesLoading?: boolean;
  redeliveringIds?: Record<string, boolean>;
  onRedeliverChannel?: (
    sourceKind: DeliverySourceKind,
    sourceId: string,
    deliveryId?: string
  ) => void;
  onSelectRun: (runId: string) => void;
  onCancelRun: (runId: string, cascade: boolean) => void;
  onRetryRun?: (runId: string) => void;
  retryingRunIds?: Record<string, boolean>;
  onOpenBoardTopic?: (topicId: string) => void;
  onToggleNodeDrain: (node: NodeRecord) => void;
  onUpdateNodeConcurrency: (nodeId: string, maxConcurrency: number) => void;
  onUpdateNodeDefaultNotify?: (nodeId: string, keyId: string | null) => void;
  onUpdateNodeDefaultNotifyEvents?: (nodeId: string, events: PushEventFilterKey[]) => void;
  onOpenNotifyChannels?: (tab?: NotifyDialogTab) => void;
  onPickWorkspace: (nodeId: string, workdir: string) => void;
}

const UNBOUND_NOTIFY_VALUE = "__unbound__";

export function InspectorPane({
  activeTab,
  onTabChange,
  inDrawer = false,
  selectedRun,
  allRuns,
  selectedNode,
  botKeys = [],
  events,
  canViewDeliveries = false,
  deliveryTarget = null,
  deliveries = [],
  deliveriesLoading = false,
  redeliveringIds = {},
  onRedeliverChannel,
  onSelectRun,
  onCancelRun,
  onRetryRun,
  retryingRunIds = {},
  onOpenBoardTopic,
  onToggleNodeDrain,
  onUpdateNodeConcurrency,
  onUpdateNodeDefaultNotify,
  onUpdateNodeDefaultNotifyEvents,
  onOpenNotifyChannels,
  onPickWorkspace
}: InspectorPaneProps) {
  const [expandedEvents, setExpandedEvents] = useState<Record<string, boolean>>({});
  const [wsQuery, setWsQuery] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const tabsListRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const list = tabsListRef.current;
    if (!list) return;
    const activeEl = list.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
    activeEl?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTab, inDrawer]);

  const runHasLease = Boolean(
    selectedRun &&
      (selectedRun.status === "queued" ||
        selectedRun.status === "claimed" ||
        selectedRun.status === "running" ||
        selectedRun.status === "needs_approval")
  );
  const runIsCancelable = Boolean(
    selectedRun &&
      (selectedRun.status === "waiting" ||
        selectedRun.status === "queued" ||
        selectedRun.status === "claimed" ||
        selectedRun.status === "running" ||
        selectedRun.status === "needs_approval")
  );
  const hasLease = Boolean(runHasLease && selectedRun?.lease_expires_at);

  useEffect(() => {
    if (!hasLease) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasLease]);

  const leaseText = useMemo(() => {
    if (!hasLease || !selectedRun?.lease_expires_at) return null;
    return formatLeaseRemainingSec(selectedRun.lease_expires_at, nowMs);
  }, [hasLease, nowMs, selectedRun?.lease_expires_at]);

  const queuedRuns = useMemo(
    () =>
      allRuns
        .filter((r) => r.status === "queued")
        .sort((a, b) => a.priority_order - b.priority_order),
    [allRuns]
  );

  const rootRunId = selectedRun?.root_run_id;
  const lineageRuns = useMemo(
    () =>
      rootRunId
        ? allRuns
            .filter((r) => r.root_run_id === rootRunId)
            .sort((a, b) => a.depth - b.depth || a.created_at.localeCompare(b.created_at))
        : [],
    [allRuns, rootRunId]
  );

  const runById = useMemo(() => new Map(allRuns.map((r) => [r.id, r])), [allRuns]);

  const upstreamDepRuns = useMemo(() => {
    if (!selectedRun?.depends_on_run_ids?.length) return [];
    return selectedRun.depends_on_run_ids.map((depId) => ({
      id: depId,
      run: runById.get(depId) ?? null
    }));
  }, [runById, selectedRun?.depends_on_run_ids]);

  const downstreamDepRuns = useMemo(() => {
    if (!selectedRun) return [];
    return allRuns
      .filter((r) => r.depends_on_run_ids?.includes(selectedRun.id))
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  }, [allRuns, selectedRun]);

  const retriedByRuns = useMemo(() => {
    if (!selectedRun) return [];
    return allRuns
      .filter((r) => r.retry_of_run_id === selectedRun.id)
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id));
  }, [allRuns, selectedRun]);

  const planRuns = useMemo(() => {
    if (!selectedRun?.plan_id) return [];
    return allRuns
      .filter((r) => r.plan_id === selectedRun.plan_id)
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  }, [allRuns, selectedRun?.plan_id]);

  const selectedBlockedMeta = useMemo(
    () => (selectedRun?.status === "waiting" ? formatBlockedReason(selectedRun.blocked_reason) : null),
    [selectedRun?.blocked_reason, selectedRun?.status]
  );

  const hasWaitingDownstream = downstreamDepRuns.some((r) => r.status === "waiting");
  const hasDelegationChildren = Boolean(
    selectedRun && lineageRuns.some((r) => r.parent_run_id === selectedRun.id)
  );
  const canCascadeCancelSelected = Boolean(
    selectedRun && runIsCancelable && (hasWaitingDownstream || hasDelegationChildren)
  );

  const filteredWorkspaces = useMemo(() => {
    const list = selectedNode?.workspaces ?? [];
    const q = wsQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (ws) => ws.key.toLowerCase().includes(q) || ws.path.toLowerCase().includes(q)
    );
  }, [selectedNode?.workspaces, wsQuery]);

  const agentCapabilities = useMemo(() => {
    const map = selectedNode?.capabilities?.agents ?? {};
    return Object.entries(map).filter(([, cfg]) => cfg.enabled !== false && cfg.available !== false);
  }, [selectedNode?.capabilities?.agents]);

  const eligibleBotKeys = useMemo(() => {
    if (!selectedNode) return [];
    return botKeys.filter(
      (k) =>
        k.scope === "client" &&
        k.revoked_at === null &&
        k.has_webhook &&
        (k.allowed_nodes.length === 0 || k.allowed_nodes.includes(selectedNode.id))
    );
  }, [botKeys, selectedNode]);

  return (
    <aside
      aria-label="实时检视与节点控制"
      data-testid="inspector-pane"
      className="relative flex h-full flex-col bg-surface-elevated overflow-hidden"
    >
      <Tabs
        value={activeTab}
        onValueChange={(v) => onTabChange(v as InspectorTab)}
        className="flex h-full flex-col overflow-hidden"
      >
        <div className="shrink-0 border-b border-border px-2.5 py-1.5">
          <TabsList
            ref={tabsListRef}
            className={cn(
              "flex w-full h-auto min-h-12 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden snap-x snap-proximity p-0.5 md:grid md:h-8",
              canViewDeliveries ? "md:grid-cols-5" : "md:grid-cols-4"
            )}
          >
            <TabsTrigger
              value="events"
              className="shrink-0 min-h-11 min-w-[4.75rem] px-3 text-xs snap-start gap-1 md:min-h-0 md:min-w-0 md:px-1 md:text-[11px]"
            >
              <Activity className="h-3 w-3 hidden xl:inline" strokeWidth={1.75} aria-hidden="true" />
              过程事件
            </TabsTrigger>
            <TabsTrigger
              value="queue"
              className="shrink-0 min-h-11 min-w-[4.75rem] px-3 text-xs snap-start gap-1 md:min-h-0 md:min-w-0 md:px-1 md:text-[11px] tabular-nums"
            >
              <ListOrdered className="h-3 w-3 hidden xl:inline" strokeWidth={1.75} aria-hidden="true" />
              <span>待跑队列</span>
              <span
                className={cn(
                  "inline-block min-w-[1.1rem] rounded px-1 text-center text-[10px] leading-tight tabular-nums",
                  queuedRuns.length > 0 ? "bg-foreground/10 text-foreground" : "text-muted-foreground/60"
                )}
              >
                {queuedRuns.length}
              </span>
            </TabsTrigger>
            <TabsTrigger
              value="lineage"
              className="shrink-0 min-h-11 min-w-[4.75rem] px-3 text-xs snap-start gap-1 md:min-h-0 md:min-w-0 md:px-1 md:text-[11px]"
            >
              <GitFork className="h-3 w-3 hidden xl:inline" strokeWidth={1.75} aria-hidden="true" />
              委派拓扑
            </TabsTrigger>
            <TabsTrigger
              value="control"
              className="shrink-0 min-h-11 min-w-[4.75rem] px-3 text-xs snap-start gap-1 md:min-h-0 md:min-w-0 md:px-1 md:text-[11px]"
            >
              <Sliders className="h-3 w-3 hidden xl:inline" strokeWidth={1.75} aria-hidden="true" />
              节点控制
            </TabsTrigger>
            {canViewDeliveries ? (
              <TabsTrigger
                value="deliveries"
                data-testid="inspector-tab-deliveries"
                className="shrink-0 min-h-11 min-w-[4.75rem] px-3 text-xs snap-start gap-1 md:min-h-0 md:min-w-0 md:px-1 md:text-[11px]"
              >
                <Bell className="h-3 w-3 hidden xl:inline" strokeWidth={1.75} aria-hidden="true" />
                投递明细
              </TabsTrigger>
            ) : null}
          </TabsList>
        </div>

        {/* 1. Process Events (<= 500 ring buffer) */}
        <TabsContent value="events" className="mt-0 min-h-0 flex-1 flex flex-col overflow-hidden">
          <div className="flex min-h-11 md:min-h-0 md:h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5 md:py-0 text-[11px] text-muted-foreground tabular-nums">
            <span className="truncate font-mono">
              {selectedRun ? `${selectedRun.id} · ${events.length} 条缓冲` : "未选择任务"}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              {leaseText ? (
                <span
                  data-testid="lease-countdown"
                  className="rounded-[4px] border border-[var(--status-running)]/35 bg-[var(--status-running)]/10 px-1.5 py-0.5 font-mono text-[10px] text-[var(--status-running)] tabular-nums"
                >
                  租约 {leaseText}
                </span>
              ) : null}
              {selectedRun && runIsCancelable ? (
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  onClick={() => onCancelRun(selectedRun.id, false)}
                  className="min-h-11 md:min-h-0 md:h-6 px-2.5 md:px-2 text-xs md:text-[11px]"
                >
                  取消任务
                </Button>
              ) : null}
            </div>
          </div>

          <div
            data-testid="events-feed"
            data-event-count={events.length}
            className="relative min-h-0 flex-1 overflow-y-auto divide-y divide-border font-mono text-[11px]"
          >
            {events.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs font-sans text-muted-foreground">
                暂无过程事件
              </div>
            ) : (
              events.map((ev) => {
                const evKey = `${selectedRun?.id ?? "none"}:${ev.seq}`;
                const expanded = Boolean(expandedEvents[evKey]);
                const info = summarizeRunEvent(ev);

                return (
                  <div key={ev.seq} data-testid="event-row">
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() =>
                        setExpandedEvents((prev) => ({ ...prev, [evKey]: !expanded }))
                      }
                      className="min-h-11 md:min-h-0 w-full px-3 py-2 md:py-1.5 text-left hover:bg-accent/35 transition-colors duration-150 cursor-pointer"
                    >
                      <div className="flex items-center justify-between gap-2 tabular-nums">
                        <div className="flex min-w-0 items-center gap-1.5">
                          {expanded ? (
                            <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                          ) : (
                            <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                          )}
                          <span className="shrink-0 text-[10px] text-muted-foreground">#{ev.seq}</span>
                          <span
                            className={cn(
                              "shrink-0 rounded-[4px] border px-1.5 py-px font-sans text-[10px] font-medium leading-tight",
                              toneBadgeClass(info.tone)
                            )}
                          >
                            {info.badge}
                          </span>
                        </div>
                        <span className="shrink-0 text-[10px] text-muted-foreground">
                          {formatShortTime(ev.ts ?? ev.created_at)}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate pl-4 text-foreground/90">
                        {info.summary}
                      </div>
                    </button>

                    {expanded ? (
                      <pre className="mx-3 mb-2 overflow-x-auto rounded-[5px] border border-border bg-background/70 p-2 text-[10px] leading-relaxed text-foreground/90 whitespace-pre-wrap break-all">
                        {JSON.stringify(ev.payload, null, 2)}
                      </pre>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
        </TabsContent>

        {/* 2. Queued Priority Reorder */}
        <TabsContent value="queue" className="relative mt-0 min-h-0 flex-1 overflow-y-auto">
          {queuedRuns.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-muted-foreground">
              当前无待执行排队任务
            </div>
          ) : (
            <SortableContext
              items={queuedRuns.map((r) => `queued:${r.id}`)}
              strategy={verticalListSortingStrategy}
            >
              {queuedRuns.map((run) => (
                <SortableQueuedRunRow
                  key={run.id}
                  run={run}
                  onSelect={() => onSelectRun(run.id)}
                />
              ))}
            </SortableContext>
          )}
        </TabsContent>

        {/* 3. Delegation Lineage Tree & DAG Dependencies */}
        <TabsContent value="lineage" className="relative mt-0 min-h-0 flex-1 overflow-y-auto divide-y divide-border">
          {!selectedRun ? (
            <div className="px-3 py-6 text-center text-xs text-muted-foreground">
              选择任务查看跨机委派与 DAG 依赖拓扑
            </div>
          ) : (
            <>
              {/* Selected Run DAG / Schedule / Retry Summary */}
              <div className="space-y-2.5 p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <RunStatusBadge status={selectedRun.status} blockedReason={selectedRun.blocked_reason} />
                    <span className="truncate font-mono text-xs font-medium text-foreground">
                      {selectedRun.id}
                    </span>
                    {selectedRun.plan_key ? (
                      <Badge variant="outline" className="font-mono text-[10px]">
                        key:{selectedRun.plan_key}
                      </Badge>
                    ) : null}
                    {selectedRun.plan_id ? (
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {selectedRun.plan_id}
                      </Badge>
                    ) : null}
                    {selectedRun.actor_profile ? (
                      <Badge variant="secondary" className="font-mono text-[10px]">
                        {selectedRun.actor_profile}
                      </Badge>
                    ) : null}
                  </div>
                </div>

                {selectedBlockedMeta ? (
                  <div
                    data-testid="lineage-blocked-reason"
                    className={cn(
                      "border-l-2 pl-2.5 py-1 text-[11px] text-pretty",
                      selectedBlockedMeta.tone === "failed"
                        ? "border-[var(--status-failed)] text-[var(--status-failed)]"
                        : selectedBlockedMeta.tone === "approval"
                          ? "border-[var(--status-approval)] text-[var(--status-approval)]"
                          : "border-muted-foreground/50 text-muted-foreground"
                    )}
                  >
                    {selectedBlockedMeta.text}
                  </div>
                ) : null}

                {selectedRun.scheduled_at ? (
                  <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
                    <span className="inline-flex items-center gap-1 text-muted-foreground">
                      <Clock className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                      定时唤醒
                    </span>
                    <span
                      className="font-mono text-foreground"
                      title={selectedRun.scheduled_at}
                    >
                      {formatShortDateTime(selectedRun.scheduled_at)} ({selectedRun.scheduled_at})
                    </span>
                  </div>
                ) : null}

                {selectedRun.board_topic_id ? (
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="text-muted-foreground">协同板主题</span>
                    {onOpenBoardTopic ? (
                      <button
                        type="button"
                        data-testid={`lineage-open-board-${selectedRun.id}`}
                        onClick={() => onOpenBoardTopic(selectedRun.board_topic_id!)}
                        className="inline-flex min-h-11 md:min-h-0 items-center gap-1 font-mono text-[11px] text-[var(--status-running)] hover:underline cursor-pointer"
                      >
                        <span>{selectedRun.board_topic_id}</span>
                        <ExternalLink className="h-3 w-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    ) : (
                      <span className="font-mono text-foreground">{selectedRun.board_topic_id}</span>
                    )}
                  </div>
                ) : null}

                {selectedRun.retry_of_run_id ? (
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="text-muted-foreground">重试溯源</span>
                    <button
                      type="button"
                      data-testid={`lineage-retry-of-${selectedRun.retry_of_run_id}`}
                      onClick={() => onSelectRun(selectedRun.retry_of_run_id!)}
                      className="inline-flex min-h-11 md:min-h-0 items-center gap-1 font-mono text-[11px] text-[var(--status-running)] hover:underline cursor-pointer"
                    >
                      <RotateCcw className="h-3 w-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                      {selectedRun.retry_of_run_id}
                    </button>
                  </div>
                ) : null}

                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  {(selectedRun.status === "failed" || selectedRun.status === "cancelled") && onRetryRun ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid={`lineage-retry-run-${selectedRun.id}`}
                      disabled={Boolean(retryingRunIds[selectedRun.id])}
                      onClick={() => onRetryRun(selectedRun.id)}
                      className="min-h-11 md:min-h-0 md:h-7 px-2.5 md:px-2 text-xs md:text-[11px]"
                    >
                      <RotateCcw className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                      {retryingRunIds[selectedRun.id] ? "重试中..." : "重试任务"}
                    </Button>
                  ) : null}
                  {runIsCancelable ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid={`lineage-cancel-run-${selectedRun.id}`}
                      onClick={() => onCancelRun(selectedRun.id, false)}
                      className="min-h-11 md:min-h-0 md:h-7 px-2.5 md:px-2 text-xs md:text-[11px]"
                    >
                      <XCircle className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                      取消任务
                    </Button>
                  ) : null}
                  {canCascadeCancelSelected ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      data-testid={`lineage-cascade-cancel-${selectedRun.id}`}
                      onClick={() => onCancelRun(selectedRun.id, true)}
                      className="min-h-11 md:min-h-0 md:h-7 px-2.5 md:px-2 text-xs md:text-[11px]"
                    >
                      <XCircle className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                      级联取消
                    </Button>
                  ) : null}
                </div>
              </div>

              {/* Upstream Dependencies */}
              {upstreamDepRuns.length > 0 ? (
                <div className="space-y-1.5 p-3">
                  <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground tabular-nums">
                    <span className="inline-flex items-center gap-1">
                      <Link2 className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                      前置依赖 ({upstreamDepRuns.length})
                    </span>
                  </div>
                  <div className="divide-y divide-border rounded-[6px] border border-border bg-background/40">
                    {upstreamDepRuns.map(({ id: depId, run: depRun }) => (
                      <button
                        key={depId}
                        type="button"
                        data-testid={`lineage-upstream-${depId}`}
                        onClick={() => onSelectRun(depId)}
                        className="flex w-full min-h-11 md:min-h-0 items-center justify-between gap-2 px-2.5 py-2 text-left hover:bg-accent/40 cursor-pointer"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-mono text-xs text-foreground">{depId}</div>
                          {depRun ? (
                            <div className="truncate font-mono text-[10px] text-muted-foreground">
                              {depRun.node_id} · {depRun.agent}
                              {depRun.plan_key ? ` · ${depRun.plan_key}` : ""}
                            </div>
                          ) : null}
                        </div>
                        {depRun ? (
                          <RunStatusBadge status={depRun.status} blockedReason={depRun.blocked_reason} />
                        ) : (
                          <Badge variant="outline" className="font-mono text-[10px]">
                            未知状态
                          </Badge>
                        )}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* Downstream Waiting / Dependent Runs */}
              {downstreamDepRuns.length > 0 ? (
                <div className="space-y-1.5 p-3">
                  <div className="text-[11px] font-medium text-muted-foreground tabular-nums">
                    下游依赖任务 ({downstreamDepRuns.length})
                  </div>
                  <div className="divide-y divide-border rounded-[6px] border border-border bg-background/40">
                    {downstreamDepRuns.map((depRun) => (
                      <button
                        key={depRun.id}
                        type="button"
                        data-testid={`lineage-downstream-${depRun.id}`}
                        onClick={() => onSelectRun(depRun.id)}
                        className="flex w-full min-h-11 md:min-h-0 items-center justify-between gap-2 px-2.5 py-2 text-left hover:bg-accent/40 cursor-pointer"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-mono text-xs text-foreground">{depRun.id}</div>
                          <div className="truncate font-mono text-[10px] text-muted-foreground">
                            {depRun.node_id} · {depRun.agent}
                            {depRun.plan_key ? ` · ${depRun.plan_key}` : ""}
                          </div>
                        </div>
                        <RunStatusBadge status={depRun.status} blockedReason={depRun.blocked_reason} />
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* Replacement Retry Runs */}
              {retriedByRuns.length > 0 ? (
                <div className="space-y-1.5 p-3">
                  <div className="text-[11px] font-medium text-muted-foreground tabular-nums">
                    替代重试任务 ({retriedByRuns.length})
                  </div>
                  <div className="divide-y divide-border rounded-[6px] border border-border bg-background/40">
                    {retriedByRuns.map((retryRun) => (
                      <button
                        key={retryRun.id}
                        type="button"
                        data-testid={`lineage-retried-by-${retryRun.id}`}
                        onClick={() => onSelectRun(retryRun.id)}
                        className="flex w-full min-h-11 md:min-h-0 items-center justify-between gap-2 px-2.5 py-2 text-left hover:bg-accent/40 cursor-pointer"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-mono text-xs text-foreground">{retryRun.id}</div>
                          <div className="truncate font-mono text-[10px] text-muted-foreground tabular-nums">
                            {retryRun.node_id} · {formatShortTime(retryRun.created_at)}
                          </div>
                        </div>
                        <RunStatusBadge status={retryRun.status} blockedReason={retryRun.blocked_reason} />
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* Plan DAG Siblings */}
              {planRuns.length > 1 ? (
                <div className="space-y-1.5 p-3">
                  <div className="text-[11px] font-medium text-muted-foreground tabular-nums">
                    同计划节点 ({planRuns.length})
                  </div>
                  <div className="divide-y divide-border rounded-[6px] border border-border bg-background/40">
                    {planRuns.map((pr) => (
                      <button
                        key={pr.id}
                        type="button"
                        data-testid={`lineage-plan-node-${pr.id}`}
                        onClick={() => onSelectRun(pr.id)}
                        className={cn(
                          "flex w-full min-h-11 md:min-h-0 items-center justify-between gap-2 px-2.5 py-2 text-left hover:bg-accent/40 cursor-pointer",
                          pr.id === selectedRun.id && "bg-accent/60"
                        )}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            {pr.plan_key ? (
                              <span className="rounded border border-border px-1 py-px font-mono text-[10px] text-foreground">
                                {pr.plan_key}
                              </span>
                            ) : null}
                            <span className="truncate font-mono text-xs text-foreground">{pr.id}</span>
                          </div>
                          <div className="truncate font-mono text-[10px] text-muted-foreground">
                            {pr.node_id} · {pr.agent}
                          </div>
                        </div>
                        <RunStatusBadge status={pr.status} blockedReason={pr.blocked_reason} />
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* Delegation Lineage Tree */}
              {lineageRuns.length > 0 ? (
                <div>
                  <div className="px-3 pt-2.5 pb-1 text-[11px] font-medium text-muted-foreground tabular-nums">
                    委派树 ({lineageRuns.length})
                  </div>
                  {lineageRuns.map((r) => (
                    <div
                      key={r.id}
                      style={{ paddingLeft: `${12 + r.depth * 18}px` }}
                      className={cn(
                        "flex items-center justify-between gap-2 border-b border-border/60 pr-3 py-2 hover:bg-accent/40 transition-colors duration-150",
                        selectedRun.id === r.id && "bg-accent/60"
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => onSelectRun(r.id)}
                        className="min-h-11 py-1 md:min-h-0 md:py-0 min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <div className="flex items-center gap-1.5">
                          <span className="text-[10px] font-mono text-muted-foreground tabular-nums">
                            D{r.depth}
                          </span>
                          <span className="truncate text-xs font-mono text-foreground">{r.id}</span>
                        </div>
                        <div className="truncate text-[11px] font-mono text-muted-foreground">
                          {r.node_id}:{r.workdir.split("/").pop()} ({r.agent})
                        </div>
                      </button>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <RunStatusBadge status={r.status} blockedReason={r.blocked_reason} />
                        {r.depth === 0 && lineageRuns.length > 1 ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => onCancelRun(r.id, true)}
                            title="级联取消整棵树"
                            className="min-h-11 md:min-h-0 md:h-7 px-2.5 md:px-2 text-xs md:text-[10px]"
                          >
                            <XCircle className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                            级联取消整棵树
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
            </>
          )}
        </TabsContent>

        {/* 4. Node Control */}
        <TabsContent value="control" className="relative mt-0 min-h-0 flex-1 overflow-y-auto p-3">
          {!selectedNode ? (
            <div className="py-6 text-center text-xs text-muted-foreground">请从左侧选择节点</div>
          ) : (
            <div className="space-y-3">
              <div className="flex items-start justify-between gap-2 border-b border-border pb-2.5">
                <div className="min-w-0">
                  <div className="truncate text-xs font-semibold text-foreground">
                    {selectedNode.display_name || selectedNode.id}
                  </div>
                  <div className="mt-0.5 text-[11px] font-mono text-muted-foreground tabular-nums">
                    {selectedNode.display_name && selectedNode.display_name !== selectedNode.id
                      ? `${selectedNode.id} · `
                      : ""}
                    {selectedNode.os}/{selectedNode.arch} · {selectedNode.version || "dev"} · 心跳{" "}
                    {formatShortTime(selectedNode.last_seen_at)}
                  </div>
                </div>
                <NodeStatusDot status={selectedNode.status} />
              </div>

              <div className="flex items-center justify-between border-b border-border pb-2.5 text-xs">
                <span className="text-muted-foreground">当前并发负载</span>
                <span className="font-mono text-xs font-medium text-foreground tabular-nums">
                  {selectedNode.active_runs_count} / {selectedNode.max_concurrency}
                </span>
              </div>

              {agentCapabilities.length > 0 ? (
                <div className="flex items-center justify-between gap-2 border-b border-border pb-2.5 text-xs">
                  <span className="shrink-0 text-muted-foreground">可用 Agent</span>
                  <div className="flex flex-wrap justify-end gap-1">
                    {agentCapabilities.map(([agentName, cfg]) => (
                      <Badge
                        key={agentName}
                        variant="outline"
                        className="font-mono text-[10px]"
                        title={cfg.default_model ? `默认模型: ${cfg.default_model}` : undefined}
                      >
                        {agentName}
                        {cfg.default_model ? ` (${cfg.default_model})` : ""}
                      </Badge>
                    ))}
                  </div>
                </div>
              ) : null}

              <div className="flex items-center justify-between border-b border-border pb-2.5 text-xs">
                <span className="text-muted-foreground">运行调度</span>
                <Button
                  type="button"
                  size="sm"
                  variant={selectedNode.status === "draining" ? "default" : "outline"}
                  onClick={() => onToggleNodeDrain(selectedNode)}
                  className="min-h-11 md:min-h-0 md:h-7"
                >
                  {selectedNode.status === "draining" ? (
                    <>
                      <PlayCircle className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                      恢复派发
                    </>
                  ) : (
                    <>
                      <PauseCircle className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                      排空节点
                    </>
                  )}
                </Button>
              </div>

              <div className="flex items-center justify-between border-b border-border pb-2.5 text-xs">
                <label htmlFor="node-max-concurrency" className="text-muted-foreground">
                  最大并发
                </label>
                <div className="flex items-center gap-1.5">
                  <Input
                    id="node-max-concurrency"
                    type="number"
                    min={1}
                    max={16}
                    defaultValue={selectedNode.max_concurrency}
                    key={`${selectedNode.id}-${selectedNode.max_concurrency}`}
                    onBlur={(e) => {
                      const val = Number.parseInt(e.target.value, 10);
                      if (Number.isFinite(val) && val >= 1 && val <= 16 && val !== selectedNode.max_concurrency) {
                        onUpdateNodeConcurrency(selectedNode.id, val);
                      }
                    }}
                    className="w-20 sm:w-16 text-right font-mono tabular-nums"
                  />
                </div>
              </div>

              {onUpdateNodeDefaultNotify ? (
                <div className="space-y-1.5 border-b border-border pb-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="node-default-notify" className="text-muted-foreground">
                      默认 Bot 通知通道
                    </label>
                    {selectedNode.default_notify_key_id && selectedNode.default_notify_valid === false ? (
                      <Badge variant="failed" data-testid="node-notify-invalid-badge" className="text-[10px]">
                        通道失效/已吊销
                      </Badge>
                    ) : selectedNode.default_notify_key_id ? (
                      <Badge variant="done" data-testid="node-notify-valid-badge" className="font-mono text-[10px]">
                        {selectedNode.default_notify_webhook_host || "已绑定"}
                      </Badge>
                    ) : (
                      <span className="text-[11px] text-muted-foreground">未绑定</span>
                    )}
                  </div>
                  {eligibleBotKeys.length > 0 || selectedNode.default_notify_key_id ? (
                    <Select
                      value={selectedNode.default_notify_key_id ?? UNBOUND_NOTIFY_VALUE}
                      onValueChange={(v) =>
                        onUpdateNodeDefaultNotify(
                          selectedNode.id,
                          v === UNBOUND_NOTIFY_VALUE ? null : v
                        )
                      }
                    >
                      <SelectTrigger
                        id="node-default-notify"
                        aria-label="默认 Bot 通知通道"
                        data-testid="node-default-notify-select"
                      >
                        <SelectValue placeholder="未绑定（不通知）" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={UNBOUND_NOTIFY_VALUE} data-testid="node-notify-option-unbound">
                          未绑定（不通知）
                        </SelectItem>
                        {eligibleBotKeys.map((k) => (
                          <SelectItem key={k.id} value={k.id} data-testid={`node-notify-option-${k.id}`}>
                            {k.name} ({k.notify_webhook_host || "webhook"})
                          </SelectItem>
                        ))}
                        {selectedNode.default_notify_key_id &&
                        !eligibleBotKeys.some((k) => k.id === selectedNode.default_notify_key_id) ? (
                          <SelectItem value={selectedNode.default_notify_key_id}>
                            {selectedNode.default_notify_key_name || selectedNode.default_notify_key_id}
                            {selectedNode.default_notify_valid === false ? "（已失效）" : ""}
                          </SelectItem>
                        ) : null}
                      </SelectContent>
                    </Select>
                  ) : (
                    <div className="text-[11px] text-muted-foreground">
                      可在「API Keys」为 client 凭证配置 Bot Webhook 后在此绑定
                    </div>
                  )}

                  {selectedNode.default_notify_key_id && onUpdateNodeDefaultNotifyEvents ? (
                    <div className="space-y-1.5 pt-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-medium text-muted-foreground">
                          默认 Bot 推送事件
                        </span>
                        <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                          {
                            (
                              selectedNode.default_notify_events ??
                              DEFAULT_NODE_NOTIFY_EVENTS
                            ).length
                          }
                          /{PUSH_EVENT_FILTER_OPTIONS.length}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {PUSH_EVENT_FILTER_OPTIONS.map((opt) => {
                          const currentEvents =
                            selectedNode.default_notify_events ??
                            DEFAULT_NODE_NOTIFY_EVENTS;
                          const active = currentEvents.includes(opt.key);
                          return (
                            <button
                              key={opt.key}
                              type="button"
                              aria-pressed={active}
                              data-testid={`node-notify-event-toggle-${opt.key}`}
                              onClick={() => {
                                const nextSet = new Set(currentEvents);
                                if (active) {
                                  nextSet.delete(opt.key);
                                } else {
                                  nextSet.add(opt.key);
                                }
                                const ordered = PUSH_EVENT_FILTER_OPTIONS.map((o) => o.key).filter((k) =>
                                  nextSet.has(k)
                                );
                                onUpdateNodeDefaultNotifyEvents(selectedNode.id, ordered);
                              }}
                              className={cn(
                                "min-h-11 md:min-h-0 md:h-7 rounded-md border px-2.5 md:px-2 text-xs md:text-[11px] font-medium transition-colors",
                                active
                                  ? "border-primary/40 bg-primary/10 text-foreground"
                                  : "border-border bg-transparent text-muted-foreground hover:text-foreground"
                              )}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}

                  <div className="pt-1 text-[11px] leading-relaxed text-muted-foreground">
                    <span>
                      原生终端活动默认仅归集至任务中心；按「设备 + 项目」分流至 Bark / Discord 请前往
                    </span>
                    {onOpenNotifyChannels ? (
                      <button
                        type="button"
                        data-testid="inspector-open-notify-routes-btn"
                        onClick={() => onOpenNotifyChannels("routes")}
                        className="ml-1 inline-flex min-h-11 md:min-h-0 items-center font-medium text-[var(--status-running)] hover:underline cursor-pointer"
                      >
                        通知渠道
                      </button>
                    ) : (
                      <span className="ml-1 font-medium text-foreground">通知渠道</span>
                    )}
                    <span>配置。</span>
                  </div>
                </div>
              ) : null}

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-muted-foreground tabular-nums">
                    已上报工作区 ({selectedNode.workspaces.length})
                  </span>
                </div>

                {selectedNode.workspaces.length > 5 ? (
                  <div className="relative flex items-center">
                    <Search
                      className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                    <Input
                      aria-label="筛选已上报工作区"
                      value={wsQuery}
                      onChange={(e) => setWsQuery(e.target.value)}
                      placeholder="筛选工作区名称或完整路径..."
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      enterKeyHint="search"
                      className="pl-8 font-mono"
                    />
                  </div>
                ) : null}

                {filteredWorkspaces.length === 0 ? (
                  <div className="rounded-[6px] border border-border bg-background/40 px-3 py-4 text-center text-xs text-muted-foreground">
                    未找到匹配的工作区目录
                  </div>
                ) : (
                  <div
                    data-testid="control-workspaces-list"
                    className="divide-y divide-border rounded-[6px] border border-border bg-background/50"
                  >
                    {filteredWorkspaces.map((ws) => (
                      <div
                        key={ws.path}
                        data-testid={`control-ws-row-${ws.key}`}
                        className="px-2.5 py-2 transition-colors duration-150 hover:bg-accent/35"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate font-mono text-xs font-medium text-foreground">
                              {ws.key}
                            </span>
                            {ws.default_branch ? (
                              <Badge variant="outline" className="font-mono text-[10px]">
                                {ws.default_branch}
                              </Badge>
                            ) : null}
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <CopyButton
                              text={ws.path}
                              label="复制路径"
                              copiedLabel="已复制"
                              variant="outline"
                            />
                            <button
                              type="button"
                              onClick={() => onPickWorkspace(selectedNode.id, ws.path)}
                              data-testid={`control-pick-ws-${ws.key}`}
                              className="inline-flex min-h-11 px-2.5 md:min-h-6 md:px-2 md:py-0.5 items-center gap-1 rounded-[5px] border border-border bg-card text-xs md:text-[11px] font-medium text-foreground transition-[color,background-color,transform] duration-150 active:scale-[0.97] hover:bg-accent cursor-pointer"
                            >
                              <Send className="h-3 w-3 text-[var(--status-running)]" strokeWidth={1.75} aria-hidden="true" />
                              派发
                            </button>
                          </div>
                        </div>
                        <div
                          className="mt-1 font-mono text-[11px] leading-snug text-muted-foreground break-all select-all"
                          data-testid={`control-ws-path-${ws.key}`}
                        >
                          {ws.path}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </TabsContent>

        {/* 5. Multi-Channel Notification Deliveries (admin only, strictly 5th tab) */}
        {canViewDeliveries ? (
          <TabsContent
            value="deliveries"
            className="mt-0 min-h-0 flex-1 flex flex-col overflow-hidden"
          >
            <div className="flex min-h-11 md:min-h-0 md:h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5 md:py-0 text-[11px] text-muted-foreground tabular-nums">
              <span className="truncate font-mono">
                {deliveryTarget
                  ? deliveryTarget.kind === "native_event"
                    ? `${deliveryTarget.event.id} (${deliveryTarget.event.notify_status})`
                    : `${deliveryTarget.run.id} (${deliveryTarget.run.notify_status})`
                  : "未选择事件或运行"}
              </span>
              {deliveryTarget && deliveries.some((d) => d.status === "failed") && onRedeliverChannel ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="redeliver-all-failed-btn"
                  disabled={Boolean(
                    redeliveringIds[
                      deliveryTarget.kind === "native_event"
                        ? deliveryTarget.event.id
                        : deliveryTarget.run.id
                    ]
                  )}
                  onClick={() =>
                    onRedeliverChannel(
                      deliveryTarget.kind,
                      deliveryTarget.kind === "native_event"
                        ? deliveryTarget.event.id
                        : deliveryTarget.run.id
                    )
                  }
                  className="min-h-11 md:min-h-0 md:h-6 px-2.5 md:px-2 text-xs md:text-[11px]"
                >
                  <RefreshCw className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                  重推失败通道
                </Button>
              ) : null}
            </div>

            {deliveryTarget ? (
              (() => {
                const summary =
                  deliveryTarget.kind === "native_event"
                    ? deliveryTarget.event.deliveries_summary
                    : deliveryTarget.run.deliveries_summary;
                return summary ? (
                  <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-background/40 px-3 py-1.5 text-[11px] text-muted-foreground tabular-nums">
                    <span>总计 {summary.total}</span>
                    <span className="text-[var(--status-done)]">送达 {summary.sent}</span>
                    <span className="text-[var(--status-running)]">排队 {summary.queued}</span>
                    <span className="text-[var(--status-failed)]">失败 {summary.failed}</span>
                  </div>
                ) : null;
              })()
            ) : null}

            <div className="relative min-h-0 flex-1 overflow-y-auto divide-y divide-border">
              {!deliveryTarget ? (
                <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                  选择受控任务或原生活动查看多渠道投递台账
                </div>
              ) : deliveriesLoading && deliveries.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                  投递记录加载中...
                </div>
              ) : deliveries.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                  该记录暂无通知投递通道流水
                </div>
              ) : (
                deliveries.map((d) => {
                  const statusVariant =
                    d.status === "sent"
                      ? "done"
                      : d.status === "queued"
                        ? "running"
                        : d.status === "failed"
                          ? "failed"
                          : "outline";
                  return (
                    <div
                      key={d.id}
                      data-testid={`delivery-row-${d.id}`}
                      data-delivery-status={d.status}
                      data-channel-kind={d.channel_kind}
                      data-route-mode={d.route_mode}
                      className="space-y-1.5 px-3 py-2.5 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Badge variant={statusVariant}>{d.status}</Badge>
                          <Badge variant="secondary" className="text-[10px]">
                            {formatDeliveryChannelKind(d.channel_kind)}
                          </Badge>
                          <span className="truncate font-medium text-foreground">
                            {d.channel_label || d.channel_id || formatDeliveryChannelKind(d.channel_kind)}
                          </span>
                        </div>
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
                          {formatShortTime(d.sent_at ?? d.updated_at)}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
                        <span className="font-sans">{formatNotifyRouteMode(d.route_mode)}</span>
                        {d.target_host ? <span>{d.target_host}</span> : null}
                        <span>触发：{d.trigger_event}</span>
                        <span>HTTP {d.http_status ?? "--"}</span>
                        <span>尝试 {d.attempts}</span>
                      </div>

                      {d.error_code || d.error_message ? (
                        <div
                          className={cn(
                            "font-mono text-[10px] break-all",
                            d.status === "skipped"
                              ? "text-muted-foreground"
                              : "text-[var(--status-failed)]"
                          )}
                        >
                          [{d.error_code || "ERROR"}] {d.error_message}
                        </div>
                      ) : null}

                      {(d.status === "failed" || d.status === "skipped") && onRedeliverChannel ? (
                        <div className="pt-0.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            data-testid={`redeliver-btn-${d.id}`}
                            disabled={Boolean(redeliveringIds[d.id])}
                            onClick={() => onRedeliverChannel(d.source_kind, d.source_id, d.id)}
                            className="min-h-11 md:min-h-0 md:h-7 px-2.5 md:px-2 text-xs md:text-[11px]"
                          >
                            <RefreshCw className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                            {redeliveringIds[d.id]
                              ? "推送中..."
                              : d.status === "skipped"
                                ? "立即推送此通道"
                                : "重推此通道"}
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  );
                })
              )}
            </div>
          </TabsContent>
        ) : null}
      </Tabs>
    </aside>
  );
}
