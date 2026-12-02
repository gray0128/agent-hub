import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

// D1-B Runtime 7/7 JSON Schema Gate (RFC-0003 §4.1):
// Exercises real Worker HTTP handlers, queue consumers, Discord Bot cards, native events,
// coordination board, plans, run lifecycle, and NodeHub WebSocket frames against an in-memory
// node:sqlite D1 running the real migrations chain, validating real runtime outputs against all
// 7 JSON Schemas in docs/schemas/*.schema.json.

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
        source: `export default ${JSON.stringify(content)};`,
        shortCircuit: true
      };
    }
    return nextLoad(url, context);
  }
});

const hereDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(hereDir, "../../..");
const schemasDir = path.join(repoRoot, "docs", "schemas");
const migrationsDir = path.resolve(hereDir, "../migrations");

const worker = (await import("../src/index.ts")).default;
const { computeAttentionState } = await import("../src/domains/native-activity/repo.ts");
const { upsertNodeHello } = await import("../src/domains/nodes/repo.ts");
const { NodeHub, buildStreamSnapshotPayload } = await import("../src/node-hub.ts");
const { encodeCustomId } = await import("../src/domains/discord/protocol.ts");
const { sha256Hex } = await import("../src/ulid.ts");
const contracts = await import("@ahub/contracts");

const require = createRequire(import.meta.url);
const Ajv2020 = require(path.join(repoRoot, "node_modules/ajv/dist/2020.js"));
const addFormats = require(path.join(repoRoot, "node_modules/ajv-formats/dist/index.js"));
const ajv = new Ajv2020({ strict: true, strictRequired: false, allErrors: true });
addFormats(ajv);

const ALL_SCHEMA_FILES = [
  "board.schema.json",
  "discord.schema.json",
  "native-event.schema.json",
  "plan-create.schema.json",
  "run-create.schema.json",
  "run-record.schema.json",
  "ws-frames.schema.json"
];

const schemasByFile = new Map();
for (const file of ALL_SCHEMA_FILES) {
  const schema = JSON.parse(fs.readFileSync(path.join(schemasDir, file), "utf8"));
  ajv.addSchema(schema);
  schemasByFile.set(file, schema);
}

const validatedSchemas = new Set();

function assertSchemaValid(file, refFragment, payload, label) {
  const schema = schemasByFile.get(file);
  assert.ok(schema, `Unknown schema file: ${file}`);
  const ref = refFragment ? `${schema.$id}${refFragment}` : schema.$id;
  const validate = ajv.getSchema(ref);
  assert.ok(validate, `Could not resolve schema validator for ${ref}`);
  const ok = validate(payload);
  assert.equal(
    ok,
    true,
    `${label} failed ${file}${refFragment ?? ""}: ${ajv.errorsText(validate.errors)}\nPayload: ${JSON.stringify(payload, null, 2)}`
  );
  validatedSchemas.add(file);
}

function assertSchemaInvalid(file, refFragment, payload, label) {
  const schema = schemasByFile.get(file);
  assert.ok(schema, `Unknown schema file: ${file}`);
  const ref = refFragment ? `${schema.$id}${refFragment}` : schema.$id;
  const validate = ajv.getSchema(ref);
  assert.ok(validate, `Could not resolve schema validator for ${ref}`);
  const ok = validate(payload);
  assert.equal(ok, false, `${label} unexpectedly passed ${file}${refFragment ?? ""}`);
}

function createSqliteD1() {
  const sqlite = new DatabaseSync(":memory:");
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of migrationFiles) {
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }

  function createStatement(sql, boundArgs = []) {
    return {
      bind(...params) {
        return createStatement(sql, params.map((p) => (p === undefined ? null : p)));
      },
      async first() {
        const row = sqlite.prepare(sql).get(...boundArgs);
        return row === undefined ? null : { ...row };
      },
      async all() {
        const rows = sqlite.prepare(sql).all(...boundArgs);
        return { success: true, results: rows.map((r) => ({ ...r })) };
      },
      async run() {
        const info = sqlite.prepare(sql).run(...boundArgs);
        return {
          success: true,
          meta: {
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0)
          }
        };
      }
    };
  }

  return {
    sqlite,
    prepare(sql) {
      return createStatement(sql);
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const out = [];
        for (const s of statements) {
          out.push(await s.run());
        }
        sqlite.exec("COMMIT");
        return out;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    }
  };
}

function makeMockWs(initialAttachment) {
  let attachment = initialAttachment;
  const sent = [];
  return {
    sent,
    readyState: 1,
    serializeAttachment(next) {
      attachment = next;
    },
    deserializeAttachment() {
      return attachment;
    },
    send(raw) {
      sent.push(JSON.parse(raw));
    },
    close() {}
  };
}

async function startMockDiscord(t) {
  const state = {
    requests: [],
    apps: new Map(),
    nextMessageId: 1
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text ? JSON.parse(text) : null;
      const auth = req.headers.authorization ?? "";
      state.requests.push({ method: req.method, path: req.url, auth, body });
      const reply = (status, json) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(json));
      };
      if (req.method === "GET" && req.url === "/applications/@me") {
        const app = state.apps.get(auth.replace(/^Bot /, ""));
        return app ? reply(200, app) : reply(401, { message: "401: Unauthorized", code: 0 });
      }
      if (req.method === "PUT" && /^\/applications\/\d+\/commands$/.test(req.url)) {
        return reply(200, body.map((c, i) => ({ ...c, id: `50000000000000000${i}` })));
      }
      if (req.method === "POST" && /^\/channels\/\d+\/messages$/.test(req.url)) {
        return reply(200, { id: `60000000000000000${state.nextMessageId++}` });
      }
      reply(404, { message: "Unknown route" });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  state.base = `http://127.0.0.1:${server.address().port}`;
  return state;
}

async function createRuntimeHarness({ discordBase = "https://discord.com/api/v10" } = {}) {
  const db = createSqliteD1();
  const queued = [];
  const pending = [];
  const socketsByTag = new Map();
  const allSockets = new Set();

  const doCtx = {
    getWebSockets(tag) {
      if (!tag) return [...allSockets];
      return [...(socketsByTag.get(tag) ?? [])];
    },
    acceptWebSocket(ws, tags = []) {
      allSockets.add(ws);
      for (const tag of tags) {
        if (!socketsByTag.has(tag)) socketsByTag.set(tag, new Set());
        socketsByTag.get(tag).add(ws);
      }
    }
  };

  let nodeHub;
  const env = {
    DB: db,
    HUB_PUBLIC_URL: "https://ahub.bobocai.win",
    DEFAULT_MAX_DEPTH: "1",
    LEASE_TTL_SECONDS: "90",
    WEBHOOK_ENCRYPTION_KEY: "schema-runtime-test-encryption-key",
    DISCORD_API_BASE: discordBase,
    NATIVE_NOTIFY_QUIET_SEC: "0",
    NATIVE_NOTIFY_COOLDOWN_SEC: "0",
    ALLOW_LOOPBACK_PUSH_FOR_TEST: "1",
    NOTIFY_QUEUE: {
      async send(msg, options) {
        queued.push({ msg, options });
      }
    },
    NODE_HUB: {
      idFromName: (n) => n,
      get: () => ({
        fetch: (input, init) =>
          nodeHub.fetch(input instanceof Request ? input : new Request(input, init))
      })
    }
  };
  nodeHub = new NodeHub(doCtx, env);

  const execCtx = { waitUntil: (p) => pending.push(Promise.resolve(p)) };
  async function flush() {
    while (pending.length > 0) {
      await Promise.allSettled(pending.splice(0, pending.length));
    }
  }

  async function seedKey({
    id,
    name,
    token,
    scope,
    boundNodeId = null,
    allowedNodes = ["*"],
    allowedBoardPrefixes = ["*"]
  }) {
    const hash = await sha256Hex(token);
    const now = "2026-12-01T00:00:00.000Z";
    await db
      .prepare(
        `INSERT INTO api_keys (
           id, name, scope, bound_node_id, key_prefix, key_sha256,
           allowed_nodes_json, allowed_board_prefixes_json,
           allow_unsandboxed, max_depth_limit, notify_webhook_ciphertext, notify_webhook_host, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, 2, '', '', ?9)`
      )
      .bind(
        id,
        name,
        scope,
        boundNodeId,
        token.slice(0, 12),
        hash,
        JSON.stringify(allowedNodes),
        JSON.stringify(allowedBoardPrefixes),
        now
      )
      .run();
  }

  const adminToken = "ahub_adm_schemaruntime000001";
  const nodeToken = "ahub_nod_schemaruntime000001";
  const clientToken = "ahub_cli_schemaruntime000001";
  const adminKeyId = "key_01SCHEMARUNTIMEADM00001";
  const nodeKeyId = "key_01SCHEMARUNTIMENOD00001";
  const clientKeyId = "key_01SCHEMARUNTIMECLI00001";

  await upsertNodeHello(db, "macmini", {
    version: "0.3.1",
    os: "darwin",
    arch: "arm64",
    max_concurrency: 4,
    capabilities: {
      agents: {
        codex: { enabled: true, available: true, protocol: "cli" },
        agy: { enabled: true, available: true, protocol: "cli" },
        opencode: { enabled: true, available: true, protocol: "acp" }
      }
    },
    workspaces: [{ key: "demo", path: "/workspace/demo" }]
  });

  await seedKey({ id: adminKeyId, name: "admin-main", token: adminToken, scope: "admin" });
  await seedKey({
    id: nodeKeyId,
    name: "node-macmini",
    token: nodeToken,
    scope: "node",
    boundNodeId: "macmini",
    allowedNodes: ["macmini"]
  });
  await seedKey({
    id: clientKeyId,
    name: "client-scoped",
    token: clientToken,
    scope: "client",
    allowedNodes: ["macmini"],
    allowedBoardPrefixes: ["demo"]
  });

  // Register a real node socket + global admin stream socket in NodeHub
  const nodeWs = makeMockWs({
    role: "node",
    nodeId: "macmini",
    keyId: nodeKeyId,
    connNonce: ""
  });
  doCtx.acceptWebSocket(nodeWs, ["node", "node:macmini", `key:${nodeKeyId}`]);

  const adminStreamWs = makeMockWs({
    role: "stream",
    runId: null,
    topicId: null,
    scope: "admin",
    keyId: adminKeyId,
    boundNodeId: null,
    allowedNodes: ["*"],
    allowedBoardPrefixes: ["*"]
  });
  doCtx.acceptWebSocket(adminStreamWs, ["stream", `key:${adminKeyId}`]);

  async function callApi(method, reqPath, token, body) {
    const resp = await worker.fetch(
      new Request(`https://ahub.bobocai.win${reqPath}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {})
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      }),
      env,
      execCtx
    );
    await flush();
    const json = await resp.json();
    return { status: resp.status, json };
  }

  async function drainQueue() {
    while (queued.length > 0) {
      const items = queued.splice(0, queued.length);
      const batch = {
        messages: items.map((item, idx) => ({
          id: `qmsg_${idx}`,
          body: item.msg,
          attempts: 1,
          ack() {},
          retry() {}
        }))
      };
      await worker.queue(batch, env, execCtx);
      await flush();
    }
  }

  return {
    db,
    env,
    nodeHub,
    nodeWs,
    adminStreamWs,
    adminToken,
    nodeToken,
    clientToken,
    adminKeyId,
    nodeKeyId,
    clientKeyId,
    queued,
    callApi,
    drainQueue,
    flush
  };
}

test("1/7 & 7/7: ws-frames.schema.json + run-create.schema.json + run-record.schema.json + plan-create.schema.json runtime validation", async () => {
  const h = await createRuntimeHarness();

  // Real node.hello over NodeHub -> emits hub.welcome + node.status
  const helloFrame = {
    type: "node.hello",
    conn_nonce: "nonce-schema-0001",
    version: "0.3.1",
    os: "darwin",
    arch: "arm64",
    max_concurrency: 4,
    capabilities: {
      agents: {
        codex: {
          enabled: true,
          available: true,
          default_model: "gpt-5.6-sol",
          default_effort: "high",
          catalog_status: "ready",
          models: [
            {
              id: "gpt-5.6-sol",
              label: "GPT-5.6 Sol",
              efforts: ["low", "medium", "high", "ultra"],
              default_effort: "high"
            }
          ]
        },
        agy: {
          enabled: true,
          available: true,
          protocol: "cli",
          default_model: "gemini-4-hydrogen",
          default_effort: "high",
          catalog_status: "ready"
        },
        opencode: {
          enabled: true,
          available: true,
          protocol: "acp",
          default_model: "claude-sonnet-4",
          catalog_status: "ready"
        }
      },
      aliases: { sol: "gpt-5.6-sol" }
    },
    workspaces: [{ key: "demo", path: "/workspace/demo", default_branch: "main" }]
  };
  assertSchemaValid("ws-frames.schema.json", "", helloFrame, "inbound node.hello");
  await h.nodeHub.webSocketMessage(h.nodeWs, JSON.stringify(helloFrame));

  const welcomeFrame = h.nodeWs.sent.find((f) => f.type === "hub.welcome");
  assert.ok(welcomeFrame, "NodeHub must emit hub.welcome");
  assertSchemaValid("ws-frames.schema.json", "", welcomeFrame, "emitted hub.welcome");

  const nodeStatusFrame = h.adminStreamWs.sent.find((f) => f.type === "node.status");
  assert.ok(nodeStatusFrame, "NodeHub must broadcast node.status");
  assertSchemaValid("ws-frames.schema.json", "", nodeStatusFrame, "emitted node.status");
  assert.equal(nodeStatusFrame.node.capabilities.agents.opencode.protocol, "acp");

  // Dynamic custom ACP agent run validates cleanly against run-create, run-record, and ws-frames
  const createAcpRunReq = {
    node_id: "macmini",
    workdir: "demo",
    agent: "opencode",
    model: "claude-sonnet-4",
    prompt: "Run ACP pilot check"
  };
  assertSchemaValid("run-create.schema.json", "", createAcpRunReq, "POST /api/v1/runs dynamic ACP payload");
  const acpRunRes = await h.callApi("POST", "/api/v1/runs", h.adminToken, createAcpRunReq);
  assert.equal(acpRunRes.status, 202);
  assert.equal(acpRunRes.json.run.agent, "opencode");
  assertSchemaValid("run-record.schema.json", "", acpRunRes.json.run, "created dynamic ACP RunRecord");

  // Malformed WS JSON -> emits real error frame
  await h.nodeHub.webSocketMessage(h.nodeWs, "{not-valid-json");
  const errorFrame = h.nodeWs.sent.find((f) => f.type === "error");
  assert.ok(errorFrame, "NodeHub must emit error frame on invalid JSON");
  assertSchemaValid("ws-frames.schema.json", "", errorFrame, "emitted error frame");

  // Real POST /api/v1/runs (new thread with labels, result_schema, effort=ultra, notify)
  const createRunReq = {
    node_id: "macmini",
    workdir: "demo",
    agent: "codex",
    model: "gpt-5.6-sol",
    effort: "ultra",
    sandbox: true,
    timeout_sec: 600,
    prompt: "Generate release summary JSON",
    title: "Schema runtime check",
    actor_profile: "ci-runner",
    labels: { env: "test", "team.area": "contracts" },
    result_schema: {
      type: "object",
      required: ["status", "score"],
      additionalProperties: false,
      properties: {
        status: { type: "string", enum: ["ok", "warn"] },
        score: { type: "integer", minimum: 0, maximum: 100 }
      }
    },
    notify: { target: "none", events: ["done", "failed"] }
  };
  assertSchemaValid("run-create.schema.json", "", createRunReq, "POST /api/v1/runs payload");
  const createdRunRes = await h.callApi("POST", "/api/v1/runs", h.adminToken, createRunReq);
  assert.equal(createdRunRes.status, 202);
  assertSchemaValid("run-record.schema.json", "", createdRunRes.json.run, "created RunRecord (queued)");

  // Negative parity check: invalid run-create rejected by both schema and Worker
  const invalidRunReq = {
    node_id: "macmini",
    workdir: "demo",
    agent: "codex",
    prompt: "Reserved label prefix",
    labels: { "ahub.internal": "nope" }
  };
  assertSchemaInvalid("run-create.schema.json", "", invalidRunReq, "reserved ahub.* label");
  const invalidRunRes = await h.callApi("POST", "/api/v1/runs", h.adminToken, invalidRunReq);
  assert.equal(invalidRunRes.status, 400);

  // hub.wake emitted on queued run
  const wakeFrame = h.nodeWs.sent.find((f) => f.type === "hub.wake");
  assert.ok(wakeFrame, "NodeHub must emit hub.wake when run is queued");
  assertSchemaValid("ws-frames.schema.json", "", wakeFrame, "emitted hub.wake");

  // Claim run -> claimed RunRecord
  const claimRes = await h.callApi("POST", "/api/v1/nodes/macmini/claim", h.nodeToken, {
    conn_nonce: "nonce-schema-0001",
    busy_workdirs: []
  });
  assert.equal(claimRes.status, 200);
  assert.equal(claimRes.json.claimed_runs.length, 1);
  const runId = claimRes.json.claimed_runs[0].id;
  const threadId = claimRes.json.claimed_runs[0].thread_id;
  assertSchemaValid("run-record.schema.json", "", claimRes.json.claimed_runs[0], "claimed RunRecord");

  // node.ping + run.event + run.events + run.state over NodeHub
  const pingFrame = {
    type: "node.ping",
    active_run_ids: [runId],
    ts: "2026-12-01T00:01:00.000Z"
  };
  assertSchemaValid("ws-frames.schema.json", "", pingFrame, "inbound node.ping");
  await h.nodeHub.webSocketMessage(h.nodeWs, JSON.stringify(pingFrame));

  const singleEventFrame = {
    type: "run.event",
    run_id: runId,
    seq: 1,
    kind: "status",
    payload: { message: "booting" },
    ts: "2026-12-01T00:01:01.000Z"
  };
  assertSchemaValid("ws-frames.schema.json", "", singleEventFrame, "inbound run.event");
  await h.nodeHub.webSocketMessage(h.nodeWs, JSON.stringify(singleEventFrame));

  const batchEventsFrame = {
    type: "run.events",
    run_id: runId,
    events: [
      {
        seq: 2,
        kind: "tool_use",
        payload: { tool: "bash", command: "pnpm test" },
        ts: "2026-12-01T00:01:02.000Z"
      }
    ]
  };
  assertSchemaValid("ws-frames.schema.json", "", batchEventsFrame, "inbound run.events");
  await h.nodeHub.webSocketMessage(h.nodeWs, JSON.stringify(batchEventsFrame));

  const runStateFrame = {
    type: "run.state",
    run_id: runId,
    lease_owner: "macmini:nonce-schema-0001",
    status: "running",
    resolved_model: "gpt-5.6-sol",
    resolved_effort: "ultra",
    ts: "2026-12-01T00:01:03.000Z"
  };
  assertSchemaValid("ws-frames.schema.json", "", runStateFrame, "inbound run.state");
  await h.nodeHub.webSocketMessage(h.nodeWs, JSON.stringify(runStateFrame));

  // Approval checkpoint -> needs_approval RunRecord
  const approvalRes = await h.callApi("POST", `/api/v1/runs/${runId}/approval`, h.nodeToken, {
    lease_owner: "macmini:nonce-schema-0001",
    summary: "Awaiting operator confirmation",
    remote_control_url: "https://ahub.bobocai.win/approve/demo"
  });
  assert.equal(approvalRes.status, 200);
  assertSchemaValid("run-record.schema.json", "", approvalRes.json.run, "needs_approval RunRecord");

  // Complete run with structured result -> done RunRecord
  const completeRes = await h.callApi("POST", `/api/v1/runs/${runId}/complete`, h.nodeToken, {
    lease_owner: "macmini:nonce-schema-0001",
    status: "done",
    summary: "Completed with valid structured JSON",
    output_md: "## Done\nAll checks green.",
    result: { status: "ok", score: 98 },
    duration_ms: 4200
  });
  assert.equal(completeRes.status, 200);
  assertSchemaValid("run-record.schema.json", "", completeRes.json.run, "done RunRecord");

  // GET /api/v1/runs/:id?view=full and follow-up thread run-create
  const fullRunRes = await h.callApi("GET", `/api/v1/runs/${runId}?view=full`, h.adminToken);
  assert.equal(fullRunRes.status, 200);
  assertSchemaValid("run-record.schema.json", "", fullRunRes.json.run, "GET /runs/:id?view=full");

  const followUpReq = { thread_id: threadId, prompt: "Follow-up task on same thread" };
  assertSchemaValid("run-create.schema.json", "", followUpReq, "follow-up run-create payload");
  const followUpRes = await h.callApi("POST", "/api/v1/runs", h.adminToken, followUpReq);
  assert.equal(followUpRes.status, 202);
  assertSchemaValid("run-record.schema.json", "", followUpRes.json.run, "follow-up RunRecord");

  // Cancel queued/claimed follow-up -> emits hub.abort + cancelled RunRecord
  const claimFollowUp = await h.callApi("POST", "/api/v1/nodes/macmini/claim", h.nodeToken, {
    conn_nonce: "nonce-schema-0001",
    busy_workdirs: []
  });
  assert.equal(claimFollowUp.status, 200);
  const followUpId = claimFollowUp.json.claimed_runs[0].id;
  const cancelRes = await h.callApi("POST", `/api/v1/runs/${followUpId}/cancel`, h.adminToken, {});
  assert.equal(cancelRes.status, 200);
  assertSchemaValid("run-record.schema.json", "", cancelRes.json.cancelled_runs[0], "cancelled RunRecord");

  const abortFrame = h.nodeWs.sent.find((f) => f.type === "hub.abort");
  assert.ok(abortFrame, "NodeHub must emit hub.abort when active run is cancelled");
  assertSchemaValid("ws-frames.schema.json", "", abortFrame, "emitted hub.abort");

  // Retry cancelled run -> RunRecord with retry_of_run_id
  const retryRes = await h.callApi("POST", `/api/v1/runs/${followUpId}/retry`, h.adminToken, {
    actor_profile: "ci-runner"
  });
  assert.equal(retryRes.status, 201);
  assertSchemaValid("run-record.schema.json", "", retryRes.json.run, "retried RunRecord");

  // Real POST /api/v1/plans (2-node DAG + schedule + labels + external dep)
  const planReq = {
    idempotency_key: "plan-schema-runtime-0001",
    actor_profile: "ci-runner",
    nodes: [
      {
        key: "build",
        node_id: "macmini",
        workdir: "demo",
        agent: "codex",
        prompt: "Build package",
        labels: { stage: "build" }
      },
      {
        key: "verify",
        node_id: "macmini",
        workdir: "demo",
        agent: "agy",
        prompt: "Verify package",
        depends_on: ["build", runId],
        in_sec: 120,
        labels: { stage: "verify" },
        notify: { target: "none", events: ["done", "failed"] }
      }
    ]
  };
  assertSchemaValid("plan-create.schema.json", "", planReq, "POST /api/v1/plans payload");
  const planRes = await h.callApi("POST", "/api/v1/plans", h.adminToken, planReq);
  assert.equal(planRes.status, 201);
  assert.equal(planRes.json.runs.length, 2);
  for (const run of planRes.json.runs) {
    assertSchemaValid("run-record.schema.json", "", run, `plan run ${run.plan_key}`);
  }

  // Negative parity check for plan-create.schema.json: scheduled_at + in_sec mutually exclusive
  const badPlanReq = {
    nodes: [
      {
        key: "both_timers",
        node_id: "macmini",
        workdir: "demo",
        agent: "codex",
        prompt: "Invalid timers",
        scheduled_at: new Date(Date.now() + 300_000).toISOString(),
        in_sec: 300
      }
    ]
  };
  assertSchemaInvalid("plan-create.schema.json", "", badPlanReq, "plan scheduled_at + in_sec conflict");
  const badPlanRes = await h.callApi("POST", "/api/v1/plans", h.adminToken, badPlanReq);
  assert.equal(badPlanRes.status, 400);

  // Verify every single WS stream frame emitted so far matches ws-frames.schema.json
  assert.ok(h.adminStreamWs.sent.some((f) => f.type === "run.event"));
  assert.ok(h.adminStreamWs.sent.some((f) => f.type === "run.events"));
  assert.ok(h.adminStreamWs.sent.some((f) => f.type === "run.updated"));
  for (const frame of h.adminStreamWs.sent) {
    assertSchemaValid("ws-frames.schema.json", "", frame, `stream broadcast ${frame.type}`);
  }
});

test("2/7: board.schema.json + board WS frames runtime validation", async () => {
  const h = await createRuntimeHarness();

  const createTopicReq = {
    channel: "demo/contracts",
    title: "Shared contracts rollout",
    external_ref: "RFC-0003",
    status: "in_progress",
    pinned: true,
    labels: { wave: "1", owner: "contracts" }
  };
  assertSchemaValid("board.schema.json", "#/$defs/CreateBoardTopicRequest", createTopicReq, "create topic req");
  const topicRes = await h.callApi("POST", "/api/v1/board/topics", h.adminToken, createTopicReq);
  assert.equal(topicRes.status, 201);
  assertSchemaValid("board.schema.json", "#/$defs/BoardTopicResponse", topicRes.json, "POST /board/topics res");
  assertSchemaValid("board.schema.json", "", topicRes.json, "POST /board/topics root oneOf");
  const topicId = topicRes.json.topic.id;

  const patchTopicReq = { status: "in_progress", pinned: false, labels: { wave: "1", stage: "verify" } };
  assertSchemaValid("board.schema.json", "#/$defs/PatchBoardTopicRequest", patchTopicReq, "patch topic req");
  const patchRes = await h.callApi("PATCH", `/api/v1/board/topics/${topicId}`, h.adminToken, patchTopicReq);
  assert.equal(patchRes.status, 200);
  assertSchemaValid("board.schema.json", "#/$defs/BoardTopicResponse", patchRes.json, "PATCH /board/topics/:id res");

  const reorderReq = { channel: "demo/contracts", status: "in_progress", ordered_topic_ids: [topicId] };
  assertSchemaValid("board.schema.json", "#/$defs/ReorderBoardTopicsRequest", reorderReq, "reorder topics req");
  const reorderRes = await h.callApi("POST", "/api/v1/board/topics/reorder", h.adminToken, reorderReq);
  assert.equal(reorderRes.status, 200);
  assertSchemaValid("board.schema.json", "#/$defs/BoardTopicsResponse", reorderRes.json, "reorder topics res");

  const handoffReq = {
    kind: "handoff",
    text_md: "Shared @ahub/contracts wired cleanly.",
    data: { verified: true },
    actor_profile: "ci-runner",
    source_node: "macmini"
  };
  assertSchemaValid("board.schema.json", "#/$defs/CreateBoardMessageRequest", handoffReq, "handoff msg req");
  const handoffRes = await h.callApi("POST", `/api/v1/board/topics/${topicId}/messages`, h.adminToken, handoffReq);
  assert.equal(handoffRes.status, 201);
  assertSchemaValid("board.schema.json", "#/$defs/BoardMessagePostResponse", handoffRes.json, "handoff msg res");

  const questionReq = {
    kind: "question",
    text_md: "Proceed with Wave 1 verification?",
    actor_profile: "ci-runner",
    source_node: "macmini",
    question_options: ["Proceed", "Hold"],
    question_expires_sec: 3600,
    idempotency_key: "board-q-schema-runtime-01"
  };
  assertSchemaValid("board.schema.json", "#/$defs/CreateBoardMessageRequest", questionReq, "question msg req");
  const questionRes = await h.callApi("POST", `/api/v1/board/topics/${topicId}/messages`, h.adminToken, questionReq);
  assert.equal(questionRes.status, 201);
  assertSchemaValid("board.schema.json", "#/$defs/BoardMessagePostResponse", questionRes.json, "question msg res");
  const questionId = questionRes.json.message.id;

  const answerReq = {
    selected_option: "Proceed",
    answer_text: "Proceed — all 7 schemas are green.",
    actor_profile: "operator"
  };
  assertSchemaValid("board.schema.json", "#/$defs/AnswerBoardQuestionRequest", answerReq, "answer question req");
  const answerRes = await h.callApi("POST", `/api/v1/board/messages/${questionId}/answer`, h.adminToken, answerReq);
  assert.equal(answerRes.status, 200);
  assertSchemaValid("board.schema.json", "#/$defs/AnswerBoardQuestionResponse", answerRes.json, "answer question res");

  const channelsRes = await h.callApi("GET", "/api/v1/board/channels", h.adminToken);
  assert.equal(channelsRes.status, 200);
  assertSchemaValid("board.schema.json", "#/$defs/BoardChannelsResponse", channelsRes.json, "GET /board/channels");

  const topicsRes = await h.callApi("GET", "/api/v1/board/topics?channel=demo/contracts", h.adminToken);
  assert.equal(topicsRes.status, 200);
  assertSchemaValid("board.schema.json", "#/$defs/BoardTopicsResponse", topicsRes.json, "GET /board/topics");

  const messagesRes = await h.callApi("GET", `/api/v1/board/topics/${topicId}/messages`, h.adminToken);
  assert.equal(messagesRes.status, 200);
  assertSchemaValid("board.schema.json", "#/$defs/BoardMessagesResponse", messagesRes.json, "GET /board/messages");

  const eventsRes = await h.callApi("GET", "/api/v1/board/events?channel=demo/contracts", h.adminToken);
  assert.equal(eventsRes.status, 200);
  assertSchemaValid("board.schema.json", "#/$defs/BoardEventsResponse", eventsRes.json, "GET /board/events");

  // Real error envelope validation (client forbidden board prefix)
  const forbiddenRes = await h.callApi("POST", "/api/v1/board/topics", h.clientToken, {
    channel: "private/secret",
    title: "Forbidden"
  });
  assert.equal(forbiddenRes.status, 403);
  assertSchemaValid("board.schema.json", "#/$defs/ErrorEnvelope", forbiddenRes.json, "403 ErrorEnvelope");

  // Real board WS broadcasts & topic snapshot
  assert.ok(h.adminStreamWs.sent.some((f) => f.type === "board.topic_updated"));
  assert.ok(h.adminStreamWs.sent.some((f) => f.type === "board.message_created"));
  assert.ok(h.adminStreamWs.sent.some((f) => f.type === "board.question_answered"));
  for (const frame of h.adminStreamWs.sent) {
    assertSchemaValid("ws-frames.schema.json", "", frame, `board stream frame ${frame.type}`);
  }

  const topicSnapshot = await buildStreamSnapshotPayload(
    h.db,
    {
      kind: "api_key",
      keyId: h.adminKeyId,
      scope: "admin",
      boundNodeId: null,
      allowedNodes: ["*"],
      allowedBoardPrefixes: ["*"],
      allowUnsandboxed: true,
      maxDepthLimit: 2
    },
    null,
    topicId
  );
  assertSchemaValid("ws-frames.schema.json", "", topicSnapshot, "topic /ws/stream snapshot");
});

test("3/7: native-event.schema.json + native_event.upserted & snapshot WS frames runtime validation", async () => {
  const h = await createRuntimeHarness();

  // Register node first via node.hello
  await h.nodeHub.webSocketMessage(
    h.nodeWs,
    JSON.stringify({
      type: "node.hello",
      conn_nonce: "nonce-native-0001",
      version: "0.3.1",
      os: "darwin",
      arch: "arm64",
      max_concurrency: 4,
      capabilities: { agents: { codex: { enabled: true, available: true } } },
      workspaces: [{ key: "demo", path: "/workspace/demo" }]
    })
  );

  // Emit interaction_needed, progress (superseding same session), and grok turn_summary
  const emit1 = await h.callApi("POST", "/api/v1/nodes/macmini/native-events", h.nodeToken, {
    event_id: "evt-native-schema-0001",
    agent: "codex",
    event_kind: "interaction_needed",
    native_session_id: "sess-schema-01",
    workdir: "/workspace/demo",
    title: "Need user confirmation",
    summary: "Approve database inspection?",
    source: "codex-hook"
  });
  assert.equal(emit1.status, 200);
  assertSchemaValid("native-event.schema.json", "", emit1.json.event, "POST /nodes/:id/native-events (open)");
  const firstEventId = emit1.json.event.id;

  // Verify GET /api/v1/native-events/:id returns a real NativeEventView matching native-event.schema.json
  const get1 = await h.callApi("GET", `/api/v1/native-events/${firstEventId}`, h.adminToken);
  assert.equal(get1.status, 200);
  assertSchemaValid("native-event.schema.json", "", get1.json.event, "GET /native-events/:id (open)");

  // Emit second interaction_needed on separate session and ack it
  const emit2 = await h.callApi("POST", "/api/v1/nodes/macmini/native-events", h.nodeToken, {
    event_id: "evt-native-schema-0002",
    agent: "grok",
    event_kind: "interaction_needed",
    native_session_id: "sess-schema-02",
    workdir: "/workspace/demo",
    title: "Grok prompt ready",
    summary: "Waiting for input",
    source: "grok-hook"
  });
  assert.equal(emit2.status, 200);
  assertSchemaValid("native-event.schema.json", "", emit2.json.event, "POST /nodes/:id/native-events (grok)");

  const ackRes = await h.callApi("POST", `/api/v1/native-events/${emit2.json.event.id}/ack`, h.adminToken, {});
  assert.equal(ackRes.status, 200);
  assertSchemaValid("native-event.schema.json", "", ackRes.json.event, "POST /native-events/:id/ack (acked)");

  // Emit progress on sess-schema-01 to supersede firstEventId
  const emit3 = await h.callApi("POST", "/api/v1/nodes/macmini/native-events", h.nodeToken, {
    event_id: "evt-native-schema-0003",
    agent: "codex",
    event_kind: "progress",
    native_session_id: "sess-schema-01",
    workdir: "/workspace/demo",
    title: "Step 2 running",
    summary: "Proceeding after user input",
    source: "codex-hook"
  });
  assert.equal(emit3.status, 200);

  // List all native events and validate every single returned NativeEventView
  const listRes = await h.callApi("GET", "/api/v1/native-events?limit=20", h.adminToken);
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.events.length, 3);
  for (const ev of listRes.json.events) {
    assertSchemaValid("native-event.schema.json", "", ev, `GET /native-events item ${ev.event_kind}/${ev.attention_state}`);
  }
  const superseded = listRes.json.events.find((e) => e.id === firstEventId);
  assert.equal(superseded?.attention_state, "superseded");

  // Validate real native_event.upserted WS frames and full admin snapshot
  const nativeFrames = h.adminStreamWs.sent.filter((f) => f.type === "native_event.upserted");
  assert.ok(nativeFrames.length >= 3, "Expected native_event.upserted stream broadcasts");
  for (const frame of nativeFrames) {
    assertSchemaValid("ws-frames.schema.json", "", frame, "emitted native_event.upserted");
    assertSchemaValid("native-event.schema.json", "", frame.event, "native_event.upserted.event");
  }

  const globalSnapshot = await buildStreamSnapshotPayload(
    h.db,
    {
      kind: "api_key",
      keyId: h.adminKeyId,
      scope: "admin",
      boundNodeId: null,
      allowedNodes: ["*"],
      allowedBoardPrefixes: ["*"],
      allowUnsandboxed: true,
      maxDepthLimit: 2
    },
    null,
    null
  );
  assertSchemaValid("ws-frames.schema.json", "", globalSnapshot, "global admin /ws/stream snapshot");
  for (const ev of globalSnapshot.native_events ?? []) {
    assertSchemaValid("native-event.schema.json", "", ev, "snapshot.native_events item");
  }
});

test("4/7: discord.schema.json + Bot card custom_id + delivery.updated WS frame runtime validation", async (t) => {
  const mockDiscord = await startMockDiscord(t);
  const appId = "100000000000000123";
  const botToken = "test-discord-bot-token-schema-runtime-01";
  const publicKeyHex = "a".repeat(64);
  const userId = "200000000000000123";
  const channelId = "300000000000000123";

  mockDiscord.apps.set(botToken, {
    id: appId,
    name: "ahub-schema-bot",
    verify_key: publicKeyHex
  });

  const h = await createRuntimeHarness({ discordBase: mockDiscord.base });

  // Register node first
  await h.nodeHub.webSocketMessage(
    h.nodeWs,
    JSON.stringify({
      type: "node.hello",
      conn_nonce: "nonce-discord-0001",
      version: "0.3.1",
      os: "darwin",
      arch: "arm64",
      max_concurrency: 4,
      capabilities: { agents: { codex: { enabled: true, available: true } } },
      workspaces: [{ key: "demo", path: "/workspace/demo" }]
    })
  );

  // 1) POST /api/v1/discord/apps -> DiscordAppCreateRequest & DiscordAppRecord
  const createAppReq = {
    application_id: appId,
    public_key: publicKeyHex,
    bot_token: botToken,
    key_id: h.adminKeyId,
    allowed_user_ids: [userId],
    command_name: "ahub"
  };
  assertSchemaValid("discord.schema.json", "#/$defs/DiscordAppCreateRequest", createAppReq, "DiscordAppCreateRequest");
  const createAppRes = await h.callApi("POST", "/api/v1/discord/apps", h.adminToken, createAppReq);
  assert.equal(createAppRes.status, 201);
  assertSchemaValid("discord.schema.json", "#/$defs/DiscordAppRecord", createAppRes.json.app, "POST /discord/apps record");

  // 2) GET /api/v1/discord/apps -> every item matches DiscordAppRecord
  const listAppsRes = await h.callApi("GET", "/api/v1/discord/apps", h.adminToken);
  assert.equal(listAppsRes.status, 200);
  assert.equal(listAppsRes.json.apps.length, 1);
  assertSchemaValid("discord.schema.json", "#/$defs/DiscordAppRecord", listAppsRes.json.apps[0], "GET /discord/apps record");

  // 3) PATCH /api/v1/discord/apps/:id -> DiscordAppPatchRequest & DiscordAppRecord
  const patchAppReq = {
    name: "ahub-schema-bot-renamed",
    allowed_user_ids: [userId, "200000000000000124"],
    enabled: true
  };
  assertSchemaValid("discord.schema.json", "#/$defs/DiscordAppPatchRequest", patchAppReq, "DiscordAppPatchRequest");
  const patchAppRes = await h.callApi("PATCH", `/api/v1/discord/apps/${appId}`, h.adminToken, patchAppReq);
  assert.equal(patchAppRes.status, 200);
  assertSchemaValid("discord.schema.json", "#/$defs/DiscordAppRecord", patchAppRes.json.app, "PATCH /discord/apps record");

  // 4) POST /api/v1/notify-channels (Discord Webhook + Discord Bot) -> DiscordChannelCreateRequest
  const webhookChannelReq = {
    kind: "discord",
    discord_transport: "webhook",
    name: "Discord Webhook Alerts",
    webhook_url: "https://discord.com/api/webhooks/100000000000000001/placeholder-token-01",
    username: "ahub-bot",
    enabled: true
  };
  assertSchemaValid(
    "discord.schema.json",
    "#/$defs/DiscordChannelCreateRequest",
    webhookChannelReq,
    "DiscordChannelCreateRequest (webhook)"
  );
  const webhookChannelRes = await h.callApi("POST", "/api/v1/notify-channels", h.adminToken, webhookChannelReq);
  assert.equal(webhookChannelRes.status, 201);

  const botChannelReq = {
    kind: "discord",
    discord_transport: "bot",
    name: "Discord Bot Console",
    discord_app_id: appId,
    channel_id: channelId,
    enabled: true
  };
  assertSchemaValid(
    "discord.schema.json",
    "#/$defs/DiscordChannelCreateRequest",
    botChannelReq,
    "DiscordChannelCreateRequest (bot)"
  );
  const botChannelRes = await h.callApi("POST", "/api/v1/notify-channels", h.adminToken, botChannelReq);
  assert.equal(botChannelRes.status, 201);
  const botChannelId = botChannelRes.json.channel.id;

  // Create a notification route to the Bot channel for all interactive events
  const routeRes = await h.callApi("POST", "/api/v1/notify-routes", h.adminToken, {
    name: "All Interactive to Bot",
    node_id: "",
    channel_kind: "discord",
    channel_id: botChannelId,
    event_filter: [
      "run_needs_approval",
      "run_failed",
      "native_interaction_needed",
      "board_question_opened"
    ],
    enabled: true
  });
  assert.equal(routeRes.status, 201);

  // Trigger real Bot cards for: (a) run_needs_approval, (b) run_failed, (c) native_interaction_needed, (d) board_question_opened
  const runCreate = await h.callApi("POST", "/api/v1/runs", h.adminToken, {
    node_id: "macmini",
    workdir: "demo",
    agent: "codex",
    prompt: "Trigger approval and failed Discord cards"
  });
  assert.equal(runCreate.status, 202);
  const runId = runCreate.json.run.id;
  const claimRun = await h.callApi("POST", "/api/v1/nodes/macmini/claim", h.nodeToken, {
    conn_nonce: "nonce-discord-0001",
    busy_workdirs: []
  });
  assert.equal(claimRun.status, 200);
  const approvalCard = await h.callApi("POST", `/api/v1/runs/${runId}/approval`, h.nodeToken, {
    lease_owner: "macmini:nonce-discord-0001",
    summary: "Needs approval card"
  });
  assert.equal(approvalCard.status, 200);
  const failedCard = await h.callApi("POST", `/api/v1/runs/${runId}/complete`, h.nodeToken, {
    lease_owner: "macmini:nonce-discord-0001",
    status: "failed",
    error_code: "AGENT_FAILED",
    error_message: "Simulated failure"
  });
  assert.equal(failedCard.status, 200);
  await h.callApi("POST", "/api/v1/nodes/macmini/native-events", h.nodeToken, {
    event_id: "evt-discord-card-0001",
    agent: "codex",
    event_kind: "interaction_needed",
    native_session_id: "sess-discord-01",
    workdir: "/workspace/demo",
    title: "Native approval needed",
    summary: "Check terminal",
    source: "codex-hook"
  });
  const topicRes = await h.callApi("POST", "/api/v1/board/topics", h.adminToken, {
    channel: "demo",
    title: "Board card topic"
  });
  await h.callApi("POST", `/api/v1/board/topics/${topicRes.json.topic.id}/messages`, h.adminToken, {
    kind: "question",
    text_md: "Ship Wave 1?",
    question_options: ["Yes", "No"],
    source_node: "macmini"
  });

  // Drain NOTIFY_QUEUE -> real Bot cards delivered to mock Discord REST + delivery.updated WS frames
  await h.drainQueue();

  const discordMessagePosts = mockDiscord.requests.filter(
    (r) => r.method === "POST" && r.path === `/channels/${channelId}/messages`
  );
  assert.ok(discordMessagePosts.length >= 4, `Expected >=4 real Discord Bot card deliveries, got ${discordMessagePosts.length}`);

  const emittedCustomIds = [];
  for (const post of discordMessagePosts) {
    for (const row of post.body?.components ?? []) {
      for (const comp of row?.components ?? []) {
        if (typeof comp.custom_id === "string") {
          emittedCustomIds.push(comp.custom_id);
          assertSchemaValid(
            "discord.schema.json",
            "#/$defs/DiscordCustomIdV1",
            comp.custom_id,
            `emitted Bot card custom_id (${comp.custom_id})`
          );
        }
      }
    }
  }
  assert.ok(emittedCustomIds.length >= 6, `Expected >=6 real button custom_ids across cards, got ${emittedCustomIds.length}`);

  // Also validate all encodeCustomId variants from discord.ts against DiscordCustomIdV1
  const allEncodedCustomIds = [
    encodeCustomId({ action: "ans", messageId: "msg_01TESTMSG0001", optionIndex: 0 }),
    encodeCustomId({ action: "ansm", messageId: "msg_01TESTMSG0001" }),
    encodeCustomId({ action: "res", runId: "run_01TESTRUN0001" }),
    encodeCustomId({ action: "can", runId: "run_01TESTRUN0001", confirm: false }),
    encodeCustomId({ action: "can", runId: "run_01TESTRUN0001", confirm: true }),
    encodeCustomId({ action: "rty", runId: "run_01TESTRUN0001" }),
    encodeCustomId({ action: "ack", eventId: "evt_01TESTEVT0001" }),
    encodeCustomId({ action: "run", draftId: "123456789012345678" }),
    encodeCustomId({ action: "runp", draftId: "123456789012345678" })
  ];
  for (const cid of allEncodedCustomIds) {
    assertSchemaValid("discord.schema.json", "#/$defs/DiscordCustomIdV1", cid, `encodeCustomId(${cid})`);
  }

  // Validate delivery.updated WS frames emitted by worker.queue
  const deliveryFrames = h.adminStreamWs.sent.filter((f) => f.type === "delivery.updated");
  assert.ok(deliveryFrames.length >= 4, "Expected real delivery.updated WS broadcasts");
  for (const frame of deliveryFrames) {
    assertSchemaValid("ws-frames.schema.json", "", frame, "emitted delivery.updated");
  }
});

test("meta-gate: 7/7 docs/schemas/*.schema.json files covered by runtime tests and aligned with @ahub/contracts", () => {
  const onDisk = fs
    .readdirSync(schemasDir)
    .filter((f) => f.endsWith(".schema.json"))
    .sort();
  assert.deepEqual(onDisk, [...ALL_SCHEMA_FILES].sort(), "Schema directory changed; update runtime schema gate");
  assert.deepEqual(
    [...validatedSchemas].sort(),
    onDisk,
    `Every JSON schema must be exercised against real runtime outputs; missing: ${onDisk.filter((f) => !validatedSchemas.has(f)).join(", ")}`
  );

  // Cross-check key @ahub/contracts exports against the schemas
  const runRecordSchema = schemasByFile.get("run-record.schema.json");
  assert.equal(runRecordSchema.properties.agent.pattern, contracts.AGENT_NAME_RE.source);
  assert.equal(runRecordSchema.properties.agent.enum, undefined);
  assert.deepEqual([...contracts.EFFORT_LEVELS], runRecordSchema.properties.effort.enum);
  assert.deepEqual([...contracts.RUN_STATUSES], runRecordSchema.properties.status.enum);

  const runCreateSchema = schemasByFile.get("run-create.schema.json");
  assert.equal(runCreateSchema.properties.agent.pattern, contracts.AGENT_NAME_RE.source);
  const planCreateSchema = schemasByFile.get("plan-create.schema.json");
  assert.equal(planCreateSchema.$defs.PlanNodeSpec.properties.agent.pattern, contracts.AGENT_NAME_RE.source);

  const nativeSchema = schemasByFile.get("native-event.schema.json");
  assert.equal(nativeSchema.properties.agent.pattern, contracts.AGENT_NAME_RE.source);
  assert.equal(nativeSchema.properties.agent.enum, undefined);
  assert.deepEqual([...contracts.NATIVE_EVENT_KINDS], nativeSchema.properties.event_kind.enum);
  assert.deepEqual([...contracts.NATIVE_EVENT_NOTIFY_STATUSES], nativeSchema.properties.notify_status.enum);

  const wsSchema = schemasByFile.get("ws-frames.schema.json");
  assert.equal(wsSchema.$defs.NodeCapabilities.properties.agents.propertyNames.pattern, contracts.AGENT_NAME_RE.source);
  assert.deepEqual(
    [...contracts.AGENT_PROTOCOLS],
    wsSchema.$defs.NodeCapabilities.properties.agents.additionalProperties.properties.protocol.enum
  );

  const discordSchema = schemasByFile.get("discord.schema.json");
  assert.equal(contracts.MAX_ALLOWED_USERS, discordSchema.$defs.AllowedUserIds.maxItems);
  assert.equal(contracts.MAX_RUN_LABELS, runRecordSchema.properties.labels.maxProperties);
  assert.strictEqual(computeAttentionState, contracts.deriveNativeAttentionState);
  assert.equal("DEFAULT_NODE_NOTIFY_EVENTS" in contracts, false);
  assert.deepEqual([...contracts.DEFAULT_PUSH_EVENT_FILTER], [
    "run_needs_approval",
    "run_failed",
    "native_interaction_needed",
    "board_question_opened"
  ]);
  assert.equal(contracts.SNOWFLAKE_RE.test("12345678901234567"), true);
  assert.equal(contracts.LABEL_KEY_RE.test("env"), true);
  assert.equal(contracts.MAX_RUN_LABELS, 16);
});
