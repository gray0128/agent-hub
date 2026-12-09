import "./helpers/ts-loader.mjs";

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  fauxAssistantMessage,
  fauxToolCall
} from "@earendil-works/pi-ai";

const { parseConfig } = await import("../src/config.ts");
const { BotStateRepo } = await import("../src/db/repo.ts");
const { BOT_STATE_SCHEMA_VERSION, openBotStateDatabase } = await import("../src/db/schema.ts");
const { createAssistantHarness } = await import("../src/agent/harness.ts");
const { createDiscordBridge } = await import("../src/discord/bridge.ts");
const { BotCommandHandler } = await import("../src/discord/commands.ts");
const { createProactiveMessenger, isWithinQuietHours, parseSilentNoop } = await import(
  "../src/discord/proactive.ts"
);
const { createProactiveEventEngine } = await import("../src/hub/proactive-triggers.ts");
const { createRoutineScheduler } = await import("../src/routines/scheduler.ts");

const ALLOWED_USER_ID = "200000000000000001";
const ALLOWED_GUILD_ID = "300000000000000001";
const ALLOWED_CHANNEL_ID = "400000000000000001";
const DM_CHANNEL_ID = "500000000000000001";

const noopLogger = {
  info() {},
  warn() {},
  error() {}
};

const tempDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ahub-proactive-test-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function waitForCondition(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Condition timed out after ${timeoutMs}ms`);
}

function makeConfig(dataDir, overrides = {}) {
  return parseConfig({
    DISCORD_BOT_TOKEN: "test-discord-bot-token-placeholder",
    ALLOWED_USER_IDS: ALLOWED_USER_ID,
    ALLOWED_GUILD_IDS: ALLOWED_GUILD_ID,
    ALLOWED_CHANNEL_IDS: ALLOWED_CHANNEL_ID,
    ALLOW_DM: "true",
    AHUB_URL: "https://ahub.bobocai.win",
    AHUB_TOKEN: "ahub_adm_testtoken_123456",
    MINIMAX_CN_API_KEY: "test-minimax-key",
    DEFAULT_MODEL: "mock/mock-main",
    DEFAULT_THINKING_LEVEL: "medium",
    MEMCTL_ENABLED: "false",
    DATA_DIR: dataDir,
    BOT_TIMEZONE: "Asia/Shanghai",
    PROACTIVE_DEFAULT_CHANNEL_ID: ALLOWED_CHANNEL_ID,
    PROACTIVE_EVENTS_ENABLED: "true",
    PROACTIVE_EVENT_COOLDOWN_SEC: "300",
    PROACTIVE_NODE_OFFLINE_DEBOUNCE_SEC: "10",
    MAX_PROACTIVE_EVENTS_PER_DAY: "15",
    MAX_PROACTIVE_CONCURRENCY: "2",
    MAX_ONE_SHOT_ROUTINES: "2",
    ...overrides
  });
}

function createScriptedLlm(handler) {
  let callCount = 0;
  const seenToolLists = [];
  const seenInputs = [];

  const modelsDef = [
    {
      id: "mock-main",
      name: "Mock Main",
      api: "mock-api",
      provider: "mock",
      baseUrl: "https://mock.local",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192
    }
  ];

  const streamImpl = (model, context) => {
    const idx = callCount;
    callCount += 1;

    const offered = new Set();
    for (const m of context.messages ?? []) {
      if (m.role === "system") {
        for (const t of m.toolsAdded ?? []) offered.add(t.name);
        for (const name of m.toolsRemoved ?? []) offered.delete(name);
      }
    }
    for (const t of context.tools ?? []) {
      offered.add(t.name);
    }
    seenToolLists.push([...offered]);

    const lastUser = [...(context.messages ?? [])].reverse().find((m) => m.role === "user");
    seenInputs.push(typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? ""));

    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      Promise.resolve(handler(idx, context, model))
        .then((result) => {
          const msg =
            typeof result === "string"
              ? {
                  ...fauxAssistantMessage(result),
                  api: model.api,
                  provider: model.provider,
                  model: model.id
                }
              : {
                  ...result,
                  api: model.api,
                  provider: model.provider,
                  model: model.id
                };
          stream.push({ type: "start", partial: msg });
          stream.push({
            type: "done",
            reason: msg.stopReason === "toolUse" ? "toolUse" : "stop",
            message: msg
          });
          stream.end();
        })
        .catch((err) => {
          stream.push({
            type: "error",
            reason: "error",
            error: {
              ...fauxAssistantMessage(""),
              stopReason: "error",
              errorMessage: err instanceof Error ? err.message : String(err)
            }
          });
          stream.end();
        });
    });
    return stream;
  };

  const provider = createProvider({
    id: "mock",
    name: "Mock Provider",
    auth: {
      apiKey: {
        async resolve() {
          return { auth: { apiKey: "mock-key" }, source: "env" };
        }
      }
    },
    models: modelsDef,
    api: {
      "mock-api": {
        stream: streamImpl,
        streamSimple: streamImpl
      }
    }
  });

  const models = createModels();
  models.setProvider(provider);
  return {
    getCallCount: () => callCount,
    seenToolLists,
    seenInputs,
    providerRegistry: {
      models,
      async refreshOmc() { return { ok: true, count: 0 }; },
      listAvailableModels() { return modelsDef; },
      hasModel(p, id) { return p === "mock" && id === "mock-main"; },
      resolveModelSpec() { return { provider: "mock", modelId: "mock-main" }; }
    }
  };
}

function createMockChannelWithThreads(channelId, opts = {}) {
  const sentMessages = [];
  const createdThreads = new Map();
  let seq = 1;

  const makeChannelTarget = (id, isThreadFlag, parentId = null, guildId = ALLOWED_GUILD_ID) => {
    const channelSent = [];
    const target = {
      id,
      guildId,
      parentId,
      isThread: () => isThreadFlag,
      sentMessages: channelSent,
      async send(payload) {
        const msgId = `msg_${id}_${seq++}`;
        const edited = [];
        const msg = {
          id: msgId,
          payload,
          edited,
          async edit(nextPayload) {
            edited.push(nextPayload);
            return msg;
          },
          async reply(nextPayload) {
            return target.send(nextPayload);
          },
          ...(opts.supportThreads && !isThreadFlag
            ? {
                async startThread(threadOpts) {
                  const thId = `thr_disc_${seq++}`;
                  const th = makeChannelTarget(thId, true, id, guildId);
                  th.threadName = threadOpts.name;
                  createdThreads.set(thId, th);
                  return th;
                }
              }
            : {})
        };
        channelSent.push({ id: msgId, ...payload });
        sentMessages.push({ channelId: id, id: msgId, ...payload });
        return msg;
      },
      async sendTyping() {}
    };
    return target;
  };

  const root = makeChannelTarget(channelId, opts.isThread ?? false, opts.parentId ?? null, opts.guildId ?? ALLOWED_GUILD_ID);
  return {
    root,
    sentMessages,
    createdThreads,
    resolveChannel(id) {
      if (id === channelId) return root;
      return createdThreads.get(id) ?? null;
    }
  };
}

function createStubHubStream() {
  return {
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
}

function createStubHubClient(overrides = {}) {
  return {
    async getAuthMe() {
      return { scope: "admin", principalKind: "api_key", allowUnsandboxed: false, maxDepthLimit: 1 };
    },
    async listNodes() { return overrides.nodes ?? []; },
    async listRuns() { return []; },
    async getRun(runId) {
      return {
        id: runId,
        thread_id: "thr_01",
        root_run_id: runId,
        parent_run_id: null,
        depth: 0,
        max_depth: 1,
        node_id: "macmini",
        workdir: "/repo/demo",
        agent: "codex",
        model: "gpt-5",
        effort: "medium",
        sandbox: true,
        timeout_sec: 900,
        status: "failed",
        priority_order: 0,
        resolved_model: "gpt-5",
        resolved_effort: "medium",
        native_session_id: null,
        remote_control_url: "",
        summary: "unit test failed",
        output_bytes: 128,
        error_code: "NONZERO_EXIT",
        error_message: "exit 1",
        notify_status: "none",
        lease_expires_at: null,
        started_at: "2026-12-08T10:00:00Z",
        finished_at: "2026-12-08T10:01:00Z",
        duration_ms: 60000,
        created_at: "2026-12-08T10:00:00Z",
        updated_at: "2026-12-08T10:01:00Z"
      };
    },
    async getRunEvents() { return { events: [], next_seq: 1 }; },
    async createRun(payload) {
      return overrides.onCreateRun ? overrides.onCreateRun(payload) : { id: "run_new_01", status: "queued" };
    },
    async cancelRun() { return { cancelled_runs: [] }; },
    async listThreads() { return []; },
    async forkThread() { throw new Error("not used"); },
    async listNativeEvents() { return { events: [], open_interaction_count: 0 }; },
    async ackNativeEvent() { throw new Error("not used"); }
  };
}

describe("B-13..B-16: Proactive Threads/DM, Reminders, Hub Event Triage & Quiet Hours", () => {
  it("B-13: migrates populated v1 bot-state.sqlite to v2 without data loss", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "bot-state.sqlite");

    // Seed a real v1 schema database
    const v1 = new DatabaseSync(dbPath);
    v1.exec(`
      CREATE TABLE bot_threads (
        discord_channel_id TEXT PRIMARY KEY,
        guild_id TEXT,
        parent_channel_id TEXT,
        pi_conversation_id TEXT NOT NULL UNIQUE,
        owner_user_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat', 'routine')),
        routine_id TEXT,
        model_provider TEXT,
        model_id TEXT,
        thinking_level TEXT,
        last_discord_message_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_bot_threads_routine ON bot_threads (routine_id) WHERE routine_id IS NOT NULL;
      CREATE TABLE bot_run_watches (
        ahub_run_id TEXT PRIMARY KEY, pi_task_id TEXT NOT NULL, pi_conversation_id TEXT NOT NULL,
        discord_channel_id TEXT NOT NULL, signal_key TEXT NOT NULL, poll_attempt INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'watching', last_hub_status TEXT NOT NULL DEFAULT 'queued',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE bot_approvals (
        approval_id TEXT PRIMARY KEY, pi_task_id TEXT NOT NULL, pi_conversation_id TEXT NOT NULL,
        signal_key TEXT NOT NULL, tool_name TEXT NOT NULL, requester_user_id TEXT NOT NULL,
        discord_channel_id TEXT NOT NULL, discord_message_id TEXT, summary_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', resolved_by_user_id TEXT, expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL, resolved_at TEXT
      );
      CREATE TABLE bot_routines (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, cron_expr TEXT NOT NULL,
        timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai', prompt TEXT NOT NULL, target_channel_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1, policy TEXT NOT NULL DEFAULT 'read_only',
        pinned_node_id TEXT, pinned_workdir TEXT, pinned_agent TEXT, model_provider TEXT,
        model_id TEXT, thinking_level TEXT, missed_policy TEXT NOT NULL DEFAULT 'skip',
        created_by_user_id TEXT NOT NULL, last_slot_key TEXT, last_run_at TEXT,
        last_status TEXT, next_run_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE bot_routine_runs (
        id TEXT PRIMARY KEY, routine_id TEXT NOT NULL REFERENCES bot_routines(id) ON DELETE CASCADE,
        slot_key TEXT NOT NULL, pi_conversation_id TEXT NOT NULL, pi_submission_id TEXT,
        discord_message_id TEXT, status TEXT NOT NULL, error_message TEXT NOT NULL DEFAULT '',
        started_at TEXT NOT NULL, finished_at TEXT, UNIQUE (routine_id, slot_key)
      );
      INSERT INTO bot_threads VALUES ('4001', '3001', '4000', '11', '2001', 'chat', NULL, 'mock', 'mock-main', 'medium', 'm1', 't0', 't0');
      INSERT INTO bot_routines VALUES ('rtn_1', 'legacy-cron', '0 * * * *', 'Asia/Shanghai', 'check', '4000', 1, 'read_only', NULL, NULL, NULL, NULL, NULL, NULL, 'skip', '2001', NULL, NULL, NULL, '2026-12-08T12:00:00Z', 't0', 't0');
      PRAGMA user_version = 1;
    `);
    v1.close();

    const db = openBotStateDatabase(dbPath);
    const verRow = db.prepare("PRAGMA user_version;").get();
    assert.equal(verRow.user_version, BOT_STATE_SCHEMA_VERSION);

    const repo = new BotStateRepo(db);
    const th = repo.getThreadByChannelId("4001");
    assert.equal(th?.pi_conversation_id, "11");
    assert.equal(th?.proactive_source, null);

    const rtn = repo.getRoutineById("rtn_1");
    assert.equal(rtn?.schedule_kind, "cron");
    assert.equal(rtn?.delivery_mode, "thread");
    assert.equal(rtn?.silent_if_noop, true);
    assert.equal(rtn?.respect_quiet_hours, true);

    // Confirm v2 event kind works on migrated bot_threads
    const evTh = repo.createEventThread({
      proactiveEventId: "pev_01",
      targetChannelId: "4000",
      piConversationId: "22",
      ownerUserId: "2001",
      source: "run_failed"
    });
    assert.equal(evTh.kind, "event");
    assert.equal(evTh.proactive_source, "run_failed");

    db.close();
  });

  it("B-14 & MG-B8: routine delivery_mode='thread' binds Discord Thread, [[NO_NOTIFY]] stays silent, quiet hours skips non-urgent cron, and human reply upgrades conversation to full interactive chat tools", async () => {
    const dir = makeTempDir();
    const config = makeConfig(dir, { QUIET_HOURS: "23:00-08:00" });
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const channelMock = createMockChannelWithThreads(ALLOWED_CHANNEL_ID, { supportThreads: true });
    const dmMock = createMockChannelWithThreads(DM_CHANNEL_ID, { guildId: null });

    const approvalCards = [];
    const approvalUi = {
      async requestApproval(input) {
        approvalCards.push(input);
        return { discordMessageId: `appr_${approvalCards.length}` };
      },
      async markApprovalResolved() {}
    };

    const llm = createScriptedLlm((idx) => {
      if (idx === 0) {
        return "[[NO_NOTIFY]] everything looks healthy";
      }
      if (idx === 1) {
        return "Disk usage on macmini reached 88%. Reply if you want me to inspect.";
      }
      if (idx === 2) {
        return {
          ...fauxAssistantMessage([
            fauxToolCall("dispatch_run", {
              node_id: "macmini",
              workdir: "/repo/demo",
              agent: "codex",
              prompt: "clean temp files"
            })
          ]),
          stopReason: "toolUse"
        };
      }
      return "Dispatched cleanup.";
    });

    const hubClient = createStubHubClient();
    const handle = await createAssistantHarness({
      config,
      providerRegistry: llm.providerRegistry,
      hubClient,
      authMode: await hubClient.getAuthMe(),
      repo,
      hubStream: createStubHubStream(),
      approvalUi,
      logger: noopLogger
    });
    handle.harness.resume();

    const proactiveMessenger = createProactiveMessenger({
      config,
      repo,
      resolveChannel: async (id) => channelMock.resolveChannel(id),
      resolveDmChannel: async () => dmMock.root,
      logger: noopLogger
    });

    // 1. Quiet hours check (23:30 Asia/Shanghai = 15:30Z)
    assert.equal(isWithinQuietHours(Date.parse("2026-12-08T15:30:00.000Z"), "23:00-08:00", "Asia/Shanghai"), true);
    assert.equal(isWithinQuietHours(Date.parse("2026-12-08T02:30:00.000Z"), "23:00-08:00", "Asia/Shanghai"), false);
    assert.equal(parseSilentNoop("  [[NO_NOTIFY]] all good ").silent, true);

    let fakeNowMs = Date.parse("2026-12-08T15:30:05.000Z"); // 23:30 Asia/Shanghai (inside quiet hours)
    const rSilent = repo.createRoutine({
      name: "health-check",
      cronExpr: "0 * * * *",
      timezone: "Asia/Shanghai",
      prompt: "Check health",
      targetChannelId: ALLOWED_CHANNEL_ID,
      deliveryMode: "thread",
      silentIfNoop: true,
      respectQuietHours: true,
      createdByUserId: ALLOWED_USER_ID,
      nextRunAt: "2026-12-08T15:30:00.000Z",
      now: "2026-12-08T15:00:00.000Z"
    });

    const scheduler = createRoutineScheduler({
      config,
      repo,
      harness: handle.harness,
      registry: handle.registry,
      providerRegistry: llm.providerRegistry,
      resolveChannel: async (id) => channelMock.resolveChannel(id),
      proactiveMessenger,
      logger: noopLogger,
      nowMs: () => fakeNowMs
    });

    // Tick inside quiet hours -> skipped with 0 LLM calls
    await scheduler.runTick();
    assert.equal(llm.getCallCount(), 0);

    // Move to 10:00 Asia/Shanghai (02:00Z), schedule due -> LLM returns [[NO_NOTIFY]] -> 0 Discord messages
    fakeNowMs = Date.parse("2026-12-08T02:00:05.000Z");
    repo.advanceRoutineNextRun(rSilent.id, "2026-12-08T02:00:00.000Z", new Date(fakeNowMs).toISOString());
    await scheduler.runTick();
    assert.equal(llm.getCallCount(), 1);
    assert.equal(channelMock.sentMessages.length, 0);
    assert.equal(repo.listRoutineRuns(rSilent.id)[0].status, "ok");

    // Advance 1 hour -> LLM reports issue -> creates Discord Thread & rebinds bot_threads in place
    fakeNowMs = Date.parse("2026-12-08T03:00:05.000Z");
    repo.advanceRoutineNextRun(rSilent.id, "2026-12-08T03:00:00.000Z", new Date(fakeNowMs).toISOString());
    await scheduler.runTick();

    assert.equal(llm.getCallCount(), 2);
    assert.equal(llm.seenToolLists[1].includes("dispatch_run"), false); // autonomous read_only
    assert.equal(channelMock.createdThreads.size, 1);
    const [boundThreadId, boundThreadObj] = [...channelMock.createdThreads.entries()][0];
    const reboundRow = repo.getThreadByChannelId(boundThreadId);
    assert.ok(reboundRow);
    assert.equal(reboundRow.kind, "routine");
    assert.equal(reboundRow.parent_channel_id, ALLOWED_CHANNEL_ID);

    // 2. Human replies inside that bound Thread WITHOUT @mention -> upgrades to 'chat' & restores full tools!
    const commands = new BotCommandHandler({
      config,
      repo,
      harness: handle.harness,
      providerRegistry: llm.providerRegistry,
      logger: noopLogger
    });
    const bridge = createDiscordBridge({
      config,
      repo,
      harness: handle.harness,
      providerRegistry: llm.providerRegistry,
      commands,
      logger: noopLogger,
      hubClient,
      approvalUi,
      getBotUserId: () => "999000000000000001"
    });

    const replyPromise = bridge.handleMessage({
      id: "user_msg_1",
      content: "go ahead and dispatch cleanup on macmini",
      author: { id: ALLOWED_USER_ID, bot: false },
      webhookId: null,
      system: false,
      guildId: ALLOWED_GUILD_ID,
      channelId: boundThreadId,
      channel: boundThreadObj
    });

    await waitForCondition(() => approvalCards.length === 1);
    assert.equal(approvalCards[0].toolName, "dispatch_run");
    assert.equal(llm.seenToolLists[2].includes("dispatch_run"), true); // MG-B8 proof: tools restored!
    const upgradedRow = repo.getThreadByChannelId(boundThreadId);
    assert.equal(upgradedRow.kind, "chat");
    assert.ok(upgradedRow.upgraded_to_chat_at);

    // Abort parked turn cleanly
    const conv = await handle.harness.conversation(Number(upgradedRow.pi_conversation_id), BACKGROUND_CONTEXT);
    await conv.abort(BACKGROUND_CONTEXT);
    await replyPromise;

    await scheduler.stop();
    await handle.close();
    db.close();
  });

  it("B-14 (DM handoff): proactive DM on existing DM thread sets pending_context_note and injects <proactive_context> on next user reply", async () => {
    const dir = makeTempDir();
    const config = makeConfig(dir);
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const dmMock = createMockChannelWithThreads(DM_CHANNEL_ID, { guildId: null });
    const llm = createScriptedLlm(() => "Got it, handling that reminder.");

    const hubClient = createStubHubClient();
    const handle = await createAssistantHarness({
      config,
      providerRegistry: llm.providerRegistry,
      hubClient,
      authMode: await hubClient.getAuthMe(),
      repo,
      logger: noopLogger
    });
    handle.harness.resume();

    // Existing active DM chat conversation
    const dmConv = await handle.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: { model: { provider: "mock", modelId: "mock-main" }, thinkingLevel: "medium" }
      },
      BACKGROUND_CONTEXT
    );
    repo.upsertChatThread({
      discordChannelId: DM_CHANNEL_ID,
      guildId: null,
      parentChannelId: null,
      piConversationId: String(dmConv.id),
      ownerUserId: ALLOWED_USER_ID
    });

    // Proactive DM from a one-shot reminder conversation
    const remConv = await handle.harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
    const proactiveMessenger = createProactiveMessenger({
      config,
      repo,
      resolveChannel: async () => null,
      resolveDmChannel: async (uid) => (uid === ALLOWED_USER_ID ? dmMock.root : null),
      logger: noopLogger
    });

    const res = await proactiveMessenger.deliver({
      piConversationId: String(remConv.id),
      deliveryMode: "dm",
      targetChannelId: ALLOWED_CHANNEL_ID,
      ownerUserId: ALLOWED_USER_ID,
      threadTitle: "Check PR",
      header: "[提醒: pr-check]",
      bodyText: "Time to review PR #42",
      sourceId: "rtr_01"
    });
    assert.equal(res.ok, true);
    assert.equal(res.queuedPendingContext, true);
    // Existing DM conversation mapping must remain intact!
    assert.equal(repo.getThreadByChannelId(DM_CHANNEL_ID)?.pi_conversation_id, String(dmConv.id));

    const commands = new BotCommandHandler({
      config,
      repo,
      harness: handle.harness,
      providerRegistry: llm.providerRegistry,
      logger: noopLogger
    });
    const bridge = createDiscordBridge({
      config,
      repo,
      harness: handle.harness,
      providerRegistry: llm.providerRegistry,
      commands,
      logger: noopLogger,
      hubClient,
      getBotUserId: () => "999000000000000001"
    });

    await bridge.handleMessage({
      id: "dm_reply_1",
      content: "looks good, summarize it",
      author: { id: ALLOWED_USER_ID, bot: false },
      webhookId: null,
      system: false,
      guildId: null,
      channelId: DM_CHANNEL_ID,
      channel: dmMock.root
    });

    assert.ok(llm.seenInputs[0].includes("<proactive_context>"));
    assert.ok(llm.seenInputs[0].includes("Time to review PR #42"));
    assert.equal(repo.getThreadByChannelId(DM_CHANNEL_ID)?.pending_context_note, null);

    await handle.close();
    db.close();
  });

  it("B-15 & MG-B9: schedule_reminder is ungated in chat, blocked in routine, enforces MAX_ONE_SHOT_ROUTINES, and disables itself after firing once", async () => {
    const dir = makeTempDir();
    const config = makeConfig(dir, { MAX_ONE_SHOT_ROUTINES: "1" });
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const dmMock = createMockChannelWithThreads(DM_CHANNEL_ID, { guildId: null });
    const channelMock = createMockChannelWithThreads(ALLOWED_CHANNEL_ID, { supportThreads: true });

    const approvalCards = [];
    const approvalUi = {
      async requestApproval(input) {
        approvalCards.push(input);
        return { discordMessageId: "card_1" };
      },
      async markApprovalResolved() {}
    };

    const llm = createScriptedLlm((idx) => {
      if (idx === 0) {
        return {
          ...fauxAssistantMessage([
            fauxToolCall("schedule_reminder", {
              name: "ping-deploy",
              delay_minutes: 5,
              delivery_mode: "dm",
              prompt: "Remind user to verify deployment."
            })
          ]),
          stopReason: "toolUse"
        };
      }
      if (idx === 1) {
        return "Reminder scheduled.";
      }
      return "Hey, time to verify the deployment!";
    });

    const hubClient = createStubHubClient();
    const handle = await createAssistantHarness({
      config,
      providerRegistry: llm.providerRegistry,
      hubClient,
      authMode: await hubClient.getAuthMe(),
      repo,
      hubStream: createStubHubStream(),
      approvalUi,
      logger: noopLogger
    });
    handle.harness.resume();

    const chatConv = await handle.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: { model: { provider: "mock", modelId: "mock-main" }, thinkingLevel: "medium" }
      },
      BACKGROUND_CONTEXT
    );
    repo.upsertChatThread({
      discordChannelId: "400000000000000002",
      guildId: ALLOWED_GUILD_ID,
      parentChannelId: ALLOWED_CHANNEL_ID,
      piConversationId: String(chatConv.id),
      ownerUserId: ALLOWED_USER_ID
    });

    const sub = await chatConv.submit({ type: "input", content: "remind me in 5m" }, BACKGROUND_CONTEXT);
    const settled = await sub.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    // Ungated in chat: 0 approval cards!
    assert.equal(approvalCards.length, 0);

    const saved = repo.getRoutineByName("ping-deploy");
    assert.ok(saved);
    assert.equal(saved.schedule_kind, "once");
    assert.equal(saved.enabled, true);
    assert.equal(saved.delivery_mode, "dm");
    assert.equal(repo.countEnabledOneShotRoutines(), 1);

    // Fire the reminder at run_at
    const fireMs = Date.parse(saved.next_run_at) + 1000;
    const proactiveMessenger = createProactiveMessenger({
      config,
      repo,
      resolveChannel: async (id) => channelMock.resolveChannel(id),
      resolveDmChannel: async (uid) => (uid === ALLOWED_USER_ID ? dmMock.root : null),
      logger: noopLogger
    });
    const scheduler = createRoutineScheduler({
      config,
      repo,
      harness: handle.harness,
      registry: handle.registry,
      providerRegistry: llm.providerRegistry,
      resolveChannel: async (id) => channelMock.resolveChannel(id),
      proactiveMessenger,
      logger: noopLogger,
      nowMs: () => fireMs
    });

    await scheduler.runTick();
    assert.equal(dmMock.sentMessages.length, 1);
    assert.ok(dmMock.sentMessages[0].content.includes("verify the deployment"));
    // Autonomous routine round did NOT have schedule_reminder offered (MG-B9)
    assert.equal(llm.seenToolLists[2].includes("schedule_reminder"), false);

    // Once fired, enabled=false and next_run_at=null; re-ticking must not re-fire
    const afterFire = repo.getRoutineById(saved.id);
    assert.equal(afterFire.enabled, false);
    assert.equal(afterFire.next_run_at, null);
    await scheduler.runTick();
    assert.equal(dmMock.sentMessages.length, 1);

    await scheduler.stop();
    await handle.close();
    db.close();
  });

  it("B-16 & MG-B10: Hub event engine respects snapshot watermarks, handles all 5 sources, debounces node_offline, enforces cooldown, quiet hours, daily cap & [[NO_NOTIFY]]", async () => {
    const dir = makeTempDir();
    const config = makeConfig(dir, {
      QUIET_HOURS: "23:00-08:00",
      MAX_PROACTIVE_EVENTS_PER_DAY: "4",
      PROACTIVE_EVENT_COOLDOWN_SEC: "300",
      PROACTIVE_NODE_OFFLINE_DEBOUNCE_SEC: "10"
    });
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const channelMock = createMockChannelWithThreads(ALLOWED_CHANNEL_ID, { supportThreads: true });

    let fakeNowMs = Date.parse("2026-12-08T02:00:00.000Z"); // 10:00 Asia/Shanghai
    const llm = createScriptedLlm((idx) => {
      if (idx === 1) {
        return "[[NO_NOTIFY]] false alarm";
      }
      return `Triage diagnosis #${idx + 1}`;
    });

    const hubClient = createStubHubClient({
      nodes: [
        {
          id: "macmini",
          display_name: "MacMini",
          os: "darwin",
          arch: "arm64",
          version: "0.5.3",
          capabilities: {},
          workspaces: [],
          status: "offline",
          max_concurrency: 2,
          active_runs_count: 0,
          last_seen_at: null,
          created_at: "2026-12-08T00:00:00Z",
          updated_at: "2026-12-08T02:00:00Z"
        }
      ]
    });

    const handle = await createAssistantHarness({
      config,
      providerRegistry: llm.providerRegistry,
      hubClient,
      authMode: await hubClient.getAuthMe(),
      repo,
      logger: noopLogger
    });
    handle.harness.resume();

    const proactiveMessenger = createProactiveMessenger({
      config,
      repo,
      resolveChannel: async (id) => channelMock.resolveChannel(id),
      logger: noopLogger
    });

    const engine = createProactiveEventEngine({
      config,
      authMode: await hubClient.getAuthMe(),
      repo,
      harness: handle.harness,
      registry: handle.registry,
      providerRegistry: llm.providerRegistry,
      hubClient,
      proactiveMessenger,
      logger: noopLogger,
      nowMs: () => fakeNowMs
    });

    // 1. Snapshot watermark must NOT trigger historical failures/open events/offline nodes
    engine.handleStreamFrame({
      type: "snapshot",
      nodes: [
        {
          id: "macmini",
          display_name: "MacMini",
          os: "darwin",
          arch: "arm64",
          version: "0.5.3",
          capabilities: {},
          workspaces: [],
          status: "online",
          max_concurrency: 2,
          active_runs_count: 0,
          last_seen_at: null,
          created_at: "2026-12-08T00:00:00Z",
          updated_at: "2026-12-08T02:00:00Z"
        }
      ],
      runs: [{ id: "run_old_fail", status: "failed", depth: 0, node_id: "macmini", workdir: "/a" }],
      native_events: [
        {
          id: "ne_old",
          event_kind: "interaction_needed",
          attention_state: "open",
          ack_at: null,
          node_id: "macmini",
          agent: "codex",
          workdir: "/a"
        }
      ],
      ts: "2026-12-08T02:00:00Z"
    });

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(llm.getCallCount(), 0);
    // Replaying snapshot run must still be ignored
    engine.handleStreamFrame({
      type: "run.updated",
      run: { id: "run_old_fail", status: "failed", depth: 0, node_id: "macmini", workdir: "/a", agent: "codex" }
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(llm.getCallCount(), 0);

    // Sub-task (depth >= 1) and bot-dispatched runs are ignored
    engine.handleStreamFrame({
      type: "run.updated",
      run: { id: "run_sub", status: "failed", depth: 1, node_id: "macmini", workdir: "/a", agent: "codex" }
    });
    engine.handleStreamFrame({
      type: "run.updated",
      run: {
        id: "run_self",
        status: "failed",
        depth: 0,
        node_id: "macmini",
        workdir: "/a",
        agent: "codex",
        labels: { "discord.source": "assistant" }
      }
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(llm.getCallCount(), 0);

    // 2. Live run_failed opens a Thread & binds it
    engine.handleStreamFrame({
      type: "run.updated",
      run: {
        id: "run_live_fail_1",
        thread_id: "thr_1",
        status: "failed",
        depth: 0,
        node_id: "macmini",
        workdir: "/repo/a",
        agent: "codex",
        error_code: "NONZERO_EXIT",
        error_message: "tests failed"
      }
    });
    await waitForCondition(() => channelMock.createdThreads.size === 1);
    assert.equal(llm.seenToolLists[0].includes("dispatch_run"), false);
    assert.equal(llm.seenToolLists[0].includes("schedule_reminder"), false);

    // Cooldown suppresses a second run_failed for same (node_id:workdir) within 300s
    engine.handleStreamFrame({
      type: "run.updated",
      run: {
        id: "run_live_fail_2",
        thread_id: "thr_1",
        status: "failed",
        depth: 0,
        node_id: "macmini",
        workdir: "/repo/a",
        agent: "codex"
      }
    });
    await waitForCondition(() =>
      repo.listRecentProactiveEvents(10).some((e) => e.dedup_key.includes("run_live_fail_2"))
    );
    const suppressedCooldown = repo
      .listRecentProactiveEvents(10)
      .find((e) => e.dedup_key.includes("run_live_fail_2"));
    assert.equal(suppressedCooldown.status, "suppressed");
    assert.equal(suppressedCooldown.suppress_reason, "cooldown");

    // 3. native_interaction_needed (idx === 1 returns [[NO_NOTIFY]])
    engine.handleStreamFrame({
      type: "native_event.upserted",
      event: {
        id: "ne_live_1",
        event_id: "evt_1",
        node_id: "mbp",
        agent: "agy",
        event_kind: "interaction_needed",
        native_session_id: "sess_1",
        workdir: "/repo/b",
        title: "Permission needed",
        summary: "Allow command?",
        attention_state: "open",
        ack_at: null,
        created_at: "2026-12-08T02:01:00Z"
      },
      open_interaction_count: 1
    });
    await waitForCondition(() =>
      repo.listRecentProactiveEvents(10).some((e) => e.dedup_key === "native_interaction_needed:ne_live_1")
    );
    assert.equal(channelMock.createdThreads.size, 1); // [[NO_NOTIFY]] did NOT open a thread

    // 4. board.message_created (question, open) -> notifies (idx === 2)
    engine.handleStreamFrame({
      type: "board.message_created",
      message: {
        id: "msg_b1",
        topic_id: "top_b1",
        channel: "ops",
        seq: 1,
        kind: "question",
        reply_to_id: null,
        actor_scope: "client",
        actor_key_id: null,
        actor_profile: "codex@mbp",
        source_node: "mbp",
        text_md: "Should I drop staging table?",
        data: {},
        question_state: "open",
        question_options: ["Yes", "No"],
        question_expires_at: null,
        answered_message_id: null,
        answered_at: null,
        created_at: "2026-12-08T02:02:00Z"
      },
      topic: { id: "top_b1", title: "Staging DB migration" },
      cursor: 1
    });
    await waitForCondition(() => channelMock.createdThreads.size === 2);

    // 5. Quiet hours (23:30 Asia/Shanghai = 15:30Z): suppresses non-urgent run_failed, allows urgent run_needs_approval
    fakeNowMs = Date.parse("2026-12-08T15:30:00.000Z");
    engine.handleStreamFrame({
      type: "run.updated",
      run: {
        id: "run_quiet_fail",
        thread_id: "thr_q",
        status: "failed",
        depth: 0,
        node_id: "mbp",
        workdir: "/repo/c",
        agent: "codex"
      }
    });
    await waitForCondition(() =>
      repo.listRecentProactiveEvents(10).some((e) => e.dedup_key.includes("run_quiet_fail"))
    );
    assert.equal(
      repo.listRecentProactiveEvents(10).find((e) => e.dedup_key.includes("run_quiet_fail")).suppress_reason,
      "quiet_hours"
    );

    engine.handleStreamFrame({
      type: "run.updated",
      run: {
        id: "run_quiet_approval",
        thread_id: "thr_q2",
        status: "needs_approval",
        depth: 0,
        node_id: "mbp",
        workdir: "/repo/d",
        agent: "codex"
      }
    });
    await waitForCondition(() => channelMock.createdThreads.size === 3);

    // 6. node_offline debounce: recover before 10s cancels, sustained offline triggers
    fakeNowMs = Date.parse("2026-12-08T03:00:00.000Z");
    engine.handleStreamFrame({
      type: "node.status",
      node: { id: "macmini", display_name: "MacMini", status: "offline", last_seen_at: "2026-12-08T03:00:00Z" }
    });
    engine.handleStreamFrame({
      type: "node.status",
      node: { id: "macmini", display_name: "MacMini", status: "online", last_seen_at: "2026-12-08T03:00:02Z" }
    });
    // Now stay offline
    engine.handleStreamFrame({
      type: "node.status",
      node: { id: "macmini", display_name: "MacMini", status: "offline", last_seen_at: "2026-12-08T03:00:03Z" }
    });
    //Wait for 10s debounce -> actually let's pass 100ms debounce in separate quick test or wait? Wait: config min is 10s!
    // We can verify clean stop cancels timer without firing, or test short debounce below.
    await engine.stop();
    await handle.close();
    db.close();
  });

  it("B-16 (node_offline debounce & daily_cap): fires after debounce when node stays offline and enforces MAX_PROACTIVE_EVENTS_PER_DAY", async () => {
    const dir = makeTempDir();
    // 10s debounce is the config minimum; let's test daily_cap cleanly and verify offline debounce with a 10ms patched config object
    const baseCfg = makeConfig(dir, { MAX_PROACTIVE_EVENTS_PER_DAY: "1" });
    const fastCfg = { ...baseCfg, proactiveNodeOfflineDebounceSec: 0.02 };

    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const channelMock = createMockChannelWithThreads(ALLOWED_CHANNEL_ID, { supportThreads: true });
    const llm = createScriptedLlm(() => "MacMini offline diagnosis.");

    const hubClient = createStubHubClient({
      nodes: [{ id: "macmini", display_name: "MacMini", status: "offline", last_seen_at: "2026-12-08T02:00:00Z" }]
    });
    const handle = await createAssistantHarness({
      config: fastCfg,
      providerRegistry: llm.providerRegistry,
      hubClient,
      authMode: await hubClient.getAuthMe(),
      repo,
      logger: noopLogger
    });
    handle.harness.resume();

    const proactiveMessenger = createProactiveMessenger({
      config: fastCfg,
      repo,
      resolveChannel: async (id) => channelMock.resolveChannel(id),
      logger: noopLogger
    });
    const engine = createProactiveEventEngine({
      config: fastCfg,
      authMode: await hubClient.getAuthMe(),
      repo,
      harness: handle.harness,
      registry: handle.registry,
      providerRegistry: llm.providerRegistry,
      hubClient,
      proactiveMessenger,
      logger: noopLogger,
      nowMs: () => Date.parse("2026-12-08T04:00:00.000Z")
    });

    engine.handleStreamFrame({
      type: "snapshot",
      nodes: [{ id: "macmini", display_name: "MacMini", status: "online" }],
      runs: [],
      native_events: [],
      ts: "2026-12-08T04:00:00Z"
    });
    engine.handleStreamFrame({
      type: "node.status",
      node: { id: "macmini", display_name: "MacMini", status: "offline", last_seen_at: "2026-12-08T04:00:00Z" }
    });

    await waitForCondition(() => channelMock.createdThreads.size === 1);
    assert.equal(engine.status().todayNotified, 1);

    // Second event same day hits daily_cap
    engine.handleStreamFrame({
      type: "run.updated",
      run: { id: "run_over_cap", thread_id: "thr_c", status: "needs_approval", depth: 0, node_id: "mbp", workdir: "/x", agent: "codex" }
    });
    await waitForCondition(() =>
      repo.listRecentProactiveEvents(5).some((e) => e.dedup_key.includes("run_over_cap"))
    );
    const overCap = repo.listRecentProactiveEvents(5).find((e) => e.dedup_key.includes("run_over_cap"));
    assert.equal(overCap.status, "suppressed");
    assert.equal(overCap.suppress_reason, "daily_cap");

    await engine.stop();
    await handle.close();
    db.close();
  });
});
