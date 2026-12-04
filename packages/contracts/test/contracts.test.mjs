import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !specifier.endsWith(".ts") &&
      !specifier.endsWith(".js") &&
      context.parentURL?.startsWith("file://")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const candidate = path.resolve(parentDir, `${specifier}.ts`);
      if (fs.existsSync(candidate)) {
        return nextResolve(`${specifier}.ts`, context);
      }
    }
    return nextResolve(specifier, context);
  }
});

const contracts = await import("../src/index.ts");

test("contracts runtime regexes, caps, and attention derivation honor boundary invariants", () => {
  assert.equal(contracts.AGENT_NAME_RE.test("custom-acp"), true);
  assert.equal(contracts.AGENT_NAME_RE.test("Upper_Bad"), false);
  assert.equal(contracts.AGENT_NAME_RE.test("-leading-dash"), false);

  assert.equal(contracts.SNOWFLAKE_RE.test("100000000000000001"), true);
  assert.equal(contracts.SNOWFLAKE_RE.test("12345"), false);

  assert.equal(contracts.ACTIVE_NOTIFY_ROUTE_MODES.includes("node_default"), false);
  assert.equal(contracts.ACTIVE_NOTIFY_ROUTE_MODES.includes("global_legacy"), false);
  assert.deepEqual(contracts.ACTIVE_NOTIFY_ROUTE_MODES, ["key", "rule", "web_push"]);

  const nowMs = Date.UTC(2026, 11, 2, 12, 0, 0);
  const openState = contracts.deriveNativeAttentionState(
    {
      id: "evt_01",
      node_id: "macmini",
      agent: "agy",
      native_session_id: "sess_1",
      event_kind: "interaction_needed",
      ack_at: null,
      created_at: new Date(nowMs - 60_000).toISOString()
    },
    [],
    nowMs
  );
  assert.equal(openState, "open");

  const staleState = contracts.deriveNativeAttentionState(
    {
      id: "evt_02",
      node_id: "macmini",
      agent: "agy",
      native_session_id: "sess_2",
      event_kind: "interaction_needed",
      ack_at: null,
      created_at: new Date(nowMs - contracts.INTERACTION_STALE_MS - 1_000).toISOString()
    },
    [],
    nowMs
  );
  assert.equal(staleState, "stale");
});

test("contracts agent constants and capability resolution resolve aliases and efforts deterministically", () => {
  assert.ok(contracts.KNOWN_BUILTIN_AGENTS.includes("codebuddy"));
  assert.ok(contracts.KNOWN_NATIVE_EVENT_AGENTS.includes("codebuddy"));
  assert.deepEqual(contracts.NOTIFY_TARGETS, ["none", "mute", "channel", "grok", "webhook"]);

  const node = {
    status: "online",
    capabilities: {
      aliases: {
        carbon: "gemini-4-carbon-high",
        ds: "deepseek-v4.1-flash"
      },
      agents: {
        agy: {
          enabled: true,
          available: true,
          protocol: "cli",
          catalog_status: "ready",
          default_model: "carbon",
          default_effort: "high",
          models: [
            {
              id: "gemini-4-carbon",
              label: "Gemini 4 Carbon",
              efforts: ["low", "medium", "high"],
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
          models: [
            {
              id: "deepseek-v4.1-flash",
              label: "DeepSeek-V4.1-Flash",
              efforts: ["low", "high", "max"],
              default_effort: "high"
            },
            {
              id: "deepseek-v4-pro",
              label: "DeepSeek-V4-Pro",
              efforts: []
            }
          ]
        },
        bare: {
          enabled: true,
          available: true
        }
      }
    }
  };

  const agyCatalog = contracts.resolveAgentCatalog(node, "agy");
  assert.equal(agyCatalog.defaultModel, "carbon");
  assert.equal(contracts.resolveAliasedModelId(node, "carbon", agyCatalog.models), "gemini-4-carbon");
  assert.equal(contracts.resolveAliasedModelId(node, "carbon@medium", agyCatalog.models), "gemini-4-carbon");
  assert.equal(
    contracts.resolveAliasedModelId(node, "gemini-4-carbon-low", agyCatalog.models),
    "gemini-4-carbon"
  );
  assert.equal(
    contracts.resolveAliasedModelId(node, "ds", contracts.resolveAgentCatalog(node, "codebuddy").models),
    "deepseek-v4.1-flash"
  );

  assert.deepEqual(contracts.resolveEffortState(node, "agy", ""), {
    supportsEffort: true,
    efforts: ["low", "medium", "high"],
    defaultEffort: "high"
  });
  assert.deepEqual(contracts.resolveEffortState(node, "agy", "gemini-pro-orchestrator"), {
    supportsEffort: false,
    efforts: [],
    defaultEffort: ""
  });
  assert.deepEqual(contracts.resolveEffortState(node, "codebuddy", "deepseek-v4.1-flash"), {
    supportsEffort: true,
    efforts: ["low", "high", "max"],
    defaultEffort: "high"
  });
  assert.deepEqual(contracts.resolveEffortState(node, "codebuddy", "unlisted-model"), {
    supportsEffort: false,
    efforts: [],
    defaultEffort: ""
  });
  assert.deepEqual(contracts.resolveEffortState(node, "bare", ""), {
    supportsEffort: false,
    efforts: [],
    defaultEffort: ""
  });
});
