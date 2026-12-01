import { isDiscordAppValid, principalFromKeyRow, requireScope } from "./auth";
import { getRunById, parseStringArray } from "./db";
import {
  actionButton,
  DISCORD_MAX_BODY_BYTES,
  type DiscordButton,
  type DiscordCustomId,
  type DiscordEmbed,
  type DiscordMessage,
  discordRequest,
  discordText,
  encodeCustomId,
  EPHEMERAL,
  isFreshDiscordTimestamp,
  linkButton,
  linkButtonsOnly,
  parseCustomId,
  SNOWFLAKE_RE,
  toActionRows,
  verifyDiscordSignature
} from "./discord";
import { type DiscordAppAuthRow, loadDiscordApp, touchDiscordAppLastUsed } from "./discord-apps";
import {
  autocompleteChoices,
  type DiscordSubcommand,
  type InteractionOption,
  renderInbox,
  renderNodes,
  renderStatus,
  runUrl,
  stringOption
} from "./discord-views";
import {
  performAckNativeEvent,
  performAnswerBoardQuestion,
  performCancelRun,
  performCreateRun,
  performResolveRun,
  performRetryRun
} from "./hub-actions";
import { extractProjectBasename } from "./notify-channels";
import { buildPromptPreview } from "./redact";
import { type AuthPrincipal, type Env, HubError } from "./types";
import { nowIso } from "./ulid";
import { parseCreateRunRequest, utf8ByteLength } from "./validation";

// Inbound Discord interactions (03 §2.8.2–2.8.3). The pipeline order is the security boundary: path check,
// one PK read, timestamp window, Ed25519 signature, payload app id, then whitelist + key validity. Nothing
// is written to D1 before all of those pass.

const TEXT_UNAUTHORIZED = "当前 Discord 账号未授权";
const TEXT_STALE_CARD = "卡片已失效";
const TEXT_COMMAND_STALE = "命令未同步或已失效，请在 Web 重新同步命令";
const TEXT_FORBIDDEN = "当前 Bot 绑定的 Key 无权执行此动作";
const TEXT_HANDLED_ELSEWHERE = "已由其他入口处理";
const TEXT_CANCEL_CONFIRM =
  "确认取消任务？系统将立即向目标节点发送进程组终止信号（SIGTERM），已产生的本地文件改动不会自动回滚。";
const DRAFT_TTL_MS = 15 * 60 * 1000;
const NO_MENTIONS = { parse: [] as string[] };

interface Interaction {
  id: string;
  application_id: string;
  type: number;
  token: string;
  member?: { user?: { id?: unknown } };
  data?: InteractionData;
  message?: { embeds?: unknown; components?: unknown };
}


interface InteractionData {
  name?: unknown;
  options?: InteractionOption[];
  custom_id?: unknown;
  components?: Array<{ components?: Array<{ custom_id?: unknown; value?: unknown }> }>;
}

interface Call {
  env: Env;
  exec: ExecutionContext;
  app: DiscordAppAuthRow;
  principal: AuthPrincipal;
  userId: string;
  interaction: Interaction;
}

/** `update` edits the message the component lives on; `message` edits the deferred ephemeral reply. */
type DeferredKind = "message" | "update";

class StaleCardError extends Error {
  readonly links: DiscordButton[];
  constructor(links: DiscordButton[] = []) {
    super(TEXT_HANDLED_ELSEWHERE);
    this.links = links;
  }
}

class ReplyError extends Error {}

function interactionResponse(body: unknown): Response {
  return Response.json(body);
}

function ephemeralReply(content: string): Response {
  return interactionResponse({ type: 4, data: { content, flags: EPHEMERAL, allowed_mentions: NO_MENTIONS } });
}

function modalResponse(customId: DiscordCustomId, title: string, fieldId: string, label: string): Response {
  return interactionResponse({
    type: 9,
    data: {
      custom_id: encodeCustomId(customId),
      title,
      components: [
        {
          type: 1,
          components: [{ type: 4, custom_id: fieldId, label, style: 2, max_length: 4000, required: true }]
        }
      ]
    }
  });
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

export async function handleDiscordInteraction(
  request: Request,
  env: Env,
  exec: ExecutionContext,
  applicationId: string
): Promise<Response> {
  if (request.method !== "POST") {
    throw new HubError(405, "BAD_REQUEST", "Discord interactions endpoint only accepts POST.");
  }
  if (!SNOWFLAKE_RE.test(applicationId)) {
    throw new HubError(404, "NOT_FOUND", "Discord app not found.");
  }
  const rawBody = await request.text();
  if (utf8ByteLength(rawBody) > DISCORD_MAX_BODY_BYTES) {
    throw new HubError(400, "BAD_REQUEST", "Discord interaction body exceeds 64 KiB.");
  }
  const app = await loadDiscordApp(env.DB, applicationId);
  if (!app || app.enabled !== 1) {
    throw new HubError(404, "NOT_FOUND", "Discord app not found.");
  }
  const timestamp = request.headers.get("X-Signature-Timestamp");
  if (
    !isFreshDiscordTimestamp(timestamp, Math.floor(Date.now() / 1000)) ||
    !(await verifyDiscordSignature(app.public_key, request.headers.get("X-Signature-Ed25519"), timestamp!, rawBody))
  ) {
    throw signatureInvalid();
  }
  let interaction: Interaction;
  try {
    interaction = JSON.parse(rawBody) as Interaction;
  } catch {
    throw new HubError(400, "BAD_REQUEST", "Discord interaction body must be valid JSON.");
  }
  if (!interaction || typeof interaction !== "object") {
    throw new HubError(400, "BAD_REQUEST", "Discord interaction body must be a JSON object.");
  }
  if (interaction.application_id !== applicationId) {
    throw signatureInvalid();
  }
  if (interaction.type === 1) {
    return interactionResponse({ type: 1 });
  }
  if (![2, 3, 4, 5].includes(interaction.type) || typeof interaction.id !== "string" || typeof interaction.token !== "string") {
    throw new HubError(400, "BAD_REQUEST", "Unsupported Discord interaction type.");
  }

  const userId = interaction.member?.user?.id;
  if (
    typeof userId !== "string" ||
    !parseStringArray(app.allowed_user_ids_json).includes(userId) ||
    !isDiscordAppValid(app)
  ) {
    return interaction.type === 4
      ? interactionResponse({ type: 8, data: { choices: [] } })
      : ephemeralReply(TEXT_UNAUTHORIZED);
  }

  const call: Call = {
    env,
    exec,
    app,
    principal: principalFromKeyRow("discord_app", app),
    userId,
    interaction
  };
  if (interaction.type === 4) {
    return interactionResponse({ type: 8, data: { choices: await autocompleteChoices(call, subcommand(call)) } });
  }
  exec.waitUntil(
    touchDiscordAppLastUsed(env.DB, applicationId).catch((err) => {
      console.error("[discord] last_used_at update failed:", err);
    })
  );
  switch (interaction.type) {
    case 2:
      return dispatchCommand(call);
    case 3:
      return dispatchComponent(call);
    default:
      return dispatchModalSubmit(call);
  }
}

function signatureInvalid(): HubError {
  return new HubError(401, "DISCORD_SIGNATURE_INVALID", "invalid request signature");
}

// ---------------------------------------------------------------------------
// Deferred follow-up
// ---------------------------------------------------------------------------

async function editOriginal(call: Call, message: DiscordMessage): Promise<void> {
  const res = await discordRequest(
    call.env,
    "PATCH",
    `/webhooks/${call.app.application_id}/${call.interaction.token}/messages/@original`,
    { body: { ...message, allowed_mentions: NO_MENTIONS } }
  );
  if (res.status === null || res.status >= 300) {
    console.error(`[discord] edit @original failed: ${res.status}`);
  }
}

async function postFollowup(call: Call, content: string): Promise<void> {
  const res = await discordRequest(call.env, "POST", `/webhooks/${call.app.application_id}/${call.interaction.token}`, {
    body: { content, flags: EPHEMERAL, allowed_mentions: NO_MENTIONS }
  });
  if (res.status === null || res.status >= 300) {
    console.error(`[discord] follow-up failed: ${res.status}`);
  }
}

function originalEmbeds(call: Call): DiscordEmbed[] {
  const embeds = call.interaction.message?.embeds;
  return Array.isArray(embeds) ? (embeds as DiscordEmbed[]) : [];
}

/** The card after an action: original embeds, a status line, and only Link Buttons left. */
function settledCard(call: Call, kind: DeferredKind, content: string, links: DiscordButton[] = []): DiscordMessage {
  if (kind === "message") {
    return { content, embeds: [], components: toActionRows(links) };
  }
  return {
    content,
    embeds: originalEmbeds(call),
    components: toActionRows([...linkButtonsOnly(call.interaction.message?.components), ...links])
  };
}

function isStaleError(err: unknown): boolean {
  return (
    err instanceof HubError &&
    ((err.status === 409 && err.code === "INVALID_STATE_TRANSITION") || (err.status === 404 && err.code === "NOT_FOUND"))
  );
}

function deferred(
  call: Call,
  kind: DeferredKind,
  work: () => Promise<DiscordMessage>,
  options: { staleOnConflict: boolean }
): Response {
  call.exec.waitUntil(
    (async () => {
      try {
        await editOriginal(call, await work());
      } catch (err) {
        if (err instanceof StaleCardError || (options.staleOnConflict && isStaleError(err))) {
          await editOriginal(call, settledCard(call, kind, TEXT_HANDLED_ELSEWHERE, err instanceof StaleCardError ? err.links : []));
          return;
        }
        if (err instanceof ReplyError) {
          // A rejected component click leaves its card alone and tells only the operator.
          if (kind === "message") {
            await editOriginal(call, { content: err.message, embeds: [], components: [] });
          } else {
            await postFollowup(call, err.message);
          }
          return;
        }
        let text: string;
        if (err instanceof HubError) {
          text = err.status === 403 ? TEXT_FORBIDDEN : `${err.code}: ${discordText(err.message, 300)}`;
        } else {
          console.error("[discord] interaction handler failed:", err);
          text = "INTERNAL_ERROR";
        }
        if (kind === "message") {
          await editOriginal(call, { content: text, embeds: [], components: [] });
        } else {
          await postFollowup(call, text);
        }
      }
    })()
  );
  return interactionResponse(kind === "message" ? { type: 5, data: { flags: EPHEMERAL } } : { type: 6 });
}

// ---------------------------------------------------------------------------
// Slash commands
// ---------------------------------------------------------------------------

function subcommand(call: Call): DiscordSubcommand | null {
  const data = call.interaction.data;
  if (data?.name !== call.app.command_name) return null;
  const sub = Array.isArray(data.options) ? data.options[0] : undefined;
  if (!sub || typeof sub.name !== "string") return null;
  const options = new Map<string, InteractionOption>();
  for (const opt of Array.isArray(sub.options) ? sub.options : []) {
    if (typeof opt.name === "string") options.set(opt.name, opt);
  }
  return { name: sub.name, options };
}


function dispatchCommand(call: Call): Response | Promise<Response> {
  const sub = subcommand(call);
  if (!sub) return ephemeralReply(TEXT_COMMAND_STALE);
  const runId = stringOption(sub.options, "run_id");
  switch (sub.name) {
    case "status":
      return deferred(call, "message", () => renderStatus(call, runId), { staleOnConflict: false });
    case "nodes":
      return deferred(call, "message", () => renderNodes(call), { staleOnConflict: false });
    case "inbox":
      return deferred(call, "message", () => renderInbox(call), { staleOnConflict: false });
    case "run":
      return startRunDraft(call, sub.options);
    case "cancel":
      if (!runId) return ephemeralReply(TEXT_COMMAND_STALE);
      return deferred(call, "message", () => renderCancelConfirm(call, runId), { staleOnConflict: true });
    case "retry":
      if (!runId) return ephemeralReply(TEXT_COMMAND_STALE);
      return deferred(call, "message", () => retryFromDiscord(call, runId, "message"), { staleOnConflict: true });
    default:
      return ephemeralReply(TEXT_COMMAND_STALE);
  }
}

// ---------------------------------------------------------------------------
// run: draft -> (modal) -> confirm -> createRun
// ---------------------------------------------------------------------------

interface DraftRow {
  interaction_id: string;
  application_id: string;
  user_id: string;
  node_id: string;
  workdir: string;
  agent: string;
  model: string | null;
  effort: string | null;
  prompt: string;
  expires_at: string;
}

function draftShapeError(options: Map<string, InteractionOption>): string | null {
  const limits: Array<[string, number, boolean]> = [
    ["node", 64, true],
    ["workdir", 512, true],
    ["agent", 32, true],
    ["prompt", 4000, false],
    ["model", 128, false],
    ["effort", 32, false]
  ];
  for (const [name, max, required] of limits) {
    const v = stringOption(options, name);
    if (required && v === undefined) return `BAD_REQUEST: '${name}' is required.`;
    if (v !== undefined && v.length > max) return `BAD_REQUEST: '${name}' exceeds ${max} characters.`;
  }
  return null;
}

async function startRunDraft(call: Call, options: Map<string, InteractionOption>): Promise<Response> {
  const shapeError = draftShapeError(options);
  if (shapeError) return ephemeralReply(shapeError);
  const prompt = stringOption(options, "prompt") ?? "";
  const now = Date.now();
  const insert = call.env.DB
    .prepare(
      `INSERT INTO discord_run_drafts (
         interaction_id, application_id, user_id, node_id, workdir, agent, model, effort, prompt, expires_at, created_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
       ON CONFLICT(interaction_id) DO NOTHING`
    )
    .bind(
      call.interaction.id,
      call.app.application_id,
      call.userId,
      stringOption(options, "node")!,
      stringOption(options, "workdir")!,
      stringOption(options, "agent")!,
      stringOption(options, "model") ?? null,
      stringOption(options, "effort") ?? null,
      prompt,
      new Date(now + DRAFT_TTL_MS).toISOString(),
      new Date(now).toISOString()
    );
  if (!prompt) {
    await insert.run();
    return modalResponse({ action: "runp", draftId: call.interaction.id }, "输入指令", "prompt", "指令");
  }
  return deferred(
    call,
    "message",
    async () => {
      await insert.run();
      return runConfirmCard(await requireDraft(call, call.interaction.id, false));
    },
    { staleOnConflict: false }
  );
}

/** A draft is usable only by the operator who started it, through the same Bot, within 15 minutes. */
async function requireDraft(call: Call, draftId: string, needPrompt: boolean): Promise<DraftRow> {
  const draft = await call.env.DB
    .prepare(`SELECT * FROM discord_run_drafts WHERE interaction_id = ?1 LIMIT 1`)
    .bind(draftId)
    .first<DraftRow>();
  if (
    !draft ||
    draft.application_id !== call.app.application_id ||
    draft.user_id !== call.userId ||
    draft.expires_at <= nowIso() ||
    (needPrompt && draft.prompt === "")
  ) {
    throw new ReplyError(TEXT_STALE_CARD);
  }
  return draft;
}

function runConfirmCard(draft: DraftRow): DiscordMessage {
  return {
    embeds: [
      {
        title: "确认派发",
        description: discordText(buildPromptPreview(draft.prompt, 300).promptPreview, 2000),
        fields: [
          { name: "节点", value: discordText(draft.node_id, 256) || "-", inline: true },
          { name: "工作区", value: discordText(draft.workdir, 256) || "-", inline: true },
          { name: "Agent", value: discordText(draft.agent, 256) || "-", inline: true },
          { name: "模型", value: discordText(draft.model ?? "", 256) || "-", inline: true },
          { name: "推理强度", value: discordText(draft.effort ?? "", 256) || "-", inline: true }
        ]
      }
    ],
    components: toActionRows([actionButton("确认派发", { action: "run", draftId: draft.interaction_id }, 3)])
  };
}

async function confirmRunDraft(call: Call, draftId: string): Promise<DiscordMessage> {
  const draft = await requireDraft(call, draftId, true);
  const body = parseCreateRunRequest({
    node_id: draft.node_id,
    workdir: draft.workdir,
    agent: draft.agent,
    ...(draft.model ? { model: draft.model } : {}),
    ...(draft.effort ? { effort: draft.effort } : {}),
    prompt: draft.prompt,
    actor_profile: `discord@${call.userId}`,
    idempotency_key: `discord:${draft.interaction_id}`
  });
  body.labels = { "ahub.source": "discord", "ahub.discord_app": call.app.application_id };
  const { record } = await performCreateRun(call.env, call.principal, body);
  await call.env.DB.prepare(`DELETE FROM discord_run_drafts WHERE interaction_id = ?1`).bind(draftId).run();
  return {
    content: "已派发",
    embeds: [
      {
        title: "已派发",
        description: discordText(buildPromptPreview(record.prompt ?? "", 300).promptPreview, 2000),
        fields: [
          { name: "Run", value: record.id, inline: true },
          { name: "Thread", value: record.thread_id, inline: true },
          { name: "节点", value: discordText(record.node_id, 256) || "-", inline: true }
        ]
      }
    ],
    components: toActionRows([linkButton("在 Web 查看", runUrl(call.env, record.id))])
  };
}

// ---------------------------------------------------------------------------
// Card actions
// ---------------------------------------------------------------------------

async function renderCancelConfirm(call: Call, runId: string): Promise<DiscordMessage> {
  const run = await getRunById(call.env.DB, call.principal, runId, "summary", 1024);
  if (run.status === "done" || run.status === "failed" || run.status === "cancelled") {
    throw new StaleCardError();
  }
  return {
    embeds: [
      {
        title: "确认取消",
        description: TEXT_CANCEL_CONFIRM,
        fields: [
          { name: "节点", value: discordText(run.node_id, 256) || "-", inline: true },
          { name: "项目", value: discordText(extractProjectBasename(run.workdir) || run.workdir, 256) || "-", inline: true },
          { name: "状态", value: run.status, inline: true },
          { name: "摘要", value: discordText(run.summary || run.prompt || "-", 256) || "-" }
        ]
      }
    ],
    components: toActionRows([actionButton("确认取消", { action: "can", runId: run.id, confirm: true }, 4)])
  };
}

async function retryFromDiscord(call: Call, runId: string, kind: DeferredKind): Promise<DiscordMessage> {
  await getRunById(call.env.DB, call.principal, runId, "summary", 1024);
  const replacement = await call.env.DB
    .prepare(`SELECT id FROM runs WHERE retry_of_run_id = ?1 ORDER BY created_at ASC LIMIT 1`)
    .bind(runId)
    .first<{ id: string }>();
  if (replacement) {
    throw new StaleCardError([linkButton("查看替代任务", runUrl(call.env, replacement.id))]);
  }
  const res = await performRetryRun(call.env, call.principal, runId, { idempotencyKey: `discord:rty:${runId}` });
  return settledCard(call, kind, `已重试：${res.run.id}`, [linkButton("查看替代任务", runUrl(call.env, res.run.id))]);
}

async function answerFromDiscord(
  call: Call,
  messageId: string,
  answer: { optionIndex: number } | { text: string }
): Promise<DiscordMessage> {
  requireScope(call.principal, ["admin"]);
  if ("optionIndex" in answer) {
    const row = await call.env.DB
      .prepare(`SELECT question_options_json FROM board_messages WHERE id = ?1 AND kind = 'question' LIMIT 1`)
      .bind(messageId)
      .first<{ question_options_json: string }>();
    const selectedOption = row ? parseStringArray(row.question_options_json)[answer.optionIndex] : undefined;
    if (selectedOption === undefined) throw new StaleCardError();
    await performAnswerBoardQuestion(call.env, call.exec, call.principal, messageId, {
      selectedOption,
      actorProfile: `discord@${call.userId}`
    });
    return settledCard(call, "update", `已回答：${discordText(selectedOption, 200)}`);
  }
  await performAnswerBoardQuestion(call.env, call.exec, call.principal, messageId, {
    answerText: answer.text,
    actorProfile: `discord@${call.userId}`
  });
  return settledCard(call, "update", `已回答：${discordText(answer.text, 200)}`);
}

function dispatchComponent(call: Call): Response {
  const id = parseCustomId(call.interaction.data?.custom_id);
  if (!id) return ephemeralReply(TEXT_STALE_CARD);
  const stale = { staleOnConflict: true };
  switch (id.action) {
    case "ans":
      return deferred(call, "update", () => answerFromDiscord(call, id.messageId, { optionIndex: id.optionIndex }), stale);
    case "ansm":
      if (call.principal.scope !== "admin") return ephemeralReply(TEXT_FORBIDDEN);
      return modalResponse({ action: "ansm", messageId: id.messageId }, "自定义回答", "answer_text", "回答");
    case "res":
      return deferred(
        call,
        "update",
        async () => {
          const res = await performResolveRun(call.env, call.principal, id.runId, {});
          if (res.alreadyTerminal) throw new StaleCardError();
          return settledCard(call, "update", "已放行");
        },
        stale
      );
    case "can":
      if (!id.confirm) {
        return deferred(call, "message", () => renderCancelConfirm(call, id.runId), stale);
      }
      return deferred(
        call,
        "update",
        async () => {
          const cancelled = await performCancelRun(call.env, call.principal, id.runId, {
            cascade: false,
            reason: "discord"
          });
          if (cancelled.length === 0) throw new StaleCardError();
          return settledCard(call, "update", "已取消", [linkButton("在 Web 查看", runUrl(call.env, id.runId))]);
        },
        stale
      );
    case "rty":
      return deferred(call, "update", () => retryFromDiscord(call, id.runId, "update"), stale);
    case "ack":
      return deferred(
        call,
        "update",
        async () => {
          await performAckNativeEvent(call.env, call.exec, call.principal, id.eventId, "single");
          return settledCard(call, "update", "已标记处理");
        },
        stale
      );
    case "run":
      return deferred(call, "update", () => confirmRunDraft(call, id.draftId), stale);
    case "runp":
      return ephemeralReply(TEXT_STALE_CARD);
  }
}

function modalValue(call: Call, fieldId: string): string {
  for (const row of call.interaction.data?.components ?? []) {
    for (const c of row.components ?? []) {
      if (c.custom_id === fieldId && typeof c.value === "string") return c.value.trim();
    }
  }
  return "";
}

function dispatchModalSubmit(call: Call): Response {
  const id = parseCustomId(call.interaction.data?.custom_id);
  if (id?.action === "runp") {
    const prompt = modalValue(call, "prompt");
    if (!prompt || prompt.length > 4000) return ephemeralReply("BAD_REQUEST: prompt must have 1..4000 characters.");
    return deferred(
      call,
      "message",
      async () => {
        const updated = await call.env.DB
          .prepare(
            `UPDATE discord_run_drafts
             SET prompt = ?1
             WHERE interaction_id = ?2
               AND application_id = ?3
               AND user_id = ?4
               AND prompt = ''
               AND expires_at > ?5`
          )
          .bind(prompt, id.draftId, call.app.application_id, call.userId, nowIso())
          .run();
        if (Number(updated.meta.changes ?? 0) === 0) {
          throw new ReplyError(TEXT_STALE_CARD);
        }
        return runConfirmCard(await requireDraft(call, id.draftId, true));
      },
      { staleOnConflict: false }
    );
  }
  if (id?.action === "ansm") {
    const text = modalValue(call, "answer_text");
    if (!text || text.length > 4000) return ephemeralReply("BAD_REQUEST: answer must have 1..4000 characters.");
    return deferred(call, "update", () => answerFromDiscord(call, id.messageId, { text }), { staleOnConflict: true });
  }
  return ephemeralReply(TEXT_STALE_CARD);
}

// ---------------------------------------------------------------------------
// Cron
// ---------------------------------------------------------------------------

export async function pruneExpiredDiscordRunDrafts(db: D1Database, limit: number): Promise<number> {
  const res = await db
    .prepare(
      `DELETE FROM discord_run_drafts WHERE interaction_id IN (
         SELECT interaction_id FROM discord_run_drafts WHERE expires_at < ?1 ORDER BY expires_at ASC LIMIT ?2
       )`
    )
    .bind(nowIso(), limit)
    .run();
  return Number(res.meta.changes ?? 0);
}
