# 06 实施路线图、部署配置与验收矩阵

本文档定义 `agent-hub` 在 Cloudflare（示例域名 `ahub.bobocai.win`，可通过 `AHUB_URL` 覆盖）上的现行部署配置、运行时机密清单、成本配额边界、演进里程碑（含已交付的 [RFC-0003](rfcs/RFC-0003-architecture-consolidation.md) Wave 0–4、现行生效的 [RFC-0004](rfcs/RFC-0004-ablation-driven-simplification.md) Wave A0–A3 / Gate B1，以及已完成上线验收的独立伴生应用 [RFC-0005](rfcs/RFC-0005-discord-online-assistant-bot.md)）以及 CI 与发布验收矩阵。

## 1. `wrangler.jsonc` 部署配置与运行时机密

控制面 [apps/hub-worker/wrangler.jsonc](../apps/hub-worker/wrangler.jsonc) 采用单一 Worker 托管模式，同时承载 REST API、Discord Interactions 入站、Durable Object `NodeHub`、Queue Consumer、Cron Trigger 以及 Web 前端静态资源（D1 迁移链 `0001`–`0014`，共 16 张核心表）：

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "agent-hub",
  "main": "src/index.ts",
  "compatibility_date": "2025-11-01",
  "compatibility_flags": ["nodejs_compat"],
  "routes": [
    {
      "pattern": "ahub.bobocai.win",
      "zone_name": "bobocai.win",
      "custom_domain": true
    }
  ],
  "assets": {
    "directory": "../web/dist",
    "binding": "ASSETS",
    "not_found_handling": "single-page-application",
    "run_worker_first": ["/api/*", "/ws/*", "/dl/*", "/skill/*"]
  },
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "agent-hub-db",
      "database_id": "<YOUR_D1_DATABASE_ID>",
      "migrations_dir": "migrations"
    }
  ],
  "durable_objects": {
    "bindings": [
      {
        "name": "NODE_HUB",
        "class_name": "NodeHub"
      }
    ]
  },
  "migrations": [
    {
      "tag": "v1",
      "new_sqlite_classes": ["NodeHub"]
    }
  ],
  "queues": {
    "producers": [
      {
        "binding": "NOTIFY_QUEUE",
        "queue": "ahub-outbound-notify"
      }
    ],
    "consumers": [
      {
        "queue": "ahub-outbound-notify",
        "max_batch_size": 10,
        "max_batch_timeout": 5,
        "max_retries": 5,
        "dead_letter_queue": "ahub-outbound-notify-dlq"
      }
    ]
  },
  "triggers": {
    "crons": ["* * * * *"]
  },
  "rules": [
    {
      "type": "Text",
      "globs": ["**/*.md", "**/*.sh"],
      "fallthrough": false
    }
  ],
  "vars": {
    "HUB_PUBLIC_URL": "https://ahub.bobocai.win",
    "DEFAULT_MAX_DEPTH": "1",
    "LEASE_TTL_SECONDS": "90",
    "NATIVE_NOTIFY_QUIET_SEC": "60",
    "NATIVE_NOTIFY_COOLDOWN_SEC": "300",
    "RELEASE_BASE_URL": "https://github.com/gray0128/agent-hub/releases/latest/download"
  }
}
```

### 可选非机密环境变量（按需通过 `vars` 或本地 `--var` 注入）

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `NATIVE_EVENTS_RETENTION_DAYS` | `30` | Cron 滚动清理 `native_events` 留存天数 |
| `BOARD_EVENTS_RETENTION_DAYS` | `90` | Cron 滚动清理 `board_events` 留存天数（保留 `board_topics` 与 `board_messages` 实体） |
| `DISCORD_API_BASE` | `https://discord.com/api/v10` | Discord REST 基地址；本地评测通过 `wrangler --var` 指向 Mock Discord 服务 |
| `ALLOW_LOOPBACK_PUSH_FOR_TEST` | 未设置 | 仅本地自动化评测置为 `"true"` 放行回环 Push 网关，生产环境严禁配置 |

### 敏感机密注入（严禁写入 `wrangler.jsonc`）

通过 `wrangler secret put` 注入运行时机密（字段名以 [apps/hub-worker/src/types.ts](../apps/hub-worker/src/types.ts) `Env` 为准）：

| Secret 名称 | 必填性 | 用途与缺失时降级行为 |
| --- | --- | --- |
| `CF_ACCESS_TEAM_DOMAIN`、`CF_ACCESS_AUD` | 生产必填 | 校验 Cloudflare Access `Cf-Access-Jwt-Assertion` / `CF_Authorization` Cookie（RS256 JWKS、`exp` 与受众）；未配置时仅允许 Bearer Token 鉴权 |
| `BOOTSTRAP_ADMIN_TOKEN_SHA256` | 初始化必填 | 首个 `admin` 凭证的 64 位小写十六进制 SHA-256 摘要，用于冷启动签发首批受管 `api_keys` |
| `WEBHOOK_ENCRYPTION_KEY` | **生产必填** | AES-256-GCM 主加密密钥（双版本密钥环），统一加密 `api_keys.notify_webhook_ciphertext`、`notification_channels.config_ciphertext`（Bark / Discord）、`web_push_subscriptions.subscription_ciphertext` 与 `discord_apps.bot_token_ciphertext`；所有新写入以本密钥生成 `v2:` 密文，读取兼容 `v1:` 与 `v2:`；缺失时无法写入或解密外部通道，Discord 管理接口返回 `503 DISCORD_NOT_CONFIGURED` |
| `WEBHOOK_ENCRYPTION_KEY_PREV` | 可选（密钥轮换期） | AES-256-GCM 旧密钥，用于无停机密钥轮换窗口：将原主密钥迁入 `WEBHOOK_ENCRYPTION_KEY_PREV` 并把新密钥写入 `WEBHOOK_ENCRYPTION_KEY` 后，新写入自动用新主密钥生成 `v2:` 密文，旧密文（`v1:` / `v2:`）在主密钥解密失败时自动回退本密钥解密；所有存量密文完成重新写入或覆盖后可删除本 Secret |
| `VAPID_PUBLIC_KEY`、`VAPID_PRIVATE_JWK`、`VAPID_SUBJECT` | 启用 Web Push 必填 | RFC 8291 / RFC 8292 Web Push 密钥三元组（`VAPID_PUBLIC_KEY` 为 65 字节非压缩 P-256 公钥 Base64URL；`VAPID_PRIVATE_JWK` 为含 `kty`/`crv`/`x`/`y`/`d` 的 EC P-256 私钥 JWK JSON 串，对应 `apps/hub-worker/src/web-push.ts`；`VAPID_SUBJECT` 为 `mailto:` 或 `https:` 联系标识）；任一缺失时 `GET /api/v1/push/config` 返回 `enabled: false, reason: "VAPID_NOT_CONFIGURED"`，前端降级为页内提醒 |
| `GROK_WEBHOOK_URL`、`GROK_WEBHOOK_KEY`、`WEBHOOK_URL`、`WEBHOOK_KEY` | **已退役（Wave 2）** | 早期全局回退 Webhook（`global_legacy`）已随 [RFC-0003](rfcs/RFC-0003-architecture-consolidation.md) Wave 2 与 `0013` 彻底退役，控制面不再读取；历史 `notification_deliveries` 行保持只读审计，部署 Wave 2 后可安全删除这些遗留 Secret |

## 2. Cloudflare 配额与成本边界

| 组件 | Workers Free 方案额度 | Workers Paid（5 USD/月）额度 | 本系统实际消耗特征 |
| --- | --- | --- | --- |
| **Workers 请求** | 10 万次/天 | 1,000 万次/月 | 正常个人多机调度日均约数百至数千次请求，Free 额度可覆盖日常启动期 |
| **D1 SQLite** | 500 万次行读/天、10 万次行写/天、总容量 5 GB | 250 亿次行读/月、5,000 万次行写/月 | 单机或小机群日均写入在数千行级；依赖 Cron 滚动清理历史 `native_events`、`board_events` 与过期草稿 |
| **Durable Objects (WS Hibernation)** | 含 Free 额度（WS Hibernation 休眠期间不计活跃时长，支持 SQLite 存储） | 100 万次请求/月起 + 活跃时长计费 | 节点空闲保持 `wss://` 长连接几乎零成本；高频流式 `run.event` 由守护端按 `250ms` 合并帧发送 |
| **Cloudflare Queues** | 1 万次操作/天、最长保留 24 小时 | 100 万次操作/月、最长保留 14 天 | 仅用于外发多渠道异步通知（约 3 ops/投递），日均消耗极低 |

> **工程优化提示**：节点守护端转发 Agent 标准输出或 NDJSON 事件流时，按每 `250ms` 或积满 `100` 条合并为一个 `run.events` 批量帧发送（`approval_needed` 立即刷新），避免逐 Token 发帧触发多余 DO 请求计数。

## 3. 演进里程碑与消融驱动收敛路线图

### 3.1 已交付基线（`v0.1.0` – `v0.4.0` + Wave E0–E3）

| 里程碑 | 版本 / 迁移 | 核心交付 |
| --- | --- | --- |
| **基础控制面、Web 与多机自举** | `v0.1.0` – `v0.1.6`（`0001`–`0005`） | D1 核心表、三级 API Key、多 Bot 加密 Webhook、Cloudflare Access 单域名鉴权、`NodeHub` DO Hibernation、`radix-nova` 控制台、macOS `AhubDaemon.app` TCC 壳与 `SIGHUP` 热重载、`ahub native-emit` 6 家官方 Hook |
| **原生活动账本与零依赖 Web Push** | `v0.1.7` – `v0.1.8`（`0006`–`0007`） | 独立原生活动视图与 `ahub activity`、`notification_deliveries` 多通道账本、Workers 原生 RFC 8291/8292 Web Push、非紧急静默防抖与同会话冷却 |
| **RFC-0001 跨机协同层与编排原语** | `v0.2.0`（`0008`–`0010`） | Slice 1a/1b 跨机协同板、双向阻塞问答与四栏看板；Slice 2 `waiting` 8 态 DAG 计划与不可变重试；Slice 3 `labels` 筛选、`AHUB_RESULT_FILE` 与结构化结果校验（见 [RFC-0001](rfcs/RFC-0001-coordination-primitives.md)） |
| **外部通知渠道路由与 Discord 移动指令台** | `v0.3.0` – `v0.3.1`（`0011`–`0012`） | Bark Server v2 / Discord 外部渠道与按设备+项目路由规则、RFC-0002 Discord Interactions 多 Bot 指令台（Slice A–C）、Discord 工作区按活跃置顶补全与长正文可读化渲染（见 [RFC-0002](rfcs/RFC-0002-discord-interactions.md)） |
| **RFC-0003 架构收口与防自欺评测底座** | `v0.4.0`（`0013`–`0014`）+ Wave E0–E3 | 共享 `@ahub/contracts`、Worker 9 域零环切分、`0013` 三轨通知决策引擎与 Discord Slice D 反向回刷、`0014` 动态 Agent 白名单与 `runner.Driver`（`CLIDriver` + `ACPDriver` 试点）、Web `App.tsx` 拆解与懒加载、双通道 `evals/` 不可变守卫、严格 `sqlite-d1` 属性测试与全站完整时间戳（见 [RFC-0003](rfcs/RFC-0003-architecture-consolidation.md)） |

### 3.2 `RFC-0003` Wave 0 → Wave 4 收口交付记录（已完成）

| 波次 | 核心交付 | D1 迁移 | 验收门禁 |
| --- | --- | --- | --- |
| **Wave 0** | P0/P1 安全与负路径止血（`/ws/stream` 内部头防注入、`ahub node serve` 凭据隔离、Runner 沙箱标志、孤儿 `waiting` 唤醒、能力目录清洗、`release.yml` 前置门禁、移除 `tsconfig.tsbuildinfo` 与 150 行死队列消费者） | 无 | 必败回归测试先红后绿；`make test-unit` + `make eval-fast` + `make eval-ui` 全绿 |
| **Wave 1** | 共享 `@ahub/contracts`（`packages/contracts`）+ 7/7 运行时 JSON Schema Ajv 门禁；退役 `.tla` 改用真实 `db.ts` 状态机属性测试；模块化 `evals/web/cdp/` + `make eval-ui-smoke` 进 PR/Push CI；`cli-contract-replay` 诚实命名与真实 `I-2`/`I-4`/`I-7`；`docs/` 记录边界分层 | 无 | 0 重复 Worker↔Web 契约类型；7/7 运行时 Schema 通过；属性测试通过变异门禁；PR CI 跑通 `eval-ui-smoke` |
| **Wave 2** | Worker 垂直切域断环、Cron 三项兜底（孤儿纯依赖 `waiting` 唤醒 / 过时 `online` 节点离线收割 / 卡滞 `queued` 投递重入队）与 DO 推送降级、`v1`/`v2` 双密钥环轮换（`WEBHOOK_ENCRYPTION_KEY_PREV`）、单一通知决策引擎（`planNotificationDeliveries`）、`0013` 退役 `nodes.default_notify_*` 与 `global_legacy`、RFC-0002 Slice D 跨入口 Discord 卡片异步反向刷新 | `0013_retire_node_default_notify.sql` | 零循环依赖；本地 `wrangler d1 migrations apply --local` 演练预填旧数据 → 幂等迁入 `notification_routes` → `PRAGMA foreign_key_check` 0 行；`v1`/`v2` 轮换与坏密文覆盖单测通过；三项 Cron 兜底与 DO 失败降级通过；M1 经 Mock Discord（`200`/`403`/`404`/`429`/`5xx`、`external_message_id` 零泄漏）与变异门禁通过 |
| **Wave 3** | Go `runner.Driver` 接缝、拆分 `CLIDriver` 与 Prompt 迁 `stdin`、`0014` SQLite `GLOB` 松绑 `agent` 静态枚举与节点能力白名单、首个受控执行面 `ACPDriver` 试点与进程组防孤儿 | `0014_relax_agent_enum.sql` | 既有 5 家 CLI 零回退；新 Agent 无需改表即可调度；首个 `ACPDriver` 通过不变量与真机验证 |
| **Wave 4** | 拆解 `App.tsx` 为 `useHubSession`/`useUrlSync`、组件细粒度直订 Zustand、`React.lazy` 按需拆包、Markdown `React.memo` 与清理零引用前端依赖 | 无 | 首屏主包显著低于 `1.08 MB`；高频帧零全树重渲染；全量 `make eval-ui` 全绿 |

### 3.3 当前消融驱动收敛路线图与 30 天留存门禁（[RFC-0004](rfcs/RFC-0004-ablation-driven-simplification.md)）

| 波次 / 门禁 | 核心交付 | D1 迁移 | 验收门禁 |
| --- | --- | --- | --- |
| **Wave A0** | 修复 `ahub native-emit` 对 `agy` 子代理过滤的 `LastUserInput == ""` 短路；Web Markdown `file://` 与空 `href` 降级为行内代码、系统交接摘要链接边界安全截断；隐藏原生活动默认仅归档时的 `NO_MATCHING_CHANNELS` 伪异常横条；补充长驻标签页前端构建版本漂移轻提示 | 无 | 必败单测先红后绿；`make eval-fast` + `make eval-ui-smoke` 全绿（零触碰 `evals/`） |
| **Wave A2** | `internal/daemon` 新增本地回环 WS 握手补领（`M2`）与 `hub.wake` 唤醒认领（`M1`）单测；`internal/runner` 新增独立 `procgroup_test.go`（`M7a`）；抽离 `internal/cli/flags.go` 解耦跨命令共享标志校验 | 无 | 注入 `M1`、`M2`、`M7a` 变异在 `make eval-fast`（`< 10s`）中 `100%` 挂红拦截 |
| **Wave A3** | `skills/ahub/SKILL.md` 瘦身至 `<= 2,500 B`，低频 `board`/`plan`/`retry`/`--result-schema` 规格下沉至 `skills/ahub/references/coordination-and-dag.md`；同步 `go:embed`、`ahub skill install`、`/skill/references/:name` 与自举文档 | 无 | `[eval-only]` 沙箱兼容先行 + 业务提交：`SKILL.md <= 2,500 B`、`make eval-fast` + `make eval-contract` 全绿 |
| **Wave A1** | Web 首屏默认工作区由 `board` 切回 `runs`（Execution & Activity-First）；`BoardWorkspace` 与看板拖拽懒加载且 `/api/v1/board/*` 按需拉取；`PendingInbox` 收敛为顶栏按需抽屉（兼容 `?workspace=inbox` 深链）；`原生活动` 态自动收起无关受控右栏、节点目录胶囊默认折叠、单节点零依赖弱化 `委派拓扑`、协同板右栏去重 | 无 | 按 `RFC-0004` §5 双提交或 `Eval-Break-Glass:` 编排通过不可变守卫；`make eval-fast` + `make eval-ui-smoke` + `make eval-ui` + `make build-web` 全绿 |
| **Gate B1（`2027-01-02`）** | 自 `2026-12-03` 起冻结 `Board`、`Plans/DAG`、`Result Schema` 功能扩张与 `ACPDriver` 单试点范围，标记 `artifact_r2_key` / `remote_control_url` 为已弃用冻结列；`2027-01-02` 按 30 天自然非测试业务记录 `< 5` 条阈值裁决留存或分批退场（优先退役 `json-schema-subset.ts` 与弃用列） | 冻结期无；退场期另立迁移 | 冻结期内上述三域零新增表列/端点/视图；到期产出生产 D1 只读统计与留存/退场提案 |

### 3.4 `RFC-0005` 常驻 Discord 对话式助手演进路线（已上线并完成真机验收，独立子应用零控制面变更）

[RFC-0005](rfcs/RFC-0005-discord-online-assistant-bot.md)（`2026-12-08` 完成 `Q1`–`Q6` 全选 A 裁决）在 monorepo 新增独立子应用 `apps/discord-bot`（`@ahub/discord-bot`），部署于常驻旁路由 Linux 主机 `nuc`（`systemd` 硬限流 `OOMScoreAdjust=500`、`MemoryMax=512M`、`CPUQuota=50%`、`Nice=10`），零 D1 迁移、零 `apps/hub-worker` 改动、严守 `RFC-0004` Gate B1 冻结边界：

| 切片 | 核心交付 | 验收门禁 |
| --- | --- | --- |
| **Slice 0（实机 Spike，已完成）** | 验证 `@earendil-works/pi-durable@1.8.0` + `node:sqlite`、`minimax-cn/MiniMax-M4`（零 `2013` 且确认支持 `image`）、`omc` 三协议与 `memctl mcp` 动态 `sid` 写入，已归档至 [2026-12-08-rfc-0005-discord-bot-spike.md](spikes/2026-12-08-rfc-0005-discord-bot-spike.md) | 四项探针均已实测通过 |
| **Slice 1（核心骨架与只读）** | `apps/discord-bot`、双 SQLite（`pi-durable.sqlite` + `bot-state.sqlite`）、Fail-Closed 门禁、Thread 映射、流式节流与 `.md` 附件、`minimax-cn/MiniMax-M4` + `omc`、`K0` 只读工具与零 LLM 指令 | `make test-discord-bot` 覆盖 `B-01`、`B-02`、`B-03`、`B-09`；`make eval-fast` 零回归 |
| **Slice 2（写工具与挂起唤醒）** | `dispatch_run`（`api.memo` + `discord.*` 非保留标签 + 递增 `settled-<n>` 信号键）、`cancel_run`、`fork_thread`、`ack_native_event`、`beforeTool` 审批卡片与 `/ws/stream` 断线对账 | `B-04`、`B-05`、`B-06` + `MG-B2`、`MG-B3` + 跨进程重启续跑验收 |
| **Slice 3（`memctl` 集成）** | `@earendil-works/pi-mcp` `StdioTransport` 受管 `memctl mcp --agent discord-bot`、4 工具白名单、宿主强制 `sid` 注入、`!mem sync` 与 `nuc` 初始化 | `B-07` + `MG-B4`（临时真实 Git 记忆仓验证） |
| **Slice 4（定时任务与上线，已完成）** | `croner` 调度器、幂等槽位与 `missed_policy='skip'`、`read_only`/`pinned_dispatch` 策略、`systemd` 打包部署与 SQLite 备份回滚验证 | 已通过 `B-08`、`B-10` + `MG-B5`、`MG-B6`、`nuc` 真机隔离上限与 `#菠小菜` 端到端双 Bot 共存验收，`RES-20261208-DISCORD-BOT` 已归档至 `research/converted/` |

## 4. 验证目标、CI 门禁与红线验收矩阵

完整的三平面自动化评测框架与变异门禁详见 [07-eval-framework.md](07-eval-framework.md)。日常开发、PR/Push CI 与发版统一通过以下入口执行验证：

| 命令 / 流水线 | 覆盖范围 | 触发时机 |
| --- | --- | --- |
| `make eval-fast` | Tier 0（`< 10s`）：`eval-schema` + `lint-hygiene` + `eval-selftest` + `@ahub/contracts`（`tsc` + 负向类型锁）+ 全包 `test-unit`（Go `./cmd/... ./internal/...` + Worker 严格 SQLite 单元/属性测试 + Web 单测） | 每次编辑代码、本地提交前、PR/Push CI（`.github/workflows/ci.yml`）与发版流水线（`.github/workflows/release.yml`） |
| `make eval-substrate` | Tier 1a（`~35–45s`）：Go 二进制编译 + Plane 1 真实 `workerd` + `ahub node serve` 底座不变量（`I-1`~`I-21` + M1 + ACP，`d1-template` 拷贝 + SQL 租期回拨 + `-parallel 4`） | 控制面/守护端变更、PR/Push CI 与发版流水线 |
| `make eval-contract` | Tier 1b（`~20–35s`）：Plane 2 单次隔离确定性 CLI 契约门禁（`--driver cli-contract-replay --repeat 1`，每场景重置可变表，核验退出码、信封与 `Token Tax < 2,500`） | CLI/`SKILL.md`/信封变更、PR/Push CI 与发版流水线 |
| `make eval-ui-smoke` | Tier 1c（`~15–30s`）：隔离构建 `apps/web/dist-eval` + 条件轮询 `evals/web/cdp/` 核心冒烟阶段（登录、主工作台、Board、Inbox、Runs、Mobile） | 前端改动本地快验与 PR/Push CI（`.github/workflows/ci.yml`） |
| `make eval-ui` | Tier 1d（`<= 120s`）：隔离构建 `apps/web/dist-eval` + 全量 10 阶段 Chromium CDP 运行时等价、`2,000` 帧高压与 `JSHeapUsedSize` 断言、移动端视口与 Discord Bot 卡片验证 | 前端大改、每个 Wave 合入与发版前全量回归 |
| `make eval-live` | Tier 2（按需）：去暗示密封沙箱 + `FAKEAGENT_PLAN_DIR` 驱动真实轻量大模型跑 `E-01`~`E-15` 盲测（`--driver live-cli --repeat 3`，产出真实 `Pass^3` 与 `Wasted CLI Calls`） | 发版、换模或重大调整 CLI / `skills/ahub/SKILL.md` 时显式执行 |
| `make test-discord-bot`（RFC-0005） | 独立伴生应用套件（`apps/discord-bot/test/`，`B-01`–`B-10` 与 `MG-B1`–`MG-B6`），物理隔离于 `evals/` 与核心 `make eval-fast < 10s`（`Q6 = A`） | 修改 `apps/discord-bot/**` 或 `packages/contracts/**` 时由本地与路径过滤 CI Job 触发 |

### 发布前红线验收场景（`V-01` ~ `V-07`）

| 测试编号 | 验证场景 | 输入与触发条件 | 预期通过标准 |
| --- | --- | --- | --- |
| **V-01** | **递归深度拦截** | 从一个已在 `depth=1` 运行的 Agent 子进程内调用 `ahub run` 派单 | 云端返回 `409 DEPTH_LIMIT_EXCEEDED`，CLI 返回退出码 `78`，绝不入队 |
| **V-02** | **跨机环路拦截** | 任务 A 在 `(node1, dir1)` 运行时委派给 `(node2, dir2)`，后者再试图委派回 `(node1, dir1)` | 云端检测 `root_run_id` 祖先链冲突，返回 `409 DELEGATION_CYCLE_DETECTED` |
| **V-03** | **进程组强杀与目录锁释放** | 在运行耗时命令期间通过 Web UI 或 `ahub cancel` 取消任务 | DO 下发 `hub.abort`，节点向 `-pgid` 发送终止信号，子进程及衍生进程全部退出，对应 `workdir` 锁立即释放 |
| **V-04** | **离线排队与重连补领** | 停止某节点 `ahub node serve`，在 Web 端向其派发 2 个任务后再启动节点 | 离线期间任务保持 `queued` 不丢；节点握手 `node.hello` 后自动触发 `claim` 按优先级依次执行 |
| **V-05** | **租约过期僵尸回收** | `SIGKILL` 强杀正在执行任务的节点进程模拟机器断电 | 90 秒后 Cron 扫描将其置为 `failed`（`error_code = NODE_LEASE_EXPIRED`）并释放节点计数，绝不静默重放 |
| **V-06** | **人工审批放行闭环** | 触发 `agy` 敏感工具拦截进入 `needs_approval` | Web 控制台与 CLI（退出码 `20`）准确输出 `remote_control_url`（若远控不可达则写降级原因事件且不改写本机守护配置）；放行后状态收敛为 `done` |
| **V-07** | **前端依赖白名单与卫生门禁** | 运行 `node evals/web/lint-hygiene.mjs`（包含于 `make eval-fast`）与 `make build-web` | 无任何黑名单 UI/图标/动画/拖拽/状态重复库，零 `transition-all` / 装饰性 emoji / 裸 `fetch`，全仓数值组件启用 `tabular-nums`，且生产构建包零 `__AHUB_EVAL__` 泄漏 |
