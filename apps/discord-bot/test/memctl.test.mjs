import "./helpers/ts-loader.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { compile } from "@earendil-works/pi-schema";

const { ASSISTANT_SYSTEM_PROMPT } = await import("../src/agent/harness");
const { ConfigError, parseConfig } = await import("../src/config");
const { BotStateRepo } = await import("../src/db/repo");
const { openBotStateDatabase } = await import("../src/db/schema");
const {
  buildMemctlChildEnv,
  createMemctlBridge,
  createMemctlTools
} = await import("../src/mcp/memctl");

const noopLogger = {
  info() {},
  warn() {},
  error() {}
};

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FAKE_MEMCTL_BIN = path.resolve(TEST_DIR, "helpers/fake-memctl.mjs");

function resolveRealMemctlBin() {
  if (process.env.MEMCTL_TEST_DISABLE_REAL === "1") {
    return null;
  }
  if (process.env.MEMCTL_BIN) {
    return process.env.MEMCTL_BIN;
  }
  try {
    const resolved = execFileSync("which", ["memctl"], { encoding: "utf8" }).trim();
    if (resolved) return resolved;
  } catch {
    // Fall back to common user bin locations below.
  }
  const homeBin = path.join(os.homedir(), ".local/bin/memctl");
  if (fs.existsSync(homeBin)) {
    return homeBin;
  }
  return null;
}

const REAL_MEMCTL_BIN = resolveRealMemctlBin();

function buildTestPath() {
  const nodeDir = path.dirname(process.execPath);
  const current = process.env.PATH;
  if (!current) return nodeDir;
  const parts = current.split(path.delimiter);
  return parts.includes(nodeDir) ? current : `${nodeDir}${path.delimiter}${current}`;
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
    ahubToken: "ahub_adm_fake_token_for_tests_123456",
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
    memctlEnabled: true,
    memctlBin: FAKE_MEMCTL_BIN,
    memctlDevice: "test-nuc",
    agentMemoryDir: undefined,
    agentMemoryState: undefined,
    botTimezone: "Asia/Shanghai",
    approvalTtlSec: 900,
    maxRoutines: 20,
    ...overrides
  };
}

function createFakeMemctlWorkspace(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const fakeHome = path.join(root, "home");
  const memDir = path.join(root, "memory");
  const stateDir = path.join(root, "state");
  const dataDir = path.join(root, "data");

  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(memDir, "MEMORY.md"), "# Memory\n\n## Index\n", "utf8");

  return { root, fakeHome, memDir, stateDir, dataDir };
}

function createRealMemctlWorkspace(prefix, realBin) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const fakeHome = path.join(root, "home");
  const bareRemote = path.join(root, "remote.git");
  const memDir = path.join(root, "memory");
  const stateDir = path.join(root, "state");
  const dataDir = path.join(root, "data");

  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, ".gitconfig"),
    "[user]\n\tname = discord-bot\n\temail = discord-bot@test.local\n[init]\n\tdefaultBranch = main\n",
    "utf8"
  );

  execFileSync("git", ["init", "--bare", "-b", "main", bareRemote], {
    env: {
      PATH: buildTestPath(),
      HOME: fakeHome
    }
  });

  execFileSync(realBin, ["init", bareRemote, "--confirm-private"], {
    env: {
      PATH: buildTestPath(),
      HOME: fakeHome,
      AGENT_MEMORY_DIR: memDir,
      AGENT_MEMORY_STATE: stateDir,
      AGENT_MEMORY_AGENT: "discord-bot",
      AGENT_MEMORY_DEVICE: "test-nuc",
      AGENT_MEMORY_CORPUS: "0"
    }
  });

  return { root, fakeHome, bareRemote, memDir, stateDir, dataDir };
}

function makeFakeApi(conversationId) {
  return {
    conversationId
  };
}

function getToolText(result) {
  assert.ok(Array.isArray(result.output), "tool output should be an array");
  assert.equal(result.output.length, 1);
  assert.equal(result.output[0].type, "text");
  return result.output[0].text;
}

async function runB07ContractSuite(targetBin, ws) {
  const envDumpFile = path.join(ws.root, "child-env.json");
  const argvDumpFile = path.join(ws.root, "child-argv.json");
  const wrapperBin = path.join(ws.root, "memctl-wrapper.mjs");

  fs.writeFileSync(
    wrapperBin,
    [
      `#!${process.execPath}`,
      'import { spawn } from "node:child_process";',
      'import fs from "node:fs";',
      `const targetBin = ${JSON.stringify(targetBin)};`,
      `const envDumpFile = ${JSON.stringify(envDumpFile)};`,
      `const argvDumpFile = ${JSON.stringify(argvDumpFile)};`,
      'if (process.argv[2] === "mcp") {',
      "  fs.writeFileSync(envDumpFile, JSON.stringify(process.env, null, 2));",
      "  fs.writeFileSync(argvDumpFile, JSON.stringify(process.argv.slice(2)));",
      "}",
      'const child = spawn(targetBin, process.argv.slice(2), { stdio: "inherit", env: process.env });',
      'child.on("exit", (code, signal) => {',
      "  if (signal) process.kill(process.pid, signal);",
      "  process.exit(code ?? 1);",
      "});"
    ].join("\n"),
    { mode: 0o755 }
  );

  const db = openBotStateDatabase(path.join(ws.dataDir, "bot-state.sqlite"));
  const repo = new BotStateRepo(db);

  repo.upsertChatThread({
    discordChannelId: "100000000000000001",
    guildId: "200000000000000001",
    parentChannelId: "300000000000000001",
    piConversationId: "conv_chat_1",
    ownerUserId: "400000000000000001"
  });
  const routine = repo.createRoutine({
    name: "nightly-audit",
    cronExpr: "0 2 * * *",
    timezone: "Asia/Shanghai",
    prompt: "Check repo status",
    targetChannelId: "300000000000000001",
    createdByUserId: "400000000000000001",
    nextRunAt: "2026-12-09T02:00:00.000Z"
  });
  repo.createRoutineThread({
    routineId: routine.id,
    slotKey: "20261208T0200",
    targetChannelId: "300000000000000001",
    piConversationId: "conv_routine_1",
    ownerUserId: "400000000000000001"
  });

  const config = makeConfig({
    memctlBin: wrapperBin,
    memctlDevice: "test-nuc",
    agentMemoryDir: ws.memDir,
    agentMemoryState: ws.stateDir
  });

  const dirtyHostEnv = {
    PATH: buildTestPath(),
    HOME: ws.fakeHome,
    GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
    AGENT_MEMORY_SID: "leaked-env-sid",
    AHUB_TOKEN: "ahub_adm_top_secret_123456",
    DISCORD_BOT_TOKEN: "test-discord-bot-token-placeholder",
    MINIMAX_CN_API_KEY: "sk-minimax-top-secret-123456",
    OMC_API_KEY: "sk-omc-top-secret-123456"
  };

  const builtEnv = buildMemctlChildEnv(config, dirtyHostEnv);
  assert.deepEqual(Object.keys(builtEnv).sort(), [
    "AGENT_MEMORY_AGENT",
    "AGENT_MEMORY_CORPUS",
    "AGENT_MEMORY_DEVICE",
    "AGENT_MEMORY_DIR",
    "AGENT_MEMORY_STATE",
    "GIT_SSH_COMMAND",
    "HOME",
    "PATH"
  ]);

  const bridge = await createMemctlBridge({
    config,
    repo,
    logger: noopLogger,
    env: dirtyHostEnv
  });

  try {
    assert.equal(bridge.enabled, true);
    assert.equal(bridge.isHealthy(), true);

    // Verify exact args & sanitized child process.env dumped by wrapper
    const spawnedArgs = JSON.parse(fs.readFileSync(argvDumpFile, "utf8"));
    assert.deepEqual(spawnedArgs, ["mcp", "--agent", "discord-bot"]);
    assert.equal(spawnedArgs.includes("--sid"), false);

    const dumpedEnv = JSON.parse(fs.readFileSync(envDumpFile, "utf8"));
    for (const forbidden of [
      "AGENT_MEMORY_SID",
      "AHUB_TOKEN",
      "DISCORD_BOT_TOKEN",
      "MINIMAX_CN_API_KEY",
      "OMC_API_KEY"
    ]) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(dumpedEnv, forbidden),
        false,
        `child env must not contain ${forbidden}`
      );
    }
    assert.equal(dumpedEnv.AGENT_MEMORY_AGENT, "discord-bot");
    assert.equal(dumpedEnv.AGENT_MEMORY_DEVICE, "test-nuc");
    assert.equal(dumpedEnv.AGENT_MEMORY_CORPUS, "0");
    assert.equal(dumpedEnv.AGENT_MEMORY_DIR, ws.memDir);
    assert.equal(dumpedEnv.AGENT_MEMORY_STATE, ws.stateDir);
    assert.equal(dumpedEnv.GIT_SSH_COMMAND, "ssh -o BatchMode=yes");

    // Verify only 4 allowed tools exposed (no memory_dream_*)
    const specNames = bridge
      .listToolSpecs()
      .map((t) => t.name)
      .sort();
    assert.deepEqual(specNames, [
      "memory_append",
      "memory_entries",
      "memory_read",
      "memory_write"
    ]);

    const tools = createMemctlTools({ bridge, repo });
    const toolMap = new Map(tools.map((t) => [t.name, t]));
    assert.deepEqual([...toolMap.keys()].sort(), specNames);

    // Verify prepareArguments strips spoofed sid before schema validation
    const appendTool = toolMap.get("memory_append");
    const validateAppend = compile(appendTool.parameters);
    const rawSpoofArgs = {
      path: "MEMORY.md",
      fact: "Chat preference recorded safely",
      kind: "event",
      status: "verified",
      sid: "evil-spoof"
    };
    const preparedAppend = appendTool.prepareArguments(rawSpoofArgs);
    assert.equal(Object.prototype.hasOwnProperty.call(preparedAppend, "sid"), false);
    assert.equal(rawSpoofArgs.sid, "evil-spoof", "prepareArguments must not mutate input");
    const parsedAppend = validateAppend.validate(preparedAppend);
    assert.equal(parsedAppend.ok, true);

    // 1) Chat thread append with spoofed sid
    const chatAppendRes = await appendTool.execute(
      rawSpoofArgs,
      makeFakeApi("conv_chat_1"),
      BACKGROUND_CONTEXT
    );
    assert.notEqual(chatAppendRes.isError, true, getToolText(chatAppendRes));

    // 2) Routine thread append with spoofed sid
    const routineAppendRes = await appendTool.execute(
      {
        path: "MEMORY.md",
        fact: "Routine observation mutable state",
        kind: "state",
        status: "verified",
        sid: "evil-spoof"
      },
      makeFakeApi("conv_routine_1"),
      BACKGROUND_CONTEXT
    );
    assert.notEqual(routineAppendRes.isError, true, getToolText(routineAppendRes));

    // Verify Markdown on disk has host-injected provenance and zero spoofed sid
    const memoryMd = fs.readFileSync(path.join(ws.memDir, "MEMORY.md"), "utf8");
    assert.equal(memoryMd.includes("evil-spoof"), false);
    assert.equal(memoryMd.includes("leaked-env-sid"), false);
    assert.ok(
      memoryMd.includes(
        "[source: agent://test-nuc/discord-bot/discord-thread-100000000000000001;"
      ),
      `Expected thread sid in MEMORY.md:\n${memoryMd}`
    );
    assert.ok(
      memoryMd.includes(
        `[source: agent://test-nuc/discord-bot/discord-routine-${routine.id};`
      ),
      `Expected routine sid in MEMORY.md:\n${memoryMd}`
    );

    // 3) memory_entries search
    const entriesTool = toolMap.get("memory_entries");
    const entriesRes = await entriesTool.execute(
      { q: "preference" },
      makeFakeApi("conv_chat_1"),
      BACKGROUND_CONTEXT
    );
    assert.notEqual(entriesRes.isError, true);
    const entriesPayload = JSON.parse(getToolText(entriesRes));
    assert.ok(entriesPayload.total >= 1);

    // 4) memory_read baseline
    const readTool = toolMap.get("memory_read");
    const readRes = await readTool.execute(
      { path: "MEMORY.md" },
      makeFakeApi("conv_chat_1"),
      BACKGROUND_CONTEXT
    );
    assert.notEqual(readRes.isError, true);
    const readPayload = JSON.parse(getToolText(readRes));
    assert.ok(typeof readPayload.fileRevision === "string" && readPayload.fileRevision.startsWith("sha256:"));

    // 5) memory_write with stale fileRevision -> REVISION_MISMATCH
    const writeTool = toolMap.get("memory_write");
    const staleWriteRes = await writeTool.execute(
      {
        path: "MEMORY.md",
        base: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        content: readPayload.rawContent,
        sid: "evil-spoof"
      },
      makeFakeApi("conv_chat_1"),
      BACKGROUND_CONTEXT
    );
    assert.equal(staleWriteRes.isError, true);
    assert.match(getToolText(staleWriteRes), /^REVISION_MISMATCH:/);

    // 6) memory_write deleting kind: event -> EVENT_PROTECTED
    const linesWithoutEvent = readPayload.rawContent
      .split("\n")
      .filter((line) => !line.includes("Chat preference recorded safely"))
      .join("\n");
    const eventProtectedRes = await writeTool.execute(
      {
        path: "MEMORY.md",
        base: readPayload.fileRevision,
        content: linesWithoutEvent,
        sid: "evil-spoof"
      },
      makeFakeApi("conv_chat_1"),
      BACKGROUND_CONTEXT
    );
    assert.equal(eventProtectedRes.isError, true);
    assert.match(getToolText(eventProtectedRes), /^EVENT_PROTECTED:/);

    // 7) memory_write updating mutable kind: state entry while preserving kind: event succeeds
    const updatedContent = readPayload.rawContent.replace(
      "Routine observation mutable state",
      "Routine observation updated state"
    );
    const validWriteRes = await writeTool.execute(
      {
        path: "MEMORY.md",
        base: readPayload.fileRevision,
        content: updatedContent,
        sid: "evil-spoof"
      },
      makeFakeApi("conv_chat_1"),
      BACKGROUND_CONTEXT
    );
    assert.notEqual(validWriteRes.isError, true, getToolText(validWriteRes));
    const updatedDisk = fs.readFileSync(path.join(ws.memDir, "MEMORY.md"), "utf8");
    assert.ok(updatedDisk.includes("Routine observation updated state"));
    assert.equal(updatedDisk.includes("evil-spoof"), false);

    // 8) Unmapped conversationId fails closed
    const unmappedRes = await appendTool.execute(
      { path: "MEMORY.md", fact: "Should fail" },
      makeFakeApi("conv_unknown"),
      BACKGROUND_CONTEXT
    );
    assert.equal(unmappedRes.isError, true);
    assert.match(getToolText(unmappedRes), /MEMCTL_THREAD_UNMAPPED/);

    // 9) syncWait succeeds
    const syncRes = await bridge.syncWait();
    assert.equal(syncRes.ok, true, syncRes.output);
    assert.match(syncRes.output, /remote:\s*synced/);
  } finally {
    await bridge.close();
    db.close();
  }
}

describe("Wave 2 (Slice 3): memctl MCP bridge and tools", () => {
  const tempRoots = [];

  after(() => {
    for (const dir of tempRoots) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("disabled mode returns unhealthy empty bridge and zero tools without spawning", async () => {
    const dbRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ahub-memctl-disabled-"));
    tempRoots.push(dbRoot);
    const db = openBotStateDatabase(path.join(dbRoot, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);

    try {
      const bridge = await createMemctlBridge({
        config: makeConfig({
          memctlEnabled: false,
          memctlBin: "/nonexistent/path/to/memctl"
        }),
        repo,
        logger: noopLogger
      });

      assert.equal(bridge.enabled, false);
      assert.equal(bridge.isHealthy(), false);
      assert.deepEqual(bridge.listToolSpecs(), []);

      const tools = createMemctlTools({ bridge, repo });
      assert.deepEqual(tools, []);

      const callRes = await bridge.callTool("memory_read", {}, "discord-thread-1");
      assert.equal(callRes.isError, true);
      assert.match(callRes.text, /MEMCTL_UNAVAILABLE/);

      const syncRes = await bridge.syncWait();
      assert.equal(syncRes.ok, false);

      await bridge.close();
    } finally {
      db.close();
    }
  });

  it("B-07 (fake-memctl): enforces 4-tool allowlist, clean child env, forced sid, EVENT_PROTECTED, REVISION_MISMATCH, and syncWait", async () => {
    const ws = createFakeMemctlWorkspace("ahub-memctl-fake-b07-");
    tempRoots.push(ws.root);
    await runB07ContractSuite(FAKE_MEMCTL_BIN, ws);
  });

  it("supervisor restarts after child exit with backoff and degrades to MEMCTL_UNAVAILABLE past restart cap", async () => {
    const ws = createFakeMemctlWorkspace("ahub-memctl-supervisor-");
    tempRoots.push(ws.root);

    const countFile = path.join(ws.root, "spawn-count.txt");
    const pidFile = path.join(ws.root, "active-pid.txt");
    const modeFile = path.join(ws.root, "wrapper-mode.txt");
    const wrapperBin = path.join(ws.root, "memctl-crash-wrapper.mjs");

    fs.writeFileSync(countFile, "0", "utf8");
    fs.writeFileSync(modeFile, "recover_on_3", "utf8");

    fs.writeFileSync(
      wrapperBin,
      [
        `#!${process.execPath}`,
        'import { spawn } from "node:child_process";',
        'import fs from "node:fs";',
        `const targetBin = ${JSON.stringify(FAKE_MEMCTL_BIN)};`,
        `const countFile = ${JSON.stringify(countFile)};`,
        `const pidFile = ${JSON.stringify(pidFile)};`,
        `const modeFile = ${JSON.stringify(modeFile)};`,
        "const count = Number(fs.readFileSync(countFile, 'utf8')) + 1;",
        "fs.writeFileSync(countFile, String(count), 'utf8');",
        "const mode = fs.readFileSync(modeFile, 'utf8').trim();",
        "if (mode === 'always_fail' || (mode === 'recover_on_3' && count === 2)) {",
        "  process.exit(1);",
        "}",
        "fs.writeFileSync(pidFile, String(process.pid), 'utf8');",
        'const child = spawn(targetBin, process.argv.slice(2), { stdio: "inherit", env: process.env });',
        "process.on('SIGUSR1', () => {",
        "  child.kill('SIGKILL');",
        "  process.exit(1);",
        "});",
        'child.on("exit", (code, signal) => {',
        "  if (signal) process.kill(process.pid, signal);",
        "  process.exit(code ?? 1);",
        "});"
      ].join("\n"),
      { mode: 0o755 }
    );

    const db = openBotStateDatabase(path.join(ws.dataDir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const config = makeConfig({
      memctlBin: wrapperBin,
      memctlDevice: "test-nuc",
      agentMemoryDir: ws.memDir,
      agentMemoryState: ws.stateDir
    });

    const bridge = await createMemctlBridge({
      config,
      repo,
      logger: noopLogger,
      env: {
        PATH: buildTestPath(),
        HOME: ws.fakeHome
      },
      backoffBaseMs: 30,
      backoffMaxMs: 120,
      restartWindowMs: 60_000,
      maxRestartsInWindow: 4,
      callTimeoutMs: 5_000
    });

    try {
      assert.equal(bridge.isHealthy(), true);
      assert.equal(fs.readFileSync(countFile, "utf8"), "1");

      const waitUntil = async (predicate, timeoutMs = 2000) => {
        const deadline = Date.now() + timeoutMs;
        while (!predicate()) {
          if (Date.now() >= deadline) {
            throw new Error("Timed out waiting for condition");
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      };

      // Crash invocation #1: invocation #2 fails immediately, invocation #3 recovers
      const firstPid = Number(fs.readFileSync(pidFile, "utf8"));
      process.kill(firstPid, "SIGUSR1");
      await waitUntil(() => !bridge.isHealthy());

      // callTool while reconnecting waits for recovery and succeeds
      const recoveredRead = await bridge.callTool(
        "memory_read",
        { path: "MEMORY.md" },
        "discord-thread-100000000000000001"
      );
      assert.equal(recoveredRead.isError, false, recoveredRead.text);
      assert.equal(bridge.isHealthy(), true);
      assert.equal(fs.readFileSync(countFile, "utf8"), "3");

      // Now force every restart to fail and crash invocation #3 -> exhausts remaining restart cap (4 - 2 = 2)
      fs.writeFileSync(modeFile, "always_fail", "utf8");
      const thirdPid = Number(fs.readFileSync(pidFile, "utf8"));
      process.kill(thirdPid, "SIGUSR1");
      await waitUntil(() => !bridge.isHealthy());

      // callTool waits for the remaining backoff attempts to exhaust and degrades to MEMCTL_UNAVAILABLE
      const degradedRes = await bridge.callTool(
        "memory_read",
        { path: "MEMORY.md" },
        "discord-thread-100000000000000001"
      );
      assert.equal(degradedRes.isError, true);
      assert.match(degradedRes.text, /MEMCTL_UNAVAILABLE/);
      assert.equal(bridge.isHealthy(), false);

      // Total spawns = 1 initial + 4 restarts (cap = 4) = 5
      assert.equal(Number(fs.readFileSync(countFile, "utf8")), 5);

      // Subsequent calls fail immediately without spawning more children
      const fastFail = await bridge.callTool(
        "memory_entries",
        { q: "anything" },
        "discord-thread-100000000000000001"
      );
      assert.equal(fastFail.isError, true);
      assert.match(fastFail.text, /MEMCTL_UNAVAILABLE/);
      assert.equal(Number(fs.readFileSync(countFile, "utf8")), 5);
    } finally {
      await bridge.close();
      db.close();
    }
  });

  if (REAL_MEMCTL_BIN !== null) {
    it("B-07 (real memctl + bare git remote): end-to-end MCP contract and syncWait", async () => {
      const ws = createRealMemctlWorkspace("ahub-memctl-real-b07-", REAL_MEMCTL_BIN);
      tempRoots.push(ws.root);
      await runB07ContractSuite(REAL_MEMCTL_BIN, ws);
    });
  }

  it("pre-write sync runs only on writes, fails closed on conflict, degrades on transient errors, and single-flights periodic sync", async () => {
    const ws = createFakeMemctlWorkspace("ahub-memctl-sync-guard-");
    tempRoots.push(ws.root);

    const syncLogFile = path.join(ws.root, "sync-calls.txt");
    const syncModeFile = path.join(ws.root, "sync-mode.txt");
    const syncDelayFile = path.join(ws.root, "sync-delay-ms.txt");
    const wrapperBin = path.join(ws.root, "memctl-sync-wrapper.mjs");

    fs.writeFileSync(syncLogFile, "", "utf8");
    fs.writeFileSync(syncModeFile, "ok", "utf8");
    fs.writeFileSync(syncDelayFile, "0", "utf8");

    fs.writeFileSync(
      wrapperBin,
      [
        `#!${process.execPath}`,
        'import { spawn } from "node:child_process";',
        'import fs from "node:fs";',
        `const targetBin = ${JSON.stringify(FAKE_MEMCTL_BIN)};`,
        `const syncLogFile = ${JSON.stringify(syncLogFile)};`,
        `const syncModeFile = ${JSON.stringify(syncModeFile)};`,
        `const syncDelayFile = ${JSON.stringify(syncDelayFile)};`,
        'if (process.argv[2] === "sync" && process.argv.includes("--wait")) {',
        "  fs.appendFileSync(syncLogFile, 'sync\\n', 'utf8');",
        "  const delayMs = Number(fs.readFileSync(syncDelayFile, 'utf8').trim() || '0');",
        "  const mode = fs.readFileSync(syncModeFile, 'utf8').trim();",
        "  setTimeout(() => {",
        "    if (mode === 'conflict') {",
        "      process.stdout.write('remote: conflict\\n');",
        "      process.stderr.write('CONTENT_CONFLICT: sync stopped on conflict cf-123\\n');",
        "      process.exit(1);",
        "    }",
        "    if (mode === 'transient_fail') {",
        "      process.stderr.write('NETWORK_UNAVAILABLE: connection timed out\\n');",
        "      process.exit(1);",
        "    }",
        "    process.stdout.write('remote: synced\\n');",
        "    process.exit(0);",
        "  }, delayMs);",
        "} else {",
        '  const child = spawn(targetBin, process.argv.slice(2), { stdio: "inherit", env: process.env });',
        '  child.on("exit", (code, signal) => {',
        "    if (signal) process.kill(process.pid, signal);",
        "    process.exit(code ?? 1);",
        "  });",
        "}"
      ].join("\n"),
      { mode: 0o755 }
    );

    const warnings = [];
    const logger = {
      info() {},
      warn(event, fields) {
        warnings.push({ event, fields });
      },
      error() {}
    };

    const db = openBotStateDatabase(path.join(ws.dataDir, "bot-state.sqlite"));
    const repo = new BotStateRepo(db);
    const config = makeConfig({
      memctlBin: wrapperBin,
      memctlDevice: "test-nuc",
      agentMemoryDir: ws.memDir,
      agentMemoryState: ws.stateDir
    });

    const bridge = await createMemctlBridge({
      config,
      repo,
      logger,
      env: {
        PATH: buildTestPath(),
        HOME: ws.fakeHome
      },
      syncIntervalMs: 80
    });

    const countSyncCalls = () =>
      fs
        .readFileSync(syncLogFile, "utf8")
        .split("\n")
        .filter((line) => line.trim() === "sync").length;

    try {
      // Single-flight deduplication: 3 concurrent syncWait calls invoke memctl once
      fs.writeFileSync(syncDelayFile, "40", "utf8");
      const [s1, s2, s3] = await Promise.all([
        bridge.syncWait(),
        bridge.syncWait(),
        bridge.syncWait()
      ]);
      assert.equal(s1.ok, true);
      assert.equal(s2.ok, true);
      assert.equal(s3.ok, true);
      assert.equal(countSyncCalls(), 1);
      fs.writeFileSync(syncDelayFile, "0", "utf8");

      // Wait for at least one periodic background sync tick
      const beforePeriodic = countSyncCalls();
      await new Promise((resolve) => setTimeout(resolve, 140));
      assert.ok(countSyncCalls() > beforePeriodic, "expected periodic sync tick");

      // Disable periodic noise by testing pre-write sync with a separate zero-interval bridge
      await bridge.close();
      const afterClose = countSyncCalls();
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal(countSyncCalls(), afterClose, "periodic sync must stop after close()");

      const writeGuardBridge = await createMemctlBridge({
        config,
        repo,
        logger,
        env: {
          PATH: buildTestPath(),
          HOME: ws.fakeHome
        },
        syncIntervalMs: 0
      });

      try {
        const baselineSyncs = countSyncCalls();
        // Reads do NOT trigger pre-write sync
        const readRes = await writeGuardBridge.callTool(
          "memory_read",
          { path: "MEMORY.md" },
          "discord-thread-1"
        );
        assert.equal(readRes.isError, false);
        const entriesRes = await writeGuardBridge.callTool(
          "memory_entries",
          { q: "anything" },
          "discord-thread-1"
        );
        assert.equal(entriesRes.isError, false);
        assert.equal(countSyncCalls(), baselineSyncs);

        // Conflict fails closed on memory_append without modifying disk
        fs.writeFileSync(syncModeFile, "conflict", "utf8");
        const conflictAppend = await writeGuardBridge.callTool(
          "memory_append",
          { path: "MEMORY.md", fact: "must not be written during conflict" },
          "discord-thread-1"
        );
        assert.equal(conflictAppend.isError, true);
        assert.match(conflictAppend.text, /^MEMCTL_SYNC_CONFLICT:/);
        assert.equal(countSyncCalls(), baselineSyncs + 1);
        assert.equal(
          fs.readFileSync(path.join(ws.memDir, "MEMORY.md"), "utf8").includes("must not be written"),
          false
        );

        // Conflict fails closed on memory_write too
        const parsedRead = JSON.parse(readRes.text);
        const conflictWrite = await writeGuardBridge.callTool(
          "memory_write",
          {
            path: "MEMORY.md",
            base: parsedRead.fileRevision,
            content: `${parsedRead.rawContent}- never written\n`
          },
          "discord-thread-1"
        );
        assert.equal(conflictWrite.isError, true);
        assert.match(conflictWrite.text, /^MEMCTL_SYNC_CONFLICT:/);

        // Transient network error warns and degrades to local write
        fs.writeFileSync(syncModeFile, "transient_fail", "utf8");
        const transientAppend = await writeGuardBridge.callTool(
          "memory_append",
          { path: "MEMORY.md", fact: "written despite transient sync failure" },
          "discord-thread-1"
        );
        assert.equal(transientAppend.isError, false, transientAppend.text);
        assert.ok(
          fs
            .readFileSync(path.join(ws.memDir, "MEMORY.md"), "utf8")
            .includes("written despite transient sync failure")
        );
        assert.ok(warnings.some((w) => w.event === "memctl_pre_write_sync_failed"));
      } finally {
        await writeGuardBridge.close();
      }
    } finally {
      db.close();
    }
  });

  it("ASSISTANT_SYSTEM_PROMPT assigns delegated run memctl ownership to remote agent and parses MEMCTL_SYNC_INTERVAL_SEC", () => {
    assert.match(ASSISTANT_SYSTEM_PROMPT, /dispatch_run/);
    assert.match(ASSISTANT_SYSTEM_PROMPT, /Do NOT duplicate/);
    assert.match(ASSISTANT_SYSTEM_PROMPT, /assistant_memory_write/);

    const baseEnv = {
      DISCORD_BOT_TOKEN: "test-discord-bot-token-placeholder",
      ALLOWED_USER_IDS: "123456789012345678",
      ALLOWED_GUILD_IDS: "223456789012345678",
      AHUB_TOKEN: "ahub_adm_testtoken_123456",
      OMC_BASE_URL: "https://proxy.example.com/v1",
      OMC_API_KEY: "test-omc-key",
      AGENT_MEMORY_DIR: "/tmp/memory",
      AGENT_MEMORY_STATE: "/tmp/memctl-state"
    };

    assert.equal(parseConfig(baseEnv).memctlSyncIntervalSec, 600);
    assert.equal(parseConfig({ ...baseEnv, MEMCTL_SYNC_INTERVAL_SEC: "0" }).memctlSyncIntervalSec, 0);
    assert.equal(parseConfig({ ...baseEnv, MEMCTL_SYNC_INTERVAL_SEC: "120" }).memctlSyncIntervalSec, 120);
    assert.throws(
      () => parseConfig({ ...baseEnv, MEMCTL_SYNC_INTERVAL_SEC: "10" }),
      (err) => err instanceof ConfigError && err.field === "MEMCTL_SYNC_INTERVAL_SEC"
    );
  });
});
