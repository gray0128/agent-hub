PRAGMA foreign_keys = ON;

-- 1. 收敛存量默认节点 Bot 触发事件：仅将仍持有 0007 精确 7 项默认值的行收敛为 4 项受控任务事件，保留自定义配置
UPDATE nodes
SET default_notify_events_json = '["run_needs_approval","run_failed","run_done","run_cancelled"]'
WHERE default_notify_events_json = '["run_needs_approval","run_failed","run_done","run_cancelled","native_interaction_needed","native_turn_summary","native_progress"]';

-- 2. 外部通知渠道表（自建 Bark Server v2 / Discord Incoming Webhook）
CREATE TABLE IF NOT EXISTS notification_channels (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('bark', 'discord')),
  name TEXT NOT NULL,
  target_host TEXT NOT NULL,
  config_ciphertext TEXT NOT NULL,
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

-- 3. 按设备 + 项目粒度的通知路由规则表
CREATE TABLE IF NOT EXISTS notification_routes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  node_id TEXT NOT NULL DEFAULT '',
  project_match TEXT NOT NULL DEFAULT '',
  channel_kind TEXT NOT NULL CHECK (channel_kind IN ('bark', 'discord', 'bot_webhook')),
  channel_id TEXT NOT NULL,
  event_filter_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_notify_routes_enabled_node
  ON notification_routes (enabled, node_id);

-- 4. 重建 notification_deliveries（v3）：扩展 channel_kind 支持 'bark'/'discord'，route_mode 支持 'rule'，并重建全部 3 个索引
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
