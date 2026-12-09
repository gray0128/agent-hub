import { SNOWFLAKE_RE } from "@ahub/contracts";
import type { Context } from "@earendil-works/chord/context";
import {
  defineTool,
  type ToolExecutionResult,
  type ToolRegistration
} from "@earendil-works/pi-durable";
import { bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { newBotId, type BotStateRepo } from "../db/repo";
import { redactJsonValue, redactSecrets } from "../redact";
import { computeSlotKey, validateCronSchedule } from "../routines/scheduler";
import type {
  BotConfig,
  ProactiveDeliveryMode,
  ProviderRegistryPort,
  RoutineRow,
  RoutineSyncPort,
  ThinkingLevel
} from "../types";

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
];

export interface CreateRoutineToolsDeps {
  readonly config: BotConfig;
  readonly repo: BotStateRepo;
  readonly providerRegistry: ProviderRegistryPort;
  readonly routineSync?: RoutineSyncPort;
  readonly onRoutinesChanged?: () => Promise<void> | void;
  readonly nowMs?: () => number;
}

function textResult(text: string, isError = false): ToolExecutionResult {
  if (isError) {
    return {
      isError: true,
      output: [{ type: "text", text }]
    };
  }
  return {
    output: [{ type: "text", text }]
  };
}

function projectRoutineSummary(routine: RoutineRow): Record<string, unknown> {
  return {
    id: routine.id,
    name: routine.name,
    schedule_kind: routine.schedule_kind,
    cron_expr: routine.cron_expr,
    run_at: routine.run_at,
    timezone: routine.timezone,
    target_channel_id: routine.target_channel_id,
    delivery_mode: routine.delivery_mode,
    silent_if_noop: routine.silent_if_noop,
    respect_quiet_hours: routine.respect_quiet_hours,
    enabled: routine.enabled,
    policy: routine.policy,
    pinned_node_id: routine.pinned_node_id,
    pinned_workdir: routine.pinned_workdir,
    pinned_agent: routine.pinned_agent,
    model:
      routine.model_provider && routine.model_id
        ? `${routine.model_provider}/${routine.model_id}`
        : null,
    thinking_level: routine.thinking_level,
    missed_policy: routine.missed_policy,
    last_slot_key: routine.last_slot_key,
    last_run_at: routine.last_run_at,
    last_status: routine.last_status,
    next_run_at: routine.next_run_at,
    mynote_block_id: routine.mynote_block_id,
    sync_status: routine.sync_status,
    sync_error: routine.sync_error || undefined,
    prompt: routine.prompt,
    created_at: routine.created_at,
    updated_at: routine.updated_at
  };
}

function parseModelOverride(
  raw: string,
  providerRegistry: ProviderRegistryPort
): { readonly ok: true; readonly provider: string; readonly modelId: string } | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= trimmed.length - 1 || CONTROL_CHARS_RE.test(trimmed)) {
    return {
      ok: false,
      error: `Invalid model spec "${raw}": expected "<provider>/<modelId>".`
    };
  }
  const provider = trimmed.slice(0, slashIdx).trim();
  const modelId = trimmed.slice(slashIdx + 1).trim();
  if (!providerRegistry.hasModel(provider, modelId)) {
    return {
      ok: false,
      error: `Model "${provider}/${modelId}" is not available in the current provider catalog.`
    };
  }
  return { ok: true, provider, modelId };
}

export function createRoutineTools(deps: CreateRoutineToolsDeps): readonly ToolRegistration[] {
  const nowMs = deps.nowMs ?? Date.now;

  const listRoutinesTool = defineTool({
    name: "list_routines",
    description:
      "List configured scheduled routines with cron expression, timezone, policy, enabled status, model override, last status, and next run time.",
    replay: "safe",
    parameters: obj({
      enabled_only: opt(
        bool({ description: "When true, only return enabled routines." })
      )
    }),
    async execute(args): Promise<ToolExecutionResult> {
      const routines = deps.repo.listRoutines({ enabledOnly: args.enabled_only === true });
      const payload = {
        count: routines.length,
        enabled_count: routines.filter((r) => r.enabled).length,
        max_routines: deps.config.maxRoutines,
        routines: routines.map(projectRoutineSummary)
      };
      return textResult(JSON.stringify(redactJsonValue(payload), null, 2));
    }
  });

  const scheduleRoutineTool = defineTool({
    name: "schedule_routine",
    description:
      "Create or update (by unique name) a scheduled routine. Enforces cron >= 5m, valid IANA timezone, MAX_ROUTINES cap, ALLOWED_CHANNEL_IDS, and complete pinned target for pinned_dispatch. Requires human button confirmation.",
    parameters: obj({
      name: str({
        minLength: 1,
        maxLength: 64,
        description: "Unique short routine name (1..64 chars)."
      }),
      cron_expr: str({
        minLength: 1,
        maxLength: 128,
        description: "5-field or 6-field cron expression (minimum interval >= 5 minutes)."
      }),
      timezone: opt(
        str({
          minLength: 1,
          maxLength: 64,
          description: "IANA timezone (defaults to BOT_TIMEZONE)."
        })
      ),
      prompt: str({
        minLength: 1,
        maxLength: 16_000,
        description: "Instructions executed when the routine triggers."
      }),
      target_channel_id: opt(
        str({
          pattern: "^[0-9]{17,22}$",
          description: "Target Discord channel ID for output (defaults to current thread's parent channel)."
        })
      ),
      enabled: opt(bool({ description: "Enable or pause the routine (default true on create)." })),
      policy: opt(
        oneOf(["read_only", "pinned_dispatch"], {
          description: "Permission policy: 'read_only' (default) or 'pinned_dispatch'."
        })
      ),
      pinned_node_id: opt(
        str({
          minLength: 1,
          maxLength: 64,
          pattern: "^[a-z0-9][a-z0-9_-]*$",
          description: "Pinned target node_id (required when policy='pinned_dispatch')."
        })
      ),
      pinned_workdir: opt(
        str({
          minLength: 1,
          maxLength: 512,
          description: "Pinned target workdir (required when policy='pinned_dispatch')."
        })
      ),
      pinned_agent: opt(
        str({
          pattern: "^[a-z0-9][a-z0-9_-]{0,31}$",
          description: "Pinned target agent (required when policy='pinned_dispatch')."
        })
      ),
      model: opt(
        str({
          maxLength: 128,
          description: "Optional model override in '<provider>/<modelId>' format."
        })
      ),
      thinking_level: opt(
        oneOf(THINKING_LEVELS, {
          description: "Optional thinking level override."
        })
      ),
      missed_policy: opt(
        oneOf(["skip", "catch_up_once"], {
          description: "Overdue recovery policy: 'skip' (default) or 'catch_up_once'."
        })
      ),
      delivery_mode: opt(
        oneOf(["thread", "dm", "channel"], {
          description:
            "Delivery mode: 'thread' (default, opens a continuable Discord Thread), 'dm' (direct message), or 'channel' (one-way post)."
        })
      ),
      silent_if_noop: opt(
        bool({
          description: "When true (default), assistant may emit [[NO_NOTIFY]] to stay silent when nothing needs attention."
        })
      ),
      respect_quiet_hours: opt(
        bool({
          description: "When true (default), skip execution during configured QUIET_HOURS."
        })
      )
    }),
    async execute(args, api, context: Context): Promise<ToolExecutionResult> {
      try {
        const name = args.name.trim();
        if (!name || name.length > 64 || CONTROL_CHARS_RE.test(name)) {
          return textResult(
            "Invalid routine name: must be 1..64 non-control characters.",
            true
          );
        }

        const existing = deps.repo.getRoutineByName(name);
        if (existing && existing.schedule_kind === "once") {
          return textResult(
            `INVALID_ROUTINE_KIND: '${name}' is a one-shot reminder; use schedule_reminder or delete_routine.`,
            true
          );
        }
        const currentMs = nowMs();
        const currentIso = new Date(currentMs).toISOString();
        const timezone = (args.timezone ?? existing?.timezone ?? deps.config.botTimezone).trim();

        let nextRunAt: string;
        try {
          nextRunAt = validateCronSchedule(args.cron_expr, timezone, currentMs).nextRunAt;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return textResult(`INVALID_SCHEDULE: ${redactSecrets(msg)}`, true);
        }

        const deliveryMode: ProactiveDeliveryMode =
          args.delivery_mode ?? existing?.delivery_mode ?? "thread";
        if (deliveryMode === "dm" && !deps.config.allowDm) {
          return textResult(
            "DM_DISABLED: ALLOW_DM is false; choose delivery_mode='thread' or enable ALLOW_DM=true.",
            true
          );
        }

        const thread = deps.repo.getThreadByConversationId(String(api.conversationId));
        const fallbackChannelId =
          thread?.parent_channel_id && SNOWFLAKE_RE.test(thread.parent_channel_id)
            ? thread.parent_channel_id
            : thread && thread.guild_id !== null && SNOWFLAKE_RE.test(thread.discord_channel_id)
              ? thread.discord_channel_id
              : existing?.target_channel_id ??
                deps.config.proactiveDefaultChannelId ??
                deps.config.allowedChannelIds[0] ??
                (deliveryMode === "dm" ? thread?.discord_channel_id : undefined);
        const targetChannelId = args.target_channel_id ?? fallbackChannelId;

        if (!targetChannelId || !SNOWFLAKE_RE.test(targetChannelId)) {
          return textResult(
            "INVALID_CHANNEL: target_channel_id must be a valid Discord channel snowflake.",
            true
          );
        }

        if (
          deliveryMode !== "dm" &&
          deps.config.allowedChannelIds.length > 0 &&
          !deps.config.allowedChannelIds.includes(targetChannelId)
        ) {
          return textResult(
            `CHANNEL_NOT_ALLOWED: target_channel_id ${targetChannelId} is not in ALLOWED_CHANNEL_IDS.`,
            true
          );
        }

        const policy = args.policy ?? existing?.policy ?? "read_only";
        let pinnedNodeId: string | null = null;
        let pinnedWorkdir: string | null = null;
        let pinnedAgent: string | null = null;

        if (policy === "pinned_dispatch") {
          pinnedNodeId = args.pinned_node_id ?? existing?.pinned_node_id ?? null;
          pinnedWorkdir = args.pinned_workdir ?? existing?.pinned_workdir ?? null;
          pinnedAgent = args.pinned_agent ?? existing?.pinned_agent ?? null;
          if (!pinnedNodeId || !pinnedWorkdir || !pinnedAgent) {
            return textResult(
              "INVALID_PINNED_TARGET: policy='pinned_dispatch' requires pinned_node_id, pinned_workdir, and pinned_agent.",
              true
            );
          }
        }

        let modelProvider: string | null = existing?.model_provider ?? null;
        let modelId: string | null = existing?.model_id ?? null;
        if (args.model !== undefined) {
          if (args.model.trim() === "") {
            modelProvider = null;
            modelId = null;
          } else {
            const parsedModel = parseModelOverride(args.model, deps.providerRegistry);
            if (!parsedModel.ok) {
              return textResult(`INVALID_MODEL: ${redactSecrets(parsedModel.error)}`, true);
            }
            modelProvider = parsedModel.provider;
            modelId = parsedModel.modelId;
          }
        }

        const thinkingLevel: ThinkingLevel | null =
          args.thinking_level !== undefined
            ? args.thinking_level
            : (existing?.thinking_level ?? null);
        const missedPolicy = args.missed_policy ?? existing?.missed_policy ?? "skip";
        const silentIfNoop = args.silent_if_noop ?? existing?.silent_if_noop ?? true;
        const respectQuietHours = args.respect_quiet_hours ?? existing?.respect_quiet_hours ?? true;
        const enabled = args.enabled ?? existing?.enabled ?? true;

        if (enabled && (!existing || !existing.enabled)) {
          const enabledCount = deps.repo.countEnabledRoutines();
          if (enabledCount >= deps.config.maxRoutines) {
            return textResult(
              `MAX_ROUTINES_EXCEEDED: Cannot enable routine; limit of ${deps.config.maxRoutines} enabled routines reached.`,
              true
            );
          }
        }

        let saved: RoutineRow;
        let action: "created" | "updated";
        if (deps.routineSync?.enabled) {
          const createdByUserId =
            existing?.created_by_user_id ??
            (thread?.owner_user_id || deps.config.allowedUserIds[0] || "system");
          const syncedRes = await deps.routineSync.upsertRoutineBlock(
            {
              name,
              cronExpr: args.cron_expr.trim(),
              timezone,
              prompt: args.prompt,
              targetChannelId,
              enabled,
              policy,
              deliveryMode,
              silentIfNoop,
              respectQuietHours,
              pinnedNodeId,
              pinnedWorkdir,
              pinnedAgent,
              modelProvider,
              modelId,
              thinkingLevel,
              missedPolicy,
              createdByUserId,
              nextRunAt,
              approvePinnedDispatch: true,
              nowIso: currentIso
            },
            context.abortSignal
          );
          saved = syncedRes.routine;
          action = syncedRes.action;
        } else if (existing) {
          const updated = deps.repo.updateRoutineByName(name, {
            cronExpr: args.cron_expr.trim(),
            timezone,
            prompt: args.prompt,
            targetChannelId,
            enabled,
            policy,
            scheduleKind: "cron",
            runAt: null,
            deliveryMode,
            silentIfNoop,
            respectQuietHours,
            pinnedNodeId,
            pinnedWorkdir,
            pinnedAgent,
            modelProvider,
            modelId,
            thinkingLevel,
            missedPolicy,
            nextRunAt: enabled ? nextRunAt : existing.next_run_at,
            now: currentIso
          });
          if (!updated) {
            return textResult("Failed to update routine.", true);
          }
          saved = updated;
          action = "updated";
          await deps.onRoutinesChanged?.();
        } else {
          const createdByUserId =
            thread?.owner_user_id || deps.config.allowedUserIds[0] || "system";
          saved = deps.repo.createRoutine({
            name,
            cronExpr: args.cron_expr.trim(),
            timezone,
            prompt: args.prompt,
            targetChannelId,
            enabled,
            policy,
            scheduleKind: "cron",
            runAt: null,
            deliveryMode,
            silentIfNoop,
            respectQuietHours,
            pinnedNodeId,
            pinnedWorkdir,
            pinnedAgent,
            modelProvider,
            modelId,
            thinkingLevel,
            missedPolicy,
            createdByUserId,
            nextRunAt,
            now: currentIso
          });
          action = "created";
          await deps.onRoutinesChanged?.();
        }

        const result = {
          action,
          routine: projectRoutineSummary(saved)
        };
        return textResult(JSON.stringify(redactJsonValue(result), null, 2));
      } catch (err) {
        if (context.abortSignal?.aborted) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        return textResult(redactSecrets(msg), true);
      }
    }
  });

  const toggleRoutineTool = defineTool({
    name: "toggle_routine",
    description:
      "Enable or pause an existing scheduled routine by ID or name. Enforces MAX_ROUTINES cap when enabling. Requires human button confirmation.",
    parameters: obj({
      routine: str({
        minLength: 1,
        maxLength: 64,
        description: "Routine ID (rtn_...) or unique name."
      }),
      enabled: bool({ description: "true to enable, false to pause." })
    }),
    async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const key = args.routine.trim();
        const existing = deps.repo.getRoutineById(key) ?? deps.repo.getRoutineByName(key);
        if (!existing) {
          return textResult(`ROUTINE_NOT_FOUND: No routine found for "${redactSecrets(key)}".`, true);
        }

        const currentMs = nowMs();
        const currentIso = new Date(currentMs).toISOString();
        let nextRunAt: string | undefined;

        if (args.enabled && !existing.enabled) {
          if (existing.schedule_kind === "once") {
            const enabledOneShots = deps.repo.countEnabledOneShotRoutines();
            const cap = deps.config.maxOneShotRoutines ?? 20;
            if (enabledOneShots >= cap) {
              return textResult(
                `MAX_ONE_SHOT_EXCEEDED: Cannot enable reminder; limit of ${cap} active one-shot reminders reached.`,
                true
              );
            }
            if (!existing.run_at || Date.parse(existing.run_at) <= currentMs) {
              return textResult(
                "REMINDER_EXPIRED: One-shot reminder run_at is in the past; create a new reminder via schedule_reminder.",
                true
              );
            }
            nextRunAt = existing.run_at;
          } else {
            const enabledCount = deps.repo.countEnabledRoutines();
            if (enabledCount >= deps.config.maxRoutines) {
              return textResult(
                `MAX_ROUTINES_EXCEEDED: Cannot enable routine; limit of ${deps.config.maxRoutines} enabled routines reached.`,
                true
              );
            }
            nextRunAt = validateCronSchedule(existing.cron_expr, existing.timezone, currentMs).nextRunAt;
          }
        } else if (args.enabled) {
          nextRunAt =
            existing.schedule_kind === "once"
              ? (existing.run_at ?? undefined)
              : validateCronSchedule(existing.cron_expr, existing.timezone, currentMs).nextRunAt;
        }

        let updated: RoutineRow | undefined;
        if (deps.routineSync?.enabled && existing.schedule_kind === "cron" && existing.mynote_block_id) {
          updated = await deps.routineSync.toggleRoutineBlock(
            existing,
            args.enabled,
            nextRunAt,
            context.abortSignal
          );
        } else {
          updated = deps.repo.setRoutineEnabled(
            existing.id,
            args.enabled,
            nextRunAt,
            currentIso
          );
          if (!updated) {
            return textResult(`ROUTINE_NOT_FOUND: No routine found for "${redactSecrets(key)}".`, true);
          }
          await deps.onRoutinesChanged?.();
        }
        return textResult(
          JSON.stringify(redactJsonValue({ routine: projectRoutineSummary(updated) }), null, 2)
        );
      } catch (err) {
        if (context.abortSignal?.aborted) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        return textResult(redactSecrets(msg), true);
      }
    }
  });

  const deleteRoutineTool = defineTool({
    name: "delete_routine",
    description:
      "Delete a scheduled routine by ID or name (cascades scheduled run history, preserves already-posted Discord messages). Requires human button confirmation.",
    parameters: obj({
      routine: str({
        minLength: 1,
        maxLength: 64,
        description: "Routine ID (rtn_...) or unique name."
      })
    }),
    async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const key = args.routine.trim();
        const existing = deps.repo.getRoutineById(key) ?? deps.repo.getRoutineByName(key);
        if (!existing) {
          return textResult(`ROUTINE_NOT_FOUND: No routine found for "${redactSecrets(key)}".`, true);
        }
        let deleted: boolean;
        if (deps.routineSync?.enabled && existing.schedule_kind === "cron" && existing.mynote_block_id) {
          deleted = await deps.routineSync.deleteRoutineBlock(existing, context.abortSignal);
        } else {
          deleted = deps.repo.deleteRoutine(existing.id);
          await deps.onRoutinesChanged?.();
        }
        return textResult(
          JSON.stringify(
            redactJsonValue({
              deleted,
              id: existing.id,
              name: existing.name
            }),
            null,
            2
          )
        );
      } catch (err) {
        if (context.abortSignal?.aborted) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        return textResult(redactSecrets(msg), true);
      }
    }
  });

  const scheduleReminderTool = defineTool({
    name: "schedule_reminder",
    description:
      "Schedule a one-shot delayed reminder or proactive follow-up (read_only, fires once then disables itself). Ungated in interactive chat threads; blocked inside autonomous routines/events. Specify exactly one of delay_minutes (1..43200) or run_at (ISO-8601 timestamp).",
    parameters: obj({
      prompt: str({
        minLength: 1,
        maxLength: 16_000,
        description: "What to remind or check and proactively bring up with the user."
      }),
      delay_minutes: opt(
        int({
          minimum: 1,
          maximum: 43_200,
          description: "Relative delay in minutes (1..43200, up to 30 days)."
        })
      ),
      run_at: opt(
        str({
          minLength: 10,
          maxLength: 64,
          description: "Absolute ISO-8601 trigger timestamp with timezone (e.g. 2026-12-09T09:00:00+08:00)."
        })
      ),
      name: opt(
        str({
          minLength: 1,
          maxLength: 64,
          description: "Optional short unique name (auto-generated if omitted)."
        })
      ),
      delivery_mode: opt(
        oneOf(["dm", "thread", "channel"], {
          description: "Delivery mode: defaults to 'dm' when ALLOW_DM=true, otherwise 'thread'."
        })
      ),
      target_channel_id: opt(
        str({
          pattern: "^[0-9]{17,22}$",
          description: "Optional Discord channel ID for thread/channel delivery."
        })
      ),
      model: opt(
        str({
          maxLength: 128,
          description: "Optional model override in '<provider>/<modelId>' format."
        })
      ),
      thinking_level: opt(
        oneOf(THINKING_LEVELS, {
          description: "Optional thinking level override."
        })
      )
    }),
    async execute(args, api, context: Context): Promise<ToolExecutionResult> {
      try {
        const hasDelay = args.delay_minutes !== undefined;
        const hasRunAt = args.run_at !== undefined && args.run_at.trim() !== "";
        if (hasDelay === hasRunAt) {
          return textResult(
            "INVALID_SCHEDULE: Provide exactly one of delay_minutes or run_at.",
            true
          );
        }

        const currentMs = nowMs();
        const currentIso = new Date(currentMs).toISOString();
        const timezone = deps.config.botTimezone;
        let targetMs: number;
        if (hasDelay) {
          targetMs = currentMs + args.delay_minutes! * 60_000;
        } else {
          targetMs = Date.parse(args.run_at!.trim());
          if (!Number.isFinite(targetMs)) {
            return textResult("INVALID_SCHEDULE: run_at must be a valid ISO-8601 timestamp.", true);
          }
        }

        const deltaMs = targetMs - currentMs;
        if (deltaMs < 30_000 || deltaMs > 30 * 86_400_000) {
          return textResult(
            "INVALID_SCHEDULE: One-shot reminder must be scheduled between 30 seconds and 30 days in the future.",
            true
          );
        }

        const cap = deps.config.maxOneShotRoutines ?? 20;
        if (deps.repo.countEnabledOneShotRoutines() >= cap) {
          return textResult(
            `MAX_ONE_SHOT_EXCEEDED: Limit of ${cap} active one-shot reminders reached.`,
            true
          );
        }

        const deliveryMode: ProactiveDeliveryMode =
          args.delivery_mode ?? (deps.config.allowDm ? "dm" : "thread");
        if (deliveryMode === "dm" && !deps.config.allowDm) {
          return textResult(
            "DM_DISABLED: ALLOW_DM is false; pass delivery_mode='thread' or enable ALLOW_DM=true.",
            true
          );
        }

        const thread = deps.repo.getThreadByConversationId(String(api.conversationId));
        const fallbackChannelId =
          thread?.parent_channel_id && SNOWFLAKE_RE.test(thread.parent_channel_id)
            ? thread.parent_channel_id
            : thread && thread.guild_id !== null && SNOWFLAKE_RE.test(thread.discord_channel_id)
              ? thread.discord_channel_id
              : deps.config.proactiveDefaultChannelId ??
                deps.config.allowedChannelIds[0] ??
                (deliveryMode === "dm" ? thread?.discord_channel_id : undefined);
        const targetChannelId = args.target_channel_id ?? fallbackChannelId;

        if (!targetChannelId || !SNOWFLAKE_RE.test(targetChannelId)) {
          return textResult(
            "INVALID_CHANNEL: Unable to resolve a valid target Discord channel snowflake.",
            true
          );
        }
        if (
          deliveryMode !== "dm" &&
          deps.config.allowedChannelIds.length > 0 &&
          !deps.config.allowedChannelIds.includes(targetChannelId)
        ) {
          return textResult(
            `CHANNEL_NOT_ALLOWED: target_channel_id ${targetChannelId} is not in ALLOWED_CHANNEL_IDS.`,
            true
          );
        }

        let modelProvider: string | null = null;
        let modelId: string | null = null;
        if (args.model !== undefined && args.model.trim() !== "") {
          const parsedModel = parseModelOverride(args.model, deps.providerRegistry);
          if (!parsedModel.ok) {
            return textResult(`INVALID_MODEL: ${redactSecrets(parsedModel.error)}`, true);
          }
          modelProvider = parsedModel.provider;
          modelId = parsedModel.modelId;
        }

        const rawName = args.name?.trim();
        const name =
          rawName && rawName.length > 0
            ? rawName
            : `reminder-${computeSlotKey(targetMs, timezone)}-${newBotId("rtn").slice(-6)}`;
        if (name.length > 64 || CONTROL_CHARS_RE.test(name)) {
          return textResult("Invalid reminder name: must be 1..64 non-control characters.", true);
        }
        if (deps.repo.getRoutineByName(name)) {
          return textResult(`REMINDER_EXISTS: A routine or reminder named '${name}' already exists.`, true);
        }

        const runAtIso = new Date(targetMs).toISOString();
        const createdByUserId =
          thread?.owner_user_id || deps.config.proactiveDmUserId || deps.config.allowedUserIds[0] || "system";

        const saved = deps.repo.createRoutine({
          name,
          cronExpr: "@once",
          timezone,
          prompt: args.prompt,
          targetChannelId,
          enabled: true,
          policy: "read_only",
          scheduleKind: "once",
          runAt: runAtIso,
          deliveryMode,
          silentIfNoop: false,
          respectQuietHours: false,
          modelProvider,
          modelId,
          thinkingLevel: args.thinking_level ?? null,
          missedPolicy: "catch_up_once",
          createdByUserId,
          nextRunAt: runAtIso,
          now: currentIso
        });

        await deps.onRoutinesChanged?.();
        const localTriggerTime = new Intl.DateTimeFormat("sv-SE", {
          timeZone: timezone,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hourCycle: "h23"
        }).format(new Date(targetMs));

        return textResult(
          JSON.stringify(
            redactJsonValue({
              action: "scheduled_once",
              local_trigger_time: `${localTriggerTime} (${timezone})`,
              routine: projectRoutineSummary(saved)
            }),
            null,
            2
          )
        );
      } catch (err) {
        if (context.abortSignal?.aborted) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        return textResult(redactSecrets(msg), true);
      }
    }
  });

  return [
    listRoutinesTool as ToolRegistration,
    scheduleRoutineTool as ToolRegistration,
    scheduleReminderTool as ToolRegistration,
    toggleRoutineTool as ToolRegistration,
    deleteRoutineTool as ToolRegistration
  ];
}
