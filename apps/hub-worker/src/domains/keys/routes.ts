import { requireScope } from "../../auth";
import { revokeKeyInDo } from "../../shared/do-client";
import { requireWebhookEncryptionKey } from "../../shared/errors";
import { decodePathSegment, randomToken, sha256Hex } from "../../shared/ids";
import { readJsonBody } from "../../shared/json";
import type { RouteContext } from "../../shared/route-context";
import { type ApiScope, HubError } from "../../types";
import {
  decryptWebhookConfig,
  encryptWebhookConfig,
  getEnvKeyRing
} from "../../webhook-crypto";
import {
  createApiKey,
  getApiKeyRawById,
  listApiKeys,
  patchApiKey,
  revokeApiKey
} from "./repo";
import { parseCreateKeyRequest, parsePatchKeyRequest } from "./schema";

export async function handleKeyRoutes(rc: RouteContext): Promise<Response | null> {
  const { request, url, pathname, env, principal } = rc;

  if (request.method === "GET" && pathname === "/api/v1/keys") {
    requireScope(principal, ["admin"]);
    const scopeParam = url.searchParams.get("scope") || undefined;
    const scope =
      scopeParam === "admin" || scopeParam === "client" || scopeParam === "node"
        ? (scopeParam as ApiScope)
        : undefined;
    const includeRevoked = url.searchParams.get("include_revoked") === "true";
    const keys = await listApiKeys(env.DB, { scope, includeRevoked });
    return Response.json({ ok: true, keys });
  }

  if (request.method === "POST" && pathname === "/api/v1/keys") {
    requireScope(principal, ["admin"]);
    const body = parseCreateKeyRequest(await readJsonBody(request));
    let notifyWebhookCiphertext = "";
    let notifyWebhookHost = "";
    if (body.webhookUrl) {
      const encrypted = await encryptWebhookConfig(requireWebhookEncryptionKey(env), {
        url: body.webhookUrl,
        key: body.webhookKey
      });
      notifyWebhookCiphertext = encrypted.ciphertext;
      notifyWebhookHost = encrypted.host;
    }
    const prefixMap: Record<ApiScope, string> = {
      admin: "ahub_adm_",
      client: "ahub_cli_",
      node: "ahub_nod_"
    };
    const token = randomToken(prefixMap[body.scope]);
    const tokenSha256 = await sha256Hex(token);
    const key = await createApiKey(env.DB, {
      ...body,
      notifyWebhookCiphertext,
      notifyWebhookHost,
      token,
      tokenSha256
    });
    return Response.json({ ok: true, key, token }, { status: 201 });
  }

  const keyMatch = /^\/api\/v1\/keys\/([^/]+)$/.exec(pathname);
  if (request.method === "PATCH" && keyMatch) {
    requireScope(principal, ["admin"]);
    const keyId = decodePathSegment(keyMatch[1]!);
    const body = parsePatchKeyRequest(await readJsonBody(request));
    const existing = await getApiKeyRawById(env.DB, keyId);
    if (!existing) {
      throw new HubError(404, "NOT_FOUND", `API key '${keyId}' not found.`);
    }
    if (existing.revoked_at !== null) {
      throw new HubError(409, "INVALID_STATE_TRANSITION", "Cannot modify a revoked API key.");
    }
    if (existing.scope === "node" && body.boundNodeId !== undefined) {
      throw new HubError(400, "BAD_REQUEST", "Cannot change bound_node_id of a node key.");
    }
    if (
      body.allowedBoardPrefixes !== undefined &&
      body.allowedBoardPrefixes.length > 0 &&
      existing.scope !== "client"
    ) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        "allowed_board_prefixes is only supported on client scope keys."
      );
    }
    if (
      (body.webhookUrl !== undefined || body.webhookKey !== undefined || body.clearWebhook !== undefined) &&
      existing.scope !== "client"
    ) {
      throw new HubError(400, "BAD_REQUEST", "Webhook settings are only supported on client scope keys.");
    }

    let notifyWebhookCiphertext: string | undefined;
    let notifyWebhookHost: string | undefined;
    if (body.clearWebhook) {
      notifyWebhookCiphertext = "";
      notifyWebhookHost = "";
    } else if (body.webhookUrl !== undefined) {
      const encrypted = await encryptWebhookConfig(requireWebhookEncryptionKey(env), {
        url: body.webhookUrl,
        key: body.webhookKey
      });
      notifyWebhookCiphertext = encrypted.ciphertext;
      notifyWebhookHost = encrypted.host;
    } else if (body.webhookKey !== undefined) {
      if (!existing.notify_webhook_ciphertext) {
        throw new HubError(400, "BAD_REQUEST", "webhook_key requires webhook_url when no webhook is configured.");
      }
      const encSecret = requireWebhookEncryptionKey(env);
      let current: { url: string; key?: string };
      try {
        current = await decryptWebhookConfig(getEnvKeyRing(env), existing.notify_webhook_ciphertext);
      } catch {
        throw new HubError(
          500,
          "INTERNAL_ERROR",
          "Existing encrypted webhook cannot be decrypted; pass a full webhook_url to overwrite it."
        );
      }
      const encrypted = await encryptWebhookConfig(encSecret, {
        url: current.url,
        key: body.webhookKey || undefined
      });
      notifyWebhookCiphertext = encrypted.ciphertext;
      notifyWebhookHost = encrypted.host;
    }

    const key = await patchApiKey(env.DB, keyId, {
      boundNodeId: body.boundNodeId,
      allowedNodes: body.allowedNodes,
      allowedBoardPrefixes: body.allowedBoardPrefixes,
      allowUnsandboxed: body.allowUnsandboxed,
      maxDepthLimit: body.maxDepthLimit,
      notifyWebhookCiphertext,
      notifyWebhookHost
    });
    if (
      existing.scope === "client" &&
      (body.boundNodeId !== undefined ||
        body.allowedNodes !== undefined ||
        body.allowedBoardPrefixes !== undefined)
    ) {
      await revokeKeyInDo(env, {
        key_id: keyId,
        bound_node_id: null,
        stream_only: true,
        reason: "API key permissions updated"
      });
    }
    return Response.json({ ok: true, key });
  }

  if (request.method === "DELETE" && keyMatch) {
    requireScope(principal, ["admin"]);
    const keyId = decodePathSegment(keyMatch[1]!);
    const res = await revokeApiKey(env.DB, keyId);
    await revokeKeyInDo(env, {
      key_id: keyId,
      bound_node_id: res.scope === "node" ? res.boundNodeId : null
    });
    return Response.json({ ok: true, revoked_at: res.revokedAt });
  }

  return null;
}
