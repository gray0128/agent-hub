import { memo, Suspense } from "react";
import {
  Bell,
  Inbox,
  KeyRound,
  LayoutGrid,
  Moon,
  PanelLeft,
  PanelRight,
  Plus,
  Sun,
  Terminal
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { Button } from "@/components/ui/button";
import {
  BrowserNotifyDialogLazy,
  KeysDialogLazy,
  MobileMoreMenuLazy,
  OnboardingDialogLazy,
  PendingInboxLazy,
  RunsWorkspaceLazy
} from "@/lib/lazy-views";
import { cn } from "@/lib/utils";
import { useBoardStore } from "@/stores/board-store";
import { useFleetStore } from "@/stores/fleet-store";
import { useNativeActivityStore } from "@/stores/native-activity-store";
import { useTaskStore } from "@/stores/task-store";
import { useWorkbenchStore } from "@/stores/workbench-store";
import { BrandMark } from "./BrandMark";

export interface WorkbenchHeaderProps {
  isDesktop: boolean;
}

export const WorkbenchHeader = memo(function WorkbenchHeader({
  isDesktop
}: WorkbenchHeaderProps) {
  const {
    theme,
    streamStatus,
    authScope,
    workspaceMode,
    toggleTheme,
    setWorkspaceMode,
    setActiveTab,
    setLeftTab,
    setCenterMode,
    setOnboardingOpen,
    setKeysDialogOpen,
    openBrowserNotify,
    setMobileLeftOpen,
    setMobileRightOpen,
    setBoardMobileLeftOpen,
    setBoardMobileRightOpen
  } = useWorkbenchStore(
    useShallow((s) => ({
      theme: s.theme,
      streamStatus: s.streamStatus,
      authScope: s.authScope,
      workspaceMode: s.workspaceMode,
      toggleTheme: s.toggleTheme,
      setWorkspaceMode: s.setWorkspaceMode,
      setActiveTab: s.setActiveTab,
      setLeftTab: s.setLeftTab,
      setCenterMode: s.setCenterMode,
      setOnboardingOpen: s.setOnboardingOpen,
      setKeysDialogOpen: s.setKeysDialogOpen,
      openBrowserNotify: s.openBrowserNotify,
      setMobileLeftOpen: s.setMobileLeftOpen,
      setMobileRightOpen: s.setMobileRightOpen,
      setBoardMobileLeftOpen: s.setBoardMobileLeftOpen,
      setBoardMobileRightOpen: s.setBoardMobileRightOpen
    }))
  );

  const { online, total } = useFleetStore(
    useShallow((s) => ({
      online: s.nodes.filter((n) => n.status === "online").length,
      total: s.nodes.length
    }))
  );

  const { running, approval, queued, waiting } = useTaskStore(
    useShallow((s) => {
      let r = 0;
      let a = 0;
      let q = 0;
      let w = 0;
      for (const run of s.runs) {
        if (run.status === "running" || run.status === "claimed") r += 1;
        else if (run.status === "needs_approval") a += 1;
        else if (run.status === "queued") q += 1;
        else if (run.status === "waiting") w += 1;
      }
      return { running: r, approval: a, queued: q, waiting: w };
    })
  );

  const openBoardQuestionCount = useBoardStore((s) => s.openBoardQuestionCount);
  const openInteractionCount = useNativeActivityStore((s) => s.openInteractionCount);
  const localPushActive = useNativeActivityStore((s) =>
    Boolean(
      s.localEndpointShaPrefix &&
        s.subscriptions.some(
          (sub) =>
            sub.endpoint_sha256_prefix === s.localEndpointShaPrefix &&
            sub.enabled &&
            !sub.revoked_at
        )
    )
  );
  const setNativeFilterMode = useNativeActivityStore((s) => s.setFilterMode);

  const openInboxCount =
    openBoardQuestionCount + approval + (authScope === "admin" ? openInteractionCount : 0);

  const renderWorkspaceSwitcher = (mobile: boolean) => (
    <nav
      aria-label="主工作区切换"
      data-testid="workspace-switcher"
      className={cn(
        mobile
          ? "grid grid-cols-3 gap-1 border-t border-border py-1"
          : "inline-flex items-center rounded-[6px] border border-border bg-background p-0.5 gap-0.5"
      )}
    >
      <button
        type="button"
        data-testid="workspace-tab-board"
        aria-current={workspaceMode === "board" ? "page" : undefined}
        onClick={() => setWorkspaceMode("board")}
        className={cn(
          "inline-flex items-center justify-center gap-1.5 rounded-[4px] font-medium transition-colors cursor-pointer",
          mobile ? "min-h-11 px-2 text-xs" : "h-7 px-2.5 text-xs",
          workspaceMode === "board"
            ? "bg-accent text-accent-foreground"
            : "text-muted-foreground hover:text-foreground"
        )}
      >
        <LayoutGrid className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
        <span>协同板</span>
      </button>

      <button
        type="button"
        data-testid="workspace-tab-inbox"
        aria-current={workspaceMode === "inbox" ? "page" : undefined}
        onMouseEnter={() => {
          void PendingInboxLazy.preload().catch(() => {});
        }}
        onFocus={() => {
          void PendingInboxLazy.preload().catch(() => {});
        }}
        onClick={() => setWorkspaceMode("inbox")}
        className={cn(
          "inline-flex items-center justify-center gap-1.5 rounded-[4px] font-medium transition-colors cursor-pointer",
          mobile ? "min-h-11 px-2 text-xs" : "h-7 px-2.5 text-xs",
          workspaceMode === "inbox"
            ? "bg-accent text-accent-foreground"
            : "text-muted-foreground hover:text-foreground"
        )}
      >
        <Inbox className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
        <span>{mobile ? "待决" : "待决收件箱"}</span>
        {openInboxCount > 0 ? (
          <span
            data-testid="inbox-open-badge"
            className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--status-approval)] px-1 font-mono text-[10px] font-semibold text-black tabular-nums"
          >
            {openInboxCount}
          </span>
        ) : null}
      </button>

      <button
        type="button"
        data-testid="workspace-tab-runs"
        aria-current={workspaceMode === "runs" ? "page" : undefined}
        onMouseEnter={() => {
          void RunsWorkspaceLazy.preload().catch(() => {});
        }}
        onFocus={() => {
          void RunsWorkspaceLazy.preload().catch(() => {});
        }}
        onClick={() => setWorkspaceMode("runs")}
        className={cn(
          "inline-flex items-center justify-center gap-1.5 rounded-[4px] font-medium transition-colors cursor-pointer",
          mobile ? "min-h-11 px-2 text-xs" : "h-7 px-2.5 text-xs",
          workspaceMode === "runs"
            ? "bg-accent text-accent-foreground"
            : "text-muted-foreground hover:text-foreground"
        )}
      >
        <Terminal className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
        <span>执行台</span>
      </button>
    </nav>
  );

  return (
    <header className="shrink-0 border-b border-border bg-card pt-[var(--safe-top)] pl-[max(0.375rem,var(--safe-left))] pr-[max(0.375rem,var(--safe-right))] sm:pl-[max(0.75rem,var(--safe-left))] sm:pr-[max(0.75rem,var(--safe-right))]">
      <div className="flex h-12 w-full items-center justify-between gap-1 sm:gap-2">
        <div className="flex min-w-0 items-center gap-1 sm:gap-2">
          {workspaceMode !== "inbox" ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => {
                if (workspaceMode === "board") {
                  setBoardMobileLeftOpen(true);
                } else {
                  setMobileLeftOpen(true);
                }
              }}
              className="relative h-11 w-11 shrink-0 md:hidden"
              aria-label={workspaceMode === "board" ? "打开协同板频道树" : "打开节点与会话列表"}
              data-testid="mobile-left-trigger"
            >
              <PanelLeft className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
              {workspaceMode === "runs" && authScope === "admin" && openInteractionCount > 0 ? (
                <span
                  aria-hidden="true"
                  className="absolute right-1 top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--status-approval)] px-1 text-[10px] font-semibold text-black tabular-nums"
                >
                  {openInteractionCount}
                </span>
              ) : null}
            </Button>
          ) : null}

          <div className="flex min-w-0 items-center gap-1.5 px-0.5 sm:px-1">
            <BrandMark
              streamStatus={streamStatus}
              className="h-[18px] w-[18px] shrink-0 text-foreground"
            />
            <h1 className="truncate font-mono text-xs sm:text-sm font-semibold tracking-tight">
              agent-hub
            </h1>
            <span className="shrink-0 rounded-[4px] border border-border bg-background/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums sm:hidden">
              在线 {online}/{total}
            </span>
          </div>

          {isDesktop ? renderWorkspaceSwitcher(false) : null}

          <span
            data-testid="stream-status-pill"
            className="hidden items-center gap-1.5 rounded-[5px] border border-border bg-background px-2 py-0.5 text-[11px] text-muted-foreground sm:inline-flex"
          >
            <span
              aria-hidden="true"
              className={cn(
                "h-1.5 w-1.5 rounded-full",
                streamStatus === "connected" && "bg-[var(--status-done)]",
                streamStatus === "connecting" && "bg-[var(--status-running)]",
                streamStatus === "disconnected" && "bg-[var(--status-failed)]"
              )}
            />
            {streamStatus === "connected"
              ? "实时已连接"
              : streamStatus === "connecting"
                ? "连接中"
                : "已断开"}
          </span>

          <div className="hidden items-center gap-1.5 font-mono text-[11px] text-muted-foreground tabular-nums lg:inline-flex">
            <button
              type="button"
              onClick={() => {
                setWorkspaceMode("runs");
                setActiveTab("control");
              }}
              className="inline-flex items-center gap-1 rounded-[5px] border border-border bg-background/60 px-2 py-0.5 hover:text-foreground cursor-pointer"
            >
              在线 {online}/{total}
            </button>
            <button
              type="button"
              onClick={() => {
                setWorkspaceMode("runs");
                setActiveTab("queue");
              }}
              className="inline-flex items-center gap-2 rounded-[5px] border border-border bg-background/60 px-2 py-0.5 hover:text-foreground cursor-pointer"
            >
              <span>运行 {running}</span>
              <span>排队 {queued}</span>
              {waiting > 0 ? <span>等待 {waiting}</span> : null}
              <span
                className={cn(
                  approval > 0 && "text-[var(--status-approval)] font-medium"
                )}
              >
                审批 {approval}
              </span>
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-0.5 sm:gap-1.5">
          {authScope === "admin" ? (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setWorkspaceMode("runs");
                  setLeftTab("native");
                  setNativeFilterMode("unacked");
                  setCenterMode("native");
                }}
                data-testid="open-interactions-pill"
                className={cn(
                  "hidden sm:inline-flex min-h-11 min-w-11 px-2.5 md:min-h-8 md:h-8 md:px-2.5 font-mono text-[11px] tabular-nums",
                  openInteractionCount > 0 &&
                    "border-[var(--status-approval)]/60 bg-[var(--status-approval)]/12 text-[var(--status-approval)] hover:bg-[var(--status-approval)]/20"
                )}
              >
                互动 {openInteractionCount}
              </Button>

              <Button
                type="button"
                variant="outline"
                onMouseEnter={() => {
                  void BrowserNotifyDialogLazy.preload().catch(() => {});
                }}
                onFocus={() => {
                  void BrowserNotifyDialogLazy.preload().catch(() => {});
                }}
                onClick={() => openBrowserNotify("webpush")}
                className="relative h-11 w-11 p-0 sm:w-auto sm:min-h-11 sm:min-w-11 sm:px-2.5 md:min-h-8 md:h-8 md:px-2.5"
                aria-label="通知渠道"
                data-testid="open-browser-notify-btn"
              >
                <Bell className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                <span className="hidden lg:inline">通知渠道</span>
                {localPushActive ? (
                  <span
                    aria-hidden="true"
                    className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-[var(--status-done)] sm:static"
                  />
                ) : null}
              </Button>
            </>
          ) : null}

          <Button
            type="button"
            variant="outline"
            onMouseEnter={() => {
              void OnboardingDialogLazy.preload().catch(() => {});
            }}
            onFocus={() => {
              void OnboardingDialogLazy.preload().catch(() => {});
            }}
            onClick={() => setOnboardingOpen(true)}
            className="hidden sm:inline-flex sm:min-h-11 sm:min-w-11 sm:px-2.5 md:min-h-8 md:h-8 md:px-2.5"
            aria-label="接入节点"
            data-testid="open-onboarding-btn"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            <span>接入节点</span>
          </Button>

          <Button
            type="button"
            variant="outline"
            onMouseEnter={() => {
              void KeysDialogLazy.preload().catch(() => {});
            }}
            onFocus={() => {
              void KeysDialogLazy.preload().catch(() => {});
            }}
            onClick={() => setKeysDialogOpen(true)}
            className="hidden sm:inline-flex sm:min-h-11 sm:min-w-11 sm:px-2.5 md:min-h-8 md:h-8 md:px-2.5"
            aria-label="API Keys"
            data-testid="open-keys-btn"
          >
            <KeyRound className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            <span>API Keys</span>
          </Button>

          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={toggleTheme}
            className="hidden sm:inline-flex sm:h-11 sm:w-11 shrink-0 md:h-8 md:w-8"
            aria-label={theme === "dark" ? "切换浅色主题" : "切换深色主题"}
            data-testid="theme-toggle-btn"
          >
            {theme === "dark" ? (
              <Sun className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <Moon className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
            )}
          </Button>

          {!isDesktop ? (
            <Suspense fallback={<div className="h-11 w-11 shrink-0 sm:hidden" />}>
              <MobileMoreMenuLazy
                theme={theme}
                onOpenOnboarding={() => setOnboardingOpen(true)}
                onOpenKeys={() => setKeysDialogOpen(true)}
                onToggleTheme={toggleTheme}
              />
            </Suspense>
          ) : null}

          {workspaceMode !== "inbox" ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => {
                if (workspaceMode === "board") {
                  setBoardMobileRightOpen(true);
                } else {
                  setMobileRightOpen(true);
                }
              }}
              className="relative h-11 w-11 shrink-0 md:hidden"
              aria-label={workspaceMode === "board" ? "打开主题上下文" : "打开检视面板"}
              data-testid="mobile-right-trigger"
            >
              <PanelRight className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
              {workspaceMode === "runs" && approval > 0 ? (
                <span
                  data-testid="mobile-right-badge"
                  aria-hidden="true"
                  className="absolute right-1 top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--status-approval)] px-1 text-[10px] font-semibold text-black tabular-nums"
                >
                  {approval}
                </span>
              ) : workspaceMode === "runs" && running + queued > 0 ? (
                <span
                  data-testid="mobile-right-badge"
                  aria-hidden="true"
                  className="absolute right-1 top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--status-running)] px-1 text-[10px] font-semibold text-white tabular-nums"
                >
                  {running + queued}
                </span>
              ) : null}
            </Button>
          ) : null}
        </div>
      </div>

      {!isDesktop ? renderWorkspaceSwitcher(true) : null}
    </header>
  );
});
