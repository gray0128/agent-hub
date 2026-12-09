import { SNOWFLAKE_RE } from "@ahub/contracts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ImageContent, UserMessage } from "@earendil-works/pi-ai";
import type {
  Conversation,
  ConversationId,
  EntryId,
  Harness,
  SubmissionId
} from "@earendil-works/pi-durable";
import { MessageFlags } from "discord.js";
import {
  buildApprovalActionRow,
  handleApprovalButtonInteraction
} from "../agent/approval-gate";
import type { RunDispatchedInfo } from "../agent/tools-hub";
import type { BotStateRepo } from "../db/repo";
import { redactSecrets, sanitizePromptTagContent } from "../redact";
import type {
  ApprovalUiPort,
  BotConfig,
  BusyMode,
  HubClientPort,
  LoggerPort,
  ProviderRegistryPort,
  RoutineSyncPort,
  ThreadRow
} from "../types";
import {
  BotCommandHandler,
  parseBangCommand,
  type ButtonInteractionLike,
  type SlashInteractionLike
} from "./commands";
import { decodeCustomId, type BotCustomId } from "./custom-id";
import {
  deliverFinalResponse,
  readAssistantAnswerText,
  SAFE_ALLOWED_MENTIONS,
  startStreamingTurnObserver,
  type DiscordEditableMessage,
  type DiscordSendTarget
} from "./renderer";

const MAX_THREAD_TITLE_CHARS = 80;
const MAX_IMAGE_ATTACHMENTS = 4;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export interface InboundAccessInput {
  readonly kind: "message" | "interaction";
  readonly authorId: string;
  readonly authorBot: boolean;
  readonly webhookId: string | null | undefined;
  readonly system: boolean;
  readonly guildId: string | null | undefined;
  readonly channelId: string;
  readonly parentId: string | null | undefined;
  readonly isThread: boolean;
}

export type InboundAccessDecision =
  | { readonly allowed: true; readonly isDm: boolean }
  | {
      readonly allowed: false;
      readonly reason:
        | "self_or_bot"
        | "webhook"
        | "system"
        | "dm_disabled"
        | "guild_not_allowed"
        | "channel_not_allowed"
        | "user_not_allowed";
      readonly ephemeralReply?: string;
    };

/**
 * First-line Fail-Closed inbound filter for all Discord Gateway messages & interactions.
 * Rejects bots, webhooks, system messages, self-messages, unconfigured DMs, and non-allowlisted guilds/channels/users
 * before touching SQLite or LLMs.
 */
export function evaluateInboundAccess(
  input: InboundAccessInput,
  config: BotConfig,
  botUserId: string
): InboundAccessDecision {
  if (input.authorBot || input.authorId === botUserId) {
    return { allowed: false, reason: "self_or_bot" };
  }
  if (input.webhookId != null) {
    return { allowed: false, reason: "webhook" };
  }
  if (input.system) {
    return { allowed: false, reason: "system" };
  }

  if (input.guildId == null) {
    if (!config.allowDm) {
      return {
        allowed: false,
        reason: "dm_disabled",
        ...(input.kind === "interaction" ? { ephemeralReply: "私信对话已禁用。" } : {})
      };
    }
    if (!config.allowedUserIds.includes(input.authorId)) {
      return {
        allowed: false,
        reason: "user_not_allowed",
        ...(input.kind === "interaction" ? { ephemeralReply: "当前 Discord 账号未授权。" } : {})
      };
    }
    return { allowed: true, isDm: true };
  }

  if (!config.allowedGuildIds.includes(input.guildId)) {
    return { allowed: false, reason: "guild_not_allowed" };
  }

  if (config.allowedChannelIds.length > 0) {
    const parentOrChannel = input.isThread ? input.parentId : input.channelId;
    if (!parentOrChannel || !config.allowedChannelIds.includes(parentOrChannel)) {
      return { allowed: false, reason: "channel_not_allowed" };
    }
  }

  if (!config.allowedUserIds.includes(input.authorId)) {
    return {
      allowed: false,
      reason: "user_not_allowed",
      ...(input.kind === "interaction" ? { ephemeralReply: "当前 Discord 账号未授权。" } : {})
    };
  }

  return { allowed: true, isDm: false };
}

export interface DiscordAttachmentLike {
  readonly url: string;
  readonly contentType?: string | null;
  readonly size?: number;
}

export interface DiscordChannelLike extends DiscordSendTarget {
  readonly id: string;
  readonly parentId?: string | null;
  isThread(): boolean;
  readonly messages?: {
    fetch(id: string): Promise<DiscordEditableMessage | null>;
  };
}

export interface DiscordMentionedRoleLike {
  readonly id: string;
  readonly managed?: boolean;
  readonly tags?: { readonly botId?: string | null } | null;
}

export interface DiscordMessageLike {
  readonly id: string;
  readonly content: string;
  readonly author: { readonly id: string; readonly bot: boolean };
  readonly webhookId: string | null;
  readonly system: boolean;
  readonly guildId: string | null;
  readonly channelId: string;
  readonly channel: DiscordChannelLike;
  readonly mentions?: {
    readonly everyone?: boolean;
    readonly users?: { has(id: string): boolean };
    readonly roles?: { values(): IterableIterator<DiscordMentionedRoleLike> };
    has?(target: string, opts?: { ignoreEveryone?: boolean; ignoreRoles?: boolean; ignoreRepliedUser?: boolean }): boolean;
  };
  readonly attachments?: {
    values(): IterableIterator<DiscordAttachmentLike>;
  };
  startThread?(options: {
    name: string;
    autoArchiveDuration?: number;
  }): Promise<DiscordChannelLike>;
}

export interface DiscordInteractionLike {
  readonly user: { readonly id: string; readonly bot?: boolean };
  readonly guildId: string | null;
  readonly channelId: string | null;
  readonly channel?: { isThread?(): boolean; parentId?: string | null } | null;
  isRepliable(): boolean;
  isChatInputCommand(): boolean;
  isButton(): boolean;
  reply(options: {
    readonly content: string;
    readonly allowedMentions: { readonly parse: readonly string[] };
    readonly flags?: number;
  }): Promise<unknown>;
}

export function findManagedBotRoleIds(message: DiscordMessageLike, botUserId: string): string[] {
  if (!botUserId || !message.mentions?.roles) return [];
  const ids: string[] = [];
  for (const role of message.mentions.roles.values()) {
    if (role.managed === true && role.tags?.botId === botUserId && SNOWFLAKE_RE.test(role.id)) {
      ids.push(role.id);
    }
  }
  return ids;
}

export function isBotMentioned(message: DiscordMessageLike, botUserId: string): boolean {
  if (!botUserId) return false;
  if (typeof message.mentions?.has === "function") {
    if (
      message.mentions.has(botUserId, {
        ignoreEveryone: true,
        ignoreRoles: true,
        ignoreRepliedUser: true
      })
    ) {
      return true;
    }
  } else if (message.mentions?.users?.has(botUserId)) {
    return true;
  }
  if (findManagedBotRoleIds(message, botUserId).length > 0) {
    return true;
  }
  const mentionRe = new RegExp(`<@!?${botUserId}>`);
  return mentionRe.test(message.content);
}

export function stripBotMention(
  content: string,
  botUserId: string,
  managedBotRoleIds: readonly string[] = []
): string {
  let out = content;
  if (botUserId) {
    out = out.replace(new RegExp(`<@!?${botUserId}>`, "g"), "");
  }
  for (const roleId of managedBotRoleIds) {
    if (SNOWFLAKE_RE.test(roleId)) {
      out = out.replace(new RegExp(`<@&${roleId}>`, "g"), "");
    }
  }
  return out.trim();
}

export function buildThreadTitle(rawText: string): string {
  const cleaned = redactSecrets(rawText).replace(/\s+/g, " ").trim();
  if (!cleaned) return "Assistant Chat";
  const chars = Array.from(cleaned);
  return chars.length <= MAX_THREAD_TITLE_CHARS
    ? cleaned
    : chars.slice(0, MAX_THREAD_TITLE_CHARS).join("");
}

export function parseBusyOverride(
  text: string,
  defaultBusyMode: BusyMode
): { readonly whenBusy: BusyMode; readonly text: string; readonly explicitEmptyError?: string } {
  if (text === "!steer" || text.startsWith("!steer ")) {
    const body = text.slice("!steer".length).trim();
    if (!body) {
      return {
        whenBusy: "steer",
        text: "",
        explicitEmptyError: "请在 `!steer` 后输入需要纠偏的内容。"
      };
    }
    return { whenBusy: "steer", text: body };
  }
  if (text === "!queue" || text.startsWith("!queue ")) {
    const body = text.slice("!queue".length).trim();
    if (!body) {
      return {
        whenBusy: "followUp",
        text: "",
        explicitEmptyError: "请在 `!queue` 后输入需要排队的内容。"
      };
    }
    return { whenBusy: "followUp", text: body };
  }
  return { whenBusy: defaultBusyMode, text };
}

async function buildUserInputContent(
  text: string,
  message: DiscordMessageLike,
  supportsImage: boolean,
  logger: LoggerPort
): Promise<UserMessage["content"]> {
  if (!supportsImage || !message.attachments) {
    return text;
  }

  const images: ImageContent[] = [];
  for (const att of message.attachments.values()) {
    if (images.length >= MAX_IMAGE_ATTACHMENTS) break;
    const mimeType = att.contentType?.split(";")[0]?.trim().toLowerCase();
    if (!mimeType || !mimeType.startsWith("image/")) continue;
    if (typeof att.size === "number" && att.size > MAX_IMAGE_BYTES) continue;

    try {
      const resp = await fetch(att.url, { signal: AbortSignal.timeout(10_000) });
      if (!resp.ok) continue;
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.byteLength > MAX_IMAGE_BYTES) continue;
      images.push({
        type: "image",
        data: buf.toString("base64"),
        mimeType
      });
    } catch (err) {
      logger.warn("discord_attachment_fetch_failed", {
        error: redactSecrets(err instanceof Error ? err.message : String(err))
      });
    }
  }

  if (images.length === 0) {
    return text;
  }
  return [{ type: "text", text }, ...images];
}

const MAX_APPROVAL_SUMMARY_CHARS = 1200;

export function createDiscordApprovalUi(deps: {
  readonly resolveChannel: (channelId: string) => Promise<DiscordChannelLike | null>;
  readonly logger: LoggerPort;
}): ApprovalUiPort {
  return {
    async requestApproval(input) {
      const channel = await deps.resolveChannel(input.discordChannelId);
      if (!channel) {
        throw new Error(`Discord channel ${input.discordChannelId} is unavailable for approval card.`);
      }

      const rawSummary = redactSecrets(JSON.stringify(input.summary, null, 2));
      const cappedSummary =
        rawSummary.length > MAX_APPROVAL_SUMMARY_CHARS
          ? `${rawSummary.slice(0, MAX_APPROVAL_SUMMARY_CHARS)}\n…(truncated)`
          : rawSummary;

      const lines: string[] = [
        `**需要确认执行**: \`${input.toolName}\` (发起人: <@${input.requesterUserId}>)`
      ];
      for (const warning of input.warnings) {
        lines.push(`> **警告**: ${redactSecrets(warning)}`);
      }
      lines.push("```json", cappedSummary, "```");
      lines.push(`审批编号: \`${input.approvalId}\` · 有效期至 \`${input.expiresAt}\``);

      const sent = await channel.send({
        content: redactSecrets(lines.join("\n")),
        allowedMentions: SAFE_ALLOWED_MENTIONS,
        components: [buildApprovalActionRow(input.approvalId)]
      });
      return { discordMessageId: sent.id };
    },

    async markApprovalResolved(input) {
      if (!input.discordMessageId) return;
      const channel = await deps.resolveChannel(input.discordChannelId);
      if (!channel?.messages) return;
      try {
        const msg = await channel.messages.fetch(input.discordMessageId);
        if (!msg) return;
        const label =
          input.status === "approved"
            ? "已确认执行"
            : input.status === "denied"
              ? "已取消执行"
              : "审批已过期";
        const actor = input.resolvedByUserId ? ` (<@${input.resolvedByUserId}>)` : "";
        await msg.edit({
          content: redactSecrets(`${label}${actor} · \`${input.approvalId}\``),
          allowedMentions: SAFE_ALLOWED_MENTIONS,
          components: []
        });
      } catch (err) {
        deps.logger.warn("discord_approval_mark_resolved_failed", {
          approvalId: input.approvalId,
          error: redactSecrets(err instanceof Error ? err.message : String(err))
        });
      }
    }
  };
}

export async function sendRunDispatchedReceipt(
  deps: {
    readonly repo: BotStateRepo;
    readonly resolveChannel: (channelId: string) => Promise<DiscordSendTarget | null>;
    readonly logger: LoggerPort;
  },
  info: RunDispatchedInfo
): Promise<void> {
  let targetChannelId: string | null = SNOWFLAKE_RE.test(info.discordChannelId)
    ? info.discordChannelId
    : null;
  if (!targetChannelId) {
    const thread = deps.repo.getThreadByChannelId(info.discordChannelId);
    if (thread?.parent_channel_id && SNOWFLAKE_RE.test(thread.parent_channel_id)) {
      targetChannelId = thread.parent_channel_id;
    }
  }
  if (!targetChannelId) return;

  try {
    const channel = await deps.resolveChannel(targetChannelId);
    if (!channel) return;
    const text = redactSecrets(
      `已派发远端任务 \`${info.run.id}\` (\`${info.run.node_id}\` · \`${info.run.agent}\` · \`${info.run.workdir}\`)\nWeb: ${info.webUrl}`
    );
    await channel.send({
      content: text,
      allowedMentions: SAFE_ALLOWED_MENTIONS
    });
  } catch (err) {
    deps.logger.warn("discord_run_dispatched_receipt_failed", {
      runId: info.run.id,
      error: redactSecrets(err instanceof Error ? err.message : String(err))
    });
  }
}

export interface DiscordBridgeDeps {
  readonly config: BotConfig;
  readonly repo: BotStateRepo;
  readonly harness: Harness;
  readonly providerRegistry: ProviderRegistryPort;
  readonly commands: BotCommandHandler;
  readonly logger: LoggerPort;
  readonly getBotUserId: () => string;
  readonly hubClient?: HubClientPort;
  readonly approvalUi?: ApprovalUiPort;
  readonly routineSync?: RoutineSyncPort;
  readonly onApprovalButton?: (
    interaction: ButtonInteractionLike,
    decoded: Extract<BotCustomId, { action: "approve" | "deny" }>
  ) => Promise<void>;
}

export interface DiscordBridge {
  handleMessage(message: DiscordMessageLike): Promise<void>;
  handleInteraction(interaction: DiscordInteractionLike): Promise<void>;
  stop(): void;
}

export function createDiscordBridge(deps: DiscordBridgeDeps): DiscordBridge {
  let stopping = false;
  const activeSubmissions = new Set<SubmissionId>();
  const deliveredAnswers = new Set<EntryId>();

  const ensureThreadConversation = async (params: {
    readonly targetChannelId: string;
    readonly guildId: string | null;
    readonly parentChannelId: string | null;
    readonly ownerUserId: string;
    readonly messageId: string;
  }): Promise<{ readonly threadRow: ThreadRow; readonly conversation: Conversation }> => {
    const existing = deps.repo.getThreadByChannelId(params.targetChannelId);
    if (existing) {
      const existingId = Number(existing.pi_conversation_id) as ConversationId;
      const found = Number.isSafeInteger(existingId)
        ? await deps.harness.conversation(existingId, BACKGROUND_CONTEXT)
        : undefined;
      if (found) {
        return { threadRow: existing, conversation: found };
      }
    }

    const defaultSpec = deps.providerRegistry.resolveModelSpec();
    const conv = await deps.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: defaultSpec,
          thinkingLevel: deps.config.defaultThinkingLevel
        }
      },
      BACKGROUND_CONTEXT
    );

    const threadRow = deps.repo.upsertChatThread({
      discordChannelId: params.targetChannelId,
      guildId: params.guildId,
      parentChannelId: params.parentChannelId,
      piConversationId: String(conv.id),
      ownerUserId: params.ownerUserId,
      modelProvider: defaultSpec.provider,
      modelId: defaultSpec.modelId,
      thinkingLevel: deps.config.defaultThinkingLevel,
      lastDiscordMessageId: params.messageId
    });

    return { threadRow, conversation: conv };
  };

  return {
    stop() {
      stopping = true;
    },

    async handleMessage(message: DiscordMessageLike): Promise<void> {
      if (stopping) return;
      const botUserId = deps.getBotUserId();
      const access = evaluateInboundAccess(
        {
          kind: "message",
          authorId: message.author.id,
          authorBot: message.author.bot,
          webhookId: message.webhookId,
          system: message.system,
          guildId: message.guildId,
          channelId: message.channelId,
          parentId: message.channel.parentId ?? null,
          isThread: message.channel.isThread()
        },
        deps.config,
        botUserId
      );

      if (!access.allowed) {
        return;
      }

      const mentioned = isBotMentioned(message, botUserId);
      const isThread = message.channel.isThread();
      const existingThread = deps.repo.getThreadByChannelId(message.channelId);
      const autoThreadInChannel =
        !isThread &&
        !message.mentions?.everyone &&
        (deps.config.autoThreadChannelIds?.includes(message.channelId) ?? false);

      // Route gating before any DB writes or LLM calls
      if (!access.isDm) {
        if (!isThread && !mentioned && !autoThreadInChannel) {
          return;
        }
        if (isThread && !existingThread && !mentioned) {
          return;
        }
      }

      const managedBotRoleIds = findManagedBotRoleIds(message, botUserId);
      const strippedText = stripBotMention(message.content, botUserId, managedBotRoleIds);

      // Deterministic `!` commands in already-bound threads / DMs
      if (existingThread || access.isDm) {
        const bangCmd = parseBangCommand(strippedText);
        if (bangCmd) {
          await deps.commands.handleBangCommand(bangCmd, message.channelId, message.channel);
          return;
        }
      }

      const { whenBusy, text: promptText, explicitEmptyError } = parseBusyOverride(
        strippedText,
        deps.config.defaultBusyMode
      );

      if (explicitEmptyError) {
        await message.channel.send({
          content: explicitEmptyError,
          allowedMentions: SAFE_ALLOWED_MENTIONS
        });
        return;
      }

      const hasAttachments =
        message.attachments !== undefined &&
        !message.attachments.values().next().done;

      if (!promptText && !hasAttachments) {
        await message.channel.send({
          content: "请告诉我需要处理的内容。",
          allowedMentions: SAFE_ALLOWED_MENTIONS
        });
        return;
      }

      // Resolve or create target Discord channel (Thread) + durable conversation
      let targetChannel: DiscordChannelLike = message.channel;
      let parentChannelId: string | null = message.channel.parentId ?? null;

      if (!access.isDm && !isThread) {
        if (!message.startThread) {
          deps.logger.warn("discord_channel_no_start_thread", {
            channelId: message.channelId
          });
          return;
        }
        targetChannel = await message.startThread({
          name: buildThreadTitle(promptText || "Assistant Chat"),
          autoArchiveDuration: deps.config.threadAutoArchiveMinutes
        });
        parentChannelId = message.channelId;
      }

      const { threadRow, conversation } = await ensureThreadConversation({
        targetChannelId: targetChannel.id,
        guildId: message.guildId,
        parentChannelId,
        ownerUserId: message.author.id,
        messageId: message.id
      });

      let effectiveThreadRow = threadRow;
      if (effectiveThreadRow.kind !== "chat") {
        const upgraded = deps.repo.upgradeThreadToChat(targetChannel.id);
        await conversation.configure(
          { tools: null, instructions: null, maxTurns: null },
          BACKGROUND_CONTEXT
        );
        if (upgraded) {
          effectiveThreadRow = upgraded;
        }
        deps.logger.info("proactive_thread_upgraded_to_chat", {
          discordChannelId: targetChannel.id,
          previousKind: threadRow.kind,
          piConversationId: String(conversation.id)
        });
      }

      const activeModelSpec = deps.providerRegistry.resolveModelSpec(
        effectiveThreadRow.model_provider && effectiveThreadRow.model_id
          ? { provider: effectiveThreadRow.model_provider, modelId: effectiveThreadRow.model_id }
          : undefined
      );
      const modelMeta = deps.providerRegistry.models.getModel(
        activeModelSpec.provider,
        activeModelSpec.modelId
      );
      const supportsImage = modelMeta?.input.includes("image") ?? false;

      const pendingContext = deps.repo.consumeThreadPendingContext(targetChannel.id);
      const basePromptText = promptText || "请分析附带的图片。";
      const finalPromptText = pendingContext
        ? `<proactive_context>\n${sanitizePromptTagContent(pendingContext, ["proactive_context", "assistant_boundary"])}\n</proactive_context>\n\n${basePromptText}`
        : basePromptText;

      const userContent = await buildUserInputContent(
        finalPromptText,
        message,
        supportsImage,
        deps.logger
      );

      const submission = await conversation.submit(
        {
          type: "input",
          content: userContent,
          whenBusy,
          requestId: `discord-msg:${message.id}`
        },
        BACKGROUND_CONTEXT
      );

      const initialStatus = await submission.status(BACKGROUND_CONTEXT);
      if (
        initialStatus.status === "done" ||
        initialStatus.status === "unanswered" ||
        activeSubmissions.has(submission.id)
      ) {
        return;
      }

      activeSubmissions.add(submission.id);
      deps.repo.touchThreadMessage(targetChannel.id, message.id);

      try {
        if (initialStatus.status === "queued") {
          await targetChannel.send({
            content:
              whenBusy === "steer"
                ? "已加入当前回合纠偏。"
                : "已排队，将在当前回合完成后处理。",
            allowedMentions: SAFE_ALLOWED_MENTIONS
          });

          const settled = await submission.wait(BACKGROUND_CONTEXT);
          if (
            settled.status === "done" &&
            settled.answer !== undefined &&
            !deliveredAnswers.has(settled.answer)
          ) {
            deliveredAnswers.add(settled.answer);
            const answerText = await readAssistantAnswerText(
              conversation,
              settled.answer,
              BACKGROUND_CONTEXT
            );
            await deliverFinalResponse({
              rawText: answerText,
              target: targetChannel,
              sourceMessageId: message.id
            });
          } else if (settled.status === "unanswered" && settled.reason !== "aborted") {
            await targetChannel.send({
              content: redactSecrets(
                `回合未能完成（原因: \`${settled.reason}\`）。`
              ),
              allowedMentions: SAFE_ALLOWED_MENTIONS
            });
          }
          return;
        }

        const placeholder: DiscordEditableMessage = await targetChannel.send({
          content: "思考中…",
          allowedMentions: SAFE_ALLOWED_MENTIONS
        });

        const observer = await startStreamingTurnObserver({
          harness: deps.harness,
          conversation,
          target: targetChannel,
          placeholder,
          logger: deps.logger
        });

        try {
          const settled = await submission.wait(BACKGROUND_CONTEXT);
          await observer.stop();

          if (settled.status === "done" && settled.answer !== undefined) {
            deliveredAnswers.add(settled.answer);
            const answerText = await readAssistantAnswerText(
              conversation,
              settled.answer,
              BACKGROUND_CONTEXT
            );
            await deliverFinalResponse({
              rawText: answerText,
              target: targetChannel,
              placeholder,
              sourceMessageId: message.id,
              editWithRetry: observer.editWithRetry
            });
          } else {
            const detail =
              typeof settled.detail === "string" && settled.detail
                ? `: ${settled.detail}`
                : "";
            const msg =
              settled.reason === "aborted"
                ? "当前回合已中止。"
                : `回合未能完成（原因: \`${settled.reason}\`${detail}）。`;
            await observer.editWithRetry(placeholder, {
              content: redactSecrets(msg),
              allowedMentions: SAFE_ALLOWED_MENTIONS
            });
          }
        } finally {
          await observer.stop();
        }
      } finally {
        activeSubmissions.delete(submission.id);
      }
    },

    async handleInteraction(interaction: DiscordInteractionLike): Promise<void> {
      if (stopping) return;
      const botUserId = deps.getBotUserId();
      const access = evaluateInboundAccess(
        {
          kind: "interaction",
          authorId: interaction.user.id,
          authorBot: Boolean(interaction.user.bot),
          webhookId: null,
          system: false,
          guildId: interaction.guildId,
          channelId: interaction.channelId ?? "",
          parentId: interaction.channel?.parentId ?? null,
          isThread: Boolean(interaction.channel?.isThread?.())
        },
        deps.config,
        botUserId
      );

      if (!access.allowed) {
        if (access.ephemeralReply && interaction.isRepliable()) {
          await interaction.reply({
            content: access.ephemeralReply,
            allowedMentions: SAFE_ALLOWED_MENTIONS,
            flags: MessageFlags.Ephemeral
          });
        }
        return;
      }

      if (interaction.isChatInputCommand()) {
        await deps.commands.handleSlashCommand(
          interaction as unknown as SlashInteractionLike
        );
        return;
      }

      if (interaction.isButton()) {
        const btn = interaction as unknown as ButtonInteractionLike;
        const decoded = decodeCustomId(btn.customId);
        if (!decoded) {
          return;
        }
        if (decoded.action === "cancelrun") {
          await deps.commands.handleCancelRunButton(btn, decoded.runId);
          return;
        }
        if (decoded.action === "approve_rtn_fp" || decoded.action === "deny_rtn_fp") {
          if (deps.routineSync) {
            await deps.routineSync.resolvePinnedApprovalButton(btn, decoded);
          } else {
            await btn.reply({
              content: "当前运行切片未启用 my-note 定时任务同步处理器。",
              allowedMentions: SAFE_ALLOWED_MENTIONS,
              flags: MessageFlags.Ephemeral
            });
          }
          return;
        }
        if (deps.onApprovalButton) {
          await deps.onApprovalButton(btn, decoded);
          return;
        }
        if (deps.approvalUi) {
          await handleApprovalButtonInteraction(
            {
              config: deps.config,
              repo: deps.repo,
              harness: deps.harness,
              ui: deps.approvalUi,
              logger: deps.logger
            },
            btn,
            decoded
          );
          return;
        }
        await btn.reply({
          content: "当前运行切片未启用审批按钮处理器。",
          allowedMentions: SAFE_ALLOWED_MENTIONS,
          flags: MessageFlags.Ephemeral
        });
      }
    }
  };
}
