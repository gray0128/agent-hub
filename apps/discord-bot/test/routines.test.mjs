import "./helpers/ts-loader.mjs";

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
const { openBotStateDatabase } = await import("../src/db/schema.ts");
const { createAssistantHarness } = await import("../src/agent/harness.ts");
const { handleApprovalButtonInteraction } = await import("../src/agent/approval-gate.ts");
const { RunSettled } = await import("../src/agent/tools-hub.ts");
const { BotCommandHandler } = await import("../src/discord/commands.ts");
const { encodeCustomId } = await import("../src/discord/custom-id.ts");
const { DISCORD_SUMMARY_MAX_CHARS } = await import("../src/discord/renderer.ts");
const {
  computeSlotKey,
  createRoutineScheduler,
  validateCronSchedule
} = await import("../src/routines/scheduler.ts");

const ALLOWED_USER_ID = "200000000000000001";
const ALLOWED_GUILD_ID = "300000000000000001";
const ALLOWED_CHANNEL_ID = "400000000000000001";
const DISALLOWED_CHANNEL_ID = "400000000000000099";
const THREAD_CHANNEL_ID = "400000000000000002";

const noopLogger = {
  info() {},
  warn() {},
  error() {}
};

function makeConfig(dataDir, overrides = {}) {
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
    BOT_TIMEZONE: "Asia/Shanghai",
    MAX_ROUTINES: "5",
    ...overrides
  });
}

function createMockLlmRegistry() {
  let callCount = 0;
  const seenModels = [];
  const seenToolLists = [];
  let replyFactory = (model, context) => {
    const lastUser = [...context.messages].reverse().find((m) => m.role === "user");
    const text = typeof lastUser?.content === "string" ? lastUser.content : "";
    return `mock(${model.id}): ${text}`;
  };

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
    },
    {
      id: "mock-fast",
      name: "Mock Fast",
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
    callCount += 1;
    seenModels.push(`${model.provider}/${model.id}`);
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
      Promise.resolve(replyFactory(model, context, callCount))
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

  const providerRegistry = {
    models,
    async refreshOmc() {
      return { ok: true, count: 0 };
    },
    listAvailableModels() {
      return modelsDef.map((m) => ({
        provider: m.provider,
        id: m.id,
        name: m.name,
        api: m.api,
        reasoning: m.reasoning,
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens
      }));
    },
    hasModel(p, id) {
      return models.getModel(p, id) !== undefined;
    },
    resolveModelSpec(spec) {
      if (spec?.provider && spec?.modelId && models.getModel(spec.provider, spec.modelId)) {
        return { provider: spec.provider, modelId: spec.modelId };
      }
      return { provider: "mock", modelId: "mock-main" };
    }
  };

  return {
    providerRegistry,
    getCallCount: () => callCount,
    getSeenModels: () => [...seenModels],
    getSeenToolLists: () => [...seenToolLists],
    setReplyFactory(fn) {
      replyFactory = fn;
    }
  };
}

function createMockDiscordChannel(id) {
  const sentMessages = [];
  const editedMessages = [];
  let seq = 1;

  const wrap = (msgId, payload) => {
    const rec = {
      id: msgId,
      content: payload.content,
      allowedMentions: payload.allowedMentions,
      files: payload.files ?? [],
      components: payload.components ?? []
    };
    const handle = {
      id: msgId,
      async edit(nextPayload) {
        const editRec = { id: msgId, ...nextPayload };
        editedMessages.push(editRec);
        Object.assign(rec, {
          content: nextPayload.content,
          allowedMentions: nextPayload.allowedMentions,
          files: nextPayload.files ?? [],
          components: nextPayload.components ?? []
        });
        return handle;
      },
      async reply(replyPayload) {
        const replyId = `${id}-msg-${seq++}`;
        const replyWrapped = wrap(replyId, replyPayload);
        sentMessages.push(replyWrapped.record);
        return replyWrapped.handle;
      }
    };
    return { record: rec, handle };
  };

  return {
    id,
    sentMessages,
    editedMessages,
    async send(payload) {
      const msgId = `${id}-msg-${seq++}`;
      const wrapped = wrap(msgId, payload);
      sentMessages.push(wrapped.record);
      return wrapped.handle;
    },
    messages: {
      async fetch(msgId) {
        const found = sentMessages.find((m) => m.id === msgId);
        if (!found) return null;
        return {
          id: found.id,
          async edit(nextPayload) {
            editedMessages.push({ id: found.id, ...nextPayload });
            Object.assign(found, nextPayload);
            return this;
          }
        };
      }
    }
  };
}

function createMockHubDeps() {
  const createdRuns = [];
  const watchedRuns = [];
  const unwatchedRuns = [];
  const runMap = new Map();
  let runSeq = 1;

  const hubClient = {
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
    async getRun(runId) {
      const existing = runMap.get(runId);
      if (!existing) {
        throw new Error(`Run not found: ${runId}`);
      }
      return existing;
    },
    async getRunEvents() {
      return { events: [], next_seq: 0 };
    },
    async createRun(payload) {
      createdRuns.push(payload);
      const id = `run_01JRTN00000000000000000${runSeq++}`;
      const run = {
        id,
        thread_id: "thr_01JRTN000000000000000001",
        root_run_id: id,
        parent_run_id: null,
        depth: 0,
        max_depth: 1,
        node_id: payload.node_id ?? "macmini",
        workdir: payload.workdir ?? "demo",
        agent: payload.agent ?? "codex",
        model: payload.model ?? "",
        effort: payload.effort ?? "",
        sandbox: payload.sandbox ?? true,
        timeout_sec: payload.timeout_sec ?? 900,
        status: "queued",
        actor_profile: payload.actor_profile ?? "routine@test",
        labels: payload.labels ?? {},
        priority_order: 0,
        resolved_model: "gpt-5",
        resolved_effort: "medium",
        native_session_id: null,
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
        updated_at: "2026-12-08T00:00:00.000Z"
      };
      runMap.set(id, run);
      return run;
    },
    async cancelRun() {
      return { cancelled_runs: [] };
    },
    async listThreads() {
      return [];
    },
    async forkThread() {
      throw new Error("unused");
    },
    async listNativeEvents() {
      return { events: [], open_interaction_count: 0 };
    },
    async ackNativeEvent() {
      throw new Error("unused");
    }
  };

  const hubStream = {
    async start() {},
    async stop() {},
    watchRun(runId) {
      watchedRuns.push(runId);
    },
    unwatchRun(runId) {
      unwatchedRuns.push(runId);
    },
    status() {
      return {
        mode: "global",
        connected: true,
        watchedRuns: watchedRuns.length,
        reconnectCount: 0,
        lastConnectedAt: null,
        lastError: null
      };
    }
  };

  return { hubClient, hubStream, createdRuns, watchedRuns, unwatchedRuns, runMap };
}

async function waitForCondition(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Wave 3 (Slice 4): routine scheduler, tools, and B-08 / MG-B5 invariants", () => {
  const tempDirs = [];

  function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ahub-discord-w3-"));
    tempDirs.push(dir);
    return dir;
  }

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("B-08: validateCronSchedule rejects <5m crons, invalid syntax, and invalid timezones; computeSlotKey formats YYYYMMDDTHHMM", () => {
    const fixedNow = Date.parse("2026-12-08T10:00:00.000Z");

    assert.throws(() => validateCronSchedule("* * * * *", "Asia/Shanghai", fixedNow), /5 minutes/);
    assert.throws(() => validateCronSchedule("*/2 * * * *", "Asia/Shanghai", fixedNow), /5 minutes/);
    assert.throws(() => validateCronSchedule("*/4 * * * *", "Asia/Shanghai", fixedNow), /5 minutes/);
    assert.throws(() => validateCronSchedule("*/10 * * * * *", "Asia/Shanghai", fixedNow), /5 minutes/);
    assert.throws(() => validateCronSchedule("0,2 * * * *", "Asia/Shanghai", fixedNow), /5 minutes/);
    assert.throws(() => validateCronSchedule("invalid cron", "Asia/Shanghai", fixedNow));
    assert.throws(() => validateCronSchedule("*/5 * * * *", "Mars/Phobos", fixedNow), /IANA timezone/);

    const ok5m = validateCronSchedule("*/5 * * * *", "Asia/Shanghai", fixedNow);
    assert.equal(ok5m.nextRunAt, "2026-12-08T10:05:00.000Z");

    const okDaily = validateCronSchedule("0 9 * * *", "Asia/Shanghai", fixedNow);
    assert.equal(okDaily.nextRunAt, "2026-12-09T01:00:00.000Z");

    // 2026-12-08T16:00:00Z is 2026-12-09T00:00 in Asia/Shanghai (verifies h23 midnight = 0000, not 2400)
    assert.equal(computeSlotKey(Date.parse("2026-12-08T16:00:00.000Z"), "Asia/Shanghai"), "20261209T0000");
    assert.equal(computeSlotKey(Date.parse("2026-12-08T10:05:00.000Z"), "UTC"), "20261208T1005");
  });

  it("B-08 / MG-B5: duplicate & concurrent (routine_id, slot_key) triggers execute only once", async () => {
    const dir = makeTempDir();
    const config = makeConfig(dir);
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const llm = createMockLlmRegistry();
    const { hubClient, hubStream } = createMockHubDeps();
    const channel = createMockDiscordChannel(ALLOWED_CHANNEL_ID);

    const handle = await createAssistantHarness({
      config,
      providerRegistry: llm.providerRegistry,
      hubClient,
      authMode: await hubClient.getAuthMe(),
      repo,
      hubStream,
      logger: noopLogger
    });
    handle.harness.resume();

    let fakeNowMs = Date.parse("2026-12-08T10:00:05.000Z");
    const routine = repo.createRoutine({
      name: "concurrent-check",
      cronExpr: "*/5 * * * *",
      timezone: "UTC",
      prompt: "Check node health",
      targetChannelId: ALLOWED_CHANNEL_ID,
      createdByUserId: ALLOWED_USER_ID,
      nextRunAt: "2026-12-08T10:00:00.000Z",
      now: "2026-12-08T09:55:00.000Z"
    });

    const scheduler = createRoutineScheduler({
      config,
      repo,
      harness: handle.harness,
      providerRegistry: llm.providerRegistry,
      resolveChannel: async (id) => (id === ALLOWED_CHANNEL_ID ? channel : null),
      logger: noopLogger,
      nowMs: () => fakeNowMs
    });

    await Promise.all([scheduler.runTick(), scheduler.runTick()]);

    assert.equal(llm.getCallCount(), 1);
    assert.equal(channel.sentMessages.length, 1);
    assert.ok(channel.sentMessages[0].content.startsWith("[Routine: concurrent-check · 20261208T1000]"));
    assert.deepEqual(channel.sentMessages[0].allowedMentions, { parse: [] });

    const runs = repo.listRoutineRuns(routine.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, "ok");
    assert.equal(runs[0].slot_key, "20261208T1000");

    // Simulate duplicate slot re-trigger even if next_run_at were erroneously rolled back to 10:00
    repo.advanceRoutineNextRun(routine.id, "2026-12-08T10:00:00.000Z", new Date(fakeNowMs).toISOString());
    await scheduler.runTick();
    assert.equal(llm.getCallCount(), 1);
    assert.equal(repo.listRoutineRuns(routine.id).length, 1);

    await scheduler.stop();
    await handle.close();
    db.close();
  });

  it("B-08: overlapping active run within 30m records skipped (PREVIOUS_RUN_ACTIVE) and recovers after 30m stale timeout", async () => {
    const dir = makeTempDir();
    const config = makeConfig(dir);
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const llm = createMockLlmRegistry();
    const { hubClient, hubStream } = createMockHubDeps();
    const channel = createMockDiscordChannel(ALLOWED_CHANNEL_ID);

    let releaseFirstRun;
    let firstTurnStarted = false;
    llm.setReplyFactory(async (model, _context, callIdx) => {
      if (callIdx === 1) {
        firstTurnStarted = true;
        await new Promise((resolve) => {
          releaseFirstRun = resolve;
        });
      }
      return `reply-${callIdx} (${model.id})`;
    });

    const handle = await createAssistantHarness({
      config,
      providerRegistry: llm.providerRegistry,
      hubClient,
      authMode: await hubClient.getAuthMe(),
      repo,
      hubStream,
      logger: noopLogger
    });
    handle.harness.resume();

    let fakeNowMs = Date.parse("2026-12-08T10:00:05.000Z");
    const routine = repo.createRoutine({
      name: "overlap-check",
      cronExpr: "*/5 * * * *",
      timezone: "UTC",
      prompt: "Long check",
      targetChannelId: ALLOWED_CHANNEL_ID,
      createdByUserId: ALLOWED_USER_ID,
      nextRunAt: "2026-12-08T10:00:00.000Z",
      now: "2026-12-08T09:55:00.000Z"
    });

    const scheduler = createRoutineScheduler({
      config,
      repo,
      harness: handle.harness,
      providerRegistry: llm.providerRegistry,
      resolveChannel: async (id) => (id === ALLOWED_CHANNEL_ID ? channel : null),
      logger: noopLogger,
      nowMs: () => fakeNowMs
    });

    const firstTickPromise = scheduler.runTick();
    await waitForCondition(() => firstTurnStarted);

    // Advance 5 minutes while run 1 is still active -> must record skipped / PREVIOUS_RUN_ACTIVE
    fakeNowMs = Date.parse("2026-12-08T10:05:05.000Z");
    await scheduler.runTick();

    assert.equal(llm.getCallCount(), 1);
    const runsAfterOverlap = repo.listRoutineRuns(routine.id);
    const skippedRun = runsAfterOverlap.find((r) => r.slot_key === "20261208T1005");
    assert.ok(skippedRun);
    assert.equal(skippedRun.status, "skipped");
    assert.equal(skippedRun.error_message, "PREVIOUS_RUN_ACTIVE");

    // Advance 35 minutes (>= 30m stale threshold) -> marks stale running row failed and runs new slot
    fakeNowMs = Date.parse("2026-12-08T10:35:05.000Z");
    repo.advanceRoutineNextRun(routine.id, "2026-12-08T10:35:00.000Z", new Date(fakeNowMs).toISOString());
    await scheduler.runTick();

    assert.equal(llm.getCallCount(), 2);
    const runsAfterStale = repo.listRoutineRuns(routine.id);
    const staleFirst = runsAfterStale.find((r) => r.slot_key === "20261208T1000");
    assert.equal(staleFirst.status, "failed");
    assert.equal(staleFirst.error_message, "STALE_RUNNING_TIMEOUT");

    const recoveredThird = runsAfterStale.find((r) => r.slot_key === "20261208T1035");
    assert.equal(recoveredThird.status, "ok");

    releaseFirstRun();
    await firstTickPromise;
    await scheduler.stop();
    await handle.close();
    db.close();
  });

  it("B-08: 6-hour clock jump honors missed_policy='skip' (0 catch-up runs) and 'catch_up_once' (1 run)", async () => {
    const dir = makeTempDir();
    const config = makeConfig(dir);
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const llm = createMockLlmRegistry();
    const { hubClient, hubStream } = createMockHubDeps();
    const channel = createMockDiscordChannel(ALLOWED_CHANNEL_ID);

    const handle = await createAssistantHarness({
      config,
      providerRegistry: llm.providerRegistry,
      hubClient,
      authMode: await hubClient.getAuthMe(),
      repo,
      hubStream,
      logger: noopLogger
    });
    handle.harness.resume();

    // Clock jumps 6 hours from 00:05Z to 06:02Z
    let fakeNowMs = Date.parse("2026-12-08T06:02:00.000Z");

    const skipRoutine = repo.createRoutine({
      name: "skip-after-outage",
      cronExpr: "*/5 * * * *",
      timezone: "UTC",
      prompt: "Should skip after 6h outage",
      targetChannelId: ALLOWED_CHANNEL_ID,
      missedPolicy: "skip",
      createdByUserId: ALLOWED_USER_ID,
      nextRunAt: "2026-12-08T00:05:00.000Z",
      now: "2026-12-08T00:00:00.000Z"
    });

    const catchUpRoutine = repo.createRoutine({
      name: "catchup-once",
      cronExpr: "*/5 * * * *",
      timezone: "UTC",
      prompt: "Should catch up once",
      targetChannelId: ALLOWED_CHANNEL_ID,
      missedPolicy: "catch_up_once",
      modelProvider: "mock",
      modelId: "mock-fast",
      thinkingLevel: "low",
      createdByUserId: ALLOWED_USER_ID,
      nextRunAt: "2026-12-08T00:05:00.000Z",
      now: "2026-12-08T00:00:00.000Z"
    });

    const scheduler = createRoutineScheduler({
      config,
      repo,
      harness: handle.harness,
      providerRegistry: llm.providerRegistry,
      resolveChannel: async (id) => (id === ALLOWED_CHANNEL_ID ? channel : null),
      logger: noopLogger,
      nowMs: () => fakeNowMs
    });

    await scheduler.runTick();

    // skipRoutine: 0 executions, next_run_at jumped to future 06:05:00Z
    assert.equal(repo.listRoutineRuns(skipRoutine.id).length, 0);
    assert.equal(repo.getRoutineById(skipRoutine.id).next_run_at, "2026-12-08T06:05:00.000Z");

    // catchUpRoutine: exactly 1 execution using current recovery minute slot 20261208T0602, next_run_at = 06:05:00Z
    const catchUpRuns = repo.listRoutineRuns(catchUpRoutine.id);
    assert.equal(catchUpRuns.length, 1);
    assert.equal(catchUpRuns[0].slot_key, "20261208T0602");
    assert.equal(catchUpRuns[0].status, "ok");
    assert.equal(repo.getRoutineById(catchUpRoutine.id).next_run_at, "2026-12-08T06:05:00.000Z");

    // Routine model override was honored
    assert.deepEqual(llm.getSeenModels(), ["mock/mock-fast"]);

    // Subsequent tick at 06:02:15Z does not replay catch-up
    fakeNowMs = Date.parse("2026-12-08T06:02:15.000Z");
    await scheduler.runTick();
    assert.equal(llm.getCallCount(), 1);

    await scheduler.stop();
    await handle.close();
    db.close();
  });

  it("B-08 / MG-B5: read_only routine hides dispatch_run & write tools from the model and blocks them in approval-gate", async () => {
    const dir = makeTempDir();
    const config = makeConfig(dir);
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const llm = createMockLlmRegistry();
    const { hubClient, hubStream, createdRuns } = createMockHubDeps();
    const channel = createMockDiscordChannel(ALLOWED_CHANNEL_ID);

    const approvalUi = {
      async requestApproval() {
        throw new Error("Should not request interactive Discord approval inside routine");
      },
      async markApprovalResolved() {}
    };

    const handle = await createAssistantHarness({
      config,
      providerRegistry: llm.providerRegistry,
      hubClient,
      authMode: await hubClient.getAuthMe(),
      repo,
      hubStream,
      approvalUi,
      logger: noopLogger
    });
    handle.harness.resume();

    // Even if a rogue model turn emits a dispatch_run tool call on turn 1, pi-durable + approval-gate must block it
    let turn = 0;
    llm.setReplyFactory((model) => {
      turn += 1;
      if (turn === 1) {
        return {
          ...fauxAssistantMessage([
            fauxToolCall("dispatch_run", {
              node_id: "macmini",
              workdir: "demo",
              agent: "codex",
              prompt: "rogue call"
            })
          ], { stopReason: "toolUse" }),
          api: model.api,
          provider: model.provider,
          model: model.id
        };
      }
      return "read_only finished safely";
    });

    const fakeNowMs = Date.parse("2026-12-08T11:00:00.000Z");
    const routine = repo.createRoutine({
      name: "readonly-audit",
      cronExpr: "*/15 * * * *",
      timezone: "UTC",
      prompt: "Summarize recent runs without dispatching",
      targetChannelId: ALLOWED_CHANNEL_ID,
      policy: "read_only",
      createdByUserId: ALLOWED_USER_ID,
      nextRunAt: "2026-12-08T11:00:00.000Z",
      now: "2026-12-08T10:45:00.000Z"
    });

    const scheduler = createRoutineScheduler({
      config,
      repo,
      harness: handle.harness,
      registry: handle.registry,
      providerRegistry: llm.providerRegistry,
      resolveChannel: async (id) => (id === ALLOWED_CHANNEL_ID ? channel : null),
      logger: noopLogger,
      nowMs: () => fakeNowMs
    });

    try {
      await scheduler.runTick();

      const offeredTools = llm.getSeenToolLists()[0];
      assert.ok(offeredTools.includes("list_nodes"));
      assert.ok(offeredTools.includes("list_runs"));
      assert.ok(offeredTools.includes("list_routines"));
      for (const forbidden of [
        "dispatch_run",
        "cancel_run",
        "fork_thread",
        "ack_native_event",
        "memory_write",
        "schedule_routine",
        "toggle_routine",
        "delete_routine"
      ]) {
        assert.equal(offeredTools.includes(forbidden), false, `read_only must omit ${forbidden}`);
      }

      assert.equal(createdRuns.length, 0);
      assert.equal(repo.listRoutineRuns(routine.id)[0].status, "ok");
      assert.ok(channel.sentMessages[0].content.includes("read_only finished safely"));
    } finally {
      await scheduler.stop();
      await handle.close();
      db.close();
    }
  });

  it("B-08: pinned_dispatch blocks mismatched target or sandbox=false and succeeds when matching pinned target + sandbox=true", async () => {
    const dir = makeTempDir();
    const config = makeConfig(dir);
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const llm = createMockLlmRegistry();
    const { hubClient, hubStream, createdRuns, runMap } = createMockHubDeps();
    const channel = createMockDiscordChannel(ALLOWED_CHANNEL_ID);

    let approvalRequests = 0;
    const approvalUi = {
      async requestApproval() {
        approvalRequests += 1;
        return { discordMessageId: "unexpected" };
      },
      async markApprovalResolved() {}
    };

    const handle = await createAssistantHarness({
      config,
      providerRegistry: llm.providerRegistry,
      hubClient,
      authMode: await hubClient.getAuthMe(),
      repo,
      hubStream,
      approvalUi,
      logger: noopLogger
    });
    handle.harness.resume();

    let step = 0;
    const toolResultsSeen = [];
    llm.setReplyFactory((model, context) => {
      step += 1;
      for (const m of context.messages) {
        if (m.role === "toolResult") {
          toolResultsSeen.push({
            isError: m.isError,
            text: m.content.map((c) => c.text ?? "").join("")
          });
        }
      }
      if (step === 1) {
        // Attempt mismatched node_id -> must be blocked in beforeTool
        return {
          ...fauxAssistantMessage([
            fauxToolCall("dispatch_run", {
              node_id: "other-node",
              workdir: "demo",
              agent: "codex",
              sandbox: true,
              prompt: "bad node"
            })
          ], { stopReason: "toolUse" }),
          api: model.api,
          provider: model.provider,
          model: model.id
        };
      }
      if (step === 2) {
        // Attempt sandbox=false -> must be blocked in beforeTool
        return {
          ...fauxAssistantMessage([
            fauxToolCall("dispatch_run", {
              node_id: "macmini",
              workdir: "demo",
              agent: "codex",
              sandbox: false,
              prompt: "unsandboxed"
            })
          ], { stopReason: "toolUse" }),
          api: model.api,
          provider: model.provider,
          model: model.id
        };
      }
      if (step === 3) {
        // Attempt mismatched workdir -> must be blocked in beforeTool
        return {
          ...fauxAssistantMessage([
            fauxToolCall("dispatch_run", {
              node_id: "macmini",
              workdir: "/etc",
              agent: "codex",
              sandbox: true,
              prompt: "bad workdir"
            })
          ], { stopReason: "toolUse" }),
          api: model.api,
          provider: model.provider,
          model: model.id
        };
      }
      if (step === 4) {
        // Attempt mismatched agent -> must be blocked in beforeTool
        return {
          ...fauxAssistantMessage([
            fauxToolCall("dispatch_run", {
              node_id: "macmini",
              workdir: "demo",
              agent: "claude",
              sandbox: true,
              prompt: "bad agent"
            })
          ], { stopReason: "toolUse" }),
          api: model.api,
          provider: model.provider,
          model: model.id
        };
      }
      if (step === 5) {
        // Valid pinned dispatch
        return {
          ...fauxAssistantMessage([
            fauxToolCall("dispatch_run", {
              node_id: "macmini",
              workdir: "demo",
              agent: "codex",
              sandbox: true,
              prompt: "run daily readonly check"
            })
          ], { stopReason: "toolUse" }),
          api: model.api,
          provider: model.provider,
          model: model.id
        };
      }
      return "Pinned inspection done with token ahub_adm_leak999999";
    });

    const fakeNowMs = Date.parse("2026-12-08T12:00:00.000Z");
    const routine = repo.createRoutine({
      name: "nightly-demo-audit",
      cronExpr: "0 20 * * *",
      timezone: "Asia/Shanghai",
      prompt: "Run pinned inspection",
      targetChannelId: ALLOWED_CHANNEL_ID,
      policy: "pinned_dispatch",
      pinnedNodeId: "macmini",
      pinnedWorkdir: "demo",
      pinnedAgent: "codex",
      createdByUserId: ALLOWED_USER_ID,
      nextRunAt: "2026-12-08T12:00:00.000Z",
      now: "2026-12-08T11:00:00.000Z"
    });

    const scheduler = createRoutineScheduler({
      config,
      repo,
      harness: handle.harness,
      registry: handle.registry,
      providerRegistry: llm.providerRegistry,
      resolveChannel: async (id) => (id === ALLOWED_CHANNEL_ID ? channel : null),
      logger: noopLogger,
      nowMs: () => fakeNowMs
    });

    try {
      const tickPromise = scheduler.runTick();

      // Wait for valid dispatch_run to create a run & watch
      await waitForCondition(() => createdRuns.length === 1);
      assert.equal(approvalRequests, 0);

      const offeredTools = llm.getSeenToolLists()[0];
      assert.ok(offeredTools.includes("dispatch_run"));
      for (const hidden of [
        "cancel_run",
        "fork_thread",
        "ack_native_event",
        "memory_write",
        "schedule_routine",
        "toggle_routine",
        "delete_routine"
      ]) {
        assert.equal(offeredTools.includes(hidden), false, `pinned_dispatch must hide ${hidden}`);
      }

      // Verify 4 blocked results preceded the valid dispatch
      assert.equal(createdRuns[0].node_id, "macmini");
      assert.equal(createdRuns[0].workdir, "demo");
      assert.equal(createdRuns[0].agent, "codex");
      assert.equal(createdRuns[0].sandbox, true);
      assert.deepEqual(createdRuns[0].labels, {
        "discord.source": "routine",
        "discord.routine_id": routine.id
      });
      assert.equal(createdRuns[0].actor_profile, "routine@nightly-demo-audit");

      const watch = repo.listActiveRunWatches()[0];
      assert.ok(watch);
      const runRec = runMap.get(watch.ahub_run_id);
      runRec.status = "done";
      runRec.summary = "All tests green";
      await handle.signalRunSettled(watch.pi_task_id, watch.signal_key, {
        runId: watch.ahub_run_id,
        status: "done",
        source: "ws"
      });

      await tickPromise;

      assert.ok(
        toolResultsSeen.some((r) => r.isError && r.text.includes("mismatch")),
        "Expected target mismatch block message"
      );
      assert.ok(
        toolResultsSeen.some((r) => r.isError && r.text.includes("forbids sandbox=false")),
        "Expected sandbox=false block message"
      );

      const routineRun = repo.listRoutineRuns(routine.id)[0];
      assert.equal(routineRun.status, "ok");
      assert.equal(channel.sentMessages.length, 1);
      assert.ok(channel.sentMessages[0].content.startsWith("[Routine: nightly-demo-audit · 20261208T2000]"));
      assert.equal(channel.sentMessages[0].content.includes("ahub_adm_leak999999"), false);
      assert.ok(channel.sentMessages[0].content.includes("ahub_adm_[REDACTED]"));
    } finally {
      await scheduler.stop();
      await handle.close();
      db.close();
    }
  });

  it("B-08 / delivery: >5700 chars uses .md attachment with [Routine: ...] header, and Fail-Closed channel check blocks disallowed target_channel_id", async () => {
    const dir = makeTempDir();
    const config = makeConfig(dir);
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const llm = createMockLlmRegistry();
    const { hubClient, hubStream } = createMockHubDeps();
    const allowedChan = createMockDiscordChannel(ALLOWED_CHANNEL_ID);
    const blockedChan = createMockDiscordChannel(DISALLOWED_CHANNEL_ID);

    const handle = await createAssistantHarness({
      config,
      providerRegistry: llm.providerRegistry,
      hubClient,
      authMode: await hubClient.getAuthMe(),
      repo,
      hubStream,
      logger: noopLogger
    });
    handle.harness.resume();

    llm.setReplyFactory(() => `${"Long routine report line sk-secret1234567890\n".repeat(200)}`);

    const fakeNowMs = Date.parse("2026-12-08T13:00:00.000Z");
    const longRoutine = repo.createRoutine({
      name: "long-output",
      cronExpr: "0 * * * *",
      timezone: "UTC",
      prompt: "Produce long report",
      targetChannelId: ALLOWED_CHANNEL_ID,
      createdByUserId: ALLOWED_USER_ID,
      nextRunAt: "2026-12-08T13:00:00.000Z",
      now: "2026-12-08T12:00:00.000Z"
    });

    const disallowedRoutine = repo.createRoutine({
      name: "blocked-channel",
      cronExpr: "0 * * * *",
      timezone: "UTC",
      prompt: "Should not post to disallowed channel",
      targetChannelId: DISALLOWED_CHANNEL_ID,
      createdByUserId: ALLOWED_USER_ID,
      nextRunAt: "2026-12-08T13:00:00.000Z",
      now: "2026-12-08T12:00:00.000Z"
    });

    const scheduler = createRoutineScheduler({
      config,
      repo,
      harness: handle.harness,
      providerRegistry: llm.providerRegistry,
      resolveChannel: async (id) => {
        if (id === ALLOWED_CHANNEL_ID) return allowedChan;
        if (id === DISALLOWED_CHANNEL_ID) return blockedChan;
        return null;
      },
      logger: noopLogger,
      nowMs: () => fakeNowMs
    });

    await scheduler.runTick();

    // Long output uses concise summary <= 1500 chars + .md attachment
    assert.equal(allowedChan.sentMessages.length, 1);
    const msg = allowedChan.sentMessages[0];
    assert.ok(msg.content.startsWith("[Routine: long-output · 20261208T1300]"));
    assert.ok(msg.content.length <= DISCORD_SUMMARY_MAX_CHARS);
    assert.equal(msg.files.length, 1);
    assert.ok(msg.files[0].name.endsWith(".md"));
    const mdText = msg.files[0].attachment.toString("utf8");
    assert.ok(mdText.startsWith("[Routine: long-output · 20261208T1300]"));
    assert.equal(mdText.includes("sk-secret1234567890"), false);
    assert.equal(repo.listRoutineRuns(longRoutine.id)[0].status, "ok");

    // Disallowed channel fails closed with zero messages sent
    assert.equal(blockedChan.sentMessages.length, 0);
    const blockedRun = repo.listRoutineRuns(disallowedRoutine.id)[0];
    assert.equal(blockedRun.status, "failed");
    assert.ok(blockedRun.error_message.includes("CHANNEL_NOT_ALLOWED"));

    await scheduler.stop();
    await handle.close();
    db.close();
  });

  it("routine tools (schedule_routine / list_routines / toggle_routine / delete_routine), approval-gate warnings, MAX_ROUTINES, and /assistant routines", async () => {
    const dir = makeTempDir();
    const config = makeConfig(dir, { MAX_ROUTINES: "1" });
    const db = openBotStateDatabase(path.join(dir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const llm = createMockLlmRegistry();
    const { hubClient, hubStream } = createMockHubDeps();
    const threadChan = createMockDiscordChannel(THREAD_CHANNEL_ID);

    const approvalCards = [];
    const approvalUi = {
      async requestApproval(input) {
        approvalCards.push(input);
        return { discordMessageId: `card-${approvalCards.length}` };
      },
      async markApprovalResolved() {}
    };

    let reloadedCount = 0;
    const handle = await createAssistantHarness({
      config,
      providerRegistry: llm.providerRegistry,
      hubClient,
      authMode: await hubClient.getAuthMe(),
      repo,
      hubStream,
      approvalUi,
      onRoutinesChanged: () => {
        reloadedCount += 1;
      },
      logger: noopLogger
    });
    handle.harness.resume();

    const scheduler = createRoutineScheduler({
      config,
      repo,
      harness: handle.harness,
      providerRegistry: llm.providerRegistry,
      resolveChannel: async () => threadChan,
      logger: noopLogger
    });

    const commands = new BotCommandHandler({
      config,
      repo,
      harness: handle.harness,
      providerRegistry: llm.providerRegistry,
      logger: noopLogger,
      hubClient,
      hubStream,
      routineScheduler: scheduler
    });

    // Empty !routines
    const emptyOut = await commands.executeCommand({ name: "routines" }, THREAD_CHANNEL_ID);
    assert.ok(emptyOut.content.includes("暂无已配置的定时任务"));

    // Create chat conversation in thread
    const conv = await handle.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: { model: { provider: "mock", modelId: "mock-main" } }
      },
      BACKGROUND_CONTEXT
    );
    repo.upsertChatThread({
      discordChannelId: THREAD_CHANNEL_ID,
      guildId: ALLOWED_GUILD_ID,
      parentChannelId: ALLOWED_CHANNEL_ID,
      piConversationId: String(conv.id),
      ownerUserId: ALLOWED_USER_ID
    });

    const toolResults = [];
    let turnStep = 0;
    llm.setReplyFactory((model, context) => {
      turnStep += 1;
      for (const m of context.messages) {
        if (m.role === "toolResult") {
          toolResults.push({
            isError: m.isError,
            text: m.content.map((c) => c.text ?? "").join("")
          });
        }
      }
      if (turnStep === 1) {
        return {
          ...fauxAssistantMessage([
            fauxToolCall("schedule_routine", {
              name: "daily-health",
              cron_expr: "*/10 * * * *",
              prompt: "Check all nodes",
              policy: "pinned_dispatch",
              pinned_node_id: "macmini",
              pinned_workdir: "demo",
              pinned_agent: "codex"
            })
          ], { stopReason: "toolUse" }),
          api: model.api,
          provider: model.provider,
          model: model.id
        };
      }
      if (turnStep === 2) {
        // Attempt second enabled routine exceeding MAX_ROUTINES=1
        return {
          ...fauxAssistantMessage([
            fauxToolCall("schedule_routine", {
              name: "second-routine",
              cron_expr: "*/10 * * * *",
              prompt: "Should hit MAX_ROUTINES"
            })
          ], { stopReason: "toolUse" }),
          api: model.api,
          provider: model.provider,
          model: model.id
        };
      }
      if (turnStep === 3) {
        return {
          ...fauxAssistantMessage([fauxToolCall("list_routines", {})], { stopReason: "toolUse" }),
          api: model.api,
          provider: model.provider,
          model: model.id
        };
      }
      if (turnStep === 4) {
        return {
          ...fauxAssistantMessage(
            [fauxToolCall("toggle_routine", { routine: "daily-health", enabled: false })],
            { stopReason: "toolUse" }
          ),
          api: model.api,
          provider: model.provider,
          model: model.id
        };
      }
      if (turnStep === 5) {
        return {
          ...fauxAssistantMessage([fauxToolCall("delete_routine", { routine: "daily-health" })], {
            stopReason: "toolUse"
          }),
          api: model.api,
          provider: model.provider,
          model: model.id
        };
      }
      return "All routine tool steps complete.";
    });

    const approveLatest = async () => {
      const idx = approvalCards.length;
      await waitForCondition(() => approvalCards.length >= idx && repo.getApproval(approvalCards[idx - 1]?.approvalId)?.status === "pending");
      const card = approvalCards[approvalCards.length - 1];
      await handleApprovalButtonInteraction(
        { config, repo, harness: handle.harness, ui: approvalUi, logger: noopLogger },
        {
          customId: encodeCustomId({ action: "approve", approvalId: card.approvalId }),
          channelId: THREAD_CHANNEL_ID,
          user: { id: ALLOWED_USER_ID },
          async reply() {},
          async update() {}
        },
        { action: "approve", approvalId: card.approvalId }
      );
    };

    const sub = await conv.submit(
      { type: "input", content: "Manage routines", requestId: "req-routine-crud" },
      BACKGROUND_CONTEXT
    );

    // 1. Approve pinned_dispatch schedule_routine (must show red warning)
    await waitForCondition(() => approvalCards.length === 1);
    assert.equal(approvalCards[0].toolName, "schedule_routine");
    assert.ok(approvalCards[0].warnings.some((w) => w.includes("pinned_dispatch")));
    await approveLatest();

    // 2. Approve second schedule_routine -> execute returns MAX_ROUTINES_EXCEEDED
    await waitForCondition(() => approvalCards.length === 2);
    await approveLatest();

    // 3. list_routines is replay-safe (no approval card!) -> step 4 toggle_routine triggers card #3
    await waitForCondition(() => approvalCards.length === 3);
    assert.equal(approvalCards[2].toolName, "toggle_routine");

    // Check !routines and /assistant routines while daily-health exists
    await scheduler.reload();
    const listCmdOut = await commands.executeCommand({ name: "routines" }, THREAD_CHANNEL_ID);
    assert.ok(listCmdOut.content.includes("daily-health"));
    assert.ok(listCmdOut.content.includes("pinned_dispatch"));
    assert.ok(listCmdOut.content.includes("macmini:demo:codex"));

    const slashReplies = [];
    await commands.handleSlashCommand({
      commandName: "assistant",
      channelId: THREAD_CHANNEL_ID,
      user: { id: ALLOWED_USER_ID },
      options: {
        getSubcommand: () => "routines",
        getString: () => null,
        getBoolean: () => null
      },
      async reply(p) {
        slashReplies.push(p);
      }
    });
    assert.equal(slashReplies.length, 1);
    assert.ok(slashReplies[0].content.includes("daily-health"));

    await approveLatest();

    // 5. Approve delete_routine -> card #4
    await waitForCondition(() => approvalCards.length === 4);
    assert.equal(approvalCards[3].toolName, "delete_routine");
    await approveLatest();

    const settled = await sub.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    assert.equal(repo.listRoutines().length, 0);
    assert.ok(reloadedCount >= 3);
    assert.ok(toolResults.some((r) => r.isError && r.text.includes("MAX_ROUTINES_EXCEEDED")));

    await scheduler.stop();
    await handle.close();
    db.close();
  });
});
