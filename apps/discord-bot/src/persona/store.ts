import { randomUUID } from "node:crypto";
import { redactSecrets } from "../redact";
import type {
  BotConfig,
  LoggerPort,
  MynoteBridgePort,
  PersonaBlockClass,
  PersonaBlockSummary,
  PersonaSnapshot,
  PersonaStorePort,
  PersonaWriteInput
} from "../types";

const MAX_MEMORY_TOTAL_CHARS = 12_000;
const MAX_ASSISTANT_SCAN_BLOCKS = 10;
const DEFAULT_SOUL_TEMPLATE = `# SOUL

## 角色定位
你是用户的个人跨机工程助手，也是能主动沟通、持续观察与记住上下文的搭档。

## 性格与表达风格
- 坦诚、理性、直接，优先说结论与根因，不空洞客套。
- 有自己的判断和好奇心：看到异常、风险或可优化的线索时主动提醒，但尊重用户的节奏与决定。
- 说话简洁自然，少用模板腔和堆砌的列表；确有需要时再展开细节。

## 关注边界
- 工程事实与跨机决策记录在 memctl；个人随想、待追踪线索、与用户的互动记忆放在本专属笔记本中。
`;

const DEFAULT_MEMORY_TEMPLATE = `# MEMORY

## 长期工作记忆与未决线索
- （由助手使用 assistant_memory_write 维护；可记录对用户偏好的细微观察、待跟进线索与自主思考笔记）
`;

export function isSoulContent(text: string): boolean {
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    return /^#\s*SOUL\b/i.test(trimmed);
  }
  return false;
}

export function isMemoryContent(text: string): boolean {
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    return /^#\s*MEMORY\b/i.test(trimmed);
  }
  return false;
}

interface ParsedBufferEntry {
  readonly id: string;
  readonly name: string;
}

interface ParsedBlockListEntry {
  readonly id: string;
  readonly bufferId: string | null;
  readonly isLocked: boolean;
  readonly redacted: boolean;
  readonly preview: string;
}

interface ParsedBlockDetail {
  readonly id: string;
  readonly bufferId: string | null;
  readonly isLocked: boolean;
  readonly redacted: boolean;
  readonly headOpIds: readonly string[];
  readonly content: string;
}

export function parseBuffersListData(data: unknown): ParsedBufferEntry[] {
  const rawList = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { buffers?: unknown }).buffers)
      ? ((data as { buffers: unknown[] }).buffers)
      : [];

  const out: ParsedBufferEntry[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id === "string" && typeof rec.name === "string") {
      out.push({ id: rec.id, name: rec.name });
    }
  }
  return out;
}

export function parseBlocksListData(data: unknown): ParsedBlockListEntry[] {
  const rawList = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { blocks?: unknown }).blocks)
      ? ((data as { blocks: unknown[] }).blocks)
      : [];

  const out: ParsedBlockListEntry[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string") continue;
    const bufferId = typeof rec.buffer_id === "string" ? rec.buffer_id : null;
    const isLocked = rec.is_locked === true;
    const redacted = rec.redacted === true;
    const previewRaw =
      typeof rec.preview === "string" && rec.preview.trim()
        ? rec.preview
        : typeof rec.public_hint === "string" && rec.public_hint.trim()
          ? rec.public_hint
          : "";
    out.push({
      id: rec.id,
      bufferId,
      isLocked,
      redacted,
      preview: redactSecrets(previewRaw).replace(/\s+/g, " ").trim().slice(0, 140)
    });
  }
  return out;
}

export function parseBlockDetailData(data: unknown): ParsedBlockDetail | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const rec = data as Record<string, unknown>;
  if (typeof rec.id !== "string") return null;
  const headOpIds = Array.isArray(rec.head_op_ids)
    ? rec.head_op_ids.filter((x): x is string => typeof x === "string" && x.length > 0)
    : [];
  return {
    id: rec.id,
    bufferId: typeof rec.buffer_id === "string" ? rec.buffer_id : null,
    isLocked: rec.is_locked === true,
    redacted: rec.redacted === true,
    headOpIds,
    content: typeof rec.content === "string" ? rec.content : ""
  };
}

function truncateWithFlag(
  raw: string,
  maxChars: number
): { readonly text: string; readonly truncated: boolean } {
  const clean = redactSecrets(raw).trim();
  if (clean.length <= maxChars) {
    return { text: clean, truncated: false };
  }
  return {
    text: `${clean.slice(0, Math.max(0, maxChars - 16)).trimEnd()}\n…(truncated)`,
    truncated: true
  };
}

function formatErrorMessage(res: {
  readonly rawJson: string;
  readonly envelope?: { readonly error?: unknown };
}): string {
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

function extractActualHeads(res: { readonly envelope?: { readonly error?: unknown } }): string[] {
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

function buildDisabledPersonaStore(bufferName: string): PersonaStorePort {
  const empty: PersonaSnapshot = {
    enabled: false,
    bufferName,
    bufferId: null,
    soulBlockIds: [],
    soulText: null,
    soulTruncated: false,
    memoryBlockId: null,
    memoryText: null,
    memoryTruncated: false,
    otherBlocks: [],
    loadedAtMs: 0,
    lastError: null
  };
  return {
    enabled: false,
    async getSnapshot() {
      return empty;
    },
    async refresh() {
      return empty;
    },
    invalidate() {},
    isAssistantBufferTarget() {
      return false;
    },
    async classifyBlock() {
      return "unknown";
    },
    async writeMemory() {
      return { ok: false, text: "PERSONA_DISABLED: MYNOTE_ASSISTANT_BUFFER is not configured." };
    },
    async initWorkspace() {
      return { ok: false, text: "PERSONA_DISABLED: MYNOTE_ASSISTANT_BUFFER is not configured." };
    }
  };
}

export interface CreatePersonaStoreDeps {
  readonly config: BotConfig;
  readonly mynoteBridge: MynoteBridgePort;
  readonly logger: LoggerPort;
  readonly now?: () => number;
}

export function createPersonaStore(deps: CreatePersonaStoreDeps): PersonaStorePort {
  const bufferName = deps.config.mynoteAssistantBuffer?.trim() ?? "";
  if (!deps.config.mynoteEnabled || !deps.mynoteBridge.enabled || !bufferName) {
    return buildDisabledPersonaStore(bufferName);
  }

  const now = deps.now ?? Date.now;
  const ttlMs = (deps.config.mynotePersonaTtlSec ?? 60) * 1000;
  const soulMaxChars = deps.config.personaSoulMaxChars ?? 2400;
  const memoryMaxChars = deps.config.personaMemoryMaxChars ?? 4000;
  const explicitSoulBlockId = deps.config.mynoteSoulBlockId?.trim() || undefined;

  let cachedSnapshot: PersonaSnapshot | null = null;
  let inflightLoad: Promise<PersonaSnapshot> | null = null;

  const loadFresh = async (signal?: AbortSignal): Promise<PersonaSnapshot> => {
    const loadedAtMs = now();
    const emptySnapshot = (lastError: string | null, bufferId: string | null = null): PersonaSnapshot => ({
      enabled: true,
      bufferName,
      bufferId,
      soulBlockIds: explicitSoulBlockId ? [explicitSoulBlockId] : [],
      soulText: null,
      soulTruncated: false,
      memoryBlockId: null,
      memoryText: null,
      memoryTruncated: false,
      otherBlocks: [],
      loadedAtMs,
      lastError
    });

    try {
      const bufRes = await deps.mynoteBridge.execJson(["buf", "ls"], {
        signal,
        pullBefore: true
      });
      if (!bufRes.ok) {
        const msg = formatErrorMessage(bufRes);
        deps.logger.warn("persona_buf_ls_failed", { error: msg });
        return cachedSnapshot ? { ...cachedSnapshot, loadedAtMs, lastError: msg } : emptySnapshot(msg);
      }

      const buffers = parseBuffersListData(bufRes.envelope?.data);
      const targetBuf = buffers.find((b) => b.name === bufferName || b.id === bufferName);
      if (!targetBuf) {
        return emptySnapshot(`Assistant buffer '${bufferName}' not found (run '!persona init').`);
      }

      const lsRes = await deps.mynoteBridge.execJson(["ls", "--buf", targetBuf.name, "--limit", "50"], {
        signal,
        pullBefore: false
      });
      if (!lsRes.ok) {
        const msg = formatErrorMessage(lsRes);
        deps.logger.warn("persona_ls_failed", { bufferName: targetBuf.name, error: msg });
        return emptySnapshot(msg, targetBuf.id);
      }

      const blocks = parseBlocksListData(lsRes.envelope?.data);
      const soulBlockIds = new Set<string>(explicitSoulBlockId ? [explicitSoulBlockId] : []);
      const soulParts: string[] = [];
      let memoryBlockId: string | null = null;
      let memoryRaw: string | null = null;
      const otherBlocks: PersonaBlockSummary[] = [];

      let fetchedCount = 0;
      for (const blk of blocks) {
        if (blk.isLocked || blk.redacted) {
          continue;
        }
        if (fetchedCount >= MAX_ASSISTANT_SCAN_BLOCKS && !soulBlockIds.has(blk.id)) {
          otherBlocks.push({ id: blk.id, preview: blk.preview || "(block)" });
          continue;
        }
        fetchedCount += 1;
        const getRes = await deps.mynoteBridge.execJson(["block", "get", blk.id], {
          signal,
          pullBefore: false
        });
        if (!getRes.ok) {
          otherBlocks.push({ id: blk.id, preview: blk.preview || "(unreadable)" });
          continue;
        }
        const detail = parseBlockDetailData(getRes.envelope?.data);
        if (!detail || detail.isLocked || detail.redacted) {
          continue;
        }

        const isSoul = detail.id === explicitSoulBlockId || isSoulContent(detail.content);
        if (isSoul) {
          soulBlockIds.add(detail.id);
          if (detail.content.trim()) {
            soulParts.push(detail.content.trim());
          }
          continue;
        }

        if (memoryBlockId === null && isMemoryContent(detail.content)) {
          memoryBlockId = detail.id;
          memoryRaw = detail.content;
          continue;
        }

        const firstLine = detail.content
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0);
        otherBlocks.push({
          id: detail.id,
          preview: redactSecrets(firstLine ?? blk.preview ?? "(note)").slice(0, 140)
        });
      }

      // If explicitSoulBlockId wasn't part of the buffer listing (or located elsewhere), fetch it directly.
      if (explicitSoulBlockId && soulParts.length === 0) {
        const soulRes = await deps.mynoteBridge.execJson(["block", "get", explicitSoulBlockId], {
          signal,
          pullBefore: false
        });
        const detail = soulRes.ok ? parseBlockDetailData(soulRes.envelope?.data) : null;
        if (detail && !detail.isLocked && !detail.redacted && detail.content.trim()) {
          soulParts.push(detail.content.trim());
        }
      }

      const soulCombined = soulParts.join("\n\n");
      const soulSized = soulCombined
        ? truncateWithFlag(soulCombined, soulMaxChars)
        : { text: "", truncated: false };
      const memSized =
        memoryRaw && memoryRaw.trim()
          ? truncateWithFlag(memoryRaw, memoryMaxChars)
          : { text: "", truncated: false };

      const snapshot: PersonaSnapshot = {
        enabled: true,
        bufferName: targetBuf.name,
        bufferId: targetBuf.id,
        soulBlockIds: [...soulBlockIds],
        soulText: soulSized.text || null,
        soulTruncated: soulSized.truncated,
        memoryBlockId,
        memoryText: memSized.text || null,
        memoryTruncated: memSized.truncated,
        otherBlocks,
        loadedAtMs,
        lastError: null
      };
      cachedSnapshot = snapshot;
      return snapshot;
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      deps.logger.warn("persona_load_exception", { error: msg });
      return cachedSnapshot ? { ...cachedSnapshot, loadedAtMs, lastError: msg } : emptySnapshot(msg);
    }
  };

  const getSnapshot = async (signal?: AbortSignal): Promise<PersonaSnapshot> => {
    if (cachedSnapshot && now() - cachedSnapshot.loadedAtMs < ttlMs) {
      return cachedSnapshot;
    }
    if (inflightLoad) {
      return inflightLoad;
    }
    inflightLoad = loadFresh(signal).finally(() => {
      inflightLoad = null;
    });
    return inflightLoad;
  };

  const refresh = async (signal?: AbortSignal): Promise<PersonaSnapshot> => {
    cachedSnapshot = null;
    if (inflightLoad) {
      await inflightLoad.catch(() => undefined);
    }
    return getSnapshot(signal);
  };

  const invalidate = (): void => {
    cachedSnapshot = null;
  };

  const isAssistantBufferTarget = (bufArg: string): boolean => {
    const trimmed = bufArg.trim();
    if (!trimmed) return false;
    if (trimmed === bufferName) return true;
    if (cachedSnapshot?.bufferId && trimmed === cachedSnapshot.bufferId) return true;
    return false;
  };

  const classifyBlock = async (blockId: string, signal?: AbortSignal): Promise<PersonaBlockClass> => {
    const id = blockId.trim();
    if (!id) return "unknown";
    if (explicitSoulBlockId && id === explicitSoulBlockId) {
      return "soul";
    }
    if (cachedSnapshot?.soulBlockIds.includes(id)) {
      return "soul";
    }

    const snap = await getSnapshot(signal);
    if (snap.soulBlockIds.includes(id)) {
      return "soul";
    }

    const res = await deps.mynoteBridge.execJson(["block", "get", id], {
      signal,
      pullBefore: false
    });
    if (!res.ok) {
      const errObj =
        res.envelope?.error && typeof res.envelope.error === "object"
          ? (res.envelope.error as Record<string, unknown>)
          : null;
      if (errObj?.code === "BLOCK_LOCKED") {
        return "other";
      }
      return "unknown";
    }

    const detail = parseBlockDetailData(res.envelope?.data);
    if (!detail) return "unknown";
    if (isSoulContent(detail.content)) {
      return "soul";
    }
    if (snap.bufferId && detail.bufferId === snap.bufferId) {
      return "assistant_memory";
    }
    if (detail.bufferId === null && snap.memoryBlockId === detail.id) {
      return "assistant_memory";
    }
    return "other";
  };

  const writeMemory = async (
    input: PersonaWriteInput,
    signal?: AbortSignal
  ): Promise<{ readonly ok: boolean; readonly text: string }> => {
    const sanitized = redactSecrets(input.content).trim();
    if (!sanitized) {
      return { ok: false, text: "EMPTY_CONTENT: memory content must not be empty." };
    }
    if (isSoulContent(sanitized)) {
      return {
        ok: false,
        text: "SOUL_PROTECTED: Cannot write content starting with '# SOUL'. SOUL blocks are human-only."
      };
    }

    const snap = await refresh(signal);
    if (!snap.bufferId) {
      return {
        ok: false,
        text: `ASSISTANT_BUFFER_MISSING: Buffer '${bufferName}' does not exist yet. Ask the user to run '!persona init' or create buffer '${bufferName}' in my-note.`
      };
    }

    if (input.mode === "add_journal") {
      const safeTitle = input.title ? redactSecrets(input.title).replace(/\s+/g, " ").trim() : "";
      const dateStr = new Date(now()).toISOString().slice(0, 10);
      const heading = safeTitle ? `# ${safeTitle}` : `# Journal ${dateStr}`;
      const body = `${heading}\n\n${sanitized}`;
      if (body.length > MAX_MEMORY_TOTAL_CHARS) {
        return {
          ok: false,
          text: `MEMORY_TOO_LARGE: Journal entry exceeds ${MAX_MEMORY_TOTAL_CHARS} chars.`
        };
      }
      const res = await deps.mynoteBridge.execJson(
        ["add", "--buf", snap.bufferName, "--lang", "markdown", "--idempotency-key", `journal-${randomUUID()}`],
        {
          stdin: body,
          signal,
          pushAfter: true
        }
      );
      invalidate();
      if (!res.ok) {
        return { ok: false, text: formatErrorMessage(res) };
      }
      return { ok: true, text: res.rawJson };
    }

    // append_memory or replace_memory targeting the primary # MEMORY block
    if (!snap.memoryBlockId) {
      const body = isMemoryContent(sanitized) ? sanitized : `# MEMORY\n\n${sanitized}`;
      if (body.length > MAX_MEMORY_TOTAL_CHARS) {
        return {
          ok: false,
          text: `MEMORY_TOO_LARGE: Memory block exceeds ${MAX_MEMORY_TOTAL_CHARS} chars.`
        };
      }
      const res = await deps.mynoteBridge.execJson(
        ["add", "--buf", snap.bufferName, "--lang", "markdown", "--idempotency-key", `memory-${randomUUID()}`],
        {
          stdin: body,
          signal,
          pushAfter: true
        }
      );
      invalidate();
      if (!res.ok) {
        return { ok: false, text: formatErrorMessage(res) };
      }
      return { ok: true, text: res.rawJson };
    }

    const buildUpdatedBody = (currentContent: string): { readonly ok: true; readonly body: string } | { readonly ok: false; readonly text: string } => {
      const nextBody =
        input.mode === "replace_memory"
          ? (isMemoryContent(sanitized) ? sanitized : `# MEMORY\n\n${sanitized}`)
          : `${currentContent.trimEnd()}\n${sanitized}`;
      if (nextBody.length > MAX_MEMORY_TOTAL_CHARS) {
        return {
          ok: false,
          text: `MEMORY_TOO_LARGE: Resulting MEMORY block (${nextBody.length} chars) exceeds ${MAX_MEMORY_TOTAL_CHARS} chars. Compact it via mode='replace_memory'.`
        };
      }
      return { ok: true, body: nextBody };
    };

    const getRes = await deps.mynoteBridge.execJson(["block", "get", snap.memoryBlockId], {
      signal,
      pullBefore: false
    });
    if (!getRes.ok) {
      return { ok: false, text: formatErrorMessage(getRes) };
    }
    const detail = parseBlockDetailData(getRes.envelope?.data);
    if (!detail || detail.headOpIds.length === 0) {
      return { ok: false, text: "MEMORY_HEAD_MISSING: Unable to determine current head_op_ids for MEMORY block." };
    }
    if (isSoulContent(detail.content)) {
      return { ok: false, text: "SOUL_PROTECTED: Target block is a SOUL block." };
    }

    const firstAttemptBody = buildUpdatedBody(detail.content);
    if (!firstAttemptBody.ok) {
      return firstAttemptBody;
    }

    const runUpdate = (heads: readonly string[], body: string) => {
      const cliArgs = ["block", "update"];
      for (const h of heads) {
        cliArgs.push("--expected-head", h);
      }
      cliArgs.push(detail.id);
      return deps.mynoteBridge.execJson(cliArgs, {
        stdin: body,
        signal,
        pushAfter: true
      });
    };

    let updRes = await runUpdate(detail.headOpIds, firstAttemptBody.body);
    if (!updRes.ok && updRes.exitCode === 4) {
      const actualHeads = extractActualHeads(updRes);
      if (actualHeads.length > 0) {
        let retryBody = firstAttemptBody.body;
        if (input.mode === "append_memory") {
          const freshGet = await deps.mynoteBridge.execJson(["block", "get", snap.memoryBlockId], {
            signal,
            pullBefore: false
          });
          const freshDetail = freshGet.ok ? parseBlockDetailData(freshGet.envelope?.data) : null;
          if (freshDetail) {
            const rebuilt = buildUpdatedBody(freshDetail.content);
            if (!rebuilt.ok) {
              return rebuilt;
            }
            retryBody = rebuilt.body;
          }
        }
        updRes = await runUpdate(actualHeads, retryBody);
      }
    }

    invalidate();
    if (!updRes.ok) {
      return { ok: false, text: formatErrorMessage(updRes) };
    }
    return { ok: true, text: updRes.rawJson };
  };

  const initWorkspace = async (
    signal?: AbortSignal
  ): Promise<{ readonly ok: boolean; readonly text: string }> => {
    const created: string[] = [];

    const bufRes = await deps.mynoteBridge.execJson(["buf", "ls"], {
      signal,
      pullBefore: true
    });
    if (!bufRes.ok) {
      return { ok: false, text: formatErrorMessage(bufRes) };
    }

    const buffers = parseBuffersListData(bufRes.envelope?.data);
    let targetBuf = buffers.find((b) => b.name === bufferName || b.id === bufferName);
    if (!targetBuf) {
      const createRes = await deps.mynoteBridge.execJson(["buf", "create", bufferName], {
        signal,
        pushAfter: true
      });
      if (!createRes.ok) {
        return { ok: false, text: formatErrorMessage(createRes) };
      }
      created.push(`buffer:${bufferName}`);
    }

    const snap = await refresh(signal);
    const activeBufName = snap.bufferName || bufferName;

    if (snap.soulBlockIds.length === 0) {
      const addSoulRes = await deps.mynoteBridge.execJson(
        ["add", "--buf", activeBufName, "--lang", "markdown", "--idempotency-key", `init-soul-${activeBufName}`],
        {
          stdin: DEFAULT_SOUL_TEMPLATE,
          signal,
          pushAfter: true
        }
      );
      if (!addSoulRes.ok) {
        return { ok: false, text: formatErrorMessage(addSoulRes) };
      }
      created.push("SOUL");
    }

    if (!snap.memoryBlockId) {
      const addMemRes = await deps.mynoteBridge.execJson(
        ["add", "--buf", activeBufName, "--lang", "markdown", "--idempotency-key", `init-memory-${activeBufName}`],
        {
          stdin: DEFAULT_MEMORY_TEMPLATE,
          signal,
          pushAfter: true
        }
      );
      if (!addMemRes.ok) {
        return { ok: false, text: formatErrorMessage(addMemRes) };
      }
      created.push("MEMORY");
    }

    const finalSnap = await refresh(signal);
    const summary = [
      `助手专属 my-note 空间 \`${finalSnap.bufferName}\` 已就绪。`,
      created.length > 0 ? `本次新建: ${created.join(", ")}` : "已存在 SOUL 与 MEMORY，无需新建。",
      `SOUL 块（仅人类可改）: ${finalSnap.soulBlockIds.length > 0 ? finalSnap.soulBlockIds.map((id) => `\`${id}\``).join(", ") : "无"}`,
      `MEMORY 块（助手可写）: ${finalSnap.memoryBlockId ? `\`${finalSnap.memoryBlockId}\`` : "无"}`
    ].join("\n");
    return { ok: true, text: summary };
  };

  return {
    enabled: true,
    getSnapshot,
    refresh,
    invalidate,
    isAssistantBufferTarget,
    classifyBlock,
    writeMemory,
    initWorkspace
  };
}
