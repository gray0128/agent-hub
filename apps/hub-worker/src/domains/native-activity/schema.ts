import {
  AGENT_NAME_RE,
  NATIVE_EVENT_ID_RE,
  NATIVE_EVENT_KINDS as NATIVE_EVENT_KIND_LIST,
  NATIVE_EVENT_NOTIFY_STATUSES,
  NATIVE_EVENT_ROW_ID_RE,
  NODE_ID_RE
} from "@ahub/contracts";
import {
  asOptionalString,
  asRecord,
  asRequiredString,
  rejectUnknownKeys
} from "../../shared/json";
import {
  HubError,
  type NativeEventAgentName,
  type NativeEventKind,
  type NativeEventNotifyStatus
} from "../../types";

const NATIVE_EVENT_KINDS = new Set<NativeEventKind>(NATIVE_EVENT_KIND_LIST);
const NATIVE_NOTIFY_STATUSES = new Set<NativeEventNotifyStatus>(NATIVE_EVENT_NOTIFY_STATUSES);

export interface ParsedNativeEventCreate {
  eventId: string;
  agent: NativeEventAgentName;
  eventKind: NativeEventKind;
  nativeSessionId: string;
  workdir: string;
  title: string;
  summary: string;
  source: string;
}

export function parseNativeEventCreateRequest(raw: unknown): ParsedNativeEventCreate {
  const obj = asRecord(raw, "NativeEventCreateRequest");
  rejectUnknownKeys(
    obj,
    ["event_id", "agent", "event_kind", "native_session_id", "workdir", "title", "summary", "source"],
    "NativeEventCreateRequest"
  );
  const eventId = asRequiredString(obj, "event_id", 8, 128).trim();
  if (!NATIVE_EVENT_ID_RE.test(eventId)) {
    throw new HubError(400, "BAD_REQUEST", "Invalid event_id format.");
  }
  const agentRaw = asRequiredString(obj, "agent");
  if (!AGENT_NAME_RE.test(agentRaw)) {
    throw new HubError(
      400,
      "BAD_REQUEST",
      `Invalid agent '${agentRaw}': must match ${AGENT_NAME_RE.source}.`
    );
  }
  const kindRaw = asRequiredString(obj, "event_kind");
  if (!NATIVE_EVENT_KINDS.has(kindRaw as NativeEventKind)) {
    throw new HubError(400, "BAD_REQUEST", `Invalid event_kind '${kindRaw}'.`);
  }
  const nativeSessionId = asOptionalString(obj, "native_session_id", 256) ?? "";
  const workdir = asOptionalString(obj, "workdir", 1024) ?? "";
  const title = asOptionalString(obj, "title", 200) ?? "";
  const summary = asRequiredString(obj, "summary", 1, 4000);
  const source = asOptionalString(obj, "source", 64) ?? "cli";
  return {
    eventId,
    agent: agentRaw as NativeEventAgentName,
    eventKind: kindRaw as NativeEventKind,
    nativeSessionId,
    workdir,
    title,
    summary,
    source
  };
}

export interface ParsedListNativeEventsQuery {
  nodeId?: string;
  agent?: NativeEventAgentName;
  eventKind?: NativeEventKind;
  notifyStatus?: NativeEventNotifyStatus;
  unackedOnly: boolean;
  q?: string;
  limit: number;
  beforeTs?: string;
  beforeId?: string;
}

export function parseListNativeEventsQuery(searchParams: URLSearchParams): ParsedListNativeEventsQuery {
  const nodeId = searchParams.get("node_id")?.trim() || undefined;
  if (nodeId !== undefined && !NODE_ID_RE.test(nodeId)) {
    throw new HubError(400, "BAD_REQUEST", "Invalid node_id format.");
  }

  const agentRaw = searchParams.get("agent")?.trim() || undefined;
  let agent: NativeEventAgentName | undefined;
  if (agentRaw !== undefined) {
    if (!AGENT_NAME_RE.test(agentRaw)) {
      throw new HubError(
        400,
        "BAD_REQUEST",
        `Invalid agent '${agentRaw}': must match ${AGENT_NAME_RE.source}.`
      );
    }
    agent = agentRaw;
  }

  const kindRaw = searchParams.get("event_kind")?.trim() || undefined;
  let eventKind: NativeEventKind | undefined;
  if (kindRaw !== undefined) {
    if (!NATIVE_EVENT_KINDS.has(kindRaw as NativeEventKind)) {
      throw new HubError(400, "BAD_REQUEST", `Invalid event_kind '${kindRaw}'.`);
    }
    eventKind = kindRaw as NativeEventKind;
  }

  const statusRaw = searchParams.get("notify_status")?.trim() || undefined;
  let notifyStatus: NativeEventNotifyStatus | undefined;
  if (statusRaw !== undefined) {
    if (!NATIVE_NOTIFY_STATUSES.has(statusRaw as NativeEventNotifyStatus)) {
      throw new HubError(400, "BAD_REQUEST", `Invalid notify_status '${statusRaw}'.`);
    }
    notifyStatus = statusRaw as NativeEventNotifyStatus;
  }

  const unackedRaw = searchParams.get("unacked_only")?.trim();
  let unackedOnly = false;
  if (unackedRaw !== undefined && unackedRaw !== "") {
    if (unackedRaw === "true") {
      unackedOnly = true;
    } else if (unackedRaw === "false") {
      unackedOnly = false;
    } else {
      throw new HubError(400, "BAD_REQUEST", "Query 'unacked_only' must be 'true' or 'false'.");
    }
  }

  const qTrimmed = searchParams.get("q")?.trim();
  if (qTrimmed && qTrimmed.length > 256) {
    throw new HubError(400, "BAD_REQUEST", "Query 'q' exceeds max length 256.");
  }
  const q = qTrimmed || undefined;

  const limitRaw = searchParams.get("limit")?.trim();
  let limit = 50;
  if (limitRaw !== undefined && limitRaw !== "") {
    if (!/^-?\d+$/.test(limitRaw)) {
      throw new HubError(400, "BAD_REQUEST", "Query 'limit' must be an integer.");
    }
    const parsedLimit = Number.parseInt(limitRaw, 10);
    if (!Number.isSafeInteger(parsedLimit)) {
      throw new HubError(400, "BAD_REQUEST", "Query 'limit' must be a finite integer.");
    }
    limit = Math.min(Math.max(parsedLimit, 1), 100);
  }

  const beforeTs = searchParams.get("before_ts")?.trim() || undefined;
  if (beforeTs !== undefined) {
    if (beforeTs.length > 64 || Number.isNaN(Date.parse(beforeTs))) {
      throw new HubError(400, "BAD_REQUEST", "Query 'before_ts' must be a valid RFC 3339 timestamp.");
    }
  }

  const beforeId = searchParams.get("before_id")?.trim() || undefined;
  if (beforeId !== undefined) {
    if (!beforeTs) {
      throw new HubError(400, "BAD_REQUEST", "Query 'before_id' requires 'before_ts'.");
    }
    if (!NATIVE_EVENT_ROW_ID_RE.test(beforeId)) {
      throw new HubError(400, "BAD_REQUEST", "Invalid before_id format.");
    }
  }

  return {
    nodeId,
    agent,
    eventKind,
    notifyStatus,
    unackedOnly,
    q,
    limit,
    beforeTs,
    beforeId
  };
}

export function parseAckNativeEventRequest(raw: unknown): { scope: "single" | "session" } {
  if (raw === undefined || raw === null) {
    return { scope: "single" };
  }
  const obj = asRecord(raw, "AckNativeEventRequest");
  rejectUnknownKeys(obj, ["scope"], "AckNativeEventRequest");
  const scopeRaw = asOptionalString(obj, "scope");
  if (scopeRaw === undefined) {
    return { scope: "single" };
  }
  if (scopeRaw !== "single" && scopeRaw !== "session") {
    throw new HubError(400, "BAD_REQUEST", `Invalid ack scope '${scopeRaw}' (expected 'single' or 'session').`);
  }
  return { scope: scopeRaw };
}
