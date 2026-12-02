import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

// D5-F1 Real db.ts Randomized State-Machine Property Test (RFC-0003 §4.5.2):
// Replaces the retired evals/formal/{RunLifecycle.tla,RunLifecycle.cfg,statecheck_test.go}
// shadow model by executing deterministic-seed randomized transitions directly against real
// apps/hub-worker/src/db.ts and apps/hub-worker/src/plans.ts on node:sqlite with the complete
// apps/hub-worker/migrations/*.sql chain applied.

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

const {
  applyRunStateFrame,
  cancelRun,
  checkpointRunApproval,
  claimRunsForNode,
  completeRun,
  createRun,
  heartbeatRun,
  reapExpiredLeases,
  resolveRunApproval,
  wakeDueWaitingRuns
} = await import("../src/domains/runs/repo.ts");
const { createPlan, retryRun } = await import("../src/domains/plans/repo.ts");
const { HubError } = await import("../src/types.ts");

const VALID_STATUSES = new Set([
  "waiting",
  "queued",
  "claimed",
  "running",
  "needs_approval",
  "done",
  "failed",
  "cancelled"
]);
const ACTIVE_STATUSES = new Set(["claimed", "running", "needs_approval"]);
const TERMINAL_STATUSES = new Set(["done", "failed", "cancelled"]);
const POST_WAKE_STATUSES = new Set(["queued", "claimed", "running", "needs_approval", "done", "failed"]);

const DEFAULT_NOTIFY_POLICY = { target: "none", on: [] };

const CLUSTER_NODES = [
  {
    id: "macmini",
    maxConcurrency: 2,
    workspaces: [
      { key: "alpha", path: "/workspace/alpha" },
      { key: "beta", path: "/workspace/beta" }
    ]
  },
  {
    id: "mbp",
    maxConcurrency: 1,
    workspaces: [
      { key: "alpha", path: "/workspace/alpha" },
      { key: "gamma", path: "/workspace/gamma" }
    ]
  },
  {
    id: "omarchy",
    maxConcurrency: 2,
    workspaces: [
      { key: "alpha", path: "/workspace/alpha" },
      { key: "beta", path: "/workspace/beta" }
    ]
  }
];

const ADMIN_PRINCIPAL = {
  kind: "api_key",
  keyId: "key_prop_admin",
  scope: "admin",
  boundNodeId: null,
  allowedNodes: [],
  allowedBoardPrefixes: ["*"],
  allowUnsandboxed: true,
  maxDepthLimit: 3
};

function makeNodePrincipal(nodeId) {
  return {
    kind: "api_key",
    keyId: `key_prop_node_${nodeId}`,
    scope: "node",
    boundNodeId: nodeId,
    allowedNodes: [],
    allowedBoardPrefixes: [],
    allowUnsandboxed: false,
    maxDepthLimit: 1
  };
}

function createRng(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

function randInt(rng, minInclusive, maxInclusive) {
  return minInclusive + Math.floor(rng() * (maxInclusive - minInclusive + 1));
}

async function withVirtualClock(startMs, fn) {
  const realDateNow = Date.now;
  let currentMs = startMs;
  Date.now = () => currentMs;
  const clock = {
    nowMs() {
      return currentMs;
    },
    nowIso(offsetMs = 0) {
      return new Date(currentMs + offsetMs).toISOString();
    },
    advance(deltaMs) {
      assert.ok(deltaMs >= 0, "virtual clock must be monotonic");
      currentMs += deltaMs;
      return currentMs;
    },
    advanceToAtLeast(targetMs) {
      if (targetMs > currentMs) {
        currentMs = targetMs;
      }
      return currentMs;
    }
  };
  try {
    return await fn(clock);
  } finally {
    Date.now = realDateNow;
  }
}

function createSqliteD1() {
  const sqlite = new DatabaseSync(":memory:");
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  assert.ok(migrationFiles.length >= 12, `Expected >=12 migrations, got ${migrationFiles.length}`);
  for (const file of migrationFiles) {
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }
  sqlite.exec("PRAGMA foreign_keys = ON;");
  const fkErrors = sqlite.prepare("PRAGMA foreign_key_check").all();
  assert.equal(fkErrors.length, 0, `Fresh migration schema has FK errors: ${JSON.stringify(fkErrors)}`);

  function createStatement(sql, boundArgs = []) {
    return {
      bind(...params) {
        return createStatement(
          sql,
          params.map((p) => (p === undefined ? null : p))
        );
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

function createClusterHarness(clock) {
  const db = createSqliteD1();
  const queueMessages = [];
  const env = {
    DB: db,
    HUB_PUBLIC_URL: "https://ahub.bobocai.win",
    DEFAULT_MAX_DEPTH: "1",
    LEASE_TTL_SECONDS: "60",
    WEBHOOK_ENCRYPTION_KEY: "property-test-encryption-secret",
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
          async fetch() {
            return new Response("ok");
          }
        };
      }
    }
  };

  const now = clock.nowIso();
  const insertNode = db.sqlite.prepare(
    `INSERT INTO nodes (
       id, display_name, os, arch, version, capabilities_json, workspaces_json,
       status, max_concurrency, active_runs_count, last_seen_at, created_at, updated_at
     ) VALUES (?1, ?2, 'darwin', 'arm64', '0.3.1', '{"agents":{"agy":{"enabled":true,"available":true},"codex":{"enabled":true,"available":true},"claude":{"enabled":true,"available":true}}}', ?3, 'online', ?4, 0, ?5, ?5, ?5)`
  );
  const insertKey = db.sqlite.prepare(
    `INSERT INTO api_keys (
       id, name, scope, bound_node_id, key_prefix, key_sha256,
       allowed_nodes_json, allowed_board_prefixes_json, allow_unsandboxed, max_depth_limit, created_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, '[]', ?7, ?8, ?9, ?10)`
  );

  insertKey.run(
    ADMIN_PRINCIPAL.keyId,
    "prop-admin",
    "admin",
    null,
    "ahub_adm_prop",
    "00".repeat(32),
    '["*"]',
    1,
    3,
    now
  );

  for (let idx = 0; idx < CLUSTER_NODES.length; idx++) {
    const node = CLUSTER_NODES[idx];
    insertNode.run(node.id, node.id, JSON.stringify(node.workspaces), node.maxConcurrency, now);
    insertKey.run(
      `key_prop_node_${node.id}`,
      `prop-node-${node.id}`,
      "node",
      node.id,
      `ahub_nod_${node.id.slice(0, 4)}`,
      `${(idx + 1).toString(16).padStart(2, "0")}`.repeat(32),
      "[]",
      0,
      1,
      now
    );
  }

  return { db, sqlite: db.sqlite, env, queueMessages };
}

function makePlanNodeSpec({ key, nodeId, workdir, dependsOn = [], scheduledAt, prompt }) {
  return {
    key,
    nodeId,
    workdir,
    agent: "codex",
    model: "gpt-5",
    effort: "medium",
    sandbox: true,
    timeoutSec: 300,
    prompt: prompt ?? `plan node ${key}`,
    dependsOn,
    ...(scheduledAt ? { scheduledAt } : {}),
    labels: { suite: "property", node_key: key },
    notify: DEFAULT_NOTIFY_POLICY
  };
}

function makeCreateRunInput({ nodeId, workdir, dependsOn = [], scheduledAt, prompt }) {
  return {
    nodeId,
    workdir,
    agent: "codex",
    model: "gpt-5",
    effort: "medium",
    sandbox: true,
    timeoutSec: 300,
    prompt: prompt ?? "property run",
    ...(dependsOn.length > 0 ? { dependsOn } : {}),
    ...(scheduledAt ? { scheduledAt } : {}),
    labels: { suite: "property" },
    notify: DEFAULT_NOTIFY_POLICY
  };
}

function createOracle() {
  return {
    // Map<runId, immutableSnapshot> captured on first observation in a terminal state (I-2)
    terminalSnapshots: new Map(),
    // Map<runId, { nodeId, leaseOwner }> remembered even after completion/reap/cancel for late replays
    leaseHistory: new Map()
  };
}

function snapshotAllRows(sqlite) {
  const nodes = sqlite.prepare("SELECT * FROM nodes ORDER BY id ASC").all();
  const runs = sqlite.prepare("SELECT * FROM runs ORDER BY id ASC").all();
  const deps = sqlite
    .prepare("SELECT run_id, depends_on_run_id FROM run_dependencies ORDER BY run_id ASC, depends_on_run_id ASC")
    .all();
  return { nodes, runs, deps };
}

function assertAllInvariants(sqlite, oracle, currentNowIso, label, options = {}) {
  const { checkNoDeadlock = false } = options;

  // 0. SQLite foreign key integrity
  const fkErrors = sqlite.prepare("PRAGMA foreign_key_check").all();
  assert.equal(fkErrors.length, 0, `[${label}] PRAGMA foreign_key_check failed: ${JSON.stringify(fkErrors)}`);

  const { nodes, runs, deps } = snapshotAllRows(sqlite);
  const runById = new Map(runs.map((r) => [r.id, r]));
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const depsByRunId = new Map();
  for (const edge of deps) {
    assert.notEqual(
      edge.run_id,
      edge.depends_on_run_id,
      `[${label}] Self-dependency detected on ${edge.run_id}`
    );
    const list = depsByRunId.get(edge.run_id) ?? [];
    list.push(edge.depends_on_run_id);
    depsByRunId.set(edge.run_id, list);
  }

  // 1. DAG Acyclicity over run_dependencies (3-color DFS)
  const color = new Map(); // 0=unvisited, 1=visiting, 2=done
  const dfsCycle = (u) => {
    color.set(u, 1);
    for (const v of depsByRunId.get(u) ?? []) {
      const c = color.get(v) ?? 0;
      assert.notEqual(c, 1, `[${label}] Dependency cycle detected involving ${u} -> ${v}`);
      if (c === 0) dfsCycle(v);
    }
    color.set(u, 2);
  };
  for (const r of runs) {
    if ((color.get(r.id) ?? 0) === 0) {
      dfsCycle(r.id);
    }
  }

  const activeByNode = new Map(nodes.map((n) => [n.id, 0]));
  const activeByNodeWorkdir = new Map();

  for (const r of runs) {
    // 2. Valid 8-state enum
    assert.ok(VALID_STATUSES.has(r.status), `[${label}] Invalid run status ${r.status} on ${r.id}`);
    assert.ok(nodeById.has(r.node_id), `[${label}] Unknown node_id ${r.node_id} on ${r.id}`);

    const upstreamIds = depsByRunId.get(r.id) ?? [];

    if (ACTIVE_STATUSES.has(r.status)) {
      // 3. Workdir mutex & concurrency accounting
      activeByNode.set(r.node_id, (activeByNode.get(r.node_id) ?? 0) + 1);
      const wdKey = `${r.node_id}\0${r.workdir}`;
      const existingHolder = activeByNodeWorkdir.get(wdKey);
      assert.equal(
        existingHolder,
        undefined,
        `[${label}] WorkdirMutex violated on (${r.node_id}, ${r.workdir}): both ${existingHolder} and ${r.id} are active`
      );
      activeByNodeWorkdir.set(wdKey, r.id);

      // 4. Active lease requirement
      assert.ok(
        typeof r.lease_owner === "string" && r.lease_owner.startsWith(`${r.node_id}:`),
        `[${label}] Active run ${r.id} (${r.status}) missing valid lease_owner: ${JSON.stringify(r.lease_owner)}`
      );
      assert.ok(
        typeof r.lease_expires_at === "string" && r.lease_expires_at.length > 0,
        `[${label}] Active run ${r.id} (${r.status}) missing lease_expires_at`
      );
      oracle.leaseHistory.set(r.id, { nodeId: r.node_id, leaseOwner: r.lease_owner });
    } else if (r.status === "waiting") {
      // 5. Waiting zero-resource invariant
      assert.equal(r.lease_owner, null, `[${label}] Waiting run ${r.id} must have NULL lease_owner`);
      assert.equal(r.lease_expires_at, null, `[${label}] Waiting run ${r.id} must have NULL lease_expires_at`);
      assert.equal(r.started_at, null, `[${label}] Waiting run ${r.id} must have NULL started_at`);
      assert.equal(r.finished_at, null, `[${label}] Waiting run ${r.id} must have NULL finished_at`);
    } else if (r.status === "queued") {
      // 6a. Queued zero-lease invariant
      assert.equal(r.lease_owner, null, `[${label}] Queued run ${r.id} must have NULL lease_owner`);
      assert.equal(r.lease_expires_at, null, `[${label}] Queued run ${r.id} must have NULL lease_expires_at`);
      assert.equal(r.finished_at, null, `[${label}] Queued run ${r.id} must have NULL finished_at`);
    } else if (TERMINAL_STATUSES.has(r.status)) {
      // 6b. Terminal releases lease & records finished_at
      assert.equal(r.lease_owner, null, `[${label}] Terminal run ${r.id} (${r.status}) must release lease_owner`);
      assert.equal(
        r.lease_expires_at,
        null,
        `[${label}] Terminal run ${r.id} (${r.status}) must release lease_expires_at`
      );
      assert.ok(
        typeof r.finished_at === "string" && r.finished_at.length > 0,
        `[${label}] Terminal run ${r.id} (${r.status}) must set finished_at`
      );
    }

    // 7. NoClaimBeforeDepsDone & schedule gating
    if (POST_WAKE_STATUSES.has(r.status)) {
      for (const upId of upstreamIds) {
        const up = runById.get(upId);
        assert.ok(up, `[${label}] Missing upstream dependency ${upId} for ${r.id}`);
        assert.equal(
          up.status,
          "done",
          `[${label}] NoClaimBeforeDepsDone violated: run ${r.id} is '${r.status}' while upstream ${upId} is '${up.status}'`
        );
      }
      if (r.scheduled_at !== null) {
        assert.ok(
          r.scheduled_at <= currentNowIso,
          `[${label}] Schedule invariant violated: run ${r.id} is '${r.status}' before scheduled_at=${r.scheduled_at} (now=${currentNowIso})`
        );
      }
    }

    // 8. Retry lineage invariant (I-14)
    if (r.retry_of_run_id !== null) {
      assert.notEqual(r.retry_of_run_id, r.id, `[${label}] Self retry_of_run_id on ${r.id}`);
      const orig = runById.get(r.retry_of_run_id);
      assert.ok(orig, `[${label}] Missing retry_of_run_id target ${r.retry_of_run_id} for ${r.id}`);
      assert.ok(
        orig.status === "failed" || orig.status === "cancelled",
        `[${label}] Retry target ${orig.id} must remain failed/cancelled, got '${orig.status}'`
      );
    }

    // 9. Terminal immutability (I-2)
    const prevSnap = oracle.terminalSnapshots.get(r.id);
    if (prevSnap) {
      assert.equal(
        r.status,
        prevSnap.status,
        `[${label}] Terminal immutability (I-2) violated on ${r.id}: status ${prevSnap.status} -> ${r.status}`
      );
      assert.equal(
        r.finished_at,
        prevSnap.finished_at,
        `[${label}] Terminal immutability (I-2) violated on ${r.id}: finished_at ${prevSnap.finished_at} -> ${r.finished_at}`
      );
      assert.equal(
        r.error_code,
        prevSnap.error_code,
        `[${label}] Terminal immutability (I-2) violated on ${r.id}: error_code ${prevSnap.error_code} -> ${r.error_code}`
      );
      assert.equal(
        r.error_message,
        prevSnap.error_message,
        `[${label}] Terminal immutability (I-2) violated on ${r.id}: error_message mutated`
      );
      assert.equal(
        r.summary,
        prevSnap.summary,
        `[${label}] Terminal immutability (I-2) violated on ${r.id}: summary ${prevSnap.summary} -> ${r.summary}`
      );
      assert.equal(
        r.output_md,
        prevSnap.output_md,
        `[${label}] Terminal immutability (I-2) violated on ${r.id}: output_md mutated`
      );
      assert.equal(
        r.result_json,
        prevSnap.result_json,
        `[${label}] Terminal immutability (I-2) violated on ${r.id}: result_json mutated`
      );
      assert.deepEqual(
        upstreamIds,
        prevSnap.upstreamIds,
        `[${label}] Terminal immutability (I-2) violated on ${r.id}: upstream dependencies mutated`
      );
    } else if (TERMINAL_STATUSES.has(r.status)) {
      oracle.terminalSnapshots.set(r.id, {
        status: r.status,
        finished_at: r.finished_at,
        error_code: r.error_code,
        error_message: r.error_message,
        summary: r.summary,
        output_md: r.output_md,
        result_json: r.result_json,
        upstreamIds: [...upstreamIds]
      });
    }

    // 10. Optional No-Deadlock liveness check (after wakeDueWaitingRuns / drain)
    if (checkNoDeadlock && r.status === "waiting") {
      const scheduleReady = r.scheduled_at === null || r.scheduled_at <= currentNowIso;
      const allDepsDone = upstreamIds.every((upId) => runById.get(upId)?.status === "done");
      assert.equal(
        scheduleReady && allDepsDone,
        false,
        `[${label}] Deadlock detected: waiting run ${r.id} has all deps done and schedule ready (scheduled_at=${r.scheduled_at}, now=${currentNowIso})`
      );
    }
  }

  // Ensure no previously terminal run ever disappeared from DB
  for (const terminalRunId of oracle.terminalSnapshots.keys()) {
    assert.ok(
      runById.has(terminalRunId),
      `[${label}] Terminal run ${terminalRunId} disappeared from runs table`
    );
  }

  // 11. Active count conservation (I-7) & max_concurrency cap
  for (const node of nodes) {
    const actualActive = activeByNode.get(node.id) ?? 0;
    assert.equal(
      Number(node.active_runs_count),
      actualActive,
      `[${label}] Active count conservation (I-7) violated on node ${node.id}: nodes.active_runs_count=${node.active_runs_count}, actual=${actualActive}`
    );
    assert.ok(
      actualActive <= Number(node.max_concurrency),
      `[${label}] Concurrency cap violated on node ${node.id}: active=${actualActive} > max_concurrency=${node.max_concurrency}`
    );
  }
}

async function fireLateTerminalReplays(db, env, sqlite, oracle, runRow, nowIsoStr, label) {
  const historic = oracle.leaseHistory.get(runRow.id);
  const fakeLeaseOwner = historic?.leaseOwner ?? `${runRow.node_id}:stale_nonce_${runRow.id.slice(-6)}`;

  // 1) Late heartbeat on terminal run must not mutate state
  const hb = await heartbeatRun(db, runRow.id, runRow.node_id, fakeLeaseOwner, 60);
  assert.equal(hb.status, runRow.status, `[${label}] late heartbeat returned wrong status`);
  assert.equal(
    hb.shouldAbort,
    runRow.status === "cancelled" || runRow.status === "failed",
    `[${label}] late heartbeat shouldAbort mismatch for ${runRow.status}`
  );
  assert.equal(hb.leaseExpiresAt, null, `[${label}] late heartbeat must keep leaseExpiresAt null`);

  // 2) Late completeRun with conflicting terminal status/summary/error_code must fail 409
  const conflictingStatus = runRow.status === "done" ? "failed" : "done";
  await assert.rejects(
    () =>
      completeRun(db, env, runRow.id, runRow.node_id, {
        leaseOwner: fakeLeaseOwner,
        status: conflictingStatus,
        resolvedModel: "gpt-5",
        resolvedEffort: "high",
        summary: "CORRUPTED_LATE_SUMMARY",
        outputMd: "CORRUPTED_LATE_OUTPUT",
        outputBytes: 21,
        durationMs: 99999,
        errorCode: "LATE_CORRUPTION",
        errorMessage: "must never overwrite terminal state"
      }),
    (err) => err instanceof HubError && err.status === 409 && err.code === "INVALID_STATE_TRANSITION",
    `[${label}] late completeRun on terminal ${runRow.id} must throw 409 INVALID_STATE_TRANSITION`
  );

  // 3) Late checkpointRunApproval on terminal run must fail 409
  await assert.rejects(
    () =>
      checkpointRunApproval(db, env, makeNodePrincipal(runRow.node_id), runRow.id, 60, {
        leaseOwner: fakeLeaseOwner,
        remoteControlUrl: "https://example.invalid/late",
        resolvedModel: "gpt-5",
        resolvedEffort: "medium",
        summary: "CORRUPTED_APPROVAL",
        outputMd: "CORRUPTED_APPROVAL_OUT",
        outputBytes: 22,
        durationMs: 1234
      }),
    (err) => err instanceof HubError && err.status === 409 && err.code === "INVALID_STATE_TRANSITION",
    `[${label}] late checkpointRunApproval on terminal ${runRow.id} must throw 409`
  );

  // 4) Late applyRunStateFrame on terminal run must be ignored (null)
  const frameRes = await applyRunStateFrame(db, runRow.node_id, runRow.id, fakeLeaseOwner, "running", {
    leaseTtlSeconds: 60
  });
  assert.equal(frameRes, null, `[${label}] late applyRunStateFrame on terminal ${runRow.id} must return null`);

  // 5) Late single cancelRun on terminal run must cancel 0 runs
  const cancelRes = await cancelRun(db, env, ADMIN_PRINCIPAL, runRow.id, {
    cascade: false,
    reason: "late cancel replay"
  });
  assert.equal(
    cancelRes.cancelledRuns.length,
    0,
    `[${label}] late non-cascade cancelRun on terminal ${runRow.id} must cancel 0 runs`
  );

  assertAllInvariants(sqlite, oracle, nowIsoStr, `${label}/late-replay`);
}

test("F1 randomized property suite: real db.ts + plans.ts across 8 deterministic seeds × 100 steps", async () => {
  const SEEDS = [101, 202, 303, 404, 505, 606, 707, 808];
  const STEPS_PER_SEED = 100;

  const coverage = {
    plans: 0,
    runs: 0,
    claims: 0,
    concurrentClaimRaces: 0,
    starts: 0,
    heartbeats: 0,
    approvals: 0,
    resolves: 0,
    completesDone: 0,
    completesFailed: 0,
    completesCancelled: 0,
    cancelsSingle: 0,
    cancelsCascade: 0,
    retries: 0,
    retryRebinds: 0,
    reaps: 0,
    wakes: 0,
    lateTerminalReplays: 0
  };

  for (let seedIdx = 0; seedIdx < SEEDS.length; seedIdx++) {
    const seed = SEEDS[seedIdx];
    const rng = createRng(seed);
    const startEpochMs = Date.UTC(2030, 0, 1, 0, 0, 0) + seedIdx * 86_400_000;

    await withVirtualClock(startEpochMs, async (clock) => {
      const { db, sqlite, env } = createClusterHarness(clock);
      const oracle = createOracle();
      let seq = 0;

      const randomNodeAndWorkdir = () => {
        const node = pick(rng, CLUSTER_NODES);
        const ws = pick(rng, node.workspaces);
        return { nodeId: node.id, workdir: ws.path };
      };

      // Seed every world with a 5-node chain AND a 5-node diamond DAG spanning shared workdirs
      const chainNodes = ["c1", "c2", "c3", "c4", "c5"].map((k, idx) => {
        const target =
          idx < 3
            ? { nodeId: "macmini", workdir: "/workspace/alpha" }
            : { nodeId: "omarchy", workdir: "/workspace/alpha" };
        return makePlanNodeSpec({
          key: k,
          nodeId: target.nodeId,
          workdir: target.workdir,
          dependsOn: idx === 0 ? [] : [`c${idx}`],
          scheduledAt: idx === 2 ? clock.nowIso(30_000) : undefined,
          prompt: `seed-${seed} chain ${k}`
        });
      });
      await createPlan(db, env, ADMIN_PRINCIPAL, { actorProfile: "prop", nodes: chainNodes }, undefined, clock.nowMs());
      coverage.plans++;

      const diamondNodes = [
        makePlanNodeSpec({
          key: "d_root",
          nodeId: "macmini",
          workdir: "/workspace/beta",
          prompt: `seed-${seed} diamond root`
        }),
        makePlanNodeSpec({
          key: "d_left",
          nodeId: "macmini",
          workdir: "/workspace/alpha",
          dependsOn: ["d_root"],
          prompt: `seed-${seed} diamond left`
        }),
        makePlanNodeSpec({
          key: "d_right",
          nodeId: "mbp",
          workdir: "/workspace/alpha",
          dependsOn: ["d_root"],
          prompt: `seed-${seed} diamond right`
        }),
        makePlanNodeSpec({
          key: "d_join",
          nodeId: "macmini",
          workdir: "/workspace/beta",
          dependsOn: ["d_left", "d_right"],
          prompt: `seed-${seed} diamond join`
        }),
        makePlanNodeSpec({
          key: "d_tail",
          nodeId: "omarchy",
          workdir: "/workspace/beta",
          dependsOn: ["d_join"],
          scheduledAt: clock.nowIso(45_000),
          prompt: `seed-${seed} diamond tail`
        })
      ];
      await createPlan(
        db,
        env,
        ADMIN_PRINCIPAL,
        { actorProfile: "prop", nodes: diamondNodes },
        undefined,
        clock.nowMs()
      );
      coverage.plans++;

      assertAllInvariants(sqlite, oracle, clock.nowIso(), `seed=${seed} init`);

      for (let step = 0; step < STEPS_PER_SEED; step++) {
        seq++;
        clock.advance(randInt(rng, 250, 2_500));
        const label = `seed=${seed} step=${step}`;
        const allRuns = sqlite.prepare("SELECT * FROM runs ORDER BY id ASC").all();
        const queuedRuns = allRuns.filter((r) => r.status === "queued");
        const claimedRuns = allRuns.filter((r) => r.status === "claimed");
        const runningRuns = allRuns.filter((r) => r.status === "running");
        const approvalRuns = allRuns.filter((r) => r.status === "needs_approval");
        const activeRuns = allRuns.filter((r) => ACTIVE_STATUSES.has(r.status));
        const nonTerminalRuns = allRuns.filter((r) => !TERMINAL_STATUSES.has(r.status));
        const retryableRuns = allRuns.filter((r) => r.status === "failed" || r.status === "cancelled");
        const terminalRuns = allRuns.filter((r) => TERMINAL_STATUSES.has(r.status));

        const roll = rng();

        if (roll < 0.06 && allRuns.length < 48) {
          // Create a 4-node diamond or chain plan, optionally chained onto an existing run
          const extDep = allRuns.length > 0 && rng() < 0.5 ? [pick(rng, allRuns).id] : [];
          const sharedNode = pick(rng, CLUSTER_NODES);
          const sharedWd = sharedNode.workspaces[0].path;
          const isDiamond = rng() < 0.5;
          const nodes = isDiamond
            ? [
                makePlanNodeSpec({
                  key: "p0",
                  nodeId: sharedNode.id,
                  workdir: sharedWd,
                  dependsOn: extDep
                }),
                makePlanNodeSpec({
                  key: "p1",
                  nodeId: sharedNode.id,
                  workdir: sharedWd,
                  dependsOn: ["p0"]
                }),
                makePlanNodeSpec({
                  key: "p2",
                  ...randomNodeAndWorkdir(),
                  dependsOn: ["p0"],
                  scheduledAt: rng() < 0.4 ? clock.nowIso(randInt(rng, 10_000, 40_000)) : undefined
                }),
                makePlanNodeSpec({
                  key: "p3",
                  nodeId: sharedNode.id,
                  workdir: sharedWd,
                  dependsOn: ["p1", "p2"]
                })
              ]
            : [
                makePlanNodeSpec({ key: "s0", ...randomNodeAndWorkdir(), dependsOn: extDep }),
                makePlanNodeSpec({ key: "s1", nodeId: sharedNode.id, workdir: sharedWd, dependsOn: ["s0"] }),
                makePlanNodeSpec({ key: "s2", nodeId: sharedNode.id, workdir: sharedWd, dependsOn: ["s1"] }),
                makePlanNodeSpec({ key: "s3", ...randomNodeAndWorkdir(), dependsOn: ["s2"] })
              ];
          await createPlan(db, env, ADMIN_PRINCIPAL, { actorProfile: "prop", nodes }, undefined, clock.nowMs());
          coverage.plans++;
        } else if (roll < 0.14 && allRuns.length < 56) {
          // Standalone createRun with optional depends_on and/or scheduled_at
          const { nodeId, workdir } = randomNodeAndWorkdir();
          const depCount = allRuns.length > 0 && rng() < 0.65 ? randInt(rng, 1, Math.min(2, allRuns.length)) : 0;
          const depSet = new Set();
          for (let d = 0; d < depCount; d++) {
            depSet.add(pick(rng, allRuns).id);
          }
          const scheduledAt = rng() < 0.4 ? clock.nowIso(randInt(rng, 5_000, 45_000)) : undefined;
          await createRun(
            db,
            env,
            ADMIN_PRINCIPAL,
            makeCreateRunInput({
              nodeId,
              workdir,
              dependsOn: Array.from(depSet),
              scheduledAt,
              prompt: `${label} standalone`
            })
          );
          coverage.runs++;
        } else if (roll < 0.34) {
          // Claim runs: mix single claim, stale-empty busyWorkdirs claim, and concurrent Promise.all race!
          const nodeId =
            queuedRuns.length > 0 && rng() < 0.8 ? pick(rng, queuedRuns).node_id : pick(rng, CLUSTER_NODES).id;
          const actualBusy = activeRuns.filter((r) => r.node_id === nodeId).map((r) => r.workdir);
          const passEmptyBusy = rng() < 0.6;
          if (rng() < 0.4) {
            const [c1, c2] = await Promise.all([
              claimRunsForNode(db, nodeId, `raceA_${seed}_${seq}`, [], 60),
              claimRunsForNode(db, nodeId, `raceB_${seed}_${seq}`, [], 60)
            ]);
            const ids1 = new Set(c1.map((r) => r.id));
            for (const r of c2) {
              assert.equal(ids1.has(r.id), false, `[${label}] Concurrent claims double-claimed ${r.id}`);
            }
            coverage.concurrentClaimRaces++;
            coverage.claims += c1.length + c2.length;
          } else {
            const claimed = await claimRunsForNode(
              db,
              nodeId,
              `conn_${seed}_${seq}`,
              passEmptyBusy ? [] : actualBusy,
              60
            );
            coverage.claims += claimed.length;
          }
        } else if (roll < 0.44 && (claimedRuns.length > 0 || approvalRuns.length > 0)) {
          // Transition claimed or needs_approval -> running
          const pool = claimedRuns.length > 0 ? claimedRuns : approvalRuns;
          const target = pick(rng, pool);
          const updated = await applyRunStateFrame(db, target.node_id, target.id, target.lease_owner, "running", {
            resolvedModel: "gpt-5",
            resolvedEffort: "medium",
            leaseTtlSeconds: 60
          });
          assert.ok(updated && updated.status === "running", `[${label}] expected claimed/approval -> running`);
          coverage.starts++;
        } else if (roll < 0.52 && activeRuns.length > 0) {
          // Heartbeat active run (occasionally with wrong lease owner)
          const target = pick(rng, activeRuns);
          const wrongLease = rng() < 0.25;
          const res = await heartbeatRun(
            db,
            target.id,
            target.node_id,
            wrongLease ? `${target.node_id}:wrong_nonce` : target.lease_owner,
            60
          );
          assert.equal(res.status, target.status);
          coverage.heartbeats++;
        } else if (roll < 0.60 && (claimedRuns.length > 0 || runningRuns.length > 0)) {
          // Enter needs_approval via checkpointRunApproval
          const target = pick(rng, runningRuns.length > 0 ? runningRuns : claimedRuns);
          const updated = await checkpointRunApproval(
            db,
            env,
            makeNodePrincipal(target.node_id),
            target.id,
            60,
            {
              leaseOwner: target.lease_owner,
              remoteControlUrl: `https://example.invalid/approve/${target.id}`,
              resolvedModel: "gpt-5",
              resolvedEffort: "medium",
              summary: "awaiting approval",
              outputMd: "pending operator approval",
              outputBytes: 25,
              durationMs: 1200
            }
          );
          assert.equal(updated.status, "needs_approval");
          coverage.approvals++;
        } else if (roll < 0.66 && approvalRuns.length > 0) {
          // Resolve approval -> done (and wake dependents)
          const target = pick(rng, approvalRuns);
          const resolved = await resolveRunApproval(db, env, ADMIN_PRINCIPAL, target.id, {
            summary: `approved at ${label}`
          });
          assert.equal(resolved.run.status, "done");
          assert.equal(resolved.alreadyTerminal, false);
          coverage.resolves++;
        } else if (roll < 0.80 && activeRuns.length > 0) {
          // Complete active run (bias toward done so DAG chains/diamonds wake deeply)
          const target = pick(rng, activeRuns);
          const outcomeRoll = rng();
          const finalStatus = outcomeRoll < 0.68 ? "done" : outcomeRoll < 0.90 ? "failed" : "cancelled";
          const res = await completeRun(db, env, target.id, target.node_id, {
            leaseOwner: target.lease_owner,
            status: finalStatus,
            resolvedModel: "gpt-5",
            resolvedEffort: "medium",
            summary: `completed ${finalStatus} at ${label}`,
            outputMd: `output for ${target.id}`,
            outputBytes: 24,
            durationMs: 2500,
            errorCode: finalStatus === "done" ? "" : finalStatus === "failed" ? "AGENT_EXIT_NONZERO" : "CANCELLED",
            errorMessage: finalStatus === "done" ? "" : `ended ${finalStatus}`
          });
          assert.equal(res.run.status, finalStatus);
          if (finalStatus === "done") coverage.completesDone++;
          else if (finalStatus === "failed") coverage.completesFailed++;
          else coverage.completesCancelled++;
        } else if (roll < 0.87 && nonTerminalRuns.length > 0) {
          // Cancel single or cascade
          const target = pick(rng, nonTerminalRuns);
          const cascade = rng() < 0.5;
          await cancelRun(db, env, ADMIN_PRINCIPAL, target.id, {
            cascade,
            reason: `property cancel (${cascade ? "cascade" : "single"})`
          });
          if (cascade) coverage.cancelsCascade++;
          else coverage.cancelsSingle++;
        } else if (roll < 0.93 && retryableRuns.length > 0 && allRuns.length < 64) {
          // Retry failed/cancelled run and verify waiting dependent rebinding (I-14)
          const waitingWithOldDep = sqlite
            .prepare(
              `SELECT DISTINCT d.depends_on_run_id AS id
               FROM run_dependencies d
               JOIN runs child ON child.id = d.run_id
               JOIN runs up ON up.id = d.depends_on_run_id
               WHERE child.status = 'waiting' AND up.status IN ('failed', 'cancelled')`
            )
            .all()
            .map((r) => r.id);
          const targetId =
            waitingWithOldDep.length > 0 && rng() < 0.75
              ? pick(rng, waitingWithOldDep)
              : pick(rng, retryableRuns).id;

          const beforeWaitingChildren = sqlite
            .prepare(
              `SELECT d.run_id
               FROM run_dependencies d
               JOIN runs r ON r.id = d.run_id
               WHERE d.depends_on_run_id = ?1 AND r.status = 'waiting'
               ORDER BY d.run_id ASC`
            )
            .all(targetId)
            .map((r) => r.run_id);

          const retried = await retryRun(db, env, ADMIN_PRINCIPAL, targetId, {}, undefined, clock.nowMs());
          coverage.retries++;

          if (beforeWaitingChildren.length > 0) {
            coverage.retryRebinds += beforeWaitingChildren.length;
            for (const childId of beforeWaitingChildren) {
              const childDeps = sqlite
                .prepare("SELECT depends_on_run_id FROM run_dependencies WHERE run_id = ?1")
                .all(childId)
                .map((r) => r.depends_on_run_id);
              assert.ok(
                childDeps.includes(retried.newRunRow.id),
                `[${label}] I-14 violation: waiting child ${childId} was not rebound to retry ${retried.newRunRow.id}`
              );
              assert.equal(
                childDeps.includes(targetId),
                false,
                `[${label}] I-14 violation: waiting child ${childId} still depends on retried ${targetId}`
              );
            }
          }
        } else {
          // Advance virtual clock + Cron reapExpiredLeases + wakeDueWaitingRuns + late terminal replays
          clock.advance(randInt(rng, 25_000, 85_000));
          const reaped = await reapExpiredLeases(db, env);
          coverage.reaps += reaped.reapedRuns.length;
          const woken = await wakeDueWaitingRuns(db, clock.nowMs());
          coverage.wakes += woken.length;
          assertAllInvariants(sqlite, oracle, clock.nowIso(), `${label}/cron`, { checkNoDeadlock: true });

          if (terminalRuns.length > 0) {
            const term = pick(rng, terminalRuns);
            await fireLateTerminalReplays(db, env, sqlite, oracle, term, clock.nowIso(), label);
            coverage.lateTerminalReplays++;
          }
          continue;
        }

        // Occasionally also fire late terminal replay after normal operations
        if (terminalRuns.length > 0 && rng() < 0.15) {
          const term = pick(rng, terminalRuns);
          await fireLateTerminalReplays(db, env, sqlite, oracle, term, clock.nowIso(), label);
          coverage.lateTerminalReplays++;
        }

        assertAllInvariants(sqlite, oracle, clock.nowIso(), label);
      }

      // End-of-seed liveness check: advance past all scheduled_at, wake due waiting runs,
      // ensure zero deadlocked ready waiting runs and reap any stale active leases cleanly.
      const maxScheduledRow = sqlite
        .prepare("SELECT MAX(scheduled_at) AS max_sched FROM runs WHERE scheduled_at IS NOT NULL")
        .get();
      if (maxScheduledRow?.max_sched) {
        clock.advanceToAtLeast(Date.parse(maxScheduledRow.max_sched) + 5_000);
      }
      clock.advance(70_000);
      const finalReaped = await reapExpiredLeases(db, env);
      coverage.reaps += finalReaped.reapedRuns.length;
      const finalWoken = await wakeDueWaitingRuns(db, clock.nowMs());
      coverage.wakes += finalWoken.length;
      assertAllInvariants(sqlite, oracle, clock.nowIso(), `seed=${seed} end-drain`, { checkNoDeadlock: true });
    });
  }

  // Non-vacuous coverage gate: every modeled lifecycle transition must actually execute
  for (const [metric, count] of Object.entries(coverage)) {
    assert.ok(count > 0, `Vacuous property test coverage: ${metric}=${count} (${JSON.stringify(coverage)})`);
  }
});

test("F1 targeted DAG property: 5-node chain + 5-node diamond under shared workdir mutex & racing claims", async () => {
  await withVirtualClock(Date.UTC(2031, 0, 1, 0, 0, 0), async (clock) => {
    const { db, sqlite, env } = createClusterHarness(clock);
    const oracle = createOracle();

    // 5-node chain A1->A2->A3->A4->A5 all on (macmini, /workspace/alpha)
    const chain = await createPlan(
      db,
      env,
      ADMIN_PRINCIPAL,
      {
        actorProfile: "prop",
        nodes: ["a1", "a2", "a3", "a4", "a5"].map((key, idx) =>
          makePlanNodeSpec({
            key,
            nodeId: "macmini",
            workdir: "/workspace/alpha",
            dependsOn: idx === 0 ? [] : [`a${idx}`]
          })
        )
      },
      undefined,
      clock.nowMs()
    );

    // 5-node diamond R -> {L1, L2} -> J -> T where R, L1, L2, J compete on (macmini, /workspace/alpha)
    const diamond = await createPlan(
      db,
      env,
      ADMIN_PRINCIPAL,
      {
        actorProfile: "prop",
        nodes: [
          makePlanNodeSpec({ key: "r", nodeId: "macmini", workdir: "/workspace/alpha" }),
          makePlanNodeSpec({ key: "l1", nodeId: "macmini", workdir: "/workspace/alpha", dependsOn: ["r"] }),
          makePlanNodeSpec({ key: "l2", nodeId: "macmini", workdir: "/workspace/alpha", dependsOn: ["r"] }),
          makePlanNodeSpec({
            key: "j",
            nodeId: "macmini",
            workdir: "/workspace/alpha",
            dependsOn: ["l1", "l2"]
          }),
          makePlanNodeSpec({
            key: "t",
            nodeId: "mbp",
            workdir: "/workspace/alpha",
            dependsOn: ["j"]
          })
        ]
      },
      undefined,
      clock.nowMs()
    );

    assert.equal(chain.runs.length, 5);
    assert.equal(diamond.runs.length, 5);
    assertAllInvariants(sqlite, oracle, clock.nowIso(), "dag-init");

    // Drive the entire 10-run graph to completion using racing concurrent claimRunsForNode calls
    const completionOrder = [];
    for (let wave = 0; wave < 25; wave++) {
      clock.advance(1_000);
      const [macA, macB, mbpA, mbpB] = await Promise.all([
        claimRunsForNode(db, "macmini", `wave_${wave}_a`, [], 60),
        claimRunsForNode(db, "macmini", `wave_${wave}_b`, [], 60),
        claimRunsForNode(db, "mbp", `wave_${wave}_a`, [], 60),
        claimRunsForNode(db, "mbp", `wave_${wave}_b`, [], 60)
      ]);
      // On (macmini, /workspace/alpha) only ONE run may be claimed at a time despite max_concurrency=2!
      const macClaimed = [...macA, ...macB];
      assert.ok(
        macClaimed.length <= 1,
        `Workdir mutex must allow <=1 claim on (macmini, /workspace/alpha), got ${macClaimed.length}`
      );
      const allClaimed = [...macClaimed, ...mbpA, ...mbpB];
      assertAllInvariants(sqlite, oracle, clock.nowIso(), `dag-wave-${wave}-claimed`);

      if (allClaimed.length === 0) break;

      for (const claimed of allClaimed) {
        const started = await applyRunStateFrame(
          db,
          claimed.node_id,
          claimed.id,
          claimed.lease_owner,
          "running",
          { leaseTtlSeconds: 60 }
        );
        assert.ok(started);
        await completeRun(db, env, claimed.id, claimed.node_id, {
          leaseOwner: claimed.lease_owner,
          status: "done",
          resolvedModel: "gpt-5",
          resolvedEffort: "medium",
          summary: `done ${claimed.plan_key}`,
          outputMd: `ok ${claimed.plan_key}`,
          outputBytes: 8,
          durationMs: 500,
          errorCode: "",
          errorMessage: ""
        });
        completionOrder.push(claimed.plan_key);
        assertAllInvariants(sqlite, oracle, clock.nowIso(), `dag-wave-${wave}-done-${claimed.plan_key}`);
      }
    }

    assert.equal(completionOrder.length, 10, `All 10 DAG runs must finish, completed=${JSON.stringify(completionOrder)}`);
    const pos = (k) => completionOrder.indexOf(k);
    assert.ok(pos("a1") < pos("a2") && pos("a2") < pos("a3") && pos("a3") < pos("a4") && pos("a4") < pos("a5"));
    assert.ok(pos("r") < pos("l1") && pos("r") < pos("l2"));
    assert.ok(pos("l1") < pos("j") && pos("l2") < pos("j") && pos("j") < pos("t"));

    await wakeDueWaitingRuns(db, clock.nowMs());
    assertAllInvariants(sqlite, oracle, clock.nowIso(), "dag-final", { checkNoDeadlock: true });
  });
});

test("F1 targeted adversarial property: diamond retry rebind (I-14), 4-level cascade cancel, P0-3 wake & lease expiry (I-2)", async () => {
  await withVirtualClock(Date.UTC(2032, 0, 1, 0, 0, 0), async (clock) => {
    const { db, sqlite, env } = createClusterHarness(clock);
    const oracle = createOracle();

    // 1. Diamond R -> {L, M} -> J where L fails, is retried as L2, rebinds J, and finishes
    const diamond = await createPlan(
      db,
      env,
      ADMIN_PRINCIPAL,
      {
        actorProfile: "prop",
        nodes: [
          makePlanNodeSpec({ key: "r", nodeId: "macmini", workdir: "/workspace/alpha" }),
          makePlanNodeSpec({ key: "l", nodeId: "macmini", workdir: "/workspace/alpha", dependsOn: ["r"] }),
          makePlanNodeSpec({ key: "m", nodeId: "mbp", workdir: "/workspace/alpha", dependsOn: ["r"] }),
          makePlanNodeSpec({ key: "j", nodeId: "omarchy", workdir: "/workspace/alpha", dependsOn: ["l", "m"] })
        ]
      },
      undefined,
      clock.nowMs()
    );
    const byKey = Object.fromEntries(diamond.runs.map((r) => [r.plan_key, r.id]));

    // Claim & complete R
    const [rClaimed] = await claimRunsForNode(db, "macmini", "n1", [], 60);
    assert.equal(rClaimed.id, byKey.r);
    await completeRun(db, env, rClaimed.id, "macmini", {
      leaseOwner: rClaimed.lease_owner,
      status: "done",
      resolvedModel: "gpt-5",
      resolvedEffort: "medium",
      summary: "R done",
      outputMd: "R ok",
      outputBytes: 4,
      durationMs: 100,
      errorCode: "",
      errorMessage: ""
    });
    assertAllInvariants(sqlite, oracle, clock.nowIso(), "adv-r-done");

    // Claim L & M concurrently on different nodes sharing same workdir string (/workspace/alpha)
    const [[lClaimed], [mClaimed]] = await Promise.all([
      claimRunsForNode(db, "macmini", "n2", [], 60),
      claimRunsForNode(db, "mbp", "n2", [], 60)
    ]);
    assert.equal(lClaimed.id, byKey.l);
    assert.equal(mClaimed.id, byKey.m);
    assertAllInvariants(sqlite, oracle, clock.nowIso(), "adv-lm-claimed");

    // Fail L via lease expiry (Cron reapExpiredLeases) after heartbeat on M keeps M alive!
    clock.advance(40_000);
    await heartbeatRun(db, mClaimed.id, "mbp", mClaimed.lease_owner, 60);
    clock.advance(25_000); // L expired (65s > 60s), M still valid (25s < 60s)
    const reapRes = await reapExpiredLeases(db, env);
    assert.deepEqual(
      reapRes.reapedRuns.map((r) => r.id),
      [byKey.l]
    );
    assertAllInvariants(sqlite, oracle, clock.nowIso(), "adv-l-reaped");

    // Late heartbeat / complete / approval / state frame on reaped terminal L must fail & never mutate (I-2)
    const lRow = sqlite.prepare("SELECT * FROM runs WHERE id = ?1").get(byKey.l);
    await fireLateTerminalReplays(db, env, sqlite, oracle, lRow, clock.nowIso(), "adv-l-terminal");

    // Retry L -> L2; J must rebind from L to L2 while L remains immutable failed
    const retried = await retryRun(db, env, ADMIN_PRINCIPAL, byKey.l, {}, undefined, clock.nowMs());
    assert.equal(retried.newRunRow.retry_of_run_id, byKey.l);
    assert.deepEqual(retried.reboundRunIds, [byKey.j]);
    assertAllInvariants(sqlite, oracle, clock.nowIso(), "adv-l-retried");

    // Complete M via approval checkpoint + resolveRunApproval
    await checkpointRunApproval(db, env, makeNodePrincipal("mbp"), mClaimed.id, 60, {
      leaseOwner: mClaimed.lease_owner,
      remoteControlUrl: "https://example.invalid/m",
      resolvedModel: "gpt-5",
      resolvedEffort: "medium",
      summary: "M needs approval",
      outputMd: "approve M",
      outputBytes: 9,
      durationMs: 300
    });
    const mResolved = await resolveRunApproval(db, env, ADMIN_PRINCIPAL, mClaimed.id, {
      summary: "M approved"
    });
    assert.equal(mResolved.run.status, "done");
    // J is STILL waiting on L2
    assert.equal(sqlite.prepare("SELECT status FROM runs WHERE id = ?1").get(byKey.j).status, "waiting");
    assertAllInvariants(sqlite, oracle, clock.nowIso(), "adv-m-approved");

    // Claim & complete L2 -> J wakes automatically and completes!
    const [l2Claimed] = await claimRunsForNode(db, "macmini", "n3", [], 60);
    assert.equal(l2Claimed.id, retried.newRunRow.id);
    const l2Done = await completeRun(db, env, l2Claimed.id, "macmini", {
      leaseOwner: l2Claimed.lease_owner,
      status: "done",
      resolvedModel: "gpt-5",
      resolvedEffort: "medium",
      summary: "L2 done",
      outputMd: "L2 ok",
      outputBytes: 5,
      durationMs: 200,
      errorCode: "",
      errorMessage: ""
    });
    assert.deepEqual(
      l2Done.wokenRuns.map((r) => r.id),
      [byKey.j]
    );
    assert.equal(sqlite.prepare("SELECT status FROM runs WHERE id = ?1").get(byKey.j).status, "queued");
    assertAllInvariants(sqlite, oracle, clock.nowIso(), "adv-j-woken");

    const [jClaimed] = await claimRunsForNode(db, "omarchy", "n3", [], 60);
    assert.equal(jClaimed.id, byKey.j);
    await completeRun(db, env, jClaimed.id, "omarchy", {
      leaseOwner: jClaimed.lease_owner,
      status: "done",
      resolvedModel: "gpt-5",
      resolvedEffort: "medium",
      summary: "J done",
      outputMd: "J ok",
      outputBytes: 4,
      durationMs: 150,
      errorCode: "",
      errorMessage: ""
    });
    assertAllInvariants(sqlite, oracle, clock.nowIso(), "adv-j-done", { checkNoDeadlock: true });

    // 2. 4-level chain X1->X2->X3->X4 cascade cancel releases active slot & cancels transitive waiting runs
    const chain4 = await createPlan(
      db,
      env,
      ADMIN_PRINCIPAL,
      {
        actorProfile: "prop",
        nodes: ["x1", "x2", "x3", "x4"].map((key, idx) =>
          makePlanNodeSpec({
            key,
            nodeId: "macmini",
            workdir: "/workspace/beta",
            dependsOn: idx === 0 ? [] : [`x${idx}`]
          })
        )
      },
      undefined,
      clock.nowMs()
    );
    const [x1Claimed] = await claimRunsForNode(db, "macmini", "n4", [], 60);
    assert.equal(x1Claimed.plan_key, "x1");
    assertAllInvariants(sqlite, oracle, clock.nowIso(), "adv-x1-claimed");

    const cas = await cancelRun(db, env, ADMIN_PRINCIPAL, x1Claimed.id, {
      cascade: true,
      reason: "abort chain"
    });
    assert.equal(cas.cancelledRuns.length, 4, "Cascade cancel must cancel all 4 chain levels");
    assert.equal(cas.abortTargets.length, 1, "Only active X1 needs node abort");
    assertAllInvariants(sqlite, oracle, clock.nowIso(), "adv-x-cascade-cancelled");

    // 3. Concurrent claimRunsForNode vs cancelRun race on a queued run (proves CAS AND status = 'queued')
    const { run: raceQueued } = await createRun(
      db,
      env,
      ADMIN_PRINCIPAL,
      makeCreateRunInput({
        nodeId: "mbp",
        workdir: "/workspace/gamma",
        prompt: "claim-vs-cancel CAS race"
      })
    );
    assert.equal(raceQueued.status, "queued");
    const [raceClaimed, raceCancel] = await Promise.all([
      claimRunsForNode(db, "mbp", "race_cancel_nonce", [], 60),
      cancelRun(db, env, ADMIN_PRINCIPAL, raceQueued.id, { cascade: false, reason: "concurrent cancel" })
    ]);
    const claimedRaceRun = raceClaimed.some((r) => r.id === raceQueued.id);
    const cancelledRaceRun = raceCancel.cancelledRuns.some((r) => r.id === raceQueued.id);
    const raceRowAfter = sqlite.prepare("SELECT * FROM runs WHERE id = ?1").get(raceQueued.id);
    if (cancelledRaceRun) {
      assert.equal(
        claimedRaceRun,
        false,
        "Cancelled run must never also be reported as claimed (missing AND status = 'queued' CAS)"
      );
      assert.equal(raceRowAfter.status, "cancelled", "Cancelled run must stay cancelled, never resurrected");
      assert.equal(raceRowAfter.lease_owner, null, "Cancelled run must never acquire a lease");
    } else {
      assert.equal(claimedRaceRun, true, "If cancel lost the race, claim must have succeeded");
      assert.equal(raceRowAfter.status, "claimed");
    }
    assertAllInvariants(sqlite, oracle, clock.nowIso(), "adv-claim-cancel-race");

    // 4. Pure-dependency orphan waiting run (scheduled_at IS NULL, all deps done) wakes via wakeDueWaitingRuns (P0-3)
    const { run: orphanChild } = await createRun(
      db,
      env,
      ADMIN_PRINCIPAL,
      makeCreateRunInput({
        nodeId: "omarchy",
        workdir: "/workspace/beta",
        dependsOn: [byKey.j],
        scheduledAt: clock.nowIso(30_000),
        prompt: "scheduled child of done J"
      })
    );
    assert.equal(orphanChild.status, "waiting");
    // Simulate a pure-dependency waiting row (scheduled_at cleared to NULL while still waiting)
    sqlite.prepare("UPDATE runs SET scheduled_at = NULL WHERE id = ?1").run(orphanChild.id);
    const wokenOrphans = await wakeDueWaitingRuns(db, clock.nowMs());
    assert.deepEqual(
      wokenOrphans.map((r) => r.id),
      [orphanChild.id],
      "wakeDueWaitingRuns must wake pure-dependency waiting runs with NULL scheduled_at"
    );
    assertAllInvariants(sqlite, oracle, clock.nowIso(), "adv-orphan-woken", { checkNoDeadlock: true });
  });
});
