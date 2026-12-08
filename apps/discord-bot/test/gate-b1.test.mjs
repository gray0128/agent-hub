import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(TEST_DIR, "..");
const REPO_ROOT = path.resolve(APP_DIR, "../..");
const SRC_DIR = path.join(APP_DIR, "src");
const DEPLOY_DIR = path.join(APP_DIR, "deploy");

const ALLOWED_DISCORD_BOT_DEPENDENCIES = new Set([
  "@ahub/contracts",
  "@earendil-works/pi-durable",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-schema",
  "@earendil-works/pi-mcp",
  "@earendil-works/chord",
  "discord.js",
  "croner"
]);

function walkFiles(dir, predicate = () => true) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath, predicate));
    } else if (entry.isFile() && predicate(fullPath)) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

describe("B-10: Gate B1 static zero-coupling and packaging hygiene", () => {
  it("apps/discord-bot/src/** contains zero frozen/forbidden endpoints or deprecated columns", () => {
    const tsFiles = walkFiles(SRC_DIR, (p) => p.endsWith(".ts"));
    assert.ok(tsFiles.length > 0, "Expected TypeScript source files under apps/discord-bot/src");

    const forbiddenPatterns = [
      { label: "/api/v1/board", re: /\/api\/v1\/board/ },
      { label: "/api/v1/plans", re: /\/api\/v1\/plans/ },
      { label: "/retry", re: /\/retry\b/ },
      { label: "remote_control_url", re: /\bremote_control_url\b/ },
      { label: "artifact_r2_key", re: /\bartifact_r2_key\b/ },
      { label: "providers/all", re: /providers\/all/ },
      {
        label: "POST /api/v1/runs/*/resolve endpoint",
        re: /\/(?:api\/v1\/)?runs\/[^\s"'`]+\/resolve\b/
      }
    ];

    const violations = [];
    for (const filePath of tsFiles) {
      const rel = path.relative(REPO_ROOT, filePath);
      const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        for (const pattern of forbiddenPatterns) {
          if (pattern.re.test(line)) {
            violations.push(`${rel}:${i + 1} matched ${pattern.label}: ${line.trim()}`);
          }
        }
      }
    }

    assert.deepEqual(violations, [], `Gate B1 forbidden references found:\n${violations.join("\n")}`);
  });

  it("apps/hub-worker/package.json dependencies remains strictly ['@ahub/contracts']", () => {
    const workerPkgPath = path.join(REPO_ROOT, "apps/hub-worker/package.json");
    const workerPkg = JSON.parse(fs.readFileSync(workerPkgPath, "utf8"));
    const deps = Object.keys(workerPkg.dependencies ?? {});
    assert.deepEqual(deps, ["@ahub/contracts"]);
  });

  it("apps/discord-bot/package.json dependencies stay strictly within RFC-0005 §3.2 allowlist", () => {
    const botPkgPath = path.join(APP_DIR, "package.json");
    const botPkg = JSON.parse(fs.readFileSync(botPkgPath, "utf8"));
    const deps = Object.keys(botPkg.dependencies ?? {});
    assert.ok(deps.length > 0, "Expected runtime dependencies in apps/discord-bot/package.json");

    const disallowed = deps.filter((dep) => !ALLOWED_DISCORD_BOT_DEPENDENCIES.has(dep));
    assert.deepEqual(
      disallowed,
      [],
      `Dependencies outside RFC-0005 §3.2 allowlist: ${disallowed.join(", ")}`
    );
  });

  it("apps/discord-bot/deploy/** contains zero real secrets, local /Users/ paths, or private domains", () => {
    const deployFiles = walkFiles(DEPLOY_DIR);
    assert.ok(deployFiles.length >= 3, "Expected deploy artifacts under apps/discord-bot/deploy");

    const allowedHostnames = new Set([
      "ahub.bobocai.win",
      "api.minimaxi.com",
      "proxy.example.com",
      "example.com"
    ]);
    const forbiddenLiterals = [
      { label: "ahub_adm_ token", re: /ahub_(?:adm|cli|nod)_/ },
      { label: "sk- token", re: /\bsk-[A-Za-z0-9_-]*/ },
      { label: "ghp_ token", re: /\bghp_[A-Za-z0-9_-]*/ },
      { label: "personal /Users/ path", re: /\/Users\// },
      { label: "Tailscale magic DNS domain", re: /\.ts\.net\b/i }
    ];

    const violations = [];
    for (const filePath of deployFiles) {
      const rel = path.relative(REPO_ROOT, filePath);
      const content = fs.readFileSync(filePath, "utf8");
      const lines = content.split(/\r?\n/);

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        for (const item of forbiddenLiterals) {
          if (item.re.test(line)) {
            violations.push(`${rel}:${i + 1} matched ${item.label}`);
          }
        }

        const urlMatches = line.matchAll(/https?:\/\/([A-Za-z0-9.-]+)/g);
        for (const match of urlMatches) {
          const host = match[1].toLowerCase();
          if (!allowedHostnames.has(host)) {
            violations.push(`${rel}:${i + 1} uses non-allowlisted domain '${host}'`);
          }
        }
      }
    }

    assert.deepEqual(violations, [], `Deploy hygiene violations:\n${violations.join("\n")}`);
  });
});
