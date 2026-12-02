import { type Env, HubError } from "../types";

export { HubError };

export function sanitizeNextHints(hints: readonly string[]): string[] {
  const out: string[] = [];
  for (const h of hints) {
    if (typeof h === "string" && h.length >= 1 && h.length <= 512 && !/[\r\n]/.test(h)) {
      out.push(h);
      if (out.length >= 8) break;
    }
  }
  return out;
}

export function jsonError(err: unknown): Response {
  if (err instanceof HubError) {
    const next = err.next ? sanitizeNextHints(err.next) : [];
    return Response.json(
      {
        ok: false,
        error: {
          code: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
          ...(next.length > 0 ? { next } : {})
        }
      },
      { status: err.status }
    );
  }
  const msg = err instanceof Error ? err.message : "Internal server error";
  return Response.json(
    {
      ok: false,
      error: {
        code: "INTERNAL_ERROR",
        message: msg
      }
    },
    { status: 500 }
  );
}

export function requireWebhookEncryptionKey(env: Pick<Env, "WEBHOOK_ENCRYPTION_KEY">): string {
  const encSecret = env.WEBHOOK_ENCRYPTION_KEY?.trim();
  if (!encSecret) {
    throw new HubError(500, "INTERNAL_ERROR", "WEBHOOK_ENCRYPTION_KEY is not configured.");
  }
  return encSecret;
}

export function getLeaseTtl(env: Pick<Env, "LEASE_TTL_SECONDS">): number {
  const parsed = Number.parseInt(env.LEASE_TTL_SECONDS || "90", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 90;
}
