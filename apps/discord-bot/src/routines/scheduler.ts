import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness, RegistryReader, ToolRegistration } from "@earendil-works/pi-durable";
import { Cron } from "croner";
import type { BotStateRepo } from "../db/repo";
import {
  createProactiveMessenger,
  isWithinQuietHours,
  parseSilentNoop,
  type ProactiveMessengerPort
} from "../discord/proactive";
import {
  readAssistantAnswerText,
  SAFE_ALLOWED_MENTIONS,
  type DiscordSendTarget
} from "../discord/renderer";
import { redactSecrets } from "../redact";
import type {
  BotConfig,
  LoggerPort,
  ProviderRegistryPort,
  RoutineRow,
  RoutineSchedulerPort
} from "../types";

export const ROUTINE_TICK_INTERVAL_MS = 15_000;
export const MIN_ROUTINE_INTERVAL_MS = 300_000;
export const OVERDUE_GRACE_MS = 5 * 60_000;
export const STALE_RUNNING_TIMEOUT_MS = 30 * 60_000;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

export const READ_ONLY_REMOVED_TOOLS: readonly string[] = [
  "dispatch_run",
  "cancel_run",
  "fork_thread",
  "ack_native_event",
  "memory_write",
  "mynote_append_block",
  "mynote_update_block",
  "mynote_delete_block",
  "mynote_ext_run",
  "schedule_routine",
  "schedule_reminder",
  "toggle_routine",
  "delete_routine"
];

export const PINNED_DISPATCH_REMOVED_TOOLS: readonly string[] = [
  "cancel_run",
  "fork_thread",
  "ack_native_event",
  "memory_write",
  "mynote_append_block",
  "mynote_update_block",
  "mynote_delete_block",
  "mynote_ext_run",
  "schedule_routine",
  "schedule_reminder",
  "toggle_routine",
  "delete_routine"
];

export function validateCronSchedule(
  cronExpr: string,
  timezone: string,
  nowMs = Date.now()
): { readonly nextRunAt: string } {
  const trimmedExpr = cronExpr.trim();
  if (!trimmedExpr || CONTROL_CHARS_RE.test(trimmedExpr)) {
    throw new Error("Cron expression must be a non-empty string without control characters.");
  }

  const trimmedTz = timezone.trim();
  if (!trimmedTz || CONTROL_CHARS_RE.test(trimmedTz)) {
    throw new Error("Timezone must be a non-empty IANA timezone without control characters.");
  }

  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmedTz });
  } catch {
    throw new Error(`Invalid IANA timezone "${trimmedTz}".`);
  }

  let job: Cron;
  try {
    job = new Cron(trimmedExpr, { timezone: trimmedTz, paused: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid cron expression "${trimmedExpr}": ${msg}`);
  }

  if (!job.getPattern()) {
    throw new Error(`Invalid cron expression "${trimmedExpr}": expected a recurring cron pattern.`);
  }

  const runs = job.nextRuns(10, new Date(nowMs));
  if (runs.length < 2) {
    throw new Error(`Cron expression "${trimmedExpr}" must produce recurring runs.`);
  }

  for (let i = 1; i < runs.length; i++) {
    const intervalMs = runs[i]!.getTime() - runs[i - 1]!.getTime();
    if (intervalMs < MIN_ROUTINE_INTERVAL_MS) {
      throw new Error(
        `Cron interval must be at least 5 minutes (>= ${MIN_ROUTINE_INTERVAL_MS}ms); got ${intervalMs}ms.`
      );
    }
  }

  return { nextRunAt: runs[0]!.toISOString() };
}

export function computeSlotKey(dateMs: number, timezone: string): string {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  });
  const parts = formatter.formatToParts(new Date(dateMs));
  const map = new Map<string, string>();
  for (const part of parts) {
    map.set(part.type, part.value);
  }
  const year = map.get("year") ?? "0000";
  const month = map.get("month") ?? "00";
  const day = map.get("day") ?? "00";
  const hour = map.get("hour") ?? "00";
  const minute = map.get("minute") ?? "00";
  return `${year}${month}${day}T${hour}${minute}`;
}

function buildRemovedTools(
  toolNames: readonly string[],
  registry?: RegistryReader
): ToolRegistration[] {
  const byName = new Map<string, ToolRegistration>();
  if (registry) {
    for (const entry of registry.snapshot().tools()) {
      byName.set(entry.tool.name, entry.tool);
    }
  }
  return toolNames.map((name) => byName.get(name) ?? ({ name } as ToolRegistration));
}

function buildRoutineInstructions(routine: RoutineRow, slotKey: string): string {
  const silentRule = routine.silent_if_noop
    ? "If there is nothing actionable, unusual, or worth interrupting the user about, reply ONLY with `[[NO_NOTIFY]]` followed by a brief internal reason so Discord stays quiet. You may still update your private notebook via `assistant_memory_write` before replying `[[NO_NOTIFY]]`."
    : "Summarize your message concisely and naturally for Discord.";
  if (routine.schedule_kind === "once") {
    return [
      `You are delivering a scheduled one-shot reminder "${routine.name}" (slot ${slotKey}).`,
      "You only have read-only hub tools, memory tools, my-note read tools, `mynote_add_block`, and `assistant_memory_write`.",
      "Deliver the reminder clearly and helpfully so the user can reply in this conversation if they want to follow up.",
      silentRule
    ].join(" ");
  }
  if (routine.policy === "pinned_dispatch") {
    return [
      `You are executing scheduled routine "${routine.name}" (slot ${slotKey}) under policy "pinned_dispatch".`,
      `You may ONLY invoke dispatch_run with node_id="${routine.pinned_node_id}", workdir="${routine.pinned_workdir}", agent="${routine.pinned_agent}", sandbox=true.`,
      "All other write/mutation tools are disabled.",
      silentRule
    ].join(" ");
  }
  return [
    `You are executing scheduled routine "${routine.name}" (slot ${slotKey}) under policy "read_only".`,
    "You only have read-only hub tools, memory_entries, memory_read, memory_append, read-only mynote tools, mynote_add_block, and assistant_memory_write. Do not attempt remote writes or dispatches.",
    silentRule
  ].join(" ");
}

function isTargetChannelAllowed(config: BotConfig, channelId: string): boolean {
  if (config.allowedChannelIds.length === 0) {
    return true;
  }
  return config.allowedChannelIds.includes(channelId);
}

export interface CreateRoutineSchedulerDeps {
  readonly config: BotConfig;
  readonly repo: BotStateRepo;
  readonly harness: Harness;
  readonly registry?: RegistryReader;
  readonly providerRegistry: ProviderRegistryPort;
  readonly resolveChannel: (channelId: string) => Promise<DiscordSendTarget | null>;
  readonly proactiveMessenger?: ProactiveMessengerPort;
  readonly logger: LoggerPort;
  readonly nowMs?: () => number;
  readonly tickIntervalMs?: number;
}

export interface RoutineSchedulerHandle extends RoutineSchedulerPort {
  runTick(): Promise<void>;
}

export function createRoutineScheduler(
  deps: CreateRoutineSchedulerDeps
): RoutineSchedulerHandle {
  const nowMs = deps.nowMs ?? Date.now;
  const tickIntervalMs = deps.tickIntervalMs ?? ROUTINE_TICK_INTERVAL_MS;
  const proactiveMessenger =
    deps.proactiveMessenger ??
    createProactiveMessenger({
      config: deps.config,
      repo: deps.repo,
      resolveChannel: deps.resolveChannel,
      logger: deps.logger
    });

  let started = false;
  let stopped = false;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let cachedRoutines: RoutineRow[] = deps.repo.listRoutines();
  const activeTickPromises = new Set<Promise<void>>();
  const activeExecutionPromises = new Set<Promise<void>>();

  const refreshCache = (): void => {
    cachedRoutines = deps.repo.listRoutines();
  };

  const ensureNextRunInitialized = (currentMs: number, currentIso: string): void => {
    const enabledRoutines = deps.repo.listRoutines({ enabledOnly: true });
    for (const routine of enabledRoutines) {
      if (routine.schedule_kind === "cron" && routine.next_run_at === null) {
        try {
          const { nextRunAt } = validateCronSchedule(
            routine.cron_expr,
            routine.timezone,
            currentMs
          );
          deps.repo.advanceRoutineNextRun(routine.id, nextRunAt, currentIso);
        } catch (err) {
          deps.logger.error("routine_init_next_run_failed", {
            routineId: routine.id,
            error: redactSecrets(err instanceof Error ? err.message : String(err))
          });
        }
      }
    }
  };

  const deliverRoutineFailureNotice = async (
    routine: RoutineRow,
    slotKey: string,
    errorMessage: string
  ): Promise<string | null> => {
    if (!isTargetChannelAllowed(deps.config, routine.target_channel_id)) {
      return null;
    }
    try {
      const channel = await deps.resolveChannel(routine.target_channel_id);
      if (!channel) return null;
      const header = `[Routine: ${redactSecrets(routine.name)} · ${slotKey}]`;
      const sent = await channel.send({
        content: redactSecrets(`${header}\n定时任务执行失败：${errorMessage}`).slice(0, 1900),
        allowedMentions: SAFE_ALLOWED_MENTIONS
      });
      return sent.id;
    } catch (err) {
      deps.logger.warn("routine_failure_notify_error", {
        routineId: routine.id,
        error: redactSecrets(err instanceof Error ? err.message : String(err))
      });
      return null;
    }
  };

  const executeRoutineRun = async (params: {
    readonly routine: RoutineRow;
    readonly routineRunId: string;
    readonly slotKey: string;
    readonly conversation: Awaited<ReturnType<Harness["createConversation"]>>;
  }): Promise<void> => {
    const { routine, routineRunId, slotKey, conversation } = params;
    let submissionId: string | null = null;

    try {
      const submission = await conversation.submit(
        {
          type: "input",
          content: routine.prompt,
          requestId: `routine:${routine.id}:${slotKey}`
        },
        BACKGROUND_CONTEXT
      );
      submissionId = String(submission.id);

      const settled = await submission.wait(BACKGROUND_CONTEXT);
      if (stopped) {
        return;
      }

      const finishedIso = new Date(nowMs()).toISOString();
      if (settled.status !== "done" || settled.answer === undefined) {
        const detail =
          typeof settled.detail === "string" && settled.detail ? `: ${settled.detail}` : "";
        const errMsg = redactSecrets(
          `Routine turn ended (${settled.reason}${detail})`
        );
        const msgId = await deliverRoutineFailureNotice(routine, slotKey, errMsg);
        deps.repo.finishRoutineRun({
          routineRunId,
          routineId: routine.id,
          status: "failed",
          piSubmissionId: submissionId,
          discordMessageId: msgId,
          errorMessage: errMsg,
          now: finishedIso
        });
        refreshCache();
        return;
      }

      const rawAnswer = await readAssistantAnswerText(
        conversation,
        settled.answer,
        BACKGROUND_CONTEXT
      );

      if (routine.silent_if_noop) {
        const silent = parseSilentNoop(rawAnswer);
        if (silent.silent) {
          deps.logger.info("routine_silent_noop", {
            routineId: routine.id,
            slotKey,
            reason: silent.reason
          });
          deps.repo.finishRoutineRun({
            routineRunId,
            routineId: routine.id,
            status: "ok",
            piSubmissionId: submissionId,
            discordMessageId: null,
            errorMessage: "SILENT_NOOP",
            now: finishedIso
          });
          refreshCache();
          return;
        }
      }

      if (routine.delivery_mode !== "dm" && !isTargetChannelAllowed(deps.config, routine.target_channel_id)) {
        const errMsg = `CHANNEL_NOT_ALLOWED: target_channel_id ${routine.target_channel_id} is not in ALLOWED_CHANNEL_IDS.`;
        deps.logger.warn("routine_target_channel_blocked", {
          routineId: routine.id,
          channelId: routine.target_channel_id
        });
        deps.repo.finishRoutineRun({
          routineRunId,
          routineId: routine.id,
          status: "failed",
          piSubmissionId: submissionId,
          errorMessage: errMsg,
          now: finishedIso
        });
        refreshCache();
        return;
      }

      const bodyText = redactSecrets(rawAnswer).trim() || "（无文本输出）";
      const header =
        routine.schedule_kind === "once"
          ? `[提醒: ${redactSecrets(routine.name)}]`
          : `[Routine: ${redactSecrets(routine.name)} · ${slotKey}]`;

      const delivered = await proactiveMessenger.deliver({
        piConversationId: String(conversation.id),
        deliveryMode: routine.delivery_mode,
        targetChannelId: routine.target_channel_id,
        ownerUserId: routine.created_by_user_id,
        threadTitle:
          routine.schedule_kind === "once"
            ? `提醒: ${routine.name}`
            : `巡检: ${routine.name} (${slotKey})`,
        header,
        bodyText,
        sourceId: routineRunId
      });

      if (!delivered.ok) {
        deps.logger.warn("routine_delivery_failed", {
          routineId: routine.id,
          channelId: routine.target_channel_id,
          errorCode: delivered.errorCode
        });
        deps.repo.finishRoutineRun({
          routineRunId,
          routineId: routine.id,
          status: "failed",
          piSubmissionId: submissionId,
          errorMessage: delivered.errorMessage,
          now: finishedIso
        });
        refreshCache();
        return;
      }

      deps.repo.finishRoutineRun({
        routineRunId,
        routineId: routine.id,
        status: "ok",
        piSubmissionId: submissionId,
        discordMessageId: delivered.discordMessageId,
        now: finishedIso
      });
      refreshCache();
    } catch (err) {
      if (stopped) {
        return;
      }
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      deps.logger.error("routine_execution_failed", {
        routineId: routine.id,
        routineRunId,
        slotKey,
        error: errMsg
      });
      const msgId = await deliverRoutineFailureNotice(routine, slotKey, errMsg);
      deps.repo.finishRoutineRun({
        routineRunId,
        routineId: routine.id,
        status: "failed",
        piSubmissionId: submissionId,
        discordMessageId: msgId,
        errorMessage: errMsg,
        now: new Date(nowMs()).toISOString()
      });
      refreshCache();
    }
  };

  const processDueRoutine = async (
    routine: RoutineRow,
    currentMs: number,
    currentIso: string,
    scheduledExecutions: Promise<void>[]
  ): Promise<void> => {
    if (stopped || !routine.enabled || !routine.next_run_at) {
      return;
    }

    const nextRunAtMs = Date.parse(routine.next_run_at);
    if (!Number.isFinite(nextRunAtMs) || nextRunAtMs > currentMs) {
      return;
    }

    let futureNextRunAt: string | null = null;
    let slotKey: string;

    if (routine.schedule_kind === "once") {
      if (routine.respect_quiet_hours && isWithinQuietHours(currentMs, deps.config.quietHours, routine.timezone)) {
        deps.logger.info("reminder_delayed_for_quiet_hours", { routineId: routine.id });
        return;
      }
      slotKey = `once:${computeSlotKey(nextRunAtMs, routine.timezone)}`;
    } else {
      try {
        futureNextRunAt = validateCronSchedule(
          routine.cron_expr,
          routine.timezone,
          currentMs
        ).nextRunAt;
      } catch (err) {
        deps.logger.error("routine_invalid_schedule_in_db", {
          routineId: routine.id,
          error: redactSecrets(err instanceof Error ? err.message : String(err))
        });
        return;
      }

      if (routine.respect_quiet_hours && isWithinQuietHours(currentMs, deps.config.quietHours, routine.timezone)) {
        deps.repo.advanceRoutineNextRun(routine.id, futureNextRunAt, currentIso);
        deps.logger.info("routine_quiet_hours_skipped", {
          routineId: routine.id,
          nextRunAt: futureNextRunAt
        });
        return;
      }

      const overdueMs = currentMs - nextRunAtMs;
      if (overdueMs > OVERDUE_GRACE_MS) {
        if (routine.missed_policy === "skip") {
          deps.repo.advanceRoutineNextRun(routine.id, futureNextRunAt, currentIso);
          deps.logger.info("routine_overdue_skipped", {
            routineId: routine.id,
            missedNextRunAt: routine.next_run_at,
            nextRunAt: futureNextRunAt
          });
          return;
        }
        slotKey = computeSlotKey(currentMs, routine.timezone);
      } else {
        slotKey = computeSlotKey(nextRunAtMs, routine.timezone);
      }
    }

    const modelSpec = deps.providerRegistry.resolveModelSpec(
      routine.model_provider && routine.model_id
        ? { provider: routine.model_provider, modelId: routine.model_id }
        : undefined
    );
    const thinkingLevel = routine.thinking_level ?? deps.config.defaultThinkingLevel;
    const removedNames =
      routine.policy === "pinned_dispatch"
        ? PINNED_DISPATCH_REMOVED_TOOLS
        : READ_ONLY_REMOVED_TOOLS;

    const conversation = await deps.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: modelSpec,
          thinkingLevel,
          tools: { remove: buildRemovedTools(removedNames, deps.registry) },
          instructions: buildRoutineInstructions(routine, slotKey)
        }
      },
      BACKGROUND_CONTEXT
    );

    if (stopped) {
      return;
    }

    const claim = deps.repo.tryClaimRoutineSlot({
      routineId: routine.id,
      slotKey,
      piConversationId: String(conversation.id),
      nextRunAt: futureNextRunAt,
      now: currentIso,
      staleRunningTimeoutMs: STALE_RUNNING_TIMEOUT_MS
    });

    if (!claim.claimed) {
      deps.logger.info("routine_slot_not_claimed", {
        routineId: routine.id,
        slotKey,
        reason: claim.reason
      });
      return;
    }

    deps.repo.createRoutineThread({
      routineId: routine.id,
      slotKey,
      targetChannelId: routine.target_channel_id,
      piConversationId: String(conversation.id),
      ownerUserId: routine.created_by_user_id,
      proactiveSource: routine.schedule_kind === "once" ? "reminder" : "routine",
      modelProvider: modelSpec.provider,
      modelId: modelSpec.modelId,
      thinkingLevel,
      now: currentIso
    });

    const execPromise = executeRoutineRun({
      routine,
      routineRunId: claim.routineRun.id,
      slotKey,
      conversation
    });
    activeExecutionPromises.add(execPromise);
    void execPromise.finally(() => {
      activeExecutionPromises.delete(execPromise);
    });
    scheduledExecutions.push(execPromise);
  };

  const runTickInternal = async (awaitExecutions: boolean): Promise<void> => {
    if (stopped) return;
    const scheduledExecutions: Promise<void>[] = [];

    const tickPromise = (async () => {
      const currentMs = nowMs();
      const currentIso = new Date(currentMs).toISOString();

      ensureNextRunInitialized(currentMs, currentIso);
      const dueRoutines = deps.repo.listDueRoutines(currentIso);

      for (const routine of dueRoutines) {
        if (stopped) break;
        try {
          await processDueRoutine(routine, currentMs, currentIso, scheduledExecutions);
        } catch (err) {
          deps.logger.error("routine_tick_error", {
            routineId: routine.id,
            error: redactSecrets(err instanceof Error ? err.message : String(err))
          });
        }
      }

      refreshCache();
    })();

    activeTickPromises.add(tickPromise);
    try {
      await tickPromise;
    } finally {
      activeTickPromises.delete(tickPromise);
    }

    if (awaitExecutions && scheduledExecutions.length > 0) {
      await Promise.allSettled(scheduledExecutions);
    }
  };

  return {
    async start() {
      if (started && !stopped) return;
      stopped = false;
      started = true;

      await runTickInternal(false);

      if (!stopped && tickTimer === null) {
        tickTimer = setInterval(() => {
          void runTickInternal(false).catch((err) => {
            deps.logger.error("routine_interval_tick_failed", {
              error: redactSecrets(err instanceof Error ? err.message : String(err))
            });
          });
        }, tickIntervalMs);
        tickTimer.unref?.();
      }
    },

    async stop() {
      stopped = true;
      started = false;
      if (tickTimer !== null) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
      if (activeTickPromises.size > 0) {
        await Promise.allSettled([...activeTickPromises]);
      }
    },

    async reload() {
      const currentMs = nowMs();
      const currentIso = new Date(currentMs).toISOString();
      ensureNextRunInitialized(currentMs, currentIso);
      refreshCache();
    },

    validateSchedule(cronExpr, timezone) {
      return validateCronSchedule(cronExpr, timezone, nowMs());
    },

    listRoutines() {
      return [...cachedRoutines];
    },

    status() {
      return {
        activeExecutions: activeExecutionPromises.size
      };
    },

    async runTick() {
      await runTickInternal(true);
    }
  };
}
