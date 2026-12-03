import { useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, GitBranch, Pin, PinOff, Plus, Send, Terminal } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  getAgentProtocol,
  getAvailableAgents,
  matchWorkspacePathForTopic,
  resolveAgentCatalog,
  resolveAliasedModelId,
  resolveBoardTopicDispatchTarget,
  resolveEffortState
} from "@/lib/capabilities";
import { formatBlockedReason, formatTimestamp } from "@/lib/utils";
import type { BoardViewMode } from "@/stores/board-store";
import type {
  AgentName,
  BoardMessage,
  BoardTopic,
  BoardTopicStatus,
  CreateRunPayload,
  EffortLevel,
  NodeRecord,
  RunRecord
} from "@/types";
import { CopyButton } from "./CopyButton";
import { MarkdownContent } from "./MarkdownContent";
import { BoardTopicStatusBadge, RunStatusBadge } from "./StatusBadge";

export interface BoardTopicInspectorProps {
  topic: BoardTopic | null;
  messages: BoardMessage[];
  updatingTopic: boolean;
  linkedRuns: RunRecord[];
  linkedRunsLoading: boolean;
  nodes: NodeRecord[];
  dispatchingRun: boolean;
  viewMode?: BoardViewMode;
  isDesktop?: boolean;
  onUpdateStatus: (topicId: string, status: BoardTopicStatus) => void;
  onTogglePin: (topic: BoardTopic) => void;
  onOpenRunInWorkbench: (runId: string, threadId?: string | null) => void;
  onQuickDispatchRun: (payload: CreateRunPayload) => Promise<RunRecord | null>;
  onPrefillRunComposerFromTopic?: (topic: BoardTopic) => void;
  defaultDispatchOpen?: boolean;
}

const DISPATCH_DEFAULT_OPTION = "__default__";
const DISPATCH_CUSTOM_OPTION = "__custom__";

export function computeQuickDispatchScheduledAt(
  delaySec: number,
  nowMs = Date.now()
): string | undefined {
  if (!(delaySec > 0)) return undefined;
  const offsetMs = delaySec === 60 ? 62_000 : delaySec * 1000;
  return new Date(nowMs + offsetMs).toISOString();
}

const TOPIC_STATUS_OPTIONS: Array<{ value: BoardTopicStatus; label: string }> = [
  { value: "todo", label: "待办 (todo)" },
  { value: "in_progress", label: "进行中 (in_progress)" },
  { value: "blocked", label: "阻塞中 (blocked)" },
  { value: "done", label: "已完成 (done)" },
  { value: "archived", label: "已归档 (archived)" }
];

function strField(data: Record<string, unknown>, key: string): string {
  const val = data[key];
  return typeof val === "string" ? val.trim() : "";
}

function filesField(data: Record<string, unknown>): string[] {
  const raw = data.files;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export function BoardTopicInspector({
  topic,
  messages,
  updatingTopic,
  linkedRuns,
  linkedRunsLoading,
  nodes,
  dispatchingRun,
  viewMode,
  isDesktop,
  onUpdateStatus,
  onTogglePin,
  onOpenRunInWorkbench,
  onQuickDispatchRun,
  onPrefillRunComposerFromTopic,
  defaultDispatchOpen = false
}: BoardTopicInspectorProps) {
  const [dispatchOpen, setDispatchOpen] = useState(defaultDispatchOpen);
  const [dispatchNodeId, setDispatchNodeId] = useState("");
  const [dispatchWorkdir, setDispatchWorkdir] = useState("");
  const [dispatchAgent, setDispatchAgent] = useState<AgentName>("");
  const [dispatchModel, setDispatchModel] = useState("");
  const [dispatchEffort, setDispatchEffort] = useState<EffortLevel>("");
  const [dispatchCustomModelMode, setDispatchCustomModelMode] = useState(false);
  const [dispatchDelaySec, setDispatchDelaySec] = useState<"0" | "60" | "300" | "1800">("0");
  const [dispatchPrompt, setDispatchPrompt] = useState("");

  const nodesById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const preferredNode = useMemo(
    () => nodes.find((n) => n.status === "online") ?? nodes[0] ?? null,
    [nodes]
  );

  const topicMatchKey = topic
    ? `${topic.id}|${topic.channel}|${topic.latest_handoff?.id ?? ""}|${
        typeof topic.latest_handoff?.data?.repo === "string"
          ? topic.latest_handoff.data.repo
          : ""
      }`
    : "";
  const appliedTopicMatchKeyRef = useRef<string>("");

  useEffect(() => {
    if (nodes.length === 0) return;

    if (appliedTopicMatchKeyRef.current !== topicMatchKey) {
      const resolved = resolveBoardTopicDispatchTarget(nodes, topic, dispatchNodeId || null);
      if (resolved.node) {
        appliedTopicMatchKeyRef.current = topicMatchKey;
        const avail = getAvailableAgents(resolved.node);
        const nextAgent = avail.includes(dispatchAgent) ? dispatchAgent : (avail[0] ?? "");
        const bindingChanged =
          resolved.node.id !== dispatchNodeId || nextAgent !== dispatchAgent;
        setDispatchNodeId(resolved.node.id);
        setDispatchWorkdir(resolved.workdir);
        setDispatchAgent(nextAgent);
        if (bindingChanged) {
          setDispatchModel("");
          setDispatchEffort("");
          setDispatchCustomModelMode(false);
        }
      }
      return;
    }

    const activeNode = nodes.find((n) => n.id === dispatchNodeId) ?? preferredNode;
    if (!activeNode) return;
    if (dispatchNodeId !== activeNode.id) {
      const avail = getAvailableAgents(activeNode);
      setDispatchNodeId(activeNode.id);
      setDispatchWorkdir(
        matchWorkspacePathForTopic(activeNode, topic) ?? activeNode.workspaces[0]?.path ?? ""
      );
      setDispatchAgent((prev) => (avail.includes(prev) ? prev : (avail[0] ?? "")));
      setDispatchModel("");
      setDispatchEffort("");
      setDispatchCustomModelMode(false);
      return;
    }
    const activeAvail = getAvailableAgents(activeNode);
    if (activeAvail.length === 0) {
      if (dispatchAgent !== "") {
        setDispatchAgent("");
        setDispatchModel("");
        setDispatchEffort("");
        setDispatchCustomModelMode(false);
      }
    } else if (!activeAvail.includes(dispatchAgent)) {
      setDispatchAgent(activeAvail[0]);
      setDispatchModel("");
      setDispatchEffort("");
      setDispatchCustomModelMode(false);
    }
    if (!dispatchWorkdir && activeNode.workspaces.length > 0) {
      setDispatchWorkdir(
        matchWorkspacePathForTopic(activeNode, topic) ?? activeNode.workspaces[0].path
      );
    }
  }, [dispatchAgent, dispatchNodeId, dispatchWorkdir, nodes, preferredNode, topic, topicMatchKey]);

  const selectedDispatchNode = useMemo(
    () => nodes.find((n) => n.id === dispatchNodeId) ?? preferredNode,
    [dispatchNodeId, nodes, preferredNode]
  );
  const dispatchWorkspaces = selectedDispatchNode?.workspaces ?? [];
  const dispatchAgents = useMemo(
    () => getAvailableAgents(selectedDispatchNode),
    [selectedDispatchNode]
  );
  const dispatchCatalog = useMemo(
    () => resolveAgentCatalog(selectedDispatchNode, dispatchAgent),
    [selectedDispatchNode, dispatchAgent]
  );
  const dispatchEffortState = useMemo(
    () => resolveEffortState(selectedDispatchNode, dispatchAgent, dispatchModel),
    [selectedDispatchNode, dispatchAgent, dispatchModel]
  );
  const dispatchDefaultModel = useMemo(
    () =>
      dispatchCatalog.defaultModel
        ? resolveAliasedModelId(
            selectedDispatchNode,
            dispatchCatalog.defaultModel,
            dispatchCatalog.models
          )
        : "",
    [selectedDispatchNode, dispatchCatalog.defaultModel, dispatchCatalog.models]
  );

  useEffect(() => {
    if (!dispatchCatalog.allowManual && dispatchCustomModelMode) {
      setDispatchCustomModelMode(false);
    }
    let nextModel = dispatchModel;
    if (dispatchCatalog.models.length > 0 && nextModel.trim() !== "") {
      const resolvedModel = resolveAliasedModelId(
        selectedDispatchNode,
        nextModel,
        dispatchCatalog.models
      );
      if (dispatchCatalog.models.some((m) => m.id === resolvedModel)) {
        if (resolvedModel !== nextModel) {
          nextModel = resolvedModel;
          setDispatchModel(resolvedModel);
        }
      } else if (!(dispatchCatalog.allowManual && dispatchCustomModelMode) && dispatchCatalog.status === "ready") {
        nextModel = "";
        setDispatchModel("");
      }
    }
    const nextEffState = resolveEffortState(selectedDispatchNode, dispatchAgent, nextModel);
    if (!nextEffState.supportsEffort) {
      if (dispatchEffort !== "") setDispatchEffort("");
    } else if (dispatchEffort !== "" && !nextEffState.efforts.includes(dispatchEffort)) {
      setDispatchEffort(nextEffState.defaultEffort || nextEffState.efforts[0] || "");
    }
  }, [
    selectedDispatchNode,
    dispatchAgent,
    dispatchModel,
    dispatchEffort,
    dispatchCatalog.allowManual,
    dispatchCatalog.models,
    dispatchCatalog.status,
    dispatchCustomModelMode
  ]);

  const dispatchModelInCatalog = dispatchCatalog.models.some((m) => m.id === dispatchModel);
  const showDispatchCustomModelInput =
    dispatchCatalog.allowManual &&
    (dispatchCustomModelMode ||
      (dispatchCatalog.status !== "pending" && dispatchModel !== "" && !dispatchModelInCatalog));
  const dispatchModelSelectValue = dispatchModel ? dispatchModel : DISPATCH_DEFAULT_OPTION;
  const dispatchEffortSelectValue = !dispatchEffortState.supportsEffort
    ? DISPATCH_DEFAULT_OPTION
    : dispatchEffort && dispatchEffortState.efforts.includes(dispatchEffort)
      ? dispatchEffort
      : DISPATCH_DEFAULT_OPTION;

  async function handleQuickDispatchSubmit() {
    if (
      !topic ||
      !selectedDispatchNode ||
      !dispatchAgent ||
      !dispatchWorkdir.trim() ||
      !dispatchPrompt.trim()
    ) {
      return;
    }
    const delay = Number(dispatchDelaySec);
    const scheduledAt = computeQuickDispatchScheduledAt(delay);
    const created = await onQuickDispatchRun({
      node_id: selectedDispatchNode.id,
      workdir: dispatchWorkdir.trim(),
      agent: dispatchAgent,
      ...(dispatchModel.trim() ? { model: dispatchModel.trim() } : {}),
      ...(dispatchEffort ? { effort: dispatchEffort } : {}),
      prompt: dispatchPrompt.trim(),
      board_topic_id: topic.id,
      ...(scheduledAt ? { scheduled_at: scheduledAt } : {})
    });
    if (created) {
      setDispatchPrompt("");
      setDispatchModel("");
      setDispatchEffort("");
      setDispatchCustomModelMode(false);
      setDispatchDelaySec("0");
      setDispatchOpen(false);
    }
  }
  const participants = useMemo(() => {
    const nodes = new Set<string>();
    const profiles = new Set<string>();
    if (topic?.latest_handoff?.source_node) {
      nodes.add(topic.latest_handoff.source_node);
    }
    if (topic?.latest_handoff?.actor_profile) {
      profiles.add(topic.latest_handoff.actor_profile);
    }
    for (const m of messages) {
      if (m.source_node) nodes.add(m.source_node);
      if (m.actor_profile) profiles.add(m.actor_profile);
    }
    return {
      nodes: Array.from(nodes).sort(),
      profiles: Array.from(profiles).sort()
    };
  }, [messages, topic?.latest_handoff]);

  const handoff = topic?.latest_handoff ?? null;
  const handoffData = handoff?.data ?? {};
  const repo = strField(handoffData, "repo");
  const branch = strField(handoffData, "branch");
  const commitSha = strField(handoffData, "commit_sha");
  const prUrl = strField(handoffData, "pr_url");
  const nextAction = strField(handoffData, "next_action");
  const handoffFiles = filesField(handoffData);

  const readCliCmd = topic
    ? topic.external_ref
      ? `ahub board read ${topic.channel} --ref ${topic.external_ref} --json`
      : `ahub board read ${topic.channel} --topic ${topic.id} --json`
    : "";

  return (
    <aside
      aria-label="主题上下文检视器"
      data-testid="board-topic-inspector"
      className="relative flex h-full flex-col bg-surface-elevated overflow-hidden"
    >
      <div className="flex min-h-11 md:min-h-0 md:h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5 md:py-0">
        <span className="truncate text-xs font-semibold tracking-tight text-foreground">
          主题上下文
        </span>
        {topic ? (
          <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
            cursor #{topic.last_event_cursor}
          </span>
        ) : null}
      </div>

      {!topic ? (
        <div className="flex flex-1 items-center justify-center p-4 text-center text-xs text-muted-foreground">
          选择左侧协同主题查看状态与最新交接快照
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-border text-xs">
          {/* Section 1: Status, Pin & Anchor */}
          <div className="space-y-3 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-muted-foreground">主题状态</span>
              <div className="flex items-center gap-1.5">
                <BoardTopicStatusBadge status={topic.status} />
                <Button
                  type="button"
                  size="sm"
                  variant={topic.pinned ? "secondary" : "outline"}
                  disabled={updatingTopic}
                  onClick={() => onTogglePin(topic)}
                  data-testid="board-topic-pin-btn"
                  aria-label={topic.pinned ? "取消置顶主题" : "置顶主题"}
                  className="min-h-11 md:min-h-0 md:h-7 px-2.5 md:px-2 text-xs md:text-[11px]"
                >
                  {topic.pinned ? (
                    <>
                      <PinOff className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                      已置顶
                    </>
                  ) : (
                    <>
                      <Pin className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                      置顶
                    </>
                  )}
                </Button>
              </div>
            </div>

            <Select
              value={topic.status}
              disabled={updatingTopic}
              onValueChange={(v) => onUpdateStatus(topic.id, v as BoardTopicStatus)}
            >
              <SelectTrigger
                aria-label="切换主题状态"
                data-testid="board-topic-status-select"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TOPIC_STATUS_OPTIONS.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <div className="space-y-1.5 pt-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-muted-foreground">频道路径</span>
                <span className="truncate font-mono text-[11px] text-foreground">
                  {topic.channel}
                </span>
              </div>

              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-muted-foreground">主题 ID</span>
                <div className="flex min-w-0 items-center gap-1">
                  <span className="truncate font-mono text-[11px] text-muted-foreground">
                    {topic.id}
                  </span>
                  <CopyButton text={topic.id} ariaLabel="复制主题 ID" />
                </div>
              </div>

              {topic.external_ref ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="shrink-0 text-[11px] text-muted-foreground">external_ref</span>
                  <div className="flex min-w-0 items-center gap-1">
                    <Badge
                      variant="outline"
                      data-testid="board-topic-external-ref"
                      className="max-w-[160px] truncate font-mono text-[10px]"
                    >
                      {topic.external_ref}
                    </Badge>
                    <CopyButton text={topic.external_ref} ariaLabel="复制 external_ref" />
                  </div>
                </div>
              ) : null}

              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-muted-foreground">最近更新</span>
                <span className="whitespace-nowrap font-mono text-[11px] text-muted-foreground tabular-nums">
                  {formatTimestamp(topic.updated_at)}
                </span>
              </div>
            </div>
          </div>

          {/* Section 2: Participating Nodes & Profiles */}
          <div className="space-y-2 p-3">
            <div className="text-[11px] font-medium text-muted-foreground">
              参与节点与角色署名
            </div>
            {participants.nodes.length === 0 && participants.profiles.length === 0 ? (
              <div className="text-[11px] text-muted-foreground">暂无节点或角色记录</div>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {participants.nodes.map((node) => (
                  <Badge key={`node:${node}`} variant="outline" className="font-mono text-[10px]">
                    @{node}
                  </Badge>
                ))}
                {participants.profiles.map((profile) => (
                  <Badge key={`prof:${profile}`} variant="secondary" className="font-mono text-[10px]">
                    {profile}
                  </Badge>
                ))}
              </div>
            )}
          </div>

          {/* Section 3: Latest Handoff Snapshot */}
          <div className="space-y-2.5 p-3" data-testid="board-latest-handoff">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-foreground">最新交接快照</span>
              {handoff ? (
                <span className="whitespace-nowrap font-mono text-[10px] text-muted-foreground tabular-nums">
                  {formatTimestamp(handoff.created_at)}
                </span>
              ) : null}
            </div>

            {!handoff ? (
              <div className="rounded-[6px] border border-dashed border-border bg-background/40 px-2.5 py-3 text-[11px] text-muted-foreground">
                暂无 `handoff` 交接消息。使用下方 Composer 发送 `handoff` 或运行 `ahub board post --kind handoff` 写入交接上下文。
              </div>
            ) : (
              <div className="space-y-2 rounded-[6px] border border-border bg-background/60 p-2.5">
                <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-border pb-1.5 font-mono text-[11px]">
                  <span className="font-medium text-foreground">
                    {handoff.actor_profile || "agent"}
                    {handoff.source_node ? `@${handoff.source_node}` : ""}
                  </span>
                  <span className="text-[10px] text-muted-foreground tabular-nums">
                    {handoff.id}
                  </span>
                </div>

                {(repo || branch || commitSha || prUrl) ? (
                  <div className="space-y-1 font-mono text-[11px]">
                    {repo ? (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted-foreground">repo</span>
                        <span className="truncate text-foreground">{repo}</span>
                      </div>
                    ) : null}
                    {branch ? (
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-1 text-muted-foreground">
                          <GitBranch className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                          branch
                        </span>
                        <span className="truncate text-foreground">{branch}</span>
                      </div>
                    ) : null}
                    {commitSha ? (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted-foreground">commit</span>
                        <span className="truncate text-foreground tabular-nums">
                          {commitSha.slice(0, 12)}
                        </span>
                      </div>
                    ) : null}
                    {prUrl && /^https?:\/\//i.test(prUrl) ? (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted-foreground">PR</span>
                        <a
                          href={prUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 truncate text-[var(--status-running)] hover:underline"
                        >
                          <span className="truncate">{prUrl}</span>
                          <ExternalLink className="h-3 w-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                        </a>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {nextAction ? (
                  <div className="rounded-[4px] border border-[var(--status-running)]/30 bg-[var(--status-running)]/10 px-2 py-1.5 text-[11px] text-foreground">
                    <span className="font-mono text-[10px] text-[var(--status-running)] uppercase">
                      next_action:
                    </span>{" "}
                    <span>{nextAction}</span>
                  </div>
                ) : null}

                {handoffFiles.length > 0 ? (
                  <div className="space-y-1">
                    <div className="text-[10px] font-mono text-muted-foreground">变更文件</div>
                    <div className="max-h-24 overflow-y-auto space-y-0.5 font-mono text-[10px] text-foreground/85">
                      {handoffFiles.slice(0, 12).map((f) => (
                        <div key={f} className="truncate">
                          {f}
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                {handoff.text_md && !(viewMode === "timeline" && isDesktop) ? (
                  <div className="ahub-markdown border-t border-border pt-2">
                    <MarkdownContent content={handoff.text_md} />
                  </div>
                ) : null}
              </div>
            )}

            <div className="space-y-1.5 rounded-[6px] border border-border bg-background/40 p-2">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1 font-mono text-[10px] text-muted-foreground">
                  <Terminal className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                  同步上下文命令
                </span>
                <CopyButton
                  text={readCliCmd}
                  label="复制命令"
                  copiedLabel="已复制"
                  variant="outline"
                  testId="board-copy-read-cmd-btn"
                />
              </div>
              <pre className="overflow-x-auto font-mono text-[10px] leading-relaxed text-foreground/90">
                {readCliCmd}
              </pre>
            </div>
          </div>

          {/* Section 4: Linked Controlled Runs & Quick Dispatch */}
          <div className="space-y-2.5 p-3" data-testid="board-linked-runs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-foreground tabular-nums">
                关联受控 Runs ({linkedRuns.length})
              </span>
              <div className="flex items-center gap-1">
                {onPrefillRunComposerFromTopic ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => onPrefillRunComposerFromTopic(topic)}
                    data-testid="board-open-composer-btn"
                    className="min-h-11 md:min-h-0 md:h-7 px-2 text-xs md:text-[11px]"
                  >
                    执行台派发
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant={dispatchOpen ? "secondary" : "outline"}
                  onClick={() => setDispatchOpen((prev) => !prev)}
                  data-testid="board-quick-dispatch-toggle"
                  className="min-h-11 md:min-h-0 md:h-7 px-2.5 md:px-2 text-xs md:text-[11px]"
                >
                  <Plus className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                  派发任务
                </Button>
              </div>
            </div>

            {dispatchOpen ? (
              <div
                data-testid="board-quick-dispatch-form"
                className="space-y-2 rounded-[6px] border border-border bg-background/60 p-2.5"
              >
                <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-muted-foreground">
                  <span className="truncate">board_topic_id: {topic.id}</span>
                </div>

                {nodes.length === 0 ? (
                  <div className="py-2 text-[11px] text-muted-foreground">暂无可用执行节点</div>
                ) : (
                  <>
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                      <Select
                        value={selectedDispatchNode?.id ?? undefined}
                        onValueChange={(v) => {
                          const nextNode = nodes.find((n) => n.id === v) ?? null;
                          const nextAgents = getAvailableAgents(nextNode);
                          setDispatchNodeId(v);
                          setDispatchWorkdir(
                            matchWorkspacePathForTopic(nextNode, topic) ??
                              nextNode?.workspaces[0]?.path ??
                              ""
                          );
                          setDispatchAgent(
                            nextAgents.includes(dispatchAgent)
                              ? dispatchAgent
                              : (nextAgents[0] ?? "")
                          );
                          setDispatchModel("");
                          setDispatchEffort("");
                          setDispatchCustomModelMode(false);
                        }}
                      >
                        <SelectTrigger aria-label="快捷派发节点" data-testid="board-quick-dispatch-node">
                          <SelectValue placeholder="选择节点" />
                        </SelectTrigger>
                        <SelectContent>
                          {nodes.map((n) => (
                            <SelectItem key={n.id} value={n.id}>
                              {n.id} ({n.status === "online" ? "在线" : n.status === "draining" ? "已排空" : "离线"})
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>

                      <Select
                        value={dispatchWorkdir || undefined}
                        onValueChange={setDispatchWorkdir}
                      >
                        <SelectTrigger aria-label="快捷派发目录" data-testid="board-quick-dispatch-workdir">
                          <SelectValue placeholder="工作目录" />
                        </SelectTrigger>
                        <SelectContent>
                          {dispatchWorkspaces.map((ws) => (
                            <SelectItem key={ws.path} value={ws.path}>
                              {ws.key}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="grid grid-cols-2 gap-1.5">
                      <Select
                        disabled={dispatchAgents.length === 0}
                        value={dispatchAgent || undefined}
                        onValueChange={(v) => {
                          setDispatchAgent(v);
                          setDispatchModel("");
                          setDispatchEffort("");
                          setDispatchCustomModelMode(false);
                        }}
                      >
                        <SelectTrigger
                          aria-label="快捷派发 Agent"
                          data-testid="board-quick-dispatch-agent"
                          disabled={dispatchAgents.length === 0}
                        >
                          <SelectValue
                            placeholder={dispatchAgents.length === 0 ? "暂无可用 Agent" : "选择 Agent"}
                          />
                        </SelectTrigger>
                        <SelectContent>
                          {dispatchAgents.map((a) => {
                            const proto = getAgentProtocol(selectedDispatchNode, a);
                            return (
                              <SelectItem key={a} value={a}>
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

                      <Select
                        value={dispatchDelaySec}
                        onValueChange={(v) =>
                          setDispatchDelaySec(v as "0" | "60" | "300" | "1800")
                        }
                      >
                        <SelectTrigger aria-label="执行调度时间" data-testid="board-quick-dispatch-delay">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="0">立即入队</SelectItem>
                          <SelectItem value="60">1 分钟后唤醒</SelectItem>
                          <SelectItem value="300">5 分钟后唤醒</SelectItem>
                          <SelectItem value="1800">30 分钟后唤醒</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="grid grid-cols-2 gap-1.5">
                      <div className="min-w-0">
                        {showDispatchCustomModelInput ? (
                          <div className="flex items-center gap-1">
                            <Input
                              aria-label="快捷派发自定义模型"
                              data-testid="board-quick-dispatch-model-custom"
                              value={dispatchModel}
                              onChange={(e) => setDispatchModel(e.target.value)}
                              placeholder={
                                dispatchDefaultModel ? `默认: ${dispatchDefaultModel}` : "输入模型 ID"
                              }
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
                                setDispatchCustomModelMode(false);
                                setDispatchModel("");
                                setDispatchEffort("");
                              }}
                              className="min-h-11 md:min-h-0 md:h-8 shrink-0 px-2 text-xs md:text-[11px]"
                            >
                              列表
                            </Button>
                          </div>
                        ) : (
                          <Select
                            disabled={dispatchAgents.length === 0}
                            value={dispatchModelSelectValue}
                            onValueChange={(v) => {
                              if (v === DISPATCH_CUSTOM_OPTION) {
                                if (dispatchCatalog.allowManual) {
                                  setDispatchCustomModelMode(true);
                                }
                                return;
                              }
                              setDispatchCustomModelMode(false);
                              const nextModel = v === DISPATCH_DEFAULT_OPTION ? "" : v;
                              const nextEffState = resolveEffortState(
                                selectedDispatchNode,
                                dispatchAgent,
                                nextModel
                              );
                              let nextEffort = dispatchEffort;
                              if (!nextEffState.supportsEffort) {
                                nextEffort = "";
                              } else if (
                                nextEffort !== "" &&
                                !nextEffState.efforts.includes(nextEffort)
                              ) {
                                nextEffort =
                                  nextEffState.defaultEffort || nextEffState.efforts[0] || "";
                              }
                              setDispatchModel(nextModel);
                              setDispatchEffort(nextEffort);
                            }}
                          >
                            <SelectTrigger
                              aria-label="快捷派发模型"
                              data-testid="board-quick-dispatch-model"
                              disabled={dispatchAgents.length === 0}
                            >
                              <SelectValue placeholder="跟随节点默认" />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem
                                value={DISPATCH_DEFAULT_OPTION}
                                data-testid="board-quick-dispatch-model-default"
                              >
                                {dispatchDefaultModel
                                  ? `跟随默认 (${dispatchDefaultModel})`
                                  : "跟随节点默认"}
                              </SelectItem>
                              {dispatchCatalog.models.map((m) => (
                                <SelectItem
                                  key={m.id}
                                  value={m.id}
                                  data-testid={`board-quick-dispatch-model-option-${m.id}`}
                                >
                                  {m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id}
                                </SelectItem>
                              ))}
                              {dispatchModel !== "" && !dispatchModelInCatalog ? (
                                <SelectItem value={dispatchModel}>{dispatchModel}</SelectItem>
                              ) : null}
                              {dispatchCatalog.allowManual ? (
                                <SelectItem
                                  value={DISPATCH_CUSTOM_OPTION}
                                  data-testid="board-quick-dispatch-model-option-custom"
                                >
                                  手动输入模型...
                                </SelectItem>
                              ) : null}
                            </SelectContent>
                          </Select>
                        )}
                      </div>

                      <div className="min-w-0">
                        <Select
                          disabled={!dispatchEffortState.supportsEffort}
                          value={dispatchEffortSelectValue}
                          onValueChange={(v) =>
                            setDispatchEffort(
                              v === DISPATCH_DEFAULT_OPTION
                                ? ""
                                : (dispatchEffortState.efforts.find((item) => item === v) ?? "")
                            )
                          }
                        >
                          <SelectTrigger
                            aria-label="快捷派发推理强度"
                            data-testid="board-quick-dispatch-effort"
                            disabled={!dispatchEffortState.supportsEffort}
                          >
                            <SelectValue
                              placeholder={
                                !dispatchEffortState.supportsEffort ? "无推理档位" : "默认 / 自动"
                              }
                            />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem
                              value={DISPATCH_DEFAULT_OPTION}
                              data-testid="board-quick-dispatch-effort-default"
                            >
                              {!dispatchEffortState.supportsEffort
                                ? "当前模型无推理档位"
                                : dispatchEffortState.defaultEffort
                                  ? `跟随默认 (${dispatchEffortState.defaultEffort})`
                                  : "默认 / 自动"}
                            </SelectItem>
                            {dispatchEffortState.efforts.map((eff) => (
                              <SelectItem
                                key={eff}
                                value={eff}
                                data-testid={`board-quick-dispatch-effort-option-${eff}`}
                              >
                                {eff}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </div>

                    {selectedDispatchNode && dispatchAgents.length === 0 ? (
                      <div className="rounded-[5px] border border-border bg-muted/40 px-2 py-1 text-[11px] text-muted-foreground">
                        该节点未上报可用 Agent 能力，暂不可派发任务。
                      </div>
                    ) : null}

                    <Textarea
                      value={dispatchPrompt}
                      onChange={(e) => setDispatchPrompt(e.target.value)}
                      placeholder="输入派发给节点执行的任务指令..."
                      aria-label="快捷派发任务指令"
                      data-testid="board-quick-dispatch-prompt"
                      className="min-h-[68px]"
                    />

                    <div className="flex justify-end">
                      <Button
                        type="button"
                        size="sm"
                        disabled={
                          dispatchingRun ||
                          !selectedDispatchNode ||
                          !dispatchAgent ||
                          !dispatchWorkdir.trim() ||
                          !dispatchPrompt.trim()
                        }
                        onClick={() => void handleQuickDispatchSubmit()}
                        data-testid="board-quick-dispatch-submit"
                        className="min-h-11 md:min-h-0 md:h-8"
                      >
                        <Send className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                        {dispatchingRun ? "派发中…" : "提交受控任务"}
                      </Button>
                    </div>
                  </>
                )}
              </div>
            ) : null}

            {linkedRunsLoading && linkedRuns.length === 0 ? (
              <div className="py-2 text-[11px] text-muted-foreground">关联任务加载中…</div>
            ) : linkedRuns.length === 0 ? (
              <div className="rounded-[6px] border border-dashed border-border bg-background/40 px-2.5 py-3 text-[11px] text-muted-foreground">
                暂无关联到该协同主题的受控任务。可点击上方「派发任务」或使用 `ahub run --topic {topic.id}` 发起。
              </div>
            ) : (
              <div className="divide-y divide-border rounded-[6px] border border-border bg-background/50">
                {linkedRuns.map((r) => {
                  const blocked = r.status === "waiting" ? formatBlockedReason(r.blocked_reason) : null;
                  return (
                    <div
                      key={r.id}
                      data-testid={`board-linked-run-${r.id}`}
                      className="space-y-1 px-2.5 py-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <RunStatusBadge status={r.status} blockedReason={r.blocked_reason} />
                          <span className="truncate font-mono text-[11px] text-foreground">
                            {r.id}
                          </span>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-testid={`board-linked-run-jump-${r.id}`}
                          onClick={() => onOpenRunInWorkbench(r.id, r.thread_id)}
                          className="min-h-11 md:min-h-0 md:h-6 shrink-0 px-2 text-xs md:text-[11px]"
                        >
                          <ExternalLink className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                          执行台
                        </Button>
                      </div>
                      <div className="flex items-center justify-between gap-2 font-mono text-[10px] text-muted-foreground tabular-nums">
                        <span className="inline-flex min-w-0 items-center gap-1 truncate">
                          <span className="truncate">
                            {r.node_id} · {r.agent}
                            {r.plan_key ? ` · ${r.plan_key}` : ""}
                          </span>
                          {getAgentProtocol(nodesById.get(r.node_id), r.agent) === "acp" ? (
                            <span className="shrink-0 rounded-[3px] border border-border bg-muted/60 px-1 py-px text-[9px] font-medium uppercase tracking-wider text-muted-foreground">
                              ACP
                            </span>
                          ) : null}
                        </span>
                        <span className="shrink-0 whitespace-nowrap">{formatTimestamp(r.created_at)}</span>
                      </div>
                      {blocked ? (
                        <div className="text-[11px] text-muted-foreground text-pretty">
                          {blocked.text}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </aside>
  );
}
