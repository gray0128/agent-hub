import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { renderClientHtml, srcDir } from "./helpers/web-test-env.mjs";

const { MarkdownContent } = await import(
  "../src/components/workbench/MarkdownContent.tsx"
);
const { classifyMarkdownHref, MARKDOWN_COMPONENTS } = await import(
  "../src/components/workbench/markdown-components.tsx"
);
const { NativeActivityPane } = await import(
  "../src/components/workbench/NativeActivityPane.tsx"
);
const { InspectorPane } = await import(
  "../src/components/workbench/InspectorPane.tsx"
);
const { fetchVersionManifest, setApiAuthErrorHandler } = await import(
  "../src/lib/api-client.ts"
);
const {
  VERSION_CHECK_THROTTLE_MS,
  createVersionDriftChecker,
  normalizeReleaseVersion,
  shouldPromptVersionDrift
} = await import("../src/hooks/useHubSession.ts");
const { useNativeActivityStore } = await import(
  "../src/stores/native-activity-store.ts"
);
const { useWorkbenchStore } = await import(
  "../src/stores/workbench-store.ts"
);
const { VersionDriftBanner } = await import("../src/App.tsx");
const { resolveWebVersion } = await import("../vite.config.ts");

test("Wave A0: classifyMarkdownHref & MarkdownContent downgrade file://, empty, javascript:, and relative links", () => {
  assert.equal(classifyMarkdownHref(undefined), "downgrade");
  assert.equal(classifyMarkdownHref(""), "downgrade");
  assert.equal(classifyMarkdownHref("   "), "downgrade");
  assert.equal(classifyMarkdownHref("file:///Users/demo/notes.md"), "downgrade");
  assert.equal(classifyMarkdownHref("FILE:///tmp/report.txt"), "downgrade");
  assert.equal(classifyMarkdownHref("javascript:alert(1)"), "downgrade");
  assert.equal(classifyMarkdownHref("irc://irc.libera.chat/ahub"), "downgrade");
  assert.equal(classifyMarkdownHref("docs/readme.md"), "downgrade");

  assert.equal(classifyMarkdownHref("https://example.com/a"), "external");
  assert.equal(classifyMarkdownHref("HTTP://example.com/b"), "external");

  assert.equal(classifyMarkdownHref("mailto:ops@example.com"), "safe-local");
  assert.equal(classifyMarkdownHref("MAILTO:ops@example.com"), "safe-local");
  assert.equal(classifyMarkdownHref("#section-1"), "safe-local");
  assert.equal(classifyMarkdownHref("/?run=run_123"), "safe-local");

  const md = [
    "[local file](file:///Users/demo/notes.md)",
    "[upper file](FILE:///tmp/test.log)",
    "[empty]()",
    "[xss](javascript:alert(1))",
    "[external](https://example.com/docs)",
    "[anchor](#section)",
    "[deep](/?workspace=inbox)"
  ].join(" | ");

  const html = renderToStaticMarkup(React.createElement(MarkdownContent, { content: md }));
  assert.match(html, /<code[^>]*>local file<\/code>/);
  assert.match(html, /<code[^>]*>upper file<\/code>/);
  assert.match(html, /<code[^>]*>empty<\/code>/);
  assert.match(html, /<code[^>]*>xss<\/code>/);
  assert.doesNotMatch(html, /href="file:/i);
  assert.doesNotMatch(html, /href=""/);
  assert.doesNotMatch(html, /href="javascript:/i);

  assert.match(
    html,
    /<a href="https:\/\/example\.com\/docs" target="_blank" rel="noopener noreferrer">external<\/a>/
  );
  assert.match(html, /<a href="#section">anchor<\/a>/);
  assert.match(html, /<a href="\/\?workspace=inbox">deep<\/a>/);

  // Direct component call with file:// and relative href never emits <a>
  const AnchorComp = MARKDOWN_COMPONENTS.a;
  assert.equal(typeof AnchorComp, "function");
  const directFileHtml = renderToStaticMarkup(
    React.createElement(AnchorComp, { href: "FILE:///etc/passwd" }, "passwd")
  );
  assert.match(directFileHtml, /^<code\b[^>]*>passwd<\/code>$/);
  const directRelHtml = renderToStaticMarkup(
    React.createElement(AnchorComp, { href: "relative/path.ts" }, "path.ts")
  );
  assert.match(directRelHtml, /^<code\b[^>]*>path\.ts<\/code>$/);
});

function makeNativeEvent(overrides) {
  return {
    id: "nev_1",
    node_id: "macmini",
    agent: "codex",
    source: "hook",
    event_kind: "turn_summary",
    attention_state: "none",
    notify_status: "sent",
    notify_error: null,
    native_session_id: "sess_1",
    workdir: "~/workspace/demo",
    title: "测试回合",
    summary: "已完成验证",
    created_at: "2026-12-03T06:00:00.000Z",
    updated_at: "2026-12-03T06:00:00.000Z",
    ack_at: null,
    deliveries_summary: { total: 0, sent: 0, queued: 0, failed: 0 },
    ...overrides
  };
}

test("Wave A0: NativeActivityPane hides NO_MATCHING_CHANNELS strip while keeping cooldown/superseded/failed", async () => {
  const silentEv = makeNativeEvent({
    id: "nev_silent",
    notify_status: "skipped",
    notify_error: "NO_MATCHING_CHANNELS"
  });
  const cooldownEv = makeNativeEvent({
    id: "nev_cooldown",
    notify_status: "skipped",
    notify_error: "SESSION_COOLDOWN_ACTIVE"
  });
  const supersededEv = makeNativeEvent({
    id: "nev_superseded",
    notify_status: "skipped",
    notify_error: "SUPERSEDED_BY_NEWER_TURN"
  });
  const failedEv = makeNativeEvent({
    id: "nev_failed",
    notify_status: "failed",
    notify_error: "WEBHOOK_TIMEOUT"
  });

  useNativeActivityStore.setState({
    events: [silentEv, cooldownEv, supersededEv, failedEv],
    selectedSessionKey: "macmini::codex::sess_1",
    selectedEventId: "nev_silent",
    viewMode: "timeline",
    filterMode: "all",
    onlySelectedNode: false,
    searchQuery: "",
    deliveriesBySourceKey: {}
  });
  useWorkbenchStore.setState({
    authStatus: "authenticated",
    authScope: "admin",
    centerMode: "native",
    activeTab: "deliveries",
    acknowledgingIds: {}
  });

  const html = await renderClientHtml(React.createElement(NativeActivityPane));
  assert.doesNotMatch(html, /NO_MATCHING_CHANNELS/);
  assert.match(html, /跳过原因：SESSION_COOLDOWN_ACTIVE/);
  assert.match(html, /跳过原因：SUPERSEDED_BY_NEWER_TURN/);
  assert.match(html, /通知异常：WEBHOOK_TIMEOUT/);

  // InspectorPane Tab 5 empty-state copy for NO_MATCHING_CHANNELS vs generic skipped
  const inspectorSilentHtml = await renderClientHtml(React.createElement(InspectorPane));
  assert.match(
    inspectorSilentHtml,
    /未匹配外发路由（仅归档入库，不触发外部通知）。/
  );

  useNativeActivityStore.setState({ selectedEventId: "nev_cooldown" });
  const inspectorCooldownHtml = await renderClientHtml(React.createElement(InspectorPane));
  assert.match(inspectorCooldownHtml, /该记录暂无通知投递通道流水/);
});

test("Wave A0: shouldPromptVersionDrift and 10-minute throttle work deterministically", async () => {
  assert.equal(normalizeReleaseVersion(" v0.4.1 "), "0.4.1");
  assert.equal(normalizeReleaseVersion("V1.2.3"), "1.2.3");
  assert.equal(shouldPromptVersionDrift("dev", "v0.4.1"), false);
  assert.equal(shouldPromptVersionDrift("v0.4.0", "dev"), false);
  assert.equal(shouldPromptVersionDrift("", "v0.4.1"), false);
  assert.equal(shouldPromptVersionDrift("v0.4.0", ""), false);
  assert.equal(shouldPromptVersionDrift("v0.4.0", "0.4.0"), false);
  assert.equal(shouldPromptVersionDrift("v0.4.0", "v0.4.1"), true);
  assert.equal(shouldPromptVersionDrift("0.4.0", "v0.4.1"), true);

  let nowMs = 1_000_000;
  let fetchCount = 0;
  const driftUpdates = [];
  const check = createVersionDriftChecker({
    localVersion: "v0.4.0",
    now: () => nowMs,
    fetchManifest: async () => {
      fetchCount += 1;
      return { version: "v0.4.1", released_at: "2026-12-03T06:00:00Z" };
    },
    onDrift: (target) => {
      driftUpdates.push(target);
    }
  });

  // Initial check runs immediately
  assert.equal(await check(), true);
  assert.equal(fetchCount, 1);
  assert.deepEqual(driftUpdates, ["0.4.1"]);

  // Calls within < 10 minutes are throttled
  nowMs += VERSION_CHECK_THROTTLE_MS - 1;
  assert.equal(await check(), false);
  assert.equal(fetchCount, 1);

  // At >= 10 minutes, check runs again
  nowMs += 1;
  assert.equal(await check(), true);
  assert.equal(fetchCount, 2);

  // Dev version skips fetch entirely
  let devFetches = 0;
  const devCheck = createVersionDriftChecker({
    localVersion: "dev",
    fetchManifest: async () => {
      devFetches += 1;
      return { version: "v0.4.1" };
    },
    onDrift: () => {}
  });
  assert.equal(await devCheck(), false);
  assert.equal(devFetches, 0);
});

test("Wave A0: fetchVersionManifest swallows errors/non-200/non-JSON without expiring session", async () => {
  const originalFetch = globalThis.fetch;
  let authErrors = 0;
  setApiAuthErrorHandler(() => {
    authErrors += 1;
  });

  try {
    // Valid JSON
    globalThis.fetch = async (url, init) => {
      assert.equal(url, "/dl/version.json");
      assert.equal(init?.cache, "no-store");
      assert.equal(init?.credentials, "same-origin");
      return {
        ok: true,
        status: 200,
        redirected: false,
        type: "basic",
        url: "https://ahub.bobocai.win/dl/version.json",
        headers: new Headers({ "content-type": "application/json" }),
        async json() {
          return { version: "v0.4.2", released_at: "2026-12-03T06:10:00Z" };
        }
      };
    };
    assert.deepEqual(await fetchVersionManifest(), {
      version: "v0.4.2",
      released_at: "2026-12-03T06:10:00Z"
    });

    // Non-200 status
    globalThis.fetch = async () => ({
      ok: false,
      status: 404,
      redirected: false,
      type: "basic",
      headers: new Headers({ "content-type": "application/json" }),
      async json() {
        return { error: "not found" };
      }
    });
    assert.equal(await fetchVersionManifest(), null);

    // Non-JSON HTML (Access login redirect simulation)
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      redirected: true,
      type: "basic",
      url: "https://ahub.bobocai.win/cdn-cgi/access/login",
      headers: new Headers({ "content-type": "text/html" }),
      async json() {
        throw new SyntaxError("Unexpected token <");
      }
    });
    assert.equal(await fetchVersionManifest(), null);

    // Network failure
    globalThis.fetch = async () => {
      throw new TypeError("Failed to fetch");
    };
    assert.equal(await fetchVersionManifest(), null);
    assert.equal(authErrors, 0, "fetchVersionManifest must never call throwAccessSessionExpired");
  } finally {
    globalThis.fetch = originalFetch;
    setApiAuthErrorHandler(null);
  }
});

test("Wave A0: VersionDriftBanner renders sibling outside header and resolveWebVersion obeys env/command", async () => {
  useWorkbenchStore.setState({
    versionDriftTarget: "0.4.2",
    dismissedVersionDrift: null
  });
  const html = await renderClientHtml(React.createElement(VersionDriftBanner));
  assert.match(html, /data-testid="version-drift-banner"/);
  assert.match(html, /控制台已发布新版本，刷新页面即可加载最新界面。/);
  assert.match(html, /tabular-nums/);
  assert.match(html, /v0\.4\.2/);
  assert.match(html, /刷新加载新版本/);
  assert.match(html, /data-testid="dismiss-version-drift-btn"/);

  useWorkbenchStore.getState().dismissVersionDrift("0.4.2");
  const dismissedHtml = await renderClientHtml(React.createElement(VersionDriftBanner));
  assert.equal(dismissedHtml, "");

  // Newer version re-triggers banner
  useWorkbenchStore.getState().setVersionDriftTarget("0.4.3");
  const newerHtml = await renderClientHtml(React.createElement(VersionDriftBanner));
  assert.match(newerHtml, /v0\.4\.3/);

  const appSrc = fs.readFileSync(path.join(srcDir, "App.tsx"), "utf8");
  assert.match(
    appSrc,
    /<WorkbenchHeader isDesktop=\{isDesktop\} \/>\s*<VersionDriftBanner \/>\s*<WorkbenchErrorBanner \/>/
  );

  // resolveWebVersion checks
  const savedEval = process.env.VITE_AHUB_EVAL;
  const savedVer = process.env.AHUB_WEB_VERSION;
  try {
    process.env.VITE_AHUB_EVAL = "1";
    assert.equal(resolveWebVersion("build"), "dev");

    delete process.env.VITE_AHUB_EVAL;
    assert.equal(resolveWebVersion("serve"), "dev");

    process.env.AHUB_WEB_VERSION = " v9.9.9 ";
    assert.equal(resolveWebVersion("build"), "v9.9.9");
  } finally {
    if (savedEval === undefined) delete process.env.VITE_AHUB_EVAL;
    else process.env.VITE_AHUB_EVAL = savedEval;
    if (savedVer === undefined) delete process.env.AHUB_WEB_VERSION;
    else process.env.AHUB_WEB_VERSION = savedVer;
  }
});
