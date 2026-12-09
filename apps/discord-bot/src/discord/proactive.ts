import { AttachmentBuilder } from "discord.js";
import type { BotStateRepo } from "../db/repo";
import { redactSecrets } from "../redact";
import type { BotConfig, LoggerPort, ProactiveDeliveryMode } from "../types";
import {
  buildConciseSummary,
  deliverFinalResponse,
  DISCORD_ATTACHMENT_MAX_BYTES,
  DISCORD_CHUNK_MAX_CHARS,
  DISCORD_INLINE_MAX_CHARS,
  DISCORD_INLINE_MAX_CHUNKS,
  DISCORD_SUMMARY_MAX_CHARS,
  formatOutboundText,
  SAFE_ALLOWED_MENTIONS,
  splitMarkdownChunks,
  truncateAttachmentUtf8,
  type AllowedMentionsSpec,
  type DiscordSendTarget
} from "./renderer";

const MAX_PROACTIVE_TITLE_CHARS = 80;

export function buildProactiveThreadTitle(rawText: string): string {
  const cleaned = redactSecrets(rawText).replace(/\s+/g, " ").trim();
  if (!cleaned) return "Assistant Proactive";
  const chars = Array.from(cleaned);
  return chars.length <= MAX_PROACTIVE_TITLE_CHARS
    ? cleaned
    : chars.slice(0, MAX_PROACTIVE_TITLE_CHARS).join("");
}

export function isWithinQuietHours(
  nowMs: number,
  quietHours: string | undefined,
  timezone: string
): boolean {
  if (!quietHours) return false;
  const match = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(quietHours.trim());
  if (!match) return false;

  const startMin = Number.parseInt(match[1]!, 10) * 60 + Number.parseInt(match[2]!, 10);
  const endMin = Number.parseInt(match[3]!, 10) * 60 + Number.parseInt(match[4]!, 10);
  if (startMin === endMin) return false;

  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date(nowMs));
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === "hour") hour = Number.parseInt(p.value, 10) % 24;
    if (p.type === "minute") minute = Number.parseInt(p.value, 10);
  }
  const currentMin = hour * 60 + minute;

  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  // Overnight wrap, e.g. 23:00-08:00
  return currentMin >= startMin || currentMin < endMin;
}

export function parseSilentNoop(rawText: string): { readonly silent: boolean; readonly reason: string } {
  const trimmed = rawText.trim();
  const match = /^\[\[NO_NOTIFY\]\]([\s\S]*)$/i.exec(trimmed);
  if (!match) {
    return { silent: false, reason: "" };
  }
  return {
    silent: true,
    reason: redactSecrets((match[1] ?? "").trim()).slice(0, 300)
  };
}

export function buildProactiveAllowedMentions(
  config: BotConfig,
  ownerUserId: string
): AllowedMentionsSpec {
  if (config.proactiveMentionUser && config.allowedUserIds.includes(ownerUserId)) {
    return { parse: [], users: [ownerUserId] };
  }
  return SAFE_ALLOWED_MENTIONS;
}

export function isChannelAllowedForProactive(config: BotConfig, channelId: string): boolean {
  if (!channelId) return false;
  if (config.allowedChannelIds.length === 0) return true;
  return config.allowedChannelIds.includes(channelId);
}

export function resolveProactiveOwnerUserId(
  config: BotConfig,
  preferredUserId?: string
): string {
  if (preferredUserId && config.allowedUserIds.includes(preferredUserId)) {
    return preferredUserId;
  }
  if (config.proactiveDmUserId && config.allowedUserIds.includes(config.proactiveDmUserId)) {
    return config.proactiveDmUserId;
  }
  return config.allowedUserIds[0] ?? "";
}

export interface ProactiveDeliverInput {
  readonly piConversationId: string;
  readonly deliveryMode: ProactiveDeliveryMode;
  readonly targetChannelId: string;
  readonly ownerUserId: string;
  readonly threadTitle: string;
  readonly header?: string;
  readonly bodyText: string;
  readonly sourceId: string;
}

export type ProactiveDeliverResult =
  | {
      readonly ok: true;
      readonly discordChannelId: string;
      readonly discordMessageId: string;
      readonly boundNewThread: boolean;
      readonly queuedPendingContext: boolean;
    }
  | {
      readonly ok: false;
      readonly errorCode: string;
      readonly errorMessage: string;
    };

export interface CreateProactiveMessengerDeps {
  readonly config: BotConfig;
  readonly repo: BotStateRepo;
  readonly resolveChannel: (channelId: string) => Promise<DiscordSendTarget | null>;
  readonly resolveDmChannel?: (userId: string) => Promise<DiscordSendTarget | null>;
  readonly logger: LoggerPort;
}

export interface ProactiveMessengerPort {
  deliver(input: ProactiveDeliverInput): Promise<ProactiveDeliverResult>;
}

export function createProactiveMessenger(
  deps: CreateProactiveMessengerDeps
): ProactiveMessengerPort {
  const sendToDm = async (
    input: ProactiveDeliverInput,
    ownerUserId: string,
    fullText: string,
    allowedMentions: AllowedMentionsSpec
  ): Promise<ProactiveDeliverResult> => {
    if (!deps.config.allowDm || !deps.resolveDmChannel) {
      return {
        ok: false,
        errorCode: "DM_DISABLED",
        errorMessage: "DM delivery requested while ALLOW_DM is disabled or DM resolver is unavailable."
      };
    }

    const dmChannel = await deps.resolveDmChannel(ownerUserId);
    const dmId = dmChannel?.id;
    if (!dmChannel || !dmId) {
      return {
        ok: false,
        errorCode: "DM_UNAVAILABLE",
        errorMessage: `Could not open DM channel for user ${ownerUserId}.`
      };
    }

    const sentMsg = await deliverFinalResponse({
      rawText: fullText,
      target: dmChannel,
      sourceMessageId: input.sourceId,
      allowedMentions
    });

    const existingDmThread = deps.repo.getThreadByChannelId(dmId);
    if (!existingDmThread) {
      deps.repo.bindProactiveThread({
        piConversationId: input.piConversationId,
        discordChannelId: dmId,
        guildId: null,
        parentChannelId: null,
        lastDiscordMessageId: sentMsg.id
      });
      return {
        ok: true,
        discordChannelId: dmId,
        discordMessageId: sentMsg.id,
        boundNewThread: true,
        queuedPendingContext: false
      };
    }

    // Existing DM conversation stays active; hand off context note so the user's next DM reply sees what happened.
    const noteSummary = redactSecrets(fullText).slice(0, 1800);
    deps.repo.setThreadPendingContext(dmId, noteSummary);
    return {
      ok: true,
      discordChannelId: dmId,
      discordMessageId: sentMsg.id,
      boundNewThread: false,
      queuedPendingContext: true
    };
  };

  const sendToThread = async (
    input: ProactiveDeliverInput,
    fullText: string,
    allowedMentions: AllowedMentionsSpec
  ): Promise<ProactiveDeliverResult> => {
    if (!isChannelAllowedForProactive(deps.config, input.targetChannelId)) {
      return {
        ok: false,
        errorCode: "CHANNEL_NOT_ALLOWED",
        errorMessage: `CHANNEL_NOT_ALLOWED: target_channel_id ${input.targetChannelId} is not in ALLOWED_CHANNEL_IDS.`
      };
    }

    const channel = await deps.resolveChannel(input.targetChannelId);
    if (!channel) {
      return {
        ok: false,
        errorCode: "DISCORD_CHANNEL_UNAVAILABLE",
        errorMessage: `DISCORD_CHANNEL_UNAVAILABLE: channel ${input.targetChannelId} could not be resolved.`
      };
    }

    const redacted = formatOutboundText(fullText);
    const chunks = splitMarkdownChunks(redacted, DISCORD_CHUNK_MAX_CHARS);

    let openerMsg;
    let remainingChunks: string[] = [];

    if (redacted.length <= DISCORD_INLINE_MAX_CHARS && chunks.length <= DISCORD_INLINE_MAX_CHUNKS) {
      openerMsg = await channel.send({
        content: chunks[0]!,
        allowedMentions
      });
      remainingChunks = chunks.slice(1);
    } else {
      const fileName = `reply-${input.sourceId}.md`;
      const summary = buildConciseSummary(redacted, fileName, DISCORD_SUMMARY_MAX_CHARS);
      const fileBuffer = truncateAttachmentUtf8(redacted, DISCORD_ATTACHMENT_MAX_BYTES);
      const attachment = new AttachmentBuilder(fileBuffer, { name: fileName });
      openerMsg = await channel.send({
        content: summary,
        allowedMentions,
        files: [attachment]
      });
    }

    let boundThreadId = input.targetChannelId;
    let boundNewThread = false;
    let lastMsgId = openerMsg.id;

    if (openerMsg.startThread) {
      try {
        const thread = await openerMsg.startThread({
          name: buildProactiveThreadTitle(input.threadTitle),
          autoArchiveDuration: deps.config.threadAutoArchiveMinutes
        });
        boundThreadId = thread.id;
        boundNewThread = true;

        for (const chunk of remainingChunks) {
          const sentChunk = await thread.send({
            content: chunk,
            allowedMentions: SAFE_ALLOWED_MENTIONS
          });
          lastMsgId = sentChunk.id;
        }

        deps.repo.bindProactiveThread({
          piConversationId: input.piConversationId,
          discordChannelId: thread.id,
          guildId: thread.guildId ?? channel.guildId ?? null,
          parentChannelId: input.targetChannelId,
          lastDiscordMessageId: lastMsgId
        });
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        deps.logger.warn("proactive_start_thread_failed", {
          channelId: input.targetChannelId,
          error: msg
        });
        for (const chunk of remainingChunks) {
          const sentChunk = openerMsg.reply
            ? await openerMsg.reply({ content: chunk, allowedMentions: SAFE_ALLOWED_MENTIONS })
            : await channel.send({ content: chunk, allowedMentions: SAFE_ALLOWED_MENTIONS });
          lastMsgId = sentChunk.id;
        }
      }
    } else {
      for (const chunk of remainingChunks) {
        const sentChunk = openerMsg.reply
          ? await openerMsg.reply({ content: chunk, allowedMentions: SAFE_ALLOWED_MENTIONS })
          : await channel.send({ content: chunk, allowedMentions: SAFE_ALLOWED_MENTIONS });
        lastMsgId = sentChunk.id;
      }
    }

    return {
      ok: true,
      discordChannelId: boundThreadId,
      discordMessageId: lastMsgId,
      boundNewThread,
      queuedPendingContext: false
    };
  };

  const sendToChannel = async (
    input: ProactiveDeliverInput,
    fullText: string,
    allowedMentions: AllowedMentionsSpec
  ): Promise<ProactiveDeliverResult> => {
    if (!isChannelAllowedForProactive(deps.config, input.targetChannelId)) {
      return {
        ok: false,
        errorCode: "CHANNEL_NOT_ALLOWED",
        errorMessage: `CHANNEL_NOT_ALLOWED: target_channel_id ${input.targetChannelId} is not in ALLOWED_CHANNEL_IDS.`
      };
    }

    const channel = await deps.resolveChannel(input.targetChannelId);
    if (!channel) {
      return {
        ok: false,
        errorCode: "DISCORD_CHANNEL_UNAVAILABLE",
        errorMessage: `DISCORD_CHANNEL_UNAVAILABLE: channel ${input.targetChannelId} could not be resolved.`
      };
    }

    const sentMsg = await deliverFinalResponse({
      rawText: fullText,
      target: channel,
      sourceMessageId: input.sourceId,
      allowedMentions
    });

    return {
      ok: true,
      discordChannelId: input.targetChannelId,
      discordMessageId: sentMsg.id,
      boundNewThread: false,
      queuedPendingContext: false
    };
  };

  return {
    async deliver(input: ProactiveDeliverInput): Promise<ProactiveDeliverResult> {
      const ownerUserId = resolveProactiveOwnerUserId(deps.config, input.ownerUserId);
      const allowedMentions = buildProactiveAllowedMentions(deps.config, ownerUserId);
      const mentionPrefix =
        allowedMentions.users && allowedMentions.users.length > 0 ? `<@${ownerUserId}> ` : "";
      const body = redactSecrets(input.bodyText).trim() || "（无文本输出）";
      const fullText = input.header
        ? `${mentionPrefix}${redactSecrets(input.header)}\n${body}`
        : `${mentionPrefix}${body}`;

      if (input.deliveryMode === "dm") {
        const dmRes = await sendToDm(input, ownerUserId, fullText, allowedMentions);
        if (dmRes.ok) {
          return dmRes;
        }
        // Fallback to thread in target channel if configured & allowed
        if (input.targetChannelId && isChannelAllowedForProactive(deps.config, input.targetChannelId)) {
          deps.logger.warn("proactive_dm_fallback_to_thread", {
            reason: dmRes.errorCode,
            targetChannelId: input.targetChannelId
          });
          return sendToThread(input, fullText, allowedMentions);
        }
        return dmRes;
      }

      if (input.deliveryMode === "thread") {
        return sendToThread(input, fullText, allowedMentions);
      }

      return sendToChannel(input, fullText, allowedMentions);
    }
  };
}
