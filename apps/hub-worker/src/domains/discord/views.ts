import {
  ACTIVE_RUN_STATUSES,
  AGENT_NAME_RE,
  NODE_ID_RE,
  resolveAgentCatalog,
  resolveAliasedModelId,
  resolveEffortState
} from "@ahub/contracts";
import { isNodeVisibleToPrincipal } from "../../auth";
import { redactSecrets } from "../../redact";
import { getAllowedAgentsForNode } from "../../shared/db-helpers";
import {
  extractProjectBasename,
  normalizeHubPublicUrl,
  normalizeWorkdirPath,
  truncateChars
} from "../../shared/ids";
import { parseStringArray } from "../../shared/json";
import {
  DISCORD_EMBED_DESCRIPTION_MAX,
  type DiscordButton,
  type DiscordMessage,
  formatMarkdownForDiscord
} from "../../shared/notify-formatting";
import type { AuthPrincipal, Env, NodeRecord, RunRecord, WorkspaceEntry } from "../../types";
import { listNativeEvents } from "../native-activity/repo";
import { getNodeById, listNodes } from "../nodes/repo";
import { getRunById, listRuns } from "../runs/repo";
import { actionButton, discordText, linkButton, toActionRows } from "./protocol";

export interface DiscordViewContext {
  env: Env;
  principal: AuthPrincipal;
}

export interface DiscordSubcommand {
  name: string;
  options: Map<string, InteractionOption>;
}

export function runUrl(env: Env, runId: string): string {
  return `${normalizeHubPublicUrl(env.HUB_PUBLIC_URL)}/?run=${encodeURIComponent(runId)}`;
}

export interface InteractionOption {
  name?: unknown;
  type?: unknown;
  value?: unknown;
  focused?: unknown;
  options?: InteractionOption[];
}

export function stringOption(options: Map<string, InteractionOption>, name: string): string | undefined {
  const v = options.get(name)?.value;
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

export function runLine(run: RunRecord): string {
  const project = extractProjectBasename(run.workdir) || run.workdir;
  const summary = truncateChars(redactSecrets(run.summary || run.prompt || ""), 40);
  return `${run.id} · ${run.node_id} · ${project} · ${run.status}${summary ? ` · ${summary}` : ""}`;
}

export async function renderStatus(call: DiscordViewContext, runId: string | undefined): Promise<DiscordMessage> {
  if (runId) {
    const run = await getRunById(call.env.DB, call.principal, runId, "full", 4096);
    const bodySource = (run.output_md ?? "").trim() || run.summary || run.prompt || run.workdir;
    return {
      embeds: [
        {
          title: discordText(`[${run.node_id} · ${run.agent}] ${run.status}`, 256),
          description: formatMarkdownForDiscord(redactSecrets(bodySource), DISCORD_EMBED_DESCRIPTION_MAX),
          fields: [
            { name: "Run", value: run.id, inline: true },
            { name: "Workdir", value: discordText(run.workdir, 256) || "-", inline: true }
          ]
        }
      ],
      components: toActionRows([linkButton("在 Web 查看", runUrl(call.env, run.id))])
    };
  }
  const runs = await listRuns(call.env.DB, call.principal, { limit: 10 });
  return {
    embeds: [
      {
        title: "最近任务",
        description: discordText(runs.map(runLine).join("\n") || "暂无可见任务", 2000)
      }
    ]
  };
}

export async function renderNodes(call: DiscordViewContext): Promise<DiscordMessage> {
  const nodes = await listNodes(call.env.DB, call.principal);
  const lines = nodes.map((n) => {
    const enabled = getAllowedAgentsForNode(n);
    return `${n.id} · ${n.status} · ${n.active_runs_count}/${n.max_concurrency} · ${enabled.join(",") || "-"}`;
  });
  return { embeds: [{ title: "节点", description: discordText(lines.join("\n") || "暂无可见节点", 2000) }] };
}

export async function renderInbox(call: DiscordViewContext): Promise<DiscordMessage> {
  const rows: Array<{ line: string; buttons: DiscordButton[] }> = [];
  if (call.principal.scope === "admin") {
    const questions = await call.env.DB
      .prepare(
        `SELECT id, channel, text_md, question_options_json FROM board_messages
         WHERE kind = 'question' AND question_state = 'open'
         ORDER BY created_at DESC LIMIT 6`
      )
      .all<{ id: string; channel: string; text_md: string; question_options_json: string }>();
    for (const q of questions.results ?? []) {
      const options = parseStringArray(q.question_options_json).slice(0, 4);
      rows.push({
        line: `提问 · ${q.channel} · ${truncateChars(q.text_md, 60)}`,
        buttons: [
          ...options.map((opt, i) => actionButton(opt, { action: "ans", messageId: q.id, optionIndex: i }, 1)),
          actionButton("自定义回答", { action: "ansm", messageId: q.id }, 2)
        ]
      });
    }
  }
  for (const run of await listRuns(call.env.DB, call.principal, { status: "needs_approval", limit: 6 })) {
    rows.push({
      line: `待审批 · ${runLine(run)}`,
      buttons: [
        actionButton("已审批，放行", { action: "res", runId: run.id }, 3),
        actionButton("取消任务", { action: "can", runId: run.id, confirm: false }, 4)
      ]
    });
  }
  if (call.principal.scope === "admin") {
    const native = await listNativeEvents(call.env.DB, {
      eventKind: "interaction_needed",
      unackedOnly: true,
      limit: 6
    });
    for (const ev of native.events) {
      rows.push({
        line: `原生互动 · ${ev.node_id} · ${ev.agent} · ${truncateChars(ev.title || ev.summary, 60)}`,
        buttons: [actionButton("标记已处理", { action: "ack", eventId: ev.id }, 1)]
      });
    }
  }
  const shown = rows.length > 5 ? rows.slice(0, 4) : rows;
  const components = shown.map((r) => ({ type: 1 as const, components: r.buttons.slice(0, 5) }));
  if (rows.length > 5) {
    components.push({
      type: 1,
      components: [linkButton("查看全部待办", `${normalizeHubPublicUrl(call.env.HUB_PUBLIC_URL)}/?workspace=inbox`)]
    });
  }
  return {
    embeds: [
      {
        title: "待办",
        description: discordText(shown.map((r, i) => `${i + 1}. ${r.line}`).join("\n") || "暂无待办", 2000)
      }
    ],
    components
  };
}

interface Choice {
  name: string;
  value: string;
}

function choice(name: string, value: string): Choice {
  return { name: truncateChars(name, 100) || value.slice(0, 100), value: value.slice(0, 100) };
}

function matches(typed: string, ...haystack: string[]): boolean {
  const t = typed.toLowerCase();
  return t === "" || haystack.some((h) => h.toLowerCase().includes(t));
}

const ACTIVE_STATUSES = new Set<string>(ACTIVE_RUN_STATUSES);
const RETRYABLE_STATUSES = new Set(["failed", "cancelled"]);
const RECENT_ACTIVITY_SCAN_LIMIT = 60;

function matchWorkspaceKeyForActivity(
  workspaces: ReadonlyArray<WorkspaceEntry>,
  workdir: string,
  projectKey = ""
): string | null {
  const normWorkdir = normalizeWorkdirPath(workdir);
  if (normWorkdir) {
    let bestKey: string | null = null;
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
    if (bestKey) return bestKey;
  }
  const keyCandidate = projectKey.trim() || workdir.trim();
  if (!keyCandidate) return null;
  return workspaces.find((ws) => ws.key === keyCandidate)?.key ?? null;
}

async function loadRecentWorkspaceActivity(
  call: DiscordViewContext,
  nodeId: string,
  workspaces: ReadonlyArray<WorkspaceEntry>
): Promise<Map<string, string>> {
  const recent = new Map<string, string>();
  if (workspaces.length === 0) return recent;

  const record = (workdir: string, ts: string, projectKey = "") => {
    if (!ts) return;
    const key = matchWorkspaceKeyForActivity(workspaces, workdir, projectKey);
    if (!key) return;
    const prev = recent.get(key);
    if (!prev || ts > prev) recent.set(key, ts);
  };

  if (call.principal.scope === "admin") {
    const [threadsRes, nativeRes] = await Promise.all([
      call.env.DB
        .prepare(
          `SELECT project_key, workdir, updated_at AS ts
           FROM threads
           WHERE node_id = ?1
           ORDER BY updated_at DESC
           LIMIT ?2`
        )
        .bind(nodeId, RECENT_ACTIVITY_SCAN_LIMIT)
        .all<{ project_key: string; workdir: string; ts: string }>(),
      call.env.DB
        .prepare(
          `SELECT workdir, created_at AS ts
           FROM native_events
           WHERE node_id = ?1 AND workdir != ''
           ORDER BY created_at DESC
           LIMIT ?2`
        )
        .bind(nodeId, RECENT_ACTIVITY_SCAN_LIMIT)
        .all<{ workdir: string; ts: string }>()
    ]);
    for (const row of threadsRes.results ?? []) record(row.workdir, row.ts, row.project_key);
    for (const row of nativeRes.results ?? []) record(row.workdir, row.ts);
    return recent;
  }

  if (call.principal.scope === "client" && call.principal.keyId) {
    const runsRes = await call.env.DB
      .prepare(
        `SELECT workdir, updated_at AS ts
         FROM runs
         WHERE node_id = ?1 AND created_by_key_id = ?2
         ORDER BY updated_at DESC
         LIMIT ?3`
      )
      .bind(nodeId, call.principal.keyId, RECENT_ACTIVITY_SCAN_LIMIT)
      .all<{ workdir: string; ts: string }>();
    for (const row of runsRes.results ?? []) record(row.workdir, row.ts);
  }
  return recent;
}

function workspaceMatchTier(ws: WorkspaceEntry, q: string): number {
  const keyLower = ws.key.toLowerCase();
  if (keyLower === q) return 0;
  if (keyLower.startsWith(q)) return 1;
  if (keyLower.includes(q)) return 2;
  if (ws.path.toLowerCase().includes(q)) return 3;
  return -1;
}

function compareWorkspaceAlpha(a: WorkspaceEntry, b: WorkspaceEntry): number {
  const ka = a.key.toLowerCase();
  const kb = b.key.toLowerCase();
  if (ka !== kb) return ka < kb ? -1 : 1;
  if (a.key !== b.key) return a.key < b.key ? -1 : 1;
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

function rankWorkspaces(
  workspaces: ReadonlyArray<WorkspaceEntry>,
  recentTsByKey: ReadonlyMap<string, string>,
  typed: string
): WorkspaceEntry[] {
  const q = typed.toLowerCase();
  const scored: Array<{ ws: WorkspaceEntry; tier: number; recentTs: string }> = [];
  for (const ws of workspaces) {
    const tier = q === "" ? 0 : workspaceMatchTier(ws, q);
    if (tier < 0) continue;
    scored.push({ ws, tier, recentTs: recentTsByKey.get(ws.key) ?? "" });
  }
  scored.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.recentTs !== b.recentTs) return a.recentTs > b.recentTs ? -1 : 1;
    return compareWorkspaceAlpha(a.ws, b.ws);
  });
  return scored.slice(0, 25).map((item) => item.ws);
}

const DEFAULT_CHOICE_SUFFIX = " · 默认";
const DISCORD_CHOICE_VALUE_MAX = 100;

function formatDefaultChoiceName(base: string, isDefault: boolean): string {
  if (!isDefault) return truncateChars(base, 100);
  return `${truncateChars(base, 100 - DEFAULT_CHOICE_SUFFIX.length)}${DEFAULT_CHOICE_SUFFIX}`;
}

function modelMatchTier(candidates: ReadonlyArray<string>, q: string): number {
  let best = -1;
  for (const raw of candidates) {
    const lower = raw.toLowerCase();
    if (!lower) continue;
    if (lower === q) return 0;
    if (lower.startsWith(q)) {
      best = best < 0 || 1 < best ? 1 : best;
    } else if (lower.includes(q)) {
      best = best < 0 || 2 < best ? 2 : best;
    }
  }
  return best;
}

export function rankModelChoices(node: NodeRecord, agent: string, typed: string): Choice[] {
  const catalog = resolveAgentCatalog(node, agent);
  const models =
    catalog.models.length > 0
      ? catalog.models
      : catalog.defaultModel
        ? [{ id: catalog.defaultModel, label: catalog.defaultModel, efforts: [] }]
        : [];
  if (models.length === 0) return [];

  const defaultModelId = resolveAliasedModelId(node, catalog.defaultModel, models);
  const aliasesByModelId = new Map<string, string[]>();
  const aliases = node.capabilities.aliases;
  if (aliases && typeof aliases === "object") {
    for (const [alias, target] of Object.entries(aliases)) {
      if (typeof target !== "string" || !target.trim()) continue;
      const resolvedTarget = resolveAliasedModelId(node, target, models);
      const list = aliasesByModelId.get(resolvedTarget);
      if (list) {
        list.push(alias);
      } else {
        aliasesByModelId.set(resolvedTarget, [alias]);
      }
    }
  }

  const q = typed.toLowerCase();
  const scored: Array<{
    id: string;
    label: string;
    tier: number;
    isDefault: boolean;
    index: number;
  }> = [];

  for (let i = 0; i < models.length; i++) {
    const m = models[i]!;
    if (m.id.length > DISCORD_CHOICE_VALUE_MAX) continue;
    const isDefault = defaultModelId !== "" && m.id === defaultModelId;
    const tier =
      q === "" ? 0 : modelMatchTier([m.id, m.label, ...(aliasesByModelId.get(m.id) ?? [])], q);
    if (tier < 0) continue;
    scored.push({
      id: m.id,
      label: m.label,
      tier,
      isDefault,
      index: i
    });
  }

  scored.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return a.index - b.index;
  });

  return scored.slice(0, 25).map((item) => {
    const base = item.label && item.label !== item.id ? `${item.label} (${item.id})` : item.id;
    return { name: formatDefaultChoiceName(base, item.isDefault), value: item.id };
  });
}

export function rankEffortChoices(
  node: NodeRecord,
  agent: string,
  model: string,
  typed: string
): Choice[] {
  const effortState = resolveEffortState(node, agent, model);
  if (!effortState.supportsEffort || effortState.efforts.length === 0) return [];
  return effortState.efforts
    .filter((eff) => matches(typed, eff))
    .slice(0, 25)
    .map((eff) => choice(formatDefaultChoiceName(eff, eff === effortState.defaultEffort), eff));
}

async function loadNodeForAllowedAgent(
  call: DiscordViewContext,
  options: Map<string, InteractionOption>
): Promise<{ node: NodeRecord; agent: string } | null> {
  const nodeId = stringOption(options, "node");
  const agent = stringOption(options, "agent");
  if (!nodeId || !NODE_ID_RE.test(nodeId) || !isNodeVisibleToPrincipal(call.principal, nodeId)) {
    return null;
  }
  if (!agent || !AGENT_NAME_RE.test(agent)) {
    return null;
  }
  const node = await getNodeById(call.env.DB, nodeId);
  if (!node || !getAllowedAgentsForNode(node).includes(agent)) {
    return null;
  }
  return { node, agent };
}

export async function autocompleteChoices(
  call: DiscordViewContext,
  sub: DiscordSubcommand | null
): Promise<Choice[]> {
  if (!sub) return [];
  const focused = [...sub.options.values()].find((o) => o.focused === true);
  if (!focused || typeof focused.name !== "string") return [];
  const typed = typeof focused.value === "string" ? focused.value.trim() : "";

  if (sub.name === "run" && focused.name === "node") {
    const nodes = await listNodes(call.env.DB, call.principal);
    return nodes
      .filter((n) => matches(typed, n.id, n.display_name))
      .slice(0, 25)
      .map((n) => choice(`${n.id} · ${n.status}`, n.id));
  }
  if (sub.name === "run" && focused.name === "workdir") {
    const nodeId = stringOption(sub.options, "node");
    if (!nodeId || !NODE_ID_RE.test(nodeId) || !isNodeVisibleToPrincipal(call.principal, nodeId)) return [];
    const node = await getNodeById(call.env.DB, nodeId);
    const workspaces = node?.workspaces ?? [];
    const recentTsByKey = await loadRecentWorkspaceActivity(call, nodeId, workspaces);
    return rankWorkspaces(workspaces, recentTsByKey, typed).map((w) => choice(`${w.key} · ${w.path}`, w.key));
  }
  if (sub.name === "run" && focused.name === "agent") {
    const nodeId = stringOption(sub.options, "node");
    if (!nodeId || !NODE_ID_RE.test(nodeId) || !isNodeVisibleToPrincipal(call.principal, nodeId)) return [];
    const node = await getNodeById(call.env.DB, nodeId);
    if (!node) return [];
    const q = typed.toLowerCase();
    return getAllowedAgentsForNode(node)
      .filter((name) => q === "" || name.startsWith(q))
      .slice(0, 25)
      .map((name) => {
        const proto = node.capabilities.agents?.[name]?.protocol ?? "cli";
        return choice(`${name} · ${proto}`, name);
      });
  }
  if (sub.name === "run" && focused.name === "model") {
    const target = await loadNodeForAllowedAgent(call, sub.options);
    if (!target) return [];
    return rankModelChoices(target.node, target.agent, typed);
  }
  if (sub.name === "run" && focused.name === "effort") {
    const target = await loadNodeForAllowedAgent(call, sub.options);
    if (!target) return [];
    const model = stringOption(sub.options, "model") ?? "";
    return rankEffortChoices(target.node, target.agent, model, typed);
  }
  if (focused.name === "run_id") {
    const allowed =
      sub.name === "cancel" ? ACTIVE_STATUSES : sub.name === "retry" ? RETRYABLE_STATUSES : null;
    const runs = await listRuns(call.env.DB, call.principal, { limit: 50 });
    return runs
      .filter((r) => (!allowed || allowed.has(r.status)) && matches(typed, r.id, r.node_id, r.workdir))
      .slice(0, 25)
      .map((r) => choice(runLine(r).slice(r.id.length + 3), r.id));
  }
  return [];
}
