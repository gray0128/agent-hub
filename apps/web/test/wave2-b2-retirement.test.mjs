import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(testDir, "..");
const srcDir = path.join(webDir, "src");

if (typeof globalThis.window === "undefined") {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      location: {
        href: "https://ahub.bobocai.win/",
        origin: "https://ahub.bobocai.win",
        protocol: "https:",
        host: "ahub.bobocai.win",
        pathname: "/",
        search: "",
        hash: ""
      },
      history: {
        replaceState() {}
      },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis)
    }
  });
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = path.join(srcDir, specifier.slice(2));
      for (const ext of [".ts", ".tsx", ""]) {
        const candidate = `${target}${ext}`;
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return nextResolve(`file://${candidate}`, context);
        }
      }
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !specifier.endsWith(".ts") &&
      !specifier.endsWith(".tsx") &&
      !specifier.endsWith(".js") &&
      context.parentURL?.startsWith("file://")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      for (const ext of [".ts", ".tsx"]) {
        const candidate = path.resolve(parentDir, `${specifier}${ext}`);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return nextResolve(`${specifier}${ext}`, context);
        }
      }
    }
    return nextResolve(specifier, context);
  }
});

const { apiClient } = await import("../src/lib/api-client.ts");

function collectSourceFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

test("Wave 2 B2: apps/web/src contains zero retired default_notify_* or DEFAULT_NODE_NOTIFY_EVENTS references", () => {
  const retiredPattern =
    /\b(?:default_notify_key_id|default_notify_events|default_notify_valid|default_notify_key_name|default_notify_webhook_host|DEFAULT_NODE_NOTIFY_EVENTS)\b/;
  const offenders = [];
  for (const file of collectSourceFiles(srcDir)) {
    const content = fs.readFileSync(file, "utf8");
    const match = retiredPattern.exec(content);
    if (match) {
      offenders.push(`${path.relative(webDir, file)}: ${match[0]}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Retired node default-notify symbols must not remain in apps/web/src: ${offenders.join(", ")}`
  );
});

test("Wave 2 B2: InspectorPane replaces node default-notify binding UI with admin routes shortcut", () => {
  const inspectorSrc = fs.readFileSync(
    path.join(srcDir, "components/workbench/InspectorPane.tsx"),
    "utf8"
  );
  const appSrc = fs.readFileSync(path.join(srcDir, "App.tsx"), "utf8");

  assert.doesNotMatch(inspectorSrc, /node-default-notify-select/);
  assert.doesNotMatch(inspectorSrc, /node-notify-event-toggle-/);
  assert.doesNotMatch(inspectorSrc, /onUpdateNodeDefaultNotify/);
  assert.doesNotMatch(inspectorSrc, /eligibleBotKeys/);
  assert.match(inspectorSrc, /data-testid="inspector-open-notify-routes-btn"/);
  assert.match(inspectorSrc, /onOpenNotifyChannels\("routes"\)/);

  assert.doesNotMatch(appSrc, /handleUpdateNodeDefaultNotify/);
  assert.doesNotMatch(appSrc, /\bbotKeys\b/);
  assert.match(inspectorSrc, /const\s+canViewDeliveries\s*=\s*authScope\s*===\s*"admin"/);
  assert.match(
    inspectorSrc,
    /const\s+onOpenNotifyChannels\s*=\s*canViewDeliveries\s*\?\s*openBrowserNotify\s*:\s*undefined/
  );
});

test("Wave 2 B2: apiClient.patchNode sends clean PatchNodePayload without retired notify fields", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedMethod = "";
  let capturedBody = null;
  try {
    globalThis.fetch = async (url, init) => {
      capturedUrl = String(url);
      capturedMethod = init?.method ?? "GET";
      capturedBody = init?.body ? JSON.parse(String(init.body)) : null;
      return {
        ok: true,
        status: 200,
        redirected: false,
        url: capturedUrl,
        type: "basic",
        headers: new Headers({ "content-type": "application/json" }),
        async json() {
          return {
            ok: true,
            node: {
              id: "macmini",
              display_name: "Mac mini",
              os: "darwin",
              arch: "arm64",
              version: "0.3.1",
              capabilities: {},
              workspaces: [],
              status: "draining",
              max_concurrency: 6,
              active_runs_count: 0,
              last_seen_at: "2026-12-02T00:00:00.000Z",
              created_at: "2026-12-01T00:00:00.000Z",
              updated_at: "2026-12-02T00:00:00.000Z"
            }
          };
        }
      };
    };

    const res = await apiClient.patchNode("ahub_adm_test", "macmini", {
      status: "draining",
      max_concurrency: 6
    });
    assert.equal(capturedUrl, "/api/v1/nodes/macmini");
    assert.equal(capturedMethod, "PATCH");
    assert.deepEqual(capturedBody, { status: "draining", max_concurrency: 6 });
    assert.equal(res.node.status, "draining");
    assert.equal(res.node.max_concurrency, 6);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
