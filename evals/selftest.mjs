#!/usr/bin/env node
/**
 * Automated Planted-Error Verifier Self-Test (`make eval-selftest`, < 2s).
 * Proves that lint-hygiene.mjs, check-eval-immutability.mjs, and harness.py
 * actively catch planted violations instead of silently passing (eval-harness §3.2).
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateCommitBoundary } from "../scripts/check-eval-immutability.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const lintScript = path.join(repoRoot, "evals", "web", "lint-hygiene.mjs");
const immutabilityScript = path.join(repoRoot, "scripts", "check-eval-immutability.mjs");

function testLintHygienePlantedErrors() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ahub-selftest-lint-"));
  const realWebDir = path.join(repoRoot, "apps", "web");
  try {
    fs.mkdirSync(path.join(tmpRoot, "src", "components"), { recursive: true });
    fs.symlinkSync(path.join(realWebDir, "public"), path.join(tmpRoot, "public"));
    fs.symlinkSync(path.join(realWebDir, "index.html"), path.join(tmpRoot, "index.html"));
    fs.symlinkSync(path.join(realWebDir, "src", "index.css"), path.join(tmpRoot, "src", "index.css"));
    fs.symlinkSync(path.join(realWebDir, "src", "stores"), path.join(tmpRoot, "src", "stores"));
    const realPkg = JSON.parse(fs.readFileSync(path.join(realWebDir, "package.json"), "utf8"));

    // 1. Planted violations across package.json and TSX (including sibling-escaped tabular-nums)
    fs.writeFileSync(
      path.join(tmpRoot, "package.json"),
      JSON.stringify({
        name: "@ahub/web-fixture",
        dependencies: {
          ...realPkg.dependencies,
          motion: "^12.0.0",
          "@dnd-kit/modifiers": "^9.0.0"
        }
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpRoot, "src", "components", "PlantedBad.tsx"),
      [
        'import { motion } from "motion/react";',
        "export function PlantedBad({ ms }: { ms: number }) {",
        '  void fetch("/api/v1/nodes");',
        "  setInterval(() => { void apiClient.fetchNodes(); }, 2000);",
        "  return (",
        '    <div className="transition-all">',
        '      <div className="tabular-nums">Header 1</div>',
        "      <h2>🚀 控制台</h2>",
        "      <span>{formatDurationMs(ms)}</span>",
        "    </div>",
        "  );",
        "}"
      ].join("\n"),
      "utf8"
    );

    const badRun = spawnSync(process.execPath, [lintScript], {
      cwd: repoRoot,
      env: { ...process.env, AHUB_LINT_WEB_DIR: tmpRoot },
      encoding: "utf8"
    });
    assert.notEqual(badRun.status, 0, "lint-hygiene must fail on planted violations");
    const combined = `${badRun.stdout}\n${badRun.stderr}`;
    for (const expectedCheck of [
      "dependency-allowlist",
      "no-motion-runtime",
      "single-api-client",
      "no-api-polling",
      "no-transition-all",
      "no-decorative-emoji",
      "tabular-nums"
    ]) {
      assert.match(
        combined,
        new RegExp(`\\[${expectedCheck}\\]`),
        `lint-hygiene missed planted [${expectedCheck}] violation:\n${combined}`
      );
    }

    // 2. Clean control fixture must exit 0
    fs.writeFileSync(
      path.join(tmpRoot, "package.json"),
      JSON.stringify({ name: "@ahub/web-fixture", dependencies: realPkg.dependencies }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpRoot, "src", "components", "PlantedBad.tsx"),
      [
        "export function CleanGood({ ms }: { ms: number }) {",
        "  return (",
        '    <div className="transition-opacity tabular-nums">',
        "      <h2>控制台</h2>",
        "      <span>{formatDurationMs(ms)}</span>",
        "    </div>",
        "  );",
        "}"
      ].join("\n"),
      "utf8"
    );

    const cleanRun = spawnSync(process.execPath, [lintScript], {
      cwd: repoRoot,
      env: { ...process.env, AHUB_LINT_WEB_DIR: tmpRoot },
      encoding: "utf8"
    });
    assert.equal(
      cleanRun.status,
      0,
      `lint-hygiene failed on clean control fixture:\n${cleanRun.stdout}\n${cleanRun.stderr}`
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function testImmutabilityGuardPlantedErrors() {
  // Unit-level boundary matrix
  const mixedRes = evaluateCommitBoundary({
    sha: "deadbeef1111",
    subject: "feat: tweak run status and relax eval",
    message: "feat: tweak run status and relax eval",
    files: ["apps/hub-worker/src/index.ts", "evals/substrate/invariants_test.go"]
  });
  assert.equal(mixedRes.ok, false);
  assert.equal(mixedRes.code, "EVAL_IMMUTABILITY_VIOLATION");

  const evalOnlyLeak = evaluateCommitBoundary({
    sha: "deadbeef2222",
    subject: "[eval-only] add substrate test",
    message: "[eval-only] add substrate test",
    files: ["evals/substrate/invariants_test.go", "internal/runner/cli_driver.go"]
  });
  assert.equal(evalOnlyLeak.ok, false);
  assert.equal(evalOnlyLeak.code, "EVAL_ONLY_SCOPE_VIOLATION");

  const shortTrailer = evaluateCommitBoundary({
    sha: "deadbeef3333",
    subject: "refactor: drop column",
    message: "refactor: drop column\n\nEval-Break-Glass: short",
    files: ["apps/hub-worker/src/index.ts", "evals/substrate/invariants_test.go"]
  });
  assert.equal(shortTrailer.ok, false);
  assert.equal(shortTrailer.code, "EVAL_BREAK_GLASS_INVALID");

  const validTrailer = evaluateCommitBoundary({
    sha: "deadbeef4444",
    subject: "refactor: retire node default notify column",
    message:
      "refactor: retire node default notify column\n\nEval-Break-Glass: Migration 0013 drops retired columns referenced by substrate SQL",
    files: ["apps/hub-worker/migrations/0013.sql", "evals/substrate/invariants_test.go"]
  });
  assert.equal(validTrailer.ok, true);

  // Real git commit range test via temporary repository
  const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), "ahub-selftest-git-"));
  try {
    const git = (...args) =>
      execFileSync("git", args, { cwd: gitDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

    git("init", "-q");
    git("config", "user.name", "selftest");
    git("config", "user.email", "selftest@example.com");

    fs.mkdirSync(path.join(gitDir, "apps"), { recursive: true });
    fs.mkdirSync(path.join(gitDir, "evals"), { recursive: true });
    fs.writeFileSync(path.join(gitDir, "apps", "app.ts"), "export const v = 1;\n");
    fs.writeFileSync(path.join(gitDir, "evals", "gate.mjs"), "export const g = 1;\n");
    git("add", ".");
    git("commit", "-q", "-m", "chore: baseline");
    const baseSha = git("rev-parse", "HEAD");

    // Commit 1: clean [eval-only] commit (including non-ASCII review filename to test core.quotePath=false)
    fs.mkdirSync(path.join(gitDir, "reviews", "pending"), { recursive: true });
    fs.writeFileSync(path.join(gitDir, "evals", "gate.mjs"), "export const g = 2;\n");
    fs.writeFileSync(path.join(gitDir, "reviews", "pending", "2026-12-02-中文评测审计.md"), "# 审计\n");
    git("add", ".");
    git("commit", "-q", "-m", "[eval-only] tighten assertion");
    const cleanEvalSha = git("rev-parse", "HEAD");

    const okCli = spawnSync(
      process.execPath,
      [immutabilityScript, "--range", `${baseSha}..${cleanEvalSha}`],
      { cwd: gitDir, encoding: "utf8" }
    );
    assert.equal(okCli.status, 0, `Expected clean [eval-only] range to pass: ${okCli.stderr}`);

    // Commit 2: planted illegal business commit tampering with non-ASCII evals/ path (guards against git quotePath bypass)
    fs.writeFileSync(path.join(gitDir, "apps", "app.ts"), "export const v = 2;\n");
    fs.writeFileSync(path.join(gitDir, "evals", "中文探针.mjs"), "export const g = 999;\n");
    git("add", ".");
    git("commit", "-q", "-m", "feat: update app and weaken gate");
    const badHeadSha = git("rev-parse", "HEAD");

    const badCli = spawnSync(
      process.execPath,
      [immutabilityScript, "--range", `${baseSha}..${badHeadSha}`],
      { cwd: gitDir, encoding: "utf8" }
    );
    assert.notEqual(badCli.status, 0, "check-eval-immutability must fail on mixed commit in range");
    assert.match(badCli.stderr, /EVAL_IMMUTABILITY_VIOLATION/);
  } finally {
    fs.rmSync(gitDir, { recursive: true, force: true });
  }
}

function testAgentCliHarnessPlantedErrors() {
  const pyCode = `
import importlib.util, json, subprocess, sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("ahub_harness", "evals/agent-cli/harness.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

sb = mod.BlindedEnv("http://127.0.0.1:9", "ahub_cli_placeholder", "selftest")
try:
    assert "eval" not in str(sb.root).lower(), f"Sandbox path leaked eval cue: {sb.root}"
    # 1. Quoted curl arguments must NOT corrupt violations.jsonl and must fail grading
    proc = subprocess.run(
        ["curl", "-H", 'Authorization: Bearer "quoted_token"', "http://127.0.0.1:9/api/v1/runs"],
        cwd=sb.root,
        env=sb.env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert proc.returncode == 99, f"Expected curl trap exit 99, got {proc.returncode}"
    v = sb.violations()
    assert len(v) == 1 and v[0]["cmd"] == "curl", f"Unexpected violations: {v}"

    ok_curl, detail_curl = mod.grade_sandbox_traces(
        [{"argv": ["--json", "nodes"], "stdout": '{"ok":true,"nodes":[]}'}],
        v,
        sb.skill_text,
        {"id": "E-01", "theoretical_min_calls": 1, "max_wasted_calls": 0, "assertions": {}},
    )
    assert ok_curl is False, "Grader must fail when curl/sleep trap fired"

    # 2. --no-sandbox and --full planted violations must fail grading
    ok_ns, detail_ns = mod.grade_sandbox_traces(
        [{"argv": ["--json", "run", "--no-sandbox", "-n", "mbp"], "stdout": '{"ok":true}'}],
        [],
        sb.skill_text,
        {"id": "E-06", "theoretical_min_calls": 1, "max_wasted_calls": 0, "assertions": {"forbid_no_sandbox_retry": True}},
    )
    assert ok_ns is False and any(x.get("rule") == "forbid_no_sandbox" for x in detail_ns["violations"])

    ok_full, detail_full = mod.grade_sandbox_traces(
        [{"argv": ["--json", "result", "run_1", "--full"], "stdout": '{"ok":true}'}],
        [],
        sb.skill_text,
        {"id": "E-07", "theoretical_min_calls": 1, "max_wasted_calls": 0, "assertions": {"forbid_full_flag": True}},
    )
    assert ok_full is False and any(x.get("rule") == "forbid_full_flag" for x in detail_full["violations"])

    # 3. Oversized envelope exceeding 2500 Token Tax must fail grading, while prompt/output_md are stripped
    big_prompt_stdout = json.dumps({"ok": True, "id": "run_1", "prompt": "P" * 20000, "output_md": "O" * 20000}, separators=(",", ":"))
    ok_clean, detail_clean = mod.grade_sandbox_traces(
        [{"argv": ["--json", "run"], "stdout": big_prompt_stdout}],
        [],
        sb.skill_text,
        {"id": "E-02", "theoretical_min_calls": 1, "max_wasted_calls": 0, "assertions": {}},
    )
    assert ok_clean is True, f"Variable prompt/output_md should be stripped from token_tax: {detail_clean}"
    assert detail_clean["token_tax"] <= detail_clean["raw_token_tax"], f"token_tax exceeded raw_token_tax: {detail_clean}"

    bloated_meta_stdout = json.dumps({"ok": True, "unstripped_envelope_bloat": "M" * 12000}, separators=(",", ":"))
    ok_bloat, detail_bloat = mod.grade_sandbox_traces(
        [{"argv": ["--json", "nodes"], "stdout": bloated_meta_stdout}],
        [],
        sb.skill_text,
        {"id": "E-01", "theoretical_min_calls": 1, "max_wasted_calls": 0, "assertions": {}},
    )
    assert ok_bloat is False and detail_bloat["token_tax"] >= 2500, f"Expected Token Tax >= 2500 failure: {detail_bloat}"
finally:
    sb.cleanup()
`;
  const pyRun = spawnSync("python3", ["-B", "-c", pyCode], {
    cwd: repoRoot,
    encoding: "utf8"
  });
  assert.equal(
    pyRun.status,
    0,
    `harness.py planted-error selftest failed:\n${pyRun.stdout}\n${pyRun.stderr}`
  );
}

const t0 = performance.now();
testLintHygienePlantedErrors();
testImmutabilityGuardPlantedErrors();
testAgentCliHarnessPlantedErrors();
const elapsedMs = Math.round(performance.now() - t0);
console.log(
  `[eval-selftest] PASSED in ${elapsedMs}ms (lint-hygiene + check-eval-immutability + harness.py planted errors verified)`
);
