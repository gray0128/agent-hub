import { assertViewportContainment, clickDomMatch } from "../client.mjs";
import {
  S3_RESULT_SCHEMA,
  apiJson,
  applySlice3LabelFilter,
  clearSlice3LabelFilter,
  inspectSlice3RunRow,
  sleep
} from "../helpers.mjs";

// Phase 4d: RFC-0001 Slice 3 — Run labels chips, ?label=k=v filter parity with D1,
// structured result JSON viewer + redaction, RESULT_SCHEMA_MISMATCH preserving output_md
export async function runSlice3Phase(ctx) {
  const { cdpClient, hubUrl, adminToken, wsAlpha, wsMbp, fixtures } = ctx;
  const s3OkSecret = "sk-proj-CdpResultSecret1234567890abcdef";
  const s3OkLabels = { env: "eval", suite: "slice3-ok", "team/area": "web" };
  const s3MismatchLabels = { env: "eval", suite: "slice3-mismatch" };

  const s3OkSeedRes = await apiJson(hubUrl, adminToken, "/api/v1/runs?wait_ms=0", {
    method: "POST",
    body: JSON.stringify({
      node_id: "macmini",
      workdir: wsAlpha,
      agent: "agy",
      title: "Slice 3 结构化产物通过验收",
      labels: s3OkLabels,
      result_schema: S3_RESULT_SCHEMA,
      prompt: JSON.stringify({
        summary: "Slice 3 结构化产物校验通过",
        response: "SLICE3_OK_OUTPUT_MD",
        directives: [
          {
            op: "write_result_file",
            result: { ok: true, count: 7, note: s3OkSecret }
          }
        ]
      })
    })
  });
  const s3OkRun = await ctx.waitForRunDone(s3OkSeedRes.run.id, "Slice 3 s3OkRun");
  fixtures.s3OkRun = s3OkRun;
  fixtures.s3OkSecret = s3OkSecret;
  fixtures.s3OkLabels = s3OkLabels;

  if (
    !s3OkRun.result ||
    s3OkRun.result.ok !== true ||
    s3OkRun.result.count !== 7 ||
    !String(s3OkRun.result.note ?? "").includes("[REDACTED]") ||
    JSON.stringify(s3OkRun.result).includes(s3OkSecret)
  ) {
    throw new Error(`Expected s3OkRun redacted result in D1, got ${JSON.stringify(s3OkRun)}`);
  }

  const s3MismatchSeedRes = await apiJson(hubUrl, adminToken, "/api/v1/runs?wait_ms=0", {
    method: "POST",
    body: JSON.stringify({
      node_id: "mbp",
      workdir: wsMbp,
      agent: "pi",
      title: "Slice 3 结构化产物校验失败保留输出",
      labels: s3MismatchLabels,
      result_schema: S3_RESULT_SCHEMA,
      prompt: JSON.stringify({
        summary: "Slice 3 产物不匹配但保留输出",
        response: "MISMATCH_OUTPUT_KEPT_E2E",
        directives: [
          {
            op: "write_result_file",
            result: { ok: "wrong" }
          }
        ]
      })
    })
  });
  let s3MismatchRun = null;
  for (let i = 0; i < 120; i++) {
    const r = await apiJson(hubUrl, adminToken, `/api/v1/runs/${s3MismatchSeedRes.run.id}`);
    if (r.run.status === "failed") {
      s3MismatchRun = r.run;
      break;
    }
    if (r.run.status === "done" || r.run.status === "cancelled") {
      throw new Error(`Expected s3MismatchRun to fail with RESULT_SCHEMA_MISMATCH, got ${JSON.stringify(r.run)}`);
    }
    await sleep(67);
  }
  if (!s3MismatchRun || s3MismatchRun.error_code !== "RESULT_SCHEMA_MISMATCH") {
    throw new Error(`Expected s3MismatchRun failed with RESULT_SCHEMA_MISMATCH in D1, got ${JSON.stringify(s3MismatchRun)}`);
  }
  if (
    !(s3MismatchRun.output_md ?? s3MismatchRun.output_preview ?? "").includes("MISMATCH_OUTPUT_KEPT_E2E") ||
    s3MismatchRun.result != null
  ) {
    throw new Error(`Expected s3MismatchRun to preserve MISMATCH_OUTPUT_KEPT_E2E and keep result=null in D1, got ${JSON.stringify(s3MismatchRun)}`);
  }

  // Ensure runs workspace & threads tab at 1440x900
  await cdpClient.setViewport(1440, 900, false);
  if ((await cdpClient.evalJS(`window.__AHUB_EVAL__?.getState()?.workspaceMode`)) !== "runs") {
    await cdpClient.clickSelector('[data-testid="workspace-tab-runs"]');
    await cdpClient.nextFrame();
  }
  await cdpClient.clickSelector('[data-testid="fleet-tab-threads"]');
  await cdpClient.nextFrame();

  for (let i = 0; i < 120; i++) {
    const bothThreadsReady = await cdpClient.evalJS(`
      Boolean(document.querySelector('[data-testid="thread-item-${s3OkRun.thread_id}"] button:nth-of-type(2)')) &&
      Boolean(document.querySelector('[data-testid="thread-item-${s3MismatchRun.thread_id}"] button:nth-of-type(2)'))
    `);
    if (bothThreadsReady) break;
    if (i === 119) {
      throw new Error(`Slice 3 threads did not hydrate in UI (${s3OkRun.thread_id}, ${s3MismatchRun.thread_id})`);
    }
    await sleep(50);
  }

  // Reset CLS at start of Phase 4d steady checks
  await cdpClient.evalJS(`window.__AHUB_CLS__ = 0; window.__AHUB_CLS_SOURCES__ = [];`);

  // Select s3OkRun thread & run -> verify label chips + structured result viewer + secret redaction + tabular-nums + zero transition-all/emoji
  await cdpClient.clickSelector(`[data-testid="thread-item-${s3OkRun.thread_id}"] button:nth-of-type(2)`);
  for (let i = 0; i < 90; i++) {
    if (await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="run-row-${s3OkRun.id}"]'))`)) break;
    if (i === 89) throw new Error(`s3OkRun row ${s3OkRun.id} did not render in ConversationPane`);
    await sleep(50);
  }
  await cdpClient.clickSelector(`[data-testid="run-row-${s3OkRun.id}"]`);

  let s3OkUi = null;
  for (let i = 0; i < 90; i++) {
    s3OkUi = await inspectSlice3RunRow(cdpClient, s3OkRun.id, s3OkLabels, {
      preSnippet: '"count"',
      ok: true,
      count: 7
    });
    const chipsOk = Object.keys(s3OkLabels).every((k) => s3OkUi?.chipResults?.[k]?.found);
    if (s3OkUi?.foundRow && chipsOk && s3OkUi?.resultInfo?.found) break;
    await sleep(50);
  }
  for (const [k, v] of Object.entries(s3OkLabels)) {
    const chip = s3OkUi?.chipResults?.[k];
    if (!chip?.found || !chip.isMono || chip.hasTransitionAll) {
      throw new Error(`Slice 3 label chip check failed for ${k}=${v} on ${s3OkRun.id}: ${JSON.stringify(s3OkUi)}`);
    }
  }
  if ((s3OkUi?.decorativeEmojis?.length ?? 0) > 0) {
    throw new Error(`Slice 3 run row ${s3OkRun.id} contains prohibited decorative emoji: ${JSON.stringify(s3OkUi.decorativeEmojis)}`);
  }
  if (
    !s3OkUi?.resultInfo?.found ||
    (!s3OkUi.resultInfo.parsedOk && !s3OkUi.resultInfo.hasCountSnippet) ||
    !s3OkUi.resultInfo.viewerText.includes("[REDACTED]") ||
    s3OkUi.resultInfo.viewerText.includes(s3OkSecret) ||
    !s3OkUi.resultInfo.hasTabular ||
    s3OkUi.resultInfo.hasTransitionAll
  ) {
    throw new Error(`Slice 3 structured result viewer check failed on ${s3OkRun.id}: ${JSON.stringify(s3OkUi)}`);
  }

  // Trigger ?label=suite=slice3-ok filter -> verify UI matches GET /api/v1/runs?label=suite=slice3-ok -> clear filter
  const d1Slice3Filtered = (
    await apiJson(hubUrl, adminToken, `/api/v1/runs?label=${encodeURIComponent("suite=slice3-ok")}`)
  ).runs;
  if (
    !d1Slice3Filtered.some((r) => r.id === s3OkRun.id) ||
    d1Slice3Filtered.some((r) => r.id === s3MismatchRun.id)
  ) {
    throw new Error(`D1 ?label=suite=slice3-ok parity check invalid: ${JSON.stringify(d1Slice3Filtered.map((r) => r.id))}`);
  }
  const expectedFilteredThreadIds = [...new Set(d1Slice3Filtered.map((r) => r.thread_id))];

  await applySlice3LabelFilter(cdpClient, clickDomMatch, s3OkRun.id, "suite", "slice3-ok");
  let filterParityOk = false;
  let lastFilterDbg = null;
  for (let i = 0; i < 90; i++) {
    const visibleThreadIds = await cdpClient.evalJS(`
      Array.from(document.querySelectorAll('[data-testid="fleet-threads-pane"] [data-testid^="thread-item-"]'))
        .map((el) => (el.getAttribute("data-testid") || "").replace(/^thread-item-/, ""))
        .filter(Boolean)
    `);
    const hasOk = visibleThreadIds.includes(s3OkRun.thread_id);
    const hasMismatch = visibleThreadIds.includes(s3MismatchRun.thread_id);
    const matchesD1 =
      expectedFilteredThreadIds.every((tid) => visibleThreadIds.includes(tid)) &&
      visibleThreadIds.every((tid) => expectedFilteredThreadIds.includes(tid));
    lastFilterDbg = { visibleThreadIds, expectedFilteredThreadIds };
    if (hasOk && !hasMismatch && matchesD1) {
      filterParityOk = true;
      break;
    }
    await sleep(50);
  }
  if (!filterParityOk) {
    throw new Error(`Slice 3 ?label=suite=slice3-ok UI!=D1 filter parity failed: ${JSON.stringify(lastFilterDbg)}`);
  }

  await clearSlice3LabelFilter(cdpClient, clickDomMatch, s3OkRun.id, "suite", "slice3-ok");
  for (let i = 0; i < 90; i++) {
    const mismatchReappeared = await cdpClient.evalJS(
      `Boolean(document.querySelector('[data-testid="fleet-threads-pane"] [data-testid="thread-item-${s3MismatchRun.thread_id}"]'))`
    );
    if (mismatchReappeared) break;
    if (i === 89) {
      throw new Error(`s3MismatchRun thread ${s3MismatchRun.thread_id} did not reappear after clearing label filter`);
    }
    await sleep(50);
  }

  // Select s3MismatchRun -> verify RESULT_SCHEMA_MISMATCH banner AND MISMATCH_OUTPUT_KEPT_E2E output_md visibly rendered below
  await cdpClient.clickSelector(`[data-testid="thread-item-${s3MismatchRun.thread_id}"] button:nth-of-type(2)`);
  for (let i = 0; i < 90; i++) {
    if (await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="run-row-${s3MismatchRun.id}"]'))`)) break;
    if (i === 89) throw new Error(`s3MismatchRun row ${s3MismatchRun.id} did not render`);
    await sleep(50);
  }
  await cdpClient.clickSelector(`[data-testid="run-row-${s3MismatchRun.id}"]`);

  let s3MismatchUi = null;
  for (let i = 0; i < 90; i++) {
    s3MismatchUi = await cdpClient.evalJS(`
      (() => {
        const row = document.querySelector('[data-testid="run-row-${s3MismatchRun.id}"]');
        if (!row) return { foundRow: false };
        const failedBadge = Boolean(row.querySelector('[data-run-status="failed"]'));
        const metaPanel = row.querySelector('[data-testid="run-meta-panel-${s3MismatchRun.id}"]');
        const isOutsidePromptAndCmd = (el) => {
          if (metaPanel && metaPanel.contains(el)) return false;
          const promptBox = el.closest(".bg-muted\\\\/30");
          if (promptBox && (promptBox.textContent || "").includes("任务指令")) return false;
          return true;
        };
        const directBanner =
          row.querySelector('[data-testid="run-schema-mismatch-banner-${s3MismatchRun.id}"]') ||
          row.querySelector('[data-testid="result-schema-mismatch-${s3MismatchRun.id}"]') ||
          row.querySelector('[data-testid="result-schema-mismatch-banner-${s3MismatchRun.id}"]') ||
          row.querySelector('[data-testid^="result-schema-mismatch"]') ||
          row.querySelector('[data-error-code="RESULT_SCHEMA_MISMATCH"]');
        const fallbackBanner = Array.from(row.querySelectorAll("div, p, span, section")).find((el) => {
          if (!isOutsidePromptAndCmd(el) || el.closest(".ahub-markdown")) return false;
          if (!(el.textContent || "").includes("RESULT_SCHEMA_MISMATCH")) return false;
          return !Array.from(el.children).some((c) => (c.textContent || "").includes("RESULT_SCHEMA_MISMATCH"));
        });
        const bannerEl = directBanner || (fallbackBanner ? (fallbackBanner.closest('[data-testid], div') || fallbackBanner) : null);
        const outputEl =
          Array.from(row.querySelectorAll(".ahub-markdown")).find((el) =>
            (el.textContent || "").includes("MISMATCH_OUTPUT_KEPT_E2E")
          ) ||
          Array.from(row.querySelectorAll("div, p, pre")).find((el) => {
            if (!isOutsidePromptAndCmd(el)) return false;
            return (el.textContent || "").includes("MISMATCH_OUTPUT_KEPT_E2E");
          });
        const hasUnexpectedResultViewer = Boolean(
          row.querySelector(
            '[data-testid="run-result-viewer-${s3MismatchRun.id}"], [data-testid="run-result-${s3MismatchRun.id}"], [data-testid^="run-result-viewer"]'
          )
        );
        const bannerRect = bannerEl ? bannerEl.getBoundingClientRect() : null;
        const outputRect = outputEl ? outputEl.getBoundingClientRect() : null;
        return {
          foundRow: true,
          failedBadge,
          hasBanner: Boolean(bannerEl && bannerEl.offsetHeight > 0),
          hasOutput: Boolean(outputEl && outputEl.offsetHeight > 0),
          outputBelowBanner: Boolean(bannerRect && outputRect && outputRect.top >= bannerRect.top),
          hasUnexpectedResultViewer
        };
      })()
    `);
    if (
      s3MismatchUi?.foundRow &&
      s3MismatchUi.failedBadge &&
      s3MismatchUi.hasBanner &&
      s3MismatchUi.hasOutput &&
      s3MismatchUi.outputBelowBanner
    ) {
      break;
    }
    await sleep(50);
  }
  if (
    !s3MismatchUi?.foundRow ||
    !s3MismatchUi.failedBadge ||
    !s3MismatchUi.hasBanner ||
    !s3MismatchUi.hasOutput ||
    !s3MismatchUi.outputBelowBanner ||
    s3MismatchUi.hasUnexpectedResultViewer
  ) {
    throw new Error(`Slice 3 RESULT_SCHEMA_MISMATCH + preserved output_md check failed: ${JSON.stringify(s3MismatchUi)}`);
  }

  // Verify CLS <= 0.001 & viewport containment at 1440x900 and 390x844 mobile
  const slice3Cls = await cdpClient.evalJS(`window.__AHUB_CLS__ ?? 0`);
  const slice3ClsSources = await cdpClient.evalJS(`window.__AHUB_CLS_SOURCES__ ?? []`);
  if (slice3Cls > 0.001) {
    throw new Error(`Expected zero CLS in Slice 3 Phase 4d, got ${slice3Cls}; sources=${JSON.stringify(slice3ClsSources)}`);
  }
  await assertViewportContainment(cdpClient, "desktop-1440x900-slice3");

  await cdpClient.setViewport(390, 844, true);
  await cdpClient.nextFrame();
  await assertViewportContainment(cdpClient, "mobile-390x844-slice3-mismatch");
  await cdpClient.clickSelector('[data-testid="mobile-left-trigger"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector(`[data-testid="thread-item-${s3OkRun.thread_id}"] button:nth-of-type(2)`);
  await cdpClient.nextFrame();
  await assertViewportContainment(cdpClient, "mobile-390x844-slice3-ok");
  await cdpClient.setViewport(1440, 900, false);
  await cdpClient.nextFrame();
}
