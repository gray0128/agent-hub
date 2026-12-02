import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

const hereDir = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(hereDir, "../migrations");

function loadMigrationSql(filename) {
  return fs.readFileSync(path.join(migrationsDir, filename), "utf8");
}

function createPre0014Db() {
  const sqlite = new DatabaseSync(":memory:");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql") && f < "0014_")
    .sort();
  for (const file of files) {
    sqlite.exec(loadMigrationSql(file));
  }
  sqlite.exec("PRAGMA foreign_keys = ON;");
  return sqlite;
}

function seedPre0014Fixtures(sqlite) {
  const t1 = "2026-12-01T10:00:00.000Z";
  const t2 = "2026-12-01T10:01:00.000Z";
  const t3 = "2026-12-01T10:02:00.000Z";

  sqlite
    .prepare(
      `INSERT INTO nodes (
         id, display_name, os, arch, version, capabilities_json, workspaces_json,
         status, max_concurrency, active_runs_count, last_seen_at, created_at, updated_at
       ) VALUES
         ('macmini', 'Mac mini', 'darwin', 'arm64', '0.3.1', '{"agents":{"agy":{"enabled":true,"available":true},"codex":{"enabled":true,"available":true}}}', '[{"key":"demo","path":"/workspace/demo"}]', 'online', 4, 0, ?1, ?1, ?1),
         ('mbp', 'MacBook Pro', 'darwin', 'arm64', '0.3.1', '{"agents":{"claude":{"enabled":true,"available":true}}}', '[{"key":"demo","path":"/workspace/demo"}]', 'offline', 2, 0, ?1, ?1, ?1)`
    )
    .run(t1);

  sqlite
    .prepare(
      `INSERT INTO api_keys (
         id, name, scope, bound_node_id, key_prefix, key_sha256, allowed_nodes_json,
         allowed_board_prefixes_json, allow_unsandboxed, max_depth_limit,
         notify_webhook_ciphertext, notify_webhook_host, created_at
       ) VALUES
         ('key_adm_01', 'admin-key', 'admin', NULL, 'ahub_adm_01', 'sha_adm_01', '[]', '["*"]', 1, 3, '', '', ?1),
         ('key_cli_01', 'client-key', 'client', NULL, 'ahub_cli_01', 'sha_cli_01', '["macmini","mbp"]', '[]', 0, 1, 'v2:iv:ct1', 'hooks.example.com', ?1)`
    )
    .run(t1);

  sqlite
    .prepare(
      `INSERT INTO board_topics (
         id, channel, title, external_ref, status, previous_status, pinned, sort_order,
         labels_json, created_by_key_id, created_at, updated_at
       ) VALUES (
         'top_pre0014_1', 'proj/demo', 'Pre-0014 Topic', '', 'in_progress', '', 0, 100,
         '{}', 'key_adm_01', ?1, ?1
       )`
    )
    .run(t1);

  sqlite
    .prepare(
      `INSERT INTO threads (
         id, title, node_id, workdir, project_key, agent, native_session_id,
         status, pinned, sort_order, last_run_id, created_at, updated_at
       ) VALUES
         ('thr_pre0014_1', 'Root Thread', 'macmini', '/workspace/demo', 'demo', 'agy', 'sess_root', 'active', 1, 100, 'run_pre0014_retry', ?1, ?2),
         ('thr_pre0014_2', 'Child Thread', 'mbp', '/workspace/demo', 'demo', 'claude', NULL, 'active', 0, 200, 'run_pre0014_dep', ?1, ?3)`
    )
    .run(t1, t2, t3);

  // Seed parent/child delegation, retry_of_run_id, plan/scheduled_at, board_topic_id, labels_json, result_schema_json, result_json
  sqlite
    .prepare(
      `INSERT INTO runs (
         id, thread_id, root_run_id, parent_run_id, depth, max_depth, node_id, workdir, agent,
         model, effort, sandbox, timeout_sec, prompt, status, priority_order, idempotency_key,
         created_by_key_id, summary, output_md, output_bytes, notify_policy_json, notify_status,
         created_at, updated_at, plan_id, plan_key, scheduled_at, retry_of_run_id, actor_profile,
         board_topic_id, labels_json, result_schema_json, result_json
       ) VALUES
         ('run_pre0014_root', 'thr_pre0014_1', 'run_pre0014_root', NULL, 0, 1, 'macmini', '/workspace/demo', 'agy',
          'gemini-4', 'high', 1, 900, 'Root prompt', 'failed', 100, 'run:idem_root_001',
          'key_cli_01', 'Failed once', 'Err output', 10, '{"target":"none"}', 'sent',
          ?1, ?1, 'pln_0014', 'step_a', NULL, NULL, 'ci-bot',
          'top_pre0014_1', '{"env":"prod"}', '{"type":"object"}', '{"ok":false}'),
         ('run_pre0014_retry', 'thr_pre0014_1', 'run_pre0014_retry', NULL, 0, 1, 'macmini', '/workspace/demo', 'agy',
          'gemini-4', 'high', 1, 900, 'Root prompt', 'done', 200, 'retry:idem_retry_01',
          'key_cli_01', 'Retry ok', 'Done output', 11, '{"target":"none"}', 'sent',
          ?2, ?2, 'pln_0014', 'step_a', NULL, 'run_pre0014_root', 'ci-bot',
          'top_pre0014_1', '{"env":"prod"}', '{"type":"object"}', '{"ok":true}'),
         ('run_pre0014_child', 'thr_pre0014_2', 'run_pre0014_root', 'run_pre0014_root', 1, 1, 'mbp', '/workspace/demo', 'claude',
          '', '', 1, 900, 'Delegated child', 'done', 100, NULL,
          'key_cli_01', 'Child ok', 'Child out', 9, '{}', 'none',
          ?2, ?2, NULL, NULL, NULL, NULL, '',
          NULL, '{}', NULL, NULL),
         ('run_pre0014_dep', 'thr_pre0014_2', 'run_pre0014_dep', NULL, 0, 1, 'mbp', '/workspace/demo', 'codex',
          '', 'medium', 1, 900, 'Downstream step', 'waiting', 300, NULL,
          'key_adm_01', '', '', 0, '{}', 'none',
          ?3, ?3, 'pln_0014', 'step_b', '2026-12-02T10:00:00.000Z', NULL, '',
          NULL, '{"tier":"2"}', NULL, NULL)`
    )
    .run(t1, t2, t3);

  sqlite
    .prepare(
      `INSERT INTO run_events (run_id, seq, kind, payload_json, created_at) VALUES
         ('run_pre0014_root', 1, 'status', '{"status":"running"}', ?1),
         ('run_pre0014_root', 2, 'turn_end', '{"text":"failed"}', ?1),
         ('run_pre0014_retry', 1, 'status', '{"status":"done"}', ?2)`
    )
    .run(t1, t2);

  sqlite
    .prepare(
      `INSERT INTO run_dependencies (run_id, depends_on_run_id, created_at) VALUES
         ('run_pre0014_dep', 'run_pre0014_retry', ?1),
         ('run_pre0014_dep', 'run_pre0014_child', ?1)`
    )
    .run(t3);

  sqlite
    .prepare(
      `INSERT INTO native_events (
         id, node_id, event_id, agent, event_kind, native_session_id, workdir,
         title, summary, source, notify_key_id, notify_status, notify_error, ack_at, created_at, updated_at
       ) VALUES
         ('evt_pre0014_1', 'macmini', 'claude:sess1:Notification:1', 'claude', 'interaction_needed',
          'sess1', '/workspace/demo', 'Approve?', 'Run test', 'claude-hook', 'key_cli_01', 'sent', '', NULL, ?1, ?1),
         ('evt_pre0014_2', 'macmini', 'grok:sess2:TurnSummary:1', 'grok', 'turn_summary',
          'sess2', '/workspace/demo', 'Grok done', 'Summary', 'grok-hook', NULL, 'skipped', '', ?2, ?2, ?2)`
    )
    .run(t1, t2);
}

function assertPost0014Invariants(sqlite, modeLabel) {
  // 1. 100% row retention across all parent & child tables
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM nodes").get().n, 2, `${modeLabel}: nodes preserved`);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM threads").get().n, 2, `${modeLabel}: threads preserved`);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM runs").get().n, 4, `${modeLabel}: runs preserved`);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM run_events").get().n, 3, `${modeLabel}: run_events preserved`);
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM run_dependencies").get().n,
    2,
    `${modeLabel}: run_dependencies preserved`
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM native_events").get().n,
    2,
    `${modeLabel}: native_events preserved`
  );

  // 2. Column fidelity check on runs (Slice 2/3 columns, self-FKs, board_topic_id)
  const retryRow = sqlite.prepare("SELECT * FROM runs WHERE id = 'run_pre0014_retry'").get();
  assert.equal(retryRow.retry_of_run_id, "run_pre0014_root", `${modeLabel}: retry_of_run_id preserved`);
  assert.equal(retryRow.board_topic_id, "top_pre0014_1", `${modeLabel}: board_topic_id preserved`);
  assert.equal(retryRow.labels_json, '{"env":"prod"}', `${modeLabel}: labels_json preserved`);
  assert.equal(retryRow.result_schema_json, '{"type":"object"}', `${modeLabel}: result_schema_json preserved`);
  assert.equal(retryRow.result_json, '{"ok":true}', `${modeLabel}: result_json preserved`);
  const childRow = sqlite.prepare("SELECT * FROM runs WHERE id = 'run_pre0014_child'").get();
  assert.equal(childRow.parent_run_id, "run_pre0014_root", `${modeLabel}: parent_run_id preserved`);
  const depRow = sqlite.prepare("SELECT * FROM runs WHERE id = 'run_pre0014_dep'").get();
  assert.equal(depRow.scheduled_at, "2026-12-02T10:00:00.000Z", `${modeLabel}: scheduled_at preserved`);

  // 3. All indexes recreated on every rebuilt table
  const indexesOf = (tbl) =>
    sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?1 AND name LIKE 'idx_%'")
      .all(tbl)
      .map((r) => r.name)
      .sort();

  assert.deepEqual(indexesOf("threads"), ["idx_threads_node_updated"], `${modeLabel}: threads indexes`);
  assert.deepEqual(
    indexesOf("runs"),
    [
      "idx_runs_active_lease",
      "idx_runs_board_topic",
      "idx_runs_node_status_priority",
      "idx_runs_plan",
      "idx_runs_root",
      "idx_runs_thread_created",
      "idx_runs_waiting_schedule"
    ],
    `${modeLabel}: runs indexes`
  );
  assert.deepEqual(indexesOf("run_dependencies"), ["idx_run_dependencies_dep"], `${modeLabel}: run_dependencies indexes`);
  assert.deepEqual(
    indexesOf("native_events"),
    ["idx_native_events_created", "idx_native_events_node_created", "idx_native_events_session"],
    `${modeLabel}: native_events indexes`
  );

  // 4. Zero leftover staging tables and zero FK violations
  const staging = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '_m0014_%'")
    .all();
  assert.equal(staging.length, 0, `${modeLabel}: no _m0014_* staging tables left`);

  const fkViolations = sqlite.prepare("PRAGMA foreign_key_check").all();
  assert.deepEqual(fkViolations, [], `${modeLabel}: PRAGMA foreign_key_check must return 0 rows`);

  // 5. Dynamic custom agents insert cleanly into threads, runs, and native_events
  const now = "2026-12-01T12:00:00.000Z";
  const validDynamicAgents = ["opencode", "custom-acp", "a", "0_agent-9", "a".repeat(32)];
  for (let i = 0; i < validDynamicAgents.length; i++) {
    const agent = validDynamicAgents[i];
    const tid = `thr_dyn_${i}`;
    const rid = `run_dyn_${i}`;
    const eid = `evt_dyn_${i}`;
    sqlite
      .prepare(
        `INSERT INTO threads (id, title, node_id, workdir, project_key, agent, created_at, updated_at)
         VALUES (?1, 'Dyn', 'macmini', '/workspace/demo', 'demo', ?2, ?3, ?3)`
      )
      .run(tid, agent, now);
    sqlite
      .prepare(
        `INSERT INTO runs (id, thread_id, root_run_id, node_id, workdir, agent, prompt, created_at, updated_at)
         VALUES (?1, ?2, ?1, 'macmini', '/workspace/demo', ?3, 'hello', ?4, ?4)`
      )
      .run(rid, tid, agent, now);
    sqlite
      .prepare(
        `INSERT INTO native_events (id, node_id, event_id, agent, event_kind, summary, created_at, updated_at)
         VALUES (?1, 'macmini', ?2, ?3, 'turn_summary', 'done', ?4, ?4)`
      )
      .run(eid, `dyn_event_${i}`, agent, now);
  }

  // 6. Invalid agent patterns rejected by SQLite CHECK on all 3 tables
  const invalidAgents = [
    "",
    "OpenCode",
    "-bad",
    "_bad",
    "a".repeat(33),
    "bad/agent",
    "bad.agent",
    "bad agent",
    "bad*glob",
    "中文"
  ];
  for (let i = 0; i < invalidAgents.length; i++) {
    const bad = invalidAgents[i];
    assert.throws(
      () =>
        sqlite
          .prepare(
            `INSERT INTO threads (id, title, node_id, workdir, project_key, agent, created_at, updated_at)
             VALUES (?1, 'Bad', 'macmini', '/workspace/demo', 'demo', ?2, ?3, ?3)`
          )
          .run(`thr_bad_${i}`, bad, now),
      /CHECK constraint failed/,
      `${modeLabel}: threads must reject invalid agent ${JSON.stringify(bad)}`
    );
    assert.throws(
      () =>
        sqlite
          .prepare(
            `INSERT INTO runs (id, thread_id, root_run_id, node_id, workdir, agent, prompt, created_at, updated_at)
             VALUES (?1, 'thr_pre0014_1', ?1, 'macmini', '/workspace/demo', ?2, 'bad', ?3, ?3)`
          )
          .run(`run_bad_${i}`, bad, now),
      /CHECK constraint failed/,
      `${modeLabel}: runs must reject invalid agent ${JSON.stringify(bad)}`
    );
    assert.throws(
      () =>
        sqlite
          .prepare(
            `INSERT INTO native_events (id, node_id, event_id, agent, event_kind, summary, created_at, updated_at)
             VALUES (?1, 'macmini', ?2, ?3, 'turn_summary', 'bad', ?4, ?4)`
          )
          .run(`evt_bad_${i}`, `bad_event_${i}`, bad, now),
      /CHECK constraint failed/,
      `${modeLabel}: native_events must reject invalid agent ${JSON.stringify(bad)}`
    );
  }

  // 7. Re-verify FK check after dynamic inserts
  assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), [], `${modeLabel}: post-insert FK check`);
}

test("Migration 0014 relaxes agent CHECK to SQLite GLOB with zero row/FK loss (direct mode)", () => {
  const sqlite = createPre0014Db();
  seedPre0014Fixtures(sqlite);

  sqlite.exec(loadMigrationSql("0014_relax_agent_enum.sql"));
  assertPost0014Invariants(sqlite, "direct");
});

test("Migration 0014 succeeds inside an active transaction with PRAGMA foreign_keys = ON (Cloudflare D1 emulation)", () => {
  const sqlite = createPre0014Db();
  seedPre0014Fixtures(sqlite);

  sqlite.exec("BEGIN;");
  sqlite.exec(loadMigrationSql("0014_relax_agent_enum.sql"));
  sqlite.exec("COMMIT;");

  assertPost0014Invariants(sqlite, "d1-transactional");
});
