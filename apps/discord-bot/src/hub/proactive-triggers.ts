import type {
  BoardMessage,
  BoardTopic,
  NativeEventView,
  NodeRecord,
  RunRecord,
  StreamFrame
} from "@ahub/contracts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness, RegistryReader, ToolRegistration } from "@earendil-works/pi-durable";
import type { BotStateRepo } from "../db/repo";
import {
  isChannelAllowedForProactive,
  isWithinQuietHours,
  parseSilentNoop,
  resolveProactiveOwnerUserId,
  type ProactiveMessengerPort
} from "../discord/proactive";
import { readAssistantAnswerText } from "../discord/renderer";
import { redactJsonValue, redactSecrets, wrapUntrustedHubOutput } from "../redact";
import type {
  BotConfig,
  HubAuthMode,
  HubClientPort,
  LoggerPort,
  ProactiveEventEnginePort,
  ProactiveEventEngineStatus,
  ProactiveEventSource,
  ProviderRegistryPort
} from "../types";

export const EVENT_REMOVED_TOOLS: readonly string[] = [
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

const EVENT_MAX_TURNS = 6;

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

function formatDayKey(ms: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date(ms));
  const map = new Map<string, string>();
  for (const p of parts) {
    map.set(p.type, p.value);
  }
  return `${map.get("year") ?? "0000"}-${map.get("month") ?? "00"}-${map.get("day") ?? "00"}`;
}

function resolveEventTargetChannelId(config: BotConfig): string | undefined {
  if (
    config.proactiveDefaultChannelId &&
    isChannelAllowedForProactive(config, config.proactiveDefaultChannelId)
  ) {
    return config.proactiveDefaultChannelId;
  }
  if (config.allowedChannelIds.length > 0) {
    return config.allowedChannelIds[0];
  }
  return undefined;
}

interface CandidateTrigger {
  readonly source: ProactiveEventSource;
  readonly dedupKey: string;
  readonly entityKey: string;
  readonly urgent: boolean;
  readonly threadTitle: string;
  readonly header: string;
  readonly prompt: string;
}

export interface CreateProactiveEventEngineDeps {
  readonly config: BotConfig;
  readonly authMode: HubAuthMode;
  readonly repo: BotStateRepo;
  readonly harness: Harness;
  readonly registry?: RegistryReader;
  readonly providerRegistry: ProviderRegistryPort;
  readonly hubClient: HubClientPort;
  readonly proactiveMessenger: ProactiveMessengerPort;
  readonly logger: LoggerPort;
  readonly nowMs?: () => number;
}

export function createProactiveEventEngine(
  deps: CreateProactiveEventEngineDeps
): ProactiveEventEnginePort {
  const nowMs = deps.nowMs ?? Date.now;
  const enabledSources: readonly ProactiveEventSource[] =
    deps.config.proactiveEventSources ?? [
      "run_failed",
      "run_needs_approval",
      "native_interaction_needed",
      "node_offline",
      "board_question"
    ];
  const sourceSet = new Set<ProactiveEventSource>(enabledSources);
  const enabled = Boolean(deps.config.proactiveEventsEnabled && deps.authMode.scope === "admin");
  const dailyCap = deps.config.maxProactiveEventsPerDay ?? 15;
  const maxConcurrency = deps.config.maxProactiveConcurrency ?? 2;
  const cooldownMs = (deps.config.proactiveEventCooldownSec ?? 300) * 1000;
  const offlineDebounceMs = (deps.config.proactiveNodeOfflineDebounceSec ?? 120) * 1000;

  let stopped = false;
  let watermarked = false;
  const knownNodeStatus = new Map<string, string>();
  const seenWatermarkRuns = new Set<string>();
  const seenWatermarkNativeEvents = new Set<string>();
  const offlineTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const activeRuns = new Set<Promise<void>>();

  const clearOfflineTimer = (nodeId: string): void => {
    const t = offlineTimers.get(nodeId);
    if (t) {
      clearTimeout(t);
      offlineTimers.delete(nodeId);
    }
  };

  const buildEventInstructions = (source: ProactiveEventSource): string =>
    [
      `You are triaging a real-time agent-hub event (${source}) in an autonomous proactive session.`,
      "You only have read-only hub inspection tools, memory_entries/memory_read/memory_append, read-only my-note tools, mynote_add_block, and assistant_memory_write.",
      "Do NOT attempt to resolve needs_approval runs or bypass sandboxing.",
      "Give a concise, thoughtful diagnosis and concrete next-step suggestion for the user so they can reply in this thread to take action.",
      "If after inspection you determine this event is transient, harmless, or not worth interrupting the user about, reply ONLY with `[[NO_NOTIFY]]` followed by a brief internal reason."
    ].join(" ");

  const admitAndDispatch = async (candidate: CandidateTrigger): Promise<void> => {
    if (stopped || !enabled || !sourceSet.has(candidate.source)) {
      return;
    }

    const currentMs = nowMs();
    const currentIso = new Date(currentMs).toISOString();
    const dayKey = formatDayKey(currentMs, deps.config.botTimezone);
    const targetChannelId = resolveEventTargetChannelId(deps.config);
    if (!targetChannelId) {
      deps.logger.warn("proactive_event_no_target_channel", {
        source: candidate.source,
        dedupKey: candidate.dedupKey
      });
      return;
    }

    if (
      !candidate.urgent &&
      isWithinQuietHours(currentMs, deps.config.quietHours, deps.config.botTimezone)
    ) {
      deps.repo.tryInsertProactiveEvent({
        dedupKey: candidate.dedupKey,
        source: candidate.source,
        entityKey: candidate.entityKey,
        dayKey,
        urgent: candidate.urgent,
        status: "suppressed",
        suppressReason: "quiet_hours",
        now: currentIso
      });
      return;
    }

    const sinceIso = new Date(currentMs - cooldownMs).toISOString();
    if (deps.repo.hasRecentEntityEvent(candidate.source, candidate.entityKey, sinceIso)) {
      deps.repo.tryInsertProactiveEvent({
        dedupKey: candidate.dedupKey,
        source: candidate.source,
        entityKey: candidate.entityKey,
        dayKey,
        urgent: candidate.urgent,
        status: "suppressed",
        suppressReason: "cooldown",
        now: currentIso
      });
      return;
    }

    if (deps.repo.countDailyProactiveEvents(dayKey) >= dailyCap) {
      deps.repo.tryInsertProactiveEvent({
        dedupKey: candidate.dedupKey,
        source: candidate.source,
        entityKey: candidate.entityKey,
        dayKey,
        urgent: candidate.urgent,
        status: "suppressed",
        suppressReason: "daily_cap",
        now: currentIso
      });
      return;
    }

    if (activeRuns.size >= maxConcurrency) {
      deps.repo.tryInsertProactiveEvent({
        dedupKey: candidate.dedupKey,
        source: candidate.source,
        entityKey: candidate.entityKey,
        dayKey,
        urgent: candidate.urgent,
        status: "suppressed",
        suppressReason: "concurrency_cap",
        now: currentIso
      });
      return;
    }

    const row = deps.repo.tryInsertProactiveEvent({
      dedupKey: candidate.dedupKey,
      source: candidate.source,
      entityKey: candidate.entityKey,
      dayKey,
      urgent: candidate.urgent,
      status: "running",
      now: currentIso
    });
    if (!row) {
      // Duplicate dedupKey already handled
      return;
    }

    const execPromise = (async () => {
      try {
        const modelSpec = deps.providerRegistry.resolveModelSpec(deps.config.proactiveEventModel);
        const thinkingLevel = deps.config.defaultThinkingLevel;
        const ownerUserId = resolveProactiveOwnerUserId(deps.config);

        const conversation = await deps.harness.createConversation(
          {
            ownership: { kind: "ownerless" },
            agent: {
              model: modelSpec,
              thinkingLevel,
              tools: { remove: buildRemovedTools(EVENT_REMOVED_TOOLS, deps.registry) },
              instructions: buildEventInstructions(candidate.source),
              maxTurns: EVENT_MAX_TURNS
            }
          },
          BACKGROUND_CONTEXT
        );

        if (stopped) {
          deps.repo.finishProactiveEvent({
            id: row.id,
            status: "suppressed",
            suppressReason: "shutdown",
            piConversationId: String(conversation.id),
            now: new Date(nowMs()).toISOString()
          });
          return;
        }

        deps.repo.createEventThread({
          proactiveEventId: row.id,
          targetChannelId,
          piConversationId: String(conversation.id),
          ownerUserId,
          source: candidate.source,
          modelProvider: modelSpec.provider,
          modelId: modelSpec.modelId,
          thinkingLevel,
          now: currentIso
        });

        const submission = await conversation.submit(
          {
            type: "input",
            content: candidate.prompt,
            requestId: `proactive:${row.id}`
          },
          BACKGROUND_CONTEXT
        );

        const settled = await submission.wait(BACKGROUND_CONTEXT);
        const finishedIso = new Date(nowMs()).toISOString();
        if (stopped) {
          return;
        }

        if (settled.status !== "done" || settled.answer === undefined) {
          const detail =
            typeof settled.detail === "string" && settled.detail ? `: ${settled.detail}` : "";
          deps.repo.finishProactiveEvent({
            id: row.id,
            status: "failed",
            piConversationId: String(conversation.id),
            errorMessage: redactSecrets(`Event triage ended (${settled.reason}${detail})`),
            now: finishedIso
          });
          return;
        }

        const rawAnswer = await readAssistantAnswerText(
          conversation,
          settled.answer,
          BACKGROUND_CONTEXT
        );
        const silent = parseSilentNoop(rawAnswer);
        if (silent.silent) {
          deps.repo.finishProactiveEvent({
            id: row.id,
            status: "silent",
            suppressReason: silent.reason || "model_noop",
            piConversationId: String(conversation.id),
            now: finishedIso
          });
          return;
        }

        const delivered = await deps.proactiveMessenger.deliver({
          piConversationId: String(conversation.id),
          deliveryMode: "thread",
          targetChannelId,
          ownerUserId,
          threadTitle: candidate.threadTitle,
          header: candidate.header,
          bodyText: redactSecrets(rawAnswer).trim() || "（无文本输出）",
          sourceId: row.id
        });

        if (!delivered.ok) {
          deps.repo.finishProactiveEvent({
            id: row.id,
            status: "failed",
            piConversationId: String(conversation.id),
            errorMessage: delivered.errorMessage,
            now: finishedIso
          });
          return;
        }

        deps.repo.finishProactiveEvent({
          id: row.id,
          status: "notified",
          piConversationId: String(conversation.id),
          discordChannelId: delivered.discordChannelId,
          discordMessageId: delivered.discordMessageId,
          now: finishedIso
        });
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        deps.logger.warn("proactive_event_execution_failed", {
          eventId: row.id,
          source: candidate.source,
          error: msg
        });
        deps.repo.finishProactiveEvent({
          id: row.id,
          status: "failed",
          errorMessage: msg,
          now: new Date(nowMs()).toISOString()
        });
      }
    })();

    activeRuns.add(execPromise);
    void execPromise.finally(() => {
      activeRuns.delete(execPromise);
    });
  };

  const handleSnapshot = (
    nodes: readonly NodeRecord[] | undefined,
    runs: readonly RunRecord[] | undefined,
    nativeEvents: readonly NativeEventView[] | undefined
  ): void => {
    for (const n of nodes ?? []) {
      knownNodeStatus.set(n.id, n.status);
      if (n.status === "online") {
        clearOfflineTimer(n.id);
      }
    }
    for (const r of runs ?? []) {
      if (r.status === "failed" || r.status === "needs_approval") {
        seenWatermarkRuns.add(r.id);
      }
    }
    for (const ev of nativeEvents ?? []) {
      if (ev.event_kind === "interaction_needed" && ev.attention_state === "open" && !ev.ack_at) {
        seenWatermarkNativeEvents.add(ev.id);
      }
    }
    watermarked = true;
  };

  const handleRunUpdated = (run: RunRecord): void => {
    if (run.depth >= 1) return;
    if (seenWatermarkRuns.has(run.id)) return;
    if (deps.repo.getRunWatch(run.id)) return;
    const srcLabel = run.labels?.["discord.source"];
    if (srcLabel === "assistant" || srcLabel === "routine") return;

    if (run.status !== "failed" && run.status !== "needs_approval") return;

    const source: ProactiveEventSource =
      run.status === "needs_approval" ? "run_needs_approval" : "run_failed";
    if (!sourceSet.has(source)) return;

    const webUrl = `${deps.config.ahubUrl.replace(/\/+$/, "")}/?run=${encodeURIComponent(run.id)}`;
    const wrapped = wrapUntrustedHubOutput({
      source: "run.updated",
      id: run.id,
      content: JSON.stringify(
        redactJsonValue({
          id: run.id,
          thread_id: run.thread_id,
          node_id: run.node_id,
          workdir: run.workdir,
          agent: run.agent,
          status: run.status,
          error_code: run.error_code,
          error_message: run.error_message,
          summary: run.summary,
          output_preview: run.output_preview
        }),
        null,
        2
      )
    });

    const prompt =
      source === "run_needs_approval"
        ? `远端任务 \`${run.id}\` 在节点 \`${run.node_id}\` 进入 \`needs_approval\` 等待人工放行。\nWeb: ${webUrl}\n请用 ` +
          `\`get_run_detail\` / \`get_run_events\` 快速了解上下文，向用户说明卡在哪里、风险点以及人工放行入口。\n${wrapped}`
        : `远端任务 \`${run.id}\` 在节点 \`${run.node_id}\` 执行失败。\nWeb: ${webUrl}\n请用 ` +
          `\`get_run_detail\` / \`get_run_events\`（必要时结合 \`memory_entries\`）快速分析根因与建议下一步。\n${wrapped}`;

    void admitAndDispatch({
      source,
      dedupKey: `${source}:${run.id}:${run.status}`,
      entityKey: `${run.node_id}:${run.workdir}`,
      urgent: source === "run_needs_approval",
      threadTitle:
        source === "run_needs_approval"
          ? `待审批: ${run.node_id} (${run.agent})`
          : `任务失败: ${run.node_id} (${run.agent})`,
      header:
        source === "run_needs_approval"
          ? `[事件提醒 · 任务待审批] \`${run.id}\``
          : `[事件提醒 · 任务失败] \`${run.id}\``,
      prompt
    });
  };

  const handleNativeEventUpserted = (event: NativeEventView): void => {
    if (seenWatermarkNativeEvents.has(event.id)) return;
    if (event.event_kind !== "interaction_needed" || event.attention_state !== "open" || event.ack_at) {
      return;
    }
    if (!sourceSet.has("native_interaction_needed")) return;

    const wrapped = wrapUntrustedHubOutput({
      source: "native_event.upserted",
      id: event.id,
      content: JSON.stringify(
        redactJsonValue({
          id: event.id,
          event_id: event.event_id,
          node_id: event.node_id,
          agent: event.agent,
          workdir: event.workdir,
          title: event.title,
          summary: event.summary,
          created_at: event.created_at
        }),
        null,
        2
      )
    });

    void admitAndDispatch({
      source: "native_interaction_needed",
      dedupKey: `native_interaction_needed:${event.id}`,
      entityKey: `${event.node_id}:${event.native_session_id || event.workdir}`,
      urgent: true,
      threadTitle: `本机卡点: ${event.node_id} (${event.agent})`,
      header: `[事件提醒 · 本机 Agent 等待交互] \`${event.node_id}\` · \`${event.agent}\``,
      prompt: `节点 \`${event.node_id}\` 上的本机原生 Agent \`${event.agent}\` 上报了 \`interaction_needed\`，请向用户简要转述卡点与可选处理建议。\n${wrapped}`
    });
  };

  const handleNodeStatus = (node: NodeRecord): void => {
    const prev = knownNodeStatus.get(node.id);
    knownNodeStatus.set(node.id, node.status);

    if (node.status === "online") {
      clearOfflineTimer(node.id);
      return;
    }

    if (node.status !== "offline" || !sourceSet.has("node_offline")) {
      return;
    }

    // Only debounce transition from non-offline (or post-watermark new offline event)
    if (prev === "offline" || (!watermarked && prev === undefined)) {
      return;
    }

    clearOfflineTimer(node.id);
    const offlineAtMs = nowMs();
    const timer = setTimeout(() => {
      offlineTimers.delete(node.id);
      if (stopped) return;
      if (knownNodeStatus.get(node.id) !== "offline") return;

      void (async () => {
        try {
          const liveNodes = await deps.hubClient.listNodes();
          const current = liveNodes.find((n) => n.id === node.id);
          if (current && current.status === "online") {
            knownNodeStatus.set(node.id, "online");
            return;
          }
        } catch {
          // Proceed based on observed WS state if REST check fails transiently
        }

        const slotWindow = Math.floor(offlineAtMs / Math.max(60_000, cooldownMs));
        const wrapped = wrapUntrustedHubOutput({
          source: "node.status",
          id: node.id,
          content: JSON.stringify(
            redactJsonValue({
              id: node.id,
              display_name: node.display_name,
              status: "offline",
              last_seen_at: node.last_seen_at
            }),
            null,
            2
          )
        });
        await admitAndDispatch({
          source: "node_offline",
          dedupKey: `node_offline:${node.id}:${slotWindow}`,
          entityKey: node.id,
          urgent: false,
          threadTitle: `节点离线: ${node.display_name || node.id}`,
          header: `[事件提醒 · 节点持续离线] \`${node.id}\``,
          prompt: `节点 \`${node.id}\` 已持续离线超过 ${Math.round(offlineDebounceMs / 1000)} 秒，请检查最近该节点是否有相关运行记录并向用户简报。\n${wrapped}`
        });
      })();
    }, offlineDebounceMs);
    timer.unref?.();
    offlineTimers.set(node.id, timer);
  };

  const handleBoardMessageCreated = (message: BoardMessage, topic?: BoardTopic): void => {
    if (message.kind !== "question" || message.question_state !== "open") {
      return;
    }
    if (!sourceSet.has("board_question")) return;

    const wrapped = wrapUntrustedHubOutput({
      source: "board.message_created",
      id: message.id,
      content: JSON.stringify(
        redactJsonValue({
          message_id: message.id,
          topic_id: message.topic_id,
          channel: message.channel,
          actor_profile: message.actor_profile,
          source_node: message.source_node,
          text_md: message.text_md,
          question_options: message.question_options,
          topic_title: topic?.title ?? null
        }),
        null,
        2
      )
    });

    void admitAndDispatch({
      source: "board_question",
      dedupKey: `board_question:${message.id}`,
      entityKey: message.topic_id,
      urgent: true,
      threadTitle: `协作提问: ${topic?.title || message.channel}`,
      header: `[事件提醒 · 协作板提问] \`${message.channel}\``,
      prompt: `远端协作节点发起了阻塞提问，请基于以下消息内容为用户总结问题、选项与你的建议。\n${wrapped}`
    });
  };

  return {
    handleStreamFrame(frame: StreamFrame): void {
      if (stopped || !enabled) return;

      switch (frame.type) {
        case "snapshot":
          handleSnapshot(frame.nodes, frame.runs, frame.native_events);
          break;
        case "run.updated":
          handleRunUpdated(frame.run);
          break;
        case "native_event.upserted":
          handleNativeEventUpserted(frame.event);
          break;
        case "node.status":
          handleNodeStatus(frame.node);
          break;
        case "board.message_created":
          handleBoardMessageCreated(frame.message, frame.topic);
          break;
        default:
          break;
      }
    },

    async stop(): Promise<void> {
      stopped = true;
      for (const timer of offlineTimers.values()) {
        clearTimeout(timer);
      }
      offlineTimers.clear();
      if (activeRuns.size > 0) {
        await Promise.allSettled([...activeRuns]);
      }
    },

    status(): ProactiveEventEngineStatus {
      const dayKey = formatDayKey(nowMs(), deps.config.botTimezone);
      return {
        enabled,
        activeCount: activeRuns.size,
        todayNotified: deps.repo.countDailyProactiveEvents(dayKey),
        dailyCap,
        sources: enabledSources
      };
    }
  };
}
