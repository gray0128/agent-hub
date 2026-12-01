import { isDiscordAppValid } from "./auth";
import type { DiscordCardSubject, DiscordEmbed } from "./discord";
import { redactSecrets } from "./redact";
import {
  type ApiScope,
  type BarkChannelSecret,
  type BarkNotifyChannelRecord,
  type DeliveryCandidate,
  type DeliverySourceKind,
  type DiscordBotChannelSecret,
  type DiscordBotNotifyChannelRecord,
  type DiscordTransport,
  type DiscordWebhookChannelSecret,
  type DiscordWebhookNotifyChannelRecord,
  type ExternalNotifyChannelKind,
  HubError,
  type NotifyChannelRecord,
  type NotifyRouteRecord,
  type PushEventFilterKey,
  type RouteChannelKind,
  type WorkspaceEntry
} from "./types";
import { newId, nowIso } from "./ulid";
import { decryptJsonSecret, encryptJsonSecret, validateWebhookUrl } from "./webhook-crypto";

export const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const DEVICE_KEY_INVALID_RE = /[\s\u0000-\u001f\u007f]/;
const CHANNEL_ID_RE = /^chn_[A-Za-z0-9]+$/;
export const KEY_ID_RE = /^key_[A-Za-z0-9]{8,64}$/;
const ROUTE_ID_RE = /^nrt_[A-Za-z0-9]+$/;

const VALID_FILTER_KEYS = new Set<PushEventFilterKey>([
  "run_needs_approval",
  "run_failed",
  "run_done",
  "run_cancelled",
  "native_interaction_needed",
  "native_turn_summary",
  "native_progress",
  "board_question_opened"
]);

export interface NormalizedBarkConfig {
  secret: BarkChannelSecret;
  targetHost: string;
  barkGroup: string;
  barkSound: string;
  hasAuthHeader: boolean;
}

export interface NormalizedDiscordConfig {
  secret: DiscordWebhookChannelSecret;
  targetHost: string;
  discordUsername: string;
}

export interface NotifyRouteMatchContext {
  nodeId: string | null;
  workdir?: string;
  projectKey?: string;
  boardChannel?: string;
  filterKey: PushEventFilterKey;
}

export interface ExternalNotifyEvent {
  sourceKind: DeliverySourceKind | "test";
  sourceId: string;
  triggerEvent: string;
  nodeId: string;
  projectLabel: string;
  agentLabel: string;
  title: string;
  body: string;
  /** Optional rich Markdown body for Discord embeds (longer than mobile push summaries). */
  discordBody?: string;
  targetPath: string;
  urgent: boolean;
  color: number;
  ts: string;
  /** What the event is about, so a Bot transport can attach the matching action buttons. */
  card: DiscordCardSubject;
}

export interface ExternalChannelSendResult {
  ok: boolean;
  outcome: "sent" | "retry" | "rejected";
  httpStatus: number | null;
  errorCode: string;
  errorMessage: string;
}

export type CreateNotifyChannelInput =
  | {
      kind: "bark";
      name: string;
      enabled: boolean;
      normalized: NormalizedBarkConfig;
    }
  | {
      kind: "discord";
      transport: "webhook";
      name: string;
      enabled: boolean;
      normalized: NormalizedDiscordConfig;
    }
  | {
      kind: "discord";
      transport: "bot";
      name: string;
      enabled: boolean;
      discordAppId: string;
      channelId: string;
    };

export interface PatchNotifyChannelInput {
  name?: string;
  enabled?: boolean;
  serverUrl?: string;
  deviceKey?: string;
  group?: string;
  sound?: string;
  authHeader?: string;
  clearAuthHeader?: boolean;
  webhookUrl?: string;
  username?: string;
  discordTransport?: DiscordTransport;
  discordAppId?: string;
  channelId?: string;
}

export interface CreateNotifyRouteInput {
  name: string;
  nodeId: string;
  projectMatch: string;
  channelKind: RouteChannelKind;
  channelId: string;
  eventFilter: PushEventFilterKey[];
  enabled: boolean;
}

export interface PatchNotifyRouteInput {
  name?: string;
  nodeId?: string;
  projectMatch?: string;
  channelKind?: RouteChannelKind;
  channelId?: string;
  eventFilter?: PushEventFilterKey[];
  enabled?: boolean;
}

interface NotifyChannelRow {
  id: string;
  kind: ExternalNotifyChannelKind;
  name: string;
  target_host: string;
  config_ciphertext: string;
  bark_group: string;
  bark_sound: string;
  has_auth_header: number;
  discord_username: string;
  discord_transport: DiscordTransport;
  discord_app_id: string | null;
  discord_app_name: string | null;
  enabled: number;
  failure_count: number;
  last_sent_at: string | null;
  last_error_code: string;
  last_error_message: string;
  created_at: string;
  updated_at: string;
}

interface NotifyRouteJoinedRow {
  id: string;
  name: string;
  node_id: string;
  project_match: string;
  channel_kind: RouteChannelKind;
  channel_id: string;
  event_filter_json: string;
  enabled: number;
  created_at: string;
  updated_at: string;
  ext_channel_kind: ExternalNotifyChannelKind | null;
  ext_channel_name: string | null;
  ext_channel_host: string | null;
  ext_channel_enabled: number | null;
  ext_discord_transport: DiscordTransport | null;
  ext_discord_app_id: string | null;
  ext_app_enabled: number | null;
  ext_app_key_revoked_at: string | null;
  ext_app_key_scope: ApiScope | null;
  bot_key_name: string | null;
  bot_key_scope: ApiScope | null;
  bot_key_revoked_at: string | null;
  bot_key_allowed_nodes_json: string | null;
  bot_key_webhook_host: string | null;
  bot_key_has_webhook: number | null;
}

export function truncateChars(value: string, maxChars: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  return chars.slice(0, maxChars).join("");
}

export function normalizeHubPublicUrl(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim().replace(/\/+$/, "");
  return trimmed || "https://ahub.bobocai.win";
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === "string");
    }
  } catch {
    return [];
  }
  return [];
}

function parseEventFilterJson(raw: string | null | undefined): PushEventFilterKey[] {
  return parseJsonStringArray(raw).filter((k): k is PushEventFilterKey =>
    VALID_FILTER_KEYS.has(k as PushEventFilterKey)
  );
}

export function keyAllowsNodeId(
  allowedNodesJson: string | null | undefined,
  nodeId: string | null | undefined
): boolean {
  if (!nodeId) return true;
  if (!allowedNodesJson) return true;
  try {
    const parsed = JSON.parse(allowedNodesJson);
    if (Array.isArray(parsed)) {
      const list = parsed.filter((x): x is string => typeof x === "string");
      return list.length === 0 || list.includes(nodeId);
    }
  } catch {
    return false;
  }
  return true;
}

export function normalizeBarkConfig(input: {
  serverUrl: string;
  deviceKey?: string;
  group?: string;
  sound?: string;
  authHeader?: string;
}): NormalizedBarkConfig {
  const parsed = validateWebhookUrl(input.serverUrl);
  if (parsed.search || parsed.hash) {
    throw new Error("Bark server_url must not include query string or fragment.");
  }

  let pathname = parsed.pathname.replace(/\/+$/, "");
  const trimmedKey = (input.deviceKey ?? "").trim();
  let finalDeviceKey = trimmedKey;

  if (finalDeviceKey) {
    if (/\/push$/i.test(pathname)) {
      pathname = pathname.slice(0, -5).replace(/\/+$/, "");
    }
  } else {
    const segments = pathname.split("/").filter(Boolean);
    if (segments.length === 0) {
      throw new Error(
        "Bark device_key is required (or paste the full Bark App push URL including device key)."
      );
    }
    const lastSeg = segments.pop()!;
    let decodedKey = lastSeg;
    try {
      decodedKey = decodeURIComponent(lastSeg);
    } catch {
      throw new Error("Bark push URL contains malformed percent-encoding in device key segment.");
    }
    if (!decodedKey || decodedKey.toLowerCase() === "push") {
      throw new Error("Bark device_key is required when server_url ends with /push.");
    }
    finalDeviceKey = decodedKey;
    pathname = segments.length > 0 ? `/${segments.join("/")}` : "";
  }

  if (
    finalDeviceKey.length < 1 ||
    finalDeviceKey.length > 256 ||
    DEVICE_KEY_INVALID_RE.test(finalDeviceKey)
  ) {
    throw new Error(
      "Bark device_key must be 1..256 characters with no whitespace or control characters."
    );
  }

  const barkGroup = (input.group ?? "").trim();
  if (barkGroup.length > 64 || CONTROL_CHARS_RE.test(barkGroup)) {
    throw new Error("Bark group must be <= 64 characters without control characters.");
  }

  const barkSound = (input.sound ?? "").trim();
  if (barkSound.length > 64 || CONTROL_CHARS_RE.test(barkSound)) {
    throw new Error("Bark sound must be <= 64 characters without control characters.");
  }

  const authHeader = (input.authHeader ?? "").trim();
  if (authHeader.length > 512 || CONTROL_CHARS_RE.test(authHeader)) {
    throw new Error("Bark auth_header must be <= 512 characters without control characters.");
  }

  const normalizedServerUrl = `${parsed.origin}${pathname}`;
  const secret: BarkChannelSecret = {
    kind: "bark",
    server_url: normalizedServerUrl,
    device_key: finalDeviceKey,
    ...(barkGroup ? { group: barkGroup } : {}),
    ...(barkSound ? { sound: barkSound } : {}),
    ...(authHeader ? { auth_header: authHeader } : {})
  };

  return {
    secret,
    targetHost: parsed.host,
    barkGroup,
    barkSound,
    hasAuthHeader: Boolean(authHeader)
  };
}

export function normalizeDiscordConfig(input: {
  webhookUrl: string;
  username?: string;
}): NormalizedDiscordConfig {
  const parsed = validateWebhookUrl(input.webhookUrl);
  const lowerHost = parsed.hostname.toLowerCase();
  const isOfficialDiscordHost =
    lowerHost === "discord.com" ||
    lowerHost === "discordapp.com" ||
    lowerHost.endsWith(".discord.com") ||
    lowerHost.endsWith(".discordapp.com");

  if (isOfficialDiscordHost) {
    const match = /^\/api\/webhooks\/([^/]+)\/([^/]+)\/?$/.exec(parsed.pathname);
    if (!match || !match[1] || !match[2]) {
      throw new Error("Discord webhook_url must use /api/webhooks/<id>/<token>.");
    }
  }

  const discordUsername = (input.username ?? "").trim();
  if (discordUsername.length > 80 || CONTROL_CHARS_RE.test(discordUsername)) {
    throw new Error("Discord username must be <= 80 characters without control characters.");
  }

  const secret: DiscordWebhookChannelSecret = {
    kind: "discord",
    transport: "webhook",
    webhook_url: parsed.toString(),
    ...(discordUsername ? { username: discordUsername } : {})
  };

  return {
    secret,
    targetHost: parsed.host,
    discordUsername
  };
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

export function resolveWorkspaceProjectKey(
  workspaces: ReadonlyArray<WorkspaceEntry>,
  workdir: string
): string {
  const normWorkdir = normalizeWorkdirPath(workdir);
  if (!normWorkdir) return "";

  let bestKey = "";
  let bestPathLen = -1;
  for (const ws of workspaces) {
    const wsPath = normalizeWorkdirPath(ws.path);
    if (!wsPath) continue;
    const isMatch =
      normWorkdir === wsPath ||
      (wsPath === "/" ? normWorkdir.startsWith("/") : normWorkdir.startsWith(`${wsPath}/`));
    if (isMatch && wsPath.length > bestPathLen) {
      bestKey = ws.key;
      bestPathLen = wsPath.length;
    }
  }

  return bestKey || extractProjectBasename(normWorkdir);
}

export function matchesProjectFilter(
  projectMatch: string,
  ctx: { workdir?: string; projectKey?: string; boardChannel?: string }
): boolean {
  const p = normalizeWorkdirPath(projectMatch);
  if (!p) return true;

  const normWorkdir = normalizeWorkdirPath(ctx.workdir ?? "");
  const normProjectKey = normalizeWorkdirPath(ctx.projectKey ?? "");
  const normChan = normalizeWorkdirPath(ctx.boardChannel ?? "");

  if (p.includes("/")) {
    const isAbsolute = p.startsWith("/") || p.startsWith("~/") || /^[A-Za-z]:\//.test(p);
    if (isAbsolute) {
      if (!normWorkdir) return false;
      if (p === "/") return normWorkdir.startsWith("/");
      return normWorkdir === p || normWorkdir.startsWith(`${p}/`);
    }

    const workdirMatches =
      Boolean(normWorkdir) &&
      (normWorkdir === p || normWorkdir.endsWith(`/${p}`) || normWorkdir.includes(`/${p}/`));
    const projectKeyMatches =
      Boolean(normProjectKey) &&
      (normProjectKey === p || normProjectKey.endsWith(`/${p}`) || normProjectKey.startsWith(`${p}/`));
    const chanMatches = Boolean(normChan) && (normChan === p || normChan.startsWith(`${p}/`));
    return workdirMatches || projectKeyMatches || chanMatches;
  }

  const basename = extractProjectBasename(normWorkdir);
  const projectKeyBase = extractProjectBasename(normProjectKey);
  const chanBase = normChan ? (normChan.split("/").pop() ?? "") : "";
  return (
    (Boolean(normProjectKey) && (normProjectKey === p || projectKeyBase === p)) ||
    (Boolean(basename) && basename === p) ||
    (Boolean(normChan) && (normChan === p || chanBase === p))
  );
}

export function matchesNotifyRoute(
  route: {
    enabled: boolean;
    node_id: string;
    project_match: string;
    event_filter: readonly PushEventFilterKey[];
  },
  ctx: NotifyRouteMatchContext
): boolean {
  if (!route.enabled) return false;
  if (!route.event_filter.includes(ctx.filterKey)) return false;
  if (route.node_id !== "") {
    if (!ctx.nodeId || ctx.nodeId !== route.node_id) return false;
  }
  return matchesProjectFilter(route.project_match, ctx);
}

export async function sendBarkNotification(
  secret: BarkChannelSecret,
  event: ExternalNotifyEvent,
  hubPublicUrl?: string
): Promise<ExternalChannelSendResult> {
  const baseUrl = normalizeHubPublicUrl(hubPublicUrl);
  const title = truncateChars(redactSecrets(event.title).trim(), 120) || "agent-hub";
  const body = truncateChars(redactSecrets(event.body).trim(), 1000) || title;
  const payload: Record<string, unknown> = {
    device_key: secret.device_key,
    title,
    body,
    group: secret.group?.trim() || "agent-hub",
    url: `${baseUrl}${event.targetPath}`,
    icon: `${baseUrl}/icons/icon-192.png`,
    level: event.urgent ? "timeSensitive" : "active",
    ...(secret.sound?.trim() ? { sound: secret.sound.trim() } : {})
  };

  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8"
  };
  if (secret.auth_header?.trim()) {
    headers["Authorization"] = secret.auth_header.trim();
  }

  try {
    const resp = await fetch(`${secret.server_url}/push`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload)
    });
    const text = await resp.text().catch(() => "");
    let jsonCode: number | null = null;
    let jsonMessage = "";
    if (text.trim()) {
      try {
        const parsed = JSON.parse(text) as { code?: unknown; message?: unknown };
        if (parsed && typeof parsed === "object") {
          if (typeof parsed.code === "number" && Number.isFinite(parsed.code)) {
            jsonCode = parsed.code;
          }
          if (typeof parsed.message === "string") {
            jsonMessage = parsed.message.trim();
          }
        }
      } catch {
        // Non-JSON response body is fine when HTTP status is 2xx
      }
    }

    if (resp.ok) {
      if (jsonCode === null || jsonCode === 200) {
        return {
          ok: true,
          outcome: "sent",
          httpStatus: resp.status,
          errorCode: "",
          errorMessage: ""
        };
      }
      const msg = (jsonMessage || text.trim() || `Bark returned code ${jsonCode}.`).slice(0, 300);
      return {
        ok: false,
        outcome: jsonCode >= 400 ? "rejected" : "retry",
        httpStatus: resp.status,
        errorCode: "BARK_DELIVERY_FAILED",
        errorMessage: msg
      };
    }

    const msg = (jsonMessage || text.trim() || `Bark returned HTTP ${resp.status}.`).slice(0, 300);
    if (resp.status === 429 || resp.status >= 500) {
      return {
        ok: false,
        outcome: "retry",
        httpStatus: resp.status,
        errorCode: "BARK_DELIVERY_FAILED",
        errorMessage: msg
      };
    }
    return {
      ok: false,
      outcome: "rejected",
      httpStatus: resp.status,
      errorCode: "BARK_DELIVERY_FAILED",
      errorMessage: msg
    };
  } catch (err) {
    return {
      ok: false,
      outcome: "retry",
      httpStatus: null,
      errorCode: "BARK_DELIVERY_FAILED",
      errorMessage: (err instanceof Error ? err.message : String(err)).slice(0, 300)
    };
  }
}

/** Embed shared by the Webhook and Bot transports (03 §4.4); every text field is redacted and capped. */
export const DISCORD_EMBED_DESCRIPTION_MAX = 3500;
const DISCORD_TRUNCATE_NOTICE = "\n\n…（输出过长，完整内容请点击下方「在 Web 查看」）";
const LOCAL_FILE_LINK_RE = /\[([^\]]+)\]\(file:\/\/\/[^)]+\)/g;
const HR_LINE_RE = /^\s*([-*_]\s*){3,}$/;
const FENCE_LINE_RE = /^\s*(`{3,}|~{3,})/;

function stripLocalFileLinks(text: string, wrapCode: boolean): string {
  return text.replace(LOCAL_FILE_LINK_RE, (_match, label: string) => {
    const clean = label.trim();
    if (!clean) return "";
    if (!wrapCode || clean.includes("`")) return clean;
    return `\`${clean}\``;
  });
}

function splitMarkdownTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  let body = trimmed;
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|") && !body.endsWith("\\|")) body = body.slice(0, -1);

  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === "\\" && body[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells.length >= 2 ? cells : null;
}

function isMarkdownTableSeparator(line: string, expectedCols?: number): boolean {
  const cells = splitMarkdownTableRow(line);
  if (!cells) return false;
  if (expectedCols !== undefined && cells.length !== expectedCols) return false;
  return cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function updateFenceState(
  line: string,
  activeFence: { char: string; len: number } | null
): { next: { char: string; len: number } | null; isFenceLine: boolean } {
  const m = FENCE_LINE_RE.exec(line);
  if (!m) return { next: activeFence, isFenceLine: false };
  const marker = m[1]!;
  if (!activeFence) {
    return { next: { char: marker[0]!, len: marker.length }, isFenceLine: true };
  }
  if (marker[0] === activeFence.char && marker.length >= activeFence.len && line.trim() === marker) {
    return { next: null, isFenceLine: true };
  }
  return { next: activeFence, isFenceLine: false };
}

/**
 * Extracts a concise lead summary from the start of Markdown output (for mobile push / short previews).
 * Skips leading headings, horizontal rules, code fences, and table separators so structured reports lead
 * with their conclusion instead of a trailing footnote.
 */
export function extractLeadSummary(outputMd: string, maxChars = 280): string {
  const normalized = outputMd.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return "";
  const lines = normalized.split("\n");
  const prose: string[] = [];
  let headingFallback = "";
  let firstFallback = "";
  let fence: { char: string; len: number } | null = null;

  for (const rawLine of lines) {
    const fenceStep = updateFenceState(rawLine, fence);
    fence = fenceStep.next;
    if (fenceStep.isFenceLine) {
      if (prose.length > 0) break;
      continue;
    }
    const line = rawLine.trim();
    if (!line) {
      if (prose.length > 0) break;
      continue;
    }
    if (fence) {
      if (!firstFallback) firstFallback = line;
      continue;
    }
    if (HR_LINE_RE.test(line) || isMarkdownTableSeparator(line)) {
      if (prose.length > 0) break;
      continue;
    }
    const headingMatch = /^#{1,6}\s+(.*)$/.exec(line);
    if (headingMatch) {
      if (prose.length > 0) break;
      const cleanHeading = stripLocalFileLinks(headingMatch[1]!.trim(), false);
      if (!headingFallback && cleanHeading) headingFallback = cleanHeading;
      continue;
    }
    const tableCells = splitMarkdownTableRow(line);
    if (tableCells) {
      if (prose.length > 0) break;
      const joined = stripLocalFileLinks(tableCells.filter(Boolean).join(" · "), false);
      if (!firstFallback && joined) firstFallback = joined;
      continue;
    }

    const cleaned = stripLocalFileLinks(
      line.replace(/^(?:>\s*)+/, "").replace(/^(?:[-*+]|\d+[.)])\s+/, "").trim(),
      false
    );
    if (!cleaned) continue;
    if (!firstFallback) firstFallback = cleaned;
    prose.push(cleaned);
    if (prose.join(" ").length >= maxChars) break;
  }

  const chosen = prose.length > 0 ? prose.join(" ") : headingFallback || firstFallback;
  return truncateChars(chosen, maxChars);
}

/**
 * Formats Markdown for Discord Embed descriptions: converts GFM tables into readable bullet lines,
 * strips unclickable local `file://` URLs into inline code labels, preserves fenced code blocks,
 * and truncates cleanly at line boundaries within `maxChars` UTF-16 code units.
 */
export function formatMarkdownForDiscord(raw: string, maxChars = DISCORD_EMBED_DESCRIPTION_MAX): string {
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return "";

  const lines = normalized.split("\n");
  const out: string[] = [];
  let fence: { char: string; len: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fenceStep = updateFenceState(line, fence);
    fence = fenceStep.next;
    if (fenceStep.isFenceLine || fence) {
      out.push(line);
      continue;
    }

    const headers = splitMarkdownTableRow(line);
    if (headers && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1]!, headers.length)) {
      const cleanHeaders = headers.map((h) => stripLocalFileLinks(h, true));
      i += 2;
      let emittedRows = 0;
      while (i < lines.length) {
        const rowLine = lines[i]!;
        if (!rowLine.trim() || FENCE_LINE_RE.test(rowLine) || isMarkdownTableSeparator(rowLine)) break;
        const cells = splitMarkdownTableRow(rowLine);
        if (!cells) break;
        const cleanCells = cells.map((c) => stripLocalFileLinks(c, true));
        const leadRaw = cleanCells[0] ?? "";
        const lead = leadRaw.replace(/^\*\*(.+)\*\*$/, "$1").trim();
        const details: string[] = [];
        for (let col = 1; col < Math.max(cleanHeaders.length, cleanCells.length); col++) {
          const val = (cleanCells[col] ?? "").trim();
          if (!val) continue;
          const h = (cleanHeaders[col] ?? "").trim();
          details.push(h ? `${h}：${val}` : val);
        }
        if (lead && details.length > 0) {
          out.push(`- **${lead}**：${details.join(" · ")}`);
        } else if (lead) {
          out.push(`- **${lead}**`);
        } else if (details.length > 0) {
          out.push(`- ${details.join(" · ")}`);
        }
        emittedRows++;
        i++;
      }
      if (emittedRows === 0) {
        out.push(stripLocalFileLinks(line, true));
      }
      i--;
      continue;
    }

    out.push(stripLocalFileLinks(line, true));
  }

  const formatted = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (formatted.length <= maxChars) return formatted;

  const notice = DISCORD_TRUNCATE_NOTICE;
  const maxClosingLen = 5; // "\n```" or "\n~~~" plus safety margin
  const budget = Math.max(32, maxChars - notice.length - maxClosingLen);
  let cut = formatted.slice(0, budget);
  // Avoid splitting a UTF-16 surrogate pair
  if (cut.length > 0) {
    const lastCode = cut.charCodeAt(cut.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut = cut.slice(0, -1);
    }
  }
  const lastNewline = cut.lastIndexOf("\n");
  if (lastNewline >= Math.floor(budget * 0.6)) {
    cut = cut.slice(0, lastNewline);
  }
  cut = cut.trimEnd();

  let cutFence: { char: string; len: number } | null = null;
  for (const cutLine of cut.split("\n")) {
    cutFence = updateFenceState(cutLine, cutFence).next;
  }
  const fenceClose = cutFence ? `\n${cutFence.char.repeat(cutFence.len)}` : "";
  const candidate = `${cut}${fenceClose}${notice}`;
  if (candidate.length <= maxChars) return candidate;
  return truncateChars(formatted, maxChars);
}

export function buildDiscordEmbed(event: ExternalNotifyEvent, hubPublicUrl?: string): DiscordEmbed {
  const fields: Array<{ name: string; value: string; inline: boolean }> = [];
  if (event.nodeId) {
    fields.push({ name: "Node", value: truncateChars(redactSecrets(event.nodeId).trim(), 256) || "-", inline: true });
  }
  if (event.projectLabel) {
    fields.push({
      name: "Project",
      value: truncateChars(redactSecrets(event.projectLabel).trim(), 256) || "-",
      inline: true
    });
  }
  const eventMeta = [event.triggerEvent, event.agentLabel].filter(Boolean).join(" · ");
  if (eventMeta) {
    fields.push({ name: "Event", value: truncateChars(redactSecrets(eventMeta).trim(), 256), inline: true });
  }
  const rawDesc = redactSecrets(event.discordBody ?? event.body).trim();
  return {
    title: truncateChars(redactSecrets(event.title).trim(), 256) || "agent-hub",
    description: formatMarkdownForDiscord(rawDesc, DISCORD_EMBED_DESCRIPTION_MAX),
    url: `${normalizeHubPublicUrl(hubPublicUrl)}${event.targetPath}`,
    color: event.color,
    fields,
    footer: { text: `agent-hub · ${event.sourceId}` },
    timestamp: event.ts
  };
}

export async function sendDiscordNotification(
  secret: DiscordWebhookChannelSecret,
  event: ExternalNotifyEvent,
  hubPublicUrl?: string
): Promise<ExternalChannelSendResult> {
  const payload = {
    username: secret.username?.trim() || "agent-hub",
    embeds: [buildDiscordEmbed(event, hubPublicUrl)]
  };

  try {
    const resp = await fetch(secret.webhook_url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (resp.ok) {
      await resp.body?.cancel().catch(() => undefined);
      return {
        ok: true,
        outcome: "sent",
        httpStatus: resp.status,
        errorCode: "",
        errorMessage: ""
      };
    }
    const text = await resp.text().catch(() => "");
    const msg = (text.trim() || `Discord returned HTTP ${resp.status}.`).slice(0, 300);
    if (resp.status === 429 || resp.status >= 500) {
      return {
        ok: false,
        outcome: "retry",
        httpStatus: resp.status,
        errorCode: "DISCORD_DELIVERY_FAILED",
        errorMessage: msg
      };
    }
    return {
      ok: false,
      outcome: "rejected",
      httpStatus: resp.status,
      errorCode: "DISCORD_DELIVERY_FAILED",
      errorMessage: msg
    };
  } catch (err) {
    return {
      ok: false,
      outcome: "retry",
      httpStatus: null,
      errorCode: "DISCORD_DELIVERY_FAILED",
      errorMessage: (err instanceof Error ? err.message : String(err)).slice(0, 300)
    };
  }
}

function mapNotifyChannelRow(row: NotifyChannelRow): NotifyChannelRecord {
  const base = {
    id: row.id,
    name: row.name,
    target_host: row.target_host,
    has_secret: Boolean(row.config_ciphertext && row.config_ciphertext.trim() !== ""),
    enabled: row.enabled === 1,
    failure_count: Number(row.failure_count ?? 0),
    last_sent_at: row.last_sent_at ?? null,
    last_error_code: row.last_error_code ?? "",
    last_error_message: row.last_error_message ?? "",
    created_at: row.created_at,
    updated_at: row.updated_at
  };

  if (row.kind === "bark") {
    return {
      ...base,
      kind: "bark",
      bark_group: row.bark_group ?? "",
      bark_sound: row.bark_sound ?? "",
      has_auth_header: row.has_auth_header === 1
    };
  }
  if (row.discord_transport === "bot") {
    return {
      ...base,
      kind: "discord",
      discord_transport: "bot",
      discord_app_id: row.discord_app_id,
      discord_app_name: row.discord_app_name ?? ""
    };
  }
  return {
    ...base,
    kind: "discord",
    discord_transport: "webhook",
    discord_username: row.discord_username ?? ""
  };
}

/** 02 §5.3: a Bot channel is valid only while its Bot exists and passes `discord_app_valid`. */
function isExternalChannelValid(row: NotifyRouteJoinedRow): boolean {
  if (row.ext_channel_enabled !== 1) return false;
  if (row.ext_channel_kind !== "discord" || row.ext_discord_transport !== "bot") return true;
  return (
    row.ext_discord_app_id !== null &&
    isDiscordAppValid({
      enabled: row.ext_app_enabled,
      key_revoked_at: row.ext_app_key_revoked_at,
      scope: row.ext_app_key_scope
    })
  );
}

function mapNotifyRouteJoinedRow(row: NotifyRouteJoinedRow): NotifyRouteRecord {
  let channelLabel = row.channel_id;
  let channelTargetHost = "";
  let channelValid = false;

  if (row.channel_kind === "bark" || row.channel_kind === "discord") {
    if (row.ext_channel_kind === row.channel_kind) {
      channelLabel = row.ext_channel_name || row.channel_id;
      channelTargetHost = row.ext_channel_host || "";
      channelValid = isExternalChannelValid(row);
    }
  } else if (row.channel_kind === "bot_webhook") {
    if (row.bot_key_name !== null || row.bot_key_scope !== null) {
      channelLabel = row.bot_key_name || row.channel_id;
      channelTargetHost = row.bot_key_webhook_host || "";
      channelValid =
        row.bot_key_scope === "client" &&
        row.bot_key_revoked_at === null &&
        row.bot_key_has_webhook === 1 &&
        keyAllowsNodeId(row.bot_key_allowed_nodes_json, row.node_id || null);
    }
  }

  return {
    id: row.id,
    name: row.name ?? "",
    node_id: row.node_id ?? "",
    project_match: row.project_match ?? "",
    channel_kind: row.channel_kind,
    channel_id: row.channel_id,
    channel_label: channelLabel,
    channel_target_host: channelTargetHost,
    channel_valid: channelValid,
    event_filter: parseEventFilterJson(row.event_filter_json),
    enabled: row.enabled === 1,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

const ROUTE_SELECT_SQL = `SELECT r.id, r.name, r.node_id, r.project_match, r.channel_kind, r.channel_id,
       r.event_filter_json, r.enabled, r.created_at, r.updated_at,
       c.kind AS ext_channel_kind,
       c.name AS ext_channel_name,
       c.target_host AS ext_channel_host,
       c.enabled AS ext_channel_enabled,
       c.discord_transport AS ext_discord_transport,
       c.discord_app_id AS ext_discord_app_id,
       da.enabled AS ext_app_enabled,
       dk.revoked_at AS ext_app_key_revoked_at,
       dk.scope AS ext_app_key_scope,
       k.name AS bot_key_name,
       k.scope AS bot_key_scope,
       k.revoked_at AS bot_key_revoked_at,
       k.allowed_nodes_json AS bot_key_allowed_nodes_json,
       k.notify_webhook_host AS bot_key_webhook_host,
       CASE WHEN k.notify_webhook_ciphertext IS NOT NULL AND k.notify_webhook_ciphertext != '' THEN 1 ELSE 0 END AS bot_key_has_webhook
FROM notification_routes r
LEFT JOIN notification_channels c ON r.channel_kind IN ('bark', 'discord') AND c.id = r.channel_id
LEFT JOIN discord_apps da ON da.application_id = c.discord_app_id
LEFT JOIN api_keys dk ON dk.id = da.key_id
LEFT JOIN api_keys k ON r.channel_kind = 'bot_webhook' AND k.id = r.channel_id`;

const CHANNEL_SELECT_SQL = `SELECT c.*, da.name AS discord_app_name
FROM notification_channels c
LEFT JOIN discord_apps da ON da.application_id = c.discord_app_id`;

export async function listNotifyChannels(db: D1Database): Promise<NotifyChannelRecord[]> {
  const res = await db
    .prepare(`${CHANNEL_SELECT_SQL} ORDER BY c.created_at DESC, c.id DESC`)
    .all<NotifyChannelRow>();
  return (res.results ?? []).map(mapNotifyChannelRow);
}

export async function getNotifyChannelById(
  db: D1Database,
  id: string
): Promise<NotifyChannelRecord | null> {
  if (!CHANNEL_ID_RE.test(id)) return null;
  const row = await db
    .prepare(`${CHANNEL_SELECT_SQL} WHERE c.id = ?1 LIMIT 1`)
    .bind(id)
    .first<NotifyChannelRow>();
  return row ? mapNotifyChannelRow(row) : null;
}

export async function getNotifyChannelWithSecret(
  db: D1Database,
  id: string
): Promise<{ record: NotifyChannelRecord; configCiphertext: string } | null> {
  if (!CHANNEL_ID_RE.test(id)) return null;
  const row = await db
    .prepare(`${CHANNEL_SELECT_SQL} WHERE c.id = ?1 LIMIT 1`)
    .bind(id)
    .first<NotifyChannelRow>();
  if (!row) return null;
  return {
    record: mapNotifyChannelRow(row),
    configCiphertext: row.config_ciphertext
  };
}

export type ExternalNotifyTarget =
  | { transport: "bark"; record: BarkNotifyChannelRecord; secret: BarkChannelSecret }
  | { transport: "discord_webhook"; record: DiscordWebhookNotifyChannelRecord; secret: DiscordWebhookChannelSecret }
  | { transport: "discord_bot"; record: DiscordBotNotifyChannelRecord; secret: DiscordBotChannelSecret };

async function decryptSecretObject(secretMaterial: string, ciphertext: string): Promise<Record<string, unknown>> {
  const raw = await decryptJsonSecret<unknown>(secretMaterial, ciphertext);
  if (!raw || typeof raw !== "object") {
    throw new Error("Decrypted notification channel payload is not an object.");
  }
  return raw as Record<string, unknown>;
}

function parseBarkSecret(obj: Record<string, unknown>): BarkChannelSecret {
  if (obj["kind"] !== "bark" || typeof obj["server_url"] !== "string" || typeof obj["device_key"] !== "string") {
    throw new Error("Decrypted Bark channel payload is malformed.");
  }
  return {
    kind: "bark",
    server_url: obj["server_url"],
    device_key: obj["device_key"],
    ...(typeof obj["group"] === "string" && obj["group"] ? { group: obj["group"] } : {}),
    ...(typeof obj["sound"] === "string" && obj["sound"] ? { sound: obj["sound"] } : {}),
    ...(typeof obj["auth_header"] === "string" && obj["auth_header"]
      ? { auth_header: obj["auth_header"] }
      : {})
  };
}

function parseDiscordWebhookSecret(obj: Record<string, unknown>): DiscordWebhookChannelSecret {
  if (obj["kind"] !== "discord" || typeof obj["webhook_url"] !== "string") {
    throw new Error("Decrypted Discord channel payload is malformed.");
  }
  return {
    kind: "discord",
    transport: "webhook",
    webhook_url: obj["webhook_url"],
    ...(typeof obj["username"] === "string" && obj["username"] ? { username: obj["username"] } : {})
  };
}

function parseDiscordBotSecret(obj: Record<string, unknown>): DiscordBotChannelSecret {
  if (obj["kind"] !== "discord" || typeof obj["channel_id"] !== "string") {
    throw new Error("Decrypted Discord Bot channel payload is malformed.");
  }
  return { kind: "discord", transport: "bot", channel_id: obj["channel_id"] };
}

/**
 * Pairs a channel record with its decrypted secret as one discriminated target. The `discord_transport` column,
 * not a key inside the ciphertext, selects the Discord shape because 0011 webhook rows predated `transport`.
 */
export async function decryptNotifyChannelTarget(
  secretMaterial: string,
  record: NotifyChannelRecord,
  ciphertext: string
): Promise<ExternalNotifyTarget> {
  const obj = await decryptSecretObject(secretMaterial, ciphertext);
  switch (record.kind) {
    case "bark":
      return { transport: "bark", record, secret: parseBarkSecret(obj) };
    case "discord": {
      switch (record.discord_transport) {
        case "webhook":
          return { transport: "discord_webhook", record, secret: parseDiscordWebhookSecret(obj) };
        case "bot":
          return { transport: "discord_bot", record, secret: parseDiscordBotSecret(obj) };
        default: {
          const _exhaustive: never = record;
          throw new Error(`Unsupported Discord transport: ${String(_exhaustive)}`);
        }
      }
    }
    default: {
      const _exhaustive: never = record;
      throw new Error(`Unsupported channel kind: ${String(_exhaustive)}`);
    }
  }
}

async function assertDiscordAppExists(db: D1Database, applicationId: string): Promise<void> {
  const row = await db
    .prepare(`SELECT application_id FROM discord_apps WHERE application_id = ?1 LIMIT 1`)
    .bind(applicationId)
    .first();
  if (!row) {
    throw new HubError(400, "BAD_REQUEST", `discord_app_id '${applicationId}' is not a registered Discord app.`);
  }
}

export async function createNotifyChannel(
  db: D1Database,
  secretMaterial: string,
  input: CreateNotifyChannelInput,
  discordApiHost: string
): Promise<NotifyChannelRecord> {
  const id = newId("chn");
  const now = nowIso();
  const enabledInt = input.enabled ? 1 : 0;

  if (input.kind === "bark") {
    const ciphertext = await encryptJsonSecret(secretMaterial, input.normalized.secret);
    await db
      .prepare(
        `INSERT INTO notification_channels (
           id, kind, name, target_host, config_ciphertext,
           bark_group, bark_sound, has_auth_header, discord_username,
           enabled, failure_count, last_sent_at, last_error_code, last_error_message,
           created_at, updated_at
         ) VALUES (
           ?1, 'bark', ?2, ?3, ?4,
           ?5, ?6, ?7, '',
           ?8, 0, NULL, '', '',
           ?9, ?9
         )`
      )
      .bind(
        id,
        input.name,
        input.normalized.targetHost,
        ciphertext,
        input.normalized.barkGroup,
        input.normalized.barkSound,
        input.normalized.hasAuthHeader ? 1 : 0,
        enabledInt,
        now
      )
      .run();
  } else if (input.transport === "bot") {
    await assertDiscordAppExists(db, input.discordAppId);
    const secret: DiscordBotChannelSecret = { kind: "discord", transport: "bot", channel_id: input.channelId };
    const ciphertext = await encryptJsonSecret(secretMaterial, secret);
    await db
      .prepare(
        `INSERT INTO notification_channels (
           id, kind, name, target_host, config_ciphertext,
           bark_group, bark_sound, has_auth_header, discord_username, discord_transport, discord_app_id,
           enabled, failure_count, last_sent_at, last_error_code, last_error_message,
           created_at, updated_at
         ) VALUES (
           ?1, 'discord', ?2, ?3, ?4,
           '', '', 0, '', 'bot', ?5,
           ?6, 0, NULL, '', '',
           ?7, ?7
         )`
      )
      .bind(id, input.name, discordApiHost, ciphertext, input.discordAppId, enabledInt, now)
      .run();
  } else {
    const ciphertext = await encryptJsonSecret(secretMaterial, input.normalized.secret);
    await db
      .prepare(
        `INSERT INTO notification_channels (
           id, kind, name, target_host, config_ciphertext,
           bark_group, bark_sound, has_auth_header, discord_username,
           enabled, failure_count, last_sent_at, last_error_code, last_error_message,
           created_at, updated_at
         ) VALUES (
           ?1, 'discord', ?2, ?3, ?4,
           '', '', 0, ?5,
           ?6, 0, NULL, '', '',
           ?7, ?7
         )`
      )
      .bind(
        id,
        input.name,
        input.normalized.targetHost,
        ciphertext,
        input.normalized.discordUsername,
        enabledInt,
        now
      )
      .run();
  }

  const created = await getNotifyChannelById(db, id);
  return created!;
}

export async function patchNotifyChannel(
  db: D1Database,
  secretMaterial: string,
  id: string,
  patch: PatchNotifyChannelInput
): Promise<NotifyChannelRecord> {
  if (!CHANNEL_ID_RE.test(id)) {
    throw new HubError(404, "NOT_FOUND", `Notification channel '${id}' not found.`);
  }
  const existing = await db
    .prepare(`SELECT * FROM notification_channels WHERE id = ?1 LIMIT 1`)
    .bind(id)
    .first<NotifyChannelRow>();
  if (!existing) {
    throw new HubError(404, "NOT_FOUND", `Notification channel '${id}' not found.`);
  }
  if (patch.discordTransport !== undefined && (existing.kind !== "discord" || patch.discordTransport !== existing.discord_transport)) {
    throw new HubError(400, "BAD_REQUEST", "discord_transport cannot be changed after a channel is created.");
  }
  const hasBotPatch = patch.discordAppId !== undefined || patch.channelId !== undefined;
  const isBotChannel = existing.kind === "discord" && existing.discord_transport === "bot";
  if (hasBotPatch && !isBotChannel) {
    throw new HubError(400, "BAD_REQUEST", "Fields 'discord_app_id' and 'channel_id' only apply to Discord Bot channels.");
  }

  const hasBarkPatch =
    patch.serverUrl !== undefined ||
    patch.deviceKey !== undefined ||
    patch.group !== undefined ||
    patch.sound !== undefined ||
    patch.authHeader !== undefined ||
    patch.clearAuthHeader !== undefined;
  const hasDiscordPatch = patch.webhookUrl !== undefined || patch.username !== undefined;

  if (existing.kind === "bark" && hasDiscordPatch) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      "Discord fields ('webhook_url', 'username') cannot be updated on a Bark channel."
    );
  }
  if (isBotChannel && hasDiscordPatch) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      "Webhook fields ('webhook_url', 'username') cannot be updated on a Discord Bot channel."
    );
  }
  if (existing.kind === "discord" && hasBarkPatch) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      "Bark fields ('server_url', 'device_key', 'group', 'sound', 'auth_header', 'clear_auth_header') cannot be updated on a Discord channel."
    );
  }

  const nextName = patch.name ?? existing.name;
  const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;
  let nextTargetHost = existing.target_host;
  let nextCiphertext = existing.config_ciphertext;
  let nextBarkGroup = existing.bark_group;
  let nextBarkSound = existing.bark_sound;
  let nextHasAuthHeader = existing.has_auth_header;
  let nextDiscordUsername = existing.discord_username;
  let nextDiscordAppId = existing.discord_app_id;

  if (existing.kind === "bark" && hasBarkPatch) {
    const currentSecret = parseBarkSecret(await decryptSecretObject(secretMaterial, existing.config_ciphertext));

    const nextAuthHeader =
      patch.clearAuthHeader === true
        ? ""
        : patch.authHeader !== undefined
          ? patch.authHeader
          : (currentSecret.auth_header ?? "");

    let normalized: NormalizedBarkConfig;
    try {
      normalized = normalizeBarkConfig({
        serverUrl: patch.serverUrl ?? currentSecret.server_url,
        deviceKey: patch.deviceKey !== undefined && patch.deviceKey.trim() !== ""
          ? patch.deviceKey
          : currentSecret.device_key,
        group: patch.group !== undefined ? patch.group : (currentSecret.group ?? existing.bark_group),
        sound: patch.sound !== undefined ? patch.sound : (currentSecret.sound ?? existing.bark_sound),
        authHeader: nextAuthHeader
      });
    } catch (err) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        err instanceof Error ? err.message : "Invalid Bark channel configuration."
      );
    }

    nextTargetHost = normalized.targetHost;
    nextCiphertext = await encryptJsonSecret(secretMaterial, normalized.secret);
    nextBarkGroup = normalized.barkGroup;
    nextBarkSound = normalized.barkSound;
    nextHasAuthHeader = normalized.hasAuthHeader ? 1 : 0;
  } else if (existing.kind === "discord" && hasDiscordPatch) {
    const currentSecret = parseDiscordWebhookSecret(
      await decryptSecretObject(secretMaterial, existing.config_ciphertext)
    );

    let normalized: NormalizedDiscordConfig;
    try {
      normalized = normalizeDiscordConfig({
        webhookUrl: patch.webhookUrl ?? currentSecret.webhook_url,
        username:
          patch.username !== undefined
            ? patch.username
            : (currentSecret.username ?? existing.discord_username)
      });
    } catch (err) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        err instanceof Error ? err.message : "Invalid Discord channel configuration."
      );
    }

    nextTargetHost = normalized.targetHost;
    nextCiphertext = await encryptJsonSecret(secretMaterial, normalized.secret);
    nextDiscordUsername = normalized.discordUsername;
  } else if (isBotChannel && hasBotPatch) {
    if (patch.discordAppId !== undefined) {
      await assertDiscordAppExists(db, patch.discordAppId);
      nextDiscordAppId = patch.discordAppId;
    }
    if (patch.channelId !== undefined) {
      const secret: DiscordBotChannelSecret = { kind: "discord", transport: "bot", channel_id: patch.channelId };
      nextCiphertext = await encryptJsonSecret(secretMaterial, secret);
    }
  }

  const now = nowIso();
  await db
    .prepare(
      `UPDATE notification_channels
       SET name = ?1,
           target_host = ?2,
           config_ciphertext = ?3,
           bark_group = ?4,
           bark_sound = ?5,
           has_auth_header = ?6,
           discord_username = ?7,
           enabled = ?8,
           updated_at = ?9,
           discord_app_id = ?11
       WHERE id = ?10`
    )
    .bind(
      nextName,
      nextTargetHost,
      nextCiphertext,
      nextBarkGroup,
      nextBarkSound,
      nextHasAuthHeader,
      nextDiscordUsername,
      nextEnabled,
      now,
      id,
      nextDiscordAppId
    )
    .run();

  const updated = await getNotifyChannelById(db, id);
  return updated!;
}

export async function deleteNotifyChannel(
  db: D1Database,
  id: string
): Promise<{ deletedId: string; deletedRoutesCount: number }> {
  if (!CHANNEL_ID_RE.test(id)) {
    throw new HubError(404, "NOT_FOUND", `Notification channel '${id}' not found.`);
  }
  const existing = await db
    .prepare(`SELECT id FROM notification_channels WHERE id = ?1 LIMIT 1`)
    .bind(id)
    .first<{ id: string }>();
  if (!existing) {
    throw new HubError(404, "NOT_FOUND", `Notification channel '${id}' not found.`);
  }

  const delRoutes = await db
    .prepare(
      `DELETE FROM notification_routes
       WHERE channel_kind IN ('bark', 'discord') AND channel_id = ?1`
    )
    .bind(id)
    .run();

  await db.prepare(`DELETE FROM notification_channels WHERE id = ?1`).bind(id).run();

  return {
    deletedId: id,
    deletedRoutesCount: Number(delRoutes.meta.changes ?? 0)
  };
}

export async function recordNotifyChannelSendResult(
  db: D1Database,
  id: string,
  result: ExternalChannelSendResult
): Promise<NotifyChannelRecord | null> {
  const now = nowIso();
  if (result.ok) {
    await db
      .prepare(
        `UPDATE notification_channels
         SET failure_count = 0,
             last_sent_at = ?1,
             last_error_code = '',
             last_error_message = '',
             updated_at = ?1
         WHERE id = ?2`
      )
      .bind(now, id)
      .run();
  } else {
    await db
      .prepare(
        `UPDATE notification_channels
         SET failure_count = failure_count + 1,
             last_error_code = ?1,
             last_error_message = ?2,
             updated_at = ?3
         WHERE id = ?4`
      )
      .bind(result.errorCode, result.errorMessage.slice(0, 300), now, id)
      .run();
  }
  return getNotifyChannelById(db, id);
}

async function validateRouteTargetChannel(
  db: D1Database,
  target: { channelKind: RouteChannelKind; channelId: string; nodeId: string }
): Promise<void> {
  if (target.channelKind === "bark" || target.channelKind === "discord") {
    if (!CHANNEL_ID_RE.test(target.channelId)) {
      throw new HubError(400, "BAD_REQUEST", "External channel route requires a valid 'chn_*' channel_id.");
    }
    const ch = await db
      .prepare(`SELECT id, kind FROM notification_channels WHERE id = ?1 LIMIT 1`)
      .bind(target.channelId)
      .first<{ id: string; kind: ExternalNotifyChannelKind }>();
    if (!ch) {
      throw new HubError(404, "NOT_FOUND", `Notification channel '${target.channelId}' not found.`);
    }
    if (ch.kind !== target.channelKind) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        `Channel '${target.channelId}' has kind '${ch.kind}', not '${target.channelKind}'.`
      );
    }
    return;
  }

  if (!KEY_ID_RE.test(target.channelId)) {
    throw new HubError(400, "BAD_REQUEST", "Bot webhook route requires a valid 'key_*' channel_id.");
  }
  const keyRow = await db
    .prepare(
      `SELECT id, scope, allowed_nodes_json, notify_webhook_ciphertext, revoked_at
       FROM api_keys WHERE id = ?1 LIMIT 1`
    )
    .bind(target.channelId)
    .first<{
      id: string;
      scope: ApiScope;
      allowed_nodes_json: string;
      notify_webhook_ciphertext: string;
      revoked_at: string | null;
    }>();
  if (!keyRow) {
    throw new HubError(404, "NOT_FOUND", `API key '${target.channelId}' not found.`);
  }
  if (keyRow.revoked_at !== null) {
    throw new HubError(
      409,
      "INVALID_STATE_TRANSITION",
      `API key '${target.channelId}' is revoked and cannot be used in a notification route.`
    );
  }
  if (keyRow.scope !== "client") {
    throw new HubError(
      400,
      "BAD_REQUEST",
      "Bot webhook route must reference a client scope API key."
    );
  }
  if (!keyRow.notify_webhook_ciphertext?.trim()) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      `Client key '${target.channelId}' has no configured Bot Webhook.`
    );
  }
  if (target.nodeId !== "" && !keyAllowsNodeId(keyRow.allowed_nodes_json, target.nodeId)) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      `Client key '${target.channelId}' does not allow node '${target.nodeId}'.`
    );
  }
}

export async function listNotifyRoutes(db: D1Database): Promise<NotifyRouteRecord[]> {
  const res = await db
    .prepare(`${ROUTE_SELECT_SQL} ORDER BY r.created_at DESC, r.id DESC`)
    .all<NotifyRouteJoinedRow>();
  return (res.results ?? []).map(mapNotifyRouteJoinedRow);
}

export async function getNotifyRouteById(
  db: D1Database,
  id: string
): Promise<NotifyRouteRecord | null> {
  if (!ROUTE_ID_RE.test(id)) return null;
  const row = await db
    .prepare(`${ROUTE_SELECT_SQL} WHERE r.id = ?1 LIMIT 1`)
    .bind(id)
    .first<NotifyRouteJoinedRow>();
  return row ? mapNotifyRouteJoinedRow(row) : null;
}

export async function createNotifyRoute(
  db: D1Database,
  input: CreateNotifyRouteInput
): Promise<NotifyRouteRecord> {
  await validateRouteTargetChannel(db, {
    channelKind: input.channelKind,
    channelId: input.channelId,
    nodeId: input.nodeId
  });

  const id = newId("nrt");
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO notification_routes (
         id, name, node_id, project_match, channel_kind, channel_id,
         event_filter_json, enabled, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)`
    )
    .bind(
      id,
      input.name,
      input.nodeId,
      input.projectMatch,
      input.channelKind,
      input.channelId,
      JSON.stringify(input.eventFilter),
      input.enabled ? 1 : 0,
      now
    )
    .run();

  const created = await getNotifyRouteById(db, id);
  return created!;
}

export async function patchNotifyRoute(
  db: D1Database,
  id: string,
  patch: PatchNotifyRouteInput
): Promise<NotifyRouteRecord> {
  if (!ROUTE_ID_RE.test(id)) {
    throw new HubError(404, "NOT_FOUND", `Notification route '${id}' not found.`);
  }
  const existing = await db
    .prepare(`SELECT * FROM notification_routes WHERE id = ?1 LIMIT 1`)
    .bind(id)
    .first<{
      id: string;
      name: string;
      node_id: string;
      project_match: string;
      channel_kind: RouteChannelKind;
      channel_id: string;
      event_filter_json: string;
      enabled: number;
    }>();
  if (!existing) {
    throw new HubError(404, "NOT_FOUND", `Notification route '${id}' not found.`);
  }

  const nextName = patch.name ?? existing.name;
  const nextNodeId = patch.nodeId ?? existing.node_id;
  const nextProjectMatch = patch.projectMatch ?? existing.project_match;
  const nextChannelKind = patch.channelKind ?? existing.channel_kind;
  const nextChannelId = patch.channelId ?? existing.channel_id;
  const nextEventFilterJson =
    patch.eventFilter !== undefined ? JSON.stringify(patch.eventFilter) : existing.event_filter_json;
  const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;

  const targetChanged =
    patch.nodeId !== undefined ||
    patch.channelKind !== undefined ||
    patch.channelId !== undefined;
  const enablingRoute = patch.enabled === true && existing.enabled === 0;

  if (targetChanged || enablingRoute) {
    await validateRouteTargetChannel(db, {
      channelKind: nextChannelKind,
      channelId: nextChannelId,
      nodeId: nextNodeId
    });
  }

  const now = nowIso();
  await db
    .prepare(
      `UPDATE notification_routes
       SET name = ?1,
           node_id = ?2,
           project_match = ?3,
           channel_kind = ?4,
           channel_id = ?5,
           event_filter_json = ?6,
           enabled = ?7,
           updated_at = ?8
       WHERE id = ?9`
    )
    .bind(
      nextName,
      nextNodeId,
      nextProjectMatch,
      nextChannelKind,
      nextChannelId,
      nextEventFilterJson,
      nextEnabled,
      now,
      id
    )
    .run();

  const updated = await getNotifyRouteById(db, id);
  return updated!;
}

export async function deleteNotifyRoute(
  db: D1Database,
  id: string
): Promise<{ deletedId: string }> {
  if (!ROUTE_ID_RE.test(id)) {
    throw new HubError(404, "NOT_FOUND", `Notification route '${id}' not found.`);
  }
  const res = await db.prepare(`DELETE FROM notification_routes WHERE id = ?1`).bind(id).run();
  if ((res.meta.changes ?? 0) === 0) {
    throw new HubError(404, "NOT_FOUND", `Notification route '${id}' not found.`);
  }
  return { deletedId: id };
}

export async function listMatchingRouteDeliveryCandidates(
  db: D1Database,
  ctx: NotifyRouteMatchContext
): Promise<DeliveryCandidate[]> {
  const res = ctx.nodeId
    ? await db
        .prepare(
          `${ROUTE_SELECT_SQL}
           WHERE r.enabled = 1 AND (r.node_id = '' OR r.node_id = ?1)
           ORDER BY r.created_at ASC, r.id ASC`
        )
        .bind(ctx.nodeId)
        .all<NotifyRouteJoinedRow>()
    : await db
        .prepare(
          `${ROUTE_SELECT_SQL}
           WHERE r.enabled = 1 AND r.node_id = ''
           ORDER BY r.created_at ASC, r.id ASC`
        )
        .all<NotifyRouteJoinedRow>();

  const rows = res.results ?? [];
  const candidates: DeliveryCandidate[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    const mapped = mapNotifyRouteJoinedRow(row);
    if (!mapped.channel_valid) continue;
    if (row.channel_kind === "bot_webhook") {
      if (ctx.nodeId) {
        if (!keyAllowsNodeId(row.bot_key_allowed_nodes_json, ctx.nodeId)) {
          continue;
        }
      } else if (parseJsonStringArray(row.bot_key_allowed_nodes_json).length > 0) {
        continue;
      }
    }
    if (!matchesNotifyRoute(mapped, ctx)) continue;

    const dedupKey = `${mapped.channel_kind}:${mapped.channel_id}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    candidates.push({
      channelKind: mapped.channel_kind,
      channelId: mapped.channel_id,
      channelLabel: mapped.channel_label,
      targetHost: mapped.channel_target_host,
      routeMode: "rule"
    });
  }

  return candidates;
}
