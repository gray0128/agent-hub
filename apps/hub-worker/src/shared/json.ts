import {
  CHANNEL_ID_RE,
  NOTIFY_TARGETS as NOTIFY_TARGET_LIST,
  PUSH_EVENT_FILTER_KEYS as PUSH_EVENT_FILTER_KEY_LIST,
  RUN_NOTIFY_EVENTS,
  VALID_PUSH_EVENT_FILTER_KEYS
} from "@ahub/contracts";
import { isPlainJsonObject } from "../json-schema-subset";
import { redactJsonValue } from "../redact";
import {
  HubError,
  type NotifyEvent,
  type NotifyPolicy,
  type NotifyTarget,
  type PushEventFilterKey,
  type WorkspaceEntry
} from "../types";

const NOTIFY_TARGETS = new Set<NotifyTarget>(NOTIFY_TARGET_LIST);
const NOTIFY_EVENTS = new Set<NotifyEvent>(RUN_NOTIFY_EVENTS);
const PUSH_EVENT_FILTER_KEYS = new Set<PushEventFilterKey>(PUSH_EVENT_FILTER_KEY_LIST);

export async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HubError(400, "BAD_REQUEST", "Request body must be valid JSON.");
  }
}

export async function readOptionalJsonBody(request: Request, label: string): Promise<unknown> {
  const contentLen = request.headers.get("Content-Length");
  if (contentLen === "0") {
    return undefined;
  }
  const text = await request.text();
  if (!text.trim()) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HubError(400, "BAD_REQUEST", `${label} request body must be valid JSON.`);
  }
}

export function asRecord(raw: unknown, context: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new HubError(400, "BAD_REQUEST", `${context} must be a JSON object.`);
  }
  return raw as Record<string, unknown>;
}

export function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  context: string
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new HubError(400, "BAD_REQUEST", `Unexpected field '${key}' in ${context}.`);
    }
  }
}

export function asOptionalString(
  obj: Record<string, unknown>,
  key: string,
  maxLen?: number
): string | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") {
    throw new HubError(400, "BAD_REQUEST", `Field '${key}' must be a string.`);
  }
  if (maxLen !== undefined && v.length > maxLen) {
    throw new HubError(400, "BAD_REQUEST", `Field '${key}' exceeds max length ${maxLen}.`);
  }
  return v;
}

export function asRequiredString(
  obj: Record<string, unknown>,
  key: string,
  minLen = 1,
  maxLen?: number
): string {
  const v = asOptionalString(obj, key, maxLen);
  if (v === undefined || v.length < minLen) {
    throw new HubError(400, "BAD_REQUEST", `Field '${key}' is required (minLength=${minLen}).`);
  }
  return v;
}

export function asOptionalBoolean(obj: Record<string, unknown>, key: string): boolean | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") {
    throw new HubError(400, "BAD_REQUEST", `Field '${key}' must be a boolean.`);
  }
  return v;
}

export function asOptionalInt(
  obj: Record<string, unknown>,
  key: string,
  min: number,
  max: number
): number | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new HubError(400, "BAD_REQUEST", `Field '${key}' must be an integer in [${min}, ${max}].`);
  }
  return v;
}

export function asOptionalNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new HubError(400, "BAD_REQUEST", `Field '${key}' must be a finite number.`);
  }
  return v;
}

export function parseOptionalQueryInt(
  searchParams: URLSearchParams,
  name: string,
  options: { defaultValue: number; min: number; max?: number }
): number {
  const raw = searchParams.get(name);
  if (raw === null || raw.trim() === "") {
    return options.defaultValue;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new HubError(400, "BAD_REQUEST", `Query '${name}' must be a non-negative integer.`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) {
    throw new HubError(400, "BAD_REQUEST", `Query '${name}' is out of range.`);
  }
  const clampedLow = Math.max(parsed, options.min);
  return options.max !== undefined ? Math.min(clampedLow, options.max) : clampedLow;
}

export function parseIncludeRevokedQuery(searchParams: URLSearchParams): boolean {
  const raw = searchParams.get("include_revoked");
  if (raw === null || raw === "") {
    return false;
  }
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new HubError(400, "BAD_REQUEST", "Query 'include_revoked' must be 'true' or 'false'.");
}

export function parseNotifyPolicyField(raw: unknown): NotifyPolicy {
  if (raw === undefined) {
    return { target: "none" };
  }
  const nObj = asRecord(raw, "notify");
  rejectUnknownKeys(nObj, ["target", "channel_id", "events"], "notify");
  const targetRaw = asOptionalString(nObj, "target") ?? "none";
  if (!NOTIFY_TARGETS.has(targetRaw as NotifyTarget)) {
    throw new HubError(400, "BAD_REQUEST", `Invalid notify target '${targetRaw}'.`);
  }
  const channelId = asOptionalString(nObj, "channel_id");
  if (targetRaw === "channel") {
    if (!channelId || !CHANNEL_ID_RE.test(channelId)) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        "notify.channel_id must be a valid external channel ID (chn_...) when notify.target is 'channel'."
      );
    }
  } else if (nObj["channel_id"] !== undefined) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      "notify.channel_id is only allowed when notify.target is 'channel'."
    );
  }
  let events: NotifyEvent[] | undefined;
  if (nObj["events"] !== undefined) {
    if (!Array.isArray(nObj["events"])) {
      throw new HubError(400, "BAD_REQUEST", "notify.events must be an array.");
    }
    const seen = new Set<NotifyEvent>();
    events = [];
    for (const item of nObj["events"]) {
      if (typeof item !== "string" || !NOTIFY_EVENTS.has(item as NotifyEvent)) {
        throw new HubError(400, "BAD_REQUEST", "Invalid event in notify.events.");
      }
      const ev = item as NotifyEvent;
      if (!seen.has(ev)) {
        seen.add(ev);
        events.push(ev);
      }
    }
  }
  return {
    target: targetRaw as NotifyTarget,
    ...(targetRaw === "channel" && channelId ? { channel_id: channelId } : {}),
    ...(events !== undefined ? { events } : {})
  };
}

export function parseEventFilter(raw: unknown, fieldName = "event_filter"): PushEventFilterKey[] {
  if (!Array.isArray(raw)) {
    throw new HubError(400, "BAD_REQUEST", `${fieldName} must be an array.`);
  }
  if (raw.length > 32) {
    throw new HubError(400, "BAD_REQUEST", `${fieldName} exceeds max length 32.`);
  }
  const seen = new Set<PushEventFilterKey>();
  const out: PushEventFilterKey[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !PUSH_EVENT_FILTER_KEYS.has(item as PushEventFilterKey)) {
      throw new HubError(400, "BAD_REQUEST", `Invalid event filter key '${String(item)}'.`);
    }
    const key = item as PushEventFilterKey;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

export function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  return {};
}

export function parseRunLabelsJson(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!isPlainJsonObject(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") {
        Object.defineProperty(out, k, {
          value: v,
          enumerable: true,
          writable: true,
          configurable: true
        });
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function parseNullableJsonObject(
  raw: string | null | undefined
): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return isPlainJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function parseNullableRedactedJsonValue(raw: string | null | undefined): unknown | null {
  if (raw === null || raw === undefined || raw === "") {
    return null;
  }
  try {
    return redactJsonValue(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function parseWorkspaces(raw: string): WorkspaceEntry[] {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (item): item is WorkspaceEntry =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as { key?: unknown }).key === "string" &&
          typeof (item as { path?: unknown }).path === "string"
      );
    }
  } catch {
    // fall through
  }
  return [];
}

export function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === "string");
    }
  } catch {
    // fall through
  }
  return [];
}

export function parseEventFilterJson(raw: string | null | undefined): PushEventFilterKey[] {
  return parseStringArray(raw).filter((k): k is PushEventFilterKey =>
    VALID_PUSH_EVENT_FILTER_KEYS.has(k as PushEventFilterKey)
  );
}

export function parseNotifyPolicy(raw: string): NotifyPolicy {
  try {
    const parsed = JSON.parse(raw) as NotifyPolicy;
    if (parsed && typeof parsed.target === "string") {
      return {
        target: parsed.target,
        ...(typeof parsed.channel_id === "string" && parsed.channel_id
          ? { channel_id: parsed.channel_id }
          : {}),
        ...(Array.isArray(parsed.events) ? { events: parsed.events } : {})
      };
    }
  } catch {
    // fall through
  }
  return { target: "none" };
}
