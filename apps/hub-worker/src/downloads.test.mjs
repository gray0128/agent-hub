import assert from "node:assert/strict";
import test from "node:test";
import "../test/helpers/ts-loader.mjs";

const worker = (await import("./index.ts")).default;
const {
  handleBinaryDownload,
  handleBootstrapMd,
  handleClientBootstrapMd,
  handleInstallSh,
  handleSkillMd,
  handleSkillReference,
  handleVersionJson
} = await import("./downloads.ts");

test("handleBootstrapMd injects HUB_PUBLIC_URL across all placeholders", async () => {
  const req = new Request("https://ignored.example/dl/bootstrap.md");
  const resp = handleBootstrapMd(req, { HUB_PUBLIC_URL: "https://hub.custom.example/" });
  assert.equal(resp.status, 200);
  assert.equal(resp.headers.get("Content-Type"), "text/markdown; charset=utf-8");

  const text = await resp.text();
  assert.equal(text.includes("__HUB_URL__"), false, "no raw __HUB_URL__ placeholder should remain");
  assert.equal(text.includes("https://hub.custom.example/dl/install.sh"), true);
  assert.equal(text.includes("ahub node init"), true);
  assert.equal(text.includes("--token-stdin"), true);
  assert.equal(text.includes(".grok/skills"), true);
});

test("handleClientBootstrapMd injects HUB_PUBLIC_URL and enforces client isolation rules", async () => {
  const req = new Request("https://ignored.example/dl/client-bootstrap.md");
  const resp = handleClientBootstrapMd(req, { HUB_PUBLIC_URL: "https://hub.custom.example/" });
  assert.equal(resp.status, 200);
  assert.equal(resp.headers.get("Content-Type"), "text/markdown; charset=utf-8");
  assert.equal(resp.headers.get("Cache-Control"), "no-store");

  const text = await resp.text();
  assert.equal(text.includes("__HUB_URL__"), false, "no raw __HUB_URL__ placeholder should remain");
  assert.equal(text.includes("https://hub.custom.example/dl/install.sh"), true);
  assert.equal(text.includes("update --no-restart --json"), true);
  assert.equal(text.includes("auth status --json"), true);
  assert.equal(text.includes("auth login --url https://hub.custom.example --token-stdin"), true);
  assert.equal(text.includes("AHUB_CONFIG_DIR"), true);
  assert.equal(text.includes(".grok/skills"), true);
  assert.equal(text.includes("严禁执行"), true);
  assert.equal(text.includes("ahub node init"), true);
  assert.equal(text.includes("prompt_preview"), true);
  assert.equal(text.includes("严格脱敏"), true);
  assert.equal(text.includes("派单时") || text.includes("下发时"), true);
  assert.equal(text.includes("读取 `prompt`"), false);
});

test("handleSkillMd includes redacted dispatched prompt reporting rule and stays <= 1800 B", async () => {
  const resp = handleSkillMd();
  assert.equal(resp.status, 200);
  assert.equal(resp.headers.get("Content-Type"), "text/markdown; charset=utf-8");
  const text = await resp.text();
  assert.ok(Buffer.byteLength(text, "utf8") <= 1800, `SKILL.md exceeded 1800 bytes: ${Buffer.byteLength(text, "utf8")}`);
  assert.equal(text.includes("masked prompt"), true);
  assert.match(text, /mask tokens, passwords, keys, and webhook secrets/i);
  assert.match(text, /(?:at|on) dispatch/);
  assert.match(text, /never call `ahub result` post-run (?:just )?for raw `prompt`/);
  assert.equal(text.includes("fetch `prompt` via `ahub result"), false);
  assert.equal(text.includes("references/coordination-and-dag.md"), true);
});

test("handleSkillReference serves coordination-and-dag.md <= 1800 B and rejects traversal/unknown/prototype keys with JSON 404", async () => {
  const refResp = handleSkillReference("coordination-and-dag.md");
  assert.equal(refResp.status, 200);
  assert.equal(refResp.headers.get("Content-Type"), "text/markdown; charset=utf-8");
  assert.equal(refResp.headers.get("Cache-Control"), "public, max-age=60");
  const refText = await refResp.text();
  assert.ok(
    Buffer.byteLength(refText, "utf8") <= 1800,
    `coordination-and-dag.md exceeded 1800 bytes: ${Buffer.byteLength(refText, "utf8")}`
  );
  assert.equal(refText.includes("ahub board ask"), true);
  assert.equal(refText.includes("ahub plan"), true);
  assert.equal(refText.includes("RESULT_SCHEMA_MISMATCH"), true);

  assert.throws(() => handleSkillReference("constructor"), (err) => {
    return err?.status === 404 && err?.code === "NOT_FOUND";
  });
  assert.throws(() => handleSkillReference("../SKILL.md"), (err) => {
    return err?.status === 404 && err?.code === "NOT_FOUND";
  });

  const envWithSpaFallback = {
    ASSETS: {
      async fetch() {
        return new Response("<!doctype html><html><body>SPA</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" }
        });
      }
    }
  };
  const ctx = { waitUntil() {} };

  const okFetchResp = await worker.fetch(
    new Request("https://ahub.bobocai.win/skill/references/coordination-and-dag.md"),
    envWithSpaFallback,
    ctx
  );
  assert.equal(okFetchResp.status, 200);
  assert.equal(okFetchResp.headers.get("Content-Type"), "text/markdown; charset=utf-8");

  for (const [method, url] of [
    ["GET", "https://ahub.bobocai.win/skill/references/unknown.md"],
    ["GET", "https://ahub.bobocai.win/skill/references/..%2fSKILL.md"],
    ["GET", "https://ahub.bobocai.win/skill/references/%2e%2e%2fSKILL.md"],
    ["GET", "https://ahub.bobocai.win/skill/references/sub/coordination-and-dag.md"],
    ["GET", "https://ahub.bobocai.win/skill/references/constructor"],
    ["GET", "https://ahub.bobocai.win/skill/references/"],
    ["POST", "https://ahub.bobocai.win/skill/references/coordination-and-dag.md"]
  ]) {
    const resp = await worker.fetch(new Request(url, { method }), envWithSpaFallback, ctx);
    assert.equal(resp.status, 404, `${method} ${url} must return 404, got ${resp.status}`);
    assert.match(resp.headers.get("Content-Type") ?? "", /^application\/json/);
    const body = await resp.json();
    assert.equal(body.ok, false);
    assert.equal(body.error?.code, "NOT_FOUND");
  }
});

test("handleInstallSh injects HUB_PUBLIC_URL cleanly", async () => {
  const req = new Request("https://hub.local.example/dl/install.sh");
  const resp = handleInstallSh(req, { HUB_PUBLIC_URL: "https://hub.custom.example" });
  assert.equal(resp.status, 200);
  const script = await resp.text();
  assert.equal(script.includes("__HUB_URL__"), false);
  assert.equal(script.includes('HUB_URL="${AHUB_URL:-https://hub.custom.example}"'), true);
});

test("handleBinaryDownload accepts ahub-<os>-<arch> and rejects short names", async () => {
  const okResp = await handleBinaryDownload("ahub-darwin-arm64", {});
  assert.equal(okResp.status, 302);
  assert.equal(
    okResp.headers.get("Location"),
    "https://github.com/gray0128/agent-hub/releases/latest/download/ahub-darwin-arm64"
  );

  await assert.rejects(() => handleBinaryDownload("darwin-arm64", {}), (err) => {
    return err?.status === 404 && err?.code === "NOT_FOUND";
  });
});

test("handleVersionJson sets Cache-Control: public, max-age=60 on both upstream proxy and fallback responses", async () => {
  const fallbackReq = new Request("https://hub.custom.example/dl/version.json");
  const fallbackResp = await handleVersionJson(fallbackReq, {});
  assert.equal(fallbackResp.status, 200);
  assert.equal(fallbackResp.headers.get("Content-Type"), "application/json; charset=utf-8");
  assert.equal(fallbackResp.headers.get("Cache-Control"), "public, max-age=60");
  const fallbackBody = await fallbackResp.json();
  assert.equal(fallbackBody.version, "v0.1.0");
  assert.equal(fallbackBody.assets.darwin_arm64.url, "https://hub.custom.example/dl/ahub-darwin-arm64");

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(url, "https://releases.example.com/v1/version.json");
    return new Response(JSON.stringify({ version: "v9.9.9", assets: {} }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };
  try {
    const proxyResp = await handleVersionJson(fallbackReq, {
      RELEASE_BASE_URL: "https://releases.example.com/v1/"
    });
    assert.equal(proxyResp.status, 200);
    assert.equal(proxyResp.headers.get("Content-Type"), "application/json; charset=utf-8");
    assert.equal(proxyResp.headers.get("Cache-Control"), "public, max-age=60");
    const proxyBody = await proxyResp.json();
    assert.equal(proxyBody.version, "v9.9.9");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("bootstrap assets isolate client commands and bound the agent context", async () => {
  const request = new Request("https://hub.custom.example/dl/bootstrap.md");
  const node = await handleBootstrapMd(request, {}).text();
  const client = await handleClientBootstrapMd(request, {}).text();
  assert.ok(Buffer.byteLength(node) <= 5000, "node-bootstrap-budget");
  assert.ok(Buffer.byteLength(client) <= 2500, "client-bootstrap-budget");
  const scripts = [...client.matchAll(/```sh\n([\s\S]*?)```/g)].map(match => match[1]).join("\n");
  assert.match(scripts, /auth login .*--token-stdin/);
  assert.doesNotMatch(scripts, /\bnode\s+(?:init|serve|service)\b/);
  assert.ok(scripts.indexOf("AHUB_CONFIG_DIR") >= 0 && scripts.indexOf("AHUB_CONFIG_DIR") < scripts.indexOf("auth status"));
  for (const body of [node, client]) {
    assert.match(body, /skill install/);
    assert.match(body, /references\/coordination-and-dag\.md/);
    assert.doesNotMatch(body, /--token(?:[ =]|$)/m);
  }
});
