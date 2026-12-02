import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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

const { ROUTE_ID_RE } = await import("@ahub/contracts");

const hereDir = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(hereDir, "../migrations");

function loadMigrationSql(filename) {
  return fs.readFileSync(path.join(migrationsDir, filename), "utf8");
}

function createPre0013Db() {
  const sqlite = new DatabaseSync(":memory:");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql") && f < "0013_")
    .sort();
  for (const file of files) {
    sqlite.exec(loadMigrationSql(file));
  }
  sqlite.exec("PRAGMA foreign_keys = ON;");
  return sqlite;
}

function seedPre0013Fixtures(sqlite) {
  const now = "2026-11-25T10:00:00.000Z";

  // Seed 4 nodes with distinct pre-0013 default_notify_* shapes (including hyphenated node ID)
  sqlite
    .prepare(
      `INSERT INTO nodes (
         id, display_name, os, arch, version, capabilities_json, workspaces_json,
         status, max_concurrency, active_runs_count, last_seen_at, created_at, updated_at
       ) VALUES
         ('macmini', 'Mac mini', 'darwin', 'arm64', '0.2.0', '{}', '[]', 'online', 4, 0, ?1, ?1, ?1),
         ('linux-dev', 'Linux Dev', 'linux', 'amd64', '0.2.0', '{}', '[]', 'online', 4, 0, ?1, ?1, ?1),
         ('mbp', 'MacBook Pro', 'darwin', 'arm64', '0.2.0', '{}', '[]', 'offline', 2, 0, ?1, ?1, ?1),
         ('dangling-node', 'Dangling Node', 'linux', 'arm64', '0.2.0', '{}', '[]', 'offline', 2, 0, ?1, ?1, ?1)`
    )
    .run(now);

  // Seed api_keys including node-bound keys (ON DELETE CASCADE on nodes(id)) and client webhook keys
  sqlite
    .prepare(
      `INSERT INTO api_keys (
         id, name, scope, bound_node_id, key_prefix, key_sha256, allowed_nodes_json,
         allowed_board_prefixes_json, allow_unsandboxed, max_depth_limit,
         notify_webhook_ciphertext, notify_webhook_host, created_at
       ) VALUES
         ('key_adm_01', 'admin-key', 'admin', NULL, 'ahub_adm_01', 'sha_adm_01', '[]', '[]', 1, 3, '', '', ?1),
         ('key_nod_mac', 'node-macmini', 'node', 'macmini', 'ahub_nod_mac', 'sha_nod_mac', '[]', '[]', 0, 1, '', '', ?1),
         ('key_nod_lin', 'node-linux-dev', 'node', 'linux-dev', 'ahub_nod_lin', 'sha_nod_lin', '[]', '[]', 0, 1, '', '', ?1),
         ('key_cli_mac', 'bot-macmini', 'client', 'macmini', 'ahub_cli_mac', 'sha_cli_mac', '["macmini"]', '[]', 0, 1, 'v1:iv:ct1', 'hooks.example.com', ?1),
         ('key_cli_lin', 'bot-linux', 'client', NULL, 'ahub_cli_lin', 'sha_cli_lin', '["linux-dev"]', '[]', 0, 1, 'v1:iv:ct2', 'hooks.example.com', ?1),
         ('key_cli_mbp', 'bot-mbp', 'client', NULL, 'ahub_cli_mbp', 'sha_cli_mbp', '["mbp"]', '[]', 0, 1, 'v1:iv:ct3', 'hooks.example.com', ?1)`
    )
    .run(now);

  // Bind pre-0013 default_notify_key_id & default_notify_events_json on nodes
  sqlite
    .prepare(
      `UPDATE nodes
       SET default_notify_key_id = 'key_cli_mac',
           default_notify_events_json = '["run_failed","native_interaction_needed"]'
       WHERE id = 'macmini'`
    )
    .run();
  sqlite
    .prepare(
      `UPDATE nodes
       SET default_notify_key_id = 'key_cli_lin',
           default_notify_events_json = ''
       WHERE id = 'linux-dev'`
    )
    .run();
  sqlite
    .prepare(
      `UPDATE nodes
       SET default_notify_key_id = 'key_cli_mbp',
           default_notify_events_json = '["run_done"]'
       WHERE id = 'mbp'`
    )
    .run();

  // Seed dangling default_notify_key_id (temporarily bypassing FK to simulate orphaned legacy data)
  sqlite.exec("PRAGMA foreign_keys = OFF;");
  sqlite
    .prepare(`UPDATE nodes SET default_notify_key_id = 'key_does_not_exist' WHERE id = 'dangling-node'`)
    .run();
  sqlite.exec("PRAGMA foreign_keys = ON;");

  // Seed pre-existing equivalent enabled bot_webhook route for mbp -> 0013 MUST skip duplicate
  sqlite
    .prepare(
      `INSERT INTO notification_routes (
         id, name, node_id, project_match, channel_kind, channel_id, event_filter_json, enabled, created_at, updated_at
       ) VALUES (
         'nrt_existing_mbp', 'Existing MBP Bot Route', 'mbp', '', 'bot_webhook', 'key_cli_mbp',
         '["run_done","run_failed"]', 1, ?1, ?1
       )`
    )
    .run(now);

  // Seed discord_apps bound to node-bound client key (tests ON DELETE CASCADE chain protection!)
  sqlite
    .prepare(
      `INSERT INTO discord_apps (
         application_id, name, public_key, bot_token_ciphertext, key_id,
         allowed_user_ids_json, command_name, enabled, created_at, updated_at
       ) VALUES (
         '100000000000000001', 'MacBot', '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff',
         'v1:iv:bot', 'key_cli_mac', '["200000000000000001"]', 'ahub', 1, ?1, ?1
       )`
    )
    .run(now);

  // Seed native_events (ON DELETE CASCADE on nodes(id)), threads, and runs
  sqlite
    .prepare(
      `INSERT INTO native_events (
         id, node_id, event_id, agent, event_kind, native_session_id, workdir,
         title, summary, source, notify_key_id, notify_status, notify_error, ack_at, created_at, updated_at
       ) VALUES (
         'evt_pre0013_1', 'macmini', 'claude:sess1:Notification:abc', 'claude', 'interaction_needed',
         'sess1', '/workspace/demo', 'Approve?', 'Run test', 'claude-hook', 'key_cli_mac', 'sent', '', NULL, ?1, ?1
       )`
    )
    .run(now);

  sqlite
    .prepare(
      `INSERT INTO threads (id, title, node_id, workdir, project_key, agent, sort_order, created_at, updated_at)
       VALUES ('thr_pre0013_1', 'Demo Thread', 'macmini', '/workspace/demo', 'demo', 'agy', 100, ?1, ?1)`
    )
    .run(now);

  sqlite
    .prepare(
      `INSERT INTO runs (
         id, thread_id, root_run_id, parent_run_id, depth, max_depth, node_id, workdir, agent,
         prompt, status, created_by_key_id, labels_json, created_at, updated_at
       ) VALUES
         ('run_pre0013_1', 'thr_pre0013_1', 'run_pre0013_1', NULL, 0, 1, 'macmini', '/workspace/demo', 'agy',
          'Check health', 'done', 'key_cli_mac', '{"env":"prod"}', ?1, ?1),
         ('run_pre0013_2', 'thr_pre0013_1', 'run_pre0013_1', 'run_pre0013_1', 1, 1, 'macmini', '/workspace/demo', 'agy',
          'Follow-up child', 'waiting', 'key_cli_mac', '{}', ?1, ?1)`
    )
    .run(now);

  sqlite
    .prepare(
      `INSERT INTO run_events (run_id, seq, kind, payload_json, created_at)
       VALUES ('run_pre0013_1', 1, 'status', '{"status":"done"}', ?1)`
    )
    .run(now);

  sqlite
    .prepare(
      `INSERT INTO run_dependencies (run_id, depends_on_run_id, created_at)
       VALUES ('run_pre0013_2', 'run_pre0013_1', ?1)`
    )
    .run(now);

  // Seed historical notification_deliveries with retired route_mode ('node_default', 'global_legacy')
  sqlite
    .prepare(
      `INSERT INTO notification_deliveries (
         id, source_kind, source_id, trigger_event, node_id, channel_kind, channel_id,
         channel_label, target_host, route_mode, status, attempts, http_status,
         error_code, error_message, sent_at, created_at, updated_at
       ) VALUES
         ('dlv_hist_ndef', 'run', 'run_pre0013_1', 'done', 'macmini', 'bot_webhook', 'key_cli_mac',
          'bot-macmini', 'hooks.example.com', 'node_default', 'sent', 1, 200, '', '', ?1, ?1, ?1),
         ('dlv_hist_leg', 'run', 'run_pre0013_1', 'failed', 'mbp', 'legacy_webhook', 'global_legacy',
          'global', 'legacy.example.com', 'global_legacy', 'sent', 1, 200, '', '', ?1, ?1, ?1)`
    )
    .run(now);
}

function assertPost0013Invariants(sqlite, modeLabel) {
  // 1. nodes columns rebuilt without default_notify_key_id or default_notify_events_json
  const cols = sqlite.prepare("PRAGMA table_info(nodes)").all().map((c) => c.name);
  assert.equal(cols.includes("default_notify_key_id"), false, `${modeLabel}: default_notify_key_id must be dropped`);
  assert.equal(
    cols.includes("default_notify_events_json"),
    false,
    `${modeLabel}: default_notify_events_json must be dropped`
  );
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM nodes").get().n, 4, `${modeLabel}: all 4 nodes preserved`);

  // 2. Migrated routes match deterministic ROUTE_ID_RE, custom events, fallback default events, idempotent skip & dangling guard
  const routes = sqlite.prepare("SELECT * FROM notification_routes ORDER BY node_id ASC, id ASC").all();
  assert.equal(routes.length, 3, `${modeLabel}: expected 2 migrated + 1 existing route`);

  const macRoute = routes.find((r) => r.node_id === "macmini");
  assert.ok(macRoute, `${modeLabel}: macmini route created`);
  assert.match(macRoute.id, ROUTE_ID_RE, `${modeLabel}: macmini migrated route ID matches ROUTE_ID_RE`);
  assert.equal(macRoute.channel_kind, "bot_webhook");
  assert.equal(macRoute.channel_id, "key_cli_mac");
  assert.equal(macRoute.project_match, "");
  assert.equal(macRoute.enabled, 1);
  assert.deepEqual(JSON.parse(macRoute.event_filter_json), ["run_failed", "native_interaction_needed"]);

  const linRoute = routes.find((r) => r.node_id === "linux-dev");
  assert.ok(linRoute, `${modeLabel}: linux-dev route created`);
  assert.match(linRoute.id, ROUTE_ID_RE, `${modeLabel}: hyphenated node migrated route ID matches ROUTE_ID_RE`);
  assert.equal(linRoute.channel_kind, "bot_webhook");
  assert.equal(linRoute.channel_id, "key_cli_lin");
  assert.deepEqual(JSON.parse(linRoute.event_filter_json), [
    "run_needs_approval",
    "run_failed",
    "run_done",
    "run_cancelled"
  ]);

  const mbpRoutes = routes.filter((r) => r.node_id === "mbp");
  assert.equal(mbpRoutes.length, 1, `${modeLabel}: mbp existing equivalent route must not be duplicated`);
  assert.equal(mbpRoutes[0].id, "nrt_existing_mbp");

  const danglingRoutes = routes.filter((r) => r.node_id === "dangling-node");
  assert.equal(danglingRoutes.length, 0, `${modeLabel}: dangling default_notify_key_id must be skipped`);

  // 3. ZERO data loss across ON DELETE CASCADE child tables (api_keys, discord_apps, native_events, threads, runs)
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM api_keys").get().n, 6, `${modeLabel}: all 6 api_keys intact`);
  assert.equal(
    sqlite.prepare("SELECT bound_node_id FROM api_keys WHERE id = 'key_nod_mac'").get().bound_node_id,
    "macmini"
  );
  assert.equal(
    sqlite.prepare("SELECT bound_node_id FROM api_keys WHERE id = 'key_cli_mac'").get().bound_node_id,
    "macmini"
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM discord_apps").get().n,
    1,
    `${modeLabel}: discord_apps preserved`
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM native_events").get().n,
    1,
    `${modeLabel}: native_events preserved`
  );
  const neIndexes = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'native_events' AND name LIKE 'idx_%'")
    .all()
    .map((r) => r.name)
    .sort();
  assert.deepEqual(neIndexes, [
    "idx_native_events_created",
    "idx_native_events_node_created",
    "idx_native_events_session"
  ]);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM threads").get().n, 1, `${modeLabel}: threads preserved`);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM runs").get().n, 2, `${modeLabel}: parent+child runs preserved`);
  assert.equal(
    sqlite.prepare("SELECT labels_json FROM runs WHERE id = 'run_pre0013_1'").get().labels_json,
    '{"env":"prod"}'
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM run_events").get().n,
    1,
    `${modeLabel}: run_events preserved`
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM run_dependencies").get().n,
    1,
    `${modeLabel}: run_dependencies preserved`
  );
  const runIndexes = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'runs' AND name LIKE 'idx_%'")
    .all()
    .map((r) => r.name)
    .sort();
  assert.deepEqual(runIndexes, [
    "idx_runs_active_lease",
    "idx_runs_board_topic",
    "idx_runs_node_status_priority",
    "idx_runs_plan",
    "idx_runs_root",
    "idx_runs_thread_created",
    "idx_runs_waiting_schedule"
  ]);

  // 4. Historical notification_deliveries rows with retired route_mode remain intact read-only
  const histRows = sqlite
    .prepare("SELECT id, route_mode, status FROM notification_deliveries ORDER BY id ASC")
    .all()
    .map((r) => ({ ...r }));
  assert.deepEqual(histRows, [
    { id: "dlv_hist_leg", route_mode: "global_legacy", status: "sent" },
    { id: "dlv_hist_ndef", route_mode: "node_default", status: "sent" }
  ]);

  // 5. No temporary migration staging tables left behind
  const tempTables = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '_m0013_%'")
    .all();
  assert.equal(tempTables.length, 0, `${modeLabel}: staging tables cleaned up`);

  // 6. PRAGMA foreign_key_check returns zero violations
  const fkViolations = sqlite.prepare("PRAGMA foreign_key_check").all();
  assert.deepEqual(fkViolations, [], `${modeLabel}: foreign_key_check must return 0 violations`);
}

test("Migration 0013 migrates default_notify_* idempotently and rebuilds nodes without FK/CASCADE loss (direct mode)", () => {
  const sqlite = createPre0013Db();
  seedPre0013Fixtures(sqlite);

  sqlite.exec(loadMigrationSql("0013_retire_node_default_notify.sql"));
  assertPost0013Invariants(sqlite, "direct");
});

test("Migration 0013 succeeds inside an active transaction with PRAGMA foreign_keys = ON (Cloudflare D1 emulation)", () => {
  const sqlite = createPre0013Db();
  seedPre0013Fixtures(sqlite);

  // D1 wraps each migration file in a transaction where PRAGMA foreign_keys = OFF is a no-op!
  sqlite.exec("BEGIN;");
  sqlite.exec(loadMigrationSql("0013_retire_node_default_notify.sql"));
  sqlite.exec("COMMIT;");

  assertPost0013Invariants(sqlite, "d1-transactional");
});
