import { AGENT_NAME_RE, BOARD_CHANNEL_RE, BOARD_TOPIC_ID_RE } from "@ahub/contracts";
import { redactSecrets } from "../redact";
import {
  type AgentCapability,
  type AgentModelOption,
  type AgentName,
  type ApiScope,
  type DeliveryChannelKind,
  type DeliverySourceKind,
  type DeliveryStatus,
  type DeliveryTriggerEvent,
  type EffortLevel,
  HubError,
  type NativeEventAgentName,
  type NativeEventKind,
  type NativeEventNotifyStatus,
  type NodeCapabilities,
  type NodeStatus,
  type NotifyRouteMode,
  type NotifyStatus,
  type RunEventKind,
  type RunStatus,
  type ThreadStatus,
  type WorkspaceEntry
} from "../types";
import { extractProjectBasename, normalizeWorkdirPath } from "./ids";
import { parseJsonObject } from "./json";

export const HUB_RUN_EVENT_SEQ_BASE = 1_000_000_000;

export interface NodeRow {
  id: string;
  display_name: string;
  os: string;
  arch: string;
  version: string;
  capabilities_json: string;
  workspaces_json: string;
  status: NodeStatus;
  max_concurrency: number;
  active_runs_count: number;
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface NativeEventRow {
  id: string;
  node_id: string;
  event_id: string;
  agent: NativeEventAgentName;
  event_kind: NativeEventKind;
  native_session_id: string;
  workdir: string;
  title: string;
  summary: string;
  source: string;
  notify_key_id: string | null;
  notify_status: NativeEventNotifyStatus;
  notify_error: string;
  ack_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeliveryRow {
  id: string;
  source_kind: DeliverySourceKind;
  source_id: string;
  trigger_event: DeliveryTriggerEvent;
  node_id: string;
  channel_kind: DeliveryChannelKind;
  channel_id: string;
  channel_label: string;
  target_host: string;
  route_mode: NotifyRouteMode;
  status: DeliveryStatus;
  attempts: number;
  http_status: number | null;
  error_code: string;
  error_message: string;
  sent_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface WebPushSubscriptionRow {
  id: string;
  label: string;
  endpoint_sha256: string;
  endpoint_host: string;
  subscription_ciphertext: string;
  node_filter_json: string;
  event_filter_json: string;
  enabled: number;
  failure_count: number;
  last_sent_at: string | null;
  last_error_code: string;
  last_error_message: string;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ThreadRow {
  id: string;
  title: string;
  node_id: string;
  workdir: string;
  project_key: string;
  agent: AgentName;
  native_session_id: string | null;
  status: ThreadStatus;
  pinned: number;
  sort_order: number;
  last_run_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface RunRow {
  id: string;
  thread_id: string;
  root_run_id: string;
  parent_run_id: string | null;
  depth: number;
  max_depth: number;
  node_id: string;
  workdir: string;
  agent: AgentName;
  model: string;
  effort: EffortLevel;
  sandbox: number;
  timeout_sec: number;
  prompt: string;
  status: RunStatus;
  priority_order: number;
  idempotency_key: string | null;
  created_by_key_id: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  resolved_model: string;
  resolved_effort: string;
  native_session_id: string | null;
  remote_control_url: string;
  summary: string;
  output_md: string;
  output_bytes: number;
  artifact_r2_key: string;
  error_code: string;
  error_message: string;
  notify_policy_json: string;
  notify_status: NotifyStatus;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number;
  created_at: string;
  updated_at: string;
  plan_id?: string | null;
  plan_key?: string | null;
  scheduled_at?: string | null;
  retry_of_run_id?: string | null;
  actor_profile?: string;
  board_topic_id?: string | null;
  labels_json?: string;
  result_schema_json?: string | null;
  result_json?: string | null;
}

export interface ApiKeyRow {
  id: string;
  name: string;
  scope: ApiScope;
  bound_node_id: string | null;
  key_prefix: string;
  allowed_nodes_json: string;
  allowed_board_prefixes_json?: string;
  allow_unsandboxed: number;
  max_depth_limit: number;
  notify_webhook_ciphertext: string;
  notify_webhook_host: string;
  revoked_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

export function makeInsertHubRunEventStmt(
  db: D1Database,
  runId: string,
  kind: RunEventKind,
  payload: Record<string, unknown>,
  now: string
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR IGNORE INTO run_events (run_id, seq, kind, payload_json, created_at)
       VALUES (
         ?1,
         MAX(COALESCE((SELECT MAX(seq) FROM run_events WHERE run_id = ?1), 0), ?2) + 1,
         ?3,
         ?4,
         ?5
       )`
    )
    .bind(runId, HUB_RUN_EVENT_SEQ_BASE - 1, kind, JSON.stringify(payload), now);
}

export function makeRecalcNodeActiveRunsStmt(
  db: D1Database,
  nodeId: string,
  now: string
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE nodes
       SET active_runs_count = (
             SELECT COUNT(*) FROM runs WHERE node_id = ?1 AND status IN ('claimed', 'running', 'needs_approval')
           ),
           updated_at = ?2
       WHERE id = ?1`
    )
    .bind(nodeId, now);
}

export async function ensureNodePlaceholder(
  db: D1Database,
  nodeId: string,
  now: string
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO nodes (id, display_name, status, max_concurrency, active_runs_count, created_at, updated_at)
       VALUES (?1, ?1, 'offline', 4, 0, ?2, ?2)
       ON CONFLICT(id) DO NOTHING`
    )
    .bind(nodeId, now)
    .run();
}

export function deriveThreadTitle(title: string | undefined, prompt: string): string {
  const explicit = title?.trim();
  if (explicit) {
    return redactSecrets(explicit).slice(0, 200);
  }
  const trimmedPrompt = prompt.trim();
  const firstLine = trimmedPrompt.split(/\r?\n/)[0] ?? "";
  const redactedLine = firstLine.includes("-----BEGIN ")
    ? (redactSecrets(trimmedPrompt).split(/\r?\n/)[0] ?? "")
    : redactSecrets(firstLine);
  return redactedLine.slice(0, 80);
}

export function parseNodeCapabilitiesJson(raw: string): NodeCapabilities {
  const obj = parseJsonObject(raw);
  const out: NodeCapabilities = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key !== "agents" && key !== "aliases") {
      out[key] = value;
    }
  }
  const rawAgents = obj["agents"];
  if (rawAgents && typeof rawAgents === "object" && !Array.isArray(rawAgents)) {
    const agents: Record<string, AgentCapability> = {};
    for (const [name, entry] of Object.entries(rawAgents as Record<string, unknown>)) {
      if (!AGENT_NAME_RE.test(name)) continue;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const cap = entry as Record<string, unknown>;
      const parsed: AgentCapability = {};
      if (typeof cap["enabled"] === "boolean") parsed.enabled = cap["enabled"];
      if (typeof cap["available"] === "boolean") parsed.available = cap["available"];
      if (cap["protocol"] === "cli" || cap["protocol"] === "acp") {
        parsed.protocol = cap["protocol"];
      }
      if (typeof cap["default_model"] === "string") parsed.default_model = cap["default_model"];
      if (typeof cap["default_effort"] === "string") {
        parsed.default_effort = cap["default_effort"] as EffortLevel;
      }
      if (
        cap["catalog_status"] === "pending" ||
        cap["catalog_status"] === "ready" ||
        cap["catalog_status"] === "fallback"
      ) {
        parsed.catalog_status = cap["catalog_status"];
      }
      if (Array.isArray(cap["models"])) {
        const models: AgentModelOption[] = [];
        for (const item of cap["models"]) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const m = item as Record<string, unknown>;
          if (
            typeof m["id"] !== "string" ||
            typeof m["label"] !== "string" ||
            !Array.isArray(m["efforts"])
          ) {
            continue;
          }
          models.push({
            id: m["id"],
            label: m["label"],
            efforts: m["efforts"].filter((e): e is EffortLevel => typeof e === "string"),
            ...(typeof m["default_effort"] === "string"
              ? { default_effort: m["default_effort"] as EffortLevel }
              : {})
          });
        }
        parsed.models = models;
      }
      Object.defineProperty(agents, name, {
        value: parsed,
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    out.agents = agents;
  }
  const rawAliases = obj["aliases"];
  if (rawAliases && typeof rawAliases === "object" && !Array.isArray(rawAliases)) {
    const aliases: Record<string, string> = {};
    for (const [alias, target] of Object.entries(rawAliases as Record<string, unknown>)) {
      if (typeof target === "string") aliases[alias] = target;
    }
    out.aliases = aliases;
  }
  return out;
}

function isAgentEntryAllowedOnNode(
  nodeStatus: NodeStatus,
  cap: AgentCapability | undefined
): boolean {
  if (!cap) return false;
  if (cap.enabled === false) return false;
  if (nodeStatus === "online" && cap.available === false && cap.catalog_status !== "pending") {
    return false;
  }
  return true;
}

export function getAllowedAgentsForNode(node: {
  status: NodeStatus;
  capabilities: NodeCapabilities;
}): string[] {
  const agents = node.capabilities.agents;
  if (!agents) return [];
  const allowed: string[] = [];
  for (const [name, cap] of Object.entries(agents)) {
    if (!AGENT_NAME_RE.test(name)) continue;
    if (isAgentEntryAllowedOnNode(node.status, cap)) {
      allowed.push(name);
    }
  }
  return allowed.sort();
}

export function assertNodeAllowsAgent(
  node: { id: string; status: NodeStatus; capabilities: NodeCapabilities },
  agent: string
): void {
  if (!AGENT_NAME_RE.test(agent)) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      `Invalid agent '${agent}': must match ${AGENT_NAME_RE.source}.`
    );
  }
  const agents = node.capabilities.agents;
  const allowed = getAllowedAgentsForNode(node);
  const allowedSuffix =
    allowed.length > 0
      ? ` Allowed agents on '${node.id}': ${allowed.join(", ")}.`
      : ` Node '${node.id}' has no enabled agents reported in capabilities.agents.`;
  if (!agents || !Object.prototype.hasOwnProperty.call(agents, agent)) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      `Agent '${agent}' is not declared on node '${node.id}'.${allowedSuffix}`,
      { node_id: node.id, agent, allowed_agents: allowed },
      ["ahub nodes --json"]
    );
  }
  const cap = agents[agent];
  if (!cap || cap.enabled === false) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      `Agent '${agent}' is disabled on node '${node.id}'.${allowedSuffix}`,
      { node_id: node.id, agent, allowed_agents: allowed },
      ["ahub nodes --json"]
    );
  }
  if (node.status === "online" && cap.available === false && cap.catalog_status !== "pending") {
    throw new HubError(
      400,
      "BAD_REQUEST",
      `Agent '${agent}' is unavailable on online node '${node.id}'.${allowedSuffix}`,
      { node_id: node.id, agent, allowed_agents: allowed },
      ["ahub nodes --json"]
    );
  }
}

function basenameOf(p: string): string {
  const cleaned = p.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

export function resolveWorkspace(
  workspaces: WorkspaceEntry[],
  input: string
): { path: string; projectKey: string } {
  const trimmed = input.trim();
  const normalized = trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;

  const exactPath = workspaces.find((w) => {
    const wp = w.path.length > 1 ? w.path.replace(/\/+$/, "") : w.path;
    return wp === normalized;
  });
  if (exactPath) {
    return { path: exactPath.path, projectKey: exactPath.key };
  }

  const looksLikeAbsolute =
    normalized.startsWith("/") || normalized.startsWith("~/") || /^[A-Za-z]:[\\/]/.test(normalized);
  if (workspaces.length === 0 && looksLikeAbsolute) {
    return { path: normalized, projectKey: basenameOf(normalized) };
  }

  const keyMatches = workspaces.filter((w) => w.key === normalized);
  if (keyMatches.length === 1) {
    return { path: keyMatches[0]!.path, projectKey: keyMatches[0]!.key };
  }
  if (keyMatches.length > 1) {
    throw new HubError(
      400,
      "WORKDIR_AMBIGUOUS",
      `Multiple workspaces matched project key '${normalized}'.`,
      { candidates: keyMatches.map((m) => m.path) },
      ["ahub nodes --online --json"]
    );
  }

  const suffixMatches = workspaces.filter(
    (w) =>
      w.key.endsWith(`/${normalized}`) ||
      w.path.endsWith(`/${normalized}`) ||
      basenameOf(w.path) === normalized
  );
  if (suffixMatches.length === 1) {
    return { path: suffixMatches[0]!.path, projectKey: suffixMatches[0]!.key };
  }
  if (suffixMatches.length > 1) {
    throw new HubError(
      400,
      "WORKDIR_AMBIGUOUS",
      `Multiple workspaces matched '${normalized}'.`,
      { candidates: suffixMatches.map((m) => m.path) },
      ["ahub nodes --online --json"]
    );
  }

  throw new HubError(
    400,
    "WORKDIR_NOT_FOUND",
    `No workspace matched '${normalized}' on target node.`,
    undefined,
    ["ahub nodes --json"]
  );
}

export function resolveWorkspaceProjectKey(
  workspaces: ReadonlyArray<WorkspaceEntry>,
  workdir: string
): string {
  const normWorkdir = normalizeWorkdirPath(workdir);
  if (!normWorkdir) return "";

  let bestKey = "";
  let bestPathLen = -1;
  for (const ws of workspaces) {
    const wsPath = normalizeWorkdirPath(ws.path);
    if (!wsPath) continue;
    const isMatch =
      normWorkdir === wsPath ||
      (wsPath === "/" ? normWorkdir.startsWith("/") : normWorkdir.startsWith(`${wsPath}/`));
    if (isMatch && wsPath.length > bestPathLen) {
      bestKey = ws.key;
      bestPathLen = wsPath.length;
    }
  }

  return bestKey || extractProjectBasename(normWorkdir);
}

export function buildSafeReadTopicNext(channel: string, topicId: string): string[] | undefined {
  if (!BOARD_CHANNEL_RE.test(channel) || !BOARD_TOPIC_ID_RE.test(topicId)) {
    return undefined;
  }
  return [`ahub board read ${channel} --topic ${topicId} --json`];
}
