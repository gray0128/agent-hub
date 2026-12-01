import { normalizeHubPublicUrl, truncateChars } from "./notify-channels";
import { redactSecrets } from "./redact";
import type { ApiScope, Env } from "./types";

// Shared Discord primitives for RFC-0002: request signature verification, `custom_id` v1 encoding,
// the registered command tree, message/component shapes and the outbound REST call. Everything here is
// either pure or a thin fetch wrapper so the apps, interactions and queue modules agree on one encoding.

export const SNOWFLAKE_RE = /^[0-9]{17,20}$/;
export const DISCORD_DEFAULT_API_BASE = "https://discord.com/api/v10";
export const DISCORD_TIMESTAMP_WINDOW_SEC = 300;
export const DISCORD_MAX_BODY_BYTES = 65536;
export const EPHEMERAL = 64;
const DISCORD_LINK_URL_MAX_LEN = 512;
const DISCORD_LINK_FORBIDDEN_RE = /[\s\u0000-\u001f\u007f]/;
const BRACKETS_RE = /[\[\]]/;

export function getDiscordApiBase(env: Pick<Env, "DISCORD_API_BASE">): string {
  const raw = (env.DISCORD_API_BASE ?? "").trim().replace(/\/+$/, "");
  return raw || DISCORD_DEFAULT_API_BASE;
}

export function getDiscordApiHost(env: Pick<Env, "DISCORD_API_BASE">): string {
  return new URL(getDiscordApiBase(env)).host;
}

/** Discord Link Buttons (`style: 5`) require an http(s) URL <= 512 chars without whitespace or unencoded brackets. */
export function validDiscordLinkUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > DISCORD_LINK_URL_MAX_LEN ||
    DISCORD_LINK_FORBIDDEN_RE.test(trimmed) ||
    trimmed.includes("[REDACTED]")
  ) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
      return null;
    }
    if (BRACKETS_RE.test(`${parsed.username}${parsed.password}${parsed.pathname}${parsed.search}${parsed.hash}`)) {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Signature verification
// ---------------------------------------------------------------------------

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function isFreshDiscordTimestamp(raw: string | null, nowSec: number): boolean {
  if (!raw || !/^[0-9]{1,12}$/.test(raw)) return false;
  return Math.abs(nowSec - Number.parseInt(raw, 10)) <= DISCORD_TIMESTAMP_WINDOW_SEC;
}

/** Ed25519 check of `timestamp + rawBody` against the application's public key (Discord request signing). */
export async function verifyDiscordSignature(
  publicKeyHex: string,
  signatureHex: string | null,
  timestamp: string,
  rawBody: string
): Promise<boolean> {
  if (!signatureHex || !/^[0-9a-fA-F]{128}$/.test(signatureHex)) return false;
  const keyBytes = hexToBytes(publicKeyHex);
  const sigBytes = hexToBytes(signatureHex);
  if (!keyBytes || keyBytes.length !== 32 || !sigBytes) return false;
  try {
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      sigBytes,
      new TextEncoder().encode(timestamp + rawBody)
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// custom_id v1
// ---------------------------------------------------------------------------

export type DiscordCustomId =
  | { action: "ans"; messageId: string; optionIndex: number }
  | { action: "ansm"; messageId: string }
  | { action: "res"; runId: string }
  | { action: "can"; runId: string; confirm: boolean }
  | { action: "rty"; runId: string }
  | { action: "ack"; eventId: string }
  | { action: "run"; draftId: string }
  | { action: "runp"; draftId: string };

export function encodeCustomId(id: DiscordCustomId): string {
  switch (id.action) {
    case "ans":
      return `ahub:v1:ans:${id.messageId}:${id.optionIndex}`;
    case "ansm":
      return `ahub:v1:ansm:${id.messageId}`;
    case "res":
      return `ahub:v1:res:${id.runId}`;
    case "can":
      return id.confirm ? `ahub:v1:can:${id.runId}:confirm` : `ahub:v1:can:${id.runId}`;
    case "rty":
      return `ahub:v1:rty:${id.runId}`;
    case "ack":
      return `ahub:v1:ack:${id.eventId}`;
    case "run":
      return `ahub:v1:run:${id.draftId}:confirm`;
    case "runp":
      return `ahub:v1:runp:${id.draftId}`;
  }
}

const CUSTOM_ID_V1_RE =
  /^ahub:v1:(?:(ans):(msg_[A-Za-z0-9]+):([0-7])|(ansm):(msg_[A-Za-z0-9]+)|(res):(run_[A-Za-z0-9]+)|(can):(run_[A-Za-z0-9]+)(:confirm)?|(rty):(run_[A-Za-z0-9]+)|(ack):(evt_[A-Za-z0-9]+)|(run):([0-9]{17,20}):confirm|(runp):([0-9]{17,20}))$/;

/** Returns null for anything that is not exactly a v1 custom_id; callers answer that with the stale-card text. */
export function parseCustomId(raw: unknown): DiscordCustomId | null {
  if (typeof raw !== "string" || raw.length > 100) return null;
  const m = CUSTOM_ID_V1_RE.exec(raw);
  if (!m) return null;
  if (m[1]) return { action: "ans", messageId: m[2]!, optionIndex: Number(m[3]) };
  if (m[4]) return { action: "ansm", messageId: m[5]! };
  if (m[6]) return { action: "res", runId: m[7]! };
  if (m[8]) return { action: "can", runId: m[9]!, confirm: m[10] !== undefined };
  if (m[11]) return { action: "rty", runId: m[12]! };
  if (m[13]) return { action: "ack", eventId: m[14]! };
  if (m[15]) return { action: "run", draftId: m[16]! };
  return { action: "runp", draftId: m[18]! };
}

// ---------------------------------------------------------------------------
// Message shapes
// ---------------------------------------------------------------------------

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbed {
  title?: string;
  description?: string;
  url?: string;
  color?: number;
  fields?: DiscordEmbedField[];
  footer?: { text: string };
  timestamp?: string;
}

export type DiscordButton =
  | { type: 2; style: 1 | 2 | 3 | 4; label: string; custom_id: string }
  | { type: 2; style: 5; label: string; url: string };

export interface DiscordActionRow {
  type: 1;
  components: DiscordButton[];
}

export interface DiscordMessage {
  content?: string;
  embeds?: DiscordEmbed[];
  components?: DiscordActionRow[];
  flags?: number;
}

/** Every string that leaves for Discord goes through redaction and the field's length cap. */
export function discordText(input: string, maxChars: number): string {
  return truncateChars(redactSecrets(input).trim(), maxChars);
}

export function actionButton(label: string, id: DiscordCustomId, style: 1 | 2 | 3 | 4): DiscordButton {
  return { type: 2, style, label: discordText(label, 80) || "-", custom_id: encodeCustomId(id) };
}

export function linkButton(label: string, url: string): DiscordButton {
  return { type: 2, style: 5, label: discordText(label, 80) || "-", url };
}

/** Packs buttons into action rows of at most 5, capped at Discord's 5 rows per message. */
export function toActionRows(buttons: readonly DiscordButton[]): DiscordActionRow[] {
  const rows: DiscordActionRow[] = [];
  for (let i = 0; i < buttons.length && rows.length < 5; i += 5) {
    rows.push({ type: 1, components: buttons.slice(i, i + 5) });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Outbound interactive cards (03 §4.5 event-to-button mapping)
// ---------------------------------------------------------------------------

export type DiscordCardSubject =
  | { kind: "board_question"; messageId: string; options: readonly string[] }
  | { kind: "run"; runId: string; trigger: string; remoteControlUrl: string }
  | { kind: "native_event"; eventId: string; eventKind: string }
  | { kind: "test" };

export function buildCardButtons(
  subject: DiscordCardSubject,
  keyScope: ApiScope,
  viewUrl: string,
  fallbackUrl?: string
): DiscordButton[] {
  const canAdmin = keyScope === "admin";
  const safeViewUrl = validDiscordLinkUrl(viewUrl) ?? (fallbackUrl ? validDiscordLinkUrl(fallbackUrl) : null) ?? viewUrl;
  switch (subject.kind) {
    case "board_question": {
      const actions = canAdmin
        ? [
            ...subject.options
              .slice(0, 8)
              .map((opt, i) => actionButton(opt, { action: "ans", messageId: subject.messageId, optionIndex: i }, 1)),
            actionButton("自定义回答", { action: "ansm", messageId: subject.messageId }, 2)
          ]
        : [];
      return [...actions, linkButton("在 Web 查看", safeViewUrl)];
    }
    case "run":
      if (subject.trigger === "needs_approval") {
        const remoteUrl = validDiscordLinkUrl(subject.remoteControlUrl);
        return [
          actionButton("已审批，放行", { action: "res", runId: subject.runId }, 3),
          actionButton("取消任务", { action: "can", runId: subject.runId, confirm: false }, 4),
          remoteUrl ? linkButton("打开远控", remoteUrl) : linkButton("在 Web 查看", safeViewUrl)
        ];
      }
      if (subject.trigger === "failed") {
        return [actionButton("重试", { action: "rty", runId: subject.runId }, 1), linkButton("在 Web 查看", safeViewUrl)];
      }
      return [linkButton("在 Web 查看", safeViewUrl)];
    case "native_event":
      if (subject.eventKind === "interaction_needed") {
        return [
          ...(canAdmin ? [actionButton("标记已处理", { action: "ack", eventId: subject.eventId }, 1)] : []),
          linkButton("打开任务中心", safeViewUrl)
        ];
      }
      return [linkButton("在 Web 查看", safeViewUrl)];
    case "test":
      return [linkButton("在 Web 查看", safeViewUrl)];
  }
}

/** Keeps only Link Buttons, the shape a card takes once its action has been taken or went stale. */
export function linkButtonsOnly(rows: unknown): DiscordButton[] {
  if (!Array.isArray(rows)) return [];
  const out: DiscordButton[] = [];
  for (const row of rows) {
    const comps = (row as { components?: unknown })?.components;
    if (!Array.isArray(comps)) continue;
    for (const c of comps) {
      const b = c as { type?: unknown; style?: unknown; label?: unknown; url?: unknown };
      if (b.type === 2 && b.style === 5 && typeof b.url === "string" && typeof b.label === "string") {
        out.push({ type: 2, style: 5, label: b.label, url: b.url });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Command tree (03 §2.8.4)
// ---------------------------------------------------------------------------

export function buildDiscordCommands(commandName: string): unknown[] {
  const runIdOption = (required: boolean) => ({
    type: 3,
    name: "run_id",
    description: "任务 ID",
    ...(required ? { required: true } : {}),
    autocomplete: true
  });
  return [
    {
      name: commandName,
      type: 1,
      description: "agent-hub 移动指令台",
      integration_types: [0],
      contexts: [0],
      options: [
        {
          type: 1,
          name: "run",
          description: "派发受控任务",
          options: [
            { type: 3, name: "node", description: "目标节点", required: true, autocomplete: true },
            {
              type: 3,
              name: "workdir",
              description: "工作区（输入关键字筛选，默认按活跃置顶，最多 25 项）",
              required: true,
              autocomplete: true
            },
            {
              type: 3,
              name: "agent",
              description: "Agent",
              required: true,
              choices: ["agy", "pi", "omp", "codex", "claude"].map((a) => ({ name: a, value: a }))
            },
            { type: 3, name: "prompt", description: "指令；省略时打开输入框", max_length: 4000 },
            { type: 3, name: "model", description: "模型", max_length: 128 },
            { type: 3, name: "effort", description: "推理强度", max_length: 32 }
          ]
        },
        { type: 1, name: "status", description: "查看任务", options: [runIdOption(false)] },
        { type: 1, name: "inbox", description: "查看待办" },
        { type: 1, name: "nodes", description: "查看节点" },
        { type: 1, name: "cancel", description: "取消任务", options: [runIdOption(true)] },
        { type: 1, name: "retry", description: "重试任务", options: [runIdOption(true)] }
      ]
    }
  ];
}

// ---------------------------------------------------------------------------
// REST
// ---------------------------------------------------------------------------

export interface DiscordRestResult {
  status: number | null;
  json: unknown;
  text: string;
}

/** One Discord REST call. Network failures come back as `status: null`; the caller decides retry vs reject. */
export async function discordRequest(
  env: Pick<Env, "DISCORD_API_BASE" | "HUB_PUBLIC_URL">,
  method: string,
  path: string,
  options: { botToken?: string; body?: unknown } = {}
): Promise<DiscordRestResult> {
  const headers: Record<string, string> = {
    "User-Agent": `DiscordBot (${normalizeHubPublicUrl(env.HUB_PUBLIC_URL)}, 1.0)`
  };
  if (options.botToken) headers["Authorization"] = `Bot ${options.botToken}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  try {
    const resp = await fetch(`${getDiscordApiBase(env)}${path}`, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {})
    });
    const text = await resp.text().catch(() => "");
    let json: unknown = null;
    if (text.trim()) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { status: resp.status, json, text };
  } catch (err) {
    return { status: null, json: null, text: err instanceof Error ? err.message : String(err) };
  }
}
