import {
  EFFORT_LEVELS,
  NATIVE_EVENT_KINDS,
  RUN_STATUSES,
  THREAD_STATUSES,
  type RunRecord
} from "@ahub/contracts";
import type { Context } from "@earendil-works/chord/context";
import {
  defineSignal,
  defineTool,
  type ToolExecutionResult,
  type ToolRegistration
} from "@earendil-works/pi-durable";
import { bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { BotStateRepo } from "../db/repo";
import { HubApiError } from "../hub/client";
import { redactJsonValue, redactSecrets, wrapUntrustedHubOutput } from "../redact";
import type {
  DispatchRunRequest,
  HubAuthMode,
  HubClientPort,
  HubStreamPort
} from "../types";

const MAX_RUN_DETAIL_CHARS = 24_000;
const MAX_EVENT_PAYLOAD_CHARS = 1024;
const MAX_NODE_MODELS_SUMMARY = 20;

export interface CreateHubReadToolsDeps {
  readonly hubClient: HubClientPort;
  readonly authMode: HubAuthMode;
  readonly ahubUrl: string;
}

function clampInt(
  value: number | undefined,
  defaultValue: number,
  min: number,
  max: number
): number {
  if (value === undefined || !Number.isFinite(value)) {
    return defaultValue;
  }
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function textResult(text: string, isError = false): ToolExecutionResult {
  if (isError) {
    return {
      isError: true,
      output: [{ type: "text", text }]
    };
  }
  return {
    output: [{ type: "text", text }]
  };
}

function handleToolError(err: unknown, abortSignal: AbortSignal | undefined): ToolExecutionResult {
  if (abortSignal?.aborted) {
    throw err;
  }
  if (err instanceof HubApiError) {
    const safeErr = redactJsonValue({
      ok: false,
      error: {
        status: err.status,
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
        ...(err.next ? { next: err.next } : {})
      }
    });
    return textResult(JSON.stringify(safeErr, null, 2), true);
  }
  const message = err instanceof Error ? err.message : String(err);
  return textResult(redactSecrets(message), true);
}

function cropEventPayload(rawPayload: unknown): {
  readonly payload: unknown;
  readonly truncated: boolean;
} {
  const redacted = redactJsonValue(rawPayload ?? {});
  const serialized = JSON.stringify(redacted) ?? "null";
  if (serialized.length <= MAX_EVENT_PAYLOAD_CHARS) {
    return { payload: redacted, truncated: false };
  }

  const marker = "...[truncated]";
  let low = 0;
  let high = serialized.length;
  let bestObj: { readonly truncated: true; readonly preview: string } = {
    truncated: true,
    preview: marker
  };

  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidate = {
      truncated: true as const,
      preview: `${serialized.slice(0, mid)}${marker}`
    };
    if (JSON.stringify(candidate).length <= MAX_EVENT_PAYLOAD_CHARS) {
      bestObj = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return { payload: bestObj, truncated: true };
}

function buildCappedRunDetailOutput(
  ahubUrl: string,
  runId: string,
  projectedJson: string,
  serverTruncated: boolean
): string {
  const webUrl = `${ahubUrl}/?run=${encodeURIComponent(runId)}`;
  const prefix = `Web: ${webUrl}\n`;
  const initial = `${prefix}${wrapUntrustedHubOutput({
    source: "run",
    id: runId,
    content: projectedJson,
    truncated: serverTruncated
  })}`;
  if (initial.length <= MAX_RUN_DETAIL_CHARS) {
    return initial;
  }

  const marker = "\n...[truncated]";
  let low = 0;
  let high = projectedJson.length;
  let best = `${prefix}${wrapUntrustedHubOutput({
    source: "run",
    id: runId,
    content: "...[truncated]",
    truncated: true
  })}`;

  while (low <= high) {
    const mid = (low + high) >> 1;
    const wrapped = wrapUntrustedHubOutput({
      source: "run",
      id: runId,
      content: `${projectedJson.slice(0, mid)}${marker}`,
      truncated: true
    });
    const candidate = `${prefix}${wrapped}`;
    if (candidate.length <= MAX_RUN_DETAIL_CHARS) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return best.length <= MAX_RUN_DETAIL_CHARS ? best : best.slice(0, MAX_RUN_DETAIL_CHARS);
}

export function createHubReadTools(deps: CreateHubReadToolsDeps): readonly ToolRegistration[] {
  const { hubClient, authMode } = deps;
  const ahubUrl = deps.ahubUrl.replace(/\/+$/, "");

  const listNodesTool = defineTool({
    name: "list_nodes",
    description:
      "List registered agent-hub worker nodes with status, concurrency slots, agent/model summaries, and workspaces.",
    replay: "safe",
    parameters: obj({
      online_only: opt(
        bool({ description: "When true, only return nodes with status === 'online'." })
      )
    }),
    async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const nodes = await hubClient.listNodes(context.abortSignal);
        const filtered =
          args.online_only === true ? nodes.filter((n) => n.status === "online") : nodes;

        const summaries = filtered.map((node) => {
          const agentsSummary: Record<string, unknown> = {};
          const rawAgents = node.capabilities?.agents ?? {};
          for (const [agentName, cap] of Object.entries(rawAgents)) {
            const models = Array.isArray(cap?.models) ? cap.models : [];
            agentsSummary[agentName] = {
              enabled: cap?.enabled ?? true,
              available: cap?.available ?? false,
              protocol: cap?.protocol ?? null,
              default_model: cap?.default_model ?? null,
              default_effort: cap?.default_effort ?? null,
              catalog_status: cap?.catalog_status ?? null,
              model_count: models.length,
              models: models.slice(0, MAX_NODE_MODELS_SUMMARY).map((m) => ({
                id: m.id,
                label: m.label,
                efforts: m.efforts,
                ...(m.default_effort !== undefined ? { default_effort: m.default_effort } : {})
              })),
              ...(models.length > MAX_NODE_MODELS_SUMMARY ? { models_truncated: true } : {})
            };
          }

          return {
            id: node.id,
            display_name: node.display_name,
            status: node.status,
            slots: {
              active: node.active_runs_count,
              max: node.max_concurrency,
              available: Math.max(0, node.max_concurrency - node.active_runs_count)
            },
            agents: agentsSummary,
            workspaces: node.workspaces.map((w) => ({
              key: w.key,
              path: w.path,
              ...(w.default_branch ? { default_branch: w.default_branch } : {})
            }))
          };
        });

        const safeJson = JSON.stringify(redactJsonValue(summaries), null, 2);
        return textResult(
          wrapUntrustedHubOutput({
            source: "nodes",
            id: "list",
            content: safeJson,
            truncated: false
          })
        );
      } catch (err) {
        return handleToolError(err, context.abortSignal);
      }
    }
  });

  const listRunsTool = defineTool({
    name: "list_runs",
    description:
      "List recent agent-hub runs with summary fields (id, thread_id, node_id, workdir, agent, status, summary, error_code, created_at, duration_ms).",
    replay: "safe",
    parameters: obj({
      node_id: opt(str({ description: "Filter by node ID." })),
      thread_id: opt(str({ description: "Filter by thread ID (thr_...)." })),
      status: opt(oneOf(RUN_STATUSES, { description: "Filter by run status." })),
      label: opt(str({ description: "Filter by label in 'key=value' format." })),
      limit: opt(int({ description: "Max runs to return (clamped 1..30, default 15)." }))
    }),
    async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const limit = clampInt(args.limit, 15, 1, 30);
        const runs = await hubClient.listRuns(
          {
            nodeId: args.node_id,
            threadId: args.thread_id,
            status: args.status,
            label: args.label,
            limit
          },
          context.abortSignal
        );

        const summaries = runs.slice(0, limit).map((run) => ({
          id: run.id,
          thread_id: run.thread_id,
          node_id: run.node_id,
          workdir: run.workdir,
          agent: run.agent,
          status: run.status,
          summary: run.summary,
          error_code: run.error_code,
          created_at: run.created_at,
          duration_ms: run.duration_ms
        }));

        const safeJson = JSON.stringify(redactJsonValue(summaries), null, 2);
        return textResult(
          wrapUntrustedHubOutput({
            source: "runs",
            id: "list",
            content: safeJson,
            truncated: false
          })
        );
      } catch (err) {
        return handleToolError(err, context.abortSignal);
      }
    }
  });

  const getRunDetailTool = defineTool({
    name: "get_run_detail",
    description:
      "Get detailed status and output for a single agent-hub run. Defaults to view=summary; set full=true for full output (capped at 24000 chars).",
    replay: "safe",
    parameters: obj({
      run_id: str({ minLength: 1, description: "Run ID (run_...)." }),
      full: opt(bool({ description: "Request view=full instead of view=summary (default: false)." })),
      tail_bytes: opt(int({ description: "Tail bytes for output (clamped 256..65536, default 16384)." }))
    }),
    async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const full = args.full === true;
        const view = full ? "full" : "summary";
        const tailBytes = clampInt(args.tail_bytes, 16_384, 256, 65_536);

        const run = await hubClient.getRun(
          args.run_id,
          { view, tailBytes },
          context.abortSignal
        );

        const projected: Record<string, unknown> = {
          id: run.id,
          thread_id: run.thread_id,
          root_run_id: run.root_run_id,
          parent_run_id: run.parent_run_id,
          node_id: run.node_id,
          workdir: run.workdir,
          agent: run.agent,
          model: run.model,
          resolved_model: run.resolved_model,
          effort: run.effort,
          resolved_effort: run.resolved_effort,
          sandbox: run.sandbox,
          timeout_sec: run.timeout_sec,
          status: run.status,
          summary: run.summary,
          error_code: run.error_code,
          error_message: run.error_message,
          output_bytes: run.output_bytes,
          truncated: run.truncated ?? false,
          ...(run.labels ? { labels: run.labels } : {}),
          ...(run.actor_profile ? { actor_profile: run.actor_profile } : {}),
          created_at: run.created_at,
          started_at: run.started_at,
          finished_at: run.finished_at,
          duration_ms: run.duration_ms
        };
        if (run.output_preview !== undefined) {
          projected.output_preview = run.output_preview;
        }
        if (full && run.output_md !== undefined) {
          projected.output_md = run.output_md;
        }

        const safeJson = JSON.stringify(redactJsonValue(projected), null, 2);
        return textResult(
          buildCappedRunDetailOutput(ahubUrl, run.id, safeJson, run.truncated ?? false)
        );
      } catch (err) {
        return handleToolError(err, context.abortSignal);
      }
    }
  });

  const getRunEventsTool = defineTool({
    name: "get_run_events",
    description:
      "Fetch incremental execution events for a run after a sequence number, with per-event payload capped at 1024 chars.",
    replay: "safe",
    parameters: obj({
      run_id: str({ minLength: 1, description: "Run ID (run_...)." }),
      after_seq: opt(int({ description: "Only return events with seq > after_seq (default 0)." })),
      limit: opt(int({ description: "Max events to return (clamped 1..100, default 50)." }))
    }),
    async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const afterSeq =
          args.after_seq !== undefined && Number.isFinite(args.after_seq)
            ? Math.max(0, Math.trunc(args.after_seq))
            : undefined;
        const limit = clampInt(args.limit, 50, 1, 100);

        const res = await hubClient.getRunEvents(
          args.run_id,
          { afterSeq, limit },
          context.abortSignal
        );

        let anyTruncated = false;
        const events = res.events.slice(0, limit).map((ev) => {
          const cropped = cropEventPayload(ev.payload);
          if (cropped.truncated) {
            anyTruncated = true;
          }
          return {
            seq: ev.seq,
            kind: ev.kind,
            ts: ev.ts ?? ev.created_at ?? null,
            payload: cropped.payload
          };
        });

        const safeJson = JSON.stringify(
          redactJsonValue({
            run_id: args.run_id,
            next_seq: res.next_seq,
            events
          }),
          null,
          2
        );
        return textResult(
          wrapUntrustedHubOutput({
            source: "run_events",
            id: args.run_id,
            content: safeJson,
            truncated: anyTruncated
          })
        );
      } catch (err) {
        return handleToolError(err, context.abortSignal);
      }
    }
  });

  const listThreadsTool = defineTool({
    name: "list_threads",
    description:
      "List agent-hub threads with ID, title, target (node_id, workdir, agent), status, and last_run_id.",
    replay: "safe",
    parameters: obj({
      node_id: opt(str({ description: "Filter by node ID." })),
      status: opt(oneOf(THREAD_STATUSES, { description: "Filter by thread status (active/archived)." })),
      q: opt(str({ description: "Search query string." })),
      limit: opt(int({ description: "Max threads to return (clamped 1..50, default 20)." }))
    }),
    async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const limit = clampInt(args.limit, 20, 1, 50);
        const threads = await hubClient.listThreads(
          {
            nodeId: args.node_id,
            status: args.status,
            q: args.q,
            limit
          },
          context.abortSignal
        );

        const summaries = threads.slice(0, limit).map((t) => ({
          id: t.id,
          title: t.title,
          node_id: t.node_id,
          workdir: t.workdir,
          agent: t.agent,
          status: t.status,
          last_run_id: t.last_run_id,
          updated_at: t.updated_at
        }));

        const safeJson = JSON.stringify(redactJsonValue(summaries), null, 2);
        return textResult(
          wrapUntrustedHubOutput({
            source: "threads",
            id: "list",
            content: safeJson,
            truncated: false
          })
        );
      } catch (err) {
        return handleToolError(err, context.abortSignal);
      }
    }
  });

  const tools: ToolRegistration[] = [
    listNodesTool as ToolRegistration,
    listRunsTool as ToolRegistration,
    getRunDetailTool as ToolRegistration,
    getRunEventsTool as ToolRegistration,
    listThreadsTool as ToolRegistration
  ];

  if (authMode.scope === "admin") {
    const listNativeActivityTool = defineTool({
      name: "list_native_activity",
      description:
        "List native coding-agent activity events across nodes (admin scope only), including attention_state and open_interaction_count.",
      replay: "safe",
      parameters: obj({
        node_id: opt(str({ description: "Filter by node ID." })),
        agent: opt(str({ description: "Filter by native agent name." })),
        event_kind: opt(oneOf(NATIVE_EVENT_KINDS, { description: "Filter by event kind." })),
        unacked_only: opt(bool({ description: "When true, only return unacknowledged events." })),
        q: opt(str({ description: "Search query string." })),
        limit: opt(int({ description: "Max events to return (clamped 1..50, default 20)." }))
      }),
      async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
        try {
          const limit = clampInt(args.limit, 20, 1, 50);
          const res = await hubClient.listNativeEvents(
            {
              nodeId: args.node_id,
              agent: args.agent,
              eventKind: args.event_kind,
              unackedOnly: args.unacked_only,
              q: args.q,
              limit
            },
            context.abortSignal
          );

          const projected = {
            open_interaction_count: res.open_interaction_count,
            events: res.events.slice(0, limit).map((ev) => ({
              id: ev.id,
              event_id: ev.event_id,
              node_id: ev.node_id,
              agent: ev.agent,
              event_kind: ev.event_kind,
              native_session_id: ev.native_session_id,
              workdir: ev.workdir,
              title: ev.title,
              summary: ev.summary,
              attention_state: ev.attention_state,
              ack_at: ev.ack_at,
              created_at: ev.created_at
            }))
          };

          const safeJson = JSON.stringify(redactJsonValue(projected), null, 2);
          return textResult(
            wrapUntrustedHubOutput({
              source: "native_events",
              id: "list",
              content: safeJson,
              truncated: false
            })
          );
        } catch (err) {
          return handleToolError(err, context.abortSignal);
        }
      }
    });

    tools.push(listNativeActivityTool as ToolRegistration);
  }

  return tools;
}

const DEFAULT_WATCH_POLL_INTERVAL_MS = 60_000;
const SETTLED_HUB_STATUSES: ReadonlySet<string> = new Set([
  "done",
  "failed",
  "cancelled",
  "needs_approval"
]);
const TERMINAL_HUB_STATUSES: ReadonlySet<string> = new Set([
  "done",
  "failed",
  "cancelled"
]);

export const RunSettled = defineSignal({
  name: "ahub.run.settled",
  version: 1,
  schema: obj({
    runId: str(),
    status: oneOf(["done", "failed", "cancelled", "needs_approval"]),
    source: oneOf(["ws", "reconcile"])
  })
});

export interface RunDispatchedInfo {
  readonly run: RunRecord;
  readonly discordChannelId: string;
  readonly webUrl: string;
}

export interface CreateHubToolsDeps extends CreateHubReadToolsDeps {
  readonly repo: BotStateRepo;
  readonly hubStream: HubStreamPort;
  readonly watchPollIntervalMs?: number;
  readonly onRunDispatched?: (info: RunDispatchedInfo) => Promise<void> | void;
}

type DispatchRunCheckpoint = {
  readonly runId: string;
  readonly signalKey: string;
  readonly pollAttempt: number;
  readonly startedAtMs: number;
  readonly maxWatchMs: number;
};

function sanitizeActorSegment(raw: string, maxLen: number, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
    .slice(0, maxLen);
  return cleaned || fallback;
}

function buildDiscordActorProfile(ownerUserId: string | undefined): string {
  const segment = ownerUserId ? sanitizeActorSegment(ownerUserId, 32, "bot") : "bot";
  return `discord@${segment}`;
}

function buildRoutineActorProfile(routineNameOrId: string): string {
  const segment = sanitizeActorSegment(routineNameOrId, 32, "task");
  return `routine@${segment}`;
}

function sanitizeLabelValue(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 128) || "unknown";
}

function projectRunSummaryForModel(run: RunRecord): Record<string, unknown> {
  const projected: Record<string, unknown> = {
    id: run.id,
    thread_id: run.thread_id,
    root_run_id: run.root_run_id,
    parent_run_id: run.parent_run_id,
    node_id: run.node_id,
    workdir: run.workdir,
    agent: run.agent,
    model: run.model,
    resolved_model: run.resolved_model,
    effort: run.effort,
    resolved_effort: run.resolved_effort,
    sandbox: run.sandbox,
    timeout_sec: run.timeout_sec,
    status: run.status,
    summary: run.summary,
    error_code: run.error_code,
    error_message: run.error_message,
    output_bytes: run.output_bytes,
    truncated: run.truncated ?? false,
    ...(run.labels ? { labels: run.labels } : {}),
    ...(run.actor_profile ? { actor_profile: run.actor_profile } : {}),
    created_at: run.created_at,
    started_at: run.started_at,
    finished_at: run.finished_at,
    duration_ms: run.duration_ms
  };
  if (run.output_preview !== undefined) {
    projected.output_preview = run.output_preview;
  }
  return projected;
}

function formatSettledRunResult(ahubUrl: string, run: RunRecord): ToolExecutionResult {
  const webUrl = `${ahubUrl}/?run=${encodeURIComponent(run.id)}`;
  const safeJson = JSON.stringify(redactJsonValue(projectRunSummaryForModel(run)), null, 2);
  const capped = buildCappedRunDetailOutput(ahubUrl, run.id, safeJson, run.truncated ?? false);

  if (run.status === "needs_approval") {
    const notice = [
      `任务 \`${run.id}\` 已暂停等待人工审批（status: needs_approval）。`,
      "严禁调用 /resolve 自动审批，也严禁改用 sandbox=false 重试；",
      `请提示用户前往 ${webUrl} 或在 RFC-0002 /ahub 交互卡片中人工放行。`
    ].join("");
    return textResult(`${notice}\n${capped}`);
  }

  return textResult(capped);
}

export function createHubTools(deps: CreateHubToolsDeps): readonly ToolRegistration[] {
  const { hubClient, authMode, repo, hubStream } = deps;
  const ahubUrl = deps.ahubUrl.replace(/\/+$/, "");
  const watchPollIntervalMs = deps.watchPollIntervalMs ?? DEFAULT_WATCH_POLL_INTERVAL_MS;

  const dispatchRunTool = defineTool({
    name: "dispatch_run",
    description:
      "Dispatch an asynchronous remote coding-agent run on an agent-hub node (or continue an existing thread_id) and park until it reaches a settled status or needs_approval.",
    replay: "safe",
    parameters: obj({
      thread_id: opt(
        str({
          pattern: "^thr_[A-Za-z0-9]+$",
          description: "Existing agent-hub thread ID (thr_...) to continue."
        })
      ),
      node_id: opt(
        str({
          minLength: 1,
          maxLength: 64,
          pattern: "^[a-z0-9][a-z0-9_-]*$",
          description: "Target node ID (required when thread_id is omitted)."
        })
      ),
      workdir: opt(
        str({
          minLength: 1,
          maxLength: 512,
          description: "Workspace short key or absolute path on target node (required when thread_id is omitted)."
        })
      ),
      agent: opt(
        str({
          pattern: "^[a-z0-9][a-z0-9_-]{0,31}$",
          description: "Target coding agent name (required when thread_id is omitted)."
        })
      ),
      model: opt(str({ maxLength: 128, description: "Optional model alias or provider/model identifier." })),
      effort: opt(oneOf(EFFORT_LEVELS, { description: "Optional reasoning/thinking effort level." })),
      sandbox: opt(
        bool({
          description:
            "Whether sandbox isolation is enabled (default true). Setting false requires allow_unsandboxed and explicit confirmation."
        })
      ),
      timeout_sec: opt(
        int({
          minimum: 10,
          maximum: 7200,
          description: "Execution timeout in seconds (10..7200, default 900)."
        })
      ),
      prompt: str({
        minLength: 1,
        maxLength: 200_000,
        description: "Task instructions passed to the target agent."
      }),
      title: opt(str({ maxLength: 160, description: "Optional thread title when creating a new thread." })),
      notify_mute: opt(
        bool({
          description: "When true, sets notify.target='mute' instead of 'none'."
        })
      )
    }),
    async execute(args, api, context: Context) {
      try {
        if (api.checkpoint !== undefined) {
          const cp = api.checkpoint as DispatchRunCheckpoint;
          const signalState = await api.readSignal(RunSettled, cp.signalKey, context);

          const run = await hubClient.getRun(
            cp.runId,
            { view: "summary", tailBytes: 16_384 },
            context.abortSignal
          );

          if (SETTLED_HUB_STATUSES.has(run.status)) {
            repo.settleRunWatch(cp.runId, "settled", run.status);
            hubStream.unwatchRun(cp.runId);
            return formatSettledRunResult(ahubUrl, run);
          }

          const elapsedMs = api.now() - cp.startedAtMs;
          if (elapsedMs < cp.maxWatchMs) {
            const nextAttempt = cp.pollAttempt + 1;
            const nextKey = `settled-${nextAttempt}`;
            repo.advanceRunWatchPoll(cp.runId, nextKey, nextAttempt, run.status);
            hubStream.watchRun(cp.runId);
            const nextCheckpoint: DispatchRunCheckpoint = {
              runId: cp.runId,
              signalKey: nextKey,
              pollAttempt: nextAttempt,
              startedAtMs: cp.startedAtMs,
              maxWatchMs: cp.maxWatchMs
            };
            return {
              kind: "sleep" as const,
              checkpoint: nextCheckpoint,
              signals: [RunSettled.key(nextKey)],
              until: api.now() + watchPollIntervalMs
            };
          }

          if (signalState?.kind === "value" && SETTLED_HUB_STATUSES.has(signalState.value.status)) {
            repo.settleRunWatch(cp.runId, "settled", signalState.value.status);
            hubStream.unwatchRun(cp.runId);
            return formatSettledRunResult(ahubUrl, run);
          }

          repo.settleRunWatch(cp.runId, "timed_out", run.status);
          hubStream.unwatchRun(cp.runId);
          const webUrl = `${ahubUrl}/?run=${encodeURIComponent(run.id)}`;
          return textResult(
            `监听远端任务 \`${run.id}\` 已超过最大等待时长（当前状态: \`${run.status}\`），已停止等待但**未取消**远端任务。可稍后通过 \`get_run_detail\` 查询或访问 ${webUrl}。`
          );
        }

        const sandbox = args.sandbox ?? true;
        if (sandbox === false && !authMode.allowUnsandboxed) {
          return textResult(
            "拒绝执行：当前 AHUB_TOKEN 凭据未授权关闭沙箱（allow_unsandboxed=false），请保留 sandbox=true。",
            true
          );
        }

        const threadRow = repo.getThreadByConversationId(String(api.conversationId));
        const discordChannelId = threadRow?.discord_channel_id ?? String(api.conversationId);

        let labels: Record<string, string>;
        let actorProfile: string;

        if (threadRow?.kind === "routine" && threadRow.routine_id) {
          const routine = repo.getRoutineById(threadRow.routine_id);
          if (!routine || routine.policy !== "pinned_dispatch") {
            return textResult(
              "拒绝执行：当前定时任务策略不允许调用 dispatch_run。",
              true
            );
          }
          if (
            sandbox !== true ||
            args.node_id !== routine.pinned_node_id ||
            args.workdir !== routine.pinned_workdir ||
            args.agent !== routine.pinned_agent
          ) {
            return textResult(
              "拒绝执行：pinned_dispatch 定时任务必须严格匹配锁定的 (node_id, workdir, agent) 且 sandbox=true。",
              true
            );
          }
          labels = {
            "discord.source": "routine",
            "discord.routine_id": sanitizeLabelValue(threadRow.routine_id)
          };
          actorProfile = buildRoutineActorProfile(routine.name || threadRow.routine_id);
        } else {
          labels = {
            "discord.source": "assistant",
            "discord.thread_id": sanitizeLabelValue(discordChannelId)
          };
          actorProfile = buildDiscordActorProfile(threadRow?.owner_user_id);
        }

        if (!args.thread_id && (!args.node_id || !args.workdir || !args.agent)) {
          return textResult(
            "参数错误：未传 thread_id 时必须同时提供 node_id、workdir 与 agent。",
            true
          );
        }

        const idemKey = await api.memo("ahub.run.idem", `dbot:${crypto.randomUUID()}`, context);

        const payload: DispatchRunRequest = {
          prompt: args.prompt,
          sandbox,
          idempotency_key: idemKey,
          actor_profile: actorProfile,
          labels,
          notify: {
            target: args.notify_mute === true ? "mute" : "none"
          },
          ...(args.thread_id !== undefined ? { thread_id: args.thread_id } : {}),
          ...(args.node_id !== undefined ? { node_id: args.node_id } : {}),
          ...(args.workdir !== undefined ? { workdir: args.workdir } : {}),
          ...(args.agent !== undefined ? { agent: args.agent } : {}),
          ...(args.model !== undefined ? { model: args.model } : {}),
          ...(args.effort !== undefined ? { effort: args.effort } : {}),
          ...(args.timeout_sec !== undefined ? { timeout_sec: args.timeout_sec } : {}),
          ...(args.title !== undefined ? { title: args.title } : {})
        };

        const run = await hubClient.createRun(payload, context.abortSignal);
        const initialSignalKey = "settled-0";

        repo.insertRunWatch({
          ahubRunId: run.id,
          piTaskId: String(api.taskId),
          piConversationId: String(api.conversationId),
          discordChannelId,
          signalKey: initialSignalKey,
          pollAttempt: 0,
          lastHubStatus: run.status
        });

        if (SETTLED_HUB_STATUSES.has(run.status)) {
          repo.settleRunWatch(run.id, "settled", run.status);
          return formatSettledRunResult(ahubUrl, run);
        }

        hubStream.watchRun(run.id);

        const webUrl = `${ahubUrl}/?run=${encodeURIComponent(run.id)}`;
        if (deps.onRunDispatched) {
          try {
            await deps.onRunDispatched({ run, discordChannelId, webUrl });
          } catch {
            // Do not fail durable park if optional receipt callback errors
          }
        }

        const timeoutSec =
          typeof run.timeout_sec === "number" && Number.isFinite(run.timeout_sec) && run.timeout_sec > 0
            ? run.timeout_sec
            : 900;
        const checkpoint: DispatchRunCheckpoint = {
          runId: run.id,
          signalKey: initialSignalKey,
          pollAttempt: 0,
          startedAtMs: api.now(),
          maxWatchMs: (timeoutSec + 120) * 1000
        };

        return {
          kind: "sleep" as const,
          checkpoint,
          signals: [RunSettled.key(initialSignalKey)],
          until: api.now() + watchPollIntervalMs
        };
      } catch (err) {
        return handleToolError(err, context.abortSignal);
      }
    },
    async cancel(_args, api): Promise<void> {
      const cp = api.checkpoint as DispatchRunCheckpoint | undefined;
      if (cp?.runId) {
        repo.settleRunWatch(cp.runId, "detached");
        hubStream.unwatchRun(cp.runId);
      }
    }
  });

  const cancelRunTool = defineTool({
    name: "cancel_run",
    description:
      "Cancel an active agent-hub run (optionally cascading to child runs). Checks current status first and returns immediately if already terminal.",
    parameters: obj({
      run_id: str({ minLength: 1, description: "Run ID (run_...)." }),
      cascade: opt(
        bool({ description: "When true, cascade cancellation across the entire descendant run tree." })
      ),
      reason: opt(str({ maxLength: 256, description: "Optional cancellation reason." }))
    }),
    async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const current = await hubClient.getRun(
          args.run_id,
          { view: "summary" },
          context.abortSignal
        );
        if (TERMINAL_HUB_STATUSES.has(current.status)) {
          const safeJson = JSON.stringify(
            redactJsonValue({
              already_terminal: true,
              run: projectRunSummaryForModel(current)
            }),
            null,
            2
          );
          return textResult(
            wrapUntrustedHubOutput({
              source: "cancel_run",
              id: args.run_id,
              content: safeJson,
              truncated: false
            })
          );
        }

        const res = await hubClient.cancelRun(
          args.run_id,
          {
            ...(args.cascade !== undefined ? { cascade: args.cascade } : {}),
            ...(args.reason !== undefined ? { reason: args.reason } : {})
          },
          context.abortSignal
        );
        const safeJson = JSON.stringify(
          redactJsonValue({
            already_terminal: false,
            cancelled_runs: res.cancelled_runs.map((r) => ({
              id: r.id,
              status: r.status,
              error_code: r.error_code,
              finished_at: r.finished_at
            }))
          }),
          null,
          2
        );
        return textResult(
          wrapUntrustedHubOutput({
            source: "cancel_run",
            id: args.run_id,
            content: safeJson,
            truncated: false
          })
        );
      } catch (err) {
        return handleToolError(err, context.abortSignal);
      }
    }
  });

  const forkThreadTool = defineTool({
    name: "fork_thread",
    description:
      "Fork an existing agent-hub thread onto a target (node_id, workdir, agent), creating a new thread and enqueuing a seed run.",
    parameters: obj({
      thread_id: str({
        minLength: 1,
        pattern: "^thr_[A-Za-z0-9]+$",
        description: "Source thread ID (thr_...)."
      }),
      node_id: str({
        minLength: 1,
        maxLength: 64,
        pattern: "^[a-z0-9][a-z0-9_-]*$",
        description: "Target node ID."
      }),
      workdir: str({
        minLength: 1,
        maxLength: 512,
        description: "Target workspace short key or absolute path."
      }),
      agent: opt(
        str({
          pattern: "^[a-z0-9][a-z0-9_-]{0,31}$",
          description: "Optional target coding agent name."
        })
      ),
      title: opt(str({ maxLength: 160, description: "Optional title for the forked thread." }))
    }),
    async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const res = await hubClient.forkThread(
          args.thread_id,
          {
            node_id: args.node_id,
            workdir: args.workdir,
            ...(args.agent !== undefined ? { agent: args.agent } : {}),
            ...(args.title !== undefined ? { title: args.title } : {})
          },
          context.abortSignal
        );
        const webUrl = `${ahubUrl}/?run=${encodeURIComponent(res.run.id)}`;
        const safeJson = JSON.stringify(
          redactJsonValue({
            thread: {
              id: res.thread.id,
              title: res.thread.title,
              node_id: res.thread.node_id,
              workdir: res.thread.workdir,
              agent: res.thread.agent,
              status: res.thread.status,
              last_run_id: res.thread.last_run_id
            },
            run: projectRunSummaryForModel(res.run)
          }),
          null,
          2
        );
        return textResult(
          `Web: ${webUrl}\n${wrapUntrustedHubOutput({
            source: "fork_thread",
            id: res.thread.id,
            content: safeJson,
            truncated: false
          })}`
        );
      } catch (err) {
        return handleToolError(err, context.abortSignal);
      }
    }
  });

  const tools: ToolRegistration[] = [
    ...createHubReadTools(deps),
    dispatchRunTool as unknown as ToolRegistration,
    cancelRunTool as ToolRegistration,
    forkThreadTool as ToolRegistration
  ];

  if (authMode.scope === "admin") {
    const ackNativeEventTool = defineTool({
      name: "ack_native_event",
      description:
        "Acknowledge a native coding-agent activity event (admin scope only). scope='single' (default) executes directly; scope='session' requires user confirmation.",
      parameters: obj({
        event_id: str({
          minLength: 1,
          description: "Native event ID (evt_... or external event_id)."
        }),
        scope: opt(
          oneOf(["single", "session"], {
            description: "Ack scope: 'single' (default) or 'session' (acknowledges all open events in that native session)."
          })
        )
      }),
      async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
        try {
          const res = await hubClient.ackNativeEvent(
            args.event_id,
            { scope: args.scope ?? "single" },
            context.abortSignal
          );
          const safeJson = JSON.stringify(
            redactJsonValue({
              event_id: res.event.event_id,
              id: res.event.id,
              attention_state: res.event.attention_state,
              ack_at: res.event.ack_at,
              acked_count: res.acked_count,
              open_interaction_count: res.open_interaction_count
            }),
            null,
            2
          );
          return textResult(
            wrapUntrustedHubOutput({
              source: "native_event_ack",
              id: args.event_id,
              content: safeJson,
              truncated: false
            })
          );
        } catch (err) {
          return handleToolError(err, context.abortSignal);
        }
      }
    });

    tools.push(ackNativeEventTool as ToolRegistration);
  }

  return tools;
}
