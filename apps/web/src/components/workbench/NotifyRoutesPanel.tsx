import { useMemo, useState } from "react";
import { ArrowRight, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { apiClient, ApiClientError } from "@/lib/api-client";
import { DEFAULT_PUSH_EVENT_FILTER, PUSH_EVENT_FILTER_OPTIONS } from "@/lib/browser-notify";
import { cn } from "@/lib/utils";
import type {
  ApiKeyRecord,
  DiscordAppRecord,
  NodeRecord,
  NotifyChannelRecord,
  NotifyRouteRecord,
  PushEventFilterKey,
  RouteChannelKind
} from "@/types";

export interface NotifyRoutesPanelProps {
  token: string;
  nodes: NodeRecord[];
  channels: NotifyChannelRecord[];
  discordApps: DiscordAppRecord[];
  apiKeys: ApiKeyRecord[];
  routes: NotifyRouteRecord[];
  loading: boolean;
  onRoutesChange: (routes: NotifyRouteRecord[]) => void;
  onRefresh: () => void;
  onGoToChannels: () => void;
}

const ALL_NODES_VALUE = "__all_nodes__";

/** Card actions behind these events are admin-only (RFC-0002 §5.2), so a `client` Bot can only link out. */
const ADMIN_ONLY_CARD_EVENTS: readonly PushEventFilterKey[] = [
  "board_question_opened",
  "native_interaction_needed"
];

const EVENT_LABEL_MAP = new Map<PushEventFilterKey, string>(
  PUSH_EVENT_FILTER_OPTIONS.map((opt) => [opt.key, opt.label])
);

function formatRouteChannelKind(kind: RouteChannelKind): string {
  switch (kind) {
    case "bark":
      return "Bark";
    case "discord":
      return "Discord";
    case "bot_webhook":
      return "Bot Webhook";
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

function encodeTargetValue(kind: RouteChannelKind, id: string): string {
  return `${kind}:${id}`;
}

function decodeTargetValue(raw: string): { kind: RouteChannelKind; id: string } | null {
  const idx = raw.indexOf(":");
  if (idx <= 0) return null;
  const kind = raw.slice(0, idx);
  const id = raw.slice(idx + 1);
  if ((kind === "bark" || kind === "discord" || kind === "bot_webhook") && id) {
    return { kind, id };
  }
  return null;
}

export function NotifyRoutesPanel({
  token,
  nodes,
  channels,
  discordApps,
  apiKeys,
  routes,
  loading,
  onRoutesChange,
  onRefresh,
  onGoToChannels
}: NotifyRoutesPanelProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [ruleName, setRuleName] = useState("");
  const [nodeId, setNodeId] = useState<string>(ALL_NODES_VALUE);
  const [projectMatch, setProjectMatch] = useState("");
  const [targetValue, setTargetValue] = useState("");
  const [eventFilter, setEventFilter] = useState<PushEventFilterKey[]>(() => [
    ...DEFAULT_PUSH_EVENT_FILTER
  ]);
  const [submitting, setSubmitting] = useState(false);
  const [busyRouteId, setBusyRouteId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const editingRoute = useMemo(
    () => (editingId ? routes.find((r) => r.id === editingId) ?? null : null),
    [editingId, routes]
  );

  const selectedNodeId = nodeId === ALL_NODES_VALUE ? "" : nodeId;

  const workspaceSuggestions = useMemo(() => {
    const sourceNodes = selectedNodeId
      ? nodes.filter((n) => n.id === selectedNodeId)
      : nodes;
    const byKey = new Map<string, string>();
    for (const n of sourceNodes) {
      for (const ws of n.workspaces ?? []) {
        if (ws.key && !byKey.has(ws.key)) {
          byKey.set(ws.key, ws.path);
        }
      }
    }
    return Array.from(byKey.entries()).map(([key, path]) => ({ key, path }));
  }, [nodes, selectedNodeId]);

  const barkTargets = useMemo(
    () => channels.filter((c) => c.kind === "bark"),
    [channels]
  );
  const discordTargets = useMemo(
    () => channels.filter((c) => c.kind === "discord"),
    [channels]
  );
  const botWebhookTargets = useMemo(() => {
    return apiKeys.filter(
      (k) =>
        k.scope === "client" &&
        k.revoked_at === null &&
        k.has_webhook &&
        (!selectedNodeId || k.allowed_nodes.length === 0 || k.allowed_nodes.includes(selectedNodeId))
    );
  }, [apiKeys, selectedNodeId]);

  const hasAnyTarget =
    barkTargets.length > 0 || discordTargets.length > 0 || botWebhookTargets.length > 0;

  const hasSelectedTargetInList = useMemo(() => {
    const decoded = decodeTargetValue(targetValue);
    if (!decoded) return false;
    if (decoded.kind === "bark") return barkTargets.some((c) => c.id === decoded.id);
    if (decoded.kind === "discord") return discordTargets.some((c) => c.id === decoded.id);
    return botWebhookTargets.some((k) => k.id === decoded.id);
  }, [barkTargets, botWebhookTargets, discordTargets, targetValue]);

  const discordAppById = useMemo(
    () => new Map(discordApps.map((app) => [app.application_id, app])),
    [discordApps]
  );

  const showBotPermissionHint = useMemo(() => {
    const decoded = decodeTargetValue(targetValue);
    if (decoded?.kind !== "discord") return false;
    const channel = discordTargets.find((c) => c.id === decoded.id);
    if (channel?.kind !== "discord" || channel.discord_transport !== "bot" || !channel.discord_app_id) {
      return false;
    }
    return (
      discordAppById.get(channel.discord_app_id)?.key_scope === "client" &&
      eventFilter.some((key) => ADMIN_ONLY_CARD_EVENTS.includes(key))
    );
  }, [discordAppById, discordTargets, eventFilter, targetValue]);

  function resetForm() {
    setEditingId(null);
    setRuleName("");
    setNodeId(ALL_NODES_VALUE);
    setProjectMatch("");
    setTargetValue("");
    setEventFilter([...DEFAULT_PUSH_EVENT_FILTER]);
    setErrorMsg(null);
  }

  function startEdit(route: NotifyRouteRecord) {
    setEditingId(route.id);
    setRuleName(route.name);
    setNodeId(route.node_id || ALL_NODES_VALUE);
    setProjectMatch(route.project_match);
    setTargetValue(encodeTargetValue(route.channel_kind, route.channel_id));
    setEventFilter([...route.event_filter]);
    setErrorMsg(null);
  }

  function handleNodeChange(nextVal: string) {
    setNodeId(nextVal);
    const nextNodeId = nextVal === ALL_NODES_VALUE ? "" : nextVal;
    const decoded = decodeTargetValue(targetValue);
    if (decoded?.kind === "bot_webhook" && nextNodeId) {
      const key = apiKeys.find((k) => k.id === decoded.id);
      if (key && key.allowed_nodes.length > 0 && !key.allowed_nodes.includes(nextNodeId)) {
        setTargetValue("");
      }
    }
  }

  function toggleEventKey(key: PushEventFilterKey) {
    setEventFilter((prev) => {
      const set = new Set(prev);
      if (set.has(key)) {
        set.delete(key);
      } else {
        set.add(key);
      }
      return PUSH_EVENT_FILTER_OPTIONS.map((o) => o.key).filter((k) => set.has(k));
    });
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const decoded = decodeTargetValue(targetValue);
    if (!decoded) {
      setErrorMsg("请选择目标推送渠道。");
      return;
    }
    if (eventFilter.length === 0) {
      setErrorMsg("请至少选择 1 类触发事件。");
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    try {
      if (editingRoute) {
        const res = await apiClient.patchNotifyRoute(token, editingRoute.id, {
          name: ruleName.trim(),
          node_id: selectedNodeId,
          project_match: projectMatch.trim(),
          channel_kind: decoded.kind,
          channel_id: decoded.id,
          event_filter: eventFilter
        });
        onRoutesChange(routes.map((r) => (r.id === res.route.id ? res.route : r)));
        resetForm();
      } else {
        const res = await apiClient.createNotifyRoute(token, {
          name: ruleName.trim(),
          node_id: selectedNodeId,
          project_match: projectMatch.trim(),
          channel_kind: decoded.kind,
          channel_id: decoded.id,
          event_filter: eventFilter,
          enabled: true
        });
        onRoutesChange([res.route, ...routes]);
        resetForm();
      }
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError || err instanceof Error ? err.message : "保存路由规则失败"
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleToggleEnabled(route: NotifyRouteRecord, enabled: boolean) {
    setBusyRouteId(route.id);
    setErrorMsg(null);
    try {
      const res = await apiClient.patchNotifyRoute(token, route.id, { enabled });
      onRoutesChange(routes.map((r) => (r.id === route.id ? res.route : r)));
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : "更新规则状态失败");
    } finally {
      setBusyRouteId(null);
    }
  }

  async function handleDeleteRoute(route: NotifyRouteRecord) {
    setBusyRouteId(route.id);
    setErrorMsg(null);
    try {
      await apiClient.deleteNotifyRoute(token, route.id);
      onRoutesChange(routes.filter((r) => r.id !== route.id));
      if (editingId === route.id) {
        resetForm();
      }
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : "删除路由规则失败");
    } finally {
      setBusyRouteId(null);
    }
  }

  return (
    <div data-testid="notify-routes-panel" className="space-y-3 text-xs">
      {errorMsg ? (
        <div
          role="alert"
          data-testid="notify-routes-error"
          className="rounded-[6px] border border-[var(--status-failed)]/40 bg-[var(--status-failed)]/10 px-3 py-2 text-[11px] text-[var(--status-failed)]"
        >
          {errorMsg}
        </div>
      ) : null}

      <form
        data-testid="notify-route-form"
        onSubmit={handleSubmit}
        className="rounded-[6px] border border-border bg-card p-3 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-foreground">
            {editingRoute ? "编辑设备 + 项目路由规则" : "新增设备 + 项目路由规则"}
          </span>
          {editingRoute ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={resetForm}
              className="min-h-11 sm:min-h-0 sm:h-7 px-2 text-xs sm:text-[11px]"
            >
              <X className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
              取消编辑
            </Button>
          ) : null}
        </div>

        {!hasAnyTarget && !editingRoute ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[5px] border border-border bg-background/60 px-2.5 py-2 text-[11px] text-muted-foreground">
            <span>尚无可用外部渠道或 Bot Webhook，请先配置推送渠道。</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onGoToChannels}
              className="min-h-11 sm:min-h-0 sm:h-7 px-2.5 text-xs sm:text-[11px]"
            >
              前往外部渠道
            </Button>
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div>
            <label
              htmlFor="notify-route-node"
              className="mb-1 block text-[11px] text-muted-foreground"
            >
              来源设备（Node）
            </label>
            <Select value={nodeId} onValueChange={handleNodeChange}>
              <SelectTrigger
                id="notify-route-node"
                aria-label="来源设备"
                data-testid="route-node-select"
              >
                <SelectValue placeholder="全部设备" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_NODES_VALUE} data-testid="route-node-option-all">
                  全部设备
                </SelectItem>
                {nodes.map((n) => (
                  <SelectItem key={n.id} value={n.id} data-testid={`route-node-option-${n.id}`}>
                    {n.display_name && n.display_name !== n.id
                      ? `${n.display_name} (${n.id})`
                      : n.id}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div>
            <label
              htmlFor="notify-route-target"
              className="mb-1 block text-[11px] text-muted-foreground"
            >
              目标推送渠道
            </label>
            <Select value={targetValue} onValueChange={setTargetValue}>
              <SelectTrigger
                id="notify-route-target"
                aria-label="目标推送渠道"
                data-testid="route-target-select"
              >
                <SelectValue placeholder="选择 Bark / Discord / Bot Webhook" />
              </SelectTrigger>
              <SelectContent>
                {barkTargets.length > 0 ? (
                  <SelectGroup>
                    {barkTargets.map((c) => {
                      const val = encodeTargetValue("bark", c.id);
                      return (
                        <SelectItem
                          key={val}
                          value={val}
                          data-testid={`route-target-option-bark-${c.id}`}
                        >
                          [Bark] {c.name} ({c.target_host})
                          {!c.enabled ? " · 已停用" : ""}
                        </SelectItem>
                      );
                    })}
                  </SelectGroup>
                ) : null}
                {discordTargets.length > 0 ? (
                  <SelectGroup>
                    {discordTargets.map((c) => {
                      const val = encodeTargetValue("discord", c.id);
                      const isBot = c.kind === "discord" && c.discord_transport === "bot";
                      const botApp =
                        isBot && c.discord_app_id ? discordAppById.get(c.discord_app_id) : undefined;
                      return (
                        <SelectItem
                          key={val}
                          value={val}
                          data-testid={`route-target-option-discord-${c.id}`}
                        >
                          [{isBot ? "Discord Bot" : "Discord"}] {c.name} ({c.target_host})
                          {!c.enabled ? " · 已停用" : ""}
                          {isBot && !botApp?.valid ? " · Bot 已失效" : ""}
                        </SelectItem>
                      );
                    })}
                  </SelectGroup>
                ) : null}
                {botWebhookTargets.length > 0 ? (
                  <SelectGroup>
                    {botWebhookTargets.map((k) => {
                      const val = encodeTargetValue("bot_webhook", k.id);
                      return (
                        <SelectItem
                          key={val}
                          value={val}
                          data-testid={`route-target-option-bot_webhook-${k.id}`}
                        >
                          [Bot] {k.name} ({k.notify_webhook_host || "webhook"})
                        </SelectItem>
                      );
                    })}
                  </SelectGroup>
                ) : null}
                {editingRoute && targetValue && !hasSelectedTargetInList ? (
                  <SelectItem value={targetValue}>
                    [{formatRouteChannelKind(editingRoute.channel_kind)}] {editingRoute.channel_label}
                    （已失效）
                  </SelectItem>
                ) : null}
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div>
            <label
              htmlFor="notify-route-project"
              className="mb-1 block text-[11px] text-muted-foreground"
            >
              项目匹配（留空 = 全部项目）
            </label>
            <Input
              id="notify-route-project"
              data-testid="route-project-input"
              value={projectMatch}
              onChange={(e) => setProjectMatch(e.target.value)}
              placeholder="目录名（如 repo-alpha）或路径前缀"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
            />
          </div>
          <div>
            <label
              htmlFor="notify-route-name"
              className="mb-1 block text-[11px] text-muted-foreground"
            >
              规则备注（可选）
            </label>
            <Input
              id="notify-route-name"
              data-testid="route-name-input"
              value={ruleName}
              onChange={(e) => setRuleName(e.target.value)}
              placeholder="例如：核心仓待互动走 Bark"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
            />
          </div>
        </div>

        {workspaceSuggestions.length > 0 ? (
          <div className="space-y-1">
            <span className="block text-[11px] text-muted-foreground">
              已上报工作区快选（也可手动输入任意项目名或路径）
            </span>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                data-testid="route-project-chip-all"
                aria-pressed={projectMatch.trim() === ""}
                onClick={() => setProjectMatch("")}
                className={cn(
                  "inline-flex min-h-11 px-2.5 sm:min-h-0 sm:h-6 sm:px-2 items-center rounded-[4px] border text-xs sm:text-[11px] font-medium transition-colors duration-150 cursor-pointer",
                  projectMatch.trim() === ""
                    ? "border-[var(--status-running)]/50 bg-[var(--status-running)]/12 text-foreground"
                    : "border-border bg-background/60 text-muted-foreground hover:text-foreground"
                )}
              >
                全部项目
              </button>
              {workspaceSuggestions.map((ws) => {
                const active = projectMatch.trim() === ws.key;
                return (
                  <button
                    key={ws.key}
                    type="button"
                    title={ws.path}
                    data-testid={`route-project-chip-${ws.key}`}
                    aria-pressed={active}
                    onClick={() => setProjectMatch(ws.key)}
                    className={cn(
                      "inline-flex min-h-11 px-2.5 sm:min-h-0 sm:h-6 sm:px-2 items-center rounded-[4px] border font-mono text-xs sm:text-[11px] transition-colors duration-150 cursor-pointer",
                      active
                        ? "border-[var(--status-running)]/50 bg-[var(--status-running)]/12 text-foreground"
                        : "border-border bg-background/60 text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {ws.key}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground">触发事件</span>
            <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
              已选 {eventFilter.length}/{PUSH_EVENT_FILTER_OPTIONS.length}
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {PUSH_EVENT_FILTER_OPTIONS.map((opt) => {
              const active = eventFilter.includes(opt.key);
              return (
                <button
                  key={opt.key}
                  type="button"
                  aria-pressed={active}
                  data-testid={`route-event-toggle-${opt.key}`}
                  onClick={() => toggleEventKey(opt.key)}
                  className={cn(
                    "min-h-11 sm:min-h-0 sm:h-7 rounded-md border px-2.5 sm:px-2 text-xs sm:text-[11px] font-medium transition-colors duration-150 cursor-pointer",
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
          {showBotPermissionHint ? (
            <p data-testid="route-bot-permission-hint" className="text-[11px] text-muted-foreground">
              目标 Bot 的 Key 无权执行此类动作，卡片将只包含查看链接
            </p>
          ) : null}
        </div>

        <div className="flex justify-end pt-0.5">
          <Button
            type="submit"
            data-testid="route-submit-btn"
            disabled={submitting || (!hasAnyTarget && !editingRoute)}
            className="w-full sm:w-auto min-h-11 sm:min-h-0 sm:h-8"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            {submitting ? "保存中..." : editingRoute ? "保存规则" : "添加路由规则"}
          </Button>
        </div>
      </form>

      <div className="rounded-[6px] border border-border bg-card overflow-hidden">
        <div className="flex items-center justify-between border-b border-border px-3 py-2">
          <span className="font-medium text-foreground tabular-nums">
            已配置路由规则 ({routes.length})
          </span>
          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex min-h-11 px-2 sm:min-h-0 sm:px-0 items-center gap-1 text-xs sm:text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
          >
            <RefreshCw className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
            刷新
          </button>
        </div>

        {loading && routes.length === 0 ? (
          <div className="px-3 py-5 text-center text-[11px] text-muted-foreground">
            正在加载路由规则...
          </div>
        ) : routes.length === 0 ? (
          <div className="px-3 py-5 text-center text-[11px] text-muted-foreground">
            暂无路由规则；未命中规则的原生终端活动仅保留在 ahub 任务中心，不会主动外发。
          </div>
        ) : (
          <div className="divide-y divide-border">
            {routes.map((route) => {
              const isBusy = busyRouteId === route.id;

              return (
                <div
                  key={route.id}
                  data-testid={`notify-route-row-${route.id}`}
                  data-channel-kind={route.channel_kind}
                  data-channel-valid={route.channel_valid ? "true" : "false"}
                  className="space-y-2 px-3 py-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="font-mono text-xs font-medium text-foreground">
                        {route.node_id || "全部设备"}
                      </span>
                      <span className="text-muted-foreground">·</span>
                      <span className="font-mono text-xs text-foreground">
                        {route.project_match || "全部项目"}
                      </span>
                      <ArrowRight
                        className="h-3 w-3 shrink-0 text-muted-foreground"
                        strokeWidth={1.75}
                        aria-hidden="true"
                      />
                      <Badge variant="secondary" className="text-[10px]">
                        {formatRouteChannelKind(route.channel_kind)}
                      </Badge>
                      <span className="truncate text-xs font-medium text-foreground">
                        {route.channel_label}
                      </span>
                      {!route.channel_valid ? (
                        <Badge
                          variant="failed"
                          data-testid={`route-invalid-badge-${route.id}`}
                          className="text-[10px]"
                        >
                          渠道已停用/失效
                        </Badge>
                      ) : null}
                      {!route.enabled ? (
                        <Badge variant="outline" className="text-[10px]">
                          规则已暂停
                        </Badge>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <Switch
                        data-testid={`toggle-route-${route.id}`}
                        checked={route.enabled}
                        disabled={isBusy}
                        onCheckedChange={(checked) => handleToggleEnabled(route, checked)}
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-testid={`edit-route-${route.id}`}
                        disabled={isBusy}
                        onClick={() => startEdit(route)}
                        className="min-h-11 sm:min-h-0 sm:h-7 px-2.5 sm:px-2 text-xs sm:text-[11px]"
                      >
                        <Pencil className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                        编辑
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-testid={`delete-route-${route.id}`}
                        disabled={isBusy}
                        onClick={() => handleDeleteRoute(route)}
                        aria-label={`删除路由 ${route.name || route.id}`}
                        className="min-h-11 sm:min-h-0 sm:h-7 px-2.5 sm:px-2 text-xs sm:text-[11px] text-[var(--status-failed)] hover:text-[var(--status-failed)]"
                      >
                        <Trash2 className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                        删除
                      </Button>
                    </div>
                  </div>

                  {route.name || route.channel_target_host ? (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] text-muted-foreground">
                      {route.name ? <span>备注：{route.name}</span> : null}
                      {route.channel_target_host ? (
                        <span className="font-mono">主机：{route.channel_target_host}</span>
                      ) : null}
                    </div>
                  ) : null}

                  <div className="flex flex-wrap gap-1">
                    {route.event_filter.length === 0 ? (
                      <span className="text-[10px] text-muted-foreground">未选择触发事件</span>
                    ) : (
                      route.event_filter.map((evKey) => (
                        <Badge key={evKey} variant="outline" className="text-[10px]">
                          {EVENT_LABEL_MAP.get(evKey) ?? evKey}
                        </Badge>
                      ))
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
