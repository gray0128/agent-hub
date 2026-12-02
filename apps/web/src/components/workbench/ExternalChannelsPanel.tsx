import { SNOWFLAKE_RE } from "@ahub/contracts";
import { useMemo, useState } from "react";
import { Pencil, Plus, RefreshCw, Send, Trash2, X } from "lucide-react";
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
import { Switch } from "@/components/ui/switch";
import { apiClient, ApiClientError } from "@/lib/api-client";
import { cn, formatShortTime } from "@/lib/utils";
import type {
  CreateNotifyChannelPayload,
  DiscordAppRecord,
  DiscordTransport,
  ExternalNotifyChannelKind,
  NotifyChannelRecord,
  NotifyChannelTestResponse,
  PatchBarkNotifyChannelPayload,
  PatchDiscordBotNotifyChannelPayload,
  PatchDiscordNotifyChannelPayload,
  PatchNotifyChannelPayload
} from "@/types";

export interface ExternalChannelsPanelProps {
  token: string;
  channels: NotifyChannelRecord[];
  discordApps: DiscordAppRecord[];
  loading: boolean;
  onChannelsChange: (channels: NotifyChannelRecord[]) => void;
  onRefresh: () => void;
  onChannelMutated: () => void;
}

function formatChannelKindLabel(kind: ExternalNotifyChannelKind): string {
  switch (kind) {
    case "bark":
      return "Bark";
    case "discord":
      return "Discord";
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

/** 02 §5.3: a Bot channel is usable only while its referenced Bot exists and is valid. */
function isChannelUsable(ch: NotifyChannelRecord, discordApps: DiscordAppRecord[]): boolean {
  if (ch.kind !== "discord" || ch.discord_transport !== "bot") return true;
  const app = ch.discord_app_id ? discordApps.find((a) => a.application_id === ch.discord_app_id) : undefined;
  return Boolean(app?.valid);
}

export function ExternalChannelsPanel({
  token,
  channels,
  discordApps,
  loading,
  onChannelsChange,
  onRefresh,
  onChannelMutated
}: ExternalChannelsPanelProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [kind, setKind] = useState<ExternalNotifyChannelKind>("bark");
  const [name, setName] = useState("");

  // Bark fields
  const [serverUrl, setServerUrl] = useState("");
  const [deviceKey, setDeviceKey] = useState("");
  const [barkGroup, setBarkGroup] = useState("");
  const [barkSound, setBarkSound] = useState("");
  const [authHeader, setAuthHeader] = useState("");
  const [clearAuthHeader, setClearAuthHeader] = useState(false);

  // Discord fields
  const [discordTransport, setDiscordTransport] = useState<DiscordTransport>("webhook");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [discordUsername, setDiscordUsername] = useState("");
  const [discordAppId, setDiscordAppId] = useState("");
  const [botChannelId, setBotChannelId] = useState("");

  const [submitting, setSubmitting] = useState(false);
  const [busyChannelId, setBusyChannelId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, NotifyChannelTestResponse>>({});
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const editingChannel = useMemo(
    () => (editingId ? channels.find((c) => c.id === editingId) ?? null : null),
    [channels, editingId]
  );

  function resetForm(nextKind: ExternalNotifyChannelKind = kind) {
    setEditingId(null);
    setKind(nextKind);
    setName("");
    setServerUrl("");
    setDeviceKey("");
    setBarkGroup("");
    setBarkSound("");
    setAuthHeader("");
    setClearAuthHeader(false);
    setWebhookUrl("");
    setDiscordUsername("");
    setDiscordTransport("webhook");
    setDiscordAppId("");
    setBotChannelId("");
    setErrorMsg(null);
  }

  function startEdit(ch: NotifyChannelRecord) {
    setEditingId(ch.id);
    setKind(ch.kind);
    setName(ch.name);
    setServerUrl("");
    setDeviceKey("");
    setAuthHeader("");
    setClearAuthHeader(false);
    setWebhookUrl("");
    setBotChannelId("");
    if (ch.kind === "bark") {
      setBarkGroup(ch.bark_group);
      setBarkSound(ch.bark_sound);
      setDiscordUsername("");
      setDiscordTransport("webhook");
      setDiscordAppId("");
    } else {
      setBarkGroup("");
      setBarkSound("");
      setDiscordTransport(ch.discord_transport);
      setDiscordUsername(ch.discord_transport === "webhook" ? ch.discord_username : "");
      setDiscordAppId(ch.discord_transport === "bot" ? ch.discord_app_id ?? "" : "");
    }
    setErrorMsg(null);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setErrorMsg("请填写渠道名称。");
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);

    try {
      if (editingChannel) {
        let patch: PatchNotifyChannelPayload;
        if (editingChannel.kind === "bark") {
          const barkPatch: PatchBarkNotifyChannelPayload = {};
          if (trimmedName !== editingChannel.name) barkPatch.name = trimmedName;
          if (serverUrl.trim()) barkPatch.server_url = serverUrl.trim();
          if (deviceKey.trim()) barkPatch.device_key = deviceKey.trim();
          if (barkGroup.trim() !== editingChannel.bark_group) barkPatch.group = barkGroup.trim();
          if (barkSound.trim() !== editingChannel.bark_sound) barkPatch.sound = barkSound.trim();
          if (clearAuthHeader) {
            barkPatch.clear_auth_header = true;
          } else if (authHeader.trim()) {
            barkPatch.auth_header = authHeader.trim();
          }
          patch = barkPatch;
        } else if (editingChannel.discord_transport === "bot") {
          const botPatch: PatchDiscordBotNotifyChannelPayload = {};
          if (trimmedName !== editingChannel.name) botPatch.name = trimmedName;
          if (discordAppId && discordAppId !== editingChannel.discord_app_id) {
            botPatch.discord_app_id = discordAppId;
          }
          if (botChannelId.trim()) botPatch.channel_id = botChannelId.trim();
          patch = botPatch;
        } else {
          const webhookPatch: PatchDiscordNotifyChannelPayload = {};
          if (trimmedName !== editingChannel.name) webhookPatch.name = trimmedName;
          if (webhookUrl.trim()) webhookPatch.webhook_url = webhookUrl.trim();
          if (discordUsername.trim() !== editingChannel.discord_username) {
            webhookPatch.username = discordUsername.trim();
          }
          patch = webhookPatch;
        }

        if (Object.keys(patch).length === 0) {
          resetForm(editingChannel.kind);
          return;
        }

        const res = await apiClient.patchNotifyChannel(token, editingChannel.id, patch);
        onChannelsChange(channels.map((c) => (c.id === res.channel.id ? res.channel : c)));
        onChannelMutated();
        resetForm(editingChannel.kind);
      } else {
        let payload: CreateNotifyChannelPayload;
        if (kind === "bark") {
          const trimmedServer = serverUrl.trim();
          if (!trimmedServer) {
            setErrorMsg("请填写 Bark 服务地址或完整推送 URL。");
            return;
          }
          payload = {
            kind: "bark",
            name: trimmedName,
            server_url: trimmedServer,
            ...(deviceKey.trim() ? { device_key: deviceKey.trim() } : {}),
            ...(barkGroup.trim() ? { group: barkGroup.trim() } : {}),
            ...(barkSound.trim() ? { sound: barkSound.trim() } : {}),
            ...(authHeader.trim() ? { auth_header: authHeader.trim() } : {})
          };
        } else if (discordTransport === "bot") {
          if (!discordAppId) {
            setErrorMsg("请选择发送 Bot。");
            return;
          }
          if (!botChannelId.trim()) {
            setErrorMsg("请填写 Discord 频道 ID。");
            return;
          }
          payload = {
            kind: "discord",
            discord_transport: "bot",
            name: trimmedName,
            discord_app_id: discordAppId,
            channel_id: botChannelId.trim()
          };
        } else {
          const trimmedWebhook = webhookUrl.trim();
          if (!trimmedWebhook) {
            setErrorMsg("请填写 Discord Webhook URL。");
            return;
          }
          payload = {
            kind: "discord",
            name: trimmedName,
            webhook_url: trimmedWebhook,
            ...(discordUsername.trim() ? { username: discordUsername.trim() } : {})
          };
        }

        const res = await apiClient.createNotifyChannel(token, payload);
        onChannelsChange([res.channel, ...channels]);
        onChannelMutated();
        resetForm(kind);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError || err instanceof Error ? err.message : "保存外部渠道失败"
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleToggleEnabled(ch: NotifyChannelRecord, enabled: boolean) {
    setBusyChannelId(ch.id);
    setErrorMsg(null);
    try {
      const res = await apiClient.patchNotifyChannel(token, ch.id, { enabled });
      onChannelsChange(channels.map((c) => (c.id === ch.id ? res.channel : c)));
      onChannelMutated();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : "更新渠道状态失败");
    } finally {
      setBusyChannelId(null);
    }
  }

  async function handleTestChannel(ch: NotifyChannelRecord) {
    setBusyChannelId(ch.id);
    setErrorMsg(null);
    try {
      const res = await apiClient.testNotifyChannel(token, ch.id);
      setTestResults((prev) => ({ ...prev, [ch.id]: res }));
      if (res.channel) {
        onChannelsChange(channels.map((c) => (c.id === ch.id ? res.channel! : c)));
      }
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : "发送测试通知失败");
    } finally {
      setBusyChannelId(null);
    }
  }

  async function handleDeleteChannel(ch: NotifyChannelRecord) {
    setBusyChannelId(ch.id);
    setErrorMsg(null);
    try {
      await apiClient.deleteNotifyChannel(token, ch.id);
      onChannelsChange(channels.filter((c) => c.id !== ch.id));
      if (editingId === ch.id) {
        resetForm("bark");
      }
      onChannelMutated();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : "删除外部渠道失败");
    } finally {
      setBusyChannelId(null);
    }
  }

  return (
    <div data-testid="external-channels-panel" className="space-y-3 text-xs">
      {errorMsg ? (
        <div
          role="alert"
          data-testid="external-channels-error"
          className="rounded-[6px] border border-[var(--status-failed)]/40 bg-[var(--status-failed)]/10 px-3 py-2 text-[11px] text-[var(--status-failed)]"
        >
          {errorMsg}
        </div>
      ) : null}

      <form
        data-testid="external-channel-form"
        onSubmit={handleSubmit}
        className="rounded-[6px] border border-border bg-card p-3 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="font-medium text-foreground">
              {editingChannel ? `编辑渠道：${editingChannel.name}` : "新增外部推送渠道"}
            </span>
            {editingChannel ? (
              <Badge variant="secondary" className="text-[10px]">
                {formatChannelKindLabel(editingChannel.kind)}
              </Badge>
            ) : null}
          </div>
          {editingChannel ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => resetForm(editingChannel.kind)}
              className="min-h-11 sm:min-h-0 sm:h-7 px-2 text-xs sm:text-[11px]"
            >
              <X className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
              取消编辑
            </Button>
          ) : (
            <div className="inline-flex rounded-[5px] border border-border bg-background/60 p-0.5 gap-0.5">
              <button
                type="button"
                data-testid="channel-kind-bark"
                aria-pressed={kind === "bark"}
                onClick={() => {
                  setKind("bark");
                  setErrorMsg(null);
                }}
                className={cn(
                  "inline-flex min-h-11 sm:min-h-0 sm:h-6 items-center rounded-[4px] px-2.5 text-xs sm:text-[11px] font-medium transition-colors duration-150 cursor-pointer",
                  kind === "bark"
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                Bark
              </button>
              <button
                type="button"
                data-testid="channel-kind-discord"
                aria-pressed={kind === "discord"}
                onClick={() => {
                  setKind("discord");
                  setErrorMsg(null);
                }}
                className={cn(
                  "inline-flex min-h-11 sm:min-h-0 sm:h-6 items-center rounded-[4px] px-2.5 text-xs sm:text-[11px] font-medium transition-colors duration-150 cursor-pointer",
                  kind === "discord"
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                Discord
              </button>
            </div>
          )}
        </div>

        <div className="space-y-2.5">
          <div>
            <label
              htmlFor="notify-channel-name"
              className="mb-1 block text-[11px] text-muted-foreground"
            >
              渠道名称
            </label>
            <Input
              id="notify-channel-name"
              data-testid="channel-name-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={kind === "bark" ? "例如：iPhone Bark（自建）" : "例如：Discord #alerts"}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
            />
          </div>

          {kind === "bark" ? (
            <>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="notify-bark-server"
                    className="mb-1 block text-[11px] text-muted-foreground"
                  >
                    Bark 服务地址或完整推送 URL
                  </label>
                  <Input
                    id="notify-bark-server"
                    data-testid="channel-bark-server-input"
                    type="password"
                    value={serverUrl}
                    onChange={(e) => setServerUrl(e.target.value)}
                    placeholder={
                      editingChannel
                        ? `留空保持不变（当前主机：${editingChannel.target_host}）`
                        : "https://bark.example.com 或完整推送 URL（自动拆分密钥）"
                    }
                    autoComplete="new-password"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                </div>
                <div>
                  <label
                    htmlFor="notify-bark-device-key"
                    className="mb-1 block text-[11px] text-muted-foreground"
                  >
                    Device Key（粘贴完整 URL 时可留空）
                  </label>
                  <Input
                    id="notify-bark-device-key"
                    data-testid="channel-bark-device-key-input"
                    type="password"
                    value={deviceKey}
                    onChange={(e) => setDeviceKey(e.target.value)}
                    placeholder={
                      editingChannel ? "留空保持不变（已加密存储）" : "Bark App 提供的 Device Key"
                    }
                    autoComplete="new-password"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="notify-bark-group"
                    className="mb-1 block text-[11px] text-muted-foreground"
                  >
                    分组（group，可选）
                  </label>
                  <Input
                    id="notify-bark-group"
                    data-testid="channel-bark-group-input"
                    value={barkGroup}
                    onChange={(e) => setBarkGroup(e.target.value)}
                    placeholder="默认 agent-hub"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                </div>
                <div>
                  <label
                    htmlFor="notify-bark-sound"
                    className="mb-1 block text-[11px] text-muted-foreground"
                  >
                    铃声（sound，可选）
                  </label>
                  <Input
                    id="notify-bark-sound"
                    data-testid="channel-bark-sound-input"
                    value={barkSound}
                    onChange={(e) => setBarkSound(e.target.value)}
                    placeholder="例如：alarm / bell"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label
                    htmlFor="notify-bark-auth"
                    className="text-[11px] text-muted-foreground"
                  >
                    鉴权头（Authorization，可选）
                  </label>
                  {editingChannel &&
                  editingChannel.kind === "bark" &&
                  editingChannel.has_auth_header ? (
                    <label className="inline-flex min-h-11 sm:min-h-0 items-center gap-1.5 text-[11px] text-foreground cursor-pointer">
                      <Switch
                        data-testid="channel-bark-clear-auth-switch"
                        checked={clearAuthHeader}
                        onCheckedChange={(checked) => {
                          setClearAuthHeader(checked);
                          if (checked) setAuthHeader("");
                        }}
                      />
                      <span>清除现有鉴权头</span>
                    </label>
                  ) : null}
                </div>
                <Input
                  id="notify-bark-auth"
                  data-testid="channel-bark-auth-input"
                  type="password"
                  disabled={clearAuthHeader}
                  value={authHeader}
                  onChange={(e) => setAuthHeader(e.target.value)}
                  placeholder={
                    editingChannel && editingChannel.kind === "bark" && editingChannel.has_auth_header
                      ? "留空保持现有鉴权头（已加密存储）"
                      : "反代鉴权时填写，如 Basic ... 或 Bearer ..."
                  }
                  autoComplete="new-password"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </div>
            </>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] text-muted-foreground">发送方式</span>
                {editingChannel ? (
                  <Badge
                    variant="outline"
                    data-testid="channel-discord-transport-readonly"
                    className="text-[10px]"
                  >
                    {discordTransport === "bot" ? "Bot（交互卡片）" : "Webhook（只读通知）"}
                  </Badge>
                ) : (
                  <div className="inline-flex rounded-[5px] border border-border bg-background/60 p-0.5 gap-0.5">
                    {(
                      [
                        ["webhook", "Webhook（只读通知）"],
                        ["bot", "Bot（交互卡片）"]
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        data-testid={`channel-discord-transport-${value}`}
                        aria-pressed={discordTransport === value}
                        onClick={() => {
                          setDiscordTransport(value);
                          setErrorMsg(null);
                        }}
                        className={cn(
                          "inline-flex min-h-11 sm:min-h-0 sm:h-6 items-center rounded-[4px] px-2.5 text-xs sm:text-[11px] font-medium transition-colors duration-150 cursor-pointer",
                          discordTransport === value
                            ? "bg-accent text-accent-foreground"
                            : "text-muted-foreground hover:text-foreground"
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {discordTransport === "bot" ? (
                discordApps.length === 0 ? (
                  <div
                    data-testid="channel-discord-no-bots"
                    className="rounded-[5px] border border-border bg-background/60 px-2.5 py-2 text-[11px] text-muted-foreground"
                  >
                    尚未登记 Discord Bot。请先在「API Keys」中为 admin 或 client Key 选择「添加 Discord Bot」。
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="notify-discord-bot"
                        className="mb-1 block text-[11px] text-muted-foreground"
                      >
                        发送 Bot
                      </label>
                      <Select value={discordAppId} onValueChange={setDiscordAppId}>
                        <SelectTrigger
                          id="notify-discord-bot"
                          aria-label="发送 Bot"
                          data-testid="channel-discord-bot-select"
                        >
                          <SelectValue placeholder="选择已登记的 Discord Bot" />
                        </SelectTrigger>
                        <SelectContent>
                          {discordApps.map((app) => (
                            <SelectItem
                              key={app.application_id}
                              value={app.application_id}
                              disabled={!app.valid}
                              data-testid={`channel-discord-bot-option-${app.application_id}`}
                            >
                              {app.name || app.application_id} · {app.key_name}
                              {app.valid ? "" : " · 已失效"}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div>
                      <label
                        htmlFor="notify-discord-channel-id"
                        className="mb-1 block text-[11px] text-muted-foreground"
                      >
                        频道 ID
                      </label>
                      <Input
                        id="notify-discord-channel-id"
                        data-testid="channel-discord-channel-id-input"
                        inputMode="numeric"
                        value={botChannelId}
                        onChange={(e) => setBotChannelId(e.target.value)}
                        placeholder={editingChannel ? "留空保持不变（已加密存储）" : "频道右键「复制频道 ID」"}
                        autoComplete="off"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        className="font-mono tabular-nums"
                      />
                      {botChannelId.trim() && !SNOWFLAKE_RE.test(botChannelId.trim()) ? (
                        <span
                          data-testid="channel-discord-channel-id-hint"
                          className="mt-1 block text-[10px] text-[var(--status-failed)]"
                        >
                          频道 ID 应为 17–20 位数字
                        </span>
                      ) : null}
                    </div>
                  </div>
                )
              ) : (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_180px]">
                  <div>
                    <label
                      htmlFor="notify-discord-webhook"
                      className="mb-1 block text-[11px] text-muted-foreground"
                    >
                      Discord Webhook URL
                    </label>
                    <Input
                      id="notify-discord-webhook"
                      data-testid="channel-discord-webhook-input"
                      type="password"
                      value={webhookUrl}
                      onChange={(e) => setWebhookUrl(e.target.value)}
                      placeholder={
                        editingChannel
                          ? `留空保持不变（当前主机：${editingChannel.target_host}）`
                          : "https://discord.com/api/webhooks/<id>/<token>"
                      }
                      autoComplete="new-password"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="notify-discord-username"
                      className="mb-1 block text-[11px] text-muted-foreground"
                    >
                      显示名称（可选）
                    </label>
                    <Input
                      id="notify-discord-username"
                      data-testid="channel-discord-username-input"
                      value={discordUsername}
                      onChange={(e) => setDiscordUsername(e.target.value)}
                      placeholder="默认 agent-hub"
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                    />
                  </div>
                </div>
              )}
            </>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <span className="text-[11px] text-muted-foreground">
              密钥与完整地址仅在控制面 AES-GCM 加密存储，列表不回显明文。
            </span>
            <Button
              type="submit"
              data-testid="channel-submit-btn"
              disabled={submitting}
              className="w-full sm:w-auto min-h-11 sm:min-h-0 sm:h-8"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              {submitting ? "保存中..." : editingChannel ? "保存修改" : "添加渠道"}
            </Button>
          </div>
        </div>
      </form>

      <div className="rounded-[6px] border border-border bg-card overflow-hidden">
        <div className="flex items-center justify-between border-b border-border px-3 py-2">
          <span className="font-medium text-foreground tabular-nums">
            已配置外部渠道 ({channels.length})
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

        {loading && channels.length === 0 ? (
          <div className="px-3 py-5 text-center text-[11px] text-muted-foreground">
            正在加载外部渠道...
          </div>
        ) : channels.length === 0 ? (
          <div className="px-3 py-5 text-center text-[11px] text-muted-foreground">
            暂无外部渠道，添加 Bark 或 Discord（Webhook / Bot）后即可在「路由规则」按设备与项目绑定分流。
          </div>
        ) : (
          <div className="divide-y divide-border">
            {channels.map((ch) => {
              const isBusy = busyChannelId === ch.id;
              const testRes = testResults[ch.id];
              const usable = isChannelUsable(ch, discordApps);

              return (
                <div
                  key={ch.id}
                  data-testid={`notify-channel-row-${ch.id}`}
                  data-channel-kind={ch.kind}
                  data-discord-transport={ch.kind === "discord" ? ch.discord_transport : undefined}
                  data-channel-valid={usable ? "true" : "false"}
                  className="space-y-2 px-3 py-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <Badge variant="secondary" className="text-[10px]">
                        {formatChannelKindLabel(ch.kind)}
                      </Badge>
                      <span className="truncate text-xs font-medium text-foreground">
                        {ch.name}
                      </span>
                      {ch.kind === "discord" ? (
                        <Badge
                          variant="outline"
                          data-testid={`channel-transport-badge-${ch.id}`}
                          className="font-mono text-[10px]"
                        >
                          {ch.discord_transport === "bot"
                            ? `Bot: ${ch.discord_app_name || ch.discord_app_id || "已删除"}`
                            : "Webhook"}
                        </Badge>
                      ) : null}
                      {!usable ? (
                        <Badge
                          variant="failed"
                          data-testid={`channel-invalid-badge-${ch.id}`}
                          className="text-[10px]"
                        >
                          渠道已停用/失效
                        </Badge>
                      ) : null}
                      {!ch.enabled ? (
                        <Badge variant="outline" className="text-[10px]">
                          已停用
                        </Badge>
                      ) : null}
                      {ch.kind === "bark" && ch.has_auth_header ? (
                        <Badge variant="outline" className="font-mono text-[10px]">
                          Auth
                        </Badge>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <Switch
                        data-testid={`toggle-channel-${ch.id}`}
                        checked={ch.enabled}
                        disabled={isBusy}
                        onCheckedChange={(checked) => handleToggleEnabled(ch, checked)}
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid={`test-channel-${ch.id}`}
                        disabled={isBusy || !ch.enabled}
                        onClick={() => handleTestChannel(ch)}
                        className="min-h-11 sm:min-h-0 sm:h-7 px-2.5 sm:px-2 text-xs sm:text-[11px]"
                      >
                        <Send className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                        测试通知
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-testid={`edit-channel-${ch.id}`}
                        disabled={isBusy}
                        onClick={() => startEdit(ch)}
                        className="min-h-11 sm:min-h-0 sm:h-7 px-2.5 sm:px-2 text-xs sm:text-[11px]"
                      >
                        <Pencil className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                        编辑
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-testid={`delete-channel-${ch.id}`}
                        disabled={isBusy}
                        onClick={() => handleDeleteChannel(ch)}
                        aria-label={`删除 ${ch.name}`}
                        className="min-h-11 sm:min-h-0 sm:h-7 px-2.5 sm:px-2 text-xs sm:text-[11px] text-[var(--status-failed)] hover:text-[var(--status-failed)]"
                      >
                        <Trash2 className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                        删除
                      </Button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10px] text-muted-foreground tabular-nums">
                    <span>主机：{ch.target_host}</span>
                    {ch.kind === "bark" && ch.bark_group ? <span>分组：{ch.bark_group}</span> : null}
                    {ch.kind === "bark" && ch.bark_sound ? <span>铃声：{ch.bark_sound}</span> : null}
                    {ch.kind === "discord" && ch.discord_transport === "webhook" && ch.discord_username ? (
                      <span>发送名：{ch.discord_username}</span>
                    ) : null}
                    <span>失败计数：{ch.failure_count}</span>
                    <span>最近送达：{formatShortTime(ch.last_sent_at)}</span>
                  </div>

                  {ch.last_error_code ? (
                    <div className="font-mono text-[10px] text-[var(--status-failed)] break-all">
                      最近错误：{ch.last_error_code} {ch.last_error_message}
                    </div>
                  ) : null}

                  {testRes ? (
                    <div
                      data-testid={`test-channel-result-${ch.id}`}
                      className={cn(
                        "rounded-[4px] border px-2 py-1 font-mono text-[10px] tabular-nums break-all",
                        testRes.delivered
                          ? "border-[var(--status-done)]/40 bg-[var(--status-done)]/10 text-[var(--status-done)]"
                          : "border-[var(--status-failed)]/40 bg-[var(--status-failed)]/10 text-[var(--status-failed)]"
                      )}
                    >
                      测试回执：{testRes.delivered ? "送达成功" : "投递失败"} · HTTP{" "}
                      {testRes.http_status ?? "--"}
                      {testRes.error_code ? ` · ${testRes.error_code}` : ""}
                      {!testRes.delivered && testRes.error_message
                        ? ` (${testRes.error_message})`
                        : ""}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
