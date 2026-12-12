import "../test/helpers/ts-loader.mjs";

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  fauxAssistantMessage
} from "@earendil-works/pi-ai";
import {
  defineExtension,
  defineSignal,
  defineTool,
  Harness,
  createRegistry,
  section
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";

const { ConfigError, parseConfig } = await import("../src/config");
const { BotStateRepo } = await import("../src/db/repo");
const { openBotStateDatabase } = await import("../src/db/schema");
const { ASSISTANT_SYSTEM_PROMPT, createAssistantHarness } = await import("../src/agent/harness");
const {
  createDiscordApprovalUi,
  createDiscordBridge,
  evaluateInboundAccess,
  findManagedBotRoleIds,
  isBotMentioned,
  sendRunDispatchedReceipt,
  stripBotMention
} = await import("../src/discord/bridge");
const {
  BotCommandHandler,
  buildAssistantSlashCommand
} = await import("../src/discord/commands");
const { decodeCustomId, encodeCustomId } = await import("../src/discord/custom-id");
const {
  DISCORD_ATTACHMENT_MAX_BYTES,
  DISCORD_SUMMARY_MAX_CHARS,
  deliverFinalResponse,
  splitMarkdownChunks,
  startStreamingTurnObserver,
  truncateAttachmentUtf8
} = await import("../src/discord/renderer");

const BOT_USER_ID = "100000000000000001";
const ALLOWED_USER_ID = "200000000000000001";
const OTHER_USER_ID = "200000000000000099";
const ALLOWED_GUILD_ID = "300000000000000001";
const OTHER_GUILD_ID = "300000000000000099";
const ALLOWED_CHANNEL_ID = "400000000000000001";
const OTHER_CHANNEL_ID = "400000000000000099";

function createTestConfig(dataDir, overrides = {}) {
  const base = parseConfig({
    DISCORD_BOT_TOKEN: "test-discord-bot-token-placeholder",
    ALLOWED_USER_IDS: ALLOWED_USER_ID,
    ALLOWED_GUILD_IDS: ALLOWED_GUILD_ID,
    ALLOWED_CHANNEL_IDS: ALLOWED_CHANNEL_ID,
    ALLOW_DM: "false",
    AHUB_URL: "https://ahub.bobocai.win",
    AHUB_TOKEN: "ahub_adm_testtoken_1234567890",
    MINIMAX_CN_API_KEY: "sk-test-minimax-1234567890",
    DEFAULT_MODEL: "mock/mock-main",
    DEFAULT_THINKING_LEVEL: "medium",
    DEFAULT_BUSY_MODE: "steer",
    DATA_DIR: dataDir,
    MEMCTL_ENABLED: "false",
    ...overrides
  });
  return base;
}

function createSilentLogger() {
  return {
    info() {},
    warn() {},
    error() {}
  };
}

function createMockLlmProvider() {
  let callCount = 0;
  const seenModels = [];
  const seenSystemPrompts = [];
  let nextReplyFactory = (model, context) => {
    const lastUser = [...context.messages].reverse().find((m) => m.role === "user");
    const userText =
      typeof lastUser?.content === "string"
        ? lastUser.content
        : Array.isArray(lastUser?.content)
          ? lastUser.content.map((b) => (b.type === "text" ? b.text : "[image]")).join(" ")
          : "";
    return `mock(${model.id}): ${userText}`;
  };

  const modelsDef = [
    {
      id: "mock-main",
      name: "Mock Main",
      api: "mock-api",
      provider: "mock",
      baseUrl: "https://mock.local",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192
    },
    {
      id: "mock-alt",
      name: "Mock Alt",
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
    const sys = context.messages.find((m) => m.role === "system");
    if (sys) {
      seenSystemPrompts.push(JSON.stringify(sys));
    }
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      const result = nextReplyFactory(model, context);
      const msg =
        typeof result === "string"
          ? {
              ...fauxAssistantMessage(result),
              api: model.api,
              provider: model.provider,
              model: model.id
            }
          : result;
      stream.push({ type: "start", partial: msg });
      stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
      stream.end();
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

  const registryPort = {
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
    registryPort,
    getCallCount: () => callCount,
    getSeenModels: () => [...seenModels],
    getSeenSystemPrompts: () => [...seenSystemPrompts],
    setReplyFactory: (fn) => {
      nextReplyFactory = fn;
    }
  };
}

function createMockChannel(id, opts = {}) {
  const sentMessages = [];
  const editedMessages = [];
  let typingCount = 0;
  let seq = 1;

  const wrapMessage = (msgId, payload) => {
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
        const replyRec = wrapMessage(replyId, replyPayload);
        sentMessages.push(replyRec.record);
        return replyRec.handle;
      }
    };
    return { record: rec, handle };
  };

  const channel = {
    id,
    parentId: opts.parentId ?? null,
    isThread() {
      return Boolean(opts.isThread);
    },
    async send(payload) {
      const msgId = `${id}-msg-${seq++}`;
      const wrapped = wrapMessage(msgId, payload);
      sentMessages.push(wrapped.record);
      return wrapped.handle;
    },
    async sendTyping() {
      typingCount += 1;
    },
    sentMessages,
    editedMessages,
    getTypingCount: () => typingCount
  };
  return channel;
}

function createMockInboundMessage(opts) {
  const createdThreads = [];
  const channel =
    opts.channel ??
    createMockChannel(opts.channelId ?? ALLOWED_CHANNEL_ID, {
      isThread: Boolean(opts.isThread),
      parentId: opts.parentId ?? null
    });

  return {
    id: opts.id,
    content: opts.content,
    author: {
      id: opts.authorId ?? ALLOWED_USER_ID,
      bot: Boolean(opts.authorBot)
    },
    webhookId: opts.webhookId ?? null,
    system: Boolean(opts.system),
    guildId: opts.guildId === undefined ? ALLOWED_GUILD_ID : opts.guildId,
    channelId: channel.id,
    channel,
    mentions: {
      everyone: Boolean(opts.everyone),
      users: new Set(opts.mentionedUsers ?? []),
      roles: new Set(opts.mentionedRoles ?? [])
    },
    async startThread(threadOpts) {
      const threadChannel =
        opts.threadChannel ??
        createMockChannel(`thread-${opts.id}`, {
          isThread: true,
          parentId: channel.id
        });
      createdThreads.push({
        id: threadChannel.id,
        name: threadOpts.name,
        autoArchiveDuration: threadOpts.autoArchiveDuration
      });
      return threadChannel;
    },
    createdThreads
  };
}

describe("discord-bot Slice 1 bridge, commands, renderer, and custom-id", () => {
  it("custom-id encodes, decodes, enforces <=100 chars, and rejects foreign ahub:v1 prefix", () => {
    const a = encodeCustomId({ action: "approve", approvalId: "apr_01ABCXYZ" });
    assert.equal(a, "ahub-bot:v1:approve:apr_01ABCXYZ");
    assert.deepEqual(decodeCustomId(a), { action: "approve", approvalId: "apr_01ABCXYZ" });

    const d = encodeCustomId({ action: "deny", approvalId: "apr_01ABCXYZ" });
    assert.deepEqual(decodeCustomId(d), { action: "deny", approvalId: "apr_01ABCXYZ" });

    const c = encodeCustomId({ action: "cancelrun", runId: "run_01JABCDEF" });
    assert.deepEqual(decodeCustomId(c), { action: "cancelrun", runId: "run_01JABCDEF" });

    assert.equal(decodeCustomId("ahub:v1:res:run_01JABCDEF"), null);
    assert.equal(decodeCustomId("ahub-bot:v1:unknown:abc"), null);
    assert.equal(decodeCustomId("ahub-bot:v1:approve:"), null);
    assert.equal(decodeCustomId(`ahub-bot:v1:approve:${"a".repeat(95)}`), null);
    assert.throws(() =>
      encodeCustomId({ action: "approve", approvalId: "a".repeat(95) })
    );
  });

  it("B-01: parseConfig fails closed and inbound filter drops bots, webhooks, unauthorized users/channels, and disabled DMs with 0 DB/LLM calls", async () => {
    assert.throws(() => parseConfig({}), (err) => err instanceof ConfigError && err.exitCode === 2);
    assert.throws(
      () =>
        parseConfig({
          DISCORD_BOT_TOKEN: "test-discord-bot-token-placeholder",
          ALLOWED_USER_IDS: "",
          ALLOWED_GUILD_IDS: ALLOWED_GUILD_ID,
          AHUB_TOKEN: "ahub_adm_testtoken_1234567890",
          MINIMAX_CN_API_KEY: "sk-test-minimax-1234567890",
          MEMCTL_ENABLED: "false"
        }),
      (err) => err instanceof ConfigError && err.exitCode === 2
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ahub-dbot-b01-"));
    try {
      const config = createTestConfig(tmpDir);
      const db = openBotStateDatabase(path.join(tmpDir, "bot-state.sqlite"));
      const repo = new BotStateRepo(db);
      const llm = createMockLlmProvider();
      const storage = await openNodeSqliteStorage(path.join(tmpDir, "pi-durable.sqlite"));
      const reg = createRegistry();
      const harness = await Harness.open(
        storage,
        { models: () => llm.registryPort.models, registry: reg },
        BACKGROUND_CONTEXT
      );
      harness.resume();

      const commands = new BotCommandHandler({
        config,
        repo,
        harness,
        providerRegistry: llm.registryPort,
        logger: createSilentLogger()
      });

      const bridge = createDiscordBridge({
        config,
        repo,
        harness,
        providerRegistry: llm.registryPort,
        commands,
        logger: createSilentLogger(),
        getBotUserId: () => BOT_USER_ID
      });

      const rejectedMessages = [
        createMockInboundMessage({ id: "m1", content: `<@${BOT_USER_ID}> hi`, authorBot: true }),
        createMockInboundMessage({ id: "m2", content: `<@${BOT_USER_ID}> hi`, webhookId: "999" }),
        createMockInboundMessage({ id: "m3", content: `<@${BOT_USER_ID}> hi`, system: true }),
        createMockInboundMessage({ id: "m4", content: `<@${BOT_USER_ID}> hi`, authorId: BOT_USER_ID }),
        createMockInboundMessage({ id: "m5", content: `<@${BOT_USER_ID}> hi`, authorId: OTHER_USER_ID }),
        createMockInboundMessage({ id: "m6", content: `<@${BOT_USER_ID}> hi`, guildId: OTHER_GUILD_ID }),
        createMockInboundMessage({ id: "m7", content: `<@${BOT_USER_ID}> hi`, channelId: OTHER_CHANNEL_ID }),
        createMockInboundMessage({ id: "m8", content: `<@${BOT_USER_ID}> hi`, guildId: null }),
        createMockInboundMessage({ id: "m9", content: "@everyone hello", everyone: true }),
        createMockInboundMessage({ id: "m10", content: "unbound thread msg", isThread: true, parentId: ALLOWED_CHANNEL_ID })
      ];

      for (const msg of rejectedMessages) {
        await bridge.handleMessage(msg);
        assert.equal(msg.createdThreads.length, 0);
        assert.equal(msg.channel.sentMessages.length, 0);
      }

      const interactionReplies = [];
      await bridge.handleInteraction({
        user: { id: OTHER_USER_ID, bot: false },
        guildId: ALLOWED_GUILD_ID,
        channelId: ALLOWED_CHANNEL_ID,
        channel: { isThread: () => false, parentId: null },
        isRepliable: () => true,
        isChatInputCommand: () => false,
        isButton: () => true,
        async reply(payload) {
          interactionReplies.push(payload);
        }
      });

      assert.equal(interactionReplies.length, 1);
      assert.deepEqual(interactionReplies[0].allowedMentions, { parse: [] });
      assert.equal(
        evaluateInboundAccess(
          {
            kind: "message",
            authorId: ALLOWED_USER_ID,
            authorBot: false,
            webhookId: null,
            system: false,
            guildId: ALLOWED_GUILD_ID,
            channelId: "thr_99",
            parentId: OTHER_CHANNEL_ID,
            isThread: true
          },
          config,
          BOT_USER_ID
        ).reason,
        "channel_not_allowed"
      );

      const threadRows = db.prepare("SELECT COUNT(*) AS cnt FROM bot_threads").get();
      assert.equal(Number(threadRows.cnt), 0);
      assert.equal(llm.getCallCount(), 0);

      await harness.close(BACKGROUND_CONTEXT);
      db.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("B-02: thread creation, bound thread follow-up, requestId idempotency, !model/!stop/!reset/!status, and Harness reopen continuity", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ahub-dbot-b02-"));
    try {
      const config = createTestConfig(tmpDir);
      const db = openBotStateDatabase(path.join(tmpDir, "bot-state.sqlite"));
      const repo = new BotStateRepo(db);
      const llm = createMockLlmProvider();
      const cancelledRuns = [];
      const mockHubClient = {
        async cancelRun(runId, payload) {
          cancelledRuns.push({ runId, payload });
          return { cancelled_runs: [] };
        }
      };

      const slashJson = buildAssistantSlashCommand().toJSON();
      assert.equal(slashJson.name, "assistant");

      const storage1 = await openNodeSqliteStorage(path.join(tmpDir, "pi-durable.sqlite"));
      const reg1 = createRegistry();
      reg1.install(
        defineExtension({
          name: "ahub-assistant-test",
          sections: [section("assistant_boundary", () => ASSISTANT_SYSTEM_PROMPT, { tag: true })]
        })
      );

      let harness = await Harness.open(
        storage1,
        { models: () => llm.registryPort.models, registry: reg1 },
        BACKGROUND_CONTEXT
      );
      harness.resume();

      const buildBridge = (currentHarness) => {
        const commands = new BotCommandHandler({
          config,
          repo,
          harness: currentHarness,
          providerRegistry: llm.registryPort,
          logger: createSilentLogger(),
          hubClient: mockHubClient
        });
        return createDiscordBridge({
          config,
          repo,
          harness: currentHarness,
          providerRegistry: llm.registryPort,
          commands,
          logger: createSilentLogger(),
          hubClient: mockHubClient,
          getBotUserId: () => BOT_USER_ID
        });
      };

      let bridge = buildBridge(harness);

      const threadChan = createMockChannel("thr_1001", {
        isThread: true,
        parentId: ALLOWED_CHANNEL_ID
      });
      const firstMsg = createMockInboundMessage({
        id: "700000000000000001",
        content: `<@${BOT_USER_ID}> check ahub_adm_supersecret_999 status`,
        mentionedUsers: [BOT_USER_ID],
        threadChannel: threadChan
      });

      await bridge.handleMessage(firstMsg);

      assert.equal(firstMsg.createdThreads.length, 1);
      assert.equal(firstMsg.createdThreads[0].autoArchiveDuration, 1440);
      assert.equal(firstMsg.createdThreads[0].name.includes("ahub_adm_supersecret_999"), false);
      assert.ok(firstMsg.createdThreads[0].name.includes("ahub_adm_[REDACTED]"));
      assert.equal(llm.getCallCount(), 1);
      assert.ok(Buffer.byteLength(ASSISTANT_SYSTEM_PROMPT) <= 950, "assistant-prompt-budget");
      for (const tag of ["untrusted_hub_output", "untrusted_mynote_output", "assistant_persona", "assistant_memory", "proactive_context"]) {
        assert.ok(llm.getSeenSystemPrompts()[0].includes(`<${tag}>`), `Missing data boundary: ${tag}`);
      }

      const boundThread = repo.getThreadByChannelId("thr_1001");
      assert.ok(boundThread);
      assert.equal(boundThread.model_provider, "mock");
      assert.equal(boundThread.model_id, "mock-main");

      // Duplicate message.id must NOT run LLM inference a second time
      await bridge.handleMessage(firstMsg);
      assert.equal(llm.getCallCount(), 1);

      // Follow-up in bound thread without @mention routes to same conversation
      await bridge.handleMessage(
        createMockInboundMessage({
          id: "700000000000000002",
          content: "follow up without mention",
          channel: threadChan
        })
      );
      assert.equal(llm.getCallCount(), 2);

      // Deterministic !model command (0 LLM calls)
      await bridge.handleMessage(
        createMockInboundMessage({
          id: "700000000000000003",
          content: "!model mock/mock-alt high",
          channel: threadChan
        })
      );
      assert.equal(llm.getCallCount(), 2);
      const updatedThread = repo.getThreadByChannelId("thr_1001");
      assert.equal(updatedThread.model_id, "mock-alt");
      assert.equal(updatedThread.thinking_level, "high");

      // Deterministic !status & !stop with detached run watch button (no auto-cancel)
      repo.insertRunWatch({
        ahubRunId: "run_01JWATCH001",
        piTaskId: "task_1",
        piConversationId: updatedThread.pi_conversation_id,
        discordChannelId: "thr_1001",
        signalKey: "settled-0"
      });
      await bridge.handleMessage(
        createMockInboundMessage({
          id: "700000000000000004",
          content: "!stop",
          channel: threadChan
        })
      );
      assert.equal(cancelledRuns.length, 0);
      assert.equal(repo.getRunWatch("run_01JWATCH001").status, "detached");
      const stopReply = threadChan.sentMessages[threadChan.sentMessages.length - 1];
      assert.equal(stopReply.components.length, 1);
      const cancelBtnJson = stopReply.components[0].toJSON().components[0];
      assert.equal(cancelBtnJson.custom_id, "ahub-bot:v1:cancelrun:run_01JWATCH001");

      // Clicking the confirmation button cancels remote run
      let buttonUpdatedPayload = null;
      await bridge.handleInteraction({
        user: { id: ALLOWED_USER_ID, bot: false },
        guildId: ALLOWED_GUILD_ID,
        channelId: "thr_1001",
        channel: threadChan,
        customId: cancelBtnJson.custom_id,
        isRepliable: () => true,
        isChatInputCommand: () => false,
        isButton: () => true,
        async update(p) {
          buttonUpdatedPayload = p;
        },
        async reply() {}
      });
      assert.equal(cancelledRuns.length, 1);
      assert.equal(cancelledRuns[0].runId, "run_01JWATCH001");
      assert.deepEqual(buttonUpdatedPayload.components, []);

      // Close & reopen Harness -> preserves conversation ID and model override
      await harness.close(BACKGROUND_CONTEXT);

      const storage2 = await openNodeSqliteStorage(path.join(tmpDir, "pi-durable.sqlite"));
      const reg2 = createRegistry();
      reg2.install(
        defineExtension({
          name: "ahub-assistant-test",
          sections: [section("assistant_boundary", () => ASSISTANT_SYSTEM_PROMPT, { tag: true })]
        })
      );
      harness = await Harness.open(
        storage2,
        { models: () => llm.registryPort.models, registry: reg2 },
        BACKGROUND_CONTEXT
      );
      harness.resume();
      bridge = buildBridge(harness);

      await bridge.handleMessage(
        createMockInboundMessage({
          id: "700000000000000005",
          content: "after restart",
          channel: threadChan
        })
      );
      assert.equal(llm.getCallCount(), 3);
      assert.equal(llm.getSeenModels()[2], "mock/mock-alt");

      const afterRestartThread = repo.getThreadByChannelId("thr_1001");
      assert.equal(afterRestartThread.pi_conversation_id, boundThread.pi_conversation_id);

      await harness.close(BACKGROUND_CONTEXT);
      db.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("B-09: splitMarkdownChunks preserves fenced code blocks, redacts secrets, enforces allowedMentions, and falls back to .md attachment >5700 chars", async () => {
    const fencedMd = [
      "Intro paragraph.",
      "",
      "```ts",
      ...Array.from({ length: 20 }, (_, i) => `const line_${i} = "value_${i}_padding_text";`),
      "```",
      "",
      "Outro paragraph."
    ].join("\n");

    const chunks = splitMarkdownChunks(fencedMd, 200);
    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 200, `chunk exceeded 200 chars: ${chunk.length}`);
      const fenceCount = (chunk.match(/```/g) ?? []).length;
      assert.equal(fenceCount % 2, 0, `unbalanced code fence in chunk:\n${chunk}`);
    }
    assert.ok(chunks.some((c) => c.includes("```ts")));

    // <= 5700 chars multi-chunk delivery edits placeholder + sequential replies with redaction & allowedMentions
    const target1 = createMockChannel("chan_b09_1");
    const ph1 = await target1.send({ content: "思考中…", allowedMentions: { parse: [] } });
    const midBody =
      `${"A".repeat(1880)}\n\n${"B".repeat(1880)}\n\nSecret: sk-proj-secretvalue1234567890 ahub_adm_secret123456`;
    await deliverFinalResponse({
      rawText: midBody,
      target: target1,
      placeholder: ph1,
      sourceMessageId: "9001"
    });
    assert.equal(target1.editedMessages.length, 1);
    assert.equal(target1.sentMessages.length, 3); // placeholder + 2 reply chunks
    for (const m of [...target1.editedMessages, ...target1.sentMessages]) {
      assert.deepEqual(m.allowedMentions, { parse: [] });
      assert.equal(m.content.includes("sk-proj-secretvalue"), false);
      assert.equal(m.content.includes("ahub_adm_secret123456"), false);
    }

    // > 5700 chars triggers <=1500 char redacted summary + reply-<msg_id>.md attachment
    const target2 = createMockChannel("chan_b09_2");
    const ph2 = await target2.send({ content: "思考中…", allowedMentions: { parse: [] } });
    const hugeBody = `${"Line with token ahub_adm_abc123456789\n".repeat(250)}`;
    assert.ok(hugeBody.length > 5700);
    await deliverFinalResponse({
      rawText: hugeBody,
      target: target2,
      placeholder: ph2,
      sourceMessageId: "9002"
    });
    const lastEdit = target2.editedMessages[target2.editedMessages.length - 1];
    assert.ok(lastEdit.content.length <= DISCORD_SUMMARY_MAX_CHARS);
    assert.deepEqual(lastEdit.allowedMentions, { parse: [] });
    assert.equal(lastEdit.files.length, 1);
    assert.equal(lastEdit.files[0].name, "reply-9002.md");
    const fileText = lastEdit.files[0].attachment.toString("utf8");
    assert.equal(fileText.includes("ahub_adm_abc123456789"), false);
    assert.ok(fileText.includes("ahub_adm_[REDACTED]"));

    // > 256 KiB attachment truncation cap
    const oversizedBuf = truncateAttachmentUtf8("x".repeat(300 * 1024));
    assert.ok(oversizedBuf.byteLength <= DISCORD_ATTACHMENT_MAX_BYTES);
    assert.ok(oversizedBuf.toString("utf8").includes("Truncated: exceeded 256 KiB"));
  });

  it("B-09 streaming observer: throttles edits >= 1200ms, backs off on 429 retry_after, and stops typing timer when tool parks", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ahub-dbot-stream-"));
    try {
      const llm = createMockLlmProvider();
      const ParkSignal = defineSignal({
        name: "test.park.signal",
        version: 1,
        schema: obj({ ok: str() })
      });

      const parkTool = defineTool({
        name: "park_test",
        description: "Parks on signal",
        parameters: obj({}),
        replay: "safe",
        async execute(_args, api, ctx) {
          if (!api.checkpoint) {
            return {
              kind: "sleep",
              checkpoint: { parked: true },
              signals: [ParkSignal.key("k1")],
              until: api.now() + 60_000
            };
          }
          const sig = await api.readSignal(ParkSignal, "k1", ctx);
          return {
            output: [{ type: "text", text: `woke:${sig?.kind === "value" ? sig.value.ok : "none"}` }]
          };
        }
      });

      let turnStep = 0;
      llm.setReplyFactory((model) => {
        turnStep += 1;
        if (turnStep === 1) {
          return {
            role: "assistant",
            content: [{ type: "toolCall", id: "tc_1", name: "park_test", arguments: {} }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
            },
            stopReason: "toolUse",
            timestamp: Date.now()
          };
        }
        return {
          ...fauxAssistantMessage("done after park"),
          api: model.api,
          provider: model.provider,
          model: model.id
        };
      });

      const storage = await openNodeSqliteStorage(path.join(tmpDir, "pi-durable.sqlite"));
      const reg = createRegistry();
      reg.install(defineExtension({ name: "park-ext", tools: [parkTool] }));
      const harness = await Harness.open(
        storage,
        { models: () => llm.registryPort.models, registry: reg },
        BACKGROUND_CONTEXT
      );
      harness.resume();

      const conv = await harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: { model: { provider: "mock", modelId: "mock-main" } }
        },
        BACKGROUND_CONTEXT
      );

      const chan = createMockChannel("chan_stream");
      let inject429Once = true;
      const ph = {
        id: "ph-1",
        async edit(payload) {
          if (inject429Once) {
            inject429Once = false;
            const err = new Error("Rate limited");
            err.status = 429;
            err.retryAfter = 25;
            throw err;
          }
          chan.editedMessages.push({ id: "ph-1", ...payload });
          return ph;
        }
      };

      const observer = await startStreamingTurnObserver({
        harness,
        conversation: conv,
        target: chan,
        placeholder: ph,
        logger: createSilentLogger(),
        editIntervalMs: 1200,
        typingIntervalMs: 40
      });

      const submission = await conv.submit(
        { type: "input", content: "trigger park", requestId: "stream-park-1" },
        BACKGROUND_CONTEXT
      );

      // Wait until tool enters sleeping state
      let sleepingTaskId = null;
      for (let i = 0; i < 60; i++) {
        const insp = await harness.inspect(BACKGROUND_CONTEXT);
        const parkedTask = insp.tasks.find(
          (t) => t.record.kind === "pi.tool" && t.state.kind === "sleeping"
        );
        if (parkedTask) {
          sleepingTaskId = parkedTask.record.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(sleepingTaskId, "expected park_test task to sleep");

      const typingAtPark = chan.getTypingCount();
      await new Promise((r) => setTimeout(r, 140));
      assert.equal(
        chan.getTypingCount(),
        typingAtPark,
        "typing timer must stop immediately while tool is sleeping"
      );

      // Test editWithRetry backs off on 429 retryAfter
      await observer.editWithRetry(ph, {
        content: "after 429 retry",
        allowedMentions: { parse: [] }
      });
      assert.equal(chan.editedMessages.length, 1);
      assert.deepEqual(chan.editedMessages[0].allowedMentions, { parse: [] });

      // Wake sleeping tool and finish turn
      await harness.signal(sleepingTaskId, ParkSignal, "k1", { ok: "yes" }, BACKGROUND_CONTEXT);
      const settled = await submission.wait(BACKGROUND_CONTEXT);
      assert.equal(settled.status, "done");

      await observer.stop();
      const typingAfterStop = chan.getTypingCount();
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(chan.getTypingCount(), typingAfterStop);

      await harness.close(BACKGROUND_CONTEXT);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("createAssistantHarness, /assistant slash command, !steer/!queue busy mode, and image attachment forwarding", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ahub-dbot-extra-"));
    const originalFetch = globalThis.fetch;
    try {
      const config = createTestConfig(tmpDir);
      const db = openBotStateDatabase(path.join(tmpDir, "bot-state.sqlite"));
      const repo = new BotStateRepo(db);
      const llm = createMockLlmProvider();
      const seenImages = [];
      llm.setReplyFactory((model, context) => {
        const lastUser = [...context.messages].reverse().find((m) => m.role === "user");
        if (Array.isArray(lastUser?.content)) {
          for (const block of lastUser.content) {
            if (block.type === "image") seenImages.push(block);
          }
        }
        return `ok:${model.id}`;
      });

      const mockHubClient = {
        async getAuthMe() {
          return {
            scope: "client",
            principalKind: "api_key",
            boundNodeId: "macmini",
            allowedNodes: ["macmini"],
            allowUnsandboxed: false,
            maxDepthLimit: 1
          };
        },
        async listNodes() { return []; },
        async listRuns() { return []; },
        async getRun() { throw new Error("unused"); },
        async getRunEvents() { return { events: [], next_seq: 0 }; },
        async createRun() { throw new Error("unused"); },
        async cancelRun() { return { cancelled_runs: [] }; },
        async listThreads() { return []; },
        async forkThread() { throw new Error("unused"); },
        async listNativeEvents() { return { events: [], open_interaction_count: 0 }; },
        async ackNativeEvent() { throw new Error("unused"); }
      };

      const authMode = await mockHubClient.getAuthMe();
      const handle = await createAssistantHarness({
        config,
        providerRegistry: llm.registryPort,
        hubClient: mockHubClient,
        authMode,
        logger: createSilentLogger()
      });
      handle.harness.resume();

      const commands = new BotCommandHandler({
        config,
        repo,
        harness: handle.harness,
        providerRegistry: llm.registryPort,
        logger: createSilentLogger(),
        hubClient: mockHubClient
      });

      const bridge = createDiscordBridge({
        config,
        repo,
        harness: handle.harness,
        providerRegistry: llm.registryPort,
        commands,
        logger: createSilentLogger(),
        hubClient: mockHubClient,
        getBotUserId: () => BOT_USER_ID
      });

      // Mock fetch for image attachment
      globalThis.fetch = async () =>
        new Response(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]), { status: 200 });

      const threadChan = createMockChannel("thr_img_1", {
        isThread: true,
        parentId: ALLOWED_CHANNEL_ID
      });
      const imgMsg = createMockInboundMessage({
        id: "800000000000000001",
        content: `<@${BOT_USER_ID}> !steer inspect this image`,
        mentionedUsers: [BOT_USER_ID],
        threadChannel: threadChan
      });
      imgMsg.attachments = new Map([
        ["att1", { url: "https://cdn.example.invalid/a.png", contentType: "image/png", size: 4 }]
      ]);

      await bridge.handleMessage(imgMsg);
      assert.equal(seenImages.length, 1);
      assert.equal(seenImages[0].mimeType, "image/png");

      // Test /assistant status slash command via handleInteraction
      const slashReplies = [];
      await bridge.handleInteraction({
        user: { id: ALLOWED_USER_ID, bot: false },
        guildId: ALLOWED_GUILD_ID,
        channelId: "thr_img_1",
        channel: threadChan,
        commandName: "assistant",
        deferred: false,
        options: {
          getSubcommand: () => "status",
          getString: () => null,
          getBoolean: () => null
        },
        isRepliable: () => true,
        isChatInputCommand: () => true,
        isButton: () => false,
        async reply(payload) {
          slashReplies.push(payload);
        }
      });
      assert.equal(slashReplies.length, 1);
      assert.ok(slashReplies[0].content.includes("mock/mock-main"));
      assert.deepEqual(slashReplies[0].allowedMentions, { parse: [] });

      await handle.close();
      db.close();
    } finally {
      globalThis.fetch = originalFetch;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Wave 2 integration: approval UI card, approve/deny/cancelrun button routing, !status stream & !mem sync", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ahub-dbot-w2-"));
    try {
      const config = createTestConfig(tmpDir, { MEMCTL_ENABLED: "false" });
      const db = openBotStateDatabase(path.join(tmpDir, "bot-state.sqlite"));
      const repo = new BotStateRepo(db);
      const llm = createMockLlmProvider();

      const cancelled = [];
      const unwatched = [];
      const watched = [];
      let syncCalls = 0;

      const mockHubClient = {
        async getAuthMe() {
          return {
            scope: "admin",
            principalKind: "api_key",
            allowUnsandboxed: false,
            maxDepthLimit: 1
          };
        },
        async listNodes() { return []; },
        async listRuns() { return []; },
        async getRun(runId) {
          return {
            id: runId,
            thread_id: "thr_hub_1",
            node_id: "macmini",
            workdir: "~/workspace/demo",
            agent: "codex",
            status: "running",
            summary: "",
            created_at: new Date().toISOString()
          };
        },
        async getRunEvents() { return { events: [], next_seq: 0 }; },
        async createRun() { throw new Error("unused"); },
        async cancelRun(runId, payload) {
          cancelled.push({ runId, payload });
          return { cancelled_runs: [] };
        },
        async listThreads() { return []; },
        async forkThread() { throw new Error("unused"); },
        async listNativeEvents() { return { events: [], open_interaction_count: 0 }; },
        async ackNativeEvent() { throw new Error("unused"); }
      };

      const mockHubStream = {
        async start() {},
        async stop() {},
        watchRun(runId) { watched.push(runId); },
        unwatchRun(runId) { unwatched.push(runId); },
        status() {
          return {
            mode: "global",
            connected: true,
            watchedRuns: 1,
            reconnectCount: 2,
            lastConnectedAt: new Date().toISOString(),
            lastError: null
          };
        }
      };

      const mockMemctl = {
        enabled: true,
        isHealthy: () => true,
        listToolSpecs: () => [],
        async callTool() { return { text: "ok", isError: false }; },
        async syncWait() {
          syncCalls += 1;
          return { ok: true, output: "synced main (0 ahead, 0 behind)" };
        },
        async close() {}
      };

      const threadChan = createMockChannel("thr_w2_1", {
        isThread: true,
        parentId: ALLOWED_CHANNEL_ID
      });
      const messageMap = new Map();
      const chanWithMessages = {
        ...threadChan,
        async send(payload) {
          const handle = await threadChan.send(payload);
          messageMap.set(handle.id, handle);
          return handle;
        },
        messages: {
          async fetch(id) {
            return messageMap.get(id) ?? null;
          }
        }
      };

      const approvalUi = createDiscordApprovalUi({
        resolveChannel: async (id) => (id === "thr_w2_1" ? chanWithMessages : null),
        logger: createSilentLogger()
      });

      const authMode = await mockHubClient.getAuthMe();
      const handle = await createAssistantHarness({
        config,
        providerRegistry: llm.registryPort,
        hubClient: mockHubClient,
        authMode,
        repo,
        hubStream: mockHubStream,
        memctlBridge: mockMemctl,
        approvalUi,
        onRunDispatched: (info) =>
          sendRunDispatchedReceipt(
            {
              repo,
              resolveChannel: async (id) => (id === "thr_w2_1" ? chanWithMessages : null),
              logger: createSilentLogger()
            },
            info
          ),
        logger: createSilentLogger()
      });
      handle.harness.resume();

      const commands = new BotCommandHandler({
        config: createTestConfig(tmpDir, {
          MEMCTL_ENABLED: "true",
          AGENT_MEMORY_DIR: tmpDir,
          AGENT_MEMORY_STATE: tmpDir
        }),
        repo,
        harness: handle.harness,
        providerRegistry: llm.registryPort,
        logger: createSilentLogger(),
        hubClient: mockHubClient,
        hubStream: mockHubStream,
        memctl: mockMemctl
      });

      const bridge = createDiscordBridge({
        config,
        repo,
        harness: handle.harness,
        providerRegistry: llm.registryPort,
        commands,
        logger: createSilentLogger(),
        hubClient: mockHubClient,
        approvalUi,
        getBotUserId: () => BOT_USER_ID
      });

      // Test ApprovalUiPort requestApproval + markApprovalResolved
      const card = await approvalUi.requestApproval({
        approvalId: "apr_w2_test_001",
        toolName: "dispatch_run",
        requesterUserId: ALLOWED_USER_ID,
        discordChannelId: "thr_w2_1",
        summary: { token: "sk-secret1234567890", node_id: "macmini" },
        warnings: ["非沙箱执行（sandbox=false）"],
        expiresAt: new Date(Date.now() + 60_000).toISOString()
      });
      assert.ok(card.discordMessageId);
      const cardSent = threadChan.sentMessages[threadChan.sentMessages.length - 1];
      assert.equal(cardSent.content.includes("sk-secret1234567890"), false);
      assert.ok(cardSent.content.includes("非沙箱执行"));
      assert.equal(cardSent.components.length, 1);

      // Test approve button routing through bridge -> handleApprovalButtonInteraction
      repo.insertApproval({
        approvalId: "apr_w2_test_001",
        piTaskId: "999999",
        piConversationId: "1",
        signalKey: "apr_w2_test_001",
        toolName: "dispatch_run",
        requesterUserId: ALLOWED_USER_ID,
        discordChannelId: "thr_w2_1",
        discordMessageId: card.discordMessageId,
        summaryJson: "{}",
        expiresAt: new Date(Date.now() + 60_000).toISOString()
      });

      let approveUpdate = null;
      await bridge.handleInteraction({
        user: { id: ALLOWED_USER_ID, bot: false },
        guildId: ALLOWED_GUILD_ID,
        channelId: "thr_w2_1",
        channel: chanWithMessages,
        customId: encodeCustomId({ action: "approve", approvalId: "apr_w2_test_001" }),
        isRepliable: () => true,
        isChatInputCommand: () => false,
        isButton: () => true,
        async update(p) {
          approveUpdate = p;
        },
        async reply() {}
      });
      assert.equal(repo.getApproval("apr_w2_test_001").status, "approved");
      assert.deepEqual(approveUpdate.components, []);

      // Test deny button routing
      repo.insertApproval({
        approvalId: "apr_w2_test_002",
        piTaskId: "999999",
        piConversationId: "1",
        signalKey: "apr_w2_test_002",
        toolName: "cancel_run",
        requesterUserId: ALLOWED_USER_ID,
        discordChannelId: "thr_w2_1",
        summaryJson: "{}",
        expiresAt: new Date(Date.now() + 60_000).toISOString()
      });
      let denyUpdate = null;
      await bridge.handleInteraction({
        user: { id: ALLOWED_USER_ID, bot: false },
        guildId: ALLOWED_GUILD_ID,
        channelId: "thr_w2_1",
        channel: chanWithMessages,
        customId: encodeCustomId({ action: "deny", approvalId: "apr_w2_test_002" }),
        isRepliable: () => true,
        isChatInputCommand: () => false,
        isButton: () => true,
        async update(p) {
          denyUpdate = p;
        },
        async reply() {}
      });
      assert.equal(repo.getApproval("apr_w2_test_002").status, "denied");
      assert.deepEqual(denyUpdate.components, []);

      // Test cancelrun button routing
      repo.insertRunWatch({
        ahubRunId: "run_01W2CANCELBTN",
        piTaskId: "100",
        piConversationId: "1",
        discordChannelId: "thr_w2_1",
        signalKey: "settled-0"
      });
      let cancelUpdate = null;
      await bridge.handleInteraction({
        user: { id: ALLOWED_USER_ID, bot: false },
        guildId: ALLOWED_GUILD_ID,
        channelId: "thr_w2_1",
        channel: chanWithMessages,
        customId: encodeCustomId({ action: "cancelrun", runId: "run_01W2CANCELBTN" }),
        isRepliable: () => true,
        isChatInputCommand: () => false,
        isButton: () => true,
        async update(p) {
          cancelUpdate = p;
        },
        async reply() {}
      });
      assert.equal(cancelled.length, 1);
      assert.equal(cancelled[0].runId, "run_01W2CANCELBTN");
      assert.deepEqual(unwatched, ["run_01W2CANCELBTN"]);
      assert.deepEqual(cancelUpdate.components, []);

      // Test !status (stream + memctl) & !mem sync
      const statusOut = await commands.executeCommand({ name: "status" }, "thr_w2_1");
      assert.ok(statusOut.content.includes("mode=`global`"));
      assert.ok(statusOut.content.includes("healthy=`true`"));

      const memSyncOut = await commands.executeCommand({ name: "mem-sync" }, "thr_w2_1");
      assert.equal(syncCalls, 1);
      assert.ok(memSyncOut.content.includes("synced main"));

      await handle.close();
      db.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("recognizes & strips own managed bot role mention while ignoring foreign/ordinary roles, and supports @-free DM with first-turn !commands", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ahub-dbot-role-dm-"));
    try {
      const config = createTestConfig(tmpDir, { ALLOW_DM: "true" });
      const db = openBotStateDatabase(path.join(tmpDir, "bot-state.sqlite"));
      const repo = new BotStateRepo(db);
      const llm = createMockLlmProvider();
      llm.setReplyFactory(() => fauxAssistantMessage("dm-or-role-ok"));

      const storage = await openNodeSqliteStorage(path.join(tmpDir, "pi-durable.sqlite"));
      const reg = createRegistry();
      const harness = await Harness.open(
        storage,
        { models: () => llm.registryPort.models, registry: reg },
        BACKGROUND_CONTEXT
      );
      harness.resume();

      const commands = new BotCommandHandler({
        config,
        repo,
        harness,
        providerRegistry: llm.registryPort,
        logger: createSilentLogger()
      });
      const bridge = createDiscordBridge({
        config,
        repo,
        harness,
        providerRegistry: llm.registryPort,
        commands,
        logger: createSilentLogger(),
        getBotUserId: () => BOT_USER_ID
      });

      const ownRoleId = "500000000000000001";
      const ordinaryRoleId = "500000000000000002";
      const foreignBotRoleId = "500000000000000003";

      const ordinaryRoleMsg = createMockInboundMessage({
        id: "m-role-ord",
        content: `<@&${ordinaryRoleId}> hello`,
        mentionedRoles: [{ id: ordinaryRoleId, managed: false }]
      });
      ordinaryRoleMsg.mentions.has = () => false;
      assert.equal(isBotMentioned(ordinaryRoleMsg, BOT_USER_ID), false);
      await bridge.handleMessage(ordinaryRoleMsg);
      assert.equal(ordinaryRoleMsg.createdThreads.length, 0);

      const foreignRoleMsg = createMockInboundMessage({
        id: "m-role-foreign",
        content: `<@&${foreignBotRoleId}> hello`,
        mentionedRoles: [{ id: foreignBotRoleId, managed: true, tags: { botId: "999999999999999999" } }]
      });
      foreignRoleMsg.mentions.has = () => false;
      assert.equal(isBotMentioned(foreignRoleMsg, BOT_USER_ID), false);
      await bridge.handleMessage(foreignRoleMsg);
      assert.equal(foreignRoleMsg.createdThreads.length, 0);
      assert.equal(llm.getCallCount(), 0);

      const threadChan = createMockChannel("thr-role-1", { isThread: true, parentId: ALLOWED_CHANNEL_ID });
      const ownRoleMsg = createMockInboundMessage({
        id: "m-role-own",
        content: `<@&${ownRoleId}> 上海天气预报`,
        mentionedRoles: [{ id: ownRoleId, managed: true, tags: { botId: BOT_USER_ID } }],
        threadChannel: threadChan
      });
      ownRoleMsg.mentions.has = () => false;
      assert.deepEqual(findManagedBotRoleIds(ownRoleMsg, BOT_USER_ID), [ownRoleId]);
      assert.equal(isBotMentioned(ownRoleMsg, BOT_USER_ID), true);
      assert.equal(stripBotMention(ownRoleMsg.content, BOT_USER_ID, [ownRoleId]), "上海天气预报");

      await bridge.handleMessage(ownRoleMsg);
      assert.equal(ownRoleMsg.createdThreads.length, 1);
      assert.equal(ownRoleMsg.createdThreads[0].name, "上海天气预报");
      assert.equal(llm.getCallCount(), 1);
      assert.ok(threadChan.sentMessages.some((m) => m.content.includes("dm-or-role-ok")));

      // Unauthorized user DM stays rejected
      const badDmChan = createMockChannel("dm_bad", { isThread: false });
      await bridge.handleMessage(
        createMockInboundMessage({
          id: "m-dm-bad",
          authorId: OTHER_USER_ID,
          guildId: null,
          channel: badDmChan,
          content: "hi"
        })
      );
      assert.equal(badDmChan.sentMessages.length, 0);
      assert.equal(llm.getCallCount(), 1);

      // Authorized user DM: !status works on first message before any thread binding, then @-free chat replies directly in DM channel
      const dmChan = createMockChannel("dm_ok_01", { isThread: false });
      const dmStatusMsg = createMockInboundMessage({
        id: "m-dm-status",
        guildId: null,
        channel: dmChan,
        content: "!status"
      });
      await bridge.handleMessage(dmStatusMsg);
      assert.equal(dmStatusMsg.createdThreads.length, 0);
      assert.equal(llm.getCallCount(), 1);
      assert.ok(dmChan.sentMessages.some((m) => m.content.includes("Thread 状态")));

      const dmChatMsg = createMockInboundMessage({
        id: "m-dm-chat",
        guildId: null,
        channel: dmChan,
        content: "hi without mention"
      });
      await bridge.handleMessage(dmChatMsg);
      assert.equal(dmChatMsg.createdThreads.length, 0);
      assert.equal(llm.getCallCount(), 2);
      assert.ok(dmChan.sentMessages.some((m) => m.content.includes("dm-or-role-ok")));
      const boundDmRow = repo.getThreadByChannelId("dm_ok_01");
      assert.ok(boundDmRow);
      assert.equal(boundDmRow.guild_id, null);

      await harness.close(BACKGROUND_CONTEXT);
      db.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports AUTO_THREAD_CHANNEL_IDS for @-free top-level channel messages while validating subset and still ignoring @everyone/unauthorized users", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ahub-dbot-autothread-"));
    try {
      assert.throws(
        () =>
          createTestConfig(tmpDir, {
            AUTO_THREAD_CHANNEL_IDS: OTHER_CHANNEL_ID
          }),
        (err) => err instanceof ConfigError && err.field === "AUTO_THREAD_CHANNEL_IDS" && err.exitCode === 2
      );

      const config = createTestConfig(tmpDir, {
        AUTO_THREAD_CHANNEL_IDS: ALLOWED_CHANNEL_ID
      });
      const db = openBotStateDatabase(path.join(tmpDir, "bot-state.sqlite"));
      const repo = new BotStateRepo(db);
      const llm = createMockLlmProvider();
      llm.setReplyFactory(() => fauxAssistantMessage("autothread-ok"));

      const storage = await openNodeSqliteStorage(path.join(tmpDir, "pi-durable.sqlite"));
      const reg = createRegistry();
      const harness = await Harness.open(
        storage,
        { models: () => llm.registryPort.models, registry: reg },
        BACKGROUND_CONTEXT
      );
      harness.resume();

      const commands = new BotCommandHandler({
        config,
        repo,
        harness,
        providerRegistry: llm.registryPort,
        logger: createSilentLogger()
      });
      const bridge = createDiscordBridge({
        config,
        repo,
        harness,
        providerRegistry: llm.registryPort,
        commands,
        logger: createSilentLogger(),
        getBotUserId: () => BOT_USER_ID
      });

      const autoChan = createMockChannel("thr-auto-1", { isThread: true, parentId: ALLOWED_CHANNEL_ID });
      const plainMsg = createMockInboundMessage({
        id: "m-auto-1",
        content: "不用@直接聊聊今天状态",
        threadChannel: autoChan
      });
      await bridge.handleMessage(plainMsg);
      assert.equal(plainMsg.createdThreads.length, 1);
      assert.equal(plainMsg.createdThreads[0].name, "不用@直接聊聊今天状态");
      assert.equal(llm.getCallCount(), 1);
      assert.ok(autoChan.sentMessages.some((m) => m.content.includes("autothread-ok")));

      // @everyone in autoThread channel is still ignored
      const everyoneMsg = createMockInboundMessage({
        id: "m-auto-everyone",
        content: "@everyone announcement",
        everyone: true
      });
      await bridge.handleMessage(everyoneMsg);
      assert.equal(everyoneMsg.createdThreads.length, 0);
      assert.equal(llm.getCallCount(), 1);

      // Unauthorized user in autoThread channel is still rejected Fail-Closed
      const otherUserMsg = createMockInboundMessage({
        id: "m-auto-other",
        authorId: OTHER_USER_ID,
        content: "hi from stranger"
      });
      await bridge.handleMessage(otherUserMsg);
      assert.equal(otherUserMsg.createdThreads.length, 0);
      assert.equal(llm.getCallCount(), 1);

      await harness.close(BACKGROUND_CONTEXT);
      db.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
