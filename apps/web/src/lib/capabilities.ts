import {
  AGENT_NAME_RE,
  KNOWN_BUILTIN_AGENTS,
  resolveAgentCatalog,
  resolveAliasedModelId,
  resolveEffortState,
  type ResolvedAgentCatalog,
  type ResolvedEffortState
} from "@ahub/contracts";
import type { ComposerDraft } from "@/stores/workbench-store";
import type {
  AgentCapability,
  AgentName,
  AgentProtocol,
  BoardTopic,
  EffortLevel,
  NodeRecord
} from "@/types";

export {
  resolveAgentCatalog,
  resolveAliasedModelId,
  resolveEffortState,
  type ResolvedAgentCatalog,
  type ResolvedEffortState
};

const KNOWN_BUILTIN_ORDER = new Map<string, number>(
  KNOWN_BUILTIN_AGENTS.map((name, idx) => [name, idx])
);

function compareAgentNames(a: string, b: string): number {
  const idxA = KNOWN_BUILTIN_ORDER.get(a);
  const idxB = KNOWN_BUILTIN_ORDER.get(b);
  if (idxA !== undefined && idxB !== undefined) return idxA - idxB;
  if (idxA !== undefined) return -1;
  if (idxB !== undefined) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function collectValidAgentEntries(
  node?: NodeRecord | null
): Array<[AgentName, AgentCapability]> {
  const agentsMap = node?.capabilities?.agents;
  if (!agentsMap || typeof agentsMap !== "object") {
    return [];
  }
  return Object.entries(agentsMap)
    .filter(
      (entry): entry is [AgentName, AgentCapability] =>
        AGENT_NAME_RE.test(entry[0]) &&
        Boolean(entry[1]) &&
        typeof entry[1] === "object"
    )
    .sort(([a], [b]) => compareAgentNames(a, b));
}

export function getAgentProtocol(
  node: NodeRecord | null | undefined,
  agent: AgentName | null | undefined
): AgentProtocol | undefined {
  if (!agent) return undefined;
  const proto = node?.capabilities?.agents?.[agent]?.protocol;
  return proto === "acp" || proto === "cli" ? proto : undefined;
}

export function getReadyAgentEntries(
  node?: NodeRecord | null
): Array<[AgentName, AgentCapability]> {
  return collectValidAgentEntries(node).filter(
    ([, cap]) => cap.enabled !== false && cap.available !== false
  );
}

export function getAvailableAgentEntries(
  node?: NodeRecord | null
): Array<[AgentName, AgentCapability]> {
  const entries = collectValidAgentEntries(node);
  if (entries.length === 0) {
    return [];
  }

  const ready = entries.filter(
    ([, cap]) => cap.enabled !== false && cap.available !== false
  );
  if (ready.length > 0) {
    return ready;
  }

  return entries.filter(([, cap]) => cap.enabled !== false);
}

export function getAvailableAgents(node?: NodeRecord | null): AgentName[] {
  return getAvailableAgentEntries(node).map(([name]) => name);
}

export function resolveInitialComposerModelAndEffort(
  node: NodeRecord | null | undefined,
  agent: AgentName
): { model: string; effort: EffortLevel } {
  if (!agent) {
    return { model: "", effort: "" };
  }
  const catalog = resolveAgentCatalog(node, agent);
  if (catalog.models.length === 0) {
    return { model: "", effort: "" };
  }
  const normalizedDefault = resolveAliasedModelId(node, catalog.defaultModel, catalog.models);
  const model = catalog.models.some((m) => m.id === normalizedDefault)
    ? normalizedDefault
    : (catalog.models[0]?.id ?? "");
  const effortState = resolveEffortState(node, agent, model);
  return {
    model,
    effort: effortState.supportsEffort ? (effortState.defaultEffort || "") : ""
  };
}

export function reconcileComposerDraft(
  composer: ComposerDraft,
  node: NodeRecord | null | undefined,
  isReplyMode: boolean,
  allowCustomModel = false
): Partial<ComposerDraft> | null {
  let nextAgent = composer.agent;
  let nextModel = composer.model;
  let nextEffort = composer.effort;

  if (!isReplyMode && node) {
    const availableAgents = getAvailableAgents(node);
    if (availableAgents.length === 0) {
      nextAgent = "";
      nextModel = "";
      nextEffort = "";
    } else if (!availableAgents.includes(nextAgent)) {
      nextAgent = availableAgents[0];
      const initial = resolveInitialComposerModelAndEffort(node, nextAgent);
      nextModel = initial.model;
      nextEffort = initial.effort;
    }
  }

  const catalog = resolveAgentCatalog(node, nextAgent);
  if (catalog.models.length > 0 && nextModel.trim() !== "") {
    const resolvedModel = resolveAliasedModelId(node, nextModel, catalog.models);
    if (catalog.models.some((m) => m.id === resolvedModel)) {
      nextModel = resolvedModel;
    } else if (!allowCustomModel && catalog.status === "ready") {
      nextModel = "";
    }
  }

  const effortState = resolveEffortState(node, nextAgent, nextModel);
  if (!effortState.supportsEffort) {
    nextEffort = "";
  } else if (nextEffort !== "" && !effortState.efforts.includes(nextEffort)) {
    nextEffort = effortState.defaultEffort || effortState.efforts[0] || "";
  }

  const patch: Partial<ComposerDraft> = {};
  if (nextAgent !== composer.agent) patch.agent = nextAgent;
  if (nextModel !== composer.model) patch.model = nextModel;
  if (nextEffort !== composer.effort) patch.effort = nextEffort;

  return Object.keys(patch).length > 0 ? patch : null;
}

const GENERIC_CHANNEL_SEGMENTS = new Set([
  "proj",
  "project",
  "projects",
  "repo",
  "repos",
  "ops",
  "team",
  "teams",
  "general",
  "default",
  "misc"
]);

export function extractBoardTopicWorkspaceCandidates(
  topic: Pick<BoardTopic, "channel" | "latest_handoff"> | null | undefined
): string[] {
  if (!topic) return [];
  const out: string[] = [];
  const push = (raw?: string | null) => {
    const trimmed = (raw ?? "").trim().replace(/^\/+|\/+$/g, "");
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    if (!GENERIC_CHANNEL_SEGMENTS.has(lower) && !out.includes(lower)) {
      out.push(lower);
    }
  };

  const repoRaw = topic.latest_handoff?.data?.repo;
  if (typeof repoRaw === "string" && repoRaw.trim()) {
    const repoClean = repoRaw.trim().replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
    const parts = repoClean.split("/").filter(Boolean);
    if (parts.length > 0) {
      push(parts[parts.length - 1]);
    }
    push(repoClean);
  }

  const channelParts = (topic.channel || "")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  for (let i = channelParts.length - 1; i >= 0; i -= 1) {
    push(channelParts[i]);
  }
  return out;
}

export function matchWorkspacePathForTopic(
  node: NodeRecord | null | undefined,
  topic: Pick<BoardTopic, "channel" | "latest_handoff"> | null | undefined
): string | null {
  if (!node || !node.workspaces || node.workspaces.length === 0) return null;
  const candidates = extractBoardTopicWorkspaceCandidates(topic);
  if (candidates.length === 0) return null;

  const normalized = node.workspaces.map((ws) => {
    const cleanPath = ws.path.replace(/[\\/]+$/, "");
    const segs = cleanPath.split(/[\\/]/).filter(Boolean);
    return {
      path: ws.path,
      key: (ws.key || "").trim().toLowerCase(),
      basename: (segs[segs.length - 1] ?? "").toLowerCase(),
      lowerPath: cleanPath.replace(/\\/g, "/").toLowerCase()
    };
  });

  for (const cand of candidates) {
    const exact = normalized.find((ws) => ws.key === cand || ws.basename === cand);
    if (exact) return exact.path;
  }

  for (const cand of candidates) {
    if (!cand.includes("/")) continue;
    const suffix = `/${cand}`;
    const bySuffix = normalized.find((ws) => ws.lowerPath.endsWith(suffix));
    if (bySuffix) return bySuffix.path;
  }

  return null;
}

export function resolveBoardTopicDispatchTarget(
  nodes: NodeRecord[],
  topic: Pick<BoardTopic, "channel" | "latest_handoff"> | null | undefined,
  preferredNodeId?: string | null
): { node: NodeRecord | null; workdir: string; matchedWorkspace: boolean } {
  if (nodes.length === 0) {
    return { node: null, workdir: "", matchedWorkspace: false };
  }
  const onlineNodes = nodes.filter((n) => n.status === "online");
  const pool = onlineNodes.length > 0 ? onlineNodes : nodes;

  const preferredNode = preferredNodeId
    ? nodes.find((n) => n.id === preferredNodeId) ?? null
    : null;
  const handoffNode = topic?.latest_handoff?.source_node
    ? nodes.find((n) => n.id === topic.latest_handoff?.source_node) ?? null
    : null;

  const orderedNodes: NodeRecord[] = [];
  for (const n of [preferredNode, handoffNode, ...pool, ...nodes]) {
    if (n && !orderedNodes.some((x) => x.id === n.id)) {
      orderedNodes.push(n);
    }
  }

  for (const n of orderedNodes) {
    if (onlineNodes.length > 0 && n.status !== "online") continue;
    const matched = matchWorkspacePathForTopic(n, topic);
    if (matched) {
      return { node: n, workdir: matched, matchedWorkspace: true };
    }
  }

  const fallbackNode =
    (preferredNode && (onlineNodes.length === 0 || preferredNode.status === "online")
      ? preferredNode
      : null) ??
    (handoffNode && (onlineNodes.length === 0 || handoffNode.status === "online")
      ? handoffNode
      : null) ??
    pool[0] ??
    null;

  return {
    node: fallbackNode,
    workdir: fallbackNode?.workspaces[0]?.path ?? "",
    matchedWorkspace: false
  };
}
