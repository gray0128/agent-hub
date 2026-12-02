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
