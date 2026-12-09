import { createHash, randomUUID } from "node:crypto";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from "discord.js";
import type { BotStateRepo } from "../db/repo";
import { encodeCustomId } from "../discord/custom-id";
import { SAFE_ALLOWED_MENTIONS, type DiscordSendTarget } from "../discord/renderer";
import { parseBuffersListData } from "../persona/store";
import { redactSecrets } from "../redact";
import type {
  BotConfig,
  LoggerPort,
  MynoteBridgePort,
  MynoteExecResult,
  ProviderRegistryPort,
  RoutineRow,
  RoutineSyncPort,
  RoutineSyncStatusSnapshot,
  RoutineSyncSummary,
  UpsertRoutineBlockInput
} from "../types";
import {
  DEFAULT_ROUTINE_TEMPLATE,
  parseRoutineMarkdownBlock,
  routineRowToSpecInput,
  serializeRoutineMarkdownBlock,
  toggleRoutineBlockEnabled,
  type ParseRoutineBlockResult
} from "./mynote-codec";
import { validateCronSchedule } from "./scheduler";

const DEFAULT_SYNC_INTERVAL_SEC = 60;
const MAX_ROUTINES_SCAN = 100;

interface ListedBlockSummary {
  readonly id: string;
  readonly bufferId: string | null;
  readonly isLocked: boolean;
  readonly redacted: boolean;
  readonly hasConflict: boolean;
  readonly headOpIds: readonly string[];
  readonly preview: string;
}

interface ParsedDetail {
  readonly id: string;
  readonly bufferId: string | null;
  readonly isLocked: boolean;
  readonly redacted: boolean;
  readonly hasConflict: boolean;
  readonly headOpIds: readonly string[];
  readonly content: string;
}

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function formatMynoteError(res: MynoteExecResult): string {
  const errObj =
    res.envelope?.error && typeof res.envelope.error === "object"
      ? (res.envelope.error as Record<string, unknown>)
      : null;
  if (errObj && typeof errObj.message === "string") {
    const code = typeof errObj.code === "string" ? `${errObj.code}: ` : "";
    return redactSecrets(`${code}${errObj.message}`);
  }
  return redactSecrets(res.rawJson);
}

function extractActualHeads(res: MynoteExecResult): string[] {
  const errObj =
    res.envelope?.error && typeof res.envelope.error === "object"
      ? (res.envelope.error as Record<string, unknown>)
      : null;
  const details =
    errObj?.details && typeof errObj.details === "object"
      ? (errObj.details as Record<string, unknown>)
      : null;
  if (!details || !Array.isArray(details.actual_heads)) {
    return [];
  }
  return details.actual_heads.filter((x): x is string => typeof x === "string" && x.length > 0);
}

function extractWriteReceipt(data: unknown): {
  readonly blockId: string | null;
  readonly headOpIds: readonly string[];
} {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { blockId: null, headOpIds: [] };
  }
  const rec = data as Record<string, unknown>;
  const blockId =
    typeof rec.block_id === "string" && rec.block_id.trim()
      ? rec.block_id.trim()
      : typeof rec.id === "string" && rec.id.trim()
        ? rec.id.trim()
        : null;
  const headOpIds = Array.isArray(rec.head_op_ids)
    ? rec.head_op_ids.filter((x): x is string => typeof x === "string" && x.length > 0)
    : typeof rec.op_id === "string" && rec.op_id.trim()
      ? [rec.op_id.trim()]
      : [];
  return { blockId, headOpIds };
}

function parseRoutineBlocksList(data: unknown): ListedBlockSummary[] {
  const rawList = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { blocks?: unknown }).blocks)
      ? ((data as { blocks: unknown[] }).blocks)
      : [];

  const out: ListedBlockSummary[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id.trim()) continue;
    const headOpIds = Array.isArray(rec.head_op_ids)
      ? rec.head_op_ids.filter((x): x is string => typeof x === "string" && x.length > 0)
      : [];
    const hasConflict = rec.has_conflict === true || headOpIds.length > 1;
    const previewRaw =
      typeof rec.preview === "string"
        ? rec.preview
        : typeof rec.public_hint === "string"
          ? rec.public_hint
          : "";
    out.push({
      id: rec.id.trim(),
      bufferId: typeof rec.buffer_id === "string" ? rec.buffer_id : null,
      isLocked: rec.is_locked === true,
      redacted: rec.redacted === true,
      hasConflict,
      headOpIds,
      preview: redactSecrets(previewRaw).replace(/\s+/g, " ").trim().slice(0, 140)
    });
  }
  return out;
}

function parseBlockDetail(data: unknown): ParsedDetail | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const rec = data as Record<string, unknown>;
  if (typeof rec.id !== "string" || !rec.id.trim()) return null;
  const headOpIds = Array.isArray(rec.head_op_ids)
    ? rec.head_op_ids.filter((x): x is string => typeof x === "string" && x.length > 0)
    : [];
  return {
    id: rec.id.trim(),
    bufferId: typeof rec.buffer_id === "string" ? rec.buffer_id : null,
    isLocked: rec.is_locked === true,
    redacted: rec.redacted === true,
    hasConflict: rec.has_conflict === true || headOpIds.length > 1,
    headOpIds,
    content: typeof rec.content === "string" ? rec.content : ""
  };
}

function buildDisabledRoutineSyncStore(bufferName: string): RoutineSyncPort {
  const emptySummary: RoutineSyncSummary = {
    ok: false,
    bufferFound: false,
    syncedCount: 0,
    unchangedCount: 0,
    createdCount: 0,
    updatedCount: 0,
    deletedCount: 0,
    pendingApprovalCount: 0,
    conflictCount: 0,
    errorCount: 0,
    message: "my-note routines sync is disabled."
  };
  return {
    enabled: false,
    bufferName,
    async start() {},
    async stop() {},
    async syncNow() {
      return emptySummary;
    },
    async initWorkspace() {
      return {
        ok: false,
        text: "MYNOTE_ROUTINES_BUFFER 未启用（需要开启 MYNOTE_ENABLED=true 并配置 MYNOTE_ROUTINES_BUFFER）。"
      };
    },
    isRoutinesBufferTarget() {
      return false;
    },
    async isRoutinesBlock() {
      return false;
    },
    async upsertRoutineBlock() {
      throw new Error("MYNOTE_ROUTINES_BUFFER is disabled.");
    },
    async toggleRoutineBlock() {
      throw new Error("MYNOTE_ROUTINES_BUFFER is disabled.");
    },
    async deleteRoutineBlock() {
      throw new Error("MYNOTE_ROUTINES_BUFFER is disabled.");
    },
    async resolvePinnedApprovalButton() {},
    status(): RoutineSyncStatusSnapshot {
      return {
        enabled: false,
        bufferName,
        bufferId: null,
        lastSyncAt: null,
        lastOk: null,
        lastError: null,
        pendingApprovalCount: 0,
        conflictCount: 0,
        errorCount: 0
      };
    }
  };
}

export interface CreateRoutineSyncDeps {
  readonly config: BotConfig;
  readonly repo: BotStateRepo;
  readonly mynoteBridge: MynoteBridgePort;
  readonly providerRegistry?: ProviderRegistryPort;
  readonly resolveChannel?: (channelId: string) => Promise<DiscordSendTarget | null>;
  readonly onRoutinesChanged?: () => Promise<void> | void;
  readonly logger: LoggerPort;
  readonly nowMs?: () => number;
}

export function createRoutineSyncStore(deps: CreateRoutineSyncDeps): RoutineSyncPort {
  const bufferName = deps.config.mynoteRoutinesBuffer?.trim() ?? "";
  if (!deps.config.mynoteEnabled || !deps.mynoteBridge.enabled || !bufferName) {
    return buildDisabledRoutineSyncStore(bufferName);
  }

  const nowMs = deps.nowMs ?? Date.now;
  const syncIntervalMs =
    (deps.config.mynoteRoutinesSyncIntervalSec ?? DEFAULT_SYNC_INTERVAL_SEC) * 1000;

  let started = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inflightSync: Promise<RoutineSyncSummary> | null = null;

  let cachedBufferId: string | null = null;
  const cachedBlockIds = new Set<string>();
  let lastSyncAt: string | null = null;
  let lastOk: boolean | null = null;
  let lastError: string | null = null;

  const getAlertChannelId = (): string | undefined =>
    deps.config.proactiveDefaultChannelId ?? deps.config.allowedChannelIds[0];

  const sendAlertOnce = async (
    alertKey: string,
    message: string,
    nowIsoStr: string
  ): Promise<void> => {
    const clean = redactSecrets(message).trim();
    const errorHash = sha256Hex(clean);
    const prev = deps.repo.getSyncAlert(alertKey);
    if (prev && prev.error_hash === errorHash) {
      return;
    }

    const channelId = getAlertChannelId();
    if (!channelId || !deps.resolveChannel) {
      deps.repo.recordSyncAlert(alertKey, errorHash, nowIsoStr);
      return;
    }

    try {
      const channel = await deps.resolveChannel(channelId);
      if (!channel) return;
      await channel.send({
        content: clean.slice(0, 1900),
        allowedMentions: SAFE_ALLOWED_MENTIONS
      });
      deps.repo.recordSyncAlert(alertKey, errorHash, nowIsoStr);
    } catch (err) {
      deps.logger.warn("routine_sync_alert_send_failed", {
        alertKey,
        error: redactSecrets(err instanceof Error ? err.message : String(err))
      });
    }
  };

  const sendPinnedApprovalCard = async (input: {
    readonly routine: RoutineRow;
    readonly token: string;
    readonly pinnedFingerprint: string;
    readonly nextRunAt: string;
  }): Promise<string | null> => {
    const channelId =
      (deps.config.allowedChannelIds.length === 0 ||
      deps.config.allowedChannelIds.includes(input.routine.target_channel_id)
        ? input.routine.target_channel_id
        : undefined) ?? getAlertChannelId();
    if (!channelId || !deps.resolveChannel) {
      return null;
    }

    const promptPreview = redactSecrets(input.routine.prompt).replace(/\s+/g, " ").trim().slice(0, 220);
    const lines = [
      `**需要确认 \`my-note\` 中的 \`pinned_dispatch\` 定时任务变更**`,
      `- **任务名称**: \`${redactSecrets(input.routine.name)}\` (\`${input.routine.id}\`)`,
      `- **周期**: \`${input.routine.cron_expr}\` [${input.routine.timezone}] (预计下次: \`${input.nextRunAt}\`)`,
      `- **锁定目标**: node=\`${input.routine.pinned_node_id}\` · workdir=\`${input.routine.pinned_workdir}\` · agent=\`${input.routine.pinned_agent}\` · sandbox=\`true\``,
      `- **指纹**: \`${input.pinnedFingerprint.slice(0, 16)}\``,
      `- **Prompt 摘要**: ${promptPreview}`,
      `在白名单用户点击「批准生效」前，该任务保持暂停。`
    ];

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(encodeCustomId({ action: "approve_rtn_fp", token: input.token }))
        .setLabel("批准生效")
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(encodeCustomId({ action: "deny_rtn_fp", token: input.token }))
        .setLabel("保持禁用")
        .setStyle(ButtonStyle.Secondary)
    );

    try {
      const channel = await deps.resolveChannel(channelId);
      if (!channel) return null;
      const sent = await channel.send({
        content: redactSecrets(lines.join("\n")).slice(0, 1950),
        allowedMentions: SAFE_ALLOWED_MENTIONS,
        components: [row]
      });
      return sent.id;
    } catch (err) {
      deps.logger.warn("routine_pinned_approval_card_failed", {
        routineId: input.routine.id,
        error: redactSecrets(err instanceof Error ? err.message : String(err))
      });
      return null;
    }
  };

  const isRoutinesBufferTarget = (bufArg: string): boolean => {
    const trimmed = bufArg.trim();
    if (!trimmed) return false;
    if (trimmed === bufferName) return true;
    if (cachedBufferId && trimmed === cachedBufferId) return true;
    return false;
  };

  const isRoutinesBlock = async (blockId: string, signal?: AbortSignal): Promise<boolean> => {
    const trimmed = blockId.trim();
    if (!trimmed) return false;
    if (cachedBlockIds.has(trimmed)) return true;
    if (deps.repo.getRoutineByMynoteBlockId(trimmed)) return true;

    const res = await deps.mynoteBridge.execJson(["block", "get", trimmed], {
      signal,
      pullBefore: false
    });
    if (!res.ok) return false;
    const detail = parseBlockDetail(res.envelope?.data);
    if (!detail) return false;
    if (cachedBufferId && detail.bufferId === cachedBufferId) {
      cachedBlockIds.add(detail.id);
      return true;
    }
    const bufRes = await deps.mynoteBridge.execJson(["buf", "ls"], {
      signal,
      pullBefore: false
    });
    if (bufRes.ok) {
      const buffers = parseBuffersListData(bufRes.envelope?.data);
      const target = buffers.find((b) => b.name === bufferName || b.id === bufferName);
      if (target) {
        cachedBufferId = target.id;
        if (detail.bufferId === target.id) {
          cachedBlockIds.add(detail.id);
          return true;
        }
      }
    }
    return false;
  };

  const ensureBufferExists = async (signal?: AbortSignal): Promise<string> => {
    const bufRes = await deps.mynoteBridge.execJson(["buf", "ls"], {
      signal,
      pullBefore: false
    });
    if (!bufRes.ok) {
      throw new Error(formatMynoteError(bufRes));
    }
    const buffers = parseBuffersListData(bufRes.envelope?.data);
    const existing = buffers.find((b) => b.name === bufferName || b.id === bufferName);
    if (existing) {
      cachedBufferId = existing.id;
      return existing.name;
    }
    const createRes = await deps.mynoteBridge.execJson(["buf", "create", bufferName], {
      signal,
      pushAfter: true
    });
    if (!createRes.ok) {
      throw new Error(formatMynoteError(createRes));
    }
    const createdData = createRes.envelope?.data as Record<string, unknown> | undefined;
    if (createdData && typeof createdData.id === "string") {
      cachedBufferId = createdData.id;
    }
    return bufferName;
  };

  const updateBlockWithRetry = async (
    blockId: string,
    content: string,
    initialHeads: readonly string[],
    signal?: AbortSignal
  ): Promise<{ readonly ok: true; readonly headOpIds: readonly string[] } | { readonly ok: false; readonly error: string }> => {
    const runUpdate = (heads: readonly string[]) => {
      const args = ["block", "update"];
      for (const h of heads) {
        args.push("--expected-head", h);
      }
      args.push(blockId);
      return deps.mynoteBridge.execJson(args, {
        stdin: content,
        signal,
        pushAfter: true
      });
    };

    let updRes = await runUpdate(initialHeads);
    if (!updRes.ok && updRes.exitCode === 4) {
      const actualHeads = extractActualHeads(updRes);
      if (actualHeads.length > 0) {
        updRes = await runUpdate(actualHeads);
      }
    }
    if (!updRes.ok) {
      return { ok: false, error: formatMynoteError(updRes) };
    }
    const receipt = extractWriteReceipt(updRes.envelope?.data);
    return { ok: true, headOpIds: receipt.headOpIds };
  };

  const runSyncInternal = async (opts?: {
    readonly forcePull?: boolean;
    readonly reason?: string;
    readonly signal?: AbortSignal;
  }): Promise<RoutineSyncSummary> => {
    const currentMs = nowMs();
    const currentIso = new Date(currentMs).toISOString();

    const failSummary = (message: string, bufferFound = false): RoutineSyncSummary => {
      lastSyncAt = currentIso;
      lastOk = false;
      lastError = message;
      return {
        ok: false,
        bufferFound,
        syncedCount: 0,
        unchangedCount: 0,
        createdCount: 0,
        updatedCount: 0,
        deletedCount: 0,
        pendingApprovalCount: 0,
        conflictCount: 0,
        errorCount: 1,
        message
      };
    };

    try {
      const pullRes = await deps.mynoteBridge.execJson(["sync", "pull"], {
        signal: opts?.signal,
        timeoutMs: 30_000
      });
      if (!pullRes.ok) {
        const errMsg = formatMynoteError(pullRes);
        deps.logger.warn("routine_sync_pull_failed", { reason: opts?.reason ?? "poll", error: errMsg });
        await sendAlertOnce(
          "sync:pull",
          `\`my-note\` 定时任务拉取失败（保留本地最后已知健康任务继续运行）：${errMsg}`,
          currentIso
        );
        return failSummary(errMsg, false);
      }
      deps.repo.clearSyncAlert("sync:pull");

      const bufRes = await deps.mynoteBridge.execJson(["buf", "ls"], {
        signal: opts?.signal,
        pullBefore: false
      });
      if (!bufRes.ok) {
        const errMsg = formatMynoteError(bufRes);
        deps.logger.warn("routine_sync_buf_ls_failed", { error: errMsg });
        return failSummary(errMsg, false);
      }

      const buffers = parseBuffersListData(bufRes.envelope?.data);
      const targetBuf = buffers.find((b) => b.name === bufferName || b.id === bufferName);
      if (!targetBuf) {
        lastSyncAt = currentIso;
        lastOk = true;
        lastError = null;
        return {
          ok: true,
          bufferFound: false,
          syncedCount: 0,
          unchangedCount: 0,
          createdCount: 0,
          updatedCount: 0,
          deletedCount: 0,
          pendingApprovalCount: 0,
          conflictCount: 0,
          errorCount: 0,
          message: `Buffer '${bufferName}' does not exist yet (run '!routines init').`
        };
      }

      cachedBufferId = targetBuf.id;
      const lsRes = await deps.mynoteBridge.execJson(
        ["ls", "--buf", targetBuf.name, "--limit", String(MAX_ROUTINES_SCAN)],
        { signal: opts?.signal, pullBefore: false }
      );
      if (!lsRes.ok) {
        const errMsg = formatMynoteError(lsRes);
        deps.logger.warn("routine_sync_ls_failed", { bufferName: targetBuf.name, error: errMsg });
        return failSummary(errMsg, true);
      }

      const blocks = parseRoutineBlocksList(lsRes.envelope?.data);
      cachedBlockIds.clear();
      for (const blk of blocks) {
        cachedBlockIds.add(blk.id);
      }

      let unchangedCount = 0;
      let createdCount = 0;
      let updatedCount = 0;
      let deletedCount = 0;
      let pendingApprovalCount = 0;
      let conflictCount = 0;
      let errorCount = 0;
      let routinesMutated = false;

      type CandidateEntry = {
        readonly blk: ListedBlockSummary;
        readonly existing: RoutineRow | undefined;
        readonly headsJson: string;
        readonly parsed: Extract<ParseRoutineBlockResult, { kind: "routine" }>;
      };

      const activeCandidates: CandidateEntry[] = [];
      const activeNames = new Map<string, string[]>();
      const ignoredBlockIds = new Set<string>();

      for (const blk of blocks) {
        const existing = deps.repo.getRoutineByMynoteBlockId(blk.id);

        if (blk.isLocked || blk.redacted) {
          errorCount += 1;
          if (existing) {
            deps.repo.markRoutineSyncState(existing.id, {
              syncStatus: "error",
              syncError: "BLOCK_LOCKED: Routine block cannot be locked in Tier 2 vault.",
              now: currentIso
            });
          }
          await sendAlertOnce(
            `block:${blk.id}`,
            `\`my-note\` 定时任务块 \`${blk.id}\` 已加锁（\`BLOCK_LOCKED\`），已保留上次有效配置。`,
            currentIso
          );
          continue;
        }

        if (blk.hasConflict || blk.headOpIds.length > 1) {
          conflictCount += 1;
          if (existing) {
            deps.repo.markRoutineSyncState(existing.id, {
              syncStatus: "conflict",
              syncError: "CONFLICT_PRESENT: Resolve multi-leaf conflict in my-note.",
              now: currentIso
            });
          }
          await sendAlertOnce(
            `block:${blk.id}`,
            `\`my-note\` 定时任务块 \`${blk.id}\`${existing ? `（\`${existing.name}\`）` : ""} 存在多叶编辑冲突，请先在客户端合并；当前保留上次有效配置。`,
            currentIso
          );
          continue;
        }

        const headsJson = JSON.stringify(blk.headOpIds);
        if (
          existing &&
          blk.headOpIds.length > 0 &&
          existing.mynote_heads_json === headsJson &&
          (existing.sync_status === "synced" || existing.sync_status === "denied")
        ) {
          unchangedCount += 1;
          const bucket = activeNames.get(existing.name) ?? [];
          bucket.push(blk.id);
          activeNames.set(existing.name, bucket);
          deps.repo.clearSyncAlert(`block:${blk.id}`);
          continue;
        }

        const getRes = await deps.mynoteBridge.execJson(["block", "get", blk.id], {
          signal: opts?.signal,
          pullBefore: false
        });
        if (!getRes.ok) {
          errorCount += 1;
          const errMsg = formatMynoteError(getRes);
          if (existing) {
            deps.repo.markRoutineSyncState(existing.id, {
              syncStatus: "error",
              syncError: errMsg,
              now: currentIso
            });
          }
          await sendAlertOnce(
            `block:${blk.id}`,
            `读取 \`my-note\` 定时任务块 \`${blk.id}\` 失败：${errMsg}`,
            currentIso
          );
          continue;
        }

        const detail = parseBlockDetail(getRes.envelope?.data);
        if (!detail) {
          errorCount += 1;
          continue;
        }
        if (detail.isLocked || detail.redacted) {
          errorCount += 1;
          if (existing) {
            deps.repo.markRoutineSyncState(existing.id, {
              syncStatus: "error",
              syncError: "BLOCK_LOCKED",
              now: currentIso
            });
          }
          await sendAlertOnce(
            `block:${blk.id}`,
            `\`my-note\` 定时任务块 \`${blk.id}\` 已加锁，保留上次有效配置。`,
            currentIso
          );
          continue;
        }
        if (detail.hasConflict || detail.headOpIds.length > 1) {
          conflictCount += 1;
          if (existing) {
            deps.repo.markRoutineSyncState(existing.id, {
              syncStatus: "conflict",
              syncError: "CONFLICT_PRESENT: Resolve multi-leaf conflict in my-note.",
              now: currentIso
            });
          }
          await sendAlertOnce(
            `block:${blk.id}`,
            `\`my-note\` 定时任务块 \`${blk.id}\` 存在多叶冲突，保留上次有效配置。`,
            currentIso
          );
          continue;
        }

        const parsed = parseRoutineMarkdownBlock(detail.content, {
          config: deps.config,
          providerRegistry: deps.providerRegistry,
          nowMs: currentMs
        });

        if (parsed.kind === "ignored") {
          ignoredBlockIds.add(blk.id);
          deps.repo.clearSyncAlert(`block:${blk.id}`);
          continue;
        }

        if (parsed.kind === "invalid") {
          errorCount += 1;
          if (existing) {
            deps.repo.markRoutineSyncState(existing.id, {
              syncStatus: "error",
              syncError: parsed.error,
              now: currentIso
            });
          }
          await sendAlertOnce(
            `block:${blk.id}`,
            `\`my-note\` 定时任务块 \`${blk.id}\`${parsed.nameHint ? `（\`${parsed.nameHint}\`）` : ""} 格式校验失败（已保留上次有效配置）：${parsed.error}`,
            currentIso
          );
          continue;
        }

        const detailHeadsJson = JSON.stringify(
          detail.headOpIds.length > 0 ? detail.headOpIds : blk.headOpIds
        );
        const bucket = activeNames.get(parsed.spec.name) ?? [];
        bucket.push(blk.id);
        activeNames.set(parsed.spec.name, bucket);

        activeCandidates.push({
          blk,
          existing,
          headsJson: detailHeadsJson,
          parsed
        });
      }

      // Check duplicate names within buffer and collisions with local/once routines
      const duplicateNames = new Set<string>();
      for (const [name, ids] of activeNames.entries()) {
        if (ids.length > 1) {
          duplicateNames.add(name);
          errorCount += ids.length;
          await sendAlertOnce(
            `dup:${name}`,
            `\`my-note\` Buffer \`${targetBuf.name}\` 中存在重名定时任务 \`${name}\`（块: ${ids.join(", ")}），已暂停覆盖写入，请修正后重新同步。`,
            currentIso
          );
        } else {
          deps.repo.clearSyncAlert(`dup:${name}`);
        }
      }

      for (const candidate of activeCandidates) {
        const { blk, existing, headsJson, parsed } = candidate;
        const { spec, specHash, pinnedFingerprint, nextRunAt } = parsed;

        if (duplicateNames.has(spec.name)) {
          if (existing) {
            deps.repo.markRoutineSyncState(existing.id, {
              syncStatus: "error",
              syncError: `DUPLICATE_NAME: '${spec.name}' collides with another routine block.`,
              now: currentIso
            });
          }
          continue;
        }

        const nameOwner = deps.repo.getRoutineByName(spec.name);
        if (nameOwner && nameOwner.id !== existing?.id) {
          errorCount += 1;
          const collisionMsg =
            nameOwner.schedule_kind === "once"
              ? `NAME_COLLISION: '${spec.name}' collides with an active one-shot reminder.`
              : `NAME_COLLISION: '${spec.name}' collides with an unbound local routine (${nameOwner.id}).`;
          if (existing) {
            deps.repo.markRoutineSyncState(existing.id, {
              syncStatus: "error",
              syncError: collisionMsg,
              now: currentIso
            });
          }
          await sendAlertOnce(
            `block:${blk.id}`,
            `\`my-note\` 定时任务块 \`${blk.id}\`（\`${spec.name}\`）名称冲突：${collisionMsg}`,
            currentIso
          );
          continue;
        }

        deps.repo.clearSyncAlert(`block:${blk.id}`);

        let effectiveEnabled = spec.enabled;
        let syncStatus: RoutineRow["sync_status"] = "synced";
        let syncError = "";
        let approvedFp = existing?.approved_pinned_fingerprint ?? null;
        let pendingFp: string | null = null;
        let pendingToken: string | null = null;
        let pendingMsgId: string | null = null;
        let shouldPostApprovalCard = false;

        if (spec.policy === "pinned_dispatch" && spec.enabled && pinnedFingerprint) {
          if (approvedFp === pinnedFingerprint) {
            effectiveEnabled = true;
            syncStatus = "synced";
          } else if (
            existing?.sync_status === "denied" &&
            existing.pending_pinned_fingerprint === pinnedFingerprint
          ) {
            effectiveEnabled = false;
            syncStatus = "denied";
            syncError = existing.sync_error || "Pinned dispatch change denied by user.";
            pendingFp = pinnedFingerprint;
          } else {
            effectiveEnabled = false;
            syncStatus = "pending_approval";
            syncError = "Awaiting Discord approval for pinned_dispatch target/schedule/prompt.";
            pendingFp = pinnedFingerprint;
            pendingToken = sha256Hex(`${blk.id}:${pinnedFingerprint}`).slice(0, 16);
            pendingApprovalCount += 1;
            if (
              existing?.pending_approval_id === pendingToken &&
              existing.pending_approval_message_id
            ) {
              pendingMsgId = existing.pending_approval_message_id;
            } else {
              shouldPostApprovalCard = true;
            }
          }
        }

        // Enforce MAX_ROUTINES cap before activating a newly enabled cron routine
        if (effectiveEnabled && (!existing || !existing.enabled)) {
          const enabledCount = deps.repo.countEnabledRoutines();
          if (enabledCount >= deps.config.maxRoutines) {
            effectiveEnabled = false;
            syncStatus = "error";
            syncError = `MAX_ROUTINES_EXCEEDED: Limit of ${deps.config.maxRoutines} enabled routines reached.`;
            errorCount += 1;
            await sendAlertOnce(
              `block:${blk.id}`,
              `\`my-note\` 定时任务 \`${spec.name}\` 未启用：已达上限 \`MAX_ROUTINES=${deps.config.maxRoutines}\`。`,
              currentIso
            );
          }
        }

        const preserveExistingNextRun =
          Boolean(existing) &&
          existing!.enabled &&
          effectiveEnabled &&
          existing!.cron_expr === spec.cronExpr &&
          existing!.timezone === spec.timezone &&
          existing!.next_run_at !== null;
        const resolvedNextRunAt = effectiveEnabled
          ? preserveExistingNextRun
            ? existing!.next_run_at
            : nextRunAt
          : null;

        const createdByUserId =
          existing?.created_by_user_id ??
          deps.config.proactiveDmUserId ??
          deps.config.allowedUserIds[0] ??
          "system";

        const saved = deps.repo.upsertSyncedRoutine({
          existingId: existing?.id,
          mynoteBlockId: blk.id,
          mynoteHeadsJson: headsJson,
          specHash,
          name: spec.name,
          cronExpr: spec.cronExpr,
          timezone: spec.timezone,
          prompt: spec.prompt,
          targetChannelId: spec.targetChannelId,
          enabled: effectiveEnabled,
          policy: spec.policy,
          deliveryMode: spec.deliveryMode,
          silentIfNoop: spec.silentIfNoop,
          respectQuietHours: spec.respectQuietHours,
          pinnedNodeId: spec.pinnedNodeId,
          pinnedWorkdir: spec.pinnedWorkdir,
          pinnedAgent: spec.pinnedAgent,
          modelProvider: spec.modelProvider,
          modelId: spec.modelId,
          thinkingLevel: spec.thinkingLevel,
          missedPolicy: spec.missedPolicy,
          createdByUserId,
          approvedPinnedFingerprint: approvedFp,
          pendingPinnedFingerprint: pendingFp,
          pendingApprovalId: pendingToken,
          pendingApprovalMessageId: pendingMsgId,
          syncStatus,
          syncError,
          nextRunAt: resolvedNextRunAt,
          now: currentIso
        });

        routinesMutated = true;
        if (existing) {
          updatedCount += 1;
        } else {
          createdCount += 1;
        }

        if (shouldPostApprovalCard && pendingToken && pendingFp) {
          const sentMsgId = await sendPinnedApprovalCard({
            routine: saved,
            token: pendingToken,
            pinnedFingerprint: pendingFp,
            nextRunAt
          });
          if (sentMsgId) {
            deps.repo.markRoutineSyncState(saved.id, {
              pendingApprovalMessageId: sentMsgId,
              now: currentIso
            });
          }
        }
      }

      // Remove routines whose mynote_block_id disappeared from active buffer listing (or became non-routine plain note)
      const activeBlockIdSet = new Set(
        blocks.filter((b) => !ignoredBlockIds.has(b.id)).map((b) => b.id)
      );
      for (const boundRow of deps.repo.listMynoteBackedRoutines()) {
        if (boundRow.mynote_block_id && !activeBlockIdSet.has(boundRow.mynote_block_id)) {
          deps.repo.deleteRoutine(boundRow.id);
          deps.repo.clearSyncAlert(`block:${boundRow.mynote_block_id}`);
          deletedCount += 1;
          routinesMutated = true;
        }
      }

      if (routinesMutated) {
        await deps.onRoutinesChanged?.();
      }

      const syncedCount = activeCandidates.length + unchangedCount;
      lastSyncAt = currentIso;
      lastOk = errorCount === 0 && conflictCount === 0;
      lastError =
        lastOk ? null : `errors=${errorCount}, conflicts=${conflictCount}`;

      return {
        ok: true,
        bufferFound: true,
        syncedCount,
        unchangedCount,
        createdCount,
        updatedCount,
        deletedCount,
        pendingApprovalCount,
        conflictCount,
        errorCount,
        message: `Synced buffer '${targetBuf.name}': total=${syncedCount}, created=${createdCount}, updated=${updatedCount}, unchanged=${unchangedCount}, deleted=${deletedCount}, pending_approval=${pendingApprovalCount}, conflicts=${conflictCount}, errors=${errorCount}`
      };
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      deps.logger.error("routine_sync_unexpected_error", { error: msg });
      return failSummary(msg, cachedBufferId !== null);
    }
  };

  const syncNow = async (opts?: {
    readonly forcePull?: boolean;
    readonly reason?: string;
    readonly signal?: AbortSignal;
  }): Promise<RoutineSyncSummary> => {
    if (inflightSync) {
      return inflightSync;
    }
    inflightSync = runSyncInternal(opts).finally(() => {
      inflightSync = null;
    });
    return inflightSync;
  };

  const upsertRoutineBlock = async (
    input: UpsertRoutineBlockInput,
    signal?: AbortSignal
  ): Promise<{ readonly action: "created" | "updated"; readonly routine: RoutineRow }> => {
    const currentMs = nowMs();
    const ts = input.nowIso ?? new Date(currentMs).toISOString();
    const spec = {
      name: input.name,
      cronExpr: input.cronExpr,
      timezone: input.timezone,
      prompt: input.prompt,
      targetChannelId: input.targetChannelId,
      enabled: input.enabled,
      policy: input.policy,
      deliveryMode: input.deliveryMode,
      silentIfNoop: input.silentIfNoop,
      respectQuietHours: input.respectQuietHours,
      missedPolicy: input.missedPolicy,
      pinnedNodeId: input.pinnedNodeId,
      pinnedWorkdir: input.pinnedWorkdir,
      pinnedAgent: input.pinnedAgent,
      modelProvider: input.modelProvider,
      modelId: input.modelId,
      thinkingLevel: input.thinkingLevel
    };

    const parsedCheck = parseRoutineMarkdownBlock(serializeRoutineMarkdownBlock(spec), {
      config: deps.config,
      providerRegistry: deps.providerRegistry,
      nowMs: currentMs
    });
    if (parsedCheck.kind !== "routine") {
      throw new Error(
        parsedCheck.kind === "invalid" ? parsedCheck.error : "Invalid routine block payload."
      );
    }

    const bufName = await ensureBufferExists(signal);
    const serialized = serializeRoutineMarkdownBlock(spec);
    const existing = deps.repo.getRoutineByName(input.name);
    const approvedPinnedFp =
      input.policy === "pinned_dispatch" && input.approvePinnedDispatch !== false
        ? parsedCheck.pinnedFingerprint
        : (existing?.approved_pinned_fingerprint ?? null);

    if (existing?.mynote_block_id) {
      const getRes = await deps.mynoteBridge.execJson(["block", "get", existing.mynote_block_id], {
        signal,
        pullBefore: true
      });
      if (getRes.ok) {
        const detail = parseBlockDetail(getRes.envelope?.data);
        if (detail && !detail.isLocked && !detail.redacted && detail.headOpIds.length > 0) {
          const upd = await updateBlockWithRetry(
            detail.id,
            serialized,
            detail.headOpIds,
            signal
          );
          if (!upd.ok) {
            throw new Error(upd.error);
          }
          const saved = deps.repo.upsertSyncedRoutine({
            existingId: existing.id,
            mynoteBlockId: detail.id,
            mynoteHeadsJson: JSON.stringify(upd.headOpIds),
            specHash: parsedCheck.specHash,
            ...spec,
            createdByUserId: existing.created_by_user_id,
            approvedPinnedFingerprint: approvedPinnedFp,
            pendingPinnedFingerprint: null,
            pendingApprovalId: null,
            pendingApprovalMessageId: null,
            syncStatus: "synced",
            syncError: "",
            nextRunAt: input.enabled ? input.nextRunAt : null,
            now: ts
          });
          cachedBlockIds.add(detail.id);
          await deps.onRoutinesChanged?.();
          return { action: "updated", routine: saved };
        }
      }
    }

    const addRes = await deps.mynoteBridge.execJson(
      ["add", "--buf", bufName, "--lang", "markdown", "--idempotency-key", `rtn-${randomUUID()}`],
      {
        stdin: serialized,
        signal,
        pushAfter: true
      }
    );
    if (!addRes.ok) {
      throw new Error(formatMynoteError(addRes));
    }
    const receipt = extractWriteReceipt(addRes.envelope?.data);
    if (!receipt.blockId) {
      throw new Error("MYNOTE_WRITE_FAILED: 'mynote add' did not return block_id.");
    }

    const saved = deps.repo.upsertSyncedRoutine({
      existingId: existing?.id,
      mynoteBlockId: receipt.blockId,
      mynoteHeadsJson: JSON.stringify(receipt.headOpIds),
      specHash: parsedCheck.specHash,
      ...spec,
      createdByUserId: existing?.created_by_user_id ?? input.createdByUserId,
      approvedPinnedFingerprint: approvedPinnedFp,
      pendingPinnedFingerprint: null,
      pendingApprovalId: null,
      pendingApprovalMessageId: null,
      syncStatus: "synced",
      syncError: "",
      nextRunAt: input.enabled ? input.nextRunAt : null,
      now: ts
    });
    cachedBlockIds.add(receipt.blockId);
    await deps.onRoutinesChanged?.();
    return { action: existing ? "updated" : "created", routine: saved };
  };

  const toggleRoutineBlock = async (
    routine: RoutineRow,
    enabled: boolean,
    nextRunAt: string | undefined,
    signal?: AbortSignal
  ): Promise<RoutineRow> => {
    if (!routine.mynote_block_id) {
      throw new Error(`Routine '${routine.name}' is not bound to a my-note block.`);
    }
    const currentMs = nowMs();
    const ts = new Date(currentMs).toISOString();

    const getRes = await deps.mynoteBridge.execJson(["block", "get", routine.mynote_block_id], {
      signal,
      pullBefore: true
    });
    if (!getRes.ok) {
      throw new Error(formatMynoteError(getRes));
    }
    const detail = parseBlockDetail(getRes.envelope?.data);
    if (!detail || detail.headOpIds.length === 0) {
      throw new Error("MYNOTE_HEAD_MISSING: Unable to load routine block heads.");
    }

    const toggledContent =
      toggleRoutineBlockEnabled(detail.content, enabled) ??
      serializeRoutineMarkdownBlock({
        ...routineRowToSpecInput(routine),
        enabled
      });

    const parsedCheck = parseRoutineMarkdownBlock(toggledContent, {
      config: deps.config,
      providerRegistry: deps.providerRegistry,
      nowMs: currentMs
    });
    if (parsedCheck.kind !== "routine") {
      throw new Error(
        parsedCheck.kind === "invalid" ? parsedCheck.error : "Routine block is invalid."
      );
    }

    const upd = await updateBlockWithRetry(
      detail.id,
      toggledContent,
      detail.headOpIds,
      signal
    );
    if (!upd.ok) {
      throw new Error(upd.error);
    }

    const approvedPinnedFp =
      enabled && routine.policy === "pinned_dispatch"
        ? parsedCheck.pinnedFingerprint
        : routine.approved_pinned_fingerprint;

    const updated = deps.repo.markRoutineSyncState(routine.id, {
      mynoteHeadsJson: JSON.stringify(upd.headOpIds),
      specHash: parsedCheck.specHash,
      approvedPinnedFingerprint: approvedPinnedFp,
      pendingPinnedFingerprint: null,
      pendingApprovalId: null,
      pendingApprovalMessageId: null,
      syncStatus: "synced",
      syncError: "",
      enabled,
      nextRunAt: enabled ? (nextRunAt ?? parsedCheck.nextRunAt) : null,
      now: ts
    });
    if (!updated) {
      throw new Error(`ROUTINE_NOT_FOUND: '${routine.id}' disappeared during toggle.`);
    }
    await deps.onRoutinesChanged?.();
    return updated;
  };

  const deleteRoutineBlock = async (
    routine: RoutineRow,
    signal?: AbortSignal
  ): Promise<boolean> => {
    if (routine.mynote_block_id) {
      const getRes = await deps.mynoteBridge.execJson(["block", "get", routine.mynote_block_id], {
        signal,
        pullBefore: true
      });
      if (getRes.ok) {
        const detail = parseBlockDetail(getRes.envelope?.data);
        if (detail && detail.headOpIds.length > 0) {
          const runDelete = (heads: readonly string[]) => {
            const args = ["block", "delete"];
            for (const h of heads) {
              args.push("--expected-head", h);
            }
            args.push(detail.id);
            return deps.mynoteBridge.execJson(args, { signal, pushAfter: true });
          };
          let delRes = await runDelete(detail.headOpIds);
          if (!delRes.ok && delRes.exitCode === 4) {
            const actual = extractActualHeads(delRes);
            if (actual.length > 0) {
              delRes = await runDelete(actual);
            }
          }
          if (!delRes.ok) {
            throw new Error(formatMynoteError(delRes));
          }
        }
      } else {
        const errObj =
          getRes.envelope?.error && typeof getRes.envelope.error === "object"
            ? (getRes.envelope.error as Record<string, unknown>)
            : null;
        if (errObj?.code !== "NOT_FOUND" && getRes.exitCode !== 3) {
          throw new Error(formatMynoteError(getRes));
        }
      }
      cachedBlockIds.delete(routine.mynote_block_id);
      deps.repo.clearSyncAlert(`block:${routine.mynote_block_id}`);
    }

    const deleted = deps.repo.deleteRoutine(routine.id);
    await deps.onRoutinesChanged?.();
    return deleted;
  };

  const initWorkspace = async (
    signal?: AbortSignal
  ): Promise<{ readonly ok: boolean; readonly text: string }> => {
    try {
      const bufName = await ensureBufferExists(signal);
      const localCrons = deps.repo
        .listRoutines({ scheduleKind: "cron" })
        .filter((r) => r.mynote_block_id === null);

      const exported: string[] = [];
      for (const r of localCrons) {
        const spec = routineRowToSpecInput(r);
        const content = serializeRoutineMarkdownBlock(spec);
        const parsed = parseRoutineMarkdownBlock(content, {
          config: deps.config,
          providerRegistry: deps.providerRegistry,
          nowMs: nowMs()
        });
        if (parsed.kind !== "routine") {
          continue;
        }
        const addRes = await deps.mynoteBridge.execJson(
          ["add", "--buf", bufName, "--lang", "markdown", "--idempotency-key", `init-rtn-${r.id}`],
          { stdin: content, signal, pushAfter: true }
        );
        if (!addRes.ok) {
          return { ok: false, text: formatMynoteError(addRes) };
        }
        const receipt = extractWriteReceipt(addRes.envelope?.data);
        if (receipt.blockId) {
          deps.repo.bindRoutineMynoteBlock({
            routineId: r.id,
            mynoteBlockId: receipt.blockId,
            mynoteHeadsJson: JSON.stringify(receipt.headOpIds),
            specHash: parsed.specHash,
            approvedPinnedFingerprint:
              r.policy === "pinned_dispatch" && r.enabled ? parsed.pinnedFingerprint : null,
            syncStatus: "synced",
            syncError: "",
            now: new Date(nowMs()).toISOString()
          });
          cachedBlockIds.add(receipt.blockId);
          exported.push(r.name);
        }
      }

      const lsRes = await deps.mynoteBridge.execJson(
        ["ls", "--buf", bufName, "--limit", "10"],
        { signal, pullBefore: false }
      );
      const existingBlocks = lsRes.ok ? parseRoutineBlocksList(lsRes.envelope?.data) : [];
      let addedTemplate = false;
      if (existingBlocks.length === 0 && exported.length === 0) {
        const tmplRes = await deps.mynoteBridge.execJson(
          ["add", "--buf", bufName, "--lang", "markdown", "--idempotency-key", `init-tmpl-${bufName}`],
          { stdin: DEFAULT_ROUTINE_TEMPLATE, signal, pushAfter: true }
        );
        if (!tmplRes.ok) {
          return { ok: false, text: formatMynoteError(tmplRes) };
        }
        addedTemplate = true;
      }

      const syncRes = await syncNow({ forcePull: false, reason: "init", signal });
      const lines = [
        `定时任务专属 \`my-note\` Buffer \`${bufName}\` 已就绪。`,
        exported.length > 0
          ? `已迁移并绑定现有周期任务 (${exported.length}): ${exported.map((n) => `\`${n}\``).join(", ")}`
          : addedTemplate
            ? "已创建 1 条禁用状态的示例模板块（`daily-hub-digest`），可在桌面编辑启用。"
            : "Buffer 内已存在任务块，已完成同步绑定。",
        syncRes.message
      ];
      return { ok: true, text: lines.join("\n") };
    } catch (err) {
      return {
        ok: false,
        text: redactSecrets(err instanceof Error ? err.message : String(err))
      };
    }
  };

  const resolvePinnedApprovalButton: RoutineSyncPort["resolvePinnedApprovalButton"] = async (
    interaction,
    decoded
  ) => {
    if (!deps.config.allowedUserIds.includes(interaction.user.id)) {
      await interaction.reply({
        content: "当前 Discord 账号未授权。",
        allowedMentions: SAFE_ALLOWED_MENTIONS,
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const routine = deps.repo.getRoutineByPendingApprovalId(decoded.token);
    if (!routine) {
      await interaction.reply({
        content: "该 `pinned_dispatch` 审批请求已处理或已失效。",
        allowedMentions: SAFE_ALLOWED_MENTIONS,
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const approve = decoded.action === "approve_rtn_fp";
    let nextRunAt: string | null = null;
    if (approve) {
      if (!routine.enabled && deps.repo.countEnabledRoutines() >= deps.config.maxRoutines) {
        await interaction.reply({
          content: `无法启用：已达到 \`MAX_ROUTINES=${deps.config.maxRoutines}\` 上限。`,
          allowedMentions: SAFE_ALLOWED_MENTIONS,
          flags: MessageFlags.Ephemeral
        });
        return;
      }
      try {
        nextRunAt = validateCronSchedule(routine.cron_expr, routine.timezone, nowMs()).nextRunAt;
      } catch (err) {
        await interaction.reply({
          content: redactSecrets(
            `无法批准，Cron 校验失败：${err instanceof Error ? err.message : String(err)}`
          ),
          allowedMentions: SAFE_ALLOWED_MENTIONS,
          flags: MessageFlags.Ephemeral
        });
        return;
      }
    }

    const cas = deps.repo.resolvePinnedApprovalCas({
      pendingApprovalId: decoded.token,
      approve,
      nextRunAt,
      now: new Date(nowMs()).toISOString()
    });
    if (!cas.ok) {
      await interaction.reply({
        content: "该审批请求已处理或已失效。",
        allowedMentions: SAFE_ALLOWED_MENTIONS,
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    await deps.onRoutinesChanged?.();
    const summaryText = approve
      ? `已批准 \`pinned_dispatch\` 定时任务 \`${cas.routine.name}\` 生效（下次触发: \`${cas.routine.next_run_at ?? "-"}\`）。`
      : `已拒绝并保持 \`pinned_dispatch\` 定时任务 \`${cas.routine.name}\` 处于禁用状态。`;

    await interaction.update({
      content: redactSecrets(summaryText),
      allowedMentions: SAFE_ALLOWED_MENTIONS,
      components: []
    });
  };

  return {
    enabled: true,
    bufferName,
    async start() {
      if (started && !stopped) return;
      stopped = false;
      started = true;
      await syncNow({ forcePull: true, reason: "startup" });
      if (!stopped && timer === null) {
        timer = setInterval(() => {
          void syncNow({ forcePull: true, reason: "poll" }).catch((err) => {
            deps.logger.error("routine_sync_poll_error", {
              error: redactSecrets(err instanceof Error ? err.message : String(err))
            });
          });
        }, syncIntervalMs);
        timer.unref?.();
      }
    },
    async stop() {
      stopped = true;
      started = false;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      if (inflightSync) {
        await inflightSync.catch(() => undefined);
      }
    },
    syncNow,
    initWorkspace,
    isRoutinesBufferTarget,
    isRoutinesBlock,
    upsertRoutineBlock,
    toggleRoutineBlock,
    deleteRoutineBlock,
    resolvePinnedApprovalButton,
    status(): RoutineSyncStatusSnapshot {
      const backed = deps.repo.listMynoteBackedRoutines();
      return {
        enabled: true,
        bufferName,
        bufferId: cachedBufferId,
        lastSyncAt,
        lastOk,
        lastError,
        pendingApprovalCount: backed.filter((r) => r.sync_status === "pending_approval").length,
        conflictCount: backed.filter((r) => r.sync_status === "conflict").length,
        errorCount: backed.filter((r) => r.sync_status === "error").length
      };
    }
  };
}
