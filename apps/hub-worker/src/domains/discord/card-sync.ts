import { isDiscordAppValid } from "../../auth";
import { buildPromptPreview, redactSecrets } from "../../redact";
import { resolveWorkspaceProjectKey, type RunRow } from "../../shared/db-helpers";
import { extractProjectBasename, normalizeHubPublicUrl } from "../../shared/ids";
import { parseWorkspaces } from "../../shared/json";
import {
  buildDiscordEmbed,
  type DiscordEmbed,
  type ExternalNotifyEvent
} from "../../shared/notify-formatting";
import type {
  ApiScope,
  DeliverySourceKind,
  DiscordCardSyncQueueMessage,
  DiscordTransport,
  Env,
  NotifyQueueMessage
} from "../../types";
import { decryptJsonSecret, getEnvKeyRing } from "../../webhook-crypto";
import { discordRequest, linkButton, toActionRows } from "./protocol";
import { decryptBotToken } from "./repo";

// RFC-0002 Slice D (Wave 2 M1): cross-entry async Discord card refresh using
// `notification_deliveries.external_message_id` (zero new D1 migrations, zero REST/WS exposure).

const MAX_SYNC_ATTEMPTS = 5;
const MAX_RETRY_DELAY_SEC = 43200;

interface CardSyncTargetRow {
  delivery_id: string;
  notify_channel_id: string;
  external_message_id: string;
  channel_kind: string | null;
  discord_transport: DiscordTransport | null;
  channel_enabled: number | null;
  config_ciphertext: string | null;
  discord_app_id: string | null;
  app_enabled: number | null;
  bot_token_ciphertext: string | null;
  key_scope: ApiScope | null;
  key_revoked_at: string | null;
}

interface SettledCardPayload {
  embed: DiscordEmbed;
  viewUrl: string;
}

async function buildSettledCardPayload(
  env: Env,
  sourceKind: DeliverySourceKind,
  sourceId: string
): Promise<SettledCardPayload | null> {
  const baseUrl = normalizeHubPublicUrl(env.HUB_PUBLIC_URL);

  if (sourceKind === "run") {
    const run = await env.DB
      .prepare(
        `SELECT r.*, t.project_key AS thread_project_key
         FROM runs r
         LEFT JOIN threads t ON t.id = r.thread_id
         WHERE r.id = ?1
         LIMIT 1`
      )
      .bind(sourceId)
      .first<RunRow & { thread_project_key?: string | null }>();
    if (!run) return null;

    const labelMap: Record<string, string> = {
      done: "任务已完成",
      failed: "任务执行失败",
      cancelled: "任务已取消",
      needs_approval: "需要人工审批",
      running: "任务执行中",
      claimed: "任务已认领",
      queued: "任务排队中",
      waiting: "任务等待中"
    };
    const statusLabel = labelMap[run.status] ?? run.status;
    const outputText = (run.output_md ?? "").trim();
    const summaryText = (run.summary ?? "").trim();
    const errText = (run.error_message ?? "").trim();
    const fallback = buildPromptPreview(run.prompt ?? "", 200).promptPreview || run.workdir;
    const bodyText =
      run.status === "failed" || run.status === "cancelled"
        ? errText && outputText && !outputText.includes(errText)
          ? `${errText}\n\n${outputText}`
          : outputText || errText || summaryText || fallback
        : outputText || summaryText || errText || fallback;

    const projectLabel =
      (run.thread_project_key ?? "").trim() || extractProjectBasename(run.workdir) || run.workdir;
    const targetPath = `/?run=${encodeURIComponent(run.id)}`;
    const color =
      run.status === "done"
        ? 0x10b981
        : run.status === "failed"
          ? 0xef4444
          : run.status === "cancelled"
            ? 0x6b7280
            : run.status === "needs_approval"
              ? 0xf59e0b
              : 0x3b82f6;

    const event: ExternalNotifyEvent = {
      sourceKind: "run",
      sourceId: run.id,
      triggerEvent: run.status,
      nodeId: run.node_id,
      projectLabel,
      agentLabel: run.agent,
      title: `[${run.node_id} · ${run.agent}] ${statusLabel}`,
      body: redactSecrets(summaryText || errText || fallback),
      discordBody: redactSecrets(bodyText),
      targetPath,
      urgent: false,
      color,
      ts: run.finished_at ?? run.updated_at,
      card: { kind: "run", runId: run.id, trigger: run.status, remoteControlUrl: run.remote_control_url ?? "" }
    };

    return {
      embed: buildDiscordEmbed(event, env.HUB_PUBLIC_URL),
      viewUrl: `${baseUrl}${targetPath}`
    };
  }

  if (sourceKind === "native_event") {
    const ev = await env.DB
      .prepare(
        `SELECT e.id, e.node_id, e.agent, e.event_kind, e.native_session_id, e.workdir,
                e.title, e.summary, e.ack_at, e.created_at, e.updated_at, n.workspaces_json
         FROM native_events e
         LEFT JOIN nodes n ON n.id = e.node_id
         WHERE e.id = ?1
         LIMIT 1`
      )
      .bind(sourceId)
      .first<{
        id: string;
        node_id: string;
        agent: string;
        event_kind: string;
        native_session_id: string;
        workdir: string;
        title: string;
        summary: string;
        ack_at: string | null;
        created_at: string;
        updated_at: string;
        workspaces_json: string | null;
      }>();
    if (!ev) return null;

    const cleanTitle = redactSecrets(ev.title).trim();
    const cleanSummary = redactSecrets(ev.summary).trim();
    const stateLabel = ev.ack_at ? "已处理" : "已归档";
    const title = `[${ev.node_id} · ${ev.agent}] ${cleanTitle || "原生互动"}（${stateLabel}）`;
    const bodyText = ev.workdir
      ? `${ev.workdir}: ${cleanSummary || cleanTitle || stateLabel}`
      : cleanSummary || title;
    const sessionKey = ev.native_session_id
      ? `${ev.node_id}:${ev.agent}:${ev.native_session_id}`
      : `${ev.node_id}:${ev.agent}:${ev.workdir}`;
    const targetPath = `/?pane=native&session=${encodeURIComponent(sessionKey)}&event=${encodeURIComponent(ev.id)}`;
    const projectLabel =
      resolveWorkspaceProjectKey(parseWorkspaces(ev.workspaces_json ?? "[]"), ev.workdir) ||
      extractProjectBasename(ev.workdir) ||
      ev.workdir;

    const event: ExternalNotifyEvent = {
      sourceKind: "native_event",
      sourceId: ev.id,
      triggerEvent: ev.ack_at ? "acked" : ev.event_kind,
      nodeId: ev.node_id,
      projectLabel,
      agentLabel: ev.agent,
      title,
      body: bodyText,
      targetPath,
      urgent: false,
      color: ev.ack_at ? 0x10b981 : 0x6b7280,
      ts: ev.ack_at ?? ev.updated_at,
      card: { kind: "native_event", eventId: ev.id, eventKind: ev.event_kind }
    };

    return {
      embed: buildDiscordEmbed(event, env.HUB_PUBLIC_URL),
      viewUrl: `${baseUrl}${targetPath}`
    };
  }

  // sourceKind === "board_message"
  const msg = await env.DB
    .prepare(
      `SELECT m.id, m.topic_id, m.channel, m.actor_profile, m.source_node, m.text_md,
              m.question_state, m.answered_at, m.created_at,
              t.title AS topic_title,
              ans.text_md AS answer_text_md
       FROM board_messages m
       JOIN board_topics t ON t.id = m.topic_id
       LEFT JOIN board_messages ans ON ans.id = m.answered_message_id
       WHERE m.id = ?1
       LIMIT 1`
    )
    .bind(sourceId)
    .first<{
      id: string;
      topic_id: string;
      channel: string;
      actor_profile: string;
      source_node: string;
      text_md: string;
      question_state: string;
      answered_at: string | null;
      created_at: string;
      topic_title: string;
      answer_text_md: string | null;
    }>();
  if (!msg) return null;

  const actorBase = msg.actor_profile || msg.source_node || "agent";
  const actorDisplay =
    msg.source_node && !actorBase.includes("@") ? `${actorBase}@${msg.source_node}` : actorBase;
  const stateLabel =
    msg.question_state === "answered"
      ? "已回答"
      : msg.question_state === "expired"
        ? "已过期"
        : msg.question_state === "cancelled"
          ? "已取消"
          : "已处理";
  const questionBody = redactSecrets(msg.text_md).trim() || redactSecrets(msg.topic_title);
  const answerExcerpt = msg.answer_text_md ? redactSecrets(msg.answer_text_md).trim() : "";
  const discordBody = answerExcerpt ? `${questionBody}\n\n**已回复**：${answerExcerpt}` : questionBody;
  const targetPath = `/?workspace=inbox&source=board&id=${encodeURIComponent(msg.id)}`;

  const event: ExternalNotifyEvent = {
    sourceKind: "board_message",
    sourceId: msg.id,
    triggerEvent: msg.question_state || "settled",
    nodeId: msg.source_node || "board",
    projectLabel: msg.channel,
    agentLabel: msg.actor_profile || "agent",
    title: `[${msg.channel}] ${actorDisplay} · ${stateLabel}`,
    body: questionBody,
    discordBody,
    targetPath,
    urgent: false,
    color: msg.question_state === "answered" ? 0x10b981 : 0x6b7280,
    ts: msg.answered_at ?? msg.created_at,
    card: { kind: "board_question", messageId: msg.id, options: [] }
  };

  return {
    embed: buildDiscordEmbed(event, env.HUB_PUBLIC_URL),
    viewUrl: `${baseUrl}${targetPath}`
  };
}

export async function processDiscordCardSyncMessage(
  message: Message<NotifyQueueMessage>,
  body: DiscordCardSyncQueueMessage,
  env: Env
): Promise<void> {
  const rowsRes = await env.DB
    .prepare(
      `SELECT d.id AS delivery_id,
              d.channel_id AS notify_channel_id,
              d.external_message_id,
              c.kind AS channel_kind,
              c.discord_transport,
              c.enabled AS channel_enabled,
              c.config_ciphertext,
              c.discord_app_id,
              da.enabled AS app_enabled,
              da.bot_token_ciphertext,
              k.scope AS key_scope,
              k.revoked_at AS key_revoked_at
       FROM notification_deliveries d
       LEFT JOIN notification_channels c ON c.id = d.channel_id
       LEFT JOIN discord_apps da ON da.application_id = c.discord_app_id
       LEFT JOIN api_keys k ON k.id = da.key_id
       WHERE d.source_kind = ?1
         AND d.source_id = ?2
         AND d.channel_kind = 'discord'
         AND d.status = 'sent'
         AND d.external_message_id != ''
       ORDER BY d.created_at ASC, d.id ASC`
    )
    .bind(body.source_kind, body.source_id)
    .all<CardSyncTargetRow>();

  const rows = rowsRes.results ?? [];
  if (rows.length === 0) {
    message.ack();
    return;
  }

  const eligible = rows.filter(
    (row) =>
      row.channel_kind === "discord" &&
      row.discord_transport === "bot" &&
      row.channel_enabled === 1 &&
      row.discord_app_id !== null &&
      Boolean(row.config_ciphertext?.trim()) &&
      Boolean(row.bot_token_ciphertext?.trim()) &&
      isDiscordAppValid({
        enabled: row.app_enabled,
        key_revoked_at: row.key_revoked_at,
        scope: row.key_scope
      })
  );

  if (eligible.length === 0) {
    message.ack();
    return;
  }

  const settled = await buildSettledCardPayload(env, body.source_kind, body.source_id);
  if (!settled) {
    message.ack();
    return;
  }

  const keyRing = getEnvKeyRing(env);
  const patchBody = {
    embeds: [settled.embed],
    components: toActionRows([linkButton("在 Web 查看", settled.viewUrl)]),
    allowed_mentions: { parse: [] as string[] }
  };

  let shouldRetry = false;
  let retryDelaySec = Math.min(30, 2 ** message.attempts);

  for (const row of eligible) {
    let botToken: string;
    let discordChannelId: string;
    try {
      botToken = await decryptBotToken(env, row.bot_token_ciphertext!);
      const secretObj = await decryptJsonSecret<{ channel_id?: unknown }>(keyRing, row.config_ciphertext!);
      if (typeof secretObj?.channel_id !== "string" || !secretObj.channel_id) {
        throw new Error("Decrypted Discord Bot channel_id is malformed.");
      }
      discordChannelId = secretObj.channel_id;
    } catch (err) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "discord_card_sync_decrypt_failed",
          delivery_id: row.delivery_id,
          source_kind: body.source_kind,
          source_id: body.source_id,
          error: err instanceof Error ? err.message : String(err)
        })
      );
      continue;
    }

    const res = await discordRequest(
      env,
      "PATCH",
      `/channels/${discordChannelId}/messages/${row.external_message_id}`,
      {
        botToken,
        body: patchBody
      }
    );

    if (res.status !== null && res.status >= 200 && res.status < 300) {
      continue;
    }

    if (res.status === 403 || res.status === 404) {
      // Original message deleted or bot removed from channel — converged without retry.
      continue;
    }

    if (res.status === 429) {
      shouldRetry = true;
      const json = (res.json && typeof res.json === "object" ? res.json : {}) as {
        retry_after?: unknown;
      };
      if (typeof json.retry_after === "number" && Number.isFinite(json.retry_after) && json.retry_after > 0) {
        retryDelaySec = Math.max(retryDelaySec, Math.min(MAX_RETRY_DELAY_SEC, Math.ceil(json.retry_after)));
      }
      continue;
    }

    if (res.status === null || res.status >= 500) {
      shouldRetry = true;
      continue;
    }

    // Other deterministic 4xx (e.g. 400 / 401): log diagnostic and converge without retry.
    console.error(
      JSON.stringify({
        level: "error",
        event: "discord_card_sync_rejected",
        delivery_id: row.delivery_id,
        source_kind: body.source_kind,
        source_id: body.source_id,
        http_status: res.status,
        detail: redactSecrets(res.text).slice(0, 300)
      })
    );
  }

  if (shouldRetry && message.attempts < MAX_SYNC_ATTEMPTS) {
    message.retry({ delaySeconds: Math.min(MAX_RETRY_DELAY_SEC, Math.max(1, retryDelaySec)) });
    return;
  }

  if (shouldRetry) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "discord_card_sync_attempts_exhausted",
        source_kind: body.source_kind,
        source_id: body.source_id,
        attempts: message.attempts
      })
    );
  }
  message.ack();
}
