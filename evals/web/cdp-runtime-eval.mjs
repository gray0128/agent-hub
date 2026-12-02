#!/usr/bin/env node
import { createEvalEnv } from "./cdp/env.mjs";
import {
  PHASE_REGISTRY,
  formatPhaseList,
  formatUsage,
  parseCliArgs
} from "./cdp/phases/index.mjs";
import { ensureBaseBoard, ensureBaseThreads, openAdminSession } from "./cdp/seed.mjs";

let cli;
try {
  cli = parseCliArgs(process.argv.slice(2));
} catch (err) {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  console.error("");
  console.error(formatUsage());
  process.exit(2);
}

if (cli.help) {
  console.log(formatUsage());
  process.exit(0);
}

if (cli.listPhases) {
  console.log(formatPhaseList());
  process.exit(0);
}

const startedAt = Date.now();
let ctx = null;

try {
  ctx = await createEvalEnv();

  const needsBaseThreads = cli.phases.some((id) => PHASE_REGISTRY[id].needsBaseThreads);
  const needsHydrationThreads = cli.phases.some((id) => PHASE_REGISTRY[id].needsHydrationThreads);
  const needsBaseBoard = cli.phases.some((id) => PHASE_REGISTRY[id].needsBaseBoard);

  if (needsBaseThreads) {
    await ensureBaseThreads(ctx, { includeHydration: needsHydrationThreads });
  }
  if (needsBaseBoard) {
    await ensureBaseBoard(ctx);
  }

  await openAdminSession(ctx, {
    minThreads: needsBaseThreads ? 2 : 0,
    minBoardTopics: needsBaseBoard ? 2 : 0
  });

  for (const phaseId of cli.phases) {
    const phase = PHASE_REGISTRY[phaseId];
    const phaseStart = Date.now();
    await phase.run(ctx);
    ctx.metrics.phasesRun.push(phaseId);
    const phaseElapsed = ((Date.now() - phaseStart) / 1000).toFixed(1);
    console.error(`[cdp-eval] phase=${phaseId} ok (${phaseElapsed}s)`);
  }

  if (ctx.cdpClient.consoleErrors.length > 0 || ctx.cdpClient.exceptions.length > 0) {
    throw new Error(
      `Browser runtime errors detected: console=${JSON.stringify(ctx.cdpClient.consoleErrors)} exceptions=${JSON.stringify(ctx.cdpClient.exceptions)}`
    );
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  if (cli.mode === "all") {
    const heapDeltaKB = Math.round((ctx.metrics.heapDeltaBytes ?? 0) / 1024);
    console.log(
      `L2 CDP Runtime Eval PASSED: UI==D1 parity ok, flood ring-buffer=${ctx.metrics.floodCount}, stream CLS=${ctx.metrics.floodCls}, heapDelta=${heapDeltaKB}KB, DnD priority_order persisted, Slice 3 labels/result ok, RFC-0002 Discord Bot card ack ok, mobile overflow=0, zero-token CF Access cookie ok, ${ctx.metrics.screenshotsWritten} screenshots written to ${ctx.screenshotDir} (${elapsedSec}s)`
    );
  } else if (cli.mode === "smoke") {
    console.log(
      `L2 CDP Runtime Eval PASSED [smoke]: login + workbench + Board + Inbox + Runs + Mobile 390x844 + CF Access cookie ok (${elapsedSec}s)`
    );
  } else {
    console.log(
      `L2 CDP Runtime Eval PASSED [${cli.phases.join(",")}]: ${cli.phases.length} phase(s) ok (${elapsedSec}s)`
    );
  }
} finally {
  if (ctx) {
    await ctx.cleanup();
  }
}
