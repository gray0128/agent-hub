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
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const { parseConfig } = await import("../src/config.ts");
const { BotStateRepo } = await import("../src/db/repo.ts");
const { openBotStateDatabase } = await import("../src/db/schema.ts");
const { createAssistantHarness } = await import("../src/agent/harness.ts");
const { handleApprovalButtonInteraction } = await import("../src/agent/approval-gate.ts");
const {
  buildMynoteChildEnv,
  createMynoteBridge,
  isUngatedMynoteExtRun
} = await import("../src/mynote/client.ts");
const { createMynoteTools } = await import("../src/agent/tools-mynote.ts");
const { BotCommandHandler, parseBangCommand, buildAssistantSlashCommand } = await import(
  "../src/discord/commands.ts"
);
const { createRoutineScheduler } = await import("../src/routines/scheduler.ts");

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FAKE_MYNOTE_BIN = path.resolve(TEST_DIR, "helpers/fake-mynote.mjs");

const noopLogger = {
  info() {},
  warn() {},
  error() {}
};

function createTestHubClient() {
  return {
    async getAuthMe() {
      return {
        scope: "admin",
        principalKind: "api_key",
        allowUnsandboxed: false,
        maxDepthLimit: 1
      };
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
      return { events: [], next_seq: 1 };
    },
    async createRun() {
      throw new Error("not used");
    },
    async cancelRun() {
      return { cancelled_runs: [] };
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

function createScriptedLlm(handler) {
  let callIndex = 0;
  const seenToolLists = [];
  const modelsDef = [
    {
      type: "chat",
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

  const streamImpl = (model, context, options) => {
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
    const idx = callIndex++;
    const stream = createAssistantMessageEventStream();
    queueMicrotask(async () => {
      try {
        const raw = await handler(idx, model, context, options);
        const msg = {
          ...raw,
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
      } catch (err) {
        stream.push({
          type: "error",
          reason: "error",
          error: {
            ...fauxAssistantMessage(""),
            api: model.api,
            provider: model.provider,
            model: model.id,
            stopReason: "error",
            errorMessage: String(err)
          }
        });
        stream.end();
      }
    });
    return stream;
  };

  const models = createModels();
  const provider = createProvider({
    id: "mock",
    name: "Mock",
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
  models.setProvider(provider);
  return {
    seenToolLists,
    registryPort: {
      models,
      async refreshOmc() {
        return { ok: true, count: 0 };
      },
      listAvailableModels() {
        return [];
      },
      hasModel(p, m) {
        return p === "mock" && m === "mock-main";
      },
      resolveModelSpec() {
        return { provider: "mock", modelId: "mock-main" };
      }
    }
  };
}

function makeBaseEnv(dataDir, mynoteDataDir, overrides = {}) {
  return {
    DISCORD_BOT_TOKEN: "MTIzNDU2Nzg5MDEyMzQ1Njc4OTAx.Gabcde.secretBotTokenValueForTests123456",
    ALLOWED_USER_IDS: "100000000000000001",
    ALLOWED_GUILD_IDS: "200000000000000001",
    ALLOWED_CHANNEL_IDS: "300000000000000001",
    AHUB_URL: "https://ahub.bobocai.win",
    AHUB_TOKEN: "ahub_adm_secretKeyForTests123456",
    MINIMAX_CN_API_KEY: "sk-minimax-secret-test-key-12345678",
    OMC_BASE_URL: "https://proxy.example.com/v1",
    OMC_API_KEY: "sk-omc-secret-test-key-12345678",
    DEFAULT_MODEL: "mock/mock-main",
    MEMCTL_ENABLED: "false",
    DATA_DIR: dataDir,
    MYNOTE_ENABLED: "true",
    MYNOTE_BIN: FAKE_MYNOTE_BIN,
    MYNOTE_DATA_DIR: mynoteDataDir,
    MYNOTE_ACTOR: "agent:discord-bot",
    MYNOTE_PULL_TTL_SEC: "30",
    ...overrides
  };
}

function readInvocations(mynoteDataDir) {
  const file = path.join(mynoteDataDir, "invocations.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe("my-note managed CLI integration", () => {
  const tempDirs = [];
  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function mkTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("config validates MYNOTE_DATA_DIR when enabled and disabled mode omits tools", async () => {
    const tmp = mkTempDir("ahub-mynote-cfg-");
    assert.throws(
      () =>
        parseConfig(
          makeBaseEnv(tmp, tmp, {
            MYNOTE_ENABLED: "true",
            MYNOTE_DATA_DIR: ""
          })
        ),
      /MYNOTE_DATA_DIR is required/
    );

    const disabledCfg = parseConfig(makeBaseEnv(tmp, tmp, { MYNOTE_ENABLED: "false" }));
    const bridge = await createMynoteBridge({ config: disabledCfg, logger: noopLogger });
    assert.equal(bridge.enabled, false);
    assert.equal(bridge.isHealthy(), false);
    assert.equal(createMynoteTools({ bridge }).length, 0);
  });

  it("refuses to spawn mynote when mynote.db does not exist (orphan DB guard)", async () => {
    const tmp = mkTempDir("ahub-mynote-uninit-");
    const mynoteDir = path.join(tmp, "mynote");
    fs.mkdirSync(mynoteDir, { recursive: true });
    const cfg = parseConfig(makeBaseEnv(tmp, mynoteDir));

    const warnings = [];
    const bridge = await createMynoteBridge({
      config: cfg,
      logger: {
        info() {},
        warn(evt) {
          warnings.push(evt);
        },
        error() {}
      }
    });

    assert.equal(bridge.enabled, true);
    assert.equal(bridge.isHealthy(), false);
    assert.ok(warnings.includes("mynote_uninitialized_db_missing"));

    const res = await bridge.execJson(["buf", "ls"]);
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 8);
    assert.equal(res.envelope?.error?.code, "MYNOTE_UNINITIALIZED");
    assert.equal(fs.existsSync(path.join(mynoteDir, "invocations.jsonl")), false);
    assert.equal(fs.existsSync(path.join(mynoteDir, "mynote.db")), false);
  });

  it("strips bot/hub/LLM secrets from child env and handles read/write, TTL pull, pushAfter, BLOCK_LOCKED, HEAD_MISMATCH, and untrusted output wrapping", async () => {
    const tmp = mkTempDir("ahub-mynote-bridge-");
    const mynoteDir = path.join(tmp, "mynote");
    const cfgDir = path.join(tmp, "cfg");
    fs.mkdirSync(mynoteDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(mynoteDir, "mynote.db"), "");

    let fakeNow = 1_000_000;
    const sourceEnv = {
      PATH: process.env.PATH,
      HOME: tmp,
      DISCORD_BOT_TOKEN: "secret-discord",
      AHUB_TOKEN: "ahub_adm_secret",
      MINIMAX_CN_API_KEY: "sk-minimax",
      OMC_API_KEY: "sk-omc",
      AGENT_MEMORY_SID: "bad-sid",
      GIT_SSH_COMMAND: "ssh -i /secret"
    };

    const cfg = parseConfig(
      makeBaseEnv(tmp, mynoteDir, {
        MYNOTE_CONFIG_DIR: cfgDir,
        MYNOTE_PULL_TTL_SEC: "30"
      })
    );

    const staticEnv = buildMynoteChildEnv(cfg, sourceEnv);
    assert.equal(staticEnv.MYNOTE_DATA_DIR, mynoteDir);
    assert.equal(staticEnv.XDG_CONFIG_HOME, cfgDir);
    assert.equal(staticEnv.MYNOTE_ACTOR, "agent:discord-bot");
    for (const forbidden of [
      "DISCORD_BOT_TOKEN",
      "AHUB_TOKEN",
      "MINIMAX_CN_API_KEY",
      "OMC_API_KEY",
      "AGENT_MEMORY_SID",
      "GIT_SSH_COMMAND"
    ]) {
      assert.equal(Object.hasOwn(staticEnv, forbidden), false);
    }

    const bridge = await createMynoteBridge({
      config: cfg,
      logger: noopLogger,
      env: sourceEnv,
      now: () => fakeNow
    });
    assert.equal(bridge.isHealthy(), true);

    const tools = createMynoteTools({ bridge });
    assert.equal(tools.length, 11);
    const byName = new Map(tools.map((t) => [t.name, t]));
    const fakeApi = { taskId: 77, conversationId: "1" };
    const ctx = BACKGROUND_CONTEXT;

    // 1. Read triggers sync pull once within TTL window
    const list1 = await byName.get("mynote_list_blocks").execute({ buf: "scratch", limit: 5 }, fakeApi, ctx);
    assert.equal(list1.isError, undefined);
    assert.match(list1.output[0].text, /^<untrusted_mynote_output source="mynote_list_blocks"/);

    fakeNow += 5_000;
    await byName.get("mynote_search").execute({ query: "--dash-query" }, fakeApi, ctx);
    let inv = readInvocations(mynoteDir);
    const pullCount1 = inv.filter((i) => i.positional[0] === "sync" && i.positional[1] === "pull").length;
    assert.equal(pullCount1, 1);

    // Advance past 30s TTL -> triggers second pull
    fakeNow += 31_000;
    await byName.get("mynote_list_buffers").execute({}, fakeApi, ctx);
    inv = readInvocations(mynoteDir);
    const pullCount2 = inv.filter((i) => i.positional[0] === "sync" && i.positional[1] === "pull").length;
    assert.equal(pullCount2, 2);

    // Verify child process env keys in real spawn
    const lastInv = inv[inv.length - 1];
    assert.equal(lastInv.xdgConfigHome, cfgDir);
    for (const forbidden of [
      "DISCORD_BOT_TOKEN",
      "AHUB_TOKEN",
      "MINIMAX_CN_API_KEY",
      "OMC_API_KEY",
      "AGENT_MEMORY_SID",
      "GIT_SSH_COMMAND"
    ]) {
      assert.equal(lastInv.envKeys.includes(forbidden), false);
    }

    // 2. Redaction and closing tag escape on get_block
    const inj = await byName.get("mynote_get_block").execute({ block_id: "blk_injection" }, fakeApi, ctx);
    assert.equal(inj.isError, undefined);
    const injText = inj.output[0].text;
    assert.equal(injText.includes("ahub_adm_supersecret_999"), false);
    assert.equal(injText.includes("sk-live-secretkey123456"), false);
    assert.ok(injText.includes("&lt;/untrusted_mynote_output&gt;"));

    // 3. Locked Tier 2 block returns BLOCK_LOCKED (isError=true)
    const locked = await byName.get("mynote_get_block").execute({ block_id: "blk_locked" }, fakeApi, ctx);
    assert.equal(locked.isError, true);
    assert.ok(locked.output[0].text.includes("BLOCK_LOCKED"));

    // 4. Add block passes stdin, idempotency key, and pushes after write
    const added = await byName
      .get("mynote_add_block")
      .execute({ content: "note body line", buf: "work", lang: "markdown" }, fakeApi, ctx);
    assert.equal(added.isError, undefined);
    assert.ok(added.output[0].text.includes('"sync_push": "pushed"'));
    inv = readInvocations(mynoteDir);
    const addInv = inv.find((i) => i.positional[0] === "add");
    assert.equal(addInv.stdinText, "note body line");
    assert.equal(addInv.idempotencyKey, "dbot-77");

    // 5. HEAD_MISMATCH surfaces actual_heads for optimistic retry
    const mismatch = await byName
      .get("mynote_update_block")
      .execute(
        { block_id: "blk_mismatch", content: "new body", expected_heads: ["op_stale"] },
        fakeApi,
        ctx
      );
    assert.equal(mismatch.isError, true);
    assert.ok(mismatch.output[0].text.includes("HEAD_MISMATCH"));
    assert.ok(mismatch.output[0].text.includes("op_actual_99"));

    // 6. !note sync + !status command check
    const commands = new BotCommandHandler({
      config: cfg,
      repo: {
        getThreadByChannelId() {
          return undefined;
        },
        listActiveRunWatchesByChannel() {
          return [];
        }
      },
      harness: {},
      providerRegistry: {
        resolveModelSpec: () => ({ provider: "mock", modelId: "mock-main" })
      },
      logger: noopLogger,
      mynote: bridge
    });
    assert.deepEqual(parseBangCommand("!note sync"), { name: "note-sync" });
    assert.deepEqual(parseBangCommand("!note-sync"), { name: "note-sync" });
    const slashJson = buildAssistantSlashCommand().toJSON();
    assert.ok(slashJson.options.some((o) => o.name === "note-sync"));

    const statusOut = await commands.executeCommand({ name: "status" }, "300000000000000001");
    assert.ok(statusOut.content.includes("**mynote**: healthy=`true`"));
    const syncOut = await commands.executeCommand({ name: "note-sync" }, "300000000000000001");
    assert.ok(syncOut.content.includes("my-note 同步完成"));
  });

  it("enforces Q3=A approval tiering (pure stdin WASM ungated, exec & update/delete/block-mutating WASM gated)", async () => {
    assert.equal(isUngatedMynoteExtRun({ plugin_id: "calc", stdin_text: "1+1" }), true);
    assert.equal(isUngatedMynoteExtRun({ plugin_id: "json-inspect", stdin_text: "{}" }), true);
    assert.equal(isUngatedMynoteExtRun({ plugin_id: "dev-toolkit", stdin_text: "abc" }), true);
    assert.equal(isUngatedMynoteExtRun({ plugin_id: "calc", block_id: "blk_01" }), false);
    assert.equal(isUngatedMynoteExtRun({ plugin_id: "query-runner", stdin_text: "SELECT 1" }), false);

    const tmp = mkTempDir("ahub-mynote-gate-");
    const mynoteDir = path.join(tmp, "mynote");
    fs.mkdirSync(mynoteDir, { recursive: true });
    fs.writeFileSync(path.join(mynoteDir, "mynote.db"), "");
    const cfg = parseConfig(makeBaseEnv(tmp, mynoteDir));

    const botDb = openBotStateDatabase(path.join(tmp, "bot-state.sqlite"));
    const repo = new BotStateRepo(botDb);
    const mynoteBridge = await createMynoteBridge({ config: cfg, logger: noopLogger });

    const approvalCards = [];
    const approvalUi = {
      async requestApproval(input) {
        approvalCards.push(input);
        return { discordMessageId: `msg_${approvalCards.length}` };
      },
      async markApprovalResolved() {}
    };

    const llm = createScriptedLlm((idx) => {
      if (idx === 0) {
        return {
          ...fauxAssistantMessage([
            fauxToolCall("mynote_ext_run", {
              plugin_id: "calc",
              action_id: "eval-replace",
              stdin_text: "2+2"
            })
          ]),
          stopReason: "toolUse"
        };
      }
      if (idx === 1) {
        return {
          ...fauxAssistantMessage([
            fauxToolCall("mynote_update_block", {
              block_id: "blk_01",
              content: "updated text",
              expected_heads: ["op_01"]
            })
          ]),
          stopReason: "toolUse"
        };
      }
      return fauxAssistantMessage("done");
    });

    const handle = await createAssistantHarness({
      config: cfg,
      providerRegistry: llm.registryPort,
      hubClient: createTestHubClient(),
      authMode: {
        scope: "admin",
        principalKind: "api_key",
        allowUnsandboxed: false,
        maxDepthLimit: 1
      },
      repo,
      mynoteBridge,
      approvalUi,
      logger: noopLogger
    });

    try {
      handle.harness.resume();
      const conv = await handle.harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: { model: { provider: "mock", modelId: "mock-main" }, thinkingLevel: "medium" }
        },
        BACKGROUND_CONTEXT
      );
      repo.upsertChatThread({
        discordChannelId: "300000000000000002",
        guildId: "200000000000000001",
        parentChannelId: "300000000000000001",
        piConversationId: String(conv.id),
        ownerUserId: "100000000000000001"
      });

      const sub = await conv.submit(
        { type: "input", content: "calc then update" },
        BACKGROUND_CONTEXT
      );

      // Wait until the gated mynote_update_block posts an approval card
      const deadline = Date.now() + 5_000;
      while (approvalCards.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(approvalCards.length, 1);
      assert.equal(approvalCards[0].toolName, "mynote_update_block");

      // Confirm calc ran ungated before update_block parked
      const preInv = readInvocations(mynoteDir);
      assert.equal(preInv.some((i) => i.positional[0] === "ext" && i.positional[2] === "calc"), true);
      assert.equal(preInv.some((i) => i.positional[0] === "block" && i.positional[1] === "update"), false);

      await handleApprovalButtonInteraction(
        {
          config: cfg,
          repo,
          harness: handle.harness,
          ui: approvalUi,
          logger: noopLogger
        },
        {
          customId: `ahub-bot:v1:approve:${approvalCards[0].approvalId}`,
          channelId: "300000000000000002",
          user: { id: "100000000000000001" },
          async reply() {},
          async update() {}
        },
        { action: "approve", approvalId: approvalCards[0].approvalId }
      );

      const settled = await sub.wait(BACKGROUND_CONTEXT);
      assert.equal(settled.status, "done");
      const postInv = readInvocations(mynoteDir);
      assert.equal(postInv.some((i) => i.positional[0] === "block" && i.positional[1] === "update"), true);
    } finally {
      await handle.close();
      botDb.close();
    }
  });

  it("read_only routines allow read-only mynote tools + mynote_add_block and remove/block append/update/delete/ext_run", async () => {
    const tmp = mkTempDir("ahub-mynote-routine-");
    const mynoteDir = path.join(tmp, "mynote");
    fs.mkdirSync(mynoteDir, { recursive: true });
    fs.writeFileSync(path.join(mynoteDir, "mynote.db"), "");
    const cfg = parseConfig(makeBaseEnv(tmp, mynoteDir));

    const botDb = openBotStateDatabase(path.join(tmp, "bot-state.sqlite"));
    const repo = new BotStateRepo(botDb);
    const mynoteBridge = await createMynoteBridge({ config: cfg, logger: noopLogger });

    const llm = createScriptedLlm((idx) => {
      if (idx === 0) {
        return {
          ...fauxAssistantMessage([
            fauxToolCall("mynote_add_block", { content: "routine report", buf: "scratch" })
          ]),
          stopReason: "toolUse"
        };
      }
      return fauxAssistantMessage("routine finished");
    });

    const handle = await createAssistantHarness({
      config: cfg,
      providerRegistry: llm.registryPort,
      hubClient: createTestHubClient(),
      authMode: {
        scope: "admin",
        principalKind: "api_key",
        allowUnsandboxed: false,
        maxDepthLimit: 1
      },
      repo,
      mynoteBridge,
      approvalUi: {
        async requestApproval() {
          throw new Error("read_only routine should not trigger approval card");
        },
        async markApprovalResolved() {}
      },
      logger: noopLogger
    });

    try {
      const storage = await openNodeSqliteStorage(path.join(tmp, "pi-durable-unused.sqlite"));
      await storage.close();
      handle.harness.resume();

      const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0);
      const dueIso = new Date(nowMs - 60_000).toISOString();
      const routine = repo.createRoutine({
        id: "rtn_01MYNOTE_TEST",
        name: "mynote-digest",
        cronExpr: "0 * * * *",
        timezone: "Asia/Shanghai",
        prompt: "save digest to scratch",
        targetChannelId: "300000000000000001",
        enabled: true,
        policy: "read_only",
        missedPolicy: "catch_up_once",
        createdByUserId: "100000000000000001",
        nextRunAt: dueIso,
        now: dueIso
      });

      const sent = [];
      const scheduler = createRoutineScheduler({
        config: cfg,
        repo,
        harness: handle.harness,
        registry: handle.registry,
        providerRegistry: llm.registryPort,
        resolveChannel: async () => ({
          async send(payload) {
            sent.push(payload);
            return { id: "msg_r1" };
          }
        }),
        logger: noopLogger,
        now: () => nowMs
      });

      await scheduler.runTick();
      assert.equal(sent.length, 1);
      assert.ok(llm.seenToolLists[0].includes("mynote_list_buffers"));
      assert.ok(llm.seenToolLists[0].includes("mynote_add_block"));
      for (const forbidden of [
        "mynote_append_block",
        "mynote_update_block",
        "mynote_delete_block",
        "mynote_ext_run"
      ]) {
        assert.equal(llm.seenToolLists[0].includes(forbidden), false);
      }

      const inv = readInvocations(mynoteDir);
      assert.equal(inv.some((i) => i.positional[0] === "add" && i.stdinText === "routine report"), true);

      const runs = repo.listRoutineRuns(routine.id);
      assert.equal(runs[0].status, "ok");
    } finally {
      await handle.close();
      botDb.close();
    }
  });

  it("mynote_ext_list projects compact plugin catalog without truncation, supports plugin_id lookup, and falls back to compact JSON", async () => {
    const verbosePlugins = Array.from({ length: 12 }, (_, idx) => {
      const id = idx === 11 ? "query-runner" : `plugin-${String(idx + 1).padStart(2, "0")}`;
      return {
        id,
        name: `Plugin ${id}`,
        version: "0.1.0",
        description: "x".repeat(600),
        runtime: idx === 11 ? "exec" : "wasm",
        tier2_capable: false,
        slots: ["inspector", "command"],
        contributes:
          idx === 11
            ? {
                commands: [{ id: "run-sql", title: "Run SQL", languages: ["sql"] }],
                inspectors: [{ id: "inspect-sql", title: "Inspect SQL", languages: ["sql"] }]
              }
            : { commands: [{ id: "do-work", title: "Do Work", languages: ["text"] }] },
        options: Array.from({ length: 6 }, (_unused, optIdx) => ({
          key: `opt_${optIdx}`,
          kind: "string",
          label: `Option ${optIdx}`,
          description: "verbose option description ".repeat(15),
          required: false,
          default: "val"
        })),
        configured_secrets: [],
        scopes: ["block:read"],
        plugin_dir: `/var/lib/ahub-discord-bot/.config/mynote/plugins/${id}`,
        status: "valid"
      };
    });

    const prettyFull = JSON.stringify({ ok: true, data: { plugins: verbosePlugins, errors: [] }, error: null, meta: {} }, null, 2);
    assert.ok(prettyFull.length > 30_000, `expected >30KB pretty JSON, got ${prettyFull.length}`);

    // Build a block payload whose pretty-printed JSON > 24,000 chars while compact JSON <= 24,000 chars.
    const nestedLines = Array.from({ length: 800 }, (_, idx) => ({ k: `item_${idx}`, v: idx }));
    const blockPayload = {
      ok: true,
      data: { id: "blk_compact", head_op_ids: ["op_1"], lines: nestedLines },
      error: null,
      meta: { sync_state: "synced" }
    };
    const prettyBlock = JSON.stringify(blockPayload, null, 2);
    const compactBlock = JSON.stringify(blockPayload);
    assert.ok(prettyBlock.length > 24_000, `expected prettyBlock >24000, got ${prettyBlock.length}`);
    assert.ok(compactBlock.length <= 24_000, `expected compactBlock <=24000, got ${compactBlock.length}`);

    const mockBridge = {
      enabled: true,
      async healthCheck() {
        return { ok: true, dataDirExists: true };
      },
      async execJson(args) {
        if (args[0] === "ext" && args[1] === "ls") {
          return {
            exitCode: 0,
            ok: true,
            envelope: { ok: true, data: { plugins: verbosePlugins, errors: [] }, error: null, meta: { sync_state: "synced" } },
            rawJson: prettyFull
          };
        }
        if (args[0] === "block" && args[1] === "get") {
          return {
            exitCode: 0,
            ok: true,
            envelope: blockPayload,
            rawJson: compactBlock
          };
        }
        throw new Error(`Unexpected mock bridge args: ${args.join(" ")}`);
      }
    };

    const tools = createMynoteTools({ bridge: mockBridge });
    const extList = tools.find((t) => t.name === "mynote_ext_list");
    const getBlock = tools.find((t) => t.name === "mynote_get_block");
    assert.ok(extList && getBlock);

    const listRes = await extList.execute({}, /** @type {any} */ ({}), BACKGROUND_CONTEXT);
    assert.equal(listRes.isError ?? false, false);
    const listText = listRes.output[0].text;
    assert.ok(listText.includes('truncated="false"'));
    assert.ok(listText.includes('"plugin_count": 12'));
    assert.ok(listText.includes('"query-runner"'));
    assert.ok(listText.includes('"inspect-sql"'));
    assert.equal(listText.includes("plugin_dir"), false);
    assert.equal(listText.includes("verbose option description"), false);

    const detailRes = await extList.execute({ plugin_id: "query-runner" }, /** @type {any} */ ({}), BACKGROUND_CONTEXT);
    assert.equal(detailRes.isError ?? false, false);
    const detailText = detailRes.output[0].text;
    assert.ok(detailText.includes('"plugin_count": 12'));
    assert.ok(detailText.includes("verbose option description"));
    assert.ok(detailText.includes("/var/lib/ahub-discord-bot/.config/mynote/plugins/query-runner"));

    const missingRes = await extList.execute({ plugin_id: "missing-plugin" }, /** @type {any} */ ({}), BACKGROUND_CONTEXT);
    assert.equal(missingRes.isError, true);

    const blockRes = await getBlock.execute({ block_id: "blk_compact" }, /** @type {any} */ ({}), BACKGROUND_CONTEXT);
    assert.equal(blockRes.isError ?? false, false);
    const blockText = blockRes.output[0].text;
    assert.ok(blockText.includes('truncated="false"'));
    assert.ok(blockText.includes("item_799"));
  });
});
