import { isNodeVisibleToPrincipal } from "../../auth";
import { type NodeRow, parseNodeCapabilitiesJson } from "../../shared/db-helpers";
import { nowIso } from "../../shared/ids";
import { parseWorkspaces } from "../../shared/json";
import {
  type ApiScope,
  type AuthPrincipal,
  HubError,
  type NodeCapabilities,
  type NodeRecord,
  type NodeStatus,
  type WorkspaceEntry
} from "../../types";

export function mapNodeRow(row: NodeRow): NodeRecord {
  return {
    id: row.id,
    display_name: row.display_name,
    os: row.os,
    arch: row.arch,
    version: row.version,
    capabilities: parseNodeCapabilitiesJson(row.capabilities_json),
    workspaces: parseWorkspaces(row.workspaces_json),
    status: row.status,
    max_concurrency: row.max_concurrency,
    active_runs_count: row.active_runs_count,
    last_seen_at: row.last_seen_at,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

export function sanitizeNodeForScope(node: NodeRecord, _scope: ApiScope): NodeRecord {
  return { ...node };
}

export async function listNodes(
  db: D1Database,
  principal: AuthPrincipal
): Promise<NodeRecord[]> {
  const res = await db
    .prepare(
      `SELECT * FROM nodes
       ORDER BY CASE status WHEN 'online' THEN 0 WHEN 'draining' THEN 1 ELSE 2 END, id ASC`
    )
    .all<NodeRow>();
  const rows = res.results ?? [];
  return rows
    .map(mapNodeRow)
    .filter((n) => isNodeVisibleToPrincipal(principal, n.id))
    .map((n) => sanitizeNodeForScope(n, principal.scope));
}

export async function getNodeById(db: D1Database, nodeId: string): Promise<NodeRecord | null> {
  const row = await db.prepare(`SELECT * FROM nodes WHERE id = ?1`).bind(nodeId).first<NodeRow>();
  return row ? mapNodeRow(row) : null;
}

export async function patchNode(
  db: D1Database,
  nodeId: string,
  patch: {
    displayName?: string;
    status?: NodeStatus;
    maxConcurrency?: number;
  }
): Promise<NodeRecord> {
  const existing = await db.prepare(`SELECT * FROM nodes WHERE id = ?1`).bind(nodeId).first<NodeRow>();
  if (!existing) {
    throw new HubError(404, "NODE_NOT_FOUND", `Node '${nodeId}' not found.`, undefined, [
      "ahub nodes --json"
    ]);
  }

  const now = nowIso();
  const displayName = patch.displayName ?? existing.display_name;
  const status = patch.status ?? existing.status;
  const maxConcurrency = patch.maxConcurrency ?? existing.max_concurrency;
  await db
    .prepare(
      `UPDATE nodes
       SET display_name = ?1, status = ?2, max_concurrency = ?3, updated_at = ?4
       WHERE id = ?5`
    )
    .bind(displayName, status, maxConcurrency, now, nodeId)
    .run();

  const updated = await db.prepare(`SELECT * FROM nodes WHERE id = ?1`).bind(nodeId).first<NodeRow>();
  return mapNodeRow(updated!);
}

export async function upsertNodeHello(
  db: D1Database,
  nodeId: string,
  hello: {
    version: string;
    os: string;
    arch: string;
    max_concurrency: number;
    capabilities: NodeCapabilities;
    workspaces: WorkspaceEntry[];
  }
): Promise<NodeRecord> {
  const now = nowIso();
  const existing = await db
    .prepare(`SELECT status, display_name FROM nodes WHERE id = ?1`)
    .bind(nodeId)
    .first<{ status: NodeStatus; display_name: string }>();
  const nextStatus: NodeStatus = existing?.status === "draining" ? "draining" : "online";
  const displayName = existing?.display_name ?? nodeId;
  await db
    .prepare(
      `INSERT INTO nodes (id, display_name, os, arch, version, capabilities_json, workspaces_json, status, max_concurrency, active_runs_count, last_seen_at, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, ?10, ?10, ?10)
       ON CONFLICT(id) DO UPDATE SET
         os = excluded.os,
         arch = excluded.arch,
         version = excluded.version,
         capabilities_json = excluded.capabilities_json,
         workspaces_json = excluded.workspaces_json,
         status = CASE WHEN nodes.status = 'draining' THEN 'draining' ELSE 'online' END,
         max_concurrency = excluded.max_concurrency,
         last_seen_at = excluded.last_seen_at,
         updated_at = excluded.updated_at`
    )
    .bind(
      nodeId,
      displayName,
      hello.os,
      hello.arch,
      hello.version,
      JSON.stringify(hello.capabilities),
      JSON.stringify(hello.workspaces),
      nextStatus,
      hello.max_concurrency,
      now
    )
    .run();
  const row = await db.prepare(`SELECT * FROM nodes WHERE id = ?1`).bind(nodeId).first<NodeRow>();
  return mapNodeRow(row!);
}

export async function setNodeOffline(db: D1Database, nodeId: string): Promise<NodeRecord | null> {
  const now = nowIso();
  await db
    .prepare(
      `UPDATE nodes
       SET status = CASE WHEN status = 'draining' THEN 'draining' ELSE 'offline' END,
           updated_at = ?1
       WHERE id = ?2`
    )
    .bind(now, nodeId)
    .run();
  const row = await db.prepare(`SELECT * FROM nodes WHERE id = ?1`).bind(nodeId).first<NodeRow>();
  return row ? mapNodeRow(row) : null;
}

/**
 * Cron fallback ②: Reap nodes stuck in `online` whose `last_seen_at` has exceeded the staleness
 * threshold (e.g. `2 * LEASE_TTL_SECONDS`, default 180s) after an ungraceful DO eviction or crash.
 * Nodes in `draining` state are intentionally left untouched.
 */
export async function reapStaleOnlineNodes(
  db: D1Database,
  staleAfterSeconds = 180,
  nowMs = Date.now()
): Promise<NodeRecord[]> {
  const safeThresholdSec =
    Number.isFinite(staleAfterSeconds) && staleAfterSeconds >= 1 ? Math.floor(staleAfterSeconds) : 180;
  const now = new Date(nowMs).toISOString();
  const cutoffIso = new Date(nowMs - safeThresholdSec * 1000).toISOString();

  const staleRes = await db
    .prepare(
      `SELECT id
       FROM nodes
       WHERE status = 'online'
         AND (last_seen_at IS NULL OR last_seen_at < ?1)
       ORDER BY id ASC
       LIMIT 100`
    )
    .bind(cutoffIso)
    .all<{ id: string }>();

  const reaped: NodeRecord[] = [];
  for (const cand of staleRes.results ?? []) {
    const upd = await db
      .prepare(
        `UPDATE nodes
         SET status = 'offline', updated_at = ?1
         WHERE id = ?2
           AND status = 'online'
           AND (last_seen_at IS NULL OR last_seen_at < ?3)`
      )
      .bind(now, cand.id, cutoffIso)
      .run();
    if ((upd.meta.changes ?? 0) === 1) {
      const fresh = await db.prepare(`SELECT * FROM nodes WHERE id = ?1`).bind(cand.id).first<NodeRow>();
      if (fresh) {
        reaped.push(mapNodeRow(fresh));
      }
    }
  }
  return reaped;
}
