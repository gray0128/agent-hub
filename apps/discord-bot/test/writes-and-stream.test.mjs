import "./helpers/ts-loader.mjs";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";

const { parseConfig } = await import("../src/config.ts");
const { BotStateRepo } = await import("../src/db/repo.ts");
const { openBotStateDatabase } = await import("../src/db/schema.ts");
const { decodeCustomId, encodeCustomId } = await import("../src/discord/custom-id.ts");
const { createHubClient } = await import("../src/hub/client.ts");
const {
  buildHubStreamUrl,
  computeReconnectDelayMs,
  createHubStream
} = await import("../src/hub/stream.ts");
const {
  ApprovalDecision,
  computeApprovalId,
  createApprovalExtension,
  handleApprovalButtonInteraction
} = await import("../src/agent/approval-gate.ts");
const { createHubTools, RunSettled } = await import("../src/agent/tools-hub.ts");

const ALLOWED_USER_ID = "200000000000000001";
const OTHER_USER_ID = "200000000000000099";
const ALLOWED_GUILD_ID = "300000000000000001";
const ALLOWED_CHANNEL_ID = "400000000000000001";
const THREAD_CHANNEL_ID = "400000000000000002";

const noopLogger = {
  info() {},
  warn() {},
  error() {}
};

function makeConfig(dataDir, ahubUrl = "https://ahub.bobocai.win", overrides = {}) {
  return parseConfig({
    DISCORD_BOT_TOKEN: "test-discord-bot-token-placeholder",
    ALLOWED_USER_IDS: ALLOWED_USER_ID,
    ALLOWED_GUILD_IDS: ALLOWED_GUILD_ID,
    ALLOWED_CHANNEL_IDS: ALLOWED_CHANNEL_ID,
    AHUB_URL: ahubUrl,
    AHUB_TOKEN: "ahub_adm_testtoken_123456",
    MINIMAX_CN_API_KEY: "test-minimax-key",
    DEFAULT_MODEL: "faux/faux-model",
    MEMCTL_ENABLED: "false",
    DATA_DIR: dataDir,
    APPROVAL_TTL_SEC: "120",
    ...overrides
  });
}

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    const header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = payload.length;
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function fauxToolTurn(calls) {
  return fauxAssistantMessage(calls, { stopReason: "toolUse" });
}

function makeFakeWebSocketFactory() {
  const created = [];

  const factory = (url, protocols) => {
    const listeners = new Map([
      ["open", new Set()],
      ["message", new Set()],
      ["error", new Set()],
      ["close", new Set()]
    ]);
    const sock = {
      url,
      protocols,
      readyState: 0,
      closedWith: null,
      addEventListener(type, fn) {
        listeners.get(type)?.add(fn);
      },
      close(code, reason) {
        sock.readyState = 3;
        sock.closedWith = { code, reason };
      },
      emitOpen() {
        sock.readyState = 1;
        for (const fn of listeners.get("open") ?? []) fn();
      },
      emitMessage(frame) {
        const data = typeof frame === "string" ? frame : JSON.stringify(frame);
        for (const fn of listeners.get("message") ?? []) fn({ data });
      },
      emitError(errEvent) {
        for (const fn of listeners.get("error") ?? []) fn(errEvent);
      },
      emitClose(code, reason = "") {
        sock.readyState = 3;
        for (const fn of listeners.get("close") ?? []) fn({ code, reason });
      }
    };
    created.push(sock);
    return sock;
  };

  return { factory, created };
}

function createFakeButtonInteraction({ customId, userId = ALLOWED_USER_ID, channelId = THREAD_CHANNEL_ID }) {
  const replies = [];
  const updates = [];
  return {
    customId,
    channelId,
    user: { id: userId },
    async reply(payload) {
      replies.push(payload);
    },
    async update(payload) {
      updates.push(payload);
    },
    replies,
    updates
  };
}

function createMockRun(overrides = {}) {
  return {
    id: "run_01JTEST000000000000000001",
    thread_id: "thr_01JTEST000000000000000001",
    root_run_id: "run_01JTEST000000000000000001",
    parent_run_id: null,
    depth: 0,
    max_depth: 1,
    node_id: "macmini",
    workdir: "demo",
    agent: "codex",
    model: "",
    effort: "",
    sandbox: true,
    timeout_sec: 900,
    status: "queued",
    actor_profile: "discord@200000000000000001",
    labels: {
      "discord.source": "assistant",
      "discord.thread_id": THREAD_CHANNEL_ID
    },
    priority_order: 0,
    resolved_model: "gpt-5",
    resolved_effort: "medium",
    native_session_id: null,
    remote_control_url: "https://forbidden-legacy-rc.example.com/secret-token",
    summary: "",
    output_bytes: 0,
    error_code: "",
    error_message: "",
    notify_status: "none",
    lease_expires_at: null,
    started_at: null,
    finished_at: null,
    duration_ms: 0,
    created_at: "2026-12-08T00:00:00.000Z",
    updated_at: "2026-12-08T00:00:00.000Z",
    ...overrides
  };
}

function setupFauxHarnessDeps(extraTools = [], extraExtensions = [], options = {}) {
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "faux-model", name: "Faux Model", reasoning: true, contextWindow: 128_000, maxTokens: 8192 }]
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const baseExt = defineExtension({
    name: "test-tools",
    tools: [...extraTools]
  });
  registry.install(baseExt);
  for (const ext of extraExtensions) {
    registry.install(ext);
  }
  return { faux, models, registry, options };
}

async function waitForCondition(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

function loadRunCreateValidator() {
  const schemaPath = path.resolve(import.meta.dirname, "../../../docs/schemas/run-create.schema.json");
  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv.compile(schema);
}

describe("Wave 2 (Slice 2): approval gate, write tools, and HubStreamPort", () => {
  const tempDirs = [];

  function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ahub-discord-w2-"));
    tempDirs.push(dir);
    return dir;
  }

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("B-03 / tool catalog: admin registers 10 tools while client omits native-event tools", () => {
    const dir = makeTempDir();
    const config = makeConfig(dir);
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const hubClient = createHubClient(config, noopLogger);
    const dummyStream = {
      async start() {},
      async stop() {},
      watchRun() {},
      unwatchRun() {},
      status() {
        return {
          mode: "global",
          connected: false,
          watchedRuns: 0,
          reconnectCount: 0,
          lastConnectedAt: null,
          lastError: null
        };
      }
    };

    const adminTools = createHubTools({
      hubClient,
      authMode: { scope: "admin", principalKind: "api_key", allowUnsandboxed: true, maxDepthLimit: 1 },
      ahubUrl: config.ahubUrl,
      repo,
      hubStream: dummyStream
    });
    assert.deepEqual(
      adminTools.map((t) => t.name),
      [
        "list_nodes",
        "list_runs",
        "get_run_detail",
        "get_run_events",
        "list_threads",
        "list_native_activity",
        "dispatch_run",
        "cancel_run",
        "fork_thread",
        "ack_native_event"
      ]
    );

    const clientTools = createHubTools({
      hubClient,
      authMode: {
        scope: "client",
        principalKind: "api_key",
        boundNodeId: "macmini",
        allowedNodes: ["macmini"],
        allowUnsandboxed: false,
        maxDepthLimit: 1
      },
      ahubUrl: config.ahubUrl,
      repo,
      hubStream: dummyStream
    });
    assert.deepEqual(
      clientTools.map((t) => t.name),
      [
        "list_nodes",
        "list_runs",
        "get_run_detail",
        "get_run_events",
        "list_threads",
        "dispatch_run",
        "cancel_run",
        "fork_thread"
      ]
    );

    db.close();
  });

  it("HubStreamPort: real Node 22 WebSocket handshake uses Sec-WebSocket-Protocol bearer and receives frames", async () => {
    const dir = makeTempDir();
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);

    const seenProtocols = [];
    const seenPaths = [];
    const sockets = new Set();

    const server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    server.on("upgrade", (req, socket) => {
      seenPaths.push(req.url);
      const proto = req.headers["sec-websocket-protocol"] ?? "";
      seenProtocols.push(proto);
      const key = req.headers["sec-websocket-key"];
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "Sec-WebSocket-Protocol: bearer",
          "",
          ""
        ].join("\r\n")
      );
      sockets.add(socket);
      // Send a minimal unmasked RFC 6455 text frame with snapshot
      socket.write(
        encodeWsTextFrame(
          JSON.stringify({
            type: "snapshot",
            nodes: [],
            runs: [createMockRun({ id: "run_01JREALWS0000000000000001", status: "done" })],
            ts: "2026-12-08T00:00:00.000Z"
          })
        )
      );
    });

    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const config = makeConfig(dir, `http://127.0.0.1:${port}`);
    const hubClient = createHubClient(config, noopLogger);

    repo.insertRunWatch({
      ahubRunId: "run_01JREALWS0000000000000001",
      piTaskId: "42",
      piConversationId: "1",
      discordChannelId: THREAD_CHANNEL_ID,
      signalKey: "settled-0"
    });

    const delivered = [];
    const stream = createHubStream({
      config,
      authMode: { scope: "admin", principalKind: "api_key", allowUnsandboxed: true, maxDepthLimit: 1 },
      hubClient,
      repo,
      signalRunSettled: async (taskId, signalKey, payload) => {
        delivered.push({ taskId, signalKey, payload });
        return "delivered";
      },
      logger: noopLogger
    });

    await stream.start();
    await waitForCondition(() => delivered.length === 1);

    assert.deepEqual(seenPaths, ["/ws/stream"]);
    assert.deepEqual(seenProtocols, ["bearer, ahub_adm_testtoken_123456"]);
    assert.deepEqual(delivered[0], {
      taskId: "42",
      signalKey: "settled-0",
      payload: {
        runId: "run_01JREALWS0000000000000001",
        status: "done",
        source: "reconcile"
      }
    });
    assert.equal(stream.status().connected, true);
    assert.equal(stream.status().mode, "global");

    await stream.stop();
    for (const s of sockets) s.destroy();
    await new Promise((r) => server.close(r));
    db.close();
  });

  it("HubStreamPort: client scope never connects globally, uses per-run ?run_id=, reconciles missing runs, and stops on 4001/401/403", async () => {
    const dir = makeTempDir();
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const config = makeConfig(dir, "https://ahub.bobocai.win");

    const getRunCalls = [];
    const mockHubClient = {
      async getRun(runId) {
        getRunCalls.push(runId);
        return createMockRun({ id: runId, status: "failed" });
      }
    };

    const { factory, created } = makeFakeWebSocketFactory();
    const delivered = [];
    const clientAuth = {
      scope: "client",
      principalKind: "api_key",
      boundNodeId: "macmini",
      allowedNodes: ["macmini"],
      allowUnsandboxed: false,
      maxDepthLimit: 1
    };

    const stream = createHubStream({
      config,
      authMode: clientAuth,
      hubClient: mockHubClient,
      repo,
      signalRunSettled: async (taskId, signalKey, payload) => {
        delivered.push({ taskId, signalKey, payload });
        return "delivered";
      },
      logger: noopLogger,
      wsFactory: factory,
      minReconnectDelayMs: 10,
      maxReconnectDelayMs: 40,
      random: () => 0
    });

    await stream.start();
    // Client mode must NOT connect globally on start when there are no active watches
    assert.equal(created.length, 0);
    assert.equal(stream.status().mode, "per_run");

    // Watch run A
    repo.insertRunWatch({
      ahubRunId: "run_01JCLIENT0000000000000001",
      piTaskId: "101",
      piConversationId: "2",
      discordChannelId: THREAD_CHANNEL_ID,
      signalKey: "settled-0"
    });
    stream.watchRun("run_01JCLIENT0000000000000001");
    assert.equal(created.length, 1);
    assert.equal(
      created[0].url,
      "wss://ahub.bobocai.win/ws/stream?run_id=run_01JCLIENT0000000000000001"
    );
    assert.deepEqual(created[0].protocols, ["bearer", "ahub_adm_testtoken_123456"]);

    created[0].emitOpen();
    assert.equal(stream.status().connected, true);

    // Snapshot missing run A (simulating window eviction) -> REST getRun reconcile
    created[0].emitMessage({
      type: "snapshot",
      nodes: [],
      runs: [],
      ts: "2026-12-08T00:00:00.000Z"
    });
    await waitForCondition(() => delivered.length === 1);
    assert.deepEqual(getRunCalls, ["run_01JCLIENT0000000000000001"]);
    assert.deepEqual(delivered[0].payload, {
      runId: "run_01JCLIENT0000000000000001",
      status: "failed",
      source: "reconcile"
    });
    // Per-run WS closes once settled
    assert.equal(created[0].readyState, 3);

    // Verify reconnect backoff math (1s -> 2s -> 4s -> 30s)
    assert.equal(buildHubStreamUrl("https://ahub.bobocai.win/", "run_1"), "wss://ahub.bobocai.win/ws/stream?run_id=run_1");
    assert.equal(computeReconnectDelayMs(0, { minDelayMs: 1000, maxDelayMs: 30_000, random: () => 1 }), 1000);
    assert.equal(computeReconnectDelayMs(1, { minDelayMs: 1000, maxDelayMs: 30_000, random: () => 1 }), 2000);
    assert.equal(computeReconnectDelayMs(2, { minDelayMs: 1000, maxDelayMs: 30_000, random: () => 1 }), 4000);
    assert.equal(computeReconnectDelayMs(10, { minDelayMs: 1000, maxDelayMs: 30_000, random: () => 1 }), 30_000);

    // Verify 4001 stops reconnecting
    repo.insertRunWatch({
      ahubRunId: "run_01JCLIENT0000000000000002",
      piTaskId: "102",
      piConversationId: "2",
      discordChannelId: THREAD_CHANNEL_ID,
      signalKey: "settled-0"
    });
    stream.watchRun("run_01JCLIENT0000000000000002");
    assert.equal(created.length, 2);
    created[1].emitOpen();
    created[1].emitClose(4001, "API key revoked");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(created.length, 2, "must not reconnect after close 4001");

    await stream.stop();

    // Verify HTTP 401/403 stops reconnecting in admin mode too
    const { factory: f2, created: c2 } = makeFakeWebSocketFactory();
    const s2 = createHubStream({
      config,
      authMode: { scope: "admin", principalKind: "api_key", allowUnsandboxed: true, maxDepthLimit: 1 },
      hubClient: mockHubClient,
      repo,
      signalRunSettled: async () => "delivered",
      logger: noopLogger,
      wsFactory: f2,
      minReconnectDelayMs: 10,
      maxReconnectDelayMs: 40,
      random: () => 0
    });
    await s2.start();
    assert.equal(c2.length, 1);
    c2[0].emitError({ message: "Unexpected server response: 403", status: 403 });
    c2[0].emitClose(1006, "");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(c2.length, 1, "must not reconnect after HTTP 403");
    await s2.stop();

    db.close();
  });

  it("B-04: beforeTool gates writes, rejects non-requester, handles 3x concurrent clicks via CAS, and honors Q3=A", async () => {
    const dir = makeTempDir();
    const config = makeConfig(dir);
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const storage = await openNodeSqliteStorage(path.join(dir, "pi-durable.sqlite"));

    const httpWrites = [];
    const mockHubClient = {
      async getRun(runId) {
        if (runId === "run_01JTERMINAL00000000000001") {
          return createMockRun({ id: runId, status: "done", summary: "already finished" });
        }
        return createMockRun({ id: runId, status: "running" });
      },
      async createRun(payload) {
        httpWrites.push({ op: "createRun", payload });
        return createMockRun({ id: "run_01JB04EXEC000000000000001", status: "done", summary: "ok" });
      },
      async cancelRun(runId, payload) {
        httpWrites.push({ op: "cancelRun", runId, payload });
        return { cancelled_runs: [createMockRun({ id: runId, status: "cancelled" })] };
      },
      async forkThread(threadId, payload) {
        httpWrites.push({ op: "forkThread", threadId, payload });
        return {
          thread: {
            id: "thr_01JFORKED0000000000000001",
            title: "forked",
            node_id: payload.node_id,
            workdir: payload.workdir,
            agent: payload.agent ?? "codex",
            native_session_id: null,
            status: "active",
            pinned: false,
            sort_order: 0,
            last_run_id: "run_01JSEED000000000000000001",
            created_at: "2026-12-08T00:00:00.000Z",
            updated_at: "2026-12-08T00:00:00.000Z"
          },
          run: createMockRun({ id: "run_01JSEED000000000000000001", status: "queued" })
        };
      },
      async ackNativeEvent(eventId, payload) {
        httpWrites.push({ op: "ackNativeEvent", eventId, payload });
        return {
          event: {
            id: "evt_01JTEST000000000000000001",
            node_id: "macmini",
            event_id: eventId,
            agent: "agy",
            event_kind: "interaction_needed",
            native_session_id: "sess_1",
            workdir: "/tmp/demo",
            title: "Need input",
            summary: "ok",
            source: "hook",
            notify_key_id: null,
            notify_status: "none",
            notify_error: "",
            ack_at: "2026-12-08T00:00:00.000Z",
            attention_state: "acked",
            created_at: "2026-12-08T00:00:00.000Z",
            updated_at: "2026-12-08T00:00:00.000Z"
          },
          acked_count: payload?.scope === "session" ? 3 : 1,
          open_interaction_count: 0
        };
      }
    };

    const uiRequests = [];
    const uiResolutions = [];
    const ui = {
      async requestApproval(input) {
        uiRequests.push(input);
        return { discordMessageId: `msg_${uiRequests.length}` };
      },
      async markApprovalResolved(input) {
        uiResolutions.push(input);
      }
    };

    const dummyStream = {
      async start() {},
      async stop() {},
      watchRun() {},
      unwatchRun() {},
      status() {
        return {
          mode: "global",
          connected: true,
          watchedRuns: 0,
          reconnectCount: 0,
          lastConnectedAt: null,
          lastError: null
        };
      }
    };

    const authMode = {
      scope: "admin",
      principalKind: "api_key",
      allowUnsandboxed: true,
      maxDepthLimit: 1
    };

    const hubTools = createHubTools({
      hubClient: mockHubClient,
      authMode,
      ahubUrl: config.ahubUrl,
      repo,
      hubStream: dummyStream
    });

    // Extra synthetic tools to test memory_write & schedule_routine gating too
    const memoryWriteExecuted = [];
    const memoryWriteTool = defineTool({
      name: "memory_write",
      description: "mock memory write",
      parameters: obj({ path: str(), content: str() }),
      async execute(args) {
        memoryWriteExecuted.push(args);
        return { output: [{ type: "text", text: "memory written" }] };
      }
    });

    const approvalExt = createApprovalExtension({
      config,
      repo,
      hubClient: mockHubClient,
      ui,
      logger: noopLogger
    });

    const { faux, models, registry } = setupFauxHarnessDeps(
      [...hubTools, memoryWriteTool],
      [approvalExt]
    );

    const harness = await Harness.open(
      storage,
      {
        models: () => models,
        registry,
        onReport() {}
      },
      BACKGROUND_CONTEXT
    );

    const conv = await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-model" } } },
      BACKGROUND_CONTEXT
    );
    repo.upsertChatThread({
      discordChannelId: THREAD_CHANNEL_ID,
      guildId: ALLOWED_GUILD_ID,
      parentChannelId: ALLOWED_CHANNEL_ID,
      piConversationId: String(conv.id),
      ownerUserId: ALLOWED_USER_ID
    });

    // 1) dispatch_run with sandbox=false -> parks at beforeTool with zero HTTP writes + red warning + secret redaction
    faux.setResponses([
      fauxToolTurn([
        fauxToolCall("dispatch_run", {
          node_id: "macmini",
          workdir: "demo",
          agent: "codex",
          sandbox: false,
          prompt: "run with token ahub_adm_secretvalue123"
        })
      ]),
      fauxAssistantMessage("dispatched after approval")
    ]);

    const sub1 = await conv.submit(
      { type: "input", content: "dispatch unsandboxed" },
      BACKGROUND_CONTEXT
    );

    await waitForCondition(() => uiRequests.length === 1);
    assert.equal(httpWrites.length, 0, "beforeTool must block HTTP writes until confirmed");
    assert.equal(uiRequests[0].toolName, "dispatch_run");
    assert.ok(uiRequests[0].warnings.some((w) => w.includes("sandbox=false")));
    assert.ok(!JSON.stringify(uiRequests[0].summary).includes("ahub_adm_secretvalue123"));

    // Non-requester clicking approve must be rejected
    const approvalId1 = uiRequests[0].approvalId;
    const otherClick = createFakeButtonInteraction({
      customId: encodeCustomId({ action: "approve", approvalId: approvalId1 }),
      userId: OTHER_USER_ID
    });
    await handleApprovalButtonInteraction(
      { config, repo, harness, ui, logger: noopLogger },
      otherClick,
      decodeCustomId(otherClick.customId)
    );
    assert.equal(otherClick.replies.length, 1);
    assert.equal(httpWrites.length, 0);

    // 3 concurrent clicks by requester -> single CAS wins, single signal, single createRun
    const clicks = [1, 2, 3].map(() =>
      createFakeButtonInteraction({
        customId: encodeCustomId({ action: "approve", approvalId: approvalId1 }),
        userId: ALLOWED_USER_ID
      })
    );
    await Promise.all(
      clicks.map((btn) =>
        handleApprovalButtonInteraction(
          { config, repo, harness, ui, logger: noopLogger },
          btn,
          decodeCustomId(btn.customId)
        )
      )
    );

    const settled1 = await sub1.wait(BACKGROUND_CONTEXT);
    assert.equal(settled1.status, "done");
    assert.equal(httpWrites.length, 1);
    assert.equal(httpWrites[0].op, "createRun");
    assert.equal(uiResolutions.length, 1);
    assert.equal(uiResolutions[0].status, "approved");

    // 2) ack_native_event(scope="single") executes WITHOUT card; scope="session" REQUIRES card; deny blocks
    faux.setResponses([
      fauxToolTurn([
        fauxToolCall("ack_native_event", { event_id: "evt_single_0001", scope: "single" })
      ]),
      fauxAssistantMessage("acked single"),
      fauxToolTurn([
        fauxToolCall("ack_native_event", { event_id: "evt_sess_0001", scope: "session" })
      ]),
      fauxAssistantMessage("session ack blocked")
    ]);

    const sub2 = await conv.submit({ type: "input", content: "ack single" }, BACKGROUND_CONTEXT);
    const settled2 = await sub2.wait(BACKGROUND_CONTEXT);
    assert.equal(settled2.status, "done");
    assert.equal(uiRequests.length, 1, "scope=single must NOT open approval card");
    assert.equal(httpWrites.length, 2);
    assert.equal(httpWrites[1].op, "ackNativeEvent");

    const sub3 = await conv.submit({ type: "input", content: "ack session" }, BACKGROUND_CONTEXT);
    await waitForCondition(() => uiRequests.length === 2);
    assert.ok(uiRequests[1].warnings.some((w) => w.includes("scope=session")));
    assert.equal(httpWrites.length, 2, "scope=session must wait for approval");

    const denyBtn = createFakeButtonInteraction({
      customId: encodeCustomId({ action: "deny", approvalId: uiRequests[1].approvalId }),
      userId: ALLOWED_USER_ID
    });
    await handleApprovalButtonInteraction(
      { config, repo, harness, ui, logger: noopLogger },
      denyBtn,
      decodeCustomId(denyBtn.customId)
    );
    const settled3 = await sub3.wait(BACKGROUND_CONTEXT);
    assert.equal(settled3.status, "done");
    assert.equal(httpWrites.length, 2, "denied ack_native_event must not invoke HTTP write");
    assert.equal(uiResolutions[1].status, "denied");

    // 3) cancel_run on already-terminal run skips approval card and skips POST /cancel
    faux.setResponses([
      fauxToolTurn([
        fauxToolCall("cancel_run", { run_id: "run_01JTERMINAL00000000000001" })
      ]),
      fauxAssistantMessage("already done")
    ]);
    const sub4 = await conv.submit({ type: "input", content: "cancel terminal" }, BACKGROUND_CONTEXT);
    const settled4 = await sub4.wait(BACKGROUND_CONTEXT);
    assert.equal(settled4.status, "done");
    assert.equal(uiRequests.length, 2, "terminal cancel_run must NOT show confirmation card");
    assert.equal(httpWrites.length, 2, "terminal cancel_run must NOT call POST /cancel");

    // 4) memory_write gates and auto-expires cleanly when TTL lapses
    const shortConfig = makeConfig(dir, config.ahubUrl, { APPROVAL_TTL_SEC: "60" });
    // Test expiry using computeApprovalId + already-expired pending row on restart/wake
    faux.setResponses([
      fauxToolTurn([
        fauxToolCall("memory_write", { path: "notes/test.md", content: "hello" })
      ]),
      fauxAssistantMessage("memory write expired")
    ]);
    const sub5 = await conv.submit({ type: "input", content: "write memory" }, BACKGROUND_CONTEXT);
    await waitForCondition(() => uiRequests.length === 3);
    const expId = uiRequests[2].approvalId;
    // Simulate time passing past expires_at by backdating expires_at in SQLite and triggering button click
    db.prepare("UPDATE bot_approvals SET expires_at = ? WHERE approval_id = ?").run(
      "2020-01-01T00:00:00.000Z",
      expId
    );
    const lateApprove = createFakeButtonInteraction({
      customId: encodeCustomId({ action: "approve", approvalId: expId }),
      userId: ALLOWED_USER_ID
    });
    await handleApprovalButtonInteraction(
      { config: shortConfig, repo, harness, ui, logger: noopLogger },
      lateApprove,
      decodeCustomId(lateApprove.customId)
    );
    assert.ok(lateApprove.replies[0].content.includes("过期"));
    assert.equal(memoryWriteExecuted.length, 0);

    // Deliver expired signal or let Harness wake -> let's deliver denial to finish sub5 cleanly after checking expired CAS
    await harness.signal(
      Number(repo.getApproval(expId).pi_task_id),
      ApprovalDecision,
      expId,
      { allow: false, actorUserId: ALLOWED_USER_ID, reason: "Expired" },
      BACKGROUND_CONTEXT
    );
    const settled5 = await sub5.wait(BACKGROUND_CONTEXT);
    assert.equal(settled5.status, "done");
    assert.equal(memoryWriteExecuted.length, 0);

    // 5) Routine guards: read_only blocks dispatch_run; pinned_dispatch auto-allows matching sandbox=true only
    const readOnlyRoutine = repo.createRoutine({
      name: "ro-check",
      cronExpr: "*/15 * * * *",
      timezone: "Asia/Shanghai",
      prompt: "check",
      targetChannelId: ALLOWED_CHANNEL_ID,
      policy: "read_only",
      createdByUserId: ALLOWED_USER_ID,
      nextRunAt: "2026-12-08T01:00:00.000Z"
    });
    const roConv = await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-model" } } },
      BACKGROUND_CONTEXT
    );
    repo.createRoutineThread({
      routineId: readOnlyRoutine.id,
      slotKey: "20261208T0100",
      targetChannelId: ALLOWED_CHANNEL_ID,
      piConversationId: String(roConv.id),
      ownerUserId: ALLOWED_USER_ID
    });

    faux.setResponses([
      fauxToolTurn([
        fauxToolCall("dispatch_run", {
          node_id: "macmini",
          workdir: "demo",
          agent: "codex",
          prompt: "illegal in read_only"
        })
      ]),
      fauxAssistantMessage("blocked in read_only")
    ]);
    const roSub = await roConv.submit({ type: "input", content: "run" }, BACKGROUND_CONTEXT);
    const roSettled = await roSub.wait(BACKGROUND_CONTEXT);
    assert.equal(roSettled.status, "done");
    assert.equal(httpWrites.length, 2, "read_only routine must block dispatch_run");

    const pinnedRoutine = repo.createRoutine({
      name: "pinned-check",
      cronExpr: "*/15 * * * *",
      timezone: "Asia/Shanghai",
      prompt: "inspect",
      targetChannelId: ALLOWED_CHANNEL_ID,
      policy: "pinned_dispatch",
      pinnedNodeId: "macmini",
      pinnedWorkdir: "demo",
      pinnedAgent: "codex",
      createdByUserId: ALLOWED_USER_ID,
      nextRunAt: "2026-12-08T01:00:00.000Z"
    });
    const pinConv = await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-model" } } },
      BACKGROUND_CONTEXT
    );
    repo.createRoutineThread({
      routineId: pinnedRoutine.id,
      slotKey: "20261208T0100",
      targetChannelId: ALLOWED_CHANNEL_ID,
      piConversationId: String(pinConv.id),
      ownerUserId: ALLOWED_USER_ID
    });

    // Mismatched node & sandbox=false must be blocked; matching sandbox=true auto-allowed without UI card
    faux.setResponses([
      fauxToolTurn([
        fauxToolCall("dispatch_run", {
          node_id: "mbp",
          workdir: "demo",
          agent: "codex",
          sandbox: true,
          prompt: "wrong node"
        }),
        fauxToolCall("dispatch_run", {
          node_id: "macmini",
          workdir: "demo",
          agent: "codex",
          sandbox: false,
          prompt: "unsandboxed"
        }),
        fauxToolCall("dispatch_run", {
          node_id: "macmini",
          workdir: "demo",
          agent: "codex",
          sandbox: true,
          prompt: "allowed pinned"
        })
      ]),
      fauxAssistantMessage("pinned done")
    ]);
    const uiCountBeforePinned = uiRequests.length;
    const pinSub = await pinConv.submit({ type: "input", content: "run pinned" }, BACKGROUND_CONTEXT);
    const pinSettled = await pinSub.wait(BACKGROUND_CONTEXT);
    assert.equal(pinSettled.status, "done");
    assert.equal(uiRequests.length, uiCountBeforePinned, "pinned_dispatch must not prompt Discord button");
    assert.equal(httpWrites.length, 3, "only matching sandbox=true pinned dispatch executes");
    assert.equal(httpWrites[2].payload.labels["discord.source"], "routine");
    assert.equal(httpWrites[2].payload.labels["discord.routine_id"], pinnedRoutine.id);
    assert.equal(httpWrites[2].payload.actor_profile, "routine@pinned-check");

    await harness.close(BACKGROUND_CONTEXT);
    db.close();
  });

  it("B-05: dispatch_run validates body against run-create.schema.json, parks, survives Harness reopen, increments settled-0 -> settled-1, and converges via WS", async () => {
    const dir = makeTempDir();
    const config = makeConfig(dir);
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const piStoragePath = path.join(dir, "pi-durable.sqlite");
    const validateRunCreate = loadRunCreateValidator();

    let serverStatus = "queued";
    let getRunCount = 0;
    const capturedRequests = [];
    const runId = "run_01JB05RESUME0000000000001";

    const mockHubClient = {
      async createRun(payload) {
        capturedRequests.push(payload);
        // Strict Ajv check against docs/schemas/run-create.schema.json
        const valid = validateRunCreate(payload);
        assert.equal(
          valid,
          true,
          `POST /api/v1/runs payload failed schema validation: ${JSON.stringify(validateRunCreate.errors)}`
        );
        // Must have non-reserved discord.* labels and NO ahub.* or frozen fields
        assert.equal(payload.labels["discord.source"], "assistant");
        assert.equal(payload.labels["discord.thread_id"], THREAD_CHANNEL_ID);
        assert.ok(!Object.keys(payload.labels).some((k) => k.startsWith("ahub.")));
        assert.equal(payload.actor_profile, `discord@${ALLOWED_USER_ID}`);
        assert.equal(payload.notify?.target, "none");

        return createMockRun({
          id: runId,
          status: "queued",
          timeout_sec: 120,
          labels: payload.labels,
          actor_profile: payload.actor_profile
        });
      },
      async getRun(id) {
        getRunCount += 1;
        return createMockRun({
          id,
          status: serverStatus,
          summary: serverStatus === "done" ? "Tests passed cleanly." : "",
          output_preview: serverStatus === "done" ? "ALL GREEN" : ""
        });
      }
    };

    const { factory, created } = makeFakeWebSocketFactory();
    const receipts = [];
    let activeHarness = null;

    const stream = createHubStream({
      config,
      authMode: { scope: "admin", principalKind: "api_key", allowUnsandboxed: true, maxDepthLimit: 1 },
      hubClient: mockHubClient,
      repo,
      signalRunSettled: async (taskId, signalKey, payload) => {
        if (!activeHarness) return "not_found";
        return activeHarness.signal(Number(taskId), RunSettled, signalKey, payload, BACKGROUND_CONTEXT);
      },
      logger: noopLogger,
      wsFactory: factory
    });

    const buildHarness = async (fauxResponses) => {
      const storage = await openNodeSqliteStorage(piStoragePath);
      const hubTools = createHubTools({
        hubClient: mockHubClient,
        authMode: { scope: "admin", principalKind: "api_key", allowUnsandboxed: true, maxDepthLimit: 1 },
        ahubUrl: config.ahubUrl,
        repo,
        hubStream: stream,
        watchPollIntervalMs: 60,
        onRunDispatched(info) {
          receipts.push(info);
        }
      });

      const { faux, models, registry } = setupFauxHarnessDeps(hubTools);
      faux.setResponses(fauxResponses);

      return Harness.open(
        storage,
        {
          models: () => models,
          registry,
          onReport() {}
        },
        BACKGROUND_CONTEXT
      );
    };

    // Phase 1: open Harness, submit prompt that calls dispatch_run, park on settled-0, then close Harness
    activeHarness = await buildHarness([
      fauxToolTurn([
        fauxToolCall("dispatch_run", {
          node_id: "macmini",
          workdir: "demo",
          agent: "codex",
          prompt: "run unit tests"
        })
      ])
    ]);

    const conv = await activeHarness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-model" } } },
      BACKGROUND_CONTEXT
    );
    repo.upsertChatThread({
      discordChannelId: THREAD_CHANNEL_ID,
      guildId: ALLOWED_GUILD_ID,
      parentChannelId: ALLOWED_CHANNEL_ID,
      piConversationId: String(conv.id),
      ownerUserId: ALLOWED_USER_ID
    });

    const sub = await conv.submit({ type: "input", content: "run tests on macmini" }, BACKGROUND_CONTEXT);
    await waitForCondition(() => repo.getRunWatch(runId)?.status === "watching");
    assert.equal(receipts.length, 1);
    assert.equal(repo.getRunWatch(runId).signal_key, "settled-0");
    assert.equal(repo.getRunWatch(runId).poll_attempt, 0);

    // Close Harness mid-park (simulating crash / restart)
    await activeHarness.close(BACKGROUND_CONTEXT);
    activeHarness = null;

    // Wait past the 60ms poll deadline while server is still "running"
    serverStatus = "running";
    await new Promise((r) => setTimeout(r, 90));

    // Phase 2: reopen Harness over the same SQLite, resume -> timeout reconcile advances settled-0 -> settled-1
    activeHarness = await buildHarness([
      fauxAssistantMessage("Remote run completed: ALL GREEN")
    ]);
    await stream.start();
    created[0].emitOpen();
    activeHarness.resume();

    await waitForCondition(() => repo.getRunWatch(runId)?.signal_key === "settled-1");
    assert.equal(repo.getRunWatch(runId).poll_attempt, 1);
    assert.equal(repo.getRunWatch(runId).last_hub_status, "running");
    assert.ok(getRunCount >= 1);

    // Phase 3: mock WS delivers run.updated(done) -> signals settled-1 -> dispatch_run settles & model finishes
    serverStatus = "done";
    created[0].emitMessage({
      type: "run.updated",
      run: createMockRun({ id: runId, status: "done", summary: "Tests passed cleanly." })
    });

    const reacquired = await activeHarness.submission(sub.id, BACKGROUND_CONTEXT);
    const settled = await reacquired.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    assert.equal(repo.getRunWatch(runId).status, "settled");
    assert.equal(repo.getRunWatch(runId).last_hub_status, "done");
    assert.equal(capturedRequests.length, 1, "idempotent replay must not double-create run");

    await stream.stop();
    await activeHarness.close(BACKGROUND_CONTEXT);
    db.close();
  });

  it("B-06: needs_approval returns human Web approval instruction without reading remote_control_url, calling /resolve, or retrying sandbox=false", async () => {
    const dir = makeTempDir();
    const config = makeConfig(dir);
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const storage = await openNodeSqliteStorage(path.join(dir, "pi-durable.sqlite"));

    const runId = "run_01JB06APPROVAL00000000001";
    const apiCalls = [];
    const mockHubClient = {
      async createRun(payload) {
        apiCalls.push({ op: "createRun", payload });
        return createMockRun({ id: runId, status: "queued" });
      },
      async getRun(id) {
        apiCalls.push({ op: "getRun", id });
        return createMockRun({
          id,
          status: "needs_approval",
          remote_control_url: "https://deprecated-rc.example.com/DO_NOT_LEAK_TOKEN_xyz",
          summary: "Waiting for human approval on rm -rf"
        });
      }
    };

    const { factory, created } = makeFakeWebSocketFactory();
    let harness = null;

    const stream = createHubStream({
      config,
      authMode: { scope: "admin", principalKind: "api_key", allowUnsandboxed: false, maxDepthLimit: 1 },
      hubClient: mockHubClient,
      repo,
      signalRunSettled: async (taskId, signalKey, payload) => {
        return harness.signal(Number(taskId), RunSettled, signalKey, payload, BACKGROUND_CONTEXT);
      },
      logger: noopLogger,
      wsFactory: factory
    });

    const hubTools = createHubTools({
      hubClient: mockHubClient,
      authMode: { scope: "admin", principalKind: "api_key", allowUnsandboxed: false, maxDepthLimit: 1 },
      ahubUrl: config.ahubUrl,
      repo,
      hubStream: stream
    });

    let seenToolResultText = "";
    const { faux, models, registry } = setupFauxHarnessDeps(hubTools);
    faux.setResponses([
      fauxToolTurn([
        fauxToolCall("dispatch_run", {
          node_id: "macmini",
          workdir: "demo",
          agent: "codex",
          sandbox: true,
          prompt: "clean build dir"
        })
      ]),
      async (transcript) => {
        const toolMsg = [...transcript.messages].reverse().find((m) => m.role === "toolResult");
        seenToolResultText = toolMsg?.content?.map((c) => c.text).join("\n") ?? "";
        return fauxAssistantMessage("Please approve manually in web console.");
      }
    ]);

    harness = await Harness.open(
      storage,
      { models: () => models, registry, onReport() {} },
      BACKGROUND_CONTEXT
    );
    await stream.start();
    created[0].emitOpen();

    const conv = await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-model" } } },
      BACKGROUND_CONTEXT
    );
    repo.upsertChatThread({
      discordChannelId: THREAD_CHANNEL_ID,
      guildId: ALLOWED_GUILD_ID,
      parentChannelId: ALLOWED_CHANNEL_ID,
      piConversationId: String(conv.id),
      ownerUserId: ALLOWED_USER_ID
    });

    const sub = await conv.submit({ type: "input", content: "clean build" }, BACKGROUND_CONTEXT);
    await waitForCondition(() => repo.getRunWatch(runId)?.status === "watching");

    created[0].emitMessage({
      type: "run.updated",
      run: createMockRun({ id: runId, status: "needs_approval" })
    });

    const settled = await sub.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    assert.equal(repo.getRunWatch(runId).status, "settled");
    assert.ok(seenToolResultText.includes(`${config.ahubUrl}/?run=${runId}`));
    assert.ok(seenToolResultText.includes("needs_approval"));
    assert.ok(!seenToolResultText.includes("deprecated-rc.example.com"));
    assert.ok(!seenToolResultText.includes("DO_NOT_LEAK_TOKEN_xyz"));
    assert.equal(
      apiCalls.filter((c) => c.op === "createRun").length,
      1,
      "must not retry with sandbox=false after needs_approval"
    );

    // Also verify dispatch_run rejects sandbox=false when allowUnsandboxed=false
    const dispatchTool = hubTools.find((t) => t.name === "dispatch_run");
    const unsandboxedErr = await dispatchTool.execute(
      {
        node_id: "macmini",
        workdir: "demo",
        agent: "codex",
        sandbox: false,
        prompt: "try unsandboxed"
      },
      {
        taskId: 999,
        conversationId: conv.id,
        callId: "c1",
        wake: undefined,
        checkpoint: undefined,
        now: () => Date.now(),
        memo: async () => "dbot:unused"
      },
      BACKGROUND_CONTEXT
    );
    assert.equal(unsandboxedErr.isError, true);

    await stream.stop();
    await harness.close(BACKGROUND_CONTEXT);
    db.close();
  });

  it("dispatch_run cancel() hook detaches watch without cancelling remote run", async () => {
    const dir = makeTempDir();
    const config = makeConfig(dir);
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const storage = await openNodeSqliteStorage(path.join(dir, "pi-durable.sqlite"));

    const runId = "run_01JDETACH0000000000000001";
    let cancelCalled = false;
    const mockHubClient = {
      async createRun() {
        return createMockRun({ id: runId, status: "running" });
      },
      async getRun() {
        return createMockRun({ id: runId, status: "running" });
      },
      async cancelRun() {
        cancelCalled = true;
        return { cancelled_runs: [] };
      }
    };

    const unwatched = [];
    const dummyStream = {
      async start() {},
      async stop() {},
      watchRun() {},
      unwatchRun(id) {
        unwatched.push(id);
      },
      status() {
        return {
          mode: "per_run",
          connected: false,
          watchedRuns: 0,
          reconnectCount: 0,
          lastConnectedAt: null,
          lastError: null
        };
      }
    };

    const hubTools = createHubTools({
      hubClient: mockHubClient,
      authMode: { scope: "client", principalKind: "api_key", boundNodeId: "macmini", allowedNodes: ["macmini"], allowUnsandboxed: false, maxDepthLimit: 1 },
      ahubUrl: config.ahubUrl,
      repo,
      hubStream: dummyStream
    });

    const { faux, models, registry } = setupFauxHarnessDeps(hubTools);
    faux.setResponses([
      fauxToolTurn([
        fauxToolCall("dispatch_run", {
          node_id: "macmini",
          workdir: "demo",
          agent: "codex",
          prompt: "long running"
        })
      ])
    ]);

    const harness = await Harness.open(
      storage,
      { models: () => models, registry, onReport() {} },
      BACKGROUND_CONTEXT
    );

    const conv = await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-model" } } },
      BACKGROUND_CONTEXT
    );
    repo.upsertChatThread({
      discordChannelId: THREAD_CHANNEL_ID,
      guildId: ALLOWED_GUILD_ID,
      parentChannelId: ALLOWED_CHANNEL_ID,
      piConversationId: String(conv.id),
      ownerUserId: ALLOWED_USER_ID
    });

    const sub = await conv.submit({ type: "input", content: "start long job" }, BACKGROUND_CONTEXT);
    await waitForCondition(() => repo.getRunWatch(runId)?.status === "watching");

    await conv.abort(BACKGROUND_CONTEXT);
    const settled = await sub.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "unanswered");
    assert.equal(repo.getRunWatch(runId).status, "detached");
    assert.deepEqual(unwatched, [runId]);
    assert.equal(cancelCalled, false, "aborting conversation must NOT silently cancel remote run");

    await harness.close(BACKGROUND_CONTEXT);
    db.close();
  });

  it("B-04/B-05: approval natural expiry, fork_thread/cancel_run(cascade)/schedule_routine warnings, and maxWatchMs timed_out without cancelling remote run", async () => {
    const dir = makeTempDir();
    const config = makeConfig(dir, "https://ahub.bobocai.win", { APPROVAL_TTL_SEC: "60" });
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const storage = await openNodeSqliteStorage(path.join(dir, "pi-durable.sqlite"));

    const httpWrites = [];
    const runId = "run_01JTIMEOUT000000000000001";
    const mockHubClient = {
      async getRun(id) {
        return createMockRun({ id, status: "running", timeout_sec: 10 });
      },
      async createRun(payload) {
        httpWrites.push({ op: "createRun", payload });
        return createMockRun({ id: runId, status: "queued", timeout_sec: 10 });
      },
      async cancelRun(id, payload) {
        httpWrites.push({ op: "cancelRun", id, payload });
        return { cancelled_runs: [createMockRun({ id, status: "cancelled" })] };
      },
      async forkThread(threadId, payload) {
        httpWrites.push({ op: "forkThread", threadId, payload });
        return {
          thread: {
            id: "thr_01JFORK200000000000000001",
            title: "forked",
            node_id: payload.node_id,
            workdir: payload.workdir,
            agent: payload.agent ?? "codex",
            native_session_id: null,
            status: "active",
            pinned: false,
            sort_order: 0,
            last_run_id: "run_01JSEED200000000000000001",
            created_at: "2026-12-08T00:00:00.000Z",
            updated_at: "2026-12-08T00:00:00.000Z"
          },
          run: createMockRun({ id: "run_01JSEED200000000000000001", status: "queued" })
        };
      }
    };

    const uiRequests = [];
    const uiResolutions = [];
    const ui = {
      async requestApproval(input) {
        uiRequests.push(input);
        return { discordMessageId: `msg_${uiRequests.length}` };
      },
      async markApprovalResolved(input) {
        uiResolutions.push(input);
      }
    };

    const dummyStream = {
      async start() {},
      async stop() {},
      watchRun() {},
      unwatchRun() {},
      status() {
        return {
          mode: "global",
          connected: true,
          watchedRuns: 0,
          reconnectCount: 0,
          lastConnectedAt: null,
          lastError: null
        };
      }
    };

    const hubTools = createHubTools({
      hubClient: mockHubClient,
      authMode: { scope: "admin", principalKind: "api_key", allowUnsandboxed: true, maxDepthLimit: 1 },
      ahubUrl: config.ahubUrl,
      repo,
      hubStream: dummyStream,
      watchPollIntervalMs: 50
    });

    const scheduleRoutineCalls = [];
    const scheduleRoutineTool = defineTool({
      name: "schedule_routine",
      description: "mock schedule_routine",
      parameters: obj({ name: str(), policy: str() }),
      async execute(args) {
        scheduleRoutineCalls.push(args);
        return { output: [{ type: "text", text: "scheduled" }] };
      }
    });

    const approvalExt = createApprovalExtension({
      config,
      repo,
      hubClient: mockHubClient,
      ui,
      logger: noopLogger
    });

    let fakeNow = Date.now();
    let latestWake = { active: false };
    const { faux, models, registry } = setupFauxHarnessDeps(
      [...hubTools, scheduleRoutineTool],
      [approvalExt]
    );

    const harness = await Harness.open(
      storage,
      {
        models: () => models,
        registry,
        now: () => fakeNow,
        onWake(wake) {
          latestWake = wake;
        },
        onReport() {}
      },
      BACKGROUND_CONTEXT
    );

    const conv = await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-model" } } },
      BACKGROUND_CONTEXT
    );
    repo.upsertChatThread({
      discordChannelId: THREAD_CHANNEL_ID,
      guildId: ALLOWED_GUILD_ID,
      parentChannelId: ALLOWED_CHANNEL_ID,
      piConversationId: String(conv.id),
      ownerUserId: ALLOWED_USER_ID
    });

    // 1) schedule_routine(pinned_dispatch) natural expiry via fake clock
    faux.setResponses([
      fauxToolTurn([
        fauxToolCall("schedule_routine", { name: "nightly", policy: "pinned_dispatch" })
      ]),
      fauxAssistantMessage("routine expired")
    ]);
    const sub1 = await conv.submit({ type: "input", content: "schedule pinned" }, BACKGROUND_CONTEXT);
    await waitForCondition(() => uiRequests.length === 1 && latestWake.at !== undefined);
    assert.ok(uiRequests[0].warnings.some((w) => w.includes("pinned_dispatch")));

    // Advance fakeNow past 60s TTL and wake Harness
    fakeNow += 61_000;
    harness.resume();

    const settled1 = await sub1.wait(BACKGROUND_CONTEXT);
    assert.equal(settled1.status, "done");
    assert.equal(scheduleRoutineCalls.length, 0);
    assert.equal(repo.getApproval(uiRequests[0].approvalId).status, "expired");
    assert.equal(uiResolutions[0].status, "expired");

    // 2) cancel_run(cascade=true) warning + fork_thread approval
    faux.setResponses([
      fauxToolTurn([
        fauxToolCall("cancel_run", { run_id: "run_01JACTIVE0000000000000001", cascade: true, reason: "stop tree" })
      ]),
      fauxAssistantMessage("cancelled"),
      fauxToolTurn([
        fauxToolCall("fork_thread", {
          thread_id: "thr_01JSRC0000000000000000001",
          node_id: "macmini",
          workdir: "demo",
          agent: "codex"
        })
      ]),
      fauxAssistantMessage("forked")
    ]);
    const sub2 = await conv.submit({ type: "input", content: "cancel cascade" }, BACKGROUND_CONTEXT);
    await waitForCondition(() => uiRequests.length === 2);
    assert.ok(uiRequests[1].warnings.some((w) => w.includes("cascade=true")));
    await handleApprovalButtonInteraction(
      { config, repo, harness, ui, logger: noopLogger },
      createFakeButtonInteraction({ customId: encodeCustomId({ action: "approve", approvalId: uiRequests[1].approvalId }) }),
      { action: "approve", approvalId: uiRequests[1].approvalId }
    );
    await sub2.wait(BACKGROUND_CONTEXT);
    assert.equal(httpWrites.filter((w) => w.op === "cancelRun").length, 1);

    const sub3 = await conv.submit({ type: "input", content: "fork thread" }, BACKGROUND_CONTEXT);
    await waitForCondition(() => uiRequests.length === 3);
    await handleApprovalButtonInteraction(
      { config, repo, harness, ui, logger: noopLogger },
      createFakeButtonInteraction({ customId: encodeCustomId({ action: "approve", approvalId: uiRequests[2].approvalId }) }),
      { action: "approve", approvalId: uiRequests[2].approvalId }
    );
    await sub3.wait(BACKGROUND_CONTEXT);
    assert.equal(httpWrites.filter((w) => w.op === "forkThread").length, 1);

    // 3) dispatch_run exceeding maxWatchMs -> marks timed_out WITHOUT calling cancelRun
    faux.setResponses([
      fauxToolTurn([
        fauxToolCall("dispatch_run", {
          node_id: "macmini",
          workdir: "demo",
          agent: "codex",
          timeout_sec: 10,
          prompt: "slow job"
        })
      ]),
      fauxAssistantMessage("timed out without cancelling remote")
    ]);
    const sub4 = await conv.submit({ type: "input", content: "slow run" }, BACKGROUND_CONTEXT);
    await waitForCondition(() => uiRequests.length === 4);
    latestWake = { active: false };
    await handleApprovalButtonInteraction(
      { config, repo, harness, ui, logger: noopLogger },
      createFakeButtonInteraction({ customId: encodeCustomId({ action: "approve", approvalId: uiRequests[3].approvalId }) }),
      { action: "approve", approvalId: uiRequests[3].approvalId }
    );
    await waitForCondition(() => repo.getRunWatch(runId)?.status === "watching" && latestWake.at !== undefined);

    // Jump past maxWatchMs = (10 + 120) * 1000 = 130_000 ms
    fakeNow += 135_000;
    harness.resume();

    const settled4 = await sub4.wait(BACKGROUND_CONTEXT);
    assert.equal(settled4.status, "done");
    assert.equal(repo.getRunWatch(runId).status, "timed_out");
    assert.equal(httpWrites.filter((w) => w.op === "cancelRun").length, 1, "timed_out must not call cancelRun");

    await harness.close(BACKGROUND_CONTEXT);
    db.close();
  });
});
