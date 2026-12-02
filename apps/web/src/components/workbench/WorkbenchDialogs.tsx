import { memo, Suspense } from "react";
import { useShallow } from "zustand/react/shallow";
import { apiClient } from "@/lib/api-client";
import {
  BrowserNotifyDialogLazy,
  KeysDialogLazy,
  OnboardingDialogLazy
} from "@/lib/lazy-views";
import { useFleetStore } from "@/stores/fleet-store";
import { hasAuthenticatedSession, useWorkbenchStore } from "@/stores/workbench-store";

export const WorkbenchDialogs = memo(function WorkbenchDialogs() {
  const {
    token,
    authStatus,
    authKind,
    authScope,
    onboardingOpen,
    keysDialogOpen,
    browserNotifyOpen,
    setToken,
    setOnboardingOpen,
    setKeysDialogOpen
  } = useWorkbenchStore(
    useShallow((s) => ({
      token: s.token,
      authStatus: s.authStatus,
      authKind: s.authKind,
      authScope: s.authScope,
      onboardingOpen: s.onboardingOpen,
      keysDialogOpen: s.keysDialogOpen,
      browserNotifyOpen: s.browserNotifyOpen,
      setToken: s.setToken,
      setOnboardingOpen: s.setOnboardingOpen,
      setKeysDialogOpen: s.setKeysDialogOpen
    }))
  );

  const hasSession = hasAuthenticatedSession(authStatus);

  return (
    <>
      {onboardingOpen ? (
        <Suspense fallback={null}>
          <OnboardingDialogLazy
            open={onboardingOpen}
            onOpenChange={setOnboardingOpen}
            token={token}
            authenticated={hasSession}
            authKind={authKind}
            authScope={authScope}
            onApplyToken={setToken}
          />
        </Suspense>
      ) : null}

      {keysDialogOpen ? (
        <Suspense fallback={null}>
          <KeysDialogLazy
            open={keysDialogOpen}
            onOpenChange={(open) => {
              setKeysDialogOpen(open);
              if (!open && hasSession && authScope === "admin") {
                void apiClient
                  .fetchNodes(token)
                  .then((res) => useFleetStore.getState().setNodes(res.nodes))
                  .catch(() => undefined);
              }
            }}
            token={token}
            authenticated={hasSession}
            authKind={authKind}
            authScope={authScope}
          />
        </Suspense>
      ) : null}

      {authScope === "admin" && browserNotifyOpen ? (
        <Suspense fallback={null}>
          <BrowserNotifyDialogLazy />
        </Suspense>
      ) : null}
    </>
  );
});
