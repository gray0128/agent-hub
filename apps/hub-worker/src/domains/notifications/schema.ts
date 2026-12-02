import {
  CHANNEL_ID_RE,
  CONTROL_CHARS_RE,
  DEFAULT_PUSH_EVENT_FILTER,
  DELIVERY_ID_RE,
  KEY_ID_RE,
  NODE_ID_RE,
  ROUTE_CHANNEL_KINDS as ROUTE_CHANNEL_KIND_LIST,
  SNOWFLAKE_RE
} from "@ahub/contracts";
import { normalizeWorkdirPath } from "../../shared/ids";
import {
  asOptionalBoolean,
  asOptionalString,
  asRecord,
  asRequiredString,
  parseEventFilter,
  parseIncludeRevokedQuery,
  rejectUnknownKeys
} from "../../shared/json";
import {
  type BarkChannelSecret,
  type DiscordTransport,
  type DiscordWebhookChannelSecret,
  HubError,
  type PushEventFilterKey,
  type RouteChannelKind,
  type WebPushSubscriptionSecret
} from "../../types";
import { validatePushEndpointUrl, validateSubscriptionKeys } from "../../web-push";
import { validateWebhookUrl } from "../../webhook-crypto";

export { parseIncludeRevokedQuery };

const DEVICE_KEY_INVALID_RE = /[\s\u0000-\u001f\u007f]/;
const ROUTE_CHANNEL_KINDS = new Set<RouteChannelKind>(ROUTE_CHANNEL_KIND_LIST);

export interface NormalizedBarkConfig {
  secret: BarkChannelSecret;
  targetHost: string;
  barkGroup: string;
  barkSound: string;
  hasAuthHeader: boolean;
}

export interface NormalizedDiscordConfig {
  secret: DiscordWebhookChannelSecret;
  targetHost: string;
  discordUsername: string;
}

export type CreateNotifyChannelInput =
  | {
      kind: "bark";
      name: string;
      enabled: boolean;
      normalized: NormalizedBarkConfig;
    }
  | {
      kind: "discord";
      transport: "webhook";
      name: string;
      enabled: boolean;
      normalized: NormalizedDiscordConfig;
    }
  | {
      kind: "discord";
      transport: "bot";
      name: string;
      enabled: boolean;
      discordAppId: string;
      channelId: string;
    };

export interface PatchNotifyChannelInput {
  name?: string;
  enabled?: boolean;
  serverUrl?: string;
  deviceKey?: string;
  group?: string;
  sound?: string;
  authHeader?: string;
  clearAuthHeader?: boolean;
  webhookUrl?: string;
  username?: string;
  discordTransport?: DiscordTransport;
  discordAppId?: string;
  channelId?: string;
}

export interface CreateNotifyRouteInput {
  name: string;
  nodeId: string;
  projectMatch: string;
  channelKind: RouteChannelKind;
  channelId: string;
  eventFilter: PushEventFilterKey[];
  enabled: boolean;
}

export interface PatchNotifyRouteInput {
  name?: string;
  nodeId?: string;
  projectMatch?: string;
  channelKind?: RouteChannelKind;
  channelId?: string;
  eventFilter?: PushEventFilterKey[];
  enabled?: boolean;
}

export interface ParsedCreatePushSubscription {
  label: string;
  subscription: WebPushSubscriptionSecret;
  endpointHost: string;
  nodeFilter: string[];
  eventFilter: PushEventFilterKey[];
}

export interface ParsedPatchPushSubscription {
  label?: string;
  enabled?: boolean;
  nodeFilter?: string[];
  eventFilter?: PushEventFilterKey[];
}

export function normalizeBarkConfig(input: {
  serverUrl: string;
  deviceKey?: string;
  group?: string;
  sound?: string;
  authHeader?: string;
}): NormalizedBarkConfig {
  const parsed = validateWebhookUrl(input.serverUrl);
  if (parsed.search || parsed.hash) {
    throw new Error("Bark server_url must not include query string or fragment.");
  }

  let pathname = parsed.pathname.replace(/\/+$/, "");
  const trimmedKey = (input.deviceKey ?? "").trim();
  let finalDeviceKey = trimmedKey;

  if (finalDeviceKey) {
    if (/\/push$/i.test(pathname)) {
      pathname = pathname.slice(0, -5).replace(/\/+$/, "");
    }
  } else {
    const segments = pathname.split("/").filter(Boolean);
    if (segments.length === 0) {
      throw new Error(
        "Bark device_key is required (or paste the full Bark App push URL including device key)."
      );
    }
    const lastSeg = segments.pop()!;
    let decodedKey = lastSeg;
    try {
      decodedKey = decodeURIComponent(lastSeg);
    } catch {
      throw new Error("Bark push URL contains malformed percent-encoding in device key segment.");
    }
    if (!decodedKey || decodedKey.toLowerCase() === "push") {
      throw new Error("Bark device_key is required when server_url ends with /push.");
    }
    finalDeviceKey = decodedKey;
    pathname = segments.length > 0 ? `/${segments.join("/")}` : "";
  }

  if (
    finalDeviceKey.length < 1 ||
    finalDeviceKey.length > 256 ||
    DEVICE_KEY_INVALID_RE.test(finalDeviceKey)
  ) {
    throw new Error(
      "Bark device_key must be 1..256 characters with no whitespace or control characters."
    );
  }

  const barkGroup = (input.group ?? "").trim();
  if (barkGroup.length > 64 || CONTROL_CHARS_RE.test(barkGroup)) {
    throw new Error("Bark group must be <= 64 characters without control characters.");
  }

  const barkSound = (input.sound ?? "").trim();
  if (barkSound.length > 64 || CONTROL_CHARS_RE.test(barkSound)) {
    throw new Error("Bark sound must be <= 64 characters without control characters.");
  }

  const authHeader = (input.authHeader ?? "").trim();
  if (authHeader.length > 512 || CONTROL_CHARS_RE.test(authHeader)) {
    throw new Error("Bark auth_header must be <= 512 characters without control characters.");
  }

  const normalizedServerUrl = `${parsed.origin}${pathname}`;
  const secret: BarkChannelSecret = {
    kind: "bark",
    server_url: normalizedServerUrl,
    device_key: finalDeviceKey,
    ...(barkGroup ? { group: barkGroup } : {}),
    ...(barkSound ? { sound: barkSound } : {}),
    ...(authHeader ? { auth_header: authHeader } : {})
  };

  return {
    secret,
    targetHost: parsed.host,
    barkGroup,
    barkSound,
    hasAuthHeader: Boolean(authHeader)
  };
}

export function normalizeDiscordConfig(input: {
  webhookUrl: string;
  username?: string;
}): NormalizedDiscordConfig {
  const parsed = validateWebhookUrl(input.webhookUrl);
  const lowerHost = parsed.hostname.toLowerCase();
  const isOfficialDiscordHost =
    lowerHost === "discord.com" ||
    lowerHost === "discordapp.com" ||
    lowerHost.endsWith(".discord.com") ||
    lowerHost.endsWith(".discordapp.com");

  if (isOfficialDiscordHost) {
    const match = /^\/api\/webhooks\/([^/]+)\/([^/]+)\/?$/.exec(parsed.pathname);
    if (!match || !match[1] || !match[2]) {
      throw new Error("Discord webhook_url must use /api/webhooks/<id>/<token>.");
    }
  }

  const discordUsername = (input.username ?? "").trim();
  if (discordUsername.length > 80 || CONTROL_CHARS_RE.test(discordUsername)) {
    throw new Error("Discord username must be <= 80 characters without control characters.");
  }

  const secret: DiscordWebhookChannelSecret = {
    kind: "discord",
    transport: "webhook",
    webhook_url: parsed.toString(),
    ...(discordUsername ? { username: discordUsername } : {})
  };

  return {
    secret,
    targetHost: parsed.host,
    discordUsername
  };
}

export function parseRedeliverRequest(raw: unknown): { deliveryId?: string } {
  if (raw === undefined || raw === null) {
    return {};
  }
  const obj = asRecord(raw, "RedeliverRequest");
  rejectUnknownKeys(obj, ["delivery_id"], "RedeliverRequest");
  const deliveryId = asOptionalString(obj, "delivery_id", 128);
  if (deliveryId !== undefined) {
    const trimmed = deliveryId.trim();
    if (!DELIVERY_ID_RE.test(trimmed)) {
      throw new HubError(400, "BAD_REQUEST", "Invalid delivery_id format.");
    }
    return { deliveryId: trimmed };
  }
  return {};
}

function parseNodeFilter(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw new HubError(400, "BAD_REQUEST", "node_filter must be an array.");
  }
  if (raw.length > 100) {
    throw new HubError(400, "BAD_REQUEST", "node_filter exceeds max length 100.");
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !NODE_ID_RE.test(item)) {
      throw new HubError(400, "BAD_REQUEST", "Invalid node ID in node_filter.");
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function parseCreatePushSubscriptionRequest(
  raw: unknown,
  allowLoopbackForTest: boolean
): ParsedCreatePushSubscription {
  const obj = asRecord(raw, "CreatePushSubscriptionRequest");
  rejectUnknownKeys(
    obj,
    ["label", "subscription", "node_filter", "event_filter"],
    "CreatePushSubscriptionRequest"
  );
  const label = asRequiredString(obj, "label", 1, 128).trim();
  if (!label) {
    throw new HubError(400, "BAD_REQUEST", "Field 'label' must not be empty.");
  }

  const subObj = asRecord(obj["subscription"], "subscription");
  rejectUnknownKeys(subObj, ["endpoint", "keys"], "subscription");
  const endpointRaw = asRequiredString(subObj, "endpoint", 1, 2048);

  const keysObj = asRecord(subObj["keys"], "subscription.keys");
  rejectUnknownKeys(keysObj, ["p256dh", "auth"], "subscription.keys");
  const p256dh = asRequiredString(keysObj, "p256dh", 1, 256).trim();
  const auth = asRequiredString(keysObj, "auth", 1, 128).trim();

  let parsedUrl: URL;
  try {
    parsedUrl = validatePushEndpointUrl(endpointRaw, allowLoopbackForTest);
    validateSubscriptionKeys({ p256dh, auth });
  } catch (err) {
    throw new HubError(400, "BAD_REQUEST", err instanceof Error ? err.message : "Invalid push subscription.");
  }

  const nodeFilter = obj["node_filter"] !== undefined ? parseNodeFilter(obj["node_filter"]) : [];
  const eventFilter =
    obj["event_filter"] !== undefined
      ? parseEventFilter(obj["event_filter"])
      : [...DEFAULT_PUSH_EVENT_FILTER];

  return {
    label,
    subscription: {
      endpoint: parsedUrl.toString(),
      keys: { p256dh, auth }
    },
    endpointHost: parsedUrl.host,
    nodeFilter,
    eventFilter
  };
}

export function parsePatchPushSubscriptionRequest(raw: unknown): ParsedPatchPushSubscription {
  const obj = asRecord(raw, "PatchPushSubscriptionRequest");
  rejectUnknownKeys(
    obj,
    ["label", "enabled", "node_filter", "event_filter"],
    "PatchPushSubscriptionRequest"
  );
  if (Object.keys(obj).length === 0) {
    throw new HubError(400, "BAD_REQUEST", "PatchPushSubscriptionRequest must specify at least one field.");
  }

  const out: ParsedPatchPushSubscription = {};
  if (obj["label"] !== undefined) {
    const label = asRequiredString(obj, "label", 1, 128).trim();
    if (!label) {
      throw new HubError(400, "BAD_REQUEST", "Field 'label' must not be empty.");
    }
    out.label = label;
  }
  const enabled = asOptionalBoolean(obj, "enabled");
  if (enabled !== undefined) {
    out.enabled = enabled;
  }
  if (obj["node_filter"] !== undefined) {
    out.nodeFilter = parseNodeFilter(obj["node_filter"]);
  }
  if (obj["event_filter"] !== undefined) {
    out.eventFilter = parseEventFilter(obj["event_filter"]);
  }
  return out;
}

function asSnowflake(obj: Record<string, unknown>, key: string, required: boolean): string | undefined {
  const v = asOptionalString(obj, key);
  if (v === undefined && !required) return undefined;
  if (v === undefined || !SNOWFLAKE_RE.test(v)) {
    throw new HubError(400, "BAD_REQUEST", `Field '${key}' must be a Discord Snowflake ID.`);
  }
  return v;
}

export function parseCreateNotifyChannelRequest(raw: unknown): CreateNotifyChannelInput {
  const obj = asRecord(raw, "CreateNotifyChannelRequest");
  const kind = asRequiredString(obj, "kind");
  const name = asRequiredString(obj, "name", 1, 128).trim();
  if (!name) {
    throw new HubError(400, "BAD_REQUEST", "Field 'name' must not be empty.");
  }
  const enabled = asOptionalBoolean(obj, "enabled") ?? true;

  if (kind === "bark") {
    rejectUnknownKeys(
      obj,
      ["kind", "name", "server_url", "device_key", "group", "sound", "auth_header", "enabled"],
      "CreateNotifyChannelRequest"
    );
    const serverUrl = asRequiredString(obj, "server_url", 1, 2048);
    const deviceKey = asOptionalString(obj, "device_key", 256);
    const group = asOptionalString(obj, "group", 64);
    const sound = asOptionalString(obj, "sound", 64);
    const authHeader = asOptionalString(obj, "auth_header", 512);
    try {
      const normalized = normalizeBarkConfig({
        serverUrl,
        deviceKey,
        group,
        sound,
        authHeader
      });
      return { kind: "bark", name, enabled, normalized };
    } catch (err) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        err instanceof Error ? err.message : "Invalid Bark channel configuration."
      );
    }
  }

  if (kind === "discord") {
    const transport = asOptionalString(obj, "discord_transport") ?? "webhook";
    if (transport === "bot") {
      rejectUnknownKeys(
        obj,
        ["kind", "discord_transport", "name", "discord_app_id", "channel_id", "enabled"],
        "CreateNotifyChannelRequest"
      );
      return {
        kind: "discord",
        transport: "bot",
        name,
        enabled,
        discordAppId: asSnowflake(obj, "discord_app_id", true)!,
        channelId: asSnowflake(obj, "channel_id", true)!
      };
    }
    if (transport !== "webhook") {
      throw new HubError(400, "BAD_REQUEST", "Field 'discord_transport' must be 'webhook' or 'bot'.");
    }
    rejectUnknownKeys(
      obj,
      ["kind", "discord_transport", "name", "webhook_url", "username", "enabled"],
      "CreateNotifyChannelRequest"
    );
    const webhookUrl = asRequiredString(obj, "webhook_url", 1, 2048);
    const username = asOptionalString(obj, "username", 80);
    try {
      const normalized = normalizeDiscordConfig({ webhookUrl, username });
      return { kind: "discord", transport: "webhook", name, enabled, normalized };
    } catch (err) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        err instanceof Error ? err.message : "Invalid Discord channel configuration."
      );
    }
  }

  throw new HubError(400, "BAD_REQUEST", `Unsupported channel kind '${kind}'. Must be 'bark' or 'discord'.`);
}

export function parsePatchNotifyChannelRequest(raw: unknown): PatchNotifyChannelInput {
  const obj = asRecord(raw, "PatchNotifyChannelRequest");
  rejectUnknownKeys(
    obj,
    [
      "name",
      "enabled",
      "server_url",
      "device_key",
      "group",
      "sound",
      "auth_header",
      "clear_auth_header",
      "webhook_url",
      "username",
      "discord_transport",
      "discord_app_id",
      "channel_id"
    ],
    "PatchNotifyChannelRequest"
  );
  if (Object.keys(obj).length === 0) {
    throw new HubError(400, "BAD_REQUEST", "PatchNotifyChannelRequest must specify at least one field.");
  }

  const out: PatchNotifyChannelInput = {};
  if (obj["name"] !== undefined) {
    const name = asRequiredString(obj, "name", 1, 128).trim();
    if (!name) {
      throw new HubError(400, "BAD_REQUEST", "Field 'name' must not be empty.");
    }
    out.name = name;
  }
  const enabled = asOptionalBoolean(obj, "enabled");
  if (enabled !== undefined) {
    out.enabled = enabled;
  }

  const serverUrl = asOptionalString(obj, "server_url", 2048);
  const deviceKey = asOptionalString(obj, "device_key", 256);
  const group = asOptionalString(obj, "group", 64);
  const sound = asOptionalString(obj, "sound", 64);
  const authHeader = asOptionalString(obj, "auth_header", 512);
  const clearAuthHeader = asOptionalBoolean(obj, "clear_auth_header");

  const webhookUrl = asOptionalString(obj, "webhook_url", 2048);
  const username = asOptionalString(obj, "username", 80);
  const discordTransport = asOptionalString(obj, "discord_transport");
  if (discordTransport !== undefined && discordTransport !== "webhook" && discordTransport !== "bot") {
    throw new HubError(400, "BAD_REQUEST", "Field 'discord_transport' must be 'webhook' or 'bot'.");
  }
  const discordAppId = asSnowflake(obj, "discord_app_id", false);
  const channelId = asSnowflake(obj, "channel_id", false);
  const hasBot = discordAppId !== undefined || channelId !== undefined;

  const hasBark =
    serverUrl !== undefined ||
    deviceKey !== undefined ||
    group !== undefined ||
    sound !== undefined ||
    authHeader !== undefined ||
    clearAuthHeader !== undefined;
  const hasDiscord = webhookUrl !== undefined || username !== undefined;

  if (hasBark && (hasDiscord || hasBot)) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      "Cannot mix Bark fields and Discord fields in PatchNotifyChannelRequest."
    );
  }
  if (hasDiscord && hasBot) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      "Cannot mix Discord webhook fields and Discord Bot fields in PatchNotifyChannelRequest."
    );
  }
  if (clearAuthHeader === true && authHeader !== undefined && authHeader.trim() !== "") {
    throw new HubError(400, "BAD_REQUEST", "Cannot combine clear_auth_header=true with auth_header.");
  }

  if (serverUrl !== undefined) {
    if (!serverUrl.trim()) {
      throw new HubError(400, "BAD_REQUEST", "Field 'server_url' must not be empty.");
    }
    out.serverUrl = serverUrl;
  }
  if (deviceKey !== undefined) {
    if (!deviceKey.trim()) {
      throw new HubError(400, "BAD_REQUEST", "Field 'device_key' must not be empty when provided.");
    }
    out.deviceKey = deviceKey;
  }
  if (group !== undefined) out.group = group;
  if (sound !== undefined) out.sound = sound;
  if (authHeader !== undefined) out.authHeader = authHeader;
  if (clearAuthHeader !== undefined) out.clearAuthHeader = clearAuthHeader;
  if (webhookUrl !== undefined) {
    if (!webhookUrl.trim()) {
      throw new HubError(400, "BAD_REQUEST", "Field 'webhook_url' must not be empty.");
    }
    out.webhookUrl = webhookUrl;
  }
  if (username !== undefined) out.username = username;
  if (discordTransport !== undefined) out.discordTransport = discordTransport;
  if (discordAppId !== undefined) out.discordAppId = discordAppId;
  if (channelId !== undefined) out.channelId = channelId;

  return out;
}

function parseRouteProjectMatch(raw: string): string {
  const trimmed = raw.trim();
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new HubError(400, "BAD_REQUEST", "Field 'project_match' must not contain control characters.");
  }
  return normalizeWorkdirPath(trimmed);
}

export function parseCreateNotifyRouteRequest(raw: unknown): CreateNotifyRouteInput {
  const obj = asRecord(raw, "CreateNotifyRouteRequest");
  rejectUnknownKeys(
    obj,
    ["name", "node_id", "project_match", "channel_kind", "channel_id", "event_filter", "enabled"],
    "CreateNotifyRouteRequest"
  );

  const name = (asOptionalString(obj, "name", 128) ?? "").trim();
  const nodeId = (asOptionalString(obj, "node_id", 64) ?? "").trim();
  if (nodeId !== "" && !NODE_ID_RE.test(nodeId)) {
    throw new HubError(400, "BAD_REQUEST", "Invalid node_id format.");
  }
  const projectMatch = parseRouteProjectMatch(asOptionalString(obj, "project_match", 256) ?? "");
  const channelKindRaw = asRequiredString(obj, "channel_kind");
  if (!ROUTE_CHANNEL_KINDS.has(channelKindRaw as RouteChannelKind)) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      `Invalid channel_kind '${channelKindRaw}'. Must be 'bark', 'discord', or 'bot_webhook'.`
    );
  }
  const channelKind = channelKindRaw as RouteChannelKind;
  const channelId = asRequiredString(obj, "channel_id", 1, 128).trim();
  if (channelKind === "bot_webhook") {
    if (!KEY_ID_RE.test(channelId)) {
      throw new HubError(400, "BAD_REQUEST", "Invalid bot_webhook channel_id format (expected key_*).");
    }
  } else if (!CHANNEL_ID_RE.test(channelId)) {
    throw new HubError(400, "BAD_REQUEST", "Invalid external channel_id format (expected chn_*).");
  }

  const eventFilter =
    obj["event_filter"] !== undefined
      ? parseEventFilter(obj["event_filter"])
      : [...DEFAULT_PUSH_EVENT_FILTER];
  const enabled = asOptionalBoolean(obj, "enabled") ?? true;

  return {
    name,
    nodeId,
    projectMatch,
    channelKind,
    channelId,
    eventFilter,
    enabled
  };
}

export function parsePatchNotifyRouteRequest(raw: unknown): PatchNotifyRouteInput {
  const obj = asRecord(raw, "PatchNotifyRouteRequest");
  rejectUnknownKeys(
    obj,
    ["name", "node_id", "project_match", "channel_kind", "channel_id", "event_filter", "enabled"],
    "PatchNotifyRouteRequest"
  );
  if (Object.keys(obj).length === 0) {
    throw new HubError(400, "BAD_REQUEST", "PatchNotifyRouteRequest must specify at least one field.");
  }

  const out: PatchNotifyRouteInput = {};
  if (obj["name"] !== undefined) {
    out.name = (asOptionalString(obj, "name", 128) ?? "").trim();
  }
  if (obj["node_id"] !== undefined) {
    const nodeId = (asOptionalString(obj, "node_id", 64) ?? "").trim();
    if (nodeId !== "" && !NODE_ID_RE.test(nodeId)) {
      throw new HubError(400, "BAD_REQUEST", "Invalid node_id format.");
    }
    out.nodeId = nodeId;
  }
  if (obj["project_match"] !== undefined) {
    out.projectMatch = parseRouteProjectMatch(asOptionalString(obj, "project_match", 256) ?? "");
  }
  if (obj["channel_kind"] !== undefined) {
    const kindRaw = asRequiredString(obj, "channel_kind");
    if (!ROUTE_CHANNEL_KINDS.has(kindRaw as RouteChannelKind)) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        `Invalid channel_kind '${kindRaw}'. Must be 'bark', 'discord', or 'bot_webhook'.`
      );
    }
    out.channelKind = kindRaw as RouteChannelKind;
  }
  if (obj["channel_id"] !== undefined) {
    const channelId = asRequiredString(obj, "channel_id", 1, 128).trim();
    if (!KEY_ID_RE.test(channelId) && !CHANNEL_ID_RE.test(channelId)) {
      throw new HubError(400, "BAD_REQUEST", "Invalid channel_id format.");
    }
    out.channelId = channelId;
  }
  if (out.channelKind !== undefined && out.channelId !== undefined) {
    if (out.channelKind === "bot_webhook" && !KEY_ID_RE.test(out.channelId)) {
      throw new HubError(400, "BAD_REQUEST", "Invalid bot_webhook channel_id format (expected key_*).");
    }
    if (out.channelKind !== "bot_webhook" && !CHANNEL_ID_RE.test(out.channelId)) {
      throw new HubError(400, "BAD_REQUEST", "Invalid external channel_id format (expected chn_*).");
    }
  }
  if (obj["event_filter"] !== undefined) {
    out.eventFilter = parseEventFilter(obj["event_filter"]);
  }
  const enabled = asOptionalBoolean(obj, "enabled");
  if (enabled !== undefined) {
    out.enabled = enabled;
  }

  return out;
}
