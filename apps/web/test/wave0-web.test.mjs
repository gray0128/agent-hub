import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { srcDir, webDir } from "./helpers/web-test-env.mjs";

const apiClientMod = await import("../src/lib/api-client.ts");
const { apiClient, ApiClientError } = apiClientMod;
const taskStoreMod = await import("../src/stores/task-store.ts");
const { useTaskStore } = taskStoreMod;
const workbenchStoreMod = await import("../src/stores/workbench-store.ts");
const { useWorkbenchStore } = workbenchStoreMod;

function makeRun(idx, overrides = {}) {
  const ts = new Date(Date.UTC(2026, 11, 1, 0, 0, 0) + idx * 1000).toISOString();
  return {
    id: `run_${String(idx).padStart(4, "0")}`,
    thread_id: `thr_${String(idx % 20).padStart(3, "0")}`,
    root_run_id: `run_${String(idx).padStart(4, "0")}`,
    parent_run_id: null,
    depth: 0,
    max_depth: 1,
    node_id: "macmini",
    workdir: "/Users/dev/demo",
    agent: "agy",
    model: "",
    effort: "",
    sandbox: true,
    timeout_sec: 300,
    status: "done",
    priority_order: idx * 100,
    resolved_model: "",
    resolved_effort: "",
    native_session_id: null,
    remote_control_url: "",
    summary: `Run ${idx}`,
    output_bytes: 0,
    error_code: "",
    error_message: "",
    notify_status: "none",
    lease_expires_at: null,
    started_at: ts,
    finished_at: ts,
    duration_ms: 1000,
    created_at: ts,
    updated_at: ts,
    ...overrides
  };
}

function makeThread(idx, overrides = {}) {
  const ts = new Date(Date.UTC(2026, 11, 1, 0, 0, 0) + idx * 1000).toISOString();
  return {
    id: `thr_${String(idx).padStart(3, "0")}`,
    title: `Thread ${idx}`,
    node_id: "macmini",
    workdir: "/Users/dev/demo",
    project_key: "demo",
    agent: "agy",
    native_session_id: null,
    status: "active",
    pinned: false,
    sort_order: (idx + 1) * 100,
    last_run_id: null,
    created_at: ts,
    updated_at: ts,
    ...overrides
  };
}

function makeMockResponse({
  status = 200,
  redirected = false,
  url = "https://ahub.bobocai.win/api/v1/nodes",
  contentType = "application/json",
  body = '{"ok":true,"nodes":[]}',
  type = "basic"
}) {
  const headers = new Headers();
  if (contentType !== null) {
    headers.set("content-type", contentType);
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected,
    url,
    type,
    headers,
    async json() {
      return JSON.parse(body);
    },
    async text() {
      return body;
    }
  };
}

// ---------------------------------------------------------------------------
// 1. Production hide window.__AHUB_EVAL__
// ---------------------------------------------------------------------------
test("Fix 1: useHubSession gates window.__AHUB_EVAL__ behind import.meta.env.VITE_AHUB_EVAL === '1'", () => {
  const sessionSrc = fs.readFileSync(path.join(srcDir, "hooks/useHubSession.ts"), "utf8");
  const appSrc = fs.readFileSync(path.join(srcDir, "App.tsx"), "utf8");
  assert.match(
    sessionSrc,
    /if\s*\(\s*import\.meta\.env\.VITE_AHUB_EVAL\s*===\s*["']1["']\s*\)/,
    "useHubSession.ts must gate window.__AHUB_EVAL__ assignment/cleanup behind import.meta.env.VITE_AHUB_EVAL === '1'"
  );
  assert.doesNotMatch(
    appSrc,
    /__AHUB_EVAL__/,
    "App.tsx must not directly attach ungated window.__AHUB_EVAL__"
  );
  assert.ok(
    fs.existsSync(path.join(srcDir, "vite-env.d.ts")),
    "apps/web/src/vite-env.d.ts must declare VITE_AHUB_EVAL typing"
  );
});

// ---------------------------------------------------------------------------
// 2. Fix 200-run truncation by 100-item WS snapshot & reconnect REST storm
// ---------------------------------------------------------------------------
test("Fix 2a: mergeSnapshotRuns merges 100-item WS snapshot without truncating 200 existing runs", () => {
  assert.equal(
    typeof useTaskStore.getState().mergeSnapshotRuns,
    "function",
    "task-store must expose mergeSnapshotRuns"
  );

  useTaskStore.setState({
    threads: [],
    runs: [],
    eventsByRunId: {},
    fullOutputByRunId: {},
    selectedThreadId: null,
    selectedRunId: null
  });

  // Initial REST fetch loaded 200 runs (indices 1..200; 200 is newest, 1 is oldest)
  const initial200 = Array.from({ length: 200 }, (_, i) =>
    makeRun(i + 1, { status: i + 1 === 195 ? "running" : "done" })
  );
  useTaskStore.getState().setRuns(initial200);
  assert.equal(useTaskStore.getState().runs.length, 200);

  // WS snapshot arrives with latest 100 runs (indices 101..200), updating run 195 -> done
  const snapshot100 = Array.from({ length: 100 }, (_, i) => {
    const idx = 101 + i;
    return makeRun(idx, {
      status: "done",
      updated_at:
        idx === 195
          ? new Date(Date.UTC(2026, 11, 1, 1, 0, 0)).toISOString()
          : makeRun(idx).updated_at
    });
  });

  useTaskStore.getState().mergeSnapshotRuns(snapshot100, {
    snapshotLimit: 100,
    snapshotTs: new Date(Date.UTC(2026, 11, 1, 1, 0, 5)).toISOString()
  });

  const afterRuns = useTaskStore.getState().runs;
  assert.equal(afterRuns.length, 200, "older runs #1..#100 must NOT be truncated");
  assert.equal(
    afterRuns.find((r) => r.id === "run_0195")?.status,
    "done",
    "existing run status must be updated from snapshot"
  );
  assert.ok(
    afterRuns.some((r) => r.id === "run_0001"),
    "oldest run #1 must still be present after 100-item snapshot"
  );
});

test("Fix 2b: mergeSnapshotRuns reflects deletion inside authoritative snapshot window while preserving newer race runs", () => {
  assert.equal(typeof useTaskStore.getState().mergeSnapshotRuns, "function");

  useTaskStore.setState({
    threads: [],
    runs: [],
    eventsByRunId: {},
    fullOutputByRunId: {},
    selectedThreadId: null,
    selectedRunId: null
  });

  // Non-truncated snapshot (< 100): 5 runs initially, 1 deleted on server, 1 freshly created locally after snapshotTs
  const r1 = makeRun(1);
  const r2 = makeRun(2);
  const r3 = makeRun(3);
  const rFreshRace = makeRun(500);
  useTaskStore.getState().setRuns([r1, r2, r3, rFreshRace]);

  const snapshotTs = makeRun(10).created_at; // newer than r1..r3, older than rFreshRace
  useTaskStore.getState().mergeSnapshotRuns([r1, r3], {
    snapshotLimit: 100,
    snapshotTs
  });

  const ids = useTaskStore.getState().runs.map((r) => r.id);
  assert.ok(ids.includes(r1.id));
  assert.ok(ids.includes(r3.id));
  assert.ok(!ids.includes(r2.id), "deleted run inside non-truncated snapshot must be pruned");
  assert.ok(
    ids.includes(rFreshRace.id),
    "in-flight run newer than snapshotTs must not be pruned by stale snapshot"
  );
});

test("Fix 2c: Reconnect hydrator coalesces burst reconnects and App.tsx avoids redundant core REST calls on reconnect", async () => {
  const sessionSync = await import("../src/lib/session-sync.ts");
  assert.equal(typeof sessionSync.createReconnectHydrator, "function");

  let calls = 0;
  let nowMs = 1000;
  let releaseFirst;
  const hydrator = sessionSync.createReconnectHydrator(
    async () => {
      calls += 1;
      if (calls === 1) {
        await new Promise((resolve) => {
          releaseFirst = resolve;
        });
      }
    },
    { minIntervalMs: 2000, now: () => nowMs }
  );

  // Two overlapping triggers while first is in flight -> only 1 execution
  const p1 = hydrator.trigger();
  const p2 = hydrator.trigger();
  assert.equal(calls, 1, "overlapping reconnect triggers must coalesce into a single in-flight run");
  releaseFirst();
  await Promise.all([p1, p2]);

  // Trigger again within cooldown window -> skipped/coalesced
  nowMs = 2000;
  await hydrator.trigger();
  assert.equal(calls, 1, "reconnect trigger inside cooldown window must not re-fire REST storm");

  // Trigger after cooldown elapses -> allowed
  nowMs = 3500;
  await hydrator.trigger();
  assert.equal(calls, 2, "reconnect trigger after cooldown must execute once");

  // Verify useHubSession wires snapshot via mergeSnapshotRuns + reconnectHydrator without redundant core REST calls
  const sessionSrc = fs.readFileSync(path.join(srcDir, "hooks/useHubSession.ts"), "utf8");
  assert.match(sessionSrc, /mergeSnapshotRuns\(frame\.runs\s*\?\?\s*\[\]/);
  assert.doesNotMatch(sessionSrc, /case\s+["']snapshot["'][\s\S]{0,400}setRuns\(frame\.runs/);
  const reconnectSection =
    sessionSrc.match(/reconnectHydrator\s*=\s*createReconnectHydrator\([\s\S]*?\n\s*\);/)?.[0] ?? "";
  assert.ok(reconnectSection.length > 0, "useHubSession.ts must configure reconnectHydrator");
  assert.doesNotMatch(reconnectSection, /apiClient\.fetchNodes\(/);
  assert.doesNotMatch(reconnectSection, /apiClient\.fetchThreads\(/);
  assert.doesNotMatch(reconnectSection, /apiClient\.fetchNativeEvents\(/);
  assert.doesNotMatch(reconnectSection, /apiClient\.fetchRuns\(token,\s*\{\s*limit:\s*200\s*\}\)/);
});

// ---------------------------------------------------------------------------
// 3. Cloudflare Access 302 / HTML session-expired detection
// ---------------------------------------------------------------------------
test("Fix 3a: apiClient detects CF Access 302 redirect to /cdn-cgi/access/login as ACCESS_SESSION_EXPIRED", async () => {
  const originalFetch = globalThis.fetch;
  let notifiedErr = null;
  if (typeof apiClientMod.setApiAuthErrorHandler === "function") {
    apiClientMod.setApiAuthErrorHandler((err) => {
      notifiedErr = err;
    });
  }
  try {
    globalThis.fetch = async () =>
      makeMockResponse({
        status: 200,
        redirected: true,
        url: "https://team.cloudflareaccess.com/cdn-cgi/access/login/ahub.bobocai.win",
        contentType: "text/html; charset=utf-8",
        body: "<!doctype html><html><body>Cloudflare Access Sign In</body></html>"
      });

    await assert.rejects(
      () => apiClient.fetchNodes(""),
      (err) => {
        assert.ok(err instanceof ApiClientError, "must throw ApiClientError");
        assert.equal(err.status, 401);
        assert.equal(err.code, "ACCESS_SESSION_EXPIRED");
        assert.match(err.message, /Cloudflare Access/);
        return true;
      }
    );
    assert.ok(
      notifiedErr instanceof ApiClientError && notifiedErr.code === "ACCESS_SESSION_EXPIRED",
      "auth error handler must be notified on ACCESS_SESSION_EXPIRED"
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (typeof apiClientMod.setApiAuthErrorHandler === "function") {
      apiClientMod.setApiAuthErrorHandler(null);
    }
  }
});

test("Fix 3b: apiClient detects cross-origin redirect and non-JSON 200 HTML as ACCESS_SESSION_EXPIRED, while allowing 204 and preserving 502", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // Cross-origin redirect even if content-type were absent
    globalThis.fetch = async () =>
      makeMockResponse({
        status: 200,
        redirected: true,
        url: "https://sso.example.com/login",
        contentType: "text/html",
        body: "<html>Login</html>"
      });
    await assert.rejects(
      () => apiClient.fetchMe(""),
      (err) => err instanceof ApiClientError && err.code === "ACCESS_SESSION_EXPIRED" && err.status === 401
    );

    // Non-redirected 200 text/html (e.g. inline Access login portal)
    globalThis.fetch = async () =>
      makeMockResponse({
        status: 200,
        redirected: false,
        url: "https://ahub.bobocai.win/api/v1/nodes",
        contentType: "text/html; charset=utf-8",
        body: "<html><body>Sign in</body></html>"
      });
    await assert.rejects(
      () => apiClient.fetchNodes(""),
      (err) => err instanceof ApiClientError && err.code === "ACCESS_SESSION_EXPIRED" && err.status === 401
    );

    // 204 No Content must succeed cleanly without JSON content-type
    globalThis.fetch = async () =>
      makeMockResponse({
        status: 204,
        redirected: false,
        url: "https://ahub.bobocai.win/api/v1/keys/k1",
        contentType: null,
        body: ""
      });
    const res204 = await apiClient.revokeKey("tok", "k1");
    assert.deepEqual(res204, {});

    // 502 HTML gateway error must stay 502 HTTP_ERROR (not misclassified as session expired)
    globalThis.fetch = async () =>
      makeMockResponse({
        status: 502,
        redirected: false,
        url: "https://ahub.bobocai.win/api/v1/nodes",
        contentType: "text/html",
        body: "<html>502 Bad Gateway</html>"
      });
    await assert.rejects(
      () => apiClient.fetchNodes(""),
      (err) => err instanceof ApiClientError && err.status === 502 && err.code === "HTTP_ERROR"
    );

    // Worker 401 JSON UNAUTHORIZED must preserve UNAUTHORIZED (not be mislabeled ACCESS_SESSION_EXPIRED)
    globalThis.fetch = async () =>
      makeMockResponse({
        status: 401,
        redirected: false,
        url: "https://ahub.bobocai.win/api/v1/auth/me",
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({ ok: false, error: { code: "UNAUTHORIZED", message: "Invalid token" } })
      });
    await assert.rejects(
      () => apiClient.fetchMe("ahub_bad"),
      (err) => err instanceof ApiClientError && err.status === 401 && err.code === "UNAUTHORIZED"
    );

    // Edge 401 HTML page must be classified as ACCESS_SESSION_EXPIRED
    globalThis.fetch = async () =>
      makeMockResponse({
        status: 401,
        redirected: false,
        url: "https://ahub.bobocai.win/api/v1/nodes",
        contentType: "text/html; charset=utf-8",
        body: "<html>Access Denied</html>"
      });
    await assert.rejects(
      () => apiClient.fetchNodes(""),
      (err) => err instanceof ApiClientError && err.status === 401 && err.code === "ACCESS_SESSION_EXPIRED"
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// 4. Fix hasSession on invalid Token & remove redundant WS restart on Token switch
// ---------------------------------------------------------------------------
test("Fix 4: hasSession is false on invalid token (unauthenticated) and App.tsx has no redundant updateToken WS restart", () => {
  assert.equal(
    typeof workbenchStoreMod.hasAuthenticatedSession,
    "function",
    "workbench-store must export hasAuthenticatedSession"
  );
  assert.equal(workbenchStoreMod.hasAuthenticatedSession("authenticated"), true);
  assert.equal(workbenchStoreMod.hasAuthenticatedSession("checking"), false);
  assert.equal(workbenchStoreMod.hasAuthenticatedSession("unauthenticated"), false);

  // Even with a non-empty invalid token stored, unauthenticated state must not be treated as valid session
  useWorkbenchStore.getState().setToken("ahub_invalid_token");
  const revBefore = useWorkbenchStore.getState().authRevision;
  assert.equal(typeof revBefore, "number");
  useWorkbenchStore.getState().setAuthState("unauthenticated", null, null);
  assert.equal(
    workbenchStoreMod.hasAuthenticatedSession(useWorkbenchStore.getState().authStatus),
    false
  );

  // Re-applying the same token bumps authRevision so the session effect re-runs cleanly
  useWorkbenchStore.getState().setToken("ahub_invalid_token");
  assert.equal(useWorkbenchStore.getState().authRevision, revBefore + 1);

  // markSessionExpired sets sessionExpired=true and authStatus='unauthenticated'
  useWorkbenchStore.getState().markSessionExpired("Access expired");
  assert.equal(useWorkbenchStore.getState().sessionExpired, true);
  assert.equal(useWorkbenchStore.getState().authStatus, "unauthenticated");
  assert.equal(useWorkbenchStore.getState().errorBanner, "Access expired");

  // Confirm App.tsx, useHubSession.ts, and OnboardingKeysDialogs.tsx do NOT use `Boolean(token)` to grant hasSession
  const appSrc = fs.readFileSync(path.join(srcDir, "App.tsx"), "utf8");
  const sessionSrc = fs.readFileSync(path.join(srcDir, "hooks/useHubSession.ts"), "utf8");
  for (const [label, src] of [
    ["App.tsx", appSrc],
    ["useHubSession.ts", sessionSrc]
  ]) {
    assert.doesNotMatch(
      src,
      /const\s+hasSession\s*=\s*authStatus\s*===\s*["']authenticated["']\s*\|\|\s*Boolean\(token\)/,
      `${label} must not treat unverified/invalid token as hasSession=true`
    );
    assert.doesNotMatch(
      src,
      /wsClientRef\.current\?\.updateToken\(/,
      `${label} must not redundantly restart WS via updateToken() on token switch`
    );
  }
  const dialogsSrc = fs.readFileSync(
    path.join(srcDir, "components/workbench/OnboardingKeysDialogs.tsx"),
    "utf8"
  );
  assert.doesNotMatch(
    dialogsSrc,
    /const\s+hasSession\s*=\s*Boolean\(authenticated\s*\|\|\s*token\)/,
    "OnboardingKeysDialogs must not treat unverified/invalid token as hasSession=true"
  );
});

// ---------------------------------------------------------------------------
// 5. Thread/Queue drag-and-drop failure rollback & deep-linked unloaded Run fetch
// ---------------------------------------------------------------------------
test("Fix 5a: Thread drag-and-drop failure rolls back optimistic sort_order while preserving concurrent threads", async () => {
  const sessionSync = await import("../src/lib/session-sync.ts");
  assert.equal(typeof sessionSync.reorderThreadsWithRollback, "function");

  const t1 = makeThread(1, { sort_order: 100 });
  const t2 = makeThread(2, { sort_order: 200 });
  const t3 = makeThread(3, { sort_order: 300 });
  const tConcurrent = makeThread(99, { sort_order: 9900 });
  useTaskStore.setState({
    threads: [t1, t2, t3],
    runs: [],
    eventsByRunId: {},
    fullOutputByRunId: {},
    selectedThreadId: t1.id,
    selectedRunId: null
  });

  const errors = [];
  await sessionSync.reorderThreadsWithRollback({
    activeThreadId: t3.id,
    overThreadId: t1.id,
    getThreads: () => useTaskStore.getState().threads,
    applyThreads: (next) => useTaskStore.getState().setThreads(next),
    restoreSortOrders: (prev) => useTaskStore.getState().restoreThreadSortOrders(prev),
    upsertThreads: (items) => useTaskStore.getState().upsertThreads(items),
    persistThreadOrder: async (threadId, sortOrder) => {
      // Simulate a concurrent WS thread arrival while request is in flight
      useTaskStore.getState().upsertThread(tConcurrent);
      if (threadId === t1.id) {
        throw new ApiClientError(500, "INTERNAL_ERROR", "排序写入失败");
      }
      return { ok: true, thread: { ...t3, sort_order: sortOrder } };
    },
    onError: (msg) => errors.push(msg)
  });

  const finalThreads = useTaskStore.getState().threads;
  assert.deepEqual(
    finalThreads.filter((t) => t.id !== tConcurrent.id).map((t) => [t.id, t.sort_order]),
    [
      [t1.id, 100],
      [t2.id, 200],
      [t3.id, 300]
    ],
    "failed thread reorder must roll back sort_order to previous order"
  );
  assert.ok(
    finalThreads.some((t) => t.id === tConcurrent.id),
    "rollback must preserve concurrently arrived threads"
  );
  assert.equal(errors.length, 1);
  assert.equal(errors[0], "排序写入失败");
});

test("Fix 5b: Queued run drag-and-drop failure rolls back optimistic priority_order and surfaces error", async () => {
  const sessionSync = await import("../src/lib/session-sync.ts");
  assert.equal(typeof sessionSync.reorderQueuedRunsWithRollback, "function");

  const q1 = makeRun(1, { status: "queued", priority_order: 100 });
  const q2 = makeRun(2, { status: "queued", priority_order: 200 });
  const q3 = makeRun(3, { status: "queued", priority_order: 300 });
  useTaskStore.setState({
    threads: [],
    runs: [q1, q2, q3],
    eventsByRunId: {},
    fullOutputByRunId: {},
    selectedThreadId: null,
    selectedRunId: q1.id
  });

  const errors = [];
  let sawOptimisticOrder = false;

  await sessionSync.reorderQueuedRunsWithRollback({
    nodeId: "macmini",
    activeRunId: q3.id,
    overRunId: q1.id,
    getRuns: () => useTaskStore.getState().runs,
    applyQueuedPriorities: (nextMap) => useTaskStore.getState().updateQueuedPriorities(nextMap),
    upsertRuns: (items) => useTaskStore.getState().upsertRuns(items),
    persistQueuedOrder: async (_nodeId, orderedIds) => {
      assert.deepEqual(orderedIds, [q3.id, q1.id, q2.id]);
      const currentQ3 = useTaskStore.getState().runs.find((r) => r.id === q3.id);
      sawOptimisticOrder = currentQ3?.priority_order === 100;
      throw new ApiClientError(409, "INVALID_STATE_TRANSITION", "队列状态已变更");
    },
    onError: (msg) => errors.push(msg)
  });

  assert.equal(sawOptimisticOrder, true, "optimistic priority_order should apply before API resolves");
  const afterQueued = useTaskStore
    .getState()
    .runs.filter((r) => r.status === "queued")
    .sort((a, b) => a.priority_order - b.priority_order);
  assert.deepEqual(
    afterQueued.map((r) => [r.id, r.priority_order]),
    [
      [q1.id, 100],
      [q2.id, 200],
      [q3.id, 300]
    ],
    "failed queued reorder must roll back priority_order"
  );
  assert.deepEqual(errors, ["队列状态已变更"]);
});

test("Fix 5c: Deep-linked unloaded run fetches GET /api/v1/runs/:id, events, and thread fallback into store", async () => {
  const sessionSync = await import("../src/lib/session-sync.ts");
  assert.equal(typeof sessionSync.loadUnloadedRunAndSelect, "function");

  const existingRun = makeRun(10, { thread_id: "thr_010" });
  const existingThread = makeThread(10, { id: "thr_010" });
  const deepRun = makeRun(999, {
    id: "run_deep_0999",
    thread_id: "thr_old_999",
    workdir: "/Users/dev/legacy-repo",
    summary: "Deep-linked historical run"
  });
  const siblingRun = makeRun(998, {
    id: "run_deep_0998",
    thread_id: "thr_old_999",
    workdir: "/Users/dev/legacy-repo",
    summary: "Earlier turn in same thread"
  });

  useTaskStore.setState({
    threads: [existingThread],
    runs: [existingRun],
    eventsByRunId: {},
    fullOutputByRunId: {},
    selectedThreadId: existingThread.id,
    selectedRunId: existingRun.id
  });

  const fetchedCalls = [];
  await sessionSync.loadUnloadedRunAndSelect({
    runId: deepRun.id,
    isAuthenticated: () => true,
    getState: () => useTaskStore.getState(),
    fetchRunDetail: async (id) => {
      fetchedCalls.push(`detail:${id}`);
      return { ok: true, run: deepRun };
    },
    fetchRunEvents: async (id) => {
      fetchedCalls.push(`events:${id}`);
      return {
        ok: true,
        events: [{ seq: 1, kind: "status", payload: { status: "done" }, ts: deepRun.created_at }],
        next_seq: 2
      };
    },
    fetchThreads: async () => {
      fetchedCalls.push("threads");
      // Simulate server top-100 threads NOT containing thr_old_999
      return { ok: true, threads: [existingThread] };
    },
    fetchThreadRuns: async (threadId) => {
      fetchedCalls.push(`threadRuns:${threadId}`);
      return { ok: true, runs: [deepRun, siblingRun] };
    },
    onError: (msg) => {
      assert.fail(`unexpected error: ${msg}`);
    }
  });

  const st = useTaskStore.getState();
  assert.ok(fetchedCalls.includes(`detail:${deepRun.id}`), "must fetch GET /api/v1/runs/:id");
  assert.ok(fetchedCalls.includes(`events:${deepRun.id}`), "must fetch run events");
  assert.ok(fetchedCalls.includes(`threadRuns:${deepRun.thread_id}`), "must fetch sibling thread runs");
  assert.equal(st.selectedRunId, deepRun.id, "must select the deep-linked run");
  assert.equal(st.selectedThreadId, deepRun.thread_id, "must select the deep-linked run's thread");
  assert.ok(
    st.runs.some((r) => r.id === deepRun.id) && st.runs.some((r) => r.id === siblingRun.id),
    "deep-linked run and sibling must be upserted into runs[]"
  );
  assert.ok(
    st.runs.some((r) => r.id === existingRun.id),
    "existing runs must not be wiped when loading deep-linked run"
  );
  assert.ok(
    st.threads.some((t) => t.id === deepRun.thread_id),
    "fallback thread record must be created if thread is older than top 100"
  );
  assert.equal(st.eventsByRunId[deepRun.id]?.length, 1, "events for deep-linked run must be populated");
});

test("Fix 5d: loadUnloadedRunAndSelect preserves newer user selection on stale fetch and surfaces fetch errors", async () => {
  const sessionSync = await import("../src/lib/session-sync.ts");
  const rA = makeRun(1, { id: "run_a", thread_id: "thr_a" });
  const rB = makeRun(2, { id: "run_b", thread_id: "thr_b" });
  const tB = makeThread(2, { id: "thr_b" });

  useTaskStore.setState({
    threads: [tB],
    runs: [rB],
    eventsByRunId: {},
    fullOutputByRunId: {},
    selectedThreadId: tB.id,
    selectedRunId: rB.id
  });

  // Stale navigation guard: user switches back to run_b while run_a is still loading
  let resolveDetail;
  const loadPromise = sessionSync.loadUnloadedRunAndSelect({
    runId: rA.id,
    isAuthenticated: () => true,
    getState: () => useTaskStore.getState(),
    fetchRunDetail: () =>
      new Promise((resolve) => {
        resolveDetail = resolve;
      }),
    fetchRunEvents: async () => ({ ok: true, events: [], next_seq: 1 }),
    fetchThreads: async () => ({ ok: true, threads: [tB] }),
    fetchThreadRuns: async () => ({ ok: true, runs: [rA] })
  });

  // User navigates to run_b before run_a finishes
  useTaskStore.getState().selectThread(tB.id);
  useTaskStore.getState().selectRun(rB.id);
  resolveDetail({ ok: true, run: rA });
  await loadPromise;

  assert.equal(
    useTaskStore.getState().selectedRunId,
    rB.id,
    "completed stale fetch must not hijack user's newer selectedRunId"
  );
  assert.ok(
    useTaskStore.getState().runs.some((r) => r.id === rA.id),
    "fetched run should still be cached in store"
  );

  // Error surface when deep-linked run fails (e.g. 404)
  const errs = [];
  const ok = await sessionSync.loadUnloadedRunAndSelect({
    runId: "run_missing_404",
    isAuthenticated: () => true,
    getState: () => useTaskStore.getState(),
    fetchRunDetail: async () => {
      throw new ApiClientError(404, "RUN_NOT_FOUND", "任务不存在");
    },
    fetchRunEvents: async () => ({ ok: true, events: [], next_seq: 1 }),
    fetchThreads: async () => ({ ok: true, threads: [tB] }),
    fetchThreadRuns: async () => ({ ok: true, runs: [] }),
    onError: (msg) => errs.push(msg)
  });
  assert.equal(ok, false);
  assert.deepEqual(errs, ["任务不存在"]);
});

test("P2-2: mergeSnapshotRuns/setRuns prune deleted run eventsByRunId and enforce terminal LRU payload cap", () => {
  const { MAX_CACHED_TERMINAL_RUN_PAYLOADS } = taskStoreMod;
  assert.ok(MAX_CACHED_TERMINAL_RUN_PAYLOADS > 0);

  // 1) Deleted run inside snapshot window removes BOTH fullOutputByRunId and eventsByRunId
  const rKeep = makeRun(10, { thread_id: "thr_keep", status: "done", output_md: "keep-md" });
  const rDrop = makeRun(11, { thread_id: "thr_drop", status: "done", output_md: "drop-md" });
  const rNew = makeRun(12, { thread_id: "thr_keep", status: "done", output_md: "new-md" });

  useTaskStore.setState({
    threads: [],
    runs: [rKeep, rDrop, rNew],
    eventsByRunId: {
      [rKeep.id]: [{ seq: 1, kind: "status", payload: {}, ts: rKeep.created_at }],
      [rDrop.id]: [{ seq: 1, kind: "tool_use", payload: {}, ts: rDrop.created_at }]
    },
    fullOutputByRunId: {
      [rKeep.id]: "keep-md",
      [rDrop.id]: "drop-md"
    },
    selectedThreadId: "thr_keep",
    selectedRunId: rKeep.id
  });

  // Snapshot contains rKeep and rNew (non-truncated < 100), so rDrop inside window is pruned
  useTaskStore.getState().mergeSnapshotRuns([rNew, rKeep], { snapshotLimit: 100 });
  const afterMerge = useTaskStore.getState();
  assert.equal(rDrop.id in afterMerge.fullOutputByRunId, false, "pruned run fullOutput must be deleted");
  assert.equal(rDrop.id in afterMerge.eventsByRunId, false, "pruned run eventsByRunId must be deleted");
  assert.equal(rKeep.id in afterMerge.eventsByRunId, true, "retained run eventsByRunId must stay");

  // 2) Unselected terminal runs enforce MAX_CACHED_TERMINAL_RUN_PAYLOADS while protecting selected thread & active runs
  const totalRuns = MAX_CACHED_TERMINAL_RUN_PAYLOADS + 15;
  const manyRuns = [];
  for (let i = 1; i <= totalRuns; i++) {
    manyRuns.push(
      makeRun(100 + i, {
        thread_id: i === 1 ? "thr_selected" : `thr_hist_${i}`,
        status: i === 2 ? "running" : "done"
      })
    );
  }
  useTaskStore.setState({
    threads: [],
    runs: manyRuns,
    eventsByRunId: {},
    fullOutputByRunId: {},
    selectedThreadId: "thr_selected",
    selectedRunId: manyRuns[0].id
  });

  for (const r of manyRuns) {
    useTaskStore.getState().appendEvents(r.id, [{ seq: 1, kind: "status", payload: {}, ts: r.created_at }]);
    useTaskStore.getState().setFullOutput(r.id, `full-${r.id}`);
  }

  const capped = useTaskStore.getState();
  // Protected: manyRuns[0] (selectedThreadId/selectedRunId) + manyRuns[1] (active running)
  assert.equal(manyRuns[0].id in capped.eventsByRunId, true, "selected thread run events must never be evicted");
  assert.equal(manyRuns[1].id in capped.eventsByRunId, true, "active running run events must never be evicted");
  assert.equal(manyRuns[2].id in capped.eventsByRunId, false, "oldest unselected terminal run events must be evicted");
  assert.equal(manyRuns[2].id in capped.fullOutputByRunId, false, "oldest unselected terminal fullOutput must be evicted");
  assert.equal(
    Object.keys(capped.eventsByRunId).length,
    MAX_CACHED_TERMINAL_RUN_PAYLOADS + 2,
    "eventsByRunId must equal cap + 2 protected runs"
  );
  assert.equal(
    Object.keys(capped.fullOutputByRunId).length,
    MAX_CACHED_TERMINAL_RUN_PAYLOADS + 2,
    "fullOutputByRunId must equal cap + 2 protected runs"
  );
});
