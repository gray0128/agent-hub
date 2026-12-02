import { MAX_ALLOWED_USERS } from "@ahub/contracts";
import { useEffect, useRef, useState } from "react";
import { KeyRound, ListChecks, RefreshCw, Trash2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { apiClient, ApiClientError } from "@/lib/api-client";
import { cn, formatShortDateTime } from "@/lib/utils";
import type { ApiKeyRecord, DiscordAppRecord } from "@/types";
import { CopyButton } from "./CopyButton";

// RFC-0002 Slice A–C: Discord Bot registry inside the API Keys dialog (05 §3.1). The Bot Token is write-only:
// it lives in a password input until submit and is cleared right after; no list view ever carries it.

export interface DiscordAppsPanelProps {
  token: string;
  keys: ApiKeyRecord[];
  /** Incremented by KeysDialog after key create/edit/revoke so bound key validity reloads without double-fetching on open. */
  refreshVersion: number;
  /** Key the「添加 Discord Bot」form is open for; `null` keeps the form closed. */
  registerKeyId: string | null;
  onCloseRegister: () => void;
}

type RowEditor = { appId: string; kind: "whitelist" | "token" };

const DELETE_CONFIRM_TEXT =
  "确认删除此 Discord Bot？删除后其入站地址立即返回 404，引用它的 Discord 渠道将转为失效。";

function parseUserIdLines(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function describeRegisterError(err: unknown): string {
  if (err instanceof ApiClientError) {
    if (err.code === "DISCORD_APP_VERIFY_FAILED") {
      return "Discord 校验失败，请核对 Application ID、Public Key 与 Bot Token";
    }
    if (err.code === "DISCORD_NOT_CONFIGURED") {
      return "服务端未配置加密密钥，暂不能登记 Bot";
    }
    return err.message;
  }
  return "登记 Discord Bot 失败";
}

function errorText(err: unknown, fallback: string): string {
  if (err instanceof ApiClientError) return `${err.code}: ${err.message}`;
  return fallback;
}

export function DiscordAppsPanel({ token, keys, refreshVersion, registerKeyId, onCloseRegister }: DiscordAppsPanelProps) {
  const [apps, setApps] = useState<DiscordAppRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [applicationId, setApplicationId] = useState("");
  const [publicKey, setPublicKey] = useState("");
  const [botToken, setBotToken] = useState("");
  const [allowedUsersText, setAllowedUsersText] = useState("");
  const [commandName, setCommandName] = useState("ahub");
  const [registering, setRegistering] = useState(false);
  const [registerError, setRegisterError] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const loadSeqRef = useRef(0);

  const [busyAppId, setBusyAppId] = useState<string | null>(null);
  const [syncResults, setSyncResults] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [editor, setEditor] = useState<RowEditor | null>(null);
  const [editorText, setEditorText] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const registerKey = registerKeyId ? keys.find((k) => k.id === registerKeyId) ?? null : null;

  async function loadApps() {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setListError(null);
    try {
      const res = await apiClient.fetchDiscordApps(token);
      if (seq !== loadSeqRef.current) return;
      setApps(res.apps);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setListError(errorText(err, "读取 Discord Bot 列表失败"));
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }

  useEffect(() => {
    void loadApps();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [token, refreshVersion]);

  useEffect(() => {
    // Opening or closing the form always starts from a blank secret.
    setApplicationId("");
    setPublicKey("");
    setBotToken("");
    setAllowedUsersText("");
    setCommandName("ahub");
    setRegisterError(null);
    if (registerKeyId) {
      formRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [registerKeyId]);

  function replaceApp(next: DiscordAppRecord) {
    setApps((prev) => prev.map((a) => (a.application_id === next.application_id ? next : a)));
  }

  function setRowError(appId: string, text: string | null) {
    setRowErrors((prev) => {
      const out = { ...prev };
      if (text) out[appId] = text;
      else delete out[appId];
      return out;
    });
  }

  const registerUserIds = parseUserIdLines(allowedUsersText);
  const canRegister = Boolean(
    registerKey &&
      applicationId.trim() &&
      publicKey.trim() &&
      botToken.trim() &&
      registerUserIds.length >= 1 &&
      registerUserIds.length <= MAX_ALLOWED_USERS &&
      commandName.trim()
  );

  async function handleRegister(e: React.FormEvent) {
    e.preventDefault();
    if (!registerKey || !canRegister) return;
    setRegistering(true);
    setRegisterError(null);
    try {
      const res = await apiClient.createDiscordApp(token, {
        application_id: applicationId.trim(),
        public_key: publicKey.trim(),
        bot_token: botToken.trim(),
        key_id: registerKey.id,
        allowed_user_ids: registerUserIds,
        command_name: commandName.trim()
      });
      setApps((prev) => [...prev.filter((a) => a.application_id !== res.app.application_id), res.app]);
      setNotice(`已登记 Discord Bot「${res.app.name || res.app.application_id}」，请复制入站地址并同步命令。`);
      onCloseRegister();
    } catch (err) {
      setRegisterError(describeRegisterError(err));
    } finally {
      setRegistering(false);
    }
  }

  async function handleSync(app: DiscordAppRecord) {
    setBusyAppId(app.application_id);
    try {
      const res = await apiClient.syncDiscordAppCommands(token, app.application_id);
      setSyncResults((prev) => ({
        ...prev,
        [app.application_id]: { ok: true, text: `已同步 ${res.synced_count} 条命令` }
      }));
    } catch (err) {
      setSyncResults((prev) => ({
        ...prev,
        [app.application_id]: {
          ok: false,
          text: err instanceof ApiClientError ? `同步失败：${err.code}` : "同步失败"
        }
      }));
    } finally {
      setBusyAppId(null);
    }
  }

  async function handleToggle(app: DiscordAppRecord, enabled: boolean) {
    setBusyAppId(app.application_id);
    setRowError(app.application_id, null);
    try {
      replaceApp((await apiClient.patchDiscordApp(token, app.application_id, { enabled })).app);
    } catch (err) {
      setRowError(app.application_id, errorText(err, "更新启停状态失败"));
    } finally {
      setBusyAppId(null);
    }
  }

  function openEditor(app: DiscordAppRecord, kind: RowEditor["kind"]) {
    setConfirmDeleteId(null);
    setRowError(app.application_id, null);
    setEditor({ appId: app.application_id, kind });
    setEditorText(kind === "whitelist" ? app.allowed_user_ids.join("\n") : "");
  }

  function closeEditor() {
    setEditor(null);
    setEditorText("");
  }

  async function handleSaveEditor(app: DiscordAppRecord) {
    if (!editor) return;
    const patch =
      editor.kind === "whitelist"
        ? { allowed_user_ids: parseUserIdLines(editorText) }
        : { bot_token: editorText.trim() };
    setBusyAppId(app.application_id);
    setRowError(app.application_id, null);
    try {
      replaceApp((await apiClient.patchDiscordApp(token, app.application_id, patch)).app);
      closeEditor();
    } catch (err) {
      if (editor.kind === "token") setEditorText("");
      setRowError(
        app.application_id,
        err instanceof ApiClientError && err.code === "DISCORD_APP_VERIFY_FAILED"
          ? "Discord 校验失败，请核对新的 Bot Token"
          : errorText(err, "保存失败")
      );
    } finally {
      setBusyAppId(null);
    }
  }

  async function handleDelete(app: DiscordAppRecord) {
    setBusyAppId(app.application_id);
    setRowError(app.application_id, null);
    try {
      const res = await apiClient.deleteDiscordApp(token, app.application_id);
      setApps((prev) => prev.filter((a) => a.application_id !== app.application_id));
      setConfirmDeleteId(null);
      if (editor?.appId === app.application_id) closeEditor();
      setNotice(
        res.invalidated_channels_count > 0
          ? `已删除 Discord Bot，${res.invalidated_channels_count} 个 Discord 渠道转为失效。`
          : "已删除 Discord Bot。"
      );
    } catch (err) {
      setRowError(app.application_id, errorText(err, "删除 Discord Bot 失败"));
    } finally {
      setBusyAppId(null);
    }
  }

  const editorUserIds = editor?.kind === "whitelist" ? parseUserIdLines(editorText) : [];
  const canSaveEditor =
    editor?.kind === "whitelist"
      ? editorUserIds.length >= 1 && editorUserIds.length <= MAX_ALLOWED_USERS
      : editorText.trim().length > 0;

  return (
    <div data-testid="discord-apps-panel" className="space-y-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground tabular-nums">Discord Bot ({apps.length})</span>
        <button
          type="button"
          onClick={() => void loadApps()}
          className="inline-flex min-h-11 px-2 sm:min-h-0 sm:px-0 items-center gap-1 text-xs sm:text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
        >
          <RefreshCw className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
          刷新
        </button>
      </div>

      {registerKey ? (
        <form
          ref={formRef}
          data-testid="discord-app-form"
          onSubmit={handleRegister}
          className="space-y-2 rounded-[6px] border border-border bg-muted/20 p-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="font-medium text-foreground">添加 Discord Bot</span>
              <Badge variant="outline" className="font-mono text-[10px]">
                {registerKey.name} · {registerKey.scope}
              </Badge>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="discord-app-form-cancel"
              onClick={onCloseRegister}
              className="min-h-11 sm:min-h-0 sm:h-7 px-2 text-xs sm:text-[11px]"
            >
              <X className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
              取消
            </Button>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Input
              value={applicationId}
              onChange={(e) => setApplicationId(e.target.value)}
              placeholder="Application ID"
              aria-label="Application ID"
              inputMode="numeric"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              data-testid="discord-app-id-input"
            />
            <Input
              value={publicKey}
              onChange={(e) => setPublicKey(e.target.value)}
              placeholder="Public Key（64 位十六进制）"
              aria-label="Public Key"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              data-testid="discord-public-key-input"
            />
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_140px]">
            <Input
              type="password"
              value={botToken}
              onChange={(e) => setBotToken(e.target.value)}
              placeholder="Bot Token（加密存储，不再回显）"
              aria-label="Bot Token"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              data-testid="discord-bot-token-input"
            />
            <Input
              value={commandName}
              onChange={(e) => setCommandName(e.target.value)}
              placeholder="命令名"
              aria-label="命令名"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              data-testid="discord-command-name-input"
            />
          </div>
          <Textarea
            value={allowedUsersText}
            onChange={(e) => setAllowedUsersText(e.target.value)}
            placeholder="允许操作的 Discord 用户 ID，每行一个（1–10 个）"
            aria-label="允许操作的 Discord 用户 ID"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            rows={2}
            className="min-h-[56px] font-mono"
            data-testid="discord-allowed-users-input"
          />
          {registerError ? (
            <div
              role="alert"
              data-testid="discord-app-form-error"
              className="text-[11px] text-[var(--status-failed)]"
            >
              {registerError}
            </div>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground tabular-nums">
              白名单 {registerUserIds.length}/{MAX_ALLOWED_USERS}，保存时控制面向 Discord 校验 Token 与应用是否匹配。
            </span>
            <Button
              type="submit"
              size="sm"
              disabled={!canRegister || registering}
              data-testid="discord-app-submit-btn"
              className="min-h-11 sm:min-h-0 sm:h-8"
            >
              {registering ? "校验中…" : "登记 Bot"}
            </Button>
          </div>
        </form>
      ) : null}

      {notice ? (
        <div
          data-testid="discord-apps-notice"
          className="rounded-[6px] border border-border bg-muted/20 px-2.5 py-1.5 text-[11px] text-muted-foreground"
        >
          {notice}
        </div>
      ) : null}
      {listError ? (
        <div className="rounded-[6px] border border-[var(--status-failed)]/40 bg-[var(--status-failed)]/10 px-2.5 py-1.5 text-[11px] text-[var(--status-failed)]">
          {listError}
        </div>
      ) : null}

      <div className="rounded-[6px] border border-border">
        {loading && apps.length === 0 ? (
          <div className="p-4 text-center text-[11px] text-muted-foreground">正在加载 Discord Bot…</div>
        ) : apps.length === 0 ? (
          <div className="p-4 text-center text-[11px] text-muted-foreground">
            暂无 Discord Bot。在上方 admin 或 client Key 行点击「添加 Discord Bot」登记。
          </div>
        ) : (
          <div className="divide-y divide-border">
            {apps.map((app) => {
              const isBusy = busyAppId === app.application_id;
              const sync = syncResults[app.application_id];
              const rowError = rowErrors[app.application_id];
              const activeEditor = editor?.appId === app.application_id ? editor.kind : null;
              return (
                <div
                  key={app.application_id}
                  data-testid={`discord-app-row-${app.application_id}`}
                  data-app-valid={app.valid ? "true" : "false"}
                >
                  <div className="space-y-1.5 px-3 py-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="truncate font-medium text-foreground">
                          {app.name || app.application_id}
                        </span>
                        <Badge variant="outline" className="font-mono text-[10px]">
                          {app.key_name} · {app.key_scope}
                        </Badge>
                        <Badge variant="outline" className="font-mono text-[10px]">
                          /{app.command_name}
                        </Badge>
                        {app.valid ? (
                          <Badge variant="done">有效</Badge>
                        ) : (
                          <Badge
                            variant="failed"
                            title={app.enabled ? "绑定 Key 已吊销" : "Bot 已停用"}
                            data-testid={`discord-app-invalid-${app.application_id}`}
                          >
                            已失效
                          </Badge>
                        )}
                      </div>
                      <Switch
                        data-testid={`toggle-discord-app-${app.application_id}`}
                        aria-label={`启用 ${app.name || app.application_id}`}
                        checked={app.enabled}
                        disabled={isBusy}
                        onCheckedChange={(checked) => handleToggle(app, checked)}
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
                      <span>{app.application_id}</span>
                      <span>白名单 {app.allowed_user_ids.length} 人</span>
                      <span>最近使用 {formatShortDateTime(app.last_used_at)}</span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <code
                        data-testid={`discord-app-url-${app.application_id}`}
                        className="min-w-0 flex-1 truncate rounded-[4px] bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-foreground"
                      >
                        {app.interactions_url}
                      </code>
                      <CopyButton
                        variant="outline"
                        text={app.interactions_url}
                        label="复制入站地址"
                        copiedLabel="已复制"
                        testId={`copy-discord-url-${app.application_id}`}
                      />
                    </div>
                    <p className="text-[10px] text-muted-foreground">
                      填入 Developer Portal 的 Interactions Endpoint URL。
                    </p>

                    <div className="flex flex-wrap items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={isBusy}
                        onClick={() => handleSync(app)}
                        data-testid={`sync-discord-commands-${app.application_id}`}
                        className="min-h-11 sm:min-h-0 sm:h-7 px-2.5 sm:px-2 text-xs sm:text-[11px]"
                      >
                        <RefreshCw className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                        同步命令
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={isBusy}
                        onClick={() =>
                          activeEditor === "whitelist" ? closeEditor() : openEditor(app, "whitelist")
                        }
                        data-testid={`edit-discord-whitelist-${app.application_id}`}
                        className="min-h-11 sm:min-h-0 sm:h-7 px-2.5 sm:px-2 text-xs sm:text-[11px]"
                      >
                        <ListChecks className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                        编辑白名单
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={isBusy}
                        onClick={() => (activeEditor === "token" ? closeEditor() : openEditor(app, "token"))}
                        data-testid={`rotate-discord-token-${app.application_id}`}
                        className="min-h-11 sm:min-h-0 sm:h-7 px-2.5 sm:px-2 text-xs sm:text-[11px]"
                      >
                        <KeyRound className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                        轮换 Token
                      </Button>
                      {confirmDeleteId === app.application_id ? null : (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={isBusy}
                          onClick={() => {
                            closeEditor();
                            setConfirmDeleteId(app.application_id);
                          }}
                          data-testid={`delete-discord-app-${app.application_id}`}
                          className="min-h-11 sm:min-h-0 sm:h-7 px-2.5 sm:px-2 text-xs sm:text-[11px] text-[var(--status-failed)] hover:text-[var(--status-failed)]"
                        >
                          <Trash2 className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                          删除
                        </Button>
                      )}
                      {sync ? (
                        <span
                          data-testid={`discord-sync-result-${app.application_id}`}
                          className={cn(
                            "font-mono text-[10px] tabular-nums",
                            sync.ok ? "text-[var(--status-done)]" : "text-[var(--status-failed)]"
                          )}
                        >
                          {sync.text}
                        </span>
                      ) : null}
                    </div>

                    {rowError ? (
                      <div
                        role="alert"
                        data-testid={`discord-app-error-${app.application_id}`}
                        className="font-mono text-[10px] text-[var(--status-failed)] break-all"
                      >
                        {rowError}
                      </div>
                    ) : null}
                  </div>

                  {confirmDeleteId === app.application_id ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-muted/20 px-3 py-2">
                      <span className="text-[11px] text-foreground text-pretty">{DELETE_CONFIRM_TEXT}</span>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          disabled={isBusy}
                          onClick={() => handleDelete(app)}
                          data-testid={`confirm-delete-discord-app-${app.application_id}`}
                          className="min-h-11 sm:min-h-0 sm:h-7 px-2.5 sm:px-2 text-xs sm:text-[11px]"
                        >
                          确认删除
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => setConfirmDeleteId(null)}
                          className="min-h-11 sm:min-h-0 sm:h-7 px-2.5 sm:px-2 text-xs sm:text-[11px]"
                        >
                          取消
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  {activeEditor ? (
                    <div className="space-y-2 border-t border-border/70 bg-muted/20 px-3 py-2">
                      {activeEditor === "whitelist" ? (
                        <Textarea
                          value={editorText}
                          onChange={(e) => setEditorText(e.target.value)}
                          aria-label="编辑 Discord 用户白名单"
                          placeholder="每行一个 Discord 用户 ID（1–10 个）"
                          autoComplete="off"
                          autoCorrect="off"
                          autoCapitalize="none"
                          spellCheck={false}
                          rows={2}
                          className="min-h-[56px] font-mono"
                          data-testid={`discord-whitelist-input-${app.application_id}`}
                        />
                      ) : (
                        <Input
                          type="password"
                          value={editorText}
                          onChange={(e) => setEditorText(e.target.value)}
                          aria-label="新的 Bot Token"
                          placeholder="新的 Bot Token（留空保持不变）"
                          autoComplete="off"
                          autoCorrect="off"
                          autoCapitalize="none"
                          spellCheck={false}
                          data-testid={`discord-token-input-${app.application_id}`}
                        />
                      )}
                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        {activeEditor === "whitelist" ? (
                          <span className="mr-auto text-[11px] text-muted-foreground tabular-nums">
                            {editorUserIds.length}/{MAX_ALLOWED_USERS}，空列表不可保存
                          </span>
                        ) : null}
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={closeEditor}
                          className="min-h-11 sm:min-h-0 sm:h-7"
                        >
                          取消
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          disabled={isBusy || !canSaveEditor}
                          onClick={() => handleSaveEditor(app)}
                          data-testid={`save-discord-${activeEditor}-${app.application_id}`}
                          className="min-h-11 sm:min-h-0 sm:h-7"
                        >
                          {activeEditor === "whitelist" ? "保存白名单" : "保存 Token"}
                        </Button>
                      </div>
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
