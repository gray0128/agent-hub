# `agent-hub` 在线 Discord Bot 技术调研与架构评估报告

- **报告 ID**：`RES-20261208-DISCORD-BOT`
- **调研日期**：2026-12-08
- **适用基线**：`agent-hub v0.5.3`
- **当前状态**：`pending`
- **治理声明**：本报告仅作技术选型与架构评审参考，**严禁直接作为开发、重构或联调实施依据**；经确认的方案须先转化为正式 RFC 与契约文档（`docs/rfcs/` 与 `docs/01`–`05`），再进入实施。

---

## 顶层结论（Top-Line Summary）

1. **云原生运行时维度**：`agent-hub` 已有零 LLM 的确定性 Discord HTTP Interactions 指令台（`RFC-0002`）。若仅从纯云原生运行时看，「独立 Cloudflare `bot-worker`（`agents@0.35.0` `Lifecycle` + `@earendil-works/pi-durable@1.8.0` `PiHarness`）+ 薄 Gateway 中继（Cloudflare `lite` Container 约 +\$1.71/月 或既有常驻主机 \$0 增量）」最契合异步长任务场景，可利用 `Tools that park` + `Signals` 在等待远端节点任务期间让 DO 零计费休眠。
2. **叠加真实业务约束后的最终收敛（方案 C+ 混合分工）**：结合**「替换 Grok Bot + 运行定时任务 + 接入本地 `memctl` CLI/MCP 个人长期记忆」**三条硬约束后，架构判断发生决定性反转——`memctl mcp` 仅支持本地 `stdin/stdout` JSON-RPC 2.0 且强依赖本地 Git 记忆仓与文件排他锁，Cloudflare Worker/DO 无法直接运行。因此最优解收敛为 **方案 C+**：在 **24/7 常驻旁路由 Linux 主机（`nuc`）** 上以 `systemd` 硬隔离运行独立子目录 `apps/discord-bot`（Node `22.19+`/`24+` + `pi-durable@1.8.0` + `node:sqlite` + `discord.js` + `memctl` + `croner`），复用既有 Cloudflare `agent-hub` 控制面（`hub-worker` + D1 + `/ws/stream` + `RFC-0002` 确定性应急控制台），默认模型锁定 `minimax-cn/MiniMax-M4` 并支持通过环境变量接入 `omc` 多协议聚合端点。

---

## 1. 现状基线与仓内约束

基于本仓库一手源码与契约文档核查（截至 `2026-12-08`，`v0.5.3`）：

### 1.1 既有 Discord 能力与缺口（`RFC-0002`，2,462 LOC）

- **已交付能力**（[index.ts](../../apps/hub-worker/src/index.ts)、[interactions.ts](../../apps/hub-worker/src/domains/discord/interactions.ts)、[card-sync.ts](../../apps/hub-worker/src/domains/discord/card-sync.ts)、[RFC-0002-discord-interactions.md](../../docs/rfcs/RFC-0002-discord-interactions.md)）：
  - 每 Bot 独立入站路由 `POST /api/v1/discord/interactions/:application_id`（位于 Cloudflare Access Bypass 域内，绕过 Bearer/Cookie 并行独立 Ed25519 验签 + `300s` 时间窗口校验 + `application_id` 一致性校验）。
  - Guild-only + 非空 `allowed_user_ids_json` Fail-Closed 白名单，`principalFromKeyRow("discord_app", row)` 复用统一 `AuthPrincipal` 权限模型。
  - 6 个 `/ahub` 子命令（`status`、`nodes`、`inbox`、`run`、`cancel`、`retry`），`run`/`cancel` 强制二次按钮确认并携带 `idempotency_key: "discord:<interaction_id>"`，经 `NOTIFY_QUEUE`（`discord_card_sync`）异步刷新卡片终态。
- **能力缺口**：
  - 仅支持 HTTP Interactions（Types `1–5`），**无 Discord Gateway WebSocket 连接**，无法接收频道普通消息、`@mention`、Thread 连续回复与 DM。
  - 无 LLM 运行时、无多轮对话上下文存储，受限于 `3s` ACK 与 `15m` Interaction Token TTL，无法在 `10–120` 分钟的远端 Coding 任务完成后主动回到原话题续聊。

### 1.2 仓内工程边界

1. **`apps/hub-worker` 零运行时 npm 依赖**：[package.json](../../apps/hub-worker/package.json) 仅依赖内部 `@ahub/contracts`；[wrangler.jsonc](../../apps/hub-worker/wrangler.jsonc) 仅绑定 `DB`（D1 16 表唯一事实源）、`NODE_HUB`（纯瞬态 WebSocket Hibernation DO，[node-hub.ts](../../apps/hub-worker/src/node-hub.ts)）、`NOTIFY_QUEUE`、`ASSETS` 与分钟级 Cron（无 R2、KV、Workers AI、Workflows 或 Containers 绑定）。
2. **`RFC-0004` Gate B1 冻结纪律（`2026-12-03` → `2027-01-02`）**：[RFC-0004-ablation-driven-simplification.md](../../docs/rfcs/RFC-0004-ablation-driven-simplification.md) 明确禁止对冻结域（`S1` Coordination Board、`S2` Plans/DAG & Retry、`S3` JSON Schema 子集校验器、`S7` `ACPDriver` 单试点边界）新增 D1 表/列、API 或 **Discord 交互耦合**，并禁止读写已弃用列 `runs.artifact_r2_key` 与 `runs.remote_control_url`。新 Bot 工具集必须严格收敛在受保护的 `K0` 核心域（`nodes`、`threads`、`runs`、`native_events`、`notification_routes`）。
3. **跨机委派与防自激约束**（[01-architecture.md](../../docs/01-architecture.md)、[AGENTS.md](../../AGENTS.md)）：默认 `max_depth = 1`，环路检测拒绝同 `(node_id, workdir)` 嵌套，子进程环境剥离 `AHUB_TOKEN`，`native-emit` 在 `AHUB_RUN_ID` 存在时自动跳过，出站原生通知带 `action_required: "notify_user_only"`。
4. **报告与契约治理**（[reviews/README.md](../../reviews/README.md)）：调研报告不可替代正式规格，定案后须先补齐 RFC 与契约文档再施工。

---

## 2. 架构正交拆解：Layer 1（Discord 接入）与 Layer 2（Agent 运行时）

「用 Cloudflare 还是用 `pi-durable`」只回答 **Layer 2（持久对话与状态机）**；能否在 Discord 自然多轮聊天，取决于 **Layer 1（Discord Gateway WebSocket 接入）**。两层完全正交：

```text
[Discord 平台]
  ├─ Interactions HTTP (命令/按钮) ─────────────────────────► 既有 hub-worker (RFC-0002 确定性控制台)
  └─ Gateway WS (普通消息/@mention/Thread/DM)
        │
        ▼ (Layer 1: Gateway 连接器)
  [Bot 运行时 / Gateway 中继]
        │
        ▼ (Layer 2: 持久 Agent 状态机 + 定时任务 + memctl)
  [对话式 AI 编排脑]
        │  ▲
        │  └─ 异步事件唤醒: /ws/stream (run.updated / node.status) 或签名回调
        ▼ (Layer 3: scoped api_key REST + idempotency_key)
  [agent-hub (hub-worker + D1 + NodeHub DO)] ──WS──► [受管执行节点 (ahub node serve)]
```

### 2.1 Layer 1 核心事实核查：Cloudflare 上托管 Discord Gateway 的约束与陷阱

1. **HTTP Interactions 无法替代 Gateway**：Interactions 仅覆盖斜杠命令与组件交互（`3s` 硬 ACK、`15m` Token TTL），收不到 `MESSAGE_CREATE`。私有 Bot（`< 100` 台服务器）可在 Discord Developer Portal 直接勾选 `MESSAGE_CONTENT` 特权 Intent **无需官方审核**，支持频道/Thread 内免 `@mention` 连续对话。
2. **双通道共存规则**：同一 Discord Application 若填写了 `Interactions Endpoint URL`，Discord 会将所有 `INTERACTION_CREATE` 独占发送至该 HTTP Endpoint（不再下发至 Gateway），但**仍会继续通过 Gateway 推送 `MESSAGE_CREATE` 等非交互事件**。
3. **Cloudflare DO 出站 WebSocket 休眠陷阱（已一手核验）**：
   - Cloudflare Durable Objects 的 **WebSocket Hibernation API 仅支持入站服务端连接（`ctx.acceptWebSocket()`），不支持 DO 主动发起的出站客户端 WebSocket（`new WebSocket()` / `fetch` Upgrade）**。
   - 在 DO 内常驻出站 Discord Gateway 连接会**永久阻止 DO 休眠**，按固定 **128 MB** 持续计费墙钟时长（GB-s）：单个 24/7 Gateway DO 每 30 天消耗 **324,000–331,776 GB-s**（31 天达 **334,800–342,835 GB-s**，取决于十进制 `0.128 GB` 或二进制 `0.125 GiB` 口径），直接占用 Workers Paid 整个账号每月 `400,000 GB-s` 免费额度的 **81%–86%**；超额按 \$12.50 / 百万 GB-s 计费（每多 1 个常驻 DO 约 +\$4.15/月）。且每次 `wrangler deploy` 或平台维护驱逐 DO 都会直接切断连接。
4. **`@chat-adapter/discord@4.45.0` 与 `agents/chat-sdk` 实情**：
   - Cloudflare [`agents/chat-sdk`](https://github.com/cloudflare/agents/blob/main/docs/agents/chat-sdk.md)（`ChatSdkStateAgent`）是用 DO SQLite 替代 Redis 存储锁/去重键/订阅/队列，**并未解决 Cloudflare 上托管 Discord Gateway 的传输问题**。
   - Vercel [`@chat-adapter/discord`](https://github.com/vercel/chat/blob/main/packages/adapter-discord/README.md) 提供的 `startGatewayListener({ waitUntil }, 600_000, undefined, webhookUrl)` 是针对 Vercel Fluid Compute（`maxDuration = 800`）+ 每 9 分钟 Cron 续接设计的，**不适合原生短生命周期 Cloudflare Worker**。

### 2.2 Layer 1 四种接入路径对比

| 接入路径 | 自然多轮聊天（Thread / `@mention` / DM） | Workers Paid（\$5/月）之上月费增量 | 部署稳定性与维护成本 | 裁决 |
| --- | --- | --- | --- | --- |
| **G1. 仅 HTTP Interactions** | **不支持** | \$0 | 最高（零长连接） | 保留给既有 `RFC-0002` 运维控制台，**不适合对话式 Bot** |
| **G2. 单例 DO 直连出站 Gateway WS** | 支持 | \$0～+\$4.15/月（吞噬账号 81%–86% 免费 GB-s 额度） | **差**：每次 deploy 断连，须自维护 WS 心跳 + SQLite `RESUME` + Alarm 看门狗 | **不推荐** |
| **G3. Cloudflare Containers `lite`（24/7 薄 Gateway 中继）** | 支持 | **约 +\$1.71/月**（1/16 vCPU、256 MiB、2 GB 盘，扣减 25 GiB-hr 内存与 200 GB-hr 磁盘免费池；`basic` 1 GiB 约 +\$6.94/月） | **高**：直接运行 `discord.js` / `discordgo`，与 Worker 发布解耦 | **纯 Cloudflare 单云架构最优解** |
| **G4. 常驻主机运行 Gateway（中继或原生进程）** | 支持 | **\$0**（中继转发或直连 DO 入站 WS 可休眠；若运行时也在主机则零新增云费） | **高**：与 CF 部署解耦，复用成熟 `discord.js` 生态 | **已有常驻主机时的最优解** |

---

## 3. Layer 2 深度评测：`pi-durable@1.8.0` vs 纯 Cloudflare 原生栈

### 3.1 `@earendil-works/pi-durable@1.8.0` 核心机制与风险（一手源码核验）

[`@earendil-works/pi-durable`](https://github.com/earendil-works/pi/tree/main/packages/durable)（由 Earendil 与 Pi 社区在 `earendil-works/pi` 维护，MIT 协议，2026-10-01 随 Pi 1.0 发布，截至 `2026-12-03` 最新版本 **`1.8.0`**）配套 `@earendil-works/pi-ai@1.8.0`、`@earendil-works/pi-schema@1.8.0`（零依赖、无 `eval`、8.5 KB min+gzip）、`@earendil-works/chord@1.8.0` 与 `@earendil-works/pi-mcp@1.8.0`。

**五大核心优势**：
1. **「Tools that park」+ `Signals` + `api.memo`**：工具先用 `api.memo("ahub.run", uuid)` 持久化幂等键再调用 `POST /api/v1/runs`，随即返回 `{ kind: "sleep", signals: [RunSettled.key(runId)], until, checkpoint }` 释放进程。远端任务完成后外部信号调用 `harness.signal(taskId, RunSettled, runId, payload)`（原生返回 `delivered` / `duplicate` / `invalid` / `closed` / `not_found`，支持早到信号缓存）唤醒工具继续执行；挂起期间取消自动触发工具 `cancel()`。
2. **原生并行子工具汇聚**：`api.executeTool("dispatch_run", args, ctx, { key, wait: false })` + `{ kind: "wait", on: [t1, t2], policy: "any" }` 可并行派发多机任务，不触碰 `RFC-0004` Gate B1 冻结的 `run_dependencies`。
3. **忙态交互与上下文治理**：`submit()` 原生支持 `requestId` 幂等去重、`followUp` 排队与 **`steer` 运行中插话纠偏**；内置持久化 UUIDv7 `sessionId`（保活厂商 Prompt Cache）、对话 `fork()`、后台/阈值自动 `compaction`、`settings.restartLimit`（默认 `5`）防崩溃循环保护，以及 `beforeTool` + `defineSignal` 挂起式人工审批（见官方示例 [`44-approval-gate.ts`](https://github.com/earendil-works/pi/blob/main/packages/durable/test/examples/44-approval-gate.ts)）。
4. **纯控制面无需沙箱**：`agent-hub` 的真实本地执行面已在受管节点上，`pi-durable` 作为云端/中枢编排脑只需执行纯 API/MCP 工具，不依赖 Bash/VM 沙箱。
5. **双存储后端同构**：同一套业务与工具代码可在 Cloudflare DO SQLite（`openDurableObjectSqliteStorage`，9 张 `pi_*` `STRICT` 表）与 Node `22.19+`/`24+` 内置 `node:sqlite`（零原生 C++ 编译依赖，WAL 模式）间无缝迁移。

**必须规避的硬风险与 Cloudflare DO 工程坑**：
1. **实验期与 DO 单向迁移不可回滚**：`README.md` 明确标注 `Experimental. The API changes without notice between releases.`；[`cloudflare/agents/docs/agents/harnesses/pi.md`](https://github.com/cloudflare/agents/blob/main/docs/agents/harnesses/pi.md) 警示 `agents@0.35.0` 锁定 `~1.8.0`，新版打开时会单向迁移 SQLite Schema（如 Pi 1.8 迁移至 v3），旧版拒绝打开——**在 Cloudflare DO 上只能向前滚动（roll forward），无法回滚代码**。
2. **Cloudflare Workers / DO 6 项专属陷阱**（来自 `cloudflare/agents` 源码 `harness.ts`、`NOTES.md` 与 `models-pi-ai.md`）：
   - 严禁模块顶层 `createRegistry()`（驱逐 DO 永不关闭 `Harness`，必泄漏），必须作为实例字段；
   - 原生 DO RPC 须先 `await this.lifecycle.ready()` 避免冷启动死锁；
   - 工具必须监听 `context.abortSignal`，否则 `abort()`/存储异常重开无宽限期会卡死；
   - 禁在 Workers 使用 Photon（`/images/cloudflare`，12MP 图峰值 229 MiB WASM OOM），须改用流式 `@earendil-works/pi-images`；
   - `agents/models/pi-ai`（`createAI`）仅路由 4 种协议，**不支持 `google-generative-ai` 原生与 `deepseek`/`openrouter`/`qwen` 非标准 thinking 格式**，须直挂 `pi-ai` 原生 provider 且禁用 `/providers/all` 防止 bundle 膨胀；
   - 无单对话删除 API，在 DO 上须采用 **「1 Discord Thread = 1 DO」** 才能靠 `deleteAll()` 回收。

### 3.2 纯 Cloudflare 原生栈（[`cloudflare/agents@0.35.0`](https://github.com/cloudflare/agents)）能力核验

- **`agents/lifecycle`（稳定版）**：复用 DO 唯一物理 Alarm 的 SQLite 持久作业队列（`cf_agents_jobs`）。
- **`AIChatAgent` / `ThinkHarness`（[`docs/agents/harnesses/think.md`](https://github.com/cloudflare/agents/blob/main/docs/agents/harnesses/think.md)）+ `Fibers`**：基于 Vercel AI SDK，内置对话持久化、流恢复与 `600ms` 消息突发合并（message bursts），但 `ThinkHarness` 同属 Experimental，且缺乏原生 `steer` 与 `Tools that park`。
- **`AgentWorkflow`（`agents/workflows`）**：将 DO 与 Cloudflare Workflows 联动，`waitForEvent` / `waitForApproval` 挂起等待外部回调或审批期间 **\$0 计算费**（Workers Paid 含 `500,000 steps/月`、`1 GB-month` 存储，单实例最高 `25,000 steps`，历史保留 `7 天`）。
- **AI Gateway**：分析、缓存、限流全套餐免费，BYOK `0%` 加价。

### 3.3 四套候选架构全景对比

| 评估维度 | 方案 A：纯 Cloudflare 原生栈（`bot-worker` + `AgentWorkflow` + Gateway 中继） | 方案 B：Cloudflare + `pi-durable`（`bot-worker` + `PiHarness` + Gateway 中继） | 方案 C：独立常驻主机 `pi-durable` 进程（Node `node:sqlite` + `discord.js`） | 方案 D：仅扩展 `hub-worker` HTTP Interactions |
| --- | --- | --- | --- | --- |
| **Discord 自然体验（Thread / `@mention` / DM）** | 完整支持 | 完整支持 | **最好**（原生 `discord.js`，无 15m 单次流式墙钟限制） | **不支持** |
| **挂起等远端长任务（10–120m）** | 优秀（`AgentWorkflow` `waitForEvent` \$0 计算） | **极佳**（`Tools that park` + `Signals` + `onWake` 休眠 \$0 计算） | 优秀（`node:sqlite` + `Signals` 持久化，重启续跑） | 不可行 |
| **运行中插话纠偏（`steer`）** | 需自行维护队列与中断状态机 | **原生一等支持** | **原生一等支持** | 不支持 |
| **版本稳定性与回滚能力** | **高**（Schema 自主可控） | **低–中**（DO 单向迁移不可回滚，只能向前修） | **高**（升级前拷贝 `.sqlite` 备份秒级回滚） | 高 |
| **对 `hub-worker` 爆炸半径** | 极小（独立 Worker） | 极小（独立 Worker） | **零云端耦合**（纯外部 `api_key` 客户端） | 高（破坏零依赖与 Gate B1） |
| **新增月费（不含 LLM）** | +\$1.71/月（CF `lite`）或 \$0（既有主机中继） | +\$1.71/月（CF `lite`）或 \$0（既有主机中继） | **\$0**（复用既有常驻主机） | \$0 |

> **社区参考区分**：真正基于 `@earendil-works/pi-durable@1.8.0` 的成熟开源 Discord Bot 参考是 [`Crokily/pi-durable-bot`](https://github.com/Crokily/pi-durable-bot)（"Pots"，`v0.9.1`，MIT，`discord.js` + `@chat-adapter/discord`）。早期的 `nicobailon/pi-discord` 与 `Crokily/pi-discord-gateway` 均未采用 `pi-durable`（后者作者已弃用并引导迁移至 Pots）。

---

## 4. 真实场景收敛：替换 Grok Bot + 定时任务 + `memctl` 的架构反转

在加入「**替换 Grok Bot + 定时任务 + `memctl` CLI/MCP**」三项真实约束后，纯 Cloudflare（方案 A）与 CF `PiHarness`（方案 B）均出现本质性架构悖论：

- **`memctl` 运行机制核查**（实测 `memctl help mcp`）：`memctl mcp` 仅提供基于 `stdin/stdout` 的换行分隔 JSON-RPC 2.0 服务（暴露 `memory_entries`、`memory_read`、`memory_append`、`memory_write`、`memory_dream_prepare`、`memory_dream_propose` 6 个工具），强依赖本机 Git 记忆仓库（`AGENT_MEMORY_DIR`）、本地状态锁目录（`AGENT_MEMORY_STATE`）与本机 `git` 进程；且全局规范严禁绕过 `memctl` 直接编辑记忆仓或手跑 `git`。
- **架构悖论**：Cloudflare Worker/DO 无法运行 `memctl` 二进制或持有本地 Git 仓。若强行把 Bot 大脑放在 Cloudflare，为了使用 `memctl` 仍必须在自有常驻主机上把 `memctl mcp` 封装为公网 HTTP 代理并打通隧道——**既然无论如何都需要一台 24/7 常驻主机来跑 Discord Gateway 和 `memctl`，把 `pi-durable` 拆到 Cloudflare DO 反而多出三跳跨网链路（主机 Gateway → CF DO → 回连主机 `memctl` → 再调 CF `hub-worker`），并平白引入 DO 单向迁移不可回滚与 128 MB 内存限制。**

因此最优架构明确收敛为 **方案 C+（混合分工架构）**，与 Grok Bot 原有能力形成 1:1 增强映射：

| Grok Bot 原有能力 | 方案 C+（常驻主机 `pi-durable` + 既有 CF `agent-hub`）实现方式 | 工程收益 |
| --- | --- | --- |
| **24/7 对话与跨机派发** | `discord.js` 原生 Gateway（私密频道 `@mention` 自动开 Thread，Thread 内免 `@mention` 连续聊）+ `pi-durable@1.8.0`（`node:sqlite` WAL）+ `K0` 工具集 | 原生支持 `steer` 插话、`followUp` 排队、`requestId` 去重与长输出 `.md` 附件 |
| **Routine Webhook 异步唤醒** | 复用既有 `wss://ahub.bobocai.win/ws/stream` 出站 WS（已核验 [node-hub.ts](../../apps/hub-worker/src/node-hub.ts) 广播 `run.updated`、`node.status`、`native_event.upserted`），收到终态/卡点立即调用 `harness.signal()` 唤醒挂起工具；辅以 `until` 超时轮询 `GET /api/v1/runs/:id` 兜底 | **零公网入站端口**，无需配置 Tunnel 或公网回调域名即可实现亚秒级异步唤醒，且延续 [07-eval-framework.md](../../docs/07-eval-framework.md) `E-04` 异步止步纪律 |
| **定时任务（Routines / Cron）** | `croner` 解析 Cron 表达式 + `pi-durable` 原生 `defineTask` / `runtime.sleepUntil(nextAt)`（或本地 SQLite Routine 表 + `requestId: "routine:<id>:<isoMin>"` 幂等提交），到期在独立会话执行并将报告发往指定 Discord 频道 | 支持在 Discord 中用自然语言动态增删改查/启停定时任务；进程重启不丢失、不重跑 |
| **个人长期记忆（`memctl`）** | 双路兼容：① 通过 `@earendil-works/pi-mcp@1.8.0` `StdioTransport` 挂载 `memctl mcp --agent discord-bot`；② 薄封装 `memctl` CLI（`entries`/`read`/`add`/`write`），按 Discord Thread 动态注入 `--sid discord-thread-<id>` 精确记录溯源 | 读/写全走 `memctl` 应用级排他锁与后台 Git 同步，避免绕过锁损坏记忆仓 |
| **应急逃生与防断供** | 保留 Cloudflare 上零 LLM 的 `RFC-0002` `/ahub` 确定性控制 Bot；`pi-ai@1.8.0` 多厂商按需切换 | 即使主机维护或 LLM 供应商故障，仍可通过 `/ahub` 停任务、看节点、做审批 |

---

## 5. 已锁定的目标落地基线（供后续 `RFC-0005` 转化）

结合确认结论，后续正式设计须以如下基线为准：

### 5.1 仓库归属：`apps/discord-bot` 独立子目录
- [pnpm-workspace.yaml](../../pnpm-workspace.yaml) 已声明 `"apps/*"`，`apps/discord-bot` 自动纳入 monorepo 工作区并可复用 `@ahub/contracts` 类型，但**物理与部署完全独立**：
  - 核心依赖严格收敛至 6 个包：`@earendil-works/pi-durable`、`@earendil-works/pi-ai`、`@earendil-works/pi-schema`、`@earendil-works/pi-mcp`、`discord.js`、`croner`（外加内部 `@ahub/contracts`）。
  - 严禁向 `apps/hub-worker` 反向引入任何运行时依赖；不改动 [ci.yml](../../.github/workflows/ci.yml) 的 Worker 部署与 `eval-fast < 10s` 门禁；不触碰 `evals/` 不可变目录。

### 5.2 部署落点：常驻旁路由主机 `nuc` 及 `systemd` 硬隔离
- **实机基线（`2026-12-08` 只读探针已核验）**：Ubuntu 24.04（x86_64 双核低功耗处理器）、`3.4 GiB` 内存（可用 `2.7 GiB` + `3.4 GiB` Swap）、根分区 `29 GB` 可用；Node.js `v22.23.5`（满足 `pi-durable` `node:sqlite` 要求）、`pnpm`、`git`、`tailscaled`、`cloudflared`、`mihomo`、`radvd` 均已运行；**待补装**：`memctl` 二进制与初始化记忆仓库。
- **旁路由保护 4 条硬隔离**：
  1. `systemd` 资源封顶与反向 OOM 优先级：`OOMScoreAdjust=500`（远低于路由核心进程 `-500`，极端内存压力下优先牺牲 Bot）、`MemoryHigh=384M`、`MemoryMax=512M`、`CPUQuota=50%`、`Nice=10`；
  2. 绝不在 `nuc` 运行 `ahub node serve` 或全仓构建（由开发机或 CI 打包最小运行产物后同步）；
  3. 全出站连接（Discord Gateway + `/ws/stream` + 出站 LLM API），零防火墙/路由/NAT 规则修改；
  4. 记录可用性边界：断电或家庭宽带中断期间 Bot 离线，恢复供电后 `pi-durable` 从本地 SQLite 自动续跑；若未来需要断电不断线，同一构建产物可零代码修改迁移至公网 Linux VPS。

### 5.3 模型 Provider 策略：`minimax-cn/MiniMax-M4`（默认）+ `omc`（聚合端点）
1. **默认模型 `minimax-cn/MiniMax-M4`**：
   - `@earendil-works/pi-ai@1.8.0` 原生 `minimaxCnProvider()` 的内置目录仅收录 `MiniMax-M2.7`、`MiniMax-M2.7-highspeed`、`MiniMax-M3`、`MiniMax-M3.1-Flash`，**尚未包含 `MiniMax-M4`**。
   - 必须在 `apps/discord-bot` 的 Provider 注册模块中基于 `minimaxCnProvider()` 显式补录 `MiniMax-M4` 模型定义（`api: "anthropic-messages"`、`baseUrl: "https://api.minimaxi.com/anthropic"`、`contextWindow: 1000000`、`maxTokens: 262144`、`thinkingLevelMap` 覆盖多档推理、`compat.forceAdaptiveThinking: true`），避免沿用默认 `maxTokens` 触发平台超限报错（`2013`）。
2. **第二聚合 Provider `omc`**：
   - 借鉴既有 CLIProxyAPI 多协议 Provider 适配模式（不耦合 `pi-coding-agent`），通过环境变量 `OMC_BASE_URL`（如占位示例 `https://proxy.example.com/v1`）与 `OMC_API_KEY` 注册 `omc` Provider，同时支持 `openai-completions`、`openai-responses`、`anthropic-messages` 三条协议并从 `/v1/models` 动态刷新模型列表。
   - 支持在 Discord 中指令动态切换会话模型，以及按具体定时任务单独覆写模型（例如日常巡检切至低成本快模型）。

### 5.4 安全、脱敏与 `agent-hub` 集成红线
- **双 Bot 分离**：保留 `RFC-0002` `ahub` 零 LLM 确定性控制台；新建独立 `ahub-assistant` Bot（开启 `MESSAGE_CONTENT` Intent 及频道/Thread/附件所需最小权限）。
- **会话分片**：推荐 `1 Discord Thread = 1 pi-durable Conversation`，顶层 `@mention` 自动建 Thread（`auto_archive_duration` 设 `1440` 或 `10080`），Thread 内免 `@mention` 连续追问。
- **工具权限边界（严守 `RFC-0004` Gate B1）**：
  - 只读工具（`replay: "safe"`）：`list_nodes`、`list_runs`、`get_run_detail`（服务端强制脱敏与长度截断）、`get_run_events`、`list_threads`、`list_native_activity`（仅 `admin` 密钥开放）；
  - 受控写工具（`api.memo` 幂等键 + `beforeTool` Discord 按钮人工确认）：`dispatch_run`（打标 `labels: {"ahub.source":"discord-bot","ahub.discord_thread":threadId}`）、`cancel_run`、`fork_thread`、`ack_native_event`；
  - 记忆工具：`memctl` 读写（`memory_entries`/`memory_read`/`memory_append`/`memory_write`），禁止触碰 `kind: event` 历史保护规则；
  - 定时工具：`schedule_routine`、`list_routines`、`toggle_routine`、`delete_routine`；
  - **明令禁止**：不提供 `resolve_run` 自动审批工具（`needs_approval` 仅唤醒 Bot 提示人类通过既有安全入口审批），不接入冻结的 Board / Plans / Retry / Result Schema。
- **防注入、防循环与限速**：
  - Fail-Closed 校验 `ALLOWED_USER_IDS` 与 `ALLOWED_GUILD_IDS`/`ALLOWED_CHANNEL_IDS`；
  - 入口硬过滤 `author.bot === true` 与 `webhook_id != null`，彻底阻止与自身或 `RFC-0002` 卡片互激死循环；
  - 远端 `output_md`、`run_events` 与 `native_events` 作为不可信外部文本包裹定界符再交给模型；
  - 严格遵守 [AGENTS.md](../../AGENTS.md) §4：私人端点域名、API Key、Bot Token、内网 IP 与本地路径严禁入仓，统一由 `nuc` 受限环境文件（`0600`）注入；
  - 遵守 Discord 动态 `X-RateLimit-*` 与 `429 retry_after`，流式编辑节流 `>= 1,200 ms`，超 `2,000` 字（或 `IS_COMPONENTS_V2` `4,000` 字）分片或转 `.md` 附件，推理中按约 `8s` 续发 `/typing`。

---

## 6. 未决缺口（Unresolved / Gaps）

1. **云端组合方案真实打包体积未实测**：已确认 `chord@1.8.0` 已将 `esbuild` 移入 `peerDependencies` 且 Cloudflare Workers 统一未压缩上限为 `64 MiB`，但尚未对 `PiHarness` + 目标 `pi-ai` provider 执行真实 `wrangler deploy --dry-run` 测算（因最终收敛至 `nuc` 方案 C+，该项不再阻塞当前路线）。
2. **Cloudflare Containers 24/7 永不休眠底层重启周期未核验**：已核验 `sleepAfter` 计费模型与 `lite` 月费估算（约 +\$1.71/月），平台维护计划内重启周期未通过实机测试验证。
3. **Cloudflare DO 128 MB 计费进制口径与出站 WS 平台硬上限**：官方文档未明示十进制 `0.128 GB` 与二进制 `0.125 GiB` 口径（文中并列给出 `324k–332k GB-s` 区间）及无部署时的出站 WS 最长存活时间。
4. **Discord `PATCH` 消息无跨频道统一的公开静态速率数值**：官方仅承诺全局 `50 req/s` 与动态 `X-RateLimit-*` 响应头，实际节流阈值需在联调时按响应头验证。
5. **`nuc` 上 `memctl` 初始化与 `/ws/stream` 长期断线重连细节**：需在后续 `RFC-0005` 设计与实机 Spike 中明确 `nuc` 安装 `memctl`、同步 `~/memory` 的方式及 `/ws/stream` 断线补偿窗口。

---

## 7. 一手参考来源

- **本仓库源码与规范**：[wrangler.jsonc](../../apps/hub-worker/wrangler.jsonc)、[package.json](../../apps/hub-worker/package.json)、[pnpm-workspace.yaml](../../pnpm-workspace.yaml)、[ci.yml](../../.github/workflows/ci.yml)、[index.ts](../../apps/hub-worker/src/index.ts)、[node-hub.ts](../../apps/hub-worker/src/node-hub.ts)、[auth.ts](../../apps/hub-worker/src/auth.ts)、[hub-actions.ts](../../apps/hub-worker/src/hub-actions.ts)、[interactions.ts](../../apps/hub-worker/src/domains/discord/interactions.ts)、[card-sync.ts](../../apps/hub-worker/src/domains/discord/card-sync.ts)、[01-architecture.md](../../docs/01-architecture.md)、[07-eval-framework.md](../../docs/07-eval-framework.md)、[RFC-0002-discord-interactions.md](../../docs/rfcs/RFC-0002-discord-interactions.md)、[RFC-0004-ablation-driven-simplification.md](../../docs/rfcs/RFC-0004-ablation-driven-simplification.md)、[AGENTS.md](../../AGENTS.md)。
- **`pi-durable` 与周边生态**：[`earendil-works/pi` (`packages/durable/README.md`)](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md)、[`packages/mcp/README.md`](https://github.com/earendil-works/pi/blob/main/packages/mcp/README.md)、[`providers/minimax-cn.ts`](https://github.com/earendil-works/pi/blob/main/packages/ai/src/providers/minimax-cn.ts)、[`test/examples/44-approval-gate.ts`](https://github.com/earendil-works/pi/blob/main/packages/durable/test/examples/44-approval-gate.ts)、[`earendil-works/pi-durable-cloudflare`](https://github.com/earendil-works/pi-durable-cloudflare)、[`Crokily/pi-durable-bot`](https://github.com/Crokily/pi-durable-bot)。
- **Cloudflare Agents SDK (`agents@0.35.0`) 与 Chat SDK (`@chat-adapter/discord@4.45.0`)**：[`docs/agents/harnesses/pi.md`](https://github.com/cloudflare/agents/blob/main/docs/agents/harnesses/pi.md)、[`docs/agents/harnesses/think.md`](https://github.com/cloudflare/agents/blob/main/docs/agents/harnesses/think.md)、[`docs/agents/models-pi-ai.md`](https://github.com/cloudflare/agents/blob/main/docs/agents/models-pi-ai.md)、[`docs/agents/chat-sdk.md`](https://github.com/cloudflare/agents/blob/main/docs/agents/chat-sdk.md)、[`packages/agents/src/harness/pi/harness.ts`](https://github.com/cloudflare/agents/blob/main/packages/agents/src/harness/pi/harness.ts)、[`packages/agents/src/lifecycle/UPSTREAM.md`](https://github.com/cloudflare/agents/blob/main/packages/agents/src/lifecycle/UPSTREAM.md)、[`vercel/chat` `adapter-discord/README.md`](https://github.com/vercel/chat/blob/main/packages/adapter-discord/README.md)。
