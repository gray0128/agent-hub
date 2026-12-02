import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { shortCircuit: true, url: "mock:cloudflare-workers" };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !specifier.endsWith(".ts") &&
      !specifier.endsWith(".js") &&
      !specifier.endsWith(".md") &&
      !specifier.endsWith(".sh") &&
      context.parentURL?.startsWith("file://")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const candidate = path.resolve(parentDir, `${specifier}.ts`);
      if (fs.existsSync(candidate)) {
        return nextResolve(`${specifier}.ts`, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:cloudflare-workers") {
      return {
        shortCircuit: true,
        format: "module",
        source: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }"
      };
    }
    if (url.startsWith("file://") && (url.endsWith(".md") || url.endsWith(".sh"))) {
      const content = fs.readFileSync(fileURLToPath(url), "utf8");
      return {
        format: "module",
        shortCircuit: true,
        source: `export default ${JSON.stringify(content)};`
      };
    }
    return nextLoad(url, context);
  }
});

const hereDir = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(hereDir, "../migrations");

const worker = (await import("../src/index.ts")).default;
const { planNotificationDeliveries } = await import("../src/domains/notifications/planner.ts");
const { reapStaleOnlineNodes } = await import("../src/domains/nodes/repo.ts");
const { requeueStuckDeliveries } = await import("../src/domains/notifications/repo.ts");
const {
  decryptJsonSecret,
  decryptWebhookConfig,
  encryptJsonSecret,
  encryptWebhookConfig,
  getEnvKeyRing
} = await import("../src/webhook-crypto.ts");
const { sha256Hex } = await import("../src/ulid.ts");

function createSqliteD1() {
  const sqlite = new DatabaseSync(":memory:");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }
  function createStatement(sql, boundArgs = []) {
    return {
      _sql: sql,
      _args: boundArgs,
      bind(...params) {
        return createStatement(sql, params.map((p) => (p === undefined ? null : p)));
      },
      async first() {
        const row = sqlite.prepare(sql).get(...boundArgs);
        return row === undefined ? null : { ...row };
      },
      async all() {
        const rows = sqlite.prepare(sql).all(...boundArgs);
        return { success: true, results: rows.map((r) => ({ ...r })) };
      },
      async run() {
        const info = sqlite.prepare(sql).run(...boundArgs);
        return { success: true, meta: { changes: Number(info.changes ?? 0) } };
      }
    };
  }
  return {
    sqlite,
    prepare(sql) {
      return createStatement(sql);
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const stmt of statements) {
          if (/^\s*SELECT\b/i.test(stmt._sql)) {
            results.push(await stmt.all());
          } else {
            results.push(await stmt.run());
          }
        }
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    }
  };
}

function createWorkerHarness({ doFetchHandler, encryptionKey = "wave2-primary-key", prevKey } = {}) {
  const db = createSqliteD1();
  const queueMessages = [];
  const doPosts = [];
  const waitUntilPromises = [];

  const env = {
    DB: db,
    HUB_PUBLIC_URL: "https://ahub.bobocai.win",
    DEFAULT_MAX_DEPTH: "1",
    LEASE_TTL_SECONDS: "90",
    NATIVE_NOTIFY_QUIET_SEC: "60",
    WEBHOOK_ENCRYPTION_KEY: encryptionKey,
    ...(prevKey ? { WEBHOOK_ENCRYPTION_KEY_PREV: prevKey } : {}),
    NOTIFY_QUEUE: {
      async send(msg, opts) {
        queueMessages.push({ msg, opts });
      }
    },
    NODE_HUB: {
      idFromName() {
        return "global";
      },
      get() {
        return {
          async fetch(urlOrReq, init) {
            const url = typeof urlOrReq === "string" ? urlOrReq : urlOrReq.url;
            const pathname = new URL(url).pathname;
            const body = init?.body ? JSON.parse(String(init.body)) : null;
            doPosts.push({ pathname, body });
            if (doFetchHandler) {
              return doFetchHandler(pathname, body);
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "Content-Type": "application/json" }
            });
          }
        };
      }
    }
  };

  const execCtx = {
    waitUntil(p) {
      waitUntilPromises.push(Promise.resolve(p));
    }
  };

  async function callApi(method, apiPath, token, body) {
    const req = new Request(`https://ahub.bobocai.win${apiPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    const res = await worker.fetch(req, env, execCtx);
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, text, json };
  }

  async function flush() {
    while (waitUntilPromises.length > 0) {
      await Promise.all(waitUntilPromises.splice(0));
    }
  }

  return { db, env, execCtx, queueMessages, doPosts, callApi, flush };
}

async function seedAdminAndNodes(h) {
  const now = new Date().toISOString();
  const adminTok = "ahub_adm_wave2_admin_secret_0001";
  const nodeTok = "ahub_nod_wave2_node_secret_0001";

  h.db.sqlite
    .prepare(
      `INSERT INTO nodes (
         id, display_name, os, arch, version, capabilities_json, workspaces_json,
         status, max_concurrency, active_runs_count, last_seen_at, created_at, updated_at
       ) VALUES
         ('macmini', 'Mac mini', 'darwin', 'arm64', '0.2.0', '{"agents":{"agy":{"enabled":true,"available":true},"codex":{"enabled":true,"available":true},"claude":{"enabled":true,"available":true}}}', '[{"key":"demo","path":"/workspace/demo"}]', 'online', 4, 0, ?1, ?1, ?1),
         ('mbp', 'MacBook Pro', 'darwin', 'arm64', '0.2.0', '{"agents":{"agy":{"enabled":true,"available":true},"codex":{"enabled":true,"available":true},"claude":{"enabled":true,"available":true}}}', '[{"key":"demo","path":"/workspace/demo"}]', 'online', 4, 0, ?1, ?1, ?1)`
    )
    .run(now);

  h.db.sqlite
    .prepare(
      `INSERT INTO api_keys (
         id, name, scope, bound_node_id, key_prefix, key_sha256, allowed_nodes_json,
         allowed_board_prefixes_json, allow_unsandboxed, max_depth_limit, created_at
       ) VALUES
         ('key_adm_w2', 'admin', 'admin', NULL, 'ahub_adm_wave', ?1, '[]', '[]', 1, 3, ?3),
         ('key_nod_w2', 'node-mac', 'node', 'macmini', 'ahub_nod_wave', ?2, '[]', '[]', 0, 1, ?3)`
    )
    .run(await sha256Hex(adminTok), await sha256Hex(nodeTok), now);

  return { adminTok, nodeTok };
}

// ---------------------------------------------------------------------------
// 1. D3-B: Pure Single Notification Decision Engine (planNotificationDeliveries)
// ---------------------------------------------------------------------------

test("planNotificationDeliveries enforces 3-track model, key>rule dedup, notify=none independence, depth>=1 guard, and Fail-Closed surfacing", () => {
  const activeClientKey = {
    id: "key_bot_a",
    name: "Bot A",
    scope: "client",
    revoked_at: null,
    notify_webhook_host: "hooks.example.com",
    has_webhook: true
  };
  const revokedClientKey = {
    id: "key_bot_rev",
    name: "Bot Revoked",
    scope: "client",
    revoked_at: "2026-11-20T00:00:00.000Z",
    notify_webhook_host: "hooks.example.com",
    has_webhook: true
  };
  const healthyBarkRoute = {
    id: "nrt_bark1",
    name: "Bark Demo",
    node_id: "macmini",
    project_match: "demo",
    channel_kind: "bark",
    channel_id: "chn_bark1",
    event_filter: ["run_failed", "run_done", "native_interaction_needed"],
    enabled: true,
    channel_label: "iPhone",
    channel_target_host: "bark.example.com",
    channel_valid: true,
    bot_key_bound_node_id: null,
    bot_key_allowed_nodes_json: null
  };
  const brokenDiscordRoute = {
    id: "nrt_disc_broken",
    name: "Broken Discord",
    node_id: "macmini",
    project_match: "",
    channel_kind: "discord",
    channel_id: "chn_disc_broken",
    event_filter: ["run_failed"],
    enabled: true,
    channel_label: "Broken Discord Bot",
    channel_target_host: "discord.com",
    channel_valid: false,
    bot_key_bound_node_id: null,
    bot_key_allowed_nodes_json: null
  };
  const sameBotRuleRoute = {
    id: "nrt_bot_a",
    name: "Bot A Rule",
    node_id: "macmini",
    project_match: "",
    channel_kind: "bot_webhook",
    channel_id: "key_bot_a",
    event_filter: ["run_failed", "run_done"],
    enabled: true,
    channel_label: "Bot A",
    channel_target_host: "hooks.example.com",
    channel_valid: true,
    bot_key_bound_node_id: null,
    bot_key_allowed_nodes_json: '["macmini"]'
  };
  const wildcardScopedBotRoute = {
    id: "nrt_wild_scoped",
    name: "Wildcard Mac Only",
    node_id: "",
    project_match: "",
    channel_kind: "bot_webhook",
    channel_id: "key_bot_mac_only",
    event_filter: ["run_failed"],
    enabled: true,
    channel_label: "Mac Only Bot",
    channel_target_host: "hooks.example.com",
    channel_valid: true,
    bot_key_bound_node_id: "macmini",
    bot_key_allowed_nodes_json: "[]"
  };
  const webPushSub = {
    id: "wps_01",
    label: "Chrome",
    endpoint_host: "fcm.googleapis.com",
    node_filter: ["macmini"],
    event_filter: ["run_failed"],
    enabled: true,
    revoked_at: null
  };

  // A. Key > Rule dedup + Healthy Bark + Broken Discord Fail-Closed + Web Push simultaneously!
  const planA = planNotificationDeliveries(
    {
      sourceKind: "run",
      sourceId: "run_1",
      triggerEvent: "failed",
      nodeId: "macmini",
      workdir: "/workspace/demo",
      projectKey: "demo",
      depth: 0,
      createdByKeyId: "key_bot_a",
      creatorKeyScope: "client"
    },
    { runNotify: { target: "grok" } },
    {
      creatorKey: activeClientKey,
      routes: [sameBotRuleRoute, healthyBarkRoute, brokenDiscordRoute],
      webPushSubscriptions: [webPushSub]
    }
  );
  assert.equal(planA.deliveries.length, 4);
  assert.equal(planA.deliveries[0].channelId, "key_bot_a");
  assert.equal(planA.deliveries[0].routeMode, "key", "Track 1 key must win dedup over Track 2 rule");
  assert.equal(planA.deliveries[0].initialStatus, "queued");
  assert.equal(planA.deliveries[1].channelId, "chn_bark1");
  assert.equal(planA.deliveries[1].routeMode, "rule");
  assert.equal(planA.deliveries[1].initialStatus, "queued");
  assert.equal(planA.deliveries[2].channelId, "chn_disc_broken");
  assert.equal(planA.deliveries[2].initialStatus, "failed", "Broken matched route MUST surface Fail-Closed alongside healthy channels");
  assert.equal(planA.deliveries[2].errorCode, "CHANNEL_UNBOUND_OR_REVOKED");
  assert.equal(planA.deliveries[3].channelId, "wps_01");
  assert.equal(planA.deliveries[3].routeMode, "web_push");
  assert.equal(
    planA.deliveries.some((d) => d.routeMode === "node_default" || d.routeMode === "global_legacy"),
    false
  );

  // B. notify.target === 'none' disables ONLY Track 1; Track 2 & Track 3 remain independent
  const planNone = planNotificationDeliveries(
    {
      sourceKind: "run",
      sourceId: "run_2",
      triggerEvent: "failed",
      nodeId: "macmini",
      workdir: "/workspace/demo",
      projectKey: "demo",
      depth: 0,
      createdByKeyId: "key_bot_a",
      creatorKeyScope: "client"
    },
    { runNotify: { target: "none" } },
    {
      creatorKey: activeClientKey,
      routes: [healthyBarkRoute],
      webPushSubscriptions: [webPushSub]
    }
  );
  assert.deepEqual(
    planNone.deliveries.map((d) => `${d.routeMode}:${d.channelId}`),
    ["rule:chn_bark1", "web_push:wps_01"]
  );

  // C. Revoked creator key with explicit --notify fails closed on Track 1 (never falls back to global_legacy)
  const planRevoked = planNotificationDeliveries(
    {
      sourceKind: "run",
      sourceId: "run_3",
      triggerEvent: "done",
      nodeId: "macmini",
      workdir: "/workspace/demo",
      projectKey: "demo",
      depth: 0,
      createdByKeyId: "key_bot_rev",
      creatorKeyScope: "client"
    },
    { runNotify: { target: "grok" } },
    {
      creatorKey: revokedClientKey,
      routes: [],
      webPushSubscriptions: []
    }
  );
  assert.equal(planRevoked.explicitNotifyFailedClosed, true);
  assert.equal(planRevoked.deliveries.length, 1);
  assert.equal(planRevoked.deliveries[0].initialStatus, "failed");
  assert.equal(planRevoked.deliveries[0].errorCode, "CHANNEL_UNBOUND_OR_REVOKED");

  // D. Wildcard route targeting healthy macmini-bound key on mbp acts as scope filter (0 failed rows!)
  const planWildcardOtherNode = planNotificationDeliveries(
    {
      sourceKind: "run",
      sourceId: "run_4",
      triggerEvent: "failed",
      nodeId: "mbp",
      workdir: "/workspace/demo",
      projectKey: "demo",
      depth: 0,
      createdByKeyId: null,
      creatorKeyScope: null
    },
    { runNotify: { target: "none" } },
    {
      creatorKey: null,
      routes: [wildcardScopedBotRoute],
      webPushSubscriptions: []
    }
  );
  assert.equal(planWildcardOtherNode.deliveries.length, 0);

  // E. Sub-task depth >= 1 suppresses Track 2 (rule) and Track 3 (web_push), allowing only explicit Track 1
  const planSubtask = planNotificationDeliveries(
    {
      sourceKind: "run",
      sourceId: "run_5",
      triggerEvent: "failed",
      nodeId: "macmini",
      workdir: "/workspace/demo",
      projectKey: "demo",
      depth: 1,
      createdByKeyId: "key_bot_a",
      creatorKeyScope: "client"
    },
    { runNotify: { target: "grok" } },
    {
      creatorKey: activeClientKey,
      routes: [healthyBarkRoute],
      webPushSubscriptions: [webPushSub]
    }
  );
  assert.deepEqual(
    planSubtask.deliveries.map((d) => `${d.routeMode}:${d.channelId}`),
    ["key:key_bot_a"]
  );
});

// ---------------------------------------------------------------------------
// 2. D2-B: Cron 3 New Fallbacks (orphan waiting, stale online nodes, stuck queued deliveries)
// ---------------------------------------------------------------------------

test("Cron 3 new fallbacks rescue orphan waiting runs, reap stale online nodes (skipping draining), and requeue stuck deliveries without storming", async () => {
  const h = createWorkerHarness();
  const { adminTok } = await seedAdminAndNodes(h);

  // Setup ①: orphan pure-dependency waiting run (scheduled_at IS NULL, upstream already done)
  const up = (
    await h.callApi("POST", "/api/v1/runs", adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "upstream"
    })
  ).json.run;
  const child = (
    await h.callApi("POST", "/api/v1/runs", adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "orphan pure-dep child",
      depends_on: [up.id]
    })
  ).json.run;
  assert.equal(child.status, "waiting");
  h.db.sqlite.prepare("UPDATE runs SET status = 'done' WHERE id = ?1").run(up.id);

  // Setup ②: macmini stale online (> 180s ago), mbp draining (> 180s ago, MUST stay draining), fresh online node
  const staleIso = new Date(Date.now() - 240_000).toISOString();
  const freshIso = new Date(Date.now() - 10_000).toISOString();
  h.db.sqlite
    .prepare("UPDATE nodes SET status = 'online', last_seen_at = ?1 WHERE id = 'macmini'")
    .run(staleIso);
  h.db.sqlite
    .prepare("UPDATE nodes SET status = 'draining', last_seen_at = ?1 WHERE id = 'mbp'")
    .run(staleIso);
  h.db.sqlite
    .prepare(
      `INSERT INTO nodes (id, display_name, status, last_seen_at, created_at, updated_at)
       VALUES ('fresh-node', 'Fresh', 'online', ?1, ?1, ?1)`
    )
    .run(freshIso);

  // Setup ③: stuck queued deliveries:
  // - dlv_stuck_run (updated 180s ago, attempts=0) -> MUST requeue
  // - dlv_fresh_run (updated 20s ago, attempts=0) -> MUST NOT requeue
  // - dlv_exhausted (updated 300s ago, attempts=5) -> MUST NOT requeue
  // - dlv_quiet_native (turn_summary updated 150s ago < 120+60s) -> MUST NOT requeue yet
  // - dlv_stuck_native (turn_summary updated 250s ago > 120+60s) -> MUST requeue
  const ago180 = new Date(Date.now() - 180_000).toISOString();
  const ago20 = new Date(Date.now() - 20_000).toISOString();
  const ago300 = new Date(Date.now() - 300_000).toISOString();
  const ago150 = new Date(Date.now() - 150_000).toISOString();
  const ago250 = new Date(Date.now() - 250_000).toISOString();
  h.db.sqlite
    .prepare(
      `INSERT INTO notification_deliveries (
         id, source_kind, source_id, trigger_event, node_id, channel_kind, channel_id,
         channel_label, target_host, route_mode, status, attempts, http_status,
         error_code, error_message, sent_at, created_at, updated_at
       ) VALUES
         ('dlv_stuck_run', 'run', ?1, 'done', 'macmini', 'bark', 'chn_1', 'B', 'bark.example.com', 'rule', 'queued', 0, NULL, '', '', NULL, ?2, ?2),
         ('dlv_fresh_run', 'run', ?1, 'failed', 'macmini', 'bark', 'chn_1', 'B', 'bark.example.com', 'rule', 'queued', 0, NULL, '', '', NULL, ?3, ?3),
         ('dlv_exhausted', 'run', ?1, 'cancelled', 'macmini', 'bark', 'chn_1', 'B', 'bark.example.com', 'rule', 'queued', 5, NULL, '', '', NULL, ?4, ?4),
         ('dlv_quiet_native', 'native_event', 'evt_1', 'turn_summary', 'macmini', 'bark', 'chn_1', 'B', 'bark.example.com', 'rule', 'queued', 0, NULL, '', '', NULL, ?5, ?5),
         ('dlv_stuck_native', 'native_event', 'evt_2', 'turn_summary', 'macmini', 'bark', 'chn_1', 'B', 'bark.example.com', 'rule', 'queued', 0, NULL, '', '', NULL, ?6, ?6)`
    )
    .run(up.id, ago180, ago20, ago300, ago150, ago250);

  h.doPosts.length = 0;
  h.queueMessages.length = 0;

  await worker.scheduled({}, h.env, h.execCtx);
  await h.flush();

  // Verify ①: child woken to queued and hub.wake dispatched via DO
  assert.equal(h.db.sqlite.prepare("SELECT status FROM runs WHERE id = ?1").get(child.id).status, "queued");
  assert.ok(
    h.doPosts.some((p) => p.pathname === "/internal/wake" && p.body?.node_id === "macmini"),
    "Cron must dispatch hub.wake for rescued orphan waiting run"
  );

  // Verify ②: macmini reaped to offline + node.status broadcast; mbp still draining; fresh-node still online
  assert.equal(h.db.sqlite.prepare("SELECT status FROM nodes WHERE id = 'macmini'").get().status, "offline");
  assert.equal(h.db.sqlite.prepare("SELECT status FROM nodes WHERE id = 'mbp'").get().status, "draining");
  assert.equal(h.db.sqlite.prepare("SELECT status FROM nodes WHERE id = 'fresh-node'").get().status, "online");
  assert.ok(
    h.doPosts.some(
      (p) =>
        p.pathname === "/internal/broadcast-node" &&
        p.body?.node?.id === "macmini" &&
        p.body?.node?.status === "offline"
    ),
    "Cron must broadcast node.status for reaped stale online node"
  );

  // Verify ③: exactly dlv_stuck_run and dlv_stuck_native were re-enqueued
  const requeuedDeliveryIds = h.queueMessages
    .filter((q) => q.msg?.kind === "delivery")
    .map((q) => q.msg.delivery_id)
    .sort();
  assert.deepEqual(requeuedDeliveryIds, ["dlv_stuck_native", "dlv_stuck_run"]);

  // Running scheduled() again immediately must NOT re-storm those same deliveries (updated_at was bumped!)
  h.queueMessages.length = 0;
  await worker.scheduled({}, h.env, h.execCtx);
  await h.flush();
  assert.deepEqual(
    h.queueMessages.filter((q) => q.msg?.kind === "delivery"),
    [],
    "Second immediate Cron tick must not re-enqueue recently bumped deliveries"
  );

  // Direct unit check on exported helpers
  const reapedAgain = await reapStaleOnlineNodes(h.db, 180);
  assert.equal(reapedAgain.length, 0);
  const requeuedAgain = await requeueStuckDeliveries(h.db, h.env, { stuckAfterSec: 120 });
  assert.equal(requeuedAgain.requeuedIds.length, 0);
});

// ---------------------------------------------------------------------------
// 3. D2-B: DO Graceful Degradation (post-D1-commit DO failure NEVER turns into HTTP 500)
// ---------------------------------------------------------------------------

test("DO transient errors after D1 commit never convert write APIs into HTTP 500 and emit structured diagnostics", async () => {
  const loggedErrors = [];
  const origConsoleError = console.error;
  console.error = (...args) => {
    loggedErrors.push(args.map((a) => String(a)).join(" "));
  };

  try {
    const h = createWorkerHarness({
      doFetchHandler: async (pathname) => {
        if (pathname === "/internal/wake") {
          throw new Error("Simulated DO network reset");
        }
        return new Response("DO internal outage", { status: 503 });
      }
    });
    const { adminTok } = await seedAdminAndNodes(h);

    // 1. POST /api/v1/runs -> D1 committed, DO wake throws -> MUST still return 202!
    const createRes = await h.callApi("POST", "/api/v1/runs", adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "DO outage resilience test"
    });
    assert.equal(createRes.status, 202, `POST /runs must degrade gracefully, got ${createRes.status}: ${createRes.text}`);
    const runId = createRes.json.run.id;
    const threadId = createRes.json.run.thread_id;

    // 2. PATCH /api/v1/runs/:id -> D1 committed, DO broadcast returns 503 -> MUST still return 200!
    const patchRes = await h.callApi("PATCH", `/api/v1/runs/${runId}`, adminTok, {
      effort: "high"
    });
    assert.equal(patchRes.status, 200, `PATCH /runs/:id must degrade gracefully, got ${patchRes.status}`);

    // 3. POST /api/v1/runs/:id/cancel -> D1 committed, DO abort/broadcast returns 503 -> MUST still return 200!
    const cancelRes = await h.callApi("POST", `/api/v1/runs/${runId}/cancel`, adminTok, {});
    assert.equal(cancelRes.status, 200, `POST /runs/:id/cancel must degrade gracefully, got ${cancelRes.status}`);
    assert.equal(h.db.sqlite.prepare("SELECT status FROM runs WHERE id = ?1").get(runId).status, "cancelled");

    // 4. POST /api/v1/threads/:id/fork -> D1 committed, DO wake throws -> MUST still return 202!
    const forkRes = await h.callApi("POST", `/api/v1/threads/${threadId}/fork`, adminTok, {
      node_id: "macmini",
      workdir: "demo",
      title: "Fork despite DO failure"
    });
    assert.equal(forkRes.status, 202, `POST /threads/:id/fork must degrade gracefully, got ${forkRes.status}: ${forkRes.text}`);

    // 5. DELETE /api/v1/keys/:id -> D1 committed, DO revoke returns 503 -> MUST still return 200!
    const keyRes = await h.callApi("POST", "/api/v1/keys", adminTok, {
      name: "ephemeral-client",
      scope: "client",
      allowed_nodes: ["macmini"]
    });
    assert.equal(keyRes.status, 201);
    const delKeyRes = await h.callApi("DELETE", `/api/v1/keys/${keyRes.json.key.id}`, adminTok);
    assert.equal(delKeyRes.status, 200, `DELETE /keys/:id must degrade gracefully, got ${delKeyRes.status}`);

    await h.flush();
    assert.ok(
      loggedErrors.some((line) => line.includes("bestEffortDoPost")),
      "DO failures must emit structured diagnostic error logs"
    );
  } finally {
    console.error = origConsoleError;
  }
});

// ---------------------------------------------------------------------------
// 4. D2-B: Zero-Downtime v1/v2 Crypto Key Ring + Undecryptable Secret Full Overwrite
// ---------------------------------------------------------------------------

test("webhook-crypto v1/v2 key ring supports zero-downtime rotation and patchNotifyChannel allows full overwrite of undecryptable secrets", async () => {
  const keyV1 = "old-rotation-key-v1-secret-material";
  const keyV2 = "new-rotation-key-v2-secret-material";
  const keyV3 = "future-rotation-key-v3-secret-material";

  // 1. Produce a legacy v1: ciphertext using keyV1 (exact v1 AES-GCM format: `v1:<iv>:<ct>`)
  const v2Encrypted = await encryptWebhookConfig(keyV1, {
    url: "https://hooks.example.com/v1-hook",
    key: "bearer_v1"
  });
  assert.ok(v2Encrypted.ciphertext.startsWith("v2:"), "Fresh encryptions must use v2: prefix");
  const legacyV1Ciphertext = v2Encrypted.ciphertext.replace(/^v2:/, "v1:");

  // 2. During rotation window (primary=keyV2, prev=keyV1): reading legacy v1: falls back to prev cleanly!
  const rotationRing = getEnvKeyRing({
    WEBHOOK_ENCRYPTION_KEY: keyV2,
    WEBHOOK_ENCRYPTION_KEY_PREV: keyV1
  });
  const decLegacy = await decryptWebhookConfig(rotationRing, legacyV1Ciphertext);
  assert.deepEqual(decLegacy, {
    url: "https://hooks.example.com/v1-hook",
    key: "bearer_v1"
  });

  // New writes under rotationRing produce v2: encrypted with primary (keyV2), readable without prev!
  const freshV2 = await encryptJsonSecret(rotationRing, { token: "fresh-v2-secret" });
  assert.ok(freshV2.startsWith("v2:"));
  const decFreshPrimaryOnly = await decryptJsonSecret(keyV2, freshV2);
  assert.deepEqual(decFreshPrimaryOnly, { token: "fresh-v2-secret" });

  // 3. After prev is dropped (primary=keyV3, no prev), old keyV1 ciphertext fails closed on decrypt,
  //    AND PATCH /api/v1/notify-channels/:id allows full overwrite cleanly while rejecting partial updates!
  const h = createWorkerHarness({ encryptionKey: keyV3 });
  const { adminTok } = await seedAdminAndNodes(h);

  const staleBarkCt = await encryptJsonSecret(keyV1, {
    server_url: "https://old-bark.example.com",
    device_key: "OLD_DEV_KEY"
  });
  const staleDiscordCt = await encryptJsonSecret(keyV1, {
    webhook_url: "https://discord.com/api/webhooks/11111/old_token"
  });
  const now = new Date().toISOString();
  h.db.sqlite
    .prepare(
      `INSERT INTO notification_channels (
         id, kind, name, target_host, config_ciphertext,
         enabled, discord_transport, discord_app_id, created_at, updated_at
       ) VALUES
         ('chn_staleBark01', 'bark', 'Stale Bark 1', 'old-bark.example.com', ?1, 1, 'webhook', NULL, ?3, ?3),
         ('chn_staleBark02', 'bark', 'Stale Bark 2', 'old-bark.example.com', ?1, 1, 'webhook', NULL, ?3, ?3),
         ('chn_staleDisc01', 'discord', 'Stale Discord', 'discord.com', ?2, 1, 'webhook', NULL, ?3, ?3)`
    )
    .run(staleBarkCt, staleDiscordCt, now);

  // Partial Bark update (only server_url without device_key) on undecryptable row -> 400 (cannot merge!)
  const badPartialBark = await h.callApi("PATCH", "/api/v1/notify-channels/chn_staleBark01", adminTok, {
    server_url: "https://new-bark.example.com"
  });
  assert.equal(badPartialBark.status, 400, "Partial patch on undecryptable Bark secret must fail with 400");

  // Full Bark overwrite with explicit server_url + device_key -> 200 and re-encrypted under keyV3!
  const okFullBark1 = await h.callApi("PATCH", "/api/v1/notify-channels/chn_staleBark01", adminTok, {
    name: "Recovered Bark 1",
    server_url: "https://new-bark.example.com",
    device_key: "NEW_DEV_KEY_1"
  });
  assert.equal(okFullBark1.status, 200, okFullBark1.text);
  assert.equal(okFullBark1.json.channel.target_host, "new-bark.example.com");
  const bark1Row = h.db.sqlite
    .prepare("SELECT config_ciphertext FROM notification_channels WHERE id = 'chn_staleBark01'")
    .get();
  assert.ok(bark1Row.config_ciphertext.startsWith("v2:"));
  assert.deepEqual(await decryptJsonSecret(keyV3, bark1Row.config_ciphertext), {
    kind: "bark",
    server_url: "https://new-bark.example.com",
    device_key: "NEW_DEV_KEY_1"
  });

  // Full Bark overwrite with embedded device_key in server_url -> 200!
  const okFullBark2 = await h.callApi("PATCH", "/api/v1/notify-channels/chn_staleBark02", adminTok, {
    server_url: "https://new-bark2.example.com/EMBEDDED_KEY_99/"
  });
  assert.equal(okFullBark2.status, 200, okFullBark2.text);
  const bark2Row = h.db.sqlite
    .prepare("SELECT config_ciphertext FROM notification_channels WHERE id = 'chn_staleBark02'")
    .get();
  assert.deepEqual(await decryptJsonSecret(keyV3, bark2Row.config_ciphertext), {
    kind: "bark",
    server_url: "https://new-bark2.example.com",
    device_key: "EMBEDDED_KEY_99"
  });

  // Full Discord webhook overwrite -> 200 and re-encrypted under keyV3!
  const okFullDiscord = await h.callApi("PATCH", "/api/v1/notify-channels/chn_staleDisc01", adminTok, {
    webhook_url: "https://discord.com/api/webhooks/22222/new_rotated_token"
  });
  assert.equal(okFullDiscord.status, 200, okFullDiscord.text);
  const discRow = h.db.sqlite
    .prepare("SELECT config_ciphertext FROM notification_channels WHERE id = 'chn_staleDisc01'")
    .get();
  assert.deepEqual(await decryptJsonSecret(keyV3, discRow.config_ciphertext), {
    kind: "discord",
    transport: "webhook",
    webhook_url: "https://discord.com/api/webhooks/22222/new_rotated_token"
  });
});
