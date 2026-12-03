import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { renderClientHtml, srcDir } from "./helpers/web-test-env.mjs";

const { useWorkbenchStore } = await import("../src/stores/workbench-store.ts");
const { useBoardStore } = await import("../src/stores/board-store.ts");
const { useTaskStore } = await import("../src/stores/task-store.ts");
const { useFleetStore } = await import("../src/stores/fleet-store.ts");
const { useNativeActivityStore } = await import("../src/stores/native-activity-store.ts");
const {
  buildEvalStateSnapshot,
  shouldFetchSelectedRunEvents,
  shouldHydrateBoardState
} = await import("../src/hooks/useHubSession.ts");
const { ensureBoardHydrated } = await import("../src/lib/workbench-actions.ts");
const { shouldIgnoreGlobalShortcut } = await import("../src/lib/keyboard.ts");
const lazyViews = await import("../src/lib/lazy-views.ts");
const { WorkbenchHeader } = await import("../src/components/workbench/WorkbenchHeader.tsx");
const { FleetThreadsPane } = await import("../src/components/workbench/FleetThreadsPane.tsx");
const { InspectorPane } = await import("../src/components/workbench/InspectorPane.tsx");
const { BoardTopicInspector } = await import("../src/components/workbench/BoardTopicInspector.tsx");

function makeRun(overrides = {}) {
  return {
    id: "run_root_1",
    thread_id: "thr_1",
    root_run_id: "run_root_1",
    parent_run_id: null,
    depth: 0,
    node_id: "macmini",
    workdir: "~/workspace/demo",
    agent: "codex",
    model: "gpt-5",
    effort: "medium",
    sandbox: true,
    status: "done",
    blocked_reason: null,
    scheduled_at: null,
    plan_id: null,
    plan_key: null,
    depends_on_run_ids: [],
    retry_of_run_id: null,
    board_topic_id: null,
    actor_profile: null,
    notify_target: "none",
    prompt: "Check status",
    summary: "All good",
    error_message: null,
    priority_order: 100,
    lease_expires_at: null,
    created_at: "2026-12-03T06:00:00.000Z",
    updated_at: "2026-12-03T06:01:00.000Z",
    ...overrides
  };
}

test("Wave A1: Store defaults land on runs with drawer closed and board unhydrated", () => {
  const wbInitial = useWorkbenchStore.getState();
  assert.equal(wbInitial.workspaceMode, "runs");
  assert.equal(wbInitial.pendingDrawerOpen, false);
  assert.equal(wbInitial.nativeInspectorPinned, false);

  const boardInitial = useBoardStore.getState();
  assert.equal(boardInitial.boardHydrated, false);

  // Switching leftTab back to threads resets nativeInspectorPinned
  useWorkbenchStore.getState().setLeftTab("native");
  useWorkbenchStore.getState().setNativeInspectorPinned(true);
  assert.equal(useWorkbenchStore.getState().nativeInspectorPinned, true);
  useWorkbenchStore.getState().setLeftTab("threads");
  assert.equal(useWorkbenchStore.getState().nativeInspectorPinned, false);

  // EvalStateSnapshot exposes pendingDrawerOpen alongside workspaceMode
  useWorkbenchStore.getState().setPendingDrawerOpen(true);
  const snap = buildEvalStateSnapshot();
  assert.equal(snap.workspaceMode, "runs");
  assert.equal(snap.pendingDrawerOpen, true);
  useWorkbenchStore.getState().setPendingDrawerOpen(false);
});

test("Wave A1: Lazy-views inversion exports BoardWorkspaceLazy and preloads only NativeActivityPane & PendingInbox", () => {
  assert.equal("RunsWorkspaceLazy" in lazyViews, false);
  assert.equal(typeof lazyViews.BoardWorkspaceLazy?.preload, "function");
  assert.equal(typeof lazyViews.PendingInboxLazy?.preload, "function");
  assert.equal(typeof lazyViews.NativeActivityPaneLazy?.preload, "function");

  const lazySrc = fs.readFileSync(path.join(srcDir, "lib/lazy-views.ts"), "utf8");
  const preloadFnMatch = /export function preloadSecondaryWorkspaces\(\): void \{([\s\S]*?)\n\}/.exec(
    lazySrc
  );
  assert.ok(preloadFnMatch, "preloadSecondaryWorkspaces must exist");
  const preloadBody = preloadFnMatch[1];
  assert.match(preloadBody, /NativeActivityPaneLazy\.preload/);
  assert.match(preloadBody, /PendingInboxLazy\.preload/);
  assert.doesNotMatch(preloadBody, /BoardWorkspaceLazy/);
  assert.doesNotMatch(preloadBody, /BoardKanbanViewLazy/);
});

test("Wave A1: On-demand hydration gating & ensureBoardHydrated idempotency", async () => {
  assert.equal(
    shouldHydrateBoardState({
      boardHydrated: false,
      workspaceMode: "runs",
      pendingDrawerOpen: false
    }),
    false
  );
  assert.equal(
    shouldHydrateBoardState({
      boardHydrated: true,
      workspaceMode: "runs",
      pendingDrawerOpen: false
    }),
    true
  );
  assert.equal(
    shouldHydrateBoardState({
      boardHydrated: false,
      workspaceMode: "board",
      pendingDrawerOpen: false
    }),
    true
  );
  assert.equal(
    shouldHydrateBoardState({
      boardHydrated: false,
      workspaceMode: "runs",
      pendingDrawerOpen: true
    }),
    true
  );

  // fetchRunEvents gating
  assert.equal(
    shouldFetchSelectedRunEvents({
      hasSession: true,
      workspaceMode: "runs",
      authScope: "admin",
      centerMode: "controlled",
      selectedRunId: "run_1"
    }),
    true
  );
  assert.equal(
    shouldFetchSelectedRunEvents({
      hasSession: true,
      workspaceMode: "board",
      authScope: "admin",
      centerMode: "controlled",
      selectedRunId: "run_1"
    }),
    false
  );
  assert.equal(
    shouldFetchSelectedRunEvents({
      hasSession: true,
      workspaceMode: "runs",
      authScope: "admin",
      centerMode: "native",
      selectedRunId: "run_1"
    }),
    false
  );
  assert.equal(
    shouldFetchSelectedRunEvents({
      hasSession: true,
      workspaceMode: "runs",
      authScope: "client",
      centerMode: "native",
      selectedRunId: "run_1"
    }),
    true
  );

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  try {
    globalThis.fetch = async (url) => {
      fetchCalls += 1;
      const target = String(url);
      if (target.includes("/api/v1/board/channels")) {
        return new Response(JSON.stringify({ ok: true, channels: [] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      if (target.includes("/api/v1/board/topics")) {
        return new Response(JSON.stringify({ ok: true, topics: [] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      throw new Error(`Unexpected fetch URL: ${target}`);
    };

    useBoardStore.getState().reset();
    useWorkbenchStore.getState().setAuthState("authenticated", "key", "admin", undefined);
    useWorkbenchStore.setState({ token: "test-token" });

    await ensureBoardHydrated();
    assert.equal(fetchCalls, 2);
    assert.equal(useBoardStore.getState().boardHydrated, true);

    // Second call is a no-op
    await ensureBoardHydrated();
    assert.equal(fetchCalls, 2);

    // Client with empty allowed_board_prefixes marks permission denied with 0 HTTP calls
    useBoardStore.getState().reset();
    useWorkbenchStore.getState().setAuthState("authenticated", "key", "client", []);
    await ensureBoardHydrated();
    assert.equal(fetchCalls, 2);
    assert.equal(useBoardStore.getState().boardPermissionDenied, true);
  } finally {
    globalThis.fetch = originalFetch;
    useBoardStore.getState().reset();
  }
});

test("Wave A1: WorkbenchHeader orders 执行台 before 协同板, keeps inbox badge, and updates 原生活动 pill", async () => {
  useBoardStore.getState().reset();
  useNativeActivityStore.getState().reset();
  useTaskStore.setState({ runs: [] });
  useFleetStore.setState({ nodes: [] });
  useWorkbenchStore.setState({
    workspaceMode: "runs",
    pendingDrawerOpen: false,
    authStatus: "authenticated",
    authScope: "admin"
  });

  const zeroHtml = await renderClientHtml(
    React.createElement(WorkbenchHeader, { isDesktop: true })
  );
  const runsIdx = zeroHtml.indexOf('data-testid="workspace-tab-runs"');
  const boardIdx = zeroHtml.indexOf('data-testid="workspace-tab-board"');
  const inboxIdx = zeroHtml.indexOf('data-testid="workspace-tab-inbox"');
  assert.ok(runsIdx > 0 && boardIdx > runsIdx && inboxIdx > boardIdx);
  assert.match(zeroHtml, /data-testid="inbox-open-badge"[^>]*>0<\/span>/);
  assert.match(zeroHtml, /data-testid="open-interactions-pill"[^>]*><span>原生活动<\/span><\/button>/);

  useBoardStore.getState().setOpenBoardQuestionCount(2);
  useNativeActivityStore.setState({ openInteractionCount: 3 });
  const activeHtml = await renderClientHtml(
    React.createElement(WorkbenchHeader, { isDesktop: true })
  );
  assert.match(activeHtml, /data-testid="inbox-open-badge"[^>]*>5<\/span>/);
  assert.match(activeHtml, /data-testid="open-interactions-pill"[\s\S]*?<span>原生活动<\/span>[\s\S]*?>3<\/span>/);
});

test("Wave A1: FleetThreadsPane node workspace lists default collapsed with 全部展开", async () => {
  useFleetStore.setState({
    nodes: [
      {
        id: "macmini",
        display_name: "MacMini",
        status: "online",
        os: "darwin",
        arch: "arm64",
        version: "0.4.0",
        active_runs_count: 0,
        max_concurrency: 2,
        last_seen_at: "2026-12-03T06:00:00.000Z",
        workspaces: [{ key: "demo", path: "~/workspace/demo" }],
        capabilities: {}
      }
    ],
    selectedNodeId: "macmini"
  });
  useWorkbenchStore.setState({ leftTab: "nodes" });

  const html = await renderClientHtml(React.createElement(FleetThreadsPane));
  assert.match(html, /data-testid="toggle-all-node-ws"[^>]*>全部展开/);
  assert.match(html, /data-testid="toggle-ws-macmini"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(html, /data-testid="node-workspaces-macmini"/);
});

test("Wave A1: InspectorPane lineage replaces single-node box for standalone root while preserving 5 tabs and topology", async () => {
  const standaloneRun = makeRun({
    id: "run_solo_1",
    root_run_id: "run_solo_1",
    scheduled_at: "2026-12-03T07:00:00.000Z",
    board_topic_id: "top_1",
    status: "waiting",
    blocked_reason: "SCHEDULED"
  });

  useTaskStore.setState({
    runs: [standaloneRun],
    threads: [],
    selectedThreadId: null,
    selectedRunId: "run_solo_1",
    eventsByRunId: {}
  });
  useWorkbenchStore.setState({
    authScope: "admin",
    authStatus: "authenticated",
    activeTab: "lineage",
    centerMode: "controlled"
  });

  const soloHtml = await renderClientHtml(React.createElement(InspectorPane));
  // 5-tab DOM order preserved (search within tablist triggers, avoiding aside aria-label)
  const t1 = soloHtml.indexOf("过程事件</button>");
  const t2 = soloHtml.indexOf("<span>待跑队列</span>");
  const t3 = soloHtml.indexOf("委派拓扑</button>");
  const t4 = soloHtml.indexOf("节点控制</button>");
  const t5 = soloHtml.indexOf("投递明细</button>");
  assert.ok(t1 > 0 && t2 > t1 && t3 > t2 && t4 > t3 && t5 > t4);

  assert.match(soloHtml, /当前为单节点根任务，无跨机委派或前置依赖关系。/);
  assert.doesNotMatch(soloHtml, /委派树 \(1\)/);
  assert.match(soloHtml, /定时唤醒/);
  assert.match(soloHtml, /lineage-blocked-reason/);
  assert.match(soloHtml, /lineage-open-board-run_solo_1/);
  assert.match(soloHtml, /lineage-cancel-run-run_solo_1/);

  // Non-standalone root (has child run) still renders 委派树
  const childRun = makeRun({
    id: "run_child_2",
    root_run_id: "run_solo_1",
    parent_run_id: "run_solo_1",
    depth: 1
  });
  useTaskStore.setState({ runs: [standaloneRun, childRun] });
  const treeHtml = await renderClientHtml(React.createElement(InspectorPane));
  assert.match(treeHtml, /委派树 \(2\)/);
  assert.doesNotMatch(treeHtml, /当前为单节点根任务/);
});

test("Wave A1: BoardTopicInspector omits handoff MarkdownContent in desktop timeline mode only", () => {
  const handoff = {
    id: "msg_h1",
    topic_id: "top_1",
    channel: "proj/demo",
    seq: 2,
    kind: "handoff",
    actor_scope: "client",
    actor_profile: "worker",
    source_node: "macmini",
    text_md: "UNIQUE_HANDOFF_BODY_TEXT",
    data: {
      repo: "agent-hub",
      branch: "feat/a1",
      commit_sha: "abcdef1234567890",
      next_action: "Run evals",
      files: ["apps/web/src/App.tsx"]
    },
    question_options: [],
    question_state: null,
    question_expires_at: null,
    reply_to_message_id: null,
    created_at: "2026-12-03T06:00:00.000Z"
  };
  const topic = {
    id: "top_1",
    channel: "proj/demo",
    title: "Topic 1",
    external_ref: "pr-1",
    status: "in_progress",
    previous_status: "",
    pinned: false,
    sort_order: 100,
    last_message_id: "msg_h1",
    last_event_cursor: 2,
    open_question_count: 0,
    message_count: 2,
    latest_handoff: handoff,
    created_at: "2026-12-03T06:00:00.000Z",
    updated_at: "2026-12-03T06:00:00.000Z"
  };

  const baseProps = {
    topic,
    messages: [handoff],
    updatingTopic: false,
    linkedRuns: [],
    linkedRunsLoading: false,
    nodes: [],
    dispatchingRun: false,
    onUpdateStatus: () => {},
    onTogglePin: () => {},
    onOpenRunInWorkbench: () => {},
    onQuickDispatchRun: async () => null
  };

  const desktopTimelineHtml = renderToStaticMarkup(
    React.createElement(BoardTopicInspector, {
      ...baseProps,
      viewMode: "timeline",
      isDesktop: true
    })
  );
  assert.doesNotMatch(desktopTimelineHtml, /UNIQUE_HANDOFF_BODY_TEXT/);
  assert.match(desktopTimelineHtml, /agent-hub/);
  assert.match(desktopTimelineHtml, /feat\/a1/);
  assert.match(desktopTimelineHtml, /Run evals/);
  assert.match(desktopTimelineHtml, /ahub board read proj\/demo --ref pr-1 --json/);

  const desktopListHtml = renderToStaticMarkup(
    React.createElement(BoardTopicInspector, {
      ...baseProps,
      viewMode: "list",
      isDesktop: true
    })
  );
  assert.match(desktopListHtml, /UNIQUE_HANDOFF_BODY_TEXT/);

  const mobileTimelineHtml = renderToStaticMarkup(
    React.createElement(BoardTopicInspector, {
      ...baseProps,
      viewMode: "timeline",
      isDesktop: false
    })
  );
  assert.match(mobileTimelineHtml, /UNIQUE_HANDOFF_BODY_TEXT/);
});

test("Wave A1: keyboard.ts exempts [data-inbox-drawer='true'] while still blocking real modals & inputs", () => {
  const prevDoc = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevElement = globalThis.Element;

  class MockHTMLElement {
    constructor(tagName, attrs = {}) {
      this.tagName = tagName;
      this.attrs = attrs;
      this.isContentEditable = false;
      this.parentElement = null;
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
  }

  function matchesSimpleSelector(el, selector) {
    const parts = selector.split(",").map((s) => s.trim());
    return parts.some((part) => {
      if (part === '[role="dialog"]:not([data-inbox-drawer="true"])') {
        return el.attrs.role === "dialog" && el.attrs["data-inbox-drawer"] !== "true";
      }
      if (part === '[role="dialog"]') return el.attrs.role === "dialog";
      if (part === '[role="alertdialog"]') return el.attrs.role === "alertdialog";
      if (part === '[role="menu"]') return el.attrs.role === "menu";
      if (part === '[role="listbox"]') return el.attrs.role === "listbox";
      if (part === '[data-radix-popper-content-wrapper]') {
        return "data-radix-popper-content-wrapper" in el.attrs;
      }
      if (part === "input") return el.tagName === "INPUT";
      if (part === "textarea") return el.tagName === "TEXTAREA";
      if (part === "select") return el.tagName === "SELECT";
      return false;
    });
  }

  let queryDialogPresent = false;
  globalThis.HTMLElement = MockHTMLElement;
  globalThis.Element = MockHTMLElement;
  globalThis.document = {
    activeElement: null,
    querySelector: (selector) => (queryDialogPresent && selector.includes(':not([data-inbox-drawer="true"])') ? new MockHTMLElement("DIV", { role: "dialog" }) : null)
  };

  try {
    const drawer = new MockHTMLElement("DIV", {
      role: "dialog",
      "data-inbox-drawer": "true"
    });
    const itemBtn = new MockHTMLElement("BUTTON", { "data-testid": "inbox-item-board:m1" });
    itemBtn.parentElement = drawer;

    const evtInDrawer = {
      defaultPrevented: false,
      isComposing: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: itemBtn
    };
    assert.equal(shouldIgnoreGlobalShortcut(evtInDrawer), false);

    // Input inside drawer must still block global shortcuts
    const inputInDrawer = new MockHTMLElement("INPUT");
    inputInDrawer.parentElement = drawer;
    assert.equal(
      shouldIgnoreGlobalShortcut({ ...evtInDrawer, target: inputInDrawer }),
      true
    );

    // Real modal dialog on top of drawer must block global shortcuts
    queryDialogPresent = true;
    assert.equal(shouldIgnoreGlobalShortcut(evtInDrawer), true);
  } finally {
    globalThis.document = prevDoc;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.Element = prevElement;
  }
});
