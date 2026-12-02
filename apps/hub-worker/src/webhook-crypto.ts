const PREFIX_V1 = "v1";
const PREFIX_V2 = "v2";
const SUPPORTED_PREFIXES = new Set([PREFIX_V1, PREFIX_V2]);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface WebhookConfig {
  url: string;
  key?: string;
}

export interface WebhookKeyRing {
  primary: string;
  previous?: string;
}

export type EncryptionKeyInput = string | WebhookKeyRing;

export function normalizeKeyRing(input: EncryptionKeyInput): WebhookKeyRing {
  if (typeof input === "string") {
    return { primary: input.trim() };
  }
  const primary = input.primary.trim();
  const previous = input.previous?.trim() || undefined;
  return {
    primary,
    ...(previous && previous !== primary ? { previous } : {})
  };
}

export function getEnvKeyRing(env: {
  WEBHOOK_ENCRYPTION_KEY?: string;
  WEBHOOK_ENCRYPTION_KEY_PREV?: string;
}): WebhookKeyRing {
  return normalizeKeyRing({
    primary: env.WEBHOOK_ENCRYPTION_KEY ?? "",
    previous: env.WEBHOOK_ENCRYPTION_KEY_PREV
  });
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  if (!value || /[^A-Za-z0-9\-_]/.test(value)) {
    throw new Error("Invalid base64url segment");
  }
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function isLocalHttpHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "[::1]" ||
    lower === "::1" ||
    lower.endsWith(".localhost")
  );
}

export function validateWebhookUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("webhook_url must not be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("webhook_url must be a valid URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error("webhook_url must not include embedded credentials");
  }
  if (parsed.protocol === "https:") {
    return parsed;
  }
  if (parsed.protocol === "http:" && isLocalHttpHostname(parsed.hostname)) {
    return parsed;
  }
  throw new Error("webhook_url must use https:// (http:// is allowed only for localhost/127.0.0.1)");
}

async function deriveAesKey(
  secretMaterial: string,
  usages: ("encrypt" | "decrypt")[]
): Promise<CryptoKey> {
  const trimmed = secretMaterial.trim();
  if (!trimmed) {
    throw new Error("WEBHOOK_ENCRYPTION_KEY is not configured");
  }
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(trimmed));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, usages);
}

export async function encryptJsonSecret<T>(
  secretMaterial: EncryptionKeyInput,
  payload: T,
  options: { version?: "v1" | "v2" } = {}
): Promise<string> {
  const ring = normalizeKeyRing(secretMaterial);
  const aesKey = await deriveAesKey(ring.primary, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    aesKey,
    encoder.encode(JSON.stringify(payload))
  );
  const prefix = options.version === "v1" ? PREFIX_V1 : PREFIX_V2;
  return `${prefix}:${toBase64Url(iv)}:${toBase64Url(new Uint8Array(encrypted))}`;
}

async function decryptRawWithSingleKey(
  secretMaterial: string,
  iv: Uint8Array<ArrayBuffer>,
  encryptedBytes: Uint8Array<ArrayBuffer>
): Promise<string> {
  const aesKey = await deriveAesKey(secretMaterial, ["decrypt"]);
  const ivBuf = new Uint8Array(iv.length);
  ivBuf.set(iv);
  const ctBuf = new Uint8Array(encryptedBytes.length);
  ctBuf.set(encryptedBytes);
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: ivBuf },
    aesKey,
    ctBuf
  );
  return decoder.decode(decrypted);
}

export async function decryptJsonSecret<T = unknown>(
  secretMaterial: EncryptionKeyInput,
  ciphertext: string
): Promise<T> {
  const parts = ciphertext.trim().split(":");
  if (parts.length !== 3 || !SUPPORTED_PREFIXES.has(parts[0]!)) {
    throw new Error("Unsupported encrypted payload format");
  }
  const iv = fromBase64Url(parts[1]!);
  const encryptedBytes = fromBase64Url(parts[2]!);
  if (iv.length !== 12 || encryptedBytes.length === 0) {
    throw new Error("Malformed encrypted payload");
  }

  const ring = normalizeKeyRing(secretMaterial);
  const keysToTry: string[] = [];
  if (ring.primary) keysToTry.push(ring.primary);
  if (ring.previous) keysToTry.push(ring.previous);
  if (keysToTry.length === 0) {
    throw new Error("WEBHOOK_ENCRYPTION_KEY is not configured");
  }

  let lastErr: unknown;
  for (const candidateKey of keysToTry) {
    try {
      const plaintext = await decryptRawWithSingleKey(candidateKey, iv, encryptedBytes);
      return JSON.parse(plaintext) as T;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("Failed to decrypt encrypted payload");
}

export async function encryptWebhookConfig(
  secretMaterial: EncryptionKeyInput,
  payload: WebhookConfig
): Promise<{ ciphertext: string; host: string }> {
  const parsedUrl = validateWebhookUrl(payload.url);
  const trimmedKey = payload.key?.trim();
  const normalized: WebhookConfig = {
    url: parsedUrl.toString(),
    ...(trimmedKey ? { key: trimmedKey } : {})
  };
  const ciphertext = await encryptJsonSecret(secretMaterial, normalized);
  return {
    ciphertext,
    host: parsedUrl.host
  };
}

export async function decryptWebhookConfig(
  secretMaterial: EncryptionKeyInput,
  ciphertext: string
): Promise<WebhookConfig> {
  const raw = await decryptJsonSecret<unknown>(secretMaterial, ciphertext);
  if (!raw || typeof raw !== "object" || typeof (raw as { url?: unknown }).url !== "string") {
    throw new Error("Decrypted webhook payload missing url");
  }
  const parsedUrl = validateWebhookUrl((raw as { url: string }).url);
  const rawKey = (raw as { key?: unknown }).key;
  const trimmedKey = typeof rawKey === "string" ? rawKey.trim() : "";
  return {
    url: parsedUrl.toString(),
    ...(trimmedKey ? { key: trimmedKey } : {})
  };
}
