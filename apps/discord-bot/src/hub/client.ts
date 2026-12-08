import {
  CONTROL_CHARS_RE,
  MAX_RUN_LABEL_VALUE_CHARS,
  MAX_RUN_LABELS,
  RUN_LABEL_KEY_RE,
  RUN_LABEL_VALUE_RE,
  type AuthPrincipalView,
  type ErrorCode,
  type NativeEventRecord,
  type NodeRecord,
  type RunEventItem,
  type RunRecord,
  type ThreadRecord
} from "@ahub/contracts";
import { redactJsonValue, redactSecrets } from "../redact";
import type {
  BotConfig,
  DispatchRunRequest,
  ForkThreadInput,
  HubAuthMode,
  HubClientPort,
  ListNativeEventsQuery,
  ListRunsQuery,
  ListThreadsQuery,
  LoggerPort
} from "../types";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

const FROZEN_CREATE_RUN_FIELDS = new Set<string>([
  "depends_on",
  "scheduled_at",
  "board_topic_id",
  "result_schema"
]);

const ALLOWED_CREATE_RUN_FIELDS = new Set<string>([
  "thread_id",
  "node_id",
  "workdir",
  "agent",
  "model",
  "effort",
  "sandbox",
  "timeout_sec",
  "prompt",
  "title",
  "idempotency_key",
  "actor_profile",
  "labels",
  "notify"
]);

export interface HubApiErrorInit {
  readonly status: number;
  readonly code: ErrorCode | string;
  readonly message: string;
  readonly details?: Record<string, unknown>;
  readonly next?: readonly string[];
}

export class HubApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode | string;
  readonly details: Record<string, unknown> | undefined;
  readonly next: readonly string[] | undefined;

  constructor(init: HubApiErrorInit) {
    super(redactSecrets(init.message));
    this.name = "HubApiError";
    this.status = init.status;
    this.code = init.code;
    this.details = init.details;
    this.next = init.next;
  }
}

export class HubAuthFatalError extends Error {
  readonly exitCode = 1;
  readonly status: number | undefined;
  readonly code: string | undefined;

  constructor(
    message: string,
    opts?: { readonly status?: number; readonly code?: string }
  ) {
    super(redactSecrets(message));
    this.name = "HubAuthFatalError";
    this.status = opts?.status;
    this.code = opts?.code;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function defaultErrorCode(status: number): ErrorCode | string {
  if (status === 401) return "UNAUTHORIZED";
  if (status === 403) return "FORBIDDEN_SCOPE";
  if (status === 404) return "NOT_FOUND";
  if (status >= 400 && status < 500) return "BAD_REQUEST";
  return "INTERNAL_ERROR";
}

function encodeSafeSegment(name: string, value: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    CONTROL_CHARS_RE.test(value) ||
    value.includes("/") ||
    value.includes("\\") ||
    value === "." ||
    value === ".."
  ) {
    throw new HubApiError({
      status: 400,
      code: "BAD_REQUEST",
      message: `Invalid ${name} parameter.`
    });
  }
  return encodeURIComponent(value);
}

function validateAndSanitizeCreateRunPayload(payload: DispatchRunRequest): Record<string, unknown> {
  if (!isPlainRecord(payload)) {
    throw new HubApiError({
      status: 400,
      code: "BAD_REQUEST",
      message: "createRun payload must be a plain object."
    });
  }

  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined) continue;
    if (FROZEN_CREATE_RUN_FIELDS.has(key)) {
      throw new HubApiError({
        status: 400,
        code: "BAD_REQUEST",
        message: `Field '${key}' is frozen by Gate B1 and forbidden.`
      });
    }
    if (!ALLOWED_CREATE_RUN_FIELDS.has(key)) {
      throw new HubApiError({
        status: 400,
        code: "BAD_REQUEST",
        message: `Field '${key}' is not allowed in K0 createRun payload.`
      });
    }
  }

  if (typeof payload.prompt !== "string" || payload.prompt.length === 0) {
    throw new HubApiError({
      status: 400,
      code: "BAD_REQUEST",
      message: "createRun requires a non-empty prompt."
    });
  }

  let sanitizedLabels: Record<string, string> | undefined;
  if (payload.labels !== undefined) {
    if (!isPlainRecord(payload.labels)) {
      throw new HubApiError({
        status: 400,
        code: "BAD_REQUEST",
        message: "Field 'labels' must be a plain object."
      });
    }
    const entries = Object.entries(payload.labels);
    if (entries.length > MAX_RUN_LABELS) {
      throw new HubApiError({
        status: 400,
        code: "BAD_REQUEST",
        message: `Field 'labels' exceeds maximum of ${MAX_RUN_LABELS} entries.`
      });
    }
    sanitizedLabels = {};
    for (const [k, v] of entries) {
      if (k.startsWith("ahub.")) {
        throw new HubApiError({
          status: 400,
          code: "BAD_REQUEST",
          message: `Label key '${k}' uses reserved 'ahub.' prefix.`
        });
      }
      if (!RUN_LABEL_KEY_RE.test(k)) {
        throw new HubApiError({
          status: 400,
          code: "BAD_REQUEST",
          message: `Invalid label key '${k}'.`
        });
      }
      if (typeof v !== "string" || !RUN_LABEL_VALUE_RE.test(v)) {
        throw new HubApiError({
          status: 400,
          code: "BAD_REQUEST",
          message: `Label '${k}' value must be a valid string without control characters.`
        });
      }
      if (v.length > MAX_RUN_LABEL_VALUE_CHARS) {
        throw new HubApiError({
          status: 400,
          code: "BAD_REQUEST",
          message: `Label '${k}' value exceeds ${MAX_RUN_LABEL_VALUE_CHARS} chars.`
        });
      }
      Object.defineProperty(sanitizedLabels, k, {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
  }

  let sanitizedNotify: Record<string, unknown> | undefined;
  if (payload.notify !== undefined) {
    if (!isPlainRecord(payload.notify) || typeof payload.notify.target !== "string") {
      throw new HubApiError({
        status: 400,
        code: "BAD_REQUEST",
        message: "Field 'notify' must be a valid notify policy object."
      });
    }
    sanitizedNotify = { target: payload.notify.target };
    if (payload.notify.channel_id !== undefined) {
      sanitizedNotify.channel_id = payload.notify.channel_id;
    }
    if (payload.notify.events !== undefined) {
      sanitizedNotify.events = payload.notify.events;
    }
  }

  const wireBody: Record<string, unknown> = {
    prompt: payload.prompt
  };
  if (payload.thread_id !== undefined) wireBody.thread_id = payload.thread_id;
  if (payload.node_id !== undefined) wireBody.node_id = payload.node_id;
  if (payload.workdir !== undefined) wireBody.workdir = payload.workdir;
  if (payload.agent !== undefined) wireBody.agent = payload.agent;
  if (payload.model !== undefined) wireBody.model = payload.model;
  if (payload.effort !== undefined) wireBody.effort = payload.effort;
  if (payload.sandbox !== undefined) wireBody.sandbox = payload.sandbox;
  if (payload.timeout_sec !== undefined) wireBody.timeout_sec = payload.timeout_sec;
  if (payload.title !== undefined) wireBody.title = payload.title;
  if (payload.idempotency_key !== undefined) wireBody.idempotency_key = payload.idempotency_key;
  if (payload.actor_profile !== undefined) wireBody.actor_profile = payload.actor_profile;
  if (sanitizedLabels !== undefined) wireBody.labels = sanitizedLabels;
  if (sanitizedNotify !== undefined) wireBody.notify = sanitizedNotify;

  return wireBody;
}

function parseAuthPrincipal(raw: unknown, status: number): HubAuthMode {
  if (!isPlainRecord(raw)) {
    throw new HubAuthFatalError("Invalid /api/v1/auth/me payload: missing principal object.", {
      status
    });
  }
  const principal = raw as unknown as AuthPrincipalView;
  if (typeof principal.kind !== "string" || principal.kind.trim() === "") {
    throw new HubAuthFatalError("Invalid /api/v1/auth/me payload: invalid principal.kind.", {
      status
    });
  }
  if (principal.scope === "node") {
    throw new HubAuthFatalError(
      'AHUB_TOKEN has scope "node", which is forbidden for @ahub/discord-bot (requires "admin" or "client").',
      { status, code: "FORBIDDEN_SCOPE" }
    );
  }
  if (principal.scope !== "admin" && principal.scope !== "client") {
    throw new HubAuthFatalError(
      `Invalid /api/v1/auth/me payload: unsupported scope '${String(principal.scope)}'.`,
      { status }
    );
  }

  if (
    principal.allow_unsandboxed !== undefined &&
    typeof principal.allow_unsandboxed !== "boolean"
  ) {
    throw new HubAuthFatalError(
      "Invalid /api/v1/auth/me payload: allow_unsandboxed must be boolean.",
      { status }
    );
  }
  const allowUnsandboxed = principal.allow_unsandboxed ?? false;

  if (
    principal.max_depth_limit !== undefined &&
    (!Number.isSafeInteger(principal.max_depth_limit) || principal.max_depth_limit < 0)
  ) {
    throw new HubAuthFatalError(
      "Invalid /api/v1/auth/me payload: max_depth_limit must be a non-negative integer.",
      { status }
    );
  }
  const maxDepthLimit = principal.max_depth_limit ?? 1;

  if (principal.scope === "admin") {
    return {
      scope: "admin",
      principalKind: principal.kind,
      allowUnsandboxed,
      maxDepthLimit
    };
  }

  let boundNodeId: string | null = null;
  if (principal.bound_node_id !== undefined && principal.bound_node_id !== null) {
    if (typeof principal.bound_node_id !== "string" || principal.bound_node_id.trim() === "") {
      throw new HubAuthFatalError(
        "Invalid /api/v1/auth/me payload: bound_node_id must be string or null.",
        { status }
      );
    }
    boundNodeId = principal.bound_node_id;
  }

  let allowedNodes: readonly string[] = [];
  if (principal.allowed_nodes !== undefined) {
    if (
      !Array.isArray(principal.allowed_nodes) ||
      !principal.allowed_nodes.every((n) => typeof n === "string")
    ) {
      throw new HubAuthFatalError(
        "Invalid /api/v1/auth/me payload: allowed_nodes must be a string array.",
        { status }
      );
    }
    allowedNodes = principal.allowed_nodes;
  }

  return {
    scope: "client",
    principalKind: principal.kind,
    boundNodeId,
    allowedNodes,
    allowUnsandboxed,
    maxDepthLimit
  };
}

export function createHubClient(config: BotConfig, logger: LoggerPort): HubClientPort {
  const baseUrl = config.ahubUrl.replace(/\/+$/, "");
  const token = config.ahubToken;

  async function requestJson(
    method: "GET" | "POST",
    path: string,
    opts?: {
      readonly query?: URLSearchParams;
      readonly body?: unknown;
      readonly headers?: Record<string, string>;
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    }
  ): Promise<{ readonly status: number; readonly data: Record<string, unknown> }> {
    const url = new URL(`${baseUrl}${path}`);
    if (opts?.query) {
      const qs = opts.query.toString();
      if (qs) {
        url.search = qs;
      }
    }

    const timeoutSignal = AbortSignal.timeout(opts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    const signal = opts?.signal
      ? AbortSignal.any([opts.signal, timeoutSignal])
      : timeoutSignal;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...opts?.headers
    };
    let serializedBody: string | undefined;
    if (opts?.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(opts.body);
    }

    const res = await fetch(url, {
      method,
      headers,
      body: serializedBody,
      signal
    });

    const rawText = await res.text();
    let parsed: unknown;
    try {
      parsed = rawText ? JSON.parse(rawText) : undefined;
    } catch {
      parsed = undefined;
    }

    if (!res.ok) {
      if (isPlainRecord(parsed) && parsed.ok === false && isPlainRecord(parsed.error)) {
        const errObj = parsed.error;
        const code =
          typeof errObj.code === "string" && errObj.code.length > 0
            ? errObj.code
            : defaultErrorCode(res.status);
        const message =
          typeof errObj.message === "string" && errObj.message.length > 0
            ? redactSecrets(errObj.message)
            : `HTTP ${res.status} ${res.statusText}`;
        const details = isPlainRecord(errObj.details)
          ? (redactJsonValue(errObj.details) as Record<string, unknown>)
          : undefined;
        const next = Array.isArray(errObj.next)
          ? errObj.next
              .filter((entry): entry is string => typeof entry === "string")
              .map(redactSecrets)
          : undefined;

        throw new HubApiError({
          status: res.status,
          code,
          message,
          details,
          next
        });
      }

      throw new HubApiError({
        status: res.status,
        code: defaultErrorCode(res.status),
        message:
          redactSecrets(rawText.slice(0, 500)) ||
          `HTTP ${res.status} ${res.statusText || "Request failed"}`
      });
    }

    if (!isPlainRecord(parsed) || parsed.ok !== true) {
      throw new HubApiError({
        status: res.status,
        code: "INTERNAL_ERROR",
        message: "Invalid JSON response envelope from agent-hub."
      });
    }

    return { status: res.status, data: parsed };
  }

  return {
    async getAuthMe(signal?: AbortSignal): Promise<HubAuthMode> {
      let resp: { readonly status: number; readonly data: Record<string, unknown> };
      try {
        resp = await requestJson("GET", "/api/v1/auth/me", { signal });
      } catch (err) {
        if (err instanceof HubApiError) {
          if (err.status === 401 || err.status === 403 || (err.status >= 200 && err.status < 300)) {
            logger.error("hub_auth_fatal", { status: err.status, code: err.code });
            throw new HubAuthFatalError(
              `agent-hub auth check failed (${err.status} ${err.code}): ${err.message}`,
              { status: err.status, code: err.code }
            );
          }
        }
        throw err;
      }

      const mode = parseAuthPrincipal(resp.data.principal, resp.status);
      logger.info("hub_auth_verified", {
        scope: mode.scope,
        principalKind: mode.principalKind,
        allowUnsandboxed: mode.allowUnsandboxed,
        maxDepthLimit: mode.maxDepthLimit
      });
      return mode;
    },

    async listNodes(signal?: AbortSignal): Promise<readonly NodeRecord[]> {
      const { data, status } = await requestJson("GET", "/api/v1/nodes", { signal });
      if (!Array.isArray(data.nodes)) {
        throw new HubApiError({
          status,
          code: "INTERNAL_ERROR",
          message: "Invalid /api/v1/nodes response: missing nodes array."
        });
      }
      return data.nodes as readonly NodeRecord[];
    },

    async listRuns(query?: ListRunsQuery, signal?: AbortSignal): Promise<readonly RunRecord[]> {
      const params = new URLSearchParams();
      if (query?.nodeId) params.set("node_id", query.nodeId);
      if (query?.threadId) params.set("thread_id", query.threadId);
      if (query?.status) params.set("status", query.status);
      if (query?.label) params.append("label", query.label);
      if (query?.limit !== undefined) params.set("limit", String(query.limit));

      const { data, status } = await requestJson("GET", "/api/v1/runs", {
        query: params,
        signal
      });
      if (!Array.isArray(data.runs)) {
        throw new HubApiError({
          status,
          code: "INTERNAL_ERROR",
          message: "Invalid /api/v1/runs response: missing runs array."
        });
      }
      return data.runs as readonly RunRecord[];
    },

    async getRun(
      runId: string,
      opts?: { readonly view?: "summary" | "full"; readonly tailBytes?: number },
      signal?: AbortSignal
    ): Promise<RunRecord> {
      const encodedId = encodeSafeSegment("runId", runId);
      const params = new URLSearchParams();
      params.set("view", opts?.view ?? "summary");
      if (opts?.tailBytes !== undefined) {
        params.set("tail_bytes", String(opts.tailBytes));
      }

      const { data, status } = await requestJson("GET", `/api/v1/runs/${encodedId}`, {
        query: params,
        signal
      });
      if (!isPlainRecord(data.run)) {
        throw new HubApiError({
          status,
          code: "INTERNAL_ERROR",
          message: "Invalid /api/v1/runs/:id response: missing run object."
        });
      }
      return data.run as unknown as RunRecord;
    },

    async getRunEvents(
      runId: string,
      opts?: { readonly afterSeq?: number; readonly limit?: number },
      signal?: AbortSignal
    ): Promise<{ readonly events: readonly RunEventItem[]; readonly next_seq: number }> {
      const encodedId = encodeSafeSegment("runId", runId);
      const params = new URLSearchParams();
      if (opts?.afterSeq !== undefined) {
        params.set("after_seq", String(opts.afterSeq));
      }
      if (opts?.limit !== undefined) {
        params.set("limit", String(opts.limit));
      }

      const { data, status } = await requestJson("GET", `/api/v1/runs/${encodedId}/events`, {
        query: params,
        signal
      });
      if (!Array.isArray(data.events) || typeof data.next_seq !== "number") {
        throw new HubApiError({
          status,
          code: "INTERNAL_ERROR",
          message: "Invalid /api/v1/runs/:id/events response."
        });
      }
      return {
        events: data.events as readonly RunEventItem[],
        next_seq: data.next_seq
      };
    },

    async createRun(payload: DispatchRunRequest, signal?: AbortSignal): Promise<RunRecord> {
      const wireBody = validateAndSanitizeCreateRunPayload(payload);
      const headers: Record<string, string> = {};
      if (typeof payload.idempotency_key === "string" && payload.idempotency_key.length > 0) {
        headers["Idempotency-Key"] = payload.idempotency_key;
      }

      const { data, status } = await requestJson("POST", "/api/v1/runs", {
        body: wireBody,
        headers,
        signal
      });
      if (!isPlainRecord(data.run)) {
        throw new HubApiError({
          status,
          code: "INTERNAL_ERROR",
          message: "Invalid POST /api/v1/runs response: missing run object."
        });
      }
      return data.run as unknown as RunRecord;
    },

    async cancelRun(
      runId: string,
      payload?: { readonly cascade?: boolean; readonly reason?: string },
      signal?: AbortSignal
    ): Promise<{ readonly cancelled_runs: readonly RunRecord[] }> {
      const encodedId = encodeSafeSegment("runId", runId);
      const wireBody: Record<string, unknown> = {};
      if (payload?.cascade !== undefined) wireBody.cascade = payload.cascade;
      if (payload?.reason !== undefined) wireBody.reason = payload.reason;

      const { data, status } = await requestJson("POST", `/api/v1/runs/${encodedId}/cancel`, {
        body: wireBody,
        signal
      });
      if (!Array.isArray(data.cancelled_runs)) {
        throw new HubApiError({
          status,
          code: "INTERNAL_ERROR",
          message: "Invalid POST /api/v1/runs/:id/cancel response: missing cancelled_runs."
        });
      }
      return {
        cancelled_runs: data.cancelled_runs as readonly RunRecord[]
      };
    },

    async listThreads(
      query?: ListThreadsQuery,
      signal?: AbortSignal
    ): Promise<readonly ThreadRecord[]> {
      const params = new URLSearchParams();
      if (query?.nodeId) params.set("node_id", query.nodeId);
      if (query?.status) params.set("status", query.status);
      if (query?.q) params.set("q", query.q);
      if (query?.limit !== undefined) params.set("limit", String(query.limit));

      const { data, status } = await requestJson("GET", "/api/v1/threads", {
        query: params,
        signal
      });
      if (!Array.isArray(data.threads)) {
        throw new HubApiError({
          status,
          code: "INTERNAL_ERROR",
          message: "Invalid /api/v1/threads response: missing threads array."
        });
      }
      return data.threads as readonly ThreadRecord[];
    },

    async forkThread(
      threadId: string,
      payload: ForkThreadInput,
      signal?: AbortSignal
    ): Promise<{ readonly thread: ThreadRecord; readonly run: RunRecord }> {
      const encodedId = encodeSafeSegment("threadId", threadId);
      const wireBody: Record<string, unknown> = {
        node_id: payload.node_id,
        workdir: payload.workdir
      };
      if (payload.agent !== undefined) wireBody.agent = payload.agent;
      if (payload.title !== undefined) wireBody.title = payload.title;

      const { data, status } = await requestJson("POST", `/api/v1/threads/${encodedId}/fork`, {
        body: wireBody,
        signal
      });
      if (!isPlainRecord(data.thread) || !isPlainRecord(data.run)) {
        throw new HubApiError({
          status,
          code: "INTERNAL_ERROR",
          message: "Invalid POST /api/v1/threads/:id/fork response."
        });
      }
      return {
        thread: data.thread as unknown as ThreadRecord,
        run: data.run as unknown as RunRecord
      };
    },

    async listNativeEvents(
      query?: ListNativeEventsQuery,
      signal?: AbortSignal
    ): Promise<{
      readonly events: readonly NativeEventRecord[];
      readonly open_interaction_count: number;
    }> {
      const params = new URLSearchParams();
      if (query?.nodeId) params.set("node_id", query.nodeId);
      if (query?.agent) params.set("agent", query.agent);
      if (query?.eventKind) params.set("event_kind", query.eventKind);
      if (query?.unackedOnly !== undefined) {
        params.set("unacked_only", query.unackedOnly ? "true" : "false");
      }
      if (query?.q) params.set("q", query.q);
      if (query?.limit !== undefined) params.set("limit", String(query.limit));

      const { data, status } = await requestJson("GET", "/api/v1/native-events", {
        query: params,
        signal
      });
      if (!Array.isArray(data.events) || typeof data.open_interaction_count !== "number") {
        throw new HubApiError({
          status,
          code: "INTERNAL_ERROR",
          message: "Invalid /api/v1/native-events response."
        });
      }
      return {
        events: data.events as readonly NativeEventRecord[],
        open_interaction_count: data.open_interaction_count
      };
    },

    async ackNativeEvent(
      eventId: string,
      payload?: { readonly scope?: "single" | "session" },
      signal?: AbortSignal
    ): Promise<{
      readonly event: NativeEventRecord;
      readonly acked_count: number;
      readonly open_interaction_count: number;
    }> {
      const encodedId = encodeSafeSegment("eventId", eventId);
      const wireBody: Record<string, unknown> = {};
      if (payload?.scope !== undefined) {
        wireBody.scope = payload.scope;
      }

      const { data, status } = await requestJson(
        "POST",
        `/api/v1/native-events/${encodedId}/ack`,
        {
          body: wireBody,
          signal
        }
      );
      if (
        !isPlainRecord(data.event) ||
        typeof data.acked_count !== "number" ||
        typeof data.open_interaction_count !== "number"
      ) {
        throw new HubApiError({
          status,
          code: "INTERNAL_ERROR",
          message: "Invalid POST /api/v1/native-events/:id/ack response."
        });
      }
      return {
        event: data.event as unknown as NativeEventRecord,
        acked_count: data.acked_count,
        open_interaction_count: data.open_interaction_count
      };
    }
  };
}
