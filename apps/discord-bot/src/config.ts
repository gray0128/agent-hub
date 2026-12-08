import {
  CONTROL_CHARS_RE,
  DISCORD_BOT_TOKEN_RE,
  MAX_ALLOWED_USERS,
  SNOWFLAKE_RE
} from "@ahub/contracts";
import { redactSecrets } from "./redact";
import type { BotConfig, BusyMode, ModelSpec, ThinkingLevel } from "./types";

const VALID_THINKING_LEVELS: ReadonlySet<ThinkingLevel> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
]);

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
    readOptionalTrimmed(env, "DEFAULT_MODEL") ?? "minimax-cn/MiniMax-M4"
  );
  const defaultThinkingLevel = parseThinkingLevel(
    "DEFAULT_THINKING_LEVEL",
    readOptionalTrimmed(env, "DEFAULT_THINKING_LEVEL") ?? "medium"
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
    agentMemoryDir,
    agentMemoryState,
    mynoteEnabled,
    mynoteBin,
    mynoteDataDir,
    mynoteConfigDir,
    mynoteActor,
    mynotePullTtlSec,
    botTimezone,
    approvalTtlSec,
    maxRoutines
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
    mynoteEnabled: Boolean(cfg.mynoteEnabled),
    mynoteActor: cfg.mynoteActor ?? "agent:discord-bot",
    mynotePullTtlSec: cfg.mynotePullTtlSec ?? 30,
    botTimezone: cfg.botTimezone,
    approvalTtlSec: cfg.approvalTtlSec,
    maxRoutines: cfg.maxRoutines
  };
  return JSON.stringify(summary);
}
