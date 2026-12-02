import { S3_RESULT_SCHEMA, apiJson, sleep, waitForSeedRunDone } from "./helpers.mjs";

export async function ensureBaseThreads(ctx, { includeHydration = false } = {}) {
  const { hubUrl, adminToken, wsAlpha, wsMbp, fixtures } = ctx;

  if (!fixtures.doneRunRes) {
    // Seed thread 1 on macmini (events + Markdown output)
    const doneRunRes = await apiJson(hubUrl, adminToken, "/api/v1/runs?wait_ms=0", {
      method: "POST",
      body: JSON.stringify({
        node_id: "macmini",
        workdir: wsAlpha,
        agent: "agy",
        title: "D1 与 WebSocket 压测线程",
        prompt: JSON.stringify({
          summary: "已完成 40 条基线事件与契约校验",
          response:
            "## 巡检结论\n\n" +
            "- 工作区索引与分支状态一致\n" +
            "- 环形事件缓冲限制生效 (`<= 500`)\n" +
            "- REST 补水与流式增量同步完整\n\n" +
            "| 节点 ID | 目标目录 | 运行状态 | 平均延迟 | 产物字节 | 校验结果 |\n" +
            "| --- | --- | --- | --- | --- | --- |\n" +
            "| macmini | /workspace/repo-alpha | online | 18ms | 4096 B | PASS |\n" +
            "| mbp | /workspace/repo-web | online | 24ms | 2048 B | PASS |",
          directives: [{ op: "emit_ndjson", count: 40, kind: "tool_use" }]
        })
      })
    });
    const doneRunId = doneRunRes.run.id;
    await waitForSeedRunDone(hubUrl, adminToken, doneRunId, "Seeded done run");
    fixtures.doneRunRes = doneRunRes;
    fixtures.doneRunId = doneRunId;
  }

  if (!fixtures.thread2Res) {
    // Seed thread 2 on mbp
    const thread2Res = await apiJson(hubUrl, adminToken, "/api/v1/runs?wait_ms=0", {
      method: "POST",
      body: JSON.stringify({
        node_id: "mbp",
        workdir: wsMbp,
        agent: "pi",
        title: "前端视觉与主题基准",
        prompt: JSON.stringify({
          summary: "完成 radix-nova 浅色/深色 Token 校验",
          response: "前端构建产物已就绪，WebSocket 实时流在线。",
          directives: [{ op: "emit_ndjson", count: 3, kind: "status" }]
        })
      })
    });
    await waitForSeedRunDone(hubUrl, adminToken, thread2Res.run.id, "Seed thread 2");
    fixtures.thread2Res = thread2Res;
  }

  if (includeHydration && !fixtures.hydrationThreadId) {
    // Seed thread 3 on mbp: 4-turn regression thread (>16KB multi-turn hydration, long-output collapse, >128KB explicit truncation)
    const h1Res = await apiJson(hubUrl, adminToken, "/api/v1/runs?wait_ms=0", {
      method: "POST",
      body: JSON.stringify({
        node_id: "mbp",
        workdir: wsMbp,
        agent: "pi",
        title: "多轮长报告水合回归线程",
        prompt: JSON.stringify({
          summary: "1. 第一轮末尾总结行",
          response:
            "## 第一轮核心结论\n\n" +
            "- 链路延迟基线稳定 (`120ms`)\n".repeat(650) +
            "\n1. 第一轮末尾总结行",
          directives: [{ op: "sleep", ms: 5 }]
        })
      })
    });
    const h1Done = await waitForSeedRunDone(hubUrl, adminToken, h1Res.run.id, "Hydration turn 1");
    const hydrationThreadId = h1Done.thread_id;

    const h2Res = await apiJson(hubUrl, adminToken, "/api/v1/runs?wait_ms=0", {
      method: "POST",
      body: JSON.stringify({
        thread_id: hydrationThreadId,
        node_id: "mbp",
        workdir: wsMbp,
        agent: "pi",
        prompt: JSON.stringify({
          summary: "2. 第二轮末尾总结行",
          response:
            "## 第二轮核心结论\n\n" +
            "- 双跳对照采样数据完整\n".repeat(600) +
            "\n2. 第二轮末尾总结行",
          directives: [{ op: "sleep", ms: 5 }]
        })
      })
    });
    const h2Done = await waitForSeedRunDone(hubUrl, adminToken, h2Res.run.id, "Hydration turn 2");

    const h3Res = await apiJson(hubUrl, adminToken, "/api/v1/runs?wait_ms=0", {
      method: "POST",
      body: JSON.stringify({
        thread_id: hydrationThreadId,
        node_id: "mbp",
        workdir: wsMbp,
        agent: "pi",
        prompt: JSON.stringify({
          summary: "3. 第三轮末尾总结行",
          response:
            "## 第三轮核心结论\n\n" +
            "- 晚高峰基线对照组验证通过\n".repeat(180) +
            "\n3. 第三轮末尾总结行",
          directives: [{ op: "sleep", ms: 5 }]
        })
      })
    });
    const h3Done = await waitForSeedRunDone(hubUrl, adminToken, h3Res.run.id, "Hydration turn 3");

    const h4Res = await apiJson(hubUrl, adminToken, "/api/v1/runs?wait_ms=0", {
      method: "POST",
      body: JSON.stringify({
        thread_id: hydrationThreadId,
        node_id: "mbp",
        workdir: wsMbp,
        agent: "pi",
        prompt: JSON.stringify({
          summary: "4. 超大产物末行摘要",
          directives: [{ op: "big_output", bytes: 140000 }]
        })
      })
    });
    const h4Done = await waitForSeedRunDone(hubUrl, adminToken, h4Res.run.id, "Hydration turn 4");

    fixtures.hydrationThreadId = hydrationThreadId;
    fixtures.h1Done = h1Done;
    fixtures.h2Done = h2Done;
    fixtures.h3Done = h3Done;
    fixtures.h4Done = h4Done;
  }
}

export async function ensureBaseBoard(ctx) {
  const { hubUrl, adminToken, fixtures } = ctx;

  if (!fixtures.clientBoardKey) {
    fixtures.clientBoardKey = await apiJson(hubUrl, adminToken, "/api/v1/keys", {
      method: "POST",
      body: JSON.stringify({
        name: "cdp-client-board",
        scope: "client",
        allowed_nodes: ["macmini"],
        allowed_board_prefixes: ["proj/demo"]
      })
    });
  }

  if (!fixtures.boardTop1) {
    const boardTop1Res = await apiJson(hubUrl, adminToken, "/api/v1/board/topics", {
      method: "POST",
      body: JSON.stringify({
        channel: "proj/demo",
        title: "RFC-0001 跨机协同验收",
        external_ref: "cnb:org/demo#123",
        status: "todo",
        upsert: true
      })
    });
    const boardTop1 = boardTop1Res.topic;

    const boardHandoff1Res = await apiJson(hubUrl, adminToken, `/api/v1/board/topics/${boardTop1.id}/messages`, {
      method: "POST",
      body: JSON.stringify({
        kind: "handoff",
        actor_profile: "codex-reviewer",
        source_node: "mbp",
        text_md: "代码评审完成，请执行跨机验收。",
        data: {
          repo: "org/demo",
          branch: "feat/rfc-0001",
          commit_sha: "a1b2c3d",
          pr_url: "https://cnb.cool/org/demo/-/pulls/123",
          next_action: "请在 macmini 执行端到端验证"
        }
      })
    });
    const boardHandoff1 = boardHandoff1Res.message;

    const boardQ1Res = await apiJson(hubUrl, adminToken, `/api/v1/board/topics/${boardTop1.id}/messages`, {
      method: "POST",
      body: JSON.stringify({
        kind: "question",
        actor_profile: "agy-worker",
        source_node: "macmini",
        text_md: "检测到下游字段差异，是否按方案 A 合入？",
        question_options: ["按方案 A 推进", "保持兼容分支"]
      })
    });
    const boardQ1 = boardQ1Res.message;
    if (boardQ1Res.topic.status !== "blocked" || boardQ1Res.topic.previous_status !== "todo") {
      throw new Error(`Expected boardTop1 interlocked to blocked(todo), got ${JSON.stringify(boardQ1Res.topic)}`);
    }

    const boardTop2Res = await apiJson(hubUrl, adminToken, "/api/v1/board/topics", {
      method: "POST",
      body: JSON.stringify({
        channel: "ops/fleet",
        title: "机群基线巡检",
        status: "in_progress"
      })
    });
    const boardTop2 = boardTop2Res.topic;
    await apiJson(hubUrl, adminToken, `/api/v1/board/topics/${boardTop2.id}/messages`, {
      method: "POST",
      body: JSON.stringify({
        kind: "note",
        actor_profile: "ops-bot",
        source_node: "macmini",
        text_md: "基线巡检正常。"
      })
    });

    fixtures.boardTop1 = boardTop1;
    fixtures.boardHandoff1 = boardHandoff1;
    fixtures.boardQ1 = boardQ1;
    fixtures.boardTop2 = boardTop2;
  }
}

export async function ensureBoardQ1Answered(ctx) {
  const { hubUrl, adminToken, fixtures } = ctx;
  if (!fixtures.boardTop1 || !fixtures.boardQ1) return;
  const msgsRes = await apiJson(hubUrl, adminToken, `/api/v1/board/topics/${fixtures.boardTop1.id}/messages`);
  const q1 = msgsRes.messages.find((m) => m.id === fixtures.boardQ1.id);
  if (q1 && q1.question_state === "open") {
    await apiJson(
      hubUrl,
      adminToken,
      `/api/v1/board/messages/${encodeURIComponent(fixtures.boardQ1.id)}/answer`,
      {
        method: "POST",
        body: JSON.stringify({ selected_option: "按方案 A 推进", actor_profile: "eval-seeder" })
      }
    );
  }
}

export async function ensureMobileQuestion(ctx) {
  await ensureBaseBoard(ctx);
  if (ctx.fixtures.qMobile) return ctx.fixtures.qMobile;
  const { hubUrl, adminToken, fixtures } = ctx;
  const qMobileRes = await apiJson(hubUrl, adminToken, `/api/v1/board/topics/${fixtures.boardTop1.id}/messages`, {
    method: "POST",
    body: JSON.stringify({
      kind: "question",
      actor_profile: "agy-worker",
      source_node: "macmini",
      text_md: "移动端吸底问答检查：请选择处理方式？",
      question_options: ["继续", "暂停"]
    })
  });
  fixtures.qMobile = qMobileRes.message;
  return fixtures.qMobile;
}

export async function ensureS2Topic(ctx) {
  if (ctx.fixtures.s2Topic) return ctx.fixtures.s2Topic;
  const { hubUrl, adminToken, fixtures } = ctx;
  const s2TopicRes = await apiJson(hubUrl, adminToken, "/api/v1/board/topics", {
    method: "POST",
    body: JSON.stringify({
      channel: "proj/demo",
      title: "Slice 2 DAG 协同回写验收",
      status: "in_progress"
    })
  });
  fixtures.s2Topic = s2TopicRes.topic;
  return fixtures.s2Topic;
}

export async function ensureS3OkRun(ctx) {
  if (ctx.fixtures.s3OkRun) return ctx.fixtures.s3OkRun;
  const { hubUrl, adminToken, wsAlpha, fixtures } = ctx;
  const s3OkSecret = "sk-proj-CdpResultSecret1234567890abcdef";
  const s3OkLabels = { env: "eval", suite: "slice3-ok", "team/area": "web" };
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
  const s3OkRun = await waitForSeedRunDone(hubUrl, adminToken, s3OkSeedRes.run.id, "Slice 3 s3OkRun");
  fixtures.s3OkRun = s3OkRun;
  fixtures.s3OkSecret = s3OkSecret;
  fixtures.s3OkLabels = s3OkLabels;
  return s3OkRun;
}

export async function openAdminSession(ctx, { minThreads = 2, minBoardTopics = 2 } = {}) {
  const { cdpClient, hubUrl, adminToken } = ctx;
  await cdpClient.setViewport(1440, 900, false);
  await cdpClient.send("Page.navigate", { url: `${hubUrl}/?token=${adminToken}` });

  let state = null;
  for (let i = 0; i < 40; i++) {
    state = await cdpClient.evalJS(`
      (() => {
        const s = window.__AHUB_EVAL__?.getState();
        if (
          !s ||
          s.nodes.length < 2 ||
          s.threads.length < ${minThreads} ||
          s.streamStatus !== "connected" ||
          !Array.isArray(s.boardTopics) ||
          s.boardTopics.length < ${minBoardTopics}
        ) {
          return null;
        }
        return s;
      })()
    `);
    if (state) break;
    await sleep(250);
  }
  if (!state) throw new Error("UI did not hydrate and connect WebSocket in time");
  ctx.initialState = state;
  return state;
}
