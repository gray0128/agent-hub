import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(__dirname, "../src");

/**
 * Strips JS/TS comments while preserving string/template literal contents so URLs
 * like `https://...` inside quotes are never mistaken for comments.
 */
function stripComments(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : "";

    // String literals: ' or "
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = source[i];
        out += c;
        if (c === "\\" && i + 1 < n) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }

    // Template literals: `...` (preserve raw text; skip nested escapes)
    if (ch === "`") {
      out += ch;
      i++;
      while (i < n) {
        const c = source[i];
        out += c;
        if (c === "\\" && i + 1 < n) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (c === "`") break;
      }
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }

    out += ch;
    i++;
  }
  return out;
}

/**
 * Extracts all relative module specifiers from static `import` / `export ... from`
 * (including `import type` / `export type`), side-effect `import "..."`, and dynamic `import("...")`.
 */
function extractRelativeSpecifiers(source) {
  const cleaned = stripComments(source);
  const specifiers = new Set();

  // `import ... from "..."` and `export ... from "..."` (supports multiline lists and `type`)
  const fromRe = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?)\bfrom\s*["'](\.[^"']+)["']/g;
  for (const match of cleaned.matchAll(fromRe)) {
    specifiers.add(match[1]);
  }

  // Side-effect import: `import "./foo"`
  const sideEffectRe = /(?:^|[\n;])\s*import\s*["'](\.[^"']+)["']/g;
  for (const match of cleaned.matchAll(sideEffectRe)) {
    specifiers.add(match[1]);
  }

  // Dynamic import: `import("./foo")`
  const dynamicRe = /\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)/g;
  for (const match of cleaned.matchAll(dynamicRe)) {
    specifiers.add(match[1]);
  }

  return Array.from(specifiers);
}

function walkTsFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkTsFiles(full));
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".d.ts")
    ) {
      files.push(full);
    }
  }
  return files.sort();
}

function resolveRelativeTs(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx")
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return cand;
    }
  }
  return null;
}

/**
 * Finds all elementary cycles reachable in `graph: Map<string, string[]>`.
 */
function findCycles(graph) {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map();
  const stack = [];
  const cycles = [];

  for (const node of graph.keys()) {
    color.set(node, WHITE);
  }

  function dfs(u) {
    color.set(u, GRAY);
    stack.push(u);
    for (const v of graph.get(u) ?? []) {
      const c = color.get(v) ?? WHITE;
      if (c === GRAY) {
        const idx = stack.indexOf(v);
        cycles.push([...stack.slice(idx), v]);
      } else if (c === WHITE) {
        dfs(v);
      }
    }
    stack.pop();
    color.set(u, BLACK);
  }

  for (const node of Array.from(graph.keys()).sort()) {
    if (color.get(node) === WHITE) {
      dfs(node);
    }
  }
  return cycles;
}

test("cycle detector catches synthetic cycles and accepts DAGs", () => {
  const cyclic = new Map([
    ["a.ts", ["b.ts"]],
    ["b.ts", ["c.ts"]],
    ["c.ts", ["a.ts"]]
  ]);
  const found = findCycles(cyclic);
  assert.equal(found.length, 1);
  assert.deepEqual(found[0], ["a.ts", "b.ts", "c.ts", "a.ts"]);

  const dag = new Map([
    ["index.ts", ["routes.ts"]],
    ["routes.ts", ["repo.ts", "schema.ts"]],
    ["repo.ts", ["types.ts"]],
    ["schema.ts", ["types.ts"]],
    ["types.ts", []]
  ]);
  assert.deepEqual(findCycles(dag), []);
});

test("apps/hub-worker/src has zero circular dependencies (value or type-only)", () => {
  const files = walkTsFiles(SRC_ROOT);
  assert.ok(files.length >= 25, `expected vertically sliced domain files, got ${files.length}`);

  const graph = new Map();
  for (const file of files) {
    const relFrom = path.relative(SRC_ROOT, file);
    const source = fs.readFileSync(file, "utf8");
    const specifiers = extractRelativeSpecifiers(source);
    const deps = [];
    for (const spec of specifiers) {
      // Ignore static text assets (.md, .sh)
      if (spec.endsWith(".md") || spec.endsWith(".sh")) continue;
      const resolved = resolveRelativeTs(file, spec);
      assert.ok(resolved, `Unresolved relative import '${spec}' in ${relFrom}`);
      if (resolved.endsWith(".ts") && !resolved.endsWith(".d.ts")) {
        deps.push(path.relative(SRC_ROOT, resolved));
      }
    }
    graph.set(relFrom, deps.sort());
  }

  const cycles = findCycles(graph);
  assert.deepEqual(
    cycles,
    [],
    `Circular imports detected in apps/hub-worker/src:\n${cycles.map((c) => "  " + c.join(" -> ")).join("\n")}`
  );
});
