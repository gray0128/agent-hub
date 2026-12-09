import "./helpers/ts-loader.mjs";

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
import { DatabaseSync } from "node:sqlite";

const { parseConfig, ConfigError } = await import("../src/config.ts");
const { BotStateRepo } = await import("../src/db/repo.ts");
const { BOT_STATE_SCHEMA_VERSION, openBotStateDatabase } = await import("../src/db/schema.ts");
const { createAssistantHarness } = await import("../src/agent/harness.ts");
const { createMynoteBridge } = await import("../src/mynote/client.ts");
const {
  AHUB_ROUTINE_SCHEMA,
  parseRoutineMarkdownBlock,
  serializeRoutineMarkdownBlock,
  toggleRoutineBlockEnabled
} = await import("../src/routines/mynote-codec.ts");
const { createRoutineSyncStore } = await import("../src/routines/mynote-sync.ts");
const { BotCommandHandler, buildAssistantSlashCommand, parseBangCommand } = await import(
  "../src/discord/commands.ts"
);
const { createDiscordBridge } = await import("../src/discord/bridge.ts");
const { decodeCustomId, encodeCustomId } = await import("../src/discord/custom-id.ts");

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FAKE_MYNOTE_BIN = path.resolve(TEST_DIR, "helpers/fake-mynote.mjs");
const PLUGIN_DIR = path.resolve(TEST_DIR, "../mynote-plugin/ahub-routines");
const PLUGIN_MAIN_PY = path.join(PLUGIN_DIR, "main.py");

const ALLOWED_USER_ID = "200000000000000001";
const OTHER_USER_ID = "200000000000000099";
const ALLOWED_GUILD_ID = "300000000000000001";
const ALLOWED_CHANNEL_ID = "400000000000000001";
const BOT_USER_ID = "100000000000000001";

const noopLogger = {
  info() {},
  warn() {},
  error() {}
};

const tempDirs = [];
function makeTempDir(prefix = "ahub-rtn-mynote-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

function readStatefulMynoteState(mynoteDir) {
  return JSON.parse(fs.readFileSync(path.join(mynoteDir, "state.json"), "utf8"));
}

function readInvocations(mynoteDir) {
  const file = path.join(mynoteDir, "invocations.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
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
    MYNOTE_ROUTINES_BUFFER: "routines",
    MYNOTE_ROUTINES_SYNC_INTERVAL_SEC: "60",
    ...overrides
  });
}

function createScriptedLlm(handler) {
  let callIndex = 0;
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
    const idx = callIndex++;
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
    models,
    refreshOmc: async () => ({ ok: true, count: 0 }),
    listAvailableModels: () => modelsDef,
    hasModel: (p, id) => p === "mock" && id === "mock-main",
    resolveModelSpec: (spec) => ({
      provider: spec?.provider || "mock",
      modelId: spec?.modelId || "mock-main"
    })
  };
}

function createStubHubClient() {
  return {
    async getAuthMe() {
      return { scope: "admin", principalKind: "api_key", allowUnsandboxed: true, maxDepthLimit: 1 };
    },
    async listNodes() {
      return [];
    },
    async listRuns() {
      return [];
    },
    async getRun() {
      throw new Error("not used");
    },
    async getRunEvents() {
      return { events: [], next_seq: 0 };
    },
    async createRun() {
      throw new Error("not used");
    },
    async cancelRun() {
      throw new Error("not used");
    },
    async listThreads() {
      return [];
    },
    async forkThread() {
      throw new Error("not used");
    },
    async listNativeEvents() {
      return { events: [], open_interaction_count: 0 };
    },
    async ackNativeEvent() {
      throw new Error("not used");
    }
  };
}

function makeFakeDiscordChannel(sentMessages) {
  return {
    id: ALLOWED_CHANNEL_ID,
    guildId: ALLOWED_GUILD_ID,
    parentId: null,
    isThread: () => false,
    async send(payload) {
      const id = `msg_${sentMessages.length + 1}`;
      sentMessages.push({ id, ...payload });
      return {
        id,
        async edit(editPayload) {
          return { id, ...editPayload };
        }
      };
    },
    messages: {
      async fetch(id) {
        const found = sentMessages.find((m) => m.id === id);
        if (!found) return null;
        return {
          id,
          async edit(editPayload) {
            Object.assign(found, editPayload);
            return this;
          }
        };
      }
    }
  };
}

function callPythonPlugin(requests, env = {}) {
  const res = spawnSync("python3", [PLUGIN_MAIN_PY], {
    input: requests.map((r) => JSON.stringify(r)).join("\n") + "\n",
    encoding: "utf8",
    env: {
      ...process.env,
      ...env
    }
  });
  assert.equal(res.status, 0, `python3 failed: ${res.stderr}`);
  const lines = res.stdout.trim().split("\n").filter(Boolean);
  return lines.map((line) => JSON.parse(line));
}

describe("RFC-0005 v1.2: my-note routines SSOT & ahub-routines plugin", () => {
  it("B-17: codec round-trip, validation, ignore plain notes, incremental skip, rename preservation & safe deletion", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "bot-data");
    const mynoteDir = path.join(dir, "mynote");
    const config = makeConfig(dataDir, mynoteDir);
    const providerRegistry = createScriptedLlm(() => fauxAssistantMessage("ok"));

    // 1. Plain note ignored
    assert.deepEqual(
      parseRoutineMarkdownBlock("# Routines Buffer\nHuman notes only.", { config, providerRegistry }),
      { kind: "ignored" }
    );

    // 2. Unknown key / <5m cron / empty prompt rejected
    const badKey = parseRoutineMarkdownBlock(
      "---\nschema: ahub-routine/v1\nname: bad\ncron: \"0 9 * * *\"\nunknown_x: 1\n---\nhi\n",
      { config, providerRegistry }
    );
    assert.equal(badKey.kind, "invalid");
    assert.match(badKey.error, /Unknown frontmatter key/);

    const badFreq = parseRoutineMarkdownBlock(
      "---\nschema: ahub-routine/v1\nname: fast\ncron: \"* * * * *\"\n---\nhi\n",
      { config, providerRegistry }
    );
    assert.equal(badFreq.kind, "invalid");
    assert.match(badFreq.error, /at least 5 minutes/);

    const emptyBody = parseRoutineMarkdownBlock(
      "---\nschema: ahub-routine/v1\nname: empty\ncron: \"0 9 * * *\"\n---\n   \n",
      { config, providerRegistry }
    );
    assert.equal(emptyBody.kind, "invalid");

    // 3. Round-trip serialization
    const spec = {
      name: "morning-check",
      cronExpr: "0 9 * * 1-5",
      timezone: "Asia/Shanghai",
      prompt: "检查昨晚失败的任务\n并输出总结。",
      targetChannelId: ALLOWED_CHANNEL_ID,
      enabled: true,
      policy: "read_only",
      deliveryMode: "thread",
      silentIfNoop: true,
      respectQuietHours: true,
      missedPolicy: "skip",
      pinnedNodeId: null,
      pinnedWorkdir: null,
      pinnedAgent: null,
      modelProvider: "mock",
      modelId: "mock-main",
      thinkingLevel: "high"
    };
    const serialized = serializeRoutineMarkdownBlock(spec);
    const reparsed = parseRoutineMarkdownBlock(serialized, { config, providerRegistry });
    assert.equal(reparsed.kind, "routine");
    assert.deepEqual(reparsed.spec, spec);
    assert.equal(toggleRoutineBlockEnabled(serialized, false)?.includes("enabled: false"), true);

    // 4. Incremental sync, rename preservation, once reminder protection
    writeStatefulMynoteDb(mynoteDir, {
      seq: 20,
      buffers: [
        { id: "buf_routines", name: "routines", position: "a0", updated_at_ms: 1000, block_count: 2 }
      ],
      blocks: [
        {
          id: "blk_readme",
          buffer_id: "buf_routines",
          buffer_name: "routines",
          lang: "markdown",
          is_locked: false,
          redacted: false,
          head_op_ids: ["op_readme_1"],
          content: "# 说明\n这个笔记本用于存放定期巡检任务。",
          updated_at_ms: 1000
        },
        {
          id: "blk_r1",
          buffer_id: "buf_routines",
          buffer_name: "routines",
          lang: "markdown",
          is_locked: false,
          redacted: false,
          head_op_ids: ["op_r1_1"],
          content: serialized,
          updated_at_ms: 1000
        }
      ]
    });

    const db = openBotStateDatabase(path.join(dataDir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    // Pre-existing one-shot reminder & unbound local routine must NOT be deleted by sync
    const onceRow = repo.createRoutine({
      name: "one-shot-keep",
      cronExpr: "@once",
      timezone: "Asia/Shanghai",
      prompt: "remind me",
      targetChannelId: ALLOWED_CHANNEL_ID,
      scheduleKind: "once",
      runAt: "2026-12-10T09:00:00Z",
      createdByUserId: ALLOWED_USER_ID,
      nextRunAt: "2026-12-10T09:00:00Z"
    });
    const unboundLocal = repo.createRoutine({
      name: "local-legacy-keep",
      cronExpr: "0 10 * * *",
      timezone: "Asia/Shanghai",
      prompt: "legacy",
      targetChannelId: ALLOWED_CHANNEL_ID,
      createdByUserId: ALLOWED_USER_ID,
      nextRunAt: "2026-12-10T10:00:00Z"
    });

    const mynoteBridge = await createMynoteBridge({ config, logger: noopLogger });
    let reloadCount = 0;
    const syncStore = createRoutineSyncStore({
      config,
      repo,
      mynoteBridge,
      providerRegistry,
      onRoutinesChanged: () => {
        reloadCount += 1;
      },
      logger: noopLogger
    });

    const res1 = await syncStore.syncNow({ forcePull: true, reason: "test_1" });
    assert.equal(res1.ok, true);
    assert.equal(res1.createdCount, 1);
    assert.equal(reloadCount, 1);

    const synced1 = repo.getRoutineByMynoteBlockId("blk_r1");
    assert.ok(synced1);
    assert.equal(synced1.name, "morning-check");
    assert.equal(synced1.sync_status, "synced");

    // Seed run history under synced1.id
    const claimed = repo.tryClaimRoutineSlot({
      routineId: synced1.id,
      slotKey: "20261209T0900",
      piConversationId: "99",
      nextRunAt: "2026-12-10T09:00:00Z"
    });
    assert.equal(claimed.claimed, true);
    repo.finishRoutineRun({
      routineRunId: claimed.routineRun.id,
      routineId: synced1.id,
      status: "ok"
    });

    // Second sync with unchanged heads must skip block get on blk_r1!
    const invBefore = readInvocations(mynoteDir).length;
    const res2 = await syncStore.syncNow({ forcePull: true, reason: "test_2" });
    assert.equal(res2.unchangedCount, 1);
    const invAfter = readInvocations(mynoteDir).slice(invBefore);
    const blockGetCallsForR1 = invAfter.filter(
      (i) => i.positional[0] === "block" && i.positional[1] === "get" && i.positional[2] === "blk_r1"
    );
    assert.equal(blockGetCallsForR1.length, 0);

    // Rename block in my-note -> preserves routine.id & bot_routine_runs history!
    const st = readStatefulMynoteState(mynoteDir);
    st.blocks[1].head_op_ids = ["op_r1_2"];
    st.blocks[1].content = serializeRoutineMarkdownBlock({
      ...spec,
      name: "morning-check-renamed"
    });
    fs.writeFileSync(path.join(mynoteDir, "state.json"), JSON.stringify(st, null, 2));

    const res3 = await syncStore.syncNow({ forcePull: true, reason: "test_3" });
    assert.equal(res3.updatedCount, 1);
    const syncedRenamed = repo.getRoutineByMynoteBlockId("blk_r1");
    assert.equal(syncedRenamed?.id, synced1.id);
    assert.equal(syncedRenamed?.name, "morning-check-renamed");
    assert.equal(repo.listRoutineRuns(synced1.id).length, 1);

    // Delete block in my-note -> deletes syncedRenamed, preserves onceRow & unboundLocal
    const st2 = readStatefulMynoteState(mynoteDir);
    st2.blocks = st2.blocks.filter((b) => b.id !== "blk_r1");
    fs.writeFileSync(path.join(mynoteDir, "state.json"), JSON.stringify(st2, null, 2));

    const res4 = await syncStore.syncNow({ forcePull: true, reason: "test_4" });
    assert.equal(res4.deletedCount, 1);
    assert.equal(repo.getRoutineById(synced1.id), undefined);
    assert.ok(repo.getRoutineById(onceRow.id));
    assert.ok(repo.getRoutineById(unboundLocal.id));
    db.close();
  });

  it("B-18 & MG-B13: Fail-Closed LKG on offline pull, conflict, locked block, invalid syntax, duplicate names, and deduplicated alerts", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "bot-data");
    const mynoteDir = path.join(dir, "mynote");
    const config = makeConfig(dataDir, mynoteDir);
    const providerRegistry = createScriptedLlm(() => fauxAssistantMessage("ok"));

    const validContent = serializeRoutineMarkdownBlock({
      name: "lkg-task",
      cronExpr: "0 9 * * *",
      timezone: "Asia/Shanghai",
      prompt: "LKG prompt body",
      targetChannelId: ALLOWED_CHANNEL_ID,
      enabled: true,
      policy: "read_only",
      deliveryMode: "thread",
      silentIfNoop: true,
      respectQuietHours: true,
      missedPolicy: "skip",
      pinnedNodeId: null,
      pinnedWorkdir: null,
      pinnedAgent: null,
      modelProvider: null,
      modelId: null,
      thinkingLevel: null
    });

    writeStatefulMynoteDb(mynoteDir, {
      seq: 30,
      buffers: [{ id: "buf_routines", name: "routines", position: "a0", updated_at_ms: 1000, block_count: 1 }],
      blocks: [
        {
          id: "blk_lkg",
          buffer_id: "buf_routines",
          buffer_name: "routines",
          lang: "markdown",
          is_locked: false,
          redacted: false,
          head_op_ids: ["op_1"],
          content: validContent,
          updated_at_ms: 1000
        }
      ]
    });

    const db = openBotStateDatabase(path.join(dataDir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const sentMessages = [];
    const channel = makeFakeDiscordChannel(sentMessages);
    const mynoteBridge = await createMynoteBridge({ config, logger: noopLogger });
    const syncStore = createRoutineSyncStore({
      config,
      repo,
      mynoteBridge,
      providerRegistry,
      resolveChannel: async () => channel,
      logger: noopLogger
    });

    await syncStore.syncNow({ forcePull: true, reason: "seed" });
    const baseline = repo.getRoutineByMynoteBlockId("blk_lkg");
    assert.ok(baseline?.enabled);

    // 1. Network pull offline -> Fail-Closed keeps LKG enabled and emits 1 deduplicated alert
    fs.writeFileSync(path.join(mynoteDir, "sync_mode.txt"), "offline", "utf8");
    const off1 = await syncStore.syncNow({ forcePull: true, reason: "offline_1" });
    assert.equal(off1.ok, false);
    assert.equal(repo.getRoutineById(baseline.id)?.enabled, true);
    assert.equal(sentMessages.length, 1);

    await syncStore.syncNow({ forcePull: true, reason: "offline_2" });
    assert.equal(sentMessages.length, 1, "same error must be deduplicated");

    fs.rmSync(path.join(mynoteDir, "sync_mode.txt"));

    // 2. Broken syntax -> preserves LKG prompt/cron/enabled, marks sync_status='error'
    const st = readStatefulMynoteState(mynoteDir);
    st.blocks[0].head_op_ids = ["op_2"];
    st.blocks[0].content = "---\nschema: ahub-routine/v1\nname: lkg-task\ncron: \"* * * * *\"\n---\nbad";
    fs.writeFileSync(path.join(mynoteDir, "state.json"), JSON.stringify(st, null, 2));

    await syncStore.syncNow({ forcePull: true, reason: "bad_syntax" });
    const afterBad = repo.getRoutineById(baseline.id);
    assert.equal(afterBad?.enabled, true);
    assert.equal(afterBad?.cron_expr, "0 9 * * *");
    assert.equal(afterBad?.prompt, "LKG prompt body");
    assert.equal(afterBad?.sync_status, "error");
    assert.equal(sentMessages.length, 2);

    // 3. Multi-leaf conflict -> marks sync_status='conflict', keeps LKG enabled
    st.blocks[0].head_op_ids = ["op_2a", "op_2b"];
    fs.writeFileSync(path.join(mynoteDir, "state.json"), JSON.stringify(st, null, 2));

    await syncStore.syncNow({ forcePull: true, reason: "conflict" });
    const afterConflict = repo.getRoutineById(baseline.id);
    assert.equal(afterConflict?.enabled, true);
    assert.equal(afterConflict?.sync_status, "conflict");
    assert.equal(sentMessages.length, 3);

    // 4. Duplicate name collision -> keeps LKG, emits 1 dedup alert
    st.blocks[0].head_op_ids = ["op_3"];
    st.blocks[0].content = validContent;
    st.blocks.push({
      id: "blk_dup",
      buffer_id: "buf_routines",
      buffer_name: "routines",
      lang: "markdown",
      is_locked: false,
      redacted: false,
      head_op_ids: ["op_dup_1"],
      content: validContent,
      updated_at_ms: 1001
    });
    fs.writeFileSync(path.join(mynoteDir, "state.json"), JSON.stringify(st, null, 2));

    await syncStore.syncNow({ forcePull: true, reason: "dup" });
    assert.equal(repo.getRoutineById(baseline.id)?.enabled, true);
    assert.equal(repo.getRoutineByMynoteBlockId("blk_dup"), undefined);
    assert.equal(sentMessages.length, 4);

    // 5. Locked block -> preserves LKG
    st.blocks = [
      {
        id: "blk_lkg",
        buffer_id: "buf_routines",
        buffer_name: "routines",
        lang: "markdown",
        is_locked: true,
        redacted: true,
        head_op_ids: ["op_4"],
        content: "",
        updated_at_ms: 1002
      }
    ];
    fs.writeFileSync(path.join(mynoteDir, "state.json"), JSON.stringify(st, null, 2));
    await syncStore.syncNow({ forcePull: true, reason: "locked" });
    assert.equal(repo.getRoutineById(baseline.id)?.enabled, true);
    assert.equal(repo.getRoutineById(baseline.id)?.sync_status, "error");
    db.close();
  });

  it("B-19 & MG-B11 & MG-B12: buffer separation, ROUTINES_PROTECTED raw tool block, and pinned_dispatch fingerprint button gate", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "bot-data");
    const mynoteDir = path.join(dir, "mynote");

    // 1. Config rejects MYNOTE_ROUTINES_BUFFER === MYNOTE_ASSISTANT_BUFFER
    assert.throws(
      () => makeConfig(dataDir, mynoteDir, { MYNOTE_ROUTINES_BUFFER: "assistant" }),
      (err) => err instanceof ConfigError && err.field === "MYNOTE_ROUTINES_BUFFER"
    );

    const config = makeConfig(dataDir, mynoteDir);
    const pinnedContent = serializeRoutineMarkdownBlock({
      name: "pinned-nightly",
      cronExpr: "0 2 * * *",
      timezone: "Asia/Shanghai",
      prompt: "在 macmini 上跑只读检查。",
      targetChannelId: ALLOWED_CHANNEL_ID,
      enabled: true,
      policy: "pinned_dispatch",
      deliveryMode: "thread",
      silentIfNoop: true,
      respectQuietHours: true,
      missedPolicy: "skip",
      pinnedNodeId: "macmini",
      pinnedWorkdir: "~/workspace/demo",
      pinnedAgent: "codex",
      modelProvider: null,
      modelId: null,
      thinkingLevel: null
    });

    writeStatefulMynoteDb(mynoteDir, {
      seq: 40,
      buffers: [
        { id: "buf_assistant", name: "assistant", position: "a0", updated_at_ms: 1000, block_count: 0 },
        { id: "buf_routines", name: "routines", position: "a1", updated_at_ms: 1000, block_count: 1 }
      ],
      blocks: [
        {
          id: "blk_pinned",
          buffer_id: "buf_routines",
          buffer_name: "routines",
          lang: "markdown",
          is_locked: false,
          redacted: false,
          head_op_ids: ["op_p1"],
          content: pinnedContent,
          updated_at_ms: 1000
        }
      ]
    });

    const db = openBotStateDatabase(path.join(dataDir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const sentMessages = [];
    const channel = makeFakeDiscordChannel(sentMessages);
    const mynoteBridge = await createMynoteBridge({ config, logger: noopLogger });

    const blockedMessages = [];
    const providerRegistry = createScriptedLlm((idx, context) => {
      if (idx === 0) {
        return {
          ...fauxAssistantMessage([fauxToolCall("mynote_add_block", { buf: "routines", content: "hacked" })]),
          stopReason: "toolUse"
        };
      }
      if (idx === 1) {
        blockedMessages.push(JSON.stringify(context.messages.at(-1)));
        return {
          ...fauxAssistantMessage([
            fauxToolCall("mynote_update_block", {
              block_id: "blk_pinned",
              content: "hacked",
              expected_heads: ["op_p1"]
            })
          ]),
          stopReason: "toolUse"
        };
      }
      if (idx === 2) {
        blockedMessages.push(JSON.stringify(context.messages.at(-1)));
        return {
          ...fauxAssistantMessage([
            fauxToolCall("mynote_ext_run", {
              plugin_id: "ahub-routines",
              action_id: "toggle-routine",
              block_id: "blk_pinned",
              expected_heads: ["op_p1"]
            })
          ]),
          stopReason: "toolUse"
        };
      }
      blockedMessages.push(JSON.stringify(context.messages.at(-1)));
      return "all blocked";
    });

    let reloaded = 0;
    const syncStore = createRoutineSyncStore({
      config,
      repo,
      mynoteBridge,
      providerRegistry,
      resolveChannel: async () => channel,
      onRoutinesChanged: () => {
        reloaded += 1;
      },
      logger: noopLogger
    });

    // 2. Sync pinned_dispatch from my-note -> MUST stay enabled=0, sync_status='pending_approval' and send approval card
    const syncRes = await syncStore.syncNow({ forcePull: true, reason: "pinned_test" });
    assert.equal(syncRes.pendingApprovalCount, 1);
    const pendingRow = repo.getRoutineByMynoteBlockId("blk_pinned");
    assert.ok(pendingRow);
    assert.equal(pendingRow.enabled, false);
    assert.equal(pendingRow.sync_status, "pending_approval");
    assert.ok(pendingRow.pending_approval_id);
    assert.equal(sentMessages.length, 1);
    const approveCustomId = sentMessages[0].components[0].components[0].data.custom_id;
    const decodedApprove = decodeCustomId(approveCustomId);
    assert.equal(decodedApprove?.action, "approve_rtn_fp");

    // 3. Raw mynote_* writes against routines buffer MUST be hard-blocked by ROUTINES_PROTECTED
    const harnessHandle = await createAssistantHarness({
      config,
      providerRegistry,
      hubClient: createStubHubClient(),
      authMode: { scope: "admin", principalKind: "api_key", allowUnsandboxed: true, maxDepthLimit: 1 },
      repo,
      mynoteBridge,
      routineSync: syncStore,
      approvalUi: {
        async requestApproval() {
          throw new Error("should not reach approval card when ROUTINES_PROTECTED blocks");
        },
        async markApprovalResolved() {}
      },
      logger: noopLogger
    });
    harnessHandle.harness.resume();
    try {
      const conv = await harnessHandle.harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: { model: { provider: "mock", modelId: "mock-main" }, thinkingLevel: "medium" }
        },
        BACKGROUND_CONTEXT
      );
      const sub = await conv.submit({ type: "input", content: "try bypass", requestId: "t1" }, BACKGROUND_CONTEXT);
      const settled = await sub.wait(BACKGROUND_CONTEXT);
      assert.equal(settled.status, "done");
      assert.equal(blockedMessages.length, 3);
      for (const msg of blockedMessages) {
        assert.match(msg, /ROUTINES_PROTECTED/);
      }
      assert.equal(readStatefulMynoteState(mynoteDir).blocks.length, 1);
    } finally {
      await harnessHandle.close();
    }

    // 4. Unauthorized user click on pinned approval button is rejected
    let unauthorizedReply = null;
    await syncStore.resolvePinnedApprovalButton(
      {
        channelId: ALLOWED_CHANNEL_ID,
        user: { id: OTHER_USER_ID },
        async reply(opts) {
          unauthorizedReply = opts.content;
        },
        async update() {
          throw new Error("must not update");
        }
      },
      decodedApprove
    );
    assert.match(unauthorizedReply, /未授权/);
    assert.equal(repo.getRoutineById(pendingRow.id)?.enabled, false);

    // 5. Authorized user click approves & enables atomically
    let approvedUpdate = null;
    await syncStore.resolvePinnedApprovalButton(
      {
        channelId: ALLOWED_CHANNEL_ID,
        user: { id: ALLOWED_USER_ID },
        async reply() {
          throw new Error("unexpected reply");
        },
        async update(opts) {
          approvedUpdate = opts.content;
        }
      },
      decodedApprove
    );
    assert.match(approvedUpdate, /已批准/);
    const approvedRow = repo.getRoutineById(pendingRow.id);
    assert.equal(approvedRow?.enabled, true);
    assert.equal(approvedRow?.sync_status, "synced");
    assert.equal(approvedRow?.approved_pinned_fingerprint, pendingRow.pending_pinned_fingerprint);
    assert.ok(reloaded >= 1);

    // Re-sync with unchanged approved fingerprint stays enabled without re-prompting
    const msgCountBefore = sentMessages.length;
    await syncStore.syncNow({ forcePull: true, reason: "post_approve" });
    assert.equal(sentMessages.length, msgCountBefore);
    assert.equal(repo.getRoutineById(pendingRow.id)?.enabled, true);

    // 6. Changing prompt invalidates fingerprint -> back to pending_approval; Deny stays denied without re-prompt
    const st = readStatefulMynoteState(mynoteDir);
    st.blocks[0].head_op_ids = ["op_p2"];
    st.blocks[0].content = serializeRoutineMarkdownBlock({
      name: "pinned-nightly",
      cronExpr: "0 2 * * *",
      timezone: "Asia/Shanghai",
      prompt: "CHANGED PROMPT TO RUN EXTRA COMMANDS",
      targetChannelId: ALLOWED_CHANNEL_ID,
      enabled: true,
      policy: "pinned_dispatch",
      deliveryMode: "thread",
      silentIfNoop: true,
      respectQuietHours: true,
      missedPolicy: "skip",
      pinnedNodeId: "macmini",
      pinnedWorkdir: "~/workspace/demo",
      pinnedAgent: "codex",
      modelProvider: null,
      modelId: null,
      thinkingLevel: null
    });
    fs.writeFileSync(path.join(mynoteDir, "state.json"), JSON.stringify(st, null, 2));

    await syncStore.syncNow({ forcePull: true, reason: "prompt_changed" });
    const rePending = repo.getRoutineById(pendingRow.id);
    assert.equal(rePending?.enabled, false);
    assert.equal(rePending?.sync_status, "pending_approval");
    assert.equal(sentMessages.length, msgCountBefore + 1);

    const denyDecoded = decodeCustomId(sentMessages.at(-1).components[0].components[1].data.custom_id);
    assert.equal(denyDecoded?.action, "deny_rtn_fp");
    await syncStore.resolvePinnedApprovalButton(
      {
        channelId: ALLOWED_CHANNEL_ID,
        user: { id: ALLOWED_USER_ID },
        async reply() {},
        async update() {}
      },
      denyDecoded
    );
    assert.equal(repo.getRoutineById(pendingRow.id)?.sync_status, "denied");
    assert.equal(repo.getRoutineById(pendingRow.id)?.enabled, false);

    // Next poll with same denied fingerprint must NOT spam another card
    await syncStore.syncNow({ forcePull: true, reason: "after_deny" });
    assert.equal(sentMessages.length, msgCountBefore + 1);
    db.close();
  });

  it("B-20: SQLite v2->v3 lossless migration, Discord write-through with HEAD_MISMATCH retry, and !routines init/sync", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "bot-data");
    const mynoteDir = path.join(dir, "mynote");
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, "bot-state.sqlite");

    // 1. Seed a realistic v2 SQLite database
    const v2 = new DatabaseSync(dbPath);
    v2.exec(`
      CREATE TABLE bot_threads (
        discord_channel_id TEXT PRIMARY KEY, guild_id TEXT, parent_channel_id TEXT,
        pi_conversation_id TEXT NOT NULL UNIQUE, owner_user_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'chat', routine_id TEXT, proactive_source TEXT,
        upgraded_to_chat_at TEXT, pending_context_note TEXT, model_provider TEXT,
        model_id TEXT, thinking_level TEXT, last_discord_message_id TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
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
        schedule_kind TEXT NOT NULL DEFAULT 'cron', run_at TEXT, delivery_mode TEXT NOT NULL DEFAULT 'thread',
        silent_if_noop INTEGER NOT NULL DEFAULT 1, respect_quiet_hours INTEGER NOT NULL DEFAULT 1,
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
      CREATE TABLE bot_proactive_events (
        id TEXT PRIMARY KEY, dedup_key TEXT NOT NULL UNIQUE, source TEXT NOT NULL, entity_key TEXT NOT NULL,
        day_key TEXT NOT NULL, urgent INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL,
        suppress_reason TEXT NOT NULL DEFAULT '', pi_conversation_id TEXT, discord_channel_id TEXT,
        discord_message_id TEXT, error_message TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, finished_at TEXT
      );
      INSERT INTO bot_routines VALUES (
        'rtn_legacy_1', 'legacy-cron', '0 8 * * *', 'Asia/Shanghai', 'check status', '${ALLOWED_CHANNEL_ID}',
        1, 'read_only', 'cron', NULL, 'thread', 1, 1, NULL, NULL, NULL, NULL, NULL, NULL,
        'skip', '${ALLOWED_USER_ID}', NULL, NULL, NULL, '2026-12-09T00:00:00Z', 't0', 't0'
      );
      PRAGMA user_version = 2;
    `);
    v2.close();

    const db = openBotStateDatabase(dbPath);
    assert.equal(db.prepare("PRAGMA user_version;").get().user_version, BOT_STATE_SCHEMA_VERSION);
    assert.equal(db.prepare("PRAGMA integrity_check;").get().integrity_check, "ok");

    const repo = new BotStateRepo(db);
    const legacy = repo.getRoutineById("rtn_legacy_1");
    assert.equal(legacy?.sync_status, "local");
    assert.equal(legacy?.mynote_block_id, null);

    // 2. Initialize stateful mynote without routines buffer yet; run !routines init
    writeStatefulMynoteDb(mynoteDir, {
      seq: 50,
      buffers: [{ id: "buf_scratch", name: "scratch", position: "a0", updated_at_ms: 1000, block_count: 0 }],
      blocks: [],
      forceNextUpdateMismatch: false
    });

    const config = makeConfig(dataDir, mynoteDir);
    const providerRegistry = createScriptedLlm((idx) => {
      if (idx === 0) {
        return {
          ...fauxAssistantMessage([
            fauxToolCall("schedule_routine", {
              name: "discord-created",
              cron_expr: "*/15 * * * *",
              prompt: "Check hub nodes every 15 minutes",
              policy: "pinned_dispatch",
              pinned_node_id: "macmini",
              pinned_workdir: "~/workspace/demo",
              pinned_agent: "codex"
            })
          ]),
          stopReason: "toolUse"
        };
      }
      if (idx === 1) {
        return {
          ...fauxAssistantMessage([
            fauxToolCall("toggle_routine", { routine: "discord-created", enabled: false })
          ]),
          stopReason: "toolUse"
        };
      }
      if (idx === 2) {
        return {
          ...fauxAssistantMessage([
            fauxToolCall("delete_routine", { routine: "discord-created" })
          ]),
          stopReason: "toolUse"
        };
      }
      return "done";
    });

    const mynoteBridge = await createMynoteBridge({ config, logger: noopLogger });
    const syncStore = createRoutineSyncStore({
      config,
      repo,
      mynoteBridge,
      providerRegistry,
      logger: noopLogger
    });

    const cmdHandler = new BotCommandHandler({
      config,
      repo,
      harness: /** @type {any} */ ({}),
      providerRegistry,
      logger: noopLogger,
      routineSync: syncStore
    });

    // Test bang & slash parsing for !routines sync / init
    assert.deepEqual(parseBangCommand("!routines"), { name: "routines", action: "list" });
    assert.deepEqual(parseBangCommand("!routines sync"), { name: "routines", action: "sync" });
    assert.deepEqual(parseBangCommand("!routines init"), { name: "routines", action: "init" });
    assert.ok(buildAssistantSlashCommand().toJSON().options.find((o) => o.name === "routines"));

    const initOut = await cmdHandler.executeCommand({ name: "routines", action: "init" }, ALLOWED_CHANNEL_ID);
    assert.match(initOut.content, /legacy-cron/);
    const migrated = repo.getRoutineById("rtn_legacy_1");
    assert.ok(migrated?.mynote_block_id);
    assert.equal(migrated?.sync_status, "synced");

    // 3. Discord tool write-through: schedule_routine -> toggle_routine (with HEAD_MISMATCH) -> delete_routine
    const approvalRequests = [];
    const harnessHandle = await createAssistantHarness({
      config,
      providerRegistry,
      hubClient: createStubHubClient(),
      authMode: { scope: "admin", principalKind: "api_key", allowUnsandboxed: true, maxDepthLimit: 1 },
      repo,
      mynoteBridge,
      routineSync: syncStore,
      approvalUi: {
        async requestApproval(input) {
          approvalRequests.push(input);
          return { discordMessageId: `ap_msg_${approvalRequests.length}` };
        },
        async markApprovalResolved() {}
      },
      logger: noopLogger
    });
    harnessHandle.harness.resume();
    try {
      const conv = await harnessHandle.harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: { model: { provider: "mock", modelId: "mock-main" }, thinkingLevel: "medium" }
        },
        BACKGROUND_CONTEXT
      );
      repo.upsertChatThread({
        discordChannelId: ALLOWED_CHANNEL_ID,
        guildId: ALLOWED_GUILD_ID,
        parentChannelId: null,
        piConversationId: String(conv.id),
        ownerUserId: ALLOWED_USER_ID
      });

      const sub = await conv.submit(
        { type: "input", content: "create, pause, delete routine", requestId: "wt-1" },
        BACKGROUND_CONTEXT
      );

      // Step 3a: approve schedule_routine
      for (let i = 0; i < 40 && approvalRequests.length < 1; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(approvalRequests.length, 1);
      assert.equal(approvalRequests[0].toolName, "schedule_routine");
      const { handleApprovalButtonInteraction } = await import("../src/agent/approval-gate.ts");
      await handleApprovalButtonInteraction(
        {
          config,
          repo,
          harness: harnessHandle.harness,
          ui: { async requestApproval() { return { discordMessageId: null }; }, async markApprovalResolved() {} },
          logger: noopLogger
        },
        { customId: encodeCustomId({ action: "approve", approvalId: approvalRequests[0].approvalId }), channelId: ALLOWED_CHANNEL_ID, user: { id: ALLOWED_USER_ID }, async reply() {}, async update() {} },
        { action: "approve", approvalId: approvalRequests[0].approvalId }
      );

      // Wait for toggle_routine approval card, and arm HEAD_MISMATCH before approving it!
      for (let i = 0; i < 60 && approvalRequests.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(approvalRequests.length, 2);
      assert.equal(approvalRequests[1].toolName, "toggle_routine");
      const createdRow = repo.getRoutineByName("discord-created");
      assert.ok(createdRow?.mynote_block_id);
      assert.ok(createdRow?.approved_pinned_fingerprint);

      const stMismatch = readStatefulMynoteState(mynoteDir);
      stMismatch.forceNextUpdateMismatch = true;
      fs.writeFileSync(path.join(mynoteDir, "state.json"), JSON.stringify(stMismatch, null, 2));

      await handleApprovalButtonInteraction(
        {
          config,
          repo,
          harness: harnessHandle.harness,
          ui: { async requestApproval() { return { discordMessageId: null }; }, async markApprovalResolved() {} },
          logger: noopLogger
        },
        { customId: encodeCustomId({ action: "approve", approvalId: approvalRequests[1].approvalId }), channelId: ALLOWED_CHANNEL_ID, user: { id: ALLOWED_USER_ID }, async reply() {}, async update() {} },
        { action: "approve", approvalId: approvalRequests[1].approvalId }
      );

      // Wait for delete_routine approval card
      for (let i = 0; i < 60 && approvalRequests.length < 3; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(approvalRequests.length, 3);
      assert.equal(approvalRequests[2].toolName, "delete_routine");
      assert.equal(repo.getRoutineByName("discord-created")?.enabled, false);

      await handleApprovalButtonInteraction(
        {
          config,
          repo,
          harness: harnessHandle.harness,
          ui: { async requestApproval() { return { discordMessageId: null }; }, async markApprovalResolved() {} },
          logger: noopLogger
        },
        { customId: encodeCustomId({ action: "approve", approvalId: approvalRequests[2].approvalId }), channelId: ALLOWED_CHANNEL_ID, user: { id: ALLOWED_USER_ID }, async reply() {}, async update() {} },
        { action: "approve", approvalId: approvalRequests[2].approvalId }
      );

      const settled = await sub.wait(BACKGROUND_CONTEXT);
      assert.equal(settled.status, "done");
      assert.equal(repo.getRoutineByName("discord-created"), undefined);
      const stFinal = readStatefulMynoteState(mynoteDir);
      const activeRoutines = stFinal.blocks.filter((b) => !b.deleted);
      assert.equal(activeRoutines.length, 1);
      assert.equal(activeRoutines[0].id, migrated.mynote_block_id);
    } finally {
      await harnessHandle.close();
      db.close();
    }
  });

  it("B-21 & MG-B14: ahub-routines Python plugin NDJSON worker (5 actions + target_buffer isolation) & real mynote CLI smoke", () => {
    const dir = makeTempDir();
    const mynoteDir = path.join(dir, "mynote");
    const goodBlock = [
      "---",
      `schema: ${AHUB_ROUTINE_SCHEMA}`,
      "name: morning-check",
      "enabled: true",
      'cron: "0 9 * * 1-5"',
      "timezone: Asia/Shanghai",
      "policy: pinned_dispatch",
      "delivery_mode: thread",
      "pinned_node_id: macmini",
      "pinned_workdir: ~/workspace/demo",
      "pinned_agent: codex",
      "---",
      "检查任务状态"
    ].join("\n");

    const dupBlock = goodBlock.replace("0 9 * * 1-5", "0 10 * * 1-5");

    writeStatefulMynoteDb(mynoteDir, {
      seq: 60,
      buffers: [
        { id: "buf_scratch", name: "scratch", position: "a0", updated_at_ms: 1000, block_count: 1 },
        { id: "buf_routines", name: "routines", position: "a1", updated_at_ms: 1000, block_count: 2 }
      ],
      blocks: [
        {
          id: "blk_1",
          buffer_id: "buf_routines",
          buffer_name: "routines",
          lang: "markdown",
          is_locked: false,
          redacted: false,
          head_op_ids: ["op_1"],
          content: goodBlock,
          updated_at_ms: 1000
        },
        {
          id: "blk_2",
          buffer_id: "buf_routines",
          buffer_name: "routines",
          lang: "markdown",
          is_locked: false,
          redacted: false,
          head_op_ids: ["op_2"],
          content: dupBlock,
          updated_at_ms: 1000
        }
      ]
    });

    const pluginEnv = {
      MYNOTE_BIN: FAKE_MYNOTE_BIN,
      MYNOTE_DATA_DIR: mynoteDir,
      FAKE_MYNOTE_STATEFUL: "1"
    };

    const responses = callPythonPlugin(
      [
        {
          v: 1,
          plugin_id: "ahub-routines",
          slot: "command",
          action: "new-routine",
          content: "",
          lang: "markdown",
          args: { target_buffer: "routines", name: "demo-job" }
        },
        {
          v: 1,
          plugin_id: "ahub-routines",
          slot: "command",
          action: "toggle-routine",
          content: goodBlock,
          lang: "markdown",
          args: { target_buffer: "routines" }
        },
        {
          v: 1,
          plugin_id: "ahub-routines",
          slot: "inspector",
          action: "inspect-routine-kv",
          content: goodBlock,
          lang: "markdown",
          args: { target_buffer: "routines" }
        },
        {
          v: 1,
          plugin_id: "ahub-routines",
          slot: "inspector",
          action: "inspect-routines-table",
          content: "",
          lang: "markdown",
          args: { target_buffer: "routines" }
        },
        {
          v: 1,
          plugin_id: "ahub-routines",
          slot: "reactor",
          action: "on-routine-saved",
          content: goodBlock,
          lang: "markdown",
          block_id: "blk_scratch_1",
          buffer_id: "buf_scratch",
          event: {
            event: "block.saved",
            actor: "human",
            payload: { buffer_id: "buf_scratch", block_id: "blk_scratch_1", is_locked: false }
          },
          args: { target_buffer: "routines" }
        },
        {
          v: 1,
          plugin_id: "ahub-routines",
          slot: "reactor",
          action: "on-routine-saved",
          content: goodBlock.replace("0 9 * * 1-5", "* * * * *"),
          lang: "markdown",
          block_id: "blk_1",
          buffer_id: "buf_routines",
          event: {
            event: "block.saved",
            actor: "human",
            payload: { buffer_id: "buf_routines", block_id: "blk_1", is_locked: false }
          },
          args: { target_buffer: "routines" }
        },
        {
          v: 1,
          plugin_id: "ahub-routines",
          slot: "reactor",
          action: "on-routine-saved",
          content: goodBlock,
          lang: "markdown",
          block_id: "blk_1",
          buffer_id: "buf_routines",
          event: {
            event: "block.saved",
            actor: "human",
            payload: { buffer_id: "buf_routines", block_id: "blk_1", is_locked: false }
          },
          args: { target_buffer: "routines" }
        }
      ],
      pluginEnv
    );

    assert.equal(responses[0].kind, "insert_block");
    assert.equal(responses[0].buffer, "routines");
    assert.match(responses[0].content, /name: demo-job/);

    assert.equal(responses[1].kind, "replace_content");
    assert.match(responses[1].content, /enabled: false/);

    assert.equal(responses[2].kind, "view");
    assert.equal(responses[2].view.kind, "kv");
    assert.ok(responses[2].view.items.some((it) => it.key === "next_run_1"));
    assert.ok(responses[2].view.items.some((it) => it.key === "security_note"));

    assert.equal(responses[3].kind, "view");
    assert.equal(responses[3].view.kind, "table");
    assert.equal(responses[3].view.rows.length, 2);
    assert.match(responses[3].view.rows[0][6], /重名任务/);

    // MG-B14: scratch buffer block.saved MUST return noop!
    assert.equal(responses[4].kind, "noop");

    // Invalid cron on routines buffer returns error Toast
    assert.equal(responses[5].kind, "toast");
    assert.equal(responses[5].level, "error");

    // Duplicate name detected on routines buffer returns error Toast
    assert.equal(responses[6].kind, "toast");
    assert.equal(responses[6].level, "error");
    assert.match(responses[6].message, /重复/);

    // Real mynote CLI smoke test (skipped when MYNOTE_TEST_DISABLE_REAL=1 or binary missing)
    if (process.env.MYNOTE_TEST_DISABLE_REAL !== "1") {
      const which = spawnSync("which", ["mynote"], { encoding: "utf8" });
      if (which.status === 0 && which.stdout.trim()) {
        const realXdg = path.join(dir, "real-xdg");
        const realPluginDest = path.join(realXdg, "mynote/plugins/ahub-routines");
        fs.mkdirSync(realPluginDest, { recursive: true });
        fs.cpSync(PLUGIN_DIR, realPluginDest, { recursive: true });

        const lsOut = execFileSync("mynote", ["ext", "ls", "--json"], {
          env: { ...process.env, XDG_CONFIG_HOME: realXdg },
          encoding: "utf8"
        });
        const lsEnv = JSON.parse(lsOut);
        assert.equal(lsEnv.ok, true);
        const found = lsEnv.data.plugins.find((p) => p.id === "ahub-routines");
        assert.ok(found, "real mynote ext ls must discover ahub-routines");
        assert.equal(found.runtime, "exec");

        const inspectOut = execFileSync(
          "mynote",
          ["ext", "run", "--slot", "inspector", "--stdin", "--lang", "markdown", "--json", "ahub-routines", "inspect-routine-kv"],
          {
            input: goodBlock,
            env: { ...process.env, XDG_CONFIG_HOME: realXdg },
            encoding: "utf8"
          }
        );
        const inspectEnv = JSON.parse(inspectOut);
        assert.equal(inspectEnv.ok, true);
        assert.equal(inspectEnv.data.result.kind, "view");
        assert.equal(inspectEnv.data.result.view.kind, "kv");
      }
    }
  });
});
