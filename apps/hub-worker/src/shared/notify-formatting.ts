import { redactSecrets } from "../redact";
import type { DeliverySourceKind, Env } from "../types";
import { codePointLength, normalizeHubPublicUrl, truncateChars } from "./ids";

export const DISCORD_EMBED_DESCRIPTION_MAX = 3500;
const DISCORD_TRUNCATE_NOTICE = "\n\n…（输出过长，完整内容请点击下方「在 Web 查看」）";
const LOCAL_FILE_LINK_RE = /\[([^\]]+)\]\(file:\/\/[^)\s]+\)/gi;
const HR_LINE_RE = /^\s*([-*_]\s*){3,}$/;
const FENCE_LINE_RE = /^\s*(`{3,}|~{3,})/;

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

export type DiscordCardSubject =
  | { kind: "board_question"; messageId: string; options: readonly string[] }
  | { kind: "run"; runId: string; trigger: string; remoteControlUrl: string }
  | { kind: "native_event"; eventId: string; eventKind: string }
  | { kind: "test" };

export interface ExternalNotifyEvent {
  sourceKind: DeliverySourceKind | "test";
  sourceId: string;
  triggerEvent: string;
  nodeId: string;
  projectLabel: string;
  agentLabel: string;
  title: string;
  body: string;
  discordBody?: string;
  targetPath: string;
  urgent: boolean;
  color: number;
  ts: string;
  card: DiscordCardSubject;
}

export interface ExternalChannelSendResult {
  ok: boolean;
  outcome: "sent" | "retry" | "rejected";
  httpStatus: number | null;
  errorCode: string;
  errorMessage: string;
}

export function runUrl(env: Pick<Env, "HUB_PUBLIC_URL">, runId: string): string {
  return `${normalizeHubPublicUrl(env.HUB_PUBLIC_URL)}/?run=${encodeURIComponent(runId)}`;
}

function replaceLocalFileLinks(text: string): string {
  return text.replace(LOCAL_FILE_LINK_RE, (_match, label: string) => {
    const clean = label.trim();
    if (!clean) return "";
    if (clean.includes("`")) return clean;
    return `\`${clean}\``;
  });
}

export function normalizeLocalFileMarkdownLinks(text: string): string {
  if (!text) return "";
  const lines = text.split("\n");
  const out: string[] = [];
  let fence: { char: string; len: number } | null = null;

  for (const line of lines) {
    const fenceStep = updateFenceState(line, fence);
    fence = fenceStep.next;
    if (fenceStep.isFenceLine || fence) {
      out.push(line);
      continue;
    }
    out.push(replaceLocalFileLinks(line));
  }

  return out.join("\n");
}

function codePointOffset(text: string, codePoints: number): number {
  if (codePoints <= 0) return 0;
  let count = 0;
  let i = 0;
  while (i < text.length && count < codePoints) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 2;
        count++;
        continue;
      }
    }
    i++;
    count++;
  }
  return i;
}

function getOpenFenceAtEnd(text: string): { char: string; len: number } | null {
  let fence: { char: string; len: number } | null = null;
  for (const line of text.split("\n")) {
    fence = updateFenceState(line, fence).next;
  }
  return fence;
}

function matchMarkdownLinkEnd(text: string, openIdx: number): number | null {
  let i = openIdx + 1;
  let inCodeSpanLen = 0;
  let bracketDepth = 1;
  let closeBracket = -1;

  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\n") {
      let j = i + 1;
      while (j < text.length && (text[j] === " " || text[j] === "\t")) j++;
      if (j >= text.length || text[j] === "\n" || FENCE_LINE_RE.test(text.slice(i + 1))) {
        return null;
      }
      i++;
      continue;
    }
    if (ch === "`") {
      let tickEnd = i;
      while (tickEnd < text.length && text[tickEnd] === "`") tickEnd++;
      const tickCount = tickEnd - i;
      if (inCodeSpanLen === 0) {
        inCodeSpanLen = tickCount;
      } else if (tickCount === inCodeSpanLen) {
        inCodeSpanLen = 0;
      }
      i = tickEnd;
      continue;
    }
    if (inCodeSpanLen > 0) {
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
    } else if (ch === "]") {
      bracketDepth--;
      if (bracketDepth === 0) {
        closeBracket = i;
        break;
      }
    }
    i++;
  }

  if (closeBracket < 0 || text[closeBracket + 1] !== "(") {
    return null;
  }

  let depth = 1;
  i = closeBracket + 2;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\n") {
      return i;
    }
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) {
        return i + 1;
      }
    }
    i++;
  }

  return text.length;
}

function findSafeOutsideFenceCutOffset(text: string, rawCutOffset: number): number {
  let i = 0;
  let fence: { char: string; len: number } | null = null;
  let inCodeSpan: { len: number; start: number } | null = null;
  let lineStart = true;

  while (i < rawCutOffset) {
    if (lineStart) {
      lineStart = false;
      const nlIdx = text.indexOf("\n", i);
      const lineEnd = nlIdx === -1 ? text.length : nlIdx;
      const visibleLine = text.slice(i, Math.min(lineEnd, rawCutOffset));
      const fenceStep = updateFenceState(visibleLine, fence);
      fence = fenceStep.next;
      if (fenceStep.isFenceLine || fence) {
        inCodeSpan = null;
        if (lineEnd >= rawCutOffset) {
          return rawCutOffset;
        }
        i = lineEnd + 1;
        lineStart = true;
        continue;
      }
      if (visibleLine.trim() === "") {
        inCodeSpan = null;
        if (lineEnd >= rawCutOffset) {
          return rawCutOffset;
        }
        i = lineEnd + 1;
        lineStart = true;
        continue;
      }
    }

    const ch = text[i]!;
    if (ch === "\n") {
      i++;
      lineStart = true;
      continue;
    }

    if (ch === "`") {
      let tickEnd = i;
      while (tickEnd < rawCutOffset && text[tickEnd] === "`") {
        tickEnd++;
      }
      const tickCount = tickEnd - i;
      if (inCodeSpan === null) {
        inCodeSpan = { len: tickCount, start: i };
      } else if (tickCount === inCodeSpan.len) {
        inCodeSpan = null;
      }
      i = tickEnd;
      continue;
    }

    if (inCodeSpan !== null) {
      i++;
      continue;
    }

    if (ch === "\\" && i + 1 < rawCutOffset) {
      i += 2;
      continue;
    }

    if (ch === "[") {
      const linkEnd = matchMarkdownLinkEnd(text, i);
      if (linkEnd !== null) {
        if (linkEnd > rawCutOffset) {
          return i;
        }
        i = linkEnd;
        continue;
      }
    }

    i++;
  }

  return inCodeSpan !== null ? inCodeSpan.start : rawCutOffset;
}

export function truncateMarkdownSafe(
  text: string,
  maxCodePoints: number,
  suffix = "…"
): string {
  if (maxCodePoints <= 0) return "";
  if (codePointLength(text) <= maxCodePoints) return text;

  const suffixLen = codePointLength(suffix);
  if (suffixLen >= maxCodePoints) {
    return text.slice(0, codePointOffset(text, maxCodePoints));
  }

  let contentBudget = maxCodePoints - suffixLen;
  let cutOffset = codePointOffset(text, contentBudget);
  const openFence = getOpenFenceAtEnd(text.slice(0, cutOffset));

  if (openFence) {
    const closingOverhead = 1 + openFence.len + (suffixLen > 0 ? 1 : 0);
    const fencedBudget = contentBudget - closingOverhead;
    if (fencedBudget <= 0) {
      return `${text.slice(0, cutOffset)}${suffix}`;
    }
    const fencedCutOffset = codePointOffset(text, fencedBudget);
    const fencedAfterAdjust = getOpenFenceAtEnd(text.slice(0, fencedCutOffset));
    if (fencedAfterAdjust) {
      const marker = fencedAfterAdjust.char.repeat(fencedAfterAdjust.len);
      const neededOverhead = 1 + marker.length + (suffixLen > 0 ? 1 : 0);
      const finalOffset =
        neededOverhead > closingOverhead && contentBudget - neededOverhead > 0
          ? codePointOffset(text, contentBudget - neededOverhead)
          : fencedCutOffset;
      const cutBody = text.slice(0, finalOffset).trimEnd();
      return suffix
        ? `${cutBody}\n${marker}\n${suffix}`
        : `${cutBody}\n${marker}`;
    }
    contentBudget = fencedBudget;
    cutOffset = fencedCutOffset;
  }

  const safeOffset = findSafeOutsideFenceCutOffset(text, cutOffset);
  const cutBody = text.slice(0, safeOffset).trimEnd();
  return `${cutBody}${suffix}`;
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

export function extractLeadSummary(outputMd: string, maxChars = 280): string {
  const normalized = normalizeLocalFileMarkdownLinks(outputMd.replace(/\r\n?/g, "\n").trim());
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
      const cleanHeading = headingMatch[1]!.trim();
      if (!headingFallback && cleanHeading) headingFallback = cleanHeading;
      continue;
    }
    const tableCells = splitMarkdownTableRow(line);
    if (tableCells) {
      if (prose.length > 0) break;
      const joined = tableCells.filter(Boolean).join(" · ");
      if (!firstFallback && joined) firstFallback = joined;
      continue;
    }

    const cleaned = line
      .replace(/^(?:>\s*)+/, "")
      .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
      .trim();
    if (!cleaned) continue;
    if (!firstFallback) firstFallback = cleaned;
    prose.push(cleaned);
    if (codePointLength(prose.join(" ")) >= maxChars) break;
  }

  const chosen = prose.length > 0 ? prose.join(" ") : headingFallback || firstFallback;
  return truncateMarkdownSafe(chosen, maxChars);
}

export function formatMarkdownForDiscord(
  raw: string,
  maxChars = DISCORD_EMBED_DESCRIPTION_MAX
): string {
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
      const cleanHeaders = headers.map((h) => replaceLocalFileLinks(h));
      i += 2;
      let emittedRows = 0;
      while (i < lines.length) {
        const rowLine = lines[i]!;
        if (!rowLine.trim() || FENCE_LINE_RE.test(rowLine) || isMarkdownTableSeparator(rowLine)) {
          break;
        }
        const cells = splitMarkdownTableRow(rowLine);
        if (!cells) break;
        const cleanCells = cells.map((c) => replaceLocalFileLinks(c));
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
        out.push(replaceLocalFileLinks(line));
      }
      i--;
      continue;
    }

    out.push(replaceLocalFileLinks(line));
  }

  const formatted = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (formatted.length <= maxChars) return formatted;

  const notice = DISCORD_TRUNCATE_NOTICE;
  const maxClosingLen = 5;
  const budget = Math.max(32, maxChars - notice.length - maxClosingLen);
  let cut = formatted.slice(0, budget);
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

  const cutFence = getOpenFenceAtEnd(cut);
  if (!cutFence) {
    cut = cut.slice(0, findSafeOutsideFenceCutOffset(formatted, cut.length)).trimEnd();
  }
  const fenceClose = cutFence ? `\n${cutFence.char.repeat(cutFence.len)}` : "";
  const candidate = `${cut}${fenceClose}${notice}`;
  if (candidate.length <= maxChars) return candidate;
  return truncateMarkdownSafe(formatted, maxChars);
}

export function buildDiscordEmbed(event: ExternalNotifyEvent, hubPublicUrl?: string): DiscordEmbed {
  const fields: Array<{ name: string; value: string; inline: boolean }> = [];
  if (event.nodeId) {
    fields.push({
      name: "Node",
      value: truncateChars(redactSecrets(event.nodeId).trim(), 256) || "-",
      inline: true
    });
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
    fields.push({
      name: "Event",
      value: truncateChars(redactSecrets(eventMeta).trim(), 256),
      inline: true
    });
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
