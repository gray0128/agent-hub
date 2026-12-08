import type { Context } from "@earendil-works/chord/context";
import {
  defineTool,
  type ToolExecutionResult,
  type ToolRegistration
} from "@earendil-works/pi-durable";
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { MYNOTE_PURE_WASM_PLUGINS } from "../mynote/client";
import { redactSecrets, wrapUntrustedMynoteOutput } from "../redact";
import type { MynoteBridgePort, MynoteExecResult } from "../types";

const MAX_MYNOTE_DETAIL_CHARS = 24_000;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;
const ACTION_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const LANG_RE = /^[A-Za-z0-9][A-Za-z0-9_+-]{0,31}$/;
const ARG_KV_RE = /^[A-Za-z0-9_.-]+=/;

export interface CreateMynoteToolsDeps {
  readonly bridge: MynoteBridgePort;
}

function clampInt(
  value: number | undefined,
  defaultValue: number,
  min: number,
  max: number
): number {
  if (value === undefined || !Number.isFinite(value)) {
    return defaultValue;
  }
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function textResult(text: string, isError = false): ToolExecutionResult {
  if (isError) {
    return {
      isError: true,
      output: [{ type: "text", text }]
    };
  }
  return {
    output: [{ type: "text", text }]
  };
}

function assertSafeToken(name: string, val: string, re: RegExp): string {
  const trimmed = val.trim();
  if (!trimmed || !re.test(trimmed)) {
    throw new Error(`Invalid ${name}: "${redactSecrets(val)}".`);
  }
  return trimmed;
}

function formatMynoteResult(
  source: string,
  id: string,
  res: MynoteExecResult
): ToolExecutionResult {
  if (!res.ok) {
    return textResult(redactSecrets(res.rawJson), true);
  }

  const payloadObj =
    res.syncNote && res.envelope
      ? { ...res.envelope, sync_push: res.syncNote }
      : (res.envelope ?? res.rawJson);
  let serialized: string;
  if (typeof payloadObj === "string") {
    serialized = payloadObj;
  } else {
    const pretty = JSON.stringify(payloadObj, null, 2);
    serialized =
      pretty.length <= MAX_MYNOTE_DETAIL_CHARS ? pretty : JSON.stringify(payloadObj);
  }

  const truncated = serialized.length > MAX_MYNOTE_DETAIL_CHARS;
  const bounded = truncated
    ? `${serialized.slice(0, MAX_MYNOTE_DETAIL_CHARS)}\n...(truncated)`
    : serialized;

  return textResult(
    wrapUntrustedMynoteOutput({
      source,
      id,
      content: bounded,
      truncated
    })
  );
}

function summarizeMynotePlugin(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of [
    "id",
    "name",
    "version",
    "runtime",
    "status",
    "tier2_capable",
    "slots",
    "contributes",
    "scopes"
  ]) {
    if (src[key] !== undefined) {
      out[key] = src[key];
    }
  }
  if (Array.isArray(src.options)) {
    out.option_keys = src.options
      .map((optItem) =>
        optItem && typeof optItem === "object" && typeof (optItem as Record<string, unknown>).key === "string"
          ? ((optItem as Record<string, unknown>).key as string)
          : null
      )
      .filter((key): key is string => key !== null);
  }
  return out;
}

export function createMynoteTools(deps: CreateMynoteToolsDeps): readonly ToolRegistration[] {
  const { bridge } = deps;
  if (!bridge.enabled) {
    return [];
  }

  const listBuffersTool = defineTool({
    name: "mynote_list_buffers",
    description: "List active my-note buffers (notebooks) in display order.",
    replay: "safe",
    parameters: obj({}),
    async execute(_args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const res = await bridge.execJson(["buf", "ls"], {
          signal: context.abortSignal,
          pullBefore: true
        });
        return formatMynoteResult("mynote_list_buffers", "buffers", res);
      } catch (err) {
        if (context.abortSignal?.aborted) throw err;
        return textResult(redactSecrets(err instanceof Error ? err.message : String(err)), true);
      }
    }
  });

  const listBlocksTool = defineTool({
    name: "mynote_list_blocks",
    description: "List recent active my-note blocks (summary-first, optionally filtered by buffer).",
    replay: "safe",
    parameters: obj({
      buf: opt(str({ description: "Optional buffer name or ULID." })),
      limit: opt(int({ minimum: 1, maximum: 50, description: "Max blocks (1..50, default 20)." }))
    }),
    async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const limit = clampInt(args.limit, 20, 1, 50);
        const cliArgs = ["ls", "--limit", String(limit)];
        if (args.buf !== undefined && args.buf.trim() !== "") {
          const buf = assertSafeToken("buf", args.buf, SAFE_ID_RE);
          cliArgs.push("--buf", buf);
        }
        const res = await bridge.execJson(cliArgs, {
          signal: context.abortSignal,
          pullBefore: true
        });
        return formatMynoteResult("mynote_list_blocks", args.buf ?? "all", res);
      } catch (err) {
        if (context.abortSignal?.aborted) throw err;
        return textResult(redactSecrets(err instanceof Error ? err.message : String(err)), true);
      }
    }
  });

  const searchTool = defineTool({
    name: "mynote_search",
    description: "Full-text search unlocked my-note blocks using SQLite FTS5.",
    replay: "safe",
    parameters: obj({
      query: str({ description: "FTS5 search query." }),
      buf: opt(str({ description: "Optional buffer name or ULID." })),
      limit: opt(int({ minimum: 1, maximum: 50, description: "Max results (1..50, default 20)." }))
    }),
    async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const query = args.query.trim();
        if (!query) {
          return textResult("query must not be empty.", true);
        }
        const limit = clampInt(args.limit, 20, 1, 50);
        const cliArgs = ["search", "--limit", String(limit)];
        if (args.buf !== undefined && args.buf.trim() !== "") {
          const buf = assertSafeToken("buf", args.buf, SAFE_ID_RE);
          cliArgs.push("--buf", buf);
        }
        cliArgs.push("--", query);
        const res = await bridge.execJson(cliArgs, {
          signal: context.abortSignal,
          pullBefore: true
        });
        return formatMynoteResult("mynote_search", args.buf ?? "search", res);
      } catch (err) {
        if (context.abortSignal?.aborted) throw err;
        return textResult(redactSecrets(err instanceof Error ? err.message : String(err)), true);
      }
    }
  });

  const getBlockTool = defineTool({
    name: "mynote_get_block",
    description:
      "Read full details and head_op_ids of a single my-note block. Locked Tier 2 blocks return BLOCK_LOCKED.",
    replay: "safe",
    parameters: obj({
      block_id: str({ description: "Target block ULID." })
    }),
    async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const blockId = assertSafeToken("block_id", args.block_id, SAFE_ID_RE);
        const res = await bridge.execJson(["block", "get", blockId], {
          signal: context.abortSignal,
          pullBefore: true
        });
        return formatMynoteResult("mynote_get_block", blockId, res);
      } catch (err) {
        if (context.abortSignal?.aborted) throw err;
        return textResult(redactSecrets(err instanceof Error ? err.message : String(err)), true);
      }
    }
  });

  const syncStatusTool = defineTool({
    name: "mynote_sync_status",
    description: "Inspect my-note local sync state, epoch, last_seq, key self-check, and trash summary.",
    replay: "safe",
    parameters: obj({}),
    async execute(_args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const res = await bridge.execJson(["sync", "status"], {
          signal: context.abortSignal
        });
        return formatMynoteResult("mynote_sync_status", "status", res);
      } catch (err) {
        if (context.abortSignal?.aborted) throw err;
        return textResult(redactSecrets(err instanceof Error ? err.message : String(err)), true);
      }
    }
  });

  const extListTool = defineTool({
    name: "mynote_ext_list",
    description:
      "List installed my-note WASM and Python exec plugins. Returns a compact catalog (plugin_count, runtime, status, slots, exact contributes action IDs, option_keys) by default, or full details when plugin_id is specified.",
    replay: "safe",
    parameters: obj({
      plugin_id: opt(
        str({
          description:
            "Optional plugin ID to inspect full manifest and option descriptions for one plugin."
        })
      )
    }),
    async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const res = await bridge.execJson(["ext", "ls"], {
          signal: context.abortSignal
        });
        const dataObj =
          res.envelope && typeof res.envelope.data === "object" && res.envelope.data !== null
            ? (res.envelope.data as Record<string, unknown>)
            : null;
        if (!res.ok || !res.envelope || !dataObj || !Array.isArray(dataObj.plugins)) {
          return formatMynoteResult("mynote_ext_list", "plugins", res);
        }

        const plugins = dataObj.plugins;
        if (args.plugin_id !== undefined && args.plugin_id.trim() !== "") {
          const pluginId = assertSafeToken("plugin_id", args.plugin_id, PLUGIN_ID_RE);
          const found = plugins.find(
            (entry) =>
              entry !== null &&
              typeof entry === "object" &&
              (entry as Record<string, unknown>).id === pluginId
          );
          if (!found) {
            return textResult(`Installed my-note plugin "${pluginId}" not found.`, true);
          }
          return formatMynoteResult("mynote_ext_list", pluginId, {
            ...res,
            envelope: {
              ...res.envelope,
              data: {
                plugin: found,
                plugin_count: plugins.length
              }
            }
          });
        }

        const errors = Array.isArray(dataObj.errors) ? dataObj.errors : [];
        return formatMynoteResult("mynote_ext_list", "plugins", {
          ...res,
          envelope: {
            ...res.envelope,
            data: {
              plugin_count: plugins.length,
              error_count: errors.length,
              errors,
              plugins: plugins.map(summarizeMynotePlugin)
            }
          }
        });
      } catch (err) {
        if (context.abortSignal?.aborted) throw err;
        return textResult(redactSecrets(err instanceof Error ? err.message : String(err)), true);
      }
    }
  });

  const addBlockTool = defineTool({
    name: "mynote_add_block",
    description: "Create a new block in my-note (written via stdin, idempotent, auto-pushed).",
    replay: "unsafe",
    parameters: obj({
      content: str({ description: "UTF-8 block body." }),
      buf: opt(str({ description: "Target buffer name or ULID (defaults to 'scratch')." })),
      lang: opt(str({ description: "Optional language tag (e.g. markdown, json, sql, calc)." })),
      format: opt(bool({ description: "Format input before writing; fails with exit 7 on syntax error." })),
      after: opt(str({ description: "Optional block ID to insert immediately after." })),
      idempotency_key: opt(str({ description: "Optional client idempotency key." }))
    }),
    async execute(args, api, context: Context): Promise<ToolExecutionResult> {
      try {
        const buf =
          args.buf !== undefined && args.buf.trim() !== ""
            ? assertSafeToken("buf", args.buf, SAFE_ID_RE)
            : "scratch";
        const idemKey =
          args.idempotency_key !== undefined && args.idempotency_key.trim() !== ""
            ? assertSafeToken("idempotency_key", args.idempotency_key, SAFE_ID_RE)
            : `dbot-${String(api.taskId)}`;

        const cliArgs = ["add", "--buf", buf, "--idempotency-key", idemKey];
        if (args.lang !== undefined && args.lang.trim() !== "") {
          cliArgs.push("--lang", assertSafeToken("lang", args.lang, LANG_RE));
        }
        if (args.format) {
          cliArgs.push("--format");
        }
        if (args.after !== undefined && args.after.trim() !== "") {
          cliArgs.push("--after", assertSafeToken("after", args.after, SAFE_ID_RE));
        }

        const res = await bridge.execJson(cliArgs, {
          stdin: args.content,
          signal: context.abortSignal,
          pushAfter: true
        });
        return formatMynoteResult("mynote_add_block", buf, res);
      } catch (err) {
        if (context.abortSignal?.aborted) throw err;
        return textResult(redactSecrets(err instanceof Error ? err.message : String(err)), true);
      }
    }
  });

  const appendBlockTool = defineTool({
    name: "mynote_append_block",
    description:
      "Append text to a single-leaf my-note block using optimistic concurrency (expected_head).",
    replay: "unsafe",
    parameters: obj({
      block_id: str({ description: "Target block ULID." }),
      text: str({ description: "Text to append via stdin." }),
      expected_head: opt(str({ description: "Optional expected head op_id for optimistic locking." }))
    }),
    async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const blockId = assertSafeToken("block_id", args.block_id, SAFE_ID_RE);
        const cliArgs = ["block", "append"];
        if (args.expected_head !== undefined && args.expected_head.trim() !== "") {
          cliArgs.push("--expected-head", assertSafeToken("expected_head", args.expected_head, SAFE_ID_RE));
        }
        cliArgs.push(blockId);

        const res = await bridge.execJson(cliArgs, {
          stdin: args.text,
          signal: context.abortSignal,
          pushAfter: true
        });
        return formatMynoteResult("mynote_append_block", blockId, res);
      } catch (err) {
        if (context.abortSignal?.aborted) throw err;
        return textResult(redactSecrets(err instanceof Error ? err.message : String(err)), true);
      }
    }
  });

  const updateBlockTool = defineTool({
    name: "mynote_update_block",
    description:
      "Overwrite a my-note block (or resolve multi-leaf conflict) with required expected_heads. Gated by Discord confirmation.",
    replay: "unsafe",
    parameters: obj({
      block_id: str({ description: "Target block ULID." }),
      content: str({ description: "Replacement block content via stdin." }),
      expected_heads: arr(str(), {
        minItems: 1,
        description: "All current head op_ids for the block (from mynote_get_block)."
      }),
      allow_empty: opt(bool({ description: "Explicitly allow writing 0-byte content." }))
    }),
    async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const blockId = assertSafeToken("block_id", args.block_id, SAFE_ID_RE);
        if (!Array.isArray(args.expected_heads) || args.expected_heads.length === 0) {
          return textResult("expected_heads must contain at least one head op_id.", true);
        }
        const cliArgs = ["block", "update"];
        for (const head of args.expected_heads) {
          cliArgs.push("--expected-head", assertSafeToken("expected_head", head, SAFE_ID_RE));
        }
        if (args.allow_empty) {
          cliArgs.push("--allow-empty");
        }
        cliArgs.push(blockId);

        const res = await bridge.execJson(cliArgs, {
          stdin: args.content,
          signal: context.abortSignal,
          pushAfter: true
        });
        return formatMynoteResult("mynote_update_block", blockId, res);
      } catch (err) {
        if (context.abortSignal?.aborted) throw err;
        return textResult(redactSecrets(err instanceof Error ? err.message : String(err)), true);
      }
    }
  });

  const deleteBlockTool = defineTool({
    name: "mynote_delete_block",
    description:
      "Soft-delete a my-note block into the recycle bin (recoverable via trash restore). Gated by Discord confirmation.",
    replay: "unsafe",
    parameters: obj({
      block_id: str({ description: "Target block ULID." }),
      expected_heads: arr(str(), {
        minItems: 1,
        description: "Expected current head op_ids for optimistic locking."
      })
    }),
    async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const blockId = assertSafeToken("block_id", args.block_id, SAFE_ID_RE);
        if (!Array.isArray(args.expected_heads) || args.expected_heads.length === 0) {
          return textResult("expected_heads must contain at least one head op_id.", true);
        }
        const cliArgs = ["block", "delete"];
        for (const head of args.expected_heads) {
          cliArgs.push("--expected-head", assertSafeToken("expected_head", head, SAFE_ID_RE));
        }
        cliArgs.push(blockId);

        const res = await bridge.execJson(cliArgs, {
          signal: context.abortSignal,
          pushAfter: true
        });
        return formatMynoteResult("mynote_delete_block", blockId, res);
      } catch (err) {
        if (context.abortSignal?.aborted) throw err;
        return textResult(redactSecrets(err instanceof Error ? err.message : String(err)), true);
      }
    }
  });

  const extRunTool = defineTool({
    name: "mynote_ext_run",
    description:
      "Run an installed my-note WASM or Python exec plugin action. Pure stdin WASM plugins (calc, json-inspect, dev-toolkit without block_id) run directly; exec plugins or block-mutating runs require Discord confirmation. Call mynote_ext_list first to use an exact contributes action_id (for example, query-runner inspect-sql or run-sql) instead of guessing.",
    replay: "unsafe",
    parameters: obj({
      plugin_id: str({ description: "Installed plugin ID (e.g. calc, json-inspect, dev-toolkit, agent-board, query-runner)." }),
      action_id: opt(str({ description: "Plugin action/command/transform/inspector ID." })),
      slot: opt(oneOf(["transform", "command", "inspector"], { description: "Optional capability slot." })),
      block_id: opt(str({ description: "Optional Tier 1 block ULID." })),
      stdin_text: opt(str({ description: "Optional UTF-8 input passed via --stdin." })),
      lang: opt(str({ description: "Optional input language tag." })),
      expected_heads: opt(arr(str(), { description: "Optional expected head op_ids when mutating a block." })),
      args: opt(arr(str(), { description: "Optional repeatable key=value plugin arguments." }))
    }),
    async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const pluginId = assertSafeToken("plugin_id", args.plugin_id, PLUGIN_ID_RE);
        const cliArgs = ["ext", "run"];
        if (args.slot) {
          cliArgs.push("--slot", args.slot);
        }
        const hasBlock = args.block_id !== undefined && args.block_id.trim() !== "";
        const blockId = hasBlock ? assertSafeToken("block_id", args.block_id!, SAFE_ID_RE) : "";
        if (hasBlock) {
          cliArgs.push("--block", blockId);
        }
        if (args.stdin_text !== undefined) {
          cliArgs.push("--stdin");
        }
        if (args.lang !== undefined && args.lang.trim() !== "") {
          cliArgs.push("--lang", assertSafeToken("lang", args.lang, LANG_RE));
        }
        if (Array.isArray(args.expected_heads)) {
          for (const head of args.expected_heads) {
            cliArgs.push("--expected-head", assertSafeToken("expected_head", head, SAFE_ID_RE));
          }
        }
        if (Array.isArray(args.args)) {
          for (const kv of args.args) {
            if (typeof kv !== "string" || !ARG_KV_RE.test(kv)) {
              return textResult("Each plugin arg must use key=value format.", true);
            }
            cliArgs.push("--arg", kv);
          }
        }
        cliArgs.push(pluginId);
        if (args.action_id !== undefined && args.action_id.trim() !== "") {
          cliArgs.push(assertSafeToken("action_id", args.action_id, ACTION_ID_RE));
        }

        const isPureStdinWasm = MYNOTE_PURE_WASM_PLUGINS.has(pluginId) && !hasBlock;
        const res = await bridge.execJson(cliArgs, {
          stdin: args.stdin_text,
          signal: context.abortSignal,
          pullBefore: hasBlock,
          pushAfter: !isPureStdinWasm
        });
        return formatMynoteResult("mynote_ext_run", `${pluginId}${blockId ? `:${blockId}` : ""}`, res);
      } catch (err) {
        if (context.abortSignal?.aborted) throw err;
        return textResult(redactSecrets(err instanceof Error ? err.message : String(err)), true);
      }
    }
  });

  return [
    listBuffersTool,
    listBlocksTool,
    searchTool,
    getBlockTool,
    syncStatusTool,
    extListTool,
    addBlockTool,
    appendBlockTool,
    updateBlockTool,
    deleteBlockTool,
    extRunTool
  ];
}
