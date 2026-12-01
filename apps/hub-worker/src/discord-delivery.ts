import { isDiscordAppValid } from "./auth";
import { buildCardButtons, discordRequest, toActionRows } from "./discord";
import { decryptBotToken, loadDiscordApp } from "./discord-apps";
import {
  buildDiscordEmbed,
  type ExternalChannelSendResult,
  type ExternalNotifyEvent,
  type ExternalNotifyTarget,
  normalizeHubPublicUrl,
  sendBarkNotification,
  sendDiscordNotification
} from "./notify-channels";
import { redactSecrets } from "./redact";
import type { ApiScope, DiscordBotNotifyChannelRecord, Env } from "./types";

// External channel delivery (03 §4.4–4.5): single exhaustive dispatch for Bark, Discord Webhook and
// Discord Bot interactive cards.

export interface DiscordBotSender {
  botToken: string;
  keyScope: ApiScope;
}

export interface ExternalDeliverySendResult extends ExternalChannelSendResult {
  externalMessageId?: string;
  retryAfterSec?: number | null;
}

export interface DiscordBotSendResult extends ExternalChannelSendResult {
  externalMessageId: string;
  retryAfterSec: number | null;
}

/**
 * Re-checks the channel's Bot at send time. Null means the channel is unbound or revoked and the caller
 * must fail closed; it never falls back to another Bot or a Webhook.
 */
export async function resolveDiscordBotSender(
  env: Env,
  channel: DiscordBotNotifyChannelRecord
): Promise<DiscordBotSender | null> {
  if (!channel.discord_app_id) return null;
  const app = await loadDiscordApp(env.DB, channel.discord_app_id);
  if (!app || !isDiscordAppValid(app)) return null;
  return { botToken: await decryptBotToken(env, app.bot_token_ciphertext), keyScope: app.scope };
}

export async function sendDiscordBotCard(
  env: Env,
  sender: DiscordBotSender,
  channelId: string,
  event: ExternalNotifyEvent
): Promise<DiscordBotSendResult> {
  const base = normalizeHubPublicUrl(env.HUB_PUBLIC_URL);
  const viewUrl = `${base}${event.targetPath}`;
  const fallbackUrl = event.card.kind === "native_event" ? `${base}/?pane=native` : base;
  const res = await discordRequest(env, "POST", `/channels/${channelId}/messages`, {
    botToken: sender.botToken,
    body: {
      embeds: [buildDiscordEmbed(event, env.HUB_PUBLIC_URL)],
      components: toActionRows(buildCardButtons(event.card, sender.keyScope, viewUrl, fallbackUrl)),
      allowed_mentions: { parse: [] }
    }
  });
  const json = (res.json && typeof res.json === "object" ? res.json : {}) as { id?: unknown; retry_after?: unknown };
  if (res.status !== null && res.status >= 200 && res.status < 300) {
    return {
      ok: true,
      outcome: "sent",
      httpStatus: res.status,
      errorCode: "",
      errorMessage: "",
      externalMessageId: typeof json.id === "string" ? json.id : "",
      retryAfterSec: null
    };
  }
  const retryable = res.status === null || res.status === 429 || res.status >= 500;
  return {
    ok: false,
    outcome: retryable ? "retry" : "rejected",
    httpStatus: res.status,
    errorCode: "DISCORD_DELIVERY_FAILED",
    errorMessage: redactSecrets(res.text.trim() || `Discord returned HTTP ${res.status}.`).slice(0, 300),
    externalMessageId: "",
    retryAfterSec:
      res.status === 429 && typeof json.retry_after === "number" && Number.isFinite(json.retry_after)
        ? Math.max(0, json.retry_after)
        : null
  };
}

export async function sendExternalNotification(
  env: Env,
  target: ExternalNotifyTarget,
  event: ExternalNotifyEvent
): Promise<ExternalDeliverySendResult> {
  switch (target.transport) {
    case "bark":
      return sendBarkNotification(target.secret, event, env.HUB_PUBLIC_URL);
    case "discord_webhook":
      return sendDiscordNotification(target.secret, event, env.HUB_PUBLIC_URL);
    case "discord_bot": {
      const sender = await resolveDiscordBotSender(env, target.record);
      if (!sender) {
        return {
          ok: false,
          outcome: "rejected",
          httpStatus: null,
          errorCode: "CHANNEL_UNBOUND_OR_REVOKED",
          errorMessage: "Discord Bot referenced by the channel is missing, disabled or revoked."
        };
      }
      return sendDiscordBotCard(env, sender, target.secret.channel_id, event);
    }
    default: {
      const _exhaustive: never = target;
      throw new Error(`Unsupported external notification target: ${String(_exhaustive)}`);
    }
  }
}
