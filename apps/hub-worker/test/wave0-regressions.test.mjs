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
        source: `export default ${JSON.stringify(content)};`,
        shortCircuit: true
      };
    }
    return nextLoad(url, context);
  }
});

const hereDir = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(hereDir, "../migrations");

const worker = (await import("../src/index.ts")).default;
const { NodeHub } = await import("../src/node-hub.ts");
const { sha256Hex } = await import("../src/ulid.ts");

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
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...boundArgs);
        return row === undefined ? null : { ...row };
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        const rows = stmt.all(...boundArgs);
        return { success: true, results: rows.map((r) => ({ ...r })) };
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...boundArgs);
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

  let batchTail = Promise.resolve();

  return {
    sqlite,
    prepare(sql) {
      return createStatement(sql);
    },
    batch(statements) {
      const runBatch = async () => {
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
      };
      const next = batchTail.then(runBatch, runBatch);
      batchTail = next.catch(() => {});
      return next;
    }
  };
}

function createMockWebSocket(tags = []) {
  const sent = [];
  let attachment = null;
  return {
    readyState: 1,
    _tags: tags,
    closeCalls: [],
    sent,
    frames() {
      return sent.map((s) => JSON.parse(s));
    },
    send(msg) {
      sent.push(String(msg));
    },
    close(code, reason) {
      this.closeCalls.push({ code, reason });
      this.readyState = 3;
    },
    serializeAttachment(att) {
      attachment = att;
    },
    deserializeAttachment() {
      return attachment;
    }
  };
}

function createHarness(options = {}) {
  const db = createSqliteD1();
  const acceptedSockets = [];
  const queueMessages = [];
  const forwardedDoRequests = [];
  const mockCtx = {
    acceptWebSocket(ws, tags = []) {
      ws._tags = tags;
      acceptedSockets.push(ws);
    },
    getWebSockets(tag) {
      const open = acceptedSockets.filter((ws) => ws.readyState === 1);
      if (!tag) return open;
      return open.filter((ws) => (ws._tags ?? []).includes(tag));
    }
  };

  let nodeHub;
  const env = {
    DB: db,
    HUB_PUBLIC_URL: "https://ahub.bobocai.win",
    DEFAULT_MAX_DEPTH: "1",
    LEASE_TTL_SECONDS: "90",
    WEBHOOK_ENCRYPTION_KEY: "test-encryption-secret-wave0",
    ...(options.bootstrapAdminSha256 ? { BOOTSTRAP_ADMIN_TOKEN_SHA256: options.bootstrapAdminSha256 } : {}),
    ...(options.discordApiBase ? { DISCORD_API_BASE: options.discordApiBase } : {}),
    NOTIFY_QUEUE: {
      async send(msg, opts) {
        queueMessages.push({ msg, opts });
      }
    },
    NODE_HUB: {
      idFromName() {
        return "global";
      },
      get() {
        return {
          fetch(reqOrUrl, init) {
            const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(String(reqOrUrl), init);
            forwardedDoRequests.push(req);
            if (options.interceptDoFetch) {
              const intercepted = options.interceptDoFetch(req);
              if (intercepted) return intercepted;
            }
            return nodeHub.fetch(req);
          }
        };
      }
    }
  };
  nodeHub = new NodeHub(mockCtx, env);

  const pendingPromises = [];
  const execCtx = {
    waitUntil(p) {
      pendingPromises.push(Promise.resolve(p));
    }
  };

  async function flush() {
    while (pendingPromises.length > 0) {
      const batch = pendingPromises.splice(0, pendingPromises.length);
      await Promise.allSettled(batch);
    }
  }

  async function callApi(method, pathAndQuery, token, body, extraHeaders = {}) {
    const headers = { ...extraHeaders };
    if (token) headers["Authorization"] = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const req = new Request(`https://ahub.bobocai.win${pathAndQuery}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    const res = await worker.fetch(req, env, execCtx);
    await flush();
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, text, json, headers: res.headers };
  }

  return {
    db,
    env,
    execCtx,
    nodeHub,
    mockCtx,
    acceptedSockets,
    queueMessages,
    forwardedDoRequests,
    flush,
    callApi
  };
}

async function seedNodesAndKeys(h) {
  const now = new Date().toISOString();
  const adminTok = "ahub_adm_wave0_admin_token_001";
  const nodeMacTok = "ahub_nod_wave0_macmini_token_001";
  const nodeMbpTok = "ahub_nod_wave0_mbp_token_001";

  const [adminHash, nodeMacHash, nodeMbpHash] = await Promise.all([
    sha256Hex(adminTok),
    sha256Hex(nodeMacTok),
    sha256Hex(nodeMbpTok)
  ]);

  h.db.sqlite
    .prepare(
      `INSERT INTO nodes (id, display_name, os, arch, version, capabilities_json, workspaces_json, status, max_concurrency, active_runs_count, last_seen_at, created_at, updated_at)
       VALUES
         ('macmini', 'MacMini', 'darwin', 'arm64', '0.3.1', '{"agents":{"agy":{"enabled":true,"available":true},"codex":{"enabled":true,"available":true},"claude":{"enabled":true,"available":true}}}', '[{"key":"demo","path":"/workspace/demo"}]', 'online', 4, 0, ?1, ?1, ?1),
         ('mbp', 'MBP', 'darwin', 'arm64', '0.3.1', '{"agents":{"agy":{"enabled":true,"available":true},"codex":{"enabled":true,"available":true},"claude":{"enabled":true,"available":true}}}', '[{"key":"demo","path":"/workspace/demo"}]', 'online', 4, 0, ?1, ?1, ?1)`
    )
    .run(now);

  h.db.sqlite
    .prepare(
      `INSERT INTO api_keys (id, name, scope, bound_node_id, key_prefix, key_sha256, allowed_nodes_json, allowed_board_prefixes_json, allow_unsandboxed, max_depth_limit, created_at)
       VALUES
         ('key_wave0_admin', 'admin', 'admin', NULL, 'ahub_adm_wave0', ?1, '[]', '["*"]', 1, 3, ?4),
         ('key_wave0_mac', 'mac-node', 'node', 'macmini', 'ahub_nod_wave0', ?2, '[]', '[]', 0, 1, ?4),
         ('key_wave0_mbp', 'mbp-node', 'node', 'mbp', 'ahub_nod_wave0', ?3, '[]', '[]', 0, 1, ?4)`
    )
    .run(adminHash, nodeMacHash, nodeMbpHash, now);

  return { adminTok, nodeMacTok, nodeMbpTok };
}

test("P0-1: /ws/stream strips all client-supplied x-ahub-* headers before forwarding to NodeHub", async () => {
  const bootstrapTok = "ahub_bootstrap_admin_secret_wave0";
  const bootstrapSha = await sha256Hex(bootstrapTok);
  const h = createHarness({
    bootstrapAdminSha256: bootstrapSha,
    interceptDoFetch(req) {
      if (new URL(req.url).pathname === "/internal/ws/stream") {
        return Response.json({
          scope: req.headers.get("x-ahub-scope"),
          keyId: req.headers.get("x-ahub-key-id"),
          boundNodeId: req.headers.get("x-ahub-bound-node-id"),
          allowedNodes: req.headers.get("x-ahub-allowed-nodes"),
          allowedBoardPrefixes: req.headers.get("x-ahub-allowed-board-prefixes"),
          customForged: req.headers.get("x-ahub-forged")
        });
      }
      return null;
    }
  });
  const { adminTok } = await seedNodesAndKeys(h);

  // 1. Bootstrap admin has keyId=null and boundNodeId=null; forged headers must NOT survive.
  const adminRes = await h.callApi("GET", "/ws/stream", bootstrapTok, undefined, {
    Upgrade: "websocket",
    "X-AHUB-KEY-ID": "key_victim_spoofed",
    "x-ahub-bound-node-id": "macmini",
    "X-Ahub-Scope": "node",
    "x-ahub-forged": "evil-value"
  });
  assert.equal(adminRes.status, 200);
  assert.equal(adminRes.json.scope, "admin");
  assert.equal(adminRes.json.keyId, null, "forged x-ahub-key-id must be stripped");
  assert.equal(adminRes.json.boundNodeId, null, "forged x-ahub-bound-node-id must be stripped");
  assert.equal(adminRes.json.customForged, null, "arbitrary forged x-ahub-* header must be stripped");

  // 2. Client key with bound_node_id=null; forged x-ahub-bound-node-id & x-ahub-scope must be stripped/overwritten.
  const clientKeyRes = await h.callApi("POST", "/api/v1/keys", adminTok, {
    name: "client-unbound",
    scope: "client",
    allowed_nodes: ["macmini"],
    allowed_board_prefixes: ["proj/a"]
  });
  assert.equal(clientKeyRes.status, 201);
  const clientTok = clientKeyRes.json.token;
  const clientKeyId = clientKeyRes.json.key.id;

  const runRes = await h.callApi("POST", "/api/v1/runs", clientTok, {
    node_id: "macmini",
    workdir: "demo",
    agent: "agy",
    prompt: "stream auth test"
  });
  assert.equal(runRes.status, 202);

  const clientWsRes = await h.callApi(
    "GET",
    `/ws/stream?run_id=${encodeURIComponent(runRes.json.run.id)}`,
    clientTok,
    undefined,
    {
      Upgrade: "websocket",
      "x-ahub-scope": "admin",
      "x-ahub-key-id": "key_spoofed_other",
      "x-ahub-bound-node-id": "mbp",
      "x-ahub-allowed-nodes": '["mbp"]',
      "x-ahub-allowed-board-prefixes": '["*"]',
      "x-ahub-forged": "inject"
    }
  );
  assert.equal(clientWsRes.status, 200);
  assert.equal(clientWsRes.json.scope, "client");
  assert.equal(clientWsRes.json.keyId, clientKeyId);
  assert.equal(clientWsRes.json.boundNodeId, null, "forged x-ahub-bound-node-id must be stripped for unbound client key");
  assert.equal(clientWsRes.json.allowedNodes, '["macmini"]');
  assert.equal(clientWsRes.json.allowedBoardPrefixes, '["proj/a"]');
  assert.equal(clientWsRes.json.customForged, null);
});

test("P1-3: renewNodePingLeases checks lease_owner, DELETE client key keeps node online, PATCH key closes active stream WS", async () => {
  const h = createHarness();
  const { adminTok, nodeMacTok } = await seedNodesAndKeys(h);

  // 1. renewNodePingLeases must enforce lease_owner so a stale connection cannot renew a run owned by a new nonce.
  const runRes = await h.callApi("POST", "/api/v1/runs", adminTok, {
    node_id: "macmini",
    workdir: "demo",
    agent: "agy",
    prompt: "lease owner check"
  });
  assert.equal(runRes.status, 202);
  const runId = runRes.json.run.id;

  const claimRes = await h.callApi("POST", "/api/v1/nodes/macmini/claim", nodeMacTok, {
    conn_nonce: "nonce_current"
  });
  assert.equal(claimRes.status, 200);
  assert.equal(claimRes.json.claimed_runs.length, 1);

  const fixedExpiry = "2026-12-01T00:00:00.000Z";
  h.db.sqlite
    .prepare(`UPDATE runs SET lease_expires_at = ?1 WHERE id = ?2`)
    .run(fixedExpiry, runId);

  const staleNodeWs = createMockWebSocket(["node:macmini", "key:key_wave0_mac"]);
  staleNodeWs.serializeAttachment({
    role: "node",
    nodeId: "macmini",
    keyId: "key_wave0_mac",
    connNonce: "nonce_stale"
  });
  await h.nodeHub.webSocketMessage(
    staleNodeWs,
    JSON.stringify({ type: "node.ping", active_run_ids: [runId], ts: new Date().toISOString() })
  );
  const afterStalePing = h.db.sqlite
    .prepare(`SELECT lease_expires_at FROM runs WHERE id = ?1`)
    .get(runId);
  assert.equal(
    afterStalePing.lease_expires_at,
    fixedExpiry,
    "stale connection node.ping must NOT renew lease owned by another conn_nonce"
  );

  const activeNodeWs = createMockWebSocket(["node:macmini", "key:key_wave0_mac"]);
  activeNodeWs.serializeAttachment({
    role: "node",
    nodeId: "macmini",
    keyId: "key_wave0_mac",
    connNonce: "nonce_current"
  });
  await h.nodeHub.webSocketMessage(
    activeNodeWs,
    JSON.stringify({ type: "node.ping", active_run_ids: [runId], ts: new Date().toISOString() })
  );
  const afterOwnerPing = h.db.sqlite
    .prepare(`SELECT lease_expires_at FROM runs WHERE id = ?1`)
    .get(runId);
  assert.notEqual(
    afterOwnerPing.lease_expires_at,
    fixedExpiry,
    "owning connection node.ping MUST renew lease"
  );

  // 2. PATCH /api/v1/keys/:id narrowing allowed_nodes or allowed_board_prefixes closes active key:<id> /ws/stream WS.
  const clientKeyRes = await h.callApi("POST", "/api/v1/keys", adminTok, {
    name: "client-bound-mac",
    scope: "client",
    bound_node_id: "macmini",
    allowed_nodes: ["macmini", "mbp"],
    allowed_board_prefixes: ["proj/a", "proj/b"]
  });
  assert.equal(clientKeyRes.status, 201);
  const clientKeyId = clientKeyRes.json.key.id;

  const streamWs1 = createMockWebSocket(["stream", `key:${clientKeyId}`]);
  streamWs1.serializeAttachment({
    role: "stream",
    runId: null,
    topicId: null,
    scope: "client",
    keyId: clientKeyId,
    boundNodeId: "macmini",
    allowedNodes: ["macmini", "mbp"],
    allowedBoardPrefixes: ["proj/a", "proj/b"]
  });
  h.mockCtx.acceptWebSocket(streamWs1, ["stream", `key:${clientKeyId}`]);

  const patchNodes = await h.callApi("PATCH", `/api/v1/keys/${clientKeyId}`, adminTok, {
    allowed_nodes: ["macmini"]
  });
  assert.equal(patchNodes.status, 200);
  assert.equal(streamWs1.readyState, 3, "PATCH allowed_nodes must close active /ws/stream connection for that key");
  assert.equal(
    h.db.sqlite.prepare(`SELECT status FROM nodes WHERE id = 'macmini'`).get().status,
    "online",
    "PATCH client key must NOT mark node offline"
  );

  const streamWs2 = createMockWebSocket(["stream", `key:${clientKeyId}`]);
  streamWs2.serializeAttachment({
    role: "stream",
    runId: null,
    topicId: null,
    scope: "client",
    keyId: clientKeyId,
    boundNodeId: "macmini",
    allowedNodes: ["macmini"],
    allowedBoardPrefixes: ["proj/a", "proj/b"]
  });
  h.mockCtx.acceptWebSocket(streamWs2, ["stream", `key:${clientKeyId}`]);

  const patchBoard = await h.callApi("PATCH", `/api/v1/keys/${clientKeyId}`, adminTok, {
    allowed_board_prefixes: ["proj/a"]
  });
  assert.equal(patchBoard.status, 200);
  assert.equal(
    streamWs2.readyState,
    3,
    "PATCH allowed_board_prefixes must close active /ws/stream connection for that key"
  );

  // 3. DELETE /api/v1/keys/:id for a client key with bound_node_id closes its WS but must NOT mark node offline!
  const streamWs3 = createMockWebSocket(["stream", `key:${clientKeyId}`]);
  streamWs3.serializeAttachment({
    role: "stream",
    runId: null,
    topicId: null,
    scope: "client",
    keyId: clientKeyId,
    boundNodeId: "macmini",
    allowedNodes: ["macmini"],
    allowedBoardPrefixes: ["proj/a"]
  });
  h.mockCtx.acceptWebSocket(streamWs3, ["stream", `key:${clientKeyId}`]);

  const delClient = await h.callApi("DELETE", `/api/v1/keys/${clientKeyId}`, adminTok);
  assert.equal(delClient.status, 200);
  assert.equal(streamWs3.readyState, 3, "DELETE client key must close its active WS");
  assert.equal(
    h.db.sqlite.prepare(`SELECT status FROM nodes WHERE id = 'macmini'`).get().status,
    "online",
    "DELETE client key with bound_node_id must NOT mark node offline"
  );

  // 4. DELETE /api/v1/keys/:id for a node key DOES mark node offline when no other node WS remains.
  const delNode = await h.callApi("DELETE", "/api/v1/keys/key_wave0_mac", adminTok);
  assert.equal(delNode.status, 200);
  assert.equal(
    h.db.sqlite.prepare(`SELECT status FROM nodes WHERE id = 'macmini'`).get().status,
    "offline",
    "DELETE node key must mark bound node offline when no other node WS remains"
  );
});

test("P0-3: wakeDueWaitingRuns rescues pure-dependency waiting runs and createRun/createPlan/retryRun wake immediately on upstream completion race", async () => {
  const { wakeDueWaitingRuns } = await import("../src/domains/runs/repo.ts");
  const h = createHarness();
  const { adminTok } = await seedNodesAndKeys(h);

  const macWs = createMockWebSocket(["node:macmini", "key:key_wave0_mac"]);
  macWs.serializeAttachment({ role: "node", nodeId: "macmini", keyId: "key_wave0_mac", connNonce: "n1" });
  h.mockCtx.acceptWebSocket(macWs, ["node:macmini", "key:key_wave0_mac"]);

  // 1. Stuck pure-dependency waiting run (scheduled_at IS NULL, upstream already done) rescued by Cron wakeDueWaitingRuns.
  const upDoneRes = await h.callApi("POST", "/api/v1/runs", adminTok, {
    node_id: "macmini",
    workdir: "demo",
    agent: "agy",
    prompt: "upstream for cron rescue"
  });
  const upDoneId = upDoneRes.json.run.id;
  const childStuckRes = await h.callApi("POST", "/api/v1/runs", adminTok, {
    node_id: "macmini",
    workdir: "demo",
    agent: "agy",
    prompt: "pure-dep waiting child",
    depends_on: [upDoneId]
  });
  assert.equal(childStuckRes.json.run.status, "waiting");
  const childStuckId = childStuckRes.json.run.id;

  // Also create a waiting run blocked by a failed upstream to verify it is NOT woken!
  const upFailRes = await h.callApi("POST", "/api/v1/runs", adminTok, {
    node_id: "macmini",
    workdir: "demo",
    agent: "agy",
    prompt: "upstream failed"
  });
  const upFailId = upFailRes.json.run.id;
  const childBlockedRes = await h.callApi("POST", "/api/v1/runs", adminTok, {
    node_id: "macmini",
    workdir: "demo",
    agent: "agy",
    prompt: "blocked by failed upstream",
    depends_on: [upFailId]
  });
  const childBlockedId = childBlockedRes.json.run.id;

  // Simulate upstream completing without firing wakeReadyWaitingDependents (crash / race)
  h.db.sqlite.prepare(`UPDATE runs SET status = 'done' WHERE id = ?1`).run(upDoneId);
  h.db.sqlite.prepare(`UPDATE runs SET status = 'failed' WHERE id = ?1`).run(upFailId);

  const wokenByCron = await wakeDueWaitingRuns(h.db);
  assert.deepEqual(
    wokenByCron.map((r) => r.id),
    [childStuckId],
    "wakeDueWaitingRuns must rescue pure-dependency waiting run whose upstream is done"
  );
  assert.equal(h.db.sqlite.prepare(`SELECT status FROM runs WHERE id = ?1`).get(childStuckId).status, "queued");
  assert.equal(h.db.sqlite.prepare(`SELECT status FROM runs WHERE id = ?1`).get(childBlockedId).status, "waiting");

  // Helper to simulate upstream finishing right before db.batch inserts a waiting run + dependency edge.
  function raceUpstreamDoneBeforeNextBatch(upstreamId) {
    const origBatch = h.db.batch.bind(h.db);
    let armed = true;
    h.db.batch = async (stmts) => {
      if (armed) {
        armed = false;
        h.db.sqlite.prepare(`UPDATE runs SET status = 'done' WHERE id = ?1`).run(upstreamId);
      }
      return origBatch(stmts);
    };
    return () => {
      h.db.batch = origBatch;
    };
  }

  // 2. createRun race window
  const upCreate = (
    await h.callApi("POST", "/api/v1/runs", adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "upstream for createRun race"
    })
  ).json.run;
  const wakesBeforeCreate = macWs.frames().filter((f) => f.type === "hub.wake").length;
  let restore = raceUpstreamDoneBeforeNextBatch(upCreate.id);
  let raceCreateRes;
  try {
    raceCreateRes = await h.callApi("POST", "/api/v1/runs", adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "child in createRun race",
      depends_on: [upCreate.id]
    });
  } finally {
    restore();
  }
  assert.equal(raceCreateRes.status, 202);
  assert.equal(raceCreateRes.json.run.status, "queued", "createRun must immediately wake run after race");
  assert.equal(
    macWs.frames().filter((f) => f.type === "hub.wake").length,
    wakesBeforeCreate + 1,
    "createRun must dispatch hub.wake when race-woken to queued"
  );

  // 3. createPlan race window
  const upPlan = (
    await h.callApi("POST", "/api/v1/runs", adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "upstream for createPlan race"
    })
  ).json.run;
  const wakesBeforePlan = macWs.frames().filter((f) => f.type === "hub.wake").length;
  restore = raceUpstreamDoneBeforeNextBatch(upPlan.id);
  let racePlanRes;
  try {
    racePlanRes = await h.callApi("POST", "/api/v1/plans", adminTok, {
      nodes: [
        {
          key: "step1",
          node_id: "macmini",
          workdir: "demo",
          agent: "agy",
          prompt: "plan node in race",
          depends_on: [upPlan.id]
        }
      ]
    });
  } finally {
    restore();
  }
  assert.equal(racePlanRes.status, 201);
  assert.equal(racePlanRes.json.runs[0].status, "queued", "createPlan must immediately wake run after race");
  assert.equal(
    macWs.frames().filter((f) => f.type === "hub.wake").length,
    wakesBeforePlan + 1,
    "createPlan must dispatch hub.wake when race-woken to queued"
  );

  // 4. retryRun race window
  const upRetry = (
    await h.callApi("POST", "/api/v1/runs", adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "upstream for retryRun race"
    })
  ).json.run;
  const failedRun = (
    await h.callApi("POST", "/api/v1/runs", adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "child to retry in race",
      depends_on: [upRetry.id]
    })
  ).json.run;
  h.db.sqlite.prepare(`UPDATE runs SET status = 'failed' WHERE id = ?1`).run(failedRun.id);

  const wakesBeforeRetry = macWs.frames().filter((f) => f.type === "hub.wake").length;
  restore = raceUpstreamDoneBeforeNextBatch(upRetry.id);
  let raceRetryRes;
  try {
    raceRetryRes = await h.callApi("POST", `/api/v1/runs/${failedRun.id}/retry`, adminTok, {});
  } finally {
    restore();
  }
  assert.equal(raceRetryRes.status, 201);
  assert.equal(raceRetryRes.json.run.status, "queued", "retryRun must immediately wake replacement run after race");
  assert.equal(
    macWs.frames().filter((f) => f.type === "hub.wake").length,
    wakesBeforeRetry + 1,
    "retryRun must dispatch hub.wake when race-woken to queued"
  );
});

test("P0-6: bound_node_id is enforced across node default notify, route CRUD/matching, and queue delivery", async (t) => {
  const http = await import("node:http");
  const { listMatchingRouteDeliveryCandidates } = await import("../src/domains/notifications/repo.ts");
  const { processNotifyBatch } = await import("../src/domains/notifications/queue.ts");

  let webhookHits = 0;
  const server = http.createServer((_req, res) => {
    webhookHits += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const webhookUrl = `http://127.0.0.1:${server.address().port}/hook`;

  const h = createHarness();
  const { adminTok } = await seedNodesAndKeys(h);

  // Client key bound ONLY to macmini (allowed_nodes is empty!)
  const boundKeyRes = await h.callApi("POST", "/api/v1/keys", adminTok, {
    name: "mac-bound-bot",
    scope: "client",
    bound_node_id: "macmini",
    allowed_nodes: [],
    webhook_url: webhookUrl,
    webhook_key: "sec_mac"
  });
  assert.equal(boundKeyRes.status, 201, boundKeyRes.text);
  const boundKeyId = boundKeyRes.json.key.id;

  // 1. Retired node default_notify_key_id on PATCH /nodes/:id must fail with 400!
  const patchMbpRes = await h.callApi("PATCH", "/api/v1/nodes/mbp", adminTok, {
    default_notify_key_id: boundKeyId
  });
  assert.equal(
    patchMbpRes.status,
    400,
    `PATCH /nodes/mbp must reject retired default_notify_key_id, got ${patchMbpRes.status}: ${patchMbpRes.text}`
  );

  // 2. Creating a bot_webhook route for node_id=mbp using macmini-bound key must fail with 400!
  const badRouteRes = await h.callApi("POST", "/api/v1/notify-routes", adminTok, {
    name: "cross-node-route",
    node_id: "mbp",
    project_match: "",
    channel_kind: "bot_webhook",
    channel_id: boundKeyId,
    event_filter: ["run_failed", "board_question_opened"]
  });
  assert.equal(
    badRouteRes.status,
    400,
    `POST /notify-routes for mbp must reject key bound_node_id=macmini, got ${badRouteRes.status}: ${badRouteRes.text}`
  );

  // 3. Unbound client key attached to mbp route, then later restricted via bound_node_id=macmini:
  const laterBoundRes = await h.callApi("POST", "/api/v1/keys", adminTok, {
    name: "later-bound-bot",
    scope: "client",
    allowed_nodes: [],
    webhook_url: webhookUrl,
    webhook_key: "sec_later"
  });
  assert.equal(laterBoundRes.status, 201);
  const laterKeyId = laterBoundRes.json.key.id;

  const mbpRouteRes = await h.callApi("POST", "/api/v1/notify-routes", adminTok, {
    name: "mbp-bot-route",
    node_id: "mbp",
    project_match: "",
    channel_kind: "bot_webhook",
    channel_id: laterKeyId,
    event_filter: ["run_failed"]
  });
  assert.equal(mbpRouteRes.status, 201);
  const mbpRouteId = mbpRouteRes.json.route.id;

  const wildcardRouteRes = await h.callApi("POST", "/api/v1/notify-routes", adminTok, {
    name: "wildcard-bot-route",
    node_id: "",
    project_match: "",
    channel_kind: "bot_webhook",
    channel_id: boundKeyId,
    event_filter: ["run_failed", "board_question_opened"]
  });
  assert.equal(wildcardRouteRes.status, 201);

  // Restrict laterKeyId to bound_node_id = "macmini"
  assert.equal(
    (await h.callApi("PATCH", `/api/v1/keys/${laterKeyId}`, adminTok, { bound_node_id: "macmini" })).status,
    200
  );

  // mbp node record must not expose retired default_notify_* fields
  const nodesRes = await h.callApi("GET", "/api/v1/nodes", adminTok);
  const mbpNode = nodesRes.json.nodes.find((n) => n.id === "mbp");
  assert.equal("default_notify_key_id" in mbpNode, false);
  assert.equal("default_notify_valid" in mbpNode, false);

  // mbp route's channel_valid must now be false!
  const routesRes = await h.callApi("GET", "/api/v1/notify-routes", adminTok);
  const mbpRoute = routesRes.json.routes.find((r) => r.id === mbpRouteId);
  assert.equal(mbpRoute.channel_valid, false, "mbp route channel_valid must be false when key has bound_node_id=macmini");

  // Wildcard route matching: must match macmini, MUST NOT match mbp or node-less event!
  const matchMac = await listMatchingRouteDeliveryCandidates(h.db, {
    nodeId: "macmini",
    filterKey: "run_failed"
  });
  assert.equal(matchMac.some((c) => c.channelId === boundKeyId), true, "wildcard route should match bound_node_id=macmini");

  const matchMbp = await listMatchingRouteDeliveryCandidates(h.db, {
    nodeId: "mbp",
    filterKey: "run_failed"
  });
  assert.equal(matchMbp.some((c) => c.channelId === boundKeyId), false, "wildcard route must NOT match mbp for key bound to macmini");

  const matchNodeless = await listMatchingRouteDeliveryCandidates(h.db, {
    nodeId: null,
    filterKey: "board_question_opened"
  });
  assert.equal(
    matchNodeless.some((c) => c.channelId === boundKeyId),
    false,
    "wildcard route must NOT match node-less board event for key with bound_node_id"
  );

  // 4. Queue consumer fail-closed for in-flight node_default and rule deliveries on mbp when key is bound to macmini
  const mbpRunRes = await h.callApi("POST", "/api/v1/runs", adminTok, {
    node_id: "mbp",
    workdir: "demo",
    agent: "agy",
    prompt: "queue bound_node_id test"
  });
  const mbpRunId = mbpRunRes.json.run.id;
  const now = new Date().toISOString();
  h.db.sqlite
    .prepare(
      `INSERT INTO notification_deliveries (
         id, source_kind, source_id, trigger_event, node_id, channel_kind, channel_id, channel_label,
         target_host, route_mode, status, attempts, http_status, error_code, error_message, sent_at, created_at, updated_at
       ) VALUES
         ('dlv_w0_ndef', 'run', ?1, 'failed', 'mbp', 'bot_webhook', ?2, 'later-bound', '127.0.0.1', 'node_default', 'queued', 0, NULL, '', '', NULL, ?4, ?4),
         ('dlv_w0_rule', 'run', ?1, 'failed', 'mbp', 'bot_webhook', ?3, 'mac-bound', '127.0.0.1', 'rule', 'queued', 0, NULL, '', '', NULL, ?4, ?4)`
    )
    .run(mbpRunId, laterKeyId, boundKeyId, now);

  const acked = [];
  await processNotifyBatch(
    {
      messages: [
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_w0_ndef" },
          ack: () => acked.push("dlv_w0_ndef"),
          retry: () => assert.fail("bound_node_id mismatch must fail closed immediately")
        },
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: "dlv_w0_rule" },
          ack: () => acked.push("dlv_w0_rule"),
          retry: () => assert.fail("bound_node_id mismatch must fail closed immediately")
        }
      ]
    },
    h.env
  );

  assert.deepEqual(acked, ["dlv_w0_ndef", "dlv_w0_rule"]);
  assert.equal(webhookHits, 0, "zero HTTP requests must be sent when key bound_node_id excludes target node");
  const d1 = h.db.sqlite.prepare(`SELECT status, error_code FROM notification_deliveries WHERE id = 'dlv_w0_ndef'`).get();
  const d2 = h.db.sqlite.prepare(`SELECT status, error_code FROM notification_deliveries WHERE id = 'dlv_w0_rule'`).get();
  assert.equal(d1.status, "failed");
  assert.equal(d1.error_code, "CHANNEL_UNBOUND_OR_REVOKED");
  assert.equal(d2.status, "failed");
  assert.equal(d2.error_code, "CHANNEL_UNBOUND_OR_REVOKED");
});

test("P1-4a: older REST routes strictly validate numeric query parameters with 400 BAD_REQUEST", async () => {
  const h = createHarness();
  const { adminTok } = await seedNodesAndKeys(h);

  const runRes = await h.callApi("POST", "/api/v1/runs", adminTok, {
    node_id: "macmini",
    workdir: "demo",
    agent: "agy",
    prompt: "seed for query validation"
  });
  assert.equal(runRes.status, 202);
  const runId = runRes.json.run.id;

  const badRequests = [
    ["GET", "/api/v1/threads?limit=abc"],
    ["GET", "/api/v1/threads?limit=-5"],
    ["GET", "/api/v1/threads?limit=1.5"],
    ["GET", `/api/v1/runs/${runId}?tail_bytes=abc`],
    ["GET", `/api/v1/runs/${runId}?tail_bytes=-1`],
    ["GET", `/api/v1/runs/${runId}?tail_bytes=10.5`],
    ["GET", `/api/v1/runs/${runId}/events?after_seq=abc`],
    ["GET", `/api/v1/runs/${runId}/events?after_seq=-1`],
    ["GET", `/api/v1/runs/${runId}/events?after_seq=2.5`],
    ["GET", `/api/v1/runs/${runId}/events?limit=abc`],
    ["GET", `/api/v1/runs/${runId}/events?limit=-1`],
    ["GET", `/api/v1/runs/${runId}/events?limit=3.5`]
  ];

  for (const [method, urlPath] of badRequests) {
    const res = await h.callApi(method, urlPath, adminTok);
    assert.equal(res.status, 400, `${method} ${urlPath} must return 400, got ${res.status}: ${res.text}`);
    assert.equal(res.json.error.code, "BAD_REQUEST", `${method} ${urlPath}`);
  }

  // POST /api/v1/runs?wait_ms=... must reject invalid wait_ms BEFORE inserting a run!
  const runsBefore = h.db.sqlite.prepare(`SELECT COUNT(*) AS n FROM runs`).get().n;
  for (const badWait of ["abc", "-1", "1.5"]) {
    const res = await h.callApi("POST", `/api/v1/runs?wait_ms=${badWait}`, adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "should not be created"
    });
    assert.equal(res.status, 400, `POST /runs?wait_ms=${badWait} must return 400, got ${res.status}`);
    assert.equal(res.json.error.code, "BAD_REQUEST");
  }
  assert.equal(
    h.db.sqlite.prepare(`SELECT COUNT(*) AS n FROM runs`).get().n,
    runsBefore,
    "invalid wait_ms must not create any run"
  );
});

test("P1-4b: reorderQueuedRuns is atomic and commits zero partial priority mutations on 409", async () => {
  const h = createHarness();
  const { adminTok } = await seedNodesAndKeys(h);

  const r1 = (
    await h.callApi("POST", "/api/v1/runs", adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "queued 1"
    })
  ).json.run;
  const r2 = (
    await h.callApi("POST", "/api/v1/runs", adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "queued 2"
    })
  ).json.run;
  const rDone = (
    await h.callApi("POST", "/api/v1/runs", adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "already done"
    })
  ).json.run;
  h.db.sqlite.prepare(`UPDATE runs SET status = 'done' WHERE id = ?1`).run(rDone.id);

  const p1Before = h.db.sqlite.prepare(`SELECT priority_order FROM runs WHERE id = ?1`).get(r1.id).priority_order;
  const p2Before = h.db.sqlite.prepare(`SELECT priority_order FROM runs WHERE id = ?1`).get(r2.id).priority_order;
  assert.notEqual(p1Before, p2Before);

  // Put r2 first (valid), then r1 (valid), then rDone (non-queued -> must 409 with ZERO partial writes!)
  const badReorder = await h.callApi("POST", "/api/v1/runs/reorder", adminTok, {
    node_id: "macmini",
    ordered_run_ids: [r2.id, r1.id, rDone.id]
  });
  assert.equal(badReorder.status, 409);
  assert.equal(badReorder.json.error.code, "INVALID_STATE_TRANSITION");

  const p1After = h.db.sqlite.prepare(`SELECT priority_order FROM runs WHERE id = ?1`).get(r1.id).priority_order;
  const p2After = h.db.sqlite.prepare(`SELECT priority_order FROM runs WHERE id = ?1`).get(r2.id).priority_order;
  assert.equal(p1After, p1Before, "r1 priority_order must remain unchanged after failed reorder");
  assert.equal(p2After, p2Before, "r2 priority_order must remain unchanged after failed reorder");

  // Valid reorder succeeds atomically
  const okReorder = await h.callApi("POST", "/api/v1/runs/reorder", adminTok, {
    node_id: "macmini",
    ordered_run_ids: [r2.id, r1.id]
  });
  assert.equal(okReorder.status, 200);
  assert.deepEqual(
    okReorder.json.runs.map((r) => r.id),
    [r2.id, r1.id]
  );
});

test("P1-4c: answerBoardQuestion is single-batch atomic and never leaves question stuck answered on failure", async () => {
  const h = createHarness();
  const { adminTok } = await seedNodesAndKeys(h);

  const topic = (
    await h.callApi("POST", "/api/v1/board/topics", adminTok, {
      channel: "proj/atom",
      title: "Atomic answer test"
    })
  ).json.topic;
  const q = (
    await h.callApi("POST", `/api/v1/board/topics/${topic.id}/messages`, adminTok, {
      kind: "question",
      text_md: "Proceed?",
      question_options: ["Yes", "No"]
    })
  ).json.message;
  assert.equal(
    h.db.sqlite.prepare(`SELECT status FROM board_topics WHERE id = ?1`).get(topic.id).status,
    "blocked"
  );

  // Inject failure during db.batch: if CAS ran outside db.batch, question_state gets stuck as 'answered' with NULL answered_message_id!
  const origBatch = h.db.batch.bind(h.db);
  h.db.batch = async () => {
    throw new Error("simulated D1 batch failure");
  };
  try {
    const failRes = await h.callApi("POST", `/api/v1/board/messages/${q.id}/answer`, adminTok, {
      selected_option: "Yes",
      actor_profile: "admin"
    });
    assert.equal(failRes.status, 500);
  } finally {
    h.db.batch = origBatch;
  }

  const qAfterFail = h.db.sqlite
    .prepare(`SELECT question_state, answered_message_id FROM board_messages WHERE id = ?1`)
    .get(q.id);
  assert.equal(qAfterFail.question_state, "open", "question must remain open when batch fails");
  assert.equal(qAfterFail.answered_message_id, null);
  assert.equal(
    h.db.sqlite.prepare(`SELECT status FROM board_topics WHERE id = ?1`).get(topic.id).status,
    "blocked"
  );

  // Retrying after transient failure must succeed cleanly and restore topic status
  const okRes = await h.callApi("POST", `/api/v1/board/messages/${q.id}/answer`, adminTok, {
    selected_option: "Yes",
    actor_profile: "admin"
  });
  assert.equal(okRes.status, 200, okRes.text);
  assert.equal(okRes.json.question.question_state, "answered");
  assert.equal(okRes.json.question.answered_message_id, okRes.json.answer.id);
  assert.notEqual(okRes.json.topic.status, "blocked");
});

test("P1-4d: Hub-injected run_events do not collide with or swallow node seq=1", async () => {
  const h = createHarness();
  const { adminTok, nodeMacTok } = await seedNodesAndKeys(h);

  const up = (
    await h.callApi("POST", "/api/v1/runs", adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "upstream"
    })
  ).json.run;
  const child = (
    await h.callApi("POST", "/api/v1/runs", adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "waiting child",
      depends_on: [up.id]
    })
  ).json.run;
  assert.equal(child.status, "waiting");

  // Claim and complete upstream so Hub wakes child and injects a Hub status run_event
  const claimUp = await h.callApi("POST", "/api/v1/nodes/macmini/claim", nodeMacTok, {
    conn_nonce: "nonce_w0_up"
  });
  assert.equal(claimUp.status, 200, claimUp.text);
  assert.equal(claimUp.json.claimed_runs[0].id, up.id);
  const compUp = await h.callApi("POST", `/api/v1/runs/${up.id}/complete`, nodeMacTok, {
    lease_owner: "macmini:nonce_w0_up",
    status: "done",
    summary: "ok",
    output_md: "ok"
  });
  assert.equal(compUp.status, 200);

  // Now node claims child and emits seq=1 and seq=2 via WS
  const claimChild = await h.callApi("POST", "/api/v1/nodes/macmini/claim", nodeMacTok, {
    conn_nonce: "nonce_w0_child"
  });
  assert.equal(claimChild.status, 200, claimChild.text);
  assert.equal(claimChild.json.claimed_runs[0].id, child.id);

  const nodeWs = createMockWebSocket(["node:macmini", "key:key_wave0_mac"]);
  nodeWs.serializeAttachment({ role: "node", nodeId: "macmini", keyId: "key_wave0_mac", connNonce: "nonce_w0_child" });
  await h.nodeHub.webSocketMessage(
    nodeWs,
    JSON.stringify({
      type: "run.events",
      run_id: child.id,
      events: [
        { seq: 1, kind: "tool_use", payload: { tool: "first_node_event" }, ts: new Date().toISOString() },
        { seq: 2, kind: "turn_end", payload: { ok: true }, ts: new Date().toISOString() }
      ]
    })
  );

  const evRes = await h.callApi("GET", `/api/v1/runs/${child.id}/events?after_seq=0&limit=50`, adminTok);
  assert.equal(evRes.status, 200);
  const nodeFirst = evRes.json.events.find((e) => e.seq === 1);
  assert.ok(nodeFirst, "node seq=1 event must exist");
  assert.equal(nodeFirst.kind, "tool_use", "node seq=1 must NOT be swallowed by Hub wake status event");
  assert.equal(nodeFirst.payload.tool, "first_node_event");
  assert.equal(evRes.json.events.length, 3, "Hub wake event + 2 node events must all persist without collision");
  assert.equal(evRes.json.next_seq, 2, "next_seq must track node seq cursor so polling does not skip future node events");
});

test("P1-4e: Bark, Discord Webhook, Discord Bot, and Bot Webhook outbound fetch calls pass AbortSignal timeout", async (t) => {
  const { sendBarkNotification, sendDiscordNotification } = await import("../src/domains/notifications/repo.ts");
  const { discordRequest } = await import("../src/domains/discord/protocol.ts");
  const { processNotifyBatch } = await import("../src/domains/notifications/queue.ts");
  const { encryptWebhookConfig } = await import("../src/webhook-crypto.ts");

  const capturedSignals = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    capturedSignals.push({ url: String(input), signal: init?.signal });
    return new Response(JSON.stringify({ ok: true, code: 200, id: "msg_1" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const sampleEvent = {
    sourceKind: "test",
    sourceId: "chn_test",
    triggerEvent: "test",
    nodeId: "macmini",
    projectLabel: "demo",
    agentLabel: "agy",
    title: "Timeout test",
    body: "body",
    targetPath: "/",
    urgent: false,
    color: 0x10b981,
    ts: new Date().toISOString(),
    card: { kind: "test" }
  };

  await sendBarkNotification({ kind: "bark", server_url: "https://bark.example.com", device_key: "dk_1" }, sampleEvent);
  await sendDiscordNotification(
    { kind: "discord", transport: "webhook", webhook_url: "https://discord.com/api/webhooks/1/tok" },
    sampleEvent
  );
  await discordRequest({ DISCORD_API_BASE: "https://discord.com/api/v10", HUB_PUBLIC_URL: "https://ahub.bobocai.win" }, "GET", "/applications/@me", {
    botToken: "bot_tok"
  });

  // Bot Webhook via notify-queue
  const h = createHarness();
  const { adminTok } = await seedNodesAndKeys(h);
  const enc = await encryptWebhookConfig(h.env.WEBHOOK_ENCRYPTION_KEY, {
    url: "https://hooks.example.com/bot",
    key: "k"
  });
  const now = new Date().toISOString();
  h.db.sqlite
    .prepare(
      `INSERT INTO api_keys (id, name, scope, bound_node_id, key_prefix, key_sha256, allowed_nodes_json, allowed_board_prefixes_json, allow_unsandboxed, max_depth_limit, notify_webhook_ciphertext, notify_webhook_host, created_at)
       VALUES ('key_sig_bot', 'sig-bot', 'client', NULL, 'ahub_cli_sig', 'hash_sig_bot', '[]', '[]', 0, 1, ?1, 'hooks.example.com', ?2)`
    )
    .run(enc.ciphertext, now);
  const run = (
    await h.callApi("POST", "/api/v1/runs", adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "webhook signal check"
    })
  ).json.run;
  h.db.sqlite
    .prepare(
      `INSERT INTO notification_deliveries (
         id, source_kind, source_id, trigger_event, node_id, channel_kind, channel_id, channel_label,
         target_host, route_mode, status, attempts, http_status, error_code, error_message, sent_at, created_at, updated_at
       ) VALUES ('dlv_sig_1', 'run', ?1, 'done', 'macmini', 'bot_webhook', 'key_sig_bot', 'sig-bot', 'hooks.example.com', 'rule', 'queued', 0, NULL, '', '', NULL, ?2, ?2)`
    )
    .run(run.id, now);
  await processNotifyBatch(
    {
      messages: [
        { attempts: 1, body: { kind: "delivery", delivery_id: "dlv_sig_1" }, ack() {}, retry() {} }
      ]
    },
    h.env
  );

  assert.equal(capturedSignals.length, 4, "expected 4 outbound fetches (Bark, Discord Webhook, Discord Bot, Bot Webhook)");
  for (const item of capturedSignals) {
    assert.ok(
      item.signal instanceof AbortSignal,
      `outbound fetch to ${item.url} must pass AbortSignal.timeout(...)`
    );
  }
});

test("P1-4f/g/h: batch redeliver sets bypass_coalesce, in-flight consumer does not overwrite skipped delivery, and legacy queue messages are ignored", async (t) => {
  const http = await import("node:http");
  const { processNotifyBatch } = await import("../src/domains/notifications/queue.ts");

  let onHit = null;
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits += 1;
    if (onHit) onHit();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const hookUrl = `http://127.0.0.1:${server.address().port}/hook`;

  const h = createHarness();
  const { adminTok, nodeMacTok } = await seedNodesAndKeys(h);

  const botKeyRes = await h.callApi("POST", "/api/v1/keys", adminTok, {
    name: "p14-bot",
    scope: "client",
    allowed_nodes: ["macmini"],
    webhook_url: hookUrl
  });
  const botKeyId = botKeyRes.json.key.id;
  assert.equal(
    (
      await h.callApi("POST", "/api/v1/notify-routes", adminTok, {
        name: "p14-macmini-bot-route",
        node_id: "macmini",
        project_match: "",
        channel_kind: "bot_webhook",
        channel_id: botKeyId,
        event_filter: ["native_turn_summary", "native_interaction_needed"]
      })
    ).status,
    201
  );

  // Create turn 1 and turn 2 in same session so turn 1 is superseded by turn 2
  const turn1 = (
    await h.callApi("POST", "/api/v1/nodes/macmini/native-events", nodeMacTok, {
      event_id: "claude:sess_p14:t1",
      agent: "claude",
      event_kind: "turn_summary",
      native_session_id: "sess_p14",
      workdir: "/workspace/demo",
      title: "Turn 1",
      summary: "First turn",
      source: "claude-hook"
    })
  ).json.event;
  await h.callApi("POST", "/api/v1/nodes/macmini/native-events", nodeMacTok, {
    event_id: "claude:sess_p14:t2",
    agent: "claude",
    event_kind: "turn_summary",
    native_session_id: "sess_p14",
    workdir: "/workspace/demo",
    title: "Turn 2",
    summary: "Second turn",
    source: "claude-hook"
  });

  // Mark turn 1's delivery as 'failed' so batch redeliver picks it up
  const t1Dlv = h.db.sqlite
    .prepare(`SELECT id FROM notification_deliveries WHERE source_id = ?1 LIMIT 1`)
    .get(turn1.id);
  h.db.sqlite
    .prepare(`UPDATE notification_deliveries SET status = 'failed' WHERE id = ?1`)
    .run(t1Dlv.id);

  // P1-4f: Batch redeliver (no delivery_id) MUST enqueue bypass_coalesce: true
  h.queueMessages.length = 0;
  const batchRedeliver = await h.callApi(
    "POST",
    `/api/v1/native-events/${turn1.id}/redeliver`,
    adminTok,
    {}
  );
  assert.equal(batchRedeliver.status, 200);
  assert.equal(batchRedeliver.json.requeued_count, 1);
  assert.equal(
    h.queueMessages[0].msg.bypass_coalesce,
    true,
    "batch native-event redeliver must pass bypass_coalesce: true"
  );

  // Process the batch-redelivered message -> must deliver HTTP 200 instead of skipping as superseded
  hits = 0;
  await processNotifyBatch(
    {
      messages: [
        { attempts: 1, body: h.queueMessages[0].msg, ack() {}, retry() { assert.fail("unexpected retry"); } }
      ]
    },
    h.env
  );
  assert.equal(hits, 1);
  assert.equal(
    h.db.sqlite.prepare(`SELECT status FROM notification_deliveries WHERE id = ?1`).get(t1Dlv.id).status,
    "sent"
  );

  // P1-4g: In-flight consumer must NOT overwrite a delivery that transitioned to 'skipped' mid-flight!
  h.db.sqlite
    .prepare(`UPDATE notification_deliveries SET status = 'queued', sent_at = NULL WHERE id = ?1`)
    .run(t1Dlv.id);
  onHit = () => {
    // Mid-flight supersede while HTTP request is executing
    h.db.sqlite
      .prepare(
        `UPDATE notification_deliveries SET status = 'skipped', error_code = 'SUPERSEDED_BY_NEWER_TURN' WHERE id = ?1`
      )
      .run(t1Dlv.id);
  };
  await processNotifyBatch(
    {
      messages: [
        {
          attempts: 1,
          body: { kind: "delivery", delivery_id: t1Dlv.id, bypass_coalesce: true },
          ack() {},
          retry() {
            assert.fail("unexpected retry");
          }
        }
      ]
    },
    h.env
  );
  onHit = null;
  const afterMidFlightSkip = h.db.sqlite
    .prepare(`SELECT status, error_code FROM notification_deliveries WHERE id = ?1`)
    .get(t1Dlv.id);
  assert.equal(
    afterMidFlightSkip.status,
    "skipped",
    "in-flight consumer must NOT overwrite an already-skipped delivery to 'sent'"
  );
  assert.equal(afterMidFlightSkip.error_code, "SUPERSEDED_BY_NEWER_TURN");

  // P1-4h: Legacy zero-producer queue messages (kind: 'run' / 'native_event') are ignored & acked without HTTP hits
  const legacyRun = (
    await h.callApi("POST", "/api/v1/runs", adminTok, {
      node_id: "macmini",
      workdir: "demo",
      agent: "agy",
      prompt: "legacy queue test"
    })
  ).json.run;
  h.db.sqlite.prepare(`UPDATE runs SET notify_status = 'queued' WHERE id = ?1`).run(legacyRun.id);
  hits = 0;
  const legacyAcked = [];
  await processNotifyBatch(
    {
      messages: [
        {
          attempts: 1,
          body: { kind: "run", run_id: legacyRun.id, node_id: "macmini", target: "grok", attempt: 1 },
          ack: () => legacyAcked.push("run"),
          retry: () => assert.fail("legacy message must not retry")
        },
        {
          attempts: 1,
          body: { kind: "native_event", native_event_id: turn1.id, node_id: "macmini", attempt: 1 },
          ack: () => legacyAcked.push("native_event"),
          retry: () => assert.fail("legacy message must not retry")
        }
      ]
    },
    h.env
  );
  assert.deepEqual(legacyAcked, ["run", "native_event"]);
  assert.equal(hits, 0, "legacy zero-producer queue messages must trigger zero outbound HTTP calls");
  assert.equal(
    h.db.sqlite.prepare(`SELECT notify_status FROM runs WHERE id = ?1`).get(legacyRun.id).notify_status,
    "queued",
    "legacy queue consumer must be deleted and not mutate runs.notify_status"
  );
});
