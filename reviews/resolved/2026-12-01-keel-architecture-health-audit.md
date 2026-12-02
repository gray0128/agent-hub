# `agent-hub` 全仓 Keel 架构健康度与边界审计报告

- **报告 ID**：`REV-20261201-KEEL`
- **审计日期**：2026-12-01
- **审计基准**：`HEAD 92ccaa2`（`v0.3.1` 后 1 个提交；证据窗口 `d540f3a` 至 `92ccaa2`，涵盖 18 天演进周期、约 `99,544` LOC、D1 迁移 `0001`–`0012` 共 16 张表）
- **Keel 工作流**：`Governance`（全仓健康度与边界漂移审计）→ `Decision`（承重结构演进方案比较）
- **当前状态**：**已闭环（Resolved — Local Implementation & Verification Closed; Remote D1 0013/0014 & Release Deploy Pending User Approval）** —— 全部 5 项架构决策、6 项子裁决与 Wave 0–4 本地实施及全量回归门禁均已闭环并迁入 `reviews/resolved/`；远端 D1 `0013`/`0014` 迁移与发版部署待用户显式确认后按 [RFC-0003-architecture-consolidation.md](../../docs/rfcs/RFC-0003-architecture-consolidation.md) §6 执行

> **使用声明**：本文档为架构审查与决策留痕记录，**不直接作为编码或发布实施依据**；开发实施与契约变更须以 [RFC-0003-architecture-consolidation.md](../../docs/rfcs/RFC-0003-architecture-consolidation.md) 及同步更新后的 `docs/01`–`07`、`docs/schemas/*.schema.json` 为准。

---

## 1. 核心诊断结论

`agent-hub` 的**底层承重脊柱（Spine）选型准确且类型纪律极高**：Cloudflare D1 单事实源 + 单全局 Durable Object（`NodeHub`，纯瞬态 WebSocket Hibernation）+ Queue 异步外发 + Go 单外部依赖静态二进制，全仓 `apps/` 与 `evals/` 达成 `0` 处 `as any`、`0` 处 `@ts-ignore`、`0` 处 `eslint-disable`。该底层拓扑健康，**不应推倒重写**。

但在 18 天内从「单向任务派发」高速演进到「受控 Run + DAG 计划 + 跨机协同板 + 原生活动 + 5 套通知路由 + Discord 交互指令台」后，中层结构在五个维度出现明确过载：

1. **巨石化塌缩**：各平面核心编排文件已成千行级热点——Worker [db.ts](../../apps/hub-worker/src/db.ts)（`4,949` 行，混写 8 个域）、[validation.ts](../../apps/hub-worker/src/validation.ts)（`2,798` 行）；Web [App.tsx](../../apps/web/src/App.tsx)（`3,356` 行，集中订阅约 128 个 Zustand selector 后全量 prop-drill）；Eval [cdp-runtime-eval.mjs](../../evals/web/cdp-runtime-eval.mjs)（`7,424` 行单一 `try/finally`）。
2. **四份手写契约漂移**：`docs/schemas/*.schema.json`、Worker、Web、Go 四处手抄类型、正则、Agent 能力表与 CLI 预览逻辑，已产生真实字段与枚举不一致，且 `discord.schema.json` 与 `native-event.schema.json` 零运行时校验。
3. **高危安全边界与负路径缺口**：已实证 6 项 P0 缺陷与 6 组 P1 缺陷，覆盖 `/ws/stream` 内部头注入、`ahub node serve` 违背节点/客户端凭据隔离、纯依赖 `waiting` Run 永久死锁、未清洗模型目录导致 `node.hello` 永久锁死、`finishRun` 零重试、`omp`/`codex resume` 沙箱失效及 CF Access 302 吞错。
4. **Agent 层无协议接缝**：新增 Agent 或落地 [TODO.md](../../TODO.md#L5) 中的 ACP 协议目前硬耦合 22+ 文件、4 个层级（含 D1 `CHECK (agent IN (...))` 表重建与前端硬抄 `buildRunCliPreview`）。
5. **守卫体系存在假安全感与 CI 漏检**：`make eval-agent` 默认是写死的 Python 脚本回放（不调 LLM、不读 `task_prompt`，产出伪 `Pass^3 = 100%`）；`evals/formal/RunLifecycle.tla` 从未由 TLC 执行；高价值的 `cdp-runtime-eval.mjs` 与发布流水线 [release.yml](../../.github/workflows/release.yml) 未纳入自动门禁。

---

## 2. Rot Audit 证据基线

### 2.1 审计范围与不可用数据源

- **已覆盖范围**：`apps/hub-worker/src/*`、`apps/hub-worker/migrations/*`、`apps/web/src/*`、`cmd/ahub/*`、`internal/*`、`docs/*`、`evals/*`、`.github/workflows/*`、`Makefile`、`AGENTS.md`、`README.md`、`TODO.md`。
- **明确不可用源**：生产 Cloudflare Worker 实际错误率与 DLQ 积压量、历史 CI 失败原因统计、工作节点长期运行断连频次。本报告所有结论均以源码、迁移脚本、配置文件与测试逻辑可复现证据为据。

### 2.2 架构健康指标台账

| 指标 | 当前水平与趋势 | 实证证据 | 判定 |
| --- | --- | --- | --- |
| **Suppression / 类型逃逸** | **极优（0 抑制）** | `apps/` 与 `evals/` 检出 `0` 处 `eslint-disable`/`@ts-ignore`/`as any`；仅 `3` 处 `as unknown`（仅 [web-push.ts](../../apps/hub-worker/src/web-push.ts#L439) 1 处用于 WebCrypto ECDH 声明）；Go 零 `nolint`，仅 14 处 OS 条件 `t.Skip`。 | 维持 shrink-only，不折腾 |
| **负对照与守卫新鲜度** | **高危分化** | L1/Worker/Substrate 均执行过变异门禁；但 [harness.py](../../evals/agent-cli/harness.py#L529-L635) 默认回放产出伪 `Pass^3`、`RunLifecycle.tla` 从未跑 TLC、[lint-hygiene.mjs](../../evals/web/lint-hygiene.mjs#L405-L437) 的 `tabular-nums` 仅查 11 个旧文件、[invariants_test.go](../../evals/substrate/invariants_test.go#L688-L999) 中 `I-2`/`I-4`/`I-7` 与 [07-eval-framework.md](../../docs/07-eval-framework.md#L44-L49) 背离。 | 需诚实化改造（D5） |
| **概念与表面膨胀** | **警戒（只增不退）** | 70 个 HTTP/WS 入口、16 张 D1 表（5 次因 SQLite `CHECK` 枚举重建表）、5 套通知路由机制并存；~150 行旧队列消费者零生产者仍在 [notify-queue.ts](../../apps/hub-worker/src/notify-queue.ts#L1449-L1545)；[0001_init.sql](../../apps/hub-worker/migrations/0001_init.sql#L84) 的 `artifact_r2_key` 零读写；Web 存在 3 个零引用依赖、仅包外壳的 `motion` 与 2 个死 API 方法。 | 需明确退场清单（D3 / D5） |
| **重复事实源** | **高危（已漂移）** | 类型与校验四份手写；`codex`/`agy` 兜底 effort 表 Go 与 Web 已不一致（[capabilities.go](../../internal/daemon/capabilities.go#L782-L791) vs [capabilities.ts](../../apps/web/src/lib/capabilities.ts#L16-L19)）；`AGY` 模型别名复制 3 份；`SKILL.md` 手抄进 [04-ahub-cli-and-node-daemon.md](../../docs/04-ahub-cli-and-node-daemon.md#L227-L283)；Bootstrap/Routine 提示词复制 4 份已漂移；Worker 内同类校验与解析助手复制 10+ 处。 | 需收口真源（D1 / D4） |
| **边界与权责背离** | **高危（多处破窗）** | `ahub node serve` 违背凭据隔离；通知绑定漏检 `bound_node_id`；`index.ts` 5 处老路由绕过 `validation.ts` 做裸 `Number(...) -> NaN`；Web 5 个管理面板绕过 Zustand 直调 `apiClient`；`window.__AHUB_EVAL__` 裸露进生产包（[App.tsx](../../apps/web/src/App.tsx#L411-L462)）。 | 需立即止血并收口边界（Wave 0 / D2 / D5） |
| **跨边界循环依赖** | **中危（Worker 已现闭环）** | Go 包 DAG 严格无环；Worker 已出现运行时值循环 `board.ts <-> db.ts` 与类型/值循环 `notify-channels.ts <-> discord.ts`，且 `validation.ts` 反向导入领域/加密模块；`internal/cli/board.go` 直接依赖 `coder/websocket`，`internal/config` 混入具体 Agent 列表。 | 需分域断环（D2 / D4） |
| **派生产物与记录陈旧** | **中高危** | 构建缓存 [tsconfig.tsbuildinfo](../../apps/web/tsconfig.tsbuildinfo) 被 Git 追踪（8 次提交）；[how-agent-hub-works.html](../../docs/how-agent-hub-works.html#L798) 停在 `V0.1.6`、[user-guide.html](../../docs/user-guide.html#L18) 停在 `v0.2.0`；[01-architecture.md](../../docs/01-architecture.md) 停在 Slice 2、[06-roadmap-and-verification.md](../../docs/06-roadmap-and-verification.md) 停在 `v0.1.0`、[TODO.md](../../TODO.md#L7-L9) 仍把已发布 Slice 3 留在 `Doing`；1,163 行本机运维文档 [agy-remote-rootcause-plan-a.md](../../docs/agy-remote-rootcause-plan-a.md) 混在正式规范目录。 | 需记录分层治理（D5） |
| **受治理路径成本** | **中高危** | [cdp-runtime-eval.mjs](../../evals/web/cdp-runtime-eval.mjs) 单脚本 7,424 行无法局部运行且不进 CI；[evals/substrate](../../evals/substrate) 冷启 10 次 `wrangler dev`；[release.yml](../../.github/workflows/release.yml#L12-L72) 零门禁直发。 | 需拆片并纳入 CI（D5） |

---

## 3. 已实证 P0 / P1 缺陷证据清单

### 3.1 P0 缺陷（安全隔离、永久死锁与沙箱失效）

| 编号 | 平面 | 证据位置与根因 | 后果 |
| --- | --- | --- | --- |
| **P0-1** | Worker | [index.ts](../../apps/hub-worker/src/index.ts#L333-L338) 转发 `/ws/stream` 时克隆客户端原始 `request.headers`，仅在 `principal.keyId`/`boundNodeId` 非空时 `set`，未先清除客户端伪造的 `x-ahub-*` 头（[node-hub.ts](../../apps/hub-worker/src/node-hub.ts#L271-L272) 直接读取）。 | 伪造内部头可污染 DO socket tag 或连接归属状态。 |
| **P0-2** | Go CLI | [cli.go](../../internal/cli/cli.go#L1119-L1127) 中 `ahub node serve` 读取 `AHUB_URL` 并调用 `ResolveCredentials`（先读 `AHUB_TOKEN` 与 `~/.config/ahub/credentials`）再回退 `node.json`，违背 [04-ahub-cli-and-node-daemon.md](../../docs/04-ahub-cli-and-node-daemon.md#L37)。 | 节点机一旦执行 `ahub auth login`，守护端即报 `403 FORBIDDEN_SCOPE`。 |
| **P0-3** | Worker | [db.ts](../../apps/hub-worker/src/db.ts#L1482-L1495) 与 [plans.ts](../../apps/hub-worker/src/plans.ts#L183-L195) 分两步检查上游状态与插入 `waiting` 依赖边；若上游在间隙完成（或崩溃未触发 `wakeReadyWaitingDependents`）且 `scheduled_at IS NULL`，[wakeDueWaitingRuns](../../apps/hub-worker/src/db.ts#L3010-L3028) 因过滤 `scheduled_at IS NOT NULL` 永不救援。 | 无定时的 DAG 下游任务永久卡死在 `waiting`。 |
| **P0-4** | Go Daemon | [capabilities.go](../../internal/daemon/capabilities.go#L405-L582) 对本地探测的模型与 effort 未按契约裁剪过滤，而 Worker [validation.ts](../../apps/hub-worker/src/validation.ts#L1554-L1591) 严格拒收；错误目录缓存进 `cachedAgentCaps` 后重连握手（[daemon.go](../../internal/daemon/daemon.go#L282-L318)）持续失败且永不清缓存。 | 本机 CLI 新增未知 effort 或超过 500 模型时，节点重连永久锁死。 |
| **P0-5** | Go Runner | ① [adapters.go](../../internal/runner/adapters.go#L118) 对 `omp` 无条件注入 `--auto-approve`，无视 `run.Sandbox == true`；② [adapters.go](../../internal/runner/adapters.go#L134-L142) 中 `codex exec resume` 分支遗漏 `-s workspace-write` 与 bypass 标志。 | 受控沙箱策略在 `omp` 与 `codex` 续聊回合静默失效。 |
| **P0-6** | Worker | [db.ts](../../apps/hub-worker/src/db.ts#L329-L343)、[notify-channels.ts](../../apps/hub-worker/src/notify-channels.ts#L939-L943)、[notify-queue.ts](../../apps/hub-worker/src/notify-queue.ts#L141-L240) 仅检查 `allowed_nodes_json`，漏查 `client` Key 的 `bound_node_id`。 | 仅限节点 A 的受限 `client` Key 可被绑定或路由接收节点 B 的通知。 |

### 3.2 P1 缺陷（丢数据、假状态、性能退化与跨平台故障）

| 编号 | 平面 | 证据位置与根因 | 后果 |
| --- | --- | --- | --- |
| **P1-1** | Go Daemon | [finishRun](../../internal/daemon/daemon.go#L677-L680) 零重试；重连 `backoff`（[daemon.go](../../internal/daemon/daemon.go#L106-L156)）建连成功后永不重置。 | 结束瞬间网络抖动直接丢失结果与 `output_md`；5 次断连后永久卡 30 秒重连延迟。 |
| **P1-2** | Worker | [cancelRun](../../apps/hub-worker/src/db.ts#L3663-L3665) 在 `cancelledRuns.length === 0` 时追加 `target`，使 [discord-interactions.ts](../../apps/hub-worker/src/discord-interactions.ts#L585-L590) 的过期卡片判断成为死代码；`ack` 亦忽略 `ackedCount === 0`。 | Discord 点击已完成任务的旧取消按钮会被误改为「已取消」。 |
| **P1-3** | Worker | [renewNodePingLeases](../../apps/hub-worker/src/db.ts#L1832-L1834) 未校验 `lease_owner`；`DELETE /keys/:id`（[index.ts](../../apps/hub-worker/src/index.ts#L887-L895)）未判断 `scope === "node"` 即把 `bound_node_id` 传给 `/internal/revoke-key`；`PATCH /keys/:id` 不踢活跃 `/ws/stream`。 | 旧连接误续新租约；撤销 `client` Key 可误杀节点在线态；缩权后活跃长连接继续收帧。 |
| **P1-4** | Worker | 5 处老路由未校验数字查询参数导致 `NaN` 入 SQL；[reorderQueuedRuns](../../apps/hub-worker/src/db.ts#L3823-L3832) 部分提交后抛 409；[answerBoardQuestion](../../apps/hub-worker/src/board.ts#L1193-L1283) 两步非原子写可卡死问题；Hub 注入 `run_events` `seq=1` 吞掉节点首帧；Bark/Discord/Webhook 出站 `fetch` 缺超时；批量 `redeliver` 漏传 `bypass_coalesce`；`skipped` 原生投递可被在途消费者覆写为 `sent`。 | SQL 边界异常、半提交不一致、事件丢首帧、单慢端点阻塞整批队列、重推被静默跳过。 |
| **P1-5** | Web | 初始 REST 拉 200 条 Run 后被 WS `snapshot`（100 条）截断且重连触发 6–8 次 REST 风暴（[App.tsx](../../apps/web/src/App.tsx#L713-L849)）；[api-client.ts](../../apps/web/src/lib/api-client.ts#L69-L95) 吞掉 CF Access 302/HTML 响应成 `{}`；`hasSession` 在失效 Token 时仍为 `true`（[App.tsx](../../apps/web/src/App.tsx#L394)）；Token 切换建冗余 WS；线程拖拽无回滚；`window.__AHUB_EVAL__` 裸露于生产包。 | 列表闪跳丢项、Access 过期不提示重登、无效 Token 持续发 401、生产页暴露全量 Store。 |
| **P1-6** | Go Runner / Win | [probeRemoteControlURL](../../internal/runner/adapters.go#L530) 未限定 `run.Agent == "agy"`；`StructuredResult` 绕过节点出站前脱敏（[daemon.go](../../internal/daemon/daemon.go#L673)）；`rawStderrLines` 无上限且持锁写 WS；Windows [env.go](../../internal/runner/env.go#L11-L27) 大小写敏感误删 `Path`/`SystemRoot`/`ComSpec`、[shim_windows.go](../../internal/service/shim_windows.go#L68-L73) 0 秒强杀子进程；`ahub threads -q` 缺 `"-q"` 映射且 `--json` 参数错误时 stdout 为空。 | 非 `agy` 代理误跑远控探针；Windows 节点难以正常拉起子进程；大 stderr 撑爆守护内存。 |

---

## 4. 五大架构议题选项对比与签收结果

全部 5 项承重架构议题均已完成多方案比较，并由决策权人于 2026-12-01 最终拍板（详见 [RFC-0003-architecture-consolidation.md](../../docs/rfcs/RFC-0003-architecture-consolidation.md) 正式设计正文）：

| 议题 | 候选方案对比 | 最终裁决 |
| --- | --- | --- |
| **D1 契约事实源** | A. 维持四份手写仅补单测；B. 零运行时依赖共享 TS 包 `packages/contracts` + 7/7 Schema 真实输出门禁；C. 全量 OpenAPI/Schema Codegen | **方案 B** |
| **D2 Worker 分域与状态闭环** | A. 仅修 Bug 不拆巨石；B. 保留「D1 单真源 + 单全局 DO」拓扑，按域垂直切片断环 + Cron 三项兜底 + `v1/v2` 密钥环；C. 按节点分片多 DO + DO SQLite 热态 | **方案 B** |
| **D3 通知平面收口与退场** | A. 仅修 Bug 删死代码；B. 退场 `global_legacy` 与 150L 死消费者 + 单一决策引擎（子项 B1 保留 `node_default` vs B2 迁移退役；M1 落地 Discord 卡片回刷 vs M2 删 `external_message_id`）；C. Web Push 强并入 `notification_channels` | **方案 B + B2 + M1** |
| **D4 Go 接缝与 ACP 演进** | A. `adapters.go` 内硬加 `case "acp"`；B. 抽离 `runner.Driver` 协议接缝 + 能力驱动注册表（子项 A1 D1 `agent` 放宽为格式约束+节点白名单 vs A2 保留静态 5 值；S1 ACP 限受控执行面单 Agent 试点 vs S2 同步重构 `native-emit`）；C. 废弃 CLI 全面切 ACP | **方案 B + A1 + S1** |
| **D5 Web 矫正、诚实守卫与记录治理** | A. 仅修 Web P0 与同步文档；B. 去中心化 Zustand + `React.lazy` + 诚实守卫 + 记录分层（子项 F1 退役 `.tla` 改用直击真实 `db.ts` 属性测试 vs F2 CI 装 Java+TLC；C1 拆片 `eval-ui-smoke` 进 PR/Push CI vs C2 仅补单测） | **方案 B + F1 + C1** |

---

## 5. 明确不重构清单（Justified No-Action）

以下架构设计经源码与实测验证稳健，**明确维持现状**：

1. Cloudflare 组件职责划分：D1 唯一持久事实源 + 单全局 `NodeHub` DO 纯瞬态 Hibernation WS 信令 + Queue 专职异步外发。
2. D1 原子 SQLite CAS 调度与并发计数（[db.ts](../../apps/hub-worker/src/db.ts#L1762-L1788)）。
3. Go 单外部依赖（`coder/websocket`）静态二进制、`AHUB_RESULT_FILE` TOCTOU 防护、[stream_reader.go](../../internal/runner/stream_reader.go) 2 MB 有界读取、`AhubDaemon.app` 固定 CDHash TCC 包装与原子自更新。
4. `workerd` 零运行时依赖基础设施：[web-push.ts](../../apps/hub-worker/src/web-push.ts)、[redact.ts](../../apps/hub-worker/src/redact.ts)、[ulid.ts](../../apps/hub-worker/src/ulid.ts)、[plans.ts](../../apps/hub-worker/src/plans.ts) 及 [json-schema-subset.ts](../../apps/hub-worker/src/json-schema-subset.ts) 静态 ReDoS 分析器。
5. Web 零回源 [sw.js](../../apps/web/public/sw.js)、多标签通知去重及 [lint-hygiene.mjs](../../evals/web/lint-hygiene.mjs) 31 包精确依赖白名单。

---

## 6. 转化与闭环检查清单（迁入 `resolved/` 门禁）

本报告全部内容完成以下闭环后，方可从 `reviews/pending/` 迁入 `reviews/resolved/`：

- [x] 审计结论与 5 项承重决策全部转化为正式架构提案 [RFC-0003-architecture-consolidation.md](../../docs/rfcs/RFC-0003-architecture-consolidation.md)
- [x] **Wave 0**：全部 P0-1 ~ P0-6、P1-1 ~ P1-6、`release.yml` 门禁、`tsbuildinfo` 清理与 150 行死队列消费者清除完成并通过回归验证（`make test-unit` Go 全包 + Worker `135/135` + Web `28/28` 全绿，`git ls-files '*tsbuildinfo*'` 为空）
- [x] **Wave 1**：D1-B（`@ahub/contracts` + `7/7` Schema 真实运行时校验 `175` 例）、D5-F1（退役 `.tla` + 真实 `db.ts` 属性测试）、D5-C1（模块化 `evals/web/cdp/` + `make eval-ui-smoke` `13.74s` 接入 CI）、`cli-contract-replay` 诚实更名（`make eval-agent` `E-01`–`E-15` `3/3` `100%`）、`I-2`/`I-4`/`I-7` 真实不变量补齐及 `docs/` 记录分层闭环
- [x] **Wave 2**：D2-B（`apps/hub-worker/src/domains/` 9 域垂直切片零循环依赖 + Cron 三项兜底 + `v1`/`v2` 密钥环）与 D3-B/B2/M1（`planNotificationDeliveries` 单一决策引擎 + `0013_retire_node_default_notify.sql` 退役 `nodes.default_notify_*` 与 `global_legacy` + RFC-0002 Slice D 异步 Discord 卡片回刷 `I-20`）闭环（`PRAGMA foreign_key_check` `0` 异常）
- [x] **Wave 3**：D4-B/A1/S1（`internal/runner` `Driver` 接缝 + 拆分 `CLIDriver` 与 Prompt 迁 `stdin` + `0014_relax_agent_enum.sql` SQLite `GLOB` 放宽 `agent` 枚举与节点能力白名单 + 首个受控执行面 `ACPDriver` 试点 + 进程组防孤儿）闭环（`TestInvariant_Wave3_CustomAgentAndACPPilot` `5/5` 与 `make build-cross` 5 平台 `CGO_ENABLED=0` 静态产物全绿）
- [x] **Wave 4**：D5-B（`App.tsx` 由 `3,339` 行收敛至 `141` 行并抽离 `useHubSession`/`useUrlSync`、面板细粒度直订 Zustand、`React.lazy` 拆包使清洁生产入口包 `index-CLzHS6Xh.js` 降至 `356.93 kB` / gzip `105.43 kB` 且 `0` 处 `__AHUB_EVAL__`、Markdown `React.memo` 渲染隔离及移除 4 个无用/外壳依赖）闭环（`lint-hygiene` 58 文件全绿、`make eval-ui-smoke` `13.74s`、`make eval-ui` 全 10 阶段 CDP `156.8s` 全绿：`UI==D1`、ring-buffer=`500`、CLS=`0`、mobile overflow=`0`）
