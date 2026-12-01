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
