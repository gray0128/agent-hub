PRAGMA foreign_keys = OFF;
PRAGMA defer_foreign_keys = ON;

-- 1. Idempotently migrate existing node default Bot bindings into notification_routes
--    using deterministic ROUTE_ID_RE-compliant IDs (^nrt_[A-Za-z0-9]+$).
INSERT OR IGNORE INTO notification_routes (
  id, name, node_id, project_match, channel_kind, channel_id,
  event_filter_json, enabled, created_at, updated_at
)
SELECT
  'nrt_mig' || lower(hex(CAST(n.id AS BLOB))),
  'Migrated default route (' || n.id || ')',
  n.id,
  '',
  'bot_webhook',
  n.default_notify_key_id,
  COALESCE(
    NULLIF(trim(n.default_notify_events_json), ''),
    '["run_needs_approval","run_failed","run_done","run_cancelled"]'
  ),
  1,
  n.updated_at,
  n.updated_at
FROM nodes n
WHERE n.default_notify_key_id IS NOT NULL
  AND trim(n.default_notify_key_id) != ''
  AND EXISTS (
    SELECT 1
    FROM api_keys k
    WHERE k.id = n.default_notify_key_id
  )
  AND NOT EXISTS (
    SELECT 1
    FROM notification_routes r
    WHERE r.node_id = n.id
      AND r.project_match = ''
      AND r.channel_kind = 'bot_webhook'
      AND r.channel_id = n.default_notify_key_id
      AND r.enabled = 1
  );

-- 2. Detach / back up all child tables referencing nodes(id) in topological leaf-to-parent order.
--    Cloudflare D1 executes each migration inside a transaction where PRAGMA foreign_keys = OFF
--    is a no-op; dropping nodes while any table still references nodes(id) either cascades
--    deletions (api_keys, native_events) or fails COMMIT via SQLite deferred FK counters
--    (threads, runs). Backing up and restoring the closed FK subgraph guarantees zero data loss
--    and 0 FK violations in both direct SQLite and transactional Cloudflare D1 execution.

CREATE TABLE _m0013_api_key_bound_nodes (
  key_id TEXT PRIMARY KEY,
  bound_node_id TEXT NOT NULL
);

INSERT INTO _m0013_api_key_bound_nodes (key_id, bound_node_id)
SELECT id, bound_node_id
FROM api_keys
WHERE bound_node_id IS NOT NULL;

UPDATE api_keys
SET bound_node_id = NULL
WHERE bound_node_id IS NOT NULL;

CREATE TABLE _m0013_run_dependencies_backup (
  run_id TEXT NOT NULL,
  depends_on_run_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, depends_on_run_id)
);

INSERT INTO _m0013_run_dependencies_backup (run_id, depends_on_run_id, created_at)
SELECT run_id, depends_on_run_id, created_at
FROM run_dependencies;

DROP TABLE run_dependencies;

CREATE TABLE _m0013_run_events_backup (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

INSERT INTO _m0013_run_events_backup (id, run_id, seq, kind, payload_json, created_at)
SELECT id, run_id, seq, kind, payload_json, created_at
FROM run_events;

DROP TABLE run_events;

CREATE TABLE _m0013_runs_backup (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  root_run_id TEXT NOT NULL,
  parent_run_id TEXT,
  depth INTEGER NOT NULL,
  max_depth INTEGER NOT NULL,
  node_id TEXT NOT NULL,
  workdir TEXT NOT NULL,
  agent TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT NOT NULL,
  sandbox INTEGER NOT NULL,
  timeout_sec INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  priority_order REAL NOT NULL,
  idempotency_key TEXT,
  created_by_key_id TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  resolved_model TEXT NOT NULL,
  resolved_effort TEXT NOT NULL,
  native_session_id TEXT,
  remote_control_url TEXT NOT NULL,
  summary TEXT NOT NULL,
  output_md TEXT NOT NULL,
  output_bytes INTEGER NOT NULL,
  artifact_r2_key TEXT NOT NULL,
  error_code TEXT NOT NULL,
  error_message TEXT NOT NULL,
  notify_policy_json TEXT NOT NULL,
  notify_status TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  duration_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  plan_id TEXT,
  plan_key TEXT,
  scheduled_at TEXT,
  retry_of_run_id TEXT,
  actor_profile TEXT NOT NULL,
  board_topic_id TEXT,
  labels_json TEXT NOT NULL,
  result_schema_json TEXT,
  result_json TEXT
);

INSERT INTO _m0013_runs_backup (
  id, thread_id, root_run_id, parent_run_id, depth, max_depth, node_id, workdir, agent,
  model, effort, sandbox, timeout_sec, prompt, status, priority_order, idempotency_key,
  created_by_key_id, lease_owner, lease_expires_at, resolved_model, resolved_effort,
  native_session_id, remote_control_url, summary, output_md, output_bytes, artifact_r2_key,
  error_code, error_message, notify_policy_json, notify_status, started_at, finished_at,
  duration_ms, created_at, updated_at, plan_id, plan_key, scheduled_at, retry_of_run_id,
  actor_profile, board_topic_id, labels_json, result_schema_json, result_json
)
SELECT
  id, thread_id, root_run_id, parent_run_id, depth, max_depth, node_id, workdir, agent,
  model, effort, sandbox, timeout_sec, prompt, status, priority_order, idempotency_key,
  created_by_key_id, lease_owner, lease_expires_at, resolved_model, resolved_effort,
  native_session_id, remote_control_url, summary, output_md, output_bytes, artifact_r2_key,
  error_code, error_message, notify_policy_json, notify_status, started_at, finished_at,
  duration_ms, created_at, updated_at, plan_id, plan_key, scheduled_at, retry_of_run_id,
  actor_profile, board_topic_id, labels_json, result_schema_json, result_json
FROM runs;

DROP TABLE runs;

CREATE TABLE _m0013_threads_backup (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  node_id TEXT NOT NULL,
  workdir TEXT NOT NULL,
  project_key TEXT NOT NULL,
  agent TEXT NOT NULL,
  native_session_id TEXT,
  status TEXT NOT NULL,
  pinned INTEGER NOT NULL,
  sort_order REAL NOT NULL,
  last_run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO _m0013_threads_backup (
  id, title, node_id, workdir, project_key, agent, native_session_id,
  status, pinned, sort_order, last_run_id, created_at, updated_at
)
SELECT
  id, title, node_id, workdir, project_key, agent, native_session_id,
  status, pinned, sort_order, last_run_id, created_at, updated_at
FROM threads;

DROP TABLE threads;

CREATE TABLE _m0013_native_events_backup (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  event_kind TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  workdir TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  source TEXT NOT NULL,
  notify_key_id TEXT,
  notify_status TEXT NOT NULL,
  notify_error TEXT NOT NULL,
  ack_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO _m0013_native_events_backup (
  id, node_id, event_id, agent, event_kind, native_session_id, workdir,
  title, summary, source, notify_key_id, notify_status, notify_error,
  ack_at, created_at, updated_at
)
SELECT
  id, node_id, event_id, agent, event_kind, native_session_id, workdir,
  title, summary, source, notify_key_id, notify_status, notify_error,
  ack_at, created_at, updated_at
FROM native_events;

DROP TABLE native_events;

-- 3. Rebuild nodes table without default_notify_key_id and default_notify_events_json
CREATE TABLE nodes_v2 (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  os TEXT NOT NULL DEFAULT '',
  arch TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '',
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  workspaces_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'offline'
    CHECK (status IN ('online', 'offline', 'draining')),
  max_concurrency INTEGER NOT NULL DEFAULT 4 CHECK (max_concurrency >= 1 AND max_concurrency <= 16),
  active_runs_count INTEGER NOT NULL DEFAULT 0 CHECK (active_runs_count >= 0),
  last_seen_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO nodes_v2 (
  id, display_name, os, arch, version, capabilities_json, workspaces_json,
  status, max_concurrency, active_runs_count, last_seen_at, created_at, updated_at
)
SELECT
  id, display_name, os, arch, version, capabilities_json, workspaces_json,
  status, max_concurrency, active_runs_count, last_seen_at, created_at, updated_at
FROM nodes;

DROP TABLE nodes;
ALTER TABLE nodes_v2 RENAME TO nodes;

-- 4. Restore threads, runs, run_events, run_dependencies, native_events, and all indexes
CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  node_id TEXT NOT NULL REFERENCES nodes(id),
  workdir TEXT NOT NULL,
  project_key TEXT NOT NULL,
  agent TEXT NOT NULL CHECK (agent IN ('agy', 'pi', 'omp', 'codex', 'claude')),
  native_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  sort_order REAL NOT NULL DEFAULT 0,
  last_run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO threads (
  id, title, node_id, workdir, project_key, agent, native_session_id,
  status, pinned, sort_order, last_run_id, created_at, updated_at
)
SELECT
  id, title, node_id, workdir, project_key, agent, native_session_id,
  status, pinned, sort_order, last_run_id, created_at, updated_at
FROM _m0013_threads_backup;

DROP TABLE _m0013_threads_backup;

CREATE INDEX IF NOT EXISTS idx_threads_node_updated
  ON threads (node_id, pinned DESC, sort_order ASC, updated_at DESC);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  root_run_id TEXT NOT NULL,
  parent_run_id TEXT REFERENCES runs(id),
  depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0),
  max_depth INTEGER NOT NULL DEFAULT 1 CHECK (max_depth >= 0 AND max_depth <= 3),
  node_id TEXT NOT NULL REFERENCES nodes(id),
  workdir TEXT NOT NULL,
  agent TEXT NOT NULL CHECK (agent IN ('agy', 'pi', 'omp', 'codex', 'claude')),
  model TEXT NOT NULL DEFAULT '',
  effort TEXT NOT NULL DEFAULT '',
  sandbox INTEGER NOT NULL DEFAULT 1 CHECK (sandbox IN (0, 1)),
  timeout_sec INTEGER NOT NULL DEFAULT 900 CHECK (timeout_sec >= 10 AND timeout_sec <= 7200),
  prompt TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('waiting', 'queued', 'claimed', 'running', 'needs_approval', 'done', 'failed', 'cancelled')),
  priority_order REAL NOT NULL DEFAULT 0,
  idempotency_key TEXT UNIQUE,
  created_by_key_id TEXT REFERENCES api_keys(id),
  lease_owner TEXT,
  lease_expires_at TEXT,
  resolved_model TEXT NOT NULL DEFAULT '',
  resolved_effort TEXT NOT NULL DEFAULT '',
  native_session_id TEXT,
  remote_control_url TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  output_md TEXT NOT NULL DEFAULT '',
  output_bytes INTEGER NOT NULL DEFAULT 0 CHECK (output_bytes >= 0),
  artifact_r2_key TEXT NOT NULL DEFAULT '',
  error_code TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  notify_policy_json TEXT NOT NULL DEFAULT '{}',
  notify_status TEXT NOT NULL DEFAULT 'none'
    CHECK (notify_status IN ('none', 'queued', 'sent', 'failed')),
  started_at TEXT,
  finished_at TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  plan_id TEXT,
  plan_key TEXT,
  scheduled_at TEXT,
  retry_of_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  actor_profile TEXT NOT NULL DEFAULT '',
  board_topic_id TEXT REFERENCES board_topics(id) ON DELETE SET NULL,
  labels_json TEXT NOT NULL DEFAULT '{}',
  result_schema_json TEXT,
  result_json TEXT
);

INSERT INTO runs (
  id, thread_id, root_run_id, parent_run_id, depth, max_depth, node_id, workdir, agent,
  model, effort, sandbox, timeout_sec, prompt, status, priority_order, idempotency_key,
  created_by_key_id, lease_owner, lease_expires_at, resolved_model, resolved_effort,
  native_session_id, remote_control_url, summary, output_md, output_bytes, artifact_r2_key,
  error_code, error_message, notify_policy_json, notify_status, started_at, finished_at,
  duration_ms, created_at, updated_at, plan_id, plan_key, scheduled_at, retry_of_run_id,
  actor_profile, board_topic_id, labels_json, result_schema_json, result_json
)
SELECT
  id, thread_id, root_run_id, parent_run_id, depth, max_depth, node_id, workdir, agent,
  model, effort, sandbox, timeout_sec, prompt, status, priority_order, idempotency_key,
  created_by_key_id, lease_owner, lease_expires_at, resolved_model, resolved_effort,
  native_session_id, remote_control_url, summary, output_md, output_bytes, artifact_r2_key,
  error_code, error_message, notify_policy_json, notify_status, started_at, finished_at,
  duration_ms, created_at, updated_at, plan_id, plan_key, scheduled_at, retry_of_run_id,
  actor_profile, board_topic_id, labels_json, result_schema_json, result_json
FROM _m0013_runs_backup
ORDER BY depth ASC, created_at ASC, id ASC;

DROP TABLE _m0013_runs_backup;

CREATE INDEX IF NOT EXISTS idx_runs_node_status_priority
  ON runs (node_id, status, priority_order ASC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_runs_thread_created
  ON runs (thread_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_runs_root
  ON runs (root_run_id);

CREATE INDEX IF NOT EXISTS idx_runs_active_lease
  ON runs (status, lease_expires_at)
  WHERE status IN ('claimed', 'running', 'needs_approval');

CREATE INDEX IF NOT EXISTS idx_runs_waiting_schedule
  ON runs (scheduled_at ASC)
  WHERE status = 'waiting' AND scheduled_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_runs_plan
  ON runs (plan_id)
  WHERE plan_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_runs_board_topic
  ON runs (board_topic_id)
  WHERE board_topic_id IS NOT NULL;

CREATE TABLE run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  kind TEXT NOT NULL
    CHECK (kind IN ('status', 'tool_use', 'turn_end', 'approval_needed', 'stderr_warn', 'system')),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (run_id, seq)
);

INSERT INTO run_events (id, run_id, seq, kind, payload_json, created_at)
SELECT id, run_id, seq, kind, payload_json, created_at
FROM _m0013_run_events_backup;

DROP TABLE _m0013_run_events_backup;

CREATE TABLE run_dependencies (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  depends_on_run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, depends_on_run_id),
  CHECK (run_id != depends_on_run_id)
);

INSERT INTO run_dependencies (run_id, depends_on_run_id, created_at)
SELECT run_id, depends_on_run_id, created_at
FROM _m0013_run_dependencies_backup;

DROP TABLE _m0013_run_dependencies_backup;

CREATE INDEX IF NOT EXISTS idx_run_dependencies_dep
  ON run_dependencies (depends_on_run_id, run_id);

CREATE TABLE native_events (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  agent TEXT NOT NULL CHECK (agent IN ('agy', 'pi', 'omp', 'codex', 'claude', 'grok')),
  event_kind TEXT NOT NULL CHECK (event_kind IN ('interaction_needed', 'turn_summary', 'progress')),
  native_session_id TEXT NOT NULL DEFAULT '',
  workdir TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  notify_key_id TEXT REFERENCES api_keys(id) ON DELETE SET NULL,
  notify_status TEXT NOT NULL DEFAULT 'none'
    CHECK (notify_status IN ('none', 'queued', 'sent', 'partial', 'failed', 'skipped')),
  notify_error TEXT NOT NULL DEFAULT '',
  ack_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (node_id, event_id)
);

INSERT INTO native_events (
  id, node_id, event_id, agent, event_kind, native_session_id, workdir,
  title, summary, source, notify_key_id, notify_status, notify_error,
  ack_at, created_at, updated_at
)
SELECT
  id, node_id, event_id, agent, event_kind, native_session_id, workdir,
  title, summary, source, notify_key_id, notify_status, notify_error,
  ack_at, created_at, updated_at
FROM _m0013_native_events_backup;

DROP TABLE _m0013_native_events_backup;

CREATE INDEX IF NOT EXISTS idx_native_events_created
  ON native_events (created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_native_events_node_created
  ON native_events (node_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_native_events_session
  ON native_events (node_id, agent, native_session_id, created_at DESC)
  WHERE native_session_id != '';

-- 5. Restore api_keys.bound_node_id bindings
UPDATE api_keys
SET bound_node_id = (
  SELECT b.bound_node_id
  FROM _m0013_api_key_bound_nodes b
  WHERE b.key_id = api_keys.id
)
WHERE EXISTS (
  SELECT 1
  FROM _m0013_api_key_bound_nodes b
  WHERE b.key_id = api_keys.id
);

DROP TABLE _m0013_api_key_bound_nodes;

PRAGMA foreign_keys = ON;
PRAGMA foreign_key_check;
