import { isNodeVisibleToPrincipal } from "../../auth";
import { redactSecrets } from "../../redact";
import type { RunRow, ThreadRow } from "../../shared/db-helpers";
import { nowIso } from "../../shared/ids";
import {
  type AgentName,
  type AuthPrincipal,
  type Env,
  HubError,
  type ThreadRecord,
  type ThreadStatus
} from "../../types";
import { createRun, ensureThreadAccessible } from "../runs/repo";

export function mapThreadRow(row: ThreadRow): ThreadRecord {
  return {
    id: row.id,
    title: redactSecrets(row.title),
    node_id: row.node_id,
    workdir: row.workdir,
    project_key: row.project_key,
    agent: row.agent,
    native_session_id: row.native_session_id,
    status: row.status,
    pinned: row.pinned === 1,
    sort_order: row.sort_order,
    last_run_id: row.last_run_id,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

export async function listThreads(
  db: D1Database,
  principal: AuthPrincipal,
  filters: { nodeId?: string; status?: ThreadStatus; q?: string; limit: number }
): Promise<ThreadRecord[]> {
  const where: string[] = [];
  const binds: unknown[] = [];

  if (filters.nodeId) {
    binds.push(filters.nodeId);
    where.push(`node_id = ?${binds.length}`);
  }
  if (filters.status) {
    binds.push(filters.status);
    where.push(`status = ?${binds.length}`);
  }
  if (filters.q) {
    binds.push(`%${filters.q}%`);
    const p = `?${binds.length}`;
    where.push(`(title LIKE ${p} OR project_key LIKE ${p} OR workdir LIKE ${p})`);
  }
  if (principal.scope === "client" && principal.keyId) {
    binds.push(principal.keyId);
    where.push(
      `EXISTS (SELECT 1 FROM runs r WHERE r.thread_id = threads.id AND r.created_by_key_id = ?${binds.length})`
    );
  }

  binds.push(filters.limit);
  const sql = `SELECT * FROM threads ${where.length ? "WHERE " + where.join(" AND ") : ""}
               ORDER BY pinned DESC, sort_order ASC, updated_at DESC
               LIMIT ?${binds.length}`;
  const res = await db.prepare(sql).bind(...binds).all<ThreadRow>();
  const rows = res.results ?? [];
  return rows.map(mapThreadRow).filter((t) => isNodeVisibleToPrincipal(principal, t.node_id));
}

export async function patchThread(
  db: D1Database,
  principal: AuthPrincipal,
  threadId: string,
  patch: { title?: string; status?: ThreadStatus; pinned?: boolean; sortOrder?: number }
): Promise<ThreadRecord> {
  const existing = await db.prepare(`SELECT * FROM threads WHERE id = ?1`).bind(threadId).first<ThreadRow>();
  if (!existing) {
    throw new HubError(404, "NOT_FOUND", `Thread '${threadId}' not found.`);
  }
  await ensureThreadAccessible(db, principal, existing);

  const now = nowIso();
  const nextTitle =
    patch.title !== undefined ? redactSecrets(patch.title.trim()).slice(0, 160) : redactSecrets(existing.title);
  await db
    .prepare(
      `UPDATE threads
       SET title = ?1, status = ?2, pinned = ?3, sort_order = ?4, updated_at = ?5
       WHERE id = ?6`
    )
    .bind(
      nextTitle,
      patch.status ?? existing.status,
      patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned,
      patch.sortOrder ?? existing.sort_order,
      now,
      threadId
    )
    .run();

  const updated = await db.prepare(`SELECT * FROM threads WHERE id = ?1`).bind(threadId).first<ThreadRow>();
  return mapThreadRow(updated!);
}

export async function forkThread(
  db: D1Database,
  env: Env,
  principal: AuthPrincipal,
  threadId: string,
  input: { nodeId: string; workdir: string; agent?: AgentName; title?: string }
): Promise<{ thread: ThreadRecord; seedRun: RunRow }> {
  const source = await db.prepare(`SELECT * FROM threads WHERE id = ?1`).bind(threadId).first<ThreadRow>();
  if (!source) {
    throw new HubError(404, "NOT_FOUND", `Thread '${threadId}' not found.`);
  }
  await ensureThreadAccessible(db, principal, source);
  const latestRun = await db
    .prepare(`SELECT summary, output_md, prompt FROM runs WHERE thread_id = ?1 ORDER BY created_at DESC LIMIT 1`)
    .bind(threadId)
    .first<{ summary: string; output_md: string; prompt: string }>();

  const contextExcerpt = redactSecrets(
    latestRun?.summary?.trim()
      ? latestRun.summary.trim()
      : latestRun?.output_md?.slice(0, 1200) || latestRun?.prompt || ""
  );

  const forkPrompt = contextExcerpt
    ? `Forked from thread ${source.id} (${source.node_id}:${source.workdir}).\n\nPrevious context summary:\n${contextExcerpt}\n\nPlease inspect this workspace and confirm readiness to continue.`
    : `Forked from thread ${source.id}. Please inspect this workspace and summarize current status.`;

  const forkTitle = redactSecrets(input.title?.trim() || `${redactSecrets(source.title)} (fork)`);
  const created = await createRun(db, env, principal, {
    nodeId: input.nodeId,
    workdir: input.workdir,
    agent: input.agent ?? source.agent,
    model: "",
    effort: "",
    sandbox: true,
    timeoutSec: 900,
    prompt: forkPrompt,
    title: forkTitle,
    notify: { target: "none" }
  });

  const forkedThread = await db
    .prepare(`SELECT * FROM threads WHERE id = ?1`)
    .bind(created.run.thread_id)
    .first<ThreadRow>();

  return { thread: mapThreadRow(forkedThread!), seedRun: created.run };
}
