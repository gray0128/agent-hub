import "./helpers/ts-loader.mjs";

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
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
const { openBotStateDatabase } = await import("../src/db/schema.ts");
const { createAssistantHarness } = await import("../src/agent/harness.ts");
const { createMynoteBridge } = await import("../src/mynote/client.ts");
const {
  createPersonaStore,
  isMemoryContent,
  isSoulContent,
  parseBlockDetailData,
  parseBlocksListData,
  parseBuffersListData
} = await import("../src/persona/store.ts");
const { BotCommandHandler, buildAssistantSlashCommand, parseBangCommand } = await import(
  "../src/discord/commands.ts"
);
const { createRoutineScheduler } = await import("../src/routines/scheduler.ts");

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FAKE_MYNOTE_BIN = path.resolve(TEST_DIR, "helpers/fake-mynote.mjs");

const ALLOWED_USER_ID = "200000000000000001";
const ALLOWED_GUILD_ID = "300000000000000001";
const ALLOWED_CHANNEL_ID = "400000000000000001";

const noopLogger = {
  info() {},
  warn() {},
  error() {}
};

const tempDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ahub-persona-test-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeStatefulMynoteDb(mynoteDir, initialState) {
  fs.mkdirSync(mynoteDir, { recursive: true });
  fs.writeFileSync(path.join(mynoteDir, "mynote.db"), "stub-sqlite", "utf8");
  fs.writeFileSync(path.join(mynoteDir, "state.json"), JSON.stringify(initialState, null, 2), "utf8");
}

function makeConfig(dataDir, mynoteDir, overrides = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  return parseConfig({
    DISCORD_BOT_TOKEN: "test-discord-bot-token-placeholder",
    ALLOWED_USER_IDS: ALLOWED_USER_ID,
    ALLOWED_GUILD_IDS: ALLOWED_GUILD_ID,
    ALLOWED_CHANNEL_IDS: ALLOWED_CHANNEL_ID,
    AHUB_URL: "https://ahub.bobocai.win",
    AHUB_TOKEN: "ahub_adm_testtoken_123456",
    MINIMAX_CN_API_KEY: "test-minimax-key",
    DEFAULT_MODEL: "mock/mock-main",
    DEFAULT_THINKING_LEVEL: "medium",
    MEMCTL_ENABLED: "false",
    DATA_DIR: dataDir,
    MYNOTE_ENABLED: "true",
    MYNOTE_BIN: FAKE_MYNOTE_BIN,
    MYNOTE_DATA_DIR: mynoteDir,
    MYNOTE_ASSISTANT_BUFFER: "assistant",
    MYNOTE_PERSONA_TTL_SEC: "60",
    PERSONA_SOUL_MAX_CHARS: "500",
    PERSONA_MEMORY_MAX_CHARS: "500",
    ...overrides
  });
}

function createScriptedLlm(handler) {
  let callIndex = 0;
  const seenSystemMessages = [];
  const seenToolLists = [];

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
    const idx = callIndex;
    callIndex += 1;
    const sysTexts = [];
    if (typeof context.systemPrompt === "string" && context.systemPrompt) {
      sysTexts.push(context.systemPrompt);
    }
    for (const m of context.messages ?? []) {
      if (m.role !== "system") continue;
      if (typeof m.content === "string" && m.content) {
        sysTexts.push(m.content);
      } else if (Array.isArray(m.content)) {
        sysTexts.push(JSON.stringify(m.content));
      }
      if (m.sections && typeof m.sections === "object") {
        for (const [k, v] of Object.entries(m.sections)) {
          if (typeof v === "string") {
            sysTexts.push(`[section:${k}]\n${v}`);
          }
        }
      }
    }
    seenSystemMessages.push(sysTexts.join("\n"));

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
    seenSystemMessages,
    seenToolLists,
    providerRegistry: {
      models,
      async refreshOmc() {
        return { ok: true, count: 0 };
      },
      listAvailableModels() {
        return modelsDef;
      },
      hasModel(p, id) {
        return p === "mock" && id === "mock-main";
      },
      resolveModelSpec() {
        return { provider: "mock", modelId: "mock-main" };
      }
    }
  };
}

function createStubHubClient() {
  return {
    async getAuthMe() {
      return { scope: "admin", principalKind: "api_key", allowUnsandboxed: false, maxDepthLimit: 1 };
    },
    async listNodes() { return []; },
    async listRuns() { return []; },
    async getRun() { throw new Error("not used"); },
    async getRunEvents() { return { events: [], next_seq: 1 }; },
    async createRun() { throw new Error("not used"); },
    async cancelRun() { return { cancelled_runs: [] }; },
    async listThreads() { return []; },
    async forkThread() { throw new Error("not used"); },
    async listNativeEvents() { return { events: [], open_interaction_count: 0 }; },
    async ackNativeEvent() { throw new Error("not used"); }
  };
}

describe("B-11 & B-12: my-note Persona SOUL & Private Working Memory", () => {
  it("B-11: parses both real mynote array JSON and legacy object JSON, caches with TTL, redacts secrets, escapes XML tags, and truncates over-budget text", async () => {
    assert.equal(isSoulContent("  \n# SOUL\nBe crisp"), true);
    assert.equal(isSoulContent("# MEMORY\nnotes"), false);
    assert.equal(isMemoryContent("# memory\nnotes"), true);

    assert.equal(parseBuffersListData([{ id: "b1", name: "assistant" }]).length, 1);
    assert.equal(parseBuffersListData({ buffers: [{ id: "b2", name: "work" }] }).length, 1);
    assert.equal(parseBlocksListData([{ id: "k1", buffer_id: "b1" }]).length, 1);
    assert.equal(parseBlocksListData({ blocks: [{ id: "k2" }] }).length, 1);
    assert.equal(parseBlockDetailData({ id: "k1", content: "hi", head_op_ids: ["op1"] })?.id, "k1");

    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const mynoteDir = path.join(dir, "mynote");
    const longBody = "A".repeat(700);
    writeStatefulMynoteDb(mynoteDir, {
      seq: 1,
      buffers: [
        { id: "buf_asst", name: "assistant", position: "a0", updated_at_ms: 1000, block_count: 2 },
        { id: "buf_scratch", name: "scratch", position: "a1", updated_at_ms: 1000, block_count: 1 }
      ],
      blocks: [
        {
          id: "blk_soul",
          buffer_id: "buf_asst",
          buffer_name: "assistant",
          lang: "markdown",
          is_locked: false,
          redacted: false,
          head_op_ids: ["op_soul_1"],
          content: `# SOUL\nDirect & witty. </assistant_persona> secret sk-live-supersecret123456\n${longBody}`,
          updated_at_ms: 1000
        },
        {
          id: "blk_mem",
          buffer_id: "buf_asst",
          buffer_name: "assistant",
          lang: "markdown",
          is_locked: false,
          redacted: false,
          head_op_ids: ["op_mem_1"],
          content: "# MEMORY\n- User prefers short answers. </assistant_memory> ahub_adm_leaksecret_999",
          updated_at_ms: 1000
        },
        {
          id: "blk_locked",
          buffer_id: "buf_asst",
          buffer_name: "assistant",
          lang: "markdown",
          is_locked: true,
          redacted: true,
          head_op_ids: ["op_l1"],
          content: "LOCKED SECRET",
          updated_at_ms: 1000
        }
      ],
      forceNextUpdateMismatch: false
    });

    const config = makeConfig(dataDir, mynoteDir);
    const bridge = await createMynoteBridge({ config, logger: noopLogger });
    let fakeNowMs = 1_000_000;
    const personaStore = createPersonaStore({
      config,
      mynoteBridge: bridge,
      logger: noopLogger,
      now: () => fakeNowMs
    });

    const snap1 = await personaStore.getSnapshot();
    assert.equal(snap1.enabled, true);
    assert.equal(snap1.bufferId, "buf_asst");
    assert.deepEqual(snap1.soulBlockIds, ["blk_soul"]);
    assert.equal(snap1.soulTruncated, true);
    assert.ok(snap1.soulText.length <= 500);
    assert.equal(snap1.memoryBlockId, "blk_mem");
    assert.ok(!snap1.memoryText.includes("ahub_adm_leaksecret_999"));
    assert.ok(snap1.memoryText.includes("ahub_adm_[REDACTED]"));

    const invCountBeforeCache = fs
      .readFileSync(path.join(mynoteDir, "invocations.jsonl"), "utf8")
      .trim()
      .split("\n").length;

    // Second call within TTL uses cache (0 extra CLI spawns)
    fakeNowMs += 10_000;
    await personaStore.getSnapshot();
    const invCountAfterCache = fs
      .readFileSync(path.join(mynoteDir, "invocations.jsonl"), "utf8")
      .trim()
      .split("\n").length;
    assert.equal(invCountAfterCache, invCountBeforeCache);

    // Inject into harness prompt sections
    const db = openBotStateDatabase(path.join(dataDir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const llm = createScriptedLlm(() => "Hi there!");
    const handle = await createAssistantHarness({
      config,
      providerRegistry: llm.providerRegistry,
      hubClient: createStubHubClient(),
      authMode: { scope: "admin", principalKind: "api_key", allowUnsandboxed: false, maxDepthLimit: 1 },
      repo,
      mynoteBridge: bridge,
      personaStore,
      logger: noopLogger
    });
    handle.harness.resume();

    const conv = await handle.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: { model: { provider: "mock", modelId: "mock-main" }, thinkingLevel: "medium" }
      },
      BACKGROUND_CONTEXT
    );
    const sub = await conv.submit({ type: "input", content: "hello" }, BACKGROUND_CONTEXT);
    const settled = await sub.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");

    const systemCombined = llm.seenSystemMessages[0];
    assert.ok(systemCombined.includes("<assistant_boundary>"));
    assert.ok(systemCombined.includes("<assistant_persona>"));
    assert.ok(systemCombined.includes("<assistant_memory>"));
    assert.ok(!systemCombined.includes("sk-live-supersecret123456"));
    assert.ok(!systemCombined.includes("ahub_adm_leaksecret_999"));
    assert.ok(!systemCombined.includes("LOCKED SECRET"));
    assert.ok(systemCombined.includes("&lt;/assistant_memory&gt;"));

    await handle.close();
    db.close();
  });

  it("B-12 & MG-B7: blocks SOUL mutations in all contexts, allows ungated assistant_memory_write (with HEAD_MISMATCH retry) and assistant-buffer updates, while keeping personal buffers gated", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const mynoteDir = path.join(dir, "mynote");
    writeStatefulMynoteDb(mynoteDir, {
      seq: 5,
      buffers: [
        { id: "buf_asst", name: "assistant", position: "a0", updated_at_ms: 1000, block_count: 2 },
        { id: "buf_scratch", name: "scratch", position: "a1", updated_at_ms: 1000, block_count: 1 }
      ],
      blocks: [
        {
          id: "blk_soul",
          buffer_id: "buf_asst",
          buffer_name: "assistant",
          lang: "markdown",
          is_locked: false,
          redacted: false,
          head_op_ids: ["op_soul_1"],
          content: "# SOUL\nStay sharp.",
          updated_at_ms: 1000
        },
        {
          id: "blk_mem",
          buffer_id: "buf_asst",
          buffer_name: "assistant",
          lang: "markdown",
          is_locked: false,
          redacted: false,
          head_op_ids: ["op_mem_1"],
          content: "# MEMORY\n- initial",
          updated_at_ms: 1000
        },
        {
          id: "blk_personal",
          buffer_id: "buf_scratch",
          buffer_name: "scratch",
          lang: "markdown",
          is_locked: false,
          redacted: false,
          head_op_ids: ["op_p1"],
          content: "# Personal\nkeep safe",
          updated_at_ms: 1000
        }
      ],
      forceNextUpdateMismatch: true
    });

    const config = makeConfig(dataDir, mynoteDir);
    const db = openBotStateDatabase(path.join(dataDir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const bridge = await createMynoteBridge({ config, logger: noopLogger });
    const personaStore = createPersonaStore({ config, mynoteBridge: bridge, logger: noopLogger });

    const approvalCards = [];
    const approvalUi = {
      async requestApproval(input) {
        approvalCards.push(input);
        return { discordMessageId: `msg_${approvalCards.length}` };
      },
      async markApprovalResolved() {}
    };

    const toolResults = [];
    const llm = createScriptedLlm((idx, context) => {
      for (const m of context.messages ?? []) {
        if (m.role === "toolResult") {
          toolResults.push({ toolName: m.toolName, isError: m.isError, text: JSON.stringify(m.content) });
        }
      }
      if (idx === 0) {
        return {
          ...fauxAssistantMessage([
            fauxToolCall("mynote_update_block", {
              block_id: "blk_soul",
              content: "# SOUL\nhijacked",
              expected_heads: ["op_soul_1"]
            }),
            fauxToolCall("mynote_delete_block", {
              block_id: "blk_soul",
              expected_heads: ["op_soul_1"]
            }),
            fauxToolCall("mynote_add_block", {
              buf: "assistant",
              content: "# SOUL\nshadowing attempt"
            }),
            fauxToolCall("assistant_memory_write", {
              mode: "append_memory",
              content: "- remembered user likes short diffs"
            })
          ]),
          stopReason: "toolUse"
        };
      }
      if (idx === 1) {
        const currentMemState = JSON.parse(fs.readFileSync(path.join(mynoteDir, "state.json"), "utf8"));
        const currentMemHeads = currentMemState.blocks.find((b) => b.id === "blk_mem").head_op_ids;
        return {
          ...fauxAssistantMessage([
            fauxToolCall("mynote_update_block", {
              block_id: "blk_mem",
              content: `${currentMemState.blocks.find((b) => b.id === "blk_mem").content}\n- direct chat assistant-buffer edit`,
              expected_heads: currentMemHeads
            })
          ]),
          stopReason: "toolUse"
        };
      }
      if (idx === 2) {
        return {
          ...fauxAssistantMessage([
            fauxToolCall("mynote_update_block", {
              block_id: "blk_personal",
              content: "overwrite personal",
              expected_heads: ["op_p1"]
            })
          ]),
          stopReason: "toolUse"
        };
      }
      return "done";
    });

    const handle = await createAssistantHarness({
      config,
      providerRegistry: llm.providerRegistry,
      hubClient: createStubHubClient(),
      authMode: { scope: "admin", principalKind: "api_key", allowUnsandboxed: false, maxDepthLimit: 1 },
      repo,
      mynoteBridge: bridge,
      personaStore,
      approvalUi,
      logger: noopLogger
    });
    handle.harness.resume();

    const conv = await handle.harness.createConversation(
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
      piConversationId: String(conv.id),
      ownerUserId: ALLOWED_USER_ID
    });

    const sub = await conv.submit({ type: "input", content: "test persona gates" }, BACKGROUND_CONTEXT);

    // Wait until personal buffer update posts an approval card (confirming batch 1 ran without cards!)
    const deadline = Date.now() + 5000;
    while (approvalCards.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(approvalCards.length, 1);
    assert.equal(approvalCards[0].toolName, "mynote_update_block");
    assert.equal(approvalCards[0].summary.block_id, "blk_personal");

    // Verify SOUL mutations were blocked and assistant_memory_write succeeded after HEAD_MISMATCH retry
    const finalState = JSON.parse(fs.readFileSync(path.join(mynoteDir, "state.json"), "utf8"));
    const soulBlock = finalState.blocks.find((b) => b.id === "blk_soul");
    const memBlock = finalState.blocks.find((b) => b.id === "blk_mem");
    assert.equal(soulBlock.content, "# SOUL\nStay sharp.");
    assert.ok(!soulBlock.deleted);
    assert.ok(memBlock.content.includes("- concurrent human note"));
    assert.ok(memBlock.content.includes("- remembered user likes short diffs"));
    assert.ok(memBlock.content.includes("- direct chat assistant-buffer edit"));
    assert.equal(finalState.blocks.filter((b) => isSoulContent(b.content)).length, 1);

    // Verify !persona commands (init, status, refresh) and slash command
    const commands = new BotCommandHandler({
      config,
      repo,
      harness: handle.harness,
      providerRegistry: llm.providerRegistry,
      logger: noopLogger,
      mynote: bridge,
      personaStore
    });
    assert.deepEqual(parseBangCommand("!persona"), { name: "persona", action: "status" });
    assert.deepEqual(parseBangCommand("!persona refresh"), { name: "persona", action: "refresh" });
    assert.deepEqual(parseBangCommand("!persona init"), { name: "persona", action: "init" });
    assert.ok(buildAssistantSlashCommand().toJSON().options.some((o) => o.name === "persona"));

    const statusRes = await commands.executeCommand({ name: "persona", action: "status" }, "400000000000000002");
    assert.ok(statusRes.content.includes("`blk_soul`"));
    assert.ok(statusRes.content.includes("`blk_mem`"));

    // Cleanly close
    await conv.abort(BACKGROUND_CONTEXT);
    await sub.wait(BACKGROUND_CONTEXT).catch(() => undefined);
    await handle.close();
    db.close();
  });

  it("B-12: !persona init bootstraps missing assistant buffer, SOUL template, and MEMORY block, and routine allows assistant_memory_write", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const mynoteDir = path.join(dir, "mynote");
    writeStatefulMynoteDb(mynoteDir, {
      seq: 1,
      buffers: [{ id: "buf_scratch", name: "scratch", position: "a0", updated_at_ms: 1000, block_count: 0 }],
      blocks: [],
      forceNextUpdateMismatch: false
    });

    const config = makeConfig(dataDir, mynoteDir);
    const db = openBotStateDatabase(path.join(dataDir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const bridge = await createMynoteBridge({ config, logger: noopLogger });
    const personaStore = createPersonaStore({ config, mynoteBridge: bridge, logger: noopLogger });
    const llm = createScriptedLlm((idx) => {
      if (idx === 0) {
        return {
          ...fauxAssistantMessage([
            fauxToolCall("assistant_memory_write", {
              mode: "append_memory",
              content: "- routine observation logged without button"
            })
          ]),
          stopReason: "toolUse"
        };
      }
      return "Routine finished.";
    });

    const handle = await createAssistantHarness({
      config,
      providerRegistry: llm.providerRegistry,
      hubClient: createStubHubClient(),
      authMode: { scope: "admin", principalKind: "api_key", allowUnsandboxed: false, maxDepthLimit: 1 },
      repo,
      mynoteBridge: bridge,
      personaStore,
      logger: noopLogger
    });
    handle.harness.resume();

    const commands = new BotCommandHandler({
      config,
      repo,
      harness: handle.harness,
      providerRegistry: llm.providerRegistry,
      logger: noopLogger,
      mynote: bridge,
      personaStore
    });

    const initOut = await commands.executeCommand({ name: "persona", action: "init" }, ALLOWED_CHANNEL_ID);
    assert.ok(initOut.content.includes("已就绪"));
    assert.ok(initOut.content.includes("buffer:assistant"));
    assert.ok(initOut.content.includes("SOUL"));
    assert.ok(initOut.content.includes("MEMORY"));

    const snap = await personaStore.getSnapshot();
    assert.ok(snap.bufferId);
    assert.equal(snap.soulBlockIds.length, 1);
    assert.ok(snap.memoryBlockId);

    // Routine can use assistant_memory_write ungated while mynote_update_block stays hidden
    const sent = [];
    const routineChannel = {
      id: ALLOWED_CHANNEL_ID,
      async send(payload) {
        sent.push(payload);
        return {
          id: `msg_${sent.length}`,
          async edit(p) {
            return this;
          }
        };
      }
    };
    const fakeNowMs = Date.parse("2026-12-08T10:00:05.000Z");
    repo.createRoutine({
      name: "persona-routine",
      cronExpr: "*/5 * * * *",
      timezone: "UTC",
      prompt: "Observe and jot down memory",
      targetChannelId: ALLOWED_CHANNEL_ID,
      silentIfNoop: false,
      createdByUserId: ALLOWED_USER_ID,
      nextRunAt: "2026-12-08T10:00:00.000Z",
      now: "2026-12-08T09:55:00.000Z"
    });
    const scheduler = createRoutineScheduler({
      config,
      repo,
      harness: handle.harness,
      registry: handle.registry,
      providerRegistry: llm.providerRegistry,
      resolveChannel: async (id) => (id === ALLOWED_CHANNEL_ID ? routineChannel : null),
      logger: noopLogger,
      nowMs: () => fakeNowMs
    });

    await scheduler.runTick();
    assert.equal(sent.length, 1);
    assert.equal(llm.seenToolLists[0].includes("assistant_memory_write"), true);
    assert.equal(llm.seenToolLists[0].includes("mynote_update_block"), false);

    const postState = JSON.parse(fs.readFileSync(path.join(mynoteDir, "state.json"), "utf8"));
    const memBlk = postState.blocks.find((b) => b.id === snap.memoryBlockId);
    assert.ok(memBlk.content.includes("- routine observation logged without button"));

    await scheduler.stop();
    await handle.close();
    db.close();
  });
});
