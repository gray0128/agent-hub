import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import "./helpers/ts-loader.mjs";
import { createSqliteD1 } from "./helpers/sqlite-d1.mjs";

const worker = (await import("../src/index.ts")).default;
const { sendDiscordBotCard } = await import("../src/domains/discord/delivery.ts");
const { sendBarkNotification, sendDiscordNotification } = await import(
  "../src/domains/notifications/repo.ts"
);
const { sha256Hex } = await import("../src/ulid.ts");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cassettePath = path.resolve(
  __dirname,
  "../../../evals/fixtures/cassettes/external-webhooks-boundary.json"
);
const cassette = JSON.parse(fs.readFileSync(cassettePath, "utf8"));

const SAMPLE_EVENT = {
  sourceKind: "run",
  sourceId: "run_01JCASSETTE000000000000001",
  triggerEvent: "needs_approval",
  nodeId: "macmini",
  projectKey: "demo",
  agent: "agy",
  title: "等待人工审批 · macmini:demo",
  body: "Paused pending review",
  targetPath: "/?run=run_01JCASSETTE000000000000001",
  urgent: true,
  card: {
    kind: "run",
    runId: "run_01JCASSETTE000000000000001",
    status: "needs_approval",
    remoteControlUrl: "https://ahub.bobocai.win/rc/demo"
  }
};

test("Cassette Replay: Bark v2 logical 400 on HTTP 200 is rejected while HTTP 502 HTML is retryable", async (t) => {
  let mode = "logical_400";
  const server = http.createServer((_req, res) => {
    const fixture =
      mode === "logical_400"
        ? cassette.bark_v2_logical_400_on_http_200
        : cassette.bark_v2_gateway_502_html;
    res.writeHead(fixture.status, fixture.headers);
    res.end(typeof fixture.body === "string" ? fixture.body : JSON.stringify(fixture.body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const secret = {
    server_url: `http://127.0.0.1:${port}`,
    device_key: "placeholder_bark_key",
    group: "agent-hub"
  };

  const res400 = await sendBarkNotification(secret, SAMPLE_EVENT, "https://ahub.bobocai.win");
  assert.equal(res400.ok, false, "HTTP 200 with Bark JSON code=400 must NOT be treated as sent");
  assert.equal(res400.outcome, "rejected");
  assert.equal(res400.httpStatus, 200);
  assert.equal(res400.errorCode, "BARK_DELIVERY_FAILED");
  assert.match(res400.errorMessage, /device key is empty/);

  mode = "gateway_502";
  const res502 = await sendBarkNotification(secret, SAMPLE_EVENT, "https://ahub.bobocai.win");
  assert.equal(res502.ok, false);
  assert.equal(res502.outcome, "retry");
  assert.equal(res502.httpStatus, 502);
  assert.equal(res502.errorCode, "BARK_DELIVERY_FAILED");
  assert.match(res502.errorMessage, /502 Bad Gateway/);
});

test("Cassette Replay: Discord v10 HTTP 429 parses retry_after float and Discord Webhook 204 succeeds", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith("/webhooks/")) {
      const fx = cassette.discord_webhook_204;
      res.writeHead(fx.status, fx.headers);
      res.end(fx.body);
      return;
    }
    const fx = cassette.discord_rate_limit_429;
    res.writeHead(fx.status, fx.headers);
    res.end(JSON.stringify(fx.body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const env = {
    DB: createSqliteD1(),
    HUB_PUBLIC_URL: "https://ahub.bobocai.win",
    DISCORD_API_BASE: baseUrl
  };

  const bot429 = await sendDiscordBotCard(
    env,
    { botToken: "placeholder-bot-token", keyScope: "admin" },
    "300000000000000001",
    SAMPLE_EVENT
  );
  assert.equal(bot429.ok, false);
  assert.equal(bot429.outcome, "retry");
  assert.equal(bot429.httpStatus, 429);
  assert.equal(bot429.errorCode, "DISCORD_DELIVERY_FAILED");
  assert.equal(bot429.retryAfterSec, 1.75);

  const wh204 = await sendDiscordNotification(
    { webhook_url: `${baseUrl}/webhooks/123/placeholder`, username: "agent-hub" },
    SAMPLE_EVENT,
    "https://ahub.bobocai.win"
  );
  assert.equal(wh204.ok, true);
  assert.equal(wh204.outcome, "sent");
  assert.equal(wh204.httpStatus, 204);
});

test("Cassette Replay: Discord MESSAGE_COMPONENT interaction verifies Ed25519 signature and handles stale card cleanly", async () => {
  const db = createSqliteD1();
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const pubHex = Buffer.from(spki.subarray(spki.length - 32)).toString("hex");
  const now = "2026-12-02T00:00:00.000Z";
  const keyHash = await sha256Hex("ahub_adm_cassette_test");

  await db
    .prepare(
      `INSERT INTO api_keys (id, name, key_sha256, key_prefix, scope, created_at)
       VALUES ('key_adm_cassette', 'cassette-admin', ?1, 'ahub_adm_', 'admin', ?2)`
    )
    .bind(keyHash, now)
    .run();

  const appId = cassette.discord_component_interaction.application_id;
  await db
    .prepare(
      `INSERT INTO discord_apps (
         application_id, name, public_key, bot_token_ciphertext,
         key_id, allowed_user_ids_json, enabled, created_at, updated_at
       ) VALUES (?1, 'cassette-bot', ?2, 'unused', 'key_adm_cassette', ?3, 1, ?4, ?4)`
    )
    .bind(
      appId,
      pubHex,
      JSON.stringify([cassette.discord_component_interaction.member.user.id]),
      now
    )
    .run();

  const bodyStr = JSON.stringify(cassette.discord_component_interaction);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const sigHex = crypto
    .sign(null, Buffer.from(timestamp + bodyStr, "utf8"), privateKey)
    .toString("hex");

  const env = {
    DB: db,
    HUB_PUBLIC_URL: "https://ahub.bobocai.win",
    WEBHOOK_ENCRYPTION_KEY: "cassette-test-key",
    NOTIFY_QUEUE: { async send() {} },
    NODE_HUB: {
      idFromName: (n) => n,
      get: () => ({ fetch: async () => new Response(JSON.stringify({ ok: true })) })
    }
  };

  const resp = await worker.fetch(
    new Request(`https://ahub.bobocai.win/api/v1/discord/interactions/${appId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature-Ed25519": sigHex,
        "X-Signature-Timestamp": timestamp
      },
      body: bodyStr
    }),
    env,
    { waitUntil() {} }
  );

  assert.equal(resp.status, 200);
  const payload = await resp.json();
  // Type 4 (CHANNEL_MESSAGE_WITH_SOURCE ephemeral notice) because message.id is not registered in discord_card_messages
  assert.equal(payload.type, 4);
  assert.equal(payload.data.flags, 64);
  assert.match(payload.data.content, /卡片已失效/);
});
