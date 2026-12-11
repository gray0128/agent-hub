import {
  CONTROL_CHARS_RE,
  DISCORD_BOT_TOKEN_RE,
  MAX_ALLOWED_USERS,
  SNOWFLAKE_RE
} from "@ahub/contracts";
import { redactSecrets } from "./redact";
import type {
  BotConfig,
  BusyMode,
  ModelSpec,
  ProactiveEventSource,
  ThinkingLevel
} from "./types";

const VALID_THINKING_LEVELS: ReadonlySet<ThinkingLevel> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
]);

const SAFE_BUFFER_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const QUIET_HOURS_RE = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/;
const ALL_PROACTIVE_EVENT_SOURCES: readonly ProactiveEventSource[] = [
  "run_failed",
  "run_needs_approval",
  "native_interaction_needed",
  "node_offline",
  "board_question"
];
const VALID_PROACTIVE_EVENT_SOURCES: ReadonlySet<string> = new Set(ALL_PROACTIVE_EVENT_SOURCES);

export class ConfigError extends Error {
  readonly exitCode = 2;
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = "ConfigError";
    this.field = field;
  }
}

function readOptionalTrimmed(
  env: Record<string, string | undefined>,
  name: string
): string | undefined {
  const raw = env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

function readRequiredTrimmed(env: Record<string, string | undefined>, name: string): string {
  const val = readOptionalTrimmed(env, name);
  if (val === undefined) {
    throw new ConfigError(name, `Missing required environment variable ${name}.`);
  }
  return val;
}

function assertNoControlChars(name: string, value: string): string {
  if (CONTROL_CHARS_RE.test(value)) {
    throw new ConfigError(name, `${name} must not contain control characters.`);
  }
  return value;
}

function parseSnowflakeList(
  env: Record<string, string | undefined>,
  name: string,
  opts: { readonly required: boolean; readonly maxCount?: number }
): readonly string[] {
  const raw = readOptionalTrimmed(env, name);
  if (raw === undefined) {
    if (opts.required) {
      throw new ConfigError(name, `Missing required environment variable ${name}.`);
    }
    return [];
  }

  const parts = raw.split(",").map((part) => part.trim());
  if (parts.some((part) => part === "")) {
    throw new ConfigError(name, `${name} contains an empty entry.`);
  }

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of parts) {
    if (!SNOWFLAKE_RE.test(id)) {
      throw new ConfigError(name, `${name} contains invalid Discord snowflake.`);
    }
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }

  if (opts.required && unique.length === 0) {
    throw new ConfigError(name, `${name} must contain at least one Discord snowflake.`);
  }
  if (opts.maxCount !== undefined && unique.length > opts.maxCount) {
    throw new ConfigError(
      name,
      `${name} exceeds maximum of ${opts.maxCount} entries (got ${unique.length}).`
    );
  }
  return unique;
}

function parseBooleanEnv(
  env: Record<string, string | undefined>,
  name: string,
  defaultValue: boolean
): boolean {
  const raw = readOptionalTrimmed(env, name);
  if (raw === undefined) return defaultValue;
  const lower = raw.toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  throw new ConfigError(name, `${name} must be "true" or "false".`);
}

function parseIntegerEnv(
  env: Record<string, string | undefined>,
  name: string,
  defaultValue: number,
  opts: { readonly min: number; readonly max: number; readonly clamp?: boolean }
): number {
  const raw = readOptionalTrimmed(env, name);
  if (raw === undefined) return defaultValue;
  if (!/^-?\d+$/.test(raw)) {
    throw new ConfigError(name, `${name} must be an integer.`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed)) {
    throw new ConfigError(name, `${name} is out of safe integer range.`);
  }
  if (opts.clamp) {
    return Math.min(opts.max, Math.max(opts.min, parsed));
  }
  if (parsed < opts.min || parsed > opts.max) {
    throw new ConfigError(name, `${name} must be between ${opts.min} and ${opts.max}.`);
  }
  return parsed;
}

function parseHttpUrl(name: string, raw: string): string {
  assertNoControlChars(name, raw);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigError(name, `${name} is not a valid URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(name, `${name} must use http: or https: protocol.`);
  }
  if (parsed.username || parsed.password) {
    throw new ConfigError(name, `${name} must not embed URL userinfo credentials.`);
  }
  return raw.replace(/\/+$/, "");
}

function parseModelSpec(name: string, raw: string): ModelSpec {
  assertNoControlChars(name, raw);
  const slashIdx = raw.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= raw.length - 1) {
    throw new ConfigError(name, `${name} must use "<provider>/<modelId>" format.`);
  }
  const provider = raw.slice(0, slashIdx).trim();
  const modelId = raw.slice(slashIdx + 1).trim();
  if (!provider || !modelId) {
    throw new ConfigError(name, `${name} must specify both provider and modelId.`);
  }
  return { provider, modelId };
}

function parseThinkingLevel(name: string, raw: string): ThinkingLevel {
  if (!VALID_THINKING_LEVELS.has(raw as ThinkingLevel)) {
    throw new ConfigError(
      name,
      `${name} must be one of: off, minimal, low, medium, high, xhigh, max.`
    );
  }
  return raw as ThinkingLevel;
}

function parseBusyMode(name: string, raw: string): BusyMode {
  if (raw !== "steer" && raw !== "followUp") {
    throw new ConfigError(name, `${name} must be "steer" or "followUp".`);
  }
  return raw;
}

function parseTimezone(name: string, raw: string): string {
  assertNoControlChars(name, raw);
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: raw });
  } catch {
    throw new ConfigError(name, `${name} must be a valid IANA timezone.`);
  }
  return raw;
}

function parseQuietHours(name: string, raw: string): string {
  assertNoControlChars(name, raw);
  if (!QUIET_HOURS_RE.test(raw)) {
    throw new ConfigError(name, `${name} must use "HH:MM-HH:MM" 24-hour format (e.g. "23:00-08:00").`);
  }
  return raw;
}

function parseProactiveEventSources(
  env: Record<string, string | undefined>,
  name: string
): readonly ProactiveEventSource[] {
  const raw = readOptionalTrimmed(env, name);
  if (raw === undefined) {
    return ALL_PROACTIVE_EVENT_SOURCES;
  }
  const parts = raw.split(",").map((p) => p.trim());
  if (parts.some((p) => p === "")) {
    throw new ConfigError(name, `${name} contains an empty entry.`);
  }
  const out: ProactiveEventSource[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (!VALID_PROACTIVE_EVENT_SOURCES.has(part)) {
      throw new ConfigError(
        name,
        `${name} contains invalid source "${part}". Allowed: ${ALL_PROACTIVE_EVENT_SOURCES.join(", ")}.`
      );
    }
    if (!seen.has(part)) {
      seen.add(part);
      out.push(part as ProactiveEventSource);
    }
  }
  return out;
}

export function parseConfig(env: Record<string, string | undefined> = process.env): BotConfig {
  const discordBotToken = assertNoControlChars(
    "DISCORD_BOT_TOKEN",
    readRequiredTrimmed(env, "DISCORD_BOT_TOKEN")
  );
  if (!DISCORD_BOT_TOKEN_RE.test(discordBotToken)) {
    throw new ConfigError("DISCORD_BOT_TOKEN", "DISCORD_BOT_TOKEN has invalid format.");
  }

  const allowedUserIds = parseSnowflakeList(env, "ALLOWED_USER_IDS", {
    required: true,
    maxCount: MAX_ALLOWED_USERS
  });
  const allowedGuildIds = parseSnowflakeList(env, "ALLOWED_GUILD_IDS", {
    required: true
  });
  const allowedChannelIds = parseSnowflakeList(env, "ALLOWED_CHANNEL_IDS", {
    required: false
  });
  const autoThreadChannelIds = parseSnowflakeList(env, "AUTO_THREAD_CHANNEL_IDS", {
    required: false
  });
  if (allowedChannelIds.length > 0) {
    for (const ch of autoThreadChannelIds) {
      if (!allowedChannelIds.includes(ch)) {
        throw new ConfigError(
          "AUTO_THREAD_CHANNEL_IDS",
          "AUTO_THREAD_CHANNEL_IDS entries must also be listed in ALLOWED_CHANNEL_IDS."
        );
      }
    }
  }
  const allowDm = parseBooleanEnv(env, "ALLOW_DM", false);

  const archiveRaw = readOptionalTrimmed(env, "THREAD_AUTO_ARCHIVE_MINUTES");
  let threadAutoArchiveMinutes: 1440 | 10080 = 1440;
  if (archiveRaw !== undefined) {
    if (archiveRaw === "1440") {
      threadAutoArchiveMinutes = 1440;
    } else if (archiveRaw === "10080") {
      threadAutoArchiveMinutes = 10080;
    } else {
      throw new ConfigError(
        "THREAD_AUTO_ARCHIVE_MINUTES",
        'THREAD_AUTO_ARCHIVE_MINUTES must be "1440" or "10080".'
      );
    }
  }

  const ahubUrl = parseHttpUrl(
    "AHUB_URL",
    readOptionalTrimmed(env, "AHUB_URL") ?? "https://ahub.bobocai.win"
  );
  const ahubToken = assertNoControlChars("AHUB_TOKEN", readRequiredTrimmed(env, "AHUB_TOKEN"));
  if (/\s/.test(ahubToken)) {
    throw new ConfigError("AHUB_TOKEN", "AHUB_TOKEN must not contain whitespace.");
  }

  const defaultModel = parseModelSpec(
    "DEFAULT_MODEL",
    readOptionalTrimmed(env, "DEFAULT_MODEL") ?? "omc/deepseek-v4.1-flash"
  );
  const defaultThinkingLevel = parseThinkingLevel(
    "DEFAULT_THINKING_LEVEL",
    readOptionalTrimmed(env, "DEFAULT_THINKING_LEVEL") ?? "high"
  );
  const defaultBusyMode = parseBusyMode(
    "DEFAULT_BUSY_MODE",
    readOptionalTrimmed(env, "DEFAULT_BUSY_MODE") ?? "steer"
  );

  const minimaxCnApiKey = readOptionalTrimmed(env, "MINIMAX_CN_API_KEY");
  if (minimaxCnApiKey !== undefined) {
    assertNoControlChars("MINIMAX_CN_API_KEY", minimaxCnApiKey);
  }
  if (defaultModel.provider === "minimax-cn" && minimaxCnApiKey === undefined) {
    throw new ConfigError(
      "MINIMAX_CN_API_KEY",
      "MINIMAX_CN_API_KEY is required when DEFAULT_MODEL uses minimax-cn."
    );
  }
  const minimaxCnBaseUrl = parseHttpUrl(
    "MINIMAX_CN_BASE_URL",
    readOptionalTrimmed(env, "MINIMAX_CN_BASE_URL") ?? "https://api.minimaxi.com/anthropic"
  );

  const omcBaseUrlRaw = readOptionalTrimmed(env, "OMC_BASE_URL");
  const omcBaseUrl = omcBaseUrlRaw !== undefined ? parseHttpUrl("OMC_BASE_URL", omcBaseUrlRaw) : undefined;
  const omcApiKey = readOptionalTrimmed(env, "OMC_API_KEY");
  if (omcApiKey !== undefined) {
    assertNoControlChars("OMC_API_KEY", omcApiKey);
  }
  if (defaultModel.provider === "omc") {
    if (omcBaseUrl === undefined) {
      throw new ConfigError(
        "OMC_BASE_URL",
        "OMC_BASE_URL is required when DEFAULT_MODEL uses omc."
      );
    }
    if (omcApiKey === undefined) {
      throw new ConfigError(
        "OMC_API_KEY",
        "OMC_API_KEY is required when DEFAULT_MODEL uses omc."
      );
    }
  }
  if (omcBaseUrl !== undefined && omcApiKey === undefined) {
    throw new ConfigError(
      "OMC_API_KEY",
      "OMC_API_KEY is required when OMC_BASE_URL is configured."
    );
  }
  const omcModelsTtlSec = parseIntegerEnv(env, "OMC_MODELS_TTL_SEC", 300, {
    min: 30,
    max: 3600,
    clamp: true
  });
  const omcProtocolRulesRaw = readOptionalTrimmed(env, "OMC_PROTOCOL_RULES");
  if (omcProtocolRulesRaw !== undefined) {
    assertNoControlChars("OMC_PROTOCOL_RULES", omcProtocolRulesRaw);
  }

  const dataDir = assertNoControlChars(
    "DATA_DIR",
    readOptionalTrimmed(env, "DATA_DIR") ?? "./data"
  );

  const memctlEnabled = parseBooleanEnv(env, "MEMCTL_ENABLED", true);
  const memctlBin = assertNoControlChars(
    "MEMCTL_BIN",
    readOptionalTrimmed(env, "MEMCTL_BIN") ?? "memctl"
  );
  const memctlDevice = assertNoControlChars(
    "MEMCTL_DEVICE",
    readOptionalTrimmed(env, "MEMCTL_DEVICE") ?? "nuc"
  );
  const memctlSyncIntervalSec = parseIntegerEnv(env, "MEMCTL_SYNC_INTERVAL_SEC", 600, {
    min: 0,
    max: 86_400
  });
  if (memctlSyncIntervalSec !== 0 && memctlSyncIntervalSec < 30) {
    throw new ConfigError(
      "MEMCTL_SYNC_INTERVAL_SEC",
      "MEMCTL_SYNC_INTERVAL_SEC must be 0 (disabled) or between 30 and 86400."
    );
  }
  const agentMemoryDir = readOptionalTrimmed(env, "AGENT_MEMORY_DIR");
  const agentMemoryState = readOptionalTrimmed(env, "AGENT_MEMORY_STATE");
  if (agentMemoryDir !== undefined) {
    assertNoControlChars("AGENT_MEMORY_DIR", agentMemoryDir);
  }
  if (agentMemoryState !== undefined) {
    assertNoControlChars("AGENT_MEMORY_STATE", agentMemoryState);
  }
  if (memctlEnabled) {
    if (agentMemoryDir === undefined) {
      throw new ConfigError(
        "AGENT_MEMORY_DIR",
        "AGENT_MEMORY_DIR is required when MEMCTL_ENABLED=true."
      );
    }
    if (agentMemoryState === undefined) {
      throw new ConfigError(
        "AGENT_MEMORY_STATE",
        "AGENT_MEMORY_STATE is required when MEMCTL_ENABLED=true."
      );
    }
  }

  const mynoteEnabled = parseBooleanEnv(env, "MYNOTE_ENABLED", false);
  const mynoteBin = assertNoControlChars(
    "MYNOTE_BIN",
    readOptionalTrimmed(env, "MYNOTE_BIN") ?? "mynote"
  );
  const mynoteDataDir = readOptionalTrimmed(env, "MYNOTE_DATA_DIR");
  const mynoteConfigDir = readOptionalTrimmed(env, "MYNOTE_CONFIG_DIR");
  if (mynoteDataDir !== undefined) {
    assertNoControlChars("MYNOTE_DATA_DIR", mynoteDataDir);
  }
  if (mynoteConfigDir !== undefined) {
    assertNoControlChars("MYNOTE_CONFIG_DIR", mynoteConfigDir);
  }
  if (mynoteEnabled && mynoteDataDir === undefined) {
    throw new ConfigError(
      "MYNOTE_DATA_DIR",
      "MYNOTE_DATA_DIR is required when MYNOTE_ENABLED=true."
    );
  }
  const mynoteActor = assertNoControlChars(
    "MYNOTE_ACTOR",
    readOptionalTrimmed(env, "MYNOTE_ACTOR") ?? "agent:discord-bot"
  );
  const mynotePullTtlSec = parseIntegerEnv(env, "MYNOTE_PULL_TTL_SEC", 30, {
    min: 0,
    max: 3600,
    clamp: true
  });
  const mynoteAssistantBufferRaw = readOptionalTrimmed(env, "MYNOTE_ASSISTANT_BUFFER");
  let mynoteAssistantBuffer: string | undefined;
  if (mynoteAssistantBufferRaw !== undefined) {
    assertNoControlChars("MYNOTE_ASSISTANT_BUFFER", mynoteAssistantBufferRaw);
    if (!SAFE_BUFFER_TOKEN_RE.test(mynoteAssistantBufferRaw)) {
      throw new ConfigError(
        "MYNOTE_ASSISTANT_BUFFER",
        "MYNOTE_ASSISTANT_BUFFER must match /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/."
      );
    }
    mynoteAssistantBuffer = mynoteAssistantBufferRaw;
  }
  const mynoteSoulBlockIdRaw = readOptionalTrimmed(env, "MYNOTE_SOUL_BLOCK_ID");
  let mynoteSoulBlockId: string | undefined;
  if (mynoteSoulBlockIdRaw !== undefined) {
    assertNoControlChars("MYNOTE_SOUL_BLOCK_ID", mynoteSoulBlockIdRaw);
    if (!SAFE_BUFFER_TOKEN_RE.test(mynoteSoulBlockIdRaw)) {
      throw new ConfigError(
        "MYNOTE_SOUL_BLOCK_ID",
        "MYNOTE_SOUL_BLOCK_ID must match /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/."
      );
    }
    mynoteSoulBlockId = mynoteSoulBlockIdRaw;
  }
  const mynotePersonaTtlSec = parseIntegerEnv(env, "MYNOTE_PERSONA_TTL_SEC", 60, {
    min: 10,
    max: 3600,
    clamp: true
  });
  const mynoteRoutinesBufferRaw = readOptionalTrimmed(env, "MYNOTE_ROUTINES_BUFFER");
  let mynoteRoutinesBuffer: string | undefined;
  if (mynoteRoutinesBufferRaw !== undefined) {
    assertNoControlChars("MYNOTE_ROUTINES_BUFFER", mynoteRoutinesBufferRaw);
    if (!SAFE_BUFFER_TOKEN_RE.test(mynoteRoutinesBufferRaw)) {
      throw new ConfigError(
        "MYNOTE_ROUTINES_BUFFER",
        "MYNOTE_ROUTINES_BUFFER must match /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/."
      );
    }
    if (mynoteAssistantBuffer && mynoteRoutinesBufferRaw === mynoteAssistantBuffer) {
      throw new ConfigError(
        "MYNOTE_ROUTINES_BUFFER",
        "MYNOTE_ROUTINES_BUFFER must not equal MYNOTE_ASSISTANT_BUFFER."
      );
    }
    mynoteRoutinesBuffer = mynoteRoutinesBufferRaw;
  }
  const mynoteRoutinesSyncIntervalSec = parseIntegerEnv(
    env,
    "MYNOTE_ROUTINES_SYNC_INTERVAL_SEC",
    60,
    {
      min: 15,
      max: 3600,
      clamp: true
    }
  );
  const personaSoulMaxChars = parseIntegerEnv(env, "PERSONA_SOUL_MAX_CHARS", 2400, {
    min: 500,
    max: 8000,
    clamp: true
  });
  const personaMemoryMaxChars = parseIntegerEnv(env, "PERSONA_MEMORY_MAX_CHARS", 4000, {
    min: 500,
    max: 12000,
    clamp: true
  });

  const botTimezone = parseTimezone(
    "BOT_TIMEZONE",
    readOptionalTrimmed(env, "BOT_TIMEZONE") ?? "Asia/Shanghai"
  );
  const approvalTtlSec = parseIntegerEnv(env, "APPROVAL_TTL_SEC", 900, {
    min: 60,
    max: 3600
  });
  const maxRoutines = parseIntegerEnv(env, "MAX_ROUTINES", 20, {
    min: 1,
    max: 50
  });
  const maxOneShotRoutines = parseIntegerEnv(env, "MAX_ONE_SHOT_ROUTINES", 20, {
    min: 1,
    max: 50
  });

  const proactiveDefaultChannelId = readOptionalTrimmed(env, "PROACTIVE_DEFAULT_CHANNEL_ID");
  if (proactiveDefaultChannelId !== undefined) {
    if (!SNOWFLAKE_RE.test(proactiveDefaultChannelId)) {
      throw new ConfigError(
        "PROACTIVE_DEFAULT_CHANNEL_ID",
        "PROACTIVE_DEFAULT_CHANNEL_ID must be a valid Discord snowflake."
      );
    }
    if (allowedChannelIds.length > 0 && !allowedChannelIds.includes(proactiveDefaultChannelId)) {
      throw new ConfigError(
        "PROACTIVE_DEFAULT_CHANNEL_ID",
        "PROACTIVE_DEFAULT_CHANNEL_ID must also be listed in ALLOWED_CHANNEL_IDS."
      );
    }
  }

  const proactiveDmUserId = readOptionalTrimmed(env, "PROACTIVE_DM_USER_ID");
  if (proactiveDmUserId !== undefined) {
    if (!SNOWFLAKE_RE.test(proactiveDmUserId)) {
      throw new ConfigError(
        "PROACTIVE_DM_USER_ID",
        "PROACTIVE_DM_USER_ID must be a valid Discord snowflake."
      );
    }
    if (!allowedUserIds.includes(proactiveDmUserId)) {
      throw new ConfigError(
        "PROACTIVE_DM_USER_ID",
        "PROACTIVE_DM_USER_ID must also be listed in ALLOWED_USER_IDS."
      );
    }
  }

  const proactiveMentionUser = parseBooleanEnv(env, "PROACTIVE_MENTION_USER", false);
  const quietHoursRaw = readOptionalTrimmed(env, "QUIET_HOURS");
  const quietHours = quietHoursRaw !== undefined ? parseQuietHours("QUIET_HOURS", quietHoursRaw) : undefined;
  const maxProactiveEventsPerDay = parseIntegerEnv(env, "MAX_PROACTIVE_EVENTS_PER_DAY", 15, {
    min: 1,
    max: 100
  });
  const maxProactiveConcurrency = parseIntegerEnv(env, "MAX_PROACTIVE_CONCURRENCY", 2, {
    min: 1,
    max: 5
  });
  const proactiveEventsEnabled = parseBooleanEnv(env, "PROACTIVE_EVENTS_ENABLED", false);
  const proactiveEventSources = parseProactiveEventSources(env, "PROACTIVE_EVENT_SOURCES");
  const proactiveEventCooldownSec = parseIntegerEnv(env, "PROACTIVE_EVENT_COOLDOWN_SEC", 300, {
    min: 30,
    max: 86400
  });
  const proactiveNodeOfflineDebounceSec = parseIntegerEnv(
    env,
    "PROACTIVE_NODE_OFFLINE_DEBOUNCE_SEC",
    120,
    { min: 10, max: 3600 }
  );
  const proactiveEventModelRaw = readOptionalTrimmed(env, "PROACTIVE_EVENT_MODEL");
  const proactiveEventModel =
    proactiveEventModelRaw !== undefined
      ? parseModelSpec("PROACTIVE_EVENT_MODEL", proactiveEventModelRaw)
      : undefined;

  return {
    discordBotToken,
    allowedUserIds,
    allowedGuildIds,
    allowedChannelIds,
    autoThreadChannelIds,
    allowDm,
    threadAutoArchiveMinutes,
    ahubUrl,
    ahubToken,
    minimaxCnApiKey,
    minimaxCnBaseUrl,
    omcBaseUrl,
    omcApiKey,
    omcModelsTtlSec,
    omcProtocolRulesRaw,
    defaultModel,
    defaultThinkingLevel,
    defaultBusyMode,
    dataDir,
    memctlEnabled,
    memctlBin,
    memctlDevice,
    memctlSyncIntervalSec,
    agentMemoryDir,
    agentMemoryState,
    mynoteEnabled,
    mynoteBin,
    mynoteDataDir,
    mynoteConfigDir,
    mynoteActor,
    mynotePullTtlSec,
    mynoteAssistantBuffer,
    mynoteSoulBlockId,
    mynotePersonaTtlSec,
    mynoteRoutinesBuffer,
    mynoteRoutinesSyncIntervalSec,
    personaSoulMaxChars,
    personaMemoryMaxChars,
    botTimezone,
    approvalTtlSec,
    maxRoutines,
    maxOneShotRoutines,
    proactiveDefaultChannelId,
    proactiveDmUserId,
    proactiveMentionUser,
    quietHours,
    maxProactiveEventsPerDay,
    maxProactiveConcurrency,
    proactiveEventsEnabled,
    proactiveEventSources,
    proactiveEventCooldownSec,
    proactiveNodeOfflineDebounceSec,
    proactiveEventModel
  };
}

export function formatSafeConfigSummary(cfg: BotConfig): string {
  const summary = {
    ahubUrl: redactSecrets(cfg.ahubUrl),
    hasDiscordBotToken: cfg.discordBotToken.length > 0,
    hasAhubToken: cfg.ahubToken.length > 0,
    allowedUsersCount: cfg.allowedUserIds.length,
    allowedGuildsCount: cfg.allowedGuildIds.length,
    allowedChannelsCount: cfg.allowedChannelIds.length,
    autoThreadChannelsCount: cfg.autoThreadChannelIds?.length ?? 0,
    allowDm: cfg.allowDm,
    threadAutoArchiveMinutes: cfg.threadAutoArchiveMinutes,
    defaultModel: `${cfg.defaultModel.provider}/${cfg.defaultModel.modelId}`,
    defaultThinkingLevel: cfg.defaultThinkingLevel,
    defaultBusyMode: cfg.defaultBusyMode,
    hasMinimaxCnApiKey: cfg.minimaxCnApiKey !== undefined,
    minimaxCnBaseUrl: redactSecrets(cfg.minimaxCnBaseUrl),
    omcEnabled: cfg.omcBaseUrl !== undefined,
    omcBaseUrl: cfg.omcBaseUrl !== undefined ? redactSecrets(cfg.omcBaseUrl) : null,
    hasOmcApiKey: cfg.omcApiKey !== undefined,
    omcModelsTtlSec: cfg.omcModelsTtlSec,
    memctlEnabled: cfg.memctlEnabled,
    memctlDevice: cfg.memctlDevice,
    memctlSyncIntervalSec: cfg.memctlSyncIntervalSec ?? 600,
    mynoteEnabled: Boolean(cfg.mynoteEnabled),
    mynoteActor: cfg.mynoteActor ?? "agent:discord-bot",
    mynotePullTtlSec: cfg.mynotePullTtlSec ?? 30,
    mynoteAssistantBuffer: cfg.mynoteAssistantBuffer ?? null,
    mynotePersonaTtlSec: cfg.mynotePersonaTtlSec ?? 60,
    mynoteRoutinesBuffer: cfg.mynoteRoutinesBuffer ?? null,
    mynoteRoutinesSyncIntervalSec: cfg.mynoteRoutinesSyncIntervalSec ?? 60,
    botTimezone: cfg.botTimezone,
    approvalTtlSec: cfg.approvalTtlSec,
    maxRoutines: cfg.maxRoutines,
    maxOneShotRoutines: cfg.maxOneShotRoutines ?? 20,
    proactiveDefaultChannelConfigured: Boolean(cfg.proactiveDefaultChannelId),
    proactiveMentionUser: Boolean(cfg.proactiveMentionUser),
    quietHours: cfg.quietHours ?? null,
    proactiveEventsEnabled: Boolean(cfg.proactiveEventsEnabled),
    proactiveEventSources: cfg.proactiveEventSources ?? ALL_PROACTIVE_EVENT_SOURCES,
    proactiveEventCooldownSec: cfg.proactiveEventCooldownSec ?? 300,
    proactiveNodeOfflineDebounceSec: cfg.proactiveNodeOfflineDebounceSec ?? 120,
    maxProactiveEventsPerDay: cfg.maxProactiveEventsPerDay ?? 15,
    maxProactiveConcurrency: cfg.maxProactiveConcurrency ?? 2,
    proactiveEventModel: cfg.proactiveEventModel
      ? `${cfg.proactiveEventModel.provider}/${cfg.proactiveEventModel.modelId}`
      : null
  };
  return JSON.stringify(summary);
}
