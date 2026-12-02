import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React, { act, memo } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(testDir, "..");
const srcDir = path.join(webDir, "src");

// Minimal browser-like globals required when importing Zustand stores and React in Node
if (typeof globalThis.window === "undefined") {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      innerWidth: 1440,
      location: {
        href: "https://ahub.bobocai.win/",
        origin: "https://ahub.bobocai.win",
        protocol: "https:",
        host: "ahub.bobocai.win",
        pathname: "/",
        search: "",
        hash: ""
      },
      history: {
        replaceState() {}
      },
      requestAnimationFrame: (cb) => setTimeout(cb, 0),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis)
    }
  });
}

if (typeof globalThis.localStorage === "undefined") {
  const mem = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => {
        mem.set(k, String(v));
      },
      removeItem: (k) => {
        mem.delete(k);
      },
      clear: () => {
        mem.clear();
      }
    }
  });
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = path.join(srcDir, specifier.slice(2));
      for (const ext of [".ts", ".tsx", ""]) {
        const candidate = `${target}${ext}`;
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return nextResolve(`file://${candidate}`, context);
        }
      }
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !specifier.endsWith(".ts") &&
      !specifier.endsWith(".tsx") &&
      !specifier.endsWith(".js") &&
      context.parentURL?.startsWith("file://")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      for (const ext of [".ts", ".tsx"]) {
        const candidate = path.resolve(parentDir, `${specifier}${ext}`);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return nextResolve(`${specifier}${ext}`, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file://") && url.endsWith(".tsx")) {
      const filePath = fileURLToPath(url);
      const source = fs.readFileSync(filePath, "utf8");
      const transpiled = ts.transpileModule(source, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true
        }
      });
      return {
        format: "module",
        source: transpiled.outputText,
        shortCircuit: true
      };
    }
    return nextLoad(url, context);
  }
});

// Minimal DOM implementation sufficient for React 19 createRoot + memo reconciliation tests in Node
function createMinimalDom() {
  class MiniNode {
    constructor(nodeType, nodeName) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.parentNode = null;
      this.childNodes = [];
      this.ownerDocument = null;
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      child.ownerDocument = this.ownerDocument ?? this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, before) {
      if (!before) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(before);
      child.parentNode = this;
      child.ownerDocument = this.ownerDocument ?? this;
      if (idx < 0) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(val) {
      this.childNodes = [];
      if (val !== "" && val !== null && val !== undefined) {
        this.appendChild(new MiniText(String(val), this.ownerDocument));
      }
    }
  }

  class MiniText extends MiniNode {
    constructor(data, doc) {
      super(3, "#text");
      this._nodeValue = data;
      this.ownerDocument = doc;
    }
    get nodeValue() {
      return this._nodeValue;
    }
    set nodeValue(v) {
      this._nodeValue = String(v);
    }
    get textContent() {
      return this._nodeValue;
    }
    set textContent(v) {
      this._nodeValue = String(v);
    }
  }

  class MiniComment extends MiniNode {
    constructor(data, doc) {
      super(8, "#comment");
      this.nodeValue = data;
      this.ownerDocument = doc;
    }
    get textContent() {
      return "";
    }
  }

  class MiniElement extends MiniNode {
    constructor(tagName, doc) {
      super(1, tagName.toUpperCase());
      this.tagName = tagName.toUpperCase();
      this.namespaceURI = "http://www.w3.org/1999/xhtml";
      this.ownerDocument = doc;
      this.attributes = new Map();
      this.style = {};
      this.listeners = new Map();
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    removeAttribute(name) {
      this.attributes.delete(name);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    set className(v) {
      this.setAttribute("class", v);
    }
    get className() {
      return this.getAttribute("class") ?? "";
    }
  }

  const doc = new MiniNode(9, "#document");
  doc.ownerDocument = doc;
  doc.documentElement = new MiniElement("html", doc);
  doc.body = new MiniElement("body", doc);
  doc.documentElement.appendChild(doc.body);
  doc.defaultView = globalThis.window;
  doc.activeElement = doc.body;
  doc.createElement = (tag) => new MiniElement(tag, doc);
  doc.createElementNS = (_ns, tag) => new MiniElement(tag, doc);
  doc.createTextNode = (text) => new MiniText(text, doc);
  doc.createComment = (text) => new MiniComment(text, doc);
  doc.addEventListener = () => {};
  doc.removeEventListener = () => {};
  return { doc, MiniElement };
}

const { MarkdownContent, MARKDOWN_REMARK_PLUGINS } = await import(
  "../src/components/workbench/MarkdownContent.tsx"
);
const { MARKDOWN_COMPONENTS } = await import(
  "../src/components/workbench/markdown-components.tsx"
);
const { applyTargetUrlNavigation, isSwNavigateMessage, parseDeepLinkTarget } = await import(
  "../src/hooks/useUrlSync.ts"
);
const { buildEvalStateSnapshot, collectTopicsNeedingOpenQuestionHydration } = await import(
  "../src/hooks/useHubSession.ts"
);
const { createPreloadableLazy } = await import("../src/lib/lazy-views.ts");
const { useBoardStore } = await import("../src/stores/board-store.ts");
const { useFleetStore } = await import("../src/stores/fleet-store.ts");
const { useNativeActivityStore } = await import("../src/stores/native-activity-store.ts");
const { useTaskStore } = await import("../src/stores/task-store.ts");
const { useWorkbenchStore } = await import("../src/stores/workbench-store.ts");

// ---------------------------------------------------------------------------
// 1. Memoized Markdown render isolation & GFM rendering
// ---------------------------------------------------------------------------
test("Wave 4: MarkdownContent is React.memo with stable plugin/component tables and renders GFM tables", () => {
  assert.equal(
    MarkdownContent.$$typeof,
    Symbol.for("react.memo"),
    "MarkdownContent must be wrapped in React.memo"
  );
  assert.ok(Array.isArray(MARKDOWN_REMARK_PLUGINS) && MARKDOWN_REMARK_PLUGINS.length === 1);
  assert.equal(typeof MARKDOWN_COMPONENTS.table, "function");

  const html = renderToStaticMarkup(
    React.createElement(MarkdownContent, {
      content: "## Summary\n\n| Node | Status |\n| --- | --- |\n| macmini | online |\n"
    })
  );
  assert.match(html, /<h2>Summary<\/h2>/);
  assert.match(html, /class="ahub-table-scroll"/);
  assert.match(html, /role="region"/);
  assert.match(html, /<td>macmini<\/td>/);
});

test("Wave 4: Memoized Markdown items and sibling slices do NOT re-render on composer keystrokes or streaming run.event floods", async () => {
  const { doc, MiniElement } = createMinimalDom();
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.window.HTMLIFrameElement;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const prevWindowDoc = globalThis.window.document;
  globalThis.document = doc;
  globalThis.HTMLElement = MiniElement;
  globalThis.window.HTMLIFrameElement = class HTMLIFrameElement {};
  globalThis.window.document = doc;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const { createRoot } = await import("react-dom/client");
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container);

  const renderCounts = {
    composer: 0,
    eventBadge: 0,
    messageList: 0,
    msg1: 0,
    msg2: 0,
    markdown1Renders: 0,
    markdown2Renders: 0
  };

  let setMessagesExternal = null;
  let bumpUnrelatedParentState = null;

  const ComposerSlice = memo(function ComposerSlice() {
    renderCounts.composer += 1;
    const prompt = useWorkbenchStore((s) => s.composer.prompt);
    return React.createElement("div", { "data-role": "composer" }, prompt);
  });

  const EventCountBadge = memo(function EventCountBadge({ runId }) {
    renderCounts.eventBadge += 1;
    const count = useTaskStore((s) => s.eventsByRunId[runId]?.length ?? 0);
    return React.createElement("span", { "data-role": "ev-count" }, String(count));
  });

  const MemoMessageItem = memo(function MemoMessageItem({ id, content }) {
    if (id === "msg_1") renderCounts.msg1 += 1;
    if (id === "msg_2") renderCounts.msg2 += 1;
    return React.createElement(
      "article",
      { "data-msg-id": id },
      React.createElement(MarkdownContent, { content })
    );
  });

  // Also test MarkdownContent directly inside a non-memoized parent to prove
  // MarkdownContent's own React.memo skips re-parsing when its parent re-renders
  const DirectMarkdownSpy = React.memo(function DirectMarkdownSpy({ which, content }) {
    if (which === 1) renderCounts.markdown1Renders += 1;
    if (which === 2) renderCounts.markdown2Renders += 1;
    return React.createElement(MarkdownContent, { content });
  });

  function MessageList() {
    renderCounts.messageList += 1;
    const [tick, setTick] = React.useState(0);
    const [messages, setMessages] = React.useState([
      { id: "msg_1", content: "**Immutable** first message with `code`" },
      { id: "msg_2", content: "Second message before edit" }
    ]);
    setMessagesExternal = setMessages;
    bumpUnrelatedParentState = () => setTick((t) => t + 1);
    return React.createElement(
      "section",
      { "data-tick": String(tick) },
      messages.map((m) =>
        React.createElement(MemoMessageItem, { key: m.id, id: m.id, content: m.content })
      ),
      React.createElement(DirectMarkdownSpy, { which: 1, content: messages[0].content }),
      React.createElement(DirectMarkdownSpy, { which: 2, content: messages[1].content })
    );
  }

  function Harness() {
    return React.createElement(
      "main",
      null,
      React.createElement(MessageList),
      React.createElement(EventCountBadge, { runId: "run_iso_1" }),
      React.createElement(ComposerSlice)
    );
  }

  try {
    useWorkbenchStore.getState().patchComposer({ prompt: "" });
    useTaskStore.setState({ eventsByRunId: {} });

    await act(async () => {
      root.render(React.createElement(Harness));
    });

    assert.deepEqual(renderCounts, {
      composer: 1,
      eventBadge: 1,
      messageList: 1,
      msg1: 1,
      msg2: 1,
      markdown1Renders: 1,
      markdown2Renders: 1
    });

    // 1) Simulate rapid composer typing -> ONLY ComposerSlice re-renders
    for (const draft of ["a", "ab", "abc", "abcd"]) {
      await act(async () => {
        useWorkbenchStore.getState().patchComposer({ prompt: draft });
      });
    }
    assert.equal(renderCounts.composer, 5, "ComposerSlice should re-render for each keystroke");
    assert.equal(renderCounts.messageList, 1, "MessageList must NOT re-render on composer typing");
    assert.equal(renderCounts.msg1, 1, "Unchanged msg_1 Markdown must NOT re-render on typing");
    assert.equal(renderCounts.msg2, 1, "Unchanged msg_2 Markdown must NOT re-render on typing");
    assert.equal(renderCounts.eventBadge, 1, "EventCountBadge must NOT re-render on typing");

    // 2) Simulate high-frequency streaming run.event frames -> ONLY EventCountBadge re-renders
    for (let seq = 1; seq <= 25; seq++) {
      await act(async () => {
        useTaskStore.getState().appendEvents("run_iso_1", [
          { seq, kind: "tool_use", payload: { step: seq }, ts: "2026-12-02T00:00:00.000Z" }
        ]);
      });
    }
    assert.equal(renderCounts.eventBadge, 26, "EventCountBadge should reflect each event append");
    assert.equal(renderCounts.composer, 5, "ComposerSlice must NOT re-render on run.event frames");
    assert.equal(renderCounts.messageList, 1, "MessageList must NOT re-render on run.event frames");
    assert.equal(renderCounts.msg1, 1, "msg_1 Markdown must NOT re-render on run.event frames");
    assert.equal(renderCounts.msg2, 1, "msg_2 Markdown must NOT re-render on run.event frames");

    // 3) Re-render parent MessageList on unrelated local state -> neither memoized Markdown re-renders
    await act(async () => {
      bumpUnrelatedParentState();
    });
    assert.equal(renderCounts.messageList, 2);
    assert.equal(renderCounts.msg1, 1);
    assert.equal(renderCounts.msg2, 1);
    assert.equal(renderCounts.markdown1Renders, 1);
    assert.equal(renderCounts.markdown2Renders, 1);

    // 4) Update ONLY msg_2 content -> msg_2 re-renders while unchanged msg_1 stays memo-bailed!
    await act(async () => {
      setMessagesExternal((prev) =>
        prev.map((m) => (m.id === "msg_2" ? { ...m, content: "Second message **updated**" } : m))
      );
    });
    assert.equal(renderCounts.messageList, 3, "MessageList re-renders when messages array changes");
    assert.equal(renderCounts.msg2, 2, "Changed msg_2 must re-render with updated Markdown");
    assert.equal(renderCounts.markdown2Renders, 2);
    assert.equal(
      renderCounts.msg1,
      1,
      "Unchanged sibling msg_1 must be bailed out by React.memo and NOT re-parse Markdown"
    );
    assert.equal(renderCounts.markdown1Renders, 1);
    assert.match(container.textContent, /Immutable first message/);
    assert.match(container.textContent, /Second message updated/);
  } finally {
    await act(async () => {
      root.unmount();
    });
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.window.HTMLIFrameElement = prevHTMLIFrameElement;
    globalThis.window.document = prevWindowDoc;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});

// ---------------------------------------------------------------------------
// 2. useUrlSync pure deep-link parser & store navigation behavior
// ---------------------------------------------------------------------------
test("Wave 4: parseDeepLinkTarget and isSwNavigateMessage parse all supported deep links", () => {
  assert.deepEqual(
    parseDeepLinkTarget("/?workspace=inbox&source=board&id=msg_01Q"),
    { kind: "inbox", source: "board", id: "msg_01Q" }
  );
  assert.deepEqual(parseDeepLinkTarget("/?view=inbox"), {
    kind: "inbox",
    source: null,
    id: null
  });
  assert.deepEqual(
    parseDeepLinkTarget("/?workspace=board&channel=proj/demo&topic=top_1&view=kanban"),
    { kind: "board", channel: "proj/demo", topic: "top_1", viewMode: "kanban" }
  );
  assert.deepEqual(parseDeepLinkTarget("/?topic=top_2"), {
    kind: "board",
    channel: null,
    topic: "top_2",
    viewMode: null
  });
  assert.deepEqual(parseDeepLinkTarget("/?workspace=runs"), { kind: "runs" });
  assert.deepEqual(parseDeepLinkTarget("/?view=runs"), { kind: "runs" });
  assert.deepEqual(parseDeepLinkTarget("/?pane=native&session=sess_1&event=evt_1"), {
    kind: "native",
    session: "sess_1",
    eventId: "evt_1"
  });
  assert.deepEqual(parseDeepLinkTarget("/?run=run_1&thread=thr_1"), {
    kind: "run",
    runId: "run_1",
    threadId: "thr_1"
  });
  assert.deepEqual(parseDeepLinkTarget("/?thread=thr_2"), {
    kind: "run",
    runId: null,
    threadId: "thr_2"
  });
  assert.equal(parseDeepLinkTarget("/"), null);

  assert.equal(isSwNavigateMessage({ type: "ahub:navigate", target_url: "/?run=r1" }), true);
  assert.equal(isSwNavigateMessage({ type: "other", target_url: "/?run=r1" }), false);
  assert.equal(isSwNavigateMessage({ type: "ahub:navigate", target_url: 123 }), false);
  assert.equal(isSwNavigateMessage(null), false);
});

test("Wave 4: applyTargetUrlNavigation updates stores and respects admin guard for native pane", () => {
  useBoardStore.getState().reset();
  useWorkbenchStore.setState({
    workspaceMode: "runs",
    leftTab: "threads",
    centerMode: "controlled",
    authStatus: "authenticated",
    authScope: "client",
    selectedInboxItemKey: null
  });

  // Client scope must NOT switch to native pane via deep link
  applyTargetUrlNavigation("/?pane=native&session=s1&event=ev1");
  assert.equal(useWorkbenchStore.getState().leftTab, "threads");
  assert.equal(useWorkbenchStore.getState().centerMode, "controlled");

  // Board deep link with channel + topic + view mode
  applyTargetUrlNavigation("/?workspace=board&channel=ops/fleet&topic=top_42&view=list");
  assert.equal(useWorkbenchStore.getState().workspaceMode, "board");
  assert.equal(useBoardStore.getState().selectedChannel, "ops/fleet");
  assert.equal(useBoardStore.getState().selectedTopicId, "top_42");
  assert.equal(useBoardStore.getState().viewMode, "list");

  // Admin scope CAN deep-link into native pane
  useWorkbenchStore.setState({ authScope: "admin" });
  useNativeActivityStore.setState({
    events: [
      {
        id: "ev_99",
        node_id: "macmini",
        agent: "claude",
        native_session_id: "sess_99",
        workdir: "/repo",
        event_kind: "interaction_needed",
        title: "Need input",
        summary: "Confirm?",
        source: "hook",
        ack_at: null,
        notify_status: "sent",
        notify_error: "",
        created_at: "2026-12-02T00:00:00.000Z"
      }
    ]
  });
  applyTargetUrlNavigation("/?pane=native&event=ev_99");
  assert.equal(useWorkbenchStore.getState().workspaceMode, "runs");
  assert.equal(useWorkbenchStore.getState().leftTab, "native");
  assert.equal(useWorkbenchStore.getState().centerMode, "native");
  assert.equal(useNativeActivityStore.getState().selectedEventId, "ev_99");
  assert.equal(useNativeActivityStore.getState().selectedSessionKey, "macmini:claude:sess_99");
});

// ---------------------------------------------------------------------------
// 3. useHubSession pure helpers & architecture verification
// ---------------------------------------------------------------------------
test("Wave 4: collectTopicsNeedingOpenQuestionHydration and buildEvalStateSnapshot behave deterministically", () => {
  const mkTopic = (id, openCount, lastMsgId) => ({
    id,
    channel: "proj/demo",
    title: `Topic ${id}`,
    external_ref: "",
    status: openCount > 0 ? "blocked" : "todo",
    previous_status: "",
    pinned: false,
    sort_order: 100,
    last_message_id: lastMsgId,
    last_event_cursor: 1,
    open_question_count: openCount,
    message_count: 1,
    created_at: "2026-12-02T00:00:00.000Z",
    updated_at: "2026-12-02T00:00:00.000Z"
  });
  const mkQuestion = (id, topicId, state = "open") => ({
    id,
    topic_id: topicId,
    channel: "proj/demo",
    seq: 1,
    kind: "question",
    actor_scope: "client",
    actor_profile: "bot",
    source_node: "macmini",
    text_md: "Proceed?",
    data: {},
    question_options: ["Yes"],
    question_state: state,
    question_expires_at: null,
    reply_to_message_id: null,
    created_at: "2026-12-02T00:00:00.000Z"
  });

  const tNeedsFetch = mkTopic("t1", 1, "m1");
  const tAlreadySynced = mkTopic("t2", 1, "m2");
  const tInFlight = mkTopic("t3", 1, "m3");
  const tNoOpen = mkTopic("t4", 0, "m4");
  const tStaleCache = mkTopic("t5", 1, "m5_new");
  const tAlreadyHydratedKey = mkTopic("t6", 1, "m6");

  const needed = collectTopicsNeedingOpenQuestionHydration(
    [tNeedsFetch, tAlreadySynced, tInFlight, tNoOpen, tStaleCache, tAlreadyHydratedKey],
    {
      t2: [mkQuestion("m2", "t2", "open")],
      t5: [mkQuestion("m5_old", "t5", "open")]
    },
    new Set(["t3"]),
    new Map([["t6", "t6:m6:1"]])
  );

  assert.deepEqual(
    needed.map((t) => t.id),
    ["t1", "t5"],
    "only uncached or stale open-question topics not in-flight/already-hydrated should be queued"
  );

  useFleetStore.setState({ nodes: [], selectedNodeId: null });
  const snap = buildEvalStateSnapshot();
  assert.equal(typeof snap.workspaceMode, "string");
  assert.ok(Array.isArray(snap.nodes));
  assert.ok(Array.isArray(snap.runs));
  assert.ok(Array.isArray(snap.boardTopics));
  assert.ok(Array.isArray(snap.nativeEvents));
});

test("Wave 4: App.tsx is slim (< 300 lines), uses React.lazy code splitting, and retired deps are removed", () => {
  const appSrc = fs.readFileSync(path.join(srcDir, "App.tsx"), "utf8");
  const lazyViewsSrc = fs.readFileSync(path.join(srcDir, "lib/lazy-views.ts"), "utf8");
  const appLines = appSrc.split("\n").length;
  assert.ok(appLines < 300, `App.tsx should be a slim layout shell (< 300 lines), got ${appLines}`);
  assert.match(appSrc, /PendingInboxLazy/);
  assert.match(appSrc, /RunsWorkspaceLazy/);
  assert.match(appSrc, /<Suspense\b/);
  assert.match(lazyViewsSrc, /import\("@\/components\/workbench\/PendingInbox"\)/);
  assert.match(lazyViewsSrc, /import\("@\/components\/workbench\/RunsWorkspace"\)/);
  assert.match(lazyViewsSrc, /import\("@\/components\/workbench\/BoardKanbanView"\)/);
  assert.match(lazyViewsSrc, /import\("@\/components\/workbench\/OnboardingKeysDialogs"\)/);
  assert.match(lazyViewsSrc, /import\("@\/components\/workbench\/BrowserNotifyDialog"\)/);

  const pkg = JSON.parse(fs.readFileSync(path.join(webDir, "package.json"), "utf8"));
  const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  for (const retired of [
    "@radix-ui/react-scroll-area",
    "@radix-ui/react-separator",
    "@dnd-kit/modifiers",
    "motion"
  ]) {
    assert.equal(retired in allDeps, false, `Retired dependency must not remain in package.json: ${retired}`);
  }
});

test("Wave 4: createPreloadableLazy mounts synchronously after preload and retries after transient error", async () => {
  const { doc, MiniElement } = createMinimalDom();
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.window.HTMLIFrameElement;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const prevWindowDoc = globalThis.window.document;
  globalThis.document = doc;
  globalThis.HTMLElement = MiniElement;
  globalThis.window.HTMLIFrameElement = class HTMLIFrameElement {};
  globalThis.window.document = doc;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const { createRoot } = await import("react-dom/client");
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container);

  function SampleView({ label }) {
    return React.createElement("p", { "data-testid": "sample-lazy" }, label);
  }

  let attempts = 0;
  const LazyRetryable = createPreloadableLazy(async () => {
    attempts += 1;
    if (attempts === 1) {
      throw new Error("transient chunk fetch error");
    }
    return { default: SampleView };
  });

  try {
    assert.equal(LazyRetryable.isLoaded(), false);
    await assert.rejects(() => LazyRetryable.preload(), /transient chunk fetch error/);
    assert.equal(LazyRetryable.isLoaded(), false, "failed preload must not poison cache");

    const loaded = await LazyRetryable.preload();
    assert.equal(loaded, SampleView);
    assert.equal(LazyRetryable.isLoaded(), true);
    assert.equal(attempts, 2);

    // Second preload reuses cached module without invoking loader again
    await LazyRetryable.preload();
    assert.equal(attempts, 2);

    // Once preloaded, rendering inside <Suspense> commits synchronously without ever rendering fallback
    let fallbackRendered = 0;
    function FallbackProbe() {
      fallbackRendered += 1;
      return React.createElement("span", null, "loading");
    }

    await act(async () => {
      root.render(
        React.createElement(
          React.Suspense,
          { fallback: React.createElement(FallbackProbe) },
          React.createElement(LazyRetryable, { label: "instant-mount" })
        )
      );
    });

    assert.equal(fallbackRendered, 0, "preloaded component must bypass Suspense fallback");
    assert.equal(container.textContent, "instant-mount");
  } finally {
    await act(async () => {
      root.unmount();
    });
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.window.HTMLIFrameElement = prevHTMLIFrameElement;
    globalThis.window.document = prevWindowDoc;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});
