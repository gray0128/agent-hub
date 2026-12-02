import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(testDir, "..");
const srcDir = path.join(webDir, "src");

if (typeof globalThis.window === "undefined") {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      location: {
        href: "https://ahub.bobocai.win/",
        origin: "https://ahub.bobocai.win",
        protocol: "https:",
        host: "ahub.bobocai.win",
        pathname: "/",
        search: "",
        hash: ""
      },
      history: {
        replaceState() {}
      },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis)
    }
  });
}

if (typeof globalThis.localStorage === "undefined") {
  const mem = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => {
        mem.set(k, String(v));
      },
      removeItem: (k) => {
        mem.delete(k);
      },
      clear: () => {
        mem.clear();
      }
    }
  });
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = path.join(srcDir, specifier.slice(2));
      for (const ext of [".ts", ".tsx", ""]) {
        const candidate = `${target}${ext}`;
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return nextResolve(`file://${candidate}`, context);
        }
      }
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !specifier.endsWith(".ts") &&
      !specifier.endsWith(".tsx") &&
      !specifier.endsWith(".js") &&
      context.parentURL?.startsWith("file://")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      for (const ext of [".ts", ".tsx"]) {
        const candidate = path.resolve(parentDir, `${specifier}${ext}`);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return nextResolve(`${specifier}${ext}`, context);
        }
      }
    }
    return nextResolve(specifier, context);
  }
});

const capabilitiesMod = await import("../src/lib/capabilities.ts");
const utilsMod = await import("../src/lib/utils.ts");
const workbenchStoreMod = await import("../src/stores/workbench-store.ts");

const {
  getAgentProtocol,
  getAvailableAgentEntries,
  getAvailableAgents,
  getReadyAgentEntries,
  reconcileComposerDraft,
  resolveAgentCatalog,
  resolveEffortState,
  resolveInitialComposerModelAndEffort
} = capabilitiesMod;

const { buildNativeResumeCommand, buildRunExecutionMetadata } = utilsMod;

function makeNode(overrides = {}) {
  const ts = "2026-12-02T00:00:00.000Z";
  return {
    id: "macmini",
    display_name: "Mac mini",
    os: "darwin",
    arch: "arm64",
    version: "0.4.0",
    capabilities: { agents: {} },
    workspaces: [{ key: "demo", path: "/Users/dev/demo" }],
    status: "online",
    max_concurrency: 2,
    active_runs_count: 0,
    last_seen_at: ts,
    created_at: ts,
    updated_at: ts,
    ...overrides
  };
}

function makeRun(overrides = {}) {
  const ts = "2026-12-02T00:00:00.000Z";
  return {
    id: "run_01TESTWAVE3",
    thread_id: "thr_01TESTWAVE3",
    root_run_id: "run_01TESTWAVE3",
    parent_run_id: null,
    depth: 0,
    max_depth: 1,
    node_id: "macmini",
    workdir: "/Users/dev/demo",
    agent: "custom-acp",
    model: "sonnet-4",
    effort: "high",
    sandbox: true,
    timeout_sec: 300,
    status: "done",
    priority_order: 100,
    resolved_model: "sonnet-4-202612",
    resolved_effort: "high",
    native_session_id: "sess_acp_1234567890",
    remote_control_url: "",
    summary: "done",
    output_bytes: 128,
    error_code: "",
    error_message: "",
    notify_status: "none",
    lease_expires_at: null,
    started_at: ts,
    finished_at: ts,
    duration_ms: 1500,
    created_at: ts,
    updated_at: ts,
    ...overrides
  };
}

function collectSourceFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

test("Wave 3 A1: getAvailableAgents dynamically enumerates custom and ACP agents deterministically", () => {
  const customNode = makeNode({
    capabilities: {
      agents: {
        opencode: { enabled: true, available: true, protocol: "cli" },
        "custom-acp": { enabled: true, available: true, protocol: "acp" },
        "disabled-agent": { enabled: false, available: true, protocol: "cli" },
        "unavailable-agent": { enabled: true, available: false, protocol: "acp" },
        INVALID_UPPER: { enabled: true, available: true }
      }
    }
  });

  assert.deepEqual(getAvailableAgents(customNode), ["custom-acp", "opencode"]);
  assert.deepEqual(
    getAvailableAgentEntries(customNode).map(([name, cap]) => [name, cap.protocol]),
    [
      ["custom-acp", "acp"],
      ["opencode", "cli"]
    ]
  );
  assert.equal(getAgentProtocol(customNode, "custom-acp"), "acp");
  assert.equal(getAgentProtocol(customNode, "opencode"), "cli");
  assert.equal(getAgentProtocol(customNode, "missing"), undefined);

  // Mixed built-in and custom agents preserve canonical built-in order followed by sorted custom agents
  const mixedNode = makeNode({
    capabilities: {
      agents: {
        zebra: { enabled: true, available: true },
        omp: { enabled: true, available: true },
        opencode: { enabled: true, available: true, protocol: "acp" },
        pi: { enabled: true, available: true }
      }
    }
  });
  assert.deepEqual(getAvailableAgents(mixedNode), ["pi", "omp", "opencode", "zebra"]);
  assert.deepEqual(
    getReadyAgentEntries(mixedNode).map(([name]) => name),
    ["pi", "omp", "opencode", "zebra"]
  );
});

test("Wave 3 A1: getAvailableAgents prioritizes ready over enabled and fails closed when node reports no agents", () => {
  // Offline/unprobed node with only enabled (available=false) falls back to enabled tier
  const offlineEnabledOnly = makeNode({
    status: "offline",
    capabilities: {
      agents: {
        opencode: { enabled: true, available: false },
        "custom-acp": { enabled: true, available: false, protocol: "acp" },
        disabled: { enabled: false, available: false }
      }
    }
  });
  assert.deepEqual(getAvailableAgents(offlineEnabledOnly), ["custom-acp", "opencode"]);
  assert.deepEqual(getReadyAgentEntries(offlineEnabledOnly), []);

  // Empty/missing/all-disabled capabilities fail closed to [] (never invent hardcoded 5 agents)
  assert.deepEqual(getAvailableAgents(null), []);
  assert.deepEqual(getAvailableAgents(undefined), []);
  assert.deepEqual(getAvailableAgents(makeNode({ capabilities: {} })), []);
  assert.deepEqual(getAvailableAgents(makeNode({ capabilities: { agents: {} } })), []);
  assert.deepEqual(
    getAvailableAgents(
      makeNode({
        capabilities: {
          agents: {
            agy: { enabled: false, available: true },
            opencode: { enabled: false, available: true }
          }
        }
      })
    ),
    []
  );
});

test("Wave 3 A1: resolveEffortState relies strictly on node-reported capabilities with zero FALLBACK_EFFORTS_BY_AGENT", () => {
  // Built-in and custom agents without reported models or default_effort must NOT invent efforts
  const bareNode = makeNode({
    capabilities: {
      agents: {
        agy: { enabled: true, available: true },
        codex: { enabled: true, available: true },
        claude: { enabled: true, available: true },
        pi: { enabled: true, available: true },
        omp: { enabled: true, available: true },
        opencode: { enabled: true, available: true },
        "custom-acp": { enabled: true, available: true, protocol: "acp" }
      }
    }
  });

  for (const agent of ["agy", "codex", "claude", "pi", "omp", "opencode", "custom-acp"]) {
    assert.deepEqual(
      resolveEffortState(bareNode, agent, ""),
      { supportsEffort: false, efforts: [], defaultEffort: "" },
      `Agent ${agent} must not invent hardcoded fallback efforts`
    );
    const cat = resolveAgentCatalog(bareNode, agent);
    assert.equal(cat.defaultModel, "", `Agent ${agent} must not invent hardcoded default model`);
    assert.equal(cat.defaultEffort, "", `Agent ${agent} must not invent hardcoded default effort`);
  }

  // Node with explicit model catalog: matched model drives efforts strictly; empty efforts disables effort; unlisted model disables effort
  const catalogNode = makeNode({
    capabilities: {
      agents: {
        "custom-acp": {
          enabled: true,
          available: true,
          protocol: "acp",
          catalog_status: "ready",
          default_model: "acp-pro",
          default_effort: "high",
          models: [
            {
              id: "acp-pro",
              label: "ACP Pro",
              efforts: ["low", "medium", "high"],
              default_effort: "medium"
            },
            {
              id: "acp-fast",
              label: "ACP Fast",
              efforts: []
            }
          ]
        }
      }
    }
  });

  assert.deepEqual(resolveEffortState(catalogNode, "custom-acp", ""), {
    supportsEffort: true,
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium"
  });
  assert.deepEqual(resolveEffortState(catalogNode, "custom-acp", "acp-fast"), {
    supportsEffort: false,
    efforts: [],
    defaultEffort: ""
  });
  assert.deepEqual(resolveEffortState(catalogNode, "custom-acp", "unlisted-manual-model"), {
    supportsEffort: false,
    efforts: [],
    defaultEffort: ""
  });

  // Node with no models[] but explicit node-reported cap.default_effort surfaces only that reported value
  const defaultOnlyNode = makeNode({
    capabilities: {
      agents: {
        opencode: {
          enabled: true,
          available: true,
          default_effort: "medium",
          models: []
        }
      }
    }
  });
  assert.deepEqual(resolveEffortState(defaultOnlyNode, "opencode", ""), {
    supportsEffort: true,
    efforts: ["medium"],
    defaultEffort: "medium"
  });
});

test("Wave 3 A1: reconcileComposerDraft and resolveInitialComposerModelAndEffort handle custom ACP and empty-capability nodes", () => {
  const acpNode = makeNode({
    capabilities: {
      agents: {
        "custom-acp": {
          enabled: true,
          available: true,
          protocol: "acp",
          catalog_status: "ready",
          default_model: "acp-pro",
          models: [
            {
              id: "acp-pro",
              label: "ACP Pro",
              efforts: ["low", "high"],
              default_effort: "high"
            }
          ]
        }
      }
    }
  });

  assert.deepEqual(resolveInitialComposerModelAndEffort(acpNode, "custom-acp"), {
    model: "acp-pro",
    effort: "high"
  });

  const baseDraft = {
    mode: "new",
    nodeId: "macmini",
    workdir: "/Users/dev/demo",
    agent: "",
    model: "",
    effort: "",
    sandbox: true,
    notifyTarget: "none",
    boardTopicId: null,
    prompt: ""
  };

  assert.deepEqual(reconcileComposerDraft(baseDraft, acpNode, false), {
    agent: "custom-acp",
    model: "acp-pro",
    effort: "high"
  });

  // Empty node clears stale agent/model/effort cleanly
  const emptyNode = makeNode({ capabilities: { agents: {} } });
  assert.deepEqual(
    reconcileComposerDraft(
      { ...baseDraft, agent: "custom-acp", model: "acp-pro", effort: "high" },
      emptyNode,
      false
    ),
    {
      agent: "",
      model: "",
      effort: ""
    }
  );

  // Workbench initial composer agent is no longer hardcoded to "agy"
  assert.equal(workbenchStoreMod.useWorkbenchStore.getState().composer.agent, "");
});

test("Wave 3 A1: buildRunCliPreview is deleted and buildRunExecutionMetadata emits neutral structured fields", () => {
  assert.equal("buildRunCliPreview" in utilsMod, false, "buildRunCliPreview must be removed from utils.ts");

  const acpNode = makeNode({
    capabilities: {
      agents: {
        "custom-acp": { enabled: true, available: true, protocol: "acp" }
      }
    }
  });
  const run = makeRun({
    agent: "custom-acp",
    model: "acp-alias",
    resolved_model: "acp-pro-2026",
    effort: "high",
    resolved_effort: "high",
    sandbox: false,
    timeout_sec: 600,
    notify_status: "sent",
    native_session_id: null
  });

  assert.deepEqual(buildRunExecutionMetadata(run, "thread_sess_99", acpNode), {
    nodeId: "macmini",
    agent: "custom-acp",
    protocol: "acp",
    requestedModel: "acp-alias",
    resolvedModel: "acp-pro-2026",
    requestedEffort: "high",
    resolvedEffort: "high",
    sandbox: false,
    timeoutSec: 600,
    notifyStatus: "sent",
    workdir: "/Users/dev/demo",
    nativeSessionId: "thread_sess_99"
  });
});

test("Wave 3 A1: buildNativeResumeCommand handles known CLIs and dynamic agents safely", () => {
  assert.deepEqual(
    buildNativeResumeCommand({
      agent: "claude",
      native_session_id: "sess_1",
      workdir: "/Users/dev/demo"
    }),
    { command: "cd -- /Users/dev/demo && claude --resume sess_1", supportsSessionFlag: true }
  );
  assert.deepEqual(
    buildNativeResumeCommand({
      agent: "opencode",
      native_session_id: "sess_open_1",
      workdir: "/Users/dev/my repo"
    }),
    { command: "cd -- '/Users/dev/my repo' && opencode", supportsSessionFlag: false }
  );
  assert.deepEqual(
    buildNativeResumeCommand({
      agent: "custom-acp",
      native_session_id: "",
      workdir: ""
    }),
    { command: "custom-acp", supportsSessionFlag: false }
  );
});

test("Wave 3 A1: source tree has zero FALLBACK_EFFORTS_BY_AGENT, buildRunCliPreview, or hardcoded ALL_AGENTS", () => {
  const retiredPattern =
    /\b(?:FALLBACK_EFFORTS_BY_AGENT|buildRunCliPreview|ALL_AGENTS|DEFAULT_AGY_MODEL|DEFAULT_AGY_EFFORT|AGY_ALIAS_TO_STEM)\b|run-cmd-preview-|toggle-cmd-/;
  const offenders = [];
  for (const file of collectSourceFiles(srcDir)) {
    const content = fs.readFileSync(file, "utf8");
    const match = retiredPattern.exec(content);
    if (match) {
      offenders.push(`${path.relative(webDir, file)}: ${match[0]}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Retired hardcoded symbols must not remain in apps/web/src: ${offenders.join(", ")}`
  );

  const convSrc = fs.readFileSync(
    path.join(srcDir, "components/workbench/ConversationPane.tsx"),
    "utf8"
  );
  assert.match(convSrc, /data-testid=\{`toggle-run-meta-\$\{run\.id\}`\}/);
  assert.match(convSrc, /data-testid=\{`run-meta-panel-\$\{run\.id\}`\}/);
  assert.match(convSrc, /data-testid="composer-no-agents-notice"/);
  assert.match(convSrc, /proto === "acp"/);
});
