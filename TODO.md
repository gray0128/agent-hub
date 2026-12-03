# TODO

## Todo

- [ ] `RFC-0004 Wave A0`（[RFC-0004 §3.1](./docs/rfcs/RFC-0004-ablation-driven-simplification.md#31-wave-a0真机高频噪声止血与渲染缺陷修复)）：修复 `ahub native-emit` 对 `agy` 子代理过滤的 `LastUserInput == ""` 短路、Web Markdown `file://` / 空 `href` 降级为内联 `<code>` 与交接摘要链接边界截断、静默处理原生活动默认仅归档 `NO_MATCHING_CHANNELS` 及前端构建版本漂移轻提示
- [ ] `RFC-0004 Wave A2`（[RFC-0004 §3.3](./docs/rfcs/RFC-0004-ablation-driven-simplification.md#33-wave-a2tier-0-快速门禁盲区修补与-go-cli-共享参数解耦)）：补齐 `internal/daemon` 回环 WS 握手补领（`M2`）与 `hub.wake` 唤醒（`M1`）单测、独立 `internal/runner/procgroup_test.go`（`M7a`），并将跨子命令共享标志辅助函数抽离至 `internal/cli/flags.go`
- [ ] `RFC-0004 Wave A3`（[RFC-0004 §3.4](./docs/rfcs/RFC-0004-ablation-driven-simplification.md#34-wave-a3配套-skillmd-渐进披露与编排-token-税压降)）：将 `skills/ahub/SKILL.md` 压至 `<= 2,500 B`，低频 `board`/`plan`/`retry`/`--result-schema` 细则下沉至 `skills/ahub/references/coordination-and-dag.md`，同步 `go:embed`、`ahub skill install`、`/skill/references/:name` 与 Plane 2 沙箱挂载
- [ ] `RFC-0004 Wave A1`（[RFC-0004 §3.2](./docs/rfcs/RFC-0004-ablation-driven-simplification.md#32-wave-a1web-信息架构重心复位按需水合与跨栏去重)）：Web 首屏默认切回 `runs`（Execution & Activity-First）、`BoardWorkspace` 懒加载与 `/api/v1/board/*` 按需水合、`PendingInbox` 收敛为顶栏按需抽屉、`原生活动` 右栏自动避让、左栏节点目录默认折叠与跨栏同屏去重
- [ ] `RFC-0004 Gate B1`（`2027-01-02` 到期复盘，[RFC-0004 §3.5](./docs/rfcs/RFC-0004-ablation-driven-simplification.md#35-gate-b1低频扩展域功能冻结与-30-天实证留存门禁2027-01-02)）：冻结 `Board`、`Plans/DAG`、`Result Schema` 功能扩张与 `ACPDriver` 单试点范围；`2027-01-02` 复盘 30 天自然非测试业务采用量，低于 `< 5` 条阈值时启动 `json-schema-subset.ts` 与弃用列（`artifact_r2_key`、`remote_control_url`）退场提案

## Doing

（当前无本地进行中编码事项；[RFC-0004](./docs/rfcs/RFC-0004-ablation-driven-simplification.md) 及 `docs/01`–`07` 正式契约已完成同步转化，待按 Wave A0 → A2 → A3 → A1 分步实施）

## Done

- [x] `v0.4.0` 与评测底座防自欺治理 Wave E0–E3（`5d48d55`..`4f86844`）：完成远端 D1 `0013` / `0014` 迁移与生产发布、落地双通道 `evals/` 不可变守卫与 `eval-selftest`、统一严格 `sqlite-d1` 迁移链属性测试并退役平行 Mock DB、`dist-eval` 构建隔离与全站完整 `YYYY-MM-DD HH:mm:ss` 时间戳

- [x] `RFC-0003 Wave 4`（本地完成，[RFC-0003](./docs/rfcs/RFC-0003-architecture-consolidation.md) §4.5.1）：拆解 Web `App.tsx`（`3,339` → `141` 行）为 `useHubSession`/`useUrlSync`、面板细粒度直订 Zustand、`React.lazy` 按需拆包（清洁生产入口包 `index-CLzHS6Xh.js` `356.93 kB` / gzip `105.43 kB`，`0` 处 `__AHUB_EVAL__`）、Markdown `React.memo` 渲染隔离及移除 `@radix-ui/react-scroll-area`/`@radix-ui/react-separator`/`@dnd-kit/modifiers`/`motion`，全量 `make eval-ui-smoke`（`13.74s`）与 10 阶段 `make eval-ui`（`156.8s`）全绿

- [x] `RFC-0003 Wave 3`（本地完成，[RFC-0003](./docs/rfcs/RFC-0003-architecture-consolidation.md) §4.4）：Go `runner.Driver` 协议接缝、拆分 `CLIDriver` 与 Prompt 迁 `stdin`、[0014_relax_agent_enum.sql](./apps/hub-worker/migrations/0014_relax_agent_enum.sql) SQLite `GLOB` 松绑 `agent` 枚举与节点能力白名单、首个受控执行面 `ACPDriver`（ACP 协议）试点与进程组防孤儿加固（`TestInvariant_Wave3_CustomAgentAndACPPilot` 与 5 平台 `make build-cross` 全绿；远端 D1 `0014` 待发版确认后应用）

- [x] `RFC-0003 Wave 2`（本地完成，[RFC-0003](./docs/rfcs/RFC-0003-architecture-consolidation.md) §4.2 / §4.3）：Worker 按限界上下文垂直切域断环（`apps/hub-worker/src/domains/` 9 域零环）、Cron 三项兜底、`webhook-crypto` `v1`/`v2` 密钥轮换、`planNotificationDeliveries` 单一路由决策引擎、[0013_retire_node_default_notify.sql](./apps/hub-worker/migrations/0013_retire_node_default_notify.sql) 退役 `nodes.default_notify_*` 与 `global_legacy`，以及 `RFC-0002 Slice D`（M1）跨入口 Discord 卡片异步反向刷新（远端 D1 `0013` 待发版确认后应用）

- [x] `RFC-0003 Wave 1`（本地完成，[RFC-0003](./docs/rfcs/RFC-0003-architecture-consolidation.md) §4.1 / §4.5.2 / §4.5.3）：共享 `@ahub/contracts`（`packages/contracts`）+ `7/7` 运行时 JSON Schema Ajv 门禁、退役 `.tla` 改用真实 `db.ts` 随机状态机属性测试、模块化 `evals/web/cdp/` + `make eval-ui-smoke` 接入 PR/Push CI、`cli-contract-replay` 诚实命名与真实 `I-2`/`I-4`/`I-7`、升级 `lint-hygiene.mjs` 及 `docs/` 架构记录分层

- [x] `RFC-0003 Wave 0`（本地完成，[RFC-0003](./docs/rfcs/RFC-0003-architecture-consolidation.md) §3）：全部 P0/P1 安全边界与负路径止血（无 D1 迁移）、`release.yml` 发布前置门禁、清理 `tsconfig.tsbuildinfo` 与 150 行零生产者旧队列消费者

- [x] `v0.3.1`（`21df72b`）：优化 Discord `/ahub run` 工作区按活跃置顶自动补全、外部通知与 `/ahub status` 按载体分流正文（Discord Embed 升至 3500 字符并可读化 GFM 表格与去路径 `file://`），以及统一提取首段有效摘要

- [x] `v0.3.0` / `RFC-0002 Slice A–C`（`d0eebb0` / `925b3af` / `886cefd`，[RFC-0002](./docs/rfcs/RFC-0002-discord-interactions.md)）：交付 Worker 原生 Discord Interactions 移动指令台（[0012_discord_apps.sql](./apps/hub-worker/migrations/0012_discord_apps.sql)、每 Bot 独立入站 Ed25519 验签与非空白名单 Fail-Closed、`AuthPrincipal.kind = "discord_app"`、Bot Token AES-GCM 加密、`run`/`cancel` 二次确认与防重、`discord_transport = "bot"` 交互卡片、Web Bot 管理与 Phase 4e CDP 门禁；Slice D 归入 `RFC-0003 Wave 2` M1）

- [x] `0011` 外部通知渠道与设备+项目路由（`df22f36` / `121322b`）：收敛节点默认 Bot 事件为 4 项受控任务事件，上线自建 Bark Server v2 / Discord Incoming Webhook 外部渠道与按设备+项目粒度的 `notification_routes` 路由规则（[0011_notify_channels_and_routes.sql](./apps/hub-worker/migrations/0011_notify_channels_and_routes.sql)）

- [x] `v0.2.0` / `RFC-0001 Slice 3`（`c8bf4bf`，PR `#5`，[Issue #4](https://github.com/gray0128/agent-hub/issues/4)）：交付受控任务 `labels` 筛选与可选结构化产物校验（[0010_labels_and_structured_result.sql](./apps/hub-worker/migrations/0010_labels_and_structured_result.sql)、无 `eval` 受限 Draft 2020-12 校验器 `json-schema-subset.ts`、`AHUB_RESULT_FILE` 隔离注入与清理、`RESULT_SCHEMA_MISMATCH` 保留 `output_md`、`ahub run --label --result-schema` / `ahub runs --label` / `ahub result --data`、Web 标签筛选与结构化结果视图及 `I-16`–`I-17` / `E-15` / Phase 4d / `MG-6`–`MG-7`）

- [x] `RFC-0001 Slice 2`（`c202358`，PR `#3`，[Issue #2](https://github.com/gray0128/agent-hub/issues/2)）：交付受控 `Run` `waiting` 8 态 DAG 生命周期（[0009_waiting_dag_and_schedule.sql](./apps/hub-worker/migrations/0009_waiting_dag_and_schedule.sql)、`run_dependencies`、`POST /api/v1/plans`、定时唤醒 `scheduled_at`、`POST /api/v1/runs/:id/retry` 终态不可变与下游重绑、`board_topic_id` 终态自动 `handoff` 回写、Go CLI `ahub plan` / `ahub retry` / `ahub run --after/--in/--topic/--as`、Web 控制台 DAG `lineage` / Retry / Board-Run 桥接与 `I-12`–`I-15` / `E-12`–`E-14` / `RunLifecycle.tla`）

- [x] `RFC-0001 Slice 1b`（`912ed81`）：交付 Web 协同板四栏 `@dnd-kit` 看板（`todo`/`in_progress`/`blocked`/`done` 跨栏拖拽、列内排序与乐观回滚）、「近期主题」快速跳转与键盘快捷键面板

- [x] `RFC-0001 Slice 1a`（`9736292`）：交付跨机协同板（[0008_board_coordination_and_questions.sql](./apps/hub-worker/migrations/0008_board_coordination_and_questions.sql)、`board_topics` / `board_messages` / `board_events`、阻塞式问答 `ahub board` CLI、`--as <profile>` 归属标识、`error.next` 恢复建议、Board-First 三工作区控制台与统一「收件箱」）

- [x] `c8cb336`：上线「汇流派发枢（Mux Chevron Hub）」SVG 品牌图标与全平台 PWA 图标体系（零外部依赖 Chrome CDP 单源生成脚本 `apps/web/scripts/generate-icons.mjs` 与主题自适应 `BrandMark.tsx`）

- [x] `v0.1.8`（`6dfca57`）：治理原生通知高频噪声与合并防抖（[0007_node_default_notify_events.sql](./apps/hub-worker/migrations/0007_node_default_notify_events.sql)、`agy`/`claude`/`grok` 子代理事件过滤、`nodes.default_notify_events` 精细筛选与 `60s` 静默聚合 / `300s` 同会话冷却）

- [x] 优化 `agent-hub` Web 页面的移动端体验（补齐 `viewport-fit=cover` 与四向安全区适配、`Input`/`Textarea` 移动端 `>= 16px` 防 iOS 缩放与标识符输入属性、顶栏连接指示点/右抽屉态势角标/窄屏更多菜单、左抽屉禁用工作区拖拽并修复分叉与队列跳转抽屉收起闭环、右抽屉 5-Tab 单行横向滚动与自动定位、全量高频按钮与弹窗控件 `>= 44px` 触控热区、`MouseSensor` + `TouchSensor` 防滚动误触、Markdown 宽表局部横向滚动容器与阅读态 Composer 一键收折，同步更新 [05-web-frontend-spec.md](./docs/05-web-frontend-spec.md)、[lint-hygiene.mjs](./evals/web/lint-hygiene.mjs) 与 [cdp-runtime-eval.mjs](./evals/web/cdp-runtime-eval.mjs) 移动端评测与变异门禁）

- [x] `v0.1.7`（`71ee56a`）：交付独立「原生活动」账本与零依赖标准 Web Push 通知渠道（新增 [0006_native_activity_and_web_push.sql](./apps/hub-worker/migrations/0006_native_activity_and_web_push.sql)、`progress` 事件类型与 30 天 Cron 清理、只读 `ahub activity` CLI、统一多渠道投递明细账本 `notification_deliveries` 及单通道重推、RFC 8291/8292 [web-push.ts](./apps/hub-worker/src/web-push.ts)、零回源 [sw.js](./apps/web/public/sw.js) / [manifest.webmanifest](./apps/web/public/manifest.webmanifest) 与三栏「原生活动」视图 [NativeActivityPane.tsx](./apps/web/src/components/workbench/NativeActivityPane.tsx) / [BrowserNotifyDialog.tsx](./apps/web/src/components/workbench/BrowserNotifyDialog.tsx)）

- [x] `v0.1.6`（`e573ce4`）：扩展 `ahub native-emit` 支持 `grok` 与 `omp` 官方 Hook、`idle_prompt` 过滤及 `agy` `ask_question` 交互提问识别（[0005_native_events_allow_grok.sql](./apps/hub-worker/migrations/0005_native_events_allow_grok.sql)）

- [x] 交付节点绑定默认 Grok Bot 通知通道与 Agent 原生事件实时推送（新增 [0004_node_default_notify_and_native_events.sql](./apps/hub-worker/migrations/0004_node_default_notify_and_native_events.sql)、`POST /api/v1/nodes/:id/native-events`、`ahub native-emit` 的 `claude`/`codex`/`agy`/`pi` 官方 Hook 适配器；实现 `admin` 与 `client` 作用域隔离通知路由、`client` 节点元数据最小权限裁剪、凭据隔离及 Web 节点默认通道绑定与吊销实时失效徽章，通过 Mutation Gate 1/2、`make eval-fast` 与 `make eval-ui` Chromium CDP 实测）

- [x] 优化配套 skills 与控面边界，使 Grok Bot 在 `ahub run` 派发阶段即向用户脱敏展示下发指令正文、结束回调不拉取原始未脱敏 `prompt`，并在控制面 REST/WS/CLI 统一脱敏与限长（更新 [skills/ahub/SKILL.md](./skills/ahub/SKILL.md)、[client-bootstrap.md](./apps/hub-worker/src/client-bootstrap.md)、[OnboardingKeysDialogs.tsx](./apps/web/src/components/workbench/OnboardingKeysDialogs.tsx) 与 [README.md](./README.md)；扩展 [run-record.schema.json](./docs/schemas/run-record.schema.json) 与 `docs/02`–`05` 契约；收敛对称的 [redact.ts](./apps/hub-worker/src/redact.ts)（<=250 行）与 [redact.go](./internal/redact/redact.go)（<=250 行），保持 `POST /api/v1/nodes/:id/claim` 明文执行与 `$VAR` 占位符保留，通过 `make test-unit`、`make eval-fast`、`make eval-ui` 与 `make eval-agent` 验证）

- [x] 重构 Web 左侧「节点与会话」面板（[apps/web/src/components/workbench/FleetThreadsPane.tsx](./apps/web/src/components/workbench/FleetThreadsPane.tsx)）：将上下分栏改为「会话」与「节点」双标签页切换模式（默认「会话」并保留拖拽排序、置顶、分叉及 `tab` 选择器隔离），「节点」页全高展示在线状态/并发/可用 Agent 与一键全部收起/展开控制，并支持按节点独立收起/展开工作目录列表；同步更新 [docs/05-web-frontend-spec.md](./docs/05-web-frontend-spec.md) 与 [evals/web/cdp-runtime-eval.mjs](./evals/web/cdp-runtime-eval.mjs) 评测断言并通过 Mutation Gate 与 Chromium CDP 实测

- [x] 使 Web 任务中心的 Agent、模型与推理强度选项同所选 `node` 节点的本地真实配置保持一致（扩展 `docs/02`–`docs/05` 与 Schema `ultra`/`auto` 枚举及结构化 `capabilities.agents`；实现守护端 `internal/daemon/capabilities.go` 4s 限时非阻塞异步探测与脱敏目录缓存；补齐 `codex` `-c model_reasoning_effort`、`agy` 基础型号/独立 `orchestrator` 映射与 Web `node -> agent -> model -> effort` 四级联动；通过 Mutation Gate 1/2、`make eval-fast` 与 `make eval-ui` Chromium CDP 实测）

- [x] 修复 `agy` 会话默认落入 `CLI Project`（`default-cli-project`）导致归类错位与项目级权限失效的问题（交付 [internal/runner/agy_project.go](./internal/runner/agy_project.go) `ResolveAgyProjectID`、在 [internal/runner/adapters.go](./internal/runner/adapters.go) `BuildCommandSpec` 自动注入 `--project <project_id>`、[internal/runner/agy_project_test.go](./internal/runner/agy_project_test.go)、更新 `docs/04-ahub-cli-and-node-daemon.md` §4.2，并完成 Mutation Gate 与本机真实 `agy` `project_id` 实测）

- [x] Web 任务中心桌面端 UI/UX 审查与优化：补齐下发任务完整 CLI 命令预览/复制与通知通道配置及状态徽章；重构「节点控制 -> 已上报工作区」完整路径展示、关键词筛选、一键复制路径与直接派发；修复 `.ahub-markdown` 排版、多工作区折叠、结构化过程事件展开与 WebSocket 状态单调合并（[apps/web](./apps/web)）
- [x] 交付 Grok Bot 与纯调用端一句话自举指南及产品化接入改造（新增公开端点 `GET /dl/client-bootstrap.md`、Go CLI `ahub auth login --token-stdin` 与脱敏 `ahub auth status [--verify]`、同机多 Bot `AHUB_CONFIG_DIR` 隔离规范、Web「接入 Bot / Skill」与 `client` Key 自举词/Routine 回调词一键生成，以及 `docs/03`–`05` 与 `README.md` 文档同步，通过 Mutation Gate、`make eval-fast` 与 `make eval-ui` 实测）
- [x] 将节点上的安装/更新过程包装成一段可直接丢给 Agent 完成的自举 Prompt（交付 `GET /dl/bootstrap.md` 自举指南、`ahub node init` / `ahub node status` 幂等脱敏原语、Linux 服务升级重启与 macOS 隔离属性清理、Web「接入节点」弹窗修复与 Prompt 复制，以及 [README.md](./README.md) 入口文档更新）
- [x] 多 Bot 独立加密 Webhook 投递与 `client` API Key 节点亲和绑定（`0002_multi_bot_webhooks.sql`、AES-256-GCM 密文存储、队列按触发 Key 路由）
- [x] Cloudflare Access 单域名零口令鉴权（同源 `CF_Authorization` Cookie 自动提取、RS256 JWKS 验签、非幂等请求与 WebSocket 升级跨站防护、前端 `/api/v1/auth/me` 自动探活）
- [x] macOS `AhubDaemon.app` 固定签名（CDHash）TCC 宿主包装、`SIGHUP` 优雅排空热重载，以及 `ahub node serve` 握手/心跳/工作区扫描防假死自愈机制
