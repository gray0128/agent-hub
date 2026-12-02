import { type ApiKeyRow, ensureNodePlaceholder } from "../../shared/db-helpers";
import { newId, nowIso } from "../../shared/ids";
import { parseStringArray } from "../../shared/json";
import { type ApiKeyRecord, type ApiScope, HubError } from "../../types";

export function mapApiKeyRow(row: ApiKeyRow): ApiKeyRecord {
  return {
    id: row.id,
    name: row.name,
    scope: row.scope,
    bound_node_id: row.bound_node_id,
    key_prefix: row.key_prefix,
    allowed_nodes: parseStringArray(row.allowed_nodes_json),
    allowed_board_prefixes: parseStringArray(row.allowed_board_prefixes_json ?? "[]"),
    allow_unsandboxed: row.allow_unsandboxed === 1,
    max_depth_limit: row.max_depth_limit,
    notify_webhook_host: row.notify_webhook_host ?? "",
    has_webhook: Boolean(row.notify_webhook_ciphertext),
    revoked_at: row.revoked_at,
    last_used_at: row.last_used_at,
    created_at: row.created_at
  };
}

export async function listApiKeys(
  db: D1Database,
  filters: { scope?: ApiScope; includeRevoked: boolean }
): Promise<ApiKeyRecord[]> {
  const where: string[] = [];
  const binds: unknown[] = [];
  if (filters.scope) {
    binds.push(filters.scope);
    where.push(`scope = ?${binds.length}`);
  }
  if (!filters.includeRevoked) {
    where.push(`revoked_at IS NULL`);
  }
  const sql = `SELECT id, name, scope, bound_node_id, key_prefix, allowed_nodes_json, allowed_board_prefixes_json, allow_unsandboxed, max_depth_limit, notify_webhook_ciphertext, notify_webhook_host, revoked_at, last_used_at, created_at
               FROM api_keys
               ${where.length ? "WHERE " + where.join(" AND ") : ""}
               ORDER BY created_at DESC`;
  const res = await db.prepare(sql).bind(...binds).all<ApiKeyRow>();
  return (res.results ?? []).map(mapApiKeyRow);
}

export async function getApiKeyRawById(db: D1Database, keyId: string): Promise<ApiKeyRow | null> {
  return db
    .prepare(
      `SELECT id, name, scope, bound_node_id, key_prefix, allowed_nodes_json, allowed_board_prefixes_json, allow_unsandboxed, max_depth_limit, notify_webhook_ciphertext, notify_webhook_host, revoked_at, last_used_at, created_at
       FROM api_keys
       WHERE id = ?1
       LIMIT 1`
    )
    .bind(keyId)
    .first<ApiKeyRow>();
}

export async function createApiKey(
  db: D1Database,
  input: {
    name: string;
    scope: ApiScope;
    boundNodeId?: string;
    allowedNodes: string[];
    allowedBoardPrefixes: string[];
    allowUnsandboxed: boolean;
    maxDepthLimit: number;
    notifyWebhookCiphertext?: string;
    notifyWebhookHost?: string;
    token: string;
    tokenSha256: string;
  }
): Promise<ApiKeyRecord> {
  const now = nowIso();
  const keyId = newId("key");
  const keyPrefix = input.token.slice(0, 14);

  if (input.boundNodeId) {
    await ensureNodePlaceholder(db, input.boundNodeId, now);
  }

  await db
    .prepare(
      `INSERT INTO api_keys (id, name, scope, bound_node_id, key_prefix, key_sha256, allowed_nodes_json, allowed_board_prefixes_json, allow_unsandboxed, max_depth_limit, notify_webhook_ciphertext, notify_webhook_host, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`
    )
    .bind(
      keyId,
      input.name,
      input.scope,
      input.boundNodeId ?? null,
      keyPrefix,
      input.tokenSha256,
      JSON.stringify(input.allowedNodes),
      JSON.stringify(input.allowedBoardPrefixes),
      input.allowUnsandboxed ? 1 : 0,
      input.maxDepthLimit,
      input.notifyWebhookCiphertext ?? "",
      input.notifyWebhookHost ?? "",
      now
    )
    .run();

  const row = await getApiKeyRawById(db, keyId);
  return mapApiKeyRow(row!);
}

export async function patchApiKey(
  db: D1Database,
  keyId: string,
  patch: {
    boundNodeId?: string | null;
    allowedNodes?: string[];
    allowedBoardPrefixes?: string[];
    allowUnsandboxed?: boolean;
    maxDepthLimit?: number;
    notifyWebhookCiphertext?: string;
    notifyWebhookHost?: string;
  }
): Promise<ApiKeyRecord> {
  const now = nowIso();
  if (patch.boundNodeId) {
    await ensureNodePlaceholder(db, patch.boundNodeId, now);
  }

  const sets: string[] = [];
  const binds: unknown[] = [];
  if (patch.boundNodeId !== undefined) {
    binds.push(patch.boundNodeId);
    sets.push(`bound_node_id = ?${binds.length}`);
  }
  if (patch.allowedNodes !== undefined) {
    binds.push(JSON.stringify(patch.allowedNodes));
    sets.push(`allowed_nodes_json = ?${binds.length}`);
  }
  if (patch.allowedBoardPrefixes !== undefined) {
    binds.push(JSON.stringify(patch.allowedBoardPrefixes));
    sets.push(`allowed_board_prefixes_json = ?${binds.length}`);
  }
  if (patch.allowUnsandboxed !== undefined) {
    binds.push(patch.allowUnsandboxed ? 1 : 0);
    sets.push(`allow_unsandboxed = ?${binds.length}`);
  }
  if (patch.maxDepthLimit !== undefined) {
    binds.push(patch.maxDepthLimit);
    sets.push(`max_depth_limit = ?${binds.length}`);
  }
  if (patch.notifyWebhookCiphertext !== undefined) {
    binds.push(patch.notifyWebhookCiphertext);
    sets.push(`notify_webhook_ciphertext = ?${binds.length}`);
  }
  if (patch.notifyWebhookHost !== undefined) {
    binds.push(patch.notifyWebhookHost);
    sets.push(`notify_webhook_host = ?${binds.length}`);
  }

  if (sets.length > 0) {
    binds.push(keyId);
    await db
      .prepare(`UPDATE api_keys SET ${sets.join(", ")} WHERE id = ?${binds.length} AND revoked_at IS NULL`)
      .bind(...binds)
      .run();
  }

  const row = await getApiKeyRawById(db, keyId);
  if (!row) {
    throw new HubError(404, "NOT_FOUND", `API key '${keyId}' not found.`);
  }
  return mapApiKeyRow(row);
}

export async function revokeApiKey(
  db: D1Database,
  keyId: string
): Promise<{ revokedAt: string; scope: ApiScope; boundNodeId: string | null }> {
  const row = await db
    .prepare(`SELECT id, scope, bound_node_id, revoked_at FROM api_keys WHERE id = ?1`)
    .bind(keyId)
    .first<{ id: string; scope: ApiScope; bound_node_id: string | null; revoked_at: string | null }>();
  if (!row) {
    throw new HubError(404, "NOT_FOUND", `API key '${keyId}' not found.`);
  }
  const now = row.revoked_at ?? nowIso();
  if (!row.revoked_at) {
    await db.prepare(`UPDATE api_keys SET revoked_at = ?1 WHERE id = ?2`).bind(now, keyId).run();
  }
  return { revokedAt: now, scope: row.scope, boundNodeId: row.bound_node_id };
}
