#!/usr/bin/env node
/**
 * Dual-channel per-commit Immutable Verifier Guard (docs/07-eval-framework.md §5.1, Decision E1 Plan B).
 *
 * Enforces on both `push` and `pull_request` (and local `--range` / `--commit` checks):
 * 1. Regular business commits (subject NOT prefixed with `[eval-only]`) MUST NOT modify `evals/**`
 *    or `scripts/check-eval-immutability.mjs`.
 * 2. `[eval-only]` commits MUST NOT modify production code (`apps/**`, `cmd/**`, `internal/**`,
 *    `packages/**`, `skills/**`, etc.); only `evals/**`, guard scripts, workflows, Makefile, and
 *    governance/review docs are permitted.
 * 3. Breaking contract/schema retirements that genuinely require lockstep verifier updates may pass
 *    ONLY with a protected PR label `eval-break-glass` or an explicit non-empty commit trailer
 *    `Eval-Break-Glass: <reason>` (minimum 8 characters of audit rationale).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BREAK_GLASS_LABEL = "eval-break-glass";
const BREAK_GLASS_TRAILER_RE = /^Eval-Break-Glass:\s*(.+)$/im;
const ZERO_SHA_RE = /^0+$/;

function parseArgs(argv) {
  let repo = process.cwd();
  let range = "";
  let commit = "";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo" && i + 1 < argv.length) {
      repo = path.resolve(argv[++i]);
    } else if (a.startsWith("--repo=")) {
      repo = path.resolve(a.slice("--repo=".length));
    } else if (a === "--range" && i + 1 < argv.length) {
      range = argv[++i];
    } else if (a.startsWith("--range=")) {
      range = a.slice("--range=".length);
    } else if (a === "--commit" && i + 1 < argv.length) {
      commit = argv[++i];
    } else if (a.startsWith("--commit=")) {
      commit = a.slice("--commit=".length);
    } else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node scripts/check-eval-immutability.mjs [--repo <dir>] [--range <base..head>] [--commit <sha>]"
      );
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return { repo, range, commit };
}

function git(repo, args) {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

export function isEvalProtectedPath(relPath) {
  const norm = relPath.replace(/\\/g, "/");
  return norm.startsWith("evals/") || norm === "scripts/check-eval-immutability.mjs";
}

export function isEvalOnlyAllowedPath(relPath) {
  const norm = relPath.replace(/\\/g, "/");
  if (isEvalProtectedPath(norm)) return true;
  if (norm.startsWith(".github/workflows/")) return true;
  if (norm.startsWith("reviews/")) return true;
  return (
    norm === "Makefile" ||
    norm === "AGENTS.md" ||
    norm === ".gitignore" ||
    norm === "docs/07-eval-framework.md" ||
    norm === "docs/06-roadmap-and-verification.md"
  );
}

export function extractBreakGlassReason(commitMessage) {
  const match = BREAK_GLASS_TRAILER_RE.exec(commitMessage);
  if (!match) return null;
  const reason = match[1].trim();
  if (reason.length < 8) {
    return { valid: false, reason };
  }
  return { valid: true, reason };
}

export function evaluateCommitBoundary({
  sha = "00000000",
  subject = "",
  message = "",
  files = [],
  prBreakGlassLabel = false
}) {
  const trimmedSubject = subject.trim();
  const isEvalOnly = /^\[eval-only\]/i.test(trimmedSubject);
  const bg = extractBreakGlassReason(message);

  if (prBreakGlassLabel) {
    return {
      ok: true,
      mode: "break-glass-label",
      audit: `PR label '${BREAK_GLASS_LABEL}' authorized commit ${sha.slice(0, 8)}`
    };
  }

  if (bg) {
    if (!bg.valid) {
      return {
        ok: false,
        code: "EVAL_BREAK_GLASS_INVALID",
        detail: `Commit ${sha.slice(0, 8)} ('${trimmedSubject}') has an 'Eval-Break-Glass:' trailer shorter than 8 characters (${JSON.stringify(bg.reason)}). Provide a concrete audit rationale.`
      };
    }
    return {
      ok: true,
      mode: "break-glass-trailer",
      audit: `Commit ${sha.slice(0, 8)} authorized via Eval-Break-Glass: ${bg.reason}`
    };
  }

  if (isEvalOnly) {
    const illegalProdFiles = files.filter((f) => !isEvalOnlyAllowedPath(f));
    if (illegalProdFiles.length > 0) {
      return {
        ok: false,
        code: "EVAL_ONLY_SCOPE_VIOLATION",
        detail: `[eval-only] commit ${sha.slice(0, 8)} ('${trimmedSubject}') modified production path(s): ${illegalProdFiles.join(", ")}. Split business code into a separate non-[eval-only] commit.`
      };
    }
    return { ok: true, mode: "eval-only" };
  }

  const touchedEvalFiles = files.filter((f) => isEvalProtectedPath(f));
  if (touchedEvalFiles.length > 0) {
    return {
      ok: false,
      code: "EVAL_IMMUTABILITY_VIOLATION",
      detail: `Business commit ${sha.slice(0, 8)} ('${trimmedSubject}') modified protected verifier path(s): ${touchedEvalFiles.join(", ")}. Move evals/ changes into a dedicated '[eval-only] ...' commit, or add 'Eval-Break-Glass: <reason>' trailer for breaking schema/dependency retirements.`
    };
  }

  return { ok: true, mode: "business" };
}

function resolveGitHubContext(repo) {
  const eventName = process.env.GITHUB_EVENT_NAME ?? "";
  const eventPath = process.env.GITHUB_EVENT_PATH ?? "";
  let eventPayload = null;
  if (eventPath && fs.existsSync(eventPath)) {
    try {
      eventPayload = JSON.parse(fs.readFileSync(eventPath, "utf8"));
    } catch {
      eventPayload = null;
    }
  }

  const labels = Array.isArray(eventPayload?.pull_request?.labels)
    ? eventPayload.pull_request.labels.map((l) => String(l?.name ?? "").toLowerCase())
    : [];
  const prBreakGlassLabel = labels.includes(BREAK_GLASS_LABEL);

  if (eventName === "pull_request") {
    const baseSha = process.env.GITHUB_BASE_SHA || eventPayload?.pull_request?.base?.sha || "";
    const headSha = process.env.GITHUB_HEAD_SHA || eventPayload?.pull_request?.head?.sha || "HEAD";
    if (baseSha && !ZERO_SHA_RE.test(baseSha)) {
      return { range: `${baseSha}..${headSha}`, prBreakGlassLabel };
    }
  }

  if (eventName === "push") {
    const before = eventPayload?.before ?? "";
    const after = eventPayload?.after || process.env.GITHUB_SHA || "HEAD";
    const ref = process.env.GITHUB_REF ?? "";
    if (ref.startsWith("refs/tags/")) {
      return { commit: after, prBreakGlassLabel: false };
    }
    if (before && !ZERO_SHA_RE.test(before)) {
      try {
        git(repo, ["cat-file", "-e", `${before}^{commit}`]);
        return { range: `${before}..${after}`, prBreakGlassLabel: false };
      } catch {
        return { commit: after, prBreakGlassLabel: false };
      }
    }
    return { commit: after, prBreakGlassLabel: false };
  }

  return { commit: "HEAD", prBreakGlassLabel: false };
}

function inspectRepoCommits(repo, { range = "", commit = "", prBreakGlassLabel = false }) {
  let shas = [];
  if (range) {
    const out = git(repo, ["rev-list", "--no-merges", range]);
    shas = out ? out.split(/\r?\n/).filter(Boolean) : [];
  } else {
    const target = commit || "HEAD";
    const resolved = git(repo, ["rev-parse", `${target}^{commit}`]);
    const parents = git(repo, ["rev-list", "--parents", "-n", "1", resolved]).split(/\s+/);
    // Skip merge commits (>1 parent) just like --no-merges
    if (parents.length <= 2) {
      shas = [resolved];
    }
  }

  if (shas.length === 0) {
    console.log("Immutable Verifier Guard PASSED (0 non-merge commits in range)");
    return 0;
  }

  const violations = [];
  const audits = [];
  for (const sha of shas) {
    const subject = git(repo, ["show", "-s", "--format=%s", sha]);
    const message = git(repo, ["show", "-s", "--format=%B", sha]);
    const diffOut = git(repo, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", sha]);
    const files = diffOut ? diffOut.split(/\r?\n/).filter(Boolean) : [];

    const verdict = evaluateCommitBoundary({
      sha,
      subject,
      message,
      files,
      prBreakGlassLabel
    });
    if (!verdict.ok) {
      violations.push(`[${verdict.code}] ${verdict.detail}`);
    } else if (verdict.audit) {
      audits.push(verdict.audit);
    }
  }

  for (const note of audits) {
    console.log(`[AUDIT] ${note}`);
  }

  if (violations.length > 0) {
    console.error("Immutable Verifier Guard FAILED:");
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    return 1;
  }

  console.log(`Immutable Verifier Guard PASSED (${shas.length} commit(s) verified)`);
  return 0;
}

const selfPath = fileURLToPath(import.meta.url);
const isDirectMain =
  Boolean(process.argv[1]) &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);

if (isDirectMain) {
  const cli = parseArgs(process.argv.slice(2));
  const ctx =
    cli.range || cli.commit
      ? { range: cli.range, commit: cli.commit, prBreakGlassLabel: false }
      : resolveGitHubContext(cli.repo);
  process.exit(inspectRepoCommits(cli.repo, ctx));
}
