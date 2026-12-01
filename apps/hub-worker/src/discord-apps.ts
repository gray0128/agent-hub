import { type ApiKeyPrincipalRow, isDiscordAppValid } from "./auth";
import { parseStringArray } from "./db";
import { buildDiscordCommands, discordRequest, SNOWFLAKE_RE } from "./discord";
import { CONTROL_CHARS_RE, KEY_ID_RE, normalizeHubPublicUrl } from "./notify-channels";
import { type ApiScope, type Env, HubError } from "./types";
import { nowIso } from "./ulid";
import { asOptionalBoolean, asOptionalString, asRecord, rejectUnknownKeys } from "./validation";
import { decryptJsonSecret, encryptJsonSecret } from "./webhook-crypto";

// `discord_apps` registry (RFC-0002 §5.1, 03 §2.8.1): boundary parsing, Discord-side credential check,
// encrypted Bot Token storage and the single validity predicate shared by inbound auth, channel listing
// and the queue consumer.

const PUBLIC_KEY_RE = /^[0-9a-fA-F]{64}$/;
const BOT_TOKEN_RE = /^[\x21-\x7E]{1,256}$/;
const COMMAND_NAME_RE = /^[a-z0-9_-]{1,32}$/;

export type DiscordAppKeyScope = "admin" | "client";

export interface DiscordAppRecord {
  application_id: string;
  name: string;
  key_id: string;
  key_name: string;
  key_scope: DiscordAppKeyScope;
  allowed_user_ids: string[];
  command_name: string;
  enabled: boolean;
  valid: boolean;
  interactions_url: string;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

/** `discord_apps` joined with its bound key; carries everything needed to build an `AuthPrincipal`. */
export interface DiscordAppAuthRow extends ApiKeyPrincipalRow {
  application_id: string;
  name: string;
  key_id: string;
  public_key: string;
  bot_token_ciphertext: string;
  allowed_user_ids_json: string;
  command_name: string;
  enabled: number;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
  key_name: string;
  key_revoked_at: string | null;
}

const APP_SELECT_SQL = `SELECT da.application_id, da.name, da.key_id, da.public_key, da.bot_token_ciphertext,
       da.allowed_user_ids_json, da.command_name, da.enabled, da.last_used_at, da.created_at, da.updated_at,
       k.id, k.name AS key_name, k.scope, k.revoked_at AS key_revoked_at, k.bound_node_id,
       k.allowed_nodes_json, k.allowed_board_prefixes_json, k.allow_unsandboxed, k.max_depth_limit
FROM discord_apps da
JOIN api_keys k ON k.id = da.key_id`;

function mapAppRecord(row: DiscordAppAuthRow, env: Env): DiscordAppRecord {
  if (row.scope !== "admin" && row.scope !== "client") {
    throw new HubError(
      500,
      "INTERNAL_ERROR",
      `Discord app '${row.application_id}' is bound to unsupported key scope '${row.scope}'.`
    );
  }
  return {
    application_id: row.application_id,
    name: row.name,
    key_id: row.key_id,
    key_name: row.key_name,
    key_scope: row.scope,
    allowed_user_ids: parseStringArray(row.allowed_user_ids_json),
    command_name: row.command_name,
    enabled: row.enabled === 1,
    valid: isDiscordAppValid(row),
    interactions_url: `${normalizeHubPublicUrl(env.HUB_PUBLIC_URL)}/api/v1/discord/interactions/${row.application_id}`,
    last_used_at: row.last_used_at,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

// ---------------------------------------------------------------------------
// Boundary parsing
// ---------------------------------------------------------------------------

export interface CreateDiscordAppInput {
  applicationId: string;
  publicKey: string;
  botToken: string;
  keyId: string;
  allowedUserIds: string[];
  commandName: string;
}

export interface PatchDiscordAppInput {
  keyId?: string;
  botToken?: string;
  allowedUserIds?: string[];
  commandName?: string;
  enabled?: boolean;
  name?: string;
}

function parseUserIdList(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 10) {
    throw new HubError(400, "BAD_REQUEST", "Field 'allowed_user_ids' must be an array of 1..10 Discord user IDs.");
  }
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !SNOWFLAKE_RE.test(item)) {
      throw new HubError(400, "BAD_REQUEST", "Field 'allowed_user_ids' items must be Discord Snowflake IDs.");
    }
    if (seen.has(item)) {
      throw new HubError(400, "BAD_REQUEST", `Duplicate Discord user ID '${item}' in 'allowed_user_ids'.`);
    }
    seen.add(item);
  }
  return [...seen];
}

function parseField(obj: Record<string, unknown>, key: string, re: RegExp, what: string): string | undefined {
  const v = asOptionalString(obj, key);
  if (v !== undefined && !re.test(v)) {
    throw new HubError(400, "BAD_REQUEST", `Field '${key}' must be ${what}.`);
  }
  return v;
}

export function parseCreateDiscordAppRequest(raw: unknown): CreateDiscordAppInput {
  const obj = asRecord(raw, "DiscordAppCreateRequest");
  rejectUnknownKeys(
    obj,
    ["application_id", "public_key", "bot_token", "key_id", "allowed_user_ids", "command_name"],
    "DiscordAppCreateRequest"
  );
  const applicationId = parseField(obj, "application_id", SNOWFLAKE_RE, "a Discord Snowflake ID");
  const publicKey = parseField(obj, "public_key", PUBLIC_KEY_RE, "64 hex characters");
  const botToken = parseField(obj, "bot_token", BOT_TOKEN_RE, "1..256 visible ASCII characters");
  const keyId = parseField(obj, "key_id", KEY_ID_RE, "a key_* ID");
  if (!applicationId || !publicKey || !botToken || !keyId || obj["allowed_user_ids"] === undefined) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      "application_id, public_key, bot_token, key_id and allowed_user_ids are required."
    );
  }
  return {
    applicationId,
    publicKey: publicKey.toLowerCase(),
    botToken,
    keyId,
    allowedUserIds: parseUserIdList(obj["allowed_user_ids"]),
    commandName: parseField(obj, "command_name", COMMAND_NAME_RE, "^[a-z0-9_-]{1,32}$") ?? "ahub"
  };
}

export function parsePatchDiscordAppRequest(raw: unknown): PatchDiscordAppInput {
  const obj = asRecord(raw, "DiscordAppPatchRequest");
  rejectUnknownKeys(
    obj,
    ["key_id", "bot_token", "allowed_user_ids", "command_name", "enabled", "name"],
    "DiscordAppPatchRequest"
  );
  if (Object.keys(obj).length === 0) {
    throw new HubError(400, "BAD_REQUEST", "DiscordAppPatchRequest must specify at least one field.");
  }
  const out: PatchDiscordAppInput = {};
  const keyId = parseField(obj, "key_id", KEY_ID_RE, "a key_* ID");
  if (keyId !== undefined) out.keyId = keyId;
  const botToken = parseField(obj, "bot_token", BOT_TOKEN_RE, "1..256 visible ASCII characters");
  if (botToken !== undefined) out.botToken = botToken;
  if (obj["allowed_user_ids"] !== undefined) out.allowedUserIds = parseUserIdList(obj["allowed_user_ids"]);
  const commandName = parseField(obj, "command_name", COMMAND_NAME_RE, "^[a-z0-9_-]{1,32}$");
  if (commandName !== undefined) out.commandName = commandName;
  const enabled = asOptionalBoolean(obj, "enabled");
  if (enabled !== undefined) out.enabled = enabled;
  const name = asOptionalString(obj, "name", 100);
  if (name !== undefined) {
    if (CONTROL_CHARS_RE.test(name)) {
      throw new HubError(400, "BAD_REQUEST", "Field 'name' must not contain control characters.");
    }
    out.name = name;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Secrets and Discord-side verification
// ---------------------------------------------------------------------------

function requireDiscordEncryptionKey(env: Env): string {
  const key = env.WEBHOOK_ENCRYPTION_KEY?.trim();
  if (!key) {
    throw new HubError(503, "DISCORD_NOT_CONFIGURED", "WEBHOOK_ENCRYPTION_KEY is not configured.");
  }
  return key;
}

export async function decryptBotToken(env: Env, ciphertext: string): Promise<string> {
  const secret = await decryptJsonSecret<{ bot_token?: unknown }>(requireDiscordEncryptionKey(env), ciphertext);
  if (typeof secret?.bot_token !== "string" || !secret.bot_token) {
    throw new HubError(500, "INTERNAL_ERROR", "Stored Discord Bot token is malformed.");
  }
  return secret.bot_token;
}

/** `GET /applications/@me` must echo the claimed application ID and public key; returns the app name. */
async function verifyDiscordAppCredentials(
  env: Env,
  botToken: string,
  applicationId: string,
  publicKey: string
): Promise<string> {
  const res = await discordRequest(env, "GET", "/applications/@me", { botToken });
  if (res.status !== 200 || !res.json || typeof res.json !== "object") {
    throw new HubError(400, "DISCORD_APP_VERIFY_FAILED", "Discord rejected the Bot token.", {
      http_status: res.status
    });
  }
  const me = res.json as { id?: unknown; verify_key?: unknown; name?: unknown };
  const mismatched: string[] = [];
  if (me.id !== applicationId) mismatched.push("application_id");
  if (typeof me.verify_key !== "string" || me.verify_key.toLowerCase() !== publicKey) mismatched.push("public_key");
  if (mismatched.length > 0) {
    throw new HubError(400, "DISCORD_APP_VERIFY_FAILED", "Bot token does not belong to this application.", {
      http_status: res.status,
      mismatched_fields: mismatched
    });
  }
  return typeof me.name === "string" ? me.name.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 100) : "";
}

async function assertBindableKey(db: D1Database, keyId: string): Promise<void> {
  const key = await db
    .prepare(`SELECT scope, revoked_at FROM api_keys WHERE id = ?1 LIMIT 1`)
    .bind(keyId)
    .first<{ scope: ApiScope; revoked_at: string | null }>();
  if (!key || key.revoked_at !== null || (key.scope !== "admin" && key.scope !== "client")) {
    throw new HubError(400, "BAD_REQUEST", `key_id '${keyId}' must reference an active admin or client key.`);
  }
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export async function loadDiscordApp(db: D1Database, applicationId: string): Promise<DiscordAppAuthRow | null> {
  if (!SNOWFLAKE_RE.test(applicationId)) return null;
  return db.prepare(`${APP_SELECT_SQL} WHERE da.application_id = ?1 LIMIT 1`).bind(applicationId).first<DiscordAppAuthRow>();
}

async function requireDiscordApp(db: D1Database, applicationId: string): Promise<DiscordAppAuthRow> {
  const row = await loadDiscordApp(db, applicationId);
  if (!row) {
    throw new HubError(404, "NOT_FOUND", `Discord app '${applicationId}' not found.`);
  }
  return row;
}

export async function listDiscordApps(env: Env): Promise<DiscordAppRecord[]> {
  const res = await env.DB.prepare(`${APP_SELECT_SQL} ORDER BY da.created_at ASC, da.application_id ASC`).all<DiscordAppAuthRow>();
  return (res.results ?? []).map((row) => mapAppRecord(row, env));
}

export async function createDiscordApp(env: Env, input: CreateDiscordAppInput): Promise<DiscordAppRecord> {
  const encKey = requireDiscordEncryptionKey(env);
  await assertBindableKey(env.DB, input.keyId);
  const existing = await env.DB
    .prepare(`SELECT application_id FROM discord_apps WHERE application_id = ?1 LIMIT 1`)
    .bind(input.applicationId)
    .first();
  if (existing) {
    throw new HubError(400, "BAD_REQUEST", `Discord app '${input.applicationId}' is already registered.`);
  }
  const name = await verifyDiscordAppCredentials(env, input.botToken, input.applicationId, input.publicKey);
  const ciphertext = await encryptJsonSecret(encKey, { bot_token: input.botToken });
  const now = nowIso();
  await env.DB
    .prepare(
      `INSERT INTO discord_apps (
         application_id, name, key_id, public_key, bot_token_ciphertext,
         allowed_user_ids_json, command_name, enabled, last_used_at, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, NULL, ?8, ?8)`
    )
    .bind(
      input.applicationId,
      name,
      input.keyId,
      input.publicKey,
      ciphertext,
      JSON.stringify(input.allowedUserIds),
      input.commandName,
      now
    )
    .run();
  return mapAppRecord(await requireDiscordApp(env.DB, input.applicationId), env);
}

export async function patchDiscordApp(
  env: Env,
  applicationId: string,
  patch: PatchDiscordAppInput
): Promise<DiscordAppRecord> {
  const existing = await requireDiscordApp(env.DB, applicationId);
  if (patch.keyId !== undefined) {
    await assertBindableKey(env.DB, patch.keyId);
  }
  let ciphertext = existing.bot_token_ciphertext;
  let name = patch.name ?? existing.name;
  if (patch.botToken !== undefined) {
    const encKey = requireDiscordEncryptionKey(env);
    const verifiedName = await verifyDiscordAppCredentials(
      env,
      patch.botToken,
      existing.application_id,
      existing.public_key
    );
    ciphertext = await encryptJsonSecret(encKey, { bot_token: patch.botToken });
    if (patch.name === undefined) name = verifiedName;
  }
  await env.DB
    .prepare(
      `UPDATE discord_apps
       SET name = ?1, key_id = ?2, bot_token_ciphertext = ?3, allowed_user_ids_json = ?4,
           command_name = ?5, enabled = ?6, updated_at = ?7
       WHERE application_id = ?8`
    )
    .bind(
      name,
      patch.keyId ?? existing.key_id,
      ciphertext,
      patch.allowedUserIds !== undefined ? JSON.stringify(patch.allowedUserIds) : existing.allowed_user_ids_json,
      patch.commandName ?? existing.command_name,
      patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled,
      nowIso(),
      applicationId
    )
    .run();
  return mapAppRecord(await requireDiscordApp(env.DB, applicationId), env);
}

export async function deleteDiscordApp(
  db: D1Database,
  applicationId: string
): Promise<{ deletedId: string; invalidatedChannelsCount: number }> {
  await requireDiscordApp(db, applicationId);
  const refs = await db
    .prepare(`SELECT COUNT(*) AS n FROM notification_channels WHERE discord_app_id = ?1`)
    .bind(applicationId)
    .first<{ n: number }>();
  // FK actions null out channel references (ON DELETE SET NULL) and drop drafts (ON DELETE CASCADE).
  await db.prepare(`DELETE FROM discord_apps WHERE application_id = ?1`).bind(applicationId).run();
  return { deletedId: applicationId, invalidatedChannelsCount: Number(refs?.n ?? 0) };
}

export async function syncDiscordAppCommands(
  env: Env,
  applicationId: string
): Promise<{ applicationId: string; commandName: string; syncedCount: number }> {
  const app = await requireDiscordApp(env.DB, applicationId);
  const botToken = await decryptBotToken(env, app.bot_token_ciphertext);
  const res = await discordRequest(env, "PUT", `/applications/${applicationId}/commands`, {
    botToken,
    body: buildDiscordCommands(app.command_name)
  });
  if (res.status === null || res.status < 200 || res.status >= 300) {
    throw new HubError(400, "DISCORD_APP_VERIFY_FAILED", "Discord rejected the command registration.", {
      http_status: res.status
    });
  }
  return {
    applicationId,
    commandName: app.command_name,
    syncedCount: Array.isArray(res.json) ? res.json.length : 0
  };
}

export async function touchDiscordAppLastUsed(db: D1Database, applicationId: string): Promise<void> {
  await db
    .prepare(`UPDATE discord_apps SET last_used_at = ?1 WHERE application_id = ?2`)
    .bind(nowIso(), applicationId)
    .run();
}
