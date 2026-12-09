import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  LiveDoc,
  type Conversation,
  type ConversationId,
  type Harness,
  type LiveState
} from "@earendil-works/pi-durable";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  SlashCommandBuilder,
  type SlashCommandSubcommandsOnlyBuilder
} from "discord.js";
import type { BotStateRepo } from "../db/repo";
import { redactSecrets } from "../redact";
import type {
  BotConfig,
  HubClientPort,
  HubStreamPort,
  LoggerPort,
  MemctlBridgePort,
  MynoteBridgePort,
  PersonaStorePort,
  ProactiveEventEnginePort,
  ProviderRegistryPort,
  RoutineSchedulerPort,
  RoutineSyncPort,
  ThinkingLevel
} from "../types";
import { encodeCustomId } from "./custom-id";
import {
  DISCORD_CHUNK_MAX_CHARS,
  SAFE_ALLOWED_MENTIONS,
  splitMarkdownChunks,
  type DiscordEditableMessage,
  type DiscordSendTarget
} from "./renderer";

const execFileAsync = promisify(execFile);

const VALID_THINKING_LEVELS: ReadonlySet<ThinkingLevel> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
]);

export type BangCommand =
  | { readonly name: "status" }
  | { readonly name: "model"; readonly spec?: string; readonly effort?: string }
  | { readonly name: "stop"; readonly cancelRemote: boolean }
  | { readonly name: "reset" }
  | { readonly name: "routines"; readonly action?: "list" | "sync" | "init" }
  | { readonly name: "mem-sync" }
  | { readonly name: "note-sync" }
  | { readonly name: "persona"; readonly action: "status" | "refresh" | "init" };

export interface CommandOutput {
  readonly content: string;
  readonly components?: readonly ActionRowBuilder<ButtonBuilder>[];
}

export type CommandReplyChannel = DiscordSendTarget;

export interface SlashInteractionLike {
  readonly commandName: string;
  readonly channelId: string;
  readonly user: { readonly id: string };
  readonly deferred?: boolean;
  readonly replied?: boolean;
  readonly options: {
    getSubcommand(required?: boolean): string;
    getString(name: string, required?: boolean): string | null;
    getBoolean(name: string, required?: boolean): boolean | null;
  };
  reply(options: {
    readonly content: string;
    readonly allowedMentions: { readonly parse: readonly string[] };
    readonly components?: readonly ActionRowBuilder<ButtonBuilder>[];
    readonly flags?: number;
  }): Promise<unknown>;
  deferReply?(options?: { readonly flags?: number }): Promise<unknown>;
  editReply?(options: {
    readonly content: string;
    readonly allowedMentions: { readonly parse: readonly string[] };
    readonly components?: readonly ActionRowBuilder<ButtonBuilder>[];
  }): Promise<unknown>;
}

export interface ButtonInteractionLike {
  readonly customId: string;
  readonly channelId: string;
  readonly user: { readonly id: string };
  reply(options: {
    readonly content: string;
    readonly allowedMentions: { readonly parse: readonly string[] };
    readonly flags?: number;
  }): Promise<unknown>;
  update(options: {
    readonly content?: string;
    readonly allowedMentions: { readonly parse: readonly string[] };
    readonly components?: readonly ActionRowBuilder<ButtonBuilder>[];
  }): Promise<unknown>;
}

export interface CommandHandlerDeps {
  readonly config: BotConfig;
  readonly repo: BotStateRepo;
  readonly harness: Harness;
  readonly providerRegistry: ProviderRegistryPort;
  readonly logger: LoggerPort;
  readonly hubClient?: HubClientPort;
  readonly hubStream?: HubStreamPort;
  readonly memctl?: MemctlBridgePort;
  readonly mynote?: MynoteBridgePort;
  readonly personaStore?: PersonaStorePort;
  readonly proactiveEventEngine?: ProactiveEventEnginePort;
  readonly routineScheduler?: RoutineSchedulerPort;
  readonly routineSync?: RoutineSyncPort;
}

export function buildAssistantSlashCommand(): SlashCommandSubcommandsOnlyBuilder {
  const builder = new SlashCommandBuilder()
    .setName("assistant")
    .setDescription("Manage ahub-assistant thread, model, routines, and memory")
    .addSubcommand((sub) =>
      sub.setName("status").setDescription("Show current thread, model, run watches, and connection status")
    )
    .addSubcommand((sub) =>
      sub
        .setName("model")
        .setDescription("List available models or switch the current thread model/effort")
        .addStringOption((opt) =>
          opt
            .setName("spec")
            .setDescription("Model spec (<provider>/<modelId>) or 'refresh'")
            .setRequired(false)
        )
        .addStringOption((opt) =>
          opt
            .setName("effort")
            .setDescription("Thinking level (off|minimal|low|medium|high|xhigh|max)")
            .setRequired(false)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName("stop")
        .setDescription("Stop the active assistant turn in this thread")
        .addBooleanOption((opt) =>
          opt
            .setName("cancel_remote")
            .setDescription("Also cancel active remote agent-hub runs")
            .setRequired(false)
        )
    )
    .addSubcommand((sub) =>
      sub.setName("reset").setDescription("Reset the conversation context in this thread")
    )
    .addSubcommand((sub) =>
      sub
        .setName("routines")
        .setDescription("List, sync, or initialize scheduled routines")
        .addStringOption((opt) =>
          opt
            .setName("action")
            .setDescription("list | sync | init")
            .setRequired(false)
            .addChoices(
              { name: "list", value: "list" },
              { name: "sync", value: "sync" },
              { name: "init", value: "init" }
            )
        )
    )
    .addSubcommand((sub) =>
      sub.setName("mem-sync").setDescription("Synchronize the local memctl memory repository")
    )
    .addSubcommand((sub) =>
      sub.setName("note-sync").setDescription("Synchronize the local my-note encrypted vault")
    )
    .addSubcommand((sub) =>
      sub
        .setName("persona")
        .setDescription("Inspect, refresh, or initialize the my-note assistant persona & memory buffer")
        .addStringOption((opt) =>
          opt
            .setName("action")
            .setDescription("status | refresh | init")
            .setRequired(false)
            .addChoices(
              { name: "status", value: "status" },
              { name: "refresh", value: "refresh" },
              { name: "init", value: "init" }
            )
        )
    );

  return builder;
}

/**
 * Parse Thread `!` deterministic control prefixes.
 * Deliberately leaves `!steer` and `!queue` to the message bridge busy-mode override.
 */
export function parseBangCommand(rawText: string): BangCommand | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("!")) return null;

  if (trimmed === "!status") return { name: "status" };
  if (trimmed === "!stop") return { name: "stop", cancelRemote: false };
  if (trimmed === "!reset") return { name: "reset" };
  if (trimmed === "!routines" || trimmed.startsWith("!routines ")) {
    const sub = trimmed.slice("!routines".length).trim().toLowerCase();
    if (!sub || sub === "list") return { name: "routines", action: "list" };
    if (sub === "sync" || sub === "pull") return { name: "routines", action: "sync" };
    if (sub === "init") return { name: "routines", action: "init" };
    return null;
  }
  if (trimmed === "!mem sync" || trimmed === "!mem-sync") return { name: "mem-sync" };
  if (trimmed === "!note sync" || trimmed === "!note-sync") return { name: "note-sync" };

  if (trimmed === "!persona" || trimmed.startsWith("!persona ")) {
    const sub = trimmed.slice("!persona".length).trim().toLowerCase();
    if (!sub || sub === "status") return { name: "persona", action: "status" };
    if (sub === "refresh" || sub === "reload") return { name: "persona", action: "refresh" };
    if (sub === "init") return { name: "persona", action: "init" };
    return null;
  }

  if (trimmed === "!model" || trimmed.startsWith("!model ")) {
    const rest = trimmed.slice("!model".length).trim();
    if (!rest) return { name: "model" };
    const tokens = rest.split(/\s+/);
    return {
      name: "model",
      spec: tokens[0],
      effort: tokens[1]
    };
  }

  return null;
}

function buildSafeMemctlCliEnv(config: BotConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? "/tmp",
    AGENT_MEMORY_AGENT: "discord-bot",
    AGENT_MEMORY_DEVICE: config.memctlDevice,
    AGENT_MEMORY_CORPUS: "0"
  };
  if (config.agentMemoryDir) {
    env.AGENT_MEMORY_DIR = config.agentMemoryDir;
  }
  if (config.agentMemoryState) {
    env.AGENT_MEMORY_STATE = config.agentMemoryState;
  }
  if (process.env.GIT_SSH_COMMAND) {
    env.GIT_SSH_COMMAND = process.env.GIT_SSH_COMMAND;
  }
  return env;
}

async function runMemctlSyncCli(
  config: BotConfig
): Promise<{ readonly ok: boolean; readonly output: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(config.memctlBin, ["sync", "--wait"], {
      timeout: 30_000,
      maxBuffer: 256 * 1024,
      env: buildSafeMemctlCliEnv(config)
    });
    const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
    return { ok: true, output: combined || "memctl sync completed." };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, output: `memctl sync failed: ${message}` };
  }
}

async function getConversationStateSummary(
  conversation: Conversation
): Promise<"idle" | "generating" | "parked"> {
  const watch = await conversation.watch(BACKGROUND_CONTEXT, { min: 1, max: 2 });
  try {
    const live = watch.value.docs[LiveDoc.definition.kind] as LiveState | undefined;
    if (!live?.run) return "idle";
    const parked =
      (live.tools?.some((t) => t.status === "sleeping" || t.status === "waiting") ?? false) ||
      (live.nestedTools?.some((t) => t.status === "sleeping" || t.status === "waiting") ?? false);
    return parked ? "parked" : "generating";
  } finally {
    await watch.stop().catch(() => undefined);
  }
}

function buildCancelRunButtons(runIds: readonly string[]): ActionRowBuilder<ButtonBuilder>[] {
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  const capped = runIds.slice(0, 10);
  for (let i = 0; i < capped.length; i += 5) {
    const row = new ActionRowBuilder<ButtonBuilder>();
    for (const runId of capped.slice(i, i + 5)) {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(encodeCustomId({ action: "cancelrun", runId }))
          .setLabel(`同时取消远端任务 ${runId.slice(0, 14)}`)
          .setStyle(ButtonStyle.Danger)
      );
    }
    rows.push(row);
  }
  return rows;
}

export class BotCommandHandler {
  private readonly deps: CommandHandlerDeps;

  constructor(deps: CommandHandlerDeps) {
    this.deps = deps;
  }

  private async resolveBoundConversation(channelId: string): Promise<{
    readonly thread: NonNullable<ReturnType<BotStateRepo["getThreadByChannelId"]>>;
    readonly conversation: Conversation;
  } | null> {
    const thread = this.deps.repo.getThreadByChannelId(channelId);
    if (!thread) return null;
    const convId = Number(thread.pi_conversation_id) as ConversationId;
    if (!Number.isSafeInteger(convId) || convId <= 0) return null;
    const conversation = await this.deps.harness.conversation(convId, BACKGROUND_CONTEXT);
    if (!conversation) return null;
    return { thread, conversation };
  }

  async executeCommand(
    cmd: BangCommand,
    channelId: string
  ): Promise<CommandOutput> {
    switch (cmd.name) {
      case "status":
        return this.handleStatus(channelId);
      case "model":
        return this.handleModel(channelId, cmd.spec, cmd.effort);
      case "stop":
        return this.handleStop(channelId, cmd.cancelRemote);
      case "reset":
        return this.handleReset(channelId);
      case "routines":
        return this.handleRoutines(cmd.action ?? "list");
      case "mem-sync":
        return this.handleMemSync();
      case "note-sync":
        return this.handleNoteSync();
      case "persona":
        return this.handlePersona(cmd.action);
    }
  }

  private async handleStatus(channelId: string): Promise<CommandOutput> {
    const bound = await this.resolveBoundConversation(channelId);
    const watches = this.deps.repo.listActiveRunWatchesByChannel(channelId);
    const streamStatus = this.deps.hubStream?.status();
    const eventStatus = this.deps.proactiveEventEngine?.status();
    const routineSyncStatus = this.deps.routineSync?.status();

    const modelSpec = this.deps.providerRegistry.resolveModelSpec(
      bound?.thread.model_provider && bound.thread.model_id
        ? { provider: bound.thread.model_provider, modelId: bound.thread.model_id }
        : undefined
    );
    const effort = bound?.thread.thinking_level ?? this.deps.config.defaultThinkingLevel;
    const convState = bound ? await getConversationStateSummary(bound.conversation) : "unbound";

    const lines = [
      `**Thread 状态**: \`${convState}\``,
      `**当前模型**: \`${modelSpec.provider}/${modelSpec.modelId}\` (effort: \`${effort}\`)`,
      `**活跃远端监听**: ${watches.length === 0 ? "无" : watches.map((w) => `\`${w.ahub_run_id}\` (${w.last_hub_status})`).join(", ")}`,
      `**Hub /ws/stream**: ${streamStatus ? `mode=\`${streamStatus.mode}\` connected=\`${streamStatus.connected}\` watched=${streamStatus.watchedRuns} reconnects=${streamStatus.reconnectCount}` : "未接入"}`,
      `**memctl**: ${!this.deps.config.memctlEnabled ? "disabled" : this.deps.memctl ? `healthy=\`${this.deps.memctl.isHealthy()}\`` : "未接入"}`,
      `**mynote**: ${!this.deps.config.mynoteEnabled ? "disabled" : this.deps.mynote ? `healthy=\`${this.deps.mynote.isHealthy()}\`` : "未接入"}`,
      `**persona**: ${!this.deps.personaStore?.enabled ? "disabled" : `buffer=\`${this.deps.config.mynoteAssistantBuffer}\``}`,
      `**routines sync**: ${!routineSyncStatus?.enabled ? "disabled" : `buffer=\`${routineSyncStatus.bufferName}\` last_ok=\`${routineSyncStatus.lastOk}\` pending=${routineSyncStatus.pendingApprovalCount} conflict=${routineSyncStatus.conflictCount} err=${routineSyncStatus.errorCount}`}`,
      `**proactive events**: ${!eventStatus ? "disabled" : `enabled=\`${eventStatus.enabled}\` active=${eventStatus.activeCount} today=${eventStatus.todayNotified}/${eventStatus.dailyCap}`}`
    ];

    return { content: redactSecrets(lines.join("\n")) };
  }

  private async handleModel(
    channelId: string,
    specRaw?: string,
    effortRaw?: string
  ): Promise<CommandOutput> {
    const bound = await this.resolveBoundConversation(channelId);
    const currentSpec = this.deps.providerRegistry.resolveModelSpec(
      bound?.thread.model_provider && bound.thread.model_id
        ? { provider: bound.thread.model_provider, modelId: bound.thread.model_id }
        : undefined
    );
    const currentEffort = bound?.thread.thinking_level ?? this.deps.config.defaultThinkingLevel;

    if (!specRaw || specRaw === "refresh") {
      if (this.deps.config.omcBaseUrl) {
        await this.deps.providerRegistry.refreshOmc(specRaw === "refresh");
      }
      const models = this.deps.providerRegistry.listAvailableModels();
      const preview = models
        .slice(0, 25)
        .map(
          (m) =>
            `- \`${m.provider}/${m.id}\` (${m.api}${m.reasoning ? ", reasoning" : ""})${
              m.provider === currentSpec.provider && m.id === currentSpec.modelId ? " **[当前]**" : ""
            }`
        );
      const extra =
        models.length > 25 ? `\n… 共 ${models.length} 个模型（仅展示前 25 个）` : "";
      const header = `当前会话模型: \`${currentSpec.provider}/${currentSpec.modelId}\` (effort: \`${currentEffort}\`)\n可用模型目录:`;
      return {
        content: redactSecrets(`${header}\n${preview.join("\n")}${extra}`)
      };
    }

    if (!bound) {
      return {
        content: "当前频道未绑定助手会话；请先在已绑定的 Thread 中切换模型。"
      };
    }

    let nextProvider = currentSpec.provider;
    let nextModelId = currentSpec.modelId;
    let nextEffort: ThinkingLevel = currentEffort;

    if (!specRaw.includes("/") && VALID_THINKING_LEVELS.has(specRaw as ThinkingLevel) && !effortRaw) {
      nextEffort = specRaw as ThinkingLevel;
    } else {
      const slashIdx = specRaw.indexOf("/");
      if (slashIdx <= 0 || slashIdx >= specRaw.length - 1) {
        return {
          content: "模型格式无效，请使用 `<provider>/<modelId> [effort]`。"
        };
      }
      nextProvider = specRaw.slice(0, slashIdx).trim();
      nextModelId = specRaw.slice(slashIdx + 1).trim();

      if (!this.deps.providerRegistry.hasModel(nextProvider, nextModelId)) {
        if (nextProvider === "omc" && this.deps.config.omcBaseUrl) {
          await this.deps.providerRegistry.refreshOmc(true);
        }
      }
      if (!this.deps.providerRegistry.hasModel(nextProvider, nextModelId)) {
        return {
          content: redactSecrets(
            `未找到模型 \`${nextProvider}/${nextModelId}\`，请运行 \`!model\` 查看可用列表。`
          )
        };
      }

      if (effortRaw !== undefined) {
        if (!VALID_THINKING_LEVELS.has(effortRaw as ThinkingLevel)) {
          return {
            content:
              "无效的推理档位，可选值: `off` | `minimal` | `low` | `medium` | `high` | `xhigh` | `max`。"
          };
        }
        nextEffort = effortRaw as ThinkingLevel;
      }
    }

    await bound.conversation.configure(
      {
        model: { provider: nextProvider, modelId: nextModelId },
        thinkingLevel: nextEffort
      },
      BACKGROUND_CONTEXT
    );

    this.deps.repo.updateThreadModel(channelId, {
      modelProvider: nextProvider,
      modelId: nextModelId,
      thinkingLevel: nextEffort
    });

    return {
      content: redactSecrets(
        `已切换当前 Thread 模型为 \`${nextProvider}/${nextModelId}\` (effort: \`${nextEffort}\`)，下一轮推理生效。`
      )
    };
  }

  private async handleStop(channelId: string, cancelRemote: boolean): Promise<CommandOutput> {
    const bound = await this.resolveBoundConversation(channelId);
    if (!bound) {
      return { content: "当前频道未绑定助手会话。" };
    }

    await bound.conversation.abort(BACKGROUND_CONTEXT);
    const activeWatches = this.deps.repo.listActiveRunWatchesByChannel(channelId);

    if (activeWatches.length === 0) {
      return { content: "已中止当前回合。" };
    }

    if (cancelRemote && this.deps.hubClient) {
      const cancelled: string[] = [];
      const failed: string[] = [];
      for (const watch of activeWatches) {
        try {
          await this.deps.hubClient.cancelRun(watch.ahub_run_id, {
            cascade: false,
            reason: "discord_stop_command"
          });
          this.deps.repo.settleRunWatch(watch.ahub_run_id, "detached", "cancelled");
          this.deps.hubStream?.unwatchRun(watch.ahub_run_id);
          cancelled.push(watch.ahub_run_id);
        } catch (err) {
          this.deps.repo.settleRunWatch(watch.ahub_run_id, "detached");
          this.deps.hubStream?.unwatchRun(watch.ahub_run_id);
          const msg = err instanceof Error ? err.message : String(err);
          failed.push(`${watch.ahub_run_id} (${msg})`);
        }
      }
      const parts = ["已中止当前回合。"];
      if (cancelled.length > 0) {
        parts.push(`已取消远端任务: ${cancelled.map((id) => `\`${id}\``).join(", ")}`);
      }
      if (failed.length > 0) {
        parts.push(`取消失败: ${failed.join("; ")}`);
      }
      return { content: redactSecrets(parts.join("\n")) };
    }

    for (const watch of activeWatches) {
      this.deps.repo.settleRunWatch(watch.ahub_run_id, "detached");
      this.deps.hubStream?.unwatchRun(watch.ahub_run_id);
    }

    const runIds = activeWatches.map((w) => w.ahub_run_id);
    const components = buildCancelRunButtons(runIds);
    return {
      content: redactSecrets(
        `已中止当前回合，并解除以下远端任务监听（远端任务仍在运行，未自动取消）：\n${runIds
          .map((id) => `- \`${id}\``)
          .join("\n")}`
      ),
      components
    };
  }

  private async handleReset(channelId: string): Promise<CommandOutput> {
    const bound = await this.resolveBoundConversation(channelId);
    if (!bound) {
      return { content: "当前频道未绑定助手会话。" };
    }
    await bound.conversation.reset(undefined, BACKGROUND_CONTEXT);
    return { content: "已重置当前 Thread 的推理上下文（模型配置保留不变）。" };
  }

  private async handleRoutines(action: "list" | "sync" | "init" = "list"): Promise<CommandOutput> {
    if (action === "init") {
      if (!this.deps.routineSync?.enabled) {
        return {
          content:
            "my-note 定时任务同步未启用（需要开启 `MYNOTE_ENABLED=true` 且配置 `MYNOTE_ROUTINES_BUFFER`）。"
        };
      }
      const res = await this.deps.routineSync.initWorkspace();
      return { content: redactSecrets(res.text) };
    }

    if (action === "sync") {
      if (!this.deps.routineSync?.enabled) {
        return {
          content:
            "my-note 定时任务同步未启用（需要开启 `MYNOTE_ENABLED=true` 且配置 `MYNOTE_ROUTINES_BUFFER`）。"
        };
      }
      const res = await this.deps.routineSync.syncNow({
        forcePull: true,
        reason: "manual_command"
      });
      const listOut = await this.handleRoutines("list");
      return {
        content: redactSecrets(`**my-note 同步结果**: ${res.message}\n\n${listOut.content}`)
      };
    }

    const routines = this.deps.routineScheduler
      ? this.deps.routineScheduler.listRoutines()
      : this.deps.repo.listRoutines();

    if (routines.length === 0) {
      return { content: "暂无已配置的定时任务。" };
    }

    const lines = routines.map((r) => {
      const model =
        r.model_provider && r.model_id ? `${r.model_provider}/${r.model_id}` : "default";
      const effort = r.thinking_level ?? this.deps.config.defaultThinkingLevel;
      const state = r.enabled ? "enabled" : "paused";
      const scheduleLabel =
        r.schedule_kind === "once" ? `once@${r.run_at ?? "-"}` : `\`${r.cron_expr}\``;
      const syncTag = r.schedule_kind === "once" ? "once" : r.sync_status;
      const syncErr = r.sync_error ? ` · sync_err=\`${r.sync_error.slice(0, 80)}\`` : "";
      const pinned =
        r.policy === "pinned_dispatch"
          ? ` target=\`${r.pinned_node_id ?? "?"}:${r.pinned_workdir ?? "?"}:${r.pinned_agent ?? "?"}\``
          : "";
      return `- \`${r.name}\` (\`${r.id}\`) [${syncTag}]: ${scheduleLabel} [${r.timezone}] · ${r.policy}${pinned} · ${r.delivery_mode} · ${state} · missed=\`${r.missed_policy}\` · model=\`${model}\` (${effort}) · channel=<#${r.target_channel_id}> · last=\`${r.last_status ?? "never"}\` · next=\`${r.next_run_at ?? "-"}\`${syncErr}`;
    });
    return { content: redactSecrets(`**定时任务列表（${routines.length}）**:\n${lines.join("\n")}`) };
  }

  private async handlePersona(action: "status" | "refresh" | "init"): Promise<CommandOutput> {
    if (!this.deps.personaStore?.enabled) {
      return {
        content:
          "助手专用人格记忆未启用（需要开启 `MYNOTE_ENABLED=true` 且配置 `MYNOTE_ASSISTANT_BUFFER`）。"
      };
    }

    if (action === "init") {
      const res = await this.deps.personaStore.initWorkspace();
      return { content: redactSecrets(res.text) };
    }

    const snap =
      action === "refresh"
        ? await this.deps.personaStore.refresh()
        : await this.deps.personaStore.getSnapshot();

    const lines = [
      `**Persona Buffer**: \`${snap.bufferName}\` (${snap.bufferId ? `id=\`${snap.bufferId}\`` : "未创建"})`,
      `**SOUL 块（仅人类可改）**: ${snap.soulBlockIds.length > 0 ? `${snap.soulBlockIds.map((id) => `\`${id}\``).join(", ")} (${snap.soulText?.length ?? 0} chars${snap.soulTruncated ? ", truncated" : ""})` : "未找到（请运行 `!persona init` 或在 my-note 中创建 `# SOUL` 块）"}`,
      `**MEMORY 块（助手可写）**: ${snap.memoryBlockId ? `\`${snap.memoryBlockId}\` (${snap.memoryText?.length ?? 0} chars${snap.memoryTruncated ? ", truncated" : ""})` : "未找到"}`,
      `**其他笔记块**: ${snap.otherBlocks.length} 条`,
      ...(snap.lastError ? [`**最近告警**: ${snap.lastError}`] : [])
    ];
    return { content: redactSecrets(lines.join("\n")) };
  }

  private async handleMemSync(): Promise<CommandOutput> {
    if (!this.deps.config.memctlEnabled) {
      return { content: "memctl 未启用（MEMCTL_ENABLED=false）。" };
    }
    const res = this.deps.memctl
      ? await this.deps.memctl.syncWait()
      : await runMemctlSyncCli(this.deps.config);
    return {
      content: redactSecrets(
        res.ok ? `记忆仓库同步完成：\n\`\`\`text\n${res.output}\n\`\`\`` : `记忆仓库同步失败：\n\`\`\`text\n${res.output}\n\`\`\``
      )
    };
  }

  private async handleNoteSync(): Promise<CommandOutput> {
    if (!this.deps.config.mynoteEnabled) {
      return { content: "my-note 未启用（MYNOTE_ENABLED=false）。" };
    }
    if (!this.deps.mynote) {
      return { content: "my-note 桥接未接入。" };
    }
    const res = await this.deps.mynote.syncNow();
    return {
      content: redactSecrets(
        res.ok
          ? `my-note 同步完成：\n\`\`\`json\n${res.output}\n\`\`\``
          : `my-note 同步失败：\n\`\`\`json\n${res.output}\n\`\`\``
      )
    };
  }

  async handleBangCommand(
    cmd: BangCommand,
    channelId: string,
    target: CommandReplyChannel
  ): Promise<void> {
    const out = await this.executeCommand(cmd, channelId);
    const chunks = splitMarkdownChunks(out.content, DISCORD_CHUNK_MAX_CHARS);
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      await target.send({
        content: chunks[i]!,
        allowedMentions: SAFE_ALLOWED_MENTIONS,
        ...(isLast && out.components && out.components.length > 0
          ? { components: out.components }
          : {})
      });
    }
  }

  async handleSlashCommand(interaction: SlashInteractionLike): Promise<void> {
    if (interaction.commandName !== "assistant") {
      return;
    }

    const sub = interaction.options.getSubcommand();
    let cmd: BangCommand;
    switch (sub) {
      case "status":
        cmd = { name: "status" };
        break;
      case "model":
        cmd = {
          name: "model",
          spec: interaction.options.getString("spec") ?? undefined,
          effort: interaction.options.getString("effort") ?? undefined
        };
        break;
      case "stop":
        cmd = {
          name: "stop",
          cancelRemote: interaction.options.getBoolean("cancel_remote") ?? false
        };
        break;
      case "reset":
        cmd = { name: "reset" };
        break;
      case "routines": {
        const rawAction = (interaction.options.getString("action") ?? "list").toLowerCase();
        const action =
          rawAction === "sync" || rawAction === "init" ? rawAction : "list";
        cmd = { name: "routines", action };
        break;
      }
      case "mem-sync":
        cmd = { name: "mem-sync" };
        break;
      case "note-sync":
        cmd = { name: "note-sync" };
        break;
      case "persona": {
        const rawAction = (interaction.options.getString("action") ?? "status").toLowerCase();
        const action =
          rawAction === "refresh" || rawAction === "init" ? rawAction : "status";
        cmd = { name: "persona", action };
        break;
      }
      default:
        await interaction.reply({
          content: `不支持的子命令: \`${sub}\``,
          allowedMentions: SAFE_ALLOWED_MENTIONS,
          flags: MessageFlags.Ephemeral
        });
        return;
    }

    if (interaction.deferReply) {
      await interaction.deferReply();
    }

    const out = await this.executeCommand(cmd, interaction.channelId);
    const chunks = splitMarkdownChunks(out.content, DISCORD_CHUNK_MAX_CHARS);
    const firstPayload = {
      content: chunks[0]!,
      allowedMentions: SAFE_ALLOWED_MENTIONS,
      ...(out.components && out.components.length > 0 ? { components: out.components } : {})
    };

    if (interaction.deferred && interaction.editReply) {
      await interaction.editReply(firstPayload);
    } else {
      await interaction.reply(firstPayload);
    }
  }

  async handleCancelRunButton(
    interaction: ButtonInteractionLike,
    runId: string
  ): Promise<void> {
    if (!this.deps.hubClient) {
      await interaction.reply({
        content: "远端控制面客户端未配置。",
        allowedMentions: SAFE_ALLOWED_MENTIONS,
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    try {
      await this.deps.hubClient.cancelRun(runId, {
        cascade: false,
        reason: "Cancelled via Discord button"
      });
      this.deps.repo.settleRunWatch(runId, "detached", "cancelled");
      this.deps.hubStream?.unwatchRun(runId);
      await interaction.update({
        content: redactSecrets(`已请求取消远端任务 \`${runId}\`。`),
        allowedMentions: SAFE_ALLOWED_MENTIONS,
        components: []
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await interaction.reply({
        content: redactSecrets(`取消远端任务 \`${runId}\` 失败: ${msg}`),
        allowedMentions: SAFE_ALLOWED_MENTIONS,
        flags: MessageFlags.Ephemeral
      });
    }
  }
}
