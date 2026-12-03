import { assertViewportContainment, ensureWorkspaceMode } from "../client.mjs";
import { apiJson, sleep } from "../helpers.mjs";
import { ensureBaseBoard } from "../seed.mjs";

// Phase 1 (1440x900): On-demand 协同板 (board) switch, hydration, channel tree, timeline, deduplicated handoff snapshot & D1 parity
export async function runBoardPhase(ctx) {
  await ensureBaseBoard(ctx);
  const { cdpClient, hubUrl, adminToken, fixtures } = ctx;
  const { boardTop1, boardHandoff1, boardQ1, boardTop2 } = fixtures;

  await cdpClient.setViewport(1440, 900, false);
  await ensureWorkspaceMode(cdpClient, "board");

  let phase1Check = null;
  for (let i = 0; i < 80; i++) {
    phase1Check = await cdpClient.evalJS(`
      (() => {
        const s = window.__AHUB_EVAL__.getState();
        const badge = document.querySelector('[data-testid="inbox-open-badge"]');
        const badgeStyle = badge ? getComputedStyle(badge) : null;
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
          pendingDrawerOpen: s.pendingDrawerOpen,
          boardTopicsCount: s.boardTopics.length,
          hasBoardTab: Boolean(document.querySelector('[data-testid="workspace-tab-board"]')),
          hasInboxTab: Boolean(document.querySelector('[data-testid="workspace-tab-inbox"]')),
          hasRunsTab: Boolean(document.querySelector('[data-testid="workspace-tab-runs"]')),
          hasBoardWorkspace: Boolean(document.querySelector('[data-testid="board-workspace"]')),
          badgeText: badge?.textContent?.trim() ?? "",
          badgeTabular: Boolean(
            badge &&
            (badge.classList.contains("tabular-nums") || (badgeStyle?.fontVariantNumeric ?? "").includes("tabular-nums"))
          ),
          openBoardQuestionCount: s.openBoardQuestionCount,
          hasProjDemoChannel: Boolean(document.querySelector('[data-testid="board-channel-item-proj/demo"]')),
          hasOpsFleetChannel: Boolean(document.querySelector('[data-testid="board-channel-item-ops/fleet"]'))
        };
      })()
    `);
    if (phase1Check.ok) break;
    await sleep(50);
  }
  if (
    !phase1Check ||
    phase1Check.workspaceMode !== "board" ||
    phase1Check.pendingDrawerOpen !== false ||
    phase1Check.boardTopicsCount < 2 ||
    !phase1Check.hasBoardTab ||
    !phase1Check.hasInboxTab ||
    !phase1Check.hasRunsTab ||
    !phase1Check.hasBoardWorkspace ||
    phase1Check.badgeText !== "1" ||
    !phase1Check.badgeTabular ||
    phase1Check.openBoardQuestionCount !== 1 ||
    !phase1Check.hasProjDemoChannel ||
    !phase1Check.hasOpsFleetChannel
  ) {
    throw new Error(`Phase 1 board hydration/landing check failed: ${JSON.stringify(phase1Check)}`);
  }

  await cdpClient.clickSelector('[data-testid="board-channel-item-proj/demo"]');
  await cdpClient.nextFrame();
  const channelFilterCheck = await cdpClient.evalJS(`({
    hasTop1: Boolean(document.querySelector('[data-testid="board-topic-item-${boardTop1.id}"]')),
    hasTop2: Boolean(document.querySelector('[data-testid="board-topic-item-${boardTop2.id}"]'))
  })`);
  if (!channelFilterCheck.hasTop1 || channelFilterCheck.hasTop2) {
    throw new Error(`Phase 1 channel tree filtering failed: ${JSON.stringify(channelFilterCheck)}`);
  }

  await cdpClient.clickSelector(`[data-testid="board-topic-item-${boardTop1.id}"]`);
  for (let i = 0; i < 75; i++) {
    const tlReady = await cdpClient.evalJS(`
      Boolean(document.querySelector('[data-testid="board-topic-timeline"]')) &&
      Boolean(document.querySelector('[data-testid="board-message-row-${boardHandoff1.id}"]')) &&
      Boolean(document.querySelector('[data-testid="board-open-question-banner-${boardQ1.id}"]'))
    `);
    if (tlReady) break;
    if (i === 74) throw new Error("Phase 1 topic timeline / handoff / pinned question did not render");
    await sleep(50);
  }
  const boardDetailCheck = await cdpClient.evalJS(`
    (() => {
      const tlText = document.querySelector('[data-testid="board-topic-timeline"]')?.textContent ?? "";
      const qBannerText = document.querySelector('[data-testid="board-open-question-banner-${boardQ1.id}"]')?.textContent ?? "";
      const snapText = document.querySelector('[data-testid="board-latest-handoff"]')?.textContent ?? "";
      const inspText = document.querySelector('[data-testid="board-topic-inspector"]')?.textContent ?? "";
      return {
        hasReviewer: tlText.includes("codex-reviewer") && tlText.includes("mbp"),
        hasWorker: tlText.includes("agy-worker") && tlText.includes("macmini"),
        hasHandoffBodyInTimeline: tlText.includes("代码评审完成，请执行跨机验收。"),
        hasDuplicateHandoffMdInInspector: snapText.includes("代码评审完成，请执行跨机验收。"),
        hasQuestionExpiryDate: /截止\\s+\\d{4}-\\d{2}-\\d{2}\\s+\\d{2}:\\d{2}:\\d{2}/.test(qBannerText),
        qBannerText: qBannerText.slice(0, 120),
        hasBranch: snapText.includes("feat/rfc-0001") && snapText.includes("a1b2c3d"),
        hasNextAction: snapText.includes("请在 macmini 执行端到端验证"),
        hasReadCmd: snapText.includes("ahub board read"),
        hasRef: inspText.includes("cnb:org/demo#123")
      };
    })()
  `);
  if (
    !boardDetailCheck.hasReviewer ||
    !boardDetailCheck.hasWorker ||
    !boardDetailCheck.hasHandoffBodyInTimeline ||
    boardDetailCheck.hasDuplicateHandoffMdInInspector ||
    !boardDetailCheck.hasQuestionExpiryDate ||
    !boardDetailCheck.hasBranch ||
    !boardDetailCheck.hasNextAction ||
    !boardDetailCheck.hasReadCmd ||
    !boardDetailCheck.hasRef
  ) {
    throw new Error(`Phase 1 board timeline / handoff snapshot check failed: ${JSON.stringify(boardDetailCheck)}`);
  }

  const state = await cdpClient.evalJS(`window.__AHUB_EVAL__.getState()`);
  const d1BoardChannels = (await apiJson(hubUrl, adminToken, "/api/v1/board/channels")).channels;
  const d1BoardTopics = (await apiJson(hubUrl, adminToken, "/api/v1/board/topics")).topics;
  if (
    state.boardChannels.length !== d1BoardChannels.length ||
    state.boardTopics.length !== d1BoardTopics.length
  ) {
    throw new Error(
      `Phase 1 Board UI!=D1 parity mismatch: channels(${state.boardChannels.length}/${d1BoardChannels.length}) topics(${state.boardTopics.length}/${d1BoardTopics.length})`
    );
  }
  await assertViewportContainment(cdpClient, "desktop-1440x900-board");
}
