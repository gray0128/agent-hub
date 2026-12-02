import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import React from "react";
import { renderClientHtml, srcDir, webDir } from "./helpers/web-test-env.mjs";

const { apiClient } = await import("../src/lib/api-client.ts");
const { InspectorPane } = await import("../src/components/workbench/InspectorPane.tsx");
const { useFleetStore } = await import("../src/stores/fleet-store.ts");
const { useWorkbenchStore } = await import("../src/stores/workbench-store.ts");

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

test("Wave 2 B2: InspectorPane replaces node default-notify binding UI with admin routes shortcut", async () => {
  const sampleNode = {
    id: "macmini",
    display_name: "Mac mini",
    os: "darwin",
    arch: "arm64",
    version: "0.4.0",
    capabilities: { agents: { agy: { enabled: true, available: true } } },
    workspaces: [{ key: "demo", path: "/workspace/demo" }],
    status: "online",
    max_concurrency: 4,
    active_runs_count: 0,
    last_seen_at: "2026-12-02T00:00:00.000Z",
    created_at: "2026-12-02T00:00:00.000Z",
    updated_at: "2026-12-02T00:00:00.000Z"
  };
  useFleetStore.setState({ nodes: [sampleNode], selectedNodeId: "macmini" });

  useWorkbenchStore.setState({
    authStatus: "authenticated",
    authScope: "admin",
    activeTab: "control"
  });
  const adminHtml = await renderClientHtml(React.createElement(InspectorPane));
  assert.match(adminHtml, /data-testid="inspector-open-notify-routes-btn"/);
  assert.match(adminHtml, /data-testid="inspector-tab-deliveries"/);
  assert.doesNotMatch(adminHtml, /node-default-notify-select/);
  assert.doesNotMatch(adminHtml, /node-notify-event-toggle-/);

  useWorkbenchStore.setState({
    authStatus: "authenticated",
    authScope: "client",
    activeTab: "control"
  });
  const clientHtml = await renderClientHtml(React.createElement(InspectorPane));
  assert.doesNotMatch(clientHtml, /data-testid="inspector-open-notify-routes-btn"/);
  assert.doesNotMatch(clientHtml, /data-testid="inspector-tab-deliveries"/);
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
