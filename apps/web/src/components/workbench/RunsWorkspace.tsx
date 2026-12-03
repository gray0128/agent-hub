import { Suspense, useEffect, useState } from "react";
import { Group, Panel, Separator, usePanelRef } from "react-resizable-panels";
import { useShallow } from "zustand/react/shallow";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { NativeActivityPaneLazy } from "@/lib/lazy-views";
import { useWorkbenchStore } from "@/stores/workbench-store";
import { ConversationPane } from "./ConversationPane";
import { FleetThreadsPane } from "./FleetThreadsPane";
import { InspectorPane } from "./InspectorPane";

export interface RunsWorkspaceProps {
  isDesktop: boolean;
}

export function RunsWorkspace({ isDesktop }: RunsWorkspaceProps) {
  const {
    authScope,
    leftTab,
    centerMode,
    nativeInspectorPinned,
    mobileLeftOpen,
    mobileRightOpen,
    setMobileLeftOpen,
    setMobileRightOpen
  } = useWorkbenchStore(
    useShallow((s) => ({
      authScope: s.authScope,
      leftTab: s.leftTab,
      centerMode: s.centerMode,
      nativeInspectorPinned: s.nativeInspectorPinned,
      mobileLeftOpen: s.mobileLeftOpen,
      mobileRightOpen: s.mobileRightOpen,
      setMobileLeftOpen: s.setMobileLeftOpen,
      setMobileRightOpen: s.setMobileRightOpen
    }))
  );

  const isNativeCollapsed = leftTab === "native" && !nativeInspectorPinned;
  const inspectorPanelRef = usePanelRef();
  const [inspectorPanelCollapsed, setInspectorPanelCollapsed] = useState(isNativeCollapsed);

  useEffect(() => {
    if (!isDesktop) return;
    const panel = inspectorPanelRef.current;
    if (!panel) return;
    if (isNativeCollapsed) {
      if (!panel.isCollapsed()) {
        panel.collapse();
      }
      setInspectorPanelCollapsed(true);
    } else {
      if (panel.isCollapsed()) {
        panel.expand();
      }
      setInspectorPanelCollapsed(false);
    }
  }, [inspectorPanelRef, isDesktop, isNativeCollapsed]);

  const centerPane =
    authScope === "admin" && centerMode === "native" ? (
      <Suspense fallback={<div className="h-full w-full bg-background" aria-busy="true" />}>
        <NativeActivityPaneLazy />
      </Suspense>
    ) : (
      <ConversationPane />
    );

  return (
    <>
      {isDesktop ? (
        <Group orientation="horizontal" className="h-full w-full">
          <Panel
            id="fleet"
            defaultSize="22%"
            minSize="16%"
            maxSize="34%"
            className="h-full overflow-hidden"
          >
            <FleetThreadsPane />
          </Panel>
          <Separator className="w-px bg-border transition-colors duration-150 hover:bg-[var(--status-running)]" />
          <Panel
            id="stream"
            defaultSize="48%"
            minSize="32%"
            className="h-full overflow-hidden"
          >
            {centerPane}
          </Panel>
          <Separator className="w-px bg-border transition-colors duration-150 hover:bg-[var(--status-running)]" />
          <Panel
            id="inspector"
            panelRef={inspectorPanelRef}
            collapsible
            collapsedSize={0}
            defaultSize="30%"
            minSize="22%"
            maxSize="44%"
            onResize={(panelSize) => setInspectorPanelCollapsed(panelSize.asPercentage === 0)}
            data-inspector-collapsed={String(isNativeCollapsed || inspectorPanelCollapsed)}
            className="h-full overflow-hidden"
          >
            <InspectorPane />
          </Panel>
        </Group>
      ) : (
        centerPane
      )}

      <Sheet open={mobileLeftOpen} onOpenChange={setMobileLeftOpen}>
        <SheetContent side="left" title="节点与会话">
          <FleetThreadsPane inDrawer />
        </SheetContent>
      </Sheet>

      <Sheet open={mobileRightOpen} onOpenChange={setMobileRightOpen}>
        <SheetContent side="right" title="实时检视与节点控制">
          <InspectorPane inDrawer />
        </SheetContent>
      </Sheet>
    </>
  );
}

export default RunsWorkspace;
