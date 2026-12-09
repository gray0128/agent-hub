import { RUN_ID_RE } from "@ahub/contracts";

export const CUSTOM_ID_PREFIX = "ahub-bot:v1:";
export const MAX_CUSTOM_ID_LENGTH = 100;

const APPROVAL_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const RTN_FP_TOKEN_RE = /^[a-f0-9]{16,32}$/;

export type BotCustomId =
  | { readonly action: "approve"; readonly approvalId: string }
  | { readonly action: "deny"; readonly approvalId: string }
  | { readonly action: "cancelrun"; readonly runId: string }
  | { readonly action: "approve_rtn_fp"; readonly token: string }
  | { readonly action: "deny_rtn_fp"; readonly token: string };

/**
 * Encode a Discord component custom_id under the isolated `ahub-bot:v1:` namespace.
 * Enforces Discord's 100-char cap and strict ID character rules.
 */
export function encodeCustomId(payload: BotCustomId): string {
  let encoded: string;
  if (payload.action === "cancelrun") {
    if (!RUN_ID_RE.test(payload.runId)) {
      throw new Error(`Invalid runId for custom_id: ${payload.runId}`);
    }
    encoded = `${CUSTOM_ID_PREFIX}cancelrun:${payload.runId}`;
  } else if (payload.action === "approve_rtn_fp" || payload.action === "deny_rtn_fp") {
    if (!RTN_FP_TOKEN_RE.test(payload.token)) {
      throw new Error(`Invalid routine approval token for custom_id: ${payload.token}`);
    }
    encoded = `${CUSTOM_ID_PREFIX}${payload.action}:${payload.token}`;
  } else {
    if (!APPROVAL_ID_RE.test(payload.approvalId)) {
      throw new Error(`Invalid approvalId for custom_id: ${payload.approvalId}`);
    }
    encoded = `${CUSTOM_ID_PREFIX}${payload.action}:${payload.approvalId}`;
  }

  if (encoded.length > MAX_CUSTOM_ID_LENGTH) {
    throw new Error(
      `Encoded custom_id exceeds ${MAX_CUSTOM_ID_LENGTH} characters (${encoded.length}).`
    );
  }
  return encoded;
}

/**
 * Decode an inbound Discord component custom_id.
 * Returns `null` on invalid format, oversized string, or foreign prefix (such as RFC-0002 `ahub:v1:*`).
 */
export function decodeCustomId(raw: string): BotCustomId | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_CUSTOM_ID_LENGTH) {
    return null;
  }
  if (!raw.startsWith(CUSTOM_ID_PREFIX)) {
    return null;
  }

  const parts = raw.split(":");
  if (parts.length !== 4 || parts[0] !== "ahub-bot" || parts[1] !== "v1") {
    return null;
  }

  const action = parts[2];
  const id = parts[3];
  if (!action || !id) {
    return null;
  }

  if (action === "approve" || action === "deny") {
    if (!APPROVAL_ID_RE.test(id)) return null;
    return { action, approvalId: id };
  }
  if (action === "cancelrun") {
    if (!RUN_ID_RE.test(id)) return null;
    return { action: "cancelrun", runId: id };
  }
  if (action === "approve_rtn_fp" || action === "deny_rtn_fp") {
    if (!RTN_FP_TOKEN_RE.test(id)) return null;
    return { action, token: id };
  }
  return null;
}
