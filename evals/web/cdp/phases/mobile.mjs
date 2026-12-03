import { assertViewportContainment, ensureWorkspaceMode } from "../client.mjs";
import { apiJson, sleep } from "../helpers.mjs";
import { ensureBaseBoard, ensureBoardQ1Answered, ensureMobileQuestion } from "../seed.mjs";

// Phase 4: Mobile (360x780 & 390x844) Board & Inbox sticky --safe-bottom Q&A containment + deep link
export async function runMobilePhase(ctx) {
  await ensureBaseBoard(ctx);
  await ensureBoardQ1Answered(ctx);

  const { cdpClient, hubUrl, adminToken, fixtures } = ctx;
  const { boardTop1 } = fixtures;

  // Wait for inbox badge to reflect 0 before creating qMobile if boardQ1 was just answered standalone
  for (let i = 0; i < 60; i++) {
    const b = await cdpClient.evalJS(
      `document.querySelector('[data-testid="inbox-open-badge"]')?.textContent?.trim() ?? ""`
    );
    if (b === "" || b === "0") break;
    await sleep(40);
  }

  const qMobile = await ensureMobileQuestion(ctx);

  for (const [vw, vh] of [[360, 780], [390, 844]]) {
    await cdpClient.setViewport(vw, vh, true);
    await cdpClient.nextFrame();
    await ensureWorkspaceMode(cdpClient, "board");

    const mobileHeaderTabs = await cdpClient.evalJS(`
      (() => {
        const els = Array.from(document.querySelectorAll('[data-testid="workspace-tab-board"], [data-testid="workspace-tab-inbox"], [data-testid="workspace-tab-runs"]'));
        return els.map((el) => {
          const r = el.getBoundingClientRect();
          return { testid: el.getAttribute("data-testid"), w: r.width, h: r.height };
        });
      })()
    `);
    if (mobileHeaderTabs.length !== 3 || mobileHeaderTabs.some((t) => t.w < 43.5 || t.h < 43.5)) {
      throw new Error(`Mobile ${vw}x${vh} topbar workspace switcher < 44px: ${JSON.stringify(mobileHeaderTabs)}`);
    }

    const hasBoardChannelTrigger = await cdpClient.evalJS(
      `Boolean(document.querySelector('[data-testid="board-mobile-channels-trigger"]'))`
    );
    await cdpClient.clickSelector(
      hasBoardChannelTrigger ? '[data-testid="board-mobile-channels-trigger"]' : '[data-testid="mobile-left-trigger"]'
    );
    await cdpClient.nextFrame();
    await cdpClient.clickSelector('[data-testid="board-channel-item-proj/demo"]');
    await cdpClient.nextFrame();
    await cdpClient.clickSelector(`[data-testid="board-topic-item-${boardTop1.id}"]`);
    await cdpClient.nextFrame();

    await assertViewportContainment(cdpClient, `mobile-${vw}x${vh}-board-qa`);
    const mobileBoardQA = await cdpClient.evalJS(`
      (() => {
        const bar = document.querySelector('[data-testid="board-mobile-qa-bar"]');
        const scroller = document.querySelector('[data-testid="board-messages-list"]');
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
        const barRect = bar ? bar.getBoundingClientRect() : null;
        const backBtn = document.querySelector('[data-testid="board-mobile-back-btn"]');
        const backRect = backBtn ? backBtn.getBoundingClientRect() : null;
        const inputEl = document.querySelector('[data-testid="board-mobile-answer-input"]');
        const inputFont = inputEl ? parseFloat(getComputedStyle(inputEl).fontSize) : 0;
        const btns = bar ? Array.from(bar.querySelectorAll("button")) : [];
        const undersized = btns
          .map((b) => {
            const r = b.getBoundingClientRect();
            return { text: b.textContent?.trim(), w: r.width, h: r.height };
          })
          .filter((b) => b.w > 0 && b.h > 0 && (b.w < 43.5 || b.h < 43.5));
        return {
          hasQuestionRow: Boolean(document.querySelector('[data-testid="board-message-row-${qMobile.id}"]')),
          barRect: barRect ? { top: barRect.top, bottom: barRect.bottom, width: barRect.width, height: barRect.height } : null,
          backRect: backRect ? { w: backRect.width, h: backRect.height } : null,
          innerHeight: window.innerHeight,
          inputFont,
          undersized
        };
      })()
    `);
    if (
      !mobileBoardQA.hasQuestionRow ||
      !mobileBoardQA.barRect ||
      mobileBoardQA.barRect.height <= 0 ||
      mobileBoardQA.barRect.top < 0 ||
      mobileBoardQA.barRect.bottom > mobileBoardQA.innerHeight + 1 ||
      mobileBoardQA.barRect.bottom < mobileBoardQA.innerHeight - 24 ||
      !mobileBoardQA.backRect ||
      mobileBoardQA.backRect.w < 43.5 ||
      mobileBoardQA.backRect.h < 43.5 ||
      !(mobileBoardQA.inputFont >= 16) ||
      mobileBoardQA.undersized.length > 0
    ) {
      throw new Error(`Mobile ${vw}x${vh} Board sticky Q&A check failed: ${JSON.stringify(mobileBoardQA)}`);
    }

    await cdpClient.clickSelector('[data-testid="board-mobile-back-btn"]');
    await cdpClient.nextFrame();

    await ensureWorkspaceMode(cdpClient, "inbox");
    for (let i = 0; i < 80; i++) {
      if (await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="inbox-item-board:${qMobile.id}"]'))`)) {
        break;
      }
      if (i === 79) throw new Error(`Mobile ${vw}x${vh} inbox item ${qMobile.id} did not hydrate in drawer`);
      await sleep(40);
    }
    await cdpClient.clickSelector(`[data-testid="inbox-item-board:${qMobile.id}"]`);
    await cdpClient.nextFrame();
    await assertViewportContainment(cdpClient, `mobile-${vw}x${vh}-inbox-qa`);
    const mobileInboxQA = await cdpClient.evalJS(`
      (() => {
        const detail = document.querySelector('[data-testid="inbox-detail-pane"]');
        const scroller = detail ? detail.querySelector('.overflow-y-auto') : null;
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
        const bar = document.querySelector('[data-testid="inbox-action-bar"]');
        const barRect = bar ? bar.getBoundingClientRect() : null;
        const backBtn = document.querySelector('[data-testid="inbox-mobile-back-btn"]');
        const backRect = backBtn ? backBtn.getBoundingClientRect() : null;
        const inputEl = document.querySelector('[data-testid="inbox-answer-input"]');
        const inputFont = inputEl ? parseFloat(getComputedStyle(inputEl).fontSize) : 0;
        const btns = bar ? Array.from(bar.querySelectorAll("button")) : [];
        const undersized = btns
          .map((b) => {
            const r = b.getBoundingClientRect();
            return { text: b.textContent?.trim(), w: r.width, h: r.height };
          })
          .filter((b) => b.w > 0 && b.h > 0 && (b.w < 43.5 || b.h < 43.5));
        return {
          hasDetail: Boolean(detail),
          barRect: barRect ? { top: barRect.top, bottom: barRect.bottom, width: barRect.width, height: barRect.height } : null,
          backRect: backRect ? { w: backRect.width, h: backRect.height } : null,
          innerHeight: window.innerHeight,
          inputFont,
          undersized
        };
      })()
    `);
    if (
      !mobileInboxQA.hasDetail ||
      !mobileInboxQA.barRect ||
      mobileInboxQA.barRect.height <= 0 ||
      mobileInboxQA.barRect.top < 0 ||
      mobileInboxQA.barRect.bottom > mobileInboxQA.innerHeight + 1 ||
      mobileInboxQA.barRect.bottom < mobileInboxQA.innerHeight - 24 ||
      !mobileInboxQA.backRect ||
      mobileInboxQA.backRect.w < 43.5 ||
      mobileInboxQA.backRect.h < 43.5 ||
      !(mobileInboxQA.inputFont >= 16) ||
      mobileInboxQA.undersized.length > 0
    ) {
      throw new Error(`Mobile ${vw}x${vh} Inbox sticky Q&A check failed: ${JSON.stringify(mobileInboxQA)}`);
    }
    await cdpClient.clickSelector('[data-testid="inbox-mobile-back-btn"]');
    await cdpClient.nextFrame();
    const drawerCloseSel = await cdpClient.evalJS(`
      document.querySelector('[data-inbox-drawer="true"] button[aria-label="关闭抽屉"]')
        ? '[data-inbox-drawer="true"] button[aria-label="关闭抽屉"]'
        : null
    `);
    if (drawerCloseSel) {
      await cdpClient.clickSelector(drawerCloseSel);
    } else {
      await cdpClient.pressKey("Escape");
    }
    for (let i = 0; i < 40; i++) {
      if (await cdpClient.evalJS(`!window.__AHUB_EVAL__?.getState()?.pendingDrawerOpen`)) break;
      await sleep(30);
    }
  }

  // Deep link routing check: /?workspace=inbox&source=board&id=<msgId>
  await cdpClient.setViewport(1440, 900, false);
  await cdpClient.send("Page.navigate", { url: `${hubUrl}/?workspace=inbox&source=board&id=${qMobile.id}` });
  let deepLinkOK = false;
  for (let i = 0; i < 120; i++) {
    const dl = await cdpClient.evalJS(`({
      mode: window.__AHUB_EVAL__?.getState()?.workspaceMode,
      pendingDrawerOpen: Boolean(window.__AHUB_EVAL__?.getState()?.pendingDrawerOpen),
      detailText: document.querySelector('[data-testid="inbox-detail-pane"]')?.textContent ?? ""
    })`);
    if (dl.pendingDrawerOpen === true && dl.mode === "runs" && dl.detailText.includes("移动端吸底问答检查")) {
      deepLinkOK = true;
      break;
    }
    await sleep(67);
  }
  if (!deepLinkOK) {
    throw new Error(`Deep link /?workspace=inbox&source=board&id=${qMobile.id} did not route to inbox detail`);
  }

  // Text draft + explicit submit button check (on a separate question, preserving qMobile open for Phase 5)
  const qTextDraftRes = await apiJson(hubUrl, adminToken, `/api/v1/board/topics/${boardTop1.id}/messages`, {
    method: "POST",
    body: JSON.stringify({
      kind: "question",
      actor_profile: "agy-worker",
      source_node: "macmini",
      text_md: "自由文本答复输入框测试问题",
      question_options: []
    })
  });
  const qTextDraft = qTextDraftRes.message;
  for (let i = 0; i < 90; i++) {
    const hasDraftItem = await cdpClient.evalJS(
      `Boolean(document.querySelector('[data-testid="inbox-item-board:${qTextDraft.id}"]'))`
    );
    if (hasDraftItem) break;
    if (i === 89) throw new Error("qTextDraft did not appear in Inbox in time");
    await sleep(50);
  }
  await cdpClient.clickSelector(`[data-testid="inbox-item-board:${qTextDraft.id}"]`);
  await cdpClient.nextFrame();
  const submitDisabledInitially = await cdpClient.evalJS(
    `Boolean(document.querySelector('[data-testid="inbox-answer-submit-btn"]')?.disabled)`
  );
  if (!submitDisabledInitially) {
    throw new Error("Expected inbox-answer-submit-btn to be disabled when draft is empty");
  }
  await cdpClient.fillInput('[data-testid="inbox-answer-input"]', "通过文本输入框提交的答复");
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="inbox-answer-submit-btn"]');
  for (let i = 0; i < 90; i++) {
    const badgeVal = await cdpClient.evalJS(
      `document.querySelector('[data-testid="inbox-open-badge"]')?.textContent?.trim() ?? ""`
    );
    const stillInInbox = await cdpClient.evalJS(
      `Boolean(document.querySelector('[data-testid="inbox-item-board:${qTextDraft.id}"]'))`
    );
    if (badgeVal === "1" && !stillInInbox) break;
    if (i === 89) throw new Error(`Text draft submit did not resolve qTextDraft (badge=${badgeVal}, stillInInbox=${stillInInbox})`);
    await sleep(50);
  }
}
