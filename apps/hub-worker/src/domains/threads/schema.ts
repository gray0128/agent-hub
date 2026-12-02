import { AGENT_NAME_RE, NODE_ID_RE } from "@ahub/contracts";
import {
  asOptionalBoolean,
  asOptionalNumber,
  asOptionalString,
  asRecord,
  asRequiredString,
  rejectUnknownKeys
} from "../../shared/json";
import { type AgentName, HubError, type ThreadStatus } from "../../types";

export function parsePatchThreadRequest(raw: unknown): {
  title?: string;
  status?: ThreadStatus;
  pinned?: boolean;
  sortOrder?: number;
} {
  const obj = asRecord(raw, "PatchThreadRequest");
  rejectUnknownKeys(obj, ["title", "status", "pinned", "sort_order"], "PatchThreadRequest");
  const title = asOptionalString(obj, "title", 160);
  const statusRaw = asOptionalString(obj, "status");
  let status: ThreadStatus | undefined;
  if (statusRaw !== undefined) {
    if (statusRaw !== "active" && statusRaw !== "archived") {
      throw new HubError(400, "BAD_REQUEST", `Invalid thread status '${statusRaw}'.`);
    }
    status = statusRaw;
  }
  const pinned = asOptionalBoolean(obj, "pinned");
  const sortOrder = asOptionalNumber(obj, "sort_order");
  return { title, status, pinned, sortOrder };
}

export function parseForkThreadRequest(raw: unknown): {
  nodeId: string;
  workdir: string;
  agent?: AgentName;
  title?: string;
} {
  const obj = asRecord(raw, "ForkThreadRequest");
  rejectUnknownKeys(obj, ["node_id", "workdir", "agent", "title"], "ForkThreadRequest");
  const nodeId = asRequiredString(obj, "node_id", 1, 64);
  if (!NODE_ID_RE.test(nodeId)) {
    throw new HubError(400, "BAD_REQUEST", "Invalid node_id format.");
  }
  const workdir = asRequiredString(obj, "workdir", 1, 512);
  const agentRaw = asOptionalString(obj, "agent");
  let agent: AgentName | undefined;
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
  const title = asOptionalString(obj, "title", 160);
  return { nodeId, workdir, agent, title };
}
