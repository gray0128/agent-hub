import { assertViewportContainment, ensureWorkspaceMode } from "../client.mjs";
import { apiJson, sleep } from "../helpers.mjs";
import { ensureBaseBoard, ensureBaseThreads, ensureMobileQuestion } from "../seed.mjs";

// Fast PR/Push CI smoke suite (~45–75s): Login (token + CF Access cookie) + Main Workbench + Board + Inbox + Runs + Mobile 390x844
export async function runSmokePhase(ctx) {
  await ensureBaseThreads(ctx, { includeHydration: false });
  await ensureBaseBoard(ctx);

  const { cdpClient, hubUrl, adminToken, accessMaterial, fixtures } = ctx;
  const { doneRunRes, doneRunId, boardTop1, boardHandoff1, boardQ1, boardTop2 } = fixtures;

  // 1) Main Workbench: initial / lands in runs with pendingDrawerOpen=false and 0 /api/v1/board/* requests, then on-demand Board hydration
  await cdpClient.setViewport(1440, 900, false);
  const landing = await cdpClient.evalJS(`
    (() => {
      const s = window.__AHUB_EVAL__.getState();
      const badge = document.querySelector('[data-testid="inbox-open-badge"]');
      const badgeStyle = badge ? getComputedStyle(badge) : null;
      const boardResourceReqs = performance
        .getEntriesByType("resource")
        .map((e) => e.name)
        .filter((name) => {
          try {
            return new URL(name).pathname.startsWith("/api/v1/board/");
          } catch {
            return name.includes("/api/v1/board/");
          }
        });
      const unsafeMarkdownLinks = document.querySelectorAll(
        '.ahub-markdown a[href=""], .ahub-markdown a[href^="file:"]'
      ).length;
      return {
        workspaceMode: s.workspaceMode,
        pendingDrawerOpen: s.pendingDrawerOpen,
        streamStatus: s.streamStatus,
        boardTopicsCount: s.boardTopics.length,
        boardResourceReqs,
        unsafeMarkdownLinks,
        hasBoardTab: Boolean(document.querySelector('[data-testid="workspace-tab-board"]')),
        hasInboxTab: Boolean(document.querySelector('[data-testid="workspace-tab-inbox"]')),
        hasRunsTab: Boolean(document.querySelector('[data-testid="workspace-tab-runs"]')),
        hasBoardWorkspace: Boolean(document.querySelector('[data-testid="board-workspace"]')),
        badgeText: badge?.textContent?.trim() ?? "",
        badgeTabular: Boolean(
          badge &&
          (badge.classList.contains("tabular-nums") || (badgeStyle?.fontVariantNumeric ?? "").includes("tabular-nums"))
        ),
        openBoardQuestionCount: s.openBoardQuestionCount
      };
    })()
  `);
  if (
    landing.workspaceMode !== "runs" ||
    landing.pendingDrawerOpen !== false ||
    landing.streamStatus !== "connected" ||
    landing.boardTopicsCount !== 0 ||
    landing.boardResourceReqs.length !== 0 ||
    landing.unsafeMarkdownLinks !== 0 ||
    !landing.hasBoardTab ||
    !landing.hasInboxTab ||
    !landing.hasRunsTab ||
    landing.hasBoardWorkspace ||
    landing.badgeText !== "1" ||
    !landing.badgeTabular ||
    landing.openBoardQuestionCount !== 1
  ) {
    throw new Error(`Smoke initial / runs landing check failed: ${JSON.stringify(landing)}`);
  }

  await ensureWorkspaceMode(cdpClient, "board");
  let boardHydrated = null;
  for (let i = 0; i < 80; i++) {
    boardHydrated = await cdpClient.evalJS(`
      (() => {
        const s = window.__AHUB_EVAL__.getState();
        const ok =
          s.workspaceMode === "board" &&
          s.pendingDrawerOpen === false &&
          s.boardTopics.length >= 2 &&
          Boolean(document.querySelector('[data-testid="board-workspace"]')) &&
          Boolean(document.querySelector('[data-testid="board-channel-item-proj/demo"]')) &&
          Boolean(document.querySelector('[data-testid="board-channel-item-ops/fleet"]'));
        return {
          ok,
          workspaceMode: s.workspaceMode,
          boardTopicsCount: s.boardTopics.length,
          hasBoardWorkspace: Boolean(document.querySelector('[data-testid="board-workspace"]')),
          hasProjDemo: Boolean(document.querySelector('[data-testid="board-channel-item-proj/demo"]')),
          hasOpsFleet: Boolean(document.querySelector('[data-testid="board-channel-item-ops/fleet"]'))
        };
      })()
    `);
    if (boardHydrated.ok) break;
    await sleep(50);
  }
  if (!boardHydrated?.ok) {
    throw new Error(`Smoke on-demand Board hydration failed: ${JSON.stringify(boardHydrated)}`);
  }

  await cdpClient.clickSelector('[data-testid="board-channel-item-proj/demo"]');
  const channelFilter = await cdpClient.evalJS(`({
    hasTop1: Boolean(document.querySelector('[data-testid="board-topic-item-${boardTop1.id}"]')),
    hasTop2: Boolean(document.querySelector('[data-testid="board-topic-item-${boardTop2.id}"]'))
  })`);
  if (!channelFilter.hasTop1 || channelFilter.hasTop2) {
    throw new Error(`Smoke channel tree filtering failed: ${JSON.stringify(channelFilter)}`);
  }

  await cdpClient.clickSelector(`[data-testid="board-topic-item-${boardTop1.id}"]`);
  for (let i = 0; i < 80; i++) {
    const ready = await cdpClient.evalJS(`
      Boolean(document.querySelector('[data-testid="board-topic-timeline"]')) &&
      Boolean(document.querySelector('[data-testid="board-message-row-${boardHandoff1.id}"]')) &&
      Boolean(document.querySelector('[data-testid="board-open-question-banner-${boardQ1.id}"]'))
    `);
    if (ready) break;
    if (i === 79) throw new Error("Smoke topic timeline / handoff / pinned question did not render");
    await sleep(50);
  }
  const boardDetail = await cdpClient.evalJS(`({
    snapText: document.querySelector('[data-testid="board-latest-handoff"]')?.textContent ?? "",
    inspText: document.querySelector('[data-testid="board-topic-inspector"]')?.textContent ?? ""
  })`);
  if (
    !boardDetail.snapText.includes("feat/rfc-0001") ||
    !boardDetail.snapText.includes("ahub board read") ||
    !boardDetail.inspText.includes("cnb:org/demo#123")
  ) {
    throw new Error(`Smoke board detail check failed: ${JSON.stringify(boardDetail)}`);
  }

  const uiState = await cdpClient.evalJS(`window.__AHUB_EVAL__.getState()`);
  const d1BoardChannels = (await apiJson(hubUrl, adminToken, "/api/v1/board/channels")).channels;
  const d1BoardTopics = (await apiJson(hubUrl, adminToken, "/api/v1/board/topics")).topics;
  if (
    uiState.boardChannels.length !== d1BoardChannels.length ||
    uiState.boardTopics.length !== d1BoardTopics.length
  ) {
    throw new Error(
      `Smoke Board UI!=D1 parity mismatch: channels(${uiState.boardChannels.length}/${d1BoardChannels.length}) topics(${uiState.boardTopics.length}/${d1BoardTopics.length})`
    );
  }
  await assertViewportContainment(cdpClient, "smoke-desktop-1440x900-board");

  // Wave A0 markdown link downgrade check: render file:// and empty href links, assert 0 <a> with href="" or file:
  await apiJson(hubUrl, adminToken, `/api/v1/board/topics/${boardTop2.id}/messages`, {
    method: "POST",
    body: JSON.stringify({
      kind: "note",
      actor_profile: "ops-bot",
      source_node: "macmini",
      text_md: "降级校验：[local-doc](file:///tmp/smoke-a0.md) 与 [empty-link]()"
    })
  });
  await cdpClient.clickSelector('[data-testid="board-channel-item-ops/fleet"]');
  await cdpClient.clickSelector(`[data-testid="board-topic-item-${boardTop2.id}"]`);
  for (let i = 0; i < 80; i++) {
    const rendered = await cdpClient.evalJS(
      `(document.querySelector('[data-testid="board-topic-timeline"]')?.textContent ?? "").includes("local-doc")`
    );
    if (rendered) break;
    if (i === 79) throw new Error("Smoke file:// markdown note did not render in boardTop2 timeline");
    await sleep(40);
  }
  const mdLinkCheck = await cdpClient.evalJS(`({
    unsafeCount: document.querySelectorAll('.ahub-markdown a[href=""], .ahub-markdown a[href^="file:"]').length,
    codeTexts: Array.from(document.querySelectorAll('[data-testid="board-topic-timeline"] .ahub-markdown code')).map(el => el.textContent ?? "")
  })`);
  if (
    mdLinkCheck.unsafeCount !== 0 ||
    !mdLinkCheck.codeTexts.some((t) => t.includes("local-doc")) ||
    !mdLinkCheck.codeTexts.some((t) => t.includes("empty-link"))
  ) {
    throw new Error(`Smoke Wave A0 markdown link downgrade check failed: ${JSON.stringify(mdLinkCheck)}`);
  }

  // 2) Inbox core: open drawer -> hydrate board question -> answer -> badge 1 -> 0 and D1 status restored to todo
  await ensureWorkspaceMode(cdpClient, "inbox");
  for (let i = 0; i < 80; i++) {
    if (await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="inbox-item-board:${boardQ1.id}"]'))`)) {
      break;
    }
    if (i === 79) throw new Error(`Smoke inbox-item-board:${boardQ1.id} did not hydrate in drawer`);
    await sleep(40);
  }
  await cdpClient.clickSelector(`[data-testid="inbox-item-board:${boardQ1.id}"]`);
  await cdpClient.clickSelector('[data-testid="inbox-question-option-0"]');
  for (let i = 0; i < 90; i++) {
    const b = await cdpClient.evalJS(
      `document.querySelector('[data-testid="inbox-open-badge"]')?.textContent?.trim() ?? ""`
    );
    if (b === "" || b === "0") break;
    if (i === 89) throw new Error(`Smoke expected inbox badge 1->0 after answer, got ${JSON.stringify(b)}`);
    await sleep(50);
  }
  const top1After = (await apiJson(hubUrl, adminToken, `/api/v1/board/topics/${boardTop1.id}/messages`)).topic;
  if (top1After.status !== "todo" || top1After.open_question_count !== 0) {
    throw new Error(`Smoke expected boardTop1 restored to todo, got ${JSON.stringify(top1After)}`);
  }
  fixtures.boardQ1Answered = true;

  // 3) Runs core: switch to runs, submit via Composer Enter, verify WS completion + UI==D1 parity + CLS==0
  await cdpClient.evalJS(`window.__AHUB_CLS__ = 0; window.__AHUB_CLS_SOURCES__ = [];`);
  await ensureWorkspaceMode(cdpClient, "runs");

  await cdpClient.clickSelector(`[data-testid="thread-item-${doneRunRes.run.thread_id}"] button:nth-of-type(2)`);
  await cdpClient.typeAndPressEnter(
    'textarea[placeholder*="输入任务指令"]',
    "请核查 macmini repo-alpha 最近构建记录"
  );
  for (let i = 0; i < 140; i++) {
    const runsNow = await cdpClient.evalJS(`window.__AHUB_EVAL__.getState().runs`);
    const latestForThread = runsNow.find((r) => r.thread_id === doneRunRes.run.thread_id && r.id !== doneRunId);
    if (latestForThread && latestForThread.status === "done") break;
    if (i === 139) throw new Error("Smoke Composer Enter-submitted run did not complete via WS");
    await sleep(60);
  }
  await cdpClient.nextFrame();

  const runsState = await cdpClient.evalJS(`window.__AHUB_EVAL__.getState()`);
  const d1Nodes = (await apiJson(hubUrl, adminToken, "/api/v1/nodes")).nodes;
  const d1Threads = (await apiJson(hubUrl, adminToken, "/api/v1/threads")).threads;
  const d1Runs = (await apiJson(hubUrl, adminToken, "/api/v1/runs?limit=200")).runs;
  if (
    runsState.nodes.length !== d1Nodes.length ||
    runsState.threads.length !== d1Threads.length ||
    runsState.runs.length !== d1Runs.length
  ) {
    throw new Error(
      `Smoke Runs UI!=D1 parity mismatch: nodes(${runsState.nodes.length}/${d1Nodes.length}) threads(${runsState.threads.length}/${d1Threads.length}) runs(${runsState.runs.length}/${d1Runs.length})`
    );
  }
  const timestampCheck = await cdpClient.evalJS(`({
    threadText: document.querySelector('[data-testid="thread-item-${doneRunRes.run.thread_id}"]')?.textContent ?? "",
    runText: document.querySelector('[data-testid="run-row-${doneRunId}"]')?.textContent ?? "",
    threadHasFullTs: /\\d{4}-\\d{2}-\\d{2}\\s+\\d{2}:\\d{2}:\\d{2}/.test(
      document.querySelector('[data-testid="thread-item-${doneRunRes.run.thread_id}"]')?.textContent ?? ""
    ),
    runHasFullTs: /\\d{4}-\\d{2}-\\d{2}\\s+\\d{2}:\\d{2}:\\d{2}/.test(
      document.querySelector('[data-testid="run-row-${doneRunId}"]')?.textContent ?? ""
    )
  })`);
  if (!timestampCheck.threadHasFullTs || !timestampCheck.runHasFullTs) {
    throw new Error(`Smoke expected full YYYY-MM-DD HH:mm:ss timestamps in thread list and run header: ${JSON.stringify(timestampCheck)}`);
  }

  await assertViewportContainment(cdpClient, "smoke-desktop-1440x900-runs");
  const runsCls = await cdpClient.evalJS(`window.__AHUB_CLS__ ?? 0`);
  if (runsCls > 0.001) {
    throw new Error(`Smoke expected CLS <= 0.001 in Runs core, got ${runsCls}`);
  }

  // Verify Fleet nodes tab (defaults collapsed) & theme toggle cleanly
  await cdpClient.clickSelector('[data-testid="fleet-tab-nodes"]');
  await cdpClient.nextFrame();
  const nodesTabInitial = await cdpClient.evalJS(`({
    macExpanded: document.querySelector('[data-testid="toggle-ws-macmini"]')?.getAttribute("aria-expanded"),
    hasMac: Boolean(document.querySelector('[data-testid="workspace-chip-macmini-repo-alpha"]')),
    hasMbp: Boolean(document.querySelector('[data-testid="workspace-chip-mbp-repo-web"]'))
  })`);
  if (nodesTabInitial.macExpanded !== "false" || nodesTabInitial.hasMac || nodesTabInitial.hasMbp) {
    throw new Error(`Smoke Fleet nodes tab expected initially collapsed workspaces: ${JSON.stringify(nodesTabInitial)}`);
  }
  await cdpClient.clickSelector('[data-testid="toggle-all-node-ws"]');
  await cdpClient.nextFrame();
  const nodesTabOk = await cdpClient.evalJS(`({
    macExpanded: document.querySelector('[data-testid="toggle-ws-macmini"]')?.getAttribute("aria-expanded"),
    hasMac: Boolean(document.querySelector('[data-testid="workspace-chip-macmini-repo-alpha"]')),
    hasMbp: Boolean(document.querySelector('[data-testid="workspace-chip-mbp-repo-web"]'))
  })`);
  if (nodesTabOk.macExpanded !== "true" || !nodesTabOk.hasMac || !nodesTabOk.hasMbp) {
    throw new Error(`Smoke Fleet nodes tab expand check failed: ${JSON.stringify(nodesTabOk)}`);
  }
  await cdpClient.clickSelector('[data-testid="fleet-tab-threads"]');
  await cdpClient.clickSelector('[data-testid="theme-toggle-btn"]');
  await cdpClient.clickSelector('[data-testid="theme-toggle-btn"]');

  // 4) Mobile core (390x844): Runs containment/tap targets/table scroll + left drawer + Board sticky Q&A bar
  await cdpClient.setViewport(390, 844, true);
  await assertViewportContainment(cdpClient, "smoke-mobile-390x844-runs");
  const mobileRuns = await cdpClient.evalJS(`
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
      const region = document.querySelector('[data-testid="run-row-${doneRunId}"] .ahub-table-scroll[role="region"][tabindex="0"]');
      return { overflow, undersized, promptFontSize, hasScrollTable: Boolean(region && region.querySelector("table")) };
    })()
  `);
  if (
    mobileRuns.overflow > 0 ||
    mobileRuns.undersized.length > 0 ||
    !(mobileRuns.promptFontSize >= 16) ||
    !mobileRuns.hasScrollTable
  ) {
    throw new Error(`Smoke mobile 390x844 runs check failed: ${JSON.stringify(mobileRuns)}`);
  }

  await cdpClient.clickSelector('[data-testid="mobile-left-trigger"]');
  for (let i = 0; i < 60; i++) {
    const ready = await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="thread-search-input"]'))`);
    if (ready) break;
    await sleep(30);
  }
  const drawerMetrics = await cdpClient.evalJS(`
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
    !(drawerMetrics.searchFontSize >= 16) ||
    drawerMetrics.newBtnHeight < 43.5 ||
    drawerMetrics.tabHeights.length < 3 ||
    drawerMetrics.tabHeights.some((t) => t.h < 43.5)
  ) {
    throw new Error(`Smoke mobile left drawer metrics failed: ${JSON.stringify(drawerMetrics)}`);
  }
  await cdpClient.pressKey("Escape");

  const qMobile = await ensureMobileQuestion(ctx);
  await ensureWorkspaceMode(cdpClient, "board");
  const hasBoardChannelTrigger = await cdpClient.evalJS(
    `Boolean(document.querySelector('[data-testid="board-mobile-channels-trigger"]'))`
  );
  await cdpClient.clickSelector(
    hasBoardChannelTrigger ? '[data-testid="board-mobile-channels-trigger"]' : '[data-testid="mobile-left-trigger"]'
  );
  await cdpClient.clickSelector('[data-testid="board-channel-item-proj/demo"]');
  await cdpClient.clickSelector(`[data-testid="board-topic-item-${boardTop1.id}"]`);
  for (let i = 0; i < 80; i++) {
    const ready = await cdpClient.evalJS(
      `Boolean(document.querySelector('[data-testid="board-mobile-qa-bar"]')) && Boolean(document.querySelector('[data-testid="board-message-row-${qMobile.id}"]'))`
    );
    if (ready) break;
    await sleep(40);
  }
  await assertViewportContainment(cdpClient, "smoke-mobile-390x844-board");
  const mobileBoardQA = await cdpClient.evalJS(`
    (() => {
      const bar = document.querySelector('[data-testid="board-mobile-qa-bar"]');
      const barRect = bar ? bar.getBoundingClientRect() : null;
      const inputEl = document.querySelector('[data-testid="board-mobile-answer-input"]');
      const inputFont = inputEl ? parseFloat(getComputedStyle(inputEl).fontSize) : 0;
      return {
        hasQuestionRow: Boolean(document.querySelector('[data-testid="board-message-row-${qMobile.id}"]')),
        barRect: barRect ? { top: barRect.top, bottom: barRect.bottom, height: barRect.height } : null,
        innerHeight: window.innerHeight,
        inputFont
      };
    })()
  `);
  if (
    !mobileBoardQA.hasQuestionRow ||
    !mobileBoardQA.barRect ||
    mobileBoardQA.barRect.height <= 0 ||
    mobileBoardQA.barRect.top < 0 ||
    mobileBoardQA.barRect.bottom > mobileBoardQA.innerHeight + 1 ||
    !(mobileBoardQA.inputFont >= 16)
  ) {
    throw new Error(`Smoke mobile 390x844 board Q&A check failed: ${JSON.stringify(mobileBoardQA)}`);
  }

  // 5) Zero-token CF Access Cookie Login check (1440x900)
  await cdpClient.setViewport(1440, 900, false);
  await cdpClient.evalJS(`localStorage.removeItem("ahub-token")`);
  await cdpClient.send("Network.enable");
  const accessBoardReqs = [];
  cdpClient.onEvent("Network.requestWillBeSent", (params) => {
    const reqUrl = params?.request?.url ?? "";
    if (reqUrl.startsWith(`${hubUrl}/api/v1/board/`)) {
      accessBoardReqs.push(reqUrl);
    }
  });
  const cookieRes = await cdpClient.send("Network.setCookie", {
    name: "CF_Authorization",
    value: accessMaterial.accessJwt,
    url: hubUrl,
    path: "/",
    httpOnly: true,
    sameSite: "Lax"
  });
  if (!cookieRes?.success) {
    throw new Error(`Smoke failed to set CF_Authorization cookie: ${JSON.stringify(cookieRes)}`);
  }
  await cdpClient.send("Page.navigate", { url: `${hubUrl}/` });
  let cookieState = null;
  for (let i = 0; i < 120; i++) {
    cookieState = await cdpClient.evalJS(`
      (() => {
        const s = window.__AHUB_EVAL__?.getState();
        const storedToken = localStorage.getItem("ahub-token");
        if (!s || s.streamStatus !== "connected" || s.authKind !== "access_jwt") return null;
        return { ...s, storedToken };
      })()
    `);
    if (cookieState) break;
    await sleep(60);
  }
  if (
    !cookieState ||
    cookieState.storedToken !== null ||
    cookieState.nodes.length < 2 ||
    cookieState.workspaceMode !== "runs" ||
    cookieState.pendingDrawerOpen !== false ||
    accessBoardReqs.length !== 0
  ) {
    throw new Error(
      `Smoke zero-token CF Access cookie flow failed: state=${JSON.stringify(cookieState)} accessBoardReqs=${JSON.stringify(accessBoardReqs)}`
    );
  }
}
