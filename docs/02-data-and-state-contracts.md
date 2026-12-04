# 02 D1 数据模型与状态机契约

本文档定义 `agent-hub` 在 Cloudflare D1（SQLite）中的唯一事实源表结构、任务状态迁移约束、Compare-And-Swap（CAS）并发守卫、租约超时回收规则以及同机按工作区目录（`workdir`）的并发隔离契约。

## 1. D1 SQLite 初始迁移（`migrations/0001_init.sql`）

以下 DDL 可直接作为首版数据库迁移脚本执行：

```sql
PRAGMA foreign_keys = ON;

-- 1. 工作节点注册表
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,                              -- 节点短标识，如 macmini / mbp / linux-dev
  display_name TEXT NOT NULL,
  os TEXT NOT NULL DEFAULT '',                      -- darwin / linux / windows
  arch TEXT NOT NULL DEFAULT '',                    -- arm64 / amd64
  version TEXT NOT NULL DEFAULT '',                 -- ahub 二进制版本号
  capabilities_json TEXT NOT NULL DEFAULT '{}',     -- 可用 agent、实时模型目录与推理档位能力
  workspaces_json TEXT NOT NULL DEFAULT '[]',       -- 已发现工作区 [{key, path, default_branch}]
  status TEXT NOT NULL DEFAULT 'offline'
    CHECK (status IN ('online', 'offline', 'draining')),
  max_concurrency INTEGER NOT NULL DEFAULT 4 CHECK (max_concurrency >= 1 AND max_concurrency <= 16),
  active_runs_count INTEGER NOT NULL DEFAULT 0 CHECK (active_runs_count >= 0),
  default_notify_key_id TEXT REFERENCES api_keys(id) ON DELETE SET NULL, -- 历史列（migrations/0004 新增，已在 migrations/0013 重建表退役，见 §1.8）
  last_seen_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 2. 三级鉴权凭证表（仅保存 SHA-256 摘要，绝不存明文；多 Bot Webhook 配置经 AES-256-GCM 密文落库）
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,                              -- key_<ulid>
  name TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('admin', 'client', 'node')),
  bound_node_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,
  key_prefix TEXT NOT NULL,                         -- 展示前缀，如 ahub_cli_7f3a
  key_sha256 TEXT NOT NULL UNIQUE,                  -- 64 位小写十六进制 SHA-256
  allowed_nodes_json TEXT NOT NULL DEFAULT '[]',    -- 空数组表示允许全部在线节点
  allow_unsandboxed INTEGER NOT NULL DEFAULT 0 CHECK (allow_unsandboxed IN (0, 1)),
  max_depth_limit INTEGER NOT NULL DEFAULT 1 CHECK (max_depth_limit >= 0 AND max_depth_limit <= 3),
  notify_webhook_ciphertext TEXT NOT NULL DEFAULT '', -- client Key 专属 Webhook URL/Key 密文（AES-256-GCM，`v1`/`v2` 双版本密钥环，见 §1.8.1）
  notify_webhook_host TEXT NOT NULL DEFAULT '',       -- 脱敏 Webhook 目标主机名（如 hooks.x.ai），仅用于控制台展示
  revoked_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL
);

-- 3. 会话线程表（物理绑定 node_id + workdir + agent + native_session_id）
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,                              -- thr_<ulid>
  title TEXT NOT NULL,
  node_id TEXT NOT NULL REFERENCES nodes(id),
  workdir TEXT NOT NULL,                            -- 节点本地规范化绝对路径
  project_key TEXT NOT NULL,                        -- 短名，如 dds / memctl
  agent TEXT NOT NULL CHECK (agent IN ('agy', 'pi', 'omp', 'codex', 'claude')), -- 已在 migrations/0014 松绑为 SQLite GLOB 约束，见 §1.9
  native_session_id TEXT,                           -- 底层 Agent 会话 UUID，首轮成功后回填
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  sort_order REAL NOT NULL DEFAULT 0,               -- 供左栏拖拽置顶排序
  last_run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 4. 单轮执行任务表
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,                              -- run_<ulid>
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  root_run_id TEXT NOT NULL,                        -- 顶级任务 ID（root 本身等于自身 id）
  parent_run_id TEXT REFERENCES runs(id),           -- 直接父任务 ID，入口任务为 NULL
  depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0),
  max_depth INTEGER NOT NULL DEFAULT 1 CHECK (max_depth >= 0 AND max_depth <= 3),
  node_id TEXT NOT NULL REFERENCES nodes(id),
  workdir TEXT NOT NULL,
  agent TEXT NOT NULL CHECK (agent IN ('agy', 'pi', 'omp', 'codex', 'claude')), -- 已在 migrations/0014 松绑为 SQLite GLOB 约束，见 §1.9
  model TEXT NOT NULL DEFAULT '',                   -- 请求指定的模型简称或全名
  effort TEXT NOT NULL DEFAULT '',                  -- off / minimal / low / medium / high / xhigh / max / ultra / auto
  sandbox INTEGER NOT NULL DEFAULT 1 CHECK (sandbox IN (0, 1)),
  timeout_sec INTEGER NOT NULL DEFAULT 900 CHECK (timeout_sec >= 10 AND timeout_sec <= 7200),
  prompt TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'claimed', 'running', 'needs_approval', 'done', 'failed', 'cancelled')),
  priority_order REAL NOT NULL DEFAULT 0,           -- 越小越优先，支持队列内拖拽重排
  idempotency_key TEXT UNIQUE,
  created_by_key_id TEXT REFERENCES api_keys(id),
  lease_owner TEXT,
  lease_expires_at TEXT,
  resolved_model TEXT NOT NULL DEFAULT '',          -- 底层 Agent 实际命中模型
  resolved_effort TEXT NOT NULL DEFAULT '',         -- 底层 Agent 实际思考强度
  native_session_id TEXT,
  remote_control_url TEXT NOT NULL DEFAULT '',      -- agy 触发人工审批时返回
  summary TEXT NOT NULL DEFAULT '',                 -- 截断摘要（供看板与 Webhook）
  output_md TEXT NOT NULL DEFAULT '',               -- 完整 Markdown 输出（单列 <= 900 KB）
  output_bytes INTEGER NOT NULL DEFAULT 0 CHECK (output_bytes >= 0),
  artifact_r2_key TEXT NOT NULL DEFAULT '',         -- 预留超大产物对象存储键
  error_code TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  notify_policy_json TEXT NOT NULL DEFAULT '{}',    -- 如 {"target":"grok"}
  notify_status TEXT NOT NULL DEFAULT 'none'
    CHECK (notify_status IN ('none', 'queued', 'sent', 'failed')),
  started_at TEXT,
  finished_at TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 5. 实时执行事件流表
CREATE TABLE IF NOT EXISTS run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  kind TEXT NOT NULL
    CHECK (kind IN ('status', 'tool_use', 'turn_end', 'approval_needed', 'stderr_warn', 'system')),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (run_id, seq)
);

-- 核心查询与调度索引
CREATE INDEX IF NOT EXISTS idx_runs_node_status_priority
  ON runs (node_id, status, priority_order ASC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_runs_thread_created
  ON runs (thread_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_runs_root
  ON runs (root_run_id);

CREATE INDEX IF NOT EXISTS idx_runs_active_lease
  ON runs (status, lease_expires_at)
  WHERE status IN ('claimed', 'running', 'needs_approval');
-- 注：`migrations/0003_needs_approval_lease_index.sql` 已将 `needs_approval` 纳入活跃租约部分索引。

CREATE INDEX IF NOT EXISTS idx_threads_node_updated
  ON threads (node_id, pinned DESC, sort_order ASC, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_api_keys_scope_node
  ON api_keys (scope, bound_node_id)
  WHERE revoked_at IS NULL;

-- 6. 节点原生 Agent 事件幂等记录表（migrations/0004_node_default_notify_and_native_events.sql & 0005_native_events_allow_grok.sql）
CREATE TABLE IF NOT EXISTS native_events (
  id TEXT PRIMARY KEY,                              -- evt_<ulid>
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,                           -- 幂等去重键（由官方 Hook / 调用端生成）
  agent TEXT NOT NULL CHECK (agent IN ('agy', 'pi', 'omp', 'codex', 'claude', 'grok')), -- 已在 migrations/0014 松绑为 SQLite GLOB 约束，见 §1.9
  event_kind TEXT NOT NULL CHECK (event_kind IN ('interaction_needed', 'turn_summary')),
  native_session_id TEXT NOT NULL DEFAULT '',
  workdir TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',                  -- claude-hook / codebuddy-hook / codex-notify / agy-hook / pi-ext / omp-ext / grok-hook / cli
  notify_key_id TEXT REFERENCES api_keys(id) ON DELETE SET NULL,
  notify_status TEXT NOT NULL DEFAULT 'none'
    CHECK (notify_status IN ('none', 'queued', 'sent', 'failed', 'skipped')),
  notify_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (node_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_native_events_node_created
  ON native_events (node_id, created_at DESC);
```

### 1.1 原生活动扩展与多渠道投递账本迁移（`migrations/0006_native_activity_and_web_push.sql`）

为在不破坏 `0001`–`0005` 既有兼容性前提下引入 `progress` 事件、人工确认 `ack_at`、浏览器 Web Push 订阅表与多渠道投递明细账本，`0006` 迁移按如下 DDL 演进：

```sql
PRAGMA foreign_keys = ON;

-- 1. 重建 native_events：扩展 event_kind 支持 'progress'，新增人工确认时间 ack_at 与多通道聚合状态 'partial'
CREATE TABLE native_events_v2 (
  id TEXT PRIMARY KEY,                              -- evt_<ulid>
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,                           -- (node_id, event_id) 幂等键
  agent TEXT NOT NULL CHECK (agent IN ('agy', 'pi', 'omp', 'codex', 'claude', 'grok')), -- 已在 migrations/0014 松绑为 SQLite GLOB 约束，见 §1.9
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
  ack_at TEXT,                                      -- 人工在控制台点击「标记已处理」的 RFC 3339 UTC 时间
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (node_id, event_id)
);

INSERT INTO native_events_v2 (
  id, node_id, event_id, agent, event_kind, native_session_id, workdir,
  title, summary, source, notify_key_id, notify_status, notify_error,
  ack_at, created_at, updated_at
)
SELECT
  id, node_id, event_id, agent, event_kind, native_session_id, workdir,
  title, summary, source, notify_key_id, notify_status, notify_error,
  NULL, created_at, updated_at
FROM native_events;

DROP TABLE native_events;
ALTER TABLE native_events_v2 RENAME TO native_events;

CREATE INDEX IF NOT EXISTS idx_native_events_created
  ON native_events (created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_native_events_node_created
  ON native_events (node_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_native_events_session
  ON native_events (node_id, agent, native_session_id, created_at DESC)
  WHERE native_session_id != '';

-- 2. 浏览器 Web Push 订阅注册表（仅限 admin 作用域管理，端点与 ECDH 密钥经 AES-256-GCM 密文落库）
CREATE TABLE IF NOT EXISTS web_push_subscriptions (
  id TEXT PRIMARY KEY,                              -- wps_<ulid>
  label TEXT NOT NULL,                              -- 设备显示名，如 "MacBook Chrome" / "iPhone PWA"
  endpoint_sha256 TEXT NOT NULL UNIQUE,             -- 64 位小写十六进制 SHA-256，用于同浏览器幂等续订去重
  endpoint_host TEXT NOT NULL,                      -- 脱敏展示主机名，如 web.push.apple.com / fcm.googleapis.com
  subscription_ciphertext TEXT NOT NULL,            -- AES-256-GCM 加密的 {endpoint, keys:{p256dh, auth}}
  node_filter_json TEXT NOT NULL DEFAULT '[]',      -- 空数组表示接收全部节点；非空如 ["macmini","mbp"]
  event_filter_json TEXT NOT NULL DEFAULT '["run_needs_approval","run_failed","native_interaction_needed"]',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  last_sent_at TEXT,
  last_error_code TEXT NOT NULL DEFAULT '',
  last_error_message TEXT NOT NULL DEFAULT '',
  revoked_at TEXT,                                  -- 收到 404/410 Gone 或用户主动解绑时写入
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_web_push_active
  ON web_push_subscriptions (enabled)
  WHERE revoked_at IS NULL AND enabled = 1;

-- 3. 统一多渠道通知投递明细账本（覆盖受控 Run 与原生活动 NativeEvent）
CREATE TABLE IF NOT EXISTS notification_deliveries (
  id TEXT PRIMARY KEY,                              -- dlv_<ulid>
  source_kind TEXT NOT NULL CHECK (source_kind IN ('run', 'native_event')),
  source_id TEXT NOT NULL,                          -- run_<ulid> 或 evt_<ulid>
  trigger_event TEXT NOT NULL,                      -- needs_approval / done / failed / cancelled / interaction_needed / turn_summary / progress
  node_id TEXT NOT NULL,
  channel_kind TEXT NOT NULL CHECK (channel_kind IN ('bot_webhook', 'web_push', 'legacy_webhook')),
  channel_id TEXT NOT NULL,                         -- key_<ulid> / wps_<ulid> / 'global_legacy'
  channel_label TEXT NOT NULL,                      -- 脱敏渠道名，如 "grok-bot-macmini" / "MacBook Safari"
  target_host TEXT NOT NULL,                        -- 脱敏主机名，如 hooks.x.ai / web.push.apple.com
  route_mode TEXT NOT NULL DEFAULT 'node_default'
    CHECK (route_mode IN ('key', 'node_default', 'web_push', 'global_legacy')),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'sent', 'failed', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  http_status INTEGER,
  error_code TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (source_kind, source_id, trigger_event, channel_kind, channel_id)
);

CREATE INDEX IF NOT EXISTS idx_deliveries_source
  ON notification_deliveries (source_kind, source_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_deliveries_status_updated
  ON notification_deliveries (status, updated_at DESC)
  WHERE status IN ('queued', 'failed');
```

### 1.2 节点默认通知事件过滤与投递冷却索引迁移（`migrations/0007_node_default_notify_events.sql`）

为解耦「原生活动落库观察」与「节点默认 Bot 外发打断」，并支撑非紧急通知的同会话冷却查询，`0007` 迁移按如下 DDL 演进：

```sql
PRAGMA foreign_keys = ON;

ALTER TABLE nodes
  ADD COLUMN default_notify_events_json TEXT NOT NULL
  DEFAULT '["run_needs_approval","run_failed","run_done","run_cancelled","native_interaction_needed","native_turn_summary","native_progress"]';

CREATE INDEX IF NOT EXISTS idx_deliveries_channel_sent
  ON notification_deliveries (source_kind, channel_kind, channel_id, sent_at DESC)
  WHERE status = 'sent';
```

### 1.3 跨机协同板与双向问答迁移（`migrations/0008_board_coordination_and_questions.sql`）

为在不修改 `threads` / `runs` 既有受控执行域的前提下引入跨机协同主题板、结构化交接、双向阻塞问答与增量事件游标（RFC-0001 Slice 1a），`0008` 迁移按如下 DDL 演进：

```sql
PRAGMA foreign_keys = ON;

-- 1. 扩展 api_keys：支持 client Key 按频道前缀做 Fail-Closed 协同板授权（默认空数组表示拒绝访问协同板）
ALTER TABLE api_keys
  ADD COLUMN allowed_board_prefixes_json TEXT NOT NULL DEFAULT '[]';

-- 2. 跨机共享协同主题表（5 态生命周期 + 排序键）
CREATE TABLE IF NOT EXISTS board_topics (
  id TEXT PRIMARY KEY,                              -- top_<ulid>
  channel TEXT NOT NULL,                            -- 路径式频道，如 proj/demo、ops/fleet（^[a-z0-9][a-z0-9_-]*(/[a-z0-9][a-z0-9_-]*)*$，1..64 字符）
  title TEXT NOT NULL,
  external_ref TEXT NOT NULL DEFAULT '',            -- 可选外部工单锚点，如 cnb:org/demo#123
  status TEXT NOT NULL DEFAULT 'todo'
    CHECK (status IN ('todo', 'in_progress', 'blocked', 'done', 'archived')),
  previous_status TEXT NOT NULL DEFAULT ''
    CHECK (previous_status IN ('', 'todo', 'in_progress')),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  sort_order REAL NOT NULL DEFAULT 0,               -- 供 Slice 1a /reorder 与 Slice 1b 看板拖拽排序（IEEE 754 中点插值）
  labels_json TEXT NOT NULL DEFAULT '{}',
  created_by_key_id TEXT REFERENCES api_keys(id) ON DELETE SET NULL,
  last_message_id TEXT NOT NULL DEFAULT '',
  last_handoff_message_id TEXT NOT NULL DEFAULT '', -- 指向最新一条 handoff 消息，供右栏交接快照零扫描读取
  last_event_cursor INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_board_topics_channel_ref
  ON board_topics (channel, external_ref)
  WHERE external_ref != '';

CREATE INDEX IF NOT EXISTS idx_board_topics_channel_status_order
  ON board_topics (channel, status, pinned DESC, sort_order ASC, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_board_topics_recent
  ON board_topics (updated_at DESC)
  WHERE status != 'archived';

-- 3. 协同消息与双向问答表
CREATE TABLE IF NOT EXISTS board_messages (
  id TEXT PRIMARY KEY,                              -- msg_<ulid>
  topic_id TEXT NOT NULL REFERENCES board_topics(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('note', 'handoff', 'question', 'answer', 'artifact')),
  reply_to_id TEXT REFERENCES board_messages(id) ON DELETE SET NULL,
  actor_scope TEXT NOT NULL CHECK (actor_scope IN ('admin', 'client')),
  actor_key_id TEXT REFERENCES api_keys(id) ON DELETE SET NULL,
  actor_profile TEXT NOT NULL DEFAULT '',           -- 如 codex-reviewer、agy-worker（^[a-z0-9][a-z0-9._@-]{0,39}$）
  source_node TEXT NOT NULL DEFAULT '',             -- 可选来源节点短名，如 macmini / mbp / linux-dev
  text_md TEXT NOT NULL DEFAULT '',                 -- 经双端对称脱敏，<= 8192 字符
  data_json TEXT NOT NULL DEFAULT '{}',             -- 结构化交接或选项元数据，经脱敏，<= 32768 UTF-8 字节
  idempotency_key TEXT UNIQUE,
  question_state TEXT NOT NULL DEFAULT ''
    CHECK (question_state IN ('', 'open', 'answered', 'expired', 'cancelled')),
  question_options_json TEXT NOT NULL DEFAULT '[]', -- 建议选项字符串数组，<= 8 项
  question_expires_at TEXT,                         -- 默认创建后 24h（允许 10m..72h），由 Cron 巡检过期
  answered_message_id TEXT REFERENCES board_messages(id) ON DELETE SET NULL,
  answered_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (topic_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_board_messages_topic_seq
  ON board_messages (topic_id, seq ASC);

CREATE INDEX IF NOT EXISTS idx_board_messages_open_questions
  ON board_messages (question_state, question_expires_at)
  WHERE kind = 'question' AND question_state = 'open';

-- 4. 单调有序协同事件日志（提供 cursor 续读与 WS 断线防漏回放）
CREATE TABLE IF NOT EXISTS board_events (
  cursor INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  topic_id TEXT NOT NULL REFERENCES board_topics(id) ON DELETE CASCADE,
  message_id TEXT REFERENCES board_messages(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'topic.created', 'topic.updated', 'message.posted',
    'question.opened', 'question.answered', 'question.expired', 'question.cancelled'
  )),
  actor_profile TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_board_events_channel_cursor
  ON board_events (channel, cursor ASC);

CREATE INDEX IF NOT EXISTS idx_board_events_topic_cursor
  ON board_events (topic_id, cursor ASC);

-- 5. 重建 notification_deliveries：扩展 source_kind 支持 'board_message'，并显式重建 0006 + 0007 全部 3 个索引
CREATE TABLE notification_deliveries_v2 (
  id TEXT PRIMARY KEY,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('run', 'native_event', 'board_message')),
  source_id TEXT NOT NULL,                          -- run_<ulid> / evt_<ulid> / msg_<ulid>
  trigger_event TEXT NOT NULL,                      -- 新增 'question_opened'
  node_id TEXT NOT NULL,                            -- board_message 无节点时写入 'board'（source_node || 'board'）
  channel_kind TEXT NOT NULL CHECK (channel_kind IN ('bot_webhook', 'web_push', 'legacy_webhook')),
  channel_id TEXT NOT NULL,
  channel_label TEXT NOT NULL,
  target_host TEXT NOT NULL,
  route_mode TEXT NOT NULL DEFAULT 'node_default'
    CHECK (route_mode IN ('key', 'node_default', 'web_push', 'global_legacy')),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'sent', 'failed', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  http_status INTEGER,
  error_code TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (source_kind, source_id, trigger_event, channel_kind, channel_id)
);

INSERT INTO notification_deliveries_v2 (
  id, source_kind, source_id, trigger_event, node_id, channel_kind, channel_id,
  channel_label, target_host, route_mode, status, attempts, http_status,
  error_code, error_message, sent_at, created_at, updated_at
)
SELECT
  id, source_kind, source_id, trigger_event, node_id, channel_kind, channel_id,
  channel_label, target_host, route_mode, status, attempts, http_status,
  error_code, error_message, sent_at, created_at, updated_at
FROM notification_deliveries;

DROP TABLE notification_deliveries;
ALTER TABLE notification_deliveries_v2 RENAME TO notification_deliveries;

CREATE INDEX IF NOT EXISTS idx_deliveries_source
  ON notification_deliveries (source_kind, source_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_deliveries_status_updated
  ON notification_deliveries (status, updated_at DESC)
  WHERE status IN ('queued', 'failed');

CREATE INDEX IF NOT EXISTS idx_deliveries_channel_sent
  ON notification_deliveries (source_kind, channel_kind, channel_id, sent_at DESC)
  WHERE status = 'sent';

-- 6. 升级存量默认 Web Push 订阅过滤规则：仅对仍持有 0006 精确默认值的行追加 "board_question_opened"，保留用户自定义配置
UPDATE web_push_subscriptions
SET event_filter_json = '["run_needs_approval","run_failed","native_interaction_needed","board_question_opened"]'
WHERE event_filter_json = '["run_needs_approval","run_failed","native_interaction_needed"]';
```

> 注：SQLite 不支持通过 `ALTER TABLE` 原地修改既有列 `DEFAULT`；新注册浏览器订阅由应用层 `DEFAULT_PUSH_EVENT_FILTER` 统一注入上述 4 项默认值。全系统 `PushEventFilterKey` 共 `8` 项（含第 8 项 `board_question_opened`）；历史 `nodes.default_notify_events_json` 已在 `0013` 迁移中转入 `notification_routes` 并随列退役（见 §1.8）。

### 1.4 增量迁移：`migrations/0009_waiting_dag_and_schedule.sql`（Slice 2）

由于 SQLite 不支持通过 `ALTER TABLE` 修改 `runs.status` 的 `CHECK` 约束，本迁移必须按外键安全顺序重建 `runs`（并同步暂存与恢复依赖 `runs(id) ON DELETE CASCADE` 的 `run_events`，防止 `PRAGMA foreign_keys = ON` 下删除旧表引发级联清空），同时重建既有 4 个索引并新增 `run_dependencies` 与调度索引：

```sql
PRAGMA foreign_keys = OFF;
PRAGMA defer_foreign_keys = ON;

-- 1. 暂存并卸除依赖 runs(id) ON DELETE CASCADE 的 run_events，防止删表级联清空
CREATE TABLE run_events_backup (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

INSERT INTO run_events_backup (id, run_id, seq, kind, payload_json, created_at)
SELECT id, run_id, seq, kind, payload_json, created_at
FROM run_events;

DROP TABLE run_events;

-- 2. 按 Slice 2 8 态与扩展列重建 runs 表
CREATE TABLE runs_v2 (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  root_run_id TEXT NOT NULL,
  parent_run_id TEXT REFERENCES runs_v2(id),
  depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0),
  max_depth INTEGER NOT NULL DEFAULT 1 CHECK (max_depth >= 0 AND max_depth <= 3),
  node_id TEXT NOT NULL REFERENCES nodes(id),
  workdir TEXT NOT NULL,
  agent TEXT NOT NULL CHECK (agent IN ('agy', 'pi', 'omp', 'codex', 'claude')), -- 已在 migrations/0014 松绑为 SQLite GLOB 约束，见 §1.9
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
  retry_of_run_id TEXT REFERENCES runs_v2(id) ON DELETE SET NULL,
  actor_profile TEXT NOT NULL DEFAULT '',
  board_topic_id TEXT REFERENCES board_topics(id) ON DELETE SET NULL
);

INSERT INTO runs_v2 (
  id, thread_id, root_run_id, parent_run_id, depth, max_depth,
  node_id, workdir, agent, model, effort, sandbox, timeout_sec,
  prompt, status, priority_order, idempotency_key, created_by_key_id,
  lease_owner, lease_expires_at, resolved_model, resolved_effort,
  native_session_id, remote_control_url, summary, output_md, output_bytes,
  artifact_r2_key, error_code, error_message, notify_policy_json, notify_status,
  started_at, finished_at, duration_ms, created_at, updated_at,
  plan_id, plan_key, scheduled_at, retry_of_run_id, actor_profile, board_topic_id
)
SELECT
  id, thread_id, root_run_id, parent_run_id, depth, max_depth,
  node_id, workdir, agent, model, effort, sandbox, timeout_sec,
  prompt, status, priority_order, idempotency_key, created_by_key_id,
  lease_owner, lease_expires_at, resolved_model, resolved_effort,
  native_session_id, remote_control_url, summary, output_md, output_bytes,
  artifact_r2_key, error_code, error_message, notify_policy_json, notify_status,
  started_at, finished_at, duration_ms, created_at, updated_at,
  NULL, NULL, NULL, NULL, '', NULL
FROM runs;

DROP TABLE runs;
ALTER TABLE runs_v2 RENAME TO runs;

-- 3. 恢复 run_events 并重建外键约束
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
FROM run_events_backup;

DROP TABLE run_events_backup;

-- 4. 完整重建 runs 既有 4 个索引 + 新增 Slice 2 调度/计划/协同索引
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

-- 5. 新增有向无环依赖边表 run_dependencies
CREATE TABLE IF NOT EXISTS run_dependencies (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  depends_on_run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, depends_on_run_id),
  CHECK (run_id != depends_on_run_id)
);

CREATE INDEX IF NOT EXISTS idx_run_dependencies_dep
  ON run_dependencies (depends_on_run_id, run_id);

PRAGMA foreign_keys = ON;
```

### 1.5 增量迁移：`migrations/0010_labels_and_structured_result.sql`（Slice 3）

Slice 3（RFC-0001 第 6 节）仅在 `runs` 表新增三列，**不修改 `runs.status` 的 8 态 `CHECK` 约束**，也不改变既有 7 个 `runs` 索引及外键关系，因此无需执行表重建与 `run_events` 暂存，直接使用 `ALTER TABLE` 增量迁移即可：

```sql
PRAGMA foreign_keys = ON;

ALTER TABLE runs ADD COLUMN labels_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE runs ADD COLUMN result_schema_json TEXT;
ALTER TABLE runs ADD COLUMN result_json TEXT;
```

### 1.6 增量迁移：`migrations/0011_notify_channels_and_routes.sql`（节点默认事件收敛与外部通知渠道/路由规则）

为使本地原生活动默认仅汇入 `agent-hub` 任务中心、减少对节点默认 Bot 的打断，并支持自建 Bark Server v2、Discord Incoming Webhook 及按「设备（`node_id`）+ 项目（`project_match`）」粒度配置的路由规则，`0011` 迁移按如下 DDL 演进：

```sql
PRAGMA foreign_keys = ON;

-- 1. 收敛存量默认节点 Bot 触发事件：仅将仍持有 0007 精确 7 项默认值的行收敛为 4 项受控任务事件，保留管理员自定义配置
UPDATE nodes
SET default_notify_events_json = '["run_needs_approval","run_failed","run_done","run_cancelled"]'
WHERE default_notify_events_json = '["run_needs_approval","run_failed","run_done","run_cancelled","native_interaction_needed","native_turn_summary","native_progress"]';

-- 2. 外部通知渠道表（自建 Bark Server v2 / Discord Incoming Webhook，凭据经 AES-256-GCM 加密存储）
CREATE TABLE IF NOT EXISTS notification_channels (
  id TEXT PRIMARY KEY,                              -- chn_<ulid>
  kind TEXT NOT NULL CHECK (kind IN ('bark', 'discord')),
  name TEXT NOT NULL,
  target_host TEXT NOT NULL,                        -- 脱敏展示主机名（URL.host）
  config_ciphertext TEXT NOT NULL,                  -- v1:<iv>:<ct> 加密 JSON（Bark: server_url/device_key/group/sound/auth_header; Discord: webhook_url/username）
  bark_group TEXT NOT NULL DEFAULT '',
  bark_sound TEXT NOT NULL DEFAULT '',
  has_auth_header INTEGER NOT NULL DEFAULT 0 CHECK (has_auth_header IN (0, 1)),
  discord_username TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  last_sent_at TEXT,
  last_error_code TEXT NOT NULL DEFAULT '',
  last_error_message TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 3. 按设备 + 项目粒度的通知路由规则表（目标可指向 Bark、Discord 或已配置的 Bot Webhook Key）
CREATE TABLE IF NOT EXISTS notification_routes (
  id TEXT PRIMARY KEY,                              -- nrt_<ulid>
  name TEXT NOT NULL DEFAULT '',
  node_id TEXT NOT NULL DEFAULT '',                 -- 空字符串匹配任意节点
  project_match TEXT NOT NULL DEFAULT '',           -- 空字符串匹配任意项目；支持项目短名、工作区 key、相对路径后缀、绝对路径前缀或协同板频道
  channel_kind TEXT NOT NULL CHECK (channel_kind IN ('bark', 'discord', 'bot_webhook')),
  channel_id TEXT NOT NULL,                         -- chn_<ulid> 或 key_<ulid>
  event_filter_json TEXT NOT NULL,                  -- PushEventFilterKey[] JSON 数组
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_notify_routes_enabled_node
  ON notification_routes (enabled, node_id);

-- 4. 重建 notification_deliveries（v3）：扩展 channel_kind 支持 'bark'/'discord' 与 route_mode 支持 'rule'，并重建全部 3 个索引
CREATE TABLE notification_deliveries_v3 (
  id TEXT PRIMARY KEY,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('run', 'native_event', 'board_message')),
  source_id TEXT NOT NULL,
  trigger_event TEXT NOT NULL,
  node_id TEXT NOT NULL,
  channel_kind TEXT NOT NULL CHECK (channel_kind IN ('bot_webhook', 'web_push', 'legacy_webhook', 'bark', 'discord')),
  channel_id TEXT NOT NULL,
  channel_label TEXT NOT NULL,
  target_host TEXT NOT NULL,
  route_mode TEXT NOT NULL DEFAULT 'node_default'
    CHECK (route_mode IN ('key', 'node_default', 'web_push', 'global_legacy', 'rule')),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'sent', 'failed', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  http_status INTEGER,
  error_code TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (source_kind, source_id, trigger_event, channel_kind, channel_id)
);

INSERT INTO notification_deliveries_v3 (
  id, source_kind, source_id, trigger_event, node_id, channel_kind, channel_id,
  channel_label, target_host, route_mode, status, attempts, http_status,
  error_code, error_message, sent_at, created_at, updated_at
)
SELECT
  id, source_kind, source_id, trigger_event, node_id, channel_kind, channel_id,
  channel_label, target_host, route_mode, status, attempts, http_status,
  error_code, error_message, sent_at, created_at, updated_at
FROM notification_deliveries;

DROP TABLE notification_deliveries;
ALTER TABLE notification_deliveries_v3 RENAME TO notification_deliveries;

CREATE INDEX IF NOT EXISTS idx_deliveries_source
  ON notification_deliveries (source_kind, source_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_deliveries_status_updated
  ON notification_deliveries (status, updated_at DESC)
  WHERE status IN ('queued', 'failed');

CREATE INDEX IF NOT EXISTS idx_deliveries_channel_sent
  ON notification_deliveries (source_kind, channel_kind, channel_id, sent_at DESC)
  WHERE status = 'sent';
```

> 历史注：在 `0011`–`0012` 阶段，新节点插入时由应用层显式写入 4 项受控任务事件默认值；自 `0013_retire_node_default_notify.sql`（§1.8）起，`nodes.default_notify_key_id` 与 `nodes.default_notify_events_json` 已迁入 `notification_routes` 并从 `nodes` 表彻底移除。

### 1.7 增量迁移：`migrations/0012_discord_apps.sql`（RFC-0002 Discord Bot 指令台 Slice A–C）

`0012` 落地 [RFC-0002](rfcs/RFC-0002-discord-interactions.md) 的 Bot 绑定身份、交互式卡片发送方式与 `run` 二次确认草稿。全部为新建表或 `ALTER TABLE ADD COLUMN`，不重建任何既有表，不改动 `notification_routes.channel_kind` 与 `notification_deliveries.channel_kind` 的 `CHECK` 约束（Bot 发送方式仍记为 `discord`）。

```sql
PRAGMA foreign_keys = ON;

-- 1. Discord 应用（Bot）登记与 Key 绑定
CREATE TABLE IF NOT EXISTS discord_apps (
  application_id TEXT PRIMARY KEY,                  -- Discord Snowflake（17–20 位十进制）
  name TEXT NOT NULL DEFAULT '',
  key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL,                         -- 64 位十六进制 Ed25519 公钥
  bot_token_ciphertext TEXT NOT NULL,               -- AES-256-GCM（v1:iv:ct）
  allowed_user_ids_json TEXT NOT NULL,              -- 非空 Snowflake 数组，应用层校验
  command_name TEXT NOT NULL DEFAULT 'ahub',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_discord_apps_key
  ON discord_apps (key_id);

-- 2. Discord 渠道发送方式与引用的 Bot（新增列，无需重建表）
ALTER TABLE notification_channels
  ADD COLUMN discord_transport TEXT NOT NULL DEFAULT 'webhook'
  CHECK (discord_transport IN ('webhook', 'bot'));

ALTER TABLE notification_channels
  ADD COLUMN discord_app_id TEXT
  REFERENCES discord_apps(application_id) ON DELETE SET NULL;

-- 3. 记录外部平台消息 ID，供卡片刷新使用
ALTER TABLE notification_deliveries
  ADD COLUMN external_message_id TEXT NOT NULL DEFAULT '';

-- 4. run 子命令二次确认草稿（RFC-0002 Q3 = A；15 分钟有效，Cron 清理）
CREATE TABLE IF NOT EXISTS discord_run_drafts (
  interaction_id TEXT PRIMARY KEY,                  -- 发起 run 子命令的交互 ID（Snowflake）
  application_id TEXT NOT NULL REFERENCES discord_apps(application_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,                            -- 发起者 Discord 用户 ID，确认时必须一致
  node_id TEXT NOT NULL,
  workdir TEXT NOT NULL,
  agent TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  prompt TEXT NOT NULL DEFAULT '',                  -- '' 表示等待 Modal 录入
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_discord_run_drafts_expires
  ON discord_run_drafts (expires_at);
```

#### `discord_apps` 字段语义与写入校验

| 字段 | 语义与约束 |
| --- | --- |
| `application_id` | Discord 应用 ID，主键，匹配 `^[0-9]{17,20}$`；同时是入站路径参数与出站渠道引用键 |
| `name` | 显示名称；登记与轮换 Token 时以 `GET {DISCORD_API_BASE}/applications/@me` 返回的 `name` 写入，`PATCH` 可覆盖；`<= 100` 字符且禁止控制字符 |
| `key_id` | 绑定的 `api_keys.id`；写入时必须指向未吊销的 `admin` 或 `client` Key，`node` Key 返回 `400 BAD_REQUEST`；删除 Key 级联删除本行 |
| `public_key` | 应用 Public Key，匹配 `^[0-9a-f]{64}$`（入库前转小写）；公钥不是秘密，明文存储，只用于验签 |
| `bot_token_ciphertext` | Bot Token 经 `WEBHOOK_ENCRYPTION_KEY` 以 `AES-256-GCM` 加密，格式与 `api_keys.notify_webhook_ciphertext` 相同（`v1:<iv_b64url>:<ct_b64url>`），明文为 `{ "bot_token": "<token>" }`；任何接口、日志与 WebSocket 帧均不回显 |
| `allowed_user_ids_json` | 操作者白名单，JSON 字符串数组，`1..10` 项且不得重复，每项匹配 `^[0-9]{17,20}$`；**空数组拒绝写入**，不存在「空数组表示全部允许」的语义 |
| `command_name` | 顶层 Slash Command 名称，默认 `ahub`，匹配 `^[a-z0-9_-]{1,32}$`；修改后需重新同步命令 |
| `enabled` | `0` 时入站返回 `404`，引用它的 `bot` 渠道判定无效 |
| `last_used_at` | 白名单与 Key 校验通过的非 `PING`、非自动补全交互完成分派时写入（在 `ctx.waitUntil` 中执行，写入失败只记日志） |

Bot 有效性统一按以下谓词判定，入站鉴权、渠道有效性与投递消费端共用同一实现：

```text
discord_app_valid = discord_apps.enabled = 1
                AND api_keys.revoked_at IS NULL
                AND api_keys.scope IN ('admin', 'client')
```

吊销绑定 Key 时 `discord_apps` 行保留但立即失效；删除 Bot 时引用它的渠道 `discord_app_id` 被置为 `NULL`，渠道随即判定无效，绝不回退到其他 Bot 发送。

#### `notification_channels` 与 `notification_deliveries` 新增列

- `notification_channels.discord_transport`：仅对 `kind = 'discord'` 有意义，`kind = 'bark'` 恒为默认值 `'webhook'`。该列是 Discord 渠道密文形态的唯一判别依据，渠道创建后不可修改（切换发送方式须删除后重建）。
- `notification_channels.discord_app_id`：`discord_transport = 'bot'` 时必填（创建与更新校验）并引用一条 `discord_apps`；`discord_transport = 'webhook'` 时恒为 `NULL`。运行期为 `NULL`（Bot 已删除）即判定渠道无效。
- `config_ciphertext` 明文按 `discord_transport` 判别：`webhook` 为 `{ kind: "discord", webhook_url, username? }`（`0011` 存量行不含 `transport` 键，新行写入 `transport: "webhook"`）；`bot` 为 `{ kind: "discord", transport: "bot", channel_id }`，`channel_id` 为目标频道 Snowflake。解密后以列值而非密文中的 `transport` 键选择解析分支。
- `bot` 渠道的 `target_host` 写入 `DISCORD_API_BASE` 的 `URL.host`（生产为 `discord.com`），`discord_username` 写入 `''`。
- `notification_deliveries.external_message_id`：`bot` 渠道发送成功后写入 Discord 返回的 `message.id`；其余渠道与未成功的投递保持 `''`。该列仅供控制面内部使用（供 RFC-0002 Slice D 异步反向刷新 Discord 卡片，见 §5.3.1），**绝不进入 `NotificationDeliveryRecord` 对外结构或任何 REST / WebSocket 帧**。

#### `discord_run_drafts` 语义

RFC-0002 Q3 裁决 `run` 必须先确认再派发。`custom_id` 最长 100 字符，无法携带节点、工作区与 Prompt；临时消息又只能回显脱敏 Prompt，无法原样回传。因此确认前的派单参数保存在 D1 草稿行中：

- 主键 `interaction_id` 取发起 `run` 子命令的交互 ID，同时作为 `custom_id` 的 `entity_id` 与派单幂等键 `discord:<interaction_id>`，同一草稿重复确认只会生成一个 `Run`。
- `expires_at = created_at + 15 分钟`，与 Discord 交互令牌有效期一致。确认时草稿不存在、已过期、`application_id` 与入站路径不一致或 `user_id` 与操作者不一致，一律回复「卡片已失效」，不派单。
- `prompt` 长度上限 `4000` 字符（Modal 段落输入框上限），`''` 表示仍在等待 Modal 录入；确认时 `prompt = ''` 视为失效。
- 草稿只做形状校验；节点权限、工作区解析、`agent` / `model` / `effort` 合法性在确认时由 `createRun` 权威校验。
- 派单成功后删除草稿行；过期草稿由 Cron 清理（见 §5.4）。

#### `AuthPrincipal.kind = "discord_app"`

`AuthPrincipal.kind` 扩展为 `"access_jwt" | "bootstrap_admin" | "api_key" | "discord_app"`。`discord_app` 主体只由 `POST /api/v1/discord/interactions/:application_id` 在验签、白名单与 Key 有效性校验全部通过后构造，其余字段从绑定 Key 载入，与 `api_key` 主体完全一致：

| 字段 | 取值 |
| --- | --- |
| `keyId` | `discord_apps.key_id` |
| `scope` | 绑定 Key 的 `scope`（`admin` 或 `client`） |
| `boundNodeId`、`allowedNodes`、`allowedBoardPrefixes`、`allowUnsandboxed`、`maxDepthLimit` | 绑定 Key 的对应字段 |

凡是按 `kind` 分支的现有逻辑，`discord_app` 必须与 `api_key` 走同一分支；`requireScope`、`ensureNodeAllowedForClient`、`ensureRunAccessible` 与协同板前缀校验原样生效。Discord 派发的 `Run` 固定 `depth = 0`、`created_by_key_id = discord_apps.key_id`，并由服务端在调用方 `labels` 校验之后注入保留键 `ahub.source=discord` 与 `ahub.discord_app=<application_id>`（`ahub.*` 对外部调用方仍禁止传入）。

### 1.8 增量迁移：`migrations/0013_retire_node_default_notify.sql`（退役节点默认通知绑定）

为落实 [RFC-0003](rfcs/RFC-0003-architecture-consolidation.md) §4.3.2（D3-B2），本迁移将节点级默认 Bot 绑定收敛进 `notification_routes` 并彻底移除 `nodes.default_notify_key_id` 与 `nodes.default_notify_events_json` 两列。因 `nodes.default_notify_key_id` 带有 `REFERENCES api_keys(id) ON DELETE SET NULL` 外键约束（`0004`），SQLite 不支持直接 `ALTER TABLE DROP COLUMN`，且 `api_keys`、`threads`、`runs`、`native_events` 均外键引用 `nodes(id)`，本迁移必须在 `PRAGMA foreign_keys = OFF` 下安全重建 `nodes` 表，并在末尾强制校验 `PRAGMA foreign_key_check` 返回 `0` 行：

```sql
PRAGMA foreign_keys = OFF;
PRAGMA defer_foreign_keys = ON;

-- 1. 幂等迁移存量节点默认 Bot 绑定至 notification_routes（channel_kind = 'bot_webhook', project_match = ''）
INSERT INTO notification_routes (
  id, name, node_id, project_match, channel_kind, channel_id,
  event_filter_json, enabled, created_at, updated_at
)
SELECT
  'nrt_mig' || lower(hex(randomblob(10))),
  'Migrated node default (' || n.id || ')',
  n.id,
  '',
  'bot_webhook',
  n.default_notify_key_id,
  CASE
    WHEN trim(COALESCE(n.default_notify_events_json, '')) != '' THEN n.default_notify_events_json
    ELSE '["run_needs_approval","run_failed","run_done","run_cancelled"]'
  END,
  1,
  n.updated_at,
  n.updated_at
FROM nodes n
WHERE n.default_notify_key_id IS NOT NULL
  AND trim(n.default_notify_key_id) != ''
  AND NOT EXISTS (
    SELECT 1
    FROM notification_routes r
    WHERE r.node_id = n.id
      AND r.project_match = ''
      AND r.channel_kind = 'bot_webhook'
      AND r.channel_id = n.default_notify_key_id
      AND r.enabled = 1
  );

-- 2. 重建 nodes 表，移除 default_notify_key_id 与 default_notify_events_json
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

PRAGMA foreign_keys = ON;
PRAGMA foreign_key_check;
```

迁移不变量与历史账本边界：

- **幂等等价迁移**：仅当某节点尚未存在同 `(node_id, project_match = '', channel_kind = 'bot_webhook', channel_id = default_notify_key_id, enabled = 1)` 启用规则时才插入等价路由；新生成 `id` 符合 `^nrt_[A-Za-z0-9]+$`，完整保留原 `default_notify_events_json`（为空时回退 4 项受控任务事件）。
- **外键完整性门禁**：重建 `nodes` 后必须开启 `PRAGMA foreign_keys = ON` 并验证 `PRAGMA foreign_key_check` 返回 `0` 行，确保 `api_keys`、`threads`、`runs`、`native_events` 的外键引用完整无损。
- **历史投递账本只读不可变**：`0013` 不改写 `notification_deliveries` 既有行；历史已落盘的 `route_mode IN ('node_default', 'global_legacy')` 与 `channel_kind = 'legacy_webhook'` 记录保持只读审计原貌，所有新增写入严格限定 `route_mode IN ('key', 'rule', 'web_push')` 与 `channel_kind IN ('bot_webhook', 'web_push', 'bark', 'discord')`。

#### 1.8.1 密文双版本密钥环（`webhook-crypto` `v1`/`v2` 轮换契约）

控制面全部 4 处加密列（`api_keys.notify_webhook_ciphertext`、`notification_channels.config_ciphertext`、`web_push_subscriptions.subscription_ciphertext`、`discord_apps.bot_token_ciphertext`）统一经 `webhook-crypto` 模块以 `AES-256-GCM`（12 字节随机 IV）加解密，支持无停机密钥轮换（[RFC-0003](rfcs/RFC-0003-architecture-consolidation.md) §4.2）：

- **密钥环输入**：主密钥 `WEBHOOK_ENCRYPTION_KEY`（必填）+ 可选旧密钥 `WEBHOOK_ENCRYPTION_KEY_PREV`（轮换窗口期内配置，完成重加密后移除）。
- **版本前缀与写入契约**：支持 `v1:<iv_b64url>:<ct_b64url>`（历史单密钥格式）与 `v2:<iv_b64url>:<ct_b64url>`（密钥环格式）。所有新写入统一使用主密钥 `WEBHOOK_ENCRYPTION_KEY` 加密并输出 `v2:` 前缀。
- **解密回退契约**：读取时接受 `v1:` 与 `v2:` 两种前缀，先使用主密钥 `WEBHOOK_ENCRYPTION_KEY` 尝试解密；若验签失败且配置了非空 `WEBHOOK_ENCRYPTION_KEY_PREV`，自动回退至 `WEBHOOK_ENCRYPTION_KEY_PREV` 解密；两者均失败时抛出解密错误（Fail-Closed）。
- **不可解旧密文覆盖修复**：`PATCH /api/v1/notify-channels/:id`（以及 `PATCH /api/v1/keys/:id`、`PATCH /api/v1/discord/apps/:application_id`）在传入完整新凭据时允许直接全量覆盖写入新密文，不要求先解密既有损坏或已轮换失效的旧密文。

### 1.9 增量迁移：`migrations/0014_relax_agent_enum.sql`（D1 `agent` 静态枚举松绑）

为落实 [RFC-0003](rfcs/RFC-0003-architecture-consolidation.md) §4.4.2（D4-A1），支持动态接入新 CLI 或 ACP Agent 而无需再次修改 D1 表结构，本迁移移除 `threads`、`runs` 与 `native_events` 三表的静态 `CHECK (agent IN (...))` 枚举，替换为与 `@ahub/contracts` `AGENT_NAME_RE`（`/^[a-z0-9][a-z0-9_-]{0,31}$/`）语义等价的 SQLite 原生 `GLOB` 格式约束（D1 SQLite 默认无内置 `REGEXP` 函数）：

```sql
CHECK (
  length(agent) BETWEEN 1 AND 32
  AND agent = lower(agent)
  AND substr(agent, 1, 1) GLOB '[a-z0-9]'
  AND agent NOT GLOB '*[^a-z0-9_-]*'
)
```

由于 SQLite 不支持通过 `ALTER TABLE` 修改既有列的 `CHECK` 约束，且 Cloudflare D1 在事务内执行迁移时 `PRAGMA foreign_keys = OFF` 可能不生效，直接 `DROP TABLE runs` 或 `DROP TABLE threads` 会触发 `ON DELETE CASCADE` 级联清空或延迟外键校验失败。本迁移参照 `0009` 与 `0013` 范式，按拓扑叶到父顺序完整暂存并恢复受影响外键闭环（`run_dependencies` -> `run_events` -> `runs` -> `threads`，以及 `native_events`），并在末尾强制执行 `PRAGMA foreign_key_check` 断言返回 `0` 行：

```sql
PRAGMA foreign_keys = OFF;
PRAGMA defer_foreign_keys = ON;

-- 1. 按叶到父拓扑顺序暂存并卸除依赖 runs / threads 的子表，保护 run_events 与 run_dependencies 零数据丢失
CREATE TABLE _m0014_run_dependencies_backup (
  run_id TEXT NOT NULL,
  depends_on_run_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, depends_on_run_id)
);

INSERT INTO _m0014_run_dependencies_backup (run_id, depends_on_run_id, created_at)
SELECT run_id, depends_on_run_id, created_at
FROM run_dependencies;

DROP TABLE run_dependencies;

CREATE TABLE _m0014_run_events_backup (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

INSERT INTO _m0014_run_events_backup (id, run_id, seq, kind, payload_json, created_at)
SELECT id, run_id, seq, kind, payload_json, created_at
FROM run_events;

DROP TABLE run_events;

CREATE TABLE _m0014_runs_backup (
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

INSERT INTO _m0014_runs_backup (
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

CREATE TABLE _m0014_threads_backup (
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

INSERT INTO _m0014_threads_backup (
  id, title, node_id, workdir, project_key, agent, native_session_id,
  status, pinned, sort_order, last_run_id, created_at, updated_at
)
SELECT
  id, title, node_id, workdir, project_key, agent, native_session_id,
  status, pinned, sort_order, last_run_id, created_at, updated_at
FROM threads;

DROP TABLE threads;

CREATE TABLE _m0014_native_events_backup (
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

INSERT INTO _m0014_native_events_backup (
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

-- 2. 按父到叶顺序重建 threads、runs、run_events、run_dependencies 与 native_events，启用 SQLite GLOB 约束并完整重建索引
CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  node_id TEXT NOT NULL REFERENCES nodes(id),
  workdir TEXT NOT NULL,
  project_key TEXT NOT NULL,
  agent TEXT NOT NULL CHECK (
    length(agent) BETWEEN 1 AND 32
    AND agent = lower(agent)
    AND substr(agent, 1, 1) GLOB '[a-z0-9]'
    AND agent NOT GLOB '*[^a-z0-9_-]*'
  ),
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
FROM _m0014_threads_backup;

DROP TABLE _m0014_threads_backup;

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
  agent TEXT NOT NULL CHECK (
    length(agent) BETWEEN 1 AND 32
    AND agent = lower(agent)
    AND substr(agent, 1, 1) GLOB '[a-z0-9]'
    AND agent NOT GLOB '*[^a-z0-9_-]*'
  ),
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
FROM _m0014_runs_backup
ORDER BY depth ASC, created_at ASC, id ASC;

DROP TABLE _m0014_runs_backup;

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
FROM _m0014_run_events_backup;

DROP TABLE _m0014_run_events_backup;

CREATE TABLE run_dependencies (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  depends_on_run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, depends_on_run_id),
  CHECK (run_id != depends_on_run_id)
);

INSERT INTO run_dependencies (run_id, depends_on_run_id, created_at)
SELECT run_id, depends_on_run_id, created_at
FROM _m0014_run_dependencies_backup;

DROP TABLE _m0014_run_dependencies_backup;

CREATE INDEX IF NOT EXISTS idx_run_dependencies_dep
  ON run_dependencies (depends_on_run_id, run_id);

CREATE TABLE native_events (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  agent TEXT NOT NULL CHECK (
    length(agent) BETWEEN 1 AND 32
    AND agent = lower(agent)
    AND substr(agent, 1, 1) GLOB '[a-z0-9]'
    AND agent NOT GLOB '*[^a-z0-9_-]*'
  ),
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
FROM _m0014_native_events_backup;

DROP TABLE _m0014_native_events_backup;

CREATE INDEX IF NOT EXISTS idx_native_events_created
  ON native_events (created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_native_events_node_created
  ON native_events (node_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_native_events_session
  ON native_events (node_id, agent, native_session_id, created_at DESC)
  WHERE native_session_id != '';

PRAGMA foreign_keys = ON;
PRAGMA foreign_key_check;
```

#### 1.9.1 应用层动态 `agent` 准入与 Fail-Closed 能力白名单

`0014` 将数据库层约束收敛为纯粹的标识符格式守卫后，业务合法性由控制面应用层按「格式校验 -> 目标节点能力白名单」两阶段执行（单一契约源位于 `packages/contracts`）：

1. **标识符格式校验（`AGENT_NAME_RE`）**：所有写路径与筛选参数中的 `agent` 必须匹配 `AGENT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/`（`1..32` 字符、全小写 ASCII、首字符须为字母或数字、其余仅允许 `[a-z0-9_-]`），否则在边界校验层直接返回 `400 BAD_REQUEST`。节点通过 `node.hello` 上报 `capabilities.agents` 时，其键名同样须匹配 `AGENT_NAME_RE`，条目内可选字段 `protocol` 限定为 `"cli" | "acp"`（省略时默认 `"cli"`）。
2. **受控执行 Fail-Closed 白名单准入**：在 `POST /api/v1/runs`（新建线程或显式指定 `agent`）、`POST /api/v1/plans`、`POST /api/v1/threads/:id/fork` 及 Discord `/ahub run` 确认派单时，除格式校验外，控制面必须检查目标节点的 `capabilities.agents` 映射：
   - 目标 `agent` 必须存在于目标节点 `capabilities.agents` 中，且未显式禁用（`enabled !== false`；当目标节点处于 `online` 状态且已完成能力探测时，`available === false` 亦判定不可用）。
   - **离线节点持久化回退**：当目标节点当前处于 `offline` 状态时，直接回退读取 D1 `nodes.capabilities_json` 中最近一次持久化的 `capabilities.agents` 执行白名单核对，保证离线安全排队不被误拒；若该节点从未上报任何 `capabilities.agents`（映射缺失或为空）或目标 `agent` 不在其中，一律执行 **Fail-Closed 拒绝**并返回 `400 BAD_REQUEST`（绝不回退至硬编码内置枚举放行）。
3. **原生事件旁路边界**：`POST /api/v1/nodes/:id/native-events` 与 `GET /api/v1/native-events?agent=` 仅校验 `AGENT_NAME_RE` 格式，不要求 `agent` 属于目标节点受控执行 `capabilities.agents` 白名单，允许 `grok` 等仅上报原生 Hook 活动的本地工具平滑写入。

### 字段语义与容量边界

> **扩展域功能冻结与弃用列声明（[RFC-0004](rfcs/RFC-0004-ablation-driven-simplification.md) Gate B1）**：
> - **范围冻结（2026-12-03 至 2027-01-02 实证留存门禁）**：跨机协同板三表（`board_topics`、`board_messages`、`board_events`）、云端 DAG 与定时重试字段/表（`run_dependencies`、`runs.plan_id`、`runs.plan_key`、`runs.scheduled_at`、`runs.retry_of_run_id`）以及结构化结果 Schema 校验列（`runs.result_schema_json` 与 `apps/hub-worker/src/json-schema-subset.ts`）自 `2026-12-03` 起进入功能冻结期——除安全/损坏修复与减法收敛外，严禁新增表列、索引或耦合状态。若截至 `2027-01-02` 连续 30 天自然非测试业务记录数 `< 5` 条，将按 `RFC-0004` §3.5.3 通过 `Eval-Break-Glass:` 审计流程分批退场（第一顺位退役 `json-schema-subset.ts` 与 `result_schema_json`）。
> - **已弃用零写入冻结列（Deprecated Zero-Write Columns）**：`runs.artifact_r2_key`（自 `0001` 预留但未启用 R2 对象存储）与 `runs.remote_control_url`（自移除 CLI 覆写本机远控守护配置后恒为空串 `''`）正式标记为弃用冻结列：保留既有 SQLite 默认值 `''` 与只读向后兼容，严禁新业务逻辑写入、扩展或依赖这两列，待下次 `runs` 表结构迁移时一并物理移除。

- 所有时间字段统一使用 RFC 3339 UTC 字符串（精度至毫秒，例如 `2026-11-13T04:15:30.123Z`），确保按字典序比较与索引扫描结果一致。
- `runs.output_md` 在 D1 单行安全上限内截断保留前 900 KB（D1 单行限制为 1 MB），并在 `output_bytes` 记录原始字节总长（历史预留列 `artifact_r2_key` 已冻结弃用，保持默认空串 `''`）。
- `runs.summary` 与系统自动回写至协同板的 `handoff` 摘要在落盘截断前必须先将代码块外的本地链接 `[label](file://...)` 归一化为行内代码 `` `label` ``，并在字符上限裁剪时避开未闭合的 Markdown 链接 `[...](...)` 或反引号区间，禁止落盘半截语法碎片（[RFC-0004](rfcs/RFC-0004-ablation-driven-simplification.md) Wave A0）。
- `runs.notify_status` D1 列继续保持 `('none', 'queued', 'sent', 'failed')` 枚举以向后兼容调用端 CLI 与 Schema；对外 REST / WebSocket 返回的 `RunRecord` 额外附带可选 `deliveries_summary: { total, sent, queued, failed }` 精确暴露多通道投递计数。
- `native_events.title` 与 `native_events.summary` 在节点端预脱敏与云端二次脱敏后，分别截断至 `<= 200` 字符与 `<= 4000` 字符。
- `web_push_subscriptions.subscription_ciphertext` 采用与 `api_keys.notify_webhook_ciphertext` 相同的 `AES-256-GCM` 双版本密钥环格式（`v1:` / `v2:`，写入采用 `WEBHOOK_ENCRYPTION_KEY`、读取支持回退 `WEBHOOK_ENCRYPTION_KEY_PREV`，见 §1.8.1），明文为 `{ endpoint, keys: { p256dh, auth } }`。
- `threads.sort_order`、`runs.priority_order` 与 `board_topics.sort_order` 使用 IEEE 754 `REAL`（如中点插值法或批量整数重编号），以支持前端 `@dnd-kit` 单次拖拽调整顺序而不必重写全表（其中协同板 4 列看板拖拽 UI 延后至 Slice 1b，Slice 1a 仅提供 `sort_order` 字段与 `/reorder` 端点）。
- 协同板标识与容量边界：`board_topics.channel` 匹配正则 `^[a-z0-9][a-z0-9_-]*(/[a-z0-9][a-z0-9_-]*)*$`（`maxLength: 64`，`1..64` 字符，禁止空段 `//`、前导 `/` 与尾随 `/`）；`actor_profile` 匹配 `^[a-z0-9][a-z0-9._@-]{0,39}$`（未署名时存 `''`）；`board_messages.text_md <= 8192` 字符、`data_json <= 32768` UTF-8 字节（`32 KB`）、`question_options_json <= 8` 项（单选项 `1..200` 字符）、`question_expires_at` 默认创建后 `24h`（请求允许 `600..259200` 秒，即 `10m..72h`）；`text_md`、`data_json` 与 `question_options_json` 在入库前统一执行对称 `redactSecrets`。
- 协同板投递记录的 `node_id` 兼容契约：`notification_deliveries.node_id` 为非空列（`minLength: 1`）。当 `source_kind = 'board_message'` 时，写入 `source_node || 'board'`，在保留既有非空约束的同时准确标示来源节点或无节点协同板来源。
- Slice 2 DAG 与定时调度容量边界：
  - `runs.plan_id` 使用 `pln_<ulid>`（由 `POST /api/v1/plans` 签发，单任务 `/runs` 为 `null`）；`runs.plan_key` 在计划内匹配 `^[a-z0-9][a-z0-9_-]{0,63}$`（`1..64` 字符，计划内不可重复）；`runs.actor_profile` 匹配 `^[a-z0-9][a-z0-9._@-]{0,39}$`（未提供时存 `''`）。
  - 单次 `POST /api/v1/plans` 最多 `20` 个节点、`60` 条边（`sum(depends_on.length) <= 60`）；单个 `Run` 的直接前置依赖上限为 `10` 条（`depends_on.length <= 10`）；建图前必须执行 `O(V + E)` Kahn 拓扑排序环检测，成环返回 `400 DEPENDENCY_CYCLE_DETECTED`。
  - `scheduled_at`（或 `PlanNodeSpec.in_sec` 换算后的目标时间）必须处于 `[now + 60s, now + 7d]`（`60..604800` 秒）区间；同一节点规格不得同时传入 `scheduled_at` 与 `in_sec`。
  - `blocked_reason` 仅在服务端/前端读取时按上游与定时状态确定性派生，不单独落盘冗余列：当 `status !== 'waiting'` 时恒为 `null`；当 `status === 'waiting'` 时严格按优先级求值：`UPSTREAM_FAILED`（任意直接前置处于 `failed`）> `UPSTREAM_CANCELLED`（任意直接前置处于 `cancelled`）> `DEPENDENCY_PENDING`（仍有前置处于非终态 `waiting`/`queued`/`claimed`/`running`/`needs_approval`）> `SCHEDULED`（全部前置已 `done` 或无前置，但 `scheduled_at > now`）。
- Slice 3 标签与结构化产物边界（`0010_labels_and_structured_result.sql`）：
  - `runs.labels_json`：JSON 对象，最多 `16` 个键值对；键长 `1..64` 字符，匹配正则 `^[a-z0-9][a-z0-9._/-]{0,63}$`；**`ahub.*` 前缀保留给控制面内部使用**，调用方在 `POST /api/v1/runs` 与 `POST /api/v1/plans` 传入 `ahub.*` 键一律返回 `400 BAD_REQUEST`；值为字符串，长度 `<= 128` Unicode 码位且禁止控制字符（`^[^\u0000-\u001f\u007f]*$`），落库前须先执行对称 `redactSecrets` 脱敏并复核码位上限 `<= 128`。
  - `runs.result_schema_json`（可选）：由 `apps/hub-worker/src/json-schema-subset.ts` 在 Workers 运行时无 `eval` / 无 `new Function` 校验的受限 JSON Schema Draft 2020-12 子集：
    - 建单边界强校验（不合规一律返回 `400 BAD_REQUEST`）：根值必须为普通 JSON 对象，序列化后 UTF-8 字节长度 `<= 16384`（`16 KB`），最大嵌套深度 `<= 16`，总 Schema 节点数 `<= 256`，单条 `pattern` 长度 `<= 256` 且必须可被 `new RegExp(p, "u")` 正常编译。
    - 允许关键字：元数据（校验时忽略）`$schema`、`$id`、`title`、`description`、`default`、`examples`、`$comment`；类型与常量 `type`（单个字符串或非空无重复数组，枚举值限 `object | array | string | number | integer | boolean | null`）、`enum`、`const`；对象约束 `properties`、`required`、`additionalProperties`（`boolean` 或子 Schema）、`minProperties`、`maxProperties`；数组约束 `items`（子 Schema）、`minItems`、`maxItems`、`uniqueItems`；字符串约束 `minLength`、`maxLength`、`pattern`、`format`（限 `date-time | date | email | uri | uuid`）；数值约束 `minimum`、`maximum`、`exclusiveMinimum`、`exclusiveMaximum`、`multipleOf`（须 `> 0`）；组合子 `allOf`、`anyOf`、`oneOf`。
    - 显式拒绝（返回 `400 BAD_REQUEST`）：`$ref`、`$defs`、`definitions`、`$dynamicRef`、`$anchor`、`patternProperties`、`propertyNames`、`unevaluatedProperties`、`unevaluatedItems`、`if`、`then`、`else`、`not`、`contains`、`prefixItems`、`dependentRequired`、`dependentSchemas`、任何未知关键字，以及类型/边界/正则非法的声明。
  - `runs.result_json` 与 `/complete` 结构化产物结算不变量：
    - 控制面收到 `POST /api/v1/runs/:id/complete` 时，若携带 `result`，**必须先执行递归脱敏 `redactJsonValue(result)`**，再对脱敏后的序列化结果执行 UTF-8 字节上限（`<= 65536` 字节 / `64 KB`）与 `result_schema_json` 校验。
    - 当请求 `status === "done"` 且任务 `result_schema_json != null` 时：若缺失 `result`、携带非空 `result_error`、脱敏后体积超出 `64 KB` 或未通过 `result_schema` 校验，控制面必须在同一事务中原子结算为 `status = 'failed'`、`error_code = 'RESULT_SCHEMA_MISMATCH'`、`error_message = redactSecrets(...)`、`result_json = NULL`，**完整保留 `output_md`、`output_bytes`、`summary`、`duration_ms`、`native_session_id`、`resolved_model` 与 `resolved_effort`**，同步触发协同板 `handoff` 自动回写（`error_code: 'RESULT_SCHEMA_MISMATCH'`）与通知入队，并返回 HTTP `200`（不返回 HTTP `4xx`，避免节点任务卡死等待租约过期）。
    - 当 `result_schema_json == null` 且请求 `status === "done"` 时：若 `result` 存在、无 `result_error` 且脱敏后 `<= 64 KB`，则脱敏并落库 `result_json`；**绝不对未声明 `result_schema` 的任务判定 `RESULT_SCHEMA_MISMATCH`**。
    - 当上报 `status !== "done"`（如 `failed`、`cancelled`、`needs_approval`）时，**绝不**将状态覆盖为 `RESULT_SCHEMA_MISMATCH`，也**绝不**写入 `result_json`。
  - 幂等与重试继承不变量：`createRun` 与 `createPlan` 的 `Idempotency-Key` 载荷一致性比对必须纳入 `labels` 与 `result_schema`（不一致返回 `409 IDEMPOTENCY_CONFLICT`）；`retryRun` 创建替代 `Run` 时必须复制原任务的 `labels_json` 与 `result_schema_json`，并将 `result_json` 置为 `NULL`。

## 2. 状态机定义与合法迁移

> **Slice 2 / Slice 3 边界声明**：Slice 2 将受控 `Run` 状态机由 7 态扩展为 **8 态**（在 `queued` 前新增零资源占用的 `waiting`），落地 `0009_waiting_dag_and_schedule.sql`、`run_dependencies`、`POST /api/v1/plans`、`POST /api/v1/runs/:id/retry` 与 `board_topic_id` 终态自动 `handoff` 回写；Slice 3（`0010_labels_and_structured_result.sql`）仅增 `runs.labels_json`、`result_schema_json` 与 `result_json` 三列及边界校验，不新增状态或状态迁移边。

```mermaid
stateDiagram-v2
    [*] --> waiting: "存在未完成 depends_on 或 scheduled_at > now"
    [*] --> queued: "无阻塞前置且无未来定时"

    waiting --> queued: "全部前置 done 且 scheduled_at 已到期 (CAS + hub.wake)"
    waiting --> cancelled: "POST /runs/:id/cancel 或 cascade 级联取消"

    queued --> claimed: "POST /nodes/:id/claim (CAS)"
    queued --> cancelled: "POST /runs/:id/cancel"

    claimed --> running: "节点上报 run.state=running"
    claimed --> failed: "节点启动失败或租约超时"
    claimed --> cancelled: "cancel + hub.abort"

    running --> needs_approval: "检测到 NEEDS_HUMAN_APPROVAL"
    running --> done: "子进程退出且状态成功"
    running --> failed: "进程异常、超时或租约过期"
    running --> cancelled: "cancel + hub.abort"

    needs_approval --> running: "远控放行后恢复执行"
    needs_approval --> done: "远控会话完成并退出"
    needs_approval --> failed: "审批拒绝或超时"
    needs_approval --> cancelled: "cancel + hub.abort"

    done --> [*]
    failed --> [*]
    cancelled --> [*]
```

### CAS 迁移约束矩阵

任何状态更新必须显式匹配前置状态；终态（`done`、`failed`、`cancelled`）一经落盘绝对不可逆。对 `failed` 或 `cancelled` 任务的显式重试（`POST /api/v1/runs/:id/retry`）通过创建新 `Run`（写入 `retry_of_run_id`）并将仍处于 `waiting` 的下游 `run_dependencies` 边原子改指向新 `run_id` 实现，原终态记录与自身 `run_dependencies` 均不可变。

| 当前状态 | 目标状态 | 触发来源 | 必备 CAS SQL 条件 | 同步副作用 |
| --- | --- | --- | --- | --- |
| `waiting` | `queued` | 上游 `done` 唤醒或 Cron 定时到期唤醒 | `WHERE id = ? AND status = 'waiting'`（且 D1 中全部 `run_dependencies` 均 `done`、`scheduled_at IS NULL OR scheduled_at <= now`） | 写入 `updated_at`、广播 `run.updated`、通知 DO 下发 `hub.wake` |
| `waiting` | `cancelled` | 用户单任务取消或 `cascade` 级联取消 | `WHERE id = ? AND status = 'waiting'` | 写入 `finished_at`、`updated_at`、若配置通知则按策略入队、若 `board_topic_id != null` 则触发系统 `handoff` 回写 |
| `queued` | `claimed` | 节点认领 | `WHERE id = ? AND status = 'queued'` | 写入 `lease_owner`、`lease_expires_at`、递增 `nodes.active_runs_count` |
| `queued` | `cancelled` | 用户或级联取消 | `WHERE id = ? AND status = 'queued'` | 写入 `finished_at`、若配置通知则入队、若 `board_topic_id != null` 则触发系统 `handoff` 回写 |
| `claimed` | `running` | 节点事件 | `WHERE id = ? AND status = 'claimed' AND lease_owner = ?` | 写入 `started_at`、广播 `/ws/stream` |
| `claimed` / `running` / `needs_approval` | `needs_approval` | 节点事件或检查点 `POST /runs/:id/approval` | `WHERE id = ? AND status IN ('claimed','running','needs_approval') AND lease_owner = ?` | 续期租约、原子持久化 `remote_control_url` / `native_session_id` / `summary` / `output_md`、回填 `threads.native_session_id`、仅首入时触发通知队列 |
| `needs_approval` | `running` | 节点事件 | `WHERE id = ? AND status = 'needs_approval' AND lease_owner = ?` | 续期 `lease_expires_at` |
| `needs_approval` | `done` | 人工放行结算 `POST /runs/:id/resolve` | `WHERE id = ? AND status = 'needs_approval'` | 写入 `finished_at`、释放 `lease_owner`/`lease_expires_at`、递减 `nodes.active_runs_count`、下发 `hub.abort(approval_resolved)`、触发通知队列、唤醒就绪下游 `waiting`、若 `board_topic_id != null` 则触发系统 `handoff` 回写 |
| `claimed` / `running` / `needs_approval` | `done` | 节点完成上报 | `WHERE id = ? AND status IN ('claimed','running','needs_approval') AND lease_owner = ?` | 先对可选 `result` 脱敏并校验 `<= 64 KB` 与 `result_schema_json`（若配置 `result_schema_json` 且缺失/超限/不匹配/携带 `result_error`，原子改落 `status = 'failed'`, `error_code = 'RESULT_SCHEMA_MISMATCH'`, `result_json = NULL` 并保留 `output_md` 等执行产物）；通过则落盘 `result_json`、回填 `threads.native_session_id`、释放 `lease_owner`、递减 `nodes.active_runs_count`、触发通知队列、扫描 `run_dependencies` 唤醒就绪下游 `waiting -> queued` + `hub.wake`、若 `board_topic_id != null` 则触发系统 `handoff` 回写 |
| `claimed` / `running` / `needs_approval` | `failed` | 节点上报或 Cron 超时 | `WHERE id = ? AND status IN ('claimed','running','needs_approval')`（节点上报需带 `lease_owner`） | 释放 `lease_owner`、递减 `nodes.active_runs_count`、触发通知队列（审批超时写入 `APPROVAL_TIMEOUT`）、向下游 `waiting` 依赖方广播派生 `blocked_reason = 'UPSTREAM_FAILED'` 的 `run.updated`、若 `board_topic_id != null` 则触发系统 `handoff` 回写 |
| `claimed` / `running` / `needs_approval` | `cancelled` | 用户或级联取消 | `WHERE id = ? AND status IN ('claimed','running','needs_approval')` | 向 DO 发 `hub.abort`、递减 `nodes.active_runs_count`、触发通知队列、向下游 `waiting` 依赖方广播派生 `blocked_reason = 'UPSTREAM_CANCELLED'` 的 `run.updated`（`cascade` 模式则同步级联取消）、若 `board_topic_id != null` 则触发系统 `handoff` 回写 |

若 `cancelled` 先于节点迟到的 `done` 上报落库，后续节点 `POST /api/v1/runs/:id/complete` 的 CAS 语句因不匹配 `status` 而影响 0 行，服务端返回 `409 INVALID_STATE_TRANSITION` 并保留 `cancelled` 终态。

## 3. 租约（Lease）与超时回收契约

1. **租约签发**：节点在 `POST /api/v1/nodes/:id/claim` 认领成功时，服务端签发 `lease_owner = <node_id>:<conn_nonce>` 与 `lease_expires_at = now + 90s`。
2. **心跳续期**：节点在本地子进程存活期间，每 `30s` 调用一次 `POST /api/v1/runs/:id/heartbeat`（或通过 WebSocket 心跳汇总帧），服务端以 CAS 校验 `lease_owner` 一致后将 `lease_expires_at` 顺延 `90s`。
3. **Needs-Approval 检查点与有界租约驻留**：当 `agy -p` 等适配器输出 `NEEDS_HUMAN_APPROVAL` 并退出 OS 进程时，节点守护进程必须先调用 `POST /api/v1/runs/:id/approval` 将会话 ID、摘要、`output_md` 与 `remote_control_url` 原子持久化并回填 `threads.native_session_id`，随后保留本地 `workdir` 互斥锁与 `30s` 心跳续租并进入有界驻留等待，直到用户在远控完成审批后调用 `POST /api/v1/runs/:id/resolve`（或 `ahub resolve` / Web「标记已放行」）下发 `hub.abort(approval_resolved)` 立即解绑解锁，或取消任务，或单轮 `timeout_sec` 耗尽后节点上报 `failed`（`error_code = 'APPROVAL_TIMEOUT'`）。
4. **僵尸任务回收（Cron Trigger）**：Worker 每分钟运行一次定时检查，扫描满足 `status IN ('claimed', 'running', 'needs_approval') AND lease_expires_at < now` 的记录：
   - 将任务迁移至 `failed`，`error_code = 'NODE_LEASE_EXPIRED'`，`error_message = 'Node lease expired without heartbeat'`；
   - 同步修正所属节点 `active_runs_count`（通过实时统计 `SELECT COUNT(*) FROM runs WHERE node_id = ? AND status IN ('claimed','running','needs_approval')` 重算，防止计数器漂移）；
   - 如任务配置了 `notify_policy_json`，向 `ahub-outbound-notify` 入队失败通知；若绑定了 `board_topic_id`，同步调用内部系统回写助手向该协同主题发布脱敏 `handoff` 消息。
5. **为何失联不自动重新入队**：本地 Coding Agent 可能已修改目标仓库文件或执行过外部命令，自动重放极易制造冲突。因此租约过期统一转为 `failed`，交由用户或上层调用 Agent 检查工作区后决定重跑（可通过 `POST /api/v1/runs/:id/retry` 创建替代 `Run`）。

## 4. 并发与 `workdir` 互斥隔离契约

为了消除「整台机器一把全局锁」造成的阻塞，同时保护同一项目目录不被并发写坏，调度层与节点层执行双层约束：

1. **`waiting` 零资源占用不变量**：处于 `waiting` 状态的任务**绝不**签发 `lease_owner`/`lease_expires_at`，**绝不**占用 `(node_id, workdir)` 互斥锁，**绝不**计入 `nodes.active_runs_count`，也不消耗 `timeout_sec` 预算；所有 `claim` 候选查询严格限定 `status = 'queued'`。
2. **同机跨目录并发**：同一节点可同时运行多个不同 `workdir` 的任务，上限由 `nodes.max_concurrency` 控制（默认 `4`）。
3. **同 `(node_id, workdir)` 串行互斥**：
   - 在云端 `claim` 查询中，排除已经存在任意处于 `claimed | running | needs_approval` 状态任务的 `(node_id, workdir)`；
   - 在节点守护进程本地，额外维护 `map[string]struct{}`（以规范化 `filepath.Clean(workdir)` 为键）的本地互斥锁，双重确保同一目录同一时刻最多只有一个子进程在运行。
4. **认领 SQL 选单规则**：
   在满足 `status = 'queued'` 且其 `(node_id, workdir)` 当前无活跃任务的候选中，按 `priority_order ASC, created_at ASC` 选取前 `K` 个（`K = max_concurrency - active_runs_count`），逐条以 CAS 锁定认领。

## 5. 原生活动注意力状态与多渠道投递聚合契约

### 5.1 `attention_state` 确定性推导规则

D1 查询层与 Web Store 共享同一纯函数逻辑推导每条 `native_events` 的 `attention_state`：

- 当 `event_kind !== 'interaction_needed'` 时，`attention_state` 恒为 `null`。
- 当 `event_kind === 'interaction_needed'` 时，严格按以下优先级顺序求值：
  1. **`acked`**：`ack_at !== null`。
  2. **`superseded`**：`native_session_id !== ''` 且存在另一条相同 `(node_id, agent, native_session_id)` 的 `native_events` 记录满足字典序 `(other.created_at > current.created_at) OR (other.created_at === current.created_at AND other.id > current.id)`（以 `(created_at, id)` 消除同毫秒并列歧义；`native_session_id === ''` 时绝不自动覆盖）。
  3. **`stale`**：不满足前两条，且 `now - Date.parse(created_at) > 24 小时`（`86,400,000 ms`）。
  4. **`open`**：其余情况。**仅 `attention_state === 'open'` 的记录计入 `open_interaction_count`**。

### 5.2 `deliveries_summary` 与汇总状态矩阵（`computeAggregateNotifyStatus`）

针对任意 `(source_kind, source_id)`，控制面从 `notification_deliveries` 聚合 `deliveries_summary = { total, sent, queued, failed }`，并按以下确定性规则更新外层 `notify_status`：

1. **零匹配投递记录（`total === 0`）**：
   - `native_events`：保留 `notify_status = 'skipped'`、`notify_error = 'NO_MATCHING_CHANNELS'`。该取值表示「按预期仅静默归集入库、未配置外发打断路由」的正常默认状态，而非投递故障；Web 主列表严禁将其渲染为异常告警横条（见 [05-web-frontend-spec.md](05-web-frontend-spec.md) §3.1）。
   - `runs`：当 `notify.target === 'none'` 且无匹配路由规则或 Web Push 订阅时保持 `notify_status = 'none'`；当 `notify.target === 'mute'` 时静默抑制三轨全部投递并保持 `notify_status = 'none'`；当 `notify.target === 'channel'`（仅 `admin` Scope）时按指定外部渠道 `notify.channel_id` 定向投递；当显式 `--notify`（`notify.target` 为 `'webhook'` / `'grok'` / `'channel'`）未通过 Fail-Closed 校验（例如发起方无有效 `client` Key Webhook 或指定渠道已禁用/不存在）时，写入失败投递或保留 `'failed'`，**绝不静默吞错或回退至已退役的 `global_legacy` / `node_default`**。
2. **存在至少一条投递记录（`total >= 1`）**：
   - 存在任意 `queued > 0` -> `'queued'`。
   - `sent > 0 && failed === 0` -> `'sent'`。
   - `sent > 0 && failed > 0` -> `native_events.notify_status` 置为 `'partial'`；`runs.notify_status` 为严格兼容既有限定枚举保持 `'sent'`，并由 `deliveries_summary` 精确暴露 `failed` 数量。
   - `sent === 0 && failed > 0` -> `'failed'`（`native_events.notify_error` 写入首条失败投递的 `error_code`）。
   - 全部记录为 `'skipped'` -> `native_events` 置为 `'skipped'`，`runs` 置为 `'none'`。

> **历史账本只读兼容**：`0013` 迁移后，`notification_deliveries` 中历史留存的 `route_mode IN ('node_default', 'global_legacy')` 与 `channel_kind = 'legacy_webhook'` 记录保持只读审计原貌并照常参与聚合展示；所有新增投递写入严格仅产生三轨枚举 `ActiveNotificationRouteMode = 'key' | 'rule' | 'web_push'` 与 `ActiveDeliveryChannelKind = 'bot_webhook' | 'web_push' | 'bark' | 'discord'`。

### 5.3 三轨通知决策模型、订阅过滤键映射与路由矩阵

自 `0013` 迁移与 [RFC-0003](rfcs/RFC-0003-architecture-consolidation.md) §4.3.1 起，早期 `global_legacy` 环境变量回退与 `node_default` 节点级默认绑定已彻底退役，全系统通知扇出收口为**语义正交的三轨模型**与**单一纯决策函数 `planNotificationDeliveries(event, policy, ctx)`**：

1. **Per-Key 回调轨（`route_mode = 'key'`）**：`client` API Key 发起受控任务且 `notify.target !== 'none'` 时，Fail-Closed 回调该发起方 Key 的加密 Webhook。
2. **统一路由规则轨（`route_mode = 'rule'`）**：基于 `notification_channels`（Bark / Discord Webhook / Discord Bot）与 `notification_routes`（含 `channel_kind = 'bot_webhook'` 指向 `client` Bot Key 的规则），按 `(node_id, project_match, event_filter)` 匹配受控任务、原生活动与协同板提问。
3. **浏览器推送轨（`route_mode = 'web_push'`）**：基于 `web_push_subscriptions` 独立维护浏览器设备订阅、节点/事件过滤与 `404`/`410` 自动吊销。

单一决策引擎 `planNotificationDeliveries` 强制执行以下不变量：
- **去重优先级**：同一 `(source_kind, source_id, trigger_event, channel_kind, channel_id)` 按 `key` > `rule` 优先级去重，与 `notification_deliveries` 唯一键严格对齐。
- **Fail-Closed 显影**：当匹配某条规则或显式 `--notify` 的目标通道已失效、已吊销或无权访问目标节点时，必须显式产出失败诊断（`failed` + `CHANNEL_UNBOUND_OR_REVOKED`），**即使同时存在其他健康渠道也绝不静默吞掉该失效告警**。
- **`notify.target = 'none'` 语义**：仅关闭 Per-Key 回调轨（`route_mode = 'key'`），不影响管理员显式配置的 `rule` 与 `web_push` 轨。
- **`notify.target = 'mute'` 语义**：显式关闭本次受控 `Run` 的全部三轨通知（`key`、`rule` 与 `web_push` 均不生成投递行）。
- **`notify.target = 'channel'` 语义（仅限 `admin`）**：携带 `notify.channel_id`（`chn_...`）直接指定外部渠道（Bark / Discord）接收本次 `Run` 通知，**替代** Track 2 `notification_routes` 自动规则匹配（目标渠道已停用或失效时写入 Fail-Closed `failed` `CHANNEL_UNBOUND_OR_REVOKED`）；Track 3 `web_push` 仍独立生效。

`web_push_subscriptions.event_filter_json` 与 `notification_routes.event_filter_json` 共用 8 项带来源前缀的 `PushEventFilterKey`，与投递账本 `notification_deliveries.trigger_event` 一一映射如下：

| `event_filter_json` 订阅键 | `trigger_event` 值 | `source_kind` | 默认勾选（新订阅/新路由） |
| --- | --- | --- | --- |
| `run_needs_approval` | `needs_approval` | `run` | 是 |
| `run_failed` | `failed` | `run` | 是 |
| `run_done` | `done` | `run` | 否 |
| `run_cancelled` | `cancelled` | `run` | 否 |
| `native_interaction_needed` | `interaction_needed` | `native_event` | 是 |
| `native_turn_summary` | `turn_summary` | `native_event` | 否 |
| `native_progress` | `progress` | `native_event` | 否 |
| `board_question_opened` | `question_opened` | `board_message` | 是 |

新注册浏览器 Web Push 订阅与新建路由规则省略 `event_filter` 时，均默认使用 `DEFAULT_PUSH_EVENT_FILTER`（`["run_needs_approval", "run_failed", "native_interaction_needed", "board_question_opened"]`）。三轨路由边界如下：

| 事件来源 | Per-Key 回调轨（`route_mode = 'key'`） | 统一路由规则轨（`route_mode = 'rule'`） | 浏览器推送轨（`route_mode = 'web_push'`） |
| --- | --- | --- | --- |
| `native_events` | 不适用（原生活动由 `node` 凭证上报，无 `client` 回调方） | 匹配 `enabled = 1`、`node_id`（空为任意节点）、`project_match`（匹配工作区 `projectKey`、目录基名或路径边界前缀）与 `native_<event_kind>`；目标可为 `bark`、`discord` 或 `bot_webhook`（校验 `client` Key 未吊销、已配 Webhook 且统一复用 `auth.ts` 节点可见性 `bound_node_id` + `allowed_nodes_json`）；非紧急事件受静默防抖窗与冷却窗统一约束 | 匹配 `enabled = 1 AND revoked_at IS NULL`、`node_filter_json`（空数组为全部节点）及 `native_<event_kind>` |
| `board_message`（**仅限 `kind = 'question'`**） | 不适用（协同板不开放 `--notify`） | 仅 `kind = 'question'` 匹配 `enabled = 1`、`event_filter_json` 包含 `board_question_opened`、`node_id` 为空或命中 `source_node`，且 `project_match` 为空或命中 `topic.channel`（精确、前缀或末段名称）；`note` / `handoff` / `artifact`（含受控 `Run` 终态自动回写 `handoff`）零投递行 | 仅 `kind = 'question'` 匹配 `enabled = 1 AND revoked_at IS NULL`、`event_filter_json` 包含 `board_question_opened`，且 `node_filter_json` 为空 `[]` 或（`source_node` 非空且命中 `node_filter_json`）；`note` / `handoff` / `artifact` 零投递行 |
| 人工 / `admin` 发起的 `runs`（`depth = 0`） | 不适用（无 `client` Per-Key Webhook；`global_legacy` 与 `node_default` 已退役，不回退环境变量） | 匹配 `enabled = 1`、`node_id`、`project_match`（工作区 `projectKey` 或 `run.workdir`）与 `run_<status>`（`0013` 已将存量节点默认 Bot 迁入本轨） | 匹配 `node_filter_json` 与 `run_<status>` |
| `client` Key 发起的 `runs`（`depth = 0`） | 仅当显式传 `--notify`（`notify.target !== 'none'` 且命中 `notify.events`）时锁定发起方 `client` Key 自身加密 Webhook（Fail-Closed，绝不回退其他通道）；`target = 'none'` 时跳过本轨 | 匹配 `enabled = 1`、`node_id`、`project_match` 与 `run_<status>`（仅由管理员在控制面显式配置的规则触发；与本任务 `key` 轨命中同一 `(channel_kind, channel_id)` 时由 `key` 轨优先去重） | 仅向匹配 `node_filter_json` 的管理员订阅推送 `needs_approval` 与 `failed`（`done` / `cancelled` 绝不触发） |
| 衍生子任务 `runs`（`depth >= 1`） | 仅当 `client` 显式传 `--notify` 且有效时按发起方 Key 回调；无默认回退 | 静默（`depth >= 1` 子任务不触发 `notification_routes`，防止子任务通知风暴） | 静默（不向管理员推送 Web Push，防止子任务通知风暴） |

**Discord Bot 发送方式（`0012`）在路由矩阵中的位置**：`discord_transport = 'bot'` 的渠道仍是 `channel_kind = 'discord'` 的外部渠道，位于上表「统一路由规则轨（`route_mode = 'rule'`）」，匹配规则、账本唯一键去重、静默防抖与冷却窗、`depth >= 1` 静默规则全部不变。差异只有两处：

1. **渠道有效性**：除 `notification_channels.enabled = 1` 外，还要求 `discord_app_id IS NOT NULL` 且所引用 Bot 满足 §1.7 的 `discord_app_valid`；不校验绑定 Key 的 `allowed_nodes`（Key 权限约束卡片按钮的执行，不约束卡片的送达）。路由列表的 `channel_valid`、决策引擎与投递消费端共用同一谓词；无效通道触发 Fail-Closed 显影标 `failed`（`CHANNEL_UNBOUND_OR_REVOKED`）并 `ack()`。
2. **发送载荷**：消费端以所引用 Bot 的 Token 调用 `POST {DISCORD_API_BASE}/channels/{channel_id}/messages` 发送带按钮的交互卡片（载荷见 [03-api-and-ws-protocol.md](03-api-and-ws-protocol.md) §4.5），成功后写入 `external_message_id`。

卡片按钮的点击回到发送该卡片的 Bot 入站地址，并以该 Bot 的绑定 Key 鉴权。因此把只限 `admin` 的卡片（`board_question_opened`、`native_interaction_needed`）路由到绑定 `client` Key 的 Bot 时，卡片照常送达，但不渲染该 Key 无权执行的按钮。

#### 5.3.1 `NOTIFY_QUEUE` 消息契约与跨入口 Discord 卡片反向刷新（RFC-0002 Slice D）

`NOTIFY_QUEUE`（队列名 `ahub-outbound-notify`）承载两类判别联合消息：

1. **单渠道投递消息**：`{ kind: "delivery", delivery_id: string, bypass_coalesce?: boolean }`，按投递明细行逐通道执行外发与重试。
2. **Discord 卡片异步刷新消息（RFC-0002 Slice D）**：`{ kind: "discord_card_sync", source_kind: "run" | "native_event" | "board_message", source_id: string }`，零新增 D1 迁移。

跨入口卡片刷新契约：

- **触发点**：当 Web、CLI、Cron 或取消确认流程完成以下状态迁移且 D1 落库后，异步向 `NOTIFY_QUEUE` 入队 `{ kind: "discord_card_sync", source_kind, source_id }`（接口与 Cron **绝不同步等待 Discord REST**）：
  - `cancelRun`（受控任务取消）
  - `resolveRunApproval`（人工审批放行）
  - `completeRun`（受控任务离开 `needs_approval` 或进入终态）
  - `ackNativeEvent`（原生活动 `interaction_needed` 确认已处理）
  - `answerBoardQuestion` / `expireOpenBoardQuestions`（协同板提问答复或超时过期）
- **消费端执行**：查询 `notification_deliveries WHERE source_kind = ? AND source_id = ? AND channel_kind = 'discord' AND status = 'sent' AND external_message_id != ''`，联表复核对应 `notification_channels`（`discord_transport = 'bot'`、`enabled = 1`）与 `discord_apps`（满足 `discord_app_valid`）后，解密 Bot Token 与 `channel_id`，调用 `PATCH {DISCORD_API_BASE}/channels/{discord_channel_id}/messages/{external_message_id}` 更新卡片摘要为最新终态、移除交互操作按钮并仅保留深链 Link Button。
- **状态码处置与隐私不变量**：`200` -> `ack()`；`403` / `404` -> 视为收敛直接 `ack()` 不重试；`429` -> 按 `retry_after` 限幅退避重试；`5xx` / `10 秒` 超时 -> 指数退避最多 `5` 次；严格保持 `external_message_id` 永不出现在任何 REST 响应或 WebSocket 帧中（详见 [03-api-and-ws-protocol.md](03-api-and-ws-protocol.md) §4.6）。

#### 非紧急原生通知的静默防抖与同会话冷却规则

为消除终端连续短问答带来的逐轮外呼轰炸，控制面对非紧急原生事件（`turn_summary`、`progress`）实施双层节流，而「原生活动」时间线与 `/ws/stream` 仍保持 `0ms` 实时入库与广播：

1. **紧急事件直通（`0s` 延迟、零冷却）**：`native_interaction_needed`、`run_needs_approval`、`run_failed`、`run_done`、`run_cancelled` 以及人工在控制台指定 `delivery_id` 发起的单通道重推（`bypass_coalesce: true`）一律立即入队投递，绝不延迟或因冷却跳过。
2. **静默防抖窗与后继覆盖消解（默认 `60s`，环境变量 `NATIVE_NOTIFY_QUIET_SEC`，范围 `0..3600`）**：
   - `turn_summary` 与 `progress` 入队时设置 `delaySeconds = quietSec`。
   - 新事件入库且 `native_session_id != ''` 时，主动将同 `(node_id, agent, native_session_id)` 下早于当前事件且仍处于 `queued` 状态的旧 `turn_summary` / `progress` 投递行收敛为 `status = 'skipped'`（`SUPERSEDED_BY_NEWER_TURN`），并重算旧事件聚合状态；队列消费端在投递前再次复核是否存在更新的同会话事件，确保旧轮次绝不延迟抢跑。
3. **同会话冷却窗（默认 `300s`，环境变量 `NATIVE_NOTIFY_COOLDOWN_SEC`，范围 `0..86400`）**：
   - 当 `native_session_id != ''` 且同一 `(node_id, agent, native_session_id, channel_kind, channel_id)` 在 `[now - cooldownSec, now]` 内已存在 `status = 'sent'` 的非紧急（`turn_summary` / `progress`）投递时，入库期直接落盘 `status = 'skipped'`（`SESSION_COOLDOWN_ACTIVE`）且不再入队，消费端在发送前亦二次复核。
   - 若所有候选通道均被跳过，外层 `native_events.notify_status` 按规则收敛为 `'skipped'` 并写入对应诊断码（`NO_MATCHING_CHANNELS` / `SUPERSEDED_BY_NEWER_TURN` / `SESSION_COOLDOWN_ACTIVE`）。

### 5.4 D1-First 恢复闭环与 Cron 周期治理契约

`agent-hub` 坚持「D1 唯一事实源 + 单全局 `NodeHub` DO 纯瞬态信令」拓扑。所有已提交 D1 事务后的 `doPost`（DO 唤醒与广播推送）必须捕获瞬态异常并记录诊断日志，**绝不将已落盘的业务变更翻成 HTTP `500`**（避免调用方在无幂等键时重复提交）；任何瞬态丢失的唤醒、断连或入队均由每分钟执行的 Cron Trigger（`scheduled`）按 D1 状态对账闭环（单项治理失败仅记日志，绝不阻塞其余周期任务）：

1. **僵尸租约回收（`reapExpiredLeases`）**：扫描 `status IN ('claimed', 'running', 'needs_approval') AND lease_expires_at < now` 的任务，CAS 迁至 `failed`（`NODE_LEASE_EXPIRED`）、重算节点 `active_runs_count`、触发通知入队与 `board_topic_id` 系统 `handoff` 回写，并在原状态涉及可操作卡片时入队 `discord_card_sync`。
2. **兜底 ① — 定时到期与孤儿纯依赖 `waiting` 唤醒（`wakeDueWaitingRuns`）**：放宽扫描条件为 `status = 'waiting' AND (scheduled_at IS NULL OR scheduled_at <= now)` 且 D1 中不存在非 `done` 的 `run_dependencies` 前置记录（既覆盖定时到期任务，也兜底唤醒因瞬态异常滞留的纯依赖孤儿 `waiting` 任务），以 CAS `WHERE id = ? AND status = 'waiting'` 推进为 `queued`，写入系统事件并按 `node_id` 合并调用 DO `hub.wake` 及广播 `run.updated`。
3. **兜底 ② — DO 驱逐孤儿 `online` 节点离线收割（`reapStaleOnlineNodes`）**：扫描 `nodes WHERE status = 'online' AND (last_seen_at IS NULL OR last_seen_at < now - threshold)`（默认阈值对齐 `LEASE_TTL_SECONDS`，即 `90 秒`，远大于 `25 秒` 的 `node.ping` 心跳周期），将因 DO 驱逐未收到 `webSocketClose` 而滞留为 `online` 的节点以 CAS 置为 `offline` 并广播 `node.status`。
4. **兜底 ③ — 卡滞 `queued` 投递行重入队（`requeueStuckDeliveries`）**：利用 `idx_deliveries_status_updated` 扫描超过安全滞留阈值仍停留在 `status = 'queued'` 的孤儿 `notification_deliveries` 行（非紧急原生事件 `turn_summary` / `progress` 自动计入 `NATIVE_NOTIFY_QUIET_SEC` 延迟窗口后再判定卡滞，避免早于防抖窗抢跑；单次批量上限防洪峰），刷新 `updated_at` 并向 `NOTIFY_QUEUE` 重新投递 `{ kind: "delivery", delivery_id }`。
5. **留存清理**：按 `NATIVE_EVENTS_RETENTION_DAYS`（默认 `30` 天）分批（单次上限 `500` 条）滚动删除 `created_at < now - retentionDays` 的过期 `native_events` 与对应 `notification_deliveries`；按 `BOARD_EVENTS_RETENTION_DAYS`（默认 `90` 天）分批清理过期的 `board_events` 事件游标与关联已过期 `board_message` 投递行，**永久保留 `board_topics` 与 `board_messages` 实体**（`threads` / `runs` 保持现有留存策略不变）。
6. **提问过期与状态自动恢复（`expireOpenBoardQuestions`）**：扫描 `board_messages` 中满足 `kind = 'question' AND question_state = 'open' AND question_expires_at IS NOT NULL AND question_expires_at < now` 的记录，CAS 置为 `question_state = 'expired'`、写入 `board_events`（`event_type = 'question.expired'`），并在该主题已无其余 `open` 提问且当前 `status = 'blocked'`、`previous_status != ''` 时恢复 `status = previous_status`（清空 `previous_status = ''`）、经 DO 广播 `board.topic_updated` 与 `board.message_created`，并异步入队 `{ kind: "discord_card_sync", source_kind: "board_message", source_id }` 刷新对应 Discord 卡片。
7. **Discord 派单草稿清理（`pruneExpiredDiscordRunDrafts`）**：利用 `idx_discord_run_drafts_expires` 分批（单次上限 `500` 条）删除 `expires_at < now` 的 `discord_run_drafts` 行。

## 6. 跨机协同板状态机、提问联锁与频道权限契约

### 6.1 协同主题 5 态与提问 4 态联锁规则

- **`board_topics.status`（5 态）**：`todo`（待开始）、`in_progress`（进行中）、`blocked`（阻塞/待确认）、`done`（已完成）、`archived`（已归档）。其中 `previous_status` 仅允许 `'' | 'todo' | 'in_progress'`。
- **`board_messages.question_state`（仅 `kind = 'question'`）**：`open` -> `answered` | `expired` | `cancelled`。其余消息类型（`note`、`handoff`、`answer`、`artifact`）固定为 `''`。
- **提问开启联锁**：当向主题提交 `kind = 'question'`（初始 `question_state = 'open'`）时，若主题当前 `status IN ('todo', 'in_progress')`，同一事务内记录 `previous_status = status` 并将 `status` 原子推进为 `'blocked'`（若已在 `'blocked'`，保留原 `previous_status` 不覆盖）。
- **单语句 CAS 作答与状态恢复**：仅 `admin` 作用域可调用 `POST /api/v1/board/messages/:id/answer`，执行如下单语句 CAS：
  ```sql
  UPDATE board_messages
  SET question_state = 'answered', answered_message_id = ?, answered_at = ?
  WHERE id = ? AND kind = 'question' AND question_state = 'open';
  ```
  若 `changes === 0`（问题不存在或已非 `open`），控制面直接拒绝并返回 `409 INVALID_STATE_TRANSITION`（不存在返回 `404 NOT_FOUND`）。当该问题转为 `answered`、`expired` 或 `cancelled` 后，若同一主题内已无其他 `question_state = 'open'` 的消息，且主题仍处于 `status = 'blocked'` 且 `previous_status != ''`，控制面自动恢复 `status = previous_status` 并清空 `previous_status = ''`。

### 6.2 `client` 频道前缀 Fail-Closed 授权规则

- `admin`（及 Cloudflare Access Web 会话）拥有全频道读写与独家答复提问权限。
- `node` Scope 对全部 `/api/v1/board/*` 接口返回 `403 FORBIDDEN_SCOPE`。
- `client` Scope 按 `api_keys.allowed_board_prefixes_json` 执行段边界前缀校验（默认 `'[]'` 拒绝全部读写，返回 `403 FORBIDDEN_SCOPE`）：
  - 若数组包含 `"*"`：允许读写全部频道（仍禁止调用 `/answer`）。
  - 否则，目标频道 `channel` 必须至少匹配数组中的一项前缀 `p`：`channel === p || channel.startsWith(p + "/")`（严格按 `/` 分段匹配，防止 `"proj/a"` 误放行 `"proj/ab"`）。
- `POST /api/v1/board/topics/reorder` 在 Slice 1a 完整落地并按 `channel` 校验前缀权限；前端 `@dnd-kit` 4 列看板拖拽 UI 与快捷键流延后至 **Slice 1b**。
