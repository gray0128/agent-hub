import { EFFORT_LEVELS } from "./constants";
import type {
  AgentCapability,
  AgentModelOption,
  AgentName,
  AgentProtocol,
  EffortLevel,
  NodeCapabilities,
  NodeStatus
} from "./domain";

const VALID_EFFORTS = new Set<string>(EFFORT_LEVELS.filter((e) => e !== ""));

export interface CapabilityNodeLike {
  status?: NodeStatus;
  capabilities?: NodeCapabilities;
}

export interface ResolvedAgentCatalog {
  status: "pending" | "ready" | "fallback";
  protocol?: AgentProtocol;
  models: AgentModelOption[];
  defaultModel: string;
  defaultEffort: EffortLevel;
  allowManual: boolean;
}

export interface ResolvedEffortState {
  supportsEffort: boolean;
  efforts: EffortLevel[];
  defaultEffort: EffortLevel;
}

function normalizeEffort(raw: unknown): EffortLevel {
  if (typeof raw !== "string" || raw === "") return "";
  return EFFORT_LEVELS.find((level) => level === raw) ?? "";
}

export function resolveAgentCatalog(
  node: CapabilityNodeLike | null | undefined,
  agent: AgentName
): ResolvedAgentCatalog {
  const cap: AgentCapability | undefined = agent
    ? node?.capabilities?.agents?.[agent]
    : undefined;
  const models = Array.isArray(cap?.models) ? cap.models : [];
  const status = cap?.catalog_status ?? (models.length > 0 ? "ready" : "fallback");
  const defaultModel = cap?.default_model?.trim() ?? "";
  const defaultEffort = normalizeEffort(cap?.default_effort);
  const protocol = cap?.protocol === "acp" || cap?.protocol === "cli" ? cap.protocol : undefined;
  const allowManual = !node || node.status === "offline" || status !== "ready" || models.length === 0;

  return {
    status,
    protocol,
    models,
    defaultModel,
    defaultEffort,
    allowManual
  };
}

function resolveStemmedModelId(
  candidate: string,
  models: ReadonlyArray<AgentModelOption>
): string | null {
  if (models.some((m) => m.id === candidate)) return candidate;
  const lastDash = candidate.lastIndexOf("-");
  if (lastDash > 0) {
    const stem = candidate.slice(0, lastDash);
    const suffix = candidate.slice(lastDash + 1).toLowerCase();
    if (VALID_EFFORTS.has(suffix) && models.some((m) => m.id === stem)) {
      return stem;
    }
  }
  return null;
}

export function resolveAliasedModelId(
  node: CapabilityNodeLike | null | undefined,
  modelId: string,
  models: ReadonlyArray<AgentModelOption>
): string {
  const trimmed = modelId.trim();
  if (!trimmed) return "";
  if (models.some((m) => m.id === trimmed)) return trimmed;

  const atIdx = trimmed.lastIndexOf("@");
  const base = atIdx > 0 && atIdx < trimmed.length - 1 ? trimmed.slice(0, atIdx).trim() : trimmed;
  if (base !== trimmed && models.some((m) => m.id === base)) {
    return base;
  }

  const aliases = node?.capabilities?.aliases;
  if (aliases && typeof aliases === "object") {
    const aliasTarget =
      aliases[trimmed.toLowerCase()] ??
      aliases[trimmed] ??
      (base !== trimmed ? (aliases[base.toLowerCase()] ?? aliases[base]) : undefined);
    if (typeof aliasTarget === "string" && aliasTarget.trim()) {
      const resolvedTarget = resolveStemmedModelId(aliasTarget.trim(), models);
      if (resolvedTarget) return resolvedTarget;
    }
  }

  const stemmedBase = resolveStemmedModelId(base, models);
  if (stemmedBase) return stemmedBase;

  return trimmed;
}

export function resolveEffortState(
  node: CapabilityNodeLike | null | undefined,
  agent: AgentName,
  modelId: string
): ResolvedEffortState {
  if (!agent) {
    return {
      supportsEffort: false,
      efforts: [],
      defaultEffort: ""
    };
  }
  const catalog = resolveAgentCatalog(node, agent);
  const explicitModel = modelId.trim();
  const rawId = explicitModel || catalog.defaultModel;
  const lookupId = resolveAliasedModelId(node, rawId, catalog.models);
  const matched = lookupId ? catalog.models.find((m) => m.id === lookupId) : undefined;

  if (matched) {
    const efforts = Array.isArray(matched.efforts)
      ? Array.from(
          new Set(
            matched.efforts
              .map((e) => normalizeEffort(e))
              .filter((e): e is EffortLevel => e !== "")
          )
        )
      : [];
    if (efforts.length === 0) {
      return {
        supportsEffort: false,
        efforts: [],
        defaultEffort: ""
      };
    }
    const matchedDefault = normalizeEffort(matched.default_effort);
    const preferred =
      (matchedDefault && efforts.includes(matchedDefault) && matchedDefault) ||
      (catalog.defaultEffort && efforts.includes(catalog.defaultEffort) && catalog.defaultEffort) ||
      efforts[0] ||
      "";
    return {
      supportsEffort: true,
      efforts,
      defaultEffort: preferred
    };
  }

  if (catalog.defaultEffort && (catalog.models.length === 0 || explicitModel === "")) {
    return {
      supportsEffort: true,
      efforts: [catalog.defaultEffort],
      defaultEffort: catalog.defaultEffort
    };
  }

  return {
    supportsEffort: false,
    efforts: [],
    defaultEffort: ""
  };
}
