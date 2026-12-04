export const NODE_STATUSES = ["online", "offline", "draining"] as const;
export const API_SCOPES = ["admin", "client", "node"] as const;
export const AUTH_PRINCIPAL_KINDS = [
  "access_jwt",
  "bootstrap_admin",
  "api_key",
  "discord_app"
] as const;

/** Default built-in CLI agents shipped by ahub; dynamic agents are admitted via AGENT_NAME_RE + node capabilities.agents. */
export const KNOWN_BUILTIN_AGENTS = ["agy", "pi", "omp", "codex", "claude", "codebuddy"] as const;
export const AGENT_NAMES = KNOWN_BUILTIN_AGENTS;
export const KNOWN_NATIVE_EVENT_AGENTS = [
  "agy",
  "pi",
  "omp",
  "codex",
  "claude",
  "codebuddy",
  "grok"
] as const;
export const NATIVE_EVENT_AGENT_NAMES = KNOWN_NATIVE_EVENT_AGENTS;
export const AGENT_PROTOCOLS = ["cli", "acp"] as const;
export const EFFORT_LEVELS = [
  "",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "auto"
] as const;
export const MODEL_EFFORT_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "auto"
] as const;
export const AGENT_CATALOG_STATUSES = ["pending", "ready", "fallback"] as const;

export const THREAD_STATUSES = ["active", "archived"] as const;
export const RUN_STATUSES = [
  "waiting",
  "queued",
  "claimed",
  "running",
  "needs_approval",
  "done",
  "failed",
  "cancelled"
] as const;
export const ACTIVE_RUN_STATUSES = [
  "waiting",
  "queued",
  "claimed",
  "running",
  "needs_approval"
] as const;
export const TERMINAL_RUN_STATUSES = ["done", "failed", "cancelled"] as const;
export const BLOCKED_REASONS = [
  "DEPENDENCY_PENDING",
  "SCHEDULED",
  "UPSTREAM_FAILED",
  "UPSTREAM_CANCELLED"
] as const;
export const RUN_EVENT_KINDS = [
  "status",
  "tool_use",
  "turn_end",
  "approval_needed",
  "stderr_warn",
  "system"
] as const;

export const NOTIFY_TARGETS = ["none", "mute", "channel", "grok", "webhook"] as const;
export const RUN_NOTIFY_EVENTS = ["done", "failed", "cancelled", "needs_approval"] as const;
export const NOTIFY_STATUSES = ["none", "queued", "sent", "failed"] as const;
export const NATIVE_EVENT_KINDS = ["interaction_needed", "turn_summary", "progress"] as const;
export const NATIVE_EVENT_NOTIFY_STATUSES = [
  "none",
  "queued",
  "sent",
  "partial",
  "failed",
  "skipped"
] as const;
export const ACTIVE_NOTIFY_ROUTE_MODES = ["key", "rule", "web_push"] as const;
export const LEGACY_NOTIFY_ROUTE_MODES = ["node_default", "global_legacy"] as const;
export const NOTIFY_ROUTE_MODES = [
  ...ACTIVE_NOTIFY_ROUTE_MODES,
  ...LEGACY_NOTIFY_ROUTE_MODES
] as const;
export const ATTENTION_STATES = ["open", "acked", "superseded", "stale"] as const;
export const DELIVERY_SOURCE_KINDS = ["run", "native_event", "board_message"] as const;
export const ACTIVE_DELIVERY_CHANNEL_KINDS = [
  "bot_webhook",
  "web_push",
  "bark",
  "discord"
] as const;
export const DELIVERY_CHANNEL_KINDS = [
  ...ACTIVE_DELIVERY_CHANNEL_KINDS,
  "legacy_webhook"
] as const;
export const EXTERNAL_NOTIFY_CHANNEL_KINDS = ["bark", "discord"] as const;
export const ROUTE_CHANNEL_KINDS = ["bark", "discord", "bot_webhook"] as const;
export const DELIVERY_STATUSES = ["queued", "sent", "failed", "skipped"] as const;
export const DELIVERY_TRIGGER_EVENTS = [
  "needs_approval",
  "done",
  "failed",
  "cancelled",
  "interaction_needed",
  "turn_summary",
  "progress",
  "question_opened"
] as const;
export const DISCORD_TRANSPORTS = ["webhook", "bot"] as const;
export const DISCORD_APP_KEY_SCOPES = ["admin", "client"] as const;

export const PUSH_EVENT_FILTER_KEYS = [
  "run_needs_approval",
  "run_failed",
  "run_done",
  "run_cancelled",
  "native_interaction_needed",
  "native_turn_summary",
  "native_progress",
  "board_question_opened"
] as const;

export const NOTIFY_EVENT_TYPES = PUSH_EVENT_FILTER_KEYS;

type PushEventFilterKeyLiteral = (typeof PUSH_EVENT_FILTER_KEYS)[number];

export const DEFAULT_PUSH_EVENT_FILTER: readonly PushEventFilterKeyLiteral[] = [
  "run_needs_approval",
  "run_failed",
  "native_interaction_needed",
  "board_question_opened"
];

export const VALID_PUSH_EVENT_FILTER_KEYS: ReadonlySet<PushEventFilterKeyLiteral> =
  new Set(PUSH_EVENT_FILTER_KEYS);

export const BOARD_TOPIC_STATUSES = [
  "todo",
  "in_progress",
  "blocked",
  "done",
  "archived"
] as const;
export const BOARD_PREVIOUS_STATUSES = ["", "todo", "in_progress"] as const;
export const BOARD_MESSAGE_KINDS = [
  "note",
  "handoff",
  "question",
  "answer",
  "artifact"
] as const;
export const BOARD_POSTABLE_MESSAGE_KINDS = [
  "note",
  "handoff",
  "question",
  "artifact"
] as const;
export const BOARD_QUESTION_STATES = [
  "",
  "open",
  "answered",
  "expired",
  "cancelled"
] as const;
export const BOARD_ACTOR_SCOPES = ["admin", "client"] as const;
export const BOARD_EVENT_TYPES = [
  "topic.created",
  "topic.updated",
  "message.posted",
  "question.opened",
  "question.answered",
  "question.expired",
  "question.cancelled"
] as const;

export const ERROR_CODES = [
  "UNAUTHORIZED",
  "FORBIDDEN_SCOPE",
  "BAD_REQUEST",
  "NOT_FOUND",
  "NODE_NOT_FOUND",
  "NODE_DRAINING",
  "WORKDIR_NOT_FOUND",
  "WORKDIR_AMBIGUOUS",
  "DEPTH_LIMIT_EXCEEDED",
  "DELEGATION_CYCLE_DETECTED",
  "DEPENDENCY_CYCLE_DETECTED",
  "IDEMPOTENCY_CONFLICT",
  "INVALID_STATE_TRANSITION",
  "LEASE_CONFLICT",
  "NODE_LEASE_EXPIRED",
  "DISCORD_NOT_CONFIGURED",
  "DISCORD_APP_VERIFY_FAILED",
  "DISCORD_SIGNATURE_INVALID",
  "INTERNAL_ERROR"
] as const;

// Shared stateless format regexes
export const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
export const NODE_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
export const AGENT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const THREAD_ID_RE = /^thr_[A-Za-z0-9]+$/;
export const RUN_ID_RE = /^run_[A-Za-z0-9]+$/;
export const PLAN_ID_RE = /^pln_[A-Za-z0-9]+$/;
export const PLAN_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const KEY_ID_RE = /^key_[A-Za-z0-9]{8,64}$/;
export const NATIVE_EVENT_ID_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
export const NATIVE_EVENT_ROW_ID_RE = /^evt_[A-Za-z0-9]+$/;
export const DELIVERY_ID_RE = /^dlv_[A-Za-z0-9]+$/;
export const CHANNEL_ID_RE = /^chn_[A-Za-z0-9]+$/;
export const ROUTE_ID_RE = /^nrt_[A-Za-z0-9]+$/;
export const BOARD_CHANNEL_RE = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;
export const BOARD_PREFIX_RE = /^(\*|[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*)$/;
export const ACTOR_PROFILE_RE = /^[a-z0-9][a-z0-9._@-]{0,39}$/;
export const BOARD_TOPIC_ID_RE = /^top_[A-Za-z0-9]+$/;
export const BOARD_MESSAGE_ID_RE = /^msg_[A-Za-z0-9]+$/;
export const LABEL_KEY_RE = /^[a-z0-9][a-z0-9._/-]{0,63}$/;
export const RUN_LABEL_KEY_RE = LABEL_KEY_RE;
export const LABEL_VALUE_RE = /^[^\u0000-\u001f\u007f]*$/;
export const RUN_LABEL_VALUE_RE = LABEL_VALUE_RE;
export const RFC3339_DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/i;
export const SNOWFLAKE_RE = /^[0-9]{17,20}$/;
export const DISCORD_PUBLIC_KEY_RE = /^[0-9a-fA-F]{64}$/;
export const DISCORD_BOT_TOKEN_RE = /^[\x21-\x7E]{1,256}$/;
export const DISCORD_COMMAND_NAME_RE = /^[a-z0-9_-]{1,32}$/;

// Shared numeric caps and time windows
export const MAX_ALLOWED_USERS = 10;
export const MAX_RUN_LABELS = 16;
export const MAX_RUN_LABEL_VALUE_CHARS = 128;
export const MAX_RUN_LABEL_FILTERS = 8;
export const MAX_LABEL_FILTERS = MAX_RUN_LABEL_FILTERS;
export const MIN_SCHEDULE_SEC = 60;
export const MAX_SCHEDULE_SEC = 604800;
export const MAX_PLAN_NODES = 20;
export const MAX_PLAN_EDGES = 60;
export const MAX_RUN_DEPENDS_ON = 10;
export const MAX_NODE_CAPABILITY_MODELS = 500;
export const INTERACTION_STALE_MS = 86_400_000;
