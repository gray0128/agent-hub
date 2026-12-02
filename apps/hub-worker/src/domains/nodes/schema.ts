import {
  AGENT_CATALOG_STATUSES,
  AGENT_NAME_RE,
  AGENT_PROTOCOLS,
  type AgentCapability,
  type AgentCatalogStatus,
  type AgentModelOption,
  type AgentProtocol,
  EFFORT_LEVELS,
  MAX_NODE_CAPABILITY_MODELS,
  type NodeCapabilities,
  RUN_EVENT_KINDS,
  RUN_ID_RE
} from "@ahub/contracts";
import {
  asOptionalBoolean,
  asOptionalInt,
  asOptionalString,
  asRecord,
  asRequiredString,
  rejectUnknownKeys
} from "../../shared/json";
import {
  type EffortLevel,
  HubError,
  type NodeInboundFrame,
  type NodeStatus,
  type RunEventInput,
  type RunEventKind,
  type RunStatus,
  type WorkspaceEntry
} from "../../types";

const EFFORTS = new Set<EffortLevel>(EFFORT_LEVELS);
const CATALOG_STATUSES = new Set<AgentCatalogStatus>(AGENT_CATALOG_STATUSES);
const EVENT_KINDS = new Set<RunEventKind>(RUN_EVENT_KINDS);
const PROTOCOLS = new Set<AgentProtocol>(AGENT_PROTOCOLS);

export interface ParsedPatchNode {
  displayName?: string;
  status?: NodeStatus;
  maxConcurrency?: number;
}

export function parsePatchNodeRequest(raw: unknown): ParsedPatchNode {
  const obj = asRecord(raw, "PatchNodeRequest");
  rejectUnknownKeys(obj, ["display_name", "status", "max_concurrency"], "PatchNodeRequest");
  const displayName = asOptionalString(obj, "display_name", 128);
  const statusRaw = asOptionalString(obj, "status");
  let status: NodeStatus | undefined;
  if (statusRaw !== undefined) {
    if (statusRaw !== "online" && statusRaw !== "offline" && statusRaw !== "draining") {
      throw new HubError(400, "BAD_REQUEST", `Invalid node status '${statusRaw}'.`);
    }
    status = statusRaw;
  }
  const maxConcurrency = asOptionalInt(obj, "max_concurrency", 1, 16);

  return {
    displayName,
    status,
    maxConcurrency
  };
}

export function parseClaimRequest(raw: unknown): {
  connNonce: string;
  busyWorkdirs: string[];
} {
  const obj = asRecord(raw, "ClaimRequest");
  rejectUnknownKeys(obj, ["conn_nonce", "busy_workdirs"], "ClaimRequest");
  const connNonce = asRequiredString(obj, "conn_nonce", 8, 128);
  const busyWorkdirs: string[] = [];
  if (obj["busy_workdirs"] !== undefined) {
    if (!Array.isArray(obj["busy_workdirs"])) {
      throw new HubError(400, "BAD_REQUEST", "busy_workdirs must be an array.");
    }
    for (const item of obj["busy_workdirs"]) {
      if (typeof item !== "string") {
        throw new HubError(400, "BAD_REQUEST", "busy_workdirs items must be strings.");
      }
      busyWorkdirs.push(item);
    }
  }
  return { connNonce, busyWorkdirs };
}

function parseWorkspaceList(raw: unknown): WorkspaceEntry[] {
  if (!Array.isArray(raw)) {
    throw new HubError(400, "BAD_REQUEST", "workspaces must be an array");
  }
  const out: WorkspaceEntry[] = [];
  for (const item of raw) {
    const obj = asRecord(item, "workspace");
    const key = asRequiredString(obj, "key", 1, 128);
    const path = asRequiredString(obj, "path", 1, 512);
    const defaultBranch = asOptionalString(obj, "default_branch", 128);
    out.push({ key, path, default_branch: defaultBranch });
  }
  return out;
}

function parseEventInput(raw: unknown): RunEventInput {
  const obj = asRecord(raw, "event");
  const seq = asOptionalInt(obj, "seq", 1, Number.MAX_SAFE_INTEGER);
  if (seq === undefined) {
    throw new HubError(400, "BAD_REQUEST", "event.seq must be >= 1");
  }
  const kindRaw = asRequiredString(obj, "kind");
  if (!EVENT_KINDS.has(kindRaw as RunEventKind)) {
    throw new HubError(400, "BAD_REQUEST", `Invalid event kind '${kindRaw}'`);
  }
  const payload = asRecord(obj["payload"], "event.payload");
  const ts = asRequiredString(obj, "ts", 10, 64);
  return { seq, kind: kindRaw as RunEventKind, payload, ts };
}

function parseNodeCapabilities(raw: unknown): NodeCapabilities {
  const obj = asRecord(raw, "capabilities");
  const out: NodeCapabilities = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key !== "agents" && key !== "aliases") {
      out[key] = value;
    }
  }
  if (obj["agents"] !== undefined) {
    const agentsObj = asRecord(obj["agents"], "capabilities.agents");
    const parsedAgents: Record<string, AgentCapability> = {};
    for (const [agentName, rawAgentCap] of Object.entries(agentsObj)) {
      if (!AGENT_NAME_RE.test(agentName)) {
        throw new HubError(
          400,
          "BAD_REQUEST",
          `Invalid agent name '${agentName}' in capabilities.agents: must match ${AGENT_NAME_RE.source}.`
        );
      }
      const cap = asRecord(rawAgentCap, `capabilities.agents.${agentName}`);
      const enabled = asOptionalBoolean(cap, "enabled");
      const available = asOptionalBoolean(cap, "available");
      const protocol = asOptionalString(cap, "protocol", 16);
      if (protocol !== undefined && !PROTOCOLS.has(protocol as AgentProtocol)) {
        throw new HubError(
          400,
          "BAD_REQUEST",
          `Unsupported protocol '${protocol}' in capabilities.agents.${agentName}.`
        );
      }
      const defaultModel = asOptionalString(cap, "default_model", 128);
      const defaultEffort = asOptionalString(cap, "default_effort", 32);
      if (defaultEffort !== undefined && !EFFORTS.has(defaultEffort as EffortLevel)) {
        throw new HubError(
          400,
          "BAD_REQUEST",
          `Unsupported default_effort '${defaultEffort}' in capabilities.agents.${agentName}.`
        );
      }
      const catalogStatus = asOptionalString(cap, "catalog_status", 32);
      if (catalogStatus !== undefined && !CATALOG_STATUSES.has(catalogStatus as AgentCatalogStatus)) {
        throw new HubError(
          400,
          "BAD_REQUEST",
          `Unsupported catalog_status '${catalogStatus}' in capabilities.agents.${agentName}.`
        );
      }
      let parsedModels: AgentModelOption[] | undefined;
      if (cap["models"] !== undefined) {
        if (!Array.isArray(cap["models"])) {
          throw new HubError(
            400,
            "BAD_REQUEST",
            `capabilities.agents.${agentName}.models must be an array.`
          );
        }
        if (cap["models"].length > MAX_NODE_CAPABILITY_MODELS) {
          throw new HubError(
            400,
            "BAD_REQUEST",
            `capabilities.agents.${agentName}.models exceeds max length ${MAX_NODE_CAPABILITY_MODELS}.`
          );
        }
        parsedModels = [];
        for (let i = 0; i < cap["models"].length; i++) {
          const item = asRecord(cap["models"][i], `capabilities.agents.${agentName}.models[${i}]`);
          rejectUnknownKeys(
            item,
            ["id", "label", "efforts", "default_effort"],
            `capabilities.agents.${agentName}.models[${i}]`
          );
          const modelId = asRequiredString(item, "id", 1, 128);
          const modelLabel = asRequiredString(item, "label", 0, 160);
          if (!Array.isArray(item["efforts"])) {
            throw new HubError(
              400,
              "BAD_REQUEST",
              `capabilities.agents.${agentName}.models[${i}].efforts must be an array.`
            );
          }
          const efforts: EffortLevel[] = [];
          for (const eff of item["efforts"]) {
            if (typeof eff !== "string" || eff === "" || !EFFORTS.has(eff as EffortLevel)) {
              throw new HubError(
                400,
                "BAD_REQUEST",
                `Invalid effort '${String(eff)}' in capabilities.agents.${agentName}.models[${i}].efforts.`
              );
            }
            efforts.push(eff as EffortLevel);
          }
          const modelDefaultEffort = asOptionalString(item, "default_effort", 32);
          if (modelDefaultEffort !== undefined && !EFFORTS.has(modelDefaultEffort as EffortLevel)) {
            throw new HubError(
              400,
              "BAD_REQUEST",
              `Invalid default_effort '${modelDefaultEffort}' in capabilities.agents.${agentName}.models[${i}].`
            );
          }
          parsedModels.push({
            id: modelId,
            label: modelLabel,
            efforts,
            ...(modelDefaultEffort !== undefined
              ? { default_effort: modelDefaultEffort as EffortLevel }
              : {})
          });
        }
      }
      Object.defineProperty(parsedAgents, agentName, {
        value: {
          ...(enabled !== undefined ? { enabled } : {}),
          ...(available !== undefined ? { available } : {}),
          ...(protocol !== undefined ? { protocol: protocol as AgentProtocol } : {}),
          ...(defaultModel !== undefined ? { default_model: defaultModel } : {}),
          ...(defaultEffort !== undefined ? { default_effort: defaultEffort as EffortLevel } : {}),
          ...(catalogStatus !== undefined ? { catalog_status: catalogStatus as AgentCatalogStatus } : {}),
          ...(parsedModels !== undefined ? { models: parsedModels } : {})
        },
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    out.agents = parsedAgents;
  }
  if (obj["aliases"] !== undefined) {
    const aliasesObj = asRecord(obj["aliases"], "capabilities.aliases");
    const parsedAliases: Record<string, string> = {};
    for (const [alias, target] of Object.entries(aliasesObj)) {
      if (typeof target !== "string" || target.length > 128) {
        throw new HubError(
          400,
          "BAD_REQUEST",
          `capabilities.aliases.${alias} must be a string <= 128 chars.`
        );
      }
      parsedAliases[alias] = target;
    }
    out.aliases = parsedAliases;
  }
  return out;
}

export function parseNodeWsFrame(raw: unknown): NodeInboundFrame {
  const obj = asRecord(raw, "WebSocketFrame");
  const type = asRequiredString(obj, "type");
  switch (type) {
    case "node.hello": {
      rejectUnknownKeys(
        obj,
        ["type", "conn_nonce", "version", "os", "arch", "max_concurrency", "capabilities", "workspaces"],
        "node.hello"
      );
      return {
        type: "node.hello",
        conn_nonce: asRequiredString(obj, "conn_nonce", 8, 128),
        version: asOptionalString(obj, "version", 64) ?? "",
        os: asOptionalString(obj, "os", 32) ?? "",
        arch: asOptionalString(obj, "arch", 32) ?? "",
        max_concurrency: asOptionalInt(obj, "max_concurrency", 1, 16) ?? 4,
        capabilities: parseNodeCapabilities(obj["capabilities"]),
        workspaces: parseWorkspaceList(obj["workspaces"])
      };
    }
    case "node.ping": {
      rejectUnknownKeys(obj, ["type", "active_run_ids", "ts"], "node.ping");
      if (!Array.isArray(obj["active_run_ids"])) {
        throw new HubError(400, "BAD_REQUEST", "active_run_ids must be an array");
      }
      const activeRunIds: string[] = [];
      for (const id of obj["active_run_ids"]) {
        if (typeof id !== "string") {
          throw new HubError(400, "BAD_REQUEST", "active_run_ids items must be strings");
        }
        activeRunIds.push(id);
      }
      return {
        type: "node.ping",
        active_run_ids: activeRunIds,
        ts: asRequiredString(obj, "ts", 10, 64)
      };
    }
    case "run.event": {
      rejectUnknownKeys(obj, ["type", "run_id", "seq", "kind", "payload", "ts"], "run.event");
      const runId = asRequiredString(obj, "run_id");
      if (!RUN_ID_RE.test(runId)) {
        throw new HubError(400, "BAD_REQUEST", "Invalid run_id");
      }
      const ev = parseEventInput(obj);
      return {
        type: "run.event",
        run_id: runId,
        ...ev
      };
    }
    case "run.events": {
      rejectUnknownKeys(obj, ["type", "run_id", "events"], "run.events");
      const runId = asRequiredString(obj, "run_id");
      if (!RUN_ID_RE.test(runId)) {
        throw new HubError(400, "BAD_REQUEST", "Invalid run_id");
      }
      if (!Array.isArray(obj["events"]) || obj["events"].length === 0 || obj["events"].length > 200) {
        throw new HubError(400, "BAD_REQUEST", "events must have 1..200 items");
      }
      return {
        type: "run.events",
        run_id: runId,
        events: obj["events"].map(parseEventInput)
      };
    }
    case "run.state": {
      rejectUnknownKeys(
        obj,
        ["type", "run_id", "lease_owner", "status", "remote_control_url", "resolved_model", "resolved_effort", "ts"],
        "run.state"
      );
      const runId = asRequiredString(obj, "run_id");
      if (!RUN_ID_RE.test(runId)) {
        throw new HubError(400, "BAD_REQUEST", "Invalid run_id");
      }
      const statusRaw = asRequiredString(obj, "status");
      if (
        statusRaw !== "running" &&
        statusRaw !== "needs_approval" &&
        statusRaw !== "done" &&
        statusRaw !== "failed" &&
        statusRaw !== "cancelled"
      ) {
        throw new HubError(400, "BAD_REQUEST", `Invalid run.state status '${statusRaw}'`);
      }
      return {
        type: "run.state",
        run_id: runId,
        lease_owner: asRequiredString(obj, "lease_owner", 4, 256),
        status: statusRaw as Exclude<RunStatus, "waiting" | "queued" | "claimed">,
        remote_control_url: asOptionalString(obj, "remote_control_url", 1024),
        resolved_model: asOptionalString(obj, "resolved_model", 256),
        resolved_effort: asOptionalString(obj, "resolved_effort", 64),
        ts: asRequiredString(obj, "ts", 10, 64)
      };
    }
    default:
      throw new HubError(400, "BAD_REQUEST", `Unsupported frame type '${type}'`);
  }
}
