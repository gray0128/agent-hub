import "../test/helpers/ts-loader.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";

const { ConfigError, parseConfig } = await import("../src/config");
const {
  buildOmcModelsEndpoint,
  createOmcProvider,
  DEEPSEEK_V41_FLASH_MODEL_ID,
  DEEPSEEK_V41_FLASH_THINKING_LEVEL_MAP,
  parseOmcProtocolRules,
  resolveOmcModelBaseUrl,
  resolveOmcProtocol
} = await import("../src/providers/omc");
const {
  createProviderRegistry,
  mergeMiniMaxCnModels,
  MINIMAX_M4_MODEL_ID,
  MINIMAX_M4_THINKING_LEVEL_MAP
} = await import("../src/providers/registry");

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROVIDERS_DIR = path.resolve(TEST_DIR, "../src/providers");

function createStubLogger() {
  const entries = [];
  return {
    entries,
    logger: {
      info(event, fields) {
        entries.push({ level: "info", event, fields });
      },
      warn(event, fields) {
        entries.push({ level: "warn", event, fields });
      },
      error(event, fields) {
        entries.push({ level: "error", event, fields });
      }
    }
  };
}

function makeConfig(overrides = {}) {
  return {
    discordBotToken: "test-discord-bot-token-placeholder",
    allowedUserIds: ["100000000000000001"],
    allowedGuildIds: ["200000000000000001"],
    allowedChannelIds: [],
    allowDm: false,
    threadAutoArchiveMinutes: 1440,
    ahubUrl: "https://ahub.bobocai.win",
    ahubToken: "ahub_adm_fake_token_for_unit_tests",
    minimaxCnApiKey: "sk-minimax-fake-test-key-1234567890",
    minimaxCnBaseUrl: "https://api.minimaxi.com/anthropic",
    omcBaseUrl: undefined,
    omcApiKey: undefined,
    omcModelsTtlSec: 300,
    omcProtocolRulesRaw: undefined,
    defaultModel: { provider: "minimax-cn", modelId: "MiniMax-M4" },
    defaultThinkingLevel: "medium",
    defaultBusyMode: "steer",
    dataDir: "./data",
    memctlEnabled: false,
    memctlBin: "memctl",
    memctlDevice: "nuc",
    agentMemoryDir: undefined,
    agentMemoryState: undefined,
    botTimezone: "Asia/Shanghai",
    approvalTtlSec: 900,
    maxRoutines: 20,
    ...overrides
  };
}

async function startMockServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}

test("provider modules never import @earendil-works/pi-ai/providers/all", () => {
  for (const fileName of ["registry.ts", "omc.ts"]) {
    const content = fs.readFileSync(path.join(PROVIDERS_DIR, fileName), "utf8");
    assert.equal(
      content.includes("@earendil-works/pi-ai/providers/all"),
      false,
      `${fileName} must not import @earendil-works/pi-ai/providers/all`
    );
  }
});

test("B-09: minimax-cn registers MiniMax-M4 with exact contract fields and no duplicates", async () => {
  const { logger } = createStubLogger();
  const cfg = makeConfig({
    minimaxCnBaseUrl: "https://api.minimaxi.com/anthropic",
    minimaxCnApiKey: "sk-minimax-fake-key-abcdef123456"
  });

  const registry = await createProviderRegistry(cfg, logger);

  const m4 = registry.models.getModel("minimax-cn", MINIMAX_M4_MODEL_ID);
  assert.ok(m4, "MiniMax-M4 must be registered on minimax-cn");
  assert.equal(m4.id, "MiniMax-M4");
  assert.equal(m4.provider, "minimax-cn");
  assert.equal(m4.api, "anthropic-messages");
  assert.equal(m4.baseUrl, "https://api.minimaxi.com/anthropic");
  assert.equal(m4.reasoning, true);
  assert.deepEqual(m4.input, ["text", "image"]);
  assert.equal(m4.contextWindow, 1_000_000);
  assert.equal(m4.maxTokens, 262_144);
  assert.deepEqual(m4.compat, { forceAdaptiveThinking: true });
  assert.deepEqual(m4.thinkingLevelMap, {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max"
  });
  assert.deepEqual(MINIMAX_M4_THINKING_LEVEL_MAP, m4.thinkingLevelMap);

  const supportedLevels = getSupportedThinkingLevels(m4);
  assert.equal(supportedLevels.includes("off"), false);
  assert.equal(supportedLevels.includes("minimal"), false);
  assert.deepEqual(supportedLevels, ["low", "medium", "high", "xhigh", "max"]);

  const minimaxModels = registry.models.getModels("minimax-cn");
  const m4Count = minimaxModels.filter((m) => m.id === "MiniMax-M4").length;
  assert.equal(m4Count, 1, "MiniMax-M4 must not be duplicated");

  assert.equal(registry.hasModel("minimax-cn", "MiniMax-M4"), true);
  assert.equal(registry.hasModel("omc", "anything"), false);
  assert.equal(registry.models.getProvider("omc"), undefined);

  const rawViaHelper = registry.getRawModel("minimax-cn", "MiniMax-M4");
  assert.equal(rawViaHelper?.id, "MiniMax-M4");

  const auth = await registry.models.getAuth(m4);
  assert.deepEqual(auth, {
    auth: { apiKey: "sk-minimax-fake-key-abcdef123456" },
    source: "env"
  });

  // Also test mergeMiniMaxCnModels when upstream already includes MiniMax-M4
  const syntheticUpstream = [
    ...minimaxModels.filter((m) => m.id !== "MiniMax-M4"),
    {
      ...m4,
      maxTokens: 65_536,
      input: ["text"],
      compat: {},
      thinkingLevelMap: undefined
    }
  ];
  const merged = mergeMiniMaxCnModels(syntheticUpstream, "https://mock-minimax.example.com/anthropic");
  assert.equal(merged.filter((m) => m.id === "MiniMax-M4").length, 1);
  const mergedM4 = merged.find((m) => m.id === "MiniMax-M4");
  assert.equal(mergedM4?.maxTokens, 262_144);
  assert.deepEqual(mergedM4?.input, ["text", "image"]);
  assert.deepEqual(mergedM4?.compat, { forceAdaptiveThinking: true });
  assert.equal(mergedM4?.thinkingLevelMap?.off, null);
  assert.equal(mergedM4?.baseUrl, "https://mock-minimax.example.com/anthropic");

  // Unconfigured minimaxCnApiKey omits minimax-cn from available models and auth returns undefined
  const unconfiguredRegistry = await createProviderRegistry(
    makeConfig({
      minimaxCnApiKey: undefined,
      defaultModel: { provider: "omc", modelId: "gpt-5" }
    }),
    logger
  );
  assert.equal(unconfiguredRegistry.hasModel("minimax-cn", "MiniMax-M4"), false);
  assert.equal(unconfiguredRegistry.listAvailableModels().length, 0);
  assert.equal(await unconfiguredRegistry.models.getAuth("minimax-cn"), undefined);
});

test("omc protocol routing rules, URL normalization, and OMC_PROTOCOL_RULES overrides", () => {
  // Default protocol routing
  assert.equal(resolveOmcProtocol("claude-sonnet-4-5"), "anthropic-messages");
  assert.equal(resolveOmcProtocol("CLAUDE-3-7-SONNET"), "anthropic-messages");
  assert.equal(resolveOmcProtocol("MiniMax-M4"), "anthropic-messages");
  assert.equal(resolveOmcProtocol("minimax-m3"), "anthropic-messages");

  assert.equal(resolveOmcProtocol("gpt-5"), "openai-responses");
  assert.equal(resolveOmcProtocol("gpt-5.1-codex"), "openai-responses");
  assert.equal(resolveOmcProtocol("o1-preview"), "openai-responses");
  assert.equal(resolveOmcProtocol("o3-mini"), "openai-responses");
  assert.equal(resolveOmcProtocol("o4-mini"), "openai-responses");
  assert.equal(resolveOmcProtocol("codex-mini-latest"), "openai-responses");
  assert.equal(resolveOmcProtocol("custom-responses-model"), "openai-responses");

  assert.equal(resolveOmcProtocol("deepseek-v4.1-flash"), "openai-completions");
  assert.equal(resolveOmcProtocol("gpt-4o"), "openai-completions");
  assert.equal(resolveOmcProtocol("qwen3-coder"), "openai-completions");

  // URL resolution: anthropic-messages strips trailing /v1; openai-* keep /v1
  const proxyUrl = "https://proxy.example.com/v1/";
  assert.equal(buildOmcModelsEndpoint(proxyUrl), "https://proxy.example.com/v1/models");
  assert.equal(resolveOmcModelBaseUrl(proxyUrl, "anthropic-messages"), "https://proxy.example.com");
  assert.equal(resolveOmcModelBaseUrl(proxyUrl, "openai-completions"), "https://proxy.example.com/v1");
  assert.equal(resolveOmcModelBaseUrl(proxyUrl, "openai-responses"), "https://proxy.example.com/v1");

  // JSON override
  const jsonRules = parseOmcProtocolRules(
    JSON.stringify({
      "deepseek": "openai-responses",
      "claude-": "openai-completions",
      "claude-opus*": "anthropic-messages"
    })
  );
  assert.equal(resolveOmcProtocol("deepseek-v4.1-flash", jsonRules), "openai-responses");
  assert.equal(resolveOmcProtocol("claude-sonnet-4-5", jsonRules), "openai-completions");
  assert.equal(resolveOmcProtocol("claude-opus-4-6", jsonRules), "anthropic-messages");

  // Comma-separated override
  const csvRules = parseOmcProtocolRules("qwen*=anthropic-messages, my-model=openai-responses");
  assert.equal(resolveOmcProtocol("qwen-plus", csvRules), "anthropic-messages");
  assert.equal(resolveOmcProtocol("my-model-v2", csvRules), "openai-responses");

  assert.throws(() => parseOmcProtocolRules("badprefix"), /prefix=protocol/);
  assert.throws(() => parseOmcProtocolRules('{"gpt":"invalid-api"}'), /unsupported protocol/);
});

test("resolveModelSpec handles explicit, partial, and fallback model specs", async () => {
  const { logger } = createStubLogger();
  const registry = await createProviderRegistry(makeConfig(), logger);

  assert.deepEqual(registry.resolveModelSpec(), { provider: "minimax-cn", modelId: "MiniMax-M4" });
  assert.deepEqual(registry.resolveModelSpec(null), { provider: "minimax-cn", modelId: "MiniMax-M4" });
  assert.deepEqual(registry.resolveModelSpec({ provider: undefined, modelId: undefined }), {
    provider: "minimax-cn",
    modelId: "MiniMax-M4"
  });
  assert.deepEqual(registry.resolveModelSpec({ provider: "omc", modelId: "gpt-5" }), {
    provider: "omc",
    modelId: "gpt-5"
  });
  assert.deepEqual(registry.resolveModelSpec({ modelId: "omc/deepseek-v4.1-flash" }), {
    provider: "omc",
    modelId: "deepseek-v4.1-flash"
  });
  assert.deepEqual(registry.resolveModelSpec({ modelId: "MiniMax-M3" }), {
    provider: "minimax-cn",
    modelId: "MiniMax-M3"
  });
});

test("omc mock HTTP server: /models discovery, TTL cache, force refresh, HTTP 500 & timeout stale-while-error", async () => {
  let requestCount = 0;
  let lastAuthHeader = "";
  let mode = "initial";

  const server = await startMockServer((req, res) => {
    if (req.url !== "/v1/models" || req.method !== "GET") {
      res.writeHead(404);
      res.end();
      return;
    }
    requestCount++;
    lastAuthHeader = req.headers["authorization"] ?? "";

    if (mode === "error500") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "upstream unavailable" }));
      return;
    }

    if (mode === "slow") {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [] }));
        }
      }, 400);
      req.on("close", () => clearTimeout(timer));
      return;
    }

    const payload =
      mode === "updated"
        ? {
            object: "list",
            data: [
              { id: "claude-sonnet-4-5" },
              { id: "gpt-5.1-codex" },
              { id: "deepseek-v4.1-flash" },
              { id: "qwen3-coder" }
            ]
          }
        : {
            object: "list",
            data: [
              { id: "claude-sonnet-4-5" },
              { id: "gpt-5" },
              { id: "deepseek-v4.1-flash" }
            ]
          };

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  });

  try {
    let nowMs = 1_000_000;
    const { entries: logEntries, logger } = createStubLogger();
    const omcApiKey = "sk-omc-fake-secret-9876543210";
    const cfg = makeConfig({
      omcBaseUrl: server.baseUrl,
      omcApiKey,
      omcModelsTtlSec: 30,
      omcProtocolRulesRaw: "qwen3=openai-responses"
    });

    const registry = await createProviderRegistry(cfg, logger, {
      now: () => nowMs,
      timeoutMs: 120
    });

    assert.equal(requestCount, 1);
    assert.equal(lastAuthHeader, `Bearer ${omcApiKey}`);

    const rootBase = server.baseUrl.replace(/\/v1$/, "");
    const claudeModel = registry.models.getModel("omc", "claude-sonnet-4-5");
    const gpt5Model = registry.models.getModel("omc", "gpt-5");
    const deepseekModel = registry.models.getModel("omc", "deepseek-v4.1-flash");

    assert.equal(claudeModel?.api, "anthropic-messages");
    assert.equal(claudeModel?.baseUrl, rootBase);
    assert.equal(gpt5Model?.api, "openai-responses");
    assert.equal(gpt5Model?.baseUrl, server.baseUrl);
    assert.equal(deepseekModel?.api, "openai-completions");
    assert.equal(deepseekModel?.baseUrl, server.baseUrl);
    assert.equal(deepseekModel?.id, DEEPSEEK_V41_FLASH_MODEL_ID);
    assert.equal(deepseekModel?.reasoning, true);
    assert.equal(deepseekModel?.contextWindow, 1_000_000);
    assert.equal(deepseekModel?.maxTokens, 128_000);
    assert.deepEqual(deepseekModel?.thinkingLevelMap, DEEPSEEK_V41_FLASH_THINKING_LEVEL_MAP);
    assert.deepEqual(getSupportedThinkingLevels(deepseekModel), ["low", "high", "max"]);
    assert.equal(clampThinkingLevel(deepseekModel, "medium"), "high");
    assert.equal(registry.hasModel("omc", "gpt-5"), true);

    // Within TTL (10s < 30s): non-forced refresh hits cache without HTTP request
    nowMs += 10_000;
    mode = "updated";
    const cachedRes = await registry.refreshOmc(false);
    assert.deepEqual(cachedRes, { ok: true, count: 3 });
    assert.equal(requestCount, 1);

    // Forced refresh within TTL bypasses cache and picks up updated catalog
    const forcedRes = await registry.refreshOmc(true);
    assert.deepEqual(forcedRes, { ok: true, count: 4 });
    assert.equal(requestCount, 2);
    const qwenOverride = registry.models.getModel("omc", "qwen3-coder");
    assert.equal(qwenOverride?.api, "openai-responses");

    // HTTP 500 after TTL expiry -> logs warning, returns ok:false, retains 4 cached models (stale-while-error)
    nowMs += 31_000;
    mode = "error500";
    const errRes = await registry.refreshOmc(false);
    assert.equal(errRes.ok, false);
    assert.equal(errRes.count, 4);
    assert.match(errRes.error ?? "", /500/);
    assert.equal(requestCount, 3);
    assert.equal(registry.models.getModels("omc").length, 4);
    assert.equal(registry.hasModel("omc", "qwen3-coder"), true);

    // Timeout -> logs warning, returns ok:false, retains 4 cached models (stale-while-error)
    mode = "slow";
    const timeoutRes = await registry.refreshOmc(true);
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.count, 4);
    assert.equal(requestCount, 4);
    assert.equal(registry.models.getModels("omc").length, 4);

    // Ensure warnings were logged and never leaked the OMC API key
    const warnings = logEntries.filter((e) => e.level === "warn" && e.event === "omc_models_refresh_failed");
    assert.equal(warnings.length, 2);
    assert.equal(JSON.stringify(warnings).includes(omcApiKey), false);
  } finally {
    await server.close();
  }
});

test("omc startup failure is non-fatal and standalone createOmcProvider refresh retains cache", async () => {
  let failRequests = true;
  const server = await startMockServer((req, res) => {
    if (req.url === "/v1/models" && failRequests) {
      res.writeHead(503);
      res.end("service unavailable");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash" }] }));
  });

  try {
    const { entries: logEntries, logger } = createStubLogger();
    const cfg = makeConfig({
      omcBaseUrl: server.baseUrl,
      omcApiKey: "sk-omc-fake-startup-test-key"
    });

    // Startup must succeed even if OMC fails with HTTP 503
    const registry = await createProviderRegistry(cfg, logger);
    assert.equal(registry.hasModel("minimax-cn", "MiniMax-M4"), true);
    assert.equal(registry.models.getModels("omc").length, 0);
    assert.equal(
      logEntries.some((e) => e.level === "warn" && e.event === "omc_models_refresh_failed"),
      true
    );

    // Once OMC recovers, non-forced refresh retries because startup had no valid cache
    failRequests = false;
    const recovered = await registry.refreshOmc(false);
    assert.deepEqual(recovered, { ok: true, count: 1 });
    assert.equal(registry.hasModel("omc", "deepseek-v4.1-flash"), true);

    // Also test standalone createOmcProvider().refresh()
    const standalone = createOmcProvider(cfg, logger);
    const first = await standalone.refresh(true);
    assert.deepEqual(first, { ok: true, count: 1 });
    failRequests = true;
    const stale = await standalone.refresh(true);
    assert.equal(stale.ok, false);
    assert.equal(stale.count, 1);
    assert.equal(standalone.getCachedModels().length, 1);
  } finally {
    await server.close();
  }
});

test("parseConfig defaults to omc/deepseek-v4.1-flash (high) and fails closed without OMC credentials", () => {
  const baseEnv = {
    DISCORD_BOT_TOKEN: "test-discord-bot-token-placeholder",
    ALLOWED_USER_IDS: "100000000000000001",
    ALLOWED_GUILD_IDS: "200000000000000001",
    AHUB_TOKEN: "ahub_adm_fake_token_for_unit_tests",
    MEMCTL_ENABLED: "false"
  };

  assert.throws(
    () => parseConfig(baseEnv),
    (err) => err instanceof ConfigError && err.exitCode === 2 && err.field === "OMC_BASE_URL"
  );

  assert.throws(
    () =>
      parseConfig({
        ...baseEnv,
        OMC_BASE_URL: "https://proxy.example.com/v1"
      }),
    (err) => err instanceof ConfigError && err.exitCode === 2 && err.field === "OMC_API_KEY"
  );

  const cfg = parseConfig({
    ...baseEnv,
    OMC_BASE_URL: "https://proxy.example.com/v1",
    OMC_API_KEY: "sk-omc-fake-default-test-key"
  });
  assert.deepEqual(cfg.defaultModel, { provider: "omc", modelId: "deepseek-v4.1-flash" });
  assert.equal(cfg.defaultThinkingLevel, "high");
  assert.equal(cfg.minimaxCnApiKey, undefined);
});
