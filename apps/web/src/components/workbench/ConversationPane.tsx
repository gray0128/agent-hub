import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useDroppable } from "@dnd-kit/core";
import {
  Activity,
  AlertTriangle,
  ArrowLeftRight,
  Bell,
  Braces,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  FileText,
  CheckCircle2,
  GitBranch,
  GitFork,
  Info,
  Link2,
  Lock,
  RotateCcw,
  Send,
  Shield,
  SlidersHorizontal,
  Square,
  X
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SearchableSelect, type SearchableSelectOption } from "@/components/ui/searchable-select";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { apiClient } from "@/lib/api-client";
import {
  getAgentProtocol,
  getAvailableAgents,
  reconcileComposerDraft,
  resolveAgentCatalog,
  resolveAliasedModelId,
  resolveEffortState,
  resolveInitialComposerModelAndEffort
} from "@/lib/capabilities";
import {
  AUTO_FULL_OUTPUT_MAX_BYTES,
  buildRunExecutionMetadata,
  cn,
  formatBlockedReason,
  formatBytes,
  formatDurationMs,
  formatNotifyBadgeMeta,
  formatTimestamp
} from "@/lib/utils";
import {
  cancelRun,
  forkThread,
  jumpToBoardTopic,
  loadFullOutput,
  openLineageInspector,
  openRunDeliveries,
  openRunEvents,
  resolveRun,
  retryRun,
  selectRunFromInspector,
  submitComposerPrompt,
  toggleWorkbenchLabelFilter
} from "@/lib/workbench-actions";
import { useFleetStore } from "@/stores/fleet-store";
import { useNativeActivityStore } from "@/stores/native-activity-store";
import { useTaskStore } from "@/stores/task-store";
import {
  type ComposerDraft,
  hasAuthenticatedSession,
  useWorkbenchStore
} from "@/stores/workbench-store";
import type { NotifyChannelRecord, RunRecord, ThreadRecord } from "@/types";
import { CopyButton } from "./CopyButton";
import { MarkdownContent } from "./MarkdownContent";
import { RunStatusBadge } from "./StatusBadge";

const DEFAULT_OPTION_VALUE = "__default__";
const CHANNEL_VALUE_PREFIX = "channel:";
const MANAGE_CHANNELS_VALUE = "__manage_channels__";
const LONG_OUTPUT_CHARS = 4000;
const LONG_OUTPUT_LINES = 60;

function formatComposerNotifyLabel(
  notifyTarget: ComposerDraft["notifyTarget"],
  notifyChannelId: string | undefined,
  notifyChannels: readonly NotifyChannelRecord[],
  authScope: string | null
): string {
  if (notifyTarget === "mute") return "不通知";
  if (notifyTarget === "channel" && notifyChannelId) {
    const ch = notifyChannels.find((c) => c.id === notifyChannelId && c.enabled);
    if (ch) {
      return `${ch.kind === "bark" ? "Bark" : "Discord"} · ${ch.name}`;
    }
    return "按路由规则";
  }
  if (authScope === "client") {
    if (notifyTarget === "webhook") return "当前 Key Webhook";
    if (notifyTarget === "grok") return "Grok Webhook";
  }
  return "按路由规则";
}
const RESULT_TEXT_ENCODER = new TextEncoder();

function formatStructuredResult(value: unknown): {
  formatted: string;
  bytes: number;
  metricLabel: string;
} {
  let formatted: string;
  try {
    formatted = JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    formatted = String(value);
  }
  const bytes = RESULT_TEXT_ENCODER.encode(formatted).length;
  let metricLabel: string;
  if (Array.isArray(value)) {
    metricLabel = `${value.length} 项`;
  } else if (typeof value === "object" && value !== null) {
    metricLabel = `${Object.keys(value as Record<string, unknown>).length} 字段`;
  } else if (typeof value === "string") {
    metricLabel = `${[...value].length} 字符`;
  } else {
    metricLabel = typeof value;
  }
  return { formatted, bytes, metricLabel };
}

const RunEventCountText = memo(function RunEventCountText({ runId }: { runId: string }) {
  const count = useTaskStore((s) => s.eventsByRunId[runId]?.length ?? 0);
  return <>{count}</>;
});

const ThreadOutputHydrator = memo(function ThreadOutputHydrator({
  threadRuns
}: {
  threadRuns: RunRecord[];
}) {
  const { token, authRevision, authStatus } = useWorkbenchStore(
    useShallow((s) => ({
      token: s.token,
      authRevision: s.authRevision,
      authStatus: s.authStatus
    }))
  );
  const fullOutputByRunId = useTaskStore((s) => s.fullOutputByRunId);
  const hasSession = hasAuthenticatedSession(authStatus);
  const hydrationGenRef = useRef<number>(0);
  const inFlightHydrationRef = useRef<Set<string>>(new Set());
  const completedHydrationRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    hydrationGenRef.current += 1;
    inFlightHydrationRef.current.clear();
    completedHydrationRef.current.clear();
  }, [authRevision, token]);

  useEffect(() => {
    if (!hasSession || threadRuns.length === 0) return;
    const gen = hydrationGenRef.current;

    for (const run of [...threadRuns].reverse()) {
      const canHaveOutput =
        run.status === "done" ||
        run.status === "failed" ||
        run.status === "cancelled" ||
        run.status === "needs_approval";
      if (!canHaveOutput || run.output_bytes <= 0) {
        continue;
      }

      const targetView: "full" | "summary" =
        run.output_bytes <= AUTO_FULL_OUTPUT_MAX_BYTES ? "full" : "summary";

      const alreadyHydrated =
        targetView === "full"
          ? fullOutputByRunId[run.id] !== undefined ||
            run.output_md !== undefined ||
            (run.output_preview !== undefined && run.truncated === false)
          : fullOutputByRunId[run.id] !== undefined ||
            run.output_md !== undefined ||
            run.output_preview !== undefined;

      if (alreadyHydrated) {
        continue;
      }

      const key = `${run.id}:${run.status}:${run.output_bytes}:${targetView}`;
      if (inFlightHydrationRef.current.has(key) || completedHydrationRef.current.has(key)) {
        continue;
      }

      inFlightHydrationRef.current.add(key);
      void apiClient
        .fetchRunDetail(token, run.id, targetView)
        .then((res) => {
          if (hydrationGenRef.current !== gen) return;
          completedHydrationRef.current.add(key);
          const task = useTaskStore.getState();
          task.upsertRun(res.run);
          if (res.run.output_md !== undefined) {
            task.setFullOutput(run.id, res.run.output_md);
          }
        })
        .catch(() => {
          // non-fatal background sync; keeping key out of completedHydrationRef allows retry
        })
        .finally(() => {
          inFlightHydrationRef.current.delete(key);
        });
    }
  }, [fullOutputByRunId, hasSession, threadRuns, token]);

  return null;
});

const ConversationComposer = memo(function ConversationComposer({
  selectedThread,
  hasThreadRuns
}: {
  selectedThread: ThreadRecord | null;
  hasThreadRuns: boolean;
}) {
  const nodes = useFleetStore((s) => s.nodes);
  const notifyChannels = useNativeActivityStore((s) => s.notifyChannels);
  const {
    authScope,
    composer,
    composerNotice,
    submitting,
    onPatchComposer,
    setComposerNotice,
    openBrowserNotify
  } = useWorkbenchStore(
    useShallow((s) => ({
      authScope: s.authScope,
      composer: s.composer,
      composerNotice: s.composerNotice,
      submitting: s.submittingRun,
      onPatchComposer: s.patchComposer,
      setComposerNotice: s.setComposerNotice,
      openBrowserNotify: s.openBrowserNotify
    }))
  );

  const { setNodeRef: setDropRef, isOver } = useDroppable({
    id: "composer-workdir-dropzone"
  });

  const lastCompositionEndRef = useRef<number>(0);
  const [composing, setComposing] = useState(false);
  const [mobileParamsOpen, setMobileParamsOpen] = useState(false);
  const [mobileComposerCollapsed, setMobileComposerCollapsed] = useState(false);
  const [customModelMode, setCustomModelMode] = useState(false);

  const nodesById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const selectedNode = nodesById.get(composer.nodeId);
  const workspaces = selectedNode?.workspaces ?? [];

  const isReplyMode = composer.mode === "reply" && selectedThread !== null;
  const targetNodeId = isReplyMode ? selectedThread.node_id : composer.nodeId;
  const targetNode = nodesById.get(targetNodeId);

  const availableAgents = useMemo(() => getAvailableAgents(targetNode), [targetNode]);
  const agentOptions = useMemo(
    () =>
      isReplyMode && selectedThread && !availableAgents.includes(selectedThread.agent)
        ? [selectedThread.agent, ...availableAgents]
        : availableAgents,
    [availableAgents, isReplyMode, selectedThread]
  );
  const selectedThreadProtocol = selectedThread
    ? getAgentProtocol(nodesById.get(selectedThread.node_id), selectedThread.agent)
    : undefined;
  const catalog = useMemo(
    () => resolveAgentCatalog(targetNode, composer.agent),
    [targetNode, composer.agent]
  );
  const effortState = useMemo(
    () => resolveEffortState(targetNode, composer.agent, composer.model),
    [targetNode, composer.agent, composer.model]
  );
  const displayDefaultModel = useMemo(
    () =>
      catalog.defaultModel
        ? resolveAliasedModelId(targetNode, catalog.defaultModel, catalog.models)
        : "",
    [targetNode, catalog.defaultModel, catalog.models]
  );
  const hasAvailableAgents = availableAgents.length > 0;
  const canSubmit = !submitting && Boolean(composer.prompt.trim()) && (isReplyMode || Boolean(composer.agent));

  const enabledNotifyChannels = useMemo(
    () => notifyChannels.filter((c) => c.enabled),
    [notifyChannels]
  );

  useEffect(() => {
    if (authScope === "admin" && (composer.notifyTarget === "webhook" || composer.notifyTarget === "grok")) {
      onPatchComposer({ notifyTarget: "none", notifyChannelId: "" });
      return;
    }
    if (composer.notifyTarget === "channel") {
      const invalidForScope = authScope === "client";
      const missingChannel =
        notifyChannels.length > 0 &&
        !enabledNotifyChannels.some((c) => c.id === composer.notifyChannelId);
      if (invalidForScope || missingChannel) {
        onPatchComposer({ notifyTarget: "none", notifyChannelId: "" });
      }
    }
  }, [authScope, composer.notifyChannelId, composer.notifyTarget, enabledNotifyChannels, notifyChannels.length, onPatchComposer]);

  useEffect(() => {
    if (!catalog.allowManual && customModelMode) {
      setCustomModelMode(false);
    }
    const patch = reconcileComposerDraft(
      composer,
      targetNode,
      isReplyMode,
      catalog.allowManual && customModelMode
    );
    if (patch) {
      onPatchComposer(patch);
    }
  }, [
    composer.agent,
    composer.model,
    composer.effort,
    targetNode,
    isReplyMode,
    catalog.allowManual,
    customModelMode,
    onPatchComposer
  ]);

  useEffect(() => {
    if (!hasThreadRuns || composer.mode === "new" || composer.prompt.trim() !== "") {
      setMobileComposerCollapsed(false);
    }
  }, [composer.mode, composer.prompt, hasThreadRuns]);

  const showMobileComposerToggle = hasThreadRuns;
  const isMobileComposerCompact = showMobileComposerToggle && mobileComposerCollapsed;

  const modelInCatalog = catalog.models.some((m) => m.id === composer.model);
  const showCustomModelInput =
    catalog.allowManual &&
    (customModelMode || (catalog.status !== "pending" && composer.model !== "" && !modelInCatalog));
  const modelSelectValue = composer.model ? composer.model : DEFAULT_OPTION_VALUE;
  const effortSelectValue = !effortState.supportsEffort
    ? DEFAULT_OPTION_VALUE
    : composer.effort && effortState.efforts.includes(composer.effort)
      ? composer.effort
      : DEFAULT_OPTION_VALUE;

  const workdirOptions = useMemo<SearchableSelectOption[]>(() => {
    const list: SearchableSelectOption[] = workspaces.map((ws) => ({
      value: ws.path,
      label: ws.key,
      description: ws.path,
      keywords: `${ws.key} ${ws.path}`,
      testId: `composer-workdir-option-${ws.key}`
    }));
    if (composer.workdir && !workspaces.some((w) => w.path === composer.workdir)) {
      list.push({
        value: composer.workdir,
        label: composer.workdir,
        keywords: composer.workdir
      });
    }
    return list;
  }, [composer.workdir, workspaces]);

  const modelOptions = useMemo<SearchableSelectOption[]>(() => {
    const list: SearchableSelectOption[] = [
      {
        value: DEFAULT_OPTION_VALUE,
        label: displayDefaultModel ? `跟随默认 (${displayDefaultModel})` : "跟随节点默认",
        keywords: `默认 default ${displayDefaultModel}`,
        testId: "composer-model-option-default"
      }
    ];
    for (const m of catalog.models) {
      list.push({
        value: m.id,
        label: m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id,
        keywords: `${m.label} ${m.id}`,
        testId: `composer-model-option-${m.id}`
      });
    }
    if (composer.model !== "" && !modelInCatalog) {
      list.push({
        value: composer.model,
        label: composer.model,
        keywords: composer.model
      });
    }
    return list;
  }, [catalog.models, composer.model, displayDefaultModel, modelInCatalog]);

  const notifySelectValue =
    composer.notifyTarget === "channel" &&
    composer.notifyChannelId &&
    authScope !== "client" &&
    enabledNotifyChannels.some((c) => c.id === composer.notifyChannelId)
      ? `${CHANNEL_VALUE_PREFIX}${composer.notifyChannelId}`
      : composer.notifyTarget === "mute"
        ? "mute"
        : authScope === "client" &&
            (composer.notifyTarget === "webhook" || composer.notifyTarget === "grok")
          ? composer.notifyTarget
          : "none";

  const notifySummaryLabel = formatComposerNotifyLabel(
    composer.notifyTarget,
    composer.notifyChannelId,
    enabledNotifyChannels,
    authScope
  );

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== "Enter" || e.shiftKey) return;
    const native = e.nativeEvent;
    if (
      composing ||
      native.isComposing ||
      native.keyCode === 229 ||
      Date.now() - lastCompositionEndRef.current < 50
    ) {
      return;
    }
    e.preventDefault();
    if (canSubmit) {
      void submitComposerPrompt();
    }
  }

  return (
    <form
      ref={setDropRef}
      onSubmit={(e) => {
        e.preventDefault();
        if (canSubmit) {
          void submitComposerPrompt();
        }
      }}
      data-testid="prompt-composer"
      className={cn(
        "relative shrink-0 border-t border-border bg-surface-elevated pt-2.5 pb-[max(0.75rem,var(--safe-bottom))] pl-[max(0.75rem,var(--safe-left))] pr-[max(0.75rem,var(--safe-right))] sm:p-3 sm:pb-[max(0.75rem,var(--safe-bottom))] transition-colors duration-150",
        isOver && "bg-[var(--status-running)]/10 border-[var(--status-running)]"
      )}
    >
      {isMobileComposerCompact ? (
        <div className="flex items-center justify-between gap-2 md:hidden">
          <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground">
            {isReplyMode
              ? `续聊 ${selectedThread.node_id}:${selectedThread.project_key} · ${selectedThread.agent}`
              : `新建 ${composer.nodeId || "节点"} · ${composer.agent || "无可用 Agent"}`}
          </span>
          <button
            type="button"
            data-testid="toggle-mobile-composer"
            aria-expanded={false}
            onClick={() => {
              setMobileComposerCollapsed(false);
              window.requestAnimationFrame(() => {
                document.getElementById("prompt-input")?.focus();
              });
            }}
            className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-[5px] border border-border bg-card px-2.5 text-xs font-medium text-foreground hover:bg-accent cursor-pointer"
          >
            <ChevronUp className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            展开输入指令
          </button>
        </div>
      ) : null}

      <div className={cn(isMobileComposerCompact && "hidden md:block")}>
        {composerNotice ? (
          <div
            role="status"
            data-testid="composer-notice"
            className="mb-2 flex items-center justify-between gap-2 rounded-[5px] border border-[var(--status-running)]/35 bg-[var(--status-running)]/10 px-2.5 py-1.5 text-[11px] text-foreground text-pretty"
          >
            <span>{composerNotice}</span>
            <button
              type="button"
              onClick={() => setComposerNotice(null)}
              aria-label="关闭提示"
              className="inline-flex min-h-11 px-2 md:min-h-0 md:px-0 shrink-0 items-center text-xs md:text-[10px] text-muted-foreground hover:text-foreground cursor-pointer"
            >
              关闭
            </button>
          </div>
        ) : null}
        {targetNode?.status === "offline" ? (
          <div className="mb-2 rounded-[5px] border border-[var(--status-approval)]/40 bg-[var(--status-approval)]/10 px-2.5 py-1 text-[11px] text-[var(--status-approval)] text-pretty">
            目标节点当前离线。现在提交的任务将安全进入排队队列，并在节点上线后自动开始执行。
          </div>
        ) : null}
        {!isReplyMode && targetNode && !hasAvailableAgents ? (
          <div
            data-testid="composer-no-agents-notice"
            className="mb-2 rounded-[5px] border border-border bg-muted/40 px-2.5 py-1 text-[11px] text-muted-foreground text-pretty"
          >
            目标节点未上报可用 Agent 能力，暂不可派发新任务。
          </div>
        ) : null}

        {composer.boardTopicId ? (
          <div
            data-testid="composer-board-topic-badge"
            className="mb-2 flex items-center justify-between gap-2 rounded-[5px] border border-border bg-background/70 px-2.5 py-1 text-[11px]"
          >
            <span className="truncate font-mono text-muted-foreground">
              关联协同板主题：<span className="text-foreground">{composer.boardTopicId}</span>
            </span>
            <button
              type="button"
              aria-label="取消关联协同板主题"
              onClick={() => onPatchComposer({ boardTopicId: null })}
              className="inline-flex min-h-11 px-2 md:min-h-0 md:px-1 items-center gap-0.5 text-xs md:text-[10px] text-muted-foreground hover:text-foreground cursor-pointer"
            >
              <X className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
              解绑
            </button>
          </div>
        ) : null}

        {/* Target binding mode strip: Reply (locked) vs New (selectable) */}
        {isReplyMode ? (
          <div className="mb-2 flex items-center justify-between gap-1.5 rounded-[6px] border border-border bg-background/60 px-2.5 py-1 md:py-1.5">
            <div className="flex min-w-0 items-center gap-1.5 text-[11px]">
              <Lock className="h-3 w-3 shrink-0 text-[var(--status-running)]" strokeWidth={1.75} aria-hidden="true" />
              <span className="hidden sm:inline shrink-0 font-medium text-foreground">续聊绑定</span>
              <span className="inline-flex min-w-0 items-center gap-1 truncate font-mono text-muted-foreground" title={selectedThread.workdir}>
                <span className="truncate">
                  {selectedThread.node_id}:{selectedThread.project_key} · {selectedThread.agent}
                </span>
                {selectedThreadProtocol === "acp" ? (
                  <span className="shrink-0 rounded-[3px] border border-border bg-muted/60 px-1 py-px text-[9px] font-medium uppercase tracking-wider text-muted-foreground">
                    ACP
                  </span>
                ) : null}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => onPatchComposer({ mode: "new" })}
                data-testid="switch-to-new-thread-btn"
                className="inline-flex min-h-11 sm:min-h-0 shrink-0 items-center gap-1 rounded-[4px] border border-border bg-card px-2.5 sm:px-2 py-1 sm:py-0.5 text-xs sm:text-[11px] font-medium text-foreground hover:bg-accent cursor-pointer"
              >
                <ArrowLeftRight className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                <span className="hidden sm:inline">切换为新建会话</span>
                <span className="sm:hidden">新建</span>
              </button>
              {showMobileComposerToggle ? (
                <button
                  type="button"
                  data-testid="toggle-mobile-composer"
                  aria-expanded={true}
                  onClick={() => setMobileComposerCollapsed(true)}
                  className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-[4px] border border-border bg-card px-2.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer md:hidden"
                >
                  <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                  收起
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="mb-2 space-y-1.5">
            {selectedThread ? (
              <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span>新建独立会话</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      const sameBinding =
                        selectedThread.node_id === composer.nodeId &&
                        selectedThread.agent === composer.agent;
                      setCustomModelMode(false);
                      onPatchComposer({
                        mode: "reply",
                        nodeId: selectedThread.node_id,
                        workdir: selectedThread.workdir,
                        agent: selectedThread.agent,
                        ...(sameBinding ? {} : { model: "", effort: "" })
                      });
                    }}
                    className="inline-flex min-h-11 sm:min-h-0 items-center px-2 sm:px-0 text-xs sm:text-[11px] font-medium text-[var(--status-running)] hover:underline cursor-pointer"
                  >
                    返回当前会话续聊
                  </button>
                  {showMobileComposerToggle ? (
                    <button
                      type="button"
                      data-testid="toggle-mobile-composer"
                      aria-expanded={true}
                      onClick={() => setMobileComposerCollapsed(true)}
                      className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-[4px] border border-border bg-card px-2.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer md:hidden"
                    >
                      <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                      收起
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
            <div className="grid grid-cols-2 gap-1.5">
              <div className="min-w-0">
                <label htmlFor="composer-node" className="mb-1 block text-[10px] text-muted-foreground">
                  选择节点
                </label>
                <Select
                  value={composer.nodeId || undefined}
                  onValueChange={(v) => {
                    const n = nodesById.get(v);
                    const nextAgents = getAvailableAgents(n);
                    const nextAgent = nextAgents.includes(composer.agent)
                      ? composer.agent
                      : (nextAgents[0] ?? "");
                    const { model: nextModel, effort: nextEffort } =
                      resolveInitialComposerModelAndEffort(n, nextAgent);
                    setCustomModelMode(false);
                    onPatchComposer({
                      mode: "new",
                      nodeId: v,
                      workdir: n?.workspaces[0]?.path ?? "",
                      agent: nextAgent,
                      model: nextModel,
                      effort: nextEffort
                    });
                  }}
                >
                  <SelectTrigger id="composer-node" aria-label="选择节点">
                    <SelectValue placeholder="选择节点" />
                  </SelectTrigger>
                  <SelectContent>
                    {nodes.map((n) => (
                      <SelectItem key={n.id} value={n.id} data-testid={`composer-node-option-${n.id}`}>
                        {n.id} ({n.status === "online" ? "在线" : n.status === "draining" ? "已排空" : "离线"})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="min-w-0">
                <label htmlFor="composer-workdir" className="mb-1 block text-[10px] text-muted-foreground">
                  工作目录
                </label>
                <SearchableSelect
                  id="composer-workdir"
                  ariaLabel="工作目录"
                  value={composer.workdir}
                  onValueChange={(v) => onPatchComposer({ mode: "new", workdir: v })}
                  options={workdirOptions}
                  placeholder={composer.workdir || "工作目录"}
                  searchPlaceholder="搜索工作目录或路径..."
                  emptyText="无匹配工作目录"
                />
              </div>
            </div>
          </div>
        )}

        {/* Mobile compact parameter toggle (< 640px) */}
        <div className="mb-2 flex items-center justify-between gap-2 sm:hidden">
          <span className="truncate font-mono text-[11px] text-muted-foreground">
            {composer.agent || "无可用 Agent"} · {composer.model || displayDefaultModel || "default"} ·{" "}
            {composer.effort || effortState.defaultEffort || (effortState.supportsEffort ? "auto" : "无档位")} ·{" "}
            {notifySummaryLabel}
          </span>
          <button
            type="button"
            data-testid="toggle-mobile-params"
            aria-expanded={mobileParamsOpen}
            onClick={() => setMobileParamsOpen((v) => !v)}
            className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-[5px] border border-border bg-background/70 px-2.5 text-xs text-foreground cursor-pointer"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            {mobileParamsOpen ? "收起参数" : "参数"}
          </button>
        </div>

        {/* Agent, Model, Effort & Notification Channel */}
        <div
          className={cn(
            "mb-2 gap-1.5 sm:grid sm:grid-cols-4",
            mobileParamsOpen ? "grid grid-cols-2" : "hidden"
          )}
        >
          <div className="min-w-0">
            <label htmlFor="composer-agent" className="mb-1 block text-[10px] text-muted-foreground">
              Agent
            </label>
            <Select
              disabled={isReplyMode || agentOptions.length === 0}
              value={composer.agent || undefined}
              onValueChange={(v) => {
                const { model: nextModel, effort: nextEffort } =
                  resolveInitialComposerModelAndEffort(targetNode, v);
                setCustomModelMode(false);
                onPatchComposer({
                  agent: v,
                  model: nextModel,
                  effort: nextEffort
                });
              }}
            >
              <SelectTrigger
                id="composer-agent"
                aria-label="Agent"
                disabled={isReplyMode || agentOptions.length === 0}
              >
                <SelectValue placeholder={agentOptions.length === 0 ? "暂无可用 Agent" : "选择 Agent"} />
              </SelectTrigger>
              <SelectContent>
                {agentOptions.map((a) => {
                  const proto = getAgentProtocol(targetNode, a);
                  return (
                    <SelectItem key={a} value={a} data-testid={`composer-agent-option-${a}`}>
                      <span className="inline-flex items-center gap-1.5 font-mono">
                        <span>{a}</span>
                        {proto === "acp" ? (
                          <span className="rounded-[3px] border border-border bg-muted px-1 py-px text-[9px] font-medium uppercase tracking-wider text-muted-foreground">
                            ACP
                          </span>
                        ) : null}
                      </span>
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          </div>

          <div className="min-w-0">
            <label
              htmlFor={showCustomModelInput ? "composer-model-custom" : "composer-model"}
              className="mb-1 block text-[10px] text-muted-foreground"
            >
              模型
            </label>
            {showCustomModelInput ? (
              <div className="flex items-center gap-1">
                <Input
                  id="composer-model-custom"
                  data-testid="composer-model-custom-input"
                  value={composer.model}
                  onChange={(e) => onPatchComposer({ model: e.target.value })}
                  placeholder={displayDefaultModel ? `默认: ${displayDefaultModel}` : "输入模型 ID"}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  className="font-mono"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setCustomModelMode(false);
                    const nextEffState = resolveEffortState(targetNode, composer.agent, "");
                    onPatchComposer({
                      model: "",
                      effort: nextEffState.supportsEffort ? composer.effort : ""
                    });
                  }}
                  className="min-h-11 sm:min-h-0 sm:h-8 shrink-0 px-2.5 text-xs sm:text-[11px]"
                >
                  列表
                </Button>
              </div>
            ) : (
              <SearchableSelect
                id="composer-model"
                ariaLabel="模型"
                value={modelSelectValue}
                onValueChange={(v) => {
                  setCustomModelMode(false);
                  const nextModel = v === DEFAULT_OPTION_VALUE ? "" : v;
                  const nextEffState = resolveEffortState(targetNode, composer.agent, nextModel);
                  let nextEffort = composer.effort;
                  if (!nextEffState.supportsEffort) {
                    nextEffort = "";
                  } else if (nextEffort !== "" && !nextEffState.efforts.includes(nextEffort)) {
                    nextEffort = nextEffState.defaultEffort || nextEffState.efforts[0] || "";
                  }
                  onPatchComposer({ model: nextModel, effort: nextEffort });
                }}
                options={modelOptions}
                placeholder="跟随节点默认"
                searchPlaceholder="搜索模型名称或 ID..."
                emptyText="无匹配模型"
                footerAction={
                  catalog.allowManual
                    ? {
                        label: "手动输入模型...",
                        testId: "composer-model-option-custom",
                        onSelect: () => setCustomModelMode(true)
                      }
                    : undefined
                }
              />
            )}
          </div>

          <div className="min-w-0">
            <label htmlFor="composer-effort" className="mb-1 block text-[10px] text-muted-foreground">
              推理强度
            </label>
            <Select
              disabled={!effortState.supportsEffort}
              value={effortSelectValue}
              onValueChange={(v) =>
                onPatchComposer({
                  effort:
                    v === DEFAULT_OPTION_VALUE
                      ? ""
                      : (effortState.efforts.find((item) => item === v) ?? "")
                })
              }
            >
              <SelectTrigger id="composer-effort" aria-label="推理强度" disabled={!effortState.supportsEffort}>
                <SelectValue placeholder={!effortState.supportsEffort ? "无推理档位" : "默认 / 自动"} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={DEFAULT_OPTION_VALUE} data-testid="composer-effort-option-default">
                  {!effortState.supportsEffort
                    ? "当前模型无推理档位"
                    : effortState.defaultEffort
                      ? `跟随默认 (${effortState.defaultEffort})`
                      : "默认 / 自动"}
                </SelectItem>
                {effortState.efforts.map((eff) => (
                  <SelectItem key={eff} value={eff} data-testid={`composer-effort-option-${eff}`}>
                    {eff}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="min-w-0">
            <label htmlFor="composer-notify" className="mb-1 block text-[10px] text-muted-foreground">
              通知渠道
            </label>
            <Select
              value={notifySelectValue}
              onValueChange={(v) => {
                if (v === MANAGE_CHANNELS_VALUE) {
                  openBrowserNotify("channels");
                  return;
                }
                if (v.startsWith(CHANNEL_VALUE_PREFIX)) {
                  onPatchComposer({
                    notifyTarget: "channel",
                    notifyChannelId: v.slice(CHANNEL_VALUE_PREFIX.length)
                  });
                  return;
                }
                onPatchComposer({
                  notifyTarget: v as ComposerDraft["notifyTarget"],
                  notifyChannelId: ""
                });
              }}
            >
              <SelectTrigger id="composer-notify" aria-label="通知渠道">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none" data-testid="composer-notify-option-none">
                  按路由规则
                </SelectItem>
                {authScope === "client" ? (
                  <>
                    <SelectItem value="webhook" data-testid="composer-notify-option-webhook">
                      当前 Key Webhook
                    </SelectItem>
                    {composer.notifyTarget === "grok" ? (
                      <SelectItem value="grok">Grok Webhook</SelectItem>
                    ) : null}
                  </>
                ) : (
                  enabledNotifyChannels.map((ch) => (
                    <SelectItem
                      key={ch.id}
                      value={`${CHANNEL_VALUE_PREFIX}${ch.id}`}
                      data-testid={`composer-notify-option-${ch.id}`}
                    >
                      {ch.kind === "bark" ? "Bark" : "Discord"} · {ch.name}
                    </SelectItem>
                  ))
                )}
                <SelectItem value="mute" data-testid="composer-notify-option-mute">
                  不通知
                </SelectItem>
                {authScope === "admin" ? (
                  <SelectItem value={MANAGE_CHANNELS_VALUE} data-testid="composer-notify-option-manage">
                    配置通知渠道...
                  </SelectItem>
                ) : null}
              </SelectContent>
            </Select>
          </div>
        </div>

        <label htmlFor="prompt-input" className="sr-only">
          任务指令
        </label>
        <Textarea
          id="prompt-input"
          value={composer.prompt}
          onChange={(e) => onPatchComposer({ prompt: e.target.value })}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => {
            setComposing(false);
            lastCompositionEndRef.current = Date.now();
          }}
          onKeyDown={handleKeyDown}
          placeholder="输入任务指令（Enter 发送，Shift+Enter 换行）..."
          className="min-h-[64px] sm:min-h-[68px]"
        />

        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <label className="inline-flex min-h-11 sm:min-h-0 items-center gap-1.5 cursor-pointer">
              <Switch
                checked={composer.sandbox}
                onCheckedChange={(checked) => onPatchComposer({ sandbox: checked })}
              />
              <Shield className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              <span>沙箱隔离</span>
            </label>
          </div>

          <Button
            type="submit"
            disabled={!canSubmit}
            data-testid="submit-run-button"
            className="min-h-11 sm:min-h-0 sm:h-8 px-4"
          >
            <Send className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            {submitting ? "派发中..." : "发送指令"}
          </Button>
        </div>
      </div>
    </form>
  );
});

export function ConversationPane() {
  const nodes = useFleetStore((s) => s.nodes);
  const { threads, allRuns, fullOutputByRunId, selectedThreadId, rawSelectedRunId, onSelectRun } =
    useTaskStore(
      useShallow((s) => ({
        threads: s.threads,
        allRuns: s.runs,
        fullOutputByRunId: s.fullOutputByRunId,
        selectedThreadId: s.selectedThreadId,
        rawSelectedRunId: s.selectedRunId,
        onSelectRun: s.selectRun
      }))
    );
  const { authScope, activeLabelFilters, retryingRunIds } = useWorkbenchStore(
    useShallow((s) => ({
      authScope: s.authScope,
      activeLabelFilters: s.labelFilters,
      retryingRunIds: s.retryingRunIds
    }))
  );

  const [expandedMetaRuns, setExpandedMetaRuns] = useState<Record<string, boolean>>({});
  const [expandedPrompts, setExpandedPrompts] = useState<Record<string, boolean>>({});
  const [expandedOutputs, setExpandedOutputs] = useState<Record<string, boolean>>({});

  const nodesById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const selectedThread = useMemo(
    () => threads.find((t) => t.id === selectedThreadId) ?? null,
    [selectedThreadId, threads]
  );

  const threadRuns = useMemo(() => {
    if (!selectedThreadId) return [];
    return allRuns
      .filter((r) => r.thread_id === selectedThreadId)
      .slice()
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id));
  }, [allRuns, selectedThreadId]);

  const selectedRun = useMemo(() => {
    if (rawSelectedRunId) {
      const found = allRuns.find((r) => r.id === rawSelectedRunId);
      if (found) return found;
    }
    return threadRuns[threadRuns.length - 1] ?? null;
  }, [allRuns, rawSelectedRunId, threadRuns]);

  const selectedRunId = selectedRun?.id ?? null;

  const hasLineage = useMemo(() => {
    if (!selectedRun) return false;
    if (selectedRun.depth > 0) return true;
    if (
      selectedRun.plan_id ||
      selectedRun.retry_of_run_id ||
      (selectedRun.depends_on_run_ids?.length ?? 0) > 0
    ) {
      return true;
    }
    return allRuns.some(
      (r) =>
        r.id !== selectedRun.id &&
        (r.root_run_id === selectedRun.root_run_id ||
          (Boolean(selectedRun.plan_id) && r.plan_id === selectedRun.plan_id) ||
          r.depends_on_run_ids?.includes(selectedRun.id) ||
          r.retry_of_run_id === selectedRun.id)
    );
  }, [allRuns, selectedRun]);

  const approvalRun = threadRuns.find((r) => r.status === "needs_approval") ?? null;
  const selectedThreadProtocol = selectedThread
    ? getAgentProtocol(nodesById.get(selectedThread.node_id), selectedThread.agent)
    : undefined;

  const onToggleLabelFilter = toggleWorkbenchLabelFilter;
  const onJumpToRun = selectRunFromInspector;
  const onOpenBoardTopic = jumpToBoardTopic;
  const onLoadFullOutput = loadFullOutput;
  const onCancelRun = cancelRun;
  const onRetryRun = retryRun;
  const onResolveRun = resolveRun;
  const onForkThread = forkThread;
  const onOpenLineage = openLineageInspector;
  const onOpenRunEvents = openRunEvents;
  const onOpenRunDeliveries = authScope === "admin" ? openRunDeliveries : undefined;

  return (
    <section
      data-testid="conversation-pane"
      className="relative flex h-full min-w-0 flex-col bg-background overflow-hidden"
    >
      <ThreadOutputHydrator threadRuns={threadRuns} />
      {/* Active Thread Bar */}
      <div className="flex min-h-12 md:min-h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-3 sm:px-4 py-1.5">
        {selectedThread ? (
          <>
            <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
              <h2 className="min-w-0 truncate text-xs font-semibold text-foreground text-balance">
                {selectedThread.title || selectedThread.project_key}
              </h2>
              <span
                title={selectedThread.workdir}
                className="inline-flex max-w-[128px] sm:max-w-none shrink-0 items-center gap-1 truncate rounded-[4px] border border-border px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground"
              >
                {selectedThread.node_id}:{selectedThread.project_key}
              </span>
              <span className="hidden sm:inline-flex shrink-0 items-center gap-1 rounded-[4px] border border-border px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground">
                <span>{selectedThread.agent}</span>
                {selectedThreadProtocol === "acp" ? (
                  <span className="rounded-[2px] border border-border/80 bg-muted px-1 text-[9px] font-medium uppercase tracking-wider text-muted-foreground">
                    ACP
                  </span>
                ) : null}
              </span>
              <CopyButton
                text={selectedThread.workdir}
                ariaLabel={`复制工作目录 ${selectedThread.workdir}`}
                title={`复制目录路径：${selectedThread.workdir}`}
                className="hidden sm:inline-flex"
              />
              {selectedThread.native_session_id ? (
                <span
                  title={`native session: ${selectedThread.native_session_id}`}
                  className="hidden lg:inline text-[10px] font-mono text-muted-foreground"
                >
                  session:{selectedThread.native_session_id.slice(0, 12)}
                </span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {hasLineage && onOpenLineage ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={onOpenLineage}
                  className="min-h-11 md:min-h-0 md:h-7 px-2 text-xs md:text-[11px]"
                >
                  <GitFork className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                  <span className="hidden sm:inline">委派拓扑</span>
                  <span className="sm:hidden">拓扑</span>
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => onForkThread(selectedThread)}
                className="min-h-11 md:min-h-0 md:h-7 px-2.5 text-xs md:text-[11px]"
              >
                <GitBranch className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                <span className="hidden sm:inline">分叉会话</span>
                <span className="sm:hidden">分叉</span>
              </Button>
            </div>
          </>
        ) : (
          <div className="text-xs text-muted-foreground">新建任务或选择左侧会话查看执行流</div>
        )}
      </div>

      {/* Needs Approval Amber Banner */}
      {approvalRun ? (
        <div
          data-testid="needs-approval-banner"
          role="status"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--status-approval)]/40 bg-[var(--status-approval)]/10 px-4 py-2.5"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle
              className="h-4 w-4 shrink-0 text-[var(--status-approval)]"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <div className="min-w-0">
              <div className="text-xs font-semibold text-[var(--status-approval)]">
                等待人工审批 · {approvalRun.id}
              </div>
              <div className="truncate text-[11px] text-muted-foreground font-mono">
                {approvalRun.remote_control_url ? (
                  <a
                    href={approvalRun.remote_control_url}
                    target="_blank"
                    rel="noreferrer"
                    className="underline underline-offset-2 hover:text-foreground"
                  >
                    {approvalRun.remote_control_url}
                  </a>
                ) : (
                  "请在终端远程控制链接中放行执行"
                )}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {approvalRun.remote_control_url ? (
              <Button
                asChild
                size="sm"
                variant="outline"
                className="min-h-11 md:min-h-0 md:h-7 border-[var(--status-approval)]/50"
              >
                <a
                  href={approvalRun.remote_control_url}
                  target="_blank"
                  rel="noreferrer"
                  data-testid="open-remote-approval-link"
                >
                  <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                  打开远程审批
                </a>
              </Button>
            ) : null}
            {onResolveRun ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="resolve-approval-btn"
                onClick={() => onResolveRun(approvalRun.id)}
                className="min-h-11 md:min-h-0 md:h-7 border-[var(--status-approval)]/50"
              >
                <CheckCircle2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                标记已放行
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Run Timeline Feed */}
      <div className="relative min-h-0 flex-1 overflow-y-auto divide-y divide-border">
        {threadRuns.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-1.5 px-6 text-center">
            <p className="text-sm font-medium text-foreground text-balance">
              尚未创建任务。请在底部选择节点与项目目录并输入指令。
            </p>
            <p className="max-w-md text-xs text-muted-foreground text-pretty">
              支持从左侧工作区芯片或右侧节点控制面板快速选定目录并派发至本地 Agent。
            </p>
          </div>
        ) : (
          threadRuns.map((run) => {
            const isSelected = selectedRunId === run.id;
            const fullText =
              fullOutputByRunId[run.id] ??
              run.output_md ??
              (run.truncated === false ? run.output_preview : undefined);
            const hasFullOutput = fullText !== undefined && fullText !== "";
            const previewText = !hasFullOutput ? run.output_preview : undefined;
            const canHaveOutput =
              run.status === "done" ||
              run.status === "failed" ||
              run.status === "cancelled" ||
              run.status === "needs_approval";
            const hasUnloadedOutput = canHaveOutput && run.output_bytes > 0 && !hasFullOutput;
            const copyableText = (hasFullOutput ? fullText : undefined) ?? previewText ?? run.summary;
            const isActive =
              run.status === "waiting" ||
              run.status === "queued" ||
              run.status === "claimed" ||
              run.status === "running" ||
              run.status === "needs_approval";
            const blockedMeta =
              run.status === "waiting" ? formatBlockedReason(run.blocked_reason) : null;
            const hasWaitingDependents = allRuns.some(
              (r) => r.status === "waiting" && r.depends_on_run_ids?.includes(run.id)
            );
            const hasDelegationChildren = allRuns.some(
              (r) =>
                r.parent_run_id === run.id &&
                (r.status === "waiting" ||
                  r.status === "queued" ||
                  r.status === "claimed" ||
                  r.status === "running" ||
                  r.status === "needs_approval")
            );
            const canCascadeCancel = isActive && (hasWaitingDependents || hasDelegationChildren);
            const canRetry =
              (run.status === "failed" || run.status === "cancelled") && Boolean(onRetryRun);
            const jumpToRun = onJumpToRun ?? onSelectRun;
            const notifyMeta = formatNotifyBadgeMeta(run.notify_status, run.webhook_armed);
            const metaExpanded = Boolean(expandedMetaRuns[run.id]);
            const runMeta = buildRunExecutionMetadata(
              run,
              selectedThread?.native_session_id,
              nodesById.get(run.node_id)
            );
            const rawPrompt = run.prompt ?? "";
            const isLongPrompt = rawPrompt.length > 260 || rawPrompt.split("\n").length > 5;
            const promptExpanded = Boolean(expandedPrompts[run.id]);
            const lineCount = hasFullOutput ? fullText.split("\n").length : 0;
            const isLongOutput =
              hasFullOutput && (fullText.length > LONG_OUTPUT_CHARS || lineCount > LONG_OUTPUT_LINES);
            const outputExpanded = Boolean(expandedOutputs[run.id]);
            const labelEntries = Object.entries(run.labels ?? {}).slice(0, 16);
            const structuredResult =
              run.result !== null && run.result !== undefined
                ? formatStructuredResult(run.result)
                : null;

            return (
              <article
                key={run.id}
                data-testid={`run-row-${run.id}`}
                data-run-id={run.id}
                onClick={() => onSelectRun(run.id)}
                className={cn(
                  "py-3 pr-4 transition-colors duration-150 cursor-pointer",
                  isSelected
                    ? "border-l-2 border-l-[var(--status-running)] bg-surface-elevated/90 pl-3.5"
                    : "pl-4 hover:bg-surface-elevated/40"
                )}
              >
                <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-2 gap-y-1">
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                    <RunStatusBadge status={run.status} blockedReason={run.blocked_reason} />
                    <span className="min-w-0 max-w-full truncate text-xs font-mono text-foreground">{run.id}</span>
                    {run.plan_key || run.plan_id ? (
                      <Badge
                        variant="outline"
                        className="shrink-0 whitespace-nowrap font-mono text-[10px]"
                        title={run.plan_id ? `Plan ${run.plan_id}` : undefined}
                      >
                        {run.plan_key ? `plan:${run.plan_key}` : run.plan_id}
                      </Badge>
                    ) : null}
                    {run.actor_profile ? (
                      <Badge variant="secondary" className="shrink-0 whitespace-nowrap font-mono text-[10px]">
                        {run.actor_profile}
                      </Badge>
                    ) : null}
                    {run.board_topic_id ? (
                      onOpenBoardTopic ? (
                        <button
                          type="button"
                          data-testid={`run-open-board-${run.id}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenBoardTopic(run.board_topic_id!);
                          }}
                          className="inline-flex min-h-11 px-2 md:min-h-6 md:px-1.5 items-center gap-1 rounded-[5px] border border-border bg-card font-mono text-[11px] md:text-[10px] text-[var(--status-running)] hover:bg-accent cursor-pointer shrink-0 whitespace-nowrap"
                        >
                          <span>{run.board_topic_id}</span>
                          <ExternalLink className="h-2.5 w-2.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                        </button>
                      ) : (
                        <Badge variant="outline" className="shrink-0 whitespace-nowrap font-mono text-[10px]">
                          {run.board_topic_id}
                        </Badge>
                      )
                    ) : null}
                    {run.retry_of_run_id ? (
                      <button
                        type="button"
                        data-testid={`run-retry-of-${run.id}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          jumpToRun(run.retry_of_run_id!);
                        }}
                        className="inline-flex min-h-11 px-2 md:min-h-6 md:px-1.5 items-center gap-1 rounded-[5px] border border-border bg-card font-mono text-[11px] md:text-[10px] text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer shrink-0 whitespace-nowrap"
                      >
                        <RotateCcw className="h-2.5 w-2.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                        <span>重试自 {run.retry_of_run_id}</span>
                      </button>
                    ) : null}
                    {run.depth > 0 ? (
                      <Badge variant="outline" className="shrink-0 whitespace-nowrap font-mono text-[10px]">
                        depth={run.depth}
                      </Badge>
                    ) : null}
                    {!run.sandbox ? (
                      <Badge variant="approval" className="shrink-0 whitespace-nowrap text-[10px]">
                        非沙箱
                      </Badge>
                    ) : null}
                    {notifyMeta ? (
                      onOpenRunDeliveries ? (
                        <button
                          type="button"
                          data-testid={`open-run-deliveries-${run.id}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenRunDeliveries(run.id);
                          }}
                          className="inline-flex min-h-11 px-2.5 md:min-h-6 md:px-1.5 items-center gap-1 rounded-[5px] border border-border bg-card text-[11px] md:text-[10px] font-medium text-foreground hover:bg-accent cursor-pointer tabular-nums shrink-0 whitespace-nowrap"
                        >
                          <Bell className="h-2.5 w-2.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                          <span>{notifyMeta.label}</span>
                          {run.deliveries_summary && run.deliveries_summary.total > 0 ? (
                            <span className="font-mono text-muted-foreground">
                              {run.deliveries_summary.sent}/{run.deliveries_summary.total}
                            </span>
                          ) : null}
                        </button>
                      ) : (
                        <Badge
                          variant={notifyMeta.tone === "neutral" ? "outline" : notifyMeta.tone}
                          className="shrink-0 whitespace-nowrap text-[10px]"
                        >
                          <Bell className="h-2.5 w-2.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                          {notifyMeta.label}
                        </Badge>
                      )
                    ) : null}
                  </div>

                  <div className="flex shrink-0 items-center gap-3 text-[11px] text-muted-foreground font-mono tabular-nums">
                    <span className="min-w-[3.5rem] text-right">{formatDurationMs(run.duration_ms)}</span>
                    <span className="min-w-[3.75rem] text-right">{formatBytes(run.output_bytes)}</span>
                    <span className="whitespace-nowrap text-right">{formatTimestamp(run.created_at)}</span>
                  </div>
                </div>

                <div className="mt-1 flex min-h-7 flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px] text-muted-foreground tabular-nums sm:flex-nowrap">
                  <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 truncate font-mono">
                    <span className="truncate">
                      {run.agent}
                      {runMeta.protocol === "acp" ? " " : ""}
                      {runMeta.protocol === "acp" ? (
                        <span
                          data-testid={`run-protocol-badge-${run.id}`}
                          className="inline-flex align-middle rounded-[3px] border border-border bg-muted/60 px-1 py-px text-[9px] font-medium uppercase tracking-wider text-muted-foreground"
                        >
                          ACP
                        </span>
                      ) : null}{" "}
                      · {run.resolved_model || run.model || "default"}
                      {run.resolved_effort || run.effort ? `@${run.resolved_effort || run.effort}` : ""} · 过程事件：<RunEventCountText runId={run.id} /> 条
                    </span>
                  </span>
                  <div
                    className="flex shrink-0 flex-wrap items-center gap-1"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {copyableText ? (
                      <CopyButton text={copyableText} label="复制输出" copiedLabel="已复制" />
                    ) : null}

                    {isActive ? (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => onCancelRun(run.id, false)}
                          className="min-h-11 md:min-h-0 md:h-6 px-2.5 md:px-2 text-xs md:text-[11px]"
                        >
                          <Square className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                          取消任务
                        </Button>
                        {canCascadeCancel ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            data-testid={`cascade-cancel-run-${run.id}`}
                            onClick={() => onCancelRun(run.id, true)}
                            className="min-h-11 md:min-h-0 md:h-6 px-2.5 md:px-2 text-xs md:text-[11px]"
                          >
                            级联取消
                          </Button>
                        ) : null}
                      </>
                    ) : null}

                    {canRetry && onRetryRun ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid={`retry-run-${run.id}`}
                        disabled={Boolean(retryingRunIds[run.id])}
                        onClick={() => onRetryRun(run.id)}
                        className="min-h-11 md:min-h-0 md:h-6 px-2.5 md:px-2 text-xs md:text-[11px]"
                      >
                        <RotateCcw className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                        {retryingRunIds[run.id] ? "重试中..." : "重试任务"}
                      </Button>
                    ) : null}

                    {!isActive && hasUnloadedOutput ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-testid={`load-full-output-${run.id}`}
                        onClick={() => onLoadFullOutput(run.id)}
                        className="min-h-11 md:min-h-0 md:h-6 px-2.5 md:px-2 text-xs md:text-[11px]"
                      >
                        <FileText className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                        加载完整输出
                      </Button>
                    ) : null}

                    {onOpenRunEvents ? (
                      <button
                        type="button"
                        data-testid={`open-run-events-${run.id}`}
                        onClick={() => onOpenRunEvents(run.id)}
                        className="inline-flex min-h-11 md:min-h-6 items-center gap-1 rounded-[5px] border border-border bg-transparent px-2.5 md:px-2 py-0.5 text-xs md:text-[11px] font-medium text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground cursor-pointer tabular-nums"
                      >
                        <Activity className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                        事件 <RunEventCountText runId={run.id} />
                      </button>
                    ) : null}

                    <button
                      type="button"
                      aria-expanded={metaExpanded}
                      onClick={() =>
                        setExpandedMetaRuns((prev) => ({ ...prev, [run.id]: !metaExpanded }))
                      }
                      data-testid={`toggle-run-meta-${run.id}`}
                      className={cn(
                        "inline-flex min-h-11 md:min-h-6 items-center gap-1 rounded-[5px] border px-2.5 md:px-2 py-0.5 text-xs md:text-[11px] font-medium transition-colors duration-150 cursor-pointer",
                        metaExpanded
                          ? "border-foreground/30 bg-accent text-foreground"
                          : "border-border bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
                      )}
                    >
                      <Info className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                      参数
                    </button>
                  </div>
                </div>

                {labelEntries.length > 0 ? (
                  <div
                    data-testid={`run-labels-${run.id}`}
                    onClick={(e) => e.stopPropagation()}
                    className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1 cursor-auto"
                  >
                    {labelEntries.map(([k, v]) => {
                      const kv = `${k}=${v}`;
                      const isActiveLabel = activeLabelFilters.includes(kv);
                      return onToggleLabelFilter ? (
                        <button
                          key={k}
                          type="button"
                          data-testid={`run-label-chip-${run.id}-${k}`}
                          data-label-kv={kv}
                          aria-pressed={isActiveLabel}
                          onClick={() => onToggleLabelFilter(kv)}
                          title={isActiveLabel ? `取消按标签筛选：${kv}` : `按标签筛选：${kv}`}
                          className={cn(
                            "inline-flex min-h-11 min-w-11 md:min-h-0 md:min-w-0 max-w-full items-center gap-1 rounded-[4px] border px-2 md:px-1.5 py-0.5 font-mono text-xs md:text-[10px] transition-[color,background-color,border-color] duration-150 cursor-pointer",
                            isActiveLabel
                              ? "border-[var(--status-running)]/60 bg-[var(--status-running)]/12 text-foreground"
                              : "border-border bg-background/60 text-muted-foreground hover:border-foreground/30 hover:text-foreground"
                          )}
                        >
                          <span className="truncate">{kv}</span>
                        </button>
                      ) : (
                        <span
                          key={k}
                          data-testid={`run-label-chip-${run.id}-${k}`}
                          data-label-kv={kv}
                          className="inline-flex max-w-full items-center rounded-[4px] border border-border bg-background/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                        >
                          <span className="truncate">{kv}</span>
                        </span>
                      );
                    })}
                  </div>
                ) : null}

                {metaExpanded ? (
                  <div
                    onClick={(e) => e.stopPropagation()}
                    data-testid={`run-meta-panel-${run.id}`}
                    className="mt-2 rounded-[6px] border border-border bg-muted/40 p-2.5 cursor-auto"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 pb-1.5 text-[10px] text-muted-foreground">
                      <span className="font-medium text-foreground">运行参数</span>
                      <div className="flex items-center gap-2 font-mono tabular-nums">
                        <span>{runMeta.nodeId}</span>
                        {runMeta.workdir ? (
                          <CopyButton
                            text={runMeta.workdir}
                            label="复制目录"
                            copiedLabel="已复制"
                            variant="outline"
                          />
                        ) : null}
                      </div>
                    </div>
                    <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1.5 text-[11px] sm:grid-cols-2">
                      <div className="flex min-w-0 items-baseline gap-2">
                        <dt className="w-14 shrink-0 text-muted-foreground">Agent</dt>
                        <dd className="inline-flex min-w-0 items-center gap-1.5 font-mono text-foreground">
                          <span className="truncate">{runMeta.agent}</span>
                          {runMeta.protocol ? (
                            <span className="rounded-[3px] border border-border bg-background/70 px-1 py-px text-[9px] font-medium uppercase tracking-wider text-muted-foreground">
                              {runMeta.protocol.toUpperCase()}
                            </span>
                          ) : null}
                        </dd>
                      </div>
                      <div className="flex min-w-0 items-baseline gap-2">
                        <dt className="w-14 shrink-0 text-muted-foreground">模型</dt>
                        <dd className="min-w-0 break-all font-mono text-foreground">
                          {runMeta.resolvedModel || runMeta.requestedModel || "跟随节点默认"}
                          {runMeta.requestedModel &&
                          runMeta.resolvedModel &&
                          runMeta.requestedModel !== runMeta.resolvedModel ? (
                            <span className="ml-1 text-[10px] text-muted-foreground">
                              （请求: {runMeta.requestedModel}）
                            </span>
                          ) : null}
                        </dd>
                      </div>
                      <div className="flex min-w-0 items-baseline gap-2">
                        <dt className="w-14 shrink-0 text-muted-foreground">推理强度</dt>
                        <dd className="min-w-0 break-all font-mono text-foreground">
                          {runMeta.resolvedEffort || runMeta.requestedEffort || "未指定"}
                          {runMeta.requestedEffort &&
                          runMeta.resolvedEffort &&
                          runMeta.requestedEffort !== runMeta.resolvedEffort ? (
                            <span className="ml-1 text-[10px] text-muted-foreground">
                              （请求: {runMeta.requestedEffort}）
                            </span>
                          ) : null}
                        </dd>
                      </div>
                      <div className="flex min-w-0 items-baseline gap-2">
                        <dt className="w-14 shrink-0 text-muted-foreground">执行策略</dt>
                        <dd className="min-w-0 font-mono text-foreground tabular-nums">
                          {runMeta.sandbox ? "沙箱开启" : "非沙箱"} · 超时 {runMeta.timeoutSec}s · 通知{" "}
                          {runMeta.notifyStatus}
                        </dd>
                      </div>
                      <div className="flex min-w-0 items-baseline gap-2 sm:col-span-2">
                        <dt className="w-14 shrink-0 text-muted-foreground">工作目录</dt>
                        <dd className="min-w-0 break-all font-mono text-foreground select-all">
                          {runMeta.workdir || "--"}
                        </dd>
                      </div>
                      {runMeta.nativeSessionId ? (
                        <div className="flex min-w-0 items-baseline gap-2 sm:col-span-2">
                          <dt className="w-14 shrink-0 text-muted-foreground">原生会话</dt>
                          <dd
                            title={runMeta.nativeSessionId}
                            className="min-w-0 break-all font-mono text-foreground select-all"
                          >
                            {runMeta.nativeSessionId}
                          </dd>
                        </div>
                      ) : null}
                    </dl>
                  </div>
                ) : null}

                {run.status === "waiting" ? (
                  <div
                    data-testid={`run-waiting-info-${run.id}`}
                    onClick={(e) => e.stopPropagation()}
                    className={cn(
                      "mt-2 space-y-1.5 border-l-2 pl-3 py-0.5 text-xs cursor-auto",
                      blockedMeta?.tone === "failed"
                        ? "border-[var(--status-failed)]"
                        : blockedMeta?.tone === "approval"
                          ? "border-[var(--status-approval)]"
                          : "border-muted-foreground/50"
                    )}
                  >
                    {blockedMeta ? (
                      <p
                        className={cn(
                          "text-pretty",
                          blockedMeta.tone === "failed"
                            ? "text-[var(--status-failed)]"
                            : blockedMeta.tone === "approval"
                              ? "text-[var(--status-approval)]"
                              : "text-muted-foreground"
                        )}
                      >
                        {blockedMeta.text}
                      </p>
                    ) : null}
                    {run.scheduled_at ? (
                      <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-muted-foreground tabular-nums">
                        <Clock className="h-3 w-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                        <span>定时唤醒：</span>
                        <span className="text-foreground" title={run.scheduled_at}>
                          {formatTimestamp(run.scheduled_at)}
                        </span>
                      </div>
                    ) : null}
                    {run.depends_on_run_ids && run.depends_on_run_ids.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        <span className="inline-flex items-center gap-1 text-muted-foreground">
                          <Link2 className="h-3 w-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                          前置依赖：
                        </span>
                        {run.depends_on_run_ids.map((depId) => (
                          <button
                            key={depId}
                            type="button"
                            data-testid={`run-dep-link-${run.id}-${depId}`}
                            onClick={() => jumpToRun(depId)}
                            className="inline-flex min-h-11 px-2 md:min-h-6 md:px-1.5 items-center rounded-[4px] border border-border bg-background/70 font-mono text-[11px] md:text-[10px] text-[var(--status-running)] hover:bg-accent cursor-pointer"
                          >
                            {depId}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {rawPrompt ? (
                  <div className="mt-2 rounded-[6px] border border-border/80 bg-muted/30 px-3 py-2 text-xs text-foreground/90">
                    <div className="mb-1 flex items-center justify-between gap-2 text-[10px] font-medium text-muted-foreground">
                      <span>任务指令</span>
                      {isLongPrompt ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setExpandedPrompts((prev) => ({ ...prev, [run.id]: !promptExpanded }));
                          }}
                          className="inline-flex min-h-11 px-2 md:min-h-0 md:px-1 items-center gap-0.5 text-xs md:text-[10px] text-muted-foreground hover:text-foreground cursor-pointer"
                        >
                          {promptExpanded ? "收起" : "展开全文"}
                          {promptExpanded ? (
                            <ChevronUp className="h-3 w-3" aria-hidden="true" />
                          ) : (
                            <ChevronDown className="h-3 w-3" aria-hidden="true" />
                          )}
                        </button>
                      ) : null}
                    </div>
                    <div
                      className={cn(
                        "whitespace-pre-wrap break-words text-pretty",
                        isLongPrompt && !promptExpanded && "line-clamp-4"
                      )}
                    >
                      {rawPrompt}
                    </div>
                  </div>
                ) : null}

                {run.error_code === "RESULT_SCHEMA_MISMATCH" ? (
                  <div
                    data-testid={`run-schema-mismatch-banner-${run.id}`}
                    data-error-code="RESULT_SCHEMA_MISMATCH"
                    role="alert"
                    onClick={(e) => e.stopPropagation()}
                    className="mt-2 rounded-[6px] border border-[var(--status-failed)]/40 bg-[var(--status-failed)]/10 px-3 py-2 text-xs text-[var(--status-failed)] cursor-auto"
                  >
                    <div className="flex items-center gap-1.5 font-medium">
                      <AlertTriangle
                        className="h-3.5 w-3.5 shrink-0"
                        strokeWidth={1.75}
                        aria-hidden="true"
                      />
                      <span>结构化结果校验失败 (RESULT_SCHEMA_MISMATCH)</span>
                    </div>
                    {run.error_message ? (
                      <p className="mt-1 font-mono text-[11px] break-words text-pretty">
                        {run.error_message}
                      </p>
                    ) : null}
                  </div>
                ) : run.error_message ? (
                  <div
                    data-testid={`run-error-banner-${run.id}`}
                    data-error-code={run.error_code || "ERROR"}
                    className="mt-2 border-l-2 border-[var(--status-failed)] pl-3 text-xs text-[var(--status-failed)] font-mono"
                  >
                    [{run.error_code || "ERROR"}] {run.error_message}
                  </div>
                ) : null}

                {structuredResult ? (
                  <div
                    data-testid={`run-result-viewer-${run.id}`}
                    onClick={(e) => e.stopPropagation()}
                    className="mt-2 min-w-0 max-w-full overflow-hidden rounded-[6px] border border-border bg-muted/30 p-2.5 cursor-auto"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                          <Braces
                            className="h-3.5 w-3.5 shrink-0 text-[var(--status-done)]"
                            strokeWidth={1.75}
                            aria-hidden="true"
                          />
                          结构化结果 (result)
                        </span>
                        <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                          {structuredResult.metricLabel} · {formatBytes(structuredResult.bytes)}
                        </span>
                      </div>
                      <CopyButton
                        text={structuredResult.formatted}
                        label="复制 JSON"
                        copiedLabel="已复制"
                        variant="outline"
                        testId={`copy-run-result-${run.id}`}
                      />
                    </div>
                    <pre
                      data-testid={`run-result-json-${run.id}`}
                      className="mt-1.5 max-h-72 max-w-full overflow-auto rounded-[4px] border border-border bg-background/70 p-2 font-mono text-[11px] leading-relaxed text-foreground whitespace-pre-wrap break-all"
                    >
                      {structuredResult.formatted}
                    </pre>
                  </div>
                ) : null}

                {hasFullOutput ? (
                  <div className="mt-2.5">
                    <div
                      className={cn(
                        "ahub-markdown relative",
                        isLongOutput && !outputExpanded && "max-h-[30rem] overflow-hidden"
                      )}
                    >
                      <MarkdownContent content={fullText} />
                      {isLongOutput && !outputExpanded ? (
                        <div
                          aria-hidden="true"
                          className={cn(
                            "pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t to-transparent",
                            isSelected ? "from-surface-elevated" : "from-background"
                          )}
                        />
                      ) : null}
                    </div>
                    {isLongOutput ? (
                      <div className="mt-2 flex items-center">
                        <button
                          type="button"
                          data-testid={`toggle-output-${run.id}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setExpandedOutputs((prev) => ({ ...prev, [run.id]: !outputExpanded }));
                          }}
                          className="inline-flex min-h-11 md:min-h-0 items-center gap-1 rounded-[5px] border border-border bg-muted/40 px-3 md:px-2.5 py-1.5 md:py-1 text-xs md:text-[11px] font-medium text-foreground tabular-nums transition-colors duration-150 hover:bg-accent cursor-pointer"
                        >
                          {outputExpanded ? (
                            <>
                              <ChevronUp className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                              收起长输出
                            </>
                          ) : (
                            <>
                              <ChevronDown className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                              展开全文（{formatBytes(run.output_bytes || fullText.length)} · {lineCount} 行）
                            </>
                          )}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : previewText ? (
                  <div className="mt-2.5 space-y-2">
                    <div
                      data-testid={`run-truncated-notice-${run.id}`}
                      onClick={(e) => e.stopPropagation()}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--status-approval)]/40 bg-[var(--status-approval)]/10 px-3 py-1.5 text-[11px] text-foreground tabular-nums"
                    >
                      <span>当前仅展示尾部预览 · 完整输出 {formatBytes(run.output_bytes)}</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid={`load-full-output-banner-${run.id}`}
                        onClick={() => onLoadFullOutput(run.id)}
                        className="min-h-11 md:min-h-0 md:h-6 px-2.5 md:px-2 text-xs md:text-[11px]"
                      >
                        <FileText className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                        加载完整输出
                      </Button>
                    </div>
                    <div className="ahub-markdown">
                      <MarkdownContent content={previewText} />
                    </div>
                  </div>
                ) : hasUnloadedOutput ? (
                  <div
                    data-testid={`run-unloaded-notice-${run.id}`}
                    onClick={(e) => e.stopPropagation()}
                    className="mt-2.5 space-y-1.5 rounded-[6px] border border-border bg-muted/25 px-3 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
                      <span>完整输出加载中（{formatBytes(run.output_bytes)}）...</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid={`load-full-output-banner-${run.id}`}
                        onClick={() => onLoadFullOutput(run.id)}
                        className="min-h-11 md:min-h-0 md:h-6 px-2.5 md:px-2 text-xs md:text-[11px]"
                      >
                        <FileText className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                        加载完整输出
                      </Button>
                    </div>
                    {run.summary ? (
                      <p className="line-clamp-2 text-xs text-muted-foreground text-pretty">
                        末行摘要：{run.summary}
                      </p>
                    ) : null}
                  </div>
                ) : run.summary ? (
                  <div className="ahub-markdown mt-2.5">
                    <MarkdownContent content={run.summary} />
                  </div>
                ) : null}
              </article>
            );
          })
        )}
      </div>

      {/* Prompt Composer Footer */}
      <ConversationComposer
        selectedThread={selectedThread}
        hasThreadRuns={threadRuns.length > 0}
      />
    </section>
  );
}
