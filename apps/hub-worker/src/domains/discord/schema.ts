import {
  CONTROL_CHARS_RE,
  DISCORD_BOT_TOKEN_RE,
  DISCORD_COMMAND_NAME_RE,
  DISCORD_PUBLIC_KEY_RE,
  KEY_ID_RE,
  MAX_ALLOWED_USERS,
  SNOWFLAKE_RE
} from "@ahub/contracts";
import {
  asOptionalBoolean,
  asOptionalString,
  asRecord,
  rejectUnknownKeys
} from "../../shared/json";
import { HubError } from "../../types";

export interface CreateDiscordAppInput {
  applicationId: string;
  publicKey: string;
  botToken: string;
  keyId: string;
  allowedUserIds: string[];
  commandName: string;
}

export interface PatchDiscordAppInput {
  keyId?: string;
  botToken?: string;
  allowedUserIds?: string[];
  commandName?: string;
  enabled?: boolean;
  name?: string;
}

function parseUserIdList(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_ALLOWED_USERS) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      `Field 'allowed_user_ids' must be an array of 1..${MAX_ALLOWED_USERS} Discord user IDs.`
    );
  }
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !SNOWFLAKE_RE.test(item)) {
      throw new HubError(400, "BAD_REQUEST", "Field 'allowed_user_ids' items must be Discord Snowflake IDs.");
    }
    if (seen.has(item)) {
      throw new HubError(400, "BAD_REQUEST", `Duplicate Discord user ID '${item}' in 'allowed_user_ids'.`);
    }
    seen.add(item);
  }
  return [...seen];
}

function parseField(obj: Record<string, unknown>, key: string, re: RegExp, what: string): string | undefined {
  const v = asOptionalString(obj, key);
  if (v !== undefined && !re.test(v)) {
    throw new HubError(400, "BAD_REQUEST", `Field '${key}' must be ${what}.`);
  }
  return v;
}

export function parseCreateDiscordAppRequest(raw: unknown): CreateDiscordAppInput {
  const obj = asRecord(raw, "DiscordAppCreateRequest");
  rejectUnknownKeys(
    obj,
    ["application_id", "public_key", "bot_token", "key_id", "allowed_user_ids", "command_name"],
    "DiscordAppCreateRequest"
  );
  const applicationId = parseField(obj, "application_id", SNOWFLAKE_RE, "a Discord Snowflake ID");
  const publicKey = parseField(obj, "public_key", DISCORD_PUBLIC_KEY_RE, "64 hex characters");
  const botToken = parseField(obj, "bot_token", DISCORD_BOT_TOKEN_RE, "1..256 visible ASCII characters");
  const keyId = parseField(obj, "key_id", KEY_ID_RE, "a key_* ID");
  if (!applicationId || !publicKey || !botToken || !keyId || obj["allowed_user_ids"] === undefined) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      "application_id, public_key, bot_token, key_id and allowed_user_ids are required."
    );
  }
  return {
    applicationId,
    publicKey: publicKey.toLowerCase(),
    botToken,
    keyId,
    allowedUserIds: parseUserIdList(obj["allowed_user_ids"]),
    commandName: parseField(obj, "command_name", DISCORD_COMMAND_NAME_RE, "^[a-z0-9_-]{1,32}$") ?? "ahub"
  };
}

export function parsePatchDiscordAppRequest(raw: unknown): PatchDiscordAppInput {
  const obj = asRecord(raw, "DiscordAppPatchRequest");
  rejectUnknownKeys(
    obj,
    ["key_id", "bot_token", "allowed_user_ids", "command_name", "enabled", "name"],
    "DiscordAppPatchRequest"
  );
  if (Object.keys(obj).length === 0) {
    throw new HubError(400, "BAD_REQUEST", "DiscordAppPatchRequest must specify at least one field.");
  }
  const out: PatchDiscordAppInput = {};
  const keyId = parseField(obj, "key_id", KEY_ID_RE, "a key_* ID");
  if (keyId !== undefined) out.keyId = keyId;
  const botToken = parseField(obj, "bot_token", DISCORD_BOT_TOKEN_RE, "1..256 visible ASCII characters");
  if (botToken !== undefined) out.botToken = botToken;
  if (obj["allowed_user_ids"] !== undefined) out.allowedUserIds = parseUserIdList(obj["allowed_user_ids"]);
  const commandName = parseField(obj, "command_name", DISCORD_COMMAND_NAME_RE, "^[a-z0-9_-]{1,32}$");
  if (commandName !== undefined) out.commandName = commandName;
  const enabled = asOptionalBoolean(obj, "enabled");
  if (enabled !== undefined) out.enabled = enabled;
  const name = asOptionalString(obj, "name", 100);
  if (name !== undefined) {
    if (CONTROL_CHARS_RE.test(name)) {
      throw new HubError(400, "BAD_REQUEST", "Field 'name' must not contain control characters.");
    }
    out.name = name;
  }
  return out;
}
