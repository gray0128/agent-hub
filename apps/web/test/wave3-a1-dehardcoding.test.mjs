import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import React from "react";
import { renderClientHtml, srcDir, webDir } from "./helpers/web-test-env.mjs";

const capabilitiesMod = await import("../src/lib/capabilities.ts");
const utilsMod = await import("../src/lib/utils.ts");
const workbenchStoreMod = await import("../src/stores/workbench-store.ts");
const { useFleetStore } = await import("../src/stores/fleet-store.ts");
const { useTaskStore } = await import("../src/stores/task-store.ts");
const { ConversationPane } = await import("../src/components/workbench/ConversationPane.tsx");
const { BoardTopicInspector } = await import("../src/components/workbench/BoardTopicInspector.tsx");
const { InspectorPane } = await import("../src/components/workbench/InspectorPane.tsx");
const { prefillRunComposerFromTopic } = await import("../src/lib/workbench-actions.ts");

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
      agent: "codebuddy",
      native_session_id: "01a2-cb",
      workdir: "/Users/dev/demo"
    }),
    { command: "cd -- /Users/dev/demo && codebuddy --resume 01a2-cb", supportsSessionFlag: true }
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

test("Wave 3 A1: source tree has zero FALLBACK_EFFORTS_BY_AGENT, buildRunCliPreview, or hardcoded ALL_AGENTS", async () => {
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

  // Render ConversationPane directly to verify run metadata toggle & empty-agent notice behavior without private variable regexes
  const emptyCapNode = makeNode({ id: "macmini", capabilities: { agents: {} } });
  const acpRun = makeRun({ id: "run_01RENDERACP", thread_id: "thr_01RENDERACP", node_id: "macmini", agent: "custom-acp" });
  const thread = {
    id: "thr_01RENDERACP",
    title: "ACP Thread",
    node_id: "macmini",
    workdir: "/Users/dev/demo",
    project_key: "demo",
    agent: "custom-acp",
    native_session_id: null,
    status: "active",
    pinned: false,
    sort_order: 100,
    last_run_id: acpRun.id,
    created_at: acpRun.created_at,
    updated_at: acpRun.updated_at
  };
  useFleetStore.setState({ nodes: [emptyCapNode], selectedNodeId: "macmini" });
  useTaskStore.setState({
    threads: [thread],
    runs: [acpRun],
    selectedThreadId: thread.id,
    selectedRunId: acpRun.id
  });
  workbenchStoreMod.useWorkbenchStore.setState({
    centerMode: "runs",
    composer: {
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
    }
  });
  const html = await renderClientHtml(React.createElement(ConversationPane));
  assert.match(html, /data-testid="toggle-run-meta-run_01RENDERACP"/);
  assert.match(html, /data-testid="composer-no-agents-notice"/);
});

test("Web Task Center options match node capabilities across ConversationPane, BoardTopicInspector, InspectorPane, and prefill", async () => {
  const readyNode = makeNode({
    id: "macmini",
    status: "online",
    capabilities: {
      aliases: { neon: "gemini-4-neon-high" },
      agents: {
        agy: {
          enabled: true,
          available: true,
          protocol: "cli",
          catalog_status: "ready",
          default_model: "neon",
          default_effort: "high",
          models: [
            {
              id: "gemini-4-neon",
              label: "Gemini 4 Neon",
              efforts: ["low", "medium", "high", "xhigh"],
              default_effort: "high"
            },
            {
              id: "gemini-pro-orchestrator",
              label: "Orchestrator",
              efforts: []
            }
          ]
        },
        codebuddy: {
          enabled: true,
          available: true,
          protocol: "cli",
          catalog_status: "ready",
          default_model: "deepseek-v4.1-flash",
          default_effort: "max",
          models: [
            {
              id: "deepseek-v4.1-flash",
              label: "DeepSeek-V4.1-Flash",
              efforts: ["low", "high", "max"],
              default_effort: "max"
            }
          ]
        }
      }
    }
  });

  // 1) reconcileComposerDraft clears invalid stale models when ready catalog is non-manual, while preserving manual mode
  const baseDraft = {
    mode: "new",
    nodeId: "macmini",
    workdir: "/Users/dev/demo",
    agent: "agy",
    model: "stale-nonexistent-model",
    effort: "xhigh",
    sandbox: true,
    notifyTarget: "none",
    boardTopicId: null,
    prompt: ""
  };
  assert.deepEqual(reconcileComposerDraft(baseDraft, readyNode, false, false), {
    model: ""
  });
  assert.deepEqual(
    reconcileComposerDraft({ ...baseDraft, effort: "ultra" }, readyNode, false, false),
    {
      model: "",
      effort: "high"
    }
  );
  assert.deepEqual(reconcileComposerDraft(baseDraft, readyNode, false, true), {
    effort: ""
  });
  assert.deepEqual(
    reconcileComposerDraft({ ...baseDraft, model: "neon", effort: "xhigh" }, readyNode, false, false),
    { model: "gemini-4-neon" }
  );

  // 2) ConversationPane hides custom input option when node is online + ready + has models, and normalizes default model display
  useFleetStore.setState({ nodes: [readyNode], selectedNodeId: "macmini" });
  useTaskStore.setState({ threads: [], runs: [], selectedThreadId: null, selectedRunId: null });
  workbenchStoreMod.useWorkbenchStore.setState({
    centerMode: "controlled",
    composer: {
      mode: "new",
      nodeId: "macmini",
      workdir: "/Users/dev/demo",
      agent: "agy",
      model: "",
      effort: "",
      sandbox: true,
      notifyTarget: "none",
      boardTopicId: null,
      prompt: ""
    }
  });
  const readyHtml = await renderClientHtml(React.createElement(ConversationPane));
  assert.match(readyHtml, /agy · gemini-4-neon · high/);
  assert.doesNotMatch(readyHtml, /composer-model-custom-input/);
  const readyCatalog = resolveAgentCatalog(readyNode, "agy");
  assert.equal(readyCatalog.allowManual, false);
  assert.equal(capabilitiesMod.resolveAliasedModelId(readyNode, readyCatalog.defaultModel, readyCatalog.models), "gemini-4-neon");

  // Fallback node restores manual model entry option
  const fallbackNode = makeNode({
    id: "mbp",
    workspaces: [{ key: "other", path: "/Users/dev/other" }],
    capabilities: {
      agents: {
        agy: {
          enabled: true,
          available: true,
          protocol: "cli",
          catalog_status: "fallback",
          default_model: "gemini-4-hydrogen",
          default_effort: "high",
          models: [{ id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", efforts: ["low", "medium", "high", "xhigh"], default_effort: "high" }]
        }
      }
    }
  });
  useFleetStore.setState({ nodes: [fallbackNode], selectedNodeId: "mbp" });
  workbenchStoreMod.useWorkbenchStore.setState({
    composer: {
      ...workbenchStoreMod.useWorkbenchStore.getState().composer,
      nodeId: "mbp",
      model: "custom-preview-model",
      effort: ""
    }
  });
  const fallbackHtml = await renderClientHtml(React.createElement(ConversationPane));
  assert.match(fallbackHtml, /data-testid="composer-model-custom-input"/);

  // 3) BoardTopicInspector quick dispatch includes model and effort selectors synced to node capabilities
  const topic = {
    id: "top_01TEST",
    channel: "proj/demo",
    title: "Demo topic",
    status: "todo",
    pinned: false,
    sort_order: 100,
    external_ref: null,
    last_message_id: null,
    last_event_cursor: 1,
    open_question_count: 0,
    latest_handoff: null,
    created_at: "2026-12-03T00:00:00.000Z",
    updated_at: "2026-12-03T00:00:00.000Z"
  };
  const inspectorBoardHtml = await renderClientHtml(
    React.createElement(BoardTopicInspector, {
      topic,
      messages: [],
      updatingTopic: false,
      linkedRuns: [],
      linkedRunsLoading: false,
      nodes: [readyNode],
      dispatchingRun: false,
      defaultDispatchOpen: true,
      onUpdateStatus: () => {},
      onTogglePin: () => {},
      onOpenRunInWorkbench: () => {},
      onQuickDispatchRun: async () => null
    })
  );
  assert.match(inspectorBoardHtml, /data-testid="board-quick-dispatch-model"/);
  assert.match(inspectorBoardHtml, /data-testid="board-quick-dispatch-effort"/);

  // 4) InspectorPane Tab 4 renders agent capability counts, default model, and default effort
  useFleetStore.setState({ nodes: [readyNode], selectedNodeId: "macmini" });
  workbenchStoreMod.useWorkbenchStore.setState({ activeTab: "control" });
  const controlHtml = await renderClientHtml(React.createElement(InspectorPane));
  assert.match(controlHtml, /data-testid="inspector-agent-cap-codebuddy"/);
  assert.match(controlHtml, /deepseek-v4\.1-flash@max/);
  assert.match(controlHtml, /1 模型/);

  // 5) prefillRunComposerFromTopic clears old model/effort when switching nodes
  useFleetStore.setState({ nodes: [readyNode, fallbackNode], selectedNodeId: "mbp" });
  workbenchStoreMod.useWorkbenchStore.setState({
    composer: {
      mode: "new",
      nodeId: "mbp",
      workdir: "/Users/dev/demo",
      agent: "agy",
      model: "gemini-4-hydrogen",
      effort: "xhigh",
      sandbox: true,
      notifyTarget: "none",
      boardTopicId: null,
      prompt: ""
    }
  });
  prefillRunComposerFromTopic({
    ...topic,
    latest_handoff: {
      id: "msg_1",
      topic_id: topic.id,
      kind: "handoff",
      source_node: "macmini",
      actor_profile: "dev",
      actor_scope: "admin",
      text_md: "handoff",
      data: { repo: "demo" },
      created_at: "2026-12-03T00:00:00.000Z"
    }
  });
  const afterPrefill = workbenchStoreMod.useWorkbenchStore.getState().composer;
  assert.equal(afterPrefill.nodeId, "macmini");
  assert.equal(afterPrefill.model, "");
  assert.equal(afterPrefill.effort, "");
});
