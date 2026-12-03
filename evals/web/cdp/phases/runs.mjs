import fs from "node:fs";
import path from "node:path";
import { CDPClient, assertViewportContainment, ensureWorkspaceMode } from "../client.mjs";
import { apiJson, sleep } from "../helpers.mjs";
import { ensureBaseThreads } from "../seed.mjs";

// Phase 3: Switch to 执行台 (runs) and execute 100% of Runs + WS + DnD + Stream Flood + Native/Push + External Notify + Mobile Runs regressions
export async function runRunsPhase(ctx) {
  await ensureBaseThreads(ctx, { includeHydration: true });

  const {
    cdpClient,
    cdpPort,
    hubUrl,
    adminToken,
    macKey,
    wsAlpha,
    wsBeta,
    screenshotDir,
    evalInitScript,
    mockPushGateway,
    mockExtNotifyServer,
    fixtures
  } = ctx;
  const { doneRunRes, doneRunId, thread2Res, hydrationThreadId, h1Done, h2Done, h3Done, h4Done } = fixtures;

  await cdpClient.setViewport(1440, 900, false);
  await ensureWorkspaceMode(cdpClient, "runs");

  // Verify 4-turn regression thread: multi-turn >16KB full hydration without self-cancellation, long-output fold/expand, and >128KB explicit truncation
  const currentSelectedThreadId = await cdpClient.evalJS(`window.__AHUB_EVAL__.getState().selectedThreadId`);
  if (currentSelectedThreadId !== hydrationThreadId) {
    await cdpClient.clickSelector(`[data-testid="thread-item-${hydrationThreadId}"] button:nth-of-type(2)`);
    await cdpClient.nextFrame();
  }
  const expectedFullHydration = [
    { id: h1Done.id, bytes: h1Done.output_bytes, heading: "第一轮核心结论" },
    { id: h2Done.id, bytes: h2Done.output_bytes, heading: "第二轮核心结论" },
    { id: h3Done.id, bytes: h3Done.output_bytes, heading: "第三轮核心结论" }
  ];
  let hydrationReady = false;
  let lastHydrationDbg = null;
  for (let i = 0; i < 90; i++) {
    const check = await cdpClient.evalJS(`
      (() => {
        const enc = new TextEncoder();
        const runs = window.__AHUB_EVAL__.getState().runs;
        const expected = ${JSON.stringify(expectedFullHydration)};
        const fullChecks = expected.map((item) => {
          const r = runs.find((x) => x.id === item.id);
          const md = r?.output_md ?? "";
          const mdBytes = enc.encode(md).length;
          const domText = document.querySelector('[data-testid="run-row-' + item.id + '"] .ahub-markdown')?.textContent ?? "";
          return {
            id: item.id,
            expectedBytes: item.bytes,
            mdBytes,
            hasHeading: domText.includes(item.heading),
            domHead: domText.slice(0, 60)
          };
        });
        const h4 = runs.find((x) => x.id === ${JSON.stringify(h4Done.id)});
        const h4PreviewBytes = enc.encode(h4?.output_preview ?? "").length;
        const hasTruncNotice = Boolean(document.querySelector('[data-testid="run-truncated-notice-${h4Done.id}"]'));
        const hasLoadBtn = Boolean(document.querySelector('[data-testid="load-full-output-${h4Done.id}"]'));
        const ok =
          fullChecks.every((c) => c.mdBytes === c.expectedBytes && c.hasHeading) &&
          h4?.truncated === true &&
          !h4?.output_md &&
          h4PreviewBytes === 16384 &&
          hasTruncNotice &&
          hasLoadBtn;
        return { ok, fullChecks, h4Status: { truncated: h4?.truncated, previewBytes: h4PreviewBytes, hasMd: Boolean(h4?.output_md), hasTruncNotice, hasLoadBtn } };
      })()
    `);
    lastHydrationDbg = check;
    if (check.ok) {
      hydrationReady = true;
      break;
    }
    await sleep(67);
  }
  if (!hydrationReady) {
    throw new Error(`Multi-turn hydration regression check failed: ${JSON.stringify(lastHydrationDbg)}`);
  }

  const toggleBtnSel = `[data-testid="toggle-output-${h1Done.id}"]`;
  const toggleBefore = await cdpClient.evalJS(`document.querySelector(${JSON.stringify(toggleBtnSel)})?.textContent?.trim() ?? ""`);
  if (!toggleBefore.includes("展开全文")) {
    throw new Error(`Expected collapsed long-output toggle button for ${h1Done.id}, got ${JSON.stringify(toggleBefore)}`);
  }
  await cdpClient.clickSelector(toggleBtnSel);
  await cdpClient.nextFrame();
  const toggleAfter = await cdpClient.evalJS(`document.querySelector(${JSON.stringify(toggleBtnSel)})?.textContent?.trim() ?? ""`);
  if (!toggleAfter.includes("收起长输出")) {
    throw new Error(`Expected expanded toggle label '收起长输出' after click, got ${JSON.stringify(toggleAfter)}`);
  }

  await cdpClient.clickSelector(`[data-testid="load-full-output-${h4Done.id}"]`);
  let h4FullLoaded = false;
  for (let i = 0; i < 75; i++) {
    const h4FullCheck = await cdpClient.evalJS(`
      (() => {
        const enc = new TextEncoder();
        const r = window.__AHUB_EVAL__.getState().runs.find((x) => x.id === ${JSON.stringify(h4Done.id)});
        const mdBytes = enc.encode(r?.output_md ?? "").length;
        const noticeGone = !document.querySelector('[data-testid="run-truncated-notice-${h4Done.id}"]');
        return { mdBytes, truncated: r?.truncated, noticeGone };
      })()
    `);
    if (h4FullCheck.mdBytes === h4Done.output_bytes && h4FullCheck.truncated === false && h4FullCheck.noticeGone) {
      h4FullLoaded = true;
      break;
    }
    await sleep(67);
  }
  if (!h4FullLoaded) {
    throw new Error(`Expected clicking load-full-output on >128KB run ${h4Done.id} to hydrate full ${h4Done.output_bytes}B output`);
  }

  // Select doneRunRes thread via real user mouse click
  await cdpClient.clickSelector(`[data-testid="thread-item-${doneRunRes.run.thread_id}"] button:nth-of-type(2)`);
  await sleep(300);

  // Also test real Composer Enter submit with natural Chinese prompt
  await cdpClient.typeAndPressEnter(
    'textarea[placeholder*="输入任务指令"]',
    "请核查 macmini repo-alpha 最近构建记录"
  );
  for (let i = 0; i < 120; i++) {
    const runsNow = await cdpClient.evalJS(`window.__AHUB_EVAL__.getState().runs`);
    const latestForThread = runsNow.find((r) => r.thread_id === doneRunRes.run.thread_id && r.id !== doneRunId);
    if (latestForThread && latestForThread.status === "done") {
      break;
    }
    if (i === 119) {
      const dbg = await cdpClient.evalJS(`({ s: window.__AHUB_EVAL__.getState().selectedThreadId, v: document.querySelector('textarea')?.value })`);
      throw new Error(`Composer Enter-submitted run did not complete via WS: dbg=${JSON.stringify(dbg)} runs=${JSON.stringify(runsNow.map(r => [r.id, r.thread_id, r.status]))}`);
    }
    await sleep(67);
  }
  await sleep(250);

  // Verify UI == D1 parity
  const state = await cdpClient.evalJS(`window.__AHUB_EVAL__.getState()`);
  const d1Nodes = (await apiJson(hubUrl, adminToken, "/api/v1/nodes")).nodes;
  const d1Threads = (await apiJson(hubUrl, adminToken, "/api/v1/threads")).threads;
  const d1Runs = (await apiJson(hubUrl, adminToken, "/api/v1/runs?limit=200")).runs;
  if (
    state.nodes.length !== d1Nodes.length ||
    state.threads.length !== d1Threads.length ||
    state.runs.length !== d1Runs.length
  ) {
    throw new Error(
      `UI!=D1 parity mismatch: nodes(${state.nodes.length}/${d1Nodes.length}) threads(${state.threads.length}/${d1Threads.length}) runs(${state.runs.length}/${d1Runs.length})`
    );
  }

  // Screenshot 1: desktop-dark-active.png
  await cdpClient.screenshot(path.join(screenshotDir, "desktop-dark-active.png"));
  ctx.metrics.screenshotsWritten += 1;
  await assertViewportContainment(cdpClient, "desktop-1440x900-active");

  // Verify /dl/bootstrap.md and /dl/client-bootstrap.md endpoints and OnboardingDialog Agent/Bot prompts
  const bootstrapResp = await fetch(`${hubUrl}/dl/bootstrap.md`);
  if (bootstrapResp.status !== 200) {
    throw new Error(`Expected GET /dl/bootstrap.md 200, got ${bootstrapResp.status}`);
  }
  const bootstrapText = await bootstrapResp.text();
  if (!bootstrapText.includes(`${hubUrl}/dl/install.sh`) || bootstrapText.includes("__HUB_URL__")) {
    throw new Error("/dl/bootstrap.md failed hub URL substitution check");
  }

  const clientBootstrapResp = await fetch(`${hubUrl}/dl/client-bootstrap.md`);
  if (clientBootstrapResp.status !== 200) {
    throw new Error(`Expected GET /dl/client-bootstrap.md 200, got ${clientBootstrapResp.status}`);
  }
  const clientBootstrapText = await clientBootstrapResp.text();
  if (
    !clientBootstrapText.includes(`${hubUrl}/dl/install.sh`) ||
    clientBootstrapText.includes("__HUB_URL__") ||
    !clientBootstrapText.includes("AHUB_CONFIG_DIR") ||
    !clientBootstrapText.includes("update --no-restart")
  ) {
    throw new Error("/dl/client-bootstrap.md failed hub URL substitution or client isolation check");
  }

  await cdpClient.clickSelector('[data-testid="open-onboarding-btn"]');
  await cdpClient.nextFrame();
  const agentPromptText = await cdpClient.evalJS(
    `document.querySelector('[data-testid="onboarding-agent-prompt"]')?.textContent ?? ""`
  );
  if (!agentPromptText.includes(`${hubUrl}/dl/bootstrap.md`)) {
    throw new Error(`OnboardingDialog Agent prompt missing bootstrap URL: ${agentPromptText}`);
  }
  await cdpClient.clickSelector('[data-testid="onboarding-tab-skill"]');
  await cdpClient.nextFrame();
  const clientPromptText = await cdpClient.evalJS(
    `document.querySelector('[data-testid="onboarding-client-prompt"]')?.textContent ?? ""`
  );
  const onboardingRoutineText = await cdpClient.evalJS(
    `document.querySelector('[data-testid="onboarding-routine-prompt"]')?.textContent ?? ""`
  );
  if (
    !clientPromptText.includes(`${hubUrl}/dl/client-bootstrap.md`) ||
    !onboardingRoutineText.includes("ahub_run_completed") ||
    !onboardingRoutineText.includes("ahub_native_event") ||
    !onboardingRoutineText.includes("prompt_preview") ||
    onboardingRoutineText.includes("读取 `prompt`")
  ) {
    throw new Error(
      `OnboardingDialog client/routine prompt check failed: client=${clientPromptText} routine=${onboardingRoutineText}`
    );
  }
  await cdpClient.clickSelector('[data-testid="onboarding-dialog"] button[aria-label="关闭"]');
  await cdpClient.nextFrame();
  const dialogStillOpen = await cdpClient.evalJS(
    `Boolean(document.querySelector('[data-testid="onboarding-dialog"]'))`
  );
  if (dialogStillOpen) {
    throw new Error("Expected OnboardingDialog to close cleanly");
  }

  // Test KeysDialog multi-bot node binding + encrypted webhook host rendering & close
  await cdpClient.clickSelector('[data-testid="open-keys-btn"]');
  for (let i = 0; i < 90; i++) {
    if (await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="keys-dialog"]'))`)) {
      break;
    }
    if (i === 89) {
      throw new Error("KeysDialog did not open");
    }
    await sleep(50);
  }
  await cdpClient.fillInput('[data-testid="key-name-input"]', "ui-multi-bot");
  await cdpClient.fillInput('[data-testid="key-allowed-nodes-input"]', "macmini");
  await cdpClient.fillInput('[data-testid="key-webhook-url-input"]', "https://hooks.x.ai/bot-ui-secret-path");
  await cdpClient.fillInput('[data-testid="key-webhook-key-input"]', "wh_ui_secret_key_99");
  await cdpClient.clickSelector('[data-testid="create-key-btn"]');
  for (let i = 0; i < 120; i++) {
    const found = await cdpClient.evalJS(
      `Array.from(document.querySelectorAll('[data-testid^="key-webhook-badge-"]')).some((el) => el.textContent?.includes("Webhook: hooks.x.ai"))`
    );
    if (found) break;
    if (i === 119) {
      throw new Error("Created client key did not display Webhook: hooks.x.ai badge in KeysDialog");
    }
    await sleep(50);
  }
  const keysDialogText = await cdpClient.evalJS(
    `document.querySelector('[data-testid="keys-dialog"]')?.textContent ?? ""`
  );
  if (keysDialogText.includes("wh_ui_secret_key_99") || keysDialogText.includes("bot-ui-secret-path")) {
    throw new Error("KeysDialog leaked plaintext webhook secret or full webhook path into DOM");
  }
  const freshEnvPrompt = await cdpClient.evalJS(
    `document.querySelector('[data-testid="fresh-client-bootstrap-env"]')?.textContent ?? ""`
  );
  const freshTokenPrompt = await cdpClient.evalJS(
    `document.querySelector('[data-testid="fresh-client-bootstrap-token"]')?.textContent ?? ""`
  );
  const freshRoutinePrompt = await cdpClient.evalJS(
    `document.querySelector('[data-testid="fresh-client-routine-prompt"]')?.textContent ?? ""`
  );
  if (
    !freshEnvPrompt.includes(`${hubUrl}/dl/client-bootstrap.md`) ||
    !freshTokenPrompt.includes("AHUB_CONFIG_DIR") ||
    !freshRoutinePrompt.includes("ahub_run_completed") ||
    !freshRoutinePrompt.includes("ahub_native_event") ||
    !freshRoutinePrompt.includes("prompt_preview") ||
    freshRoutinePrompt.includes("读取 `prompt`")
  ) {
    throw new Error(
      `KeysDialog client bootstrap/routine prompt check failed: env=${freshEnvPrompt} token=${freshTokenPrompt} routine=${freshRoutinePrompt}`
    );
  }
  const keysApi = await apiJson(hubUrl, adminToken, "/api/v1/keys");
  const uiCreatedKey = keysApi.keys.find((k) => k.name === "ui-multi-bot");
  if (
    !uiCreatedKey ||
    !uiCreatedKey.has_webhook ||
    uiCreatedKey.notify_webhook_host !== "hooks.x.ai" ||
    JSON.stringify(uiCreatedKey.allowed_nodes) !== JSON.stringify(["macmini"])
  ) {
    throw new Error(`Keys API parity mismatch for ui-multi-bot: ${JSON.stringify(uiCreatedKey)}`);
  }
  await cdpClient.clickSelector('[data-testid="keys-dialog"] button[aria-label="关闭"]');
  await cdpClient.nextFrame();
  const keysDialogStillOpen = await cdpClient.evalJS(
    `Boolean(document.querySelector('[data-testid="keys-dialog"]'))`
  );
  if (keysDialogStillOpen) {
    throw new Error("Expected KeysDialog to close cleanly");
  }

  // Test InspectorPane Tab 4 B2 retirement (zero default_notify_* controls/fields) + shortcut to 通知渠道 → 路由规则
  // and full bot_webhook route rule create -> key revoke invalid badge -> delete lifecycle
  const nodesAfterKey = (await apiJson(hubUrl, adminToken, "/api/v1/nodes")).nodes;
  const nodesRaw = JSON.stringify(nodesAfterKey);
  for (const retiredKey of [
    "default_notify_key_id",
    "default_notify_key_name",
    "default_notify_webhook_host",
    "default_notify_valid",
    "default_notify_events"
  ]) {
    if (nodesRaw.includes(retiredKey)) {
      throw new Error(`GET /api/v1/nodes leaked retired field ${retiredKey}: ${nodesRaw}`);
    }
  }
  const retiredPatchRes = await fetch(`${hubUrl}/api/v1/nodes/macmini`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${adminToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ default_notify_key_id: uiCreatedKey.id })
  });
  if (retiredPatchRes.status !== 400) {
    throw new Error(
      `Expected PATCH /api/v1/nodes/macmini with retired default_notify_key_id to return 400, got ${retiredPatchRes.status}`
    );
  }

  await cdpClient.clickSelector('[data-testid="inspector-pane"] [role="tab"]:nth-of-type(4)');
  for (let i = 0; i < 75; i++) {
    const tab4 = await cdpClient.evalJS(`({
      hasRoutesBtn: Boolean(document.querySelector('[data-testid="inspector-open-notify-routes-btn"]')),
      hasRetiredSelect: Boolean(document.querySelector('[data-testid="node-default-notify-select"]')),
      hasRetiredBadge: Boolean(
        document.querySelector('[data-testid="node-notify-valid-badge"]') ||
        document.querySelector('[data-testid="node-notify-invalid-badge"]')
      )
    })`);
    if (tab4.hasRoutesBtn && !tab4.hasRetiredSelect && !tab4.hasRetiredBadge) {
      break;
    }
    if (i === 74) {
      throw new Error(`Expected Inspector Tab 4 routes shortcut with retired controls removed, got ${JSON.stringify(tab4)}`);
    }
    await sleep(50);
  }

  // Click Inspector Tab 4 shortcut -> opens 通知渠道 dialog directly on 路由规则 tab
  await cdpClient.clickSelector('[data-testid="inspector-open-notify-routes-btn"]');
  for (let i = 0; i < 90; i++) {
    const routeTabReady = await cdpClient.evalJS(`
      document.querySelector('[data-testid="notify-tab-routes"]')?.getAttribute("data-state") === "active" &&
      Boolean(document.querySelector('[data-testid="notify-routes-panel"]')) &&
      document.querySelector('[data-testid="route-submit-btn"]')?.disabled === false
    `);
    if (routeTabReady) break;
    if (i === 89) {
      throw new Error("Expected Inspector shortcut to open 通知渠道 dialog directly on 路由规则 tab with targets loaded");
    }
    await sleep(50);
  }
  await sleep(150);

  // Create a bot_webhook route rule for macmini targeting uiCreatedKey
  await cdpClient.clickSelector('[data-testid="route-node-select"]');
  for (let i = 0; i < 45; i++) {
    if (await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="route-node-option-macmini"]'))`)) break;
    await sleep(40);
  }
  await cdpClient.clickSelector('[data-testid="route-node-option-macmini"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="route-target-select"]');
  for (let i = 0; i < 45; i++) {
    if (await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="route-target-option-bot_webhook-${uiCreatedKey.id}"]'))`)) break;
    await sleep(40);
  }
  await cdpClient.clickSelector(`[data-testid="route-target-option-bot_webhook-${uiCreatedKey.id}"]`);
  await cdpClient.nextFrame();
  await cdpClient.fillInput('[data-testid="route-name-input"]', "UI Bot Key Route");
  await cdpClient.clickSelector('[data-testid="route-submit-btn"]');

  let uiBotRoute = null;
  for (let i = 0; i < 90; i++) {
    const rList = (await apiJson(hubUrl, adminToken, "/api/v1/notify-routes")).routes;
    uiBotRoute = rList.find((r) => r.channel_kind === "bot_webhook" && r.channel_id === uiCreatedKey.id) ?? null;
    if (uiBotRoute) {
      const rowState = await cdpClient.evalJS(`({
        kind: document.querySelector('[data-testid="notify-route-row-${uiBotRoute.id}"]')?.getAttribute("data-channel-kind"),
        valid: document.querySelector('[data-testid="notify-route-row-${uiBotRoute.id}"]')?.getAttribute("data-channel-valid"),
        text: document.querySelector('[data-testid="notify-route-row-${uiBotRoute.id}"]')?.textContent ?? ""
      })`);
      if (rowState.kind === "bot_webhook" && rowState.valid === "true" && rowState.text.includes("hooks.x.ai")) {
        break;
      }
    }
    if (i === 89) {
      throw new Error(`Expected valid bot_webhook route row for ${uiCreatedKey.id}, got ${JSON.stringify(uiBotRoute)}`);
    }
    await sleep(50);
  }

  // Revoke bound key -> reopen via Inspector shortcut and verify route row shows invalid badge
  await apiJson(hubUrl, adminToken, `/api/v1/keys/${uiCreatedKey.id}`, { method: "DELETE" });
  await cdpClient.clickSelector('[data-testid="browser-notify-dialog"] button[aria-label="关闭"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="inspector-open-notify-routes-btn"]');
  for (let i = 0; i < 90; i++) {
    const invalidState = await cdpClient.evalJS(`({
      valid: document.querySelector('[data-testid="notify-route-row-${uiBotRoute.id}"]')?.getAttribute("data-channel-valid"),
      hasBadge: Boolean(document.querySelector('[data-testid="route-invalid-badge-${uiBotRoute.id}"]'))
    })`);
    if (invalidState.valid === "false" && invalidState.hasBadge) {
      break;
    }
    if (i === 89) {
      throw new Error(`Expected bot_webhook route row to show invalid badge after revoking key, got ${JSON.stringify(invalidState)}`);
    }
    await sleep(50);
  }

  // Cleanly delete the revoked bot_webhook route via UI and close dialog
  await cdpClient.clickSelector(`[data-testid="delete-route-${uiBotRoute.id}"]`);
  for (let i = 0; i < 75; i++) {
    const gone = await cdpClient.evalJS(`!document.querySelector('[data-testid="notify-route-row-${uiBotRoute.id}"]')`);
    if (gone) break;
    if (i === 74) throw new Error("Expected deleted bot_webhook route row to disappear");
    await sleep(50);
  }
  await cdpClient.clickSelector('[data-testid="browser-notify-dialog"] button[aria-label="关闭"]');
  await cdpClient.nextFrame();

  // Return Inspector to 过程事件 tab before 2000-event streaming flood check
  await cdpClient.clickSelector('[data-testid="inspector-pane"] [role="tab"]:nth-of-type(1)');
  await cdpClient.nextFrame();

  // Flood 2000 events and measure streaming CLS (must equal 0) + ring buffer cap (== 500) + JSHeapUsedSize ceiling
  const heapBeforeBytes = await cdpClient.getJsHeapUsedBytes();
  await cdpClient.evalJS(`window.__AHUB_CLS__ = 0; window.__AHUB_CLS_SOURCES__ = [];`);
  const floodRes = await apiJson(hubUrl, adminToken, "/api/v1/runs?wait_ms=0", {
    method: "POST",
    body: JSON.stringify({
      thread_id: doneRunRes.run.thread_id,
      node_id: "macmini",
      workdir: wsAlpha,
      agent: "agy",
      prompt: JSON.stringify({
        summary: "2000 条流式事件压测完成",
        response: "2000 条实时事件已推送并由前端环形缓冲截断保留最新 500 条。",
        directives: [{ op: "emit_ndjson", count: 2000, kind: "tool_use" }]
      })
    })
  });
  const floodRunId = floodRes.run.id;

  let floodCount = 0;
  for (let i = 0; i < 160; i++) {
    const r = await apiJson(hubUrl, adminToken, `/api/v1/runs/${floodRunId}`);
    if (r.run.status === "done") {
      for (let w = 0; w < 40; w++) {
        floodCount = await cdpClient.evalJS(`window.__AHUB_EVAL__.getState().eventsByRunId["${floodRunId}"]?.length ?? 0`);
        if (floodCount === 500) break;
        await sleep(30);
      }
      break;
    }
    await sleep(80);
  }
  if (floodCount !== 500) {
    throw new Error(`Expected ring buffer capped strictly at 500 after 2000 events, got ${floodCount}`);
  }
  const domEventRows = await cdpClient.evalJS(`document.querySelectorAll('[data-testid="event-row"]').length`);
  if (domEventRows > 500 || domEventRows === 0) {
    throw new Error(`Unexpected rendered event-row DOM count: ${domEventRows}`);
  }
  const floodCls = await cdpClient.evalJS(`window.__AHUB_CLS__ ?? 0`);
  const floodSources = await cdpClient.evalJS(`window.__AHUB_CLS_SOURCES__ ?? []`);
  if (floodCls > 0.001) {
    throw new Error(`Expected zero CLS during 2000-event stream & counter updates, got ${floodCls}; sources=${JSON.stringify(floodSources)}`);
  }
  const heapAfterBytes = await cdpClient.getJsHeapUsedBytes();
  const heapDeltaBytes = Math.max(0, heapAfterBytes - heapBeforeBytes);
  if (heapAfterBytes <= 0 || heapDeltaBytes >= 32 * 1024 * 1024) {
    throw new Error(
      `Expected bounded JSHeapUsedSize delta (< 32MB) after 2000-event flood + GC, got before=${heapBeforeBytes} after=${heapAfterBytes} delta=${heapDeltaBytes}`
    );
  }
  ctx.metrics.floodCount = floodCount;
  ctx.metrics.floodCls = floodCls;
  ctx.metrics.heapDeltaBytes = heapDeltaBytes;

  // Screenshot 2: desktop-light-active.png (via real user click on theme toggle)
  await cdpClient.clickSelector('[data-testid="theme-toggle-btn"]');
  await cdpClient.nextFrame();
  await cdpClient.screenshot(path.join(screenshotDir, "desktop-light-active.png"));
  ctx.metrics.screenshotsWritten += 1;

  // Switch back to Dark theme for approval + DnD queue screenshots
  await cdpClient.clickSelector('[data-testid="theme-toggle-btn"]');
  await cdpClient.nextFrame();

  // Verify 4-level node -> agent -> model -> effort Composer cascade + codex ultra dispatch
  await cdpClient.clickSelector('[data-testid="switch-to-new-thread-btn"]');
  await cdpClient.nextFrame();

  await cdpClient.clickSelector("#composer-agent");
  await cdpClient.nextFrame();
  const macAgents = await cdpClient.evalJS(
    `Array.from(document.querySelectorAll('[data-testid^="composer-agent-option-"]')).map(el => el.getAttribute("data-testid"))`
  );
  if (JSON.stringify(macAgents) !== JSON.stringify(["composer-agent-option-agy", "composer-agent-option-codex"])) {
    throw new Error(`Expected macmini agent options [agy, codex], got ${JSON.stringify(macAgents)}`);
  }
  await cdpClient.clickSelector('[data-testid="composer-agent-option-agy"]');
  await cdpClient.nextFrame();
  const agyDefaultState = await cdpClient.evalJS(`({
    model: window.__AHUB_EVAL__.getState().composer.model,
    effort: window.__AHUB_EVAL__.getState().composer.effort,
    modelText: document.querySelector('#composer-model')?.textContent?.trim() ?? "",
    effortText: document.querySelector('#composer-effort')?.textContent?.trim() ?? ""
  })`);
  if (
    agyDefaultState.model !== "" ||
    agyDefaultState.effort !== "" ||
    agyDefaultState.modelText !== "跟随默认 (gemini-4-hydrogen)" ||
    agyDefaultState.effortText !== "跟随默认 (high)"
  ) {
    throw new Error(
      `Expected follow-default agy state (gemini-4-hydrogen / high), got ${JSON.stringify(agyDefaultState)}`
    );
  }

  await cdpClient.clickSelector("#composer-model");
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="composer-model-option-gemini-pro-orchestrator"]');
  await cdpClient.nextFrame();
  const orchEffortState = await cdpClient.evalJS(`({
    disabled: Boolean(document.querySelector('#composer-effort')?.disabled),
    effort: window.__AHUB_EVAL__.getState().composer.effort
  })`);
  if (!orchEffortState.disabled || orchEffortState.effort !== "") {
    throw new Error(
      `Expected #composer-effort disabled and empty for gemini-pro-orchestrator, got ${JSON.stringify(orchEffortState)}`
    );
  }

  await cdpClient.clickSelector("#composer-node");
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="composer-node-option-mbp"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector("#composer-agent");
  await cdpClient.nextFrame();
  const mbpAgents = await cdpClient.evalJS(
    `Array.from(document.querySelectorAll('[data-testid^="composer-agent-option-"]')).map(el => el.getAttribute("data-testid"))`
  );
  if (
    JSON.stringify(mbpAgents) !==
    JSON.stringify([
      "composer-agent-option-pi",
      "composer-agent-option-omp",
      "composer-agent-option-custom-acp"
    ])
  ) {
    throw new Error(`Expected mbp agent options [pi, omp, custom-acp], got ${JSON.stringify(mbpAgents)}`);
  }
  await cdpClient.clickSelector('[data-testid="composer-agent-option-omp"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector("#composer-model");
  await cdpClient.nextFrame();
  const hasOmpSonnet = await cdpClient.evalJS(
    `Boolean(document.querySelector('[data-testid="composer-model-option-anthropic/claude-sonnet-4-5"]'))`
  );
  if (!hasOmpSonnet) {
    throw new Error("Expected omp model option anthropic/claude-sonnet-4-5 on mbp");
  }
  await cdpClient.clickSelector('[data-testid="composer-model-option-anthropic/claude-sonnet-4-5"]');
  await cdpClient.nextFrame();

  await cdpClient.clickSelector("#composer-node");
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="composer-node-option-macmini"]');
  await cdpClient.nextFrame();
  const switchedAgyState = await cdpClient.evalJS(`({
    agent: window.__AHUB_EVAL__.getState().composer.agent,
    model: window.__AHUB_EVAL__.getState().composer.model,
    effort: window.__AHUB_EVAL__.getState().composer.effort
  })`);
  if (
    switchedAgyState.agent !== "agy" ||
    switchedAgyState.model !== "gemini-4-hydrogen" ||
    switchedAgyState.effort !== "high"
  ) {
    throw new Error(
      `Expected macmini switch to select agy gemini-4-hydrogen high, got ${JSON.stringify(switchedAgyState)}`
    );
  }
  await cdpClient.clickSelector("#composer-agent");
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="composer-agent-option-codex"]');
  await cdpClient.nextFrame();

  await cdpClient.clickSelector("#composer-model");
  await cdpClient.nextFrame();
  const hasHiddenCodexModel = await cdpClient.evalJS(
    `Boolean(document.querySelector('[data-testid="composer-model-option-codex-internal-hidden"]'))`
  );
  if (hasHiddenCodexModel) {
    throw new Error("Hidden codex model (visibility=hide) unexpectedly rendered in model options");
  }
  await cdpClient.clickSelector('[data-testid="composer-model-option-gpt-5.6-sol"]');
  await cdpClient.nextFrame();

  const codexEffortDisabled = await cdpClient.evalJS(
    `Boolean(document.querySelector('#composer-effort')?.disabled)`
  );
  if (codexEffortDisabled) {
    throw new Error("Expected #composer-effort enabled for codex gpt-5.6-sol");
  }
  await cdpClient.clickSelector("#composer-effort");
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="composer-effort-option-ultra"]');
  await cdpClient.nextFrame();

  const beforeCodexIds = await cdpClient.evalJS(
    `window.__AHUB_EVAL__.getState().runs.map(r => r.id)`
  );
  await cdpClient.typeAndPressEnter(
    'textarea[placeholder*="输入任务指令"]',
    "验证 codex ultra 调度"
  );
  let createdCodexRun = null;
  for (let i = 0; i < 40; i++) {
    const runsNow = await cdpClient.evalJS(`window.__AHUB_EVAL__.getState().runs`);
    createdCodexRun = runsNow.find(
      (r) => !beforeCodexIds.includes(r.id) && r.agent === "codex" && r.status === "done"
    );
    if (createdCodexRun) break;
    if (i === 39) {
      throw new Error(`Codex ultra run did not complete: ${JSON.stringify(runsNow.slice(0, 5))}`);
    }
    await sleep(200);
  }
  const apiCodexRun = (await apiJson(hubUrl, adminToken, `/api/v1/runs/${createdCodexRun.id}`)).run;
  if (
    apiCodexRun.agent !== "codex" ||
    apiCodexRun.model !== "gpt-5.6-sol" ||
    apiCodexRun.effort !== "ultra"
  ) {
    throw new Error(`D1 parity mismatch for codex ultra run: ${JSON.stringify(apiCodexRun)}`);
  }

  // Wave 3 (A1 + S1): verify dynamic custom/ACP agent appears in Composer without Web code changes,
  // dispatches end-to-end via ACPDriver, renders ACP protocol badge + structured run metadata panel (zero retired run-cmd-preview)
  await cdpClient.clickSelector('[data-testid="switch-to-new-thread-btn"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector("#composer-node");
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="composer-node-option-mbp"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector("#composer-agent");
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="composer-agent-option-custom-acp"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector("#composer-model");
  await cdpClient.nextFrame();
  const hasAcpFastModel = await cdpClient.evalJS(
    `Boolean(document.querySelector('[data-testid="composer-model-option-fake-acp/model-fast"]'))`
  );
  if (!hasAcpFastModel) {
    throw new Error("Expected dynamic custom-acp model option fake-acp/model-fast in Composer");
  }
  await cdpClient.clickSelector('[data-testid="composer-model-option-fake-acp/model-fast"]');
  await cdpClient.nextFrame();

  const beforeAcpIds = await cdpClient.evalJS(
    `window.__AHUB_EVAL__.getState().runs.map(r => r.id)`
  );
  await cdpClient.typeAndPressEnter(
    'textarea[placeholder*="输入任务指令"]',
    "验证 custom-acp 动态调度与结构化元数据"
  );
  let createdAcpRun = null;
  for (let i = 0; i < 120; i++) {
    const runsNow = await cdpClient.evalJS(`window.__AHUB_EVAL__.getState().runs`);
    createdAcpRun = runsNow.find(
      (r) => !beforeAcpIds.includes(r.id) && r.agent === "custom-acp" && r.status === "done"
    );
    if (createdAcpRun) break;
    if (i === 119) {
      throw new Error(`Dynamic custom-acp run did not complete: ${JSON.stringify(runsNow.slice(0, 5))}`);
    }
    await sleep(67);
  }
  const apiAcpRun = (await apiJson(hubUrl, adminToken, `/api/v1/runs/${createdAcpRun.id}`)).run;
  if (
    apiAcpRun.agent !== "custom-acp" ||
    apiAcpRun.resolved_model !== "fake-acp/model-fast" ||
    !String(apiAcpRun.native_session_id ?? "").startsWith("acp_sess_")
  ) {
    throw new Error(`D1 parity mismatch for custom-acp run: ${JSON.stringify(apiAcpRun)}`);
  }
  await cdpClient.clickSelector(`[data-testid="toggle-run-meta-${createdAcpRun.id}"]`);
  await cdpClient.nextFrame();
  const acpUiMeta = await cdpClient.evalJS(`({
    protocolBadge: document.querySelector('[data-testid="run-protocol-badge-${createdAcpRun.id}"]')?.textContent?.trim() ?? "",
    metaPanelText: document.querySelector('[data-testid="run-meta-panel-${createdAcpRun.id}"]')?.textContent ?? "",
    hasRetiredCmdPreview: Boolean(document.querySelector('[data-testid^="run-cmd-preview-"]'))
  })`);
  if (
    acpUiMeta.protocolBadge !== "ACP" ||
    !acpUiMeta.metaPanelText.includes("custom-acp") ||
    !acpUiMeta.metaPanelText.includes("fake-acp/model-fast") ||
    !acpUiMeta.metaPanelText.includes("acp_sess_") ||
    acpUiMeta.hasRetiredCmdPreview
  ) {
    throw new Error(`Wave 3 custom-acp UI metadata check failed: ${JSON.stringify(acpUiMeta)}`);
  }

  // Verify FleetThreadsPane dual-tab (会话 | 节点) and per-node collapsible workspace list
  const initialFleetTab = await cdpClient.evalJS(`({
    threadsActive: document.querySelector('[data-testid="fleet-tab-threads"]')?.getAttribute("data-state") === "active",
    nodesRenderedOnThreadsTab: Boolean(document.querySelector('[data-testid="node-row-macmini"]'))
  })`);
  if (!initialFleetTab.threadsActive || initialFleetTab.nodesRenderedOnThreadsTab) {
    throw new Error(`Expected initial left pane on 会话 tab without nodes DOM, got ${JSON.stringify(initialFleetTab)}`);
  }

  await cdpClient.clickSelector('[data-testid="fleet-tab-nodes"]');
  await cdpClient.nextFrame();
  const nodesTabOpen = await cdpClient.evalJS(`({
    nodesActive: document.querySelector('[data-testid="fleet-tab-nodes"]')?.getAttribute("data-state") === "active",
    hasMacRow: Boolean(document.querySelector('[data-testid="node-row-macmini"]')),
    hasMacAlpha: Boolean(document.querySelector('[data-testid="workspace-chip-macmini-repo-alpha"]')),
    hasMbpWeb: Boolean(document.querySelector('[data-testid="workspace-chip-mbp-repo-web"]')),
    macExpanded: document.querySelector('[data-testid="toggle-ws-macmini"]')?.getAttribute("aria-expanded"),
    mbpExpanded: document.querySelector('[data-testid="toggle-ws-mbp"]')?.getAttribute("aria-expanded"),
    toggleAllText: document.querySelector('[data-testid="toggle-all-node-ws"]')?.textContent?.trim() ?? ""
  })`);
  if (
    !nodesTabOpen.nodesActive ||
    !nodesTabOpen.hasMacRow ||
    nodesTabOpen.hasMacAlpha ||
    nodesTabOpen.hasMbpWeb ||
    nodesTabOpen.macExpanded !== "false" ||
    nodesTabOpen.mbpExpanded !== "false" ||
    !nodesTabOpen.toggleAllText.includes("全部展开")
  ) {
    throw new Error(`Nodes tab expected initially collapsed workspaces: ${JSON.stringify(nodesTabOpen)}`);
  }

  // Expand macmini workspaces independently while keeping mbp collapsed
  await cdpClient.clickSelector('[data-testid="toggle-ws-macmini"]');
  await cdpClient.nextFrame();
  const macExpandedState = await cdpClient.evalJS(`({
    macExpanded: document.querySelector('[data-testid="toggle-ws-macmini"]')?.getAttribute("aria-expanded"),
    mbpExpanded: document.querySelector('[data-testid="toggle-ws-mbp"]')?.getAttribute("aria-expanded"),
    hasMacAlpha: Boolean(document.querySelector('[data-testid="workspace-chip-macmini-repo-alpha"]')),
    hasMbpWeb: Boolean(document.querySelector('[data-testid="workspace-chip-mbp-repo-web"]'))
  })`);
  if (
    macExpandedState.macExpanded !== "true" ||
    macExpandedState.mbpExpanded !== "false" ||
    !macExpandedState.hasMacAlpha ||
    macExpandedState.hasMbpWeb
  ) {
    throw new Error(`Per-node workspace expand check failed: ${JSON.stringify(macExpandedState)}`);
  }

  // Collapse macmini again so both nodes return to collapsed before global toggle check
  await cdpClient.clickSelector('[data-testid="toggle-ws-macmini"]');
  await cdpClient.nextFrame();
  const macRecollapsedState = await cdpClient.evalJS(`({
    macExpanded: document.querySelector('[data-testid="toggle-ws-macmini"]')?.getAttribute("aria-expanded"),
    hasMacAlpha: Boolean(document.querySelector('[data-testid="workspace-chip-macmini-repo-alpha"]')),
    toggleAllText: document.querySelector('[data-testid="toggle-all-node-ws"]')?.textContent?.trim() ?? ""
  })`);
  if (
    macRecollapsedState.macExpanded !== "false" ||
    macRecollapsedState.hasMacAlpha ||
    !macRecollapsedState.toggleAllText.includes("全部展开")
  ) {
    throw new Error(`Per-node workspace re-collapse check failed: ${JSON.stringify(macRecollapsedState)}`);
  }

  // 1st click on toggle-all-node-ws expands all, 2nd click collapses all
  await cdpClient.clickSelector('[data-testid="toggle-all-node-ws"]');
  await cdpClient.nextFrame();
  const allExpanded = await cdpClient.evalJS(`({
    hasMacAlpha: Boolean(document.querySelector('[data-testid="workspace-chip-macmini-repo-alpha"]')),
    hasMbpWeb: Boolean(document.querySelector('[data-testid="workspace-chip-mbp-repo-web"]')),
    macExpanded: document.querySelector('[data-testid="toggle-ws-macmini"]')?.getAttribute("aria-expanded"),
    mbpExpanded: document.querySelector('[data-testid="toggle-ws-mbp"]')?.getAttribute("aria-expanded"),
    toggleAllText: document.querySelector('[data-testid="toggle-all-node-ws"]')?.textContent?.trim() ?? ""
  })`);
  if (
    !allExpanded.hasMacAlpha ||
    !allExpanded.hasMbpWeb ||
    allExpanded.macExpanded !== "true" ||
    allExpanded.mbpExpanded !== "true" ||
    !allExpanded.toggleAllText.includes("全部收起")
  ) {
    throw new Error(`Expected 1st toggle-all-node-ws click to expand all workspaces, got ${JSON.stringify(allExpanded)}`);
  }
  await cdpClient.clickSelector('[data-testid="toggle-all-node-ws"]');
  await cdpClient.nextFrame();
  const allCollapsed = await cdpClient.evalJS(`({
    hasMacAlpha: Boolean(document.querySelector('[data-testid="workspace-chip-macmini-repo-alpha"]')),
    hasMbpWeb: Boolean(document.querySelector('[data-testid="workspace-chip-mbp-repo-web"]')),
    macExpanded: document.querySelector('[data-testid="toggle-ws-macmini"]')?.getAttribute("aria-expanded"),
    mbpExpanded: document.querySelector('[data-testid="toggle-ws-mbp"]')?.getAttribute("aria-expanded"),
    toggleAllText: document.querySelector('[data-testid="toggle-all-node-ws"]')?.textContent?.trim() ?? ""
  })`);
  if (
    allCollapsed.hasMacAlpha ||
    allCollapsed.hasMbpWeb ||
    allCollapsed.macExpanded !== "false" ||
    allCollapsed.mbpExpanded !== "false" ||
    !allCollapsed.toggleAllText.includes("全部展开")
  ) {
    throw new Error(`Expected 2nd toggle-all-node-ws click to collapse all workspaces, got ${JSON.stringify(allCollapsed)}`);
  }
  // Re-expand mbp so workspace-chip-mbp-repo-web can be clicked below
  await cdpClient.clickSelector('[data-testid="toggle-ws-mbp"]');
  await cdpClient.nextFrame();

  // Clicking a workspace chip selects node+workdir in new mode
  await cdpClient.clickSelector('[data-testid="workspace-chip-mbp-repo-web"]');
  await cdpClient.nextFrame();
  const afterPickWs = await cdpClient.evalJS(`({
    nodeId: window.__AHUB_EVAL__.getState().composer.nodeId,
    mode: window.__AHUB_EVAL__.getState().composer.mode
  })`);
  if (afterPickWs.nodeId !== "mbp" || afterPickWs.mode !== "new") {
    throw new Error(`Expected clicking workspace chip to set nodeId=mbp & mode=new, got ${JSON.stringify(afterPickWs)}`);
  }

  // Switch back to 会话 tab so subsequent thread row selections operate cleanly
  await cdpClient.clickSelector('[data-testid="fleet-tab-threads"]');
  await cdpClient.nextFrame();
  const backToThreads = await cdpClient.evalJS(
    `document.querySelector('[data-testid="fleet-tab-threads"]')?.getAttribute("data-state") === "active"`
  );
  if (!backToThreads) {
    throw new Error("Failed to switch back to fleet-tab-threads");
  }

  await cdpClient.clickSelector('[data-testid="inspector-pane"] [role="tab"]:nth-of-type(4)');
  await cdpClient.nextFrame();
  await cdpClient.setViewport(1440, 420, false);
  await cdpClient.nextFrame();
  await assertViewportContainment(cdpClient, "desktop-1440x420-overflowing-panes");
  await cdpClient.setViewport(1440, 900, false);
  await cdpClient.clickSelector('[data-testid="inspector-pane"] [role="tab"]:nth-of-type(1)');
  await cdpClient.nextFrame();

  // Seed blocking soft_approval run + 2 queued runs for approval & DnD reorder tests
  const approvalRes = await apiJson(hubUrl, adminToken, "/api/v1/runs?wait_ms=0", {
    method: "POST",
    body: JSON.stringify({
      node_id: "macmini",
      workdir: wsBeta,
      agent: "agy",
      title: "生产配置人工审批验证",
      prompt: JSON.stringify({
        summary: "等待网页审批",
        directives: [
          {
            op: "soft_approval",
            hold_ms: 12000,
            url: "https://claude.ai/code/session_eval_approval",
            then: "resume"
          }
        ]
      })
    })
  });
  const approvalRunId = approvalRes.run.id;

  const q1Res = await apiJson(hubUrl, adminToken, "/api/v1/runs?wait_ms=0", {
    method: "POST",
    body: JSON.stringify({
      node_id: "macmini",
      workdir: wsAlpha,
      agent: "agy",
      title: "排队任务 Alpha",
      prompt: "echo queued alpha"
    })
  });
  const q2Res = await apiJson(hubUrl, adminToken, "/api/v1/runs?wait_ms=0", {
    method: "POST",
    body: JSON.stringify({
      node_id: "macmini",
      workdir: wsAlpha,
      agent: "agy",
      title: "排队任务 Beta",
      prompt: "echo queued beta"
    })
  });

  for (let i = 0; i < 120; i++) {
    const r = await apiJson(hubUrl, adminToken, `/api/v1/runs/${approvalRunId}`);
    if (r.run.status === "needs_approval") break;
    await sleep(67);
  }
  await sleep(250);
  await cdpClient.clickSelector(`[data-testid="thread-item-${approvalRes.run.thread_id}"] button:nth-of-type(2)`);
  await sleep(300);

  const hasBanner = await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="needs-approval-banner"]'))`);
  if (!hasBanner) {
    throw new Error("Expected [data-testid='needs-approval-banner'] to be visible for needs_approval run");
  }

  // Screenshot 3: approval-banner-state.png
  await cdpClient.screenshot(path.join(screenshotDir, "approval-banner-state.png"));
  ctx.metrics.screenshotsWritten += 1;

  // Switch Inspector tab to 待跑队列 -> perform real CDP mouse drag-reorder of queued items!
  await cdpClient.clickSelector('[data-testid="inspector-pane"] [role="tab"]:nth-of-type(2)');
  await sleep(300);

  const beforeOrder = await cdpClient.evalJS(
    `Array.from(document.querySelectorAll('[data-testid^="queued-item-"]')).map(el => el.getAttribute("data-testid"))`
  );
  if (beforeOrder.length < 2) {
    throw new Error(`Expected >= 2 queued items in queue tab, got ${JSON.stringify(beforeOrder)}`);
  }

  // Drag second queued item above first queued item using CDP pointer steps
  await cdpClient.dragBetween(
    `[data-testid="queued-item-${q2Res.run.id}"] button[aria-label="拖拽调整队列优先级"]`,
    `[data-testid="queued-item-${q1Res.run.id}"] button[aria-label="拖拽调整队列优先级"]`
  );
  await sleep(450);

  const afterOrder = await cdpClient.evalJS(
    `Array.from(document.querySelectorAll('[data-testid^="queued-item-"]')).map(el => el.getAttribute("data-testid"))`
  );
  if (afterOrder[0] !== `queued-item-${q2Res.run.id}`) {
    throw new Error(`Expected DnD reorder to place ${q2Res.run.id} first, got ${JSON.stringify(afterOrder)}`);
  }

  // Verify priority_order persisted in D1 API as well!
  const apiQ1 = (await apiJson(hubUrl, adminToken, `/api/v1/runs/${q1Res.run.id}`)).run;
  const apiQ2 = (await apiJson(hubUrl, adminToken, `/api/v1/runs/${q2Res.run.id}`)).run;
  if (!(apiQ2.priority_order < apiQ1.priority_order)) {
    throw new Error(`D1 priority_order mismatch after DnD: q2=${apiQ2.priority_order} q1=${apiQ1.priority_order}`);
  }

  // Screenshot 4: dnd-queue-reorder.png
  await cdpClient.screenshot(path.join(screenshotDir, "dnd-queue-reorder.png"));
  ctx.metrics.screenshotsWritten += 1;

  // Cancel seeded approval + queued runs cleanly
  for (const rid of [q1Res.run.id, q2Res.run.id, approvalRunId]) {
    await apiJson(hubUrl, adminToken, `/api/v1/runs/${rid}/cancel`, {
      method: "POST",
      body: JSON.stringify({ cascade: false, reason: "eval done" })
    });
  }

  // M4 Step A: 2-tab in-page notification dedup via navigator.locks + BroadcastChannel
  const tab2Target = await cdpClient.send("Target.createTarget", { url: "about:blank" });
  const tab2Info = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()).find(
    (t) => t.id === tab2Target.targetId
  );
  if (!tab2Info) {
    throw new Error("Failed to locate CDP target for Tab 2");
  }
  const cdpTab2 = new CDPClient(tab2Info.webSocketDebuggerUrl);
  ctx.registerExtraTab(cdpTab2);
  let e1Id = null;
  let e2Id = null;
  try {
    await cdpTab2.connect();
    await cdpTab2.send("Page.addScriptToEvaluateOnNewDocument", { source: evalInitScript });
    await cdpTab2.send("Page.navigate", { url: `${hubUrl}/?token=${adminToken}` });
    for (let i = 0; i < 120; i++) {
      const ok2 = await cdpTab2.evalJS(`window.__AHUB_EVAL__?.getState()?.streamStatus === "connected"`);
      if (ok2) break;
      if (i === 119) throw new Error("Tab 2 failed to connect /ws/stream in time");
      await sleep(67);
    }
    await cdpClient.evalJS(`window.__AHUB_CAPTURED_NOTIFS__ = []`);
    await cdpTab2.evalJS(`window.__AHUB_CAPTURED_NOTIFS__ = []`);

    const e1Res = await apiJson(hubUrl, macKey.token, "/api/v1/nodes/macmini/native-events", {
      method: "POST",
      body: JSON.stringify({
        event_id: "cdp-native-evt-1",
        agent: "claude",
        event_kind: "interaction_needed",
        native_session_id: "sess_cdp_1",
        workdir: wsAlpha,
        title: "确认执行数据库迁移",
        summary: "检测到 schema 变更，请确认是否继续迁移。",
        source: "hook:Notification"
      })
    });
    e1Id = e1Res.event.id;

    for (let i = 0; i < 90; i++) {
      const c1 = await cdpClient.evalJS(
        `window.__AHUB_EVAL__.getState().nativeEvents.some(e => e.id === ${JSON.stringify(e1Id)})`
      );
      const c2 = await cdpTab2.evalJS(
        `window.__AHUB_EVAL__.getState().nativeEvents.some(e => e.id === ${JSON.stringify(e1Id)})`
      );
      if (c1 && c2) break;
      if (i === 89) throw new Error("E1 did not propagate to both tabs over /ws/stream");
      await sleep(50);
    }
    await sleep(350);
    const tab1NotifsA = await cdpClient.evalJS(`window.__AHUB_CAPTURED_NOTIFS__`);
    const tab2NotifsA = await cdpTab2.evalJS(`window.__AHUB_CAPTURED_NOTIFS__`);
    if (tab1NotifsA.length + tab2NotifsA.length !== 1) {
      throw new Error(
        `Expected exactly 1 in-page notification across 2 tabs via navigator.locks + BroadcastChannel, got tab1=${tab1NotifsA.length} tab2=${tab2NotifsA.length}`
      );
    }

    // M4 Step B: Web Push subscription, test notification, active-push in-page suppression, and sw.js delivery
    await cdpClient.clickSelector('[data-testid="open-browser-notify-btn"]');
    for (let i = 0; i < 60; i++) {
      if (await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="browser-notify-dialog"]'))`)) {
        break;
      }
      await sleep(40);
    }
    await cdpClient.clickSelector('[data-testid="enable-browser-push-btn"]');
    let createdSub = null;
    for (let i = 0; i < 90; i++) {
      createdSub = await cdpClient.evalJS(`
        (() => {
          const s = window.__AHUB_EVAL__.getState();
          const health = document.querySelector('[data-testid="browser-notify-health"]')?.getAttribute("data-health-status");
          if (s.pushSubscriptions.length === 1 && health === "active") {
            return s.pushSubscriptions[0];
          }
          return null;
        })()
      `);
      if (createdSub) break;
      if (i === 89) throw new Error("Web Push subscription did not reach active state");
      await sleep(50);
    }
    if (!createdSub.endpoint_host.startsWith("127.0.0.1:")) {
      throw new Error(`Expected mock push endpoint_host, got ${createdSub.endpoint_host}`);
    }

    mockPushGateway.requests.length = 0;
    await cdpClient.clickSelector(`[data-testid="test-push-sub-${createdSub.id}"]`);
    for (let i = 0; i < 75; i++) {
      const testText = await cdpClient.evalJS(
        `document.querySelector('[data-testid="test-push-result-${createdSub.id}"]')?.textContent ?? ""`
      );
      if (testText.includes("201") && mockPushGateway.requests.length === 1) break;
      if (i === 74) throw new Error(`Test push notification failed: text=${testText} reqs=${JSON.stringify(mockPushGateway.requests)}`);
      await sleep(50);
    }
    if (!mockPushGateway.requests[0].vapidVerified || mockPushGateway.requests[0].payload?.kind !== "test") {
      throw new Error(`Test push payload/VAPID invalid: ${JSON.stringify(mockPushGateway.requests[0])}`);
    }

    await cdpClient.clickSelector('[data-testid="browser-notify-dialog"] button[aria-label="关闭"]');
    await cdpClient.nextFrame();
    mockPushGateway.requests.length = 0;
    await cdpClient.evalJS(`window.__AHUB_CAPTURED_NOTIFS__ = []`);
    await cdpTab2.evalJS(`window.__AHUB_CAPTURED_NOTIFS__ = []`);

    // Sync subscription state into Tab 2 before E2 arrives so Tab 2 knows Web Push is active on this browser origin too
    await cdpTab2.evalJS(`localStorage.setItem("__ahub_eval_mock_push_active__", "1")`);
    await cdpTab2.send("Page.reload");
    for (let i = 0; i < 120; i++) {
      const ready2 = await cdpTab2.evalJS(
        `window.__AHUB_EVAL__?.getState()?.streamStatus === "connected" && window.__AHUB_EVAL__?.getState()?.pushSubscriptions?.length === 1`
      );
      if (ready2) break;
      if (i === 119) throw new Error("Tab 2 timed out waiting for streamStatus === connected after Page.reload");
      await sleep(67);
    }

    const e2Res = await apiJson(hubUrl, macKey.token, "/api/v1/nodes/macmini/native-events", {
      method: "POST",
      body: JSON.stringify({
        event_id: "cdp-native-evt-2",
        agent: "claude",
        event_kind: "interaction_needed",
        native_session_id: "sess_cdp_2",
        workdir: wsBeta,
        title: "确认生产回滚指令",
        summary: "等待管理员确认是否回滚发布。",
        source: "hook:Notification"
      })
    });
    e2Id = e2Res.event.id;

    for (let i = 0; i < 180; i++) {
      if (mockPushGateway.requests.length >= 1) break;
      if (i === 179) throw new Error("Timed out waiting for Web Push delivery of E2 on mock Push gateway");
      await sleep(67);
    }
    const e2Push = mockPushGateway.requests[0];
    if (!e2Push.vapidVerified || e2Push.payload?.kind !== "native_event" || e2Push.payload?.id !== e2Id) {
      throw new Error(`Unexpected Web Push payload for E2: ${JSON.stringify(e2Push)}`);
    }
    await sleep(300);
    const tab1NotifsB = await cdpClient.evalJS(`window.__AHUB_CAPTURED_NOTIFS__`);
    const tab2NotifsB = await cdpTab2.evalJS(`window.__AHUB_CAPTURED_NOTIFS__`);
    if (tab1NotifsB.length + tab2NotifsB.length !== 0) {
      throw new Error(
        `Expected active Web Push to suppress in-page Notification, got tab1=${tab1NotifsB.length} tab2=${tab2NotifsB.length}`
      );
    }

    // Deliver encrypted-decrypted payload to Chromium's real sw.js and verify reg.getNotifications()
    const swRegistrationId = ctx.getSwRegistrationId();
    if (!swRegistrationId) {
      throw new Error("Missing ServiceWorker registrationId for sw.js push verification");
    }
    await cdpClient.send("ServiceWorker.deliverPushMessage", {
      origin: `${hubUrl}/`,
      registrationId: swRegistrationId,
      data: JSON.stringify(e2Push.payload)
    });
    let swShown = false;
    for (let i = 0; i < 60; i++) {
      swShown = await cdpClient.evalJS(`
        (async () => {
          const reg = await navigator.serviceWorker.getRegistration("/");
          const notifs = reg ? await reg.getNotifications() : [];
          return notifs.some(n => n.tag === ${JSON.stringify(e2Push.payload.tag)} && n.title === ${JSON.stringify(e2Push.payload.title)});
        })()
      `);
      if (swShown) break;
      await sleep(50);
    }
    if (!swShown) {
      throw new Error("Real sw.js push handler did not call showNotification for E2 payload");
    }
  } finally {
    cdpTab2.close();
    ctx.unregisterExtraTab(cdpTab2);
    await cdpClient.send("Target.closeTarget", { targetId: tab2Target.targetId }).catch(() => {});
  }

  // M4 Step C: NativeActivityPane read-only UI, same-session superseded convergence, ack, & grok takeover
  await cdpClient.clickSelector('[data-testid="fleet-tab-native"]');
  await cdpClient.nextFrame();
  const nativePaneCheck = await cdpClient.evalJS(`({
    hasPane: Boolean(document.querySelector('[data-testid="native-activity-pane"]')),
    fakeInputs: document.querySelectorAll('[data-testid="native-activity-pane"] textarea, [data-testid="native-activity-pane"] form').length,
    openCount: window.__AHUB_EVAL__.getState().openInteractionCount,
    resumeCmd: document.querySelector('[data-testid="native-resume-cmd-preview"]')?.textContent ?? ""
  })`);
  if (
    !nativePaneCheck.hasPane ||
    nativePaneCheck.fakeInputs !== 0 ||
    nativePaneCheck.openCount !== 2 ||
    !nativePaneCheck.resumeCmd.includes("claude --resume")
  ) {
    throw new Error(`NativeActivityPane check failed: ${JSON.stringify(nativePaneCheck)}`);
  }

  await sleep(25);
  const e3Res = await apiJson(hubUrl, macKey.token, "/api/v1/nodes/macmini/native-events", {
    method: "POST",
    body: JSON.stringify({
      event_id: "cdp-native-evt-3",
      agent: "claude",
      event_kind: "turn_summary",
      native_session_id: "sess_cdp_1",
      workdir: wsAlpha,
      title: "完成 schema 预检",
      summary: "已自动跳过无关表并完成迁移检查。",
      source: "hook:Stop"
    })
  });
  const e3Id = e3Res.event.id;
  for (let i = 0; i < 90; i++) {
    const conv = await cdpClient.evalJS(`
      (() => {
        const s = window.__AHUB_EVAL__.getState();
        const e1 = s.nativeEvents.find(e => e.id === ${JSON.stringify(e1Id)});
        const e3 = s.nativeEvents.find(e => e.id === ${JSON.stringify(e3Id)});
        return { e1State: e1?.attention_state, hasE3: Boolean(e3), openCount: s.openInteractionCount };
      })()
    `);
    if (conv.hasE3 && conv.e1State === "superseded" && conv.openCount === 1) break;
    if (i === 89) throw new Error(`Expected E1 to converge to superseded & openCount=1, got ${JSON.stringify(conv)}`);
    await sleep(50);
  }

  await cdpClient.clickSelector('[data-testid="native-session-item-macmini:claude:sess_cdp_2"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector(`[data-testid="ack-native-event-${e2Id}"]`);
  for (let i = 0; i < 75; i++) {
    const acked = await cdpClient.evalJS(`
      (() => {
        const s = window.__AHUB_EVAL__.getState();
        const e2 = s.nativeEvents.find(e => e.id === ${JSON.stringify(e2Id)});
        const rowAttr = document.querySelector('[data-testid="native-event-row-${e2Id}"]')?.getAttribute("data-attention-state");
        return { state: e2?.attention_state, rowAttr, openCount: s.openInteractionCount };
      })()
    `);
    if (acked.state === "acked" && acked.rowAttr === "acked" && acked.openCount === 0) break;
    if (i === 74) throw new Error(`Ack convergence failed for E2: ${JSON.stringify(acked)}`);
    await sleep(50);
  }

  // Test grok native event takeover fallback notice
  await apiJson(hubUrl, macKey.token, "/api/v1/nodes/macmini/native-events", {
    method: "POST",
    body: JSON.stringify({
      event_id: "cdp-native-evt-grok",
      agent: "grok",
      event_kind: "turn_summary",
      native_session_id: "",
      workdir: wsAlpha,
      title: "Grok 本地排查结论",
      summary: "定位到编译参数缺失。",
      source: "hook:Stop"
    })
  });
  const grokSessionKey = `macmini:grok:${wsAlpha}`;
  for (let i = 0; i < 75; i++) {
    if (
      await cdpClient.evalJS(
        `Boolean(document.querySelector('[data-testid="native-session-item-${grokSessionKey}"]'))`
      )
    ) {
      break;
    }
    await sleep(50);
  }
  await cdpClient.clickSelector(`[data-testid="native-session-item-${grokSessionKey}"]`);
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="native-to-controlled-btn"]');
  await cdpClient.nextFrame();
  const takeoverState = await cdpClient.evalJS(`({
    centerMode: window.__AHUB_EVAL__.getState().centerMode,
    composer: window.__AHUB_EVAL__.getState().composer,
    notice: document.querySelector('[data-testid="composer-notice"]')?.textContent ?? ""
  })`);
  if (
    takeoverState.centerMode !== "controlled" ||
    takeoverState.composer.mode !== "new" ||
    takeoverState.composer.nodeId !== "macmini" ||
    takeoverState.composer.agent === "grok" ||
    !takeoverState.composer.prompt.includes("定位到编译参数缺失") ||
    !takeoverState.notice.includes("grok")
  ) {
    throw new Error(`Grok takeover fallback check failed: ${JSON.stringify(takeoverState)}`);
  }

  // M4 Step D: InspectorPane Tab 5 投递明细 & single-channel 403 -> 201 redeliver UI==D1 parity
  mockPushGateway.state.statusOverride = 403;
  const e4Res = await apiJson(hubUrl, macKey.token, "/api/v1/nodes/macmini/native-events", {
    method: "POST",
    body: JSON.stringify({
      event_id: "cdp-native-evt-4",
      agent: "claude",
      event_kind: "interaction_needed",
      native_session_id: "sess_cdp_4",
      workdir: wsAlpha,
      title: "验证单通道失败重推",
      summary: "模拟推送网关返回 403 后人工重推。",
      source: "hook:Notification"
    })
  });
  const e4Id = e4Res.event.id;
  let failedDelivery = null;
  for (let i = 0; i < 180; i++) {
    const detail = await apiJson(hubUrl, adminToken, `/api/v1/native-events/${e4Id}`);
    failedDelivery = detail.deliveries.find(
      (d) => d.channel_kind === "web_push" && d.status === "failed"
    );
    if (failedDelivery) break;
    if (i === 179) throw new Error(`Expected E4 web_push delivery to fail with 403, got ${JSON.stringify(detail)}`);
    await sleep(67);
  }
  if (failedDelivery.http_status !== 403 || failedDelivery.error_code !== "PUSH_REJECTED_403") {
    throw new Error(`Unexpected failed delivery metadata: ${JSON.stringify(failedDelivery)}`);
  }

  await cdpClient.send("Network.enable");
  const e4DetailRequests = [];
  cdpClient.onEvent("Network.requestWillBeSent", (params) => {
    const req = params?.request;
    if (req?.method === "GET" && req?.url === `${hubUrl}/api/v1/native-events/${e4Id}`) {
      e4DetailRequests.push(req.url);
    }
  });

  await cdpClient.clickSelector('[data-testid="fleet-tab-native"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="native-session-item-macmini:claude:sess_cdp_4"]');
  await cdpClient.nextFrame();
  const nativeInspectorCollapsed = await cdpClient.evalJS(`(() => {
    const holder = document.querySelector('[data-inspector-collapsed]');
    const insp = document.querySelector('[data-testid="inspector-pane"]');
    return {
      attr: holder?.getAttribute("data-inspector-collapsed") ?? null,
      width: insp ? insp.getBoundingClientRect().width : 0
    };
  })()`);
  if (nativeInspectorCollapsed.attr !== "true" && !(nativeInspectorCollapsed.width < 5)) {
    throw new Error(
      `Expected desktop InspectorPane auto-collapsed while browsing native without pinning: ${JSON.stringify(nativeInspectorCollapsed)}`
    );
  }
  await cdpClient.clickSelector(`[data-testid="open-native-deliveries-${e4Id}"]`);
  for (let i = 0; i < 75; i++) {
    const dlvDom = await cdpClient.evalJS(`({
      collapsedAttr: document.querySelector('[data-inspector-collapsed]')?.getAttribute("data-inspector-collapsed") ?? null,
      inspectorWidth: document.querySelector('[data-testid="inspector-pane"]')?.getBoundingClientRect().width ?? 0,
      status: document.querySelector('[data-testid="delivery-row-${failedDelivery.id}"]')?.getAttribute("data-delivery-status"),
      text: document.querySelector('[data-testid="delivery-row-${failedDelivery.id}"]')?.textContent ?? "",
      hasRedeliver: Boolean(document.querySelector('[data-testid="redeliver-btn-${failedDelivery.id}"]'))
    })`);
    if (
      dlvDom.collapsedAttr !== "true" &&
      dlvDom.inspectorWidth >= 150 &&
      dlvDom.status === "failed" &&
      dlvDom.text.includes("403") &&
      dlvDom.hasRedeliver
    ) {
      break;
    }
    if (i === 74) throw new Error(`InspectorPane Tab 5 did not expand and render failed 403 delivery: ${JSON.stringify(dlvDom)}`);
    await sleep(50);
  }
  await sleep(1000);
  if (e4DetailRequests.length === 0 || e4DetailRequests.length > 3) {
    throw new Error(
      `Expected bounded GET /api/v1/native-events/${e4Id} requests while Tab 5 is open (1..3), got ${e4DetailRequests.length}`
    );
  }

  mockPushGateway.state.statusOverride = 201;
  mockPushGateway.requests.length = 0;
  await cdpClient.clickSelector(`[data-testid="redeliver-btn-${failedDelivery.id}"]`);
  for (let i = 0; i < 180; i++) {
    const domStatus = await cdpClient.evalJS(
      `document.querySelector('[data-testid="delivery-row-${failedDelivery.id}"]')?.getAttribute("data-delivery-status")`
    );
    const domText = await cdpClient.evalJS(
      `document.querySelector('[data-testid="delivery-row-${failedDelivery.id}"]')?.textContent ?? ""`
    );
    if (domStatus === "sent" && domText.includes("201")) break;
    if (i === 179) throw new Error(`Single-channel redeliver did not converge to sent/201 in DOM: status=${domStatus} text=${domText}`);
    await sleep(67);
  }
  const apiE4After = await apiJson(hubUrl, adminToken, `/api/v1/native-events/${e4Id}`);
  const apiDlvAfter = apiE4After.deliveries.find((d) => d.id === failedDelivery.id);
  if (apiDlvAfter?.status !== "sent" || apiDlvAfter?.http_status !== 201 || mockPushGateway.requests.length !== 1) {
    throw new Error(`UI!=D1 parity mismatch after redeliver: ${JSON.stringify({ apiDlvAfter, reqCount: mockPushGateway.requests.length })}`);
  }

  await cdpClient.clickSelector(`[data-testid="ack-native-event-${e4Id}"]`);
  await cdpClient.nextFrame();

  // M4 Step E: Inspector shortcut -> 通知渠道 → 路由规则 bot_webhook delivery parity, External Channels (Bark / Discord), Device+Project Routes & Zero Secret Leakage
  const defaultBotKey = await apiJson(hubUrl, adminToken, "/api/v1/keys", {
    method: "POST",
    body: JSON.stringify({
      name: "cdp-default-bot-check",
      scope: "client",
      allowed_nodes: ["macmini"],
      webhook_url: `${mockExtNotifyServer.baseUrl}/bot-webhook`,
      webhook_key: "cdp_bot_secret_99"
    })
  });

  // Verify toggle-native-inspector collapses/expands desktop InspectorPane and Tab 4 exposes only the routes shortcut
  await cdpClient.clickSelector('[data-testid="toggle-native-inspector"]');
  await cdpClient.nextFrame();
  const collapsedByToggle = await cdpClient.evalJS(`({
    attr: document.querySelector('[data-inspector-collapsed]')?.getAttribute("data-inspector-collapsed") ?? null,
    width: document.querySelector('[data-testid="inspector-pane"]')?.getBoundingClientRect().width ?? 0
  })`);
  if (collapsedByToggle.attr !== "true" && !(collapsedByToggle.width < 5)) {
    throw new Error(`Expected toggle-native-inspector to collapse right panel: ${JSON.stringify(collapsedByToggle)}`);
  }
  await cdpClient.clickSelector('[data-testid="toggle-native-inspector"]');
  for (let i = 0; i < 40; i++) {
    const expanded = await cdpClient.evalJS(`({
      attr: document.querySelector('[data-inspector-collapsed]')?.getAttribute("data-inspector-collapsed") ?? null,
      width: document.querySelector('[data-testid="inspector-pane"]')?.getBoundingClientRect().width ?? 0
    })`);
    if (expanded.attr !== "true" && expanded.width >= 150) break;
    if (i === 39) throw new Error(`Expected toggle-native-inspector to expand right panel: ${JSON.stringify(expanded)}`);
    await sleep(30);
  }
  await cdpClient.clickSelector('[data-testid="inspector-pane"] [role="tab"]:nth-of-type(4)');
  for (let i = 0; i < 75; i++) {
    const tab4State = await cdpClient.evalJS(`({
      hasRetiredSelect: Boolean(document.querySelector('[data-testid="node-default-notify-select"]')),
      hasRetiredToggle: Boolean(document.querySelector('[data-testid="node-notify-event-toggle-run_needs_approval"]')),
      hasRoutesLink: Boolean(document.querySelector('[data-testid="inspector-open-notify-routes-btn"]'))
    })`);
    if (!tab4State.hasRetiredSelect && !tab4State.hasRetiredToggle && tab4State.hasRoutesLink) {
      break;
    }
    if (i === 74) {
      throw new Error(`Inspector Tab 4 B2 shortcut check failed: ${JSON.stringify(tab4State)}`);
    }
    await sleep(50);
  }

  // Open 通知渠道 → 路由规则 via Inspector shortcut and configure a bot_webhook route rule for macmini
  await cdpClient.clickSelector('[data-testid="inspector-open-notify-routes-btn"]');
  for (let i = 0; i < 90; i++) {
    const ready = await cdpClient.evalJS(
      `document.querySelector('[data-testid="notify-tab-routes"]')?.getAttribute("data-state") === "active" && Boolean(document.querySelector('[data-testid="notify-routes-panel"]')) && document.querySelector('[data-testid="route-submit-btn"]')?.disabled === false`
    );
    if (ready) break;
    if (i === 89) throw new Error("Inspector shortcut did not open 通知渠道 → 路由规则 with targets loaded");
    await sleep(50);
  }
  await sleep(150);
  await cdpClient.clickSelector('[data-testid="route-node-select"]');
  for (let i = 0; i < 45; i++) {
    if (await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="route-node-option-macmini"]'))`)) break;
    await sleep(40);
  }
  await cdpClient.clickSelector('[data-testid="route-node-option-macmini"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="route-target-select"]');
  for (let i = 0; i < 45; i++) {
    if (await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="route-target-option-bot_webhook-${defaultBotKey.key.id}"]'))`)) break;
    await sleep(40);
  }
  await cdpClient.clickSelector(`[data-testid="route-target-option-bot_webhook-${defaultBotKey.key.id}"]`);
  await cdpClient.nextFrame();
  await cdpClient.fillInput('[data-testid="route-name-input"]', "Macmini Bot Webhook Rule");
  await cdpClient.clickSelector('[data-testid="route-submit-btn"]');

  let botWebhookRoute = null;
  for (let i = 0; i < 90; i++) {
    const rList = (await apiJson(hubUrl, adminToken, "/api/v1/notify-routes")).routes;
    botWebhookRoute =
      rList.find((r) => r.channel_kind === "bot_webhook" && r.channel_id === defaultBotKey.key.id) ?? null;
    if (
      botWebhookRoute &&
      (await cdpClient.evalJS(
        `Boolean(document.querySelector('[data-testid="notify-route-row-${botWebhookRoute.id}"]'))`
      ))
    ) {
      break;
    }
    if (i === 89) throw new Error(`Bot webhook route did not render: ${JSON.stringify(rList)}`);
    await sleep(50);
  }
  await cdpClient.clickSelector('[data-testid="browser-notify-dialog"] button[aria-label="关闭"]');
  await cdpClient.nextFrame();

  // Default 4-key route filter excludes native_turn_summary (stays quiet) and includes native_interaction_needed (delivers via route_mode="rule")
  mockExtNotifyServer.botWebhookRequests.length = 0;
  const eDefaultQuietRes = await apiJson(hubUrl, macKey.token, "/api/v1/nodes/macmini/native-events", {
    method: "POST",
    body: JSON.stringify({
      event_id: "cdp-native-default-quiet-1",
      agent: "claude",
      event_kind: "turn_summary",
      native_session_id: "sess_cdp_quiet_1",
      workdir: wsAlpha,
      title: "原生回合总结默认不外发 Bot",
      summary: "仅归集至任务中心，不主动外推至未勾选 turn_summary 的 Bot Webhook 规则。",
      source: "hook:Stop"
    })
  });
  await sleep(400);
  const eDefaultQuietDetail = await apiJson(
    hubUrl,
    adminToken,
    `/api/v1/native-events/${eDefaultQuietRes.event.id}`
  );
  if (
    eDefaultQuietDetail.event.notify_status !== "skipped" ||
    eDefaultQuietDetail.deliveries.length !== 0 ||
    mockExtNotifyServer.botWebhookRequests.length !== 0
  ) {
    throw new Error(
      `Expected native turn_summary to skip default 4-key bot_webhook route, got status=${eDefaultQuietDetail.event.notify_status} deliveries=${eDefaultQuietDetail.deliveries.length} botReqs=${mockExtNotifyServer.botWebhookRequests.length}`
    );
  }

  const eBotRuleHitRes = await apiJson(hubUrl, macKey.token, "/api/v1/nodes/macmini/native-events", {
    method: "POST",
    body: JSON.stringify({
      event_id: "cdp-native-bot-rule-hit-1",
      agent: "claude",
      event_kind: "interaction_needed",
      native_session_id: "sess_cdp_bot_rule_1",
      workdir: wsAlpha,
      title: "命中 Bot Webhook 路由规则",
      summary: "通过 通知渠道 → 路由规则 配置的 bot_webhook 规则应等价投递。",
      source: "hook:Notification"
    })
  });
  let botRuleDlv = null;
  for (let i = 0; i < 180; i++) {
    const detail = await apiJson(hubUrl, adminToken, `/api/v1/native-events/${eBotRuleHitRes.event.id}`);
    botRuleDlv = detail.deliveries.find(
      (d) => d.channel_kind === "bot_webhook" && d.channel_id === defaultBotKey.key.id && d.status === "sent"
    );
    if (botRuleDlv && mockExtNotifyServer.botWebhookRequests.length === 1) break;
    if (i === 179) {
      throw new Error(
        `Expected bot_webhook route rule delivery to succeed, deliveries=${JSON.stringify(detail.deliveries)} botReqs=${mockExtNotifyServer.botWebhookRequests.length}`
      );
    }
    await sleep(50);
  }
  if (botRuleDlv.route_mode !== "rule" || botRuleDlv.http_status !== 200) {
    throw new Error(`Unexpected bot_webhook route delivery metadata: ${JSON.stringify(botRuleDlv)}`);
  }
  await apiJson(hubUrl, adminToken, `/api/v1/native-events/${eBotRuleHitRes.event.id}/ack`, {
    method: "POST",
    body: JSON.stringify({ scope: "single" })
  });
  await apiJson(hubUrl, adminToken, `/api/v1/notify-routes/${botWebhookRoute.id}`, { method: "DELETE" });
  await apiJson(hubUrl, adminToken, `/api/v1/keys/${defaultBotKey.key.id}`, { method: "DELETE" });

  // Open 通知渠道 dialog, verify default tab is 浏览器推送, then switch to 外部渠道
  await cdpClient.clickSelector('[data-testid="open-browser-notify-btn"]');
  for (let i = 0; i < 60; i++) {
    const dlgReady = await cdpClient.evalJS(
      `document.querySelector('[data-testid="notify-tab-webpush"]')?.getAttribute("data-state") === "active"`
    );
    if (dlgReady) break;
    if (i === 59) throw new Error("Expected 通知渠道 dialog to open with 浏览器推送 active by default");
    await sleep(40);
  }

  await cdpClient.clickSelector('[data-testid="notify-tab-channels"]');
  for (let i = 0; i < 60; i++) {
    if (await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="external-channels-panel"]'))`)) {
      break;
    }
    if (i === 59) throw new Error("External channels tab panel did not mount");
    await sleep(40);
  }

  // Create Bark channel using full URL auto-split (empty device_key)
  const barkSecretKey = "bark_secret_key_eval";
  const discordSecretTok = "discord_secret_tok_eval";
  await cdpClient.fillInput('[data-testid="channel-name-input"]', "CDP Bark Alpha");
  await cdpClient.fillInput(
    '[data-testid="channel-bark-server-input"]',
    `${mockExtNotifyServer.baseUrl}/${barkSecretKey}`
  );
  await cdpClient.fillInput('[data-testid="channel-bark-group-input"]', "cdp-eval");
  await cdpClient.clickSelector('[data-testid="channel-submit-btn"]');

  let barkCh = null;
  for (let i = 0; i < 90; i++) {
    const chList = (await apiJson(hubUrl, adminToken, "/api/v1/notify-channels")).channels;
    barkCh = chList.find((c) => c.kind === "bark" && c.name === "CDP Bark Alpha") ?? null;
    if (
      barkCh &&
      (await cdpClient.evalJS(
        `Boolean(document.querySelector('[data-testid="notify-channel-row-${barkCh.id}"]'))`
      ))
    ) {
      break;
    }
    if (i === 89) throw new Error(`Created Bark channel did not appear in UI/D1: ${JSON.stringify(chList)}`);
    await sleep(50);
  }

  // Create Discord channel
  await cdpClient.clickSelector('[data-testid="channel-kind-discord"]');
  await cdpClient.nextFrame();
  await cdpClient.fillInput('[data-testid="channel-name-input"]', "CDP Discord Alpha");
  await cdpClient.fillInput(
    '[data-testid="channel-discord-webhook-input"]',
    `${mockExtNotifyServer.baseUrl}/discord/${discordSecretTok}`
  );
  await cdpClient.fillInput('[data-testid="channel-discord-username-input"]', "ahub-eval");
  await cdpClient.clickSelector('[data-testid="channel-submit-btn"]');

  let discordCh = null;
  for (let i = 0; i < 90; i++) {
    const chList = (await apiJson(hubUrl, adminToken, "/api/v1/notify-channels")).channels;
    discordCh = chList.find((c) => c.kind === "discord" && c.name === "CDP Discord Alpha") ?? null;
    if (
      discordCh &&
      (await cdpClient.evalJS(
        `Boolean(document.querySelector('[data-testid="notify-channel-row-${discordCh.id}"]'))`
      ))
    ) {
      break;
    }
    if (i === 89) throw new Error(`Created Discord channel did not appear in UI/D1: ${JSON.stringify(chList)}`);
    await sleep(50);
  }

  // Assert zero secret leakage in REST JSON and browser DOM (including input values)
  const channelsApiRaw = JSON.stringify(await apiJson(hubUrl, adminToken, "/api/v1/notify-channels"));
  if (channelsApiRaw.includes(barkSecretKey) || channelsApiRaw.includes(discordSecretTok)) {
    throw new Error("GET /api/v1/notify-channels leaked plaintext secret!");
  }
  const domSecretLeak = await cdpClient.evalJS(`
    (() => {
      const secrets = [${JSON.stringify(barkSecretKey)}, ${JSON.stringify(discordSecretTok)}];
      const html = document.body.innerHTML;
      const inputVals = Array.from(document.querySelectorAll("input, textarea")).map((el) => el.value || "").join("\\n");
      return secrets.filter((s) => html.includes(s) || inputVals.includes(s));
    })()
  `);
  if (domSecretLeak.length > 0) {
    throw new Error(`Browser DOM leaked plaintext external channel secrets: ${JSON.stringify(domSecretLeak)}`);
  }

  // Test Bark & Discord channels synchronously via UI 测试通知
  mockExtNotifyServer.barkRequests.length = 0;
  mockExtNotifyServer.discordRequests.length = 0;
  await cdpClient.clickSelector(`[data-testid="test-channel-${barkCh.id}"]`);
  for (let i = 0; i < 75; i++) {
    const resText = await cdpClient.evalJS(
      `document.querySelector('[data-testid="test-channel-result-${barkCh.id}"]')?.textContent ?? ""`
    );
    if (resText.includes("送达成功") && resText.includes("200") && mockExtNotifyServer.barkRequests.length === 1) {
      break;
    }
    if (i === 74) {
      throw new Error(
        `Bark channel test failed: text=${resText} reqs=${JSON.stringify(mockExtNotifyServer.barkRequests)}`
      );
    }
    await sleep(50);
  }
  if (
    mockExtNotifyServer.barkRequests[0].body?.device_key !== barkSecretKey ||
    mockExtNotifyServer.barkRequests[0].body?.group !== "cdp-eval"
  ) {
    throw new Error(`Unexpected Bark test payload: ${JSON.stringify(mockExtNotifyServer.barkRequests[0])}`);
  }

  await cdpClient.clickSelector(`[data-testid="test-channel-${discordCh.id}"]`);
  for (let i = 0; i < 75; i++) {
    const resText = await cdpClient.evalJS(
      `document.querySelector('[data-testid="test-channel-result-${discordCh.id}"]')?.textContent ?? ""`
    );
    if (resText.includes("送达成功") && resText.includes("204") && mockExtNotifyServer.discordRequests.length === 1) {
      break;
    }
    if (i === 74) {
      throw new Error(
        `Discord channel test failed: text=${resText} reqs=${JSON.stringify(mockExtNotifyServer.discordRequests)}`
      );
    }
    await sleep(50);
  }
  if (
    mockExtNotifyServer.discordRequests[0].body?.username !== "ahub-eval" ||
    !Array.isArray(mockExtNotifyServer.discordRequests[0].body?.embeds)
  ) {
    throw new Error(
      `Unexpected Discord test payload: ${JSON.stringify(mockExtNotifyServer.discordRequests[0])}`
    );
  }

  // Switch to 路由规则 and create (macmini, repo-alpha) -> Bark & Discord rules
  await cdpClient.clickSelector('[data-testid="notify-tab-routes"]');
  for (let i = 0; i < 60; i++) {
    if (await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="notify-routes-panel"]'))`)) {
      break;
    }
    if (i === 59) throw new Error("Notify routes tab panel did not mount");
    await sleep(40);
  }

  await cdpClient.clickSelector('[data-testid="route-node-select"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="route-node-option-macmini"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="route-project-chip-repo-alpha"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="route-target-select"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector(`[data-testid="route-target-option-bark-${barkCh.id}"]`);
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="route-event-toggle-native_turn_summary"]');
  await cdpClient.nextFrame();
  await cdpClient.fillInput('[data-testid="route-name-input"]', "Alpha Bark Rule");
  await cdpClient.clickSelector('[data-testid="route-submit-btn"]');

  let barkRoute = null;
  for (let i = 0; i < 90; i++) {
    const rList = (await apiJson(hubUrl, adminToken, "/api/v1/notify-routes")).routes;
    barkRoute = rList.find((r) => r.channel_id === barkCh.id && r.project_match === "repo-alpha") ?? null;
    if (
      barkRoute &&
      (await cdpClient.evalJS(
        `Boolean(document.querySelector('[data-testid="notify-route-row-${barkRoute.id}"]'))`
      ))
    ) {
      break;
    }
    if (i === 89) throw new Error(`Created Bark route did not render: ${JSON.stringify(rList)}`);
    await sleep(50);
  }

  await cdpClient.clickSelector('[data-testid="route-node-select"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="route-node-option-macmini"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="route-project-chip-repo-alpha"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="route-target-select"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector(`[data-testid="route-target-option-discord-${discordCh.id}"]`);
  await cdpClient.nextFrame();
  await cdpClient.fillInput('[data-testid="route-name-input"]', "Alpha Discord Rule");
  await cdpClient.clickSelector('[data-testid="route-submit-btn"]');

  let discordRoute = null;
  for (let i = 0; i < 90; i++) {
    const rList = (await apiJson(hubUrl, adminToken, "/api/v1/notify-routes")).routes;
    discordRoute =
      rList.find((r) => r.channel_id === discordCh.id && r.project_match === "repo-alpha") ?? null;
    if (
      discordRoute &&
      (await cdpClient.evalJS(
        `Boolean(document.querySelector('[data-testid="notify-route-row-${discordRoute.id}"]'))`
      ))
    ) {
      break;
    }
    if (i === 89) throw new Error(`Created Discord route did not render: ${JSON.stringify(rList)}`);
    await sleep(50);
  }

  const routeRowCheck = await cdpClient.evalJS(`({
    barkText: document.querySelector('[data-testid="notify-route-row-${barkRoute.id}"]')?.textContent ?? "",
    barkValid: document.querySelector('[data-testid="notify-route-row-${barkRoute.id}"]')?.getAttribute("data-channel-valid"),
    discordText: document.querySelector('[data-testid="notify-route-row-${discordRoute.id}"]')?.textContent ?? "",
    discordValid: document.querySelector('[data-testid="notify-route-row-${discordRoute.id}"]')?.getAttribute("data-channel-valid")
  })`);
  if (
    routeRowCheck.barkValid !== "true" ||
    !routeRowCheck.barkText.includes("macmini") ||
    !routeRowCheck.barkText.includes("repo-alpha") ||
    !routeRowCheck.barkText.includes("CDP Bark Alpha") ||
    routeRowCheck.discordValid !== "true" ||
    !routeRowCheck.discordText.includes("CDP Discord Alpha")
  ) {
    throw new Error(`Route row UI verification failed: ${JSON.stringify(routeRowCheck)}`);
  }

  await cdpClient.clickSelector('[data-testid="browser-notify-dialog"] button[aria-label="关闭"]');
  await cdpClient.nextFrame();

  // Fire non-matching (wsBeta) vs matching (wsAlpha) interaction_needed events for immediate 0s delivery
  mockExtNotifyServer.barkRequests.length = 0;
  mockExtNotifyServer.discordRequests.length = 0;
  const eBetaRes = await apiJson(hubUrl, macKey.token, "/api/v1/nodes/macmini/native-events", {
    method: "POST",
    body: JSON.stringify({
      event_id: "cdp-native-route-beta",
      agent: "claude",
      event_kind: "interaction_needed",
      native_session_id: "sess_cdp_route_beta",
      workdir: wsBeta,
      title: "Beta 仓库待确认",
      summary: "不匹配 repo-alpha 规则，不应命中 Bark 或 Discord。",
      source: "hook:Notification"
    })
  });
  await sleep(500);
  const eBetaDetail = await apiJson(hubUrl, adminToken, `/api/v1/native-events/${eBetaRes.event.id}`);
  if (
    eBetaDetail.deliveries.some((d) => d.channel_kind === "bark" || d.channel_kind === "discord") ||
    mockExtNotifyServer.barkRequests.length !== 0 ||
    mockExtNotifyServer.discordRequests.length !== 0
  ) {
    throw new Error(
      `Non-matching wsBeta event unexpectedly hit Bark/Discord: deliveries=${JSON.stringify(eBetaDetail.deliveries)} bark=${mockExtNotifyServer.barkRequests.length} discord=${mockExtNotifyServer.discordRequests.length}`
    );
  }

  const eAlphaRes = await apiJson(hubUrl, macKey.token, "/api/v1/nodes/macmini/native-events", {
    method: "POST",
    body: JSON.stringify({
      event_id: "cdp-native-route-alpha",
      agent: "claude",
      event_kind: "interaction_needed",
      native_session_id: "sess_cdp_route_alpha",
      workdir: wsAlpha,
      title: "Alpha 仓库待确认",
      summary: "命中 (macmini, repo-alpha) 规则并直推 Bark 与 Discord。",
      source: "hook:Notification"
    })
  });
  const eAlphaId = eAlphaRes.event.id;

  let alphaBarkDlv = null;
  let alphaDiscordDlv = null;
  for (let i = 0; i < 180; i++) {
    const detail = await apiJson(hubUrl, adminToken, `/api/v1/native-events/${eAlphaId}`);
    alphaBarkDlv = detail.deliveries.find((d) => d.channel_kind === "bark" && d.status === "sent");
    alphaDiscordDlv = detail.deliveries.find(
      (d) => d.channel_kind === "discord" && d.status === "sent"
    );
    if (
      alphaBarkDlv &&
      alphaDiscordDlv &&
      mockExtNotifyServer.barkRequests.length === 1 &&
      mockExtNotifyServer.discordRequests.length === 1
    ) {
      break;
    }
    if (i === 179) {
      throw new Error(
        `Matching wsAlpha event did not deliver to Bark & Discord: deliveries=${JSON.stringify(detail.deliveries)} bark=${mockExtNotifyServer.barkRequests.length} discord=${mockExtNotifyServer.discordRequests.length}`
      );
    }
    await sleep(67);
  }
  if (
    alphaBarkDlv.http_status !== 200 ||
    alphaBarkDlv.route_mode !== "rule" ||
    alphaDiscordDlv.http_status !== 204 ||
    alphaDiscordDlv.route_mode !== "rule"
  ) {
    throw new Error(
      `Unexpected Bark/Discord delivery ledger metadata: bark=${JSON.stringify(alphaBarkDlv)} discord=${JSON.stringify(alphaDiscordDlv)}`
    );
  }

  // Verify native auto-collapse on fresh switch to fleet-tab-native and Inspector Tab 5 via open-native-deliveries (bark/discord)
  await cdpClient.clickSelector('[data-testid="fleet-tab-threads"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="fleet-tab-native"]');
  await cdpClient.nextFrame();
  for (let i = 0; i < 75; i++) {
    if (
      await cdpClient.evalJS(
        `Boolean(document.querySelector('[data-testid="native-session-item-macmini:claude:sess_cdp_route_alpha"]'))`
      )
    ) {
      break;
    }
    if (i === 74) throw new Error("sess_cdp_route_alpha did not appear in NativeActivityPane");
    await sleep(50);
  }
  await cdpClient.clickSelector('[data-testid="native-session-item-macmini:claude:sess_cdp_route_alpha"]');
  await cdpClient.nextFrame();
  const routeNativeCollapsed = await cdpClient.evalJS(`({
    attr: document.querySelector('[data-inspector-collapsed]')?.getAttribute("data-inspector-collapsed") ?? null,
    width: document.querySelector('[data-testid="inspector-pane"]')?.getBoundingClientRect().width ?? 0
  })`);
  if (routeNativeCollapsed.attr !== "true" && !(routeNativeCollapsed.width < 5)) {
    throw new Error(`Expected InspectorPane auto-collapsed on sess_cdp_route_alpha before pinning: ${JSON.stringify(routeNativeCollapsed)}`);
  }
  await cdpClient.clickSelector(`[data-testid="open-native-deliveries-${eAlphaId}"]`);
  for (let i = 0; i < 90; i++) {
    const extDlvDom = await cdpClient.evalJS(`({
      barkStatus: document.querySelector('[data-testid="delivery-row-${alphaBarkDlv.id}"]')?.getAttribute("data-delivery-status"),
      barkKind: document.querySelector('[data-testid="delivery-row-${alphaBarkDlv.id}"]')?.getAttribute("data-channel-kind"),
      barkMode: document.querySelector('[data-testid="delivery-row-${alphaBarkDlv.id}"]')?.getAttribute("data-route-mode"),
      barkText: document.querySelector('[data-testid="delivery-row-${alphaBarkDlv.id}"]')?.textContent ?? "",
      discordStatus: document.querySelector('[data-testid="delivery-row-${alphaDiscordDlv.id}"]')?.getAttribute("data-delivery-status"),
      discordKind: document.querySelector('[data-testid="delivery-row-${alphaDiscordDlv.id}"]')?.getAttribute("data-channel-kind"),
      discordMode: document.querySelector('[data-testid="delivery-row-${alphaDiscordDlv.id}"]')?.getAttribute("data-route-mode"),
      discordText: document.querySelector('[data-testid="delivery-row-${alphaDiscordDlv.id}"]')?.textContent ?? ""
    })`);
    if (
      extDlvDom.barkStatus === "sent" &&
      extDlvDom.barkKind === "bark" &&
      extDlvDom.barkMode === "rule" &&
      extDlvDom.barkText.includes("Bark") &&
      extDlvDom.barkText.includes("规则路由") &&
      extDlvDom.barkText.includes("200") &&
      extDlvDom.discordStatus === "sent" &&
      extDlvDom.discordKind === "discord" &&
      extDlvDom.discordMode === "rule" &&
      extDlvDom.discordText.includes("Discord") &&
      extDlvDom.discordText.includes("规则路由") &&
      extDlvDom.discordText.includes("204")
    ) {
      break;
    }
    if (i === 89) {
      throw new Error(`Inspector Tab 5 Bark/Discord ledger parity failed: ${JSON.stringify(extDlvDom)}`);
    }
    await sleep(50);
  }

  // Clean up test native events, routes, and external channels via UI so downstream phases start clean
  await apiJson(hubUrl, adminToken, `/api/v1/native-events/${eAlphaId}/ack`, {
    method: "POST",
    body: JSON.stringify({ scope: "single" })
  });
  await apiJson(hubUrl, adminToken, `/api/v1/native-events/${eBetaRes.event.id}/ack`, {
    method: "POST",
    body: JSON.stringify({ scope: "single" })
  });

  await cdpClient.clickSelector('[data-testid="open-browser-notify-btn"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="notify-tab-routes"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector(`[data-testid="delete-route-${barkRoute.id}"]`);
  for (let i = 0; i < 60; i++) {
    if (
      await cdpClient.evalJS(
        `!document.querySelector('[data-testid="notify-route-row-${barkRoute.id}"]')`
      )
    ) {
      break;
    }
    if (i === 59) throw new Error("Failed to delete Bark route via UI");
    await sleep(50);
  }
  await cdpClient.clickSelector('[data-testid="notify-tab-channels"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector(`[data-testid="delete-channel-${barkCh.id}"]`);
  await cdpClient.nextFrame();
  await cdpClient.clickSelector(`[data-testid="delete-channel-${discordCh.id}"]`);
  for (let i = 0; i < 75; i++) {
    const chAfter = (await apiJson(hubUrl, adminToken, "/api/v1/notify-channels")).channels;
    const rtAfter = (await apiJson(hubUrl, adminToken, "/api/v1/notify-routes")).routes;
    if (chAfter.length === 0 && rtAfter.length === 0) break;
    if (i === 74) {
      throw new Error(
        `Expected clean channel/route cleanup (including cascade delete), got channels=${chAfter.length} routes=${rtAfter.length}`
      );
    }
    await sleep(50);
  }
  await cdpClient.clickSelector('[data-testid="browser-notify-dialog"] button[aria-label="关闭"]');
  await cdpClient.nextFrame();

  await cdpClient.clickSelector('[data-testid="fleet-tab-threads"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector(`[data-testid="thread-item-${doneRunRes.run.thread_id}"] button:nth-of-type(2)`);
  await cdpClient.clickSelector('[data-testid="inspector-pane"] [role="tab"]:nth-of-type(1)');
  await cdpClient.nextFrame();

  const extraScreenshotDir = process.env.AHUB_EVAL_EXTRA_SCREENSHOT_DIR;

  await cdpClient.setViewport(360, 780, true);
  await sleep(300);
  await assertViewportContainment(cdpClient, "mobile-360x780");
  const narrowTableCheck = await cdpClient.evalJS(`
    (() => {
      const region = document.querySelector('[data-testid="run-row-${doneRunId}"] .ahub-table-scroll[role="region"][tabindex="0"]');
      return Boolean(region && region.querySelector("table"));
    })()
  `);
  if (!narrowTableCheck) {
    throw new Error("Expected Markdown wide table to render inside .ahub-table-scroll[role='region'][tabindex='0']");
  }

  await cdpClient.clickSelector('[data-testid="mobile-more-menu-btn"]');
  await cdpClient.nextFrame();
  const mobileMenuMetrics = await cdpClient.evalJS(`
    (() => {
      const items = Array.from(document.querySelectorAll('[data-testid="mobile-menu-onboarding"], [data-testid="mobile-menu-keys"], [data-testid="mobile-menu-theme"]'));
      return items.map((el) => {
        const r = el.getBoundingClientRect();
        return { testid: el.getAttribute("data-testid"), w: r.width, h: r.height };
      });
    })()
  `);
  if (mobileMenuMetrics.length !== 3 || mobileMenuMetrics.some((m) => m.w < 43.5 || m.h < 43.5)) {
    throw new Error(`Expected mobile more-menu items >= 44px, got ${JSON.stringify(mobileMenuMetrics)}`);
  }
  await cdpClient.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27
  });
  await cdpClient.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27
  });
  await sleep(150);

  await cdpClient.setViewport(390, 844, true);
  await sleep(300);
  await assertViewportContainment(cdpClient, "mobile-390x844");
  const mobileMetrics = await cdpClient.evalJS(`
    (() => {
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const headerBtns = Array.from(document.querySelectorAll("header button"));
      const undersized = [];
      for (const el of headerBtns) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.width < 43.5 || rect.height < 43.5) {
          undersized.push({ label: el.getAttribute("aria-label") || el.textContent?.trim(), w: rect.width, h: rect.height });
        }
      }
      const promptEl = document.querySelector("#prompt-input");
      const promptFontSize = promptEl ? parseFloat(getComputedStyle(promptEl).fontSize) : 0;
      return { overflow, undersized, promptFontSize };
    })()
  `);
  if (mobileMetrics.overflow > 0) {
    throw new Error(`Mobile 390x844 horizontal overflow detected: ${mobileMetrics.overflow}px`);
  }
  if (mobileMetrics.undersized.length > 0) {
    throw new Error(`Mobile tap targets < 44x44px: ${JSON.stringify(mobileMetrics.undersized)}`);
  }
  if (!(mobileMetrics.promptFontSize >= 16)) {
    throw new Error(`Mobile #prompt-input font-size < 16px (causes iOS auto-zoom): ${mobileMetrics.promptFontSize}px`);
  }

  if (extraScreenshotDir) {
    fs.mkdirSync(extraScreenshotDir, { recursive: true });
    await cdpClient.screenshot(path.join(extraScreenshotDir, "mobile-conversation.png"));
  }

  await cdpClient.clickSelector('[data-testid="toggle-mobile-composer"]');
  await cdpClient.nextFrame();
  const composerCollapsed = await cdpClient.evalJS(`
    (() => {
      const ta = document.querySelector("#prompt-input");
      const btn = document.querySelector('[data-testid="toggle-mobile-composer"]');
      return {
        textareaHidden: !ta || ta.getBoundingClientRect().height === 0,
        expandedAttr: btn?.getAttribute("aria-expanded")
      };
    })()
  `);
  if (!composerCollapsed.textareaHidden || composerCollapsed.expandedAttr !== "false") {
    throw new Error(`Expected toggle-mobile-composer to collapse composer, got ${JSON.stringify(composerCollapsed)}`);
  }
  await cdpClient.clickSelector('[data-testid="toggle-mobile-composer"]');
  await cdpClient.nextFrame();
  const composerExpanded = await cdpClient.evalJS(`
    (() => {
      const ta = document.querySelector("#prompt-input");
      const btn = document.querySelector('[data-testid="toggle-mobile-composer"]');
      return {
        textareaVisible: Boolean(ta && ta.getBoundingClientRect().height >= 40),
        expandedAttr: btn?.getAttribute("aria-expanded")
      };
    })()
  `);
  if (!composerExpanded.textareaVisible || composerExpanded.expandedAttr !== "true") {
    throw new Error(`Expected toggle-mobile-composer to re-expand composer, got ${JSON.stringify(composerExpanded)}`);
  }

  await cdpClient.clickSelector(`[data-testid="open-run-events-${doneRunId}"]`);
  await sleep(300);
  const rightDrawerCheck = await cdpClient.evalJS(`
    (() => {
      const pane = document.querySelector('[data-testid="inspector-pane"]');
      const tabs = pane ? Array.from(pane.querySelectorAll('[role="tab"]')) : [];
      const tabMetrics = tabs.map((t) => {
        const r = t.getBoundingClientRect();
        return { text: t.textContent?.trim(), w: r.width, h: r.height };
      });
      return {
        open: Boolean(pane),
        activeTab: window.__AHUB_EVAL__.getState().activeTab,
        tabMetrics
      };
    })()
  `);
  if (
    !rightDrawerCheck.open ||
    rightDrawerCheck.activeTab !== "events" ||
    rightDrawerCheck.tabMetrics.length !== 5 ||
    rightDrawerCheck.tabMetrics.some((t) => t.h < 43.5 || t.w < 68)
  ) {
    throw new Error(`Mobile right drawer 5-tab check failed: ${JSON.stringify(rightDrawerCheck)}`);
  }
  await assertViewportContainment(cdpClient, "mobile-390x844-right-drawer");
  await cdpClient.clickSelector('[data-testid="inspector-tab-deliveries"]');
  await cdpClient.nextFrame();
  const rightTab5Active = await cdpClient.evalJS(`
    (() => ({
      activeTab: window.__AHUB_EVAL__.getState().activeTab,
      tabRightVisible: (() => {
        const el = document.querySelector('[data-testid="inspector-tab-deliveries"]');
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.left >= 0 && r.right <= window.innerWidth + 1;
      })()
    }))()
  `);
  if (rightTab5Active.activeTab !== "deliveries" || !rightTab5Active.tabRightVisible) {
    throw new Error(`Mobile right drawer 5th tab did not scroll cleanly into view: ${JSON.stringify(rightTab5Active)}`);
  }
  if (extraScreenshotDir) {
    fs.mkdirSync(extraScreenshotDir, { recursive: true });
    await cdpClient.screenshot(path.join(extraScreenshotDir, "mobile-right-drawer.png"));
  }
  await cdpClient.clickSelector('button[aria-label="关闭抽屉"]');
  await cdpClient.nextFrame();

  await cdpClient.clickSelector('[data-testid="mobile-left-trigger"]');
  await sleep(300);
  const leftDrawerMetrics = await cdpClient.evalJS(`
    (() => {
      const pane = document.querySelector('[data-testid="fleet-threads-pane"]');
      const searchEl = document.querySelector('[data-testid="thread-search-input"]');
      const newBtn = document.querySelector('[data-testid="new-thread-btn"]');
      const tabs = pane ? Array.from(pane.querySelectorAll('[role="tab"]')) : [];
      return {
        searchFontSize: searchEl ? parseFloat(getComputedStyle(searchEl).fontSize) : 0,
        newBtnHeight: newBtn ? newBtn.getBoundingClientRect().height : 0,
        tabHeights: tabs.map((t) => ({ text: t.textContent?.trim(), h: t.getBoundingClientRect().height }))
      };
    })()
  `);
  if (
    !(leftDrawerMetrics.searchFontSize >= 16) ||
    leftDrawerMetrics.newBtnHeight < 43.5 ||
    leftDrawerMetrics.tabHeights.length < 3 ||
    leftDrawerMetrics.tabHeights.some((t) => t.h < 43.5)
  ) {
    throw new Error(`Mobile left drawer metrics check failed: ${JSON.stringify(leftDrawerMetrics)}`);
  }

  // Screenshot 5: mobile-drawer-open.png
  await cdpClient.screenshot(path.join(screenshotDir, "mobile-drawer-open.png"));
  ctx.metrics.screenshotsWritten += 1;

  // Also verify NativeActivityPane mobile 390x844 has 0px horizontal overflow
  await cdpClient.clickSelector('[data-testid="fleet-tab-native"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector(`[data-testid="native-session-item-macmini:claude:sess_cdp_4"]`);
  await cdpClient.nextFrame();
  await assertViewportContainment(cdpClient, "mobile-390x844-native-pane");

  await cdpClient.clickSelector('[data-testid="mobile-left-trigger"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="fleet-tab-threads"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector(`[data-testid="thread-item-${thread2Res.run.thread_id}"] button[aria-label="分叉会话"]`);
  let forkClosedDrawer = false;
  for (let i = 0; i < 90; i++) {
    const forkState = await cdpClient.evalJS(`
      (() => {
        const s = window.__AHUB_EVAL__.getState();
        return {
          drawerOpen: Boolean(document.querySelector('[data-testid="fleet-threads-pane"]')),
          selectedThreadId: s.selectedThreadId,
          centerMode: s.centerMode
        };
      })()
    `);
    if (
      !forkState.drawerOpen &&
      forkState.selectedThreadId &&
      forkState.selectedThreadId !== thread2Res.run.thread_id &&
      forkState.selectedThreadId !== doneRunRes.run.thread_id &&
      forkState.centerMode === "controlled"
    ) {
      forkClosedDrawer = true;
      break;
    }
    await sleep(67);
  }
  if (!forkClosedDrawer) {
    throw new Error("Expected forking thread in mobile left drawer to switch to forked thread and close drawer");
  }
  const forkedThreadId = await cdpClient.evalJS(`window.__AHUB_EVAL__.getState().selectedThreadId`);
  const forkedRunInD1 = (await apiJson(hubUrl, adminToken, `/api/v1/runs?thread_id=${forkedThreadId}`)).runs?.[0];
  if (forkedRunInD1) {
    await ctx.waitForRunDone(forkedRunInD1.id, "Mobile forked thread seed run");
  }
}
