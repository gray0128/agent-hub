import { execFile } from "node:child_process";
import type { Context } from "@earendil-works/chord/context";
import {
  defineTool,
  type ToolExecutionResult,
  type ToolRegistration
} from "@earendil-works/pi-durable";
import {
  McpAbortError,
  McpClient,
  McpConnectionClosedError,
  McpTimeoutError,
  StdioTransport,
  toLlmContent
} from "@earendil-works/pi-mcp";
import { bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { BotStateRepo } from "../db/repo";
import { redactSecrets } from "../redact";
import type {
  BotConfig,
  LoggerPort,
  MemctlAllowedToolName,
  MemctlBridgePort,
  MemctlToolSpec
} from "../types";

export const MEMCTL_ALLOWED_TOOL_NAMES: readonly MemctlAllowedToolName[] = [
  "memory_entries",
  "memory_read",
  "memory_append",
  "memory_write"
];

const MEMCTL_ALLOWED_TOOL_SET: ReadonlySet<string> = new Set(MEMCTL_ALLOWED_TOOL_NAMES);

export const MEMCTL_CALL_TIMEOUT_MS = 15_000;
export const MEMCTL_SYNC_TIMEOUT_MS = 30_000;
export const MEMCTL_DEFAULT_SYNC_INTERVAL_MS = 600_000;
export const MEMCTL_PRE_WRITE_SYNC_TIMEOUT_MS = 15_000;
export const MEMCTL_BACKOFF_BASE_MS = 1_000;
export const MEMCTL_BACKOFF_MAX_MS = 30_000;
export const MEMCTL_RESTART_WINDOW_MS = 5 * 60_000;
export const MEMCTL_MAX_RESTARTS_IN_WINDOW = 5;

const CONTROL_OR_WS_RE = /[\s\u0000-\u001F\u007F]/;
const MEMCTL_CONFLICT_RE = /\b(CONTENT_CONFLICT|CONFLICT_PENDING)\b/i;

export interface CreateMemctlBridgeDeps {
  readonly config: BotConfig;
  readonly repo?: BotStateRepo;
  readonly logger: LoggerPort;
  readonly env?: Record<string, string | undefined>;
  readonly callTimeoutMs?: number;
  readonly syncTimeoutMs?: number;
  readonly syncIntervalMs?: number;
  readonly preWriteSync?: boolean;
  readonly preWriteSyncTimeoutMs?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly restartWindowMs?: number;
  readonly maxRestartsInWindow?: number;
  readonly now?: () => number;
}

export interface CreateMemctlToolsDeps {
  readonly bridge: MemctlBridgePort;
  readonly repo: BotStateRepo;
}

export function buildMemctlChildEnv(
  config: BotConfig,
  sourceEnv: Record<string, string | undefined> = process.env
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: sourceEnv.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: sourceEnv.HOME ?? "/tmp",
    AGENT_MEMORY_AGENT: "discord-bot",
    AGENT_MEMORY_DEVICE: config.memctlDevice,
    AGENT_MEMORY_CORPUS: "0"
  };

  if (config.agentMemoryDir) {
    env.AGENT_MEMORY_DIR = config.agentMemoryDir;
  }
  if (config.agentMemoryState) {
    env.AGENT_MEMORY_STATE = config.agentMemoryState;
  }
  if (sourceEnv.GIT_SSH_COMMAND) {
    env.GIT_SSH_COMMAND = sourceEnv.GIT_SSH_COMMAND;
  }

  return env;
}

function stripModelSid<T extends Record<string, unknown> = Record<string, unknown>>(raw: unknown): T {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return raw as T;
  }
  if (!Object.prototype.hasOwnProperty.call(raw, "sid")) {
    return raw as T;
  }
  const copy = { ...(raw as Record<string, unknown>) };
  delete copy.sid;
  return copy as T;
}

function isValidHostSid(sid: string): boolean {
  return typeof sid === "string" && sid.length > 0 && !CONTROL_OR_WS_RE.test(sid);
}

function isMemctlConflictOutput(output: string): boolean {
  return MEMCTL_CONFLICT_RE.test(output);
}

function awaitSyncPromise(
  promise: Promise<{ readonly ok: boolean; readonly output: string }>,
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal }
): Promise<{ readonly ok: boolean; readonly output: string }> {
  const { timeoutMs, signal } = options;
  if (signal?.aborted) {
    return Promise.reject(new McpAbortError("Aborted while waiting for memctl sync"));
  }
  if (!signal && timeoutMs === undefined) {
    return promise;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new McpAbortError("Aborted while waiting for memctl sync"));
    };

    if (timeoutMs !== undefined && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          ok: false,
          output: `memctl sync timed out after ${timeoutMs}ms.`
        });
      }, timeoutMs);
    }

    signal?.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}

function createDisabledBridge(): MemctlBridgePort {
  return {
    enabled: false,
    isHealthy: () => false,
    listToolSpecs: () => [],
    async callTool() {
      return {
        text: "MEMCTL_UNAVAILABLE: memctl integration is disabled (MEMCTL_ENABLED=false).",
        isError: true
      };
    },
    async syncWait() {
      return {
        ok: false,
        output: "memctl integration is disabled (MEMCTL_ENABLED=false)."
      };
    },
    async close() {}
  };
}

function runExecFile(
  file: string,
  args: readonly string[],
  options: {
    readonly env: Record<string, string>;
    readonly timeout: number;
    readonly maxBuffer: number;
    readonly signal?: AbortSignal;
  }
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], options, (err, stdout, stderr) => {
      if (err) {
        const enriched = err as Error & { stdout?: string; stderr?: string };
        enriched.stdout = stdout;
        enriched.stderr = stderr;
        reject(enriched);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function waitForReconnectWithLimit(
  reconnectPromise: Promise<boolean>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.reject(new McpAbortError("Aborted while waiting for memctl reconnect"));
  }

  return new Promise<boolean>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new McpAbortError("Aborted while waiting for memctl reconnect"));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(false);
    }, timeoutMs);

    signal?.addEventListener("abort", onAbort, { once: true });

    reconnectPromise.then(
      (ok) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(ok);
      },
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(false);
      }
    );
  });
}

export async function createMemctlBridge(deps: CreateMemctlBridgeDeps): Promise<MemctlBridgePort> {
  const { config, logger } = deps;
  if (!config.memctlEnabled) {
    return createDisabledBridge();
  }

  const callTimeoutMs = deps.callTimeoutMs ?? MEMCTL_CALL_TIMEOUT_MS;
  const syncTimeoutMs = deps.syncTimeoutMs ?? MEMCTL_SYNC_TIMEOUT_MS;
  const configuredIntervalMs =
    config.memctlSyncIntervalSec !== undefined
      ? config.memctlSyncIntervalSec * 1_000
      : MEMCTL_DEFAULT_SYNC_INTERVAL_MS;
  const syncIntervalMs = Math.max(0, deps.syncIntervalMs ?? configuredIntervalMs);
  const preWriteSync = deps.preWriteSync ?? true;
  const preWriteSyncTimeoutMs =
    deps.preWriteSyncTimeoutMs ?? Math.min(syncTimeoutMs, MEMCTL_PRE_WRITE_SYNC_TIMEOUT_MS);
  const backoffBaseMs = deps.backoffBaseMs ?? MEMCTL_BACKOFF_BASE_MS;
  const backoffMaxMs = deps.backoffMaxMs ?? MEMCTL_BACKOFF_MAX_MS;
  const restartWindowMs = deps.restartWindowMs ?? MEMCTL_RESTART_WINDOW_MS;
  const maxRestartsInWindow = deps.maxRestartsInWindow ?? MEMCTL_MAX_RESTARTS_IN_WINDOW;
  const now = deps.now ?? Date.now;
  const childEnv = buildMemctlChildEnv(config, deps.env ?? process.env);

  let closed = false;
  let degraded = false;
  let healthy = false;
  let generation = 0;
  let activeClient: McpClient | null = null;
  let toolSpecs: MemctlToolSpec[] = [];
  let lastConnectedAt = 0;
  let consecutiveFailures = 0;
  const restartTimestamps: number[] = [];

  let reconnectPromise: Promise<boolean> | null = null;
  let sleepCancel: (() => void) | null = null;
  const closeController = new AbortController();
  let inFlightSync: Promise<{ readonly ok: boolean; readonly output: string }> | null = null;
  let syncTimer: ReturnType<typeof setInterval> | null = null;

  const abortableSleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (closed || ms <= 0) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        sleepCancel = null;
        resolve();
      }, ms);
      sleepCancel = () => {
        clearTimeout(timer);
        sleepCancel = null;
        resolve();
      };
    });

  const pruneRestartTimestamps = (currentTime: number): void => {
    while (restartTimestamps.length > 0 && currentTime - restartTimestamps[0]! > restartWindowMs) {
      restartTimestamps.shift();
    }
  };

  const connectOnce = async (): Promise<boolean> => {
    if (closed || degraded) return false;

    const myGen = ++generation;
    let isConnecting = true;

    const transport = new StdioTransport({
      command: config.memctlBin,
      args: ["mcp", "--agent", "discord-bot"],
      env: childEnv,
      inheritEnv: false,
      stderr: "pipe",
      onStderr(chunk) {
        const trimmed = chunk.trim();
        if (trimmed) {
          logger.warn("memctl_mcp_stderr", { output: redactSecrets(trimmed) });
        }
      }
    });

    const client = new McpClient({
      name: "ahub-discord-bot",
      version: "0.1.0",
      requestTimeoutMs: callTimeoutMs,
      connectTimeoutMs: callTimeoutMs
    });

    client.onError((err) => {
      if (!closed && myGen === generation) {
        logger.warn("memctl_mcp_error", { error: redactSecrets(err.message) });
      }
    });

    client.onClose(() => {
      if (isConnecting) return;
      handleDisconnect(myGen);
    });

    try {
      await client.connect(transport);
      const discovered = await client.listTools({ timeoutMs: callTimeoutMs });

      if (closed || degraded || myGen !== generation) {
        isConnecting = false;
        await client.close().catch(() => {});
        return false;
      }

      const filtered: MemctlToolSpec[] = [];
      for (const tool of discovered) {
        if (MEMCTL_ALLOWED_TOOL_SET.has(tool.name)) {
          filtered.push({
            name: tool.name as MemctlAllowedToolName,
            description: tool.description ?? "",
            inputSchema: tool.inputSchema
          });
        }
      }

      activeClient = client;
      toolSpecs = filtered;
      healthy = true;
      lastConnectedAt = now();
      isConnecting = false;

      if (client.connectionState === "closed") {
        handleDisconnect(myGen);
        return false;
      }

      logger.info("memctl_mcp_connected", {
        pid: transport.pid ?? null,
        toolCount: filtered.length
      });
      return true;
    } catch (err) {
      isConnecting = false;
      await client.close().catch(() => {});
      const message = err instanceof Error ? err.message : String(err);
      logger.warn("memctl_mcp_connect_failed", { error: redactSecrets(message) });
      return false;
    }
  };

  const runReconnectLoop = async (): Promise<boolean> => {
    try {
      while (!closed && !degraded) {
        const currentTime = now();
        pruneRestartTimestamps(currentTime);
        if (restartTimestamps.length >= maxRestartsInWindow) {
          degraded = true;
          healthy = false;
          logger.error("memctl_degraded_unavailable", {
            restartsInWindow: restartTimestamps.length,
            windowMs: restartWindowMs
          });
          return false;
        }

        const delayMs = Math.min(backoffMaxMs, backoffBaseMs * 2 ** consecutiveFailures);
        logger.info("memctl_reconnect_scheduled", {
          attempt: consecutiveFailures + 1,
          delayMs
        });
        await abortableSleep(delayMs);

        if (closed || degraded) {
          return false;
        }

        const attemptTime = now();
        pruneRestartTimestamps(attemptTime);
        if (restartTimestamps.length >= maxRestartsInWindow) {
          degraded = true;
          healthy = false;
          logger.error("memctl_degraded_unavailable", {
            restartsInWindow: restartTimestamps.length,
            windowMs: restartWindowMs
          });
          return false;
        }

        restartTimestamps.push(attemptTime);
        consecutiveFailures += 1;

        const ok = await connectOnce();
        if (ok) {
          return true;
        }
      }
      return false;
    } finally {
      reconnectPromise = null;
    }
  };

  const ensureReconnect = (): Promise<boolean> => {
    if (closed || degraded) {
      return Promise.resolve(false);
    }
    if (!reconnectPromise) {
      reconnectPromise = runReconnectLoop();
    }
    return reconnectPromise;
  };

  const handleDisconnect = (expectedGen: number): void => {
    if (closed || expectedGen !== generation) {
      return;
    }
    if (activeClient !== null) {
      const uptimeMs = now() - lastConnectedAt;
      if (uptimeMs >= backoffMaxMs) {
        consecutiveFailures = 0;
      }
      activeClient = null;
    }
    healthy = false;
    if (!degraded) {
      logger.warn("memctl_mcp_disconnected");
      void ensureReconnect();
    }
  };

  const runSingleFlightSync = (
    options: { readonly signal?: AbortSignal; readonly waitTimeoutMs?: number } = {}
  ): Promise<{ readonly ok: boolean; readonly output: string }> => {
    if (closed) {
      return Promise.resolve({ ok: false, output: "memctl bridge is closed." });
    }
    if (options.signal?.aborted) {
      return Promise.reject(new McpAbortError("Aborted while waiting for memctl sync"));
    }
    if (!inFlightSync) {
      inFlightSync = (async () => {
        try {
          const { stdout, stderr } = await runExecFile(config.memctlBin, ["sync", "--wait"], {
            env: childEnv,
            timeout: syncTimeoutMs,
            maxBuffer: 512 * 1024,
            signal: closeController.signal
          });
          const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
          return {
            ok: true,
            output: redactSecrets(combined || "memctl sync completed.")
          };
        } catch (err) {
          const execErr = err as Error & { stdout?: string; stderr?: string };
          const details = [
            execErr.stdout?.trim(),
            execErr.stderr?.trim(),
            execErr.message
          ]
            .filter(Boolean)
            .join("\n");
          return {
            ok: false,
            output: redactSecrets(details || "memctl sync failed.")
          };
        } finally {
          inFlightSync = null;
        }
      })();
    }
    return awaitSyncPromise(inFlightSync, {
      timeoutMs: options.waitTimeoutMs,
      signal: options.signal
    });
  };

  const initialOk = await connectOnce();
  if (!initialOk && !closed) {
    void ensureReconnect();
  }

  if (syncIntervalMs > 0 && !closed) {
    syncTimer = setInterval(() => {
      if (closed || inFlightSync) return;
      void runSingleFlightSync().then(
        (res) => {
          if (!res.ok && !closed) {
            logger.warn("memctl_periodic_sync_failed", { output: redactSecrets(res.output) });
          }
        },
        (err) => {
          if (closed) return;
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn("memctl_periodic_sync_failed", { error: redactSecrets(msg) });
        }
      );
    }, syncIntervalMs);
    syncTimer.unref?.();
  }

  return {
    enabled: true,
    isHealthy: () => !closed && !degraded && healthy && activeClient !== null,
    listToolSpecs: () => [...toolSpecs],

    async callTool(name, args, sid, signal) {
      if (!MEMCTL_ALLOWED_TOOL_SET.has(name)) {
        return {
          text: `MEMCTL_UNAVAILABLE: tool "${name}" is not allowed.`,
          isError: true
        };
      }
      if (!isValidHostSid(sid)) {
        return {
          text: "INVALID_SID: host sid must be a non-empty identifier without whitespace.",
          isError: true
        };
      }
      if (closed || degraded) {
        return {
          text: "MEMCTL_UNAVAILABLE: memctl MCP bridge is degraded or closed.",
          isError: true
        };
      }

      if (preWriteSync && (name === "memory_append" || name === "memory_write")) {
        const preSyncRes = await runSingleFlightSync({
          signal,
          waitTimeoutMs: preWriteSyncTimeoutMs
        });
        if (!preSyncRes.ok) {
          if (isMemctlConflictOutput(preSyncRes.output)) {
            logger.warn("memctl_pre_write_sync_conflict", {
              tool: name,
              output: redactSecrets(preSyncRes.output)
            });
            return {
              text: `MEMCTL_SYNC_CONFLICT: memctl repository has an unresolved conflict; refusing "${name}" to avoid compounding conflicts. Run memctl resolve first. Details: ${redactSecrets(preSyncRes.output)}`,
              isError: true
            };
          }
          logger.warn("memctl_pre_write_sync_failed", {
            tool: name,
            output: redactSecrets(preSyncRes.output)
          });
        }
      }

      if (!activeClient) {
        const pendingReconnect = reconnectPromise ?? ensureReconnect();
        const recovered = await waitForReconnectWithLimit(pendingReconnect, callTimeoutMs, signal);
        if (!recovered || !activeClient || closed || degraded) {
          return {
            text: "MEMCTL_UNAVAILABLE: memctl MCP server is unavailable.",
            isError: true
          };
        }
      }

      const client = activeClient;
      const clientGen = generation;
      const forwardArgs = stripModelSid(args);
      if (name === "memory_append" || name === "memory_write") {
        forwardArgs.sid = sid;
      }

      try {
        const result = await client.callTool(name, forwardArgs, {
          timeoutMs: callTimeoutMs,
          signal
        });
        const contentBlocks = toLlmContent(result);
        const text = contentBlocks
          .map((block) =>
            block.type === "text" ? block.text : `[${block.type}:${block.mimeType}]`
          )
          .join("\n");
        return {
          text: redactSecrets(text),
          isError: result.isError === true
        };
      } catch (err) {
        if (signal?.aborted || err instanceof McpAbortError) {
          throw err;
        }
        if (err instanceof McpTimeoutError) {
          logger.warn("memctl_call_timeout", { tool: name, timeoutMs: callTimeoutMs });
          return {
            text: `MEMCTL_TIMEOUT: memctl tool "${name}" timed out after ${callTimeoutMs}ms.`,
            isError: true
          };
        }
        if (
          err instanceof McpConnectionClosedError ||
          (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "EPIPE")
        ) {
          logger.warn("memctl_call_connection_closed", { tool: name });
          handleDisconnect(clientGen);
          return {
            text: `MEMCTL_UNAVAILABLE: memctl MCP connection closed while running "${name}".`,
            isError: true
          };
        }
        const message = err instanceof Error ? err.message : String(err);
        logger.warn("memctl_call_error", { tool: name, error: redactSecrets(message) });
        return {
          text: `MEMCTL_ERROR: ${redactSecrets(message)}`,
          isError: true
        };
      }
    },

    async syncWait(signal) {
      return runSingleFlightSync({ signal });
    },

    async close() {
      if (closed) return;
      closed = true;
      healthy = false;
      generation += 1;
      if (syncTimer) {
        clearInterval(syncTimer);
        syncTimer = null;
      }
      closeController.abort();
      sleepCancel?.();

      const clientToClose = activeClient;
      activeClient = null;
      if (clientToClose) {
        await clientToClose.close().catch(() => {});
      }
      if (reconnectPromise) {
        await reconnectPromise.catch(() => {});
      }
      if (inFlightSync) {
        await inFlightSync.catch(() => {});
      }
    }
  };
}

function resolveHostSid(repo: BotStateRepo, conversationId: string): string | null {
  const thread = repo.getThreadByConversationId(conversationId);
  if (!thread) {
    return null;
  }
  if (thread.kind === "routine" && thread.routine_id) {
    return `discord-routine-${thread.routine_id}`;
  }
  return `discord-thread-${thread.discord_channel_id}`;
}

function toToolExecutionResult(res: {
  readonly text: string;
  readonly isError: boolean;
}): ToolExecutionResult {
  if (res.isError) {
    return {
      isError: true,
      output: [{ type: "text", text: res.text }]
    };
  }
  return {
    output: [{ type: "text", text: res.text }]
  };
}

export function createMemctlTools(deps: CreateMemctlToolsDeps): readonly ToolRegistration[] {
  const { bridge, repo } = deps;
  if (!bridge.enabled) {
    return [];
  }

  const executeBridgeTool = async (
    name: MemctlAllowedToolName,
    args: Record<string, unknown>,
    conversationId: string,
    context: Context
  ): Promise<ToolExecutionResult> => {
    const sid = resolveHostSid(repo, conversationId);
    if (!sid) {
      return {
        isError: true,
        output: [
          {
            type: "text",
            text: "MEMCTL_THREAD_UNMAPPED: Cannot resolve Discord thread or routine for this conversation."
          }
        ]
      };
    }

    const cleanArgs = stripModelSid(args);
    try {
      const res = await bridge.callTool(name, cleanArgs, sid, context.abortSignal);
      return toToolExecutionResult(res);
    } catch (err) {
      if (context.abortSignal?.aborted) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        output: [{ type: "text", text: redactSecrets(message) }]
      };
    }
  };

  const memoryEntriesTool = defineTool({
    name: "memory_entries",
    description:
      "List or search shared memory entries by keyword (BM25), project, file, agent, device, or date without reading full files.",
    replay: "safe",
    parameters: obj({
      q: opt(str({ description: "Search query ranked by multi-field weighted BM25 and recency." })),
      file: opt(str({ description: "Only entries of this repository-relative file." })),
      project: opt(str({ description: "Only entries belonging to this project." })),
      agent: opt(str({ description: "Only entries whose source records this agent name." })),
      device: opt(str({ description: "Only entries whose source records this device label." })),
      from: opt(str({ description: "Earliest added date (YYYY-MM-DD, inclusive)." })),
      to: opt(str({ description: "Latest added date (YYYY-MM-DD, inclusive)." })),
      includeTranscripts: opt(
        bool({
          description: "When true and q is non-empty, also search recent (<= 14d) local SessionDigests."
        })
      ),
      limit: opt(int({ minimum: 1, maximum: 200, description: "Page size, 1-200. Defaults to 50." })),
      offset: opt(int({ minimum: 0, description: "Number of matching entries to skip." }))
    }),
    prepareArguments: stripModelSid,
    execute(args, api, context: Context): Promise<ToolExecutionResult> {
      return executeBridgeTool("memory_entries", args, String(api.conversationId), context);
    }
  });

  const memoryReadTool = defineTool({
    name: "memory_read",
    description:
      "Read one file from the shared memory repository and return its fileRevision baseline. Read before calling memory_write.",
    replay: "safe",
    parameters: obj({
      path: opt(
        str({
          description: "Repository-relative path, for example MEMORY.md or notes/topic.md. Defaults to MEMORY.md."
        })
      )
    }),
    prepareArguments: stripModelSid,
    execute(args, api, context: Context): Promise<ToolExecutionResult> {
      return executeBridgeTool("memory_read", args, String(api.conversationId), context);
    }
  });

  const memoryAppendTool = defineTool({
    name: "memory_append",
    description:
      "Append one single-line entry to a Markdown file in the shared memory repository without requiring a fileRevision baseline.",
    replay: "unsafe",
    parameters: obj({
      path: str({
        description: "Repository-relative Markdown path, for example MEMORY.md or notes/topic.md."
      }),
      fact: str({
        description:
          "Single-line fact text, without a leading bullet or trailing [source: ...; added: ...] metadata."
      }),
      heading: opt(
        str({
          description: "Optional Markdown section heading (for example Decisions or ## Decisions)."
        })
      ),
      indexSummary: opt(
        str({
          description:
            "Optional one-line summary appended as '— <indexSummary>' when adding a new [[link]] to MEMORY.md ## Index."
        })
      ),
      kind: opt(
        oneOf(["state", "event", "procedural"], {
          description:
            "Optional lifecycle kind: state (rewritten when changed), event (append-only, protected), or procedural."
        })
      ),
      status: opt(
        oneOf(["verified", "hypothesis"], {
          description: "Optional verification status: verified or hypothesis."
        })
      ),
      until: opt(str({ description: "Optional expiration date (YYYY-MM-DD)." }))
    }),
    prepareArguments: stripModelSid,
    execute(args, api, context: Context): Promise<ToolExecutionResult> {
      return executeBridgeTool("memory_append", args, String(api.conversationId), context);
    }
  });

  const memoryWriteTool = defineTool({
    name: "memory_write",
    description:
      "Write one full file to the shared memory repository using the fileRevision base from memory_read (or 'absent' for a new file). Never delete or alter kind: event entries.",
    replay: "unsafe",
    parameters: obj({
      path: str({ description: "Repository-relative path of the file to write." }),
      base: str({
        description: "fileRevision from memory_read, or 'absent' when creating a new file."
      }),
      content: str({
        description: "Complete new file text. One bullet per entry, metadata at the end."
      })
    }),
    prepareArguments: stripModelSid,
    execute(args, api, context: Context): Promise<ToolExecutionResult> {
      return executeBridgeTool("memory_write", args, String(api.conversationId), context);
    }
  });

  return [memoryEntriesTool, memoryReadTool, memoryAppendTool, memoryWriteTool];
}
