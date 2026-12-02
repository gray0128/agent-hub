import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { shortCircuit: true, url: "mock:cloudflare-workers" };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !specifier.endsWith(".ts") &&
      !specifier.endsWith(".js") &&
      !specifier.endsWith(".md") &&
      !specifier.endsWith(".sh") &&
      context.parentURL?.startsWith("file://")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const candidate = path.resolve(parentDir, `${specifier}.ts`);
      if (fs.existsSync(candidate)) {
        return nextResolve(`${specifier}.ts`, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:cloudflare-workers") {
      return {
        shortCircuit: true,
        format: "module",
        source: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }"
      };
    }
    if (url.startsWith("file://") && (url.endsWith(".md") || url.endsWith(".sh"))) {
      const content = fs.readFileSync(fileURLToPath(url), "utf8");
      return {
        format: "module",
        shortCircuit: true,
        source: `export default ${JSON.stringify(content)};`
      };
    }
    return nextLoad(url, context);
  }
});

const { default: worker } = await import("../src/index.ts");
const { setNodeOffline, upsertNodeHello } = await import("../src/domains/nodes/repo.ts");

const hereDir = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(hereDir, "../migrations");

class SqliteD1PreparedStatement {
  constructor(sqlite, sql, params = []) {
    this.sqlite = sqlite;
    this.sql = sql;
    this.params = params;
  }

  bind(...values) {
    return new SqliteD1PreparedStatement(this.sqlite, this.sql, values);
  }

  _stmt() {
    return this.sqlite.prepare(this.sql);
  }

  async first(colName) {
    const row = this._stmt().get(...this.params);
    if (!row) return null;
    const plain = { ...row };
    return colName ? plain[colName] : plain;
  }

  async all() {
    const rows = this._stmt().all(...this.params).map((r) => ({ ...r }));
    return { results: rows, success: true, meta: { changes: 0 } };
  }

  async run() {
    const info = this._stmt().run(...this.params);
    return { results: [], success: true, meta: { changes: Number(info.changes ?? 0) } };
  }
}

class SqliteD1Database {
  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    for (const file of files) {
      this.sqlite.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
    }
    this.sqlite.exec("PRAGMA foreign_keys = ON;");
  }

  prepare(sql) {
    return new SqliteD1PreparedStatement(this.sqlite, sql);
  }

  async batch(statements) {
    this.sqlite.exec("BEGIN;");
    try {
      const out = [];
      for (const stmt of statements) {
        const isSelect = /^\s*(SELECT|WITH|PRAGMA)\b/i.test(stmt.sql);
        out.push(isSelect ? await stmt.all() : await stmt.run());
      }
      this.sqlite.exec("COMMIT;");
      return out;
    } catch (err) {
      try {
        this.sqlite.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      throw err;
    }
  }
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function createAllowlistHarness() {
  const db = new SqliteD1Database();
  const env = {
    DB: db,
    NODE_HUB: {
      idFromName: () => "node-hub-singleton",
      get: () => ({
        fetch: async () => Response.json({ ok: true, delivered: 1 })
      })
    },
    NOTIFY_QUEUE: {
      send: async () => {}
    },
    HUB_PUBLIC_URL: "https://ahub.bobocai.win",
    DEFAULT_MAX_DEPTH: "1",
    LEASE_TTL_SECONDS: "90"
  };

  const pending = [];
  const execCtx = {
    waitUntil(promise) {
      pending.push(Promise.resolve(promise));
    }
  };

  const now = "2026-12-01T12:00:00.000Z";
  const adminTok = "ahub_adm_allowlist_secret_00001";
  const nodeTok = "ahub_nod_allowlist_secret_00001";

  await upsertNodeHello(db, "macmini", {
    version: "0.4.0",
    os: "darwin",
    arch: "arm64",
    max_concurrency: 4,
    capabilities: {
      agents: {
        opencode: {
          enabled: true,
          available: true,
          protocol: "acp",
          default_model: "anthropic/claude-sonnet-4",
          catalog_status: "ready"
        },
        codex: {
          enabled: true,
          available: true,
          protocol: "cli",
          catalog_status: "ready"
        },
        "disabled-acp": {
          enabled: false,
          available: true,
          protocol: "acp",
          catalog_status: "fallback"
        },
        "missing-bin": {
          enabled: true,
          available: false,
          protocol: "cli",
          catalog_status: "fallback"
        }
      }
    },
    workspaces: [{ key: "demo", path: "/workspace/demo" }]
  });

  await upsertNodeHello(db, "mbp", {
    version: "0.4.0",
    os: "darwin",
    arch: "arm64",
    max_concurrency: 2,
    capabilities: {
      agents: {
        codex: { enabled: true, available: true, protocol: "cli" }
      }
    },
    workspaces: [{ key: "demo", path: "/workspace/demo" }]
  });

  // Node with empty capabilities_json (never reported agents)
  db.sqlite
    .prepare(
      `INSERT INTO nodes (
         id, display_name, os, arch, version, capabilities_json, workspaces_json,
         status, max_concurrency, active_runs_count, last_seen_at, created_at, updated_at
       ) VALUES ('stub-node', 'Stub Node', 'linux', 'amd64', '0.4.0', '{}', '[{"key":"demo","path":"/workspace/demo"}]', 'online', 2, 0, ?1, ?1, ?1)`
    )
    .run(now);

  db.sqlite
    .prepare(
      `INSERT INTO api_keys (
         id, name, scope, bound_node_id, key_prefix, key_sha256, allowed_nodes_json,
         allowed_board_prefixes_json, allow_unsandboxed, max_depth_limit, created_at
       ) VALUES
         ('key_adm_alw', 'admin-allowlist', 'admin', NULL, 'ahub_adm_alwl', ?1, '[]', '["*"]', 1, 3, ?3),
         ('key_nod_alw', 'node-macmini', 'node', 'macmini', 'ahub_nod_alwl', ?2, '[]', '[]', 0, 1, ?3)`
    )
    .run(await sha256Hex(adminTok), await sha256Hex(nodeTok), now);

  async function callApi(method, urlPath, token, body) {
    const req = new Request(`https://ahub.bobocai.win${urlPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    const res = await worker.fetch(req, env, execCtx);
    await Promise.all(pending.splice(0));
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json, text };
  }

  return { db, env, adminTok, nodeTok, callApi };
}

test("Online node with custom ACP agent admits opencode, preserves protocol, and fails closed on undeclared/disabled/unavailable/prototype agents", async () => {
  const h = await createAllowlistHarness();

  // 1. GET /api/v1/nodes preserves protocol: "acp" and protocol: "cli"
  const nodesRes = await h.callApi("GET", "/api/v1/nodes", h.adminTok);
  assert.equal(nodesRes.status, 200);
  const mac = nodesRes.json.nodes.find((n) => n.id === "macmini");
  assert.equal(mac.capabilities.agents.opencode.protocol, "acp");
  assert.equal(mac.capabilities.agents.codex.protocol, "cli");

  // 2. createRun for custom ACP agent succeeds
  const createOk = await h.callApi("POST", "/api/v1/runs", h.adminTok, {
    node_id: "macmini",
    workdir: "demo",
    agent: "opencode",
    prompt: "Run ACP pilot"
  });
  assert.equal(createOk.status, 202, createOk.text);
  assert.equal(createOk.json.run.agent, "opencode");
  const acpThreadId = createOk.json.run.thread_id;
  const acpRunId = createOk.json.run.id;

  // 3. createPlan for custom ACP agent succeeds
  const planOk = await h.callApi("POST", "/api/v1/plans", h.adminTok, {
    nodes: [
      { key: "acp_step", node_id: "macmini", workdir: "demo", agent: "opencode", prompt: "Step 1" },
      { key: "cli_step", node_id: "mbp", workdir: "demo", agent: "codex", prompt: "Step 2", depends_on: ["acp_step"] }
    ]
  });
  assert.equal(planOk.status, 201, planOk.text);
  assert.equal(planOk.json.runs[0].agent, "opencode");

  // 4. Undeclared agent, prototype property name ('constructor'), disabled agent, and unavailable online agent all fail closed (400)
  for (const [badAgent, expectedMsg] of [
    ["foo-agent", /not declared on node 'macmini'.*Allowed agents on 'macmini': codex, opencode/],
    ["constructor", /not declared on node 'macmini'/],
    ["disabled-acp", /disabled on node 'macmini'.*Allowed agents on 'macmini': codex, opencode/],
    ["missing-bin", /unavailable on online node 'macmini'.*Allowed agents on 'macmini': codex, opencode/]
  ]) {
    const res = await h.callApi("POST", "/api/v1/runs", h.adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: badAgent,
      prompt: "Should fail closed"
    });
    assert.equal(res.status, 400, `Expected 400 for ${badAgent}, got ${res.status}: ${res.text}`);
    assert.equal(res.json.error.code, "BAD_REQUEST");
    assert.match(res.json.error.message, expectedMsg);
    assert.deepEqual(res.json.error.details.allowed_agents, ["codex", "opencode"]);
    assert.deepEqual(res.json.error.next, ["ahub nodes --json"]);
  }

  // 5. createPlan rejects atomically when any node spec targets an undeclared agent
  const runsBeforePlan = h.db.sqlite.prepare("SELECT COUNT(*) AS n FROM runs").get().n;
  const planFail = await h.callApi("POST", "/api/v1/plans", h.adminTok, {
    nodes: [
      { key: "ok", node_id: "macmini", workdir: "demo", agent: "opencode", prompt: "Ok" },
      { key: "bad", node_id: "mbp", workdir: "demo", agent: "opencode", prompt: "Not on mbp" }
    ]
  });
  assert.equal(planFail.status, 400);
  assert.equal(planFail.json.error.code, "BAD_REQUEST");
  assert.match(planFail.json.error.message, /not declared on node 'mbp'/);
  assert.equal(h.db.sqlite.prepare("SELECT COUNT(*) AS n FROM runs").get().n, runsBeforePlan);

  // 6. forkThread enforces target node's allowlist
  const forkFail = await h.callApi("POST", `/api/v1/threads/${acpThreadId}/fork`, h.adminTok, {
    node_id: "mbp",
    workdir: "demo"
  });
  assert.equal(forkFail.status, 400);
  assert.equal(forkFail.json.error.code, "BAD_REQUEST");
  assert.match(forkFail.json.error.message, /Agent 'opencode' is not declared on node 'mbp'/);

  const forkOk = await h.callApi("POST", `/api/v1/threads/${acpThreadId}/fork`, h.adminTok, {
    node_id: "mbp",
    workdir: "demo",
    agent: "codex"
  });
  assert.equal(forkOk.status, 202, forkOk.text);
  assert.equal(forkOk.json.thread.agent, "codex");

  // 7. PATCH /api/v1/runs/:id reassigning node_id enforces target node allowlist
  const patchFail = await h.callApi("PATCH", `/api/v1/runs/${acpRunId}`, h.adminTok, {
    node_id: "mbp"
  });
  assert.equal(patchFail.status, 400);
  assert.equal(patchFail.json.error.code, "BAD_REQUEST");
  assert.match(patchFail.json.error.message, /Agent 'opencode' is not declared on node 'mbp'/);
});

test("Offline node falls back to persisted capabilities_json while still failing closed on undeclared, disabled, or empty capabilities", async () => {
  const h = await createAllowlistHarness();

  // Take macmini offline (persisted capabilities_json stays in D1)
  const offlineNode = await setNodeOffline(h.db, "macmini");
  assert.equal(offlineNode.status, "offline");

  // 1. Offline node accepts previously reported enabled custom ACP agent
  const offlineOk = await h.callApi("POST", "/api/v1/runs", h.adminTok, {
    node_id: "macmini",
    workdir: "demo",
    agent: "opencode",
    prompt: "Queue while macmini is offline"
  });
  assert.equal(offlineOk.status, 202, offlineOk.text);
  assert.equal(offlineOk.json.run.agent, "opencode");

  // 2. Offline node rejects undeclared agent and disabled agent Fail-Closed
  const offlineUndeclared = await h.callApi("POST", "/api/v1/runs", h.adminTok, {
    node_id: "macmini",
    workdir: "demo",
    agent: "foo-agent",
    prompt: "Reject undeclared offline"
  });
  assert.equal(offlineUndeclared.status, 400);
  assert.equal(offlineUndeclared.json.error.code, "BAD_REQUEST");

  const offlineDisabled = await h.callApi("POST", "/api/v1/runs", h.adminTok, {
    node_id: "macmini",
    workdir: "demo",
    agent: "disabled-acp",
    prompt: "Reject disabled offline"
  });
  assert.equal(offlineDisabled.status, 400);
  assert.equal(offlineDisabled.json.error.code, "BAD_REQUEST");

  // 3. Node with empty/missing capabilities.agents fails closed even for built-in agent 'agy'
  const emptyCaps = await h.callApi("POST", "/api/v1/runs", h.adminTok, {
    node_id: "stub-node",
    workdir: "demo",
    agent: "agy",
    prompt: "Never fall back to hardcoded built-in enum"
  });
  assert.equal(emptyCaps.status, 400);
  assert.equal(emptyCaps.json.error.code, "BAD_REQUEST");
  assert.match(emptyCaps.json.error.message, /no enabled agents reported in capabilities\.agents/);

  // 4. Retrying a failed run after disabling its agent on target node fails closed
  h.db.sqlite.prepare("UPDATE runs SET status = 'failed' WHERE id = ?1").run(offlineOk.json.run.id);
  await upsertNodeHello(h.db, "macmini", {
    version: "0.4.0",
    os: "darwin",
    arch: "arm64",
    max_concurrency: 4,
    capabilities: {
      agents: {
        opencode: { enabled: false, available: true, protocol: "acp" },
        codex: { enabled: true, available: true, protocol: "cli" }
      }
    },
    workspaces: [{ key: "demo", path: "/workspace/demo" }]
  });
  const retryFail = await h.callApi("POST", `/api/v1/runs/${offlineOk.json.run.id}/retry`, h.adminTok, {});
  assert.equal(retryFail.status, 400);
  assert.equal(retryFail.json.error.code, "BAD_REQUEST");
  assert.match(retryFail.json.error.message, /Agent 'opencode' is disabled on node 'macmini'/);
});

test("Native events accept any AGENT_NAME_RE identifier without requiring capabilities.agents membership, and reject malformed agent names", async () => {
  const h = await createAllowlistHarness();

  // Custom native hook agent not present in macmini capabilities.agents
  const postRes = await h.callApi("POST", "/api/v1/nodes/macmini/native-events", h.nodeTok, {
    event_id: "custom_hook_evt_0001",
    agent: "custom-hook_1",
    event_kind: "turn_summary",
    native_session_id: "sess_custom_1",
    workdir: "/workspace/demo",
    title: "Custom hook finished",
    summary: "Reported from standalone hook",
    source: "custom-hook"
  });
  assert.equal(postRes.status, 200, postRes.text);
  assert.equal(postRes.json.event.agent, "custom-hook_1");

  const listRes = await h.callApi("GET", "/api/v1/native-events?agent=custom-hook_1", h.adminTok);
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.events.length, 1);
  assert.equal(listRes.json.events[0].agent, "custom-hook_1");

  // Malformed agent names still return 400
  const badPost = await h.callApi("POST", "/api/v1/nodes/macmini/native-events", h.nodeTok, {
    event_id: "custom_hook_evt_bad",
    agent: "BadAgent",
    event_kind: "turn_summary",
    summary: "Invalid uppercase"
  });
  assert.equal(badPost.status, 400);
  assert.equal(badPost.json.error.code, "BAD_REQUEST");

  const badQuery = await h.callApi("GET", "/api/v1/native-events?agent=-bad", h.adminTok);
  assert.equal(badQuery.status, 400);
  assert.equal(badQuery.json.error.code, "BAD_REQUEST");
});
