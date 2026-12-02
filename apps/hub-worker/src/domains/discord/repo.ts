import {
  type DiscordAppKeyScope,
  type DiscordAppRecord,
  SNOWFLAKE_RE
} from "@ahub/contracts";
import { type ApiKeyPrincipalRow, isDiscordAppValid } from "../../auth";
import { normalizeHubPublicUrl, nowIso } from "../../shared/ids";
import { parseStringArray } from "../../shared/json";
import { type ApiScope, type Env, HubError } from "../../types";
import { decryptJsonSecret, encryptJsonSecret, getEnvKeyRing } from "../../webhook-crypto";
import { buildDiscordCommands, discordRequest } from "./protocol";
import type { CreateDiscordAppInput, PatchDiscordAppInput } from "./schema";

export type { DiscordAppKeyScope, DiscordAppRecord };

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

function requireDiscordEncryptionKey(env: Env): string {
  const key = env.WEBHOOK_ENCRYPTION_KEY?.trim();
  if (!key) {
    throw new HubError(503, "DISCORD_NOT_CONFIGURED", "WEBHOOK_ENCRYPTION_KEY is not configured.");
  }
  return key;
}

export async function decryptBotToken(env: Env, ciphertext: string): Promise<string> {
  requireDiscordEncryptionKey(env);
  const secret = await decryptJsonSecret<{ bot_token?: unknown }>(getEnvKeyRing(env), ciphertext);
  if (typeof secret?.bot_token !== "string" || !secret.bot_token) {
    throw new HubError(500, "INTERNAL_ERROR", "Stored Discord Bot token is malformed.");
  }
  return secret.bot_token;
}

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
  if (typeof me.verify_key !== "string" || me.verify_key.toLowerCase() !== publicKey) {
    mismatched.push("public_key");
  }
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

export async function loadDiscordApp(db: D1Database, applicationId: string): Promise<DiscordAppAuthRow | null> {
  if (!SNOWFLAKE_RE.test(applicationId)) return null;
  return db
    .prepare(`${APP_SELECT_SQL} WHERE da.application_id = ?1 LIMIT 1`)
    .bind(applicationId)
    .first<DiscordAppAuthRow>();
}

async function requireDiscordApp(db: D1Database, applicationId: string): Promise<DiscordAppAuthRow> {
  const row = await loadDiscordApp(db, applicationId);
  if (!row) {
    throw new HubError(404, "NOT_FOUND", `Discord app '${applicationId}' not found.`);
  }
  return row;
}

export async function listDiscordApps(env: Env): Promise<DiscordAppRecord[]> {
  const res = await env.DB.prepare(`${APP_SELECT_SQL} ORDER BY da.created_at ASC, da.application_id ASC`).all<
    DiscordAppAuthRow
  >();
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
