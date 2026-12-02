import { INTERACTION_STALE_MS } from "./constants";
import type { AttentionState, NativeEventAgentName, NativeEventKind } from "./domain";

export interface NativeAttentionEventInput {
  id: string;
  node_id: string;
  agent: NativeEventAgentName;
  event_kind: NativeEventKind;
  native_session_id: string;
  ack_at: string | null;
  created_at: string;
  attention_state?: AttentionState | null;
}

export interface NativeAttentionPeerEvent {
  id: string;
  node_id: string;
  agent: NativeEventAgentName;
  native_session_id: string;
  created_at: string;
}

export function deriveNativeAttentionState(
  event: NativeAttentionEventInput,
  sameSessionOrAllEvents: ReadonlyArray<NativeAttentionPeerEvent>,
  nowMs = Date.now()
): AttentionState | null {
  if (event.event_kind !== "interaction_needed") {
    return null;
  }
  if (event.ack_at !== null) {
    return "acked";
  }
  if (event.native_session_id !== "") {
    const hasLaterEvent = sameSessionOrAllEvents.some(
      (other) =>
        other.id !== event.id &&
        other.node_id === event.node_id &&
        other.agent === event.agent &&
        other.native_session_id === event.native_session_id &&
        (other.created_at > event.created_at ||
          (other.created_at === event.created_at && other.id > event.id))
    );
    if (hasLaterEvent || event.attention_state === "superseded") {
      return "superseded";
    }
  }
  const createdMs = Date.parse(event.created_at);
  if (Number.isFinite(createdMs) && nowMs - createdMs > INTERACTION_STALE_MS) {
    return "stale";
  }
  return "open";
}
