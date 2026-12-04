import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import "../test/helpers/ts-loader.mjs";
import { createSqliteD1, migrationsDir } from "../test/helpers/sqlite-d1.mjs";

const workerModule = await import("./index.ts");
const worker = workerModule.default;
const { upsertNodeHello } = await import("./domains/nodes/repo.ts");
const {
  buildDiscordEmbed,
  extractLeadSummary,
  formatMarkdownForDiscord,
  normalizeLocalFileMarkdownLinks,
  truncateMarkdownSafe
} = await import("./shared/notify-formatting.ts");
const { extractProjectBasename } = await import("./shared/ids.ts");
const { resolveWorkspaceProjectKey } = await import("./shared/db-helpers.ts");
const { matchesNotifyRoute, matchesProjectFilter } = await import("./domains/notifications/planner.ts");
const { normalizeBarkConfig, normalizeDiscordConfig } = await import("./domains/notifications/schema.ts");
const { sha256Hex } = await import("./ulid.ts");

function createTestHarness({ quietSec = "0", cooldownSec = "0" } = {}) {
  const db = createSqliteD1();
  const queuedSendRecords = [];
  const waitUntilPromises = [];

  const env = {
    DB: db,
    HUB_PUBLIC_URL: "https://ahub.bobocai.win",
    DEFAULT_MAX_DEPTH: "1",
    LEASE_TTL_SECONDS: "90",
    WEBHOOK_ENCRYPTION_KEY: "test-encryption-secret-notify-channels",
    NATIVE_NOTIFY_QUIET_SEC: quietSec,
    NATIVE_NOTIFY_COOLDOWN_SEC: cooldownSec,
    NOTIFY_QUEUE: {
      async send(msg, options) {
        queuedSendRecords.push({ msg, options });
      }
    },
    NODE_HUB: {
      idFromName(name) {
        return name;
      },
      get() {
        return {
          async fetch() {
            return Response.json({ ok: true });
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

  async function flushWaitUntil() {
    while (waitUntilPromises.length > 0) {
      const batch = waitUntilPromises.splice(0, waitUntilPromises.length);
      await Promise.allSettled(batch);
    }
  }

  async function callApi(method, reqPath, token, body) {
    const init = {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    };
    const resp = await worker.fetch(new Request(`https://ahub.bobocai.win${reqPath}`, init), env, execCtx);
    await flushWaitUntil();
    const json = await resp.json();
    return { status: resp.status, json };
  }

  async function consumeQueue(indices) {
    const picked = indices ? indices.map((i) => queuedSendRecords[i]) : queuedSendRecords.splice(0);
    const acked = [];
    const retried = [];
    await worker.queue(
      {
        messages: picked.map((rec) => ({
          attempts: 1,
          body: rec.msg,
          ack() {
            acked.push(rec.msg);
          },
          retry(opts) {
            retried.push({ msg: rec.msg, opts });
          }
        }))
      },
      env
    );
    await flushWaitUntil();
    return { acked, retried };
  }

  return { db, env, queuedSendRecords, callApi, consumeQueue };
}

async function seedNodesAndTokens(harness) {
  const now = "2026-11-30T05:00:00.000Z";
  const adminTok = "ahub_adm_channels_test_secret_01";
  const clientTok = "ahub_cli_channels_test_secret_01";
  const macNodeTok = "ahub_nod_channels_mac_secret_01";
  const mbpNodeTok = "ahub_nod_channels_mbp_secret_01";
  const omarchyNodeTok = "ahub_nod_channels_omr_secret_01";

  await upsertNodeHello(harness.db, "macmini", {
    version: "0.3.0",
    os: "darwin",
    arch: "arm64",
    max_concurrency: 4,
    capabilities: {},
    workspaces: [
      { key: "agent-hub", path: "/Users/demo/workspace/agent-hub" },
      { key: "other-repo", path: "/Users/demo/workspace/other-repo" },
      { key: "cnb/task-box", path: "/Volumes/fanxiang/cnb/task-box" }
    ]
  });
  await upsertNodeHello(harness.db, "mbp", {
    version: "0.3.0",
    os: "darwin",
    arch: "arm64",
    max_concurrency: 4,
    capabilities: {},
    workspaces: [{ key: "agent-hub", path: "/Users/demo/workspace/agent-hub" }]
  });
  await upsertNodeHello(harness.db, "omarchy", {
    version: "0.3.0",
    os: "linux",
    arch: "amd64",
    max_concurrency: 4,
    capabilities: {},
    workspaces: [{ key: "task-box", path: "/home/bobocai/Documents/cnb/task-box" }]
  });

  const keys = [
    { id: "key_adm_ch01", name: "admin", scope: "admin", bound: null, token: adminTok, board: '["*"]' },
    { id: "key_cli_ch01", name: "client", scope: "client", bound: null, token: clientTok, board: '["proj"]' },
    { id: "key_nod_mac1", name: "macmini", scope: "node", bound: "macmini", token: macNodeTok, board: "[]" },
    { id: "key_nod_mbp1", name: "mbp", scope: "node", bound: "mbp", token: mbpNodeTok, board: "[]" },
    { id: "key_nod_omr1", name: "omarchy", scope: "node", bound: "omarchy", token: omarchyNodeTok, board: "[]" }
  ];
  for (const k of keys) {
    const hash = await sha256Hex(k.token);
    harness.db.sqlite
      .prepare(
        `INSERT INTO api_keys (id, name, scope, bound_node_id, key_prefix, key_sha256, allowed_nodes_json, allowed_board_prefixes_json, allow_unsandboxed, max_depth_limit, notify_webhook_ciphertext, notify_webhook_host, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, '[]', ?7, 1, 2, '', '', ?8)`
      )
      .run(k.id, k.name, k.scope, k.bound, k.token.slice(0, 14), hash, k.board, now);
  }

  return { adminTok, clientTok, macNodeTok, mbpNodeTok, omarchyNodeTok };
}

test("0011 migration upgrades 0007 default nodes to 4-item default, preserves custom nodes and deliveries, rebuilds indexes, and passes FK check", () => {
  const db = createSqliteD1({ upToMigration: "0010_labels_and_structured_result.sql" });
  const now = "2026-11-30T01:00:00.000Z";

  // Seed one node with exact 0007 7-item default and one node with custom config
  db.sqlite
    .prepare(
      `INSERT INTO nodes (id, display_name, os, arch, version, capabilities_json, workspaces_json, status, max_concurrency, active_runs_count, created_at, updated_at)
       VALUES ('macmini', 'Mac mini', 'darwin', 'arm64', '0.2.0', '{}', '[]', 'online', 4, 0, ?, ?)`
    )
    .run(now, now);
  db.sqlite
    .prepare(
      `INSERT INTO nodes (id, display_name, os, arch, version, capabilities_json, workspaces_json, status, max_concurrency, active_runs_count, default_notify_events_json, created_at, updated_at)
       VALUES ('mbp', 'MBP Custom', 'darwin', 'arm64', '0.2.0', '{}', '[]', 'online', 4, 0, '["run_failed","native_interaction_needed","board_question_opened"]', ?, ?)`
    )
    .run(now, now);

  // Seed existing delivery prior to 0011
  db.sqlite
    .prepare(
      `INSERT INTO notification_deliveries (
         id, source_kind, source_id, trigger_event, node_id,
         channel_kind, channel_id, channel_label, target_host, route_mode,
         status, attempts, http_status, error_code, error_message, sent_at, created_at, updated_at
       ) VALUES (
         'dlv_PRE0011', 'native_event', 'evt_PRE0011', 'interaction_needed', 'macmini',
         'bot_webhook', 'key_PRE0011', 'bot-old', 'hooks.x.ai', 'node_default',
         'sent', 1, 200, '', '', ?, ?, ?
       )`
    )
    .run(now, now, now);

  // Apply 0011 migration
  const sql0011 = fs.readFileSync(
    path.join(migrationsDir, "0011_notify_channels_and_routes.sql"),
    "utf8"
  );
  db.sqlite.exec(sql0011);

  const macNode = db.sqlite
    .prepare(`SELECT default_notify_events_json FROM nodes WHERE id = 'macmini'`)
    .get();
  assert.deepEqual(JSON.parse(macNode.default_notify_events_json), [
    "run_needs_approval",
    "run_failed",
    "run_done",
    "run_cancelled"
  ]);

  const mbpNode = db.sqlite
    .prepare(`SELECT default_notify_events_json FROM nodes WHERE id = 'mbp'`)
    .get();
  assert.deepEqual(JSON.parse(mbpNode.default_notify_events_json), [
    "run_failed",
    "native_interaction_needed",
    "board_question_opened"
  ]);

  const preserved = db.sqlite
    .prepare(`SELECT * FROM notification_deliveries WHERE id = 'dlv_PRE0011'`)
    .get();
  assert.equal(preserved.channel_kind, "bot_webhook");
  assert.equal(preserved.status, "sent");

  // New bark/discord + route_mode='rule' inserts must succeed
  db.sqlite
    .prepare(
      `INSERT INTO notification_deliveries (
         id, source_kind, source_id, trigger_event, node_id,
         channel_kind, channel_id, channel_label, target_host, route_mode,
         status, attempts, http_status, error_code, error_message, sent_at, created_at, updated_at
       ) VALUES (
         'dlv_POST0011B', 'native_event', 'evt_POST0011', 'interaction_needed', 'macmini',
         'bark', 'chn_01BARK', 'My Bark', 'bark.example.com', 'rule',
         'queued', 0, NULL, '', '', NULL, ?, ?
       )`
    )
    .run(now, now);
  db.sqlite
    .prepare(
      `INSERT INTO notification_deliveries (
         id, source_kind, source_id, trigger_event, node_id,
         channel_kind, channel_id, channel_label, target_host, route_mode,
         status, attempts, http_status, error_code, error_message, sent_at, created_at, updated_at
       ) VALUES (
         'dlv_POST0011D', 'run', 'run_POST0011', 'failed', 'macmini',
         'discord', 'chn_01DISC', 'Ops Discord', 'discord.com', 'rule',
         'queued', 0, NULL, '', '', NULL, ?, ?
       )`
    )
    .run(now, now);

  // Check all 3 rebuilt delivery indexes + routes index
  const dlvIndexes = db.sqlite
    .prepare(`PRAGMA index_list('notification_deliveries')`)
    .all()
    .map((r) => r.name);
  assert.ok(dlvIndexes.includes("idx_deliveries_source"));
  assert.ok(dlvIndexes.includes("idx_deliveries_status_updated"));
  assert.ok(dlvIndexes.includes("idx_deliveries_channel_sent"));

  const routeIndexes = db.sqlite
    .prepare(`PRAGMA index_list('notification_routes')`)
    .all()
    .map((r) => r.name);
  assert.ok(routeIndexes.includes("idx_notify_routes_enabled_node"));

  const fkViolations = db.sqlite.prepare(`PRAGMA foreign_key_check`).all();
  assert.deepEqual(fkViolations, []);
});

test("normalizeBarkConfig, normalizeDiscordConfig, and matchesNotifyRoute handle URL variants and device+project boundaries", () => {
  // Bark separate server_url + device_key (including subpath & /push stripping)
  const b1 = normalizeBarkConfig({
    serverUrl: "https://bark.example.com/sub/push/",
    deviceKey: "KEY_ABC_123",
    group: "work",
    sound: "bell",
    authHeader: "Bearer secret-tok"
  });
  assert.equal(b1.secret.server_url, "https://bark.example.com/sub");
  assert.equal(b1.secret.device_key, "KEY_ABC_123");
  assert.equal(b1.targetHost, "bark.example.com");
  assert.equal(b1.hasAuthHeader, true);

  // Bark full App URL pasted into server_url with empty device_key
  const b2 = normalizeBarkConfig({
    serverUrl: "https://bark.example.com/my-bark/DEVICE_KEY_999/"
  });
  assert.equal(b2.secret.server_url, "https://bark.example.com/my-bark");
  assert.equal(b2.secret.device_key, "DEVICE_KEY_999");

  // Bark root full URL auto-split
  const b3 = normalizeBarkConfig({
    serverUrl: "https://bark.example.com/ROOTKEY"
  });
  assert.equal(b3.secret.server_url, "https://bark.example.com");
  assert.equal(b3.secret.device_key, "ROOTKEY");

  // Bark rejections
  assert.throws(() => normalizeBarkConfig({ serverUrl: "https://bark.example.com/push" }), /device_key/);
  assert.throws(() => normalizeBarkConfig({ serverUrl: "http://bark.example.com/KEY1" }), /https/);
  assert.throws(() => normalizeBarkConfig({ serverUrl: "https://user:pass@bark.example.com/KEY1" }), /credentials/);
  assert.throws(
    () => normalizeBarkConfig({ serverUrl: "https://bark.example.com", deviceKey: "has space" }),
    /no whitespace/
  );

  // Discord official & self-hosted proxy URLs
  const d1 = normalizeDiscordConfig({
    webhookUrl: "https://discord.com/api/webhooks/123456789/token_xyz",
    username: "ahub-alerts"
  });
  assert.equal(d1.targetHost, "discord.com");
  assert.equal(d1.discordUsername, "ahub-alerts");

  const d2 = normalizeDiscordConfig({
    webhookUrl: "https://discord-proxy.example.com/hook/ops"
  });
  assert.equal(d2.targetHost, "discord-proxy.example.com");

  assert.throws(
    () => normalizeDiscordConfig({ webhookUrl: "https://discord.com/api/webhooks/123456789" }),
    /\/api\/webhooks\//
  );
  assert.throws(
    () => normalizeDiscordConfig({ webhookUrl: "http://discord.com/api/webhooks/1/2" }),
    /https/
  );

  // Project matching across macmini / mbp / omarchy
  assert.equal(extractProjectBasename("/Volumes/fanxiang/cnb/task-box/"), "task-box");
  assert.equal(
    resolveWorkspaceProjectKey(
      [
        { key: "cnb", path: "/Volumes/fanxiang/cnb" },
        { key: "cnb/task-box", path: "/Volumes/fanxiang/cnb/task-box" }
      ],
      "/Volumes/fanxiang/cnb/task-box/src"
    ),
    "cnb/task-box"
  );

  assert.equal(
    matchesProjectFilter("task-box", { workdir: "/Volumes/fanxiang/cnb/task-box" }),
    true
  );
  assert.equal(
    matchesProjectFilter("task-box", { workdir: "/home/bobocai/Documents/cnb/task-box" }),
    true
  );
  assert.equal(
    matchesProjectFilter("cnb/task-box", { workdir: "/home/bobocai/Documents/cnb/task-box" }),
    true
  );
  assert.equal(
    matchesProjectFilter("cnb/task-box", { workdir: "/home/bobocai/Documents/cnb/task-box-2" }),
    false
  );
  assert.equal(matchesProjectFilter("/a/foo", { workdir: "/a/foo" }), true);
  assert.equal(matchesProjectFilter("/a/foo", { workdir: "/a/foo/bar" }), true);
  assert.equal(matchesProjectFilter("/a/foo", { workdir: "/a/foobar" }), false);
  assert.equal(matchesProjectFilter("demo", { boardChannel: "proj/demo" }), true);
  assert.equal(matchesProjectFilter("proj/demo", { boardChannel: "proj/demo/sub" }), true);
  assert.equal(matchesProjectFilter("proj/demo", { boardChannel: "proj/demo2" }), false);

  // matchesNotifyRoute
  assert.equal(
    matchesNotifyRoute(
      {
        enabled: true,
        node_id: "macmini",
        project_match: "agent-hub",
        event_filter: ["native_interaction_needed"]
      },
      {
        nodeId: "macmini",
        workdir: "/Users/demo/workspace/agent-hub",
        projectKey: "agent-hub",
        filterKey: "native_interaction_needed"
      }
    ),
    true
  );
  assert.equal(
    matchesNotifyRoute(
      {
        enabled: true,
        node_id: "macmini",
        project_match: "agent-hub",
        event_filter: ["native_interaction_needed"]
      },
      {
        nodeId: "mbp",
        workdir: "/Users/demo/workspace/agent-hub",
        projectKey: "agent-hub",
        filterKey: "native_interaction_needed"
      }
    ),
    false
  );
});

test("All 9 notify-channels and notify-routes endpoints enforce strict 403 FORBIDDEN_SCOPE for client and node tokens", async () => {
  const harness = createTestHarness();
  const { clientTok, macNodeTok } = await seedNodesAndTokens(harness);

  const probes = [
    ["GET", "/api/v1/notify-channels", undefined],
    ["POST", "/api/v1/notify-channels", { kind: "bark", name: "x", server_url: "https://bark.example.com/k" }],
    ["PATCH", "/api/v1/notify-channels/chn_01MISSING", { enabled: false }],
    ["DELETE", "/api/v1/notify-channels/chn_01MISSING", undefined],
    ["POST", "/api/v1/notify-channels/chn_01MISSING/test", {}],
    ["GET", "/api/v1/notify-routes", undefined],
    ["POST", "/api/v1/notify-routes", { channel_kind: "bark", channel_id: "chn_01MISSING" }],
    ["PATCH", "/api/v1/notify-routes/nrt_01MISSING", { enabled: false }],
    ["DELETE", "/api/v1/notify-routes/nrt_01MISSING", undefined]
  ];

  for (const tok of [clientTok, macNodeTok]) {
    for (const [method, reqPath, body] of probes) {
      const res = await harness.callApi(method, reqPath, tok, body);
      assert.equal(res.status, 403, `${method} ${reqPath} must return 403`);
      assert.equal(res.json.error.code, "FORBIDDEN_SCOPE");
    }
  }
});

test("Bark & Discord CRUD, secret redaction, secret rotation, and synchronous /test against real local HTTP server", async (t) => {
  const barkRequests = [];
  let barkMode = "ok";
  const barkServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      barkRequests.push({
        url: req.url,
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8"))
      });
      if (barkMode === "ok") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 200, message: "success" }));
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 400, message: "invalid device key" }));
      }
    });
  });
  await new Promise((resolve) => barkServer.listen(0, "127.0.0.1", resolve));
  t.after(() => barkServer.close());
  const barkPort = barkServer.address().port;

  const discordRequests = [];
  let discordStatus = 204;
  const discordServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      discordRequests.push({
        url: req.url,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8"))
      });
      if (discordStatus === 204) {
        res.writeHead(204);
        res.end();
      } else {
        res.writeHead(discordStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Unknown Webhook" }));
      }
    });
  });
  await new Promise((resolve) => discordServer.listen(0, "127.0.0.1", resolve));
  t.after(() => discordServer.close());
  const discordPort = discordServer.address().port;

  const harness = createTestHarness();
  const { adminTok } = await seedNodesAndTokens(harness);

  // Create Bark channel using full push URL auto-split + auth_header
  const createBark = await harness.callApi("POST", "/api/v1/notify-channels", adminTok, {
    kind: "bark",
    name: "iPhone Bark",
    server_url: `http://127.0.0.1:${barkPort}/BARK_SECRET_KEY_1/`,
    group: "ahub-ops",
    sound: "bell",
    auth_header: "Bearer BARK_AUTH_SECRET_1"
  });
  assert.equal(createBark.status, 201);
  const barkId = createBark.json.channel.id;
  assert.match(barkId, /^chn_/);
  assert.equal(createBark.json.channel.kind, "bark");
  assert.equal(createBark.json.channel.target_host, `127.0.0.1:${barkPort}`);
  assert.equal(createBark.json.channel.has_secret, true);
  assert.equal(createBark.json.channel.has_auth_header, true);
  assert.equal(createBark.json.channel.bark_group, "ahub-ops");
  assert.equal(createBark.json.channel.bark_sound, "bell");
  const barkRawJson = JSON.stringify(createBark.json);
  assert.equal(barkRawJson.includes("BARK_SECRET_KEY_1"), false);
  assert.equal(barkRawJson.includes("BARK_AUTH_SECRET_1"), false);
  assert.equal(barkRawJson.includes("config_ciphertext"), false);

  // Create Discord channel
  const createDiscord = await harness.callApi("POST", "/api/v1/notify-channels", adminTok, {
    kind: "discord",
    name: "Ops Discord",
    webhook_url: `http://127.0.0.1:${discordPort}/api/webhooks/999/DISCORD_SECRET_TOK_1`,
    username: "agent-hub-bot"
  });
  assert.equal(createDiscord.status, 201);
  const discordId = createDiscord.json.channel.id;
  const discordRawJson = JSON.stringify(createDiscord.json);
  assert.equal(discordRawJson.includes("DISCORD_SECRET_TOK_1"), false);
  assert.equal(discordRawJson.includes("webhook_url"), false);

  // GET list redacts all secrets
  const listed = await harness.callApi("GET", "/api/v1/notify-channels", adminTok);
  assert.equal(listed.status, 200);
  assert.equal(listed.json.channels.length, 2);
  const listedStr = JSON.stringify(listed.json);
  assert.equal(listedStr.includes("BARK_SECRET_KEY_1"), false);
  assert.equal(listedStr.includes("BARK_AUTH_SECRET_1"), false);
  assert.equal(listedStr.includes("DISCORD_SECRET_TOK_1"), false);

  // Synchronous /test on Bark (200 {code:200})
  const barkTestOk = await harness.callApi("POST", `/api/v1/notify-channels/${barkId}/test`, adminTok, {});
  assert.equal(barkTestOk.status, 200);
  assert.equal(barkTestOk.json.delivered, true);
  assert.equal(barkTestOk.json.http_status, 200);
  assert.equal(barkTestOk.json.channel.failure_count, 0);
  assert.ok(barkTestOk.json.channel.last_sent_at);
  assert.equal(barkRequests.length, 1);
  assert.equal(barkRequests[0].url, "/push");
  assert.equal(barkRequests[0].headers.authorization, "Bearer BARK_AUTH_SECRET_1");
  assert.equal(barkRequests[0].body.device_key, "BARK_SECRET_KEY_1");
  assert.equal(barkRequests[0].body.group, "ahub-ops");
  assert.equal(barkRequests[0].body.sound, "bell");

  // PATCH Bark name only preserves secret & auth_header
  const patchNameOnly = await harness.callApi("PATCH", `/api/v1/notify-channels/${barkId}`, adminTok, {
    name: "iPhone Pro Bark"
  });
  assert.equal(patchNameOnly.status, 200);
  assert.equal(patchNameOnly.json.channel.name, "iPhone Pro Bark");
  assert.equal(patchNameOnly.json.channel.has_auth_header, true);

  // PATCH Bark with wrong kind field -> 400
  const badCrossPatch = await harness.callApi("PATCH", `/api/v1/notify-channels/${barkId}`, adminTok, {
    webhook_url: `http://127.0.0.1:${discordPort}/api/webhooks/1/2`
  });
  assert.equal(badCrossPatch.status, 400);

  // Rotate Bark device_key and clear auth_header
  const rotateBark = await harness.callApi("PATCH", `/api/v1/notify-channels/${barkId}`, adminTok, {
    device_key: "BARK_ROTATED_KEY_2",
    clear_auth_header: true
  });
  assert.equal(rotateBark.status, 200);
  assert.equal(rotateBark.json.channel.has_auth_header, false);

  await harness.callApi("POST", `/api/v1/notify-channels/${barkId}/test`, adminTok, {});
  assert.equal(barkRequests.length, 2);
  assert.equal(barkRequests[1].body.device_key, "BARK_ROTATED_KEY_2");
  assert.equal(barkRequests[1].headers.authorization, undefined);

  // Bark JSON code=400 treated as rejected
  barkMode = "bad_key";
  const barkTestFail = await harness.callApi("POST", `/api/v1/notify-channels/${barkId}/test`, adminTok, {});
  assert.equal(barkTestFail.status, 200);
  assert.equal(barkTestFail.json.delivered, false);
  assert.equal(barkTestFail.json.error_code, "BARK_DELIVERY_FAILED");
  assert.equal(barkTestFail.json.channel.failure_count, 1);

  // Discord /test 204 success and 404 rejection
  const discOk = await harness.callApi("POST", `/api/v1/notify-channels/${discordId}/test`, adminTok, {});
  assert.equal(discOk.status, 200);
  assert.equal(discOk.json.delivered, true);
  assert.equal(discOk.json.http_status, 204);
  assert.equal(discordRequests.length, 1);
  assert.equal(discordRequests[0].body.username, "agent-hub-bot");

  discordStatus = 404;
  const discFail = await harness.callApi("POST", `/api/v1/notify-channels/${discordId}/test`, adminTok, {});
  assert.equal(discFail.status, 200);
  assert.equal(discFail.json.delivered, false);
  assert.equal(discFail.json.http_status, 404);
  assert.equal(discFail.json.error_code, "DISCORD_DELIVERY_FAILED");
  assert.equal(discFail.json.channel.failure_count, 1);
});

test("Device + Project route delivery, cross-machine matching, dedup, Bot Webhook rule fail-closed, cascade delete, and coalescing+redeliver", async (t) => {
  const barkHits = [];
  const discordHits = [];
  const botHits = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (req.url === "/bark/push") {
        barkHits.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 200, message: "success" }));
      } else if (req.url === "/discord") {
        discordHits.push(body);
        res.writeHead(204);
        res.end();
      } else if (req.url === "/bot") {
        botHits.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const baseHttp = `http://127.0.0.1:${server.address().port}`;

  const harness = createTestHarness({ quietSec: "60", cooldownSec: "300" });
  const { adminTok, macNodeTok, mbpNodeTok, omarchyNodeTok } = await seedNodesAndTokens(harness);

  // Verify upsertNodeHello creates nodes without retired default_notify_* fields
  const nodesRes = await harness.callApi("GET", "/api/v1/nodes", adminTok);
  const macNode = nodesRes.json.nodes.find((n) => n.id === "macmini");
  assert.equal("default_notify_key_id" in macNode, false);
  assert.equal("default_notify_events" in macNode, false);

  // Create Bark, Discord, and client Bot Key
  const barkCh = (
    await harness.callApi("POST", "/api/v1/notify-channels", adminTok, {
      kind: "bark",
      name: "iPhone",
      server_url: `${baseHttp}/bark`,
      device_key: "BARK_DEV_01"
    })
  ).json.channel;
  const discordCh = (
    await harness.callApi("POST", "/api/v1/notify-channels", adminTok, {
      kind: "discord",
      name: "Discord Ops",
      webhook_url: `${baseHttp}/discord`
    })
  ).json.channel;
  const botKey = (
    await harness.callApi("POST", "/api/v1/keys", adminTok, {
      name: "rule-bot",
      scope: "client",
      allowed_nodes: ["macmini", "omarchy"],
      webhook_url: `${baseHttp}/bot`,
      webhook_key: "bot-rule-secret"
    })
  ).json.key;

  // Retired node default_notify_key_id on PATCH /api/v1/nodes/:id is rejected with 400
  const retiredPatch = await harness.callApi("PATCH", "/api/v1/nodes/macmini", adminTok, {
    default_notify_key_id: botKey.id
  });
  assert.equal(retiredPatch.status, 400);

  // Route 1: (macmini, agent-hub) -> Bark
  const r1 = await harness.callApi("POST", "/api/v1/notify-routes", adminTok, {
    name: "macmini agent-hub bark",
    node_id: "macmini",
    project_match: "agent-hub",
    channel_kind: "bark",
    channel_id: barkCh.id,
    event_filter: ["native_interaction_needed", "native_turn_summary", "board_question_opened"]
  });
  assert.equal(r1.status, 201);
  assert.equal(r1.json.route.channel_valid, true);

  // Route 2 (duplicate target for dedup test): (macmini, /Users/demo/workspace/agent-hub) -> same Bark
  const r2Dup = await harness.callApi("POST", "/api/v1/notify-routes", adminTok, {
    name: "macmini agent-hub bark dup",
    node_id: "macmini",
    project_match: "/Users/demo/workspace/agent-hub",
    channel_kind: "bark",
    channel_id: barkCh.id,
    event_filter: ["native_interaction_needed"]
  });
  assert.equal(r2Dup.status, 201);

  // Route 3: (macmini, agent-hub) -> Discord
  const r3 = await harness.callApi("POST", "/api/v1/notify-routes", adminTok, {
    name: "macmini agent-hub discord",
    node_id: "macmini",
    project_match: "agent-hub",
    channel_kind: "discord",
    channel_id: discordCh.id,
    event_filter: ["native_interaction_needed", "run_failed"]
  });
  assert.equal(r3.status, 201);

  // Route 4: (any node, task-box) -> Bark
  const r4 = await harness.callApi("POST", "/api/v1/notify-routes", adminTok, {
    name: "any task-box bark",
    node_id: "",
    project_match: "task-box",
    channel_kind: "bark",
    channel_id: barkCh.id,
    event_filter: ["native_interaction_needed"]
  });
  assert.equal(r4.status, 201);

  // Route 5: (omarchy, task-box) -> bot_webhook (to test bot_webhook rule + fail-closed on revoke)
  const r5 = await harness.callApi("POST", "/api/v1/notify-routes", adminTok, {
    name: "omarchy task-box bot",
    node_id: "omarchy",
    project_match: "task-box",
    channel_kind: "bot_webhook",
    channel_id: botKey.id,
    event_filter: ["native_interaction_needed"]
  });
  assert.equal(r5.status, 201);

  // A. Matching (macmini, agent-hub) -> hits Bark ONCE (deduped across r1 & r2Dup) + Discord ONCE, NOT default Bot!
  const evMatch = await harness.callApi("POST", "/api/v1/nodes/macmini/native-events", macNodeTok, {
    event_id: "claude:sess_a:ask_1",
    agent: "claude",
    event_kind: "interaction_needed",
    native_session_id: "sess_a",
    workdir: "/Users/demo/workspace/agent-hub",
    title: "Approve deploy token=raw_bark_secret",
    summary: "Run migration with ahub_cli_leaksecret1234",
    source: "claude-hook"
  });
  assert.equal(evMatch.status, 202);
  assert.equal(harness.queuedSendRecords.length, 2); // 1 bark (deduped) + 1 discord
  await harness.consumeQueue();
  assert.equal(barkHits.length, 1);
  assert.equal(discordHits.length, 1);
  assert.equal(botHits.length, 0); // default Bot skipped due to 4-item default!
  assert.equal(barkHits[0].title.includes("raw_bark_secret"), false);
  assert.equal(barkHits[0].body.includes("leaksecret1234"), false);
  assert.equal(barkHits[0].level, "timeSensitive");
  assert.equal(discordHits[0].embeds[0].description.includes("leaksecret1234"), false);

  // B. Non-matching project on macmini (other-repo) -> 0 deliveries
  const evOtherRepo = await harness.callApi("POST", "/api/v1/nodes/macmini/native-events", macNodeTok, {
    event_id: "claude:sess_b:ask_1",
    agent: "claude",
    event_kind: "interaction_needed",
    native_session_id: "sess_b",
    workdir: "/Users/demo/workspace/other-repo",
    title: "Other repo",
    summary: "Should not trigger agent-hub routes",
    source: "claude-hook"
  });
  assert.equal(evOtherRepo.status, 200);
  assert.equal(evOtherRepo.json.event.notify_status, "skipped");
  assert.equal(harness.queuedSendRecords.length, 0);

  // C. Non-matching node for agent-hub (mbp) -> 0 deliveries
  const evWrongNode = await harness.callApi("POST", "/api/v1/nodes/mbp/native-events", mbpNodeTok, {
    event_id: "claude:sess_c:ask_1",
    agent: "claude",
    event_kind: "interaction_needed",
    native_session_id: "sess_c",
    workdir: "/Users/demo/workspace/agent-hub",
    title: "MBP agent-hub",
    summary: "Route is scoped to macmini only",
    source: "claude-hook"
  });
  assert.equal(evWrongNode.status, 200);
  assert.equal(evWrongNode.json.event.notify_status, "skipped");
  assert.equal(harness.queuedSendRecords.length, 0);

  // D. Cross-machine (any node, task-box): matches both /Volumes/fanxiang/cnb/task-box (macmini) and /home/bobocai/Documents/cnb/task-box (omarchy)
  const evTaskMac = await harness.callApi("POST", "/api/v1/nodes/macmini/native-events", macNodeTok, {
    event_id: "claude:sess_tb1:ask_1",
    agent: "claude",
    event_kind: "interaction_needed",
    native_session_id: "sess_tb1",
    workdir: "/Volumes/fanxiang/cnb/task-box",
    title: "Task-box mac",
    summary: "Confirm mac",
    source: "claude-hook"
  });
  assert.equal(evTaskMac.status, 202);
  assert.equal(harness.queuedSendRecords.length, 1);

  const evTaskOmr = await harness.callApi("POST", "/api/v1/nodes/omarchy/native-events", omarchyNodeTok, {
    event_id: "claude:sess_tb2:ask_1",
    agent: "claude",
    event_kind: "interaction_needed",
    native_session_id: "sess_tb2",
    workdir: "/home/bobocai/Documents/cnb/task-box",
    title: "Task-box omarchy",
    summary: "Confirm omarchy",
    source: "claude-hook"
  });
  assert.equal(evTaskOmr.status, 202);
  assert.equal(harness.queuedSendRecords.length, 3); // +1 bark, +1 bot_webhook rule

  await harness.consumeQueue();
  assert.equal(barkHits.length, 3);
  assert.equal(botHits.length, 1);
  assert.equal(botHits[0].node_id, "omarchy");

  // E. Revoking botKey causes in-flight bot_webhook rule delivery to fail closed with CHANNEL_UNBOUND_OR_REVOKED
  const evBeforeRevoke = await harness.callApi("POST", "/api/v1/nodes/omarchy/native-events", omarchyNodeTok, {
    event_id: "claude:sess_tb3:ask_1",
    agent: "claude",
    event_kind: "interaction_needed",
    native_session_id: "sess_tb3",
    workdir: "/home/bobocai/Documents/cnb/task-box",
    title: "Before revoke",
    summary: "Will fail closed",
    source: "claude-hook"
  });
  assert.equal(evBeforeRevoke.status, 202);
  await harness.callApi("DELETE", `/api/v1/keys/${botKey.id}`, adminTok);
  await harness.consumeQueue();
  const revDetail = await harness.callApi("GET", `/api/v1/native-events/${evBeforeRevoke.json.event.id}`, adminTok);
  const botDlv = revDetail.json.deliveries.find((d) => d.channel_kind === "bot_webhook");
  assert.equal(botDlv.route_mode, "rule");
  assert.equal(botDlv.status, "failed");
  assert.equal(botDlv.error_code, "CHANNEL_UNBOUND_OR_REVOKED");
  assert.equal(botHits.length, 1); // no extra bot hit after revoke

  // F. Coalescing (quiet window + superseding) and single-channel redeliver on Bark
  const turn1 = await harness.callApi("POST", "/api/v1/nodes/macmini/native-events", macNodeTok, {
    event_id: "agy:sess_coal:turn1",
    agent: "agy",
    event_kind: "turn_summary",
    native_session_id: "sess_coal",
    workdir: "/Users/demo/workspace/agent-hub",
    title: "Turn 1",
    summary: "First summary",
    source: "agy-hook"
  });
  assert.equal(turn1.status, 202);
  assert.deepEqual(harness.queuedSendRecords[0].options, { delaySeconds: 60 });
  const dlvTurn1Id = harness.queuedSendRecords[0].msg.delivery_id;

  const turn2 = await harness.callApi("POST", "/api/v1/nodes/macmini/native-events", macNodeTok, {
    event_id: "agy:sess_coal:turn2",
    agent: "agy",
    event_kind: "turn_summary",
    native_session_id: "sess_coal",
    workdir: "/Users/demo/workspace/agent-hub",
    title: "Turn 2",
    summary: "Second summary",
    source: "agy-hook"
  });
  assert.equal(turn2.status, 202);
  const turn1Detail = await harness.callApi("GET", `/api/v1/native-events/${turn1.json.event.id}`, adminTok);
  assert.equal(turn1Detail.json.deliveries[0].status, "skipped");
  assert.equal(turn1Detail.json.deliveries[0].error_code, "SUPERSEDED_BY_NEWER_TURN");

  // Manual single-channel redeliver on skipped Bark delivery bypasses coalesce and delivers immediately
  harness.queuedSendRecords.length = 0;
  const redeliverRes = await harness.callApi(
    "POST",
    `/api/v1/native-events/${turn1.json.event.id}/redeliver`,
    adminTok,
    { delivery_id: dlvTurn1Id }
  );
  assert.equal(redeliverRes.status, 200);
  assert.equal(redeliverRes.json.requeued_count, 1);
  assert.equal(harness.queuedSendRecords[0].msg.bypass_coalesce, true);
  const barkBeforeRedeliver = barkHits.length;
  await harness.consumeQueue();
  assert.equal(barkHits.length, barkBeforeRedeliver + 1);

  // G. Board question matches project_match = "agent-hub" on channel "proj/agent-hub"
  const topicRes = await harness.callApi("POST", "/api/v1/board/topics", adminTok, {
    channel: "proj/agent-hub",
    title: "Wave 1 review"
  });
  assert.equal(topicRes.status, 201);
  harness.queuedSendRecords.length = 0;
  const qRes = await harness.callApi(
    "POST",
    `/api/v1/board/topics/${topicRes.json.topic.id}/messages`,
    adminTok,
    {
      kind: "question",
      text_md: "Ship Wave 1?",
      source_node: "macmini"
    }
  );
  assert.equal(qRes.status, 201);
  assert.equal(harness.queuedSendRecords.length, 1);
  const barkBeforeQ = barkHits.length;
  await harness.consumeQueue();
  assert.equal(barkHits.length, barkBeforeQ + 1);
  assert.ok(barkHits[barkHits.length - 1].url.includes("workspace=inbox"));

  // H. Deleting Bark channel cascades its 3 referencing routes while preserving Discord & Bot routes
  const delBark = await harness.callApi("DELETE", `/api/v1/notify-channels/${barkCh.id}`, adminTok);
  assert.equal(delBark.status, 200);
  assert.equal(delBark.json.deleted_id, barkCh.id);
  assert.equal(delBark.json.deleted_routes_count, 3);

  const remainingRoutes = await harness.callApi("GET", "/api/v1/notify-routes", adminTok);
  assert.equal(remainingRoutes.status, 200);
  assert.equal(remainingRoutes.json.routes.length, 2);
  assert.equal(
    remainingRoutes.json.routes.some((r) => r.channel_id === barkCh.id),
    false
  );
});

test("extractLeadSummary and formatMarkdownForDiscord format tables, clean file:// links, and truncate safely", () => {
  const report = [
    "已为三台主机全局安装两个 skill，均已软链生效。",
    "",
    "### 安装与验证结果",
    "",
    "| 主机 | 状态 | 覆盖宿主数 |",
    "| --- | --- | --- |",
    "| MacMini | `tracked` | 54 |",
    "| omarchy | `tracked` | 14 |",
    "",
    "```bash",
    "| kept | raw | inside | fence |",
    "echo [unchanged](file:///tmp/inside-fence.md)",
    "```",
    "",
    "- 详见 [antigravity-skills-path.md](file:///Users/demo/memory/notes/antigravity-skills-path.md) 与 [Docs](https://example.com/docs)。"
  ].join("\n");

  assert.equal(extractLeadSummary(report, 280), "已为三台主机全局安装两个 skill，均已软链生效。");
  assert.equal(extractLeadSummary("## 标题\n\n第一段正文。\n\n末尾备注。", 280), "第一段正文。");
  assert.equal(extractLeadSummary("```sh\necho hi\n```\n\n正文结论。", 280), "正文结论。");
  assert.equal(extractLeadSummary("# 只有标题", 280), "只有标题");

  const formatted = formatMarkdownForDiscord(report, 3500);
  assert.ok(formatted.includes("已为三台主机全局安装两个 skill，均已软链生效。"));
  assert.ok(formatted.includes("- **MacMini**：状态：`tracked` · 覆盖宿主数：54"));
  assert.ok(formatted.includes("- **omarchy**：状态：`tracked` · 覆盖宿主数：14"));
  assert.ok(formatted.includes("| kept | raw | inside | fence |"), "fenced code block stays untouched");
  assert.ok(formatted.includes("[unchanged](file:///tmp/inside-fence.md)"), "file link inside code fence stays untouched");
  assert.ok(formatted.includes("`antigravity-skills-path.md`"), "file:// link outside fence converts to inline code");
  assert.equal(formatted.includes("file:///Users/demo"), false, "local path must not leak outside fence");
  assert.ok(formatted.includes("[Docs](https://example.com/docs)"), "https link stays clickable");

  // Long fenced output truncates at line boundary, closes the open code fence, and stays within maxChars.
  const longCode = "前言说明\n\n```ts\n" + Array.from({ length: 120 }, (_, i) => `const line_${i} = "${"x".repeat(40)}";`).join("\n") + "\n```";
  const truncated = formatMarkdownForDiscord(longCode, 600);
  assert.ok(truncated.length <= 600, `expected <= 600, got ${truncated.length}`);
  assert.ok(truncated.includes("输出过长"));
  const fenceCount = (truncated.match(/^```/gm) ?? []).length;
  assert.equal(fenceCount % 2, 0, "truncated code fence must be balanced");

  // buildDiscordEmbed prefers discordBody over short body and still redacts secrets.
  const embed = buildDiscordEmbed(
    {
      sourceKind: "run",
      sourceId: "run_01TEST",
      triggerEvent: "done",
      nodeId: "macmini",
      projectLabel: "task-box",
      agentLabel: "agy",
      title: "[macmini · agy] 任务已完成",
      body: "短摘要",
      discordBody: "完整输出 token=sk-secret-value-1234567890",
      targetPath: "/?run=run_01TEST",
      urgent: false,
      color: 0x10b981,
      ts: "2026-12-01T12:00:00.000Z",
      card: { kind: "run", runId: "run_01TEST", trigger: "done", remoteControlUrl: "" }
    },
    "https://ahub.bobocai.win"
  );
  assert.ok(embed.description.includes("完整输出"));
  assert.equal(embed.description.includes("sk-secret-value-1234567890"), false);
});

test("normalizeLocalFileMarkdownLinks and truncateMarkdownSafe handle FILE:// links, fences, and mid-span cuts", () => {
  const input = [
    "Outside [notes.md](FILE:///Users/demo/notes.md) and [host.txt](file://localhost/tmp/host.txt).",
    "~~~md",
    "Inside [keep.md](FILE:///tmp/keep.md)",
    "~~~",
    "After [`already.ts`](file:///Users/demo/already.ts)."
  ].join("\n");

  const normalized = normalizeLocalFileMarkdownLinks(input);
  assert.equal(
    normalized,
    [
      "Outside `notes.md` and `host.txt`.",
      "~~~md",
      "Inside [keep.md](FILE:///tmp/keep.md)",
      "~~~",
      "After `already.ts`."
    ].join("\n")
  );

  // Mid-link truncation inside URL, right after ']', and inside label text
  const withLink = "Check [very long docs](https://example.com/a/b/c/d) next";
  assert.equal(truncateMarkdownSafe(withLink, 32), "Check…");
  assert.equal(truncateMarkdownSafe(withLink, 23), "Check…"); // right after ']'
  assert.equal(truncateMarkdownSafe(withLink, 15), "Check…"); // inside [very long...

  // Mid-backtick truncation (single and double backticks)
  assert.equal(truncateMarkdownSafe("Run `pnpm --filter @ahub/hub-worker test` now", 20), "Run…");
  assert.equal(truncateMarkdownSafe("Done `ok` then `unclosed_span", 18), "Done `ok` then…");
  assert.equal(truncateMarkdownSafe("Use ``code ` with tick`` ok", 16), "Use…");

  // Complete link strictly before cut is preserved; array[0] is not mistaken for a link
  assert.equal(truncateMarkdownSafe("See [ok](https://a.co) and more text", 27), "See [ok](https://a.co) and…");
  assert.equal(truncateMarkdownSafe("Items arr[0] and more text", 16), "Items arr[0] an…");

  // Code-point bounded with astral emoji
  const withEmoji = "🚀🔥✅ hello [link](https://example.com/long)";
  const emojiCut = truncateMarkdownSafe(withEmoji, 14);
  assert.equal(Array.from(emojiCut).length <= 14, true);
  assert.equal(emojiCut, "🚀🔥✅ hello…");

  // Open fenced code block closes cleanly on its own line within maxCodePoints
  const fenced = "Intro\n\n```ts\nconst alpha = 1;\nconst beta = 2;\nconst gamma = 3;\n```";
  const fencedCut = truncateMarkdownSafe(fenced, 38);
  assert.equal(Array.from(fencedCut).length <= 38, true);
  assert.equal((fencedCut.match(/^```/gm) ?? []).length % 2, 0);
  assert.equal(fencedCut.endsWith("\n```\n…"), true);

  // extractLeadSummary normalizes FILE:// to inline code and truncates mid-link cleanly
  assert.equal(
    extractLeadSummary("- 详见 [report.md](FILE:///Users/demo/report.md) 与 [ext](https://example.com/very/long/path)。", 30),
    "详见 `report.md` 与…"
  );

  // formatMarkdownForDiscord tiny maxChars fallback uses truncateMarkdownSafe
  const tinyFallback = formatMarkdownForDiscord("Read [guide](https://example.com/very/long/path)", 15);
  assert.equal(tinyFallback, "Read…");
});

test("run notify policies support mute suppression and admin explicit external channel selection", async () => {
  const { planNotificationDeliveries } = await import("./domains/notifications/planner.ts");

  const baseEvent = {
    sourceKind: "run",
    sourceId: "run_01PLAN",
    triggerEvent: "done",
    nodeId: "macmini",
    workdir: "/workspace/agent-hub",
    projectKey: "agent-hub",
    depth: 0,
    createdByKeyId: null,
    creatorKeyScope: null
  };
  const sharedCtx = {
    routes: [
      {
        id: "nrt_01RULE",
        name: "Default Bark Route",
        node_id: "macmini",
        project_match: "",
        channel_kind: "bark",
        channel_id: "chn_01BARK",
        channel_label: "My Bark",
        channel_target_host: "bark.example.com",
        channel_valid: true,
        event_filter: ["run_done", "run_failed"],
        enabled: true
      }
    ],
    webPushSubscriptions: [
      {
        id: "wps_01PUSH",
        label: "Browser",
        endpoint_host: "push.example.com",
        node_filter: [],
        event_filter: ["run_done", "run_failed"],
        enabled: true,
        revoked_at: null
      }
    ]
  };

  // 1. mute suppresses Track 1, Track 2 (routes), and Track 3 (web_push)
  const mutedPlan = planNotificationDeliveries(baseEvent, { runNotify: { target: "mute" } }, sharedCtx);
  assert.equal(mutedPlan.deliveries.length, 0);
  assert.equal(mutedPlan.explicitNotifyFailedClosed, false);

  // 2. target="channel" targets only the chosen channel (skipping unrelated Track 2 routes) while keeping web_push
  const explicitPlan = planNotificationDeliveries(
    baseEvent,
    { runNotify: { target: "channel", channel_id: "chn_01DISC" } },
    {
      ...sharedCtx,
      explicitChannel: {
        id: "chn_01DISC",
        kind: "discord",
        name: "Ops Discord",
        target_host: "discord.com",
        valid: true
      }
    }
  );
  assert.deepEqual(
    explicitPlan.deliveries.map((d) => ({ kind: d.channelKind, id: d.channelId, status: d.initialStatus })),
    [
      { kind: "discord", id: "chn_01DISC", status: "queued" },
      { kind: "web_push", id: "wps_01PUSH", status: "queued" }
    ]
  );

  // 3. Disabled/invalid explicit channel fails closed
  const brokenPlan = planNotificationDeliveries(
    baseEvent,
    { runNotify: { target: "channel", channel_id: "chn_01DISC" } },
    {
      ...sharedCtx,
      explicitChannel: {
        id: "chn_01DISC",
        kind: "discord",
        name: "Ops Discord",
        target_host: "discord.com",
        valid: false
      }
    }
  );
  assert.equal(brokenPlan.explicitNotifyFailedClosed, true);
  assert.equal(brokenPlan.deliveries[0].initialStatus, "failed");
  assert.equal(brokenPlan.deliveries[0].errorCode, "CHANNEL_UNBOUND_OR_REVOKED");

  // 4. End-to-end API authorization: client scope cannot use target="channel", admin requires existing channel_id
  const h = createTestHarness();
  const { adminTok, clientTok } = await seedNodesAndTokens(h);
  await upsertNodeHello(h.db, "macmini", {
    version: "0.5.2",
    os: "darwin",
    arch: "arm64",
    max_concurrency: 4,
    capabilities: {
      agents: { agy: { enabled: true, available: true, protocol: "acp", catalog_status: "ready", models: [] } }
    },
    workspaces: [{ key: "agent-hub", path: "/Users/demo/workspace/agent-hub" }]
  });
  const chResp = await h.callApi("POST", "/api/v1/notify-channels", adminTok, {
    kind: "discord",
    name: "Ops Discord",
    webhook_url: "https://discord.com/api/webhooks/123456/secret-token"
  });
  assert.equal(chResp.status, 201);
  const channelId = chResp.json.channel.id;

  const clientRejected = await h.callApi("POST", "/api/v1/runs", clientTok, {
    node_id: "macmini",
    workdir: "agent-hub",
    agent: "agy",
    prompt: "Check scope",
    notify: { target: "channel", channel_id: channelId }
  });
  assert.equal(clientRejected.status, 403);
  assert.equal(clientRejected.json.error.code, "FORBIDDEN_SCOPE");

  const missingCh = await h.callApi("POST", "/api/v1/runs", adminTok, {
    node_id: "macmini",
    workdir: "agent-hub",
    agent: "agy",
    prompt: "Check missing channel",
    notify: { target: "channel", channel_id: "chn_01MISSING999999" }
  });
  assert.equal(missingCh.status, 400);

  const okCh = await h.callApi("POST", "/api/v1/runs", adminTok, {
    node_id: "macmini",
    workdir: "agent-hub",
    agent: "agy",
    prompt: "Deliver to chosen channel",
    notify: { target: "channel", channel_id: channelId }
  });
  assert.equal(okCh.status, 202);
  const okMute = await h.callApi("POST", "/api/v1/runs", adminTok, {
    node_id: "macmini",
    workdir: "agent-hub",
    agent: "agy",
    prompt: "Mute all notifications",
    notify: { target: "mute" }
  });
  assert.equal(okMute.status, 202);
});
