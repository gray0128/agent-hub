import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

// RFC-0002 Slice D / Wave 2 M1: Cross-Entry Async Discord Card Sync tests.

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
      return { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(content)};` };
    }
    return nextLoad(url, context);
  }
});

const hereDir = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(hereDir, "../migrations");

const worker = (await import("../src/index.ts")).default;
const { NodeHub } = await import("../src/node-hub.ts");
const { sha256Hex } = await import("../src/ulid.ts");

const APP_ID = "100000000000000011";
const USER_ID = "200000000000000011";
const DISCORD_CH_ID = "300000000000000011";
const BOT_TOKEN = "test-bot-token-slice-d-placeholder";

function generateEd25519PublicHex() {
  const pair = crypto.generateKeyPairSync("ed25519");
  const spki = pair.publicKey.export({ type: "spki", format: "der" });
  return spki.subarray(spki.length - 32).toString("hex");
}

function createSqliteD1() {
  const sqlite = new DatabaseSync(":memory:");
  const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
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
        return { success: true, results: sqlite.prepare(sql).all(...boundArgs).map((r) => ({ ...r })) };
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

async function startMockDiscord(t, publicHex) {
  const calls = [];
  const patchResponses = [];
  let nextMessageId = 900000000000000100n;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      const entry = {
        method: req.method,
        path: req.url,
        auth: req.headers.authorization ?? "",
        body
      };
      calls.push(entry);

      if (req.method === "GET" && req.url === "/applications/@me") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: APP_ID, verify_key: publicHex, name: "Slice D Bot" }));
        return;
      }
      if (req.method === "POST" && /^\/channels\/\d+\/messages$/.test(req.url ?? "")) {
        const id = String(nextMessageId++);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id }));
        return;
      }
      if (req.method === "PATCH" && /^\/channels\/\d+\/messages\/\d+$/.test(req.url ?? "")) {
        const next = patchResponses.shift();
        if (next === "DROP_SOCKET") {
          req.socket.destroy();
          return;
        }
        const status = next?.status ?? 200;
        const payload = next?.body ?? { id: req.url.split("/").pop() };
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "not found" }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    calls,
    patchResponses,
    patches: () => calls.filter((c) => c.method === "PATCH"),
    posts: () => calls.filter((c) => c.method === "POST" && c.path.includes("/messages"))
  };
}

async function createSliceDHarness(t) {
  const publicHex = generateEd25519PublicHex();
  const mock = await startMockDiscord(t, publicHex);
  const db = createSqliteD1();
  const queueMessages = [];
  const wsFrames = [];
  const waitUntilPromises = [];

  const mockCtx = {
    acceptWebSocket() {},
    getWebSockets() {
      return [];
    }
  };
  let nodeHub;
  const env = {
    DB: db,
    HUB_PUBLIC_URL: "https://ahub.bobocai.win",
    DISCORD_API_BASE: mock.baseUrl,
    DEFAULT_MAX_DEPTH: "1",
    LEASE_TTL_SECONDS: "90",
    WEBHOOK_ENCRYPTION_KEY: "slice-d-encryption-key-secret-01",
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
            if (pathname === "/internal/broadcast" && init?.body) {
              const parsed = JSON.parse(String(init.body));
              wsFrames.push(parsed.frame);
            }
            const req = urlOrReq instanceof Request ? urlOrReq : new Request(urlOrReq, init);
            return nodeHub.fetch(req);
          }
        };
      }
    }
  };
  nodeHub = new NodeHub(mockCtx, env);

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

  async function consumeAllQueue({ attempts = 1 } = {}) {
    const acked = [];
    const retried = [];
    const batch = queueMessages.splice(0);
    if (batch.length === 0) return { acked, retried };
    await worker.queue(
      {
        messages: batch.map((item) => ({
          body: item.msg,
          attempts,
          ack() {
            acked.push(item.msg);
          },
          retry(opts) {
            retried.push({ msg: item.msg, delaySeconds: opts?.delaySeconds ?? 0 });
          }
        }))
      },
      env,
      execCtx
    );
    await flush();
    return { acked, retried };
  }

  // Seed node, admin key, node key, Discord Bot App, Discord Bot channel, and catch-all route
  const now = new Date().toISOString();
  const adminTok = "ahub_adm_sliced_admin_secret_001";
  const nodeTok = "ahub_nod_sliced_node_secret_0001";
  db.sqlite
    .prepare(
      `INSERT INTO nodes (
         id, display_name, os, arch, version, capabilities_json, workspaces_json,
         status, max_concurrency, active_runs_count, last_seen_at, created_at, updated_at
       ) VALUES ('macmini', 'Mac mini', 'darwin', 'arm64', '0.2.0', '{"agents":{"agy":{"enabled":true,"available":true},"codex":{"enabled":true,"available":true},"claude":{"enabled":true,"available":true}}}', '[{"key":"demo","path":"/workspace/demo"}]', 'online', 4, 0, ?1, ?1, ?1)`
    )
    .run(now);
  db.sqlite
    .prepare(
      `INSERT INTO api_keys (
         id, name, scope, bound_node_id, key_prefix, key_sha256, allowed_nodes_json,
         allowed_board_prefixes_json, allow_unsandboxed, max_depth_limit, created_at
       ) VALUES
         ('key_admSD0001', 'admin-sd', 'admin', NULL, 'ahub_adm_slic', ?1, '[]', '[]', 1, 3, ?3),
         ('key_nodSD0001', 'node-sd', 'node', 'macmini', 'ahub_nod_slic', ?2, '[]', '[]', 0, 1, ?3)`
    )
    .run(await sha256Hex(adminTok), await sha256Hex(nodeTok), now);

  const botRes = await callApi("POST", "/api/v1/discord/apps", adminTok, {
    application_id: APP_ID,
    public_key: publicHex,
    bot_token: BOT_TOKEN,
    key_id: "key_admSD0001",
    allowed_user_ids: [USER_ID],
    command_name: "ahub"
  });
  assert.equal(botRes.status, 201, botRes.text);

  const chRes = await callApi("POST", "/api/v1/notify-channels", adminTok, {
    kind: "discord",
    discord_transport: "bot",
    name: "Ops Bot Channel",
    discord_app_id: APP_ID,
    channel_id: DISCORD_CH_ID
  });
  assert.equal(chRes.status, 201, chRes.text);
  const channelId = chRes.json.channel.id;

  const routeRes = await callApi("POST", "/api/v1/notify-routes", adminTok, {
    name: "All Events to Ops Bot",
    node_id: "",
    project_match: "",
    channel_kind: "discord",
    channel_id: channelId,
    event_filter: [
      "run_needs_approval",
      "run_failed",
      "run_done",
      "run_cancelled",
      "native_interaction_needed",
      "board_question_opened"
    ]
  });
  assert.equal(routeRes.status, 201, routeRes.text);

  return { db, env, execCtx, mock, queueMessages, wsFrames, callApi, flush, consumeAllQueue, adminTok, nodeTok, channelId };
}

function assertSettledLinkOnlyComponents(patchBody) {
  assert.ok(Array.isArray(patchBody.embeds) && patchBody.embeds.length === 1, "must contain 1 settled embed");
  assert.deepEqual(patchBody.allowed_mentions, { parse: [] });
  assert.ok(Array.isArray(patchBody.components) && patchBody.components.length === 1, "must have 1 action row");
  const buttons = patchBody.components[0].components;
  assert.equal(buttons.length, 1, "must strip ALL interactive action buttons and keep ONLY the Link button");
  assert.equal(buttons[0].style, 5, "remaining button must be Link style (5)");
  assert.ok(typeof buttons[0].url === "string" && buttons[0].url.startsWith("https://ahub.bobocai.win/"));
  assert.equal(buttons[0].custom_id, undefined, "Link button must not carry custom_id");
}

test("M1 triggers enqueue non-blocking discord_card_sync across all 6+ entry points and patch Bot cards to settled link-only state without exposing external_message_id", async (t) => {
  const h = await createSliceDHarness(t);

  // 1. resolveRunApproval trigger
  const rApprove = (
    await h.callApi("POST", "/api/v1/runs", h.adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "Run needing approval"
    })
  ).json.run;
  await h.callApi("POST", "/api/v1/nodes/macmini/claim", h.nodeTok, { conn_nonce: "nonce_sd_01" });
  await h.callApi("POST", `/api/v1/runs/${rApprove.id}/approval`, h.nodeTok, {
    lease_owner: "macmini:nonce_sd_01",
    summary: "Approve release"
  });
  await h.consumeAllQueue();
  const approveSentMsgId = h.db.sqlite
    .prepare("SELECT external_message_id FROM notification_deliveries WHERE source_id = ?1")
    .get(rApprove.id).external_message_id;
  assert.ok(approveSentMsgId.length >= 17, "initial Discord Bot card must record external_message_id");

  // Verify privacy invariant: external_message_id NEVER appears in REST or WS frames!
  const runDeliveriesRes = await h.callApi("GET", `/api/v1/runs/${rApprove.id}/deliveries`, h.adminTok);
  assert.equal(runDeliveriesRes.text.includes("external_message_id"), false);
  assert.equal(runDeliveriesRes.text.includes(approveSentMsgId), false);
  const wsDump = JSON.stringify(h.wsFrames);
  assert.equal(wsDump.includes("external_message_id"), false);
  assert.equal(wsDump.includes(approveSentMsgId), false);

  // Resolve via Web/CLI API -> MUST NOT call Discord PATCH synchronously; MUST enqueue discord_card_sync!
  const patchesBeforeResolve = h.mock.patches().length;
  const resolveRes = await h.callApi("POST", `/api/v1/runs/${rApprove.id}/resolve`, h.adminTok, {
    summary: "Approved via Web"
  });
  assert.equal(resolveRes.status, 200);
  assert.equal(h.mock.patches().length, patchesBeforeResolve, "API handler must NEVER await Discord REST synchronously");
  assert.ok(
    h.queueMessages.some(
      (q) => q.msg.kind === "discord_card_sync" && q.msg.source_kind === "run" && q.msg.source_id === rApprove.id
    )
  );
  await h.consumeAllQueue();
  const resolvePatch = h.mock
    .patches()
    .find((p) => p.path === `/channels/${DISCORD_CH_ID}/messages/${approveSentMsgId}`);
  assert.ok(resolvePatch, "original approval Discord card must be patched after resolve");
  assertSettledLinkOnlyComponents(resolvePatch.body);
  assert.ok(resolvePatch.body.embeds[0].title.includes("任务已完成"));

  // 2. cancelRun trigger
  const rCancel = (
    await h.callApi("POST", "/api/v1/runs", h.adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "Run to cancel"
    })
  ).json.run;
  await h.callApi("POST", "/api/v1/nodes/macmini/claim", h.nodeTok, { conn_nonce: "nonce_sd_02" });
  await h.callApi("POST", `/api/v1/runs/${rCancel.id}/approval`, h.nodeTok, {
    lease_owner: "macmini:nonce_sd_02",
    summary: "Pending before cancel"
  });
  await h.consumeAllQueue();
  const cancelSentMsgId = h.db.sqlite
    .prepare("SELECT external_message_id FROM notification_deliveries WHERE source_id = ?1")
    .get(rCancel.id).external_message_id;

  await h.callApi("POST", `/api/v1/runs/${rCancel.id}/cancel`, h.adminTok, {});
  assert.ok(
    h.queueMessages.some(
      (q) => q.msg.kind === "discord_card_sync" && q.msg.source_kind === "run" && q.msg.source_id === rCancel.id
    )
  );
  await h.consumeAllQueue();
  const cancelPatch = h.mock
    .patches()
    .find((p) => p.path === `/channels/${DISCORD_CH_ID}/messages/${cancelSentMsgId}`);
  assert.ok(cancelPatch, "original approval Discord card must be patched after cancel");
  assertSettledLinkOnlyComponents(cancelPatch.body);
  assert.ok(cancelPatch.body.embeds[0].title.includes("任务已取消"));

  // 3. completeRun trigger (leaving needs_approval directly to done/failed)
  const rComplete = (
    await h.callApi("POST", "/api/v1/runs", h.adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "Run completed from approval"
    })
  ).json.run;
  await h.callApi("POST", "/api/v1/nodes/macmini/claim", h.nodeTok, { conn_nonce: "nonce_sd_03" });
  await h.callApi("POST", `/api/v1/runs/${rComplete.id}/approval`, h.nodeTok, {
    lease_owner: "macmini:nonce_sd_03",
    summary: "Waiting before complete"
  });
  await h.consumeAllQueue();
  const completeSentMsgId = h.db.sqlite
    .prepare("SELECT external_message_id FROM notification_deliveries WHERE source_id = ?1")
    .get(rComplete.id).external_message_id;

  await h.callApi("POST", `/api/v1/runs/${rComplete.id}/complete`, h.nodeTok, {
    lease_owner: "macmini:nonce_sd_03",
    status: "failed",
    summary: "Timed out after approval"
  });
  assert.ok(
    h.queueMessages.some(
      (q) => q.msg.kind === "discord_card_sync" && q.msg.source_kind === "run" && q.msg.source_id === rComplete.id
    )
  );
  await h.consumeAllQueue();
  const completePatch = h.mock
    .patches()
    .find((p) => p.path === `/channels/${DISCORD_CH_ID}/messages/${completeSentMsgId}`);
  assert.ok(completePatch, "original approval Discord card must be patched after complete");
  assertSettledLinkOnlyComponents(completePatch.body);
  assert.ok(completePatch.body.embeds[0].title.includes("任务执行失败"));

  // 4. ackNativeEvent trigger (both single & session scope) + privacy invariant on GET /native-events/:id
  const ev1 = (
    await h.callApi("POST", "/api/v1/nodes/macmini/native-events", h.nodeTok, {
      event_id: "claude:sess_sd:ask_1",
      agent: "claude",
      event_kind: "interaction_needed",
      native_session_id: "sess_sd",
      workdir: "/workspace/demo",
      title: "Need input 1",
      summary: "Confirm action 1",
      source: "claude-hook"
    })
  ).json.event;
  const ev2 = (
    await h.callApi("POST", "/api/v1/nodes/macmini/native-events", h.nodeTok, {
      event_id: "claude:sess_sd:ask_2",
      agent: "claude",
      event_kind: "interaction_needed",
      native_session_id: "sess_sd",
      workdir: "/workspace/demo",
      title: "Need input 2",
      summary: "Confirm action 2",
      source: "claude-hook"
    })
  ).json.event;
  await h.consumeAllQueue();
  const ev1MsgId = h.db.sqlite
    .prepare("SELECT external_message_id FROM notification_deliveries WHERE source_id = ?1")
    .get(ev1.id).external_message_id;
  const ev2MsgId = h.db.sqlite
    .prepare("SELECT external_message_id FROM notification_deliveries WHERE source_id = ?1")
    .get(ev2.id).external_message_id;

  const evDetailRes = await h.callApi("GET", `/api/v1/native-events/${ev1.id}`, h.adminTok);
  assert.equal(evDetailRes.text.includes("external_message_id"), false);
  assert.equal(evDetailRes.text.includes(ev1MsgId), false);

  await h.callApi("POST", `/api/v1/native-events/${ev2.id}/ack`, h.adminTok, { scope: "session" });
  const ackSyncIds = h.queueMessages
    .filter((q) => q.msg.kind === "discord_card_sync" && q.msg.source_kind === "native_event")
    .map((q) => q.msg.source_id)
    .sort();
  assert.deepEqual(ackSyncIds, [ev1.id, ev2.id].sort());
  await h.consumeAllQueue();
  const ackPatchedPaths = h.mock.patches().slice(-2).map((p) => p.path).sort();
  assert.deepEqual(
    ackPatchedPaths,
    [`/channels/${DISCORD_CH_ID}/messages/${ev1MsgId}`, `/channels/${DISCORD_CH_ID}/messages/${ev2MsgId}`].sort()
  );
  assertSettledLinkOnlyComponents(h.mock.patches().at(-1).body);

  // 5. answerBoardQuestion trigger
  const topic = (
    await h.callApi("POST", "/api/v1/board/topics", h.adminTok, {
      channel: "proj/demo",
      title: "Slice D Board"
    })
  ).json.topic;
  const qAns = (
    await h.callApi("POST", `/api/v1/board/topics/${topic.id}/messages`, h.adminTok, {
      kind: "question",
      text_md: "Ship Wave 2 now?",
      question_options: ["Yes", "No"],
      source_node: "macmini"
    })
  ).json.message;
  await h.consumeAllQueue();
  const qAnsMsgId = h.db.sqlite
    .prepare("SELECT external_message_id FROM notification_deliveries WHERE source_id = ?1")
    .get(qAns.id).external_message_id;

  const ansRes = await h.callApi("POST", `/api/v1/board/messages/${qAns.id}/answer`, h.adminTok, {
    answer_text: "Yes, ship it"
  });
  assert.equal(ansRes.status, 200, ansRes.text);
  assert.ok(
    h.queueMessages.some(
      (q) => q.msg.kind === "discord_card_sync" && q.msg.source_kind === "board_message" && q.msg.source_id === qAns.id
    )
  );
  await h.consumeAllQueue();
  const ansPatch = h.mock.patches().at(-1);
  assert.equal(ansPatch.path, `/channels/${DISCORD_CH_ID}/messages/${qAnsMsgId}`);
  assertSettledLinkOnlyComponents(ansPatch.body);
  assert.ok(ansPatch.body.embeds[0].title.includes("已回答"));
  assert.ok(ansPatch.body.embeds[0].description.includes("Yes, ship it"));

  // 6. expireOpenBoardQuestions (Cron) trigger
  const qExp = (
    await h.callApi("POST", `/api/v1/board/topics/${topic.id}/messages`, h.adminTok, {
      kind: "question",
      text_md: "Expiring question?",
      question_options: ["A", "B"],
      source_node: "macmini"
    })
  ).json.message;
  await h.consumeAllQueue();
  const qExpMsgId = h.db.sqlite
    .prepare("SELECT external_message_id FROM notification_deliveries WHERE source_id = ?1")
    .get(qExp.id).external_message_id;

  h.db.sqlite
    .prepare("UPDATE board_messages SET question_expires_at = ?1 WHERE id = ?2")
    .run(new Date(Date.now() - 60_000).toISOString(), qExp.id);
  const patchesBeforeCron = h.mock.patches().length;
  await worker.scheduled({}, h.env, h.execCtx);
  await h.flush();
  assert.equal(h.mock.patches().length, patchesBeforeCron, "Cron must NEVER call Discord REST synchronously");
  assert.ok(
    h.queueMessages.some(
      (q) => q.msg.kind === "discord_card_sync" && q.msg.source_kind === "board_message" && q.msg.source_id === qExp.id
    )
  );
  await h.consumeAllQueue();
  const expPatch = h.mock.patches().at(-1);
  assert.equal(expPatch.path, `/channels/${DISCORD_CH_ID}/messages/${qExpMsgId}`);
  assertSettledLinkOnlyComponents(expPatch.body);
  assert.ok(expPatch.body.embeds[0].title.includes("已过期"));
});

test("M1 consumer handles negative status matrix (403/404 converge, 429 retry_after clamped <=43200s, 5xx/network 5 attempts, 400 ack) and re-verifies Bot/Key/Channel security", async (t) => {
  const h = await createSliceDHarness(t);

  // Create a run and send an initial Bot card so external_message_id is recorded
  const run = (
    await h.callApi("POST", "/api/v1/runs", h.adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "Matrix test run"
    })
  ).json.run;
  await h.callApi("POST", "/api/v1/nodes/macmini/claim", h.nodeTok, { conn_nonce: "nonce_mat_01" });
  await h.callApi("POST", `/api/v1/runs/${run.id}/approval`, h.nodeTok, {
    lease_owner: "macmini:nonce_mat_01",
    summary: "Check matrix"
  });
  await h.consumeAllQueue();
  await h.callApi("POST", `/api/v1/runs/${run.id}/resolve`, h.adminTok, { summary: "Resolved" });
  const syncMsg = h.queueMessages.find((q) => q.msg.kind === "discord_card_sync").msg;
  h.queueMessages.length = 0;

  const dispatchOnce = async (attempts = 1) => {
    h.queueMessages.push({ msg: syncMsg });
    return h.consumeAllQueue({ attempts });
  };

  // 403 -> converged, ack without retry
  h.mock.patchResponses.push({ status: 403, body: { message: "Missing Access" } });
  let res = await dispatchOnce(1);
  assert.equal(res.acked.length, 1);
  assert.equal(res.retried.length, 0);

  // 404 -> converged, ack without retry
  h.mock.patchResponses.push({ status: 404, body: { message: "Unknown Message" } });
  res = await dispatchOnce(1);
  assert.equal(res.acked.length, 1);
  assert.equal(res.retried.length, 0);

  // 429 with retry_after=99999 -> retry clamped to 43200s!
  h.mock.patchResponses.push({ status: 429, body: { retry_after: 99999 } });
  res = await dispatchOnce(1);
  assert.equal(res.acked.length, 0);
  assert.equal(res.retried.length, 1);
  assert.equal(res.retried[0].delaySeconds, 43200);

  // 429 with retry_after=7.2 -> retry with delaySeconds=8
  h.mock.patchResponses.push({ status: 429, body: { retry_after: 7.2 } });
  res = await dispatchOnce(1);
  assert.equal(res.retried.length, 1);
  assert.equal(res.retried[0].delaySeconds, 8);

  // 500 at attempts 1..4 -> retry with exponential backoff; attempt 5 -> ack (exhausted)
  h.mock.patchResponses.push({ status: 500, body: { message: "Internal" } });
  res = await dispatchOnce(2);
  assert.equal(res.retried.length, 1);
  assert.equal(res.retried[0].delaySeconds, 4);

  h.mock.patchResponses.push({ status: 503, body: { message: "Unavailable" } });
  res = await dispatchOnce(5);
  assert.equal(res.acked.length, 1, "attempt 5 must ack cleanly after exhaustion");
  assert.equal(res.retried.length, 0);

  // Network drop at attempt 1 -> retry
  h.mock.patchResponses.push("DROP_SOCKET");
  res = await dispatchOnce(1);
  assert.equal(res.retried.length, 1);
  assert.equal(res.retried[0].delaySeconds, 2);

  // Deterministic 400 -> log & ack without retry
  h.mock.patchResponses.push({ status: 400, body: { message: "Invalid Form Body" } });
  res = await dispatchOnce(1);
  assert.equal(res.acked.length, 1);
  assert.equal(res.retried.length, 0);

  // Security re-verification: disabled Bot -> ZERO Discord PATCH calls!
  const patchesBeforeSec = h.mock.patches().length;
  h.db.sqlite.prepare("UPDATE discord_apps SET enabled = 0 WHERE application_id = ?1").run(APP_ID);
  res = await dispatchOnce(1);
  assert.equal(res.acked.length, 1);
  assert.equal(h.mock.patches().length, patchesBeforeSec, "disabled Bot must issue ZERO PATCH calls");

  // Re-enable Bot, revoke bound Key -> ZERO Discord PATCH calls!
  h.db.sqlite.prepare("UPDATE discord_apps SET enabled = 1 WHERE application_id = ?1").run(APP_ID);
  h.db.sqlite
    .prepare("UPDATE api_keys SET revoked_at = '2026-12-01T00:00:00.000Z' WHERE id = 'key_admSD0001'")
    .run();
  res = await dispatchOnce(1);
  assert.equal(res.acked.length, 1);
  assert.equal(h.mock.patches().length, patchesBeforeSec, "revoked bound Key must issue ZERO PATCH calls");

  // Restore Key, disable channel -> ZERO Discord PATCH calls!
  h.db.sqlite.prepare("UPDATE api_keys SET revoked_at = NULL WHERE id = 'key_admSD0001'").run();
  h.db.sqlite.prepare("UPDATE notification_channels SET enabled = 0 WHERE id = ?1").run(h.channelId);
  res = await dispatchOnce(1);
  assert.equal(res.acked.length, 1);
  assert.equal(h.mock.patches().length, patchesBeforeSec, "disabled channel must issue ZERO PATCH calls");
});
