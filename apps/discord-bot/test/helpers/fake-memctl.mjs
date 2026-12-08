#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
];

const TOOL_DEFINITIONS = [
  {
    name: "memory_entries",
    description:
      "List or search shared memory entries by keyword, project, file, agent, device, or date.",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string" },
        file: { type: "string" },
        project: { type: "string" },
        agent: { type: "string" },
        device: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
        includeTranscripts: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        offset: { type: "integer", minimum: 0 }
      }
    }
  },
  {
    name: "memory_read",
    description: "Read one file from the shared memory repository and return its fileRevision.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" }
      }
    }
  },
  {
    name: "memory_append",
    description: "Append one single-line entry to a Markdown file in the shared memory repository.",
    inputSchema: {
      type: "object",
      required: ["path", "fact"],
      properties: {
        path: { type: "string" },
        fact: { type: "string" },
        heading: { type: "string" },
        indexSummary: { type: "string" },
        kind: { type: "string", enum: ["state", "event", "procedural"] },
        status: { type: "string", enum: ["verified", "hypothesis"] },
        until: { type: "string" },
        sid: { type: "string" }
      }
    }
  },
  {
    name: "memory_write",
    description: "Write one full file to the shared memory repository using the fileRevision base.",
    inputSchema: {
      type: "object",
      required: ["path", "base", "content"],
      properties: {
        path: { type: "string" },
        base: { type: "string" },
        content: { type: "string" },
        sid: { type: "string" }
      }
    }
  },
  {
    name: "memory_dream_prepare",
    description: "Prepare dream consolidation candidates.",
    inputSchema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "memory_dream_propose",
    description: "Propose dream consolidation changes.",
    inputSchema: {
      type: "object",
      properties: {
        proposal: { type: "object" }
      }
    }
  }
];

function computeRevision(content) {
  return `sha256:${crypto.createHash("sha256").update(content, "utf8").digest("hex")}`;
}

function getMemoryDir() {
  const dir = process.env.AGENT_MEMORY_DIR;
  if (!dir) {
    throw new Error("AGENT_MEMORY_DIR is not set");
  }
  return path.resolve(dir);
}

function resolveRepoPath(memDir, relPath) {
  const normalized = (relPath || "MEMORY.md").trim() || "MEMORY.md";
  if (path.isAbsolute(normalized)) {
    throw new Error(`INVALID_PATH: absolute path is not allowed: ${normalized}`);
  }
  const resolved = path.resolve(memDir, normalized);
  const rel = path.relative(memDir, resolved);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`INVALID_PATH: path escapes memory dir: ${normalized}`);
  }
  return {
    relPath: rel.split(path.sep).join("/"),
    absPath: resolved
  };
}

function collectMarkdownFiles(memDir) {
  const files = [];
  const memoryMd = path.join(memDir, "MEMORY.md");
  if (fs.existsSync(memoryMd)) {
    files.push({ relPath: "MEMORY.md", absPath: memoryMd });
  }
  const notesDir = path.join(memDir, "notes");
  if (fs.existsSync(notesDir)) {
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(abs);
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
          const rel = path.relative(memDir, abs).split(path.sep).join("/");
          files.push({ relPath: rel, absPath: abs });
        }
      }
    };
    walk(notesDir);
  }
  return files;
}

function parseEntryLine(relPath, line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("- ")) {
    return null;
  }
  const sourceMatch = trimmed.match(/\[source:\s*agent:\/\/([^/]+)\/([^/\]]+)\/([^\];]+)(?:;[^\]]*)?\]/);
  const addedMatch = trimmed.match(/\badded:\s*(\d{4}-\d{2}-\d{2})\b/);
  const kindMatch = trimmed.match(/\bkind:\s*(state|event|procedural)\b/);
  const statusMatch = trimmed.match(/\bstatus:\s*(verified|hypothesis)\b/);

  return {
    file: relPath,
    text: trimmed,
    device: sourceMatch?.[1] ?? null,
    agent: sourceMatch?.[2] ?? null,
    sid: sourceMatch?.[3] ?? null,
    added: addedMatch?.[1] ?? null,
    kind: kindMatch?.[1] ?? "state",
    status: statusMatch?.[1] ?? "verified"
  };
}

function handleMemoryEntries(args) {
  const memDir = getMemoryDir();
  const files = collectMarkdownFiles(memDir);
  const query = typeof args.q === "string" ? args.q.trim().toLowerCase() : "";
  const fileFilter = typeof args.file === "string" ? args.file.trim() : "";
  const agentFilter = typeof args.agent === "string" ? args.agent.trim() : "";
  const deviceFilter = typeof args.device === "string" ? args.device.trim() : "";
  const fromFilter = typeof args.from === "string" ? args.from.trim() : "";
  const toFilter = typeof args.to === "string" ? args.to.trim() : "";
  const offset = typeof args.offset === "number" && args.offset >= 0 ? args.offset : 0;
  const limit =
    typeof args.limit === "number" && args.limit >= 1 && args.limit <= 200 ? args.limit : 50;

  const matched = [];
  for (const file of files) {
    if (fileFilter && file.relPath !== fileFilter) {
      continue;
    }
    const content = fs.readFileSync(file.absPath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const entry = parseEntryLine(file.relPath, line);
      if (!entry) continue;
      if (query && !entry.text.toLowerCase().includes(query)) continue;
      if (agentFilter && entry.agent !== agentFilter) continue;
      if (deviceFilter && entry.device !== deviceFilter) continue;
      if (fromFilter && entry.added && entry.added < fromFilter) continue;
      if (toFilter && entry.added && entry.added > toFilter) continue;
      matched.push(entry);
    }
  }

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          total: matched.length,
          entries: matched.slice(offset, offset + limit)
        })
      }
    ]
  };
}

function handleMemoryRead(args) {
  const memDir = getMemoryDir();
  const requestedPath = typeof args.path === "string" && args.path.trim() ? args.path : "MEMORY.md";
  const { relPath, absPath } = resolveRepoPath(memDir, requestedPath);

  if (!fs.existsSync(absPath)) {
    return {
      isError: true,
      content: [{ type: "text", text: `NOT_FOUND: ${relPath} does not exist` }]
    };
  }

  const rawContent = fs.readFileSync(absPath, "utf8");
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          path: relPath,
          fileRevision: computeRevision(rawContent),
          rawContent
        })
      }
    ]
  };
}

function appendLineToContent(existing, entryLine, heading) {
  if (!heading) {
    if (!existing) {
      return `${entryLine}\n`;
    }
    const sep = existing.endsWith("\n") ? "" : "\n";
    return `${existing}${sep}${entryLine}\n`;
  }

  const normalizedHeading = heading.startsWith("#") ? heading : `## ${heading}`;
  const lines = existing ? existing.split(/\r?\n/) : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const headingIdx = lines.findIndex((line) => line.trim() === normalizedHeading);
  if (headingIdx === -1) {
    if (lines.length > 0 && lines[lines.length - 1] !== "") {
      lines.push("");
    }
    lines.push(normalizedHeading, "", entryLine);
    return `${lines.join("\n")}\n`;
  }

  let insertIdx = headingIdx + 1;
  while (insertIdx < lines.length && !lines[insertIdx].startsWith("#")) {
    insertIdx += 1;
  }
  while (insertIdx > headingIdx + 1 && lines[insertIdx - 1] === "") {
    insertIdx -= 1;
  }
  lines.splice(insertIdx, 0, entryLine);
  return `${lines.join("\n")}\n`;
}

function handleMemoryAppend(args, agentName) {
  const memDir = getMemoryDir();
  const { relPath, absPath } = resolveRepoPath(memDir, String(args.path ?? ""));
  const fact = typeof args.fact === "string" ? args.fact.trim() : "";
  if (!fact) {
    return {
      isError: true,
      content: [{ type: "text", text: "INVALID_ARGUMENT: fact is required" }]
    };
  }

  const sid = typeof args.sid === "string" && args.sid.trim() ? args.sid.trim() : "missing";
  const kind = typeof args.kind === "string" && args.kind.trim() ? args.kind.trim() : "state";
  const status = typeof args.status === "string" && args.status.trim() ? args.status.trim() : "verified";
  const device = process.env.AGENT_MEMORY_DEVICE || "nuc";
  const agent = agentName || process.env.AGENT_MEMORY_AGENT || "discord-bot";
  const heading = typeof args.heading === "string" && args.heading.trim() ? args.heading.trim() : undefined;
  const untilPart =
    typeof args.until === "string" && args.until.trim() ? `; until: ${args.until.trim()}` : "";

  const entryLine = `- ${fact} [source: agent://${device}/${agent}/${sid}; added: 2026-12-08; kind: ${kind}; status: ${status}${untilPart}]`;

  const existing = fs.existsSync(absPath) ? fs.readFileSync(absPath, "utf8") : "";
  const updated = appendLineToContent(existing, entryLine, heading);

  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, updated, "utf8");

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          ok: true,
          path: relPath,
          fileRevision: computeRevision(updated)
        })
      }
    ]
  };
}

function countEventLines(text) {
  const counts = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (/\bkind:\s*event\b/.test(line)) {
      counts.set(line, (counts.get(line) ?? 0) + 1);
    }
  }
  return counts;
}

function handleMemoryWrite(args) {
  const memDir = getMemoryDir();
  const { relPath, absPath } = resolveRepoPath(memDir, String(args.path ?? ""));
  const base = typeof args.base === "string" ? args.base : "";
  const content = typeof args.content === "string" ? args.content : "";

  const exists = fs.existsSync(absPath);
  const existing = exists ? fs.readFileSync(absPath, "utf8") : "";
  const currentRevision = exists ? computeRevision(existing) : "absent";

  if (base !== currentRevision) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `REVISION_MISMATCH: expected ${currentRevision}, got ${base}`
        }
      ]
    };
  }

  if (exists) {
    const existingEvents = countEventLines(existing);
    const nextEvents = countEventLines(content);
    for (const [line, count] of existingEvents) {
      if ((nextEvents.get(line) ?? 0) < count) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "EVENT_PROTECTED: cannot delete or modify existing kind: event entries"
            }
          ]
        };
      }
    }
  }

  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, "utf8");

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          ok: true,
          path: relPath,
          fileRevision: computeRevision(content)
        })
      }
    ]
  };
}

function sendJsonRpc(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function runMcpServer(agentName) {
  let buffered = Buffer.alloc(0);

  const handleMessage = (rawLine) => {
    let msg;
    try {
      msg = JSON.parse(rawLine);
    } catch {
      sendJsonRpc({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" }
      });
      return;
    }

    if (!msg || typeof msg !== "object") {
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    const method = msg.method;
    const params = msg.params && typeof msg.params === "object" ? msg.params : {};

    // Notifications carry no id and must not receive a response.
    if (!hasId) {
      return;
    }

    try {
      if (method === "initialize") {
        const requestedVersion =
          typeof params.protocolVersion === "string" &&
          SUPPORTED_PROTOCOL_VERSIONS.includes(params.protocolVersion)
            ? params.protocolVersion
            : SUPPORTED_PROTOCOL_VERSIONS[0];
        sendJsonRpc({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: requestedVersion,
            capabilities: { tools: {} },
            serverInfo: {
              name: "fake-memctl",
              version: "0.1.0"
            }
          }
        });
        return;
      }

      if (method === "ping") {
        sendJsonRpc({ jsonrpc: "2.0", id: msg.id, result: {} });
        return;
      }

      if (method === "tools/list") {
        sendJsonRpc({
          jsonrpc: "2.0",
          id: msg.id,
          result: { tools: TOOL_DEFINITIONS }
        });
        return;
      }

      if (method === "tools/call") {
        const toolName = params.name;
        const toolArgs =
          params.arguments && typeof params.arguments === "object" ? params.arguments : {};

        let result;
        switch (toolName) {
          case "memory_entries":
            result = handleMemoryEntries(toolArgs);
            break;
          case "memory_read":
            result = handleMemoryRead(toolArgs);
            break;
          case "memory_append":
            result = handleMemoryAppend(toolArgs, agentName);
            break;
          case "memory_write":
            result = handleMemoryWrite(toolArgs);
            break;
          case "memory_dream_prepare":
          case "memory_dream_propose":
            result = {
              content: [{ type: "text", text: JSON.stringify({ ok: true, stub: true }) }]
            };
            break;
          default:
            sendJsonRpc({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32601, message: `Unknown tool: ${String(toolName)}` }
            });
            return;
        }

        sendJsonRpc({
          jsonrpc: "2.0",
          id: msg.id,
          result
        });
        return;
      }

      sendJsonRpc({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${String(method)}` }
      });
    } catch (err) {
      sendJsonRpc({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err)
        }
      });
    }
  };

  process.stdin.on("data", (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    while (true) {
      const nlIndex = buffered.indexOf(0x0a);
      if (nlIndex < 0) break;
      const line = buffered.subarray(0, nlIndex).toString("utf8").replace(/\r$/, "");
      buffered = buffered.subarray(nlIndex + 1);
      if (line.trim()) {
        handleMessage(line);
      }
    }
  });

  process.stdin.on("end", () => {
    const trailing = buffered.toString("utf8").replace(/\r$/, "").trim();
    if (trailing) {
      handleMessage(trailing);
    }
    process.exit(0);
  });

  process.stdin.resume();
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === "sync" && args.includes("--wait")) {
    process.stdout.write("remote: synced\n");
    process.exit(0);
  }

  if (args[0] === "mcp") {
    const agentFlagIndex = args.indexOf("--agent");
    const agentName =
      agentFlagIndex >= 0 && typeof args[agentFlagIndex + 1] === "string"
        ? args[agentFlagIndex + 1]
        : process.env.AGENT_MEMORY_AGENT || "discord-bot";
    runMcpServer(agentName);
    return;
  }

  process.stderr.write(`fake-memctl: unsupported args: ${args.join(" ")}\n`);
  process.exit(1);
}

main();
