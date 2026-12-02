import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CDPClient } from "./client.mjs";
import {
  ahubBin,
  apiJson,
  fakeAgentBin,
  getFreePort,
  killGroup,
  screenshotDir,
  sleep,
  waitForHttp,
  waitForSeedRunDone,
  workerDir
} from "./helpers.mjs";
import {
  buildEvalInitScript,
  closeHttpServer,
  createAccessTestServer,
  createMockDiscordServer,
  createMockExternalNotifyServer,
  createMockPushGateway,
  createUaSubscriptionMaterial,
  createVapidMaterial
} from "./servers.mjs";

export function resolveChromeBin() {
  const candidates = [
    process.env.AHUB_CHROME_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

export async function createEvalEnv() {
  const chromeBin = resolveChromeBin();
  if (!chromeBin) {
    throw new Error("Chrome binary not found for CDP runtime eval (set AHUB_CHROME_BIN or install Chrome/Chromium)");
  }
  if (!fs.existsSync(ahubBin) || !fs.existsSync(fakeAgentBin)) {
    throw new Error("Missing bin/ahub or bin/ahub-fakeagent (run make build-go build-fakeagent)");
  }
  const webEvalIndex = path.resolve(workerDir, "../web/dist-eval/index.html");
  if (!fs.existsSync(webEvalIndex)) {
    throw new Error("Missing apps/web/dist-eval/index.html (run make build-web-eval)");
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ahub-cdp-eval-"));
  const children = [];
  const extraTabs = new Set();
  let cdpClient = null;
  let jwksServer = null;
  let mockPushGateway = null;
  let mockExtNotifyServer = null;
  let mockDiscordServer = null;
  let swRegistrationId = null;
  let cleanedUp = false;

  async function cleanup() {
    if (cleanedUp) return;
    cleanedUp = true;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);

    for (const tab of extraTabs) {
      try {
        tab.close();
      } catch {
        // ignore
      }
    }
    extraTabs.clear();

    if (cdpClient) {
      cdpClient.close();
      cdpClient = null;
    }

    await closeHttpServer(mockExtNotifyServer?.server);
    await closeHttpServer(mockDiscordServer?.server);
    await closeHttpServer(mockPushGateway?.server);
    await closeHttpServer(jwksServer);

    for (const proc of children) {
      killGroup(proc);
    }

    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore temp dir removal error on exit
    }
  }

  function onSignal(signal) {
    const code = signal === "SIGINT" ? 130 : 143;
    void cleanup().finally(() => process.exit(code));
  }

  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    fs.mkdirSync(screenshotDir, { recursive: true });
    // Remove any legacy 01-*..05-* filenames so screenshot dir matches spec cleanly
    for (const name of fs.readdirSync(screenshotDir)) {
      if (/^0\d-.*\.png$/.test(name)) {
        fs.unlinkSync(path.join(screenshotDir, name));
      }
    }

    const d1Dir = path.join(tmpDir, "d1");
    const cfgDir = path.join(tmpDir, "ahub-cfg");
    const chromeProfileDir = path.join(tmpDir, "chrome-profile");
    const wsAlpha = path.join(tmpDir, "workspaces", "repo-alpha");
    const wsBeta = path.join(tmpDir, "workspaces", "repo-beta");
    const wsMbp = path.join(tmpDir, "workspaces-mbp", "repo-web");
    for (const dir of [d1Dir, cfgDir, chromeProfileDir, wsAlpha, wsBeta, wsMbp]) {
      fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
      if (dir.includes("workspaces")) {
        fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
      }
    }

    const adminToken = "ahub_adm_cdp_eval_bootstrap_token_9988";
    const adminSha = crypto.createHash("sha256").update(adminToken).digest("hex");

    execFileSync(
      "pnpm",
      ["exec", "wrangler", "d1", "migrations", "apply", "DB", "--local", "--persist-to", d1Dir],
      { cwd: workerDir, env: { ...process.env, CI: "1" }, stdio: "pipe" }
    );

    const hubPort = await getFreePort();
    const cdpPort = await getFreePort();
    const hubUrl = `http://127.0.0.1:${hubPort}`;
    const accessAud = "cdp-eval-access-aud";
    const accessMaterial = await createAccessTestServer(accessAud);
    jwksServer = accessMaterial.server;
    const vapidMaterial = await createVapidMaterial();
    const uaMaterial = await createUaSubscriptionMaterial();
    mockPushGateway = await createMockPushGateway(vapidMaterial, uaMaterial);
    mockExtNotifyServer = await createMockExternalNotifyServer();
    mockDiscordServer = await createMockDiscordServer();
    const mockPushEndpoint = `${mockPushGateway.baseUrl}/push/cdp-device-1`;

    const wranglerProc = spawn(
      "pnpm",
      [
        "exec",
        "wrangler",
        "dev",
        "--local",
        "--assets",
        "../web/dist-eval",
        "--port",
        String(hubPort),
        "--inspector-port",
        "0",
        "--persist-to",
        d1Dir,
        "--test-scheduled",
        "--show-interactive-dev-session=false",
        "--var",
        `BOOTSTRAP_ADMIN_TOKEN_SHA256:${adminSha}`,
        "--var",
        `HUB_PUBLIC_URL:${hubUrl}`,
        "--var",
        `CF_ACCESS_TEAM_DOMAIN:${accessMaterial.teamDomain}`,
        "--var",
        `CF_ACCESS_AUD:${accessAud}`,
        "--var",
        "LEASE_TTL_SECONDS:30",
        "--var",
        "WEBHOOK_ENCRYPTION_KEY:cdp-eval-master-secret-32bytes!!",
        "--var",
        `VAPID_PUBLIC_KEY:${vapidMaterial.publicKey}`,
        "--var",
        `VAPID_PRIVATE_JWK:${vapidMaterial.privateJwk}`,
        "--var",
        `VAPID_SUBJECT:${vapidMaterial.subject}`,
        "--var",
        "ALLOW_LOOPBACK_PUSH_FOR_TEST:true",
        "--var",
        `DISCORD_API_BASE:${mockDiscordServer.apiBase}`
      ],
      {
        cwd: workerDir,
        env: { ...process.env, CI: "1" },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
    children.push(wranglerProc);

    await waitForHttp(`${hubUrl}/api/v1/nodes`, { Authorization: `Bearer ${adminToken}` }, 25000);

    const macKey = await apiJson(hubUrl, adminToken, "/api/v1/keys", {
      method: "POST",
      body: JSON.stringify({ name: "node-macmini", scope: "node", bound_node_id: "macmini" })
    });
    const mbpKey = await apiJson(hubUrl, adminToken, "/api/v1/keys", {
      method: "POST",
      body: JSON.stringify({ name: "node-mbp", scope: "node", bound_node_id: "mbp" })
    });

    const tmpCodexHome = path.join(tmpDir, "codex-home");
    fs.mkdirSync(tmpCodexHome, { recursive: true });
    fs.writeFileSync(
      path.join(tmpCodexHome, "config.toml"),
      'model = "gpt-5.6-sol"\nmodel_reasoning_effort = "medium"\n'
    );
    fs.writeFileSync(
      path.join(tmpCodexHome, "models_cache.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-5.6-sol",
            display_name: "GPT-5.6 Sol",
            visibility: "list",
            default_reasoning_level: "medium",
            supported_reasoning_levels: [
              { effort: "low" },
              { effort: "medium" },
              { effort: "high" },
              { effort: "xhigh" },
              { effort: "max" },
              { effort: "ultra" }
            ]
          },
          {
            slug: "codex-internal-hidden",
            display_name: "Hidden Model",
            visibility: "hide",
            default_reasoning_level: "low",
            supported_reasoning_levels: [{ effort: "low" }]
          }
        ]
      })
    );

    function startNodeDaemon(nodeId, token, rootPath, maxConcurrency, agents, extraEnv = {}) {
      const cfgPath = path.join(tmpDir, `node-${nodeId}.json`);
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          node_id: nodeId,
          display_name: nodeId,
          hub_url: hubUrl,
          token,
          max_concurrency: maxConcurrency,
          heartbeat_interval_sec: 1,
          project_roots: [rootPath],
          skip_dirs: ["node_modules", ".git"],
          agents
        })
      );
      const proc = spawn(ahubBin, ["node", "serve", "--config", cfgPath], {
        env: { ...process.env, AHUB_CONFIG_DIR: cfgDir, ...extraEnv },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
      children.push(proc);
    }

    startNodeDaemon(
      "macmini",
      macKey.token,
      path.join(tmpDir, "workspaces"),
      1,
      {
        agy: { enabled: true, command: fakeAgentBin },
        codex: { enabled: true, command: fakeAgentBin }
      },
      { CODEX_HOME: tmpCodexHome }
    );
    startNodeDaemon("mbp", mbpKey.token, path.join(tmpDir, "workspaces-mbp"), 2, {
      pi: { enabled: true, command: fakeAgentBin },
      omp: { enabled: true, command: fakeAgentBin },
      "custom-acp": { enabled: true, protocol: "acp", command: fakeAgentBin, args: ["--acp"] }
    });

    for (let i = 0; i < 40; i++) {
      const res = await apiJson(hubUrl, adminToken, "/api/v1/nodes");
      const byId = Object.fromEntries(res.nodes.map((n) => [n.id, n]));
      const macReady =
        byId.macmini?.status === "online" &&
        byId.macmini?.capabilities?.agents?.agy?.catalog_status === "ready" &&
        byId.macmini?.capabilities?.agents?.codex?.catalog_status === "ready";
      const mbpReady =
        byId.mbp?.status === "online" &&
        byId.mbp?.capabilities?.agents?.pi?.catalog_status === "ready" &&
        byId.mbp?.capabilities?.agents?.omp?.catalog_status === "ready" &&
        byId.mbp?.capabilities?.agents?.["custom-acp"]?.catalog_status === "ready" &&
        byId.mbp?.capabilities?.agents?.["custom-acp"]?.protocol === "acp";
      if (macReady && mbpReady) break;
      if (i === 39) throw new Error(`Nodes failed to come online with ready catalogs: ${JSON.stringify(res.nodes)}`);
      await sleep(250);
    }

    const chromeArgs = [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
      `--user-data-dir=${chromeProfileDir}`,
      `--remote-debugging-port=${cdpPort}`,
      "--window-size=1440,900",
      "about:blank"
    ];
    const chromeProc = spawn(chromeBin, chromeArgs, {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    children.push(chromeProc);

    await waitForHttp(`http://127.0.0.1:${cdpPort}/json/version`, {}, 15000);
    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    const pageTarget = targets.find((t) => t.type === "page") ?? targets[0];
    cdpClient = new CDPClient(pageTarget.webSocketDebuggerUrl);
    await cdpClient.connect();
    await cdpClient.setViewport(1440, 900, false);

    cdpClient.onEvent("ServiceWorker.workerRegistrationUpdated", (params) => {
      for (const reg of params?.registrations ?? []) {
        if (!reg.isDeleted && typeof reg.scopeURL === "string" && reg.scopeURL.startsWith(hubUrl)) {
          swRegistrationId = reg.registrationId;
        }
      }
    });
    await cdpClient.send("ServiceWorker.enable");
    await cdpClient.send("Browser.grantPermissions", {
      origin: hubUrl,
      permissions: ["notifications"]
    });

    const evalInitScript = buildEvalInitScript(
      mockPushEndpoint,
      uaMaterial.p256dh,
      uaMaterial.auth
    );
    await cdpClient.send("Page.addScriptToEvaluateOnNewDocument", {
      source: evalInitScript
    });

    return {
      tmpDir,
      d1Dir,
      cfgDir,
      wsAlpha,
      wsBeta,
      wsMbp,
      hubPort,
      cdpPort,
      hubUrl,
      screenshotDir,
      adminToken,
      macKey,
      mbpKey,
      accessMaterial,
      vapidMaterial,
      uaMaterial,
      mockPushEndpoint,
      mockPushGateway,
      mockExtNotifyServer,
      mockDiscordServer,
      evalInitScript,
      cdpClient,
      fixtures: {},
      metrics: {
        floodCount: null,
        floodCls: null,
        screenshotsWritten: 0,
        phasesRun: []
      },
      initialState: null,
      getSwRegistrationId() {
        return swRegistrationId;
      },
      registerExtraTab(tab) {
        extraTabs.add(tab);
      },
      unregisterExtraTab(tab) {
        extraTabs.delete(tab);
      },
      apiJson(reqPath, init = {}, token = adminToken) {
        return apiJson(hubUrl, token, reqPath, init);
      },
      waitForRunDone(runId, label) {
        return waitForSeedRunDone(hubUrl, adminToken, runId, label);
      },
      cleanup
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
