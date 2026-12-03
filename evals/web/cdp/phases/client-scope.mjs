import { clickDomMatch, ensureWorkspaceMode } from "../client.mjs";
import {
  S3_RESULT_SCHEMA,
  apiJson,
  applySlice3LabelFilter,
  clearSlice3LabelFilter,
  inspectSlice3RunRow,
  sleep
} from "../helpers.mjs";
import {
  ensureBaseBoard,
  ensureMobileQuestion,
  ensureS2Topic,
  ensureS3OkRun
} from "../seed.mjs";

// Phase 5: Verify client-scope Board + Runs isolation (prefix-scoped AND empty-prefix) with zero 403/console errors
export async function runClientScopePhase(ctx) {
  await ensureBaseBoard(ctx);
  const qMobile = await ensureMobileQuestion(ctx);
  const s2Topic = await ensureS2Topic(ctx);
  const s3OkRun = await ensureS3OkRun(ctx);

  const { cdpClient, hubUrl, adminToken, wsAlpha, fixtures } = ctx;
  const { clientBoardKey, boardTop1 } = fixtures;

  const forbiddenResponses = [];
  await cdpClient.send("Network.enable");
  cdpClient.onEvent("Network.responseReceived", (params) => {
    const st = params?.response?.status;
    const url = params?.response?.url ?? "";
    if (st === 403 && url.startsWith(hubUrl)) {
      forbiddenResponses.push({ status: st, url });
    }
  });
  cdpClient.consoleErrors.length = 0;

  // Seed a clientBoardKey-owned linked run on s2Topic so Phase 5 can verify linked runs & [run] jump under client scope with 0 403s
  const clientS2RunRes = await apiJson(hubUrl, clientBoardKey.token, "/api/v1/runs?wait_ms=0", {
    method: "POST",
    body: JSON.stringify({
      node_id: "macmini",
      workdir: wsAlpha,
      agent: "agy",
      board_topic_id: s2Topic.id,
      actor_profile: "client-bot",
      title: "Phase 5 client 协同回写任务",
      prompt: JSON.stringify({
        summary: "client scope 协同回写完成",
        response: "client board handoff ok",
        directives: [{ op: "sleep", ms: 5 }]
      })
    })
  });
  const clientS2Run = await ctx.waitForRunDone(clientS2RunRes.run.id, "Phase 5 clientBoardKey Slice 2 run");

  const clientS3Labels = { env: "client-eval", owner: "client-board" };
  const clientS3RunRes = await apiJson(hubUrl, clientBoardKey.token, "/api/v1/runs?wait_ms=0", {
    method: "POST",
    body: JSON.stringify({
      node_id: "macmini",
      workdir: wsAlpha,
      agent: "agy",
      labels: clientS3Labels,
      result_schema: S3_RESULT_SCHEMA,
      title: "Phase 5 client Slice 3 标签与结果校验任务",
      prompt: JSON.stringify({
        summary: "client scope Slice 3 完成",
        response: "client slice3 result ok",
        directives: [
          {
            op: "write_result_file",
            result: { ok: true, count: 3, note: "client scope ok" }
          }
        ]
      })
    })
  });
  const clientS3Run = await ctx.waitForRunDone(clientS3RunRes.run.id, "Phase 5 clientBoardKey Slice 3 run");

  // Test A: clientBoardKey with allowed_board_prefixes: ["proj/demo"] — starts in runs (0 403s), then switches to board
  await cdpClient.setViewport(1440, 900, false);
  await cdpClient.send("Page.navigate", { url: `${hubUrl}/?token=${clientBoardKey.token}` });
  let clientRunsInitial = null;
  for (let i = 0; i < 120; i++) {
    clientRunsInitial = await cdpClient.evalJS(`
      (() => {
        const s = window.__AHUB_EVAL__?.getState();
        if (
          !s ||
          s.authStatus !== "authenticated" ||
          s.authScope !== "client" ||
          s.workspaceMode !== "runs" ||
          s.pendingDrawerOpen !== false ||
          s.nodes.length < 1 ||
          s.streamStatus !== "disconnected"
        ) {
          return null;
        }
        return s;
      })()
    `);
    if (clientRunsInitial) break;
    await sleep(67);
  }
  if (!clientRunsInitial || forbiddenResponses.length > 0) {
    const latest = clientRunsInitial ?? (await cdpClient.evalJS(`window.__AHUB_EVAL__?.getState() ?? null`));
    throw new Error(`clientBoardKey initial runs landing invalid or emitted 403: state=${JSON.stringify(latest)} forbidden=${JSON.stringify(forbiddenResponses)}`);
  }

  await ensureWorkspaceMode(cdpClient, "board");
  let clientBoardState = null;
  for (let i = 0; i < 120; i++) {
    clientBoardState = await cdpClient.evalJS(`
      (() => {
        const s = window.__AHUB_EVAL__?.getState();
        if (
          !s ||
          s.workspaceMode !== "board" ||
          s.pendingDrawerOpen !== false ||
          s.boardTopics.length < 1 ||
          !s.selectedBoardTopicId ||
          s.streamStatus !== "connected"
        ) {
          return null;
        }
        return s;
      })()
    `);
    if (clientBoardState) break;
    await sleep(67);
  }
  if (
    !clientBoardState ||
    clientBoardState.workspaceMode !== "board" ||
    clientBoardState.boardPermissionDenied !== false ||
    !clientBoardState.selectedBoardTopicId ||
    clientBoardState.streamStatus !== "connected"
  ) {
    const latest = clientBoardState ?? (await cdpClient.evalJS(`window.__AHUB_EVAL__?.getState() ?? null`));
    throw new Error(`clientBoardKey board switch state invalid: ${JSON.stringify(latest)}`);
  }
  if (
    !clientBoardState.boardTopics.some((t) => t.channel === "proj/demo") ||
    clientBoardState.boardTopics.some((t) => t.channel === "ops/fleet") ||
    clientBoardState.boardChannels.some((c) => c.channel === "ops/fleet")
  ) {
    throw new Error(`clientBoardKey leaked unauthorized channel: ${JSON.stringify(clientBoardState)}`);
  }

  await cdpClient.clickSelector(`[data-testid="board-topic-item-${boardTop1.id}"]`);
  let clientBoardReadOnly = null;
  for (let i = 0; i < 90; i++) {
    clientBoardReadOnly = await cdpClient.evalJS(`({
      text: document.querySelector('[data-testid="board-topic-timeline"]')?.textContent ?? "",
      hasReadonlyBanner: Boolean(document.querySelector('[data-testid="board-client-readonly-banner"]')),
      hasAnswerSubmit: Boolean(document.querySelector('[data-testid^="board-answer-submit-btn-"]:not([disabled]), [data-testid="board-mobile-answer-submit-btn"]:not([disabled])'))
    })`);
    if (
      clientBoardReadOnly.hasReadonlyBanner &&
      clientBoardReadOnly.text.includes("仅管理员可答复协同板阻塞提问")
    ) {
      break;
    }
    await sleep(40);
  }
  if (
    !clientBoardReadOnly.text.includes("仅管理员可答复协同板阻塞提问") ||
    !clientBoardReadOnly.hasReadonlyBanner ||
    clientBoardReadOnly.hasAnswerSubmit
  ) {
    throw new Error(`Expected client scope Board question to render read-only notice without answer submit, got ${JSON.stringify(clientBoardReadOnly)}`);
  }

  // Verify viewing s2Topic with linked runs & clicking [run] jump in client scope produces 0 403s & 0 consoleErrors
  await cdpClient.clickSelector(`[data-testid="board-topic-item-${s2Topic.id}"]`);
  for (let i = 0; i < 90; i++) {
    const clientS2Ready = await cdpClient.evalJS(`
      (() => {
        const inspText = document.querySelector('[data-testid="board-topic-inspector"]')?.textContent ?? "";
        const direct =
          document.querySelector('[data-testid="board-handoff-run-link-${clientS2Run.id}"]') ||
          document.querySelector('[data-testid="board-run-link-${clientS2Run.id}"]');
        const rows = Array.from(document.querySelectorAll('[data-testid="board-messages-list"] [data-message-kind="handoff"]'));
        const row = rows.find((el) => (el.textContent || "").includes(${JSON.stringify(clientS2Run.id)}));
        const link = direct || (row
          ? Array.from(row.querySelectorAll("button, a")).find((el) => {
              const t = (el.textContent || "").trim();
              const rid = el.getAttribute("data-run-id") || "";
              return rid === ${JSON.stringify(clientS2Run.id)} || t.includes("[run]") || t.includes(${JSON.stringify(clientS2Run.id)}) || t.includes("查看任务");
            })
          : null);
        return Boolean(link && inspText.includes(${JSON.stringify(clientS2Run.id)}));
      })()
    `);
    if (clientS2Ready) break;
    if (i === 89) {
      throw new Error(`clientBoardKey s2Topic linked run / [run] link (${clientS2Run.id}) did not render in time`);
    }
    await sleep(50);
  }
  await clickDomMatch(
    cdpClient,
    `() => {
      const direct =
        document.querySelector('[data-testid="board-handoff-run-link-${clientS2Run.id}"]') ||
        document.querySelector('[data-testid="board-run-link-${clientS2Run.id}"]');
      if (direct) return direct;
      const rows = Array.from(document.querySelectorAll('[data-testid="board-messages-list"] [data-message-kind="handoff"]'));
      const row = rows.find((el) => (el.textContent || "").includes(${JSON.stringify(clientS2Run.id)}));
      if (!row) return null;
      return Array.from(row.querySelectorAll("button, a")).find((el) => {
        const t = (el.textContent || "").trim();
        const rid = el.getAttribute("data-run-id") || "";
        return rid === ${JSON.stringify(clientS2Run.id)} || t.includes("[run]") || t.includes(${JSON.stringify(clientS2Run.id)}) || t.includes("查看任务");
      }) || null;
    }`,
    `client scope [run] link for ${clientS2Run.id}`
  );
  for (let i = 0; i < 75; i++) {
    const clientJumped = await cdpClient.evalJS(`({
      workspaceMode: window.__AHUB_EVAL__?.getState()?.workspaceMode,
      selectedRunId: window.__AHUB_EVAL__?.getState()?.selectedRunId
    })`);
    if (clientJumped.workspaceMode === "runs" && clientJumped.selectedRunId === clientS2Run.id) break;
    if (i === 74) {
      throw new Error(`client scope [run] jump failed for ${clientS2Run.id}: ${JSON.stringify(clientJumped)}`);
    }
    await sleep(50);
  }

  await ensureWorkspaceMode(cdpClient, "inbox");
  let clientInboxListCheck = null;
  for (let i = 0; i < 80; i++) {
    clientInboxListCheck = await cdpClient.evalJS(`({
      pendingDrawerOpen: Boolean(window.__AHUB_EVAL__.getState().pendingDrawerOpen),
      hasBoardQ: Boolean(document.querySelector('[data-testid="inbox-item-board:${qMobile.id}"]')),
      nativeItemsCount: document.querySelectorAll('[data-testid^="inbox-item-native:"]').length
    })`);
    if (clientInboxListCheck.pendingDrawerOpen && clientInboxListCheck.hasBoardQ) break;
    await sleep(40);
  }
  if (!clientInboxListCheck?.pendingDrawerOpen || !clientInboxListCheck.hasBoardQ || clientInboxListCheck.nativeItemsCount !== 0) {
    throw new Error(`clientBoardKey inbox check failed: ${JSON.stringify(clientInboxListCheck)}`);
  }
  await cdpClient.clickSelector(`[data-testid="inbox-item-board:${qMobile.id}"]`);
  await cdpClient.nextFrame();
  const clientInboxReadOnly = await cdpClient.evalJS(`({
    hasReadonlyBanner: Boolean(document.querySelector('[data-testid="inbox-client-readonly-banner"]')),
    detailText: document.querySelector('[data-testid="inbox-detail-pane"]')?.textContent ?? "",
    hasEnabledAnswerSubmit: Boolean(document.querySelector('[data-testid="inbox-answer-submit-btn"]:not([disabled])')),
    hasEnabledOptionBtn: Boolean(document.querySelector('[data-testid^="inbox-question-option-"]:not([disabled])'))
  })`);
  if (
    !clientInboxReadOnly.hasReadonlyBanner ||
    !clientInboxReadOnly.detailText.includes("仅管理员可答复协同板阻塞提问") ||
    clientInboxReadOnly.hasEnabledAnswerSubmit ||
    clientInboxReadOnly.hasEnabledOptionBtn
  ) {
    throw new Error(`Expected client scope Inbox question to render read-only without enabled answer controls, got ${JSON.stringify(clientInboxReadOnly)}`);
  }
  // Pressing 1 + Enter in client-scope Inbox must never emit 403 /answer requests
  await cdpClient.pressKey("1");
  await cdpClient.pressKey("Enter");
  await cdpClient.nextFrame();

  await ensureWorkspaceMode(cdpClient, "runs");
  let runsState = null;
  for (let i = 0; i < 60; i++) {
    runsState = await cdpClient.evalJS(`window.__AHUB_EVAL__?.getState() ?? null`);
    if (runsState && runsState.workspaceMode === "runs" && !runsState.pendingDrawerOpen && runsState.streamStatus === "disconnected") break;
    await sleep(40);
  }
  if (!runsState || runsState.workspaceMode !== "runs" || runsState.pendingDrawerOpen || runsState.streamStatus !== "disconnected") {
    throw new Error(`Expected clientBoardKey runs workspace to close drawer and disconnect topic stream, got ${JSON.stringify(runsState)}`);
  }
  await cdpClient.clickSelector('[data-testid="inspector-pane"] [role="tab"]:nth-of-type(4)');
  await cdpClient.nextFrame();
  const clientBoardInspectorCheck = await cdpClient.evalJS(`({
    hasNotifySelect: Boolean(document.querySelector('[data-testid="node-default-notify-select"]')),
    hasInspectorNotifyLink: Boolean(document.querySelector('[data-testid="inspector-open-notify-routes-btn"]')),
    hasFleetNativeTab: Boolean(document.querySelector('[data-testid="fleet-tab-native"]')),
    hasBrowserNotifyBtn: Boolean(document.querySelector('[data-testid="open-browser-notify-btn"]')),
    hasInteractionsPill: Boolean(document.querySelector('[data-testid="open-interactions-pill"]')),
    hasDeliveriesTab: Boolean(document.querySelector('[data-testid="inspector-tab-deliveries"]'))
  })`);
  if (
    clientBoardInspectorCheck.hasNotifySelect ||
    clientBoardInspectorCheck.hasInspectorNotifyLink ||
    clientBoardInspectorCheck.hasFleetNativeTab ||
    clientBoardInspectorCheck.hasBrowserNotifyBtn ||
    clientBoardInspectorCheck.hasInteractionsPill ||
    clientBoardInspectorCheck.hasDeliveriesTab
  ) {
    throw new Error(`clientBoardKey leaked admin controls in runs workspace: ${JSON.stringify(clientBoardInspectorCheck)}`);
  }

  // Verify clientBoardKey-owned Slice 3 labeled run & ?label= filter in runs workspace produce 0 403s & 0 consoleErrors
  await cdpClient.clickSelector('[data-testid="fleet-tab-threads"]');
  await cdpClient.nextFrame();
  for (let i = 0; i < 90; i++) {
    const clientS3ThreadReady = await cdpClient.evalJS(
      `Boolean(document.querySelector('[data-testid="thread-item-${clientS3Run.thread_id}"] button:nth-of-type(2)'))`
    );
    if (clientS3ThreadReady) break;
    if (i === 89) {
      throw new Error(`clientBoardKey Slice 3 thread ${clientS3Run.thread_id} did not appear in FleetThreadsPane`);
    }
    await sleep(50);
  }
  await cdpClient.clickSelector(`[data-testid="thread-item-${clientS3Run.thread_id}"] button:nth-of-type(2)`);
  for (let i = 0; i < 90; i++) {
    if (await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="run-row-${clientS3Run.id}"]'))`)) break;
    if (i === 89) throw new Error(`clientBoardKey Slice 3 run row ${clientS3Run.id} did not render`);
    await sleep(50);
  }
  await cdpClient.clickSelector(`[data-testid="run-row-${clientS3Run.id}"]`);
  let clientS3Ui = null;
  for (let i = 0; i < 90; i++) {
    clientS3Ui = await inspectSlice3RunRow(cdpClient, clientS3Run.id, clientS3Labels, {
      preSnippet: '"count"',
      ok: true,
      count: 3
    });
    const chipsOk = Object.keys(clientS3Labels).every((k) => clientS3Ui?.chipResults?.[k]?.found);
    if (clientS3Ui?.foundRow && chipsOk && clientS3Ui?.resultInfo?.found) break;
    await sleep(50);
  }
  if (
    !clientS3Ui?.foundRow ||
    !Object.keys(clientS3Labels).every((k) => clientS3Ui?.chipResults?.[k]?.found) ||
    !clientS3Ui?.resultInfo?.found ||
    (!clientS3Ui.resultInfo.parsedOk && !clientS3Ui.resultInfo.hasCountSnippet)
  ) {
    throw new Error(`clientBoardKey Slice 3 label/result rendering check failed: ${JSON.stringify(clientS3Ui)}`);
  }

  const clientD1Labeled = (
    await apiJson(hubUrl, clientBoardKey.token, `/api/v1/runs?label=${encodeURIComponent("owner=client-board")}`)
  ).runs;
  if (
    !clientD1Labeled.some((r) => r.id === clientS3Run.id) ||
    clientD1Labeled.some((r) => r.id === s3OkRun.id) ||
    clientD1Labeled.some((r) => r.id === clientS2Run.id)
  ) {
    throw new Error(`clientBoardKey ?label=owner=client-board D1 isolation failed: ${JSON.stringify(clientD1Labeled.map((r) => r.id))}`);
  }
  await applySlice3LabelFilter(cdpClient, clickDomMatch, clientS3Run.id, "owner", "client-board");
  let clientFilterOk = false;
  let lastClientFilterDbg = null;
  for (let i = 0; i < 90; i++) {
    const visibleIds = await cdpClient.evalJS(`
      Array.from(document.querySelectorAll('[data-testid="fleet-threads-pane"] [data-testid^="thread-item-"]'))
        .map((el) => (el.getAttribute("data-testid") || "").replace(/^thread-item-/, ""))
        .filter(Boolean)
    `);
    lastClientFilterDbg = visibleIds;
    if (
      visibleIds.includes(clientS3Run.thread_id) &&
      !visibleIds.includes(clientS2Run.thread_id) &&
      !visibleIds.includes(s3OkRun.thread_id)
    ) {
      clientFilterOk = true;
      break;
    }
    await sleep(50);
  }
  if (!clientFilterOk) {
    throw new Error(`clientBoardKey ?label=owner=client-board UI filter parity failed: ${JSON.stringify(lastClientFilterDbg)}`);
  }
  await clearSlice3LabelFilter(cdpClient, clickDomMatch, clientS3Run.id, "owner", "client-board");
  for (let i = 0; i < 90; i++) {
    const restored = await cdpClient.evalJS(`({
      hasClientS2: Boolean(document.querySelector('[data-testid="fleet-threads-pane"] [data-testid="thread-item-${clientS2Run.thread_id}"]')),
      hasAdminS3: Boolean(document.querySelector('[data-testid="fleet-threads-pane"] [data-testid="thread-item-${s3OkRun.thread_id}"]'))
    })`);
    if (restored.hasClientS2 && !restored.hasAdminS3) break;
    if (i === 89) {
      throw new Error(`clientBoardKey label filter clear / isolation failed: ${JSON.stringify(restored)}`);
    }
    await sleep(50);
  }

  // Test B: clientScopeKey with default allowed_board_prefixes: [] — starts in runs (0 403s), then switches to board
  const clientScopeKey = await apiJson(hubUrl, adminToken, "/api/v1/keys", {
    method: "POST",
    body: JSON.stringify({ name: "cdp-client-scope", scope: "client", allowed_nodes: [] })
  });
  await cdpClient.setViewport(1440, 900, false);
  await cdpClient.send("Page.navigate", { url: `${hubUrl}/?token=${clientScopeKey.token}` });
  let clientInitialRuns = null;
  for (let i = 0; i < 120; i++) {
    clientInitialRuns = await cdpClient.evalJS(`
      (() => {
        const s = window.__AHUB_EVAL__?.getState();
        if (
          !s ||
          s.authStatus !== "authenticated" ||
          s.authScope !== "client" ||
          s.workspaceMode !== "runs" ||
          s.pendingDrawerOpen !== false ||
          s.nodes.length < 2 ||
          s.streamStatus !== "disconnected"
        ) {
          return null;
        }
        return s;
      })()
    `);
    if (clientInitialRuns) break;
    await sleep(67);
  }
  if (!clientInitialRuns || forbiddenResponses.length > 0) {
    const latest = clientInitialRuns ?? (await cdpClient.evalJS(`window.__AHUB_EVAL__?.getState() ?? null`));
    throw new Error(`Client-scoped token initial runs landing failed or emitted 403: state=${JSON.stringify(latest)} forbidden=${JSON.stringify(forbiddenResponses)}`);
  }

  await ensureWorkspaceMode(cdpClient, "board");
  let clientState = null;
  for (let i = 0; i < 120; i++) {
    clientState = await cdpClient.evalJS(`
      (() => {
        const s = window.__AHUB_EVAL__?.getState();
        if (!s || s.workspaceMode !== "board" || !s.boardPermissionDenied) return null;
        return s;
      })()
    `);
    if (clientState) break;
    await sleep(67);
  }
  if (!clientState || clientState.boardPermissionDenied !== true || clientState.streamStatus !== "disconnected") {
    const latest = clientState ?? (await cdpClient.evalJS(`window.__AHUB_EVAL__?.getState() ?? null`));
    throw new Error(`Client-scoped token board switch did not hydrate cleanly with boardPermissionDenied & disconnected stream: ${JSON.stringify(latest)}`);
  }
  const emptyPrefixText = await cdpClient.evalJS(`document.querySelector('[data-testid="board-workspace"]')?.textContent ?? ""`);
  if (!emptyPrefixText.includes("当前凭证尚未分配协同板频道前缀权限")) {
    throw new Error(`Expected empty-prefix board guidance for clientScopeKey, got: ${emptyPrefixText.slice(0, 200)}`);
  }
  await ensureWorkspaceMode(cdpClient, "runs");
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="inspector-pane"] [role="tab"]:nth-of-type(4)');
  await cdpClient.nextFrame();
  const clientInspectorCheck = await cdpClient.evalJS(`({
    hasNotifySelect: Boolean(document.querySelector('[data-testid="node-default-notify-select"]')),
    hasInspectorNotifyLink: Boolean(document.querySelector('[data-testid="inspector-open-notify-routes-btn"]')),
    hasNotifyBadge: Boolean(document.querySelector('[data-testid="node-notify-valid-badge"]') || document.querySelector('[data-testid="node-notify-invalid-badge"]')),
    hasFleetNativeTab: Boolean(document.querySelector('[data-testid="fleet-tab-native"]')),
    hasBrowserNotifyBtn: Boolean(document.querySelector('[data-testid="open-browser-notify-btn"]')),
    hasInteractionsPill: Boolean(document.querySelector('[data-testid="open-interactions-pill"]')),
    hasDeliveriesTab: Boolean(document.querySelector('[data-testid="inspector-tab-deliveries"]'))
  })`);
  if (
    clientInspectorCheck.hasNotifySelect ||
    clientInspectorCheck.hasInspectorNotifyLink ||
    clientInspectorCheck.hasNotifyBadge ||
    clientInspectorCheck.hasFleetNativeTab ||
    clientInspectorCheck.hasBrowserNotifyBtn ||
    clientInspectorCheck.hasInteractionsPill ||
    clientInspectorCheck.hasDeliveriesTab
  ) {
    throw new Error(`Expected client scope to hide all admin-only controls, got ${JSON.stringify(clientInspectorCheck)}`);
  }
  if (forbiddenResponses.length > 0) {
    throw new Error(`Expected zero 403 network responses in client scope, got ${JSON.stringify(forbiddenResponses)}`);
  }
  if (cdpClient.consoleErrors.length > 0) {
    throw new Error(`Expected zero console errors in client-scoped UI, got ${JSON.stringify(cdpClient.consoleErrors)}`);
  }
}
