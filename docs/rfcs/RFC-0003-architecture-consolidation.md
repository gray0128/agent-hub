# RFC-0003：全仓架构收口、边界加固与 Agent 协议接缝演进（v1.0）

- **状态**：Accepted（全部设计决策 D1–D5 及子裁决 B2 / M1 / A1 / S1 / F1 / C1 已于 2026-12-01 定案，待按 Wave 0–4 契约先行分波实施）
- **版本**：v1.0
- **日期**：2026-12-01
- **来源审查记录**：[2026-12-01-keel-architecture-health-audit.md](../../reviews/pending/2026-12-01-keel-architecture-health-audit.md)（`REV-20261201-KEEL`，基准 `HEAD 92ccaa2`）
- **关联现行规格**：[01-architecture.md](../01-architecture.md)、[02-data-and-state-contracts.md](../02-data-and-state-contracts.md)、[03-api-and-ws-protocol.md](../03-api-and-ws-protocol.md)、[04-ahub-cli-and-node-daemon.md](../04-ahub-cli-and-node-daemon.md)、[05-web-frontend-spec.md](../05-web-frontend-spec.md)、[06-roadmap-and-verification.md](../06-roadmap-and-verification.md)、[07-eval-framework.md](../07-eval-framework.md)、[RFC-0001](RFC-0001-coordination-primitives.md)、[RFC-0002](RFC-0002-discord-interactions.md)

> 本文档为独立架构提案（RFC），沉淀已确认的架构边界、切流规格与分波实施蓝图，**不直接替代现行正式规格**。任何波次进入实施前，须按 [AGENTS.md](../../AGENTS.md) 契约先行原则，先同步更新 `docs/01`–`07` 与 `docs/schemas/*.schema.json`。

---

## 1. 背景与定位

`agent-hub` 在 `v0.1.0` 至 `v0.3.1` 期间完成了从跨机受控任务派发到 DAG 编排、跨机协同板、原生活动、多渠道路由与 Discord 移动指令台的快速演进（约 `99,544` LOC，D1 迁移 `0001`–`0012`）。现行底层脊柱——D1 唯一事实源、单全局 Durable Object（`NodeHub`）纯瞬态 WebSocket Hibernation、Queue 异步通知外发、Go 单外部依赖静态单二进制以及零 `as any` / `@ts-ignore` 的类型纪律——已证明稳健高效。

但在高速叠加后，系统在以下五个承重面上积累了显性演化摩擦与边界漏洞，需要一次有纪律的收口与加固，同时为后续接入 ACP（Agent Client Protocol）铺设干净接缝：

1. **高危安全边界与负路径缺口**：控制面、守护端与 Web 端存在已实证的头注入、凭据隔离违背、纯依赖 `waiting` 死锁、模型目录握手锁死、沙箱标志遗漏与完成回报零重试缺陷。
2. **契约四份手写漂移**：`docs/schemas/*.schema.json`、Worker、Web 与 Go 四处手抄类型与校验规则，已产生能力枚举与预览命令漂移，且 `discord.schema.json` 与 `native-event.schema.json` 缺乏运行时校验。
3. **控制面与前端巨石化**：Worker `db.ts`（`4,949` 行）、`validation.ts`（`2,798` 行）与 `index.ts`（`1,494` 行）混写 8 个限界上下文并出现循环依赖；Web `App.tsx`（`3,356` 行）集中订阅约 128 个 Zustand selector 后全量 prop-drill，前端状态架构发生反转并产出 `1.08 MB` 单块主包。
4. **通知平面五轨叠加且未退场**：Per-Key Webhook、节点默认 Bot 绑定、`global_legacy` 环境变量、Web Push 与 `notification_channels` / `notification_routes` 五套机制并存，残留 ~150 行零生产者旧队列消费者，且缺少加密密钥轮换与跨端 Discord 卡片刷新闭环。
5. **Agent 接入层无协议接缝且守卫失真**：新增 Agent 或接入 ACP 需改 22+ 文件及重建 D1 表；`evals/formal/RunLifecycle.tla` 从未运行 TLC、`make eval-agent` 默认回放产出伪 `Pass^3`、7,424 行 `cdp-runtime-eval.mjs` 与 `release.yml` 未纳入 CI 门禁。

---

## 2. 设计目标与明确不做（架构红线）

### 2.1 设计目标

1. **优先闭合安全边界与负路径**：在结构重构前，以零破坏性变更先修清全部 P0/P1 安全、死锁、沙箱与容错缺陷，并封堵发布流水线零门禁缺口。
2. **确立单一契约事实源**：消除 Worker 与 Web 之间的类型、枚举、正则双写，让全部 7 套 JSON Schema 覆盖真实运行时输出。
3. **控制面垂直分域与 D1-First 恢复闭环**：保持 D1 单真源与单全局 `NodeHub` DO 拓扑不变，按限界上下文拆域断环，由 Cron 兜底全部瞬态孤儿状态，并补齐加密密钥双版本轮换能力。
4. **通知平面做减法并闭环 RFC-0002 Slice D**：将 5 轨收敛为 3 轨（Per-Key 回调 / 统一路由规则 / Web Push），彻底退役 `global_legacy` 与 `nodes.default_notify_*`，并用既有 `external_message_id` 落地跨端 Discord 卡片异步刷新。
5. **为 ACP 铺设单向协议接缝**：在 Go 侧抽离 `runner.Driver`，放宽 D1 静态 `agent` 枚举并由节点能力白名单准入，以受控执行面单 Agent `ACPDriver` 作为 ACP 最小可验证试点。
6. **矫正 Web 状态流并让全部守卫直击真实代码**：恢复组件细粒度订阅与按需拆包，退役与代码脱节的 `.tla` 影子模型和伪 `Pass^3` 口径，将拆片后的核心 CDP 烟雾测试纳入 CI。

### 2.2 明确不做（Justified No-Action）

1. **绝不拆分多 Durable Object 或向 DO SQLite 写入业务持久态**：坚持「D1 是唯一持久事实源，单全局 `NodeHub` DO 仅承载瞬态 WebSocket 信令与唤醒」。
2. **绝不破坏 D1 原子 SQLite CAS 调度与精确并发计数**：保留 `claimRunsForNode` 单条 `UPDATE` `(node_id, workdir)` 互斥锁与 `SELECT COUNT(*)` 并发计数策略。
3. **绝不打破 Go 零膨胀静态单二进制与 `workerd` 零运行时依赖约束**：`go.mod` 维持极简外部依赖，保留原生 `web-push.ts`、`redact.ts`、`ulid.ts`、`plans.ts` 与 `json-schema-subset.ts` 静态 ReDoS 分析器（仅允许内部拆文件）。
4. **绝不将 Web Push 订阅强行塞入 `notification_channels`**：Web Push 与浏览器设备端点生命周期强绑定（`404`/`410` 自动吊销、VAPID 加密），继续独立成表与独立 CRUD。
5. **绝不以 ACP 一次性替代现有 CLI 适配器，也不在首批试点改动 `ahub native-emit` 旁路 Hook**：保持现有三机 CLI Agent 零回退平滑共存。
6. **绝不放宽 `AGENTS.md` §3 前端唯一库白名单与零 `as any` 类型纪律**。

---

## 3. Wave 0 基线：安全与负路径止血规格（无 D1 迁移）

本波次聚焦已实证缺陷的单路径修复，每项修复须先补必败回归测试（红 → 绿），全部向后兼容且不含破坏性迁移：

### 3.1 安全与权限边界修复

1. **`/ws/stream` 内部头防注入（P0-1）**：[index.ts](../../apps/hub-worker/src/index.ts#L333-L338) 在向 `NodeHub` 转发 `/ws/stream` 前，必须删除或重建请求头中的全部 `x-ahub-*` 头（`x-ahub-scope`、`x-ahub-key-id`、`x-ahub-bound-node-id`、`x-ahub-allowed-nodes`、`x-ahub-allowed-board-prefixes`），仅写入当前已认证 `principal` 的真实字段。
2. **`ahub node serve` 凭据隔离恢复（P0-2）**：[cli.go](../../internal/cli/cli.go#L1119-L1127) 对齐 [04-ahub-cli-and-node-daemon.md](../../docs/04-ahub-cli-and-node-daemon.md#L37) 与 `native-emit`，彻底移除对 `AHUB_URL`、`AHUB_TOKEN` 与 `~/.config/ahub/credentials` 的读取，仅接受显式 `--url`/`--token` 与 `node.json`。
3. **Runner 沙箱标志修复（P0-5）**：[adapters.go](../../internal/runner/adapters.go#L118) 中 `omp` 仅在 `!run.Sandbox` 时追加 `--auto-approve`；[adapters.go](../../internal/runner/adapters.go#L134-L142) 中 `codex exec resume` 补齐与首次执行一致的 `-s workspace-write` 或 `--dangerously-bypass-approvals-and-sandbox` 判定。
4. **通知 `bound_node_id` 统一校验（P0-6）**：所有节点默认通知与路由规则的 Key 校验统一复用 `auth.ts` 的节点可见性判定，同时校验 `bound_node_id` 与 `allowed_nodes_json`。
5. **Key 变更实时生效与防误杀节点（P1-3）**：`DELETE /api/v1/keys/:id` 仅在 `res.scope === "node"` 时将 `bound_node_id` 下发至 `/internal/revoke-key` 标离线；`PATCH /api/v1/keys/:id` 收缩 `allowed_nodes` 或 `allowed_board_prefixes` 时同步向 `NodeHub` 关闭关联 `key:<id>` 的活跃 `/ws/stream` 连接；`renewNodePingLeases` 补充 `AND lease_owner = ?` 校验。
6. **生产隐藏评测钩子与出站前脱敏（P1-5 / P1-6）**：`window.__AHUB_EVAL__` 退出默认生产构建（改由显式构建环境变量控制）；守护端 [daemon.go](../../internal/daemon/daemon.go#L673) 对 `StructuredResult` 补齐出站前 `redact` 处理。

### 3.2 状态机、容错与跨平台负路径修复

1. **消除纯依赖 `waiting` Run 永久死锁（P0-3）**：`wakeDueWaitingRuns` 条件放宽为 `(scheduled_at IS NULL OR scheduled_at <= ?1)` 且不存在非 `done` 上游依赖；同时在 `createRun`/`createPlan`/`retryRun` 落库 `waiting` 依赖边后立即执行一次幂等唤醒检查。
2. **消除未清洗模型目录永久锁死握手（P0-4）**：[capabilities.go](../../internal/daemon/capabilities.go) 在入缓存与上行前按契约过滤未知 effort、截断 `models <= 500` 与字段长度；`node.hello` 握手失败时强制清空 `cachedAgentCaps` 降级为基础能力重试。
3. **守护端完成重试、重连退避与内存上限（P1-1 / P1-6）**：`finishRun` 对瞬态网络/5xx 失败增加有界退避重试（对齐 `checkpointNeedsApproval`）；`connectAndServe` 成功握手后重置重连 `backoff`；`rawStderrLines` 设置与 `rawStdoutLines` 对齐的字节上限，并解除 `OnEvent` 回调期间对解析锁的持有；`probeRemoteControlURL` 限定 `run.Agent == "agy"`。
4. **Windows 与 CLI 健壮性修复（P1-6）**：[env.go](../../internal/runner/env.go) 改为跨平台大小写无关（Windows）匹配并补齐 `CLAUDE_CONFIG_DIR`；[shim_windows.go](../../internal/service/shim_windows.go#L68-L73) 补齐优雅停机等待窗口；`ahub threads` 补齐 `"-q": true`；所有 `--json` 子命令在参数解析失败时输出合法错误 JSON 对象到 `stdout`。
5. **Worker 局部一致性与队列超时修复（P1-2 / P1-4）**：`cancelRun` 区分「本次实际取消的集合」与「目标任务当前状态」，恢复 `discord-interactions.ts` 过期卡片判断与 `ack` `ackedCount === 0` 提示；补齐 5 处老路由数字查询参数严格校验；修复 `reorderQueuedRuns`、`answerBoardQuestion` 原子性；Hub 注入的 `run_events` 不与节点自增 `seq = 1` 冲突；Bark/Discord/Webhook 出站 `fetch` 统一 `AbortSignal.timeout(10_000)`；批量 `redeliver` 传递 `bypass_coalesce: true`；消费端写 `status = 'sent'` 增加 `AND status = 'queued'` 保护防止覆写已 `skipped` 行；删除 [notify-queue.ts](../../apps/hub-worker/src/notify-queue.ts#L1449-L1545) 中 ~150 行零生产者旧队列消费者。
6. **Web 边界与构建卫生修复（P1-5）**：修正初始 200 条 Run 被 100 条 WS `snapshot` 截断与重连 REST 风暴；[api-client.ts](../../apps/web/src/lib/api-client.ts#L69-L95) 检测 `res.redirected` 与非 JSON `content-type` 显式识别 Cloudflare Access 会话过期并引导重新认证；修正 `hasSession` 对失效 Token 的判定；移除 Token 切换时的冗余 WS 重启；补齐线程拖拽失败回滚与打开未加载深链 Run 的回源拉取；将 `*.tsbuildinfo` 加入 `.gitignore` 并移出 Git 追踪。
7. **发布流水线补齐前置门禁**：[release.yml](../../.github/workflows/release.yml) 发布前强制执行 `make eval-fast` 与 `make test-unit`。

---

## 4. 五大承重架构设计定案（D1–D5）

### 4.1 D1（方案 B）：共享 TS 契约包与全量 Schema 运行时门禁

- **共享契约包 `packages/contracts`**：在 pnpm workspace 下新增零运行时依赖包 `@ahub/contracts`，作为 Worker（`apps/hub-worker`）与 Web（`apps/web`）的单一 TypeScript 契约源，统一导出：
  - 领域类型、状态枚举、错误码 `ErrorCode`、事件过滤键与默认值（`DEFAULT_PUSH_EVENT_FILTER` 等）；
  - 无状态格式正则与长度上限常量（`LABEL_KEY_RE`、`SNOWFLAKE_RE`、`MAX_ALLOWED_USERS` 等）；
  - 纯函数派生规则（如 `deriveNativeAttentionState`）。
- **明确排除边界**：`packages/contracts` 不含 D1 SQL、Worker `Env`、DOM API 或 React/Zustand 状态。
- **7/7 JSON Schema 真实运行时校验**：`docs/schemas/*.schema.json` 保持跨语言机器契约真源地位；将当前零运行时校验的 `discord.schema.json` 与 `native-event.schema.json` 接入 Worker `test-unit` 的真实 HTTP/WS 输出 Ajv 校验，并在 Go `internal/api` 补充黄金 JSON 往返测试，同步收敛 [validate-schemas.mjs](../../evals/substrate/validate-schemas.mjs) 中的冗余手抄静态夹具。

### 4.2 D2（方案 B）：Worker 垂直切域、断环与 D1-First 状态闭环

- **拓扑不变**：保留「D1 唯一事实源 + 单全局 `NodeHub` DO 纯瞬态信令」，不引入 DO 持久化存储或分片 DO。
- **垂直限界上下文切片**：将 `db.ts`、`validation.ts`、`index.ts` 按域逐步拆分为 `apps/hub-worker/src/domains/{nodes,runs,plans,threads,native-activity,board,notifications,discord,keys}`，每域内聚 `repo.ts`（D1 访问）、`schema.ts`（边界校验）与 `routes.ts`（路由处理）；抽取底层 `apps/hub-worker/src/shared/{db-helpers,json,ids,errors,do-client}`，彻底斩断 `board.ts <-> db.ts`、`notify-channels.ts <-> discord.ts` 以及 `validation.ts -> domain` 反向依赖。
- **`index.ts` 收敛**：退化为声明式路由分发、统一鉴权/边界解析中间件、Cron 入口与 Queue 入口。
- **D1-First 恢复闭环（Cron 每分钟对账）**：
  1. 既有巡检：租约过期收割、定时到期 `waiting` 唤醒、原生活动/协同事件清理、过期提问收口与 Discord 草稿清理；
  2. 新增兜底 ①：唤醒 `status = 'waiting' AND scheduled_at IS NULL` 且全部上游已 `done` 的孤儿任务；
  3. 新增兜底 ②：收割 `nodes.status = 'online'` 但 `last_seen_at` 超过阈值的 DO 驱逐孤儿在线节点；
  4. 新增兜底 ③：重入队超过阈值仍停留在 `status = 'queued'` 的孤儿 `notification_deliveries` 行；
  5. **DO 推送降级契约**：所有已提交 D1 后的 `doPost` 调用均捕获瞬态失败并记录诊断日志，绝不把已落库的变更翻成 HTTP 500 诱发无幂等键重复提交。
- **密钥无停机轮换（`webhook-crypto.ts`）**：扩展密文前缀与解密环支持 `v1`/`v2`（新增可选旧密钥环境变量如 `WEBHOOK_ENCRYPTION_KEY_PREV`），写入统一用主密钥加密、读取按版本号回退解密，并允许 `patchNotifyChannel` 在旧密文不可解时执行全量覆盖写入。

### 4.3 D3（方案 B + B2 + M1）：通知平面收口、退役节点默认绑定与 Discord 卡片回刷

#### 4.3.1 通知轨收敛（5 轨 → 3 轨）

彻底退场 `global_legacy` 环境变量路径、零生产者旧队列消息与节点级默认绑定，收敛为语义正交的三轨模型：

1. **Per-Key 回调轨（`route_mode = 'key'`）**：`client` API Key 发起受控任务且 `notify.target !== 'none'` 时回调该 Key 加密 Webhook。
2. **统一路由规则轨（`route_mode = 'rule'`）**：基于 `notification_channels`（Bark / Discord Webhook / Discord Bot）与 `notification_routes`（含指向 `bot_webhook` Key 的规则），按设备、项目与事件类型匹配受控任务、原生活动与协同板提问。
3. **浏览器推送轨（`route_mode = 'web_push'`）**：独立维护浏览器设备订阅与自动 `404`/`410` 吊销。

将分散在 `db.ts`（2 处）与 `board.ts`（1 处）的扇出逻辑收口到单一纯函数 `planNotificationDeliveries(event, policy, ctx)`，显式固化 `notify.target = 'none'` 语义、去重优先级与 Fail-Closed 错误显影规则（存在其他渠道时绝不静默吞掉失效通道告警）。

#### 4.3.2 B2 切流与退役规格（Migration `0013_retire_node_default_notify.sql`）

1. **幂等数据迁移**：扫描全部 `nodes WHERE default_notify_key_id IS NOT NULL`，为每个节点向 `notification_routes` 幂等插入等价路由规则（`node_id = node.id`、`project_key = NULL`、`channel_id = node.default_notify_key_id`、`events_json = COALESCE(node.default_notify_events_json, '["run_needs_approval","run_failed","run_done","run_cancelled"]')`、`enabled = 1`；若同节点、同通道、无项目限定的启用规则已存在则跳过）。
2. **SQLite 外键列重建规范**：因 `nodes.default_notify_key_id` 带 `REFERENCES api_keys(id)` 外键约束（`0004`），SQLite 无法直接 `ALTER TABLE DROP COLUMN`；`0013` 须在 `PRAGMA foreign_keys = OFF` 下重建 `nodes` 表移除 `default_notify_key_id` 与 `default_notify_events_json`，迁移末尾强制校验 `PRAGMA foreign_key_check` 返回 0 行。
3. **历史投递账本只读不可变**：`notification_deliveries` 中已有的历史 `route_mode IN ('node_default', 'global_legacy')` 记录保持只读审计原貌不篡改；新写入路径与契约完全禁止再产生上述枚举值。
4. **切流边界与顺序**：先同步更新 `docs/02`、`docs/03`、`docs/05` 与 `docs/schemas/ws-frames.schema.json`；移除 `PATCH /api/v1/nodes/:id` 的默认通知字段、移除 `NodeRecord` 中 `default_notify_*` 字段、移除 Web `InspectorPane` 节点重复绑定区块并改为跳转「通知渠道 → 路由规则」入口；Worker 与 Web Assets 随 `0013` 原子部署，Go CLI 随后同步清理 `internal/api/types.go`（滚动升级窗口内 Go `encoding/json` 天然兼容）。

#### 4.3.3 M1 跨入口 Discord 卡片反向刷新（RFC-0002 Slice D，零新增迁移）

1. **触发边界**：Web 或 CLI 完成以下状态迁移时触发反向刷新——受控任务取消（`cancelRun`）、审批放行（`resolveRunApproval`）、受控任务终态离开 `needs_approval`（`completeRun`）、原生活动确认（`ackNativeEvent`）、协同板提问答复或超时过期（`answerBoardQuestion` / `expireOpenBoardQuestions`）。
2. **异步非阻塞投递**：业务接口与 Cron 绝不同步等待 Discord REST，统一向 `NOTIFY_QUEUE` 入队 `{ kind: "discord_card_sync", source_kind, source_id }`。
3. **消费端执行与安全复核**：查询 `notification_deliveries WHERE source_kind = ? AND source_id = ? AND channel_kind = 'discord' AND status = 'sent' AND external_message_id != ''`，联表复核对应 `notification_channels`（`discord_transport = 'bot'`、`enabled = 1`）与 `discord_apps`（未停用且绑定 Key 未吊销）后，调用 `PATCH {DISCORD_API_BASE}/channels/{discord_channel_id}/messages/{external_message_id}` 更新卡片摘要为终态、移除交互操作按钮并保留深链跳转按钮。
4. **负路径闭环与隐私不变量**：`200` → ack；`404`/`403`（消息已删或 Bot 已移出频道）→ 视为收敛直接 ack 不重试；`429` → 按 `retry_after` 限幅退避重试；`5xx`/10 秒超时 → 指数退避最多 5 次；严格维持 `external_message_id` 永不出现在任何 REST 响应或 WebSocket 帧中。

### 4.4 D4（方案 B + A1 + S1）：Go `runner.Driver` 接缝、D1 `agent` 松绑与 ACP 试点

#### 4.4.1 Go Runner 协议接缝

1. **抽象接口**：在 `internal/runner` 抽取 `Driver` 接口，统一承接能力探测与任务执行两类职责：
   - `Probe(ctx context.Context, cfg config.AgentConfig) (api.AgentCapability, error)`
   - `Execute(ctx context.Context, spec RunSpec, sink EventSink) Result`
2. **拆分 `CLIDriver`**：将现行 1,395 行 `adapters.go` 拆为公共执行器与按 Agent 独立的子适配器文件（`cli_agy.go`、`cli_codex.go`、`cli_claude.go`、`cli_pi.go`、`cli_omp.go`），每个适配器独立解析本家输出协议，消除无类型共享启发式 NDJSON 分发；支持通过 `stdin` 传 Prompt 的 Agent 全部迁离 `argv` 规避 `ARG_MAX` 与进程表暴露。
3. **进程组与防孤儿加固**：在现有 Unix `Setpgid` 基础上补充 Linux `Pdeathsig`（条件编译）与 Windows Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`），并增加守护启动时的孤儿 `ahub-result-*` 临时目录清理。

#### 4.4.2 A1：D1 `agent` 静态枚举松绑（Migration `0014_relax_agent_enum.sql`）

1. **SQLite 原生格式约束**：因 D1 SQLite 默认无内置 `REGEXP`，`0014` 将 `threads`、`runs` 与 `native_events` 三表的静态 `CHECK (agent IN (...))` 替换为 SQLite 原生 `GLOB` 约束：`CHECK (length(agent) BETWEEN 1 AND 32 AND agent = lower(agent) AND agent NOT GLOB '*[^a-z0-9_-]*')`。
2. **级联表保护**：参照 `0009` 迁移范式在 `PRAGMA foreign_keys = OFF` 下安全重建表并保留 `run_events` 与 `run_dependencies` 数据完整性，迁移末尾强制执行 `PRAGMA foreign_key_check`。
3. **应用层白名单准入与前端去硬编码**：控制面创建 `Run` / `Plan` / `Fork` 时，先经 `@ahub/contracts` 严格正则 `^[a-z0-9][a-z0-9_-]{0,31}$` 校验，再对照目标节点已上报的 `capabilities.agents` 列表执行 Fail-Closed 白名单准入；Web 端删除漂移的 `FALLBACK_EFFORTS_BY_AGENT` 与前端重复手写的 `buildRunCliPreview`，完全以节点上报能力为唯一渲染依据。

#### 4.4.3 S1：ACP 协议首批试点边界

1. **作用域限定**：ACP 首批仅作为 `ahub node serve` 受控执行面下的 `ACPDriver`（JSON-RPC over stdio），与 `CLIDriver` 在同一 `runner.Driver` 契约下共存；不改动 `ahub native-emit` 本地旁路 Hook。
2. **单 Agent 试点**：`node.json` 为每个 Agent 增加可选驱动声明（默认 `protocol: "cli"`，试点项可显式配 `protocol: "acp"`）；`ACPDriver` 复用相同的 `BuildSanitizedEnv`、`AHUB_RESULT_FILE` 沙箱隔离、进程组中止与云端 `RunRecord` 8 态生命周期，先选取 1 个原生支持 ACP 的 Agent 完成端到端实测验证后再决定是否横向扩面。

### 4.5 D5（方案 B + F1 + C1）：Web 状态反转矫正、诚实守卫与记录分层

#### 4.5.1 Web 状态与构建矫正

1. **拆解 `App.tsx`**：将认证启动、WS 生命周期与重连水合抽离为 `useHubSession`，将 URL 深链与 Service Worker 导航抽离为 `useUrlSync`；各 workbench 面板（`BoardWorkspace`、`FleetThreadsPane`、`ConversationPane`、`InspectorPane`、`PendingInbox`）直接细粒度订阅自身 Zustand slice，终结 40+ props 透传与全局重渲染。
2. **按需拆包与渲染隔离**：为管理弹窗（Keys / Discord Apps / External Channels / Notify Routes / Browser Notify）与重型视图引入 `React.lazy` 路由/弹窗级代码分割；为 Markdown 消息条目增加 `React.memo` 避免高频按键或流式事件触发全量 Markdown 重解析。
3. **依赖减法**：移除零引用的 `@radix-ui/react-scroll-area`、`@radix-ui/react-separator`、`@dnd-kit/modifiers`；审视仅用于 `<MotionConfig>` 外壳的 `motion`（要么按需使用，要么同步从依赖与 `lint-hygiene.mjs` 中退场）。

#### 4.5.2 守卫去伪存真（F1 + C1）

1. **F1 退役 `.tla` 影子模型**：删除从未由 TLC 执行的 `evals/formal/RunLifecycle.tla`、`RunLifecycle.cfg` 及 3-slot 手抄 Go 影子模型 `evals/formal/statecheck_test.go`；在 `apps/hub-worker` 中建立直击真实 `db.ts`（`node:sqlite` + 真实迁移链）的随机状态机属性测试，覆盖 4+ 节点链与菱形 DAG、终态晚到心跳/完成重放（补齐 `I-2`）、并发认领与级联取消，并执行变异门禁证明其可检出真实 SQL/CAS 缺陷。
2. **C1 拆分 CDP 并接入 CI**：将 7,424 行 [cdp-runtime-eval.mjs](../../evals/web/cdp-runtime-eval.mjs) 拆为共享环境底座与按域分片模块，提供 `--phase=<name>` 选择器；新增 `make eval-ui-smoke`（覆盖登录、主工作台、Board、Runs、Mobile 核心路径，目标 60–90 秒内）接入 `.github/workflows/ci.yml` PR/Push 流水线；全量 Phase 1–6 保留在本地及发版前回归。
3. **补齐实测缺口与诚实命名**：
   - 将 `evals/agent-cli/harness.py --driver contract` 更名为 `cli-contract-replay`，停止在无真实 LLM 参与时宣称 `Pass^3`；修复 `--driver live-cli` 吞错返回退出码 `0` 的缺陷。
   - 补齐 `evals/substrate` 中 `I-2`（终态晚到 heartbeat/complete 重放）、`I-4`（WS 丢包/断连自愈）与 `I-7`（`nodes.active_runs_count` 校验）的真实断言，并与 [07-eval-framework.md](../07-eval-framework.md) 保持逐条一致。
   - 升级 [lint-hygiene.mjs](../../evals/web/lint-hygiene.mjs) 的 `tabular-nums` 检查逻辑，消除硬编码 11 个旧文件的扫描盲区，并移除对未用 `setInterval` 文件的冗余豁免。

#### 4.5.3 架构记录边界分层

1. **现行规范目录（`docs/01`–`07`）**：同步更新 `docs/01`（补全 16 表、Bark/Discord 渠道与 `discord_app` 认证主体）、`docs/06`（对齐 `wrangler.jsonc` 与全部 Secret）、`AGENTS.md` §2 CLI 列表与 `TODO.md`；将 `docs/04` §5 改为指向 `skills/ahub/SKILL.md` 的唯一引用，消除双写。
2. **RFC 与历史档案分层**：将已完整交付的 `RFC-0001` 与 `RFC-0002`（Slice A–C，待 M1 补齐 Slice D）状态更新为 `Implemented`；将 `docs/native-activity-and-browser-notify-plan.md` 与 `docs/agy-remote-rootcause-plan-a.md` 迁出规范根目录归档至 `docs/archive/`（涉及个人本机私有环境的运维细则迁出公仓）；对 `docs/how-agent-hub-works.html` 与 `docs/user-guide.html` 显式标注快照版本基线或迁入归档，避免与现行规范产生真源冲突。

---

## 5. 分波交付路线图与验收门禁（Wave 0 → Wave 4）

每个波次均为独立可验证、可发版的最小完整切片；进入每波次前先按契约先行原则更新对应 `docs/` 与 `docs/schemas/`：

| 波次 | 绑定决策与核心交付 | D1 迁移 / 切流影响 | 完成门禁 |
| --- | --- | --- | --- |
| **Wave 0** | 全部 **P0-1 ~ P0-6** 与 **P1-1 ~ P1-6**；`release.yml` 前置门禁；清理 `tsconfig.tsbuildinfo` 与 150 行死队列消费者 | 无 D1 迁移，完全向后兼容 | 每项 P0/P1 必败回归测试先红后绿；`make test-unit` + `make eval-fast` + `make eval-ui` 全绿 |
| **Wave 1** | **D1-B**（`packages/contracts` + 7/7 Schema 真实输出校验）+ **D5-F1**（退役 `.tla` + 真实 `db.ts` 属性测试）+ **D5-C1**（CDP 拆片 + `eval-ui-smoke` 进 CI）+ `cli-contract-replay` 更名 + `I-2`/`I-4`/`I-7` 补齐 + `docs/` 分层整理 | 无 D1 迁移 | 0 重复 Worker↔Web 契约类型；7/7 Schema 运行时校验通过；状态机属性测试通过变异门禁；PR CI 跑通 `eval-ui-smoke` |
| **Wave 2** | **D2-B**（Worker 垂直切域断环 + Cron 三项兜底 + `v1/v2` 密钥环）+ **D3-B/B2/M1**（单一路由决策引擎 + `0013` 迁移退役 `nodes.default_notify_*` 与 `global_legacy` + RFC-0002 Slice D 异步 Discord 卡片回刷） | **Migration `0013_retire_node_default_notify.sql`**（重建 `nodes` 去外键列；Worker + Assets 原子部署；历史账本只读保留） | `hub-worker` 零循环依赖；`PRAGMA foreign_key_check` 0 异常；已接入节点迁移后路由等价；M1 经 Mock Discord 实测与变异门禁通过 |
| **Wave 3** | **D4-B/A1/S1**（`runner.Driver` 接缝 + 拆分 `CLIDriver` + Prompt 迁 `stdin` + `0014` SQLite `GLOB` 放宽 `agent` 枚举 + 节点能力白名单 + 首个 `ACPDriver` 受控执行面试点 + 进程组防孤儿） | **Migration `0014_relax_agent_enum.sql`**（重建 `threads`/`runs`/`native_events` 并保护子表） | 既有 5 家 CLI 零回退；新 Agent 无需改 D1/Web 即可调度；首个 `ACPDriver` 通过 Substrate 不变量与真机验证 |
| **Wave 4** | **D5-B 前半**（`App.tsx` 拆 `useHubSession`/`useUrlSync` + 组件直订 Zustand + `React.lazy` 拆包 + Markdown `React.memo` + 清理无用前端依赖） | 无 D1 迁移 | 首屏主包显著低于现行 `1.08 MB`；高频按键/WS 帧零全树重渲染；全量 `make eval-ui` 全绿 |

---

## 6. 迁移与回滚风险控制

1. **D1 重建表迁移（`0013` 与 `0014`）安全纪律**：
   - 两份迁移分属 Wave 2 与 Wave 3 独立执行，禁止合并为单次大迁移降低故障面。
   - 远端应用前必须在本地真实 `wrangler d1 migrations apply --local` 完整演练「旧数据填充 → 迁移 → `PRAGMA foreign_key_check` → 业务读写验证」。
   - 远端应用前先通过 D1 导出/时间点恢复确认回退基线；若 `0013` 或 `0014` 应用后业务异常，使用 D1 Time Travel 恢复快照并回滚 Worker 版本。
2. **节点滚动升级兼容性**：
   - Wave 0–1 对现有在线节点完全兼容；
   - Wave 2 移除 `NodeRecord.default_notify_*` 后，旧版 Go CLI 忽略缺失字段零中断；
   - Wave 3 节点能力白名单在节点离线尚未上报新字段时回退到最近一次上报能力，避免离线派单误拒。
3. **审查闭环联动**：Wave 0–4 全部实施并验证闭环后，同步将 [2026-12-01-keel-architecture-health-audit.md](../../reviews/pending/2026-12-01-keel-architecture-health-audit.md) 由 `reviews/pending/` 迁入 `reviews/resolved/`，并更新 `reviews/README.md` 台账与本 RFC 状态为 `Implemented`。
