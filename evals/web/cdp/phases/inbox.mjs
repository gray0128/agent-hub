import { ensureWorkspaceMode } from "../client.mjs";
import { apiJson, sleep } from "../helpers.mjs";
import { ensureBaseBoard } from "../seed.mjs";

// Phase 2 (1440x900): Unified 待决收件箱 (inbox) cross-3-domain aggregation (3 -> 2 -> 1 -> 0)
export async function runInboxPhase(ctx) {
  await ensureBaseBoard(ctx);
  const { cdpClient, hubUrl, adminToken, macKey, wsAlpha, wsBeta, fixtures } = ctx;
  const { boardTop1, boardQ1 } = fixtures;

  await cdpClient.setViewport(1440, 900, false);
  await cdpClient.evalJS(`window.__AHUB_CLS__ = 0; window.__AHUB_CLS_SOURCES__ = [];`);

  const inboxApprovalRes = await apiJson(hubUrl, adminToken, "/api/v1/runs?wait_ms=0", {
    method: "POST",
    body: JSON.stringify({
      node_id: "macmini",
      workdir: wsBeta,
      agent: "agy",
      title: "收件箱待审批任务",
      prompt: JSON.stringify({
        summary: "等待收件箱审批",
        directives: [
          {
            op: "soft_approval",
            hold_ms: 15000,
            url: "https://claude.ai/code/session_inbox_approval",
            then: "resume"
          }
        ]
      })
    })
  });
  const inboxApprovalRunId = inboxApprovalRes.run.id;
  for (let i = 0; i < 120; i++) {
    const r = await apiJson(hubUrl, adminToken, `/api/v1/runs/${inboxApprovalRunId}`);
    if (r.run.status === "needs_approval") break;
    if (i === 119) throw new Error("inboxApprovalRun did not reach needs_approval in time");
    await sleep(67);
  }

  const inboxNativeRes = await apiJson(hubUrl, macKey.token, "/api/v1/nodes/macmini/native-events", {
    method: "POST",
    body: JSON.stringify({
      event_id: "cdp-inbox-native-evt-1",
      agent: "claude",
      event_kind: "interaction_needed",
      native_session_id: "sess_inbox_1",
      workdir: wsAlpha,
      title: "收件箱原生确认",
      summary: "请确认是否继续本地原生操作。",
      source: "hook:Notification"
    })
  });
  const inboxNativeEvtId = inboxNativeRes.event.id;

  let badge3Ready = false;
  for (let i = 0; i < 105; i++) {
    const badgeVal = await cdpClient.evalJS(
      `document.querySelector('[data-testid="inbox-open-badge"]')?.textContent?.trim() ?? ""`
    );
    if (badgeVal === "3") {
      badge3Ready = true;
      break;
    }
    await sleep(50);
  }
  if (!badge3Ready) {
    throw new Error("Expected [data-testid='inbox-open-badge'] to reach 3 across board+run+native");
  }
  const inboxBadgeCls = await cdpClient.evalJS(`window.__AHUB_CLS__ ?? 0`);
  if (inboxBadgeCls > 0.001) {
    throw new Error(`Expected CLS <= 0.001 during inbox badge live updates, got ${inboxBadgeCls}`);
  }

  await ensureWorkspaceMode(cdpClient, "inbox");
  let inboxPresence = null;
  for (let i = 0; i < 80; i++) {
    inboxPresence = await cdpClient.evalJS(`({
      pendingDrawerOpen: Boolean(window.__AHUB_EVAL__.getState().pendingDrawerOpen),
      workspaceMode: window.__AHUB_EVAL__.getState().workspaceMode,
      hasPane: Boolean(document.querySelector('[data-testid="pending-inbox"]')),
      hasBoardItem: Boolean(document.querySelector('[data-testid="inbox-item-board:${boardQ1.id}"]')),
      hasRunItem: Boolean(document.querySelector('[data-testid="inbox-item-run:${inboxApprovalRunId}"]')),
      hasNativeItem: Boolean(document.querySelector('[data-testid="inbox-item-native:${inboxNativeEvtId}"]'))
    })`);
    if (
      inboxPresence.pendingDrawerOpen &&
      inboxPresence.hasPane &&
      inboxPresence.hasBoardItem &&
      inboxPresence.hasRunItem &&
      inboxPresence.hasNativeItem
    ) {
      break;
    }
    await sleep(40);
  }
  if (
    !inboxPresence ||
    !inboxPresence.pendingDrawerOpen ||
    !inboxPresence.hasPane ||
    !inboxPresence.hasBoardItem ||
    !inboxPresence.hasRunItem ||
    !inboxPresence.hasNativeItem
  ) {
    throw new Error(`Phase 2 unified inbox failed to aggregate all 3 domains: ${JSON.stringify(inboxPresence)}`);
  }

  // 0) T6f regression: switching inbox-filter-* on desktop updates both list & inbox-detail-pane cleanly
  await cdpClient.clickSelector(`[data-testid="inbox-item-board:${boardQ1.id}"]`);
  await cdpClient.nextFrame();
  const beforeFilterCheck = await cdpClient.evalJS(`({
    hasOptionBtn: Boolean(document.querySelector('[data-testid="inbox-question-option-0"]')),
    detailText: document.querySelector('[data-testid="inbox-detail-pane"]')?.textContent ?? "",
    hasExpiryDate: /截止\\s+\\d{4}-\\d{2}-\\d{2}\\s+\\d{2}:\\d{2}:\\d{2}/.test(
      document.querySelector('[data-testid="inbox-detail-pane"]')?.textContent ?? ""
    )
  })`);
  if (
    !beforeFilterCheck.hasOptionBtn ||
    !beforeFilterCheck.hasExpiryDate ||
    !beforeFilterCheck.detailText.includes("检测到下游字段差异，是否按方案 A 合入？")
  ) {
    throw new Error(`Phase 2 inbox board selection failed before filter check: ${JSON.stringify(beforeFilterCheck)}`);
  }

  await cdpClient.clickSelector('[data-testid="inbox-filter-runs"]');
  await cdpClient.nextFrame();
  const runsFilterCheck = await cdpClient.evalJS(`({
    listItems: Array.from(document.querySelectorAll('[data-testid^="inbox-item-"]')).map((el) => el.getAttribute('data-testid')),
    hasResolveBtn: Boolean(document.querySelector('[data-testid="inbox-resolve-run-btn"]')),
    hasOptionBtn: Boolean(document.querySelector('[data-testid="inbox-question-option-0"]')),
    detailText: document.querySelector('[data-testid="inbox-detail-pane"]')?.textContent ?? ""
  })`);
  if (
    runsFilterCheck.listItems.length !== 1 ||
    runsFilterCheck.listItems[0] !== `inbox-item-run:${inboxApprovalRunId}` ||
    !runsFilterCheck.hasResolveBtn ||
    runsFilterCheck.hasOptionBtn ||
    runsFilterCheck.detailText.includes("检测到下游字段差异，是否按方案 A 合入？") ||
    !runsFilterCheck.detailText.includes(inboxApprovalRunId)
  ) {
    throw new Error(`Phase 2 inbox-filter-runs leaked excluded board item or failed detail sync: ${JSON.stringify(runsFilterCheck)}`);
  }

  await cdpClient.clickSelector('[data-testid="inbox-filter-native"]');
  await cdpClient.nextFrame();
  const nativeFilterCheck = await cdpClient.evalJS(`({
    listItems: Array.from(document.querySelectorAll('[data-testid^="inbox-item-"]')).map((el) => el.getAttribute('data-testid')),
    hasAckBtn: Boolean(document.querySelector('[data-testid="inbox-ack-native-btn"]')),
    hasResolveBtn: Boolean(document.querySelector('[data-testid="inbox-resolve-run-btn"]')),
    hasOptionBtn: Boolean(document.querySelector('[data-testid="inbox-question-option-0"]')),
    detailText: document.querySelector('[data-testid="inbox-detail-pane"]')?.textContent ?? ""
  })`);
  if (
    nativeFilterCheck.listItems.length !== 1 ||
    nativeFilterCheck.listItems[0] !== `inbox-item-native:${inboxNativeEvtId}` ||
    !nativeFilterCheck.hasAckBtn ||
    nativeFilterCheck.hasResolveBtn ||
    nativeFilterCheck.hasOptionBtn ||
    nativeFilterCheck.detailText.includes(inboxApprovalRunId) ||
    !nativeFilterCheck.detailText.includes("收件箱原生确认")
  ) {
    throw new Error(`Phase 2 inbox-filter-native failed detail sync: ${JSON.stringify(nativeFilterCheck)}`);
  }

  await cdpClient.clickSelector('[data-testid="inbox-filter-board"]');
  await cdpClient.nextFrame();
  const boardFilterCheck = await cdpClient.evalJS(`({
    listItems: Array.from(document.querySelectorAll('[data-testid^="inbox-item-"]')).map((el) => el.getAttribute('data-testid')),
    hasOptionBtn: Boolean(document.querySelector('[data-testid="inbox-question-option-0"]')),
    hasAckBtn: Boolean(document.querySelector('[data-testid="inbox-ack-native-btn"]')),
    detailText: document.querySelector('[data-testid="inbox-detail-pane"]')?.textContent ?? ""
  })`);
  if (
    boardFilterCheck.listItems.length !== 1 ||
    boardFilterCheck.listItems[0] !== `inbox-item-board:${boardQ1.id}` ||
    !boardFilterCheck.hasOptionBtn ||
    boardFilterCheck.hasAckBtn ||
    !boardFilterCheck.detailText.includes("检测到下游字段差异，是否按方案 A 合入？")
  ) {
    throw new Error(`Phase 2 inbox-filter-board failed detail sync: ${JSON.stringify(boardFilterCheck)}`);
  }

  await cdpClient.clickSelector('[data-testid="inbox-filter-all"]');
  await cdpClient.nextFrame();

  // 1) Answer Board question via instant-submit option button inside Inbox -> badge 3 -> 2, Topic 1 restored to todo
  await cdpClient.clickSelector(`[data-testid="inbox-item-board:${boardQ1.id}"]`);
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="inbox-question-option-0"]');
  for (let i = 0; i < 90; i++) {
    const b = await cdpClient.evalJS(`document.querySelector('[data-testid="inbox-open-badge"]')?.textContent?.trim() ?? ""`);
    if (b === "2") break;
    if (i === 89) throw new Error(`Expected inbox badge 3->2 after answering board question, got ${JSON.stringify(b)}`);
    await sleep(50);
  }
  const top1AfterAnswer = (await apiJson(hubUrl, adminToken, `/api/v1/board/topics/${boardTop1.id}/messages`)).topic;
  if (top1AfterAnswer.status !== "todo" || top1AfterAnswer.open_question_count !== 0) {
    throw new Error(`Expected boardTop1 restored to todo after Inbox answer, got ${JSON.stringify(top1AfterAnswer)}`);
  }
  fixtures.boardQ1Answered = true;

  // Empty-filter check: select run item, switch to inbox-filter-board (now 0 items), verify stale detail is hidden, then restore inbox-filter-all
  await cdpClient.clickSelector(`[data-testid="inbox-item-run:${inboxApprovalRunId}"]`);
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="inbox-filter-board"]');
  await cdpClient.nextFrame();
  const emptyBoardFilterCheck = await cdpClient.evalJS(`({
    hasEmptyList: Boolean(document.querySelector('[data-testid="inbox-empty-state"]')),
    hasResolveBtn: Boolean(document.querySelector('[data-testid="inbox-resolve-run-btn"]')),
    detailText: document.querySelector('[data-testid="inbox-detail-pane"]')?.textContent ?? ""
  })`);
  if (
    !emptyBoardFilterCheck.hasEmptyList ||
    emptyBoardFilterCheck.hasResolveBtn ||
    emptyBoardFilterCheck.detailText.includes(inboxApprovalRunId) ||
    !emptyBoardFilterCheck.detailText.includes("当前没有待确认或待审批的阻塞事项。")
  ) {
    throw new Error(`Phase 2 empty inbox-filter-board leaked stale run detail: ${JSON.stringify(emptyBoardFilterCheck)}`);
  }
  await cdpClient.clickSelector('[data-testid="inbox-filter-all"]');
  await cdpClient.nextFrame();

  // 2) Resolve needs_approval Run inside Inbox -> badge 2 -> 1, Run -> done
  await cdpClient.clickSelector(`[data-testid="inbox-item-run:${inboxApprovalRunId}"]`);
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="inbox-resolve-run-btn"]');
  for (let i = 0; i < 90; i++) {
    const b = await cdpClient.evalJS(`document.querySelector('[data-testid="inbox-open-badge"]')?.textContent?.trim() ?? ""`);
    if (b === "1") break;
    if (i === 89) throw new Error(`Expected inbox badge 2->1 after resolving run, got ${JSON.stringify(b)}`);
    await sleep(50);
  }
  const resolvedRunD1 = (await apiJson(hubUrl, adminToken, `/api/v1/runs/${inboxApprovalRunId}`)).run;
  if (resolvedRunD1.status !== "done") {
    throw new Error(`Expected inboxApprovalRun D1 status=done after resolve, got ${resolvedRunD1.status}`);
  }

  // 3) Ack native interaction inside Inbox -> badge 1 -> 0, empty state
  await cdpClient.clickSelector(`[data-testid="inbox-item-native:${inboxNativeEvtId}"]`);
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="inbox-ack-native-btn"]');
  for (let i = 0; i < 90; i++) {
    const emptyCheck = await cdpClient.evalJS(`({
      badge: document.querySelector('[data-testid="inbox-open-badge"]')?.textContent?.trim() ?? "",
      text: document.querySelector('[data-testid="pending-inbox"]')?.textContent ?? ""
    })`);
    if ((emptyCheck.badge === "" || emptyCheck.badge === "0") && emptyCheck.text.includes("当前没有待确认或待审批的阻塞事项。")) {
      break;
    }
    if (i === 89) throw new Error(`Expected inbox badge 1->0 & empty state after ack, got ${JSON.stringify(emptyCheck)}`);
    await sleep(50);
  }
  const ackedNativeD1 = (await apiJson(hubUrl, adminToken, `/api/v1/native-events/${inboxNativeEvtId}`)).event;
  if (!ackedNativeD1.ack_at) {
    throw new Error(`Expected inboxNativeEvt ack_at set in D1, got ${JSON.stringify(ackedNativeD1)}`);
  }

  // Verify answer + restored todo status in Board timeline (also closes inbox drawer)
  await ensureWorkspaceMode(cdpClient, "board");
  const afterBoardSwitch = await cdpClient.evalJS(`({
    workspaceMode: window.__AHUB_EVAL__.getState().workspaceMode,
    pendingDrawerOpen: Boolean(window.__AHUB_EVAL__.getState().pendingDrawerOpen),
    hasInboxPane: Boolean(document.querySelector('[data-testid="pending-inbox"]'))
  })`);
  if (
    afterBoardSwitch.workspaceMode !== "board" ||
    afterBoardSwitch.pendingDrawerOpen ||
    afterBoardSwitch.hasInboxPane
  ) {
    throw new Error(`Clicking workspace-tab-board while inbox drawer open did not close drawer & enter board: ${JSON.stringify(afterBoardSwitch)}`);
  }
  await cdpClient.clickSelector(`[data-testid="board-topic-item-${boardTop1.id}"]`);
  await cdpClient.nextFrame();
  const boardAfterAnswerCheck = await cdpClient.evalJS(`({
    tlText: document.querySelector('[data-testid="board-topic-timeline"]')?.textContent ?? "",
    topicStatus: window.__AHUB_EVAL__.getState().boardTopics.find(t => t.id === ${JSON.stringify(boardTop1.id)})?.status
  })`);
  if (!boardAfterAnswerCheck.tlText.includes("按方案 A 推进") || boardAfterAnswerCheck.topicStatus !== "todo") {
    throw new Error(`Board timeline did not reflect answer / restored todo status: ${JSON.stringify(boardAfterAnswerCheck)}`);
  }
}
