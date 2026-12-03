import { memo, Suspense, useRef } from "react";
import { DndContext, DragOverlay } from "@dnd-kit/core";
import { AlertCircle, RefreshCw, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { type PendingInboxHandle } from "@/components/workbench/PendingInbox";
import { RunsWorkspace } from "@/components/workbench/RunsWorkspace";
import { WorkbenchDialogs } from "@/components/workbench/WorkbenchDialogs";
import { WorkbenchHeader } from "@/components/workbench/WorkbenchHeader";
import { HubSessionBridge } from "@/hooks/useHubSession";
import { useIsDesktop } from "@/hooks/useIsDesktop";
import {
  boardAwareCollisionDetection,
  useWorkbenchDnd
} from "@/hooks/useWorkbenchDnd";
import { ACCESS_SESSION_EXPIRED_MESSAGE } from "@/lib/api-client";
import { BoardWorkspaceLazy, PendingInboxLazy } from "@/lib/lazy-views";
import { useWorkbenchStore } from "@/stores/workbench-store";

const WorkspaceSuspenseFallback = (
  <div className="h-full w-full bg-background" aria-busy="true" />
);

export const VersionDriftBanner = memo(function VersionDriftBanner() {
  const { versionDriftTarget, dismissedVersionDrift, dismissVersionDrift } = useWorkbenchStore(
    useShallow((s) => ({
      versionDriftTarget: s.versionDriftTarget,
      dismissedVersionDrift: s.dismissedVersionDrift,
      dismissVersionDrift: s.dismissVersionDrift
    }))
  );

  if (!versionDriftTarget || versionDriftTarget === dismissedVersionDrift) {
    return null;
  }

  const versionLabel = versionDriftTarget.startsWith("v")
    ? versionDriftTarget
    : `v${versionDriftTarget}`;

  return (
    <div
      role="status"
      data-testid="version-drift-banner"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--status-running)]/30 bg-[var(--status-running)]/10 px-3 py-1.5 text-xs text-foreground"
    >
      <div className="flex min-w-0 items-center gap-2">
        <RefreshCw
          className="h-3.5 w-3.5 shrink-0 text-[var(--status-running)]"
          strokeWidth={1.75}
          aria-hidden="true"
        />
        <span className="truncate">控制台已发布新版本，刷新页面即可加载最新界面。</span>
        <Badge
          variant="running"
          data-testid="version-drift-badge"
          className="shrink-0 font-mono text-[10px] tabular-nums"
        >
          {versionLabel}
        </Badge>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="refresh-version-drift-btn"
          onClick={() => window.location.reload()}
          className="min-h-11 md:min-h-0 md:h-6 border-[var(--status-running)]/40 bg-background px-2.5 text-xs md:text-[11px] text-foreground hover:bg-accent"
        >
          刷新加载新版本
        </Button>
        <button
          type="button"
          data-testid="dismiss-version-drift-btn"
          onClick={() => dismissVersionDrift(versionDriftTarget)}
          aria-label="暂不更新"
          className="inline-flex min-h-11 min-w-11 md:min-h-0 md:min-w-0 md:h-6 md:w-6 shrink-0 items-center justify-center rounded-[4px] text-muted-foreground transition-colors duration-150 hover:bg-black/10 hover:text-foreground cursor-pointer"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
});

const WorkbenchErrorBanner = memo(function WorkbenchErrorBanner() {
  const { errorBanner, sessionExpired, setErrorBanner, setOnboardingOpen } = useWorkbenchStore(
    useShallow((s) => ({
      errorBanner: s.errorBanner,
      sessionExpired: s.sessionExpired,
      setErrorBanner: s.setErrorBanner,
      setOnboardingOpen: s.setOnboardingOpen
    }))
  );

  if (!errorBanner && !sessionExpired) {
    return null;
  }

  return (
    <div
      role="alert"
      data-testid={sessionExpired ? "access-session-expired-banner" : "error-banner"}
      className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--status-failed)]/40 bg-[var(--status-failed)]/10 px-3 py-1.5 text-xs text-[var(--status-failed)]"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <AlertCircle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
        <span className="truncate">{errorBanner || ACCESS_SESSION_EXPIRED_MESSAGE}</span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {sessionExpired ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="reauth-access-btn"
              onClick={() => window.location.reload()}
              className="h-6 border-[var(--status-failed)]/40 bg-background px-2 text-[11px] text-foreground hover:bg-accent"
            >
              重新认证
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="reauth-token-btn"
              onClick={() => setOnboardingOpen(true)}
              className="h-6 px-2 text-[11px] text-foreground hover:bg-black/10"
            >
              Token 登录
            </Button>
          </>
        ) : (
          <button
            type="button"
            onClick={() => setErrorBanner(null)}
            aria-label="关闭错误提示"
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[4px] hover:bg-black/10 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
});

export function App() {
  const isDesktop = useIsDesktop();
  const { workspaceMode, pendingDrawerOpen, setPendingDrawerOpen } = useWorkbenchStore(
    useShallow((s) => ({
      workspaceMode: s.workspaceMode,
      pendingDrawerOpen: s.pendingDrawerOpen,
      setPendingDrawerOpen: s.setPendingDrawerOpen
    }))
  );
  const pendingInboxRef = useRef<PendingInboxHandle | null>(null);
  const {
    sensors,
    dragLabel,
    isDraggingBoardTopic,
    handleDragStart,
    handleDragCancel,
    handleDragEnd
  } = useWorkbenchDnd();

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={boardAwareCollisionDetection}
      onDragStart={handleDragStart}
      onDragCancel={handleDragCancel}
      onDragEnd={handleDragEnd}
    >
      <HubSessionBridge />

      <div className="relative flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground">
        <WorkbenchHeader isDesktop={isDesktop} />
        <VersionDriftBanner />
        <WorkbenchErrorBanner />

        {/* Single <main> landmark: Runs (default) / Board */}
        <main className="relative min-h-0 flex-1 overflow-hidden">
          {workspaceMode === "board" ? (
            <Suspense fallback={WorkspaceSuspenseFallback}>
              <BoardWorkspaceLazy isDesktop={isDesktop} isDragging={isDraggingBoardTopic} />
            </Suspense>
          ) : (
            <RunsWorkspace isDesktop={isDesktop} />
          )}
        </main>

        <Sheet open={pendingDrawerOpen} onOpenChange={setPendingDrawerOpen}>
          <SheetContent
            side="right"
            title="待决收件箱"
            data-inbox-drawer="true"
            overlayClassName="z-[60] md:z-40 md:top-11"
            className="z-[60] md:z-40 w-full sm:max-w-none md:w-[min(92vw,960px)] md:top-11 pb-0"
            onPointerDownOutside={(event) => {
              const target = event.target;
              if (
                target instanceof Element &&
                target.closest('[data-testid="workspace-tab-inbox"]')
              ) {
                event.preventDefault();
              }
            }}
            onEscapeKeyDown={(event) => {
              if (pendingInboxRef.current?.handleEscape()) {
                event.preventDefault();
              }
            }}
          >
            <Suspense fallback={WorkspaceSuspenseFallback}>
              <PendingInboxLazy isDesktop={isDesktop} handleRef={pendingInboxRef} />
            </Suspense>
          </SheetContent>
        </Sheet>

        <WorkbenchDialogs />
      </div>

      <DragOverlay dropAnimation={null}>
        {dragLabel ? (
          <div className="rounded-[6px] border border-[var(--status-running)] bg-popover px-2.5 py-1 font-mono text-xs text-popover-foreground shadow-lg">
            {dragLabel}
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}

export default App;
