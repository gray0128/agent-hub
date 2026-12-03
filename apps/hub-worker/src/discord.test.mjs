import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import "../test/helpers/ts-loader.mjs";
import { createSqliteD1, migrationsDir } from "../test/helpers/sqlite-d1.mjs";

// RFC-0002 Slice A–C behavior tests (03 §2.8, §4.5; 07 I-18..I-21, MG-8..MG-13). Every Discord credential and
// ID below is a placeholder; Ed25519 key pairs are generated per test run.

const worker = (await import("./index.ts")).default;
const { upsertNodeHello } = await import("./domains/nodes/repo.ts");
const { sha256Hex } = await import("./ulid.ts");

const APP_ADMIN = "100000000000000001";
const APP_CLIENT = "100000000000000002";
const APP_UNKNOWN = "100000000000000099";
const USER_OK = "200000000000000001";
const USER_OK_2 = "200000000000000002";
const USER_STRANGER = "200000000000000009";
const CHANNEL_ID = "300000000000000001";
const CHANNEL_ID_2 = "300000000000000002";
const EXPECTED_USER_AGENT = "DiscordBot (https://ahub.bobocai.win, 1.0)";
const TOKEN_ADMIN_BOT = "test-bot-token-admin-placeholder-0001";
const TOKEN_CLIENT_BOT = "test-bot-token-client-placeholder-0002";
const TOKEN_ROTATED = "test-bot-token-admin-rotated-0003";
const TEXT_UNAUTHORIZED = "当前 Discord 账号未授权";
const TEXT_STALE_CARD = "卡片已失效";
const TEXT_FORBIDDEN = "当前 Bot 绑定的 Key 无权执行此动作";
const TEXT_HANDLED = "已由其他入口处理";

async function startMockDiscord(t) {
  const state = {
    requests: [],
    apps: new Map(),
    messageResponses: [],
    nextMessageId: 1
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text ? JSON.parse(text) : null;
      const auth = req.headers.authorization ?? "";
      const userAgent = req.headers["user-agent"] ?? "";
      state.requests.push({ method: req.method, path: req.url, auth, userAgent, body });
      const reply = (status, json) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(json));
      };
      if (req.method === "GET" && req.url === "/applications/@me") {
        const app = state.apps.get(auth.replace(/^Bot /, ""));
        return app ? reply(200, app) : reply(401, { message: "401: Unauthorized", code: 0 });
      }
      if (req.method === "PUT" && /^\/applications\/\d+\/commands$/.test(req.url)) {
        return reply(200, body.map((c, i) => ({ ...c, id: `50000000000000000${i}` })));
      }
      if (req.method === "POST" && /^\/channels\/\d+\/messages$/.test(req.url)) {
        const next = state.messageResponses.shift();
        if (next) return reply(next.status, next.body);
        return reply(200, { id: `60000000000000000${state.nextMessageId++}` });
      }
      if (req.url.startsWith("/webhooks/")) {
        return reply(200, { id: "700000000000000001" });
      }
      reply(404, { message: "Unknown route" });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  state.base = `http://127.0.0.1:${server.address().port}`;
  state.of = (method, prefix) => state.requests.filter((r) => r.method === method && r.path.startsWith(prefix));
  return state;
}

function createHarness(mock, { encryptionKey = "test-encryption-secret-discord" } = {}) {
  const db = createSqliteD1();
  const queued = [];
  const pending = [];
  const env = {
    DB: db,
    HUB_PUBLIC_URL: "https://ahub.bobocai.win",
    DEFAULT_MAX_DEPTH: "1",
    LEASE_TTL_SECONDS: "90",
    WEBHOOK_ENCRYPTION_KEY: encryptionKey,
    DISCORD_API_BASE: mock.base,
    NATIVE_NOTIFY_QUIET_SEC: "0",
    NATIVE_NOTIFY_COOLDOWN_SEC: "0",
    NOTIFY_QUEUE: {
      async send(msg, options) {
        queued.push({ msg, options });
      }
    },
    NODE_HUB: {
      idFromName: (n) => n,
      get: () => ({ fetch: async () => Response.json({ ok: true }) })
    }
  };
  const execCtx = { waitUntil: (p) => pending.push(Promise.resolve(p)) };
  async function flush() {
    while (pending.length > 0) {
      await Promise.allSettled(pending.splice(0, pending.length));
    }
  }
  async function callApi(method, reqPath, token, body) {
    const resp = await worker.fetch(
      new Request(`https://ahub.bobocai.win${reqPath}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {})
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      }),
      env,
      execCtx
    );
    await flush();
    const text = await resp.text();
    return { status: resp.status, json: text ? JSON.parse(text) : null, text };
  }
  async function rawInteraction(appId, rawBody, headers) {
    const resp = await worker.fetch(
      new Request(`https://ahub.bobocai.win/api/v1/discord/interactions/${appId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: rawBody
      }),
      env,
      execCtx
    );
    const text = await resp.text();
    return { status: resp.status, json: text ? JSON.parse(text) : null, text };
  }
  async function consumeQueue() {
    const picked = queued.splice(0);
    const acked = [];
    const retried = [];
    await worker.queue(
      {
        messages: picked.map((rec) => ({
          attempts: 1,
          body: rec.msg,
          ack: () => acked.push(rec.msg),
          retry: (opts) => {
            retried.push({ msg: rec.msg, opts });
            queued.push(rec);
          }
        }))
      },
      env
    );
    await flush();
    return { acked, retried };
  }
  async function runScheduled() {
    await worker.scheduled({ cron: "* * * * *", scheduledTime: Date.now() }, env, execCtx);
    await flush();
  }
  const totalChanges = () => Number(db.sqlite.prepare("SELECT total_changes() AS n").get().n);
  const count = (sql, ...args) => Number(db.sqlite.prepare(sql).get(...args).n);
  return { db, env, queued, flush, callApi, rawInteraction, consumeQueue, runScheduled, totalChanges, count };
}

async function seed(h) {
  for (const id of ["macmini", "mbp"]) {
    await upsertNodeHello(h.db, id, {
      version: "0.3.0",
      os: "darwin",
      arch: "arm64",
      max_concurrency: 4,
      capabilities: {
        agents: {
          agy: { enabled: true, available: true, protocol: "cli" },
          codex: { enabled: true, available: true, protocol: "cli" },
          claude: { enabled: true, available: true, protocol: "cli" }
        }
      },
      workspaces: [{ key: "demo", path: "/Users/demo/workspace/demo" }]
    });
  }
  const now = "2026-11-30T05:00:00.000Z";
  const keys = [
    { id: "key_admweb01", scope: "admin", token: "ahub_adm_discord_test_web_admin_01", nodes: "[]" },
    { id: "key_admbot01", scope: "admin", token: "ahub_adm_discord_test_bot_admin_01", nodes: "[]" },
    { id: "key_clibot01", scope: "client", token: "ahub_cli_discord_test_bot_client_01", nodes: '["macmini"]' },
    { id: "key_clioth01", scope: "client", token: "ahub_cli_discord_test_other_cli_01", nodes: "[]" },
    { id: "key_nodmac01", scope: "node", token: "ahub_nod_discord_test_macmini_01", nodes: "[]", bound: "macmini" }
  ];
  for (const k of keys) {
    h.db.sqlite
      .prepare(
        `INSERT INTO api_keys (id, name, scope, bound_node_id, key_prefix, key_sha256, allowed_nodes_json,
           allowed_board_prefixes_json, allow_unsandboxed, max_depth_limit, notify_webhook_ciphertext, notify_webhook_host, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, '["*"]', 1, 1, '', '', ?8)`
      )
      .run(k.id, k.id, k.scope, k.bound ?? null, k.token.slice(0, 14), await sha256Hex(k.token), k.nodes, now);
  }
  return {
    webAdmin: keys[0].token,
    clientBot: keys[2].token,
    otherClient: keys[3].token,
    macNode: keys[4].token
  };
}

function toHex(buf) {
  return Buffer.from(new Uint8Array(buf)).toString("hex");
}

async function newKeyPair() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  return { privateKey: pair.privateKey, publicHex: toHex(await crypto.subtle.exportKey("raw", pair.publicKey)) };
}

async function signedHeaders(privateKey, rawBody, { tsOffset = 0 } = {}) {
  const ts = String(Math.floor(Date.now() / 1000) + tsOffset);
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, privateKey, new TextEncoder().encode(ts + rawBody));
  return { "X-Signature-Ed25519": toHex(sig), "X-Signature-Timestamp": ts };
}

let interactionSeq = 400000000000000000n;
function nextInteractionId() {
  interactionSeq += 1n;
  return interactionSeq.toString();
}

function interaction(appId, type, { userId = USER_OK, data, message, id = nextInteractionId() } = {}) {
  return {
    id,
    application_id: appId,
    type,
    token: `itok-${id}`,
    ...(userId ? { member: { user: { id: userId } } } : {}),
    ...(data !== undefined ? { data } : {}),
    ...(message !== undefined ? { message } : {})
  };
}

function command(sub, options = {}, name = "ahub") {
  return {
    name,
    options: [
      {
        type: 1,
        name: sub,
        options: Object.entries(options).map(([k, v]) =>
          typeof v === "object" ? { name: k, type: 3, ...v } : { name: k, type: 3, value: v }
        )
      }
    ]
  };
}

async function registerBot(h, mock, tokens, { appId, botToken, keyId, keys, users = [USER_OK] }) {
  mock.apps.set(botToken, { id: appId, verify_key: keys.publicHex, name: `Bot ${appId.slice(-2)}` });
  const res = await h.callApi("POST", "/api/v1/discord/apps", tokens.webAdmin, {
    application_id: appId,
    public_key: keys.publicHex.toUpperCase(),
    bot_token: botToken,
    key_id: keyId,
    allowed_user_ids: users
  });
  assert.equal(res.status, 201, res.text);
  return res.json.app;
}

async function setup(t) {
  const mock = await startMockDiscord(t);
  const h = createHarness(mock);
  const tokens = await seed(h);
  const adminKeys = await newKeyPair();
  const clientKeys = await newKeyPair();
  await registerBot(h, mock, tokens, { appId: APP_ADMIN, botToken: TOKEN_ADMIN_BOT, keyId: "key_admbot01", keys: adminKeys });
  await registerBot(h, mock, tokens, {
    appId: APP_CLIENT,
    botToken: TOKEN_CLIENT_BOT,
    keyId: "key_clibot01",
    keys: clientKeys
  });
  const send = async (appId, payload, opts = {}) => {
    const keys = opts.keys ?? (appId === APP_CLIENT ? clientKeys : adminKeys);
    const raw = JSON.stringify(payload);
    const res = await h.rawInteraction(opts.pathAppId ?? appId, raw, await signedHeaders(keys.privateKey, raw, opts));
    if (opts.flush !== false) await h.flush();
    return res;
  };
  return { mock, h, tokens, adminKeys, clientKeys, send };
}

function customIds(message) {
  return (message?.components ?? []).flatMap((row) => row.components.map((c) => c.custom_id ?? `link:${c.label}`));
}

function lastEdit(mock, interactionToken) {
  const edits = mock.of("PATCH", "/webhooks/").filter((r) => r.path.includes(`/${interactionToken}/`));
  return edits.at(-1)?.body;
}

function followups(mock, interactionToken) {
  return mock.of("POST", "/webhooks/").filter((r) => r.path.endsWith(`/${interactionToken}`));
}

// ---------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------

test("0012 migration preserves existing channels and deliveries, adds Discord columns and passes FK check", () => {
  const db = createSqliteD1({ upToMigration: "0011_notify_channels_and_routes.sql" });
  const now = "2026-11-30T01:00:00.000Z";
  db.sqlite
    .prepare(
      `INSERT INTO notification_channels (id, kind, name, target_host, config_ciphertext, bark_group, bark_sound,
         has_auth_header, discord_username, enabled, failure_count, last_sent_at, last_error_code, last_error_message,
         created_at, updated_at)
       VALUES ('chn_PRE0012', 'discord', 'ops', 'discord.com', 'v1:iv:ct', '', '', 0, 'agent-hub', 1, 0, NULL, '', '', ?1, ?1)`
    )
    .run(now);
  db.sqlite
    .prepare(
      `INSERT INTO notification_deliveries (id, source_kind, source_id, trigger_event, node_id, channel_kind, channel_id,
         channel_label, target_host, route_mode, status, attempts, http_status, error_code, error_message, sent_at,
         created_at, updated_at)
       VALUES ('dlv_PRE0012', 'run', 'run_PRE0012', 'failed', 'macmini', 'discord', 'chn_PRE0012', 'ops', 'discord.com',
         'rule', 'sent', 1, 204, '', '', ?1, ?1, ?1)`
    )
    .run(now);

  db.sqlite.exec(fs.readFileSync(path.join(migrationsDir, "0012_discord_apps.sql"), "utf8"));

  const channel = db.sqlite.prepare(`SELECT * FROM notification_channels WHERE id = 'chn_PRE0012'`).get();
  assert.equal(channel.name, "ops");
  assert.equal(channel.config_ciphertext, "v1:iv:ct");
  assert.equal(channel.discord_transport, "webhook");
  assert.equal(channel.discord_app_id, null);
  const delivery = db.sqlite.prepare(`SELECT * FROM notification_deliveries WHERE id = 'dlv_PRE0012'`).get();
  assert.equal(delivery.status, "sent");
  assert.equal(delivery.external_message_id, "");
  for (const table of ["discord_apps", "discord_run_drafts"]) {
    assert.ok(db.sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table), table);
  }
  assert.throws(() =>
    db.sqlite.prepare(`UPDATE notification_channels SET discord_transport = 'sms' WHERE id = 'chn_PRE0012'`).run()
  );
  assert.deepEqual(db.sqlite.prepare("PRAGMA foreign_key_check").all(), []);
});

// ---------------------------------------------------------------------------
// Registration (03 §2.8.1)
// ---------------------------------------------------------------------------

test("Bot registration validates at the boundary, verifies with Discord and never returns the Bot token", async (t) => {
  const mock = await startMockDiscord(t);
  const h = createHarness(mock);
  const tokens = await seed(h);
  const keys = await newKeyPair();
  mock.apps.set(TOKEN_ADMIN_BOT, { id: APP_ADMIN, verify_key: keys.publicHex, name: "Ops Bot" });
  const base = {
    application_id: APP_ADMIN,
    public_key: keys.publicHex,
    bot_token: TOKEN_ADMIN_BOT,
    key_id: "key_admbot01",
    allowed_user_ids: [USER_OK]
  };
  const responses = [];
  const post = async (body, token = tokens.webAdmin) => {
    const res = await h.callApi("POST", "/api/v1/discord/apps", token, body);
    responses.push(res.text);
    return res;
  };

  for (const bad of [
    { allowed_user_ids: [] },
    { allowed_user_ids: Array.from({ length: 11 }, (_, i) => `2000000000000000${10 + i}`) },
    { allowed_user_ids: [USER_OK, USER_OK] },
    { allowed_user_ids: ["not-a-snowflake"] },
    { application_id: "123" },
    { public_key: "zz".repeat(32) },
    { command_name: "Bad Name" },
    { key_id: "key_nodmac01" }
  ]) {
    const res = await post({ ...base, ...bad });
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.equal(res.json.error.code, "BAD_REQUEST", JSON.stringify(bad));
  }
  assert.equal(h.count("SELECT COUNT(*) AS n FROM discord_apps"), 0);
  assert.equal(mock.of("GET", "/applications/@me").length, 0, "boundary rejects before any Discord call");

  h.db.sqlite.prepare("UPDATE api_keys SET revoked_at = ?1 WHERE id = 'key_clioth01'").run("2026-11-30T00:00:00.000Z");
  assert.equal((await post({ ...base, key_id: "key_clioth01" })).status, 400);

  const wrongKey = await newKeyPair();
  const mismatch = await post({ ...base, public_key: wrongKey.publicHex });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.json.error.code, "DISCORD_APP_VERIFY_FAILED");
  const wrongApp = await post({ ...base, application_id: APP_CLIENT });
  assert.equal(wrongApp.json.error.code, "DISCORD_APP_VERIFY_FAILED");
  const badToken = await post({ ...base, bot_token: "test-bot-token-unknown-0009" });
  assert.equal(badToken.json.error.code, "DISCORD_APP_VERIFY_FAILED");
  assert.equal(h.count("SELECT COUNT(*) AS n FROM discord_apps"), 0);

  assert.equal((await post(base, tokens.clientBot)).status, 403);

  const created = await post({ ...base, public_key: keys.publicHex.toUpperCase() });
  assert.equal(created.status, 201);
  assert.equal(created.json.app.name, "Ops Bot");
  assert.equal(created.json.app.key_scope, "admin");
  assert.equal(created.json.app.valid, true);
  assert.deepEqual(created.json.app.allowed_user_ids, [USER_OK]);
  assert.equal(created.json.app.command_name, "ahub");
  assert.equal(
    created.json.app.interactions_url,
    `https://ahub.bobocai.win/api/v1/discord/interactions/${APP_ADMIN}`
  );
  const meCall = mock.of("GET", "/applications/@me").at(-1);
  assert.equal(meCall.auth, `Bot ${TOKEN_ADMIN_BOT}`);
  assert.equal(meCall.userAgent, EXPECTED_USER_AGENT);
  const row = h.db.sqlite.prepare("SELECT * FROM discord_apps WHERE application_id = ?").get(APP_ADMIN);
  assert.equal(row.public_key, keys.publicHex.toLowerCase());
  assert.ok(row.bot_token_ciphertext.startsWith("v2:"));
  assert.equal(row.bot_token_ciphertext.includes(TOKEN_ADMIN_BOT), false);
  assert.equal((await post(base)).status, 400, "duplicate application_id");

  const list = await h.callApi("GET", "/api/v1/discord/apps", tokens.webAdmin);
  responses.push(list.text);
  assert.equal(list.json.apps.length, 1);
  assert.equal((await h.callApi("GET", "/api/v1/discord/apps", tokens.clientBot)).status, 403);

  mock.apps.set(TOKEN_ROTATED, { id: APP_ADMIN, verify_key: wrongKey.publicHex, name: "Wrong" });
  const rotateBad = await h.callApi("PATCH", `/api/v1/discord/apps/${APP_ADMIN}`, tokens.webAdmin, {
    bot_token: TOKEN_ROTATED,
    command_name: "ops"
  });
  responses.push(rotateBad.text);
  assert.equal(rotateBad.json.error.code, "DISCORD_APP_VERIFY_FAILED");
  assert.equal(h.db.sqlite.prepare("SELECT command_name FROM discord_apps").get().command_name, "ahub");

  mock.apps.set(TOKEN_ROTATED, { id: APP_ADMIN, verify_key: keys.publicHex, name: "Ops Bot v2" });
  const rotated = await h.callApi("PATCH", `/api/v1/discord/apps/${APP_ADMIN}`, tokens.webAdmin, {
    bot_token: TOKEN_ROTATED,
    command_name: "ops",
    allowed_user_ids: [USER_OK, USER_STRANGER]
  });
  responses.push(rotated.text);
  assert.equal(rotated.status, 200);
  assert.equal(rotated.json.app.name, "Ops Bot v2");
  assert.equal(rotated.json.app.command_name, "ops");
  assert.equal(
    (await h.callApi("PATCH", `/api/v1/discord/apps/${APP_ADMIN}`, tokens.webAdmin, { allowed_user_ids: [] })).status,
    400
  );

  const sync = await h.callApi("POST", `/api/v1/discord/apps/${APP_ADMIN}/commands/sync`, tokens.webAdmin);
  responses.push(sync.text);
  assert.equal(sync.status, 200);
  assert.deepEqual(
    { application_id: sync.json.application_id, command_name: sync.json.command_name, synced_count: sync.json.synced_count },
    { application_id: APP_ADMIN, command_name: "ops", synced_count: 1 }
  );
  const put = mock.of("PUT", `/applications/${APP_ADMIN}/commands`).at(-1);
  assert.equal(put.auth, `Bot ${TOKEN_ROTATED}`);
  assert.equal(put.userAgent, EXPECTED_USER_AGENT);
  assert.equal(put.body.length, 1);
  assert.equal(put.body[0].name, "ops");
  assert.deepEqual(put.body[0].integration_types, [0]);
  assert.deepEqual(put.body[0].contexts, [0]);
  assert.deepEqual(
    put.body[0].options.map((o) => o.name),
    ["run", "status", "inbox", "nodes", "cancel", "retry"]
  );
  const runOpts = put.body[0].options[0].options;
  const firstOptional = runOpts.findIndex((o) => !o.required);
  assert.ok(runOpts.slice(firstOptional).every((o) => !o.required), "required options precede optional ones");
  for (const optName of ["model", "effort"]) {
    const opt = runOpts.find((o) => o.name === optName);
    assert.ok(opt, `expected run option '${optName}'`);
    assert.equal(opt.required, undefined);
    assert.equal(opt.autocomplete, true);
    assert.equal(opt.choices, undefined);
    assert.ok(opt.description.length > 0 && opt.description.length <= 100);
  }

  for (const text of responses) {
    assert.equal(text.includes(TOKEN_ADMIN_BOT), false);
    assert.equal(text.includes(TOKEN_ROTATED), false);
    assert.equal(text.includes("bot_token_ciphertext"), false);
  }

  const noKey = createHarness(mock, { encryptionKey: "" });
  const noKeyTokens = await seed(noKey);
  const unconfigured = await noKey.callApi("POST", "/api/v1/discord/apps", noKeyTokens.webAdmin, base);
  assert.equal(unconfigured.status, 503);
  assert.equal(unconfigured.json.error.code, "DISCORD_NOT_CONFIGURED");
});

// ---------------------------------------------------------------------------
// Inbound pipeline (03 §2.8.2; I-18, MG-8, MG-11)
// ---------------------------------------------------------------------------

test("Inbound endpoint verifies Ed25519, timestamp window and payload app id before anything else", async (t) => {
  const { h, send, adminKeys, clientKeys, tokens } = await setup(t);
  const ping = (appId = APP_ADMIN) => interaction(appId, 1, { userId: null });

  const ok = await send(APP_ADMIN, ping());
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { type: 1 });

  const before = h.totalChanges();
  const expectInvalid = (res, label) => {
    assert.equal(res.status, 401, label);
    assert.deepEqual(res.json, {
      ok: false,
      error: { code: "DISCORD_SIGNATURE_INVALID", message: "invalid request signature" }
    }, label);
  };
  expectInvalid(await send(APP_ADMIN, ping(), { keys: clientKeys }), "wrong private key");
  expectInvalid(await send(APP_ADMIN, ping(), { tsOffset: -301 }), "expired timestamp");
  expectInvalid(await send(APP_ADMIN, ping(), { tsOffset: 301 }), "future timestamp");
  expectInvalid(await send(APP_ADMIN, ping(APP_CLIENT), { pathAppId: APP_ADMIN }), "payload app id != path");

  const raw = JSON.stringify(ping());
  const headers = await signedHeaders(adminKeys.privateKey, raw);
  expectInvalid(await h.rawInteraction(APP_ADMIN, raw.replace('"type":1', '"type":1 '), headers), "tampered body");
  expectInvalid(await h.rawInteraction(APP_ADMIN, raw, {}), "unsigned");
  expectInvalid(
    await h.rawInteraction(APP_ADMIN, raw, { ...headers, "X-Signature-Ed25519": "ab".repeat(32) }),
    "short signature"
  );
  const bearerOnly = await worker.fetch(
    new Request(`https://ahub.bobocai.win/api/v1/discord/interactions/${APP_ADMIN}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokens.webAdmin}` },
      body: raw
    }),
    h.env,
    { waitUntil() {} }
  );
  assert.equal(bearerOnly.status, 401, "Bearer credentials are ignored on the Discord route");

  assert.equal((await send(APP_UNKNOWN, ping(APP_UNKNOWN))).status, 404);
  assert.equal((await h.rawInteraction("not-a-snowflake", raw, headers)).status, 404);
  const huge = JSON.stringify({ ...ping(), pad: "x".repeat(70000) });
  assert.equal((await h.rawInteraction(APP_ADMIN, huge, await signedHeaders(adminKeys.privateKey, huge))).status, 400);
  assert.equal((await send(APP_ADMIN, { ...ping(), type: 9 })).status, 400);
  assert.equal(h.totalChanges(), before, "rejected requests write nothing");

  h.db.sqlite.prepare("UPDATE discord_apps SET enabled = 0 WHERE application_id = ?").run(APP_ADMIN);
  assert.equal((await send(APP_ADMIN, ping())).status, 404);
});

test("Non-whitelisted users, missing member and revoked keys get an ephemeral deny with zero writes", async (t) => {
  const { h, mock, send, tokens } = await setup(t);
  const runCmd = command("run", { node: "macmini", workdir: "demo", agent: "agy", prompt: "hello" });
  const expectDeny = async (payload, label) => {
    const before = h.totalChanges();
    const requestsBefore = mock.requests.length;
    const res = await send(APP_ADMIN, payload);
    assert.equal(res.status, 200, label);
    assert.equal(res.json.type, 4, label);
    assert.equal(res.json.data.flags, 64, label);
    assert.equal(res.json.data.content, TEXT_UNAUTHORIZED, label);
    assert.equal(h.totalChanges(), before, `${label}: zero D1 writes`);
    assert.equal(mock.requests.length, requestsBefore, `${label}: zero Discord calls`);
  };
  await expectDeny(interaction(APP_ADMIN, 2, { userId: USER_STRANGER, data: runCmd }), "stranger command");
  await expectDeny(
    interaction(APP_ADMIN, 3, { userId: USER_STRANGER, data: { custom_id: "ahub:v1:res:run_01ABCDEFGHJKMNPQRSTVWXYZ00" } }),
    "stranger button"
  );
  await expectDeny(interaction(APP_ADMIN, 2, { userId: null, data: runCmd }), "no member (DM context)");
  const auto = await send(
    APP_ADMIN,
    interaction(APP_ADMIN, 4, { userId: USER_STRANGER, data: command("run", { node: { value: "", focused: true } }) })
  );
  assert.deepEqual(auto.json, { type: 8, data: { choices: [] } });

  h.db.sqlite.prepare("UPDATE discord_apps SET allowed_user_ids_json = '[]' WHERE application_id = ?").run(APP_ADMIN);
  await expectDeny(interaction(APP_ADMIN, 2, { data: runCmd }), "empty whitelist row never means allow-all");
  h.db.sqlite.prepare("UPDATE discord_apps SET allowed_user_ids_json = ?1 WHERE application_id = ?2").run(
    JSON.stringify([USER_OK]),
    APP_ADMIN
  );

  h.db.sqlite.prepare("UPDATE api_keys SET revoked_at = ?1 WHERE id = 'key_admbot01'").run("2026-11-30T00:00:00.000Z");
  await expectDeny(interaction(APP_ADMIN, 2, { data: runCmd }), "revoked key");
  assert.equal(h.count("SELECT COUNT(*) AS n FROM runs"), 0);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM discord_run_drafts"), 0);
  const list = await h.callApi("GET", "/api/v1/discord/apps", tokens.webAdmin);
  assert.equal(list.json.apps.find((a) => a.application_id === APP_ADMIN).valid, false);
});

// ---------------------------------------------------------------------------
// run: draft, modal, confirm, idempotency (I-19, MG-12)
// ---------------------------------------------------------------------------

test("run requires confirmation, dispatches one depth-0 run per draft and stamps server-side labels", async (t) => {
  const { h, mock, send } = await setup(t);
  const start = interaction(APP_ADMIN, 2, {
    data: command("run", { node: "macmini", workdir: "demo", agent: "agy", prompt: "ship it token=sk-test-placeholder" })
  });
  const startRes = await send(APP_ADMIN, start);
  assert.deepEqual(startRes.json, { type: 5, data: { flags: 64 } });
  assert.equal(h.count("SELECT COUNT(*) AS n FROM runs"), 0, "no run before confirmation");
  const confirmCard = lastEdit(mock, start.token);
  const confirmId = `ahub:v1:run:${start.id}:confirm`;
  assert.deepEqual(customIds(confirmCard), [confirmId]);
  assert.deepEqual(confirmCard.allowed_mentions, { parse: [] });
  assert.equal(JSON.stringify(confirmCard).includes("sk-test-placeholder"), false, "prompt preview is redacted");

  const stranger = await send(APP_ADMIN, interaction(APP_ADMIN, 3, { userId: USER_STRANGER, data: { custom_id: confirmId } }));
  assert.equal(stranger.json.data.content, TEXT_UNAUTHORIZED);

  const clicks = [0, 1, 2].map(() => interaction(APP_ADMIN, 3, { data: { custom_id: confirmId }, message: confirmCard }));
  const results = await Promise.all(clicks.map((c) => send(APP_ADMIN, c, { flush: false })));
  await h.flush();
  for (const r of results) assert.deepEqual(r.json, { type: 6 });

  const runs = h.db.sqlite.prepare("SELECT * FROM runs").all();
  assert.equal(runs.length, 1, "three concurrent confirmations dispatch exactly one run");
  const run = runs[0];
  assert.equal(run.depth, 0);
  assert.equal(run.parent_run_id, null);
  assert.equal(run.node_id, "macmini");
  assert.equal(run.created_by_key_id, "key_admbot01");
  assert.equal(run.actor_profile, `discord@${USER_OK}`);
  assert.equal(run.idempotency_key, `run:discord:${start.id}`);
  assert.deepEqual(JSON.parse(run.labels_json), { "ahub.source": "discord", "ahub.discord_app": APP_ADMIN });
  assert.equal(h.count("SELECT COUNT(*) AS n FROM discord_run_drafts"), 0, "draft deleted after dispatch");
  const edits = clicks.map((c) => lastEdit(mock, c.token)).filter(Boolean);
  const done = edits.find((e) => e.content === "已派发");
  assert.ok(done, `expected one of the 3 concurrent clicks to edit '已派发', got ${JSON.stringify(edits)}`);
  assert.ok(JSON.stringify(done).includes(run.id));

  // Replaying the original command and confirming again converges on the same run.
  await send(APP_ADMIN, start);
  await send(APP_ADMIN, interaction(APP_ADMIN, 3, { data: { custom_id: confirmId } }));
  assert.equal(h.count("SELECT COUNT(*) AS n FROM runs"), 1);

  // Without a prompt: Modal first, the draft waits for it.
  const noPrompt = interaction(APP_ADMIN, 2, { data: command("run", { node: "macmini", workdir: "demo", agent: "agy" }) });
  const modal = await send(APP_ADMIN, noPrompt);
  assert.equal(modal.json.type, 9);
  assert.equal(modal.json.data.custom_id, `ahub:v1:runp:${noPrompt.id}`);
  assert.equal(modal.json.data.components[0].components[0].custom_id, "prompt");
  assert.equal(h.db.sqlite.prepare("SELECT prompt FROM discord_run_drafts WHERE interaction_id = ?").get(noPrompt.id).prompt, "");
  const earlyConfirm = interaction(APP_ADMIN, 3, { data: { custom_id: `ahub:v1:run:${noPrompt.id}:confirm` } });
  await send(APP_ADMIN, earlyConfirm);
  assert.equal(followups(mock, earlyConfirm.token).at(-1).body.content, TEXT_STALE_CARD);
  const submit = interaction(APP_ADMIN, 5, {
    data: {
      custom_id: `ahub:v1:runp:${noPrompt.id}`,
      components: [{ type: 1, components: [{ type: 4, custom_id: "prompt", value: "second task" }] }]
    }
  });
  assert.deepEqual((await send(APP_ADMIN, submit)).json, { type: 5, data: { flags: 64 } });
  assert.deepEqual(customIds(lastEdit(mock, submit.token)), [`ahub:v1:run:${noPrompt.id}:confirm`]);
  await send(APP_ADMIN, interaction(APP_ADMIN, 3, { data: { custom_id: `ahub:v1:run:${noPrompt.id}:confirm` } }));
  assert.equal(h.count("SELECT COUNT(*) AS n FROM runs"), 2);

  const wrongName = await send(APP_ADMIN, interaction(APP_ADMIN, 2, { data: command("nodes", {}, "other") }));
  assert.equal(wrongName.json.data.content, "命令未同步或已失效，请在 Web 重新同步命令");
  assert.ok(
    mock.requests.every((r) => r.userAgent === EXPECTED_USER_AGENT),
    "every outbound Discord REST call carries a compliant DiscordBot User-Agent"
  );
});

test("Drafts enforce operator/Bot ownership, expiry, atomic runp modal fill, and Cron pruning", async (t) => {
  const { h, mock, send, tokens } = await setup(t);
  const addSecondUser = await h.callApi("PATCH", `/api/v1/discord/apps/${APP_ADMIN}`, tokens.webAdmin, {
    allowed_user_ids: [USER_OK, USER_OK_2]
  });
  assert.equal(addSecondUser.status, 200);

  const start = interaction(APP_ADMIN, 2, {
    data: command("run", { node: "macmini", workdir: "demo", agent: "agy", prompt: "owned draft" })
  });
  await send(APP_ADMIN, start);
  const confirmId = `ahub:v1:run:${start.id}:confirm`;

  // Another whitelisted operator on the same Bot cannot confirm USER_OK's draft.
  const otherUserConfirm = interaction(APP_ADMIN, 3, { userId: USER_OK_2, data: { custom_id: confirmId } });
  await send(APP_ADMIN, otherUserConfirm);
  assert.equal(followups(mock, otherUserConfirm.token).at(-1).body.content, TEXT_STALE_CARD);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM runs"), 0);

  // The same operator through a different Bot cannot confirm APP_ADMIN's draft.
  const otherBotConfirm = interaction(APP_CLIENT, 3, { userId: USER_OK, data: { custom_id: confirmId } });
  await send(APP_CLIENT, otherBotConfirm);
  assert.equal(followups(mock, otherBotConfirm.token).at(-1).body.content, TEXT_STALE_CARD);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM runs"), 0);

  // Replaying a runp Modal submit against an already-populated draft cannot overwrite its prompt.
  const overwriteAttempt = interaction(APP_ADMIN, 5, {
    data: {
      custom_id: `ahub:v1:runp:${start.id}`,
      components: [{ type: 1, components: [{ type: 4, custom_id: "prompt", value: "injected prompt" }] }]
    }
  });
  await send(APP_ADMIN, overwriteAttempt);
  assert.equal(lastEdit(mock, overwriteAttempt.token).content, TEXT_STALE_CARD);
  assert.equal(
    h.db.sqlite.prepare("SELECT prompt FROM discord_run_drafts WHERE interaction_id = ?").get(start.id).prompt,
    "owned draft"
  );

  // Replaying runp on a modal-filled draft is also rejected atomically.
  const modalDraft = interaction(APP_ADMIN, 2, {
    data: command("run", { node: "macmini", workdir: "demo", agent: "agy" })
  });
  await send(APP_ADMIN, modalDraft);
  const firstModalSubmit = interaction(APP_ADMIN, 5, {
    data: {
      custom_id: `ahub:v1:runp:${modalDraft.id}`,
      components: [{ type: 1, components: [{ type: 4, custom_id: "prompt", value: "first modal prompt" }] }]
    }
  });
  await send(APP_ADMIN, firstModalSubmit);
  assert.deepEqual(customIds(lastEdit(mock, firstModalSubmit.token)), [`ahub:v1:run:${modalDraft.id}:confirm`]);
  const replayModalSubmit = interaction(APP_ADMIN, 5, {
    data: {
      custom_id: `ahub:v1:runp:${modalDraft.id}`,
      components: [{ type: 1, components: [{ type: 4, custom_id: "prompt", value: "tampered modal prompt" }] }]
    }
  });
  await send(APP_ADMIN, replayModalSubmit);
  assert.equal(lastEdit(mock, replayModalSubmit.token).content, TEXT_STALE_CARD);
  assert.equal(
    h.db.sqlite.prepare("SELECT prompt FROM discord_run_drafts WHERE interaction_id = ?").get(modalDraft.id).prompt,
    "first modal prompt"
  );

  // Expired drafts reject both confirmation and runp Modal submission.
  const expiredEmpty = interaction(APP_ADMIN, 2, {
    data: command("run", { node: "macmini", workdir: "demo", agent: "agy" })
  });
  await send(APP_ADMIN, expiredEmpty);
  h.db.sqlite
    .prepare("UPDATE discord_run_drafts SET expires_at = '2020-01-01T00:00:00.000Z' WHERE interaction_id IN (?1, ?2)")
    .run(start.id, expiredEmpty.id);
  const expiredConfirm = interaction(APP_ADMIN, 3, { data: { custom_id: confirmId } });
  await send(APP_ADMIN, expiredConfirm);
  assert.equal(followups(mock, expiredConfirm.token).at(-1).body.content, TEXT_STALE_CARD);
  const expiredModal = interaction(APP_ADMIN, 5, {
    data: {
      custom_id: `ahub:v1:runp:${expiredEmpty.id}`,
      components: [{ type: 1, components: [{ type: 4, custom_id: "prompt", value: "too late" }] }]
    }
  });
  await send(APP_ADMIN, expiredModal);
  assert.equal(lastEdit(mock, expiredModal.token).content, TEXT_STALE_CARD);
  assert.equal(
    h.db.sqlite.prepare("SELECT prompt FROM discord_run_drafts WHERE interaction_id = ?").get(expiredEmpty.id).prompt,
    ""
  );
  assert.equal(h.count("SELECT COUNT(*) AS n FROM runs"), 0);

  // worker.scheduled prunes expired drafts and keeps live drafts intact.
  await h.runScheduled();
  assert.equal(
    h.count("SELECT COUNT(*) AS n FROM discord_run_drafts WHERE interaction_id IN (?1, ?2)", start.id, expiredEmpty.id),
    0
  );
  assert.equal(h.count("SELECT COUNT(*) AS n FROM discord_run_drafts WHERE interaction_id = ?1", modalDraft.id), 1);
});

test("Bots act only with their own key: client bot cannot cross nodes, answer, ack or cancel another key's run", async (t) => {
  const { h, mock, send, tokens } = await setup(t);
  // Client bot (allowed: macmini) dispatching to mbp is refused by createRun.
  const start = interaction(APP_CLIENT, 2, {
    data: command("run", { node: "mbp", workdir: "demo", agent: "agy", prompt: "cross node" })
  });
  await send(APP_CLIENT, start);
  const confirm = interaction(APP_CLIENT, 3, { data: { custom_id: `ahub:v1:run:${start.id}:confirm` } });
  await send(APP_CLIENT, confirm);
  assert.equal(followups(mock, confirm.token).at(-1).body.content, TEXT_FORBIDDEN);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM runs"), 0);

  // A run created by the admin bot is invisible to the client bot's cancel confirmation.
  const adminStart = interaction(APP_ADMIN, 2, {
    data: command("run", { node: "macmini", workdir: "demo", agent: "agy", prompt: "admin task" })
  });
  await send(APP_ADMIN, adminStart);
  await send(APP_ADMIN, interaction(APP_ADMIN, 3, { data: { custom_id: `ahub:v1:run:${adminStart.id}:confirm` } }));
  const runId = h.db.sqlite.prepare("SELECT id FROM runs").get().id;
  const crossCancel = interaction(APP_CLIENT, 3, { data: { custom_id: `ahub:v1:can:${runId}:confirm` } });
  await send(APP_CLIENT, crossCancel);
  assert.equal(followups(mock, crossCancel.token).at(-1).body.content, TEXT_FORBIDDEN);
  assert.equal(h.db.sqlite.prepare("SELECT status FROM runs WHERE id = ?").get(runId).status, "queued");

  // Board answers and native acks are admin-only.
  const topic = (await h.callApi("POST", "/api/v1/board/topics", tokens.webAdmin, { channel: "demo", title: "Q" })).json.topic;
  const question = (
    await h.callApi("POST", `/api/v1/board/topics/${topic.id}/messages`, tokens.webAdmin, {
      kind: "question",
      text_md: "Proceed?",
      question_options: ["Yes", "No"]
    })
  ).json.message;
  const answer = interaction(APP_CLIENT, 3, { data: { custom_id: `ahub:v1:ans:${question.id}:0` } });
  await send(APP_CLIENT, answer);
  assert.equal(followups(mock, answer.token).at(-1).body.content, TEXT_FORBIDDEN);
  assert.equal(h.db.sqlite.prepare("SELECT question_state FROM board_messages WHERE id = ?").get(question.id).question_state, "open");
  const ansModal = await send(APP_CLIENT, interaction(APP_CLIENT, 3, { data: { custom_id: `ahub:v1:ansm:${question.id}` } }));
  assert.equal(ansModal.json.data.content, TEXT_FORBIDDEN);

  const evt = await h.callApi("POST", "/api/v1/nodes/macmini/native-events", tokens.macNode, {
    event_id: "claude:sess_d:ask_1",
    agent: "claude",
    event_kind: "interaction_needed",
    native_session_id: "sess_d",
    workdir: "/Users/demo/workspace/demo",
    title: "Need input",
    summary: "Confirm",
    source: "claude-hook"
  });
  const evtId = evt.json.event.id;
  const ack = interaction(APP_CLIENT, 3, { data: { custom_id: `ahub:v1:ack:${evtId}` } });
  await send(APP_CLIENT, ack);
  assert.equal(followups(mock, ack.token).at(-1).body.content, TEXT_FORBIDDEN);
  assert.equal(h.db.sqlite.prepare("SELECT ack_at FROM native_events WHERE id = ?").get(evtId).ack_at, null);

  // The admin bot answers by option index; the card settles with only link buttons.
  const adminAnswer = interaction(APP_ADMIN, 3, {
    data: { custom_id: `ahub:v1:ans:${question.id}:1` },
    message: {
      embeds: [{ title: "Proceed?" }],
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 1, label: "Yes", custom_id: `ahub:v1:ans:${question.id}:0` },
            { type: 2, style: 5, label: "在 Web 查看", url: "https://ahub.bobocai.win/?workspace=inbox" }
          ]
        }
      ]
    }
  });
  await send(APP_ADMIN, adminAnswer);
  const settled = lastEdit(mock, adminAnswer.token);
  assert.deepEqual(customIds(settled), ["link:在 Web 查看"]);
  const answered = h.db.sqlite.prepare("SELECT question_state FROM board_messages WHERE id = ?").get(question.id);
  assert.equal(answered.question_state, "answered");
  const answerRow = h.db.sqlite
    .prepare("SELECT text_md, actor_profile FROM board_messages WHERE kind = 'answer' AND reply_to_id = ?")
    .get(question.id);
  assert.equal(answerRow.text_md, "No");
  assert.equal(answerRow.actor_profile, `discord@${USER_OK}`);

  // Custom answer via ansm Modal: open -> submit -> stale replay, plus client Bot forbidden submit.
  const customQ = (
    await h.callApi("POST", `/api/v1/board/topics/${topic.id}/messages`, tokens.webAdmin, {
      kind: "question",
      text_md: "Rollout strategy?",
      question_options: ["Canary", "Full"]
    })
  ).json.message;
  const openAnsm = await send(APP_ADMIN, interaction(APP_ADMIN, 3, { data: { custom_id: `ahub:v1:ansm:${customQ.id}` } }));
  assert.equal(openAnsm.json.type, 9);
  assert.equal(openAnsm.json.data.custom_id, `ahub:v1:ansm:${customQ.id}`);
  assert.equal(openAnsm.json.data.components[0].components[0].custom_id, "answer_text");

  const clientModalSubmit = interaction(APP_CLIENT, 5, {
    data: {
      custom_id: `ahub:v1:ansm:${customQ.id}`,
      components: [{ type: 1, components: [{ type: 4, custom_id: "answer_text", value: "unauthorized" }] }]
    }
  });
  await send(APP_CLIENT, clientModalSubmit);
  assert.equal(followups(mock, clientModalSubmit.token).at(-1).body.content, TEXT_FORBIDDEN);
  assert.equal(h.db.sqlite.prepare("SELECT question_state FROM board_messages WHERE id = ?").get(customQ.id).question_state, "open");

  const customCard = {
    embeds: [{ title: "Rollout strategy?" }],
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 2, label: "自定义回答", custom_id: `ahub:v1:ansm:${customQ.id}` },
          { type: 2, style: 5, label: "在 Web 查看", url: "https://ahub.bobocai.win/?workspace=inbox" }
        ]
      }
    ]
  };
  const submitAnsm = interaction(APP_ADMIN, 5, {
    data: {
      custom_id: `ahub:v1:ansm:${customQ.id}`,
      components: [{ type: 1, components: [{ type: 4, custom_id: "answer_text", value: "10% canary first" }] }]
    },
    message: customCard
  });
  assert.deepEqual((await send(APP_ADMIN, submitAnsm)).json, { type: 6 });
  const customSettled = lastEdit(mock, submitAnsm.token);
  assert.equal(customSettled.content, "已回答：10% canary first");
  assert.deepEqual(customIds(customSettled), ["link:在 Web 查看"]);
  const customAnswerRow = h.db.sqlite
    .prepare("SELECT text_md, actor_profile FROM board_messages WHERE kind = 'answer' AND reply_to_id = ?")
    .get(customQ.id);
  assert.equal(customAnswerRow.text_md, "10% canary first");
  assert.equal(customAnswerRow.actor_profile, `discord@${USER_OK}`);

  const answersAfterCustom = h.count("SELECT COUNT(*) AS n FROM board_messages WHERE kind = 'answer'");
  const staleAnsm = interaction(APP_ADMIN, 5, {
    data: {
      custom_id: `ahub:v1:ansm:${customQ.id}`,
      components: [{ type: 1, components: [{ type: 4, custom_id: "answer_text", value: "late duplicate" }] }]
    },
    message: customCard
  });
  await send(APP_ADMIN, staleAnsm);
  assert.equal(lastEdit(mock, staleAnsm.token).content, TEXT_HANDLED);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM board_messages WHERE kind = 'answer'"), answersAfterCustom);
});

// ---------------------------------------------------------------------------
// Card actions and stale cards (I-21, MG-13)
// ---------------------------------------------------------------------------

test("Stale cards settle as handled elsewhere without a second side effect; malformed custom_id is rejected", async (t) => {
  const { h, mock, send, tokens } = await setup(t);
  const topic = (await h.callApi("POST", "/api/v1/board/topics", tokens.webAdmin, { channel: "demo", title: "Q" })).json.topic;
  const question = (
    await h.callApi("POST", `/api/v1/board/topics/${topic.id}/messages`, tokens.webAdmin, {
      kind: "question",
      text_md: "Ship?",
      question_options: ["Yes", "No"]
    })
  ).json.message;
  await h.callApi("POST", `/api/v1/board/messages/${question.id}/answer`, tokens.webAdmin, { selected_option: "Yes" });
  const answersBefore = h.count("SELECT COUNT(*) AS n FROM board_messages WHERE kind = 'answer'");
  const card = {
    embeds: [{ title: "Ship?" }],
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 1, label: "No", custom_id: `ahub:v1:ans:${question.id}:1` },
          { type: 2, style: 5, label: "在 Web 查看", url: "https://ahub.bobocai.win/?workspace=inbox" }
        ]
      }
    ]
  };
  const late = interaction(APP_ADMIN, 3, { data: { custom_id: `ahub:v1:ans:${question.id}:1` }, message: card });
  await send(APP_ADMIN, late);
  const lateEdit = lastEdit(mock, late.token);
  assert.equal(lateEdit.content, TEXT_HANDLED);
  assert.deepEqual(customIds(lateEdit), ["link:在 Web 查看"]);
  assert.deepEqual(lateEdit.embeds, card.embeds);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM board_messages WHERE kind = 'answer'"), answersBefore);

  // Retry already done in Web (no Discord idempotency_key): the Discord button must detect retry_of_run_id
  // and settle as handled elsewhere without creating a second replacement (I-21, MG-13).
  const created = await h.callApi("POST", "/api/v1/runs", tokens.webAdmin, {
    node_id: "macmini",
    workdir: "demo",
    agent: "agy",
    prompt: "flaky web retry"
  });
  const runId = created.json.run.id;
  h.db.sqlite.prepare("UPDATE runs SET status = 'failed' WHERE id = ?").run(runId);
  const webRetry = await h.callApi("POST", `/api/v1/runs/${runId}/retry`, tokens.webAdmin, {});
  assert.equal(webRetry.status, 201, webRetry.text);
  const webReplacementId = webRetry.json.run.id;
  assert.equal(
    h.db.sqlite.prepare("SELECT idempotency_key FROM runs WHERE id = ?").get(webReplacementId).idempotency_key,
    null
  );
  const discordAfterWebRetry = interaction(APP_ADMIN, 3, { data: { custom_id: `ahub:v1:rty:${runId}` }, message: card });
  await send(APP_ADMIN, discordAfterWebRetry);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM runs WHERE retry_of_run_id = ?", runId), 1);
  const afterWebEdit = lastEdit(mock, discordAfterWebRetry.token);
  assert.equal(afterWebEdit.content, TEXT_HANDLED);
  assert.ok(customIds(afterWebEdit).includes("link:查看替代任务"));
  const replacementLink = afterWebEdit.components
    .flatMap((row) => row.components)
    .find((c) => c.label === "查看替代任务");
  assert.equal(replacementLink.url, `https://ahub.bobocai.win/?run=${encodeURIComponent(webReplacementId)}`);

  // First retry triggered from Discord succeeds; a second click settles as handled elsewhere.
  const discordFailed = await h.callApi("POST", "/api/v1/runs", tokens.webAdmin, {
    node_id: "macmini",
    workdir: "demo",
    agent: "agy",
    prompt: "flaky discord retry"
  });
  const discordRunId = discordFailed.json.run.id;
  h.db.sqlite.prepare("UPDATE runs SET status = 'failed' WHERE id = ?").run(discordRunId);
  const firstRetry = interaction(APP_ADMIN, 3, { data: { custom_id: `ahub:v1:rty:${discordRunId}` }, message: card });
  await send(APP_ADMIN, firstRetry);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM runs WHERE retry_of_run_id = ?", discordRunId), 1);
  assert.match(lastEdit(mock, firstRetry.token).content, /^已重试/);
  const secondRetry = interaction(APP_ADMIN, 3, { data: { custom_id: `ahub:v1:rty:${discordRunId}` }, message: card });
  await send(APP_ADMIN, secondRetry);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM runs WHERE retry_of_run_id = ?", discordRunId), 1);
  const secondEdit = lastEdit(mock, secondRetry.token);
  assert.equal(secondEdit.content, TEXT_HANDLED);
  assert.ok(customIds(secondEdit).includes("link:查看替代任务"));

  // Approve then cancel the same needs_approval run from two cards.
  const approval = await h.callApi("POST", "/api/v1/runs", tokens.webAdmin, {
    node_id: "macmini",
    workdir: "demo",
    agent: "agy",
    prompt: "needs approval"
  });
  const approvalId = approval.json.run.id;
  h.db.sqlite.prepare("UPDATE runs SET status = 'needs_approval' WHERE id = ?").run(approvalId);
  const resolve = interaction(APP_ADMIN, 3, { data: { custom_id: `ahub:v1:res:${approvalId}` }, message: card });
  await send(APP_ADMIN, resolve);
  assert.equal(lastEdit(mock, resolve.token).content, "已放行");
  assert.notEqual(h.db.sqlite.prepare("SELECT status FROM runs WHERE id = ?").get(approvalId).status, "needs_approval");
  const lateCancel = interaction(APP_ADMIN, 3, { data: { custom_id: `ahub:v1:can:${approvalId}` }, message: card });
  await send(APP_ADMIN, lateCancel);
  assert.equal(lastEdit(mock, lateCancel.token).content, TEXT_HANDLED);

  // Forged entity ids and out-of-range options are stale, never errors or writes.
  const forged = interaction(APP_ADMIN, 3, { data: { custom_id: "ahub:v1:res:run_01NOSUCHRUN00000000000000" }, message: card });
  await send(APP_ADMIN, forged);
  assert.equal(lastEdit(mock, forged.token).content, TEXT_HANDLED);
  const domainSnapshot = () => ({
    runs: h.count("SELECT COUNT(*) AS n FROM runs"),
    drafts: h.count("SELECT COUNT(*) AS n FROM discord_run_drafts"),
    answers: h.count("SELECT COUNT(*) AS n FROM board_messages WHERE kind = 'answer'"),
    ackedNative: h.count("SELECT COUNT(*) AS n FROM native_events WHERE ack_at IS NOT NULL")
  });
  const beforeDomain = domainSnapshot();
  for (const customId of [`ahub:v2:ans:${question.id}:0`, `ahub:v1:ans:${question.id}:9`, "ahub:v1:zap:run_01X", "garbage"]) {
    const res = await send(APP_ADMIN, interaction(APP_ADMIN, 3, { data: { custom_id: customId } }));
    assert.equal(res.json.type, 4, customId);
    assert.equal(res.json.data.content, TEXT_STALE_CARD, customId);
  }
  assert.deepEqual(domainSnapshot(), beforeDomain, "malformed custom_ids leave domain tables unchanged");

  // Cancel goes through an explicit confirmation card.
  const queuedRun = await h.callApi("POST", "/api/v1/runs", tokens.webAdmin, {
    node_id: "macmini",
    workdir: "demo",
    agent: "agy",
    prompt: "to cancel"
  });
  const cancelCmd = interaction(APP_ADMIN, 2, { data: command("cancel", { run_id: queuedRun.json.run.id }) });
  await send(APP_ADMIN, cancelCmd);
  assert.deepEqual(customIds(lastEdit(mock, cancelCmd.token)), [`ahub:v1:can:${queuedRun.json.run.id}:confirm`]);
  assert.equal(h.db.sqlite.prepare("SELECT status FROM runs WHERE id = ?").get(queuedRun.json.run.id).status, "queued");
  const confirmCancel = interaction(APP_ADMIN, 3, { data: { custom_id: `ahub:v1:can:${queuedRun.json.run.id}:confirm` } });
  await send(APP_ADMIN, confirmCancel);
  assert.equal(h.db.sqlite.prepare("SELECT status FROM runs WHERE id = ?").get(queuedRun.json.run.id).status, "cancelled");
  assert.equal(lastEdit(mock, confirmCancel.token).content, "已取消");
});

test("P1-2: stale Discord confirm-cancel on terminal run and repeat native ack settle as handled elsewhere", async (t) => {
  const { h, mock, send, tokens } = await setup(t);

  // 1. Run finishes 'done' before user clicks confirm-cancel button
  const doneRunRes = await h.callApi("POST", "/api/v1/runs", tokens.webAdmin, {
    node_id: "macmini",
    workdir: "demo",
    agent: "agy",
    prompt: "already completed before confirm cancel"
  });
  const doneRunId = doneRunRes.json.run.id;
  h.db.sqlite.prepare("UPDATE runs SET status = 'done' WHERE id = ?").run(doneRunId);

  const confirmCard = {
    embeds: [{ title: "确认取消" }],
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 4, label: "确认取消", custom_id: `ahub:v1:can:${doneRunId}:confirm` },
          { type: 2, style: 5, label: "在 Web 查看", url: `https://ahub.bobocai.win/?run=${doneRunId}` }
        ]
      }
    ]
  };
  const staleConfirmCancel = interaction(APP_ADMIN, 3, {
    data: { custom_id: `ahub:v1:can:${doneRunId}:confirm` },
    message: confirmCard
  });
  await send(APP_ADMIN, staleConfirmCancel);
  const cancelEdit = lastEdit(mock, staleConfirmCancel.token);
  assert.equal(
    cancelEdit.content,
    TEXT_HANDLED,
    "confirm-cancel on already-done run must settle as handled elsewhere, not '已取消'"
  );
  assert.deepEqual(customIds(cancelEdit), ["link:在 Web 查看"]);
  assert.equal(h.db.sqlite.prepare("SELECT status FROM runs WHERE id = ?").get(doneRunId).status, "done");

  // REST POST /runs/:id/cancel on terminal run stays backward-compatible (returns target's current state)
  const restCancel = await h.callApi("POST", `/api/v1/runs/${doneRunId}/cancel`, tokens.webAdmin, {});
  assert.equal(restCancel.status, 200);
  assert.equal(restCancel.json.cancelled_runs.length, 1);
  assert.equal(restCancel.json.cancelled_runs[0].id, doneRunId);
  assert.equal(restCancel.json.cancelled_runs[0].status, "done");

  // 2. Native event ack: first click succeeds, second click (ackedCount === 0) settles as handled elsewhere
  const evtRes = await h.callApi("POST", "/api/v1/nodes/macmini/native-events", tokens.macNode, {
    event_id: "claude:sess_p12:ask_1",
    agent: "claude",
    event_kind: "interaction_needed",
    native_session_id: "sess_p12",
    workdir: "/Users/demo/workspace/demo",
    title: "Confirm action",
    summary: "Waiting for user",
    source: "claude-hook"
  });
  const evtId = evtRes.json.event.id;
  const ackCard = {
    embeds: [{ title: "Confirm action" }],
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 1, label: "标记已处理", custom_id: `ahub:v1:ack:${evtId}` },
          { type: 2, style: 5, label: "打开任务中心", url: "https://ahub.bobocai.win/?pane=native" }
        ]
      }
    ]
  };

  const firstAck = interaction(APP_ADMIN, 3, {
    data: { custom_id: `ahub:v1:ack:${evtId}` },
    message: ackCard
  });
  await send(APP_ADMIN, firstAck);
  assert.equal(lastEdit(mock, firstAck.token).content, "已标记处理");

  const secondAck = interaction(APP_ADMIN, 3, {
    data: { custom_id: `ahub:v1:ack:${evtId}` },
    message: ackCard
  });
  await send(APP_ADMIN, secondAck);
  const secondAckEdit = lastEdit(mock, secondAck.token);
  assert.equal(
    secondAckEdit.content,
    TEXT_HANDLED,
    "repeat ack (ackedCount === 0) must settle as handled elsewhere, not '已标记处理'"
  );
  assert.deepEqual(customIds(secondAckEdit), ["link:打开任务中心"]);
});

test("Read-only commands and autocomplete respect the bound key's visibility", async (t) => {
  const { h, mock, send, tokens } = await setup(t);
  await h.callApi("POST", "/api/v1/runs", tokens.webAdmin, { node_id: "mbp", workdir: "demo", agent: "agy", prompt: "web" });

  const nodes = interaction(APP_CLIENT, 2, { data: command("nodes") });
  await send(APP_CLIENT, nodes);
  const nodesText = lastEdit(mock, nodes.token).embeds[0].description;
  assert.match(nodesText, /macmini/);
  assert.doesNotMatch(nodesText, /mbp/);

  const status = interaction(APP_CLIENT, 2, { data: command("status") });
  await send(APP_CLIENT, status);
  assert.equal(lastEdit(mock, status.token).embeds[0].description, "暂无可见任务");

  const adminStatus = interaction(APP_ADMIN, 2, { data: command("status") });
  await send(APP_ADMIN, adminStatus);
  assert.match(lastEdit(mock, adminStatus.token).embeds[0].description, /mbp/);

  const approvalRun = await h.callApi("POST", "/api/v1/runs", tokens.webAdmin, {
    node_id: "macmini",
    workdir: "demo",
    agent: "agy",
    prompt: "approve me"
  });
  h.db.sqlite.prepare("UPDATE runs SET status = 'needs_approval' WHERE id = ?").run(approvalRun.json.run.id);
  const topic = (await h.callApi("POST", "/api/v1/board/topics", tokens.webAdmin, { channel: "demo", title: "Q" })).json.topic;
  const question = (
    await h.callApi("POST", `/api/v1/board/topics/${topic.id}/messages`, tokens.webAdmin, {
      kind: "question",
      text_md: "Pick",
      question_options: ["A", "B"]
    })
  ).json.message;
  const adminInbox = interaction(APP_ADMIN, 2, { data: command("inbox") });
  await send(APP_ADMIN, adminInbox);
  const adminInboxIds = customIds(lastEdit(mock, adminInbox.token));
  assert.ok(adminInboxIds.includes(`ahub:v1:ans:${question.id}:0`));
  assert.ok(adminInboxIds.includes(`ahub:v1:res:${approvalRun.json.run.id}`));
  const clientInbox = interaction(APP_CLIENT, 2, { data: command("inbox") });
  await send(APP_CLIENT, clientInbox);
  const clientInboxMsg = lastEdit(mock, clientInbox.token);
  assert.deepEqual(customIds(clientInboxMsg), [], "client bot sees neither board questions nor other keys' runs");

  const nodeChoices = await send(
    APP_CLIENT,
    interaction(APP_CLIENT, 4, { data: command("run", { node: { value: "", focused: true } }) })
  );
  assert.equal(nodeChoices.json.type, 8);
  assert.deepEqual(nodeChoices.json.data.choices.map((c) => c.value), ["macmini"]);
  const workdirChoices = await send(
    APP_ADMIN,
    interaction(APP_ADMIN, 4, { data: command("run", { node: "mbp", workdir: { value: "de", focused: true } }) })
  );
  assert.deepEqual(workdirChoices.json.data.choices.map((c) => c.value), ["demo"]);
  assert.ok(workdirChoices.json.data.choices.length <= 25);
  const hiddenWorkdirs = await send(
    APP_CLIENT,
    interaction(APP_CLIENT, 4, { data: command("run", { node: "mbp", workdir: { value: "", focused: true } }) })
  );
  assert.deepEqual(hiddenWorkdirs.json.data.choices, []);

  // Autocomplete with a stale command name returns type 8 with empty choices.
  const wrongCmdAuto = await send(
    APP_ADMIN,
    interaction(APP_ADMIN, 4, { data: command("run", { node: { value: "", focused: true } }, "stale_cmd") })
  );
  assert.deepEqual(wrongCmdAuto.json, { type: 8, data: { choices: [] } });

  // Inbox overflow (>5 items) shows a truthful link button without a capped count.
  for (let i = 0; i < 6; i++) {
    await h.callApi("POST", `/api/v1/board/topics/${topic.id}/messages`, tokens.webAdmin, {
      kind: "question",
      text_md: `Overflow question ${i}`,
      question_options: ["Ok"]
    });
  }
  const overflowInbox = interaction(APP_ADMIN, 2, { data: command("inbox") });
  await send(APP_ADMIN, overflowInbox);
  const overflowMsg = lastEdit(mock, overflowInbox.token);
  assert.equal(overflowMsg.components.length, 5);
  const overflowBtn = overflowMsg.components[4].components[0];
  assert.equal(overflowBtn.label, "查看全部待办");
  assert.equal(overflowBtn.url, "https://ahub.bobocai.win/?workspace=inbox");
});

// ---------------------------------------------------------------------------
// Bot transport delivery (03 §4.5; I-20, MG-12)
// ---------------------------------------------------------------------------

test("Bot channels deliver interactive cards, honor 429 retry_after, fail closed when the Bot is unusable", async (t) => {
  const { h, mock, send, tokens } = await setup(t);
  const createChannel = (appId, name) =>
    h.callApi("POST", "/api/v1/notify-channels", tokens.webAdmin, {
      kind: "discord",
      discord_transport: "bot",
      name,
      discord_app_id: appId,
      channel_id: CHANNEL_ID
    });
  const badMix = await h.callApi("POST", "/api/v1/notify-channels", tokens.webAdmin, {
    kind: "discord",
    discord_transport: "bot",
    name: "mixed",
    discord_app_id: APP_ADMIN,
    channel_id: CHANNEL_ID,
    webhook_url: "https://discord.com/api/webhooks/1/x"
  });
  assert.equal(badMix.status, 400);
  assert.equal((await createChannel(APP_UNKNOWN, "ghost")).status, 400);

  const adminCh = await createChannel(APP_ADMIN, "ops cards");
  assert.equal(adminCh.status, 201);
  assert.equal(adminCh.json.channel.discord_transport, "bot");
  assert.equal(adminCh.json.channel.discord_app_id, APP_ADMIN);
  assert.equal(adminCh.json.channel.discord_app_name, "Bot 01");
  assert.equal(adminCh.text.includes(CHANNEL_ID), false, "channel_id is never echoed");
  const transportChange = await h.callApi("PATCH", `/api/v1/notify-channels/${adminCh.json.channel.id}`, tokens.webAdmin, {
    discord_transport: "webhook"
  });
  assert.equal(transportChange.status, 400);
  const clientCh = (await createChannel(APP_CLIENT, "client cards")).json.channel;

  const route = async (channelId, events, project = "demo", nodeId = "macmini") => {
    const res = await h.callApi("POST", "/api/v1/notify-routes", tokens.webAdmin, {
      name: `route ${channelId}`,
      node_id: nodeId,
      project_match: project,
      channel_kind: "discord",
      channel_id: channelId,
      event_filter: events
    });
    assert.equal(res.status, 201, res.text);
    return res.json.route;
  };
  assert.equal((await route(adminCh.json.channel.id, ["native_interaction_needed"])).channel_valid, true);
  await route(clientCh.id, ["board_question_opened"], "demo", "");

  let eventSeq = 0;
  const nativeEvent = () =>
    h.callApi("POST", "/api/v1/nodes/macmini/native-events", tokens.macNode, {
      event_id: `claude:sess_card:ask_${++eventSeq}`,
      agent: "claude",
      event_kind: "interaction_needed",
      native_session_id: `sess_card_${eventSeq}`,
      workdir: "/Users/demo/workspace/demo",
      title: "Approve token=ghp_placeholdersecret0000000000000000000000",
      summary: "Needs input",
      source: "claude-hook"
    });

  const evt = await nativeEvent();
  assert.equal(evt.status, 202);
  const evtId = evt.json.event.id;
  mock.messageResponses.push({ status: 429, body: { message: "rate limited", retry_after: 1.5, global: false } });
  const first = await h.consumeQueue();
  assert.equal(first.retried.length, 1);
  assert.equal(first.retried[0].opts.delaySeconds, 2);
  const pendingRow = h.db.sqlite.prepare("SELECT * FROM notification_deliveries WHERE source_id = ?").get(evtId);
  assert.equal(pendingRow.status, "queued");
  const second = await h.consumeQueue();
  assert.equal(second.acked.length, 1);
  const sent = h.db.sqlite.prepare("SELECT * FROM notification_deliveries WHERE source_id = ?").get(evtId);
  assert.equal(sent.status, "sent");
  assert.match(sent.external_message_id, /^\d{17,20}$/);
  assert.equal(sent.channel_kind, "discord");

  const posts = mock.of("POST", "/channels/");
  assert.equal(posts.length, 2);
  const card = posts.at(-1);
  assert.equal(card.path, `/channels/${CHANNEL_ID}/messages`);
  assert.equal(card.auth, `Bot ${TOKEN_ADMIN_BOT}`);
  assert.equal(card.userAgent, EXPECTED_USER_AGENT);
  assert.deepEqual(card.body.allowed_mentions, { parse: [] });
  assert.equal(card.body.username, undefined);
  assert.equal(JSON.stringify(card.body).includes("ghp_placeholdersecret"), false);
  assert.ok(card.body.embeds[0].title.length <= 256);
  for (const row of card.body.components) {
    assert.equal(row.type, 1);
    assert.ok(row.components.length <= 5);
    for (const b of row.components) {
      assert.equal(b.type, 2);
      if (b.style === 5) assert.equal(b.custom_id, undefined);
      else assert.ok(b.custom_id.length <= 100);
    }
  }
  assert.deepEqual(customIds(card.body), [`ahub:v1:ack:${evtId}`, "link:打开任务中心"]);
  const deliveriesApi = await h.callApi("GET", `/api/v1/native-events/${evtId}`, tokens.webAdmin);
  assert.equal(deliveriesApi.status, 200);
  assert.equal(deliveriesApi.text.includes("external_message_id"), false);

  // Clicking the card's ack button converges D1 and the card.
  const ack = interaction(APP_ADMIN, 3, { data: { custom_id: `ahub:v1:ack:${evtId}` }, message: card.body });
  await send(APP_ADMIN, ack);
  assert.notEqual(h.db.sqlite.prepare("SELECT ack_at FROM native_events WHERE id = ?").get(evtId).ack_at, null);
  assert.deepEqual(customIds(lastEdit(mock, ack.token)), ["link:打开任务中心"]);

  // A client-bound Bot still receives the question card, without admin-only buttons.
  const topic = (await h.callApi("POST", "/api/v1/board/topics", tokens.webAdmin, { channel: "demo", title: "Q" })).json.topic;
  await h.callApi("POST", `/api/v1/board/topics/${topic.id}/messages`, tokens.webAdmin, {
    kind: "question",
    text_md: "Proceed?",
    question_options: ["Yes", "No"]
  });
  await h.consumeQueue();
  const questionCard = mock.of("POST", "/channels/").at(-1);
  assert.equal(questionCard.auth, `Bot ${TOKEN_CLIENT_BOT}`);
  assert.equal(customIds(questionCard.body).some((id) => id.startsWith("ahub:v1:ans")), false);
  assert.deepEqual(customIds(questionCard.body), ["link:在 Web 查看"]);

  // Discord rejects with 403: failed, not retried.
  await nativeEvent();
  mock.messageResponses.push({ status: 403, body: { message: "Missing Access", code: 50001 } });
  const rejected = await h.consumeQueue();
  assert.equal(rejected.retried.length, 0);
  const rejectedRow = h.db.sqlite
    .prepare("SELECT * FROM notification_deliveries WHERE channel_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(adminCh.json.channel.id);
  assert.equal(rejectedRow.status, "failed");
  assert.equal(rejectedRow.error_code, "DISCORD_DELIVERY_FAILED");

  // Queued while valid, Bot disabled before consumption: fail closed with zero sends.
  await nativeEvent();
  h.db.sqlite.prepare("UPDATE discord_apps SET enabled = 0 WHERE application_id = ?").run(APP_ADMIN);
  const postsBefore = mock.of("POST", "/channels/").length;
  await h.consumeQueue();
  assert.equal(mock.of("POST", "/channels/").length, postsBefore);
  const closed = h.db.sqlite
    .prepare("SELECT * FROM notification_deliveries WHERE channel_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(adminCh.json.channel.id);
  assert.equal(closed.status, "failed");
  assert.equal(closed.error_code, "CHANNEL_UNBOUND_OR_REVOKED");

  // Disabled, revoked or deleted Bot: the route is invalid, zero outbound Discord POSTs are sent,
  // and Fail-Closed error surfacing records explicit failed deliveries (CHANNEL_UNBOUND_OR_REVOKED).
  const routes = await h.callApi("GET", "/api/v1/notify-routes", tokens.webAdmin);
  assert.equal(routes.json.routes.find((r) => r.channel_id === adminCh.json.channel.id).channel_valid, false);
  const rowsBefore = h.count("SELECT COUNT(*) AS n FROM notification_deliveries WHERE channel_id = ?", adminCh.json.channel.id);
  await nativeEvent();
  h.db.sqlite.prepare("UPDATE discord_apps SET enabled = 1 WHERE application_id = ?").run(APP_ADMIN);
  h.db.sqlite.prepare("UPDATE api_keys SET revoked_at = ?1 WHERE id = 'key_admbot01'").run("2026-11-30T00:00:00.000Z");
  await nativeEvent();
  h.db.sqlite.prepare("UPDATE api_keys SET revoked_at = NULL WHERE id = 'key_admbot01'").run();
  const del = await h.callApi("DELETE", `/api/v1/discord/apps/${APP_ADMIN}`, tokens.webAdmin);
  assert.equal(del.status, 200);
  assert.equal(del.json.invalidated_channels_count, 1);
  await nativeEvent();
  await h.consumeQueue();
  assert.equal(
    h.count("SELECT COUNT(*) AS n FROM notification_deliveries WHERE channel_id = ?", adminCh.json.channel.id),
    rowsBefore + 3
  );
  const failClosedRows = h.db.sqlite
    .prepare(
      "SELECT status, error_code FROM notification_deliveries WHERE channel_id = ? ORDER BY created_at DESC, id DESC LIMIT 3"
    )
    .all(adminCh.json.channel.id);
  for (const row of failClosedRows) {
    assert.equal(row.status, "failed");
    assert.equal(row.error_code, "CHANNEL_UNBOUND_OR_REVOKED");
  }
  assert.equal(mock.of("POST", "/channels/").length, postsBefore);
  const orphan = (await h.callApi("GET", "/api/v1/notify-channels", tokens.webAdmin)).json.channels.find(
    (c) => c.id === adminCh.json.channel.id
  );
  assert.equal(orphan.discord_transport, "bot");
  assert.equal(orphan.discord_app_id, null);
});

test("Bot channel /test, PATCH updates, §4.5 card buttons, URL fallbacks and 429 retry cap", async (t) => {
  const { h, mock, tokens } = await setup(t);

  const botCh = (
    await h.callApi("POST", "/api/v1/notify-channels", tokens.webAdmin, {
      kind: "discord",
      discord_transport: "bot",
      name: "ops bot channel",
      discord_app_id: APP_ADMIN,
      channel_id: CHANNEL_ID
    })
  ).json.channel;
  const webhookCh = (
    await h.callApi("POST", "/api/v1/notify-channels", tokens.webAdmin, {
      kind: "discord",
      discord_transport: "webhook",
      name: "ops webhook",
      webhook_url: "https://discord.com/api/webhooks/100000000000000001/test-webhook-token-placeholder"
    })
  ).json.channel;
  const barkCh = (
    await h.callApi("POST", "/api/v1/notify-channels", tokens.webAdmin, {
      kind: "bark",
      name: "ops bark",
      server_url: "https://bark.example.com",
      device_key: "test-bark-device-key-placeholder"
    })
  ).json.channel;

  // POST /test on valid Bot channel delivers a link-only card with User-Agent.
  const testOk = await h.callApi("POST", `/api/v1/notify-channels/${botCh.id}/test`, tokens.webAdmin);
  assert.equal(testOk.status, 200, testOk.text);
  assert.equal(testOk.json.delivered, true);
  assert.equal(testOk.json.http_status, 200);
  assert.ok(testOk.json.channel.last_sent_at);
  const testPost = mock.of("POST", "/channels/").at(-1);
  assert.equal(testPost.path, `/channels/${CHANNEL_ID}/messages`);
  assert.equal(testPost.auth, `Bot ${TOKEN_ADMIN_BOT}`);
  assert.equal(testPost.userAgent, EXPECTED_USER_AGENT);
  assert.deepEqual(customIds(testPost.body), ["link:在 Web 查看"]);

  // PATCH rotating discord_app_id without channel_id preserves the stored channel_id.
  const rotateApp = await h.callApi("PATCH", `/api/v1/notify-channels/${botCh.id}`, tokens.webAdmin, {
    discord_app_id: APP_CLIENT
  });
  assert.equal(rotateApp.status, 200, rotateApp.text);
  assert.equal(rotateApp.json.channel.discord_app_id, APP_CLIENT);
  const testRotatedApp = await h.callApi("POST", `/api/v1/notify-channels/${botCh.id}/test`, tokens.webAdmin);
  assert.equal(testRotatedApp.json.delivered, true);
  assert.equal(mock.of("POST", "/channels/").at(-1).path, `/channels/${CHANNEL_ID}/messages`);
  assert.equal(mock.of("POST", "/channels/").at(-1).auth, `Bot ${TOKEN_CLIENT_BOT}`);

  // PATCH rotating channel_id and switching back to APP_ADMIN routes to the new channel.
  const rotateChan = await h.callApi("PATCH", `/api/v1/notify-channels/${botCh.id}`, tokens.webAdmin, {
    discord_app_id: APP_ADMIN,
    channel_id: CHANNEL_ID_2
  });
  assert.equal(rotateChan.status, 200, rotateChan.text);
  assert.equal(rotateChan.text.includes(CHANNEL_ID_2), false, "updated channel_id is never echoed");
  const testRotatedChan = await h.callApi("POST", `/api/v1/notify-channels/${botCh.id}/test`, tokens.webAdmin);
  assert.equal(testRotatedChan.json.delivered, true);
  assert.equal(mock.of("POST", "/channels/").at(-1).path, `/channels/${CHANNEL_ID_2}/messages`);
  assert.equal(mock.of("POST", "/channels/").at(-1).auth, `Bot ${TOKEN_ADMIN_BOT}`);

  // PATCH rejects unknown discord_app_id and mixed transport fields across bot/webhook/bark.
  assert.equal(
    (await h.callApi("PATCH", `/api/v1/notify-channels/${botCh.id}`, tokens.webAdmin, { discord_app_id: APP_UNKNOWN })).status,
    400
  );
  assert.equal(
    (
      await h.callApi("PATCH", `/api/v1/notify-channels/${botCh.id}`, tokens.webAdmin, {
        webhook_url: "https://discord.com/api/webhooks/100000000000000001/another-placeholder"
      })
    ).status,
    400
  );
  assert.equal(
    (await h.callApi("PATCH", `/api/v1/notify-channels/${botCh.id}`, tokens.webAdmin, { username: "bad" })).status,
    400
  );
  assert.equal(
    (await h.callApi("PATCH", `/api/v1/notify-channels/${webhookCh.id}`, tokens.webAdmin, { discord_app_id: APP_ADMIN })).status,
    400
  );
  assert.equal(
    (await h.callApi("PATCH", `/api/v1/notify-channels/${webhookCh.id}`, tokens.webAdmin, { channel_id: CHANNEL_ID })).status,
    400
  );
  assert.equal(
    (await h.callApi("PATCH", `/api/v1/notify-channels/${barkCh.id}`, tokens.webAdmin, { discord_app_id: APP_ADMIN })).status,
    400
  );
  assert.equal(
    (await h.callApi("PATCH", `/api/v1/notify-channels/${barkCh.id}`, tokens.webAdmin, { channel_id: CHANNEL_ID })).status,
    400
  );

  // POST /test on a Bot channel whose Bot is disabled fails closed with zero Discord requests.
  h.db.sqlite.prepare("UPDATE discord_apps SET enabled = 0 WHERE application_id = ?").run(APP_ADMIN);
  const postsBeforeDisabledTest = mock.of("POST", "/channels/").length;
  const testDisabled = await h.callApi("POST", `/api/v1/notify-channels/${botCh.id}/test`, tokens.webAdmin);
  assert.equal(testDisabled.status, 200);
  assert.equal(testDisabled.json.delivered, false);
  assert.equal(testDisabled.json.error_code, "CHANNEL_UNBOUND_OR_REVOKED");
  assert.equal(testDisabled.json.channel.last_error_code, "CHANNEL_UNBOUND_OR_REVOKED");
  assert.equal(mock.of("POST", "/channels/").length, postsBeforeDisabledTest);
  h.db.sqlite.prepare("UPDATE discord_apps SET enabled = 1 WHERE application_id = ?").run(APP_ADMIN);

  // Route all §4.5 card types to the admin Bot channel.
  const routeRes = await h.callApi("POST", "/api/v1/notify-routes", tokens.webAdmin, {
    name: "all admin cards",
    node_id: "",
    project_match: "",
    channel_kind: "discord",
    channel_id: botCh.id,
    event_filter: ["board_question_opened", "run_needs_approval", "run_failed", "native_interaction_needed"]
  });
  assert.equal(routeRes.status, 201, routeRes.text);

  // 1) Admin board_question_opened card includes option buttons + ansm + web link.
  const topic = (await h.callApi("POST", "/api/v1/board/topics", tokens.webAdmin, { channel: "demo", title: "Deploy" })).json.topic;
  const q = (
    await h.callApi("POST", `/api/v1/board/topics/${topic.id}/messages`, tokens.webAdmin, {
      kind: "question",
      text_md: "Proceed with release?",
      question_options: ["Approve", "Hold"]
    })
  ).json.message;
  await h.consumeQueue();
  const adminQuestionCard = mock.of("POST", "/channels/").at(-1);
  assert.deepEqual(customIds(adminQuestionCard.body), [
    `ahub:v1:ans:${q.id}:0`,
    `ahub:v1:ans:${q.id}:1`,
    `ahub:v1:ansm:${q.id}`,
    "link:在 Web 查看"
  ]);

  let claimSeq = 0;
  async function createAndClaimRun(prompt) {
    const created = await h.callApi("POST", "/api/v1/runs", tokens.webAdmin, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt
    });
    assert.equal(created.status, 202, created.text);
    const runId = created.json.run.id;
    const nonce = `conn-test-${++claimSeq}`;
    const claimed = await h.callApi("POST", "/api/v1/nodes/macmini/claim", tokens.macNode, {
      conn_nonce: nonce,
      busy_workdirs: []
    });
    assert.equal(claimed.status, 200, claimed.text);
    const claimedRun = claimed.json.claimed_runs.find((r) => r.id === runId);
    assert.ok(claimedRun, "newly created run was claimed");
    return { runId, leaseOwner: `macmini:${nonce}` };
  }
  const finishRun = async (runId, leaseOwner, status = "done") => {
    const res = await h.callApi("POST", `/api/v1/runs/${runId}/complete`, tokens.macNode, {
      lease_owner: leaseOwner,
      status,
      summary: status === "failed" ? "build failed" : "done",
      error_message: status === "failed" ? "exit 1" : ""
    });
    assert.equal(res.status, 200, res.text);
  };

  // 2) run needs_approval with valid remote_control_url -> 打开远控 link button.
  const apValid = await createAndClaimRun("approve valid url");
  const validRemoteUrl = "https://remote.example/session/demo-01";
  assert.equal(
    (
      await h.callApi("POST", `/api/v1/runs/${apValid.runId}/approval`, tokens.macNode, {
        lease_owner: apValid.leaseOwner,
        remote_control_url: validRemoteUrl,
        summary: "waiting for approval"
      })
    ).status,
    200
  );
  await h.consumeQueue();
  const apValidCard = mock.of("POST", "/channels/").at(-1).body;
  assert.deepEqual(customIds(apValidCard), [`ahub:v1:res:${apValid.runId}`, `ahub:v1:can:${apValid.runId}`, "link:打开远控"]);
  assert.equal(apValidCard.components[0].components[2].url, validRemoteUrl);
  await finishRun(apValid.runId, apValid.leaseOwner);

  // 3) run needs_approval with empty, redacted, non-http, or >512-char remote_control_url -> fallback to 在 Web 查看.
  for (const [label, remoteUrl] of [
    ["empty", ""],
    ["redacted credentials", "https://user:secretpass@remote.example/rc?token=sk-live-placeholder00000000"],
    ["javascript scheme", "javascript:alert(1)"],
    ["oversize > 512", `https://remote.example/${"a".repeat(520)}`]
  ]) {
    const ap = await createAndClaimRun(`approve ${label}`);
    assert.equal(
      (
        await h.callApi("POST", `/api/v1/runs/${ap.runId}/approval`, tokens.macNode, {
          lease_owner: ap.leaseOwner,
          remote_control_url: remoteUrl,
          summary: `approval (${label})`
        })
      ).status,
      200,
      label
    );
    await h.consumeQueue();
    const apCard = mock.of("POST", "/channels/").at(-1).body;
    assert.deepEqual(
      customIds(apCard),
      [`ahub:v1:res:${ap.runId}`, `ahub:v1:can:${ap.runId}`, "link:在 Web 查看"],
      label
    );
    const link = apCard.components[0].components[2];
    assert.equal(link.url, `https://ahub.bobocai.win/?run=${encodeURIComponent(ap.runId)}`, label);
    assert.ok(link.url.length <= 512, label);
    await finishRun(ap.runId, ap.leaseOwner);
  }

  // 4) run failed card includes rty button + 在 Web 查看.
  const failedRun = await createAndClaimRun("will fail");
  await finishRun(failedRun.runId, failedRun.leaseOwner, "failed");
  await h.consumeQueue();
  const failedCard = mock.of("POST", "/channels/").at(-1).body;
  assert.deepEqual(customIds(failedCard), [`ahub:v1:rty:${failedRun.runId}`, "link:在 Web 查看"]);

  // 5) native_event with very long workdir (>512-char encoded targetPath) falls back to /?pane=native.
  const longWorkdir = `/Users/demo/workspace/${"very-long-segment/".repeat(35)}repo`;
  const longEvt = await h.callApi("POST", "/api/v1/nodes/macmini/native-events", tokens.macNode, {
    event_id: "claude:sess_long_workdir:ask_1",
    agent: "claude",
    event_kind: "interaction_needed",
    native_session_id: "",
    workdir: longWorkdir,
    title: "Need input",
    summary: "Long workdir fallback",
    source: "claude-hook"
  });
  assert.equal(longEvt.status, 202, longEvt.text);
  await h.consumeQueue();
  const longCard = mock.of("POST", "/channels/").at(-1).body;
  assert.deepEqual(customIds(longCard), [`ahub:v1:ack:${longEvt.json.event.id}`, "link:打开任务中心"]);
  assert.equal(longCard.components[0].components[1].url, "https://ahub.bobocai.win/?pane=native");

  // 6) Discord 429 retry_after larger than queue limit is clamped safely (<= 86400s).
  const capEvt = await h.callApi("POST", "/api/v1/nodes/macmini/native-events", tokens.macNode, {
    event_id: "claude:sess_429_cap:ask_1",
    agent: "claude",
    event_kind: "interaction_needed",
    native_session_id: "sess_429_cap",
    workdir: "/Users/demo/workspace/demo",
    title: "Huge retry_after",
    summary: "Check clamp",
    source: "claude-hook"
  });
  assert.equal(capEvt.status, 202, capEvt.text);
  mock.messageResponses.push({ status: 429, body: { message: "rate limited", retry_after: 100000, global: false } });
  const capped = await h.consumeQueue();
  assert.equal(capped.retried.length, 1);
  assert.equal(capped.retried[0].opts.delaySeconds, 43200);
});

test("Workdir autocomplete prioritizes recent activity, ranks matches, and isolates client visibility", async (t) => {
  const { h, mock, send, tokens } = await setup(t);

  // Seed 30 workspaces (> Discord's 25-item cap) with mixed ASCII case and relevance-test names.
  const manyWorkspaces = [
    { key: "ZetaUpper", path: "/Users/demo/workspace/ZetaUpper" },
    { key: "AlphaUpper", path: "/Users/demo/workspace/AlphaUpper" },
    { key: "alpha-lower", path: "/Users/demo/workspace/alpha-lower" },
    { key: "beta-repo", path: "/Users/demo/workspace/beta-repo" },
    { key: "path-only", path: "/Users/demo/workspace/hub/path-only" },
    { key: "sub-hub-item", path: "/Users/demo/workspace/sub-hub-item" },
    { key: "hub-worker", path: "/Users/demo/workspace/hub-worker" },
    { key: "hub", path: "/Users/demo/workspace/hub" },
    ...Array.from({ length: 20 }, (_, i) => {
      const idx = String(i + 1).padStart(2, "0");
      return { key: `proj-${idx}`, path: `/Users/demo/workspace/proj-${idx}` };
    }),
    { key: "task-box", path: "/Users/demo/workspace/task-box" },
    { key: "zebra", path: "/Users/demo/workspace/zebra" },
    { key: "zulu", path: "/Users/demo/workspace/zulu" }
  ];
  await upsertNodeHello(h.db, "macmini", {
    version: "0.3.0",
    os: "darwin",
    arch: "arm64",
    max_concurrency: 4,
    capabilities: {
      agents: {
        agy: { enabled: true, available: true, protocol: "cli" },
        opencode: { enabled: true, available: true, protocol: "acp" }
      }
    },
    workspaces: manyWorkspaces
  });

  // 1) Admin creates a run in `zebra` (older) and a native event in a subdir of `zulu` (newer).
  const zebraRun = await h.callApi("POST", "/api/v1/runs", tokens.webAdmin, {
    node_id: "macmini",
    workdir: "zebra",
    agent: "agy",
    prompt: "older run"
  });
  assert.equal(zebraRun.status, 202, zebraRun.text);
  h.db.sqlite
    .prepare("UPDATE threads SET updated_at = '2026-12-01T10:00:00.000Z' WHERE id = ?")
    .run(zebraRun.json.run.thread_id);

  // Client bot's own key creates a run in `task-box` (even older than zebra).
  const clientRun = await h.callApi("POST", "/api/v1/runs", tokens.clientBot, {
    node_id: "macmini",
    workdir: "task-box",
    agent: "agy",
    prompt: "client run"
  });
  assert.equal(clientRun.status, 202, clientRun.text);
  h.db.sqlite
    .prepare("UPDATE threads SET updated_at = '2026-12-01T09:00:00.000Z' WHERE id = ?")
    .run(clientRun.json.run.thread_id);
  h.db.sqlite
    .prepare("UPDATE runs SET updated_at = '2026-12-01T09:00:00.000Z' WHERE id = ?")
    .run(clientRun.json.run.id);

  const zuluNative = await h.callApi("POST", "/api/v1/nodes/macmini/native-events", tokens.macNode, {
    event_id: "claude:sess_zulu:turn_1",
    agent: "claude",
    event_kind: "turn_summary",
    native_session_id: "sess_zulu",
    workdir: "/Users/demo/workspace/zulu/packages/api",
    title: "Zulu update",
    summary: "Worked in zulu subdir",
    source: "claude-hook"
  });
  assert.equal(zuluNative.status, 200, zuluNative.text);
  h.db.sqlite
    .prepare("UPDATE native_events SET created_at = '2026-12-01T11:00:00.000Z' WHERE id = ?")
    .run(zuluNative.json.event.id);

  // Empty-query autocomplete for admin: zulu (#1 via native subdir), zebra (#2), task-box (#3),
  // then case-insensitive alphabetical (alpha-lower, AlphaUpper, beta-repo, ...), capped at 25.
  const adminEmpty = await send(
    APP_ADMIN,
    interaction(APP_ADMIN, 4, { data: command("run", { node: "macmini", workdir: { value: "", focused: true } }) })
  );
  assert.equal(adminEmpty.json.type, 8);
  const adminValues = adminEmpty.json.data.choices.map((c) => c.value);
  assert.equal(adminValues.length, 25);
  assert.deepEqual(adminValues.slice(0, 6), ["zulu", "zebra", "task-box", "alpha-lower", "AlphaUpper", "beta-repo"]);

  // Empty-query autocomplete for client: ONLY its own run (`task-box`) is promoted;
  // admin's `zebra` run and `zulu` native_event MUST NOT leak into client ranking.
  const clientEmpty = await send(
    APP_CLIENT,
    interaction(APP_CLIENT, 4, { data: command("run", { node: "macmini", workdir: { value: "", focused: true } }) })
  );
  assert.equal(clientEmpty.json.type, 8);
  const clientValues = clientEmpty.json.data.choices.map((c) => c.value);
  assert.equal(clientValues.length, 25);
  assert.deepEqual(clientValues.slice(0, 4), ["task-box", "alpha-lower", "AlphaUpper", "beta-repo"]);
  assert.ok(!clientValues.includes("zulu"), "client ranking must not promote admin native_events");
  assert.ok(!clientValues.includes("zebra"), "client ranking must not promote admin runs");

  // 2) Typing query ranks exact > prefix > key-substring > path-substring even when path-only is active.
  const pathOnlyNative = await h.callApi("POST", "/api/v1/nodes/macmini/native-events", tokens.macNode, {
    event_id: "claude:sess_pathonly:turn_1",
    agent: "claude",
    event_kind: "turn_summary",
    native_session_id: "sess_pathonly",
    workdir: "/Users/demo/workspace/hub/path-only",
    title: "Path only",
    summary: "Most recent native event",
    source: "claude-hook"
  });
  assert.equal(pathOnlyNative.status, 200, pathOnlyNative.text);
  h.db.sqlite
    .prepare("UPDATE native_events SET created_at = '2026-12-01T12:00:00.000Z' WHERE id = ?")
    .run(pathOnlyNative.json.event.id);

  const hubSearch = await send(
    APP_ADMIN,
    interaction(APP_ADMIN, 4, { data: command("run", { node: "macmini", workdir: { value: "hub", focused: true } }) })
  );
  assert.deepEqual(
    hubSearch.json.data.choices.map((c) => c.value),
    ["hub", "hub-worker", "sub-hub-item", "path-only"]
  );

  // 3) Synced command definition includes the searchable 25-item hint on workdir option.
  const syncRes = await h.callApi("POST", `/api/v1/discord/apps/${APP_ADMIN}/commands/sync`, tokens.webAdmin);
  assert.equal(syncRes.status, 200, syncRes.text);
  const syncPayload = mock.of("PUT", `/applications/${APP_ADMIN}/commands`).at(-1).body;
  const runOpt = syncPayload[0].options.find((o) => o.name === "run");
  const workdirOpt = runOpt.options.find((o) => o.name === "workdir");
  assert.equal(workdirOpt.description, "工作区（输入关键字筛选，默认按活跃置顶，最多 25 项）");
  assert.ok(workdirOpt.description.length <= 100);

  // 4) Synced command definition uses dynamic autocomplete for agent (no static 5-value choices).
  const agentOpt = runOpt.options.find((o) => o.name === "agent");
  assert.equal(agentOpt.autocomplete, true);
  assert.equal(agentOpt.choices, undefined);
  assert.equal(agentOpt.max_length, 32);

  // 5) Agent autocomplete dynamically lists enabled agents on the selected node (including custom ACP) and respects visibility.
  const agentAutoAll = await send(
    APP_ADMIN,
    interaction(APP_ADMIN, 4, { data: command("run", { node: "macmini", agent: { value: "", focused: true } }) })
  );
  assert.deepEqual(agentAutoAll.json.data.choices.map((c) => c.value), ["agy", "opencode"]);
  assert.equal(agentAutoAll.json.data.choices[1].name, "opencode · acp");

  const agentAutoPrefix = await send(
    APP_ADMIN,
    interaction(APP_ADMIN, 4, { data: command("run", { node: "macmini", agent: { value: "open", focused: true } }) })
  );
  assert.deepEqual(agentAutoPrefix.json.data.choices.map((c) => c.value), ["opencode"]);

  const hiddenAgentAuto = await send(
    APP_CLIENT,
    interaction(APP_CLIENT, 4, { data: command("run", { node: "mbp", agent: { value: "", focused: true } }) })
  );
  assert.deepEqual(hiddenAgentAuto.json.data.choices, []);

  // 6) Discord /ahub run confirm dispatches custom ACP agent and fails closed on undeclared agent.
  const runsBeforeConfirm = h.count("SELECT COUNT(*) AS n FROM runs");
  const acpStart = interaction(APP_ADMIN, 2, {
    data: command("run", { node: "macmini", workdir: "hub", agent: "opencode", prompt: "run via acp" })
  });
  await send(APP_ADMIN, acpStart);
  const acpConfirm = interaction(APP_ADMIN, 3, {
    data: { custom_id: `ahub:v1:run:${acpStart.id}:confirm` },
    message: lastEdit(mock, acpStart.token)
  });
  await send(APP_ADMIN, acpConfirm);
  assert.equal(lastEdit(mock, acpConfirm.token).content, "已派发");
  assert.equal(h.count("SELECT COUNT(*) AS n FROM runs"), runsBeforeConfirm + 1);
  assert.equal(
    h.db.sqlite.prepare("SELECT agent FROM runs WHERE idempotency_key = ?").get(`run:discord:${acpStart.id}`).agent,
    "opencode"
  );

  const badStart = interaction(APP_ADMIN, 2, {
    data: command("run", { node: "macmini", workdir: "hub", agent: "undeclared-agent", prompt: "must fail" })
  });
  await send(APP_ADMIN, badStart);
  const badConfirm = interaction(APP_ADMIN, 3, {
    data: { custom_id: `ahub:v1:run:${badStart.id}:confirm` },
    message: lastEdit(mock, badStart.token)
  });
  await send(APP_ADMIN, badConfirm);
  const badFollowup = mock.of("POST", `/webhooks/${APP_ADMIN}/${badConfirm.token}`).at(-1);
  assert.ok(badFollowup, "expected ephemeral followup error on undeclared agent confirm");
  assert.match(badFollowup.body.content, /BAD_REQUEST:.*undeclared-agent/);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM runs"), runsBeforeConfirm + 1, "zero runs created on fail-closed reject");
});

test("Done run Discord card and /ahub status <run_id> render full formatted output_md instead of trailing summary line", async (t) => {
  const { h, mock, send, tokens } = await setup(t);
  const channel = (
    await h.callApi("POST", "/api/v1/notify-channels", tokens.webAdmin, {
      kind: "discord",
      discord_transport: "bot",
      name: "Admin Bot",
      discord_app_id: APP_ADMIN,
      channel_id: CHANNEL_ID
    })
  ).json.channel;
  await h.callApi("POST", "/api/v1/notify-routes", tokens.webAdmin, {
    name: "Done cards",
    node_id: "macmini",
    project_match: "",
    channel_kind: "discord",
    channel_id: channel.id,
    event_filter: ["run_done"]
  });

  const created = await h.callApi("POST", "/api/v1/runs", tokens.webAdmin, {
    node_id: "macmini",
    workdir: "demo",
    agent: "agy",
    prompt: "install skills across hosts"
  });
  assert.equal(created.status, 202, created.text);
  const runId = created.json.run.id;
  const claim = await h.callApi("POST", "/api/v1/nodes/macmini/claim", tokens.macNode, {
    conn_nonce: "nonce_full_output",
    busy_workdirs: []
  });
  assert.equal(claim.status, 200, claim.text);

  const fullOutput = [
    "已为三台主机安装完成并验证通过。",
    "",
    "| 主机 | 状态 |",
    "| --- | --- |",
    "| MacMini | tracked |",
    "| omarchy | tracked |",
    "",
    "- 详见 [notes.md](file:///Users/demo/memory/notes/notes.md)（不要泄露 token=ghp_123456789012345678901234567890123456）。"
  ].join("\n");

  const completed = await h.callApi("POST", `/api/v1/runs/${runId}/complete`, tokens.macNode, {
    lease_owner: "macmini:nonce_full_output",
    status: "done",
    // Simulate an older ahub daemon that still only reported the trailing footnote as summary.
    summary: "- 详见 [notes.md](file:///Users/demo/memory/notes/notes.md)。",
    output_md: fullOutput,
    output_bytes: Buffer.byteLength(fullOutput, "utf8"),
    duration_ms: 1200
  });
  assert.equal(completed.status, 200, completed.text);
  await h.consumeQueue();

  const card = mock.of("POST", `/channels/${CHANNEL_ID}/messages`).at(-1).body;
  const desc = card.embeds[0].description;
  assert.ok(desc.includes("已为三台主机安装完成并验证通过。"), "card must include lead conclusion");
  assert.ok(desc.includes("- **MacMini**：状态：tracked"), "card must format GFM table rows");
  assert.ok(desc.includes("- **omarchy**：状态：tracked"));
  assert.ok(desc.includes("`notes.md`"));
  assert.equal(desc.includes("file:///Users/demo"), false);
  assert.equal(desc.includes("ghp_123456789012345678901234567890123456"), false);

  // /ahub status <run_id> also shows the formatted full output.
  const statusCmd = interaction(APP_ADMIN, 2, { data: command("status", { run_id: runId }) });
  await send(APP_ADMIN, statusCmd);
  const statusDesc = lastEdit(mock, statusCmd.token).embeds[0].description;
  assert.ok(statusDesc.includes("已为三台主机安装完成并验证通过。"));
  assert.ok(statusDesc.includes("- **MacMini**：状态：tracked"));
  assert.equal(statusDesc.includes("ghp_123456789012345678901234567890123456"), false);
});

test("Run model and effort autocomplete match node agent capabilities, stay optional, and fail closed", async (t) => {
  const { h, mock, send } = await setup(t);

  const longOver100Id = "codebuddy-oversized-model-" + "x".repeat(85);
  const extraCodebuddyModels = Array.from({ length: 26 }, (_, i) => ({
    id: `cb-extra-${String(i + 1).padStart(2, "0")}`,
    label: `Extra Model ${i + 1}`,
    efforts: []
  }));

  await upsertNodeHello(h.db, "macmini", {
    version: "0.5.0",
    os: "darwin",
    arch: "arm64",
    max_concurrency: 4,
    capabilities: {
      aliases: {
        hydrogen: "gemini-4-hydrogen-high",
        carbon: "gemini-4-carbon-high",
        flash: "deepseek-v4.1-flash"
      },
      agents: {
        agy: {
          enabled: true,
          available: true,
          protocol: "cli",
          catalog_status: "ready",
          default_model: "gemini-4-hydrogen",
          default_effort: "high",
          models: [
            { id: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["low", "medium", "high"], default_effort: "high" },
            { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", efforts: ["low", "medium", "high", "xhigh"], default_effort: "high" },
            { id: "gemini-pro-orchestrator", label: "Orchestrator", efforts: [] }
          ]
        },
        codebuddy: {
          enabled: true,
          available: true,
          protocol: "cli",
          catalog_status: "ready",
          default_model: "deepseek-v4.1-flash",
          models: [
            { id: "hy4std", label: "Hy4", efforts: ["high"], default_effort: "high" },
            { id: "deepseek-v4.1-flash", label: "DeepSeek-V4.1-Flash", efforts: ["low", "high", "max"], default_effort: "high" },
            { id: "space-bunny", label: "Space-Bunny", efforts: ["low", "medium", "high", "xhigh", "max"], default_effort: "max" },
            { id: "deepseek-v4-pro", label: "DeepSeek-V4-Pro", efforts: [] },
            { id: longOver100Id, label: "Too Long ID", efforts: ["high"] },
            ...extraCodebuddyModels
          ]
        },
        "disabled-agent": {
          enabled: false,
          available: true,
          protocol: "cli",
          default_model: "m1",
          models: [{ id: "m1", label: "M1", efforts: ["low"] }]
        }
      }
    },
    workspaces: [{ key: "demo", path: "/Users/demo/workspace/demo" }]
  });

  // 1) Model autocomplete for codebuddy: empty query pins default model first, skips >100-char ID, caps at 25.
  const cbModelsEmpty = await send(
    APP_ADMIN,
    interaction(APP_ADMIN, 4, { data: command("run", { node: "macmini", agent: "codebuddy", model: { value: "", focused: true } }) })
  );
  const cbChoices = cbModelsEmpty.json.data.choices;
  assert.equal(cbChoices.length, 25);
  assert.equal(cbChoices[0].value, "deepseek-v4.1-flash");
  assert.ok(cbChoices[0].name.endsWith(" · 默认"));
  assert.ok(cbChoices.every((c) => c.value.length <= 100 && c.value !== longOver100Id));

  // Alias & substring search for agy / codebuddy models
  const agyModelAlias = await send(
    APP_ADMIN,
    interaction(APP_ADMIN, 4, { data: command("run", { node: "macmini", agent: "agy", model: { value: "carbon", focused: true } }) })
  );
  assert.deepEqual(
    agyModelAlias.json.data.choices.map((c) => c.value),
    ["gemini-4-carbon"]
  );

  const cbModelAlias = await send(
    APP_ADMIN,
    interaction(APP_ADMIN, 4, { data: command("run", { node: "macmini", agent: "codebuddy", model: { value: "flash", focused: true } }) })
  );
  assert.equal(cbModelAlias.json.data.choices[0].value, "deepseek-v4.1-flash");

  // 2) Effort autocomplete: tracks selected model's tiers, falls back to agent default_model when omitted, returns [] when unsupported.
  const cbEffortSpaceBunny = await send(
    APP_ADMIN,
    interaction(APP_ADMIN, 4, {
      data: command("run", { node: "macmini", agent: "codebuddy", model: "space-bunny", effort: { value: "", focused: true } })
    })
  );
  assert.deepEqual(
    cbEffortSpaceBunny.json.data.choices,
    [
      { name: "low", value: "low" },
      { name: "medium", value: "medium" },
      { name: "high", value: "high" },
      { name: "xhigh", value: "xhigh" },
      { name: "max · 默认", value: "max" }
    ]
  );

  const agyEffortDefaultModel = await send(
    APP_ADMIN,
    interaction(APP_ADMIN, 4, {
      data: command("run", { node: "macmini", agent: "agy", effort: { value: "", focused: true } })
    })
  );
  assert.deepEqual(
    agyEffortDefaultModel.json.data.choices,
    [
      { name: "low", value: "low" },
      { name: "medium", value: "medium" },
      { name: "high · 默认", value: "high" },
      { name: "xhigh", value: "xhigh" }
    ]
  );

  const cbEffortTyped = await send(
    APP_ADMIN,
    interaction(APP_ADMIN, 4, {
      data: command("run", { node: "macmini", agent: "codebuddy", model: "space-bunny", effort: { value: "hi", focused: true } })
    })
  );
  assert.deepEqual(
    cbEffortTyped.json.data.choices.map((c) => c.value),
    ["high", "xhigh"]
  );

  for (const [agent, model] of [
    ["agy", "gemini-pro-orchestrator"],
    ["codebuddy", "deepseek-v4-pro"]
  ]) {
    const emptyEffort = await send(
      APP_ADMIN,
      interaction(APP_ADMIN, 4, {
        data: command("run", { node: "macmini", agent, model, effort: { value: "", focused: true } })
      })
    );
    assert.deepEqual(emptyEffort.json.data.choices, [], `${agent}:${model} has no effort tiers`);
  }

  // 3) Fail-closed visibility & allowlist guards on model/effort autocomplete
  for (const [appId, payload] of [
    [APP_CLIENT, interaction(APP_CLIENT, 4, { data: command("run", { node: "mbp", agent: "agy", model: { value: "", focused: true } }) })],
    [APP_CLIENT, interaction(APP_CLIENT, 4, { data: command("run", { node: "mbp", agent: "agy", effort: { value: "", focused: true } }) })],
    [APP_ADMIN, interaction(APP_ADMIN, 4, { data: command("run", { node: "macmini", agent: "disabled-agent", model: { value: "", focused: true } }) })],
    [APP_ADMIN, interaction(APP_ADMIN, 4, { data: command("run", { node: "macmini", agent: "undeclared", effort: { value: "", focused: true } }) })]
  ]) {
    const res = await send(appId, payload);
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { type: 8, data: { choices: [] } });
  }

  // 4) Optional submission (omitting model & effort), explicit selection, and invalid effort rejection at draft creation
  const optionalCmd = interaction(APP_ADMIN, 2, {
    data: command("run", { node: "macmini", workdir: "demo", agent: "codebuddy", prompt: "run with defaults" })
  });
  await send(APP_ADMIN, optionalCmd);
  await send(APP_ADMIN, interaction(APP_ADMIN, 3, { data: { custom_id: `ahub:v1:run:${optionalCmd.id}:confirm` } }));
  const optionalRun = h.db.sqlite.prepare("SELECT agent, model, effort FROM runs WHERE idempotency_key = ?").get(`run:discord:${optionalCmd.id}`);
  assert.deepEqual({ ...optionalRun }, { agent: "codebuddy", model: "", effort: "" });

  const explicitCmd = interaction(APP_ADMIN, 2, {
    data: command("run", {
      node: "macmini",
      workdir: "demo",
      agent: "codebuddy",
      model: "deepseek-v4.1-flash",
      effort: "max",
      prompt: "run with explicit model and effort"
    })
  });
  await send(APP_ADMIN, explicitCmd);
  await send(APP_ADMIN, interaction(APP_ADMIN, 3, { data: { custom_id: `ahub:v1:run:${explicitCmd.id}:confirm` } }));
  const explicitRun = h.db.sqlite.prepare("SELECT agent, model, effort FROM runs WHERE idempotency_key = ?").get(`run:discord:${explicitCmd.id}`);
  assert.deepEqual({ ...explicitRun }, { agent: "codebuddy", model: "deepseek-v4.1-flash", effort: "max" });

  const draftsBeforeBad = h.count("SELECT COUNT(*) AS n FROM discord_run_drafts");
  const badEffortRes = await send(
    APP_ADMIN,
    interaction(APP_ADMIN, 2, {
      data: command("run", {
        node: "macmini",
        workdir: "demo",
        agent: "codebuddy",
        effort: "turbo",
        prompt: "invalid effort"
      })
    })
  );
  assert.equal(badEffortRes.json.type, 4);
  assert.equal(badEffortRes.json.data.flags, 64);
  assert.match(badEffortRes.json.data.content, /Unsupported effort 'turbo'/);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM discord_run_drafts"), draftsBeforeBad);
});
