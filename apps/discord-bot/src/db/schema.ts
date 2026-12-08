import { DatabaseSync } from "node:sqlite";

export const BOT_STATE_SCHEMA_VERSION = 1;

export const BOT_STATE_DDL = `
CREATE TABLE IF NOT EXISTS bot_threads (
  discord_channel_id TEXT PRIMARY KEY,
  guild_id TEXT,
  parent_channel_id TEXT,
  pi_conversation_id TEXT NOT NULL UNIQUE,
  owner_user_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'chat'
    CHECK (kind IN ('chat', 'routine')),
  routine_id TEXT,
  model_provider TEXT,
  model_id TEXT,
  thinking_level TEXT,
  last_discord_message_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bot_threads_routine
  ON bot_threads (routine_id) WHERE routine_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS bot_run_watches (
  ahub_run_id TEXT PRIMARY KEY,
  pi_task_id TEXT NOT NULL,
  pi_conversation_id TEXT NOT NULL,
  discord_channel_id TEXT NOT NULL,
  signal_key TEXT NOT NULL,
  poll_attempt INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'watching'
    CHECK (status IN ('watching', 'settled', 'detached', 'timed_out')),
  last_hub_status TEXT NOT NULL DEFAULT 'queued',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bot_run_watches_active
  ON bot_run_watches (status, updated_at) WHERE status = 'watching';

CREATE TABLE IF NOT EXISTS bot_approvals (
  approval_id TEXT PRIMARY KEY,
  pi_task_id TEXT NOT NULL,
  pi_conversation_id TEXT NOT NULL,
  signal_key TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  requester_user_id TEXT NOT NULL,
  discord_channel_id TEXT NOT NULL,
  discord_message_id TEXT,
  summary_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  resolved_by_user_id TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_bot_approvals_pending
  ON bot_approvals (status, expires_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS bot_routines (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  cron_expr TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  prompt TEXT NOT NULL,
  target_channel_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  policy TEXT NOT NULL DEFAULT 'read_only'
    CHECK (policy IN ('read_only', 'pinned_dispatch')),
  pinned_node_id TEXT,
  pinned_workdir TEXT,
  pinned_agent TEXT,
  model_provider TEXT,
  model_id TEXT,
  thinking_level TEXT,
  missed_policy TEXT NOT NULL DEFAULT 'skip'
    CHECK (missed_policy IN ('skip', 'catch_up_once')),
  created_by_user_id TEXT NOT NULL,
  last_slot_key TEXT,
  last_run_at TEXT,
  last_status TEXT CHECK (last_status IS NULL OR last_status IN ('running', 'ok', 'failed', 'skipped')),
  next_run_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_routine_runs (
  id TEXT PRIMARY KEY,
  routine_id TEXT NOT NULL REFERENCES bot_routines(id) ON DELETE CASCADE,
  slot_key TEXT NOT NULL,
  pi_conversation_id TEXT NOT NULL,
  pi_submission_id TEXT,
  discord_message_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'ok', 'failed', 'skipped')),
  error_message TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (routine_id, slot_key)
);
`;

export function openBotStateDatabase(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");

  const row = db.prepare("PRAGMA user_version;").get() as { user_version?: number } | undefined;
  const currentVersion = Number(row?.user_version ?? 0);

  if (currentVersion > BOT_STATE_SCHEMA_VERSION) {
    db.close();
    throw new Error(
      `Unsupported bot-state schema version ${currentVersion} (expected <= ${BOT_STATE_SCHEMA_VERSION})`
    );
  }

  if (currentVersion === 0) {
    db.exec("BEGIN IMMEDIATE;");
    try {
      db.exec(BOT_STATE_DDL);
      db.exec(`PRAGMA user_version = ${BOT_STATE_SCHEMA_VERSION};`);
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      db.close();
      throw err;
    }
  }

  return db;
}
