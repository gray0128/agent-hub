import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import test from "node:test";
import "../test/helpers/ts-loader.mjs";
import { createSqliteD1 } from "../test/helpers/sqlite-d1.mjs";

const { processNotifyBatch } = await import("./domains/notifications/queue.ts");
const { encryptJsonSecret, encryptWebhookConfig, decryptWebhookConfig, toBase64Url } = await import(
  "./webhook-crypto.ts"
);
const { NodeHub } = await import("./node-hub.ts");

function createRealNotifyDb(
  initialRuns = [],
  initialKeys = [],
  initialNodes = [],
  initialNativeEvents = [],
  initialDeliveries = [],
  initialWebPush = []
) {
  const db = createSqliteD1();
  const { sqlite } = db;
  const now = "2026-11-18T08:00:00.000Z";
  const runList = Array.isArray(initialRuns) ? initialRuns : [initialRuns];

  const ensureNode = (nodeId, extra = {}) => {
    if (!nodeId) return;
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO nodes (
           id, display_name, os, arch, version, capabilities_json, workspaces_json,
           status, max_concurrency, active_runs_count, last_seen_at, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`
      )
      .run(
        nodeId,
        extra.display_name ?? nodeId,
        extra.os ?? "darwin",
        extra.arch ?? "arm64",
        extra.version ?? "0.4.0",
        extra.capabilities_json ?? "{}",
        extra.workspaces_json ?? "[]",
        extra.status ?? "online",
        extra.max_concurrency ?? 4,
        extra.active_runs_count ?? 0,
        extra.last_seen_at ?? now,
        extra.created_at ?? now,
        extra.updated_at ?? now
      );
  };

  for (const n of initialNodes) {
    ensureNode(n.id, n);
  }
  for (const r of runList) {
    ensureNode(r.node_id);
  }
  for (const e of initialNativeEvents) {
    ensureNode(e.node_id);
  }
  for (const k of initialKeys) {
    if (k.bound_node_id) ensureNode(k.bound_node_id);
  }

  const insertedKeys = new Set();
  const ensureKey = (k) => {
    if (!k?.id || insertedKeys.has(k.id)) return;
    insertedKeys.add(k.id);
    const sha = k.key_sha256 ?? crypto.createHash("sha256").update(`seed:${k.id}`).digest("hex");
    sqlite
      .prepare(
        `INSERT INTO api_keys (
           id, name, scope, bound_node_id, key_prefix, key_sha256,
           allowed_nodes_json, allowed_board_prefixes_json, allow_unsandboxed, max_depth_limit,
           notify_webhook_ciphertext, notify_webhook_host, revoked_at, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`
      )
      .run(
        k.id,
        k.name ?? k.id,
        k.scope ?? "client",
        k.bound_node_id ?? null,
        k.key_prefix ?? `ahub_cli_${k.id.slice(-4)}`,
        sha,
        k.allowed_nodes_json ?? "[]",
        k.allowed_board_prefixes_json ?? "[]",
        k.allow_unsandboxed ?? 0,
        k.max_depth_limit ?? 1,
        k.notify_webhook_ciphertext ?? "",
        k.notify_webhook_host ?? "",
        k.revoked_at ?? null,
        k.created_at ?? now
      );
  };

  for (const k of initialKeys) {
    ensureKey(k);
  }
  for (const e of initialNativeEvents) {
    if (e.notify_key_id && !insertedKeys.has(e.notify_key_id)) {
      ensureKey({ id: e.notify_key_id, scope: "client", notify_webhook_ciphertext: "" });
    }
  }

  for (const r of runList) {
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO threads (
           id, title, node_id, workdir, project_key, agent, native_session_id,
           status, pinned, sort_order, last_run_id, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'active', 0, 100, ?8, ?9, ?9)`
      )
      .run(
        r.thread_id,
        r.summary ?? r.id,
        r.node_id,
        r.workdir ?? "/workspace/demo",
        "demo",
        r.agent ?? "agy",
        r.native_session_id ?? null,
        r.id,
        r.created_at ?? now
      );

    sqlite
      .prepare(
        `INSERT INTO runs (
           id, thread_id, root_run_id, parent_run_id, depth, max_depth,
           node_id, workdir, agent, model, effort, sandbox, timeout_sec, prompt,
           status, priority_order, created_by_key_id, resolved_model, resolved_effort,
           native_session_id, remote_control_url, summary, output_md, output_bytes,
           error_code, error_message, notify_policy_json, notify_status,
           lease_expires_at, started_at, finished_at, duration_ms, created_at, updated_at
         ) VALUES (
           ?1, ?2, ?3, ?4, ?5, ?6,
           ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
           ?15, ?16, ?17, ?18, ?19,
           ?20, ?21, ?22, ?23, ?24,
           ?25, ?26, ?27, ?28,
           ?29, ?30, ?31, ?32, ?33, ?34
         )`
      )
      .run(
        r.id,
        r.thread_id,
        r.root_run_id ?? r.id,
        r.parent_run_id ?? null,
        r.depth ?? 0,
        r.max_depth ?? 1,
        r.node_id,
        r.workdir ?? "/workspace/demo",
        r.agent ?? "agy",
        r.model ?? "",
        r.effort ?? "",
        r.sandbox ?? 1,
        r.timeout_sec ?? 900,
        r.prompt ?? "seed prompt",
        r.status ?? "done",
        r.priority_order ?? 100,
        r.created_by_key_id ?? null,
        r.resolved_model ?? "",
        r.resolved_effort ?? "",
        r.native_session_id ?? null,
        r.remote_control_url ?? "",
        r.summary ?? "",
        r.output_md ?? r.summary ?? "",
        r.output_bytes ?? 0,
        r.error_code ?? "",
        r.error_message ?? "",
        r.notify_policy_json ?? "{}",
        r.notify_status ?? "none",
        r.lease_expires_at ?? null,
        r.started_at ?? null,
        r.finished_at ?? null,
        r.duration_ms ?? 0,
        r.created_at ?? now,
        r.updated_at ?? now
      );
  }

  for (const e of initialNativeEvents) {
    sqlite
      .prepare(
        `INSERT INTO native_events (
           id, node_id, event_id, agent, event_kind, native_session_id,
           workdir, title, summary, source, notify_key_id, notify_status,
           notify_error, ack_at, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)`
      )
      .run(
        e.id,
        e.node_id,
        e.event_id ?? `ev:${e.id}`,
        e.agent ?? "agy",
        e.event_kind ?? "turn_summary",
        e.native_session_id ?? "",
        e.workdir ?? "/workspace/demo",
        e.title ?? "",
        e.summary ?? "",
        e.source ?? "hook",
        e.notify_key_id ?? null,
        e.notify_status ?? "none",
        e.notify_error ?? "",
        e.ack_at ?? null,
        e.created_at ?? now,
        e.updated_at ?? e.created_at ?? now
      );
  }

  for (const s of initialWebPush) {
    const endpointSha =
      s.endpoint_sha256 ?? crypto.createHash("sha256").update(`push:${s.id}`).digest("hex");
    sqlite
      .prepare(
        `INSERT INTO web_push_subscriptions (
           id, label, endpoint_sha256, endpoint_host, subscription_ciphertext,
           node_filter_json, event_filter_json, enabled, failure_count,
           last_sent_at, last_error_code, last_error_message, revoked_at, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)`
      )
      .run(
        s.id,
        s.label ?? s.id,
        endpointSha,
        s.endpoint_host ?? "127.0.0.1",
        s.subscription_ciphertext,
        s.node_filter_json ?? "[]",
        s.event_filter_json ?? '["run_needs_approval","run_failed","native_interaction_needed"]',
        s.enabled ?? 1,
        s.failure_count ?? 0,
        s.last_sent_at ?? null,
        s.last_error_code ?? "",
        s.last_error_message ?? "",
        s.revoked_at ?? null,
        s.created_at ?? now,
        s.updated_at ?? now
      );
  }

  for (const d of initialDeliveries) {
    sqlite
      .prepare(
        `INSERT INTO notification_deliveries (
           id, source_kind, source_id, trigger_event, node_id,
           channel_kind, channel_id, channel_label, target_host, route_mode,
           status, attempts, http_status, error_code, error_message,
           sent_at, created_at, updated_at, external_message_id
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)`
      )
      .run(
        d.id,
        d.source_kind,
        d.source_id,
        d.trigger_event,
        d.node_id,
        d.channel_kind,
        d.channel_id,
        d.channel_label ?? d.channel_id,
        d.target_host ?? "127.0.0.1",
        d.route_mode ?? "rule",
        d.status ?? "queued",
        d.attempts ?? 0,
        d.http_status ?? null,
        d.error_code ?? "",
        d.error_message ?? "",
        d.sent_at ?? null,
        d.created_at ?? now,
        d.updated_at ?? d.created_at ?? now,
        d.external_message_id ?? ""
      );
  }

  const makeReader = (table) => ({
    get(id) {
      return sqlite.prepare(`SELECT * FROM ${table} WHERE id = ?1`).get(id) ?? undefined;
    }
  });

  return {
    ...db,
    runs: makeReader("runs"),
    keys: makeReader("api_keys"),
    nodes: makeReader("nodes"),
    nativeEvents: makeReader("native_events"),
    deliveries: makeReader("notification_deliveries"),
    webPush: makeReader("web_push_subscriptions")
  };
}

const createMockDb = createRealNotifyDb;

function makeDeliveryRow(overrides) {
  return {
    source_kind: "run",
    trigger_event: "done",
    node_id: "macmini",
    channel_kind: "bot_webhook",
    channel_id: "key_default",
    channel_label: "bot",
    target_host: "127.0.0.1",
    route_mode: "key",
    status: "queued",
    attempts: 0,
    http_status: null,
    error_code: "",
    error_message: "",
    sent_at: null,
    created_at: "2026-11-18T08:00:00.000Z",
    updated_at: "2026-11-18T08:00:00.000Z",
    ...overrides
  };
}

test("processNotifyBatch retries HTTP 500 across attempts 1..4 and marks notify_status='failed' at attempt 5", async (t) => {
  let hits = 0;
  let lastAuthHeader = "";
  const server = http.createServer((req, res) => {
    hits += 1;
    lastAuthHeader = req.headers.authorization ?? "";
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const port = server.address().port;
  const secret = "retry-test-encryption-secret-key!";
  const encRetry = await encryptWebhookConfig(secret, {
    url: `http://127.0.0.1:${port}/hook`,
    key: "whsec_test_123"
  });
  const mockDb = createMockDb(
    {
      id: "run_01RETRY",
      thread_id: "thr_01RETRY",
      root_run_id: "run_01RETRY",
      node_id: "macmini",
      workdir: "/tmp/demo",
      agent: "agy",
      status: "done",
      resolved_model: "carbon",
      resolved_effort: "high",
      native_session_id: "sess_1",
      duration_ms: 120,
      remote_control_url: "",
      summary: "ok",
      output_bytes: 2,
      created_by_key_id: "key_retry_bot",
      notify_policy_json: JSON.stringify({ target: "webhook" }),
      notify_status: "queued"
    },
    [
      {
        id: "key_retry_bot",
        scope: "client",
        revoked_at: null,
        notify_webhook_ciphertext: encRetry.ciphertext
      }
    ],
    [],
    [],
    [
      makeDeliveryRow({
        id: "dlv_01RETRY",
        source_id: "run_01RETRY",
        channel_kind: "bot_webhook",
        channel_id: "key_retry_bot",
        route_mode: "key"
      })
    ]
  );

  const env = {
    DB: mockDb,
    WEBHOOK_ENCRYPTION_KEY: secret,
    HUB_PUBLIC_URL: "https://ahub.bobocai.win"
  };

  for (let attempt = 1; attempt <= 4; attempt++) {
    let acked = false;
    let retriedDelay = null;
    await processNotifyBatch(
      {
        messages: [
          {
            attempts: attempt,
            body: { kind: "delivery", delivery_id: "dlv_01RETRY" },
            ack() {
              acked = true;
            },
            retry(opts) {
              retriedDelay = opts?.delaySeconds ?? 0;
            }
          }
        ]
      },
      env
    );
    assert.equal(acked, false, `attempt ${attempt} must retry rather than ack`);
    assert.equal(retriedDelay, Math.min(30, 2 ** attempt));
    assert.equal(mockDb.runs.get("run_01RETRY").notify_status, "queued");
  }

  let finalAcked = false;
  let finalRetried = false;
  await processNotifyBatch(
    {
      messages: [
        {
          attempts: 5,
          body: { kind: "delivery", delivery_id: "dlv_01RETRY" },
          ack() {
            finalAcked = true;
          },
          retry() {
            finalRetried = true;
          }
        }
      ]
    },
    env
  );

  assert.equal(hits, 5);
  assert.equal(lastAuthHeader, "Bearer whsec_test_123");
  assert.equal(finalAcked, true, "attempt 5 must ack cleanly for DLQ state");
  assert.equal(finalRetried, false);
  assert.equal(mockDb.deliveries.get("dlv_01RETRY").status, "failed");
  assert.equal(mockDb.runs.get("run_01RETRY").notify_status, "failed");
});

test("processNotifyBatch marks notify_status='sent' on HTTP 200 and acks once", async (t) => {
  let hits = 0;
  let receivedPayload = null;
  const server = http.createServer((req, res) => {
    hits += 1;
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      receivedPayload = JSON.parse(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const port = server.address().port;
  const secret = "sent-test-encryption-secret-key!!";
  const encSent = await encryptWebhookConfig(secret, {
    url: `http://127.0.0.1:${port}/grok`
  });
  const mockDb = createMockDb(
    {
      id: "run_01SENT",
      thread_id: "thr_01SENT",
      root_run_id: "run_01SENT",
      node_id: "mbp",
      workdir: "/tmp/demo",
      agent: "pi",
      status: "done",
      resolved_model: "gpt-5",
      resolved_effort: "medium",
      native_session_id: "sess_2",
      prompt: "Check repo using token ahub_cli_leak123456 and password=secret_pw",
      duration_ms: 85,
      remote_control_url: "",
      summary: "done",
      output_bytes: 42,
      created_by_key_id: "key_sent_bot",
      notify_policy_json: JSON.stringify({ target: "grok" }),
      notify_status: "queued"
    },
    [
      {
        id: "key_sent_bot",
        scope: "client",
        revoked_at: null,
        notify_webhook_ciphertext: encSent.ciphertext
      }
    ],
    [],
    [],
    [
      makeDeliveryRow({
        id: "dlv_01SENT",
        source_id: "run_01SENT",
        node_id: "mbp",
        channel_kind: "bot_webhook",
        channel_id: "key_sent_bot",
        route_mode: "key"
      })
    ]
  );

  let acked = false;
  await processNotifyBatch(
    {
      messages: [
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_01SENT" },
          ack() {
            acked = true;
          },
          retry() {
            assert.fail("HTTP 200 should not retry");
          }
        }
      ]
    },
    {
      DB: mockDb,
      WEBHOOK_ENCRYPTION_KEY: secret,
      HUB_PUBLIC_URL: "https://ahub.bobocai.win"
    }
  );

  assert.equal(hits, 1);
  assert.equal(acked, true);
  assert.equal(mockDb.deliveries.get("dlv_01SENT").status, "sent");
  assert.equal(mockDb.runs.get("run_01SENT").notify_status, "sent");
  assert.equal(receivedPayload.fetch_full_cmd, "ahub result run_01SENT --full --json");
  assert.equal(receivedPayload.prompt_truncated, false);
  assert.equal(receivedPayload.prompt_preview.includes("leak123456"), false);
  assert.equal(receivedPayload.prompt_preview.includes("secret_pw"), false);
  assert.equal(receivedPayload.prompt_preview.includes("ahub_cli_[REDACTED]"), true);
});

test("encryptWebhookConfig roundtrips URL/key and rejects non-local plain http", async () => {
  const enc = await encryptWebhookConfig("test-master-secret-32-bytes-key!!", {
    url: "https://hooks.example.com/bot/alpha",
    key: "secret_alpha"
  });
  assert.equal(enc.host, "hooks.example.com");
  assert.ok(enc.ciphertext.startsWith("v2:"));
  assert.equal(enc.ciphertext.includes("secret_alpha"), false);
  assert.equal(enc.ciphertext.includes("hooks.example.com"), false);

  const dec = await decryptWebhookConfig("test-master-secret-32-bytes-key!!", enc.ciphertext);
  assert.deepEqual(dec, {
    url: "https://hooks.example.com/bot/alpha",
    key: "secret_alpha"
  });

  await assert.rejects(
    () => decryptWebhookConfig("wrong-secret", enc.ciphertext),
    /OperationError|Unsupported|Malformed|decrypt/i
  );
  await assert.rejects(
    () =>
      encryptWebhookConfig("test-master-secret-32-bytes-key!!", {
        url: "http://hooks.example.com/insecure"
      }),
    /https/i
  );
});

test("processNotifyBatch isolates per-key bot webhooks without cross-talk", async (t) => {
  const hitsA = [];
  const hitsB = [];
  const hitsGlobal = [];
  const makeServer = (sink) =>
    http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        sink.push({
          auth: req.headers.authorization ?? "",
          payload: JSON.parse(body)
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });

  const serverA = makeServer(hitsA);
  const serverB = makeServer(hitsB);
  const serverG = makeServer(hitsGlobal);
  await Promise.all([
    new Promise((r) => serverA.listen(0, "127.0.0.1", r)),
    new Promise((r) => serverB.listen(0, "127.0.0.1", r)),
    new Promise((r) => serverG.listen(0, "127.0.0.1", r))
  ]);
  t.after(() => {
    serverA.close();
    serverB.close();
    serverG.close();
  });

  const masterSecret = "multi-bot-master-encryption-secret";
  const encA = await encryptWebhookConfig(masterSecret, {
    url: `http://127.0.0.1:${serverA.address().port}/bot-a`,
    key: "token_bot_a"
  });
  const encB = await encryptWebhookConfig(masterSecret, {
    url: `http://127.0.0.1:${serverB.address().port}/bot-b`,
    key: "token_bot_b"
  });

  const baseRun = {
    thread_id: "thr_01MULTI",
    root_run_id: "run_01BOTA",
    workdir: "/tmp/demo",
    agent: "agy",
    status: "done",
    resolved_model: "carbon",
    resolved_effort: "high",
    native_session_id: "sess_m",
    duration_ms: 42,
    remote_control_url: "",
    summary: "done",
    output_bytes: 12,
    notify_status: "queued"
  };

  const mockDb = createMockDb(
    [
      { ...baseRun, id: "run_01BOTA", node_id: "macmini", created_by_key_id: "key_botA" },
      { ...baseRun, id: "run_01BOTB", node_id: "mbp", created_by_key_id: "key_botB" }
    ],
    [
      { id: "key_botA", revoked_at: null, notify_webhook_ciphertext: encA.ciphertext },
      { id: "key_botB", revoked_at: null, notify_webhook_ciphertext: encB.ciphertext }
    ],
    [],
    [],
    [
      makeDeliveryRow({ id: "dlv_01BOTA", source_id: "run_01BOTA", node_id: "macmini", channel_id: "key_botA", route_mode: "key" }),
      makeDeliveryRow({ id: "dlv_01BOTB", source_id: "run_01BOTB", node_id: "mbp", channel_id: "key_botB", route_mode: "key" })
    ]
  );

  const acked = [];
  await processNotifyBatch(
    {
      messages: [
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_01BOTA" },
          ack: () => acked.push("run_01BOTA"),
          retry: () => assert.fail("unexpected retry A")
        },
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_01BOTB" },
          ack: () => acked.push("run_01BOTB"),
          retry: () => assert.fail("unexpected retry B")
        }
      ]
    },
    {
      DB: mockDb,
      WEBHOOK_ENCRYPTION_KEY: masterSecret,
      GROK_WEBHOOK_URL: `http://127.0.0.1:${serverG.address().port}/global-should-not-fire`,
      GROK_WEBHOOK_KEY: "global_token",
      HUB_PUBLIC_URL: "https://ahub.bobocai.win"
    }
  );

  assert.deepEqual(acked, ["run_01BOTA", "run_01BOTB"]);
  assert.equal(hitsGlobal.length, 0);
  assert.equal(hitsA.length, 1);
  assert.equal(hitsA[0].auth, "Bearer token_bot_a");
  assert.equal(hitsA[0].payload.run_id, "run_01BOTA");
  assert.equal(hitsB.length, 1);
  assert.equal(hitsB[0].auth, "Bearer token_bot_b");
  assert.equal(hitsB[0].payload.run_id, "run_01BOTB");
  assert.equal(mockDb.runs.get("run_01BOTA").notify_status, "sent");
  assert.equal(mockDb.runs.get("run_01BOTB").notify_status, "sent");
});

test("processNotifyBatch fails closed when issuing key is revoked or decryption fails", async (t) => {
  let globalHits = 0;
  const globalServer = http.createServer((req, res) => {
    globalHits += 1;
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise((r) => globalServer.listen(0, "127.0.0.1", r));
  t.after(() => globalServer.close());

  const encValid = await encryptWebhookConfig("correct-secret", {
    url: `http://127.0.0.1:${globalServer.address().port}/bot`,
    key: "k"
  });

  const mockDb = createMockDb(
    [
      {
        id: "run_01REVOKED",
        thread_id: "thr_1",
        root_run_id: "run_01REVOKED",
        node_id: "macmini",
        workdir: "/tmp/demo",
        agent: "agy",
        status: "done",
        resolved_model: "",
        resolved_effort: "",
        native_session_id: null,
        duration_ms: 10,
        remote_control_url: "",
        summary: "ok",
        output_bytes: 2,
        notify_status: "queued",
        created_by_key_id: "key_revoked"
      },
      {
        id: "run_01BADKEY",
        thread_id: "thr_2",
        root_run_id: "run_01BADKEY",
        node_id: "mbp",
        workdir: "/tmp/demo",
        agent: "agy",
        status: "done",
        resolved_model: "",
        resolved_effort: "",
        native_session_id: null,
        duration_ms: 10,
        remote_control_url: "",
        summary: "ok",
        output_bytes: 2,
        notify_status: "queued",
        created_by_key_id: "key_bad_cipher"
      }
    ],
    [
      {
        id: "key_revoked",
        revoked_at: "2026-11-14T10:00:00Z",
        notify_webhook_ciphertext: encValid.ciphertext
      },
      {
        id: "key_bad_cipher",
        revoked_at: null,
        notify_webhook_ciphertext: encValid.ciphertext
      }
    ],
    [],
    [],
    [
      makeDeliveryRow({ id: "dlv_01REVOKED", source_id: "run_01REVOKED", node_id: "macmini", channel_id: "key_revoked", route_mode: "key" }),
      makeDeliveryRow({ id: "dlv_01BADKEY", source_id: "run_01BADKEY", node_id: "mbp", channel_id: "key_bad_cipher", route_mode: "key" })
    ]
  );

  const acked = [];
  await processNotifyBatch(
    {
      messages: [
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_01REVOKED" },
          ack: () => acked.push("run_01REVOKED"),
          retry: () => assert.fail("revoked key should fail closed immediately")
        },
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_01BADKEY" },
          ack: () => acked.push("run_01BADKEY"),
          retry: () => assert.fail("decrypt error should fail closed immediately")
        }
      ]
    },
    {
      DB: mockDb,
      WEBHOOK_ENCRYPTION_KEY: "wrong-secret-must-not-fallback",
      GROK_WEBHOOK_URL: `http://127.0.0.1:${globalServer.address().port}/global-fallback`,
      HUB_PUBLIC_URL: "https://ahub.bobocai.win"
    }
  );

  assert.equal(globalHits, 0);
  assert.deepEqual(acked, ["run_01REVOKED", "run_01BADKEY"]);
  assert.equal(mockDb.runs.get("run_01REVOKED").notify_status, "failed");
  assert.equal(mockDb.runs.get("run_01BADKEY").notify_status, "failed");
});

test("processNotifyBatch delivers ahub_native_event via node-bound Bot webhook with redaction and fails closed when unbound", async (t) => {
  const botHits = [];
  const globalHits = [];
  const makeServer = (sink) =>
    http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        sink.push({ auth: req.headers.authorization ?? "", payload: JSON.parse(body) });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });

  const botSrv = makeServer(botHits);
  const globalSrv = makeServer(globalHits);
  await Promise.all([
    new Promise((r) => botSrv.listen(0, "127.0.0.1", r)),
    new Promise((r) => globalSrv.listen(0, "127.0.0.1", r))
  ]);
  t.after(() => {
    botSrv.close();
    globalSrv.close();
  });

  const secret = "node-default-webhook-master-secret";
  const encNodeBot = await encryptWebhookConfig(secret, {
    url: `http://127.0.0.1:${botSrv.address().port}/macmini-bot`,
    key: "macmini_bot_bearer"
  });

  const mockDb = createMockDb(
    [],
    [
      {
        id: "key_node_bot",
        scope: "client",
        allowed_nodes_json: '["macmini"]',
        revoked_at: null,
        notify_webhook_ciphertext: encNodeBot.ciphertext
      }
    ],
    [
      { id: "macmini", default_notify_key_id: "key_node_bot" },
      { id: "mbp", default_notify_key_id: null }
    ],
    [
      {
        id: "evt_01VALID",
        node_id: "macmini",
        event_id: "claude:sess1:Notification:1122",
        agent: "claude",
        event_kind: "interaction_needed",
        native_session_id: "sess1",
        workdir: "/workspace/demo",
        title: "Need user input",
        summary: "Please confirm deployment with token ahub_cli_leaksecret99",
        source: "claude-hook",
        notify_key_id: "key_node_bot",
        notify_status: "queued",
        created_at: "2026-11-17T12:00:00.000Z"
      },
      {
        id: "evt_02UNBOUND",
        node_id: "mbp",
        event_id: "codex:t1:turn1:turn_summary",
        agent: "codex",
        event_kind: "turn_summary",
        native_session_id: "t1",
        workdir: "/workspace/app",
        title: "Turn summary",
        summary: "Finished checks",
        source: "codex-notify",
        notify_key_id: "key_node_bot",
        notify_status: "queued",
        created_at: "2026-11-17T12:01:00.000Z"
      }
    ],
    [
      makeDeliveryRow({
        id: "dlv_evt_01VALID",
        source_kind: "native_event",
        source_id: "evt_01VALID",
        trigger_event: "interaction_needed",
        node_id: "macmini",
        channel_id: "key_node_bot",
        route_mode: "rule"
      }),
      makeDeliveryRow({
        id: "dlv_evt_02UNBOUND",
        source_kind: "native_event",
        source_id: "evt_02UNBOUND",
        trigger_event: "turn_summary",
        node_id: "mbp",
        channel_id: "key_node_bot",
        route_mode: "rule"
      })
    ]
  );

  const acked = [];
  await processNotifyBatch(
    {
      messages: [
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_evt_01VALID" },
          ack: () => acked.push("evt_01VALID"),
          retry: () => assert.fail("unexpected retry for valid native event")
        },
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_evt_02UNBOUND" },
          ack: () => acked.push("evt_02UNBOUND"),
          retry: () => assert.fail("unbound node channel must fail closed immediately")
        }
      ]
    },
    {
      DB: mockDb,
      WEBHOOK_ENCRYPTION_KEY: secret,
      GROK_WEBHOOK_URL: `http://127.0.0.1:${globalSrv.address().port}/global-must-not-fire`,
      GROK_WEBHOOK_KEY: "global_key",
      HUB_PUBLIC_URL: "https://ahub.bobocai.win"
    }
  );

  assert.deepEqual(acked, ["evt_01VALID", "evt_02UNBOUND"]);
  assert.equal(globalHits.length, 0);
  assert.equal(botHits.length, 1);
  assert.equal(botHits[0].auth, "Bearer macmini_bot_bearer");
  assert.equal(botHits[0].payload.event, "ahub_native_event");
  assert.equal(botHits[0].payload.action_required, "notify_user_only");
  assert.equal(botHits[0].payload.summary.includes("leaksecret99"), false);
  assert.equal(botHits[0].payload.summary.includes("ahub_cli_[REDACTED]"), true);
  assert.equal(mockDb.nativeEvents.get("evt_01VALID").notify_status, "sent");
  assert.equal(mockDb.nativeEvents.get("evt_02UNBOUND").notify_status, "failed");
});

test("processNotifyBatch delivers Track 2 rule runs and fails closed on retired node_default and global_legacy deliveries", async (t) => {
  const botHits = [];
  const globalHits = [];
  const makeServer = (sink) =>
    http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        sink.push({ auth: req.headers.authorization ?? "", payload: JSON.parse(body) });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });

  const botSrv = makeServer(botHits);
  const globalSrv = makeServer(globalHits);
  await Promise.all([
    new Promise((r) => botSrv.listen(0, "127.0.0.1", r)),
    new Promise((r) => globalSrv.listen(0, "127.0.0.1", r))
  ]);
  t.after(() => {
    botSrv.close();
    globalSrv.close();
  });

  const secret = "admin-route-master-secret";
  const encNodeBot = await encryptWebhookConfig(secret, {
    url: `http://127.0.0.1:${botSrv.address().port}/macmini-bot`,
    key: "macmini_bot_bearer"
  });

  const baseRun = {
    thread_id: "thr_adm_1",
    workdir: "/workspace/demo",
    agent: "agy",
    status: "done",
    resolved_model: "",
    resolved_effort: "",
    native_session_id: null,
    duration_ms: 15,
    remote_control_url: "",
    summary: "ok",
    output_bytes: 2,
    notify_status: "queued",
    created_by_key_id: "key_admin_1"
  };

  const mockDb = createMockDb(
    [
      {
        ...baseRun,
        id: "run_adm_rule",
        root_run_id: "run_adm_rule",
        node_id: "macmini",
        notify_policy_json: JSON.stringify({ target: "none" })
      },
      {
        ...baseRun,
        id: "run_adm_retired_ndef",
        root_run_id: "run_adm_retired_ndef",
        node_id: "macmini",
        notify_policy_json: JSON.stringify({ target: "grok" })
      },
      {
        ...baseRun,
        id: "run_adm_retired_legacy",
        root_run_id: "run_adm_retired_legacy",
        node_id: "mbp",
        notify_policy_json: JSON.stringify({ target: "grok" })
      }
    ],
    [
      {
        id: "key_admin_1",
        scope: "admin",
        revoked_at: null,
        notify_webhook_ciphertext: ""
      },
      {
        id: "key_node_bot",
        scope: "client",
        allowed_nodes_json: '["macmini"]',
        revoked_at: null,
        notify_webhook_ciphertext: encNodeBot.ciphertext
      }
    ],
    [{ id: "macmini" }, { id: "mbp" }],
    [],
    [
      makeDeliveryRow({
        id: "dlv_adm_rule",
        source_id: "run_adm_rule",
        node_id: "macmini",
        channel_kind: "bot_webhook",
        channel_id: "key_node_bot",
        route_mode: "rule"
      }),
      makeDeliveryRow({
        id: "dlv_adm_retired_ndef",
        source_id: "run_adm_retired_ndef",
        node_id: "macmini",
        channel_kind: "bot_webhook",
        channel_id: "key_node_bot",
        route_mode: "node_default"
      }),
      makeDeliveryRow({
        id: "dlv_adm_retired_legacy",
        source_id: "run_adm_retired_legacy",
        node_id: "mbp",
        channel_kind: "legacy_webhook",
        channel_id: "global_legacy",
        route_mode: "global_legacy"
      })
    ]
  );

  const acked = [];
  await processNotifyBatch(
    {
      messages: [
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_adm_rule" },
          ack: () => acked.push("run_adm_rule"),
          retry: () => assert.fail("unexpected retry for Track 2 rule run")
        },
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_adm_retired_ndef" },
          ack: () => acked.push("run_adm_retired_ndef"),
          retry: () => assert.fail("retired node_default must fail closed without retry")
        },
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_adm_retired_legacy" },
          ack: () => acked.push("run_adm_retired_legacy"),
          retry: () => assert.fail("retired global_legacy must fail closed without retry")
        }
      ]
    },
    {
      DB: mockDb,
      WEBHOOK_ENCRYPTION_KEY: secret,
      GROK_WEBHOOK_URL: `http://127.0.0.1:${globalSrv.address().port}/global-grok`,
      GROK_WEBHOOK_KEY: "global_grok_bearer",
      HUB_PUBLIC_URL: "https://ahub.bobocai.win"
    }
  );

  assert.deepEqual(acked, ["run_adm_rule", "run_adm_retired_ndef", "run_adm_retired_legacy"]);
  assert.equal(botHits.length, 1);
  assert.equal(botHits[0].payload.run_id, "run_adm_rule");
  assert.equal(botHits[0].auth, "Bearer macmini_bot_bearer");
  assert.equal(globalHits.length, 0, "retired global_legacy env var must NEVER be called");
  assert.equal(mockDb.runs.get("run_adm_rule").notify_status, "sent");
  assert.equal(mockDb.deliveries.get("dlv_adm_retired_ndef").status, "failed");
  assert.equal(mockDb.deliveries.get("dlv_adm_retired_ndef").error_code, "CHANNEL_UNBOUND_OR_REVOKED");
  assert.equal(mockDb.deliveries.get("dlv_adm_retired_legacy").status, "failed");
  assert.equal(mockDb.deliveries.get("dlv_adm_retired_legacy").error_code, "CHANNEL_UNBOUND_OR_REVOKED");
  assert.equal(mockDb.runs.get("run_adm_retired_ndef").notify_status, "failed");
  assert.equal(mockDb.runs.get("run_adm_retired_legacy").notify_status, "failed");
});

async function makeVapidAndPushFixture(secret, endpointUrl) {
  const vapidPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const vapidJwk = await crypto.subtle.exportKey("jwk", vapidPair.privateKey);
  const vapidPubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", vapidPair.publicKey));
  const uaPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  const uaPubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", uaPair.publicKey));
  const authBytes = crypto.getRandomValues(new Uint8Array(16));
  const subCiphertext = await encryptJsonSecret(secret, {
    endpoint: endpointUrl,
    keys: {
      p256dh: toBase64Url(uaPubRaw),
      auth: toBase64Url(authBytes)
    }
  });
  return {
    vapidEnv: {
      VAPID_PUBLIC_KEY: toBase64Url(vapidPubRaw),
      VAPID_PRIVATE_JWK: JSON.stringify(vapidJwk),
      VAPID_SUBJECT: "mailto:admin@bobocai.win",
      ALLOW_LOOPBACK_PUSH_FOR_TEST: "true"
    },
    subCiphertext
  };
}

test("per-delivery isolation: 503 retry on Web Push never re-triggers succeeded Bot Webhook and yields partial status", async (t) => {
  let botHits = 0;
  let pushHits = 0;
  const botServer = http.createServer((req, res) => {
    botHits += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const pushServer = http.createServer((req, res) => {
    pushHits += 1;
    res.writeHead(503, { "Content-Type": "text/plain" });
    res.end("upstream unavailable");
  });
  await Promise.all([
    new Promise((r) => botServer.listen(0, "127.0.0.1", r)),
    new Promise((r) => pushServer.listen(0, "127.0.0.1", r))
  ]);
  t.after(() => {
    botServer.close();
    pushServer.close();
  });

  const secret = "multi-channel-ledger-secret";
  const encBot = await encryptWebhookConfig(secret, {
    url: `http://127.0.0.1:${botServer.address().port}/bot`,
    key: "bot_tok"
  });
  const pushFix = await makeVapidAndPushFixture(
    secret,
    `http://127.0.0.1:${pushServer.address().port}/push/dev1`
  );

  const mockDb = createMockDb(
    [],
    [
      {
        id: "key_bot_1",
        scope: "client",
        allowed_nodes_json: '["macmini"]',
        revoked_at: null,
        notify_webhook_ciphertext: encBot.ciphertext
      }
    ],
    [{ id: "macmini", default_notify_key_id: "key_bot_1" }],
    [
      {
        id: "evt_01PARTIAL",
        node_id: "macmini",
        event_id: "claude:s1:Notification:1111",
        agent: "claude",
        event_kind: "interaction_needed",
        native_session_id: "s1",
        workdir: "/workspace/demo",
        title: "Need approval",
        summary: "Please check",
        source: "claude-hook",
        notify_key_id: "key_bot_1",
        notify_status: "queued",
        created_at: "2026-11-18T08:00:00.000Z"
      }
    ],
    [
      {
        id: "dlv_bot_1",
        source_kind: "native_event",
        source_id: "evt_01PARTIAL",
        trigger_event: "interaction_needed",
        node_id: "macmini",
        channel_kind: "bot_webhook",
        channel_id: "key_bot_1",
        channel_label: "bot-1",
        target_host: "127.0.0.1",
        route_mode: "rule",
        status: "queued",
        attempts: 0,
        http_status: null,
        error_code: "",
        error_message: "",
        sent_at: null,
        created_at: "2026-11-18T08:00:00.000Z",
        updated_at: "2026-11-18T08:00:00.000Z"
      },
      {
        id: "dlv_push_1",
        source_kind: "native_event",
        source_id: "evt_01PARTIAL",
        trigger_event: "interaction_needed",
        node_id: "macmini",
        channel_kind: "web_push",
        channel_id: "wps_1",
        channel_label: "Chrome",
        target_host: "127.0.0.1",
        route_mode: "web_push",
        status: "queued",
        attempts: 0,
        http_status: null,
        error_code: "",
        error_message: "",
        sent_at: null,
        created_at: "2026-11-18T08:00:00.000Z",
        updated_at: "2026-11-18T08:00:00.000Z"
      }
    ],
    [
      {
        id: "wps_1",
        label: "Chrome",
        endpoint_host: "127.0.0.1",
        subscription_ciphertext: pushFix.subCiphertext
      }
    ]
  );

  const env = {
    DB: mockDb,
    WEBHOOK_ENCRYPTION_KEY: secret,
    HUB_PUBLIC_URL: "https://ahub.bobocai.win",
    ...pushFix.vapidEnv
  };

  let botAcked = false;
  let pushRetried = false;
  await processNotifyBatch(
    {
      messages: [
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_bot_1" },
          ack: () => {
            botAcked = true;
          },
          retry: () => assert.fail("bot delivery succeeded and must not retry")
        },
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_push_1" },
          ack: () => assert.fail("push 503 attempt 1 must retry"),
          retry: () => {
            pushRetried = true;
          }
        }
      ]
    },
    env
  );

  assert.equal(botAcked, true);
  assert.equal(pushRetried, true);
  assert.equal(botHits, 1);
  assert.equal(pushHits, 1);
  assert.equal(mockDb.deliveries.get("dlv_bot_1").status, "sent");
  assert.equal(mockDb.deliveries.get("dlv_push_1").status, "queued");
  assert.equal(mockDb.nativeEvents.get("evt_01PARTIAL").notify_status, "queued");

  // Retry only dlv_push_1 through attempt 5 -> botHits MUST stay 1!
  for (let attempt = 2; attempt <= 5; attempt++) {
    let acked = false;
    let retried = false;
    await processNotifyBatch(
      {
        messages: [
          {
            attempts: attempt,
            body: { kind: "delivery", delivery_id: "dlv_push_1" },
            ack: () => {
              acked = true;
            },
            retry: () => {
              retried = true;
            }
          }
        ]
      },
      env
    );
    if (attempt < 5) {
      assert.equal(retried, true);
      assert.equal(acked, false);
    } else {
      assert.equal(acked, true);
      assert.equal(retried, false);
    }
  }

  assert.equal(botHits, 1, "Bot Webhook MUST NOT be re-triggered while Web Push retries");
  assert.equal(pushHits, 5);
  assert.equal(mockDb.deliveries.get("dlv_push_1").status, "failed");
  assert.equal(mockDb.deliveries.get("dlv_push_1").error_code, "PUSH_UPSTREAM_TIMEOUT");
  assert.equal(mockDb.webPush.get("wps_1").failure_count, 1);
  assert.equal(mockDb.nativeEvents.get("evt_01PARTIAL").notify_status, "partial");
});

test("Web Push 410 auto-revokes subscription without retry and 403 fails without retry or revoke", async (t) => {
  let replyStatus = 410;
  const server = http.createServer((req, res) => {
    res.writeHead(replyStatus, { "Content-Type": "text/plain" });
    res.end(`http-${replyStatus}`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());

  const secret = "push-status-secret";
  const pushFix = await makeVapidAndPushFixture(
    secret,
    `http://127.0.0.1:${server.address().port}/push/s1`
  );

  const mockDb = createMockDb(
    [],
    [],
    [{ id: "macmini" }],
    [
      {
        id: "evt_01EXPIRED",
        node_id: "macmini",
        event_id: "claude:s1:Notification:2222",
        agent: "claude",
        event_kind: "interaction_needed",
        native_session_id: "s1",
        workdir: "/workspace/demo",
        title: "Expired test",
        summary: "Test",
        source: "claude-hook",
        notify_status: "queued",
        created_at: "2026-11-18T08:00:00.000Z"
      },
      {
        id: "evt_01REJECT",
        node_id: "macmini",
        event_id: "claude:s1:Notification:3333",
        agent: "claude",
        event_kind: "interaction_needed",
        native_session_id: "s1",
        workdir: "/workspace/demo",
        title: "Reject test",
        summary: "Test",
        source: "claude-hook",
        notify_status: "queued",
        created_at: "2026-11-18T08:01:00.000Z"
      }
    ],
    [
      {
        id: "dlv_410",
        source_kind: "native_event",
        source_id: "evt_01EXPIRED",
        trigger_event: "interaction_needed",
        node_id: "macmini",
        channel_kind: "web_push",
        channel_id: "wps_410",
        channel_label: "Safari",
        target_host: "127.0.0.1",
        route_mode: "web_push",
        status: "queued",
        attempts: 0,
        http_status: null,
        error_code: "",
        error_message: "",
        sent_at: null,
        created_at: "2026-11-18T08:00:00.000Z",
        updated_at: "2026-11-18T08:00:00.000Z"
      },
      {
        id: "dlv_403",
        source_kind: "native_event",
        source_id: "evt_01REJECT",
        trigger_event: "interaction_needed",
        node_id: "macmini",
        channel_kind: "web_push",
        channel_id: "wps_403",
        channel_label: "Firefox",
        target_host: "127.0.0.1",
        route_mode: "web_push",
        status: "queued",
        attempts: 0,
        http_status: null,
        error_code: "",
        error_message: "",
        sent_at: null,
        created_at: "2026-11-18T08:01:00.000Z",
        updated_at: "2026-11-18T08:01:00.000Z"
      }
    ],
    [
      {
        id: "wps_410",
        label: "Safari",
        endpoint_host: "127.0.0.1",
        subscription_ciphertext: pushFix.subCiphertext
      },
      {
        id: "wps_403",
        label: "Firefox",
        endpoint_host: "127.0.0.1",
        subscription_ciphertext: pushFix.subCiphertext
      }
    ]
  );

  const env = {
    DB: mockDb,
    WEBHOOK_ENCRYPTION_KEY: secret,
    HUB_PUBLIC_URL: "https://ahub.bobocai.win",
    ...pushFix.vapidEnv
  };

  let ack410 = false;
  replyStatus = 410;
  await processNotifyBatch(
    {
      messages: [
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_410" },
          ack: () => {
            ack410 = true;
          },
          retry: () => assert.fail("410 must not retry")
        }
      ]
    },
    env
  );
  assert.equal(ack410, true);
  assert.equal(mockDb.deliveries.get("dlv_410").status, "failed");
  assert.equal(mockDb.deliveries.get("dlv_410").http_status, 410);
  assert.equal(mockDb.deliveries.get("dlv_410").error_code, "SUBSCRIPTION_EXPIRED");
  assert.equal(mockDb.webPush.get("wps_410").enabled, 0);
  assert.ok(mockDb.webPush.get("wps_410").revoked_at);

  let ack403 = false;
  replyStatus = 403;
  await processNotifyBatch(
    {
      messages: [
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_403" },
          ack: () => {
            ack403 = true;
          },
          retry: () => assert.fail("403 must not retry")
        }
      ]
    },
    env
  );
  assert.equal(ack403, true);
  assert.equal(mockDb.deliveries.get("dlv_403").status, "failed");
  assert.equal(mockDb.deliveries.get("dlv_403").http_status, 403);
  assert.equal(mockDb.deliveries.get("dlv_403").error_code, "PUSH_REJECTED_403");
  assert.equal(mockDb.webPush.get("wps_403").enabled, 1);
  assert.equal(mockDb.webPush.get("wps_403").revoked_at, null);
  assert.equal(mockDb.webPush.get("wps_403").failure_count, 1);
});

test("NodeHub broadcasts delivery.updated, run.updated, and native_event.upserted with strict global admin isolation", async (t) => {
  const pushServer = http.createServer((req, res) => {
    res.writeHead(201);
    res.end("created");
  });
  await new Promise((r) => pushServer.listen(0, "127.0.0.1", r));
  t.after(() => pushServer.close());

  const secret = "do-broadcast-secret";
  const pushFix = await makeVapidAndPushFixture(
    secret,
    `http://127.0.0.1:${pushServer.address().port}/push/do`
  );

  const mockDb = createMockDb(
    [
      {
        id: "run_do_1",
        thread_id: "thr_do_1",
        root_run_id: "run_do_1",
        parent_run_id: null,
        depth: 0,
        max_depth: 1,
        node_id: "macmini",
        workdir: "/workspace/demo",
        agent: "agy",
        model: "",
        effort: "",
        sandbox: 1,
        timeout_sec: 900,
        prompt: "run prompt",
        status: "done",
        priority_order: 100,
        resolved_model: "",
        resolved_effort: "",
        native_session_id: null,
        remote_control_url: "",
        summary: "done",
        output_md: "done",
        output_bytes: 4,
        error_code: "",
        error_message: "",
        notify_policy_json: "{}",
        notify_status: "queued",
        lease_expires_at: null,
        started_at: null,
        finished_at: null,
        duration_ms: 10,
        created_at: "2026-11-18T08:00:00.000Z",
        updated_at: "2026-11-18T08:00:00.000Z"
      }
    ],
    [],
    [{ id: "macmini" }],
    [
      {
        id: "evt_do_1",
        node_id: "macmini",
        event_id: "claude:s1:Notification:do1",
        agent: "claude",
        event_kind: "interaction_needed",
        native_session_id: "s1",
        workdir: "/workspace/demo",
        title: "Need input",
        summary: "Confirm action",
        source: "claude-hook",
        notify_key_id: null,
        notify_status: "queued",
        ack_at: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }
    ],
    [
      {
        id: "dlv_run_do",
        source_kind: "run",
        source_id: "run_do_1",
        trigger_event: "done",
        node_id: "macmini",
        channel_kind: "web_push",
        channel_id: "wps_do",
        channel_label: "Admin Browser",
        target_host: "127.0.0.1",
        route_mode: "web_push",
        status: "queued",
        attempts: 0,
        http_status: null,
        error_code: "",
        error_message: "",
        sent_at: null,
        created_at: "2026-11-18T08:00:00.000Z",
        updated_at: "2026-11-18T08:00:00.000Z"
      },
      {
        id: "dlv_evt_do",
        source_kind: "native_event",
        source_id: "evt_do_1",
        trigger_event: "interaction_needed",
        node_id: "macmini",
        channel_kind: "web_push",
        channel_id: "wps_do",
        channel_label: "Admin Browser",
        target_host: "127.0.0.1",
        route_mode: "web_push",
        status: "queued",
        attempts: 0,
        http_status: null,
        error_code: "",
        error_message: "",
        sent_at: null,
        created_at: "2026-11-18T08:00:00.000Z",
        updated_at: "2026-11-18T08:00:00.000Z"
      }
    ],
    [
      {
        id: "wps_do",
        label: "Admin Browser",
        endpoint_host: "127.0.0.1",
        subscription_ciphertext: pushFix.subCiphertext
      }
    ]
  );

  function makeStreamSocket(attachment) {
    const frames = [];
    return {
      frames,
      deserializeAttachment() {
        return attachment;
      },
      send(raw) {
        frames.push(JSON.parse(raw));
      }
    };
  }

  const wsAdminGlobal = makeStreamSocket({
    role: "stream",
    runId: null,
    scope: "admin",
    keyId: "key_adm",
    boundNodeId: null,
    allowedNodes: []
  });
  const wsAdminSingleRun = makeStreamSocket({
    role: "stream",
    runId: "run_do_1",
    scope: "admin",
    keyId: "key_adm",
    boundNodeId: null,
    allowedNodes: []
  });
  const wsClientSingleRun = makeStreamSocket({
    role: "stream",
    runId: "run_do_1",
    scope: "client",
    keyId: "key_cli",
    boundNodeId: null,
    allowedNodes: []
  });
  const wsClientGlobalDefense = makeStreamSocket({
    role: "stream",
    runId: null,
    scope: "client",
    keyId: "key_cli",
    boundNodeId: null,
    allowedNodes: []
  });

  const mockCtx = {
    getWebSockets(tag) {
      return tag === "stream"
        ? [wsAdminGlobal, wsAdminSingleRun, wsClientSingleRun, wsClientGlobalDefense]
        : [];
    }
  };
  const doEnv = { DB: mockDb, LEASE_TTL_SECONDS: "90" };
  const nodeHub = new NodeHub(mockCtx, doEnv);

  const env = {
    DB: mockDb,
    WEBHOOK_ENCRYPTION_KEY: secret,
    HUB_PUBLIC_URL: "https://ahub.bobocai.win",
    ...pushFix.vapidEnv,
    NODE_HUB: {
      idFromName(name) {
        return name;
      },
      get() {
        return {
          fetch: (url, init) => nodeHub.fetch(new Request(url, init))
        };
      }
    }
  };

  await processNotifyBatch(
    {
      messages: [
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_run_do" },
          ack() {},
          retry() {
            assert.fail("unexpected retry for run delivery");
          }
        },
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_evt_do" },
          ack() {},
          retry() {
            assert.fail("unexpected retry for event delivery");
          }
        }
      ]
    },
    env
  );

  // Admin global stream receives delivery.updated, run.updated (with deliveries_summary), and native_event.upserted
  const adminTypes = wsAdminGlobal.frames.map((f) => f.type);
  assert.equal(adminTypes.filter((x) => x === "delivery.updated").length, 2);
  const runUpdatedFrame = wsAdminGlobal.frames.find((f) => f.type === "run.updated");
  assert.ok(runUpdatedFrame);
  assert.deepEqual(runUpdatedFrame.run.deliveries_summary, { total: 1, sent: 1, queued: 0, failed: 0 });
  const nativeFrame = wsAdminGlobal.frames.find((f) => f.type === "native_event.upserted");
  assert.ok(nativeFrame);
  assert.equal(nativeFrame.event.id, "evt_do_1");
  assert.equal(nativeFrame.open_interaction_count, 1);

  // Single-run streams receive ONLY run.updated — never delivery.updated or native_event.upserted
  assert.deepEqual(
    wsAdminSingleRun.frames.map((f) => f.type),
    ["run.updated"]
  );
  assert.deepEqual(
    wsClientSingleRun.frames.map((f) => f.type),
    ["run.updated"]
  );

  // Client global defense-in-depth never receives delivery.updated or native_event.upserted
  assert.equal(
    wsClientGlobalDefense.frames.some((f) => f.type === "delivery.updated" || f.type === "native_event.upserted"),
    false
  );
});

test("processNotifyBatch skips non-urgent native deliveries on SUPERSEDED_BY_NEWER_TURN or SESSION_COOLDOWN_ACTIVE unless bypass_coalesce is true", async () => {
  const recentIso = new Date(Date.now() - 10_000).toISOString();
  const t1 = new Date(Date.now() - 5000).toISOString();
  const t2 = new Date(Date.now() - 3000).toISOString();

  const mockDb = createMockDb(
    [],
    [],
    [{ id: "macmini", default_notify_key_id: "key_bot_1" }],
    [
      {
        id: "evt_turn_1",
        node_id: "macmini",
        event_id: "agy:sess_q:1",
        agent: "agy",
        event_kind: "turn_summary",
        native_session_id: "sess_q",
        workdir: "/workspace/demo",
        title: "Turn 1",
        summary: "First",
        source: "agy-hook",
        notify_key_id: "key_bot_1",
        notify_status: "queued",
        notify_error: "",
        ack_at: null,
        created_at: t1,
        updated_at: t1
      },
      {
        id: "evt_turn_2",
        node_id: "macmini",
        event_id: "agy:sess_q:2",
        agent: "agy",
        event_kind: "progress",
        native_session_id: "sess_q",
        workdir: "/workspace/demo",
        title: "Turn 2",
        summary: "Second",
        source: "agy-hook",
        notify_key_id: "key_bot_1",
        notify_status: "queued",
        notify_error: "",
        ack_at: null,
        created_at: t2,
        updated_at: t2
      },
      {
        id: "evt_cool_prev",
        node_id: "macmini",
        event_id: "claude:sess_c:1",
        agent: "claude",
        event_kind: "turn_summary",
        native_session_id: "sess_c",
        workdir: "/workspace/demo",
        title: "Prev",
        summary: "Delivered earlier",
        source: "claude-hook",
        notify_key_id: "key_bot_1",
        notify_status: "sent",
        notify_error: "",
        ack_at: null,
        created_at: t1,
        updated_at: t1
      },
      {
        id: "evt_cool_next",
        node_id: "macmini",
        event_id: "claude:sess_c:2",
        agent: "claude",
        event_kind: "turn_summary",
        native_session_id: "sess_c",
        workdir: "/workspace/demo",
        title: "Next",
        summary: "Hits cooldown",
        source: "claude-hook",
        notify_key_id: "key_bot_1",
        notify_status: "queued",
        notify_error: "",
        ack_at: null,
        created_at: t2,
        updated_at: t2
      }
    ],
    [
      {
        id: "dlv_turn_1",
        source_kind: "native_event",
        source_id: "evt_turn_1",
        trigger_event: "turn_summary",
        node_id: "macmini",
        channel_kind: "bot_webhook",
        channel_id: "key_bot_1",
        channel_label: "bot-1",
        target_host: "hooks.example.com",
        route_mode: "rule",
        status: "queued",
        attempts: 0,
        http_status: null,
        error_code: "",
        error_message: "",
        sent_at: null,
        created_at: t1,
        updated_at: t1
      },
      {
        id: "dlv_cool_prev",
        source_kind: "native_event",
        source_id: "evt_cool_prev",
        trigger_event: "turn_summary",
        node_id: "macmini",
        channel_kind: "bot_webhook",
        channel_id: "key_bot_1",
        channel_label: "bot-1",
        target_host: "hooks.example.com",
        route_mode: "rule",
        status: "sent",
        attempts: 1,
        http_status: 200,
        error_code: "",
        error_message: "",
        sent_at: recentIso,
        created_at: t1,
        updated_at: recentIso
      },
      {
        id: "dlv_cool_next",
        source_kind: "native_event",
        source_id: "evt_cool_next",
        trigger_event: "turn_summary",
        node_id: "macmini",
        channel_kind: "bot_webhook",
        channel_id: "key_bot_1",
        channel_label: "bot-1",
        target_host: "hooks.example.com",
        route_mode: "rule",
        status: "queued",
        attempts: 0,
        http_status: null,
        error_code: "",
        error_message: "",
        sent_at: null,
        created_at: t2,
        updated_at: t2
      },
      {
        id: "dlv_bypass",
        source_kind: "native_event",
        source_id: "evt_turn_1",
        trigger_event: "turn_summary",
        node_id: "macmini",
        channel_kind: "bot_webhook",
        channel_id: "key_bot_bypass",
        channel_label: "bot-bypass",
        target_host: "hooks.example.com",
        route_mode: "rule",
        status: "queued",
        attempts: 0,
        http_status: null,
        error_code: "",
        error_message: "",
        sent_at: null,
        created_at: t1,
        updated_at: t1
      }
    ]
  );

  const env = {
    DB: mockDb,
    WEBHOOK_ENCRYPTION_KEY: "test-encryption-secret-for-unit-suite",
    HUB_PUBLIC_URL: "https://ahub.bobocai.win",
    NATIVE_NOTIFY_COOLDOWN_SEC: "300",
    NODE_HUB: {
      idFromName: () => "global",
      get: () => ({ fetch: async () => new Response("ok") })
    }
  };

  let ackSuperseded = false;
  let ackCooldown = false;
  let ackBypass = false;

  await processNotifyBatch(
    {
      messages: [
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_turn_1" },
          ack() {
            ackSuperseded = true;
          },
          retry() {
            assert.fail("superseded delivery must ack without retry");
          }
        },
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_cool_next" },
          ack() {
            ackCooldown = true;
          },
          retry() {
            assert.fail("cooldown-skipped delivery must ack without retry");
          }
        },
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_bypass", bypass_coalesce: true },
          ack() {
            ackBypass = true;
          },
          retry() {
            assert.fail("bypassed fail-closed delivery must ack without retry");
          }
        }
      ]
    },
    env
  );

  assert.equal(ackSuperseded, true);
  assert.equal(ackCooldown, true);
  assert.equal(ackBypass, true);

  assert.equal(mockDb.deliveries.get("dlv_turn_1").status, "skipped");
  assert.equal(mockDb.deliveries.get("dlv_turn_1").error_code, "SUPERSEDED_BY_NEWER_TURN");

  assert.equal(mockDb.deliveries.get("dlv_cool_next").status, "skipped");
  assert.equal(mockDb.deliveries.get("dlv_cool_next").error_code, "SESSION_COOLDOWN_ACTIVE");

  // bypass_coalesce skips supersede check & proceeds into webhook resolution
  assert.notEqual(mockDb.deliveries.get("dlv_bypass").status, "skipped");
  assert.equal(mockDb.deliveries.get("dlv_bypass").error_code, "CHANNEL_UNBOUND_OR_REVOKED");
});

test("shared createSqliteD1 enforces D1_TYPE_ERROR on undefined bind, PRAGMA foreign_keys=ON, and serialized batch()", async () => {
  const db = createSqliteD1();

  assert.throws(
    () => db.prepare("SELECT * FROM nodes WHERE id = ?1").bind(undefined),
    /D1_TYPE_ERROR/
  );

  await assert.rejects(
    () =>
      db
        .prepare(
          `INSERT INTO threads (id, title, node_id, workdir, project_key, agent, created_at, updated_at)
           VALUES ('thr_orphan', 'orphan', 'missing-node', '/tmp', 'demo', 'agy', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')`
        )
        .run(),
    /FOREIGN KEY constraint failed/
  );

  const now = "2026-12-02T00:00:00.000Z";
  await Promise.all([
    db.batch([
      db
        .prepare(
          `INSERT INTO nodes (id, display_name, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)`
        )
        .bind("batch-a", "Batch A", now)
    ]),
    db.batch([
      db
        .prepare(
          `INSERT INTO nodes (id, display_name, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)`
        )
        .bind("batch-b", "Batch B", now)
    ])
  ]);
  const countRow = await db.prepare("SELECT COUNT(*) AS cnt FROM nodes").first();
  assert.equal(Number(countRow.cnt), 2);
});
