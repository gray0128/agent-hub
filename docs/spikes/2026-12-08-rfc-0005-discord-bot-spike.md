# Slice 0 实机技术验证报告（`RFC-0005` 常驻 Discord 对话式助手）

- **验证日期**：2026-12-08
- **关联契约**：[RFC-0005-discord-online-assistant-bot.md](../rfcs/RFC-0005-discord-online-assistant-bot.md)（`Accepted`，`Q1`–`Q6` 全选 A）
- **验证环境**：macOS arm64、Node.js `v22.22.3`、pnpm `12.18.0`、`memctl v0.18.0`、隔离目录安装 `@earendil-works/pi-durable@1.8.0`、`@earendil-works/pi-ai@1.8.0`、`@earendil-works/pi-schema@1.8.0`、`@earendil-works/pi-mcp@1.8.0`、`@earendil-works/chord@1.8.0`、`croner@9.1.0`
- **脱敏声明**：所有实网探针凭据均仅在进程内存读取，未向标准输出、日志或本报告写入任何 API Key、私有代理域名或个人本地路径。

---

## 1. 验证结论总览

| 探针编号 | 验证目标 | 结果 | 关键实测结论与契约校准项 |
| --- | --- | --- | --- |
| **Probe 1** | `pi-durable@1.8.0` + `node:sqlite` 挂起、重启续跑、`beforeTool` 与 `MG-B3` | **通过** | `openNodeSqliteStorage` 默认启用 WAL 并支持 `VACUUM INTO` 在线快照；关闭并重开 `Harness` 后超时唤醒不重派远端调用、递增信号键 `settled-0 -> settled-1` 正常唤醒收敛；复用过期键 `settled-0` 确定性报 `invalid_park`（实证 `MG-B3`） |
| **Probe 2** | `minimax-cn/MiniMax-M4` 实网推理、自适应思考、多模态图像与 `Harness` 工具调用 | **通过** | 证实 `pi-ai@1.8.0` 内置 `minimax-cn` 仅含 4 个旧型号（无 `MiniMax-M4`）；显式补录 `maxTokens: 262144`、`forceAdaptiveThinking: true`、`thinkingLevelMap` 后 `medium`（`977 ms`）与 `off`（`1,340 ms`）均零 `2013` 报错；实测 1×1 PNG 识别返回 `Red`（确认支持 `["text", "image"]`）；真实 `Harness` 工具回合 `3,378 ms` 通过 |
| **Probe 3** | `omc` 多协议聚合端点 `/v1/models` 动态发现与三协议实网推理 | **通过** | `createProvider` 原生支持 `fetchModels` + 按 `model.api` 分派的 `api` 映射表；实网验证 `openai-completions`（`/v1/chat/completions`，`1,134 ms`）、`openai-responses`（`/v1/responses`，`1,590 ms`）与 `anthropic-messages`（`/v1/messages`，`1,754 ms`）均返回 `stopReason: "stop"`；证实 `anthropic-messages` 须剥离 `baseUrl` 尾部 `/v1` 而 OpenAI 协议须保留 `/v1` |
| **Probe 4** | `memctl v0.18.0` `StdioTransport` 动态 `sid`、`croner` 与 Node 原生 `WebSocket` | **通过** | 单进程 `memctl mcp --agent discord-bot`（省略 `--sid` 且不含 `AGENT_MEMORY_SID`）连续写入两条不同 `sid` 均精确记录至 Markdown `[source: agent://nuc/discord-bot/<sid>; ...]`；删除 `kind: event` 确定性返回 `EVENT_PROTECTED`，陈旧基线返回 `REVISION_MISMATCH`；`croner` `Asia/Shanghai` 最小间隔检查与 Node 22 原生 `WebSocket` `Sec-WebSocket-Protocol: bearer, <token>` 握手全部通过 |

---

## 2. 分项一手证据

### 2.1 Probe 1：`@earendil-works/pi-durable@1.8.0` + `node:sqlite`

1. **内置目录核验**：`minimaxCnProvider().getModels().map(m => m.id)` 返回：
   ```text
   ['MiniMax-M2.7', 'MiniMax-M2.7-highspeed', 'MiniMax-M3', 'MiniMax-M3.1-Flash']
   ```
   确认 `@earendil-works/pi-ai@1.8.0` 未内置 `MiniMax-M4`，必须按 `RFC-0005` §9.1 显式补录。
2. **审批挂起与重复点击去重**：
   - `beforeTool` 在收到审批信号前阻止 `dispatch_run` 执行（`dispatchApiCalls === 0`）；
   - 首次调用 `harness.signal(...)` 返回字符串 `"delivered"`，二次重复点击返回 `"duplicate"`。
3. **跨重启挂起、超时对账与 `VACUUM INTO` 备份**：
   - 工具凭 `api.memo` 幂等键首次执行后在 `settled-0` 休眠；调用 `harness.close()` 后在同文件重开 `Harness.open(await openNodeSqliteStorage(...))` 并执行 `harness.resume()`；
   - 时钟前推 `61 s` 触发超时对账唤醒，确认不重复派单（`dispatchApiCalls === 1`）并递增切换至 `settled-1`；投递 `RunSettled` 信号至 `settled-1` 后回合收敛为 `status: "done"`；
   - 原生 `DatabaseSync` 核验 `PRAGMA journal_mode` 为 `"wal"`，`VACUUM INTO` 生成 `118,784 B` 一致性备份快照。
4. **`MG-B3` 变异必败实证**：
   - 当超时续挂刻意复用已过期键 `settled-0` 时，`pi-durable` 将工具结果标为 `isError: true` 并输出诊断：
     ```text
     invalid_park: Tool dispatch_run returned an invalid park: Task 13 cannot sleep on signal ahub.run.settled key settled-0: it expired
     ```
5. **SDK 真实签名记录（供 Slice 1/2 编码直接引用）**：
   - `provider.getModels()` 为方法而非数组属性；
   - `harness.signal(...)` 返回字符串字面量（`"delivered" | "duplicate" | "invalid" | "closed" | "not_found"`），不是对象；
   - `await harness.submission(id, ctx)` 与 `await harness.conversation(id, ctx)` 均为异步方法；
   - `ProviderAuth.apiKey.resolve()` 须返回 `{ auth: { apiKey }, source }`。

### 2.2 Probe 2：`minimax-cn/MiniMax-M4` 实网推理

以 `contextWindow: 1000000`、`maxTokens: 262144`、`input: ["text", "image"]`、`compat: { forceAdaptiveThinking: true }` 与官方精确 `thinkingLevelMap`（`{ off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" }`）向 `https://api.minimaxi.com/anthropic` 发起实网请求：

| 子项 | 参数 | 耗时 | 结果 |
| --- | --- | --- | --- |
| `P2.1` | `reasoning: "medium"` | `977 ms` | `stopReason: "stop"`，输出 `OK_M4_MED`，零 `2013` 错误 |
| `P2.2` | `reasoning: "off"`（映射 `off: null`） | `1,340 ms` | `stopReason: "stop"`，输出 `OK_M4_OFF`，未被 `thinking.type="disabled"` 拒绝 |
| `P2.3` | `1×1` 红色 PNG 图像 + `reasoning: "low"` | `2,908 ms` | `stopReason: "stop"`，准确识别返回 `Red`，确认支持 `image` 输入 |
| `P2.4` | `pi-durable` `Harness` + `list_nodes` 工具往返 | `3,378 ms` | `settled.status === "done"`，完整执行工具并返回 `macmini, mbp` |

### 2.3 Probe 3：`omc` 多协议聚合端点

通过 `createProvider` 注册混合协议 `api: { "anthropic-messages", "openai-completions", "openai-responses" }` 与 `fetchModels` 动态刷新（`GET ${OMC_BASE_URL}/models`）：

- 动态发现成功返回 `9` 个在线模型（`refreshErrors` 为空），涵盖多个上游分组；
- 在同一可用模型（`deepseek-v4.1-flash`）上验证三条协议均成功返回 `OK`：
  - `openai-completions` → `POST /v1/chat/completions`（`baseUrl` 保留 `/v1`）：`1,134 ms`，`stopReason: "stop"`；
  - `openai-responses` → `POST /v1/responses`（`baseUrl` 保留 `/v1`）：`1,590 ms`，`stopReason: "stop"`；
  - `anthropic-messages` → `POST /v1/messages`（`baseUrl` 去除尾部 `/v1`）：`1,754 ms`，`stopReason: "stop"`；
- **聚合端点观测风险**：`/v1/models` 返回的个别上游模型（如聚合代理内标记为 `owned_by: "minimax"` 的同名条目）可能因上游路由配置变化返回 HTTP `404`；因此默认主模型继续固定直连官方 `minimax-cn/MiniMax-M4`，`omc` 作为可切换聚合备选，并在切换或请求失败时向用户清晰返回上游状态码。

### 2.4 Probe 4：`memctl mcp`、`croner` 与 Node 原生 `WebSocket`

1. **`memctl mcp` 单进程多 `sid` 隔离**：
   - 使用 `@earendil-works/pi-mcp@1.8.0` `StdioTransport` 拉起 `memctl mcp --agent discord-bot`（省略 `--sid`，且环境白名单不含 `AGENT_MEMORY_SID`、`AGENT_MEMORY_CORPUS=0`）；
   - `listTools()` 返回全部 6 个工具；按契约向模型仅暴露 `memory_entries`、`memory_read`、`memory_append`、`memory_write` 4 项；
   - 同一子进程先后以 `sid: "discord-thread-100000000000000001"`（`kind: "event"`）与 `sid: "discord-routine-rtn_01SPIKE"`（`kind: "state"`）调用 `memory_append`，落盘 Markdown 精确生成：
     - `[source: agent://nuc/discord-bot/discord-thread-100000000000000001; added: 2026-12-08; kind: event; status: verified]`
     - `[source: agent://nuc/discord-bot/discord-routine-rtn_01SPIKE; added: 2026-12-08; kind: state; status: verified]`
   - 以 `memory_write` 试图删改 `kind: event` 条目返回 `isError: true` 且消息前缀 `EVENT_PROTECTED:`；传入陈旧 `fileRevision` 返回 `isError: true` 且消息前缀 `REVISION_MISMATCH:`；`memory_entries` BM25 检索正常命中。
2. **`croner@9.1.0`**：`new Cron(expr, { timezone: "Asia/Shanghai", paused: true }).nextRuns(2)` 精确计算 `*/5 * * * *` 间隔 `300,000 ms`、`* * * * *` 间隔 `60,000 ms`，可用于创建期硬拦截 `< 5 分钟` 高频表达式。
3. **Node 22 原生 `WebSocket` 鉴权**：`new WebSocket(url, ["bearer", token])` 在升级握手中准确发送 `Sec-WebSocket-Protocol: bearer, <token>`，与 `apps/hub-worker/src/auth.ts` 及 `node-hub.ts` 原生兼容，**确认零需引入第三方 `ws` 依赖**。

---

## 3. 对 Slice 1 施工的前置工程提示

1. **pnpm 12 依赖构建脚本白名单**：`@earendil-works/pi-ai@1.8.0` 间接依赖 `protobufjs@7.6.6`（含 postinstall 脚本），pnpm 12 在严格模式下会报 `ERR_PNPM_IGNORED_BUILDS`。Slice 1 新增 `apps/discord-bot` 时须在根 [pnpm-workspace.yaml](../../pnpm-workspace.yaml) 的 `allowBuilds:` 中显式登记 `protobufjs: false`（无需执行其构建脚本即可正常运行），确保 `pnpm install --frozen-lockfile` 在 CI 中全绿。
2. **契约同步回填**：已将 Probe 2 实测确认的 `MiniMax-M4` `input: ["text", "image"]` 与 `thinkingLevelMap`（`minimal: null`、`xhigh: "xhigh"`、`max: "max"`）同步更新至 [RFC-0005-discord-online-assistant-bot.md](../rfcs/RFC-0005-discord-online-assistant-bot.md) §9.1。
