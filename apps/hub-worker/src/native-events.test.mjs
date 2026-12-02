import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !specifier.endsWith(".ts") &&
      !specifier.endsWith(".js") &&
      context.parentURL?.startsWith("file://")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const candidate = path.resolve(parentDir, `${specifier}.ts`);
      if (fs.existsSync(candidate)) {
        return nextResolve(`${specifier}.ts`, context);
      }
    }
    return nextResolve(specifier, context);
  }
});

const { computeAttentionState, createNativeEvent } = await import("./domains/native-activity/repo.ts");
const { listNodes, patchNode } = await import("./domains/nodes/repo.ts");
const { computeAggregateNotifyStatus, enqueueRunNotificationIfNeeded } = await import(
  "./domains/notifications/repo.ts"
);
const { getRunById, listRuns } = await import("./domains/runs/repo.ts");

const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");

function createControlPlaneDb({
  nodes = [],
  keys = [],
  routes = [],
  webPushSubscriptions = [],
  runs = []
} = {}) {
  const sqlite = new DatabaseSync(":memory:");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }

  const now = "2026-11-18T00:00:00.000Z";
  for (const n of nodes) {
    sqlite
      .prepare(
        `INSERT INTO nodes (
           id, display_name, os, arch, version, capabilities_json, workspaces_json,
           status, max_concurrency, active_runs_count, last_seen_at, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`
      )
      .run(
        n.id,
        n.display_name ?? n.id,
        n.os ?? "darwin",
        n.arch ?? "arm64",
        n.version ?? "0.2.0",
        n.capabilities_json ?? "{}",
        n.workspaces_json ?? "[]",
        n.status ?? "online",
        n.max_concurrency ?? 4,
        n.active_runs_count ?? 0,
        n.last_seen_at ?? null,
        n.created_at ?? now,
        n.updated_at ?? now
      );
  }

  for (const k of keys) {
    sqlite
      .prepare(
        `INSERT INTO api_keys (
           id, name, scope, bound_node_id, key_prefix, key_sha256, allowed_nodes_json,
           allowed_board_prefixes_json, allow_unsandboxed, max_depth_limit,
           notify_webhook_ciphertext, notify_webhook_host, revoked_at, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, '[]', 1, 2, ?8, ?9, ?10, ?11)`
      )
      .run(
        k.id,
        k.name ?? k.id,
        k.scope ?? "client",
        k.bound_node_id ?? null,
        k.key_prefix ?? `ahub_${k.id}`,
        k.key_sha256 ?? `sha_${k.id}`,
        k.allowed_nodes_json ?? "[]",
        k.notify_webhook_ciphertext ?? "",
        k.notify_webhook_host ?? "",
        k.revoked_at ?? null,
        k.created_at ?? now
      );
  }

  for (const r of routes) {
    sqlite
      .prepare(
        `INSERT INTO notification_routes (
           id, name, node_id, project_match, channel_kind, channel_id, event_filter_json, enabled, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)`
      )
      .run(
        r.id,
        r.name ?? r.id,
        r.node_id ?? "",
        r.project_match ?? "",
        r.channel_kind ?? "bot_webhook",
        r.channel_id,
        r.event_filter_json ?? '["run_needs_approval","run_failed","run_done","run_cancelled"]',
        r.enabled ?? 1,
        r.created_at ?? now
      );
  }

  for (const s of webPushSubscriptions) {
    sqlite
      .prepare(
        `INSERT INTO web_push_subscriptions (
           id, label, endpoint_sha256, endpoint_host, subscription_ciphertext,
           node_filter_json, event_filter_json, enabled, failure_count,
           last_sent_at, last_error_code, last_error_message, created_at, updated_at, revoked_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, NULL, '', '', ?9, ?9, ?10)`
      )
      .run(
        s.id,
        s.label ?? s.id,
        s.endpoint_sha256 ?? `sha_${s.id}`,
        s.endpoint_host ?? "fcm.googleapis.com",
        s.subscription_ciphertext ?? "v2:iv:ct",
        s.node_filter_json ?? "[]",
        s.event_filter_json ?? '["run_needs_approval","run_failed","native_interaction_needed"]',
        s.enabled ?? 1,
        s.created_at ?? now,
        s.revoked_at ?? null
      );
  }

  for (const run of runs) {
    const threadId = run.thread_id ?? "thr_1";
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO threads (id, title, node_id, workdir, project_key, agent, sort_order, created_at, updated_at)
         VALUES (?1, 'Thread', ?2, ?3, 'demo', ?4, 100, ?5, ?5)`
      )
      .run(threadId, run.node_id ?? "macmini", run.workdir ?? "/workspace/demo", run.agent ?? "agy", now);

    sqlite
      .prepare(
        `INSERT INTO runs (
           id, thread_id, root_run_id, parent_run_id, depth, max_depth, node_id, workdir, agent,
           model, effort, sandbox, timeout_sec, prompt, status, priority_order,
           resolved_model, resolved_effort, native_session_id, remote_control_url,
           summary, output_md, output_bytes, error_code, error_message,
           notify_policy_json, notify_status, created_by_key_id,
           lease_expires_at, started_at, finished_at, duration_ms, created_at, updated_at
         ) VALUES (
           ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9,
           ?10, ?11, ?12, ?13, ?14, ?15, ?16,
           ?17, ?18, ?19, ?20,
           ?21, ?22, ?23, ?24, ?25,
           ?26, ?27, ?28,
           ?29, ?30, ?31, ?32, ?33, ?34
         )`
      )
      .run(
        run.id,
        threadId,
        run.root_run_id ?? run.id,
        run.parent_run_id ?? null,
        run.depth ?? 0,
        run.max_depth ?? 1,
        run.node_id ?? "macmini",
        run.workdir ?? "/workspace/demo",
        run.agent ?? "agy",
        run.model ?? "",
        run.effort ?? "",
        run.sandbox ?? 1,
        run.timeout_sec ?? 900,
        run.prompt ?? "hello",
        run.status ?? "done",
        run.priority_order ?? 100,
        run.resolved_model ?? "",
        run.resolved_effort ?? "",
        run.native_session_id ?? null,
        run.remote_control_url ?? "",
        run.summary ?? "ok",
        run.output_md ?? "ok",
        run.output_bytes ?? 2,
        run.error_code ?? "",
        run.error_message ?? "",
        run.notify_policy_json ?? '{"target":"none"}',
        run.notify_status ?? "none",
        run.created_by_key_id ?? null,
        run.lease_expires_at ?? null,
        run.started_at ?? null,
        run.finished_at ?? null,
        run.duration_ms ?? 10,
        run.created_at ?? now,
        run.updated_at ?? now
      );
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

test("patchNode updates display_name, status, and max_concurrency without retired default_notify_* fields", async () => {
  const db = createControlPlaneDb({
    nodes: [{ id: "macmini", display_name: "Mac mini", status: "online", max_concurrency: 2 }]
  });

  const updated = await patchNode(db, "macmini", {
    displayName: "Mac Mini Prod",
    status: "draining",
    maxConcurrency: 6
  });
  assert.equal(updated.display_name, "Mac Mini Prod");
  assert.equal(updated.status, "draining");
  assert.equal(updated.max_concurrency, 6);
  assert.equal("default_notify_key_id" in updated, false);
  assert.equal("default_notify_events" in updated, false);
});

test("createNativeEvent routes via notification_routes (Track 2), deduplicates, redacts, and fails closed when bound key is revoked", async () => {
  const queued = [];
  const env = {
    GROK_WEBHOOK_URL: "https://global.example.com/must-not-be-used",
    NOTIFY_QUEUE: {
      async send(msg) {
        queued.push(msg);
      }
    }
  };
  const db = createControlPlaneDb({
    nodes: [{ id: "macmini_default" }, { id: "macmini" }, { id: "mbp" }],
    keys: [
      {
        id: "key_bot_1",
        name: "bot-1",
        scope: "client",
        allowed_nodes_json: '["macmini","macmini_default"]',
        notify_webhook_ciphertext: "v2:iv:ct",
        notify_webhook_host: "hooks.x.ai"
      }
    ],
    routes: [
      {
        id: "nrt_controlled_only",
        name: "controlled-only",
        node_id: "macmini_default",
        project_match: "",
        channel_kind: "bot_webhook",
        channel_id: "key_bot_1",
        event_filter_json: '["run_needs_approval","run_failed","run_done","run_cancelled"]'
      },
      {
        id: "nrt_native_optin",
        name: "native-opt-in",
        node_id: "macmini",
        project_match: "",
        channel_kind: "bot_webhook",
        channel_id: "key_bot_1",
        event_filter_json: JSON.stringify([
          "run_needs_approval",
          "run_failed",
          "run_done",
          "run_cancelled",
          "native_interaction_needed",
          "native_turn_summary",
          "native_progress"
        ])
      }
    ]
  });

  // 0. Controlled-run-only route does NOT push native_event to Bot
  const defaultSkip = await createNativeEvent(db, env, "macmini_default", {
    eventId: "claude:sess_def:Notification:00001111",
    agent: "claude",
    eventKind: "interaction_needed",
    nativeSessionId: "sess_def",
    workdir: "/workspace/demo",
    title: "Default should stay in ahub only",
    summary: "No Bot push without matching native route",
    source: "claude-hook"
  });
  assert.equal(defaultSkip.deduplicated, false);
  assert.equal(defaultSkip.event.notify_status, "skipped");
  assert.equal(defaultSkip.event.notify_error, "NO_MATCHING_CHANNELS");
  assert.equal(defaultSkip.event.attention_state, "open");
  assert.equal(queued.length, 0);

  // 1. Matching route -> creates Track 2 (rule) delivery & queues once, redacts summary, second call deduplicates
  const first = await createNativeEvent(db, env, "macmini", {
    eventId: "claude:sess_1:Notification:abcdef",
    agent: "claude",
    eventKind: "interaction_needed",
    nativeSessionId: "sess_1",
    workdir: "/workspace/demo",
    title: "Need confirmation token=raw_title_secret",
    summary: "Approve command using ahub_cli_rawtoken12345",
    source: "claude-hook"
  });
  assert.equal(first.deduplicated, false);
  assert.equal(first.event.notify_status, "queued");
  assert.equal(first.event.ack_at, null);
  assert.equal(first.event.attention_state, "open");
  assert.deepEqual(first.event.deliveries_summary, { total: 1, sent: 0, queued: 1, failed: 0 });
  assert.equal(first.event.title.includes("raw_title_secret"), false);
  assert.equal(first.event.summary.includes("rawtoken12345"), false);
  assert.equal(first.event.summary.includes("ahub_cli_[REDACTED]"), true);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].kind, "delivery");
  const dlv0 = db.sqlite
    .prepare("SELECT * FROM notification_deliveries WHERE id = ?1")
    .get(queued[0].delivery_id);
  assert.equal(dlv0.source_kind, "native_event");
  assert.equal(dlv0.source_id, first.event.id);
  assert.equal(dlv0.channel_kind, "bot_webhook");
  assert.equal(dlv0.route_mode, "rule");

  const dup = await createNativeEvent(db, env, "macmini", {
    eventId: "claude:sess_1:Notification:abcdef",
    agent: "claude",
    eventKind: "interaction_needed",
    nativeSessionId: "sess_1",
    workdir: "/workspace/demo",
    title: "Need confirmation",
    summary: "Duplicate payload",
    source: "claude-hook"
  });
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.event.id, first.event.id);
  assert.equal(queued.length, 1);

  const grokEv = await createNativeEvent(db, env, "macmini", {
    eventId: "grok:sess_g1:Stop:1234567890",
    agent: "grok",
    eventKind: "turn_summary",
    nativeSessionId: "sess_g1",
    workdir: "/workspace/demo",
    title: "Grok 会话总结",
    summary: "Completed task cleanly",
    source: "grok-hook"
  });
  assert.equal(grokEv.deduplicated, false);
  assert.equal(grokEv.event.agent, "grok");
  assert.equal(grokEv.event.attention_state, null);
  assert.equal(grokEv.event.notify_status, "queued");
  assert.equal(queued.length, 2);
  assert.equal(queued[1].kind, "delivery");

  const grokDup = await createNativeEvent(db, env, "macmini", {
    eventId: "grok:sess_g1:Stop:1234567890",
    agent: "grok",
    eventKind: "turn_summary",
    nativeSessionId: "sess_g1",
    workdir: "/workspace/demo",
    title: "Grok 会话总结",
    summary: "Completed task cleanly",
    source: "grok-hook"
  });
  assert.equal(grokDup.deduplicated, true);
  assert.equal(grokDup.event.id, grokEv.event.id);
  assert.equal(queued.length, 2);

  // 2. Node with no routes and no Web Push -> skipped (NO_MATCHING_CHANNELS), never uses retired global_legacy
  const unbound = await createNativeEvent(db, env, "mbp", {
    eventId: "codex:t1:turn1:turn_summary",
    agent: "codex",
    eventKind: "turn_summary",
    nativeSessionId: "t1",
    workdir: "/workspace/app",
    title: "",
    summary: "Done",
    source: "codex-notify"
  });
  assert.equal(unbound.event.notify_status, "skipped");
  assert.equal(unbound.event.notify_error, "NO_MATCHING_CHANNELS");
  assert.equal(queued.length, 2);

  // 3. Revoked route target key -> Fail-Closed records failed delivery (CHANNEL_UNBOUND_OR_REVOKED), zero enqueue
  db.sqlite
    .prepare("UPDATE api_keys SET revoked_at = '2026-11-17T10:00:00.000Z' WHERE id = 'key_bot_1'")
    .run();
  const revoked = await createNativeEvent(db, env, "macmini", {
    eventId: "claude:sess_1:Stop:fedcba987654",
    agent: "claude",
    eventKind: "turn_summary",
    nativeSessionId: "sess_1",
    workdir: "/workspace/demo",
    title: "",
    summary: "Finished",
    source: "claude-hook"
  });
  assert.equal(revoked.event.notify_status, "failed");
  assert.equal(revoked.event.notify_error, "CHANNEL_UNBOUND_OR_REVOKED");
  assert.deepEqual(revoked.event.deliveries_summary, { total: 1, sent: 0, queued: 0, failed: 1 });
  assert.equal(queued.length, 2);
});

test("createNativeEvent delivers to Web Push when node has no route", async () => {
  const queued = [];
  const env = {
    NOTIFY_QUEUE: {
      async send(msg) {
        queued.push(msg);
      }
    }
  };
  const db = createControlPlaneDb({
    nodes: [{ id: "mbp" }],
    webPushSubscriptions: [
      {
        id: "wps_01MBP",
        label: "MacBook Chrome",
        endpoint_host: "fcm.googleapis.com",
        node_filter_json: '["mbp"]',
        event_filter_json: '["native_interaction_needed"]',
        enabled: 1
      },
      {
        id: "wps_02OTHER",
        label: "MacMini Safari",
        endpoint_host: "web.push.apple.com",
        node_filter_json: '["macmini"]',
        event_filter_json: '["native_interaction_needed"]',
        enabled: 1
      }
    ]
  });

  const res = await createNativeEvent(db, env, "mbp", {
    eventId: "claude:sess_wp:Notification:11112222",
    agent: "claude",
    eventKind: "interaction_needed",
    nativeSessionId: "sess_wp",
    workdir: "/workspace/demo",
    title: "Confirm push",
    summary: "Allow push?",
    source: "claude-hook"
  });
  assert.equal(res.event.notify_status, "queued");
  assert.equal(res.event.notify_error, "");
  assert.deepEqual(res.event.deliveries_summary, { total: 1, sent: 0, queued: 1, failed: 0 });
  assert.equal(queued.length, 1);
  assert.equal(queued[0].kind, "delivery");
  const dlv = db.sqlite
    .prepare("SELECT * FROM notification_deliveries WHERE id = ?1")
    .get(queued[0].delivery_id);
  assert.equal(dlv.channel_kind, "web_push");
  assert.equal(dlv.channel_id, "wps_01MBP");
  assert.equal(dlv.route_mode, "web_push");
});

test("enqueueRunNotificationIfNeeded enforces strict 3-track routing (key / rule / web_push), zero global_legacy, and depth>=1 guard", async () => {
  const queued = [];
  const env = {
    GROK_WEBHOOK_URL: "https://global.example.com/must-not-bypass",
    WEBHOOK_URL: "https://legacy.example.com/must-not-bypass",
    NOTIFY_QUEUE: {
      async send(msg) {
        queued.push(msg);
      }
    }
  };
  const db = createControlPlaneDb({
    nodes: [{ id: "macmini" }, { id: "mbp" }],
    keys: [
      {
        id: "key_bot_1",
        name: "bot-1",
        scope: "client",
        notify_webhook_ciphertext: "v2:iv:ct",
        notify_webhook_host: "hooks.x.ai"
      },
      {
        id: "key_bot_2",
        name: "bot-2",
        scope: "client",
        notify_webhook_ciphertext: "v2:iv:ct",
        notify_webhook_host: "hooks.x.ai"
      },
      {
        id: "key_admin_1",
        name: "ops-admin",
        scope: "admin",
        notify_webhook_ciphertext: ""
      }
    ],
    routes: [
      {
        id: "nrt_macmini_bot1",
        name: "macmini bot 1",
        node_id: "macmini",
        project_match: "",
        channel_kind: "bot_webhook",
        channel_id: "key_bot_1",
        event_filter_json: '["run_needs_approval","run_failed","run_done","run_cancelled"]'
      }
    ]
  });

  const baseRun = {
    id: "run_web_1",
    thread_id: "thr_1",
    root_run_id: "run_web_1",
    parent_run_id: null,
    depth: 0,
    node_id: "macmini",
    workdir: "/workspace/demo",
    agent: "agy",
    status: "done",
    created_by_key_id: null,
    notify_policy_json: JSON.stringify({ target: "none" })
  };

  const insertRunRow = (r) => {
    db.sqlite
      .prepare(
        `INSERT OR IGNORE INTO threads (id, title, node_id, workdir, project_key, agent, sort_order, created_at, updated_at)
         VALUES ('thr_1', 'T', 'macmini', '/workspace/demo', 'demo', 'agy', 100, '2026-11-18T00:00:00.000Z', '2026-11-18T00:00:00.000Z')`
      )
      .run();
    db.sqlite
      .prepare(
        `INSERT OR REPLACE INTO runs (
           id, thread_id, root_run_id, parent_run_id, depth, max_depth, node_id, workdir, agent,
           model, effort, sandbox, timeout_sec, prompt, status, priority_order,
           resolved_model, resolved_effort, native_session_id, remote_control_url,
           summary, output_md, output_bytes, error_code, error_message,
           notify_policy_json, notify_status, created_by_key_id,
           created_at, updated_at
         ) VALUES (
           ?1, 'thr_1', ?1, NULL, ?2, 1, ?3, '/workspace/demo', 'agy',
           '', '', 1, 900, 'p', ?4, 100,
           '', '', NULL, '',
           'ok', 'ok', 2, '', '',
           ?5, 'none', ?6,
           '2026-11-18T00:00:00.000Z', '2026-11-18T00:00:00.000Z'
         )`
      )
      .run(r.id, r.depth, r.node_id, r.status, r.notify_policy_json, r.created_by_key_id);
  };

  // Root Web run with target="none" -> matches Track 2 (rule) on macmini!
  insertRunRow(baseRun);
  const sentRoot = await enqueueRunNotificationIfNeeded(db, env, baseRun, "done");
  assert.equal(sentRoot, true);
  assert.equal(queued.length, 1);
  const dlvRoot = db.sqlite
    .prepare("SELECT * FROM notification_deliveries WHERE id = ?1")
    .get(queued[0].delivery_id);
  assert.equal(dlvRoot.route_mode, "rule");
  assert.equal(dlvRoot.channel_kind, "bot_webhook");
  assert.equal(dlvRoot.channel_id, "key_bot_1");

  // Client key run with target="none" -> Track 1 disabled, Track 2 (rule) independent and still matches!
  const cliNoneRun = { ...baseRun, id: "run_client_rule_1", created_by_key_id: "key_bot_2" };
  insertRunRow(cliNoneRun);
  const sentClientRule = await enqueueRunNotificationIfNeeded(db, env, cliNoneRun, "done");
  assert.equal(sentClientRule, true);
  assert.equal(queued.length, 2);
  const dlvCliRule = db.sqlite
    .prepare("SELECT * FROM notification_deliveries WHERE id = ?1")
    .get(queued[1].delivery_id);
  assert.equal(dlvCliRule.route_mode, "rule");
  assert.equal(dlvCliRule.channel_id, "key_bot_1");

  // Client key run with explicit --notify grok on same key as Track 2 rule -> deduplicated with key > rule precedence!
  const cliSameKeyRun = {
    ...baseRun,
    id: "run_bot_dedup_1",
    created_by_key_id: "key_bot_1",
    notify_policy_json: JSON.stringify({ target: "grok" })
  };
  insertRunRow(cliSameKeyRun);
  const sentDedup = await enqueueRunNotificationIfNeeded(db, env, cliSameKeyRun, "done");
  assert.equal(sentDedup, true);
  assert.equal(queued.length, 3);
  const dlvDedup = db.sqlite
    .prepare("SELECT * FROM notification_deliveries WHERE id = ?1")
    .get(queued[2].delivery_id);
  assert.equal(dlvDedup.route_mode, "key");
  assert.equal(dlvDedup.channel_id, "key_bot_1");

  // Admin key run with explicit target="grok" on mbp (no rule, admin key has no webhook) -> Fail-Closed! NEVER global_legacy!
  const adminExplicitUnbound = {
    ...baseRun,
    id: "run_admin_explicit_unbound",
    node_id: "mbp",
    created_by_key_id: "key_admin_1",
    notify_policy_json: JSON.stringify({ target: "grok" })
  };
  insertRunRow(adminExplicitUnbound);
  const sentAdminExplicit = await enqueueRunNotificationIfNeeded(db, env, adminExplicitUnbound, "done");
  assert.equal(sentAdminExplicit, false);
  assert.equal(queued.length, 3);
  const failedAdminDlv = db.sqlite
    .prepare("SELECT * FROM notification_deliveries WHERE source_id = ?1")
    .get("run_admin_explicit_unbound");
  assert.equal(failedAdminDlv.status, "failed");
  assert.equal(failedAdminDlv.error_code, "CHANNEL_UNBOUND_OR_REVOKED");
  assert.equal(failedAdminDlv.route_mode, "key");
  assert.equal(
    db.sqlite.prepare("SELECT notify_status FROM runs WHERE id = 'run_admin_explicit_unbound'").get().notify_status,
    "failed"
  );

  // Child run (depth=1) with target="none" -> skipped (no Track 2 / Track 3 child notification storm)
  const childRun = { ...baseRun, id: "run_child_1", depth: 1 };
  insertRunRow(childRun);
  const sentChild = await enqueueRunNotificationIfNeeded(db, env, childRun, "done");
  assert.equal(sentChild, false);
  assert.equal(queued.length, 3);

  // Unrouted node mbp with target="none" -> skipped
  const unroutedRun = { ...baseRun, id: "run_unbound_1", node_id: "mbp" };
  insertRunRow(unroutedRun);
  const sentUnrouted = await enqueueRunNotificationIfNeeded(db, env, unroutedRun, "done");
  assert.equal(sentUnrouted, false);
  assert.equal(queued.length, 3);

  // Now add an active admin Web Push subscription listening to run_needs_approval & run_failed on mbp
  db.sqlite
    .prepare(
      `INSERT INTO web_push_subscriptions (
         id, label, endpoint_sha256, endpoint_host, subscription_ciphertext,
         node_filter_json, event_filter_json, enabled, failure_count,
         last_sent_at, last_error_code, last_error_message, created_at, updated_at, revoked_at
       ) VALUES (
         'wps_admin_1', 'Admin Browser', 'sha_wps_admin_1', 'fcm.googleapis.com', 'v2:iv:ct',
         '["mbp"]', '["run_needs_approval","run_failed"]', 1, 0,
         NULL, '', '', '2026-11-18T00:00:00.000Z', '2026-11-18T00:00:00.000Z', NULL
       )`
    )
    .run();

  // depth=0 target="none" on mbp: done silent, needs_approval & failed deliver to Track 3 (web_push)
  const mbpDone = { ...baseRun, id: "run_mbp_done", node_id: "mbp", created_by_key_id: "key_bot_2", status: "done" };
  insertRunRow(mbpDone);
  assert.equal(await enqueueRunNotificationIfNeeded(db, env, mbpDone, "done"), false);

  const mbpApproval = {
    ...baseRun,
    id: "run_mbp_approval",
    node_id: "mbp",
    created_by_key_id: "key_bot_2",
    status: "needs_approval"
  };
  insertRunRow(mbpApproval);
  assert.equal(await enqueueRunNotificationIfNeeded(db, env, mbpApproval, "needs_approval"), true);
  assert.equal(queued.length, 4);
  const dlvWp = db.sqlite
    .prepare("SELECT * FROM notification_deliveries WHERE id = ?1")
    .get(queued[3].delivery_id);
  assert.equal(dlvWp.channel_kind, "web_push");
  assert.equal(dlvWp.route_mode, "web_push");

  // depth >= 1 stays silent on Track 3 (web_push) & Track 2 (rule)
  const depth1Fail = {
    ...baseRun,
    id: "run_depth1_mbp_fail",
    node_id: "mbp",
    depth: 1,
    created_by_key_id: "key_admin_1",
    status: "failed"
  };
  insertRunRow(depth1Fail);
  assert.equal(await enqueueRunNotificationIfNeeded(db, env, depth1Fail, "failed"), false);
  assert.equal(queued.length, 4);
});

test("computeAttentionState handles acked, same-ms ULID supersession, empty session, stale, and open", () => {
  const nowMs = Date.parse("2026-11-18T12:00:00.000Z");

  assert.equal(
    computeAttentionState(
      {
        id: "evt_01A",
        node_id: "macmini",
        agent: "claude",
        event_kind: "turn_summary",
        native_session_id: "sess_1",
        ack_at: null,
        created_at: "2026-11-18T11:00:00.000Z"
      },
      [],
      nowMs
    ),
    null
  );

  assert.equal(
    computeAttentionState(
      {
        id: "evt_01A",
        node_id: "macmini",
        agent: "claude",
        event_kind: "interaction_needed",
        native_session_id: "sess_1",
        ack_at: "2026-11-18T11:30:00.000Z",
        created_at: "2026-11-18T11:00:00.000Z"
      },
      [
        {
          id: "evt_01B",
          node_id: "macmini",
          agent: "claude",
          native_session_id: "sess_1",
          created_at: "2026-11-18T11:00:00.000Z"
        }
      ],
      nowMs
    ),
    "acked"
  );

  assert.equal(
    computeAttentionState(
      {
        id: "evt_01AAA",
        node_id: "macmini",
        agent: "claude",
        event_kind: "interaction_needed",
        native_session_id: "sess_1",
        ack_at: null,
        created_at: "2026-11-18T11:00:00.000Z"
      },
      [
        {
          id: "evt_01AAB",
          node_id: "macmini",
          agent: "claude",
          native_session_id: "sess_1",
          created_at: "2026-11-18T11:00:00.000Z"
        }
      ],
      nowMs
    ),
    "superseded"
  );

  assert.equal(
    computeAttentionState(
      {
        id: "evt_01AAA",
        node_id: "macmini",
        agent: "claude",
        event_kind: "interaction_needed",
        native_session_id: "",
        ack_at: null,
        created_at: "2026-11-18T11:00:00.000Z"
      },
      [
        {
          id: "evt_01AAB",
          node_id: "macmini",
          agent: "claude",
          native_session_id: "",
          created_at: "2026-11-18T11:05:00.000Z"
        }
      ],
      nowMs
    ),
    "open"
  );

  assert.equal(
    computeAttentionState(
      {
        id: "evt_01OLD",
        node_id: "macmini",
        agent: "claude",
        event_kind: "interaction_needed",
        native_session_id: "sess_old",
        ack_at: null,
        created_at: "2026-11-17T11:59:59.999Z"
      },
      [],
      nowMs
    ),
    "stale"
  );

  assert.equal(
    computeAttentionState(
      {
        id: "evt_01FRESH",
        node_id: "macmini",
        agent: "claude",
        event_kind: "interaction_needed",
        native_session_id: "sess_fresh",
        ack_at: null,
        created_at: "2026-11-17T12:00:00.000Z"
      },
      [],
      nowMs
    ),
    "open"
  );
});

test("computeAggregateNotifyStatus preserves Run schema compatibility and attaches deliveries_summary", async () => {
  assert.equal(computeAggregateNotifyStatus("native_event", []).notifyStatus, "skipped");
  assert.equal(computeAggregateNotifyStatus("native_event", []).notifyError, "NO_MATCHING_CHANNELS");
  assert.equal(
    computeAggregateNotifyStatus("native_event", [{ status: "failed", error_code: "CHANNEL_UNBOUND_OR_REVOKED" }])
      .notifyStatus,
    "failed"
  );
  assert.equal(
    computeAggregateNotifyStatus("native_event", [{ status: "sent" }, { status: "queued" }]).notifyStatus,
    "queued"
  );
  const partialNative = computeAggregateNotifyStatus("native_event", [
    { status: "sent" },
    { status: "failed", error_code: "PUSH_UPSTREAM_TIMEOUT" }
  ]);
  assert.equal(partialNative.notifyStatus, "partial");
  assert.deepEqual(partialNative.deliveriesSummary, { total: 2, sent: 1, queued: 0, failed: 1 });

  const mixedRun = computeAggregateNotifyStatus("run", [
    { status: "sent" },
    { status: "failed", error_code: "PUSH_UPSTREAM_TIMEOUT" }
  ]);
  assert.equal(mixedRun.notifyStatus, "sent");
  assert.deepEqual(mixedRun.deliveriesSummary, { total: 2, sent: 1, queued: 0, failed: 1 });

  const db = createControlPlaneDb({
    nodes: [{ id: "macmini" }],
    runs: [{ id: "run_sum_1", notify_status: "sent" }]
  });
  const now = "2026-11-18T00:00:00.000Z";
  db.sqlite
    .prepare(
      `INSERT INTO notification_deliveries (
         id, source_kind, source_id, trigger_event, node_id,
         channel_kind, channel_id, channel_label, target_host, route_mode,
         status, attempts, http_status, error_code, error_message, sent_at, created_at, updated_at
       ) VALUES
         ('dlv_1', 'run', 'run_sum_1', 'done', 'macmini', 'bot_webhook', 'key_1', 'b1', 'hooks.x.ai', 'rule', 'sent', 1, 200, '', '', ?1, ?1, ?1),
         ('dlv_2', 'run', 'run_sum_1', 'done', 'macmini', 'web_push', 'wps_1', 'p1', 'fcm.googleapis.com', 'web_push', 'failed', 1, 500, 'PUSH_UPSTREAM_TIMEOUT', '', NULL, ?1, ?1)`
    )
    .run(now);

  const adminPrincipal = {
    kind: "api_key",
    scope: "admin",
    keyId: "key_admin",
    boundNodeId: null,
    allowedNodes: [],
    allowUnsandboxed: true,
    maxDepthLimit: 2
  };
  const single = await getRunById(db, adminPrincipal, "run_sum_1", "summary", 16384);
  assert.deepEqual(single.deliveries_summary, { total: 2, sent: 1, queued: 0, failed: 1 });
  const listed = await listRuns(db, adminPrincipal, { limit: 10 });
  assert.deepEqual(listed[0].deliveries_summary, { total: 2, sent: 1, queued: 0, failed: 1 });
});

test("listNodes never exposes retired default_notify_* metadata for admin or client principals", async () => {
  const db = createControlPlaneDb({
    nodes: [{ id: "macmini" }, { id: "mbp" }]
  });

  const adminNodes = await listNodes(db, {
    kind: "api_key",
    scope: "admin",
    keyId: "key_admin_1",
    boundNodeId: null,
    allowedNodes: [],
    allowUnsandboxed: true,
    maxDepthLimit: 2
  });
  const macAdmin = adminNodes.find((n) => n.id === "macmini");
  assert.equal("default_notify_key_id" in macAdmin, false);
  assert.equal("default_notify_events" in macAdmin, false);
  assert.equal("default_notify_valid" in macAdmin, false);

  const clientNodes = await listNodes(db, {
    kind: "api_key",
    scope: "client",
    keyId: "key_bot_1",
    boundNodeId: null,
    allowedNodes: [],
    allowUnsandboxed: false,
    maxDepthLimit: 1
  });
  const macClient = clientNodes.find((n) => n.id === "macmini");
  assert.equal("default_notify_key_id" in macClient, false);
  assert.equal("default_notify_events" in macClient, false);
});

test("createNativeEvent progress routes to native_progress push and supersedes prior interaction_needed", async () => {
  const queued = [];
  const env = {
    NOTIFY_QUEUE: {
      async send(msg) {
        queued.push(msg);
      }
    }
  };
  const db = createControlPlaneDb({
    nodes: [{ id: "macmini" }],
    webPushSubscriptions: [
      {
        id: "wps_01PROG",
        label: "Progress Push",
        endpoint_host: "fcm.googleapis.com",
        node_filter_json: '["macmini"]',
        event_filter_json: '["native_progress"]',
        enabled: 1
      }
    ]
  });

  const first = await createNativeEvent(db, env, "macmini", {
    eventId: "claude:sess_prog:Notification:11112222",
    agent: "claude",
    eventKind: "interaction_needed",
    nativeSessionId: "sess_prog",
    workdir: "~/workspace/demo",
    title: "Need confirmation",
    summary: "Proceed?",
    source: "claude-hook"
  });
  assert.equal(first.event.attention_state, "open");
  assert.equal(queued.length, 0);

  await new Promise((resolve) => setTimeout(resolve, 3));

  const prog = await createNativeEvent(db, env, "macmini", {
    eventId: "cli:sess_prog:progress:33334444",
    agent: "claude",
    eventKind: "progress",
    nativeSessionId: "sess_prog",
    workdir: "~/workspace/demo",
    title: "Stage 2/3",
    summary: "Unit suite green",
    source: "cli"
  });
  assert.equal(prog.event.event_kind, "progress");
  assert.equal(prog.event.attention_state, null);
  assert.equal(prog.event.notify_status, "queued");
  assert.equal(queued.length, 1);

  const firstRow = db.sqlite.prepare("SELECT * FROM native_events WHERE id = ?1").get(first.event.id);
  const progRow = db.sqlite.prepare("SELECT * FROM native_events WHERE id = ?1").get(prog.event.id);
  assert.equal(computeAttentionState(firstRow, [firstRow, progRow]), "superseded");
  assert.deepEqual(computeAggregateNotifyStatus("native_event", []), {
    notifyStatus: "skipped",
    notifyError: "NO_MATCHING_CHANNELS",
    deliveriesSummary: { total: 0, sent: 0, queued: 0, failed: 0 }
  });
});
