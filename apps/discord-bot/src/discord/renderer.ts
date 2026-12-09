import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  Conversation,
  ConversationView,
  Harness,
  LiveState,
  Observation
} from "@earendil-works/pi-durable";
import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder } from "discord.js";
import { redactSecrets } from "../redact";
import type { LoggerPort } from "../types";

export const DISCORD_CHUNK_MAX_CHARS = 1900;
export const DISCORD_INLINE_MAX_CHARS = 5700;
export const DISCORD_INLINE_MAX_CHUNKS = 3;
export const DISCORD_SUMMARY_MAX_CHARS = 1500;
export const DISCORD_ATTACHMENT_MAX_BYTES = 256 * 1024;
export const STREAM_EDIT_MIN_INTERVAL_MS = 1200;
export const TYPING_HEARTBEAT_MS = 8000;

export const SAFE_ALLOWED_MENTIONS = { parse: [] as readonly string[] } as const;

export interface AllowedMentionsSpec {
  readonly parse: readonly string[];
  readonly users?: readonly string[];
}

export interface DiscordReplyPayload {
  readonly content: string;
  readonly allowedMentions: AllowedMentionsSpec;
  readonly files?: readonly AttachmentBuilder[];
  readonly components?: readonly ActionRowBuilder<ButtonBuilder>[];
}

export interface DiscordEditableMessage {
  readonly id: string;
  edit(payload: DiscordReplyPayload): Promise<DiscordEditableMessage>;
  reply?(payload: DiscordReplyPayload): Promise<DiscordEditableMessage>;
  startThread?(options: {
    name: string;
    autoArchiveDuration?: number;
  }): Promise<DiscordSendTarget & { readonly id: string; readonly guildId?: string | null }>;
}

export interface DiscordSendTarget {
  readonly id?: string;
  readonly guildId?: string | null;
  send(payload: DiscordReplyPayload): Promise<DiscordEditableMessage>;
  sendTyping?(): Promise<void>;
}

interface FenceState {
  readonly char: "`" | "~";
  readonly len: number;
  readonly opener: string;
}

const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function parseFenceOpen(line: string): FenceState | null {
  const m = FENCE_LINE_RE.exec(line);
  if (!m) return null;
  const marker = m[1]!;
  const info = m[2] ?? "";
  const char = marker[0] as "`" | "~";
  if (char === "`" && info.includes("`")) {
    return null;
  }
  return {
    char,
    len: marker.length,
    opener: line.trimStart()
  };
}

function isFenceClose(line: string, fence: FenceState): boolean {
  const m = FENCE_LINE_RE.exec(line);
  if (!m) return false;
  const marker = m[1]!;
  const trailing = m[2] ?? "";
  return marker[0] === fence.char && marker.length >= fence.len && trailing.trim() === "";
}

function updateFenceState(current: FenceState | null, line: string): FenceState | null {
  if (current === null) {
    return parseFenceOpen(line);
  }
  return isFenceClose(line, current) ? null : current;
}

function closingFenceText(fence: FenceState): string {
  return fence.char.repeat(fence.len);
}

function safeSliceEnd(str: string, maxLen: number): number {
  if (str.length <= maxLen) return str.length;
  let end = maxLen;
  if (end > 0) {
    const code = str.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return Math.max(1, end);
}

function splitParagraphChunkFallback(
  text: string,
  maxChars: number,
  initialFence: FenceState | null
): { readonly chunks: string[]; readonly endFence: FenceState | null } {
  // Already split into lines; handle oversized single line while preserving fence wrappers.
  const chunks: string[] = [];
  let fence = initialFence;
  let rest = text;
  while (rest.length > 0) {
    const prefix = fence ? `${fence.opener}\n` : "";
    const closeSuffix = fence ? `\n${closingFenceText(fence)}` : "";
    const budget = Math.max(1, maxChars - prefix.length - closeSuffix.length);
    const take = safeSliceEnd(rest, budget);
    const piece = rest.slice(0, take);
    rest = rest.slice(take);
    chunks.push(`${prefix}${piece}${closeSuffix}`);
  }
  return { chunks, endFence: fence };
}

/**
 * Pure Markdown chunker that splits on paragraph or line boundaries (`<= maxChars`)
 * and automatically closes/reopens unclosed fenced code blocks across chunk boundaries.
 */
export function splitMarkdownChunks(
  text: string,
  maxChars = DISCORD_CHUNK_MAX_CHARS
): string[] {
  const limit = Math.max(32, Math.floor(maxChars));
  if (text.length <= limit) {
    return [text];
  }

  const lines = text.split("\n");
  const chunks: string[] = [];
  let currentLines: string[] = [];
  let currentLen = 0;
  let openFence: FenceState | null = null;
  let pendingReopenFence: FenceState | null = null;
  let lastParagraphBreakIdx = -1;

  const flushCurrent = (upToLineCount?: number): FenceState | null => {
    const count = upToLineCount ?? currentLines.length;
    if (count === 0) return null;
    const emitted = currentLines.slice(0, count);
    const remainder = currentLines.slice(count);

    let fenceAfter: FenceState | null = null;
    for (const line of emitted) {
      fenceAfter = updateFenceState(fenceAfter, line);
    }

    let chunkText = emitted.join("\n");
    if (fenceAfter !== null) {
      chunkText += `\n${closingFenceText(fenceAfter)}`;
    }
    chunks.push(chunkText);

    if (remainder.length > 0) {
      const nextLines = fenceAfter ? [fenceAfter.opener, ...remainder] : [...remainder];
      currentLines = nextLines;
      currentLen = nextLines.reduce((sum, l, i) => sum + l.length + (i > 0 ? 1 : 0), 0);
      lastParagraphBreakIdx = -1;
      for (let i = 0; i < currentLines.length; i++) {
        if (currentLines[i] === "" && i > 0) {
          let f: FenceState | null = null;
          for (let j = 0; j <= i; j++) {
            f = updateFenceState(f, currentLines[j]!);
          }
          if (f === null) lastParagraphBreakIdx = i;
        }
      }
      return null;
    }

    currentLines = [];
    currentLen = 0;
    lastParagraphBreakIdx = -1;
    return fenceAfter;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (pendingReopenFence !== null) {
      if (isFenceClose(line, pendingReopenFence)) {
        pendingReopenFence = null;
        openFence = null;
        continue;
      }
      currentLines.push(pendingReopenFence.opener);
      currentLen = pendingReopenFence.opener.length;
      openFence = pendingReopenFence;
      pendingReopenFence = null;
    }

    const nextFence = updateFenceState(openFence, line);
    const closeReserve = nextFence ? 1 + nextFence.len : 0;
    const addedLen = (currentLines.length > 0 ? 1 : 0) + line.length;

    if (currentLines.length > 0 && currentLen + addedLen + closeReserve > limit) {
      const reopened =
        lastParagraphBreakIdx > 0 &&
        openFence === null &&
        lastParagraphBreakIdx >= Math.floor(currentLines.length / 2)
          ? flushCurrent(lastParagraphBreakIdx + 1)
          : flushCurrent();

      if (reopened !== null) {
        if (isFenceClose(line, reopened)) {
          pendingReopenFence = null;
          openFence = null;
          continue;
        }
        currentLines.push(reopened.opener);
        currentLen = reopened.opener.length;
        openFence = reopened;
        pendingReopenFence = null;
      } else {
        openFence = null;
        for (const l of currentLines) {
          openFence = updateFenceState(openFence, l);
        }
      }
    }

    const afterLineFence = updateFenceState(openFence, line);
    const afterReopenCloseReserve = afterLineFence ? 1 + afterLineFence.len : 0;
    const prefixLen = currentLines.length > 0 ? currentLen + 1 : 0;
    if (prefixLen + line.length + afterReopenCloseReserve > limit) {
      if (currentLines.length > 0) {
        const reopened = flushCurrent();
        if (reopened !== null) {
          if (isFenceClose(line, reopened)) {
            pendingReopenFence = null;
            openFence = null;
            continue;
          }
          currentLines.push(reopened.opener);
          currentLen = reopened.opener.length;
          openFence = reopened;
          pendingReopenFence = null;
        } else {
          openFence = null;
          for (const l of currentLines) {
            openFence = updateFenceState(openFence, l);
          }
        }
      }
      const lineReserve = openFence ? openFence.opener.length + 1 + 1 + openFence.len : 0;
      if (line.length + lineReserve > limit) {
        const prefixFence = openFence;
        currentLines = [];
        currentLen = 0;
        lastParagraphBreakIdx = -1;
        const { chunks: pieceChunks, endFence } = splitParagraphChunkFallback(
          line,
          limit,
          prefixFence
        );
        for (const pc of pieceChunks) {
          chunks.push(pc);
        }
        openFence = updateFenceState(endFence, line);
        pendingReopenFence = openFence;
        continue;
      }
    }

    currentLines.push(line);
    currentLen += (currentLines.length > 1 ? 1 : 0) + line.length;
    openFence = updateFenceState(openFence, line);
    if (line === "" && openFence === null && currentLines.length > 1) {
      lastParagraphBreakIdx = currentLines.length - 1;
    }
  }

  if (currentLines.length > 0) {
    let fenceAtEnd: FenceState | null = null;
    for (const l of currentLines) {
      fenceAtEnd = updateFenceState(fenceAtEnd, l);
    }
    const tailText = currentLines.join("\n");
    if (fenceAtEnd !== null && tailText.length + 1 + fenceAtEnd.len <= limit) {
      chunks.push(`${tailText}\n${closingFenceText(fenceAtEnd)}`);
    } else {
      chunks.push(tailText);
    }
  }

  return chunks.length > 0 ? chunks : [""];
}

function closeOpenFenceIfNeeded(text: string, maxChars: number): string {
  const lines = text.split("\n");
  let fence: FenceState | null = null;
  for (const line of lines) {
    fence = updateFenceState(fence, line);
  }
  if (!fence) return text.slice(0, maxChars);
  const closeSuffix = `\n${closingFenceText(fence)}`;
  const bodyBudget = Math.max(0, maxChars - closeSuffix.length);
  return `${text.slice(0, bodyBudget)}${closeSuffix}`;
}

export function buildConciseSummary(
  redactedText: string,
  attachmentName: string,
  maxChars = DISCORD_SUMMARY_MAX_CHARS
): string {
  const note = `\n\n…（内容过长，完整回复见附件 \`${attachmentName}\`）`;
  const bodyBudget = Math.max(32, maxChars - note.length);
  if (redactedText.length <= bodyBudget) {
    return `${redactedText}${note}`.slice(0, maxChars);
  }
  let cut = safeSliceEnd(redactedText, bodyBudget);
  const lastNewline = redactedText.lastIndexOf("\n", cut);
  if (lastNewline > Math.floor(bodyBudget * 0.6)) {
    cut = lastNewline;
  }
  const snippet = closeOpenFenceIfNeeded(redactedText.slice(0, cut).trimEnd(), bodyBudget);
  return `${snippet}${note}`.slice(0, maxChars);
}

export function truncateAttachmentUtf8(
  redactedText: string,
  maxBytes = DISCORD_ATTACHMENT_MAX_BYTES
): Buffer {
  const rawBuf = Buffer.from(redactedText, "utf8");
  if (rawBuf.byteLength <= maxBytes) {
    return rawBuf;
  }
  const noticeBuf = Buffer.from("\n\n[Truncated: exceeded 256 KiB attachment limit]\n", "utf8");
  const budget = Math.max(0, maxBytes - noticeBuf.byteLength);
  let end = budget;
  while (end > 0 && (rawBuf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return Buffer.concat([rawBuf.subarray(0, end), noticeBuf]);
}

export function formatOutboundText(raw: string): string {
  const redacted = redactSecrets(raw);
  return redacted.trim() === "" ? "（无文本输出）" : redacted;
}

export async function deliverFinalResponse(opts: {
  readonly rawText: string;
  readonly target: DiscordSendTarget;
  readonly placeholder?: DiscordEditableMessage;
  readonly sourceMessageId: string;
  readonly allowedMentions?: AllowedMentionsSpec;
  readonly editWithRetry?: (msg: DiscordEditableMessage, payload: DiscordReplyPayload) => Promise<DiscordEditableMessage>;
}): Promise<DiscordEditableMessage> {
  const redacted = formatOutboundText(opts.rawText);
  const chunks = splitMarkdownChunks(redacted, DISCORD_CHUNK_MAX_CHARS);
  const allowedMentions = opts.allowedMentions ?? SAFE_ALLOWED_MENTIONS;
  const doEdit =
    opts.editWithRetry ??
    (async (msg: DiscordEditableMessage, payload: DiscordReplyPayload) => msg.edit(payload));

  if (redacted.length <= DISCORD_INLINE_MAX_CHARS && chunks.length <= DISCORD_INLINE_MAX_CHUNKS) {
    const firstPayload: DiscordReplyPayload = {
      content: chunks[0]!,
      allowedMentions
    };
    const firstMsg = opts.placeholder
      ? await doEdit(opts.placeholder, firstPayload)
      : await opts.target.send(firstPayload);

    let lastMsg = firstMsg;
    for (let i = 1; i < chunks.length; i++) {
      const nextPayload: DiscordReplyPayload = {
        content: chunks[i]!,
        allowedMentions
      };
      if (lastMsg.reply) {
        lastMsg = await lastMsg.reply(nextPayload);
      } else {
        lastMsg = await opts.target.send(nextPayload);
      }
    }
    return lastMsg;
  }

  const fileName = `reply-${opts.sourceMessageId}.md`;
  const summary = buildConciseSummary(redacted, fileName, DISCORD_SUMMARY_MAX_CHARS);
  const fileBuffer = truncateAttachmentUtf8(redacted, DISCORD_ATTACHMENT_MAX_BYTES);
  const attachment = new AttachmentBuilder(fileBuffer, { name: fileName });

  const attachPayload: DiscordReplyPayload = {
    content: summary,
    allowedMentions,
    files: [attachment]
  };

  if (opts.placeholder) {
    return doEdit(opts.placeholder, attachPayload);
  }
  return opts.target.send(attachPayload);
}

export function extractAssistantMessageText(msg: AssistantMessage | { readonly content?: unknown } | undefined): string {
  if (!msg || !Array.isArray(msg.content)) return "";
  const parts: string[] = [];
  for (const block of msg.content) {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join("");
}

export function isLiveStateParked(live: LiveState | undefined): boolean {
  if (!live) return false;
  const toolParked =
    live.tools?.some((slot) => slot.status === "sleeping" || slot.status === "waiting") ?? false;
  if (toolParked) return true;
  return (
    live.nestedTools?.some((slot) => slot.status === "sleeping" || slot.status === "waiting") ??
    false
  );
}

function parseRetryAfterMs(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const e = err as {
    status?: unknown;
    code?: unknown;
    retryAfter?: unknown;
    retry_after?: unknown;
    rawError?: { retry_after?: unknown };
    headers?: Record<string, unknown>;
  };
  const is429 = e.status === 429 || e.code === 429;
  const rawRetryAfter =
    typeof e.retryAfter === "number"
      ? e.retryAfter
      : typeof e.retry_after === "number"
        ? e.retry_after * 1000
        : typeof e.rawError?.retry_after === "number"
          ? e.rawError.retry_after * 1000
          : undefined;
  if (typeof rawRetryAfter === "number" && Number.isFinite(rawRetryAfter) && rawRetryAfter > 0) {
    return Math.ceil(rawRetryAfter);
  }
  if (is429) {
    return 2000;
  }
  return null;
}

export interface StreamingObserverOptions {
  readonly harness: Harness;
  readonly conversation: Conversation;
  readonly target: DiscordSendTarget;
  readonly placeholder: DiscordEditableMessage;
  readonly logger: LoggerPort;
  readonly editIntervalMs?: number;
  readonly typingIntervalMs?: number;
  readonly now?: () => number;
}

export interface StreamingTurnController {
  editWithRetry(msg: DiscordEditableMessage, payload: DiscordReplyPayload): Promise<DiscordEditableMessage>;
  stop(): Promise<void>;
}

/**
 * Observe a live conversation view to stream throttled partial edits (>= 1200ms),
 * back off on Discord 429 `retry_after`, and emit typing indicators every 8000ms
 * until a tool parks (`sleeping`/`waiting`) or the turn finishes.
 */
export async function startStreamingTurnObserver(
  opts: StreamingObserverOptions
): Promise<StreamingTurnController> {
  const editIntervalMs = opts.editIntervalMs ?? STREAM_EDIT_MIN_INTERVAL_MS;
  const typingIntervalMs = opts.typingIntervalMs ?? TYPING_HEARTBEAT_MS;
  const now = opts.now ?? Date.now;

  let currentMsg = opts.placeholder;
  let stopped = false;
  let lastEditAt = 0;
  let backoffUntil = 0;
  let pendingContent: string | null = null;
  let lastRenderedContent = "";
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let typingTimer: ReturnType<typeof setInterval> | null = null;
  let editChain = Promise.resolve();

  const stopTyping = (): void => {
    if (typingTimer !== null) {
      clearInterval(typingTimer);
      typingTimer = null;
    }
  };

  const triggerTypingOnce = (): void => {
    if (stopped || !opts.target.sendTyping) return;
    opts.target.sendTyping().catch((err: unknown) => {
      opts.logger.warn("discord_typing_failed", {
        error: redactSecrets(err instanceof Error ? err.message : String(err))
      });
    });
  };

  const ensureTyping = (): void => {
    if (stopped || !opts.target.sendTyping || typingTimer !== null) return;
    triggerTypingOnce();
    typingTimer = setInterval(triggerTypingOnce, typingIntervalMs);
    typingTimer.unref?.();
  };

  const editWithRetry = async (
    msg: DiscordEditableMessage,
    payload: DiscordReplyPayload
  ): Promise<DiscordEditableMessage> => {
    let attempts = 0;
    while (true) {
      try {
        return await msg.edit(payload);
      } catch (err) {
        const retryMs = parseRetryAfterMs(err);
        if (retryMs !== null && attempts < 3) {
          attempts += 1;
          backoffUntil = Math.max(backoffUntil, now() + retryMs);
          await new Promise((resolve) => setTimeout(resolve, retryMs));
          continue;
        }
        throw err;
      }
    }
  };

  const flushEdit = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (stopped || pendingContent === null) return;
    const text = pendingContent;
    pendingContent = null;
    if (text === lastRenderedContent) return;

    const preview =
      text.length > DISCORD_CHUNK_MAX_CHARS
        ? `${text.slice(0, DISCORD_CHUNK_MAX_CHARS - 12)}\n…（生成中）`
        : text;

    editChain = editChain.then(async () => {
      if (stopped) return;
      try {
        lastEditAt = now();
        currentMsg = await editWithRetry(currentMsg, {
          content: preview,
          allowedMentions: SAFE_ALLOWED_MENTIONS
        });
        lastRenderedContent = text;
      } catch (err) {
        opts.logger.warn("discord_stream_edit_failed", {
          error: redactSecrets(err instanceof Error ? err.message : String(err))
        });
      }
    });
  };

  const scheduleEdit = (rawPartial: string): void => {
    if (stopped) return;
    const sanitized = redactSecrets(rawPartial);
    if (!sanitized.trim() || sanitized === lastRenderedContent) return;
    pendingContent = sanitized;

    const earliest = Math.max(lastEditAt + editIntervalMs, backoffUntil);
    const delay = earliest - now();
    if (delay <= 0) {
      flushEdit();
    } else if (flushTimer === null) {
      flushTimer = setTimeout(flushEdit, delay);
      flushTimer.unref?.();
    }
  };

  const applyView = (view: ConversationView): void => {
    if (stopped) return;
    const live = view.docs["pi.live"] as LiveState | undefined;
    if (!live?.run) {
      stopTyping();
      return;
    }
    if (isLiveStateParked(live)) {
      stopTyping();
    } else {
      ensureTyping();
    }

    const partialText = extractAssistantMessageText(live.generation?.message);
    if (partialText) {
      scheduleEdit(partialText);
    }
  };

  let observation: Observation<ConversationView> | undefined;
  observation = await opts.harness.observeConversation(
    opts.conversation.id,
    {
      advance(call) {
        if (call.kind === "value") {
          applyView(call.value);
        }
      },
      end() {
        stopTyping();
      }
    },
    BACKGROUND_CONTEXT,
    { min: 10, max: 20 }
  );

  applyView(observation.value);

  return {
    async editWithRetry(msg, payload) {
      await editChain.catch(() => undefined);
      return editWithRetry(msg, payload);
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      stopTyping();
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      pendingContent = null;
      observation?.detach();
      await editChain.catch(() => undefined);
    }
  };
}

export async function readAssistantAnswerText(
  conversation: Conversation,
  answerEntryId: number,
  ctx: Context = BACKGROUND_CONTEXT
): Promise<string> {
  const page = await conversation.entries(
    {
      minEntryId: answerEntryId as never,
      maxEntryId: answerEntryId as never
    },
    1,
    undefined,
    ctx
  );
  const entry = page.items[0];
  if (!entry || !Array.isArray(entry.model)) return "";
  const parts: string[] = [];
  for (const msg of entry.model) {
    if (msg.role === "assistant") {
      parts.push(extractAssistantMessageText(msg));
    }
  }
  return parts.join("");
}
