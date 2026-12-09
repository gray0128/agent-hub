import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  defineExtension,
  defineSignal,
  hook,
  ToolTask,
  type Extension,
  type Harness,
  type TaskId
} from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from "discord.js";
import type { BotStateRepo } from "../db/repo";
import type { ButtonInteractionLike } from "../discord/commands";
import { encodeCustomId, type BotCustomId } from "../discord/custom-id";
import { SAFE_ALLOWED_MENTIONS } from "../discord/renderer";
import { HubApiError } from "../hub/client";
import { isUngatedMynoteExtRun } from "../mynote/client";
import { isSoulContent } from "../persona/store";
import { redactJsonValue, redactSecrets } from "../redact";
import type {
  ApprovalRow,
  ApprovalToolName,
  ApprovalUiPort,
  BotConfig,
  HubClientPort,
  LoggerPort,
  PersonaStorePort,
  RoutineRow,
  RoutineSyncPort,
  ThreadKind
} from "../types";

export const ApprovalDecision = defineSignal({
  name: "ahub.approval.decision",
  version: 1,
  schema: obj({
    allow: bool(),
    actorUserId: str(),
    reason: opt(str())
  })
});

const GATED_TOOLS: ReadonlySet<string> = new Set<ApprovalToolName>([
  "dispatch_run",
  "cancel_run",
  "fork_thread",
  "ack_native_event",
  "memory_write",
  "mynote_update_block",
  "mynote_delete_block",
  "mynote_ext_run",
  "schedule_routine",
  "toggle_routine",
  "delete_routine"
]);

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "done",
  "failed",
  "cancelled"
]);

export interface ThreadGateContext {
  readonly requesterUserId: string;
  readonly discordChannelId: string;
  readonly kind: ThreadKind;
  readonly routine?: RoutineRow;
}

export interface CreateApprovalExtensionDeps {
  readonly config: BotConfig;
  readonly repo: BotStateRepo;
  readonly hubClient: HubClientPort;
  readonly ui: ApprovalUiPort;
  readonly logger: LoggerPort;
  readonly personaStore?: PersonaStorePort;
  readonly routineSync?: RoutineSyncPort;
  readonly resolveThreadContext?: (conversationId: string) => ThreadGateContext | undefined;
}

export interface ApprovalButtonHandlerDeps {
  readonly config: BotConfig;
  readonly repo: BotStateRepo;
  readonly harness: Harness;
  readonly ui: ApprovalUiPort;
  readonly logger: LoggerPort;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => (item === undefined ? "null" : canonicalJson(item)));
    return `[${items.join(",")}]`;
  }
  const objVal = value as Record<string, unknown>;
  const keys = Object.keys(objVal).sort();
  const pairs: string[] = [];
  for (const k of keys) {
    const v = objVal[k];
    if (v === undefined) continue;
    pairs.push(`${JSON.stringify(k)}:${canonicalJson(v)}`);
  }
  return `{${pairs.join(",")}}`;
}

export function computeApprovalId(taskId: string, toolName: string, args: unknown): string {
  const input = `${taskId}:${toolName}:${canonicalJson(args)}`;
  return createHash("sha256").update(input).digest("hex").slice(0, 24);
}

export function buildApprovalActionRow(approvalId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(encodeCustomId({ action: "approve", approvalId }))
      .setLabel("确认执行")
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(encodeCustomId({ action: "deny", approvalId }))
      .setLabel("取消")
      .setStyle(ButtonStyle.Secondary)
  );
}

function buildApprovalWarnings(toolName: string, args: Record<string, unknown>): string[] {
  const warnings: string[] = [];
  if (toolName === "dispatch_run" && args.sandbox === false) {
    warnings.push("非沙箱执行（sandbox=false）：任务将在无沙箱隔离下运行");
  }
  if (toolName === "cancel_run" && args.cascade === true) {
    warnings.push("级联取消（cascade=true）：将取消整棵衍生任务树");
  }
  if (toolName === "ack_native_event" && args.scope === "session") {
    warnings.push("会话级批量确认（scope=session）：将确认该原生会话下全部未确认事件");
  }
  if (toolName === "schedule_routine" && args.policy === "pinned_dispatch") {
    warnings.push("允许无人值守自动派发远端任务（pinned_dispatch）");
  }
  if (toolName === "mynote_delete_block") {
    warnings.push("软删除笔记块至回收站（可通过 trash restore 恢复）");
  }
  if (toolName === "mynote_ext_run") {
    warnings.push("运行 my-note 插件（可能执行本地 Python exec 插件或修改指定笔记块）");
  }
  return warnings;
}

function isPinnedDispatchAllowed(
  args: Record<string, unknown>,
  routine: RoutineRow
): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
  if (!routine.pinned_node_id || !routine.pinned_workdir || !routine.pinned_agent) {
    return {
      allowed: false,
      reason: "Routine pinned_dispatch is missing pinned target (node_id, workdir, or agent)."
    };
  }
  const effectiveSandbox = args.sandbox === undefined ? true : args.sandbox;
  if (effectiveSandbox !== true) {
    return {
      allowed: false,
      reason: "Routine pinned_dispatch forbids sandbox=false; sandbox=true is required."
    };
  }
  if (
    args.node_id !== routine.pinned_node_id ||
    args.workdir !== routine.pinned_workdir ||
    args.agent !== routine.pinned_agent
  ) {
    return {
      allowed: false,
      reason: `Routine pinned_dispatch target mismatch: expected (${routine.pinned_node_id}, ${routine.pinned_workdir}, ${routine.pinned_agent}).`
    };
  }
  return { allowed: true };
}

export function createApprovalExtension(deps: CreateApprovalExtensionDeps): Extension {
  const resolveThread = (conversationId: string): ThreadGateContext => {
    if (deps.resolveThreadContext) {
      const custom = deps.resolveThreadContext(conversationId);
      if (custom) return custom;
    }
    const thread = deps.repo.getThreadByConversationId(conversationId);
    if (thread) {
      const routine =
        thread.kind === "routine" && thread.routine_id
          ? deps.repo.getRoutineById(thread.routine_id)
          : undefined;
      return {
        requesterUserId: thread.owner_user_id,
        discordChannelId: thread.discord_channel_id,
        kind: thread.kind,
        routine
      };
    }
    return {
      requesterUserId: deps.config.allowedUserIds[0] ?? "",
      discordChannelId: conversationId,
      kind: "chat"
    };
  };

  const safeMarkResolved = async (
    row: ApprovalRow,
    status: "approved" | "denied" | "expired",
    resolvedByUserId: string | null
  ): Promise<void> => {
    try {
      await deps.ui.markApprovalResolved({
        approvalId: row.approval_id,
        discordChannelId: row.discord_channel_id,
        discordMessageId: row.discord_message_id,
        status,
        resolvedByUserId
      });
    } catch (err) {
      deps.logger.warn("approval_ui_mark_resolved_failed", {
        approvalId: row.approval_id,
        status,
        error: redactSecrets(err instanceof Error ? err.message : String(err))
      });
    }
  };

  return defineExtension({
    name: "ahub-approval-gate",
    hooks: [
      hook(ToolTask, {
        async beforeTool(call, api, context) {
          const args = (call.arguments ?? {}) as Record<string, unknown>;

          // Hard protection for human-only SOUL blocks & # SOUL shadowing in assistant buffer
          if (deps.personaStore?.enabled) {
            if (call.name === "mynote_add_block") {
              const bufArg = typeof args.buf === "string" ? args.buf : "";
              const body = typeof args.content === "string" ? args.content : "";
              if (deps.personaStore.isAssistantBufferTarget(bufArg) && isSoulContent(body)) {
                return {
                  block: "SOUL_PROTECTED: Cannot create a '# SOUL' block inside the assistant buffer. SOUL is human-only."
                };
              }
            }
            if (call.name === "mynote_delete_block" && typeof args.block_id === "string") {
              const cls = await deps.personaStore.classifyBlock(args.block_id, context.abortSignal);
              if (cls === "soul") {
                return {
                  block: "SOUL_PROTECTED: SOUL blocks are human-only and cannot be deleted by the assistant."
                };
              }
            }
            if (
              (call.name === "mynote_update_block" || call.name === "mynote_append_block") &&
              typeof args.block_id === "string"
            ) {
              const cls = await deps.personaStore.classifyBlock(args.block_id, context.abortSignal);
              if (cls === "soul") {
                return {
                  block: "SOUL_PROTECTED: SOUL blocks are human-only and cannot be modified by the assistant."
                };
              }
              if (
                cls === "assistant_memory" &&
                call.name === "mynote_update_block" &&
                typeof args.content === "string" &&
                isSoulContent(args.content)
              ) {
                return {
                  block: "SOUL_PROTECTED: Cannot overwrite an assistant memory block into a '# SOUL' block."
                };
              }
            }
          }

          // Hard protection for routines buffer: periodic routines must be managed via schedule_routine / toggle_routine / delete_routine
          if (deps.routineSync?.enabled) {
            if (call.name === "mynote_add_block") {
              const bufArg = typeof args.buf === "string" ? args.buf : "";
              if (deps.routineSync.isRoutinesBufferTarget(bufArg)) {
                return {
                  block: "ROUTINES_PROTECTED: Cannot directly add blocks to the routines buffer. Use `schedule_routine` instead."
                };
              }
            }
            if (
              (call.name === "mynote_update_block" ||
                call.name === "mynote_append_block" ||
                call.name === "mynote_delete_block") &&
              typeof args.block_id === "string"
            ) {
              if (await deps.routineSync.isRoutinesBlock(args.block_id, context.abortSignal)) {
                return {
                  block: "ROUTINES_PROTECTED: Cannot directly modify or delete blocks in the routines buffer. Use `schedule_routine`, `toggle_routine`, or `delete_routine`."
                };
              }
            }
            if (call.name === "mynote_ext_run") {
              const pluginId = typeof args.plugin_id === "string" ? args.plugin_id.trim() : "";
              const actionId = typeof args.action_id === "string" ? args.action_id.trim() : "";
              const slot = typeof args.slot === "string" ? args.slot.trim() : "";
              const blockId = typeof args.block_id === "string" ? args.block_id.trim() : "";
              const isReadOnlyRoutineInspector =
                actionId === "inspect-routines-table" ||
                actionId === "inspect-routine-kv" ||
                (actionId === "" && slot === "inspector");
              if (pluginId === "ahub-routines" && !isReadOnlyRoutineInspector) {
                return {
                  block: "ROUTINES_PROTECTED: Cannot run mutating actions on `ahub-routines`. Use `schedule_routine` or `toggle_routine`."
                };
              }
              if (blockId && slot !== "inspector" && (await deps.routineSync.isRoutinesBlock(blockId, context.abortSignal))) {
                return {
                  block: "ROUTINES_PROTECTED: Cannot run mutating plugin actions on a block inside the routines buffer."
                };
              }
            }
          }

          const isRoutineOnlyBlockedMynote = call.name === "mynote_append_block";
          const isAutonomousOnlyBlocked = call.name === "schedule_reminder";
          if (!GATED_TOOLS.has(call.name) && !isRoutineOnlyBlockedMynote && !isAutonomousOnlyBlocked) {
            return undefined;
          }

          const threadCtx = resolveThread(String(api.conversationId));

          // Belt-and-suspenders autonomous policy guard (routine & event threads)
          if (threadCtx.kind === "routine" || threadCtx.kind === "event") {
            if (threadCtx.kind === "event") {
              return {
                block: `Tool '${call.name}' is blocked inside an autonomous event triage thread.`
              };
            }
            const routine = threadCtx.routine;
            if (!routine || routine.policy === "read_only") {
              return {
                block: `Tool '${call.name}' is blocked inside a read_only routine thread.`
              };
            }
            if (call.name !== "dispatch_run") {
              return {
                block: `Tool '${call.name}' is blocked inside a pinned_dispatch routine thread.`
              };
            }
            const check = isPinnedDispatchAllowed(args, routine);
            if (!check.allowed) {
              return { block: check.reason };
            }
            return undefined;
          }

          if (isAutonomousOnlyBlocked) {
            // schedule_reminder is ungated inside interactive chat threads (A4)
            return undefined;
          }

          // In interactive chat threads, updating/appending non-SOUL blocks inside the dedicated assistant buffer is ungated (A1)
          if (
            deps.personaStore?.enabled &&
            (call.name === "mynote_update_block" || call.name === "mynote_append_block") &&
            typeof args.block_id === "string"
          ) {
            const cls = await deps.personaStore.classifyBlock(args.block_id, context.abortSignal);
            if (cls === "assistant_memory") {
              deps.personaStore.invalidate();
              return undefined;
            }
          }

          if (isRoutineOnlyBlockedMynote) {
            return undefined;
          }

          // Q3=A: ack_native_event(scope="single" or omitted) and pure-stdin WASM mynote_ext_run are ungated
          if (call.name === "ack_native_event" && args.scope !== "session") {
            return undefined;
          }
          if (call.name === "mynote_ext_run" && isUngatedMynoteExtRun(args)) {
            return undefined;
          }

          const approvalId = computeApprovalId(String(api.taskId), call.name, call.arguments);
          const signalState = await api.readSignal(ApprovalDecision, approvalId, context);

          if (signalState?.kind === "value") {
            if (signalState.value.allow) {
              return undefined;
            }
            const existing = deps.repo.getApproval(approvalId);
            if (existing && existing.status === "pending") {
              const cas = deps.repo.resolveCas({
                approvalId,
                nextStatus: "denied",
                resolvedByUserId: signalState.value.actorUserId,
                now: new Date(api.now()).toISOString()
              });
              if (cas.ok) {
                await safeMarkResolved(cas.row, "denied", signalState.value.actorUserId);
              }
            }
            return {
              block: signalState.value.reason ?? "User denied tool execution."
            };
          }

          if (signalState?.kind === "expired") {
            const nowIso = new Date(api.now()).toISOString();
            const cas = deps.repo.resolveCas({
              approvalId,
              nextStatus: "expired",
              resolvedByUserId: null,
              now: nowIso
            });
            if (cas.ok) {
              await safeMarkResolved(cas.row, "expired", null);
            }
            return {
              block: "Approval request expired without user confirmation."
            };
          }

          const existing = deps.repo.getApproval(approvalId);
          if (existing) {
            if (existing.status === "approved") {
              return undefined;
            }
            if (existing.status === "denied") {
              return { block: "User denied tool execution." };
            }
            if (existing.status === "expired") {
              return { block: "Approval request expired without user confirmation." };
            }

            const expiresAtMs = Date.parse(existing.expires_at);
            if (Number.isFinite(expiresAtMs) && expiresAtMs <= api.now()) {
              const cas = deps.repo.resolveCas({
                approvalId,
                nextStatus: "expired",
                resolvedByUserId: null,
                now: new Date(api.now()).toISOString()
              });
              if (cas.ok) {
                await safeMarkResolved(cas.row, "expired", null);
              }
              return { block: "Approval request expired without user confirmation." };
            }

            return {
              sleep: {
                until: Number.isFinite(expiresAtMs)
                  ? expiresAtMs
                  : api.now() + deps.config.approvalTtlSec * 1000,
                signals: [ApprovalDecision.key(approvalId)]
              }
            };
          }

          // cancel_run pre-check: if already terminal (or 404), skip card so tool reports state immediately
          if (call.name === "cancel_run" && typeof args.run_id === "string" && args.run_id.length > 0) {
            try {
              const current = await deps.hubClient.getRun(
                args.run_id,
                { view: "summary" },
                context.abortSignal
              );
              if (TERMINAL_RUN_STATUSES.has(current.status)) {
                return undefined;
              }
            } catch (err) {
              if (err instanceof HubApiError && err.status === 404) {
                return undefined;
              }
              deps.logger.warn("cancel_run_precheck_failed", {
                runId: args.run_id,
                error: redactSecrets(err instanceof Error ? err.message : String(err))
              });
            }
          }

          const safeSummary = redactJsonValue(args) as Record<string, unknown>;
          const warnings = buildApprovalWarnings(call.name, args);
          const nowMs = api.now();
          const nowIso = new Date(nowMs).toISOString();
          const expiresAtMs = nowMs + deps.config.approvalTtlSec * 1000;
          const expiresAtIso = new Date(expiresAtMs).toISOString();

          deps.repo.insertApproval({
            approvalId,
            piTaskId: String(api.taskId),
            piConversationId: String(api.conversationId),
            signalKey: approvalId,
            toolName: call.name,
            requesterUserId: threadCtx.requesterUserId,
            discordChannelId: threadCtx.discordChannelId,
            summaryJson: JSON.stringify(safeSummary),
            expiresAt: expiresAtIso,
            now: nowIso
          });

          try {
            const uiResult = await deps.ui.requestApproval({
              approvalId,
              toolName: call.name,
              requesterUserId: threadCtx.requesterUserId,
              discordChannelId: threadCtx.discordChannelId,
              summary: safeSummary,
              warnings,
              expiresAt: expiresAtIso
            });
            if (uiResult.discordMessageId) {
              deps.repo.setApprovalDiscordMessageId(approvalId, uiResult.discordMessageId);
            }
          } catch (err) {
            const msg = redactSecrets(err instanceof Error ? err.message : String(err));
            deps.logger.error("approval_ui_request_failed", {
              approvalId,
              toolName: call.name,
              error: msg
            });
            deps.repo.resolveCas({
              approvalId,
              nextStatus: "expired",
              resolvedByUserId: null,
              now: nowIso
            });
            return {
              block: `Failed to post Discord approval confirmation card: ${msg}`
            };
          }

          return {
            sleep: {
              until: expiresAtMs,
              signals: [ApprovalDecision.key(approvalId)]
            }
          };
        },
        afterTool(call) {
          if (
            deps.personaStore?.enabled &&
            (call.name === "mynote_add_block" ||
              call.name === "mynote_append_block" ||
              call.name === "mynote_update_block" ||
              call.name === "mynote_delete_block")
          ) {
            deps.personaStore.invalidate();
          }
        }
      })
    ]
  });
}

export async function handleApprovalButtonInteraction(
  deps: ApprovalButtonHandlerDeps,
  interaction: ButtonInteractionLike,
  decoded: Extract<BotCustomId, { action: "approve" | "deny" }>
): Promise<void> {
  if (!deps.config.allowedUserIds.includes(interaction.user.id)) {
    await interaction.reply({
      content: "当前 Discord 账号未授权。",
      allowedMentions: SAFE_ALLOWED_MENTIONS,
      flags: MessageFlags.Ephemeral
    });
    return;
  }

  const nextStatus = decoded.action === "approve" ? "approved" : "denied";
  const cas = deps.repo.resolveCas({
    approvalId: decoded.approvalId,
    nextStatus,
    resolvedByUserId: interaction.user.id,
    expectedRequesterUserId: interaction.user.id
  });

  if (!cas.ok) {
    if (cas.reason === "not_found") {
      await interaction.reply({
        content: "未找到对应的审批请求。",
        allowedMentions: SAFE_ALLOWED_MENTIONS,
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    if (cas.reason === "requester_mismatch") {
      await interaction.reply({
        content: "仅限本次请求的发起人操作该审批按钮。",
        allowedMentions: SAFE_ALLOWED_MENTIONS,
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    if (cas.reason === "expired") {
      const expireCas = deps.repo.resolveCas({
        approvalId: decoded.approvalId,
        nextStatus: "expired",
        resolvedByUserId: null
      });
      if (expireCas.ok) {
        await deps.ui.markApprovalResolved({
          approvalId: expireCas.row.approval_id,
          discordChannelId: expireCas.row.discord_channel_id,
          discordMessageId: expireCas.row.discord_message_id,
          status: "expired",
          resolvedByUserId: null
        });
      }
      await interaction.reply({
        content: "该审批请求已过期。",
        allowedMentions: SAFE_ALLOWED_MENTIONS,
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    await interaction.reply({
      content: "该审批请求已处理。",
      allowedMentions: SAFE_ALLOWED_MENTIONS,
      flags: MessageFlags.Ephemeral
    });
    return;
  }

  const taskId = Number(cas.row.pi_task_id) as TaskId;
  const signalResult = await deps.harness.signal(
    taskId,
    ApprovalDecision,
    cas.row.signal_key,
    {
      allow: decoded.action === "approve",
      actorUserId: interaction.user.id
    },
    BACKGROUND_CONTEXT
  );

  deps.logger.info("approval_button_resolved", {
    approvalId: cas.row.approval_id,
    toolName: cas.row.tool_name,
    status: nextStatus,
    actorUserId: interaction.user.id,
    signalResult
  });

  await deps.ui.markApprovalResolved({
    approvalId: cas.row.approval_id,
    discordChannelId: cas.row.discord_channel_id,
    discordMessageId: cas.row.discord_message_id,
    status: nextStatus,
    resolvedByUserId: interaction.user.id
  });

  try {
    await interaction.update({
      content: nextStatus === "approved" ? "已确认执行。" : "已取消执行。",
      allowedMentions: SAFE_ALLOWED_MENTIONS,
      components: []
    });
  } catch (err) {
    deps.logger.warn("approval_interaction_update_failed", {
      approvalId: cas.row.approval_id,
      error: redactSecrets(err instanceof Error ? err.message : String(err))
    });
  }
}
