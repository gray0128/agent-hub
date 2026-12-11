import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client, Events, GatewayIntentBits, Partials, Routes } from "discord.js";
import { createAssistantHarness, type AssistantHarnessHandle } from "./agent/harness";
import { ConfigError, formatSafeConfigSummary, parseConfig } from "./config";
import { BotStateRepo } from "./db/repo";
import { openBotStateDatabase } from "./db/schema";
import {
  createDiscordApprovalUi,
  createDiscordBridge,
  sendRunDispatchedReceipt,
  type DiscordChannelLike,
  type DiscordInteractionLike,
  type DiscordMessageLike
} from "./discord/bridge";
import { BotCommandHandler, buildAssistantSlashCommand } from "./discord/commands";
import { createProactiveMessenger } from "./discord/proactive";
import type { DiscordSendTarget } from "./discord/renderer";
import { createHubClient } from "./hub/client";
import { createProactiveEventEngine } from "./hub/proactive-triggers";
import { createHubStream } from "./hub/stream";
import { createMemctlBridge } from "./mcp/memctl";
import { createMynoteBridge } from "./mynote/client";
import { createPersonaStore } from "./persona/store";
import { createProviderRegistry } from "./providers/registry";
import { redactJsonValue, redactSecrets } from "./redact";
import { createRoutineScheduler, type RoutineSchedulerHandle } from "./routines/scheduler";
import { createRoutineSyncStore } from "./routines/mynote-sync";
import type { LoggerPort, ProactiveEventEnginePort } from "./types";

const SHUTDOWN_TIMEOUT_MS = 20_000;

export function createStderrLogger(): LoggerPort {
  const write = (level: "info" | "warn" | "error", event: string, fields?: Record<string, unknown>) => {
    const safeFields = fields ? (redactJsonValue(fields) as Record<string, unknown>) : undefined;
    const record = {
      ts: new Date().toISOString(),
      level,
      event,
      ...(safeFields ?? {})
    };
    process.stderr.write(`${JSON.stringify(record)}\n`);
  };
  return {
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, fields) => write("error", event, fields)
  };
}

export async function main(): Promise<void> {
  const logger = createStderrLogger();

  let config;
  try {
    config = parseConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      logger.error("config_error", { field: err.field, message: redactSecrets(err.message) });
      process.exit(err.exitCode);
    }
    const msg = err instanceof Error ? err.message : String(err);
    logger.error("config_unexpected_error", { message: redactSecrets(msg) });
    process.exit(2);
  }

  logger.info("config_loaded", { summary: JSON.parse(formatSafeConfigSummary(config)) });
  fs.mkdirSync(config.dataDir, { recursive: true });

  const botStateDb = openBotStateDatabase(path.join(config.dataDir, "bot-state.sqlite"));
  const repo = new BotStateRepo(botStateDb);

  const hubClient = createHubClient(config, logger);
  let authMode;
  try {
    authMode = await hubClient.getAuthMe();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error("hub_auth_failed", { message: redactSecrets(msg) });
    botStateDb.close();
    process.exit(1);
  }
  logger.info("hub_auth_verified", {
    scope: authMode.scope,
    principalKind: authMode.principalKind
  });

  const providerRegistry = await createProviderRegistry(config, logger);
  const memctlBridge = await createMemctlBridge({
    config,
    repo,
    logger
  });
  if (memctlBridge.enabled) {
    void memctlBridge.syncWait().then(
      (res) => {
        if (res.ok) {
          logger.info("memctl_startup_sync_ok", { output: redactSecrets(res.output) });
        } else {
          logger.warn("memctl_startup_sync_failed", { output: redactSecrets(res.output) });
        }
      },
      (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn("memctl_startup_sync_failed", { error: redactSecrets(msg) });
      }
    );
  }
  const mynoteBridge = await createMynoteBridge({
    config,
    logger
  });
  const personaStore = createPersonaStore({
    config,
    mynoteBridge,
    logger
  });

  const intents = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    ...(config.allowDm ? [GatewayIntentBits.DirectMessages] : [])
  ];
  const partials = config.allowDm ? [Partials.Channel] : [];

  const client = new Client({ intents, partials });

  const resolveDiscordChannel = async (
    channelId: string
  ): Promise<DiscordChannelLike | null> => {
    const cached = client.channels.cache.get(channelId);
    const channel = cached ?? (await client.channels.fetch(channelId).catch(() => null));
    if (!channel || !("send" in channel)) {
      return null;
    }
    return channel as unknown as DiscordChannelLike;
  };

  const resolveDmChannel = async (userId: string): Promise<DiscordSendTarget | null> => {
    if (!config.allowDm || !config.allowedUserIds.includes(userId)) {
      return null;
    }
    try {
      const user =
        client.users.cache.get(userId) ?? (await client.users.fetch(userId).catch(() => null));
      if (!user) return null;
      const dm = await user.createDM();
      return dm as unknown as DiscordSendTarget;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn("discord_dm_resolve_failed", { userId, error: redactSecrets(msg) });
      return null;
    }
  };

  const proactiveMessenger = createProactiveMessenger({
    config,
    repo,
    resolveChannel: resolveDiscordChannel,
    resolveDmChannel,
    logger
  });

  const approvalUi = createDiscordApprovalUi({
    resolveChannel: resolveDiscordChannel,
    logger
  });

  let harnessHandle: AssistantHarnessHandle | null = null;
  let routineScheduler: RoutineSchedulerHandle | undefined;
  let proactiveEventEngine: ProactiveEventEnginePort | undefined;
  const routineSyncStore = createRoutineSyncStore({
    config,
    repo,
    mynoteBridge,
    providerRegistry,
    resolveChannel: resolveDiscordChannel,
    onRoutinesChanged: () => routineScheduler?.reload(),
    logger
  });
  const hubStream = createHubStream({
    config,
    authMode,
    hubClient,
    repo,
    logger,
    signalRunSettled: async (taskId, signalKey, payload) => {
      if (!harnessHandle) return "closed";
      return harnessHandle.signalRunSettled(taskId, signalKey, payload);
    },
    onStreamFrame: (frame) => {
      proactiveEventEngine?.handleStreamFrame(frame);
    }
  });

  harnessHandle = await createAssistantHarness({
    config,
    providerRegistry,
    hubClient,
    authMode,
    repo,
    hubStream,
    memctlBridge,
    mynoteBridge,
    personaStore,
    routineSync: routineSyncStore,
    approvalUi,
    onRunDispatched: (info) =>
      sendRunDispatchedReceipt(
        { repo, resolveChannel: resolveDiscordChannel, logger },
        info
      ),
    onRoutinesChanged: () => routineScheduler?.reload(),
    logger
  });

  harnessHandle.harness.resume();

  proactiveEventEngine = createProactiveEventEngine({
    config,
    authMode,
    repo,
    harness: harnessHandle.harness,
    registry: harnessHandle.registry,
    providerRegistry,
    hubClient,
    proactiveMessenger,
    logger
  });

  await hubStream.start();

  // Re-attach watches for any runs that were in flight before process restart.
  for (const watch of repo.listActiveRunWatches()) {
    hubStream.watchRun(watch.ahub_run_id);
  }

  routineScheduler = createRoutineScheduler({
    config,
    repo,
    harness: harnessHandle.harness,
    registry: harnessHandle.registry,
    providerRegistry,
    resolveChannel: resolveDiscordChannel,
    proactiveMessenger,
    logger
  });

  const commands = new BotCommandHandler({
    config,
    repo,
    harness: harnessHandle.harness,
    providerRegistry,
    logger,
    hubClient,
    hubStream,
    memctl: memctlBridge,
    mynote: mynoteBridge,
    personaStore,
    proactiveEventEngine,
    routineScheduler,
    routineSync: routineSyncStore
  });

  const bridge = createDiscordBridge({
    config,
    repo,
    harness: harnessHandle.harness,
    providerRegistry,
    commands,
    logger,
    hubClient,
    approvalUi,
    routineSync: routineSyncStore,
    getBotUserId: () => client.user?.id ?? ""
  });

  client.once(Events.ClientReady, async (readyClient) => {
    const slashPayload = [buildAssistantSlashCommand().toJSON()];
    for (const guildId of config.allowedGuildIds) {
      try {
        await readyClient.rest.put(
          Routes.applicationGuildCommands(readyClient.application.id, guildId),
          { body: slashPayload }
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn("guild_command_register_failed", {
          guildId,
          error: redactSecrets(msg)
        });
      }
    }
    try {
      await routineSyncStore.start();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error("routine_sync_start_failed", { error: redactSecrets(msg) });
    }
    try {
      await routineScheduler?.start();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error("routine_scheduler_start_failed", { error: redactSecrets(msg) });
    }
    logger.info("discord_ready", {
      botUserId: readyClient.user.id,
      guildCount: config.allowedGuildIds.length
    });
  });

  client.on(Events.MessageCreate, (message) => {
    void bridge.handleMessage(message as unknown as DiscordMessageLike).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error("message_create_failed", {
        messageId: message.id,
        channelId: message.channelId,
        error: redactSecrets(msg)
      });
    });
  });

  client.on(Events.InteractionCreate, (interaction) => {
    void bridge.handleInteraction(interaction as unknown as DiscordInteractionLike).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error("interaction_create_failed", {
        interactionId: interaction.id,
        channelId: interaction.channelId,
        error: redactSecrets(msg)
      });
    });
  });

  client.on(Events.Error, (err) => {
    logger.warn("discord_client_error", { error: redactSecrets(err.message) });
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("shutdown_started", { signal });

    const safetyTimer = setTimeout(() => {
      logger.error("shutdown_timeout_exceeded");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    safetyTimer.unref?.();

    try {
      // RFC-0005 §11.1 shutdown sequence: proactive events, routine sync, scheduler & inbound -> stream & Discord -> memctl -> harness -> SQLite
      await proactiveEventEngine?.stop();
      await routineSyncStore.stop();
      await routineScheduler?.stop();
      bridge.stop();
      await hubStream.stop();
      client.destroy();
      await memctlBridge.close();
      await harnessHandle?.close();
      botStateDb.close();
      clearTimeout(safetyTimer);
      logger.info("shutdown_complete");
      process.exit(0);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error("shutdown_error", { error: redactSecrets(msg) });
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });

  await client.login(config.discordBotToken);
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
})();

if (isEntrypoint) {
  main().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), level: "error", event: "fatal_startup_error", message: redactSecrets(msg) })}\n`);
    process.exit(1);
  });
}
