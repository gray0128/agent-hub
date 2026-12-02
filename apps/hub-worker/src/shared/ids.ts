import { HubError } from "../types";
import {
  constantTimeEqual,
  newId,
  nowIso,
  randomToken,
  sanitizeTailPreview,
  sha256Hex,
  truncateUtf8Bytes
} from "../ulid";

export {
  constantTimeEqual,
  newId,
  nowIso,
  randomToken,
  sanitizeTailPreview,
  sha256Hex,
  truncateUtf8Bytes
};

const utf8Encoder = new TextEncoder();

export function codePointLength(value: string): number {
  return Array.from(value).length;
}

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

export function truncateChars(value: string, maxChars: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  return chars.slice(0, maxChars).join("");
}

export function decodePathSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HubError(400, "BAD_REQUEST", "Invalid URL path encoding.");
  }
}

export function normalizeHubPublicUrl(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim().replace(/\/+$/, "");
  return trimmed || "https://ahub.bobocai.win";
}

export function normalizeWorkdirPath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed) return "";
  if (/^\/+$/.test(trimmed)) return "/";
  return trimmed.replace(/\/+$/, "");
}

export function extractProjectBasename(workdir: string): string {
  const norm = normalizeWorkdirPath(workdir);
  if (!norm || norm === "/") return "";
  const parts = norm.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}
