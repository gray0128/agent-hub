import { createHash } from "node:crypto";
import { SNOWFLAKE_RE } from "@ahub/contracts";
import { canonicalJson } from "../agent/approval-gate";
import type {
  BotConfig,
  ProactiveDeliveryMode,
  ProviderRegistryPort,
  RoutineMissedPolicy,
  RoutinePolicy,
  RoutineRow,
  ThinkingLevel
} from "../types";
import { validateCronSchedule } from "./scheduler";

export const AHUB_ROUTINE_SCHEMA = "ahub-routine/v1";

export const ALLOWED_ROUTINE_FRONTMATTER_KEYS: readonly string[] = [
  "schema",
  "name",
  "cron",
  "enabled",
  "timezone",
  "policy",
  "delivery_mode",
  "target_channel_id",
  "silent_if_noop",
  "respect_quiet_hours",
  "missed_policy",
  "model",
  "thinking_level",
  "pinned_node_id",
  "pinned_workdir",
  "pinned_agent"
];

const ALLOWED_KEY_SET: ReadonlySet<string> = new Set(ALLOWED_ROUTINE_FRONTMATTER_KEYS);
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const NODE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const AGENT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const THINKING_LEVELS: ReadonlySet<ThinkingLevel> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
]);

export const DEFAULT_ROUTINE_TEMPLATE = `---
schema: ahub-routine/v1
name: daily-hub-digest
enabled: false
cron: "0 9 * * 1-5"
timezone: Asia/Shanghai
policy: read_only
delivery_mode: thread
silent_if_noop: true
respect_quiet_hours: true
missed_policy: skip
---
汇总过去 24 小时 agent-hub 的失败任务、节点离线情况与待人工确认事件，仅保留需要关注的条目。
`;

export interface RoutineSpecInput {
  readonly name: string;
  readonly cronExpr: string;
  readonly timezone: string;
  readonly prompt: string;
  readonly targetChannelId: string;
  readonly enabled: boolean;
  readonly policy: RoutinePolicy;
  readonly deliveryMode: ProactiveDeliveryMode;
  readonly silentIfNoop: boolean;
  readonly respectQuietHours: boolean;
  readonly missedPolicy: RoutineMissedPolicy;
  readonly pinnedNodeId: string | null;
  readonly pinnedWorkdir: string | null;
  readonly pinnedAgent: string | null;
  readonly modelProvider: string | null;
  readonly modelId: string | null;
  readonly thinkingLevel: ThinkingLevel | null;
}

export type ParseRoutineBlockResult =
  | { readonly kind: "ignored" }
  | { readonly kind: "invalid"; readonly error: string; readonly nameHint?: string }
  | {
      readonly kind: "routine";
      readonly spec: RoutineSpecInput;
      readonly specHash: string;
      readonly pinnedFingerprint: string | null;
      readonly nextRunAt: string;
    };

function stripBom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

function unquoteYamlScalar(raw: string): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "~") {
    return { ok: true, value: "" };
  }
  if (trimmed.startsWith('"')) {
    if (trimmed.length < 2 || !trimmed.endsWith('"')) {
      return { ok: false, error: "Unterminated double-quoted YAML scalar." };
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed !== "string") {
        return { ok: false, error: "Invalid double-quoted YAML scalar." };
      }
      return { ok: true, value: parsed };
    } catch {
      return { ok: false, error: `Invalid double-quoted YAML scalar: ${trimmed}` };
    }
  }
  if (trimmed.startsWith("'")) {
    if (trimmed.length < 2 || !trimmed.endsWith("'")) {
      return { ok: false, error: "Unterminated single-quoted YAML scalar." };
    }
    const inner = trimmed.slice(1, -1).replace(/''/g, "'");
    return { ok: true, value: inner };
  }
  return { ok: true, value: trimmed };
}

function parseYamlBool(raw: string, key: string): boolean {
  const lower = raw.trim().toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  throw new Error(`Field '${key}' must be boolean 'true' or 'false' (got '${raw}').`);
}

function extractFrontmatterAndBody(
  rawContent: string
):
  | { readonly kind: "ignored" }
  | { readonly kind: "invalid"; readonly error: string }
  | {
      readonly kind: "parsed";
      readonly fields: ReadonlyMap<string, string>;
      readonly body: string;
      readonly frontmatterLines: readonly string[];
    } {
  const normalized = stripBom(rawContent).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");

  let firstNonEmpty = 0;
  while (firstNonEmpty < lines.length && lines[firstNonEmpty]!.trim() === "") {
    firstNonEmpty += 1;
  }
  if (firstNonEmpty >= lines.length) {
    return { kind: "ignored" };
  }

  if (lines[firstNonEmpty]!.trim() !== "---") {
    if (normalized.includes("ahub-routine/")) {
      return {
        kind: "invalid",
        error: "Routine block must start with a YAML frontmatter '---' delimiter."
      };
    }
    return { kind: "ignored" };
  }

  let endIdx = -1;
  for (let i = firstNonEmpty + 1; i < lines.length; i++) {
    if (lines[i]!.trim() === "---") {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) {
    return {
      kind: "invalid",
      error: "Routine frontmatter is missing closing '---' delimiter."
    };
  }

  const frontmatterLines = lines.slice(firstNonEmpty + 1, endIdx);
  const fields = new Map<string, string>();
  for (let idx = 0; idx < frontmatterLines.length; idx++) {
    const rawLine = frontmatterLines[idx]!;
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) {
      continue;
    }
    if (/^\s/.test(rawLine)) {
      return {
        kind: "invalid",
        error: `Nested or indented YAML is not allowed in routine frontmatter (line ${idx + 2}).`
      };
    }
    const colonIdx = rawLine.indexOf(":");
    if (colonIdx <= 0) {
      return {
        kind: "invalid",
        error: `Malformed frontmatter line (expected 'key: value' on line ${idx + 2}).`
      };
    }
    const key = rawLine.slice(0, colonIdx).trim();
    if (!/^[a-z][a-z0-9_]*$/.test(key)) {
      return {
        kind: "invalid",
        error: `Invalid frontmatter key '${key}'.`
      };
    }
    if (!ALLOWED_KEY_SET.has(key)) {
      return {
        kind: "invalid",
        error: `Unknown frontmatter key '${key}'. Allowed keys: ${ALLOWED_ROUTINE_FRONTMATTER_KEYS.join(", ")}.`
      };
    }
    if (fields.has(key)) {
      return {
        kind: "invalid",
        error: `Duplicate frontmatter key '${key}'.`
      };
    }

    const rawVal = rawLine.slice(colonIdx + 1);
    const unquoted = unquoteYamlScalar(rawVal);
    if (!unquoted.ok) {
      return { kind: "invalid", error: `${key}: ${unquoted.error}` };
    }
    fields.set(key, unquoted.value);
  }

  const body = lines.slice(endIdx + 1).join("\n").trim();
  return { kind: "parsed", fields, body, frontmatterLines };
}

export function computeRoutineSpecHash(spec: RoutineSpecInput): string {
  const payload = canonicalJson({
    name: spec.name,
    cronExpr: spec.cronExpr,
    timezone: spec.timezone,
    prompt: spec.prompt.trim(),
    targetChannelId: spec.targetChannelId,
    enabled: spec.enabled,
    policy: spec.policy,
    deliveryMode: spec.deliveryMode,
    silentIfNoop: spec.silentIfNoop,
    respectQuietHours: spec.respectQuietHours,
    missedPolicy: spec.missedPolicy,
    pinnedNodeId: spec.pinnedNodeId,
    pinnedWorkdir: spec.pinnedWorkdir,
    pinnedAgent: spec.pinnedAgent,
    modelProvider: spec.modelProvider,
    modelId: spec.modelId,
    thinkingLevel: spec.thinkingLevel
  });
  return createHash("sha256").update(payload).digest("hex");
}

export function computePinnedDispatchFingerprint(spec: {
  readonly name: string;
  readonly cronExpr: string;
  readonly timezone: string;
  readonly pinnedNodeId: string | null;
  readonly pinnedWorkdir: string | null;
  readonly pinnedAgent: string | null;
  readonly prompt: string;
}): string {
  const payload = canonicalJson({
    name: spec.name,
    cronExpr: spec.cronExpr,
    timezone: spec.timezone,
    pinnedNodeId: spec.pinnedNodeId ?? "",
    pinnedWorkdir: spec.pinnedWorkdir ?? "",
    pinnedAgent: spec.pinnedAgent ?? "",
    prompt: spec.prompt.trim()
  });
  return createHash("sha256").update(payload).digest("hex");
}

export function parseRoutineMarkdownBlock(
  content: string,
  opts: {
    readonly config: BotConfig;
    readonly providerRegistry?: ProviderRegistryPort;
    readonly nowMs?: number;
  }
): ParseRoutineBlockResult {
  const extracted = extractFrontmatterAndBody(content);
  if (extracted.kind === "ignored") {
    return { kind: "ignored" };
  }
  if (extracted.kind === "invalid") {
    return extracted;
  }

  const { fields, body } = extracted;
  const schema = fields.get("schema") ?? "";
  const nameHint = fields.get("name")?.trim() || undefined;
  if (!schema) {
    return {
      kind: "invalid",
      error: `Missing required frontmatter key 'schema' (expected '${AHUB_ROUTINE_SCHEMA}').`,
      nameHint
    };
  }
  if (schema !== AHUB_ROUTINE_SCHEMA) {
    return {
      kind: "invalid",
      error: `Unsupported routine schema '${schema}' (expected '${AHUB_ROUTINE_SCHEMA}').`,
      nameHint
    };
  }

  try {
    const name = (fields.get("name") ?? "").trim();
    if (!name || name.length > 64 || CONTROL_CHARS_RE.test(name)) {
      throw new Error("Field 'name' must be 1..64 non-control characters.");
    }

    const cronExpr = (fields.get("cron") ?? "").trim();
    if (!cronExpr) {
      throw new Error("Field 'cron' is required.");
    }

    const timezone = (fields.get("timezone") ?? "").trim() || opts.config.botTimezone;
    const { nextRunAt } = validateCronSchedule(cronExpr, timezone, opts.nowMs ?? Date.now());

    const enabledRaw = fields.get("enabled");
    const enabled = enabledRaw !== undefined && enabledRaw !== "" ? parseYamlBool(enabledRaw, "enabled") : true;

    const policyRaw = (fields.get("policy") ?? "").trim() || "read_only";
    if (policyRaw !== "read_only" && policyRaw !== "pinned_dispatch") {
      throw new Error(`Field 'policy' must be 'read_only' or 'pinned_dispatch' (got '${policyRaw}').`);
    }
    const policy: RoutinePolicy = policyRaw;

    const deliveryRaw = (fields.get("delivery_mode") ?? "").trim() || "thread";
    if (deliveryRaw !== "thread" && deliveryRaw !== "dm" && deliveryRaw !== "channel") {
      throw new Error(
        `Field 'delivery_mode' must be 'thread', 'dm', or 'channel' (got '${deliveryRaw}').`
      );
    }
    const deliveryMode: ProactiveDeliveryMode = deliveryRaw;
    if (deliveryMode === "dm" && !opts.config.allowDm) {
      throw new Error("DM_DISABLED: delivery_mode='dm' is forbidden while ALLOW_DM=false.");
    }

    const explicitTargetChannel = (fields.get("target_channel_id") ?? "").trim();
    const defaultTargetChannel =
      opts.config.proactiveDefaultChannelId ??
      opts.config.allowedChannelIds[0] ??
      (deliveryMode === "dm" ? (opts.config.proactiveDmUserId ?? opts.config.allowedUserIds[0]) : undefined);
    const targetChannelId = explicitTargetChannel || defaultTargetChannel || "";
    if (!targetChannelId || !SNOWFLAKE_RE.test(targetChannelId)) {
      throw new Error(
        "Field 'target_channel_id' is missing or not a valid Discord snowflake (and no default channel is configured)."
      );
    }
    if (
      deliveryMode !== "dm" &&
      opts.config.allowedChannelIds.length > 0 &&
      !opts.config.allowedChannelIds.includes(targetChannelId)
    ) {
      throw new Error(
        `CHANNEL_NOT_ALLOWED: target_channel_id '${targetChannelId}' is not in ALLOWED_CHANNEL_IDS.`
      );
    }

    const silentRaw = fields.get("silent_if_noop");
    const silentIfNoop =
      silentRaw !== undefined && silentRaw !== ""
        ? parseYamlBool(silentRaw, "silent_if_noop")
        : true;

    const quietRaw = fields.get("respect_quiet_hours");
    const respectQuietHours =
      quietRaw !== undefined && quietRaw !== ""
        ? parseYamlBool(quietRaw, "respect_quiet_hours")
        : true;

    const missedRaw = (fields.get("missed_policy") ?? "").trim() || "skip";
    if (missedRaw !== "skip" && missedRaw !== "catch_up_once") {
      throw new Error(
        `Field 'missed_policy' must be 'skip' or 'catch_up_once' (got '${missedRaw}').`
      );
    }
    const missedPolicy: RoutineMissedPolicy = missedRaw;

    const modelRaw = (fields.get("model") ?? "").trim();
    let modelProvider: string | null = null;
    let modelId: string | null = null;
    if (modelRaw) {
      if (CONTROL_CHARS_RE.test(modelRaw)) {
        throw new Error("Field 'model' must not contain control characters.");
      }
      const slashIdx = modelRaw.indexOf("/");
      if (slashIdx <= 0 || slashIdx >= modelRaw.length - 1) {
        throw new Error(`Field 'model' must use '<provider>/<modelId>' format (got '${modelRaw}').`);
      }
      modelProvider = modelRaw.slice(0, slashIdx).trim();
      modelId = modelRaw.slice(slashIdx + 1).trim();
      if (opts.providerRegistry && !opts.providerRegistry.hasModel(modelProvider, modelId)) {
        throw new Error(`Model '${modelProvider}/${modelId}' is not available in provider catalog.`);
      }
    }

    const thinkingRaw = (fields.get("thinking_level") ?? "").trim();
    let thinkingLevel: ThinkingLevel | null = null;
    if (thinkingRaw) {
      if (!THINKING_LEVELS.has(thinkingRaw as ThinkingLevel)) {
        throw new Error(
          `Field 'thinking_level' must be one of off|minimal|low|medium|high|xhigh|max (got '${thinkingRaw}').`
        );
      }
      thinkingLevel = thinkingRaw as ThinkingLevel;
    }

    let pinnedNodeId: string | null = null;
    let pinnedWorkdir: string | null = null;
    let pinnedAgent: string | null = null;
    if (policy === "pinned_dispatch") {
      const rawNode = (fields.get("pinned_node_id") ?? "").trim();
      const rawDir = (fields.get("pinned_workdir") ?? "").trim();
      const rawAgent = (fields.get("pinned_agent") ?? "").trim();
      if (!rawNode || !rawDir || !rawAgent) {
        throw new Error(
          "policy='pinned_dispatch' requires pinned_node_id, pinned_workdir, and pinned_agent."
        );
      }
      if (!NODE_ID_RE.test(rawNode)) {
        throw new Error(`Invalid pinned_node_id '${rawNode}'.`);
      }
      if (CONTROL_CHARS_RE.test(rawDir) || rawDir.length > 512) {
        throw new Error("Invalid pinned_workdir.");
      }
      if (!AGENT_NAME_RE.test(rawAgent)) {
        throw new Error(`Invalid pinned_agent '${rawAgent}'.`);
      }
      pinnedNodeId = rawNode;
      pinnedWorkdir = rawDir;
      pinnedAgent = rawAgent;
    }

    if (!body || body.length > 16_000) {
      throw new Error("Routine Markdown prompt body must be 1..16000 characters.");
    }

    const spec: RoutineSpecInput = {
      name,
      cronExpr,
      timezone,
      prompt: body,
      targetChannelId,
      enabled,
      policy,
      deliveryMode,
      silentIfNoop,
      respectQuietHours,
      missedPolicy,
      pinnedNodeId,
      pinnedWorkdir,
      pinnedAgent,
      modelProvider,
      modelId,
      thinkingLevel
    };

    const specHash = computeRoutineSpecHash(spec);
    const pinnedFingerprint =
      policy === "pinned_dispatch" ? computePinnedDispatchFingerprint(spec) : null;

    return {
      kind: "routine",
      spec,
      specHash,
      pinnedFingerprint,
      nextRunAt
    };
  } catch (err) {
    return {
      kind: "invalid",
      error: err instanceof Error ? err.message : String(err),
      nameHint
    };
  }
}

function formatYamlScalar(value: string): string {
  if (
    value === "" ||
    value === "true" ||
    value === "false" ||
    value === "null" ||
    value === "~" ||
    /^\s|\s$/.test(value) ||
    /[:#"'{}[\],&*!|>%@`?\n\r\t]/.test(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}

export function serializeRoutineMarkdownBlock(spec: RoutineSpecInput): string {
  const lines: string[] = [
    "---",
    `schema: ${AHUB_ROUTINE_SCHEMA}`,
    `name: ${formatYamlScalar(spec.name)}`,
    `enabled: ${spec.enabled ? "true" : "false"}`,
    `cron: ${JSON.stringify(spec.cronExpr)}`,
    `timezone: ${formatYamlScalar(spec.timezone)}`,
    `policy: ${spec.policy}`,
    `delivery_mode: ${spec.deliveryMode}`,
    `target_channel_id: ${formatYamlScalar(spec.targetChannelId)}`,
    `silent_if_noop: ${spec.silentIfNoop ? "true" : "false"}`,
    `respect_quiet_hours: ${spec.respectQuietHours ? "true" : "false"}`,
    `missed_policy: ${spec.missedPolicy}`
  ];

  if (spec.modelProvider && spec.modelId) {
    lines.push(`model: ${formatYamlScalar(`${spec.modelProvider}/${spec.modelId}`)}`);
  }
  if (spec.thinkingLevel) {
    lines.push(`thinking_level: ${spec.thinkingLevel}`);
  }
  if (spec.policy === "pinned_dispatch") {
    lines.push(`pinned_node_id: ${formatYamlScalar(spec.pinnedNodeId ?? "")}`);
    lines.push(`pinned_workdir: ${formatYamlScalar(spec.pinnedWorkdir ?? "")}`);
    lines.push(`pinned_agent: ${formatYamlScalar(spec.pinnedAgent ?? "")}`);
  }

  lines.push("---", spec.prompt.trim(), "");
  return lines.join("\n");
}

export function routineRowToSpecInput(row: RoutineRow): RoutineSpecInput {
  return {
    name: row.name,
    cronExpr: row.cron_expr,
    timezone: row.timezone,
    prompt: row.prompt,
    targetChannelId: row.target_channel_id,
    enabled: row.enabled,
    policy: row.policy,
    deliveryMode: row.delivery_mode,
    silentIfNoop: row.silent_if_noop,
    respectQuietHours: row.respect_quiet_hours,
    missedPolicy: row.missed_policy,
    pinnedNodeId: row.pinned_node_id,
    pinnedWorkdir: row.pinned_workdir,
    pinnedAgent: row.pinned_agent,
    modelProvider: row.model_provider,
    modelId: row.model_id,
    thinkingLevel: row.thinking_level
  };
}

export function toggleRoutineBlockEnabled(rawContent: string, enabled: boolean): string | null {
  const normalized = stripBom(rawContent).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  let firstNonEmpty = 0;
  while (firstNonEmpty < lines.length && lines[firstNonEmpty]!.trim() === "") {
    firstNonEmpty += 1;
  }
  if (firstNonEmpty >= lines.length || lines[firstNonEmpty]!.trim() !== "---") {
    return null;
  }
  let endIdx = -1;
  for (let i = firstNonEmpty + 1; i < lines.length; i++) {
    if (lines[i]!.trim() === "---") {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) {
    return null;
  }

  const nextValue = enabled ? "true" : "false";
  let replaced = false;
  for (let i = firstNonEmpty + 1; i < endIdx; i++) {
    const rawLine = lines[i]!;
    if (/^\s*enabled\s*:/.test(rawLine)) {
      lines[i] = `enabled: ${nextValue}`;
      replaced = true;
      break;
    }
  }
  if (!replaced) {
    lines.splice(endIdx, 0, `enabled: ${nextValue}`);
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
