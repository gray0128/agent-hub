import { isNodeVisibleToPrincipal } from "./auth";
import { getNodeById, getRunById, listNativeEvents, listNodes, listRuns, parseStringArray } from "./db";
import { actionButton, type DiscordButton, type DiscordMessage, discordText, linkButton, toActionRows } from "./discord";
import { extractProjectBasename, normalizeHubPublicUrl, truncateChars } from "./notify-channels";
import { redactSecrets } from "./redact";
import type { AuthPrincipal, Env, RunRecord } from "./types";
import { NODE_ID_RE } from "./validation";

// Read-only Discord views (03 §2.8.3): `status`, `nodes`, `inbox` and autocomplete. Everything is read with the
// bound key's principal, so the same visibility rules as the REST API apply.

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
    const run = await getRunById(call.env.DB, call.principal, runId, "summary", 1024);
    return {
      embeds: [
        {
          title: discordText(`[${run.node_id} · ${run.agent}] ${run.status}`, 256),
          description: discordText(run.summary || run.prompt || run.workdir, 2000),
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
    const agents = n.capabilities["agents"];
    const enabled =
      agents && typeof agents === "object"
        ? Object.entries(agents as Record<string, { enabled?: unknown }>)
            .filter(([, a]) => a?.enabled === true)
            .map(([name]) => name)
        : [];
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

// ---------------------------------------------------------------------------
// Autocomplete
// ---------------------------------------------------------------------------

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

const ACTIVE_STATUSES = new Set(["waiting", "queued", "claimed", "running", "needs_approval"]);
const RETRYABLE_STATUSES = new Set(["failed", "cancelled"]);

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
    return (node?.workspaces ?? [])
      .filter((w) => matches(typed, w.key, w.path))
      .slice(0, 25)
      .map((w) => choice(`${w.key} · ${w.path}`, w.key));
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
