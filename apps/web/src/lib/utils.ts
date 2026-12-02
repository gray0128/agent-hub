import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";
import type {
  AgentName,
  AgentProtocol,
  NativeEventView,
  NodeRecord,
  RunBlockedReason,
  RunEventItem,
  RunRecord
} from "@/types";

export const AUTO_FULL_OUTPUT_MAX_BYTES = 128 * 1024;

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

export function formatDurationMs(ms?: number): string {
  if (!ms || ms <= 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m ${rem}s`;
}

export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatShortTime(iso?: string | null): string {
  if (!iso) return "--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--";
  return d.toLocaleTimeString("zh-CN", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
}

export function formatShortDateTime(iso?: string | null): string {
  if (!iso) return "--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function shellQuote(value: string): string {
  if (value === "") return "''";
  if (/^[a-zA-Z0-9._/:=@+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildNativeResumeCommand(
  ev: Pick<NativeEventView, "agent" | "native_session_id" | "workdir">
): { command: string; supportsSessionFlag: boolean } {
  const sid = ev.native_session_id.trim();
  const dir = ev.workdir.trim();
  const prefix = dir ? `cd -- ${shellQuote(dir)} && ` : "";
  const safeAgent = shellQuote(ev.agent);
  if (!sid) {
    return { command: `${prefix}${safeAgent}`, supportsSessionFlag: false };
  }
  switch (ev.agent) {
    case "claude":
      return { command: `${prefix}claude --resume ${shellQuote(sid)}`, supportsSessionFlag: true };
    case "agy":
      return {
        command: `${prefix}agy --conversation ${shellQuote(sid)}`,
        supportsSessionFlag: true
      };
    case "codex":
      return { command: `${prefix}codex resume ${shellQuote(sid)}`, supportsSessionFlag: true };
    case "pi":
      return { command: `${prefix}pi --session ${shellQuote(sid)}`, supportsSessionFlag: true };
    case "omp":
      return { command: `${prefix}omp --resume=${shellQuote(sid)}`, supportsSessionFlag: true };
    case "grok":
      return { command: `${prefix}grok`, supportsSessionFlag: false };
    default:
      return { command: `${prefix}${safeAgent}`, supportsSessionFlag: false };
  }
}

export interface RunExecutionMetadata {
  nodeId: string;
  agent: AgentName;
  protocol?: AgentProtocol;
  requestedModel: string;
  resolvedModel: string;
  requestedEffort: string;
  resolvedEffort: string;
  sandbox: boolean;
  timeoutSec: number;
  notifyStatus: RunRecord["notify_status"];
  workdir: string;
  nativeSessionId: string;
}

export function buildRunExecutionMetadata(
  run: RunRecord,
  fallbackSessionId?: string | null,
  node?: NodeRecord | null
): RunExecutionMetadata {
  const capProto = node?.capabilities?.agents?.[run.agent]?.protocol;
  const protocol: AgentProtocol | undefined =
    capProto === "acp" || capProto === "cli" ? capProto : undefined;
  return {
    nodeId: run.node_id,
    agent: run.agent,
    ...(protocol ? { protocol } : {}),
    requestedModel: (run.model || "").trim(),
    resolvedModel: (run.resolved_model || "").trim(),
    requestedEffort: (run.effort || "").trim(),
    resolvedEffort: (run.resolved_effort || "").trim(),
    sandbox: run.sandbox,
    timeoutSec: run.timeout_sec,
    notifyStatus: run.notify_status,
    workdir: (run.workdir || "").trim(),
    nativeSessionId: (run.native_session_id || fallbackSessionId || "").trim()
  };
}

export type EventTone = "neutral" | "running" | "warn" | "approval" | "done";

function asNonEmptyStr(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed ? trimmed : null;
}

export function summarizeRunEvent(ev: RunEventItem): {
  badge: string;
  tone: EventTone;
  summary: string;
} {
  const p = ev.payload ?? {};
  switch (ev.kind) {
    case "tool_use": {
      const toolName =
        asNonEmptyStr(p.tool) ??
        asNonEmptyStr(p.name) ??
        asNonEmptyStr(p.tool_name) ??
        asNonEmptyStr(p.kind) ??
        "tool";
      const detail =
        asNonEmptyStr(p.command) ??
        asNonEmptyStr(p.path) ??
        asNonEmptyStr(p.file) ??
        asNonEmptyStr(p.summary) ??
        asNonEmptyStr(p.message) ??
        asNonEmptyStr(p.stage) ??
        (typeof p.seq === "number" ? `seq=${p.seq}` : null);
      return {
        badge: toolName,
        tone: "running",
        summary: detail ?? compactObjectSummary(p)
      };
    }
    case "stderr_warn": {
      const line = asNonEmptyStr(p.line) ?? asNonEmptyStr(p.message) ?? asNonEmptyStr(p.error);
      return {
        badge: "stderr",
        tone: "warn",
        summary: line ?? compactObjectSummary(p)
      };
    }
    case "approval_needed": {
      const url = asNonEmptyStr(p.remote_control_url) ?? asNonEmptyStr(p.url);
      return {
        badge: "审批",
        tone: "approval",
        summary: url ? `等待远程放行 (${url})` : "等待人工审批放行"
      };
    }
    case "turn_end": {
      const msg = typeof p.message === "object" && p.message !== null ? (p.message as Record<string, unknown>) : null;
      const model =
        asNonEmptyStr(p.resolved_model) ??
        asNonEmptyStr(p.model) ??
        (msg ? asNonEmptyStr(msg.model) : null);
      return {
        badge: "轮次结束",
        tone: "done",
        summary: model ? `model: ${model}` : compactObjectSummary(p)
      };
    }
    case "system": {
      const msg = asNonEmptyStr(p.message) ?? asNonEmptyStr(p.stage) ?? asNonEmptyStr(p.status);
      return {
        badge: "系统",
        tone: "neutral",
        summary: msg ?? compactObjectSummary(p)
      };
    }
    case "status":
    default: {
      const stage =
        asNonEmptyStr(p.stage) ??
        asNonEmptyStr(p.status) ??
        asNonEmptyStr(p.type) ??
        "状态";
      const model = asNonEmptyStr(p.resolved_model) ?? asNonEmptyStr(p.model);
      const sessionId = asNonEmptyStr(p.session_id) ?? asNonEmptyStr(p.conversation_id);
      const extras = [model && `model=${model}`, sessionId && `session=${sessionId.slice(0, 12)}`].filter(Boolean);
      return {
        badge: stage,
        tone: stage === "agent_end" || stage === "resumed" ? "done" : "neutral",
        summary: extras.length > 0 ? extras.join(" · ") : compactObjectSummary(p)
      };
    }
  }
}

function compactObjectSummary(obj: Record<string, unknown>): string {
  const entries = Object.entries(obj)
    .filter(([k]) => !["type", "event", "kind"].includes(k))
    .slice(0, 3)
    .map(([k, v]) => {
      if (typeof v === "string") return `${k}=${v}`;
      if (typeof v === "number" || typeof v === "boolean") return `${k}=${String(v)}`;
      return `${k}=…`;
    });
  return entries.length > 0 ? entries.join(" · ") : "{}";
}

export function formatLeaseRemainingSec(leaseExpiresAt: string | null, nowMs = Date.now()): string | null {
  if (!leaseExpiresAt) return null;
  const expiresMs = Date.parse(leaseExpiresAt);
  if (Number.isNaN(expiresMs)) return null;
  const diffSec = Math.max(0, Math.ceil((expiresMs - nowMs) / 1000));
  return `${diffSec}s`;
}

export function formatNotifyBadgeMeta(
  status: RunRecord["notify_status"],
  webhookArmed?: boolean
): { label: string; tone: "neutral" | "done" | "failed" | "running" } | null {
  if (status === "sent") return { label: "通知: 已发送", tone: "done" };
  if (status === "queued") return { label: "通知: 队列投递中", tone: "running" };
  if (status === "failed") return { label: "通知: 发送失败", tone: "failed" };
  if (webhookArmed) return { label: "通知: Webhook 已挂载", tone: "running" };
  return null;
}

export function formatBlockedReason(
  reason?: RunBlockedReason | null
): { text: string; tone: "neutral" | "approval" | "failed" } | null {
  if (!reason) return null;
  switch (reason) {
    case "DEPENDENCY_PENDING":
      return { text: "等待前置任务完成后自动入队。", tone: "neutral" };
    case "SCHEDULED":
      return { text: "等待定时时间到达后自动唤醒。", tone: "neutral" };
    case "UPSTREAM_FAILED":
      return {
        text: "上游依赖任务已失败，当前任务保持等待。可对失败任务点击重试或取消后续任务。",
        tone: "failed"
      };
    case "UPSTREAM_CANCELLED":
      return {
        text: "上游依赖任务已取消，当前任务保持等待。可对前置任务重试或级联取消当前任务。",
        tone: "approval"
      };
    default: {
      const _exhaustive: never = reason;
      void _exhaustive;
      return null;
    }
  }
}
