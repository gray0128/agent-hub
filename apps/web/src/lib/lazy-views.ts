import { createElement, lazy, type ComponentType, type ReactNode } from "react";

export interface PreloadableLazyComponent<P extends object = Record<string, never>> {
  (props: P): ReactNode;
  preload: () => Promise<ComponentType<P>>;
  isLoaded: () => boolean;
}

/**
 * Wraps React.lazy with an explicit module cache so once a chunk has been
 * preloaded (after initial boot paint or on pointer hover/focus), rendering
 * mounts synchronously without hitting React 19's 300ms Suspense throttle.
 * If the user navigates before preloading finishes, rendering falls back to
 * the underlying React.lazy boundary inside <Suspense> with zero layout shift.
 */
export function createPreloadableLazy<P extends object = Record<string, never>>(
  loader: () => Promise<{ default: ComponentType<P> }>
): PreloadableLazyComponent<P> {
  let resolved: ComponentType<P> | null = null;
  let pending: Promise<{ default: ComponentType<P> }> | null = null;

  const load = (): Promise<{ default: ComponentType<P> }> => {
    if (resolved) {
      return Promise.resolve({ default: resolved });
    }
    if (!pending) {
      pending = loader().then(
        (mod) => {
          resolved = mod.default;
          return mod;
        },
        (err) => {
          pending = null;
          throw err;
        }
      );
    }
    return pending;
  };

  const LazyInner = lazy(load);

  function PreloadableLazy(props: P): ReactNode {
    if (resolved) {
      return createElement(resolved, props);
    }
    return createElement(LazyInner, props);
  }

  PreloadableLazy.preload = () => load().then((mod) => mod.default);
  PreloadableLazy.isLoaded = () => resolved !== null;
  return PreloadableLazy;
}

let onboardingKeysPromise:
  | Promise<typeof import("@/components/workbench/OnboardingKeysDialogs")>
  | null = null;

function loadOnboardingKeysModule() {
  if (!onboardingKeysPromise) {
    onboardingKeysPromise = import("@/components/workbench/OnboardingKeysDialogs").catch((err) => {
      onboardingKeysPromise = null;
      throw err;
    });
  }
  return onboardingKeysPromise;
}

export const PendingInboxLazy = createPreloadableLazy(
  () => import("@/components/workbench/PendingInbox")
);
export const RunsWorkspaceLazy = createPreloadableLazy(
  () => import("@/components/workbench/RunsWorkspace")
);
export const BoardKanbanViewLazy = createPreloadableLazy(async () => ({
  default: (await import("@/components/workbench/BoardKanbanView")).BoardKanbanView
}));
export const NativeActivityPaneLazy = createPreloadableLazy(async () => ({
  default: (await import("@/components/workbench/NativeActivityPane")).NativeActivityPane
}));
export const MobileMoreMenuLazy = createPreloadableLazy(
  () => import("@/components/workbench/MobileMoreMenu")
);
export const OnboardingDialogLazy = createPreloadableLazy(async () => ({
  default: (await loadOnboardingKeysModule()).OnboardingDialog
}));
export const KeysDialogLazy = createPreloadableLazy(async () => ({
  default: (await loadOnboardingKeysModule()).KeysDialog
}));
export const BrowserNotifyDialogLazy = createPreloadableLazy(
  () => import("@/components/workbench/BrowserNotifyDialog")
);
export const ExternalChannelsPanelLazy = createPreloadableLazy(async () => ({
  default: (await import("@/components/workbench/ExternalChannelsPanel")).ExternalChannelsPanel
}));
export const NotifyRoutesPanelLazy = createPreloadableLazy(async () => ({
  default: (await import("@/components/workbench/NotifyRoutesPanel")).NotifyRoutesPanel
}));
export const DiscordAppsPanelLazy = createPreloadableLazy(async () => ({
  default: (await import("@/components/workbench/DiscordAppsPanel")).DiscordAppsPanel
}));

export function preloadSecondaryWorkspaces(): void {
  void PendingInboxLazy.preload().catch(() => {});
  void RunsWorkspaceLazy.preload().catch(() => {});
  void BoardKanbanViewLazy.preload().catch(() => {});
  void MobileMoreMenuLazy.preload().catch(() => {});
  void NativeActivityPaneLazy.preload().catch(() => {});
}

export function preloadManagementDialogs(): void {
  void OnboardingDialogLazy.preload().catch(() => {});
  void KeysDialogLazy.preload().catch(() => {});
  void BrowserNotifyDialogLazy.preload().catch(() => {});
}
