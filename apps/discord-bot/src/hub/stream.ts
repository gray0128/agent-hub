import type { RunRecord, RunStatus, StreamFrame } from "@ahub/contracts";
import type { BotStateRepo } from "../db/repo";
import { redactSecrets } from "../redact";
import type {
  BotConfig,
  HubAuthMode,
  HubClientPort,
  HubStreamPort,
  HubStreamStatus,
  LoggerPort,
  RunWatchRow
} from "../types";
import { HubAuthFatalError } from "./client";

export type SettledRunStatus = "done" | "failed" | "cancelled" | "needs_approval";

export interface RunSettledPayload {
  readonly runId: string;
  readonly status: SettledRunStatus;
  readonly source: "ws" | "reconcile";
}

export interface WsMessageEventLike {
  readonly data: unknown;
}

export interface WsCloseEventLike {
  readonly code: number;
  readonly reason?: string;
}

export interface WsErrorEventLike {
  readonly message?: string;
  readonly error?: unknown;
  readonly status?: number;
  readonly statusCode?: number;
}

export interface HubWebSocketLike {
  readonly readyState?: number;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: WsMessageEventLike) => void): void;
  addEventListener(type: "error", listener: (event: WsErrorEventLike) => void): void;
  addEventListener(type: "close", listener: (event: WsCloseEventLike) => void): void;
  close(code?: number, reason?: string): void;
}

export interface HubStreamDeps {
  readonly config: BotConfig;
  readonly authMode: HubAuthMode;
  readonly hubClient: HubClientPort;
  readonly repo: BotStateRepo;
  readonly signalRunSettled: (
    taskId: string,
    signalKey: string,
    payload: RunSettledPayload
  ) => Promise<string>;
  readonly onStreamFrame?: (frame: StreamFrame) => void | Promise<void>;
  readonly logger: LoggerPort;
  readonly wsFactory?: (url: string, protocols: string[]) => HubWebSocketLike;
  readonly random?: () => number;
  readonly minReconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
}

const DEFAULT_MIN_RECONNECT_MS = 1000;
const DEFAULT_MAX_RECONNECT_MS = 30_000;
const SETTLED_STATUSES: ReadonlySet<string> = new Set([
  "done",
  "failed",
  "cancelled",
  "needs_approval"
]);

function isSettledRunStatus(status: RunStatus | string): status is SettledRunStatus {
  return SETTLED_STATUSES.has(status);
}

export function buildHubStreamUrl(ahubUrl: string, runId?: string): string {
  const url = new URL(ahubUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const basePath = url.pathname.replace(/\/+$/, "");
  url.pathname = `${basePath}/ws/stream`;
  url.search = "";
  if (runId !== undefined) {
    url.searchParams.set("run_id", runId);
  }
  return url.toString();
}

export function computeReconnectDelayMs(
  attempt: number,
  opts: {
    readonly minDelayMs: number;
    readonly maxDelayMs: number;
    readonly random: () => number;
  }
): number {
  const safeAttempt = Math.max(0, Math.min(attempt, 16));
  const rawExp = opts.minDelayMs * Math.pow(2, safeAttempt);
  const capped = Math.min(opts.maxDelayMs, rawExp);
  const jitterFactor = 0.75 + 0.25 * Math.min(1, Math.max(0, opts.random()));
  return Math.max(1, Math.round(capped * jitterFactor));
}

function extractErrorInfo(event: WsErrorEventLike): {
  readonly message: string;
  readonly httpStatus: number | undefined;
} {
  const nested = event.error;
  let httpStatus = event.status ?? event.statusCode;
  if (httpStatus === undefined && nested && typeof nested === "object") {
    const rec = nested as { status?: unknown; statusCode?: unknown };
    if (typeof rec.status === "number") httpStatus = rec.status;
    else if (typeof rec.statusCode === "number") httpStatus = rec.statusCode;
  }

  let message = event.message;
  if (!message && nested instanceof Error) {
    message = nested.message;
  } else if (!message && nested !== undefined) {
    message = String(nested);
  }
  if (!message) {
    message = "WebSocket error";
  }

  if (httpStatus === undefined) {
    const match = /\b(401|403)\b/.exec(message);
    if (match?.[1]) {
      httpStatus = Number.parseInt(match[1], 10);
    }
  }

  return { message: redactSecrets(message), httpStatus };
}

function decodeWsMessageData(data: unknown): StreamFrame | null {
  let raw: string;
  if (typeof data === "string") {
    raw = data;
  } else if (data instanceof ArrayBuffer) {
    raw = Buffer.from(data).toString("utf8");
  } else if (ArrayBuffer.isView(data)) {
    raw = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  } else {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || typeof (parsed as { type?: unknown }).type !== "string") {
      return null;
    }
    return parsed as StreamFrame;
  } catch {
    return null;
  }
}

interface ConnectionSlot {
  readonly key: string;
  readonly runId?: string;
  ws: HubWebSocketLike | null;
  opened: boolean;
  reconnectAttempt: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  closedByCaller: boolean;
}

export function createHubStream(deps: HubStreamDeps): HubStreamPort {
  const mode = deps.authMode.scope === "admin" ? "global" : "per_run";
  const minDelayMs = deps.minReconnectDelayMs ?? DEFAULT_MIN_RECONNECT_MS;
  const maxDelayMs = deps.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_MS;
  const random = deps.random ?? Math.random;
  const createWs =
    deps.wsFactory ??
    ((url: string, protocols: string[]) =>
      new WebSocket(url, protocols) as unknown as HubWebSocketLike);

  let started = false;
  let stopped = false;
  let fatalAuthStopped = false;
  let reconnectCount = 0;
  let lastConnectedAt: string | null = null;
  let lastError: string | null = null;
  let authProbeInFlight = false;

  let globalSlot: ConnectionSlot | null = null;
  const perRunSlots = new Map<string, ConnectionSlot>();
  const pendingSignalKeys = new Set<string>();

  const clearSlotTimer = (slot: ConnectionSlot): void => {
    if (slot.reconnectTimer !== null) {
      clearTimeout(slot.reconnectTimer);
      slot.reconnectTimer = null;
    }
  };

  const teardownSlot = (slot: ConnectionSlot, reason: string): void => {
    slot.closedByCaller = true;
    clearSlotTimer(slot);
    const ws = slot.ws;
    slot.ws = null;
    slot.opened = false;
    if (ws) {
      try {
        ws.close(1000, reason);
      } catch {
        // ignore close errors on shutdown
      }
    }
  };

  const stopAllOnFatalAuth = (reasonCode: string, detail: string): void => {
    if (fatalAuthStopped) return;
    fatalAuthStopped = true;
    lastError = redactSecrets(detail);
    deps.logger.error("hub_stream_auth_fatal_stopped", {
      mode,
      reason: reasonCode,
      error: lastError
    });

    if (globalSlot) {
      teardownSlot(globalSlot, "auth_fatal");
      globalSlot = null;
    }
    for (const slot of perRunSlots.values()) {
      teardownSlot(slot, "auth_fatal");
    }
    perRunSlots.clear();
  };

  const probeAuthFatalOnHandshakeError = (): void => {
    if (authProbeInFlight || fatalAuthStopped || stopped) return;
    authProbeInFlight = true;
    void deps.hubClient
      .getAuthMe()
      .catch((err: unknown) => {
        if (err instanceof HubAuthFatalError) {
          stopAllOnFatalAuth(err.code ?? `http_${err.status ?? "auth"}`, err.message);
        }
      })
      .finally(() => {
        authProbeInFlight = false;
      });
  };

  const deliverWatchSignal = async (
    watch: RunWatchRow,
    status: SettledRunStatus,
    source: "ws" | "reconcile"
  ): Promise<void> => {
    const dedupKey = `${watch.ahub_run_id}:${watch.signal_key}`;
    if (pendingSignalKeys.has(dedupKey)) return;
    pendingSignalKeys.add(dedupKey);
    try {
      const result = await deps.signalRunSettled(watch.pi_task_id, watch.signal_key, {
        runId: watch.ahub_run_id,
        status,
        source
      });
      deps.logger.info("hub_stream_run_signalled", {
        runId: watch.ahub_run_id,
        taskId: watch.pi_task_id,
        signalKey: watch.signal_key,
        status,
        source,
        result
      });
      if (mode === "per_run") {
        const slot = perRunSlots.get(watch.ahub_run_id);
        if (slot) {
          perRunSlots.delete(watch.ahub_run_id);
          teardownSlot(slot, "run_settled");
        }
      }
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      deps.logger.warn("hub_stream_signal_failed", {
        runId: watch.ahub_run_id,
        taskId: watch.pi_task_id,
        signalKey: watch.signal_key,
        error: msg
      });
    } finally {
      pendingSignalKeys.delete(dedupKey);
    }
  };

  const handleRunUpdate = async (run: RunRecord): Promise<void> => {
    const watch = deps.repo.getRunWatch(run.id);
    if (!watch || watch.status !== "watching") {
      return;
    }
    if (isSettledRunStatus(run.status)) {
      await deliverWatchSignal(watch, run.status, "ws");
    } else {
      deps.repo.updateRunWatchHubStatus(run.id, run.status);
    }
  };

  const handleSnapshot = async (
    runs: readonly RunRecord[] | undefined,
    scopeRunId?: string
  ): Promise<void> => {
    const allActive = deps.repo.listActiveRunWatches();
    const watches =
      scopeRunId !== undefined
        ? allActive.filter((w) => w.ahub_run_id === scopeRunId)
        : allActive;

    if (watches.length === 0) return;

    const byId = new Map<string, RunRecord>();
    if (Array.isArray(runs)) {
      for (const r of runs) {
        if (r && typeof r.id === "string") {
          byId.set(r.id, r);
        }
      }
    }

    for (const watch of watches) {
      const snapRun = byId.get(watch.ahub_run_id);
      if (snapRun) {
        if (isSettledRunStatus(snapRun.status)) {
          await deliverWatchSignal(watch, snapRun.status, "reconcile");
        } else {
          deps.repo.updateRunWatchHubStatus(watch.ahub_run_id, snapRun.status);
        }
        continue;
      }

      // Missing from snapshot (e.g., dropped out of the recent 100-run window): single REST reconcile
      try {
        const fetched = await deps.hubClient.getRun(watch.ahub_run_id, { view: "summary" });
        if (isSettledRunStatus(fetched.status)) {
          await deliverWatchSignal(watch, fetched.status, "reconcile");
        } else {
          deps.repo.updateRunWatchHubStatus(watch.ahub_run_id, fetched.status);
        }
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        deps.logger.warn("hub_stream_reconcile_get_run_failed", {
          runId: watch.ahub_run_id,
          error: msg
        });
      }
    }
  };

  const scheduleReconnect = (slot: ConnectionSlot): void => {
    if (stopped || fatalAuthStopped || slot.closedByCaller) return;
    if (slot.reconnectTimer !== null) return;

    const delayMs = computeReconnectDelayMs(slot.reconnectAttempt, {
      minDelayMs,
      maxDelayMs,
      random
    });
    slot.reconnectAttempt += 1;
    reconnectCount += 1;

    deps.logger.warn("hub_stream_reconnect_scheduled", {
      mode,
      ...(slot.runId ? { runId: slot.runId } : {}),
      attempt: slot.reconnectAttempt,
      delayMs
    });

    slot.reconnectTimer = setTimeout(() => {
      slot.reconnectTimer = null;
      connectSlot(slot);
    }, delayMs);
    slot.reconnectTimer.unref?.();
  };

  const connectSlot = (slot: ConnectionSlot): void => {
    if (stopped || fatalAuthStopped || slot.closedByCaller) return;
    clearSlotTimer(slot);

    const url = buildHubStreamUrl(deps.config.ahubUrl, slot.runId);
    let ws: HubWebSocketLike;
    try {
      ws = createWs(url, ["bearer", deps.config.ahubToken]);
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      lastError = msg;
      deps.logger.warn("hub_stream_connect_threw", {
        mode,
        ...(slot.runId ? { runId: slot.runId } : {}),
        error: msg
      });
      scheduleReconnect(slot);
      return;
    }

    slot.ws = ws;
    slot.opened = false;

    ws.addEventListener("open", () => {
      if (slot.ws !== ws || stopped || fatalAuthStopped || slot.closedByCaller) {
        try {
          ws.close(1000, "stale");
        } catch {
          // ignore
        }
        return;
      }
      slot.opened = true;
      slot.reconnectAttempt = 0;
      lastConnectedAt = new Date().toISOString();
      lastError = null;
      deps.logger.info("hub_stream_connected", {
        mode,
        ...(slot.runId ? { runId: slot.runId } : {})
      });
    });

    ws.addEventListener("message", (event) => {
      if (slot.ws !== ws || stopped || slot.closedByCaller) return;
      const frame = decodeWsMessageData(event.data);
      if (!frame) return;

      if (frame.type === "run.updated" && frame.run) {
        void handleRunUpdate(frame.run);
      } else if (frame.type === "snapshot") {
        void handleSnapshot(frame.runs, slot.runId);
      }

      if (deps.onStreamFrame) {
        Promise.resolve(deps.onStreamFrame(frame)).catch((err: unknown) => {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err));
          deps.logger.warn("hub_stream_frame_callback_failed", {
            frameType: frame.type,
            error: msg
          });
        });
      }
    });

    ws.addEventListener("error", (event) => {
      if (slot.ws !== ws || stopped || slot.closedByCaller) return;
      const { message, httpStatus } = extractErrorInfo(event);
      lastError = message;

      if (httpStatus === 401 || httpStatus === 403) {
        stopAllOnFatalAuth(`http_${httpStatus}`, message);
        return;
      }

      if (!slot.opened && /non-101|handshake|unexpected server response/i.test(message)) {
        probeAuthFatalOnHandshakeError();
      }
    });

    ws.addEventListener("close", (event) => {
      if (slot.ws !== ws) return;
      slot.ws = null;
      const wasOpened = slot.opened;
      slot.opened = false;

      if (stopped || fatalAuthStopped || slot.closedByCaller) return;

      if (event.code === 4001) {
        stopAllOnFatalAuth("ws_close_4001", event.reason || "WebSocket closed with 4001");
        return;
      }

      const reasonText = event.reason ? redactSecrets(event.reason) : "";
      if (!wasOpened && /\b(401|403)\b/.test(reasonText)) {
        stopAllOnFatalAuth("http_auth_error", reasonText);
        return;
      }

      if (reasonText) {
        lastError = reasonText;
      }
      scheduleReconnect(slot);
    });
  };

  return {
    async start(): Promise<void> {
      if (started || stopped) return;
      started = true;

      if (mode === "global") {
        globalSlot = {
          key: "__global__",
          ws: null,
          opened: false,
          reconnectAttempt: 0,
          reconnectTimer: null,
          closedByCaller: false
        };
        connectSlot(globalSlot);
        return;
      }

      // client mode: never open global /ws/stream; only open per-run sockets for active watches
      for (const watch of deps.repo.listActiveRunWatches()) {
        this.watchRun(watch.ahub_run_id);
      }
    },

    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      if (globalSlot) {
        teardownSlot(globalSlot, "shutdown");
        globalSlot = null;
      }
      for (const slot of perRunSlots.values()) {
        teardownSlot(slot, "shutdown");
      }
      perRunSlots.clear();
    },

    watchRun(runId: string): void {
      if (stopped || fatalAuthStopped || mode === "global") return;
      if (!started) return;
      if (perRunSlots.has(runId)) return;

      const slot: ConnectionSlot = {
        key: runId,
        runId,
        ws: null,
        opened: false,
        reconnectAttempt: 0,
        reconnectTimer: null,
        closedByCaller: false
      };
      perRunSlots.set(runId, slot);
      connectSlot(slot);
    },

    unwatchRun(runId: string): void {
      if (mode === "global") return;
      const slot = perRunSlots.get(runId);
      if (!slot) return;
      perRunSlots.delete(runId);
      teardownSlot(slot, "unwatch");
    },

    status(): HubStreamStatus {
      const connected =
        mode === "global"
          ? globalSlot?.opened === true
          : Array.from(perRunSlots.values()).some((s) => s.opened);

      return {
        mode,
        connected,
        watchedRuns: deps.repo.listActiveRunWatches().length,
        reconnectCount,
        lastConnectedAt,
        lastError
      };
    }
  };
}
