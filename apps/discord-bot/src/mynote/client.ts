import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { redactJsonValue, redactSecrets } from "../redact";
import type {
  BotConfig,
  LoggerPort,
  MynoteBridgePort,
  MynoteCliEnvelope,
  MynoteExecResult
} from "../types";

export const MYNOTE_CALL_TIMEOUT_MS = 15_000;
export const MYNOTE_SYNC_TIMEOUT_MS = 30_000;
export const MYNOTE_MAX_OUTPUT_BYTES = 1024 * 1024;

export const MYNOTE_PURE_WASM_PLUGINS: ReadonlySet<string> = new Set([
  "calc",
  "json-inspect",
  "dev-toolkit"
]);

export function isUngatedMynoteExtRun(args: Record<string, unknown>): boolean {
  const pluginId = typeof args.plugin_id === "string" ? args.plugin_id.trim() : "";
  const blockId = typeof args.block_id === "string" ? args.block_id.trim() : "";
  return MYNOTE_PURE_WASM_PLUGINS.has(pluginId) && blockId === "";
}

export function buildMynoteChildEnv(
  config: BotConfig,
  sourceEnv: Record<string, string | undefined> = process.env
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: sourceEnv.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: sourceEnv.HOME ?? "/tmp",
    MYNOTE_ACTOR: config.mynoteActor ?? "agent:discord-bot"
  };

  if (config.mynoteDataDir) {
    env.MYNOTE_DATA_DIR = config.mynoteDataDir;
  }
  if (config.mynoteConfigDir) {
    env.XDG_CONFIG_HOME = config.mynoteConfigDir;
  }

  return env;
}

export interface CreateMynoteBridgeDeps {
  readonly config: BotConfig;
  readonly logger: LoggerPort;
  readonly env?: Record<string, string | undefined>;
  readonly now?: () => number;
  readonly callTimeoutMs?: number;
  readonly syncTimeoutMs?: number;
}

function createDisabledMynoteBridge(): MynoteBridgePort {
  const unavailableEnvelope: MynoteCliEnvelope = {
    ok: false,
    error: {
      code: "MYNOTE_DISABLED",
      message: "my-note integration is disabled (MYNOTE_ENABLED=false)."
    }
  };
  return {
    enabled: false,
    isHealthy: () => false,
    async execJson() {
      return {
        ok: false,
        exitCode: 2,
        rawJson: JSON.stringify(unavailableEnvelope),
        envelope: unavailableEnvelope
      };
    },
    async syncNow() {
      return {
        ok: false,
        output: "my-note integration is disabled (MYNOTE_ENABLED=false)."
      };
    }
  };
}

function uninitializedResult(dataDir: string): MynoteExecResult {
  const envelope: MynoteCliEnvelope = {
    ok: false,
    error: {
      code: "MYNOTE_UNINITIALIZED",
      message: `Refusing to run mynote: ${path.join(dataDir, "mynote.db")} does not exist. Pair the device via 'mynote device claim' first.`
    }
  };
  return {
    ok: false,
    exitCode: 8,
    rawJson: redactSecrets(JSON.stringify(envelope)),
    envelope
  };
}

interface SpawnOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly spawnError?: string;
}

function runMynoteProcess(
  bin: string,
  args: readonly string[],
  opts: {
    readonly env: Record<string, string>;
    readonly stdin?: string;
    readonly timeoutMs: number;
    readonly maxBytes: number;
    readonly signal?: AbortSignal;
  }
): Promise<SpawnOutput> {
  if (opts.signal?.aborted) {
    return Promise.reject(new Error("MYNOTE_ABORTED"));
  }

  return new Promise((resolve, reject) => {
    const child = spawn(bin, [...args], {
      env: opts.env,
      shell: false,
      stdio: [opts.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"]
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;

    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    const killChild = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore if already exited
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      killChild();
      reject(new Error("MYNOTE_ABORTED"));
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, opts.timeoutMs);

    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes < opts.maxBytes) {
        const remaining = opts.maxBytes - stdoutBytes;
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
        stdoutChunks.push(slice);
        stdoutBytes += slice.byteLength;
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes < opts.maxBytes) {
        const remaining = opts.maxBytes - stderrBytes;
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrChunks.push(slice);
        stderrBytes += slice.byteLength;
      }
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        spawnError: err.message
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut
      });
    });

    if (opts.stdin !== undefined && child.stdin) {
      child.stdin.on("error", () => {
        // ignore EPIPE if child closes early
      });
      child.stdin.end(opts.stdin, "utf8");
    }
  });
}

function parseEnvelope(rawOut: SpawnOutput): MynoteExecResult {
  if (rawOut.spawnError) {
    const env: MynoteCliEnvelope = {
      ok: false,
      error: {
        code: "MYNOTE_SPAWN_FAILED",
        message: redactSecrets(rawOut.spawnError)
      }
    };
    return {
      ok: false,
      exitCode: rawOut.exitCode,
      rawJson: JSON.stringify(env),
      envelope: env
    };
  }

  if (rawOut.timedOut) {
    const env: MynoteCliEnvelope = {
      ok: false,
      error: {
        code: "MYNOTE_TIMEOUT",
        message: "mynote CLI command timed out."
      }
    };
    return {
      ok: false,
      exitCode: 124,
      rawJson: JSON.stringify(env),
      envelope: env
    };
  }

  const trimmed = rawOut.stdout.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const redacted = redactJsonValue(parsed) as MynoteCliEnvelope;
        const ok = rawOut.exitCode === 0 && redacted.ok === true;
        return {
          ok,
          exitCode: rawOut.exitCode,
          rawJson: JSON.stringify(redacted),
          envelope: redacted
        };
      }
    } catch {
      // fall through to non-JSON error wrapper
    }
  }

  const stderrText = redactSecrets(rawOut.stderr.trim());
  const stdoutText = redactSecrets(trimmed);
  const fallback: MynoteCliEnvelope = {
    ok: false,
    error: {
      code: "MYNOTE_INVALID_OUTPUT",
      message: stderrText || stdoutText || `mynote exited with code ${rawOut.exitCode}.`
    }
  };
  return {
    ok: false,
    exitCode: rawOut.exitCode,
    rawJson: JSON.stringify(fallback),
    envelope: fallback
  };
}

export async function createMynoteBridge(deps: CreateMynoteBridgeDeps): Promise<MynoteBridgePort> {
  const { config, logger } = deps;
  if (!config.mynoteEnabled) {
    return createDisabledMynoteBridge();
  }

  const dataDir = config.mynoteDataDir;
  if (!dataDir) {
    throw new Error("MYNOTE_DATA_DIR is required when MYNOTE_ENABLED=true.");
  }

  const bin = config.mynoteBin ?? "mynote";
  const actor = config.mynoteActor ?? "agent:discord-bot";
  const pullTtlMs = (config.mynotePullTtlSec ?? 30) * 1000;
  const callTimeoutMs = deps.callTimeoutMs ?? MYNOTE_CALL_TIMEOUT_MS;
  const syncTimeoutMs = deps.syncTimeoutMs ?? MYNOTE_SYNC_TIMEOUT_MS;
  const now = deps.now ?? Date.now;
  const childEnv = buildMynoteChildEnv(config, deps.env ?? process.env);

  let healthy = false;
  let lastPullAtMs = 0;
  let inflightPull: Promise<void> | null = null;

  const hasInitializedDb = (): boolean => fs.existsSync(path.join(dataDir, "mynote.db"));

  const runRaw = async (
    args: readonly string[],
    opts?: {
      readonly stdin?: string;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    }
  ): Promise<MynoteExecResult> => {
    if (!hasInitializedDb()) {
      healthy = false;
      logger.warn("mynote_uninitialized_db_missing", { dataDir });
      return uninitializedResult(dataDir);
    }

    const fullArgs = [...args, "--json", "--non-interactive", "--data-dir", dataDir, "--actor", actor];
    const out = await runMynoteProcess(bin, fullArgs, {
      env: childEnv,
      stdin: opts?.stdin,
      timeoutMs: opts?.timeoutMs ?? callTimeoutMs,
      maxBytes: MYNOTE_MAX_OUTPUT_BYTES,
      signal: opts?.signal
    });

    if (out.stderr.trim()) {
      logger.warn("mynote_cli_stderr", { output: redactSecrets(out.stderr.trim()) });
    }

    const parsed = parseEnvelope(out);
    if (parsed.ok) {
      healthy = true;
    } else if (parsed.exitCode === 8 || parsed.exitCode === 1 || parsed.exitCode === 124) {
      healthy = false;
    }
    return parsed;
  };

  const maybePullBefore = async (signal?: AbortSignal, forcePull = false): Promise<void> => {
    if (!hasInitializedDb()) return;
    if (!forcePull && pullTtlMs > 0 && lastPullAtMs > 0 && now() - lastPullAtMs < pullTtlMs) {
      return;
    }
    if (inflightPull) {
      await inflightPull;
      if (!forcePull) {
        return;
      }
    }

    inflightPull = (async () => {
      try {
        const pullRes = await runRaw(["sync", "pull"], {
          timeoutMs: syncTimeoutMs,
          signal
        });
        if (pullRes.ok) {
          lastPullAtMs = now();
        } else {
          logger.warn("mynote_pull_before_failed", {
            exitCode: pullRes.exitCode,
            error: redactSecrets(pullRes.rawJson)
          });
        }
      } catch (err) {
        if (signal?.aborted) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn("mynote_pull_before_threw", { error: redactSecrets(msg) });
      } finally {
        inflightPull = null;
      }
    })();

    await inflightPull;
  };

  // Startup health probe (read-only; never spawns if mynote.db is absent)
  if (!hasInitializedDb()) {
    logger.warn("mynote_uninitialized_db_missing", { dataDir });
    healthy = false;
  } else {
    try {
      const probe = await runRaw(["sync", "status"], { timeoutMs: callTimeoutMs });
      if (probe.ok && probe.envelope?.data && typeof probe.envelope.data === "object") {
        const data = probe.envelope.data as Record<string, unknown>;
        healthy = true;
        logger.info("mynote_ready", {
          syncState: typeof data.sync_state === "string" ? data.sync_state : null,
          lastSeq: typeof data.last_seq === "number" ? data.last_seq : null,
          blocksMissingKey:
            data.key_self_check && typeof data.key_self_check === "object"
              ? ((data.key_self_check as Record<string, unknown>).blocks_missing_key ?? null)
              : null
        });
      } else {
        healthy = false;
        logger.warn("mynote_startup_probe_failed", {
          exitCode: probe.exitCode,
          error: redactSecrets(probe.rawJson)
        });
      }
    } catch (err) {
      healthy = false;
      logger.warn("mynote_startup_probe_error", {
        error: redactSecrets(err instanceof Error ? err.message : String(err))
      });
    }
  }

  return {
    enabled: true,
    isHealthy: () => healthy && hasInitializedDb(),

    async execJson(args, opts) {
      if (!hasInitializedDb()) {
        healthy = false;
        logger.warn("mynote_uninitialized_db_missing", { dataDir });
        return uninitializedResult(dataDir);
      }

      if (opts?.pullBefore || opts?.forcePull) {
        await maybePullBefore(opts.signal, Boolean(opts?.forcePull));
      }

      const res = await runRaw(args, {
        stdin: opts?.stdin,
        timeoutMs: opts?.timeoutMs,
        signal: opts?.signal
      });

      if (opts?.pushAfter && res.ok) {
        try {
          const pushRes = await runRaw(["sync", "push"], {
            timeoutMs: syncTimeoutMs,
            signal: opts.signal
          });
          if (pushRes.ok) {
            return { ...res, syncNote: "pushed" };
          }
          logger.warn("mynote_push_after_failed", {
            exitCode: pushRes.exitCode,
            error: redactSecrets(pushRes.rawJson)
          });
          return { ...res, syncNote: "pending_offline" };
        } catch (err) {
          if (opts.signal?.aborted) {
            throw err;
          }
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn("mynote_push_after_threw", { error: redactSecrets(msg) });
          return { ...res, syncNote: "pending_offline" };
        }
      }

      return res;
    },

    async syncNow(signal) {
      if (!hasInitializedDb()) {
        healthy = false;
        const res = uninitializedResult(dataDir);
        return { ok: false, output: res.rawJson };
      }

      const pullRes = await runRaw(["sync", "pull"], { timeoutMs: syncTimeoutMs, signal });
      if (!pullRes.ok) {
        return { ok: false, output: pullRes.rawJson };
      }
      lastPullAtMs = now();

      const pushRes = await runRaw(["sync", "push"], { timeoutMs: syncTimeoutMs, signal });
      if (!pushRes.ok) {
        return { ok: false, output: pushRes.rawJson };
      }

      const statusRes = await runRaw(["sync", "status"], { timeoutMs: callTimeoutMs, signal });
      return {
        ok: statusRes.ok,
        output: statusRes.rawJson
      };
    }
  };
}
