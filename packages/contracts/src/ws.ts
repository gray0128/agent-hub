import type {
  BoardMessage,
  BoardTopic,
  NativeEventView,
  NodeCapabilities,
  NodeRecord,
  NotificationDeliveryRecord,
  RunEventItem,
  RunEventKind,
  RunRecord,
  ThreadRecord,
  WorkspaceEntry
} from "./domain";

export interface NodeHelloFrame {
  type: "node.hello";
  conn_nonce: string;
  version: string;
  os: string;
  arch: string;
  max_concurrency: number;
  capabilities: NodeCapabilities;
  workspaces: WorkspaceEntry[];
}

export interface NodePingFrame {
  type: "node.ping";
  active_run_ids: string[];
  ts: string;
}

export interface RunEventInput {
  seq: number;
  kind: RunEventKind;
  payload: Record<string, unknown>;
  ts: string;
}

export interface RunEventFrame extends RunEventInput {
  type: "run.event";
  run_id: string;
}

export interface RunEventsBatchFrame {
  type: "run.events";
  run_id: string;
  events: RunEventInput[];
}

export interface RunStateFrame {
  type: "run.state";
  run_id: string;
  lease_owner: string;
  status: "running" | "needs_approval" | "done" | "failed" | "cancelled";
  remote_control_url?: string;
  resolved_model?: string;
  resolved_effort?: string;
  ts: string;
}

export type NodeInboundFrame =
  | NodeHelloFrame
  | NodePingFrame
  | RunEventFrame
  | RunEventsBatchFrame
  | RunStateFrame;

export interface HubWelcomeFrame {
  type: "hub.welcome";
  node_id: string;
  heartbeat_interval_ms: number;
  has_pending_runs: boolean;
}

export interface HubWakeFrame {
  type: "hub.wake";
  reason: "run_queued" | "reconcile";
  run_id?: string;
}

export interface HubAbortFrame {
  type: "hub.abort";
  run_id: string;
  reason: string;
}

export interface WsErrorFrame {
  type: "error";
  code: string;
  message: string;
}

export type HubToNodeFrame = HubWelcomeFrame | HubWakeFrame | HubAbortFrame | WsErrorFrame;

export interface StreamSnapshotFrame {
  type: "snapshot";
  nodes: NodeRecord[];
  threads?: ThreadRecord[];
  runs?: RunRecord[];
  native_events?: NativeEventView[];
  open_interaction_count?: number;
  open_board_question_count?: number;
  topic?: BoardTopic;
  ts: string;
}

export interface NodeStatusFrame {
  type: "node.status";
  node: NodeRecord;
}

export interface RunUpdatedFrame {
  type: "run.updated";
  run: RunRecord;
}

export interface RunEventsStreamFrame {
  type: "run.events";
  run_id: string;
  events: RunEventItem[];
}

export interface NativeEventUpsertedFrame {
  type: "native_event.upserted";
  event: NativeEventView;
  open_interaction_count: number;
}

export interface DeliveryUpdatedFrame {
  type: "delivery.updated";
  delivery: NotificationDeliveryRecord;
}

export interface BoardTopicUpdatedFrame {
  type: "board.topic_updated";
  topic: BoardTopic;
  cursor?: number;
  open_board_question_count?: number;
}

export interface BoardMessageCreatedFrame {
  type: "board.message_created";
  message: BoardMessage;
  topic?: BoardTopic;
  cursor: number;
  open_board_question_count?: number;
}

export interface BoardQuestionAnsweredFrame {
  type: "board.question_answered";
  question: BoardMessage;
  answer: BoardMessage;
  topic?: BoardTopic;
  cursor: number;
  open_board_question_count?: number;
}

export type StreamFrame =
  | StreamSnapshotFrame
  | NodeStatusFrame
  | RunUpdatedFrame
  | RunEventFrame
  | RunEventsStreamFrame
  | NativeEventUpsertedFrame
  | DeliveryUpdatedFrame
  | BoardTopicUpdatedFrame
  | BoardMessageCreatedFrame
  | BoardQuestionAnsweredFrame;

export type WsFrame = NodeInboundFrame | HubToNodeFrame | StreamFrame;
