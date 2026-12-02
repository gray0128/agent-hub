import { arrayMove } from "@dnd-kit/sortable";
import { ApiClientError } from "@/lib/api-client";
import type { RunEventItem, RunRecord, ThreadRecord } from "@/types";

export interface ReconnectHydratorOptions {
  minIntervalMs?: number;
  now?: () => number;
}

export interface ReconnectHydrator {
  trigger: () => Promise<void>;
  cancel: () => void;
}

/**
 * Coalesces WebSocket reconnect catch-up hydration into a single in-flight pass
 * with a minimum cooldown window so flapping connections cannot trigger a REST storm.
 */
export function createReconnectHydrator(
  runHydration: () => Promise<void>,
  options: ReconnectHydratorOptions = {}
): ReconnectHydrator {
  const minIntervalMs = options.minIntervalMs ?? 2000;
  const now = options.now ?? (() => Date.now());
  let inFlight: Promise<void> | null = null;
  let lastCompletedAt = Number.NEGATIVE_INFINITY;
  let cancelled = false;

  return {
    trigger(): Promise<void> {
      if (cancelled) {
        return Promise.resolve();
      }
      if (inFlight !== null) {
        return inFlight;
      }
      if (now() - lastCompletedAt < minIntervalMs) {
        return Promise.resolve();
      }
      const task = (async () => {
        await runHydration();
      })().finally(() => {
        if (inFlight === task) {
          inFlight = null;
        }
        if (!cancelled) {
          lastCompletedAt = now();
        }
      });
      inFlight = task;
      return task;
    },
    cancel(): void {
      cancelled = true;
      inFlight = null;
    }
  };
}

export interface ReorderThreadsParams {
  activeThreadId: string;
  overThreadId: string;
  getThreads: () => ThreadRecord[];
  applyThreads: (threads: ThreadRecord[]) => void;
  restoreSortOrders: (previousOrderById: ReadonlyMap<string, number>) => void;
  upsertThreads: (threads: ThreadRecord[]) => void;
  persistThreadOrder: (
    threadId: string,
    sortOrder: number
  ) => Promise<{ ok: true; thread: ThreadRecord }>;
  onError: (message: string) => void;
}

export async function reorderThreadsWithRollback(params: ReorderThreadsParams): Promise<boolean> {
  if (params.activeThreadId === params.overThreadId) {
    return false;
  }
  const threads = params.getThreads();
  const activeThread = threads.find((t) => t.id === params.activeThreadId);
  const overThread = threads.find((t) => t.id === params.overThreadId);
  if (!activeThread || !overThread || activeThread.pinned !== overThread.pinned) {
    return false;
  }

  const group = threads.filter((t) => t.pinned === activeThread.pinned);
  const oldIdx = group.findIndex((t) => t.id === activeThread.id);
  const newIdx = group.findIndex((t) => t.id === overThread.id);
  if (oldIdx < 0 || newIdx < 0 || oldIdx === newIdx) {
    return false;
  }

  const previousOrderById = new Map<string, number>(group.map((t) => [t.id, t.sort_order]));
  const movedGroup = arrayMove(group, oldIdx, newIdx).map((t, idx) => ({
    ...t,
    sort_order: (idx + 1) * 100
  }));
  const changed = movedGroup.filter((next) => previousOrderById.get(next.id) !== next.sort_order);
  if (changed.length === 0) {
    return false;
  }

  const nextById = new Map(movedGroup.map((t) => [t.id, t]));
  params.applyThreads(threads.map((t) => nextById.get(t.id) ?? t));

  try {
    const results = await Promise.all(
      changed.map((t) => params.persistThreadOrder(t.id, t.sort_order))
    );
    params.upsertThreads(results.map((r) => r.thread));
    return true;
  } catch (err) {
    params.restoreSortOrders(previousOrderById);
    params.onError(err instanceof ApiClientError ? err.message : "会话排序保存失败");
    return false;
  }
}

export interface ReorderQueuedRunsParams {
  nodeId: string;
  activeRunId: string;
  overRunId: string;
  getRuns: () => RunRecord[];
  applyQueuedPriorities: (priorityById: ReadonlyMap<string, number>) => void;
  upsertRuns: (runs: RunRecord[]) => void;
  persistQueuedOrder: (
    nodeId: string,
    orderedRunIds: string[]
  ) => Promise<{ ok: true; runs: RunRecord[] }>;
  onError: (message: string) => void;
}

export async function reorderQueuedRunsWithRollback(
  params: ReorderQueuedRunsParams
): Promise<boolean> {
  if (params.activeRunId === params.overRunId) {
    return false;
  }
  const nodeQueued = params
    .getRuns()
    .filter((r) => r.node_id === params.nodeId && r.status === "queued")
    .sort((a, b) => a.priority_order - b.priority_order);
  const oldIdx = nodeQueued.findIndex((r) => r.id === params.activeRunId);
  const newIdx = nodeQueued.findIndex((r) => r.id === params.overRunId);
  if (oldIdx < 0 || newIdx < 0 || oldIdx === newIdx) {
    return false;
  }

  const previousPriorityById = new Map<string, number>(
    nodeQueued.map((r) => [r.id, r.priority_order])
  );
  const moved = arrayMove(nodeQueued, oldIdx, newIdx);
  const movedIds = moved.map((r) => r.id);
  const optimisticPriorityById = new Map<string, number>(
    moved.map((r, idx) => [r.id, (idx + 1) * 100])
  );

  params.applyQueuedPriorities(optimisticPriorityById);

  try {
    const res = await params.persistQueuedOrder(params.nodeId, movedIds);
    params.upsertRuns(res.runs);
    return true;
  } catch (err) {
    params.applyQueuedPriorities(previousPriorityById);
    params.onError(err instanceof ApiClientError ? err.message : "队列重排失败");
    return false;
  }
}

export function buildSyntheticThreadFromRun(run: RunRecord): ThreadRecord {
  const cleanedDir = run.workdir.replace(/[\\/]+$/, "");
  const sepIdx = Math.max(cleanedDir.lastIndexOf("/"), cleanedDir.lastIndexOf("\\"));
  const projectKey = (sepIdx >= 0 ? cleanedDir.slice(sepIdx + 1) : cleanedDir) || run.workdir;
  return {
    id: run.thread_id,
    title: run.summary.trim() || projectKey || run.thread_id,
    node_id: run.node_id,
    workdir: run.workdir,
    project_key: projectKey,
    agent: run.agent,
    native_session_id: run.native_session_id,
    status: "active",
    pinned: false,
    sort_order: 999999,
    last_run_id: run.id,
    created_at: run.created_at,
    updated_at: run.updated_at
  };
}

export interface TaskStoreSliceForRunLoad {
  runs: RunRecord[];
  threads: ThreadRecord[];
  selectedRunId: string | null;
  selectThread: (threadId: string | null) => void;
  selectRun: (runId: string | null) => void;
  upsertRun: (run: RunRecord) => void;
  upsertRuns: (runs: RunRecord[]) => void;
  upsertThread: (thread: ThreadRecord) => void;
  upsertThreads: (threads: ThreadRecord[]) => void;
  appendEvents: (runId: string, events: RunEventItem[]) => void;
}

export interface LoadUnloadedRunParams {
  runId: string;
  threadIdHint?: string | null;
  isAuthenticated: () => boolean;
  getState: () => TaskStoreSliceForRunLoad;
  fetchRunDetail: (runId: string) => Promise<{ ok: true; run: RunRecord }>;
  fetchRunEvents: (
    runId: string
  ) => Promise<{ ok: true; events: RunEventItem[]; next_seq: number }>;
  fetchThreads: () => Promise<{ ok: true; threads: ThreadRecord[] }>;
  fetchThreadRuns: (threadId: string) => Promise<{ ok: true; runs: RunRecord[] }>;
  onError?: (message: string) => void;
}

/**
 * Selects a run immediately if present in store, or fetches it (plus its events,
 * thread record, and sibling runs) from the server when deep-linked beyond the
 * initial loaded window.
 */
export async function loadUnloadedRunAndSelect(params: LoadUnloadedRunParams): Promise<boolean> {
  const initialState = params.getState();
  const existing = initialState.runs.find((r) => r.id === params.runId);
  if (existing) {
    initialState.selectThread(params.threadIdHint || existing.thread_id);
    initialState.selectRun(existing.id);
    return true;
  }

  if (params.threadIdHint) {
    initialState.selectThread(params.threadIdHint);
  }
  initialState.selectRun(params.runId);

  if (!params.isAuthenticated()) {
    return false;
  }

  try {
    const [detailRes, eventsResult] = await Promise.all([
      params.fetchRunDetail(params.runId),
      params.fetchRunEvents(params.runId).catch(() => null)
    ]);
    const fetchedRun = detailRes.run;
    const afterDetail = params.getState();
    afterDetail.upsertRun(fetchedRun);
    if (eventsResult && eventsResult.events.length > 0) {
      afterDetail.appendEvents(fetchedRun.id, eventsResult.events);
    }

    const stillTargeted = afterDetail.selectedRunId === params.runId;
    const threadLoaded = params.getState().threads.some((t) => t.id === fetchedRun.thread_id);

    const followUps: Promise<void>[] = [
      params
        .fetchThreadRuns(fetchedRun.thread_id)
        .then((threadRunsRes) => {
          if (threadRunsRes.runs.length > 0) {
            params.getState().upsertRuns(threadRunsRes.runs);
          }
        })
        .catch(() => {})
    ];

    if (!threadLoaded) {
      followUps.push(
        params
          .fetchThreads()
          .then((threadsRes) => {
            params.getState().upsertThreads(threadsRes.threads);
          })
          .catch(() => {})
          .finally(() => {
            if (!params.getState().threads.some((t) => t.id === fetchedRun.thread_id)) {
              params.getState().upsertThread(buildSyntheticThreadFromRun(fetchedRun));
            }
          })
      );
    }

    await Promise.all(followUps);

    if (stillTargeted && params.getState().selectedRunId === params.runId) {
      params.getState().selectThread(fetchedRun.thread_id);
      params.getState().selectRun(fetchedRun.id);
    }
    return true;
  } catch (err) {
    params.onError?.(err instanceof ApiClientError ? err.message : "加载指定任务失败");
    return false;
  }
}
