# 01 系统总体架构

`agent-hub` 的目标是构建一个不依赖第三方代码托管平台（GitHub / CNB）与外部内网穿透隧道工具（`cloudflared` / `ngrok`）的跨设备云端任务中心。系统由运行在 Cloudflare 边缘的控制面与运行在多台物理机/虚拟机上的 Go 单二进制 `ahub` 组成，默认服务入口为 `https://ahub.bobocai.win`（支持通过环境变量 `AHUB_URL` 指向自建域名）。

## 1. 全局拓扑

```mermaid
flowchart TB
    WebUI["Web 任务中心\n(浏览器 / 移动端, Cloudflare Access)"]
    Bot["外部助手 / Grok Bot\n(运行 ahub CLI)"]
    DiscordAssistant["常驻 Discord 对话助手 (RFC-0005)\n(apps/discord-bot, 旁路由 nuc 独立部署\npi-durable + memctl + croner)"]
    LocalCaller["本地 Agent 调用方\n(通过 ahub CLI 委派)"]
    DiscordApp["Discord 移动指令台 (RFC-0002)\n(Slash Command / 按钮 / Modal, 零 LLM)"]

    subgraph CF["Cloudflare Edge (ahub.bobocai.win)"]
        Worker["Hub Worker\nREST API + Discord Interactions + 静态资源托管 + 自举模板"]
        D1[("Cloudflare D1 (16 表, 0001–0014)\nnodes / api_keys / threads / runs / run_dependencies / run_events /\nnative_events / board_topics / board_messages / board_events /\nweb_push_subscriptions / notification_channels / notification_routes /\nnotification_deliveries / discord_apps / discord_run_drafts")]
        DO["Durable Object: NodeHub\nWebSocket Hibernation 实时信道"]
        Queue[["Cloudflare Queue\nahub-outbound-notify"]]
        Cron["Cron Trigger\n租约超时巡检 + 到期/孤儿等待唤醒 + 原生/协同事件与草稿清理 + 提问过期"]
    end

    subgraph Nodes["工作节点机群 (纯出站 wss:// 与 HTTPS)"]
        N1["Node: macmini\nahub node serve\n(agy / pi / omp)"]
        N2["Node: mbp\nahub node serve\n(agy / pi / omp)"]
        N3["Node: linux-dev / win-dev\nahub node serve\n(codex / claude / pi)"]
        NativeHook["本地交互式 Agent Hook / 扩展\n(claude / grok / codex / agy / pi / omp)\nahub native-emit (HTTPS 入库，由 Worker 经 DO 扇出)"]
    end

    BotHook["专属 Bot Webhook\n(AES-256-GCM 加密配置)"]
    ExtChan["外部通知渠道\n(Bark Server v2 / Discord Webhook & Bot 交互卡片)"]
    PushSvc["浏览器厂商 Push Service\n(FCM / APNs / Mozilla, RFC 8291/8292)"]
    SW["Web Service Worker (sw.js)\n零回源解密弹窗 + 点击深链"]

    WebUI -- "HTTPS + wss://.../ws/stream" --> Worker
    Bot -- "HTTPS + ahub run / plan / retry / board" --> Worker
    DiscordAssistant -- "纯外部客户端 HTTPS + 出站 wss://.../ws/stream (K0 域)" --> Worker
    LocalCaller -- "HTTPS + wss://.../ws/stream (run_id / topic_id)" --> Worker
    DiscordApp -- "HTTPS Ed25519 POST /api/v1/discord/interactions/:app_id" --> Worker

    Worker --> D1
    Worker -- "broadcast run.updated / native_event.upserted / delivery.updated / board.*" --> DO
    Worker --> Queue
    Cron --> Worker
    Queue -- "按 delivery_id 独立异步投递" --> BotHook
    Queue -- "按路由规则异步投递 (Bark / Discord)" --> ExtChan
    Queue -- "VAPID + aes128gcm 加密推送" --> PushSvc
    Queue -- "回写账本并触发 DO 实时广播" --> DO
    PushSvc -- "系统后台唤醒 (无需 Access Cookie)" --> SW
    SW -- "notificationclick 聚焦或打开深链" --> WebUI

    N1 -- "出站 wss://.../ws/node" --> DO
    N2 -- "出站 wss://.../ws/node" --> DO
    N3 -- "出站 wss://.../ws/node" --> DO
    NativeHook -- "HTTPS POST /api/v1/nodes/:id/native-events" --> Worker
```

## 2. Cloudflare 组件职责划分与选型依据

控制面完全依托 Cloudflare 原生能力组合，每项组件各司其职，避免把消息队列当作数据库或把有状态长连接当作存储层使用。

### 2.1 为什么用 D1 作为唯一事实源

- **跨设备持久状态（16 张核心表，迁移 `0001`–`0014`）**：全部业务状态持久化在 D1 SQLite 中，用户在手机、笔记本或任意桌面浏览器打开 Web 任务中心都能读取完整历史：
  - **节点与凭证（2 表）**：`nodes`（自 `0013_retire_node_default_notify.sql` 起已移除历史 `default_notify_key_id` 与 `default_notify_events_json` 两列并将既有绑定迁入 `notification_routes`）与 `api_keys`（含协同板频道前缀白名单 `allowed_board_prefixes_json` 与每 Key 独立加密 Webhook）。
  - **受控执行域（4 表）**：`threads`、`runs`（8 态含 `waiting`，含 `plan_id`、`plan_key`、`scheduled_at`、`retry_of_run_id`、`actor_profile`、`board_topic_id`、`labels_json`、`result_schema_json` 与 `result_json`；其中 `artifact_r2_key` 与 `remote_control_url` 已按 [RFC-0004](rfcs/RFC-0004-ablation-driven-simplification.md) §3.5 标记为已弃用零写入冻结列）、`run_dependencies`（粗粒度跨机有向无环依赖边）与 `run_events`。
  - **原生旁路域（1 表）**：`native_events`（本地原生会话幂等事件与人工确认账本，为日常最高频主干域）。
  - **跨机协同域（3 表，受 [RFC-0004](rfcs/RFC-0004-ablation-driven-simplification.md) Gate B1 范围冻结约束）**：`board_topics`、`board_messages` 与 `board_events`（跨机共享协同主题、结构化交接与双向阻塞问答）。
  - **多渠道通知与路由域（4 表）**：`web_push_subscriptions`（AES-256-GCM 密文保存浏览器推送订阅与节点/事件过滤规则）、`notification_channels`（自建 Bark Server v2、Discord Incoming Webhook 与 Discord Bot 交互卡片渠道，`discord_transport` 为 `'webhook' | 'bot'`）、`notification_routes`（按设备 `node_id` + 项目 `project_match` + 事件过滤键定向路由至 `bark`、`discord` 或 `bot_webhook`）与 `notification_deliveries`（受控 `Run`、原生 `NativeEvent` 与协同板提问 `board_message` 共用的多通道投递明细账本，含内部列 `external_message_id` 且绝不对外回显）。
  - **Discord 移动指令台域（2 表）**：`discord_apps`（按 Bot 独立登记、绑定 `admin`/`client` Key 与非空操作者白名单）与 `discord_run_drafts`（`run` 二次确认草稿，15 分钟有效期）。
- **内核脊柱刚性与低频扩展域冻结边界（[RFC-0004](rfcs/RFC-0004-ablation-driven-simplification.md)）**：受控单机任务执行与原生活动多渠道归集构成不可消融的核心脊柱；而跨机协同板（`board_*`）、云端 DAG 计划（`run_dependencies` / `plans` / `scheduled_at` / `retry`）与受限 JSON Schema 结果校验（`result_schema_json`）自 `2026-12-03` 起处于功能冻结期（禁增表列、端点、视图与 Discord 联动），并以 `2027-01-02` 的 30 天真实生产采用阈值（非测试记录 `>= 5` 条）裁决留存或按序退场。
- **三域正交隔离与协同桥接**：受控执行域（`threads` / `runs` / `run_dependencies` / `run_events`）、原生旁路域（`native_events`）与跨机协同域（`board_topics` / `board_messages` / `board_events`）在 D1 中物理隔离、互不混流：`native_events` 按 `(node_id, agent, native_session_id || workdir)` 逻辑聚合；协同板**不绑定单一 `node_id`、`workdir` 或 `agent`**，也不申请调度锁或进程租约。受控 `Run` 状态机保持 8 态（在 `queued` 前设置零资源占用的 `waiting` 状态支持前置依赖与定时触发），并通过 `runs.board_topic_id` 建立执行域向协同域的单向自动汇聚：绑定协同主题的 `Run` 到达终态（`done` / `failed` / `cancelled`）时，控制面自动向该主题追加一条脱敏 `kind = 'handoff'` 摘要消息（不触发额外推送）。
- **确定性并发控制**：支持基于 `Compare-And-Swap (CAS)` 条件的状态迁移、幂等键去重与同机按工作区目录（`workdir`）的并发排队控制。
- **不直接用 Cloudflare Queues 存任务**：Queues 单条消息上限为 `128 KB`、免费方案消息保留期仅 `24 小时`，且不支持按节点、工作区、状态进行条件检索或由前端直接取消已入队任务。

### 2.2 为什么用 Durable Objects（WebSocket Hibernation）承担节点与实时信令

- **消除 100 秒同步超时**：Cloudflare 边缘代理对单次非流式 HTTP 请求存在 `100 秒` 超时限制（`HTTP 524`）。本体系所有任务与计划提交接口（`POST /api/v1/runs`、`POST /api/v1/plans`、`POST /api/v1/runs/:id/retry`）均采用「落库即返回」异步语义（单个直接入队的 `/runs` 可选最多 `45 秒` 短等待；初始状态为 `waiting` 时立即返回，不阻塞等待），耗时 10 至 15 分钟的 Coding Agent 执行完全脱离 HTTP 请求生命周期。
- **规避 Queues HTTP Pull 空转**：Cloudflare Queues 的 HTTP Pull Consumer 每次 `/messages/pull` 为即时返回，不支持服务端长轮询（Long-Polling）。若 4 台机器每 2 秒轮询一次，每日空转消耗超过 17 万次操作，迅速耗尽免费额度（10,000 次/天）；若拉长到 30 秒轮询，交互响应延迟过高。
- **WebSocket Hibernation 零空闲计费**：每台工作机只需维护一条纯出站 `wss://ahub.bobocai.win/ws/node` 长连接接入 Durable Object `NodeHub`。空闲期间 DO 自动进入休眠状态（不计入活跃计算时长，边缘网关维持 TCP/TLS 连接不断开）；一旦用户或 Agent 提交新任务、点击取消，DO 在毫秒级唤醒并推送 `hub.wake` 或 `hub.abort` 指令。
- **无 `cloudflared` 依赖**：工作机全部采用主动出站 TLS 连接，无需在各节点额外维护 `cloudflared` 进程、证书与隧道路由，同时天然穿透家庭宽带或公司 NAT。

### 2.3 为什么 Cloudflare Queues 仅用于云端对外异步多渠道通知

`ahub-outbound-notify` 队列专门承接控制面对外部 Bot Webhook、外部通知渠道（自建 Bark Server v2、Discord Incoming Webhook 与 Discord Bot 交互卡片）以及标准浏览器 Web Push 的异步投递，与 `NodeHub` DO 实时信道相互隔离：

1. **受控 `Run` 三轨扇出**：当受控 `Run` 到达终态（`done` / `failed` / `cancelled`）或首次进入 `needs_approval` 审批检查点时，由单一决策引擎 `planNotificationDeliveries` 按三轨模型扇出：① Per-Key 回调轨（`route_mode = 'key'`，`client` Key 显式传入 `--notify` 时 Fail-Closed 回调发起方加密 Webhook）；② 统一路由规则轨（`route_mode = 'rule'`，`depth = 0` 命中 `(node_id, project_match, event_filter)` 的 `notification_routes` 规则，指向 `bark`、`discord` 或 `bot_webhook`）；③ 浏览器推送轨（`route_mode = 'web_push'`，`client` Key 创建的 `depth = 0` 任务仅在 `needs_approval` 与 `failed` 时向管理员推送，不在 `done` / `cancelled` 弹窗；`depth >= 1` 子任务对 `rule` 与 `web_push` 静默）。`node_default` 与 `global_legacy` 已在 `0013` 退役。处于 `waiting` 状态的任务不产生排队期通知，仅在被取消转入 `cancelled` 时按上述策略结算，且终态自动回写 `board_topic_id` 的系统 `handoff` 消息永不触发额外通知推送。
2. **本地原生会话多目标扇出（`native_events`）**：支持 `interaction_needed`、`turn_summary` 与 `progress`。原生活动默认仅归集至任务中心，管理员可按需通过 `notification_routes` 按「设备 + 项目」定向路由至 Bark / Discord / Bot Webhook，Web Push 同步按 `node_filter_json` 与 `event_filter_json`（`native_<event_kind>`）独立扇出。投递至外部 Bot 的载荷固定携带 `action_required: "notify_user_only"` 只读转达契约。
3. **跨机协同板阻塞提问直发（`board_message`，仅限 `kind = 'question'`）**：仅当发布 `kind = 'question'` 时写入 `notification_deliveries`（`source_kind = 'board_message'`、`trigger_event = 'question_opened'`、`node_id = source_node || 'board'`），同时匹配高优 Web Push 订阅（`Urgency: high`，事件过滤键 `board_question_opened`）与命中 `(source_node, channel)` 的 `notification_routes` 规则（支持 Bark、Discord Webhook、Discord Bot 交互卡片与 `bot_webhook`；若 Discord Bot 绑定 `client` Key，提问卡片不渲染 `ans`/`ansm` 作答按钮）；`note` / `handoff` / `artifact` 不开放 `--notify`，绝不写入 `notification_deliveries` 或触发打扰式推送。
4. **独立投递账本、每渠道隔离入队与跨入口卡片刷新**：入库期将每个匹配目标写入 `notification_deliveries`（`status = 'queued'`），并向 `NOTIFY_QUEUE` 投递独立的 `{ kind: "delivery", delivery_id, bypass_coalesce? }` 消息，使任一渠道（Bark、Discord、Bot Webhook 或单台浏览器 Web Push）的 `5xx` / `429` 重试绝不重复触发其他已成功通道；Web / CLI / Cron 终结待审批任务、原生活动或协同板提问后，另向 `NOTIFY_QUEUE` 异步入队 `{ kind: "discord_card_sync", source_kind, source_id }` 按 `external_message_id` 反向刷新 Discord 交互卡片（RFC-0002 Slice D）。所有外部渠道密文（`api_keys.notify_webhook_ciphertext`、`notification_channels.config_ciphertext`、`discord_apps.bot_token_ciphertext`、`web_push_subscriptions.subscription_ciphertext`）统一经 `webhook-crypto` `v1`/`v2` 双密钥环（`WEBHOOK_ENCRYPTION_KEY` + 可选 `WEBHOOK_ENCRYPTION_KEY_PREV`）执行 `AES-256-GCM` 加密落库。
5. **零外部依赖边缘推送与 Discord Bot 交互卡片**：
   - **Web Push（`apps/hub-worker/src/web-push.ts`）**：纯基于 Workers 原生 `crypto.subtle` 实现 RFC 8292 VAPID `ES256` 签名与 RFC 8291 / RFC 8188 `aes128gcm` 载荷加密（维持 `apps/hub-worker/package.json` 零运行时 npm 依赖），明文 JSON 控制在 `<= 3072` UTF-8 字节内供 `sw.js` 在 Cloudflare Access Cookie 过期时离线零回源解密；严格校验 Push 端点域名 SSRF 白名单（`fcm.googleapis.com`、`*.push.apple.com`、`*.push.services.mozilla.com`、`*.notify.windows.com`，仅在显式测试变量 `ALLOW_LOOPBACK_PUSH_FOR_TEST === "true"` 时放行本地回环测试网关）。
   - **Bark / Discord 外部渠道**：支持自建 Bark Server v2、Discord Incoming Webhook（`discord_transport = 'webhook'`）与 Discord Bot 频道消息（`discord_transport = 'bot'`）。`bot` 传输渠道按事件附带 `custom_id` 交互按钮（放行、重试、回答提问、确认原生活动）与深链跳转按钮，发送成功后将 Discord `message.id` 写入 `notification_deliveries.external_message_id`（仅供控制面内部使用，不对外回显）；全部外部出站请求统一施加 `10 秒` 超时（`AbortSignal.timeout(10_000)`）。
6. **投递期 Fail-Closed 与 DO 实时回推**：消费端在发起外部请求前实时联表复核目标凭证与渠道有效性（Bot Key 未吊销、节点权限未移除；Bark / Discord 渠道未停用；`discord_transport = 'bot'` 关联的 `discord_apps` 未停用/未删除且绑定 Key 未吊销）；Web Push 遇 `404` / `410` 自动吊销失效订阅（`revoked_at`），Discord Bot 遇 `429` 按 `retry_after` 限幅退避重试，`400` / `401` / `403` / `413` 不重试，`429` / `5xx` / 超时按指数退避最多重试至第 5 次。`notify-queue.ts` 更新 `notification_deliveries`（带 `AND status = 'queued'` 保护避免覆写已合并 `skipped` 行）及外层 `notify_status` 后，统一调用 `NodeHub` DO 内部接口向全局 `admin` `/ws/stream` 广播 `delivery.updated` 与对应的业务帧。

### 2.4 共享契约包 `@ahub/contracts` 与跨语言 Schema 真源

为消除控制面与前端之间的类型、枚举、正则双写漂移（[RFC-0003](rfcs/RFC-0003-architecture-consolidation.md) §4.1），仓库在 pnpm workspace 中维护两层职责正交的契约资产：

1. **跨语言机器契约真源（`docs/schemas/*.schema.json`）**：全部 7 套 Draft 2020-12 JSON Schema（`plan-create`、`run-create`、`run-record`、`native-event`、`board`、`discord`、`ws-frames`）定义 Worker、Web 与 Go 二进制共同遵守的线协议边界，在 `make eval-schema` 与 Worker `make test-unit` 中覆盖全部 7 套 Schema 的真实运行时输出校验。
2. **TypeScript 单一共享契约包（`packages/contracts`，包名 `@ahub/contracts`）**：零运行时依赖，作为 `apps/hub-worker` 与 `apps/web` 的唯一 TypeScript 契约源，统一导出领域实体类型、状态与错误码枚举（`ErrorCode`）、通知事件过滤键与默认值（如 `DEFAULT_PUSH_EVENT_FILTER`）、无状态格式正则与容量常量（如 `LABEL_KEY_RE`、`SNOWFLAKE_RE`、`MAX_ALLOWED_USERS`）以及纯函数派生规则（如 `deriveNativeAttentionState`）。
3. **严格边界隔离**：`packages/contracts` 仅允许包含纯类型、常量与无副作用纯函数，严禁引入 D1 SQL、Cloudflare Worker `Env` 绑定、浏览器 DOM API 或 React / Zustand 状态。

### 2.5 双 Discord Bot 分工与独立伴生应用边界（[RFC-0005](rfcs/RFC-0005-discord-online-assistant-bot.md)）

系统在 Discord 侧按「确定性控制」与「对话式智能编排」物理拆分为两个独立 Discord 应用，互不耦合：

1. **云端零 LLM 移动指令台（[RFC-0002](rfcs/RFC-0002-discord-interactions.md)，`ahub`）**：运行在 `apps/hub-worker` 内，仅接收 HTTP Interactions（`/ahub` 命令与卡片按钮），无需常驻进程与大模型，承担确定性审批、急停、节点巡检与通知卡片投递，作为极端故障时的应急控制面。
2. **常驻对话式助手（[RFC-0005](rfcs/RFC-0005-discord-online-assistant-bot.md)，`apps/discord-bot` / `ahub-assistant`，`Accepted`）**：作为 monorepo 独立子应用部署于 24/7 常驻旁路由 Linux 主机 `nuc`（`systemd` 硬隔离），集成 `discord.js` Gateway、`@earendil-works/pi-durable@1.8.0`（双 `node:sqlite` WAL 库）、`memctl mcp` 个人长期记忆与 `croner` 定时任务引擎。该进程仅以标准 Bearer API Key（默认专用 `admin` Key，代码兼容 `client` Key 按需降级）调用既有 `K0` 核心域 REST 与出站 `/ws/stream`，**对 `apps/hub-worker`、D1 16 表及 `RFC-0004` Gate B1 冻结域零修改、零耦合**，且严禁在 `nuc` 本地开放 Shell/文件执行工具或 `resolve_run` 自动审批能力。

## 3. 物理会话亲和性模型：`Thread` 与 `Run` 分离

「任务库在云端跨设备可见」并不等同于「本地 Coding Agent 的上下文状态可以透明跨机漂移」。各 Coding Agent（如 `agy`、`pi`、`omp`、`codex`、`claude`）的会话数据库与未提交 Git 工作区均物理保存在特定节点的本地磁盘上。

为此，云端数据模型强制拆分为两层：

1. **`Thread`（会话线程）**：逻辑连续的多轮对话容器，创建时强绑定四元组 `(node_id, workdir, agent, native_session_id)`。
   - 用户在任意设备上对某个 `Thread` 继续追问时，云端自动将新 `Run` 路由至该 `Thread` 绑定的原 `node_id` 与 `workdir`，并透传 `native_session_id` 实现底层会话无缝续接。
   - 若原节点当前处于 `offline`，任务安全进入 `queued` 状态，Web 面板明确提示「节点离线，任务将在节点上线后自动执行」，不静默改派到缺少上下文的另一台机器。
   - 如确需把话题迁移到另一台设备继续，通过显式「Fork 新会话」（`POST /api/v1/threads/:id/fork`）在目标节点新建独立 `Thread`，并携带前序摘要作为首轮上下文。
2. **`Run`（单轮执行与不可变重试）**：对应一次具体指令从入队（或 `waiting` 等待前置依赖/定时）到终态的完整生命周期，包含快照参数、状态、租约、实时事件流与输出产物。任何终态（`done` / `failed` / `cancelled`）绝对不可逆；对失败或已取消任务的显式重试（`POST /api/v1/runs/:id/retry`）通过创建新 `Run`（记录 `retry_of_run_id`）并原子重绑仍处于 `waiting` 的下游依赖边完成接力。

## 4. 双保险投递与断线自愈模型

WebSocket 连接在跨公网环境下可能因机器休眠、网络切换或代理波动发生闪断，因此系统严禁把 WebSocket 当作唯一投递保障，而是采用「D1 状态机兜底 + DO WebSocket 唤醒」双保险机制：

1. **落库先行**：客户端调用 `POST /api/v1/runs` 或 `POST /api/v1/plans` 后，Worker 首先将记录写入 D1（无阻塞前置于 `queued`；存在未完成 `depends_on` 或未来 `scheduled_at` 时置为 `waiting`，绝不持有租约或 `(node_id, workdir)` 互斥锁），随即向调用方返回 `202` / `201`（直接 `queued` 的单个 `/runs` 可进入短等待）。
2. **即时唤醒与依赖推进**：Worker 仅对初始或推进为 `queued` 的目标 `node_id` 通知 DO `NodeHub`，若目标节点存在活跃 WebSocket 则立刻下发 `hub.wake` 信令驱动 `POST /api/v1/nodes/:id/claim`；当任意上游 `Run` 到达 `done` 时，控制面立即扫描 `run_dependencies` 中依赖该任务的 `waiting` 下游，若全部前置已 `done` 且 `scheduled_at` 已到期（或为空），执行 CAS `waiting -> queued` 并下发 `hub.wake`。
3. **重连必扫**：无论节点因休眠唤醒还是网络闪断重新连上 `/ws/node`，在 `node.hello` 握手完成后，节点守护进程**必须立即执行一次 `claim`**，拉取离线期间积压在 D1 中的待执行任务（`waiting` 任务不会进入可认领集合）。
4. **租约与超时巡检、定时/孤儿唤醒及留存清理**：节点认领任务后获得有效期为 `90 秒` 的租约（`lease_expires_at`），执行期间每 `30 秒` 续期一次。Worker 每分钟通过 Cron Trigger（`scheduled`）巡检租约过期但仍处于 `claimed`、`running` 或 `needs_approval` 的任务（配合 `POST /api/v1/runs/:id/approval` 在总超时预算内的有界驻留与 `POST /api/v1/runs/:id/resolve` 人工放行收口，防止审批节点断联造成工作区互斥锁永久残留）：由于本地代码修改操作通常不具备天然幂等性，超时失联任务默认标记为 `failed`（`error_code = 'NODE_LEASE_EXPIRED'`）、自动触发关联 `board_topic_id` 终态 `handoff` 回写并通知发起方，避免节点意外重启后盲目重放造成工作区冲突；同时 Cron 扫描 `status = 'waiting' AND (scheduled_at IS NULL OR scheduled_at <= now)` 且全部前置依赖均已 `done` 的定时与纯依赖孤儿任务，执行 CAS `waiting -> queued` 并按 `node_id` 合并下发 `hub.wake`；并依据 `NATIVE_EVENTS_RETENTION_DAYS`（默认 `30` 天）与 `BOARD_EVENTS_RETENTION_DAYS`（默认 `90` 天）分批滚动清理过期的 `native_events`、`board_events`（保留 `board_topics` 与 `board_messages` 实体）、`notification_deliveries` 与已过期 `discord_run_drafts`，扫描 `question_expires_at < now` 的 `open` 协同板提问执行 CAS 转 `expired`（无剩余 `open` 提问时自动恢复主题 `previous_status`），保持 `threads` / `runs` 既有留存策略不变。

## 5. 跨机 Agent 互调防递归死循环门禁

当任意机器上的 Agent 均可通过 `ahub` CLI 向其他机器派发任务时，必须防止 Agent A 派单给 Agent B、Agent B 又派单回 Agent A 的递归循环或目录锁死。

系统在调用链路上设置三道硬门禁：

1. **血统透传（Lineage Propagation）**：节点守护进程拉起本地 Agent 子进程时，强制向子进程环境注入当前任务的 `AHUB_RUN_ID`、`AHUB_THREAD_ID`、`AHUB_ROOT_RUN_ID` 与 `AHUB_DEPTH`。当该 Agent 在子进程内执行 `ahub run` 时，CLI 自动读取上述环境变量并作为请求头/字段随任务提交。
2. **深度上限硬拦截（Depth Guard）**：默认策略限制 `max_depth = 1`（即允许「人类或外部助手 `depth=0` -> 节点 Agent A `depth=1` -> 节点 Agent B」一跳协同；Agent B 若再次调用 `ahub run` 试图生成 `depth=2`，云端在校验阶段直接返回 `409 DEPTH_LIMIT_EXCEEDED`）。仅 `admin` 可在特殊场景显式放宽上限（硬上限不超过 `3`）。经 `POST /api/v1/plans` 一次性编排的跨机 DAG 整图共享调用方当前深度（后续由云端状态机按边依次唤醒，无需放宽 `max_depth = 1`），建图前执行 Kahn 拓扑检测，成环直接返回 `400 DEPENDENCY_CYCLE_DETECTED`。
3. **目标环路检测与整树级联取消**：
   - 在同一条 `root_run_id` 祖先链上，禁止对已被祖先任务持有写锁的 `(node_id, workdir)` 发起回环调用（否则立刻返回 `409 DELEGATION_CYCLE_DETECTED`，防止自锁死锁）。
   - Web 任务中心与 CLI 均支持按 `root_run_id` 及下游 `run_dependencies` 执行级联取消（`POST /api/v1/runs/:id/cancel` 传 `cascade: true`），一次性将整棵任务树及依赖它的下游 `waiting` / `queued` 任务置为 `cancelled` 并向全部运行中节点下发 `hub.abort`。

## 6. 节点端双通道消息推送与双向防环边界

节点机上的 Agent 向外部推送状态或消息在物理链路上分为两条互相独立的通道，严禁混流：

1. **本地原生会话旁路（`ahub native-emit`）**：开发者直接在节点终端或 IDE 运行 `claude`、`grok`、`codex`、`agy`、`pi` 或 `omp` 时，宿主 Hook、扩展或长耗时阶段里程碑（`--kind progress`，**严禁挂载 `PreToolUse` / `PostToolUse` 等高频工具调用钩子**）拉起独立短进程 `ahub native-emit`（不依赖本机 `ahub node serve` 存活，也不申请 `(node_id, workdir)` 调度锁）。命令先校验工作目录是否属于 `allowed_roots`（为空则回退 `project_roots`，越界时不打开 `transcript_path`），再按需流式提取 Transcript 摘要、调用 `redact.Text` 完成首轮脱敏并生成幂等 `event_id`，最后仅读取 `node.json` 中的 `ahub_nod_*` 凭据调用 `POST /api/v1/nodes/:id/native-events`。控制面完成校验与二次脱敏写入 D1 `native_events` 后，将多渠道目标拆入 `notification_deliveries` 独立入队，并经 `NodeHub` DO **仅向全局 `admin` `/ws/stream` 连接**广播 `native_event.upserted`；同时仅面向 `admin` 作用域开放分页查询、人工确认（`ack`）、单通道重推（`redeliver`）与只读 `ahub activity` CLI 巡检（`client` / `node` 凭证一律 `403 FORBIDDEN_SCOPE`）。
2. **云端受控 `Run` 通道（`ahub node serve`）**：由控制面派发并经节点守护进程拉起的子进程，统一由 `BuildSanitizedEnv` 剥离 `ahub_nod_*` 凭据并注入 `AHUB_RUN_ID` 与 `AHUB_DEPTH`（根任务为 `"0"`）。其标准输出经 `os.Pipe()` 白名单过滤后由 `EventBatcher` 打包走 `/ws/node`（`run.state` / `run.events`）实时扇出至 `/ws/stream`；人工审批挂起与终态结果则通过 `POST /api/v1/runs/:id/approval` 与 `POST /api/v1/runs/:id/complete` 写入 D1 并按需触发 `ahub_run_completed` Webhook。

两条通道共同形成双向防环与防噪闭环：
- **受控子进程抑制原生推送**：受控 `Run` 子进程环境中始终存在 `AHUB_RUN_ID` 与 `AHUB_DEPTH`；即使宿主全局挂载了 Hook，`ahub native-emit` 在读取配置前就会命中环境门禁并以 `inside_ahub_run` 退出码 `0` 静默跳过，彻底杜绝受控任务双重通知。
- **原生子代理会话静默拦截（[RFC-0004](rfcs/RFC-0004-ablation-driven-simplification.md) Wave A0）**：本地交互式宿主（如 `agy`、`claude`、`grok`）派生的无人工输入子代理会话（对 `agy` 包括含子代理血统字段或转录流满足 `hasSubagentEntry && !hasUserInput && !hasAskQuestion` 的会话，不论宿主 `Stop` Hook 是否在 `lastUserInput` 中回填派发指令），在节点本地由 `ahub native-emit` 直接以 `subagent_session` 静默跳过，防止每次派生全新 `native_session_id` 击穿会话冷却器并淹没原生活动流。
- **外部 Bot 回调禁止反向派单**：投递至外部 Bot 的 `ahub_native_event` 载荷强制标记 `action_required: "notify_user_only"`，配合 Bot Routine 规则仅作只读转述，严禁代答审批或在回调回合内调用 `ahub run` 引发死循环。

## 7. 多主体安全认证与权限边界

系统严格隔离人机界面、外部调用方、Discord Bot 移动入口与边缘节点的权限边界，绝不复用全局高权限密钥：

| 主体类型 | 认证方式 | 权限边界与约束 |
| --- | --- | --- |
| **Web 任务中心用户** | Cloudflare Access（Zero Trust）签发的 `Cf-Access-Jwt-Assertion` 请求头（RS256 JWKS 验签）或同源 `CF_Authorization` Cookie（强校验 `Origin` 与 `Sec-Fetch-Site` 防 CSRF）；本地开发模式可回退 `admin` Bearer Token | 拥有控制台完整读写能力，包括查看所有节点与任务、创建/取消任务、读写全部协同板频道并**独占答复**协同板提问、管理外部通知渠道（Bark / Discord）与路由规则、管理 Discord Bot 登记与命令同步、查阅/确认/重推原生活动与投递账本、管理浏览器 Web Push 订阅以及签发与吊销 API Key |
| **`admin` API Key** | `Authorization: Bearer ahub_adm_<secret>` | 仅供管理员自动化脚本或初始化部署使用，可管理节点、全部协同板频道及提问答复、外部通知渠道与路由规则、Discord Bot 登记、原生活动（含 `ahub activity`）、Web Push 订阅与全部凭证 |
| **`client` API Key** | `Authorization: Bearer ahub_cli_<secret>`（参考 `/dl/client-bootstrap.md` 与 `AHUB_CONFIG_DIR` 多 Bot 隔离） | 分发给 Grok Bot 或允许对外派单/协同的本地 Agent。受控执行侧强制校验 `bound_node_id` 与 `allowed_nodes_json` 交集、创建者归属（`created_by_key_id`）、`allow_unsandboxed` 与 `max_depth_limit`；协同板侧按 `allowed_board_prefixes_json` 执行**段边界前缀 Fail-Closed 授权**（默认 `[]` 拒绝所有协同板读写返回 `403 FORBIDDEN_SCOPE`），且严禁代答提问（`POST /api/v1/board/messages/:id/answer` 返回 `403 FORBIDDEN_SCOPE`）；`/ws/stream` 强制要求 `?run_id=<id>` 或拥有频道前缀权限的 `?topic_id=<tid>&after_cursor=<c>`（入口转发至 `NodeHub` 前剥离客户端伪造的 `x-ahub-*` 内部头），绝不推送 `native_events`、`delivery.updated` 或其他主题/任务帧；调用 `/api/v1/native-events*`、`/api/v1/runs/:id/deliveries`、`/api/v1/runs/:id/redeliver`、`/api/v1/push/*`、`/api/v1/push-subscriptions*`、`/api/v1/notify-channels*`、`/api/v1/notify-routes*` 与 `/api/v1/discord/apps*` 一律返回 `403 FORBIDDEN_SCOPE`；支持每 Key 独立 `AES-256-GCM` 加密 Webhook；控制面全链路返回脱敏 `prompt`（仅节点 `POST /api/v1/nodes/:id/claim` 返回明文指令） |
| **`discord_app`（Discord Bot 入站主体）** | `POST /api/v1/discord/interactions/:application_id` 携带 `X-Signature-Ed25519` + `X-Signature-Timestamp`（Ed25519 验签，与 `authenticateRequest` 分离分派，忽略 Bearer 与 Access Cookie） | 按 `application_id` 查 `discord_apps` 校验签名、`abs(now - ts) <= 300s` 防重放及路径与载荷 `application_id` 一致；仅接受服务器上下文（`contexts: [0]`）且操作者 `member.user.id` 必须命中非空 `allowed_user_ids` 白名单（Fail-Closed）；通过后构造 `AuthPrincipal.kind = "discord_app"` 并完整继承所绑定 `admin` 或 `client` Key 的 `scope`、`bound_node_id`、`allowed_nodes` 与 `allowed_board_prefixes` 边界（绑定 Key 吊销立即失效）；派单固定 `depth = 0`、走 `discord_run_drafts` 二次确认与幂等去重并由服务端注入 `ahub.source=discord` 与 `ahub.discord_app=<application_id>` 标签；取消动作强制二次确认 |
| **`node:<node_id>` API Key** | `Authorization: Bearer ahub_nod_<secret>` | 每台工作节点独享一枚。仅允许以该 `node_id` 建立 `/ws/node` 连接、认领并回写本机任务事件与结果，以及上报本节点的 `POST /api/v1/nodes/:id/native-events`（拒绝 `admin` / `client` 或跨节点代报）；对全部 `admin` 原生活动、通知渠道/路由、Discord Bot 管理、Web Push 管理接口、`/ws/stream` 及全部 `/api/v1/board/*` 协同板接口一律返回 `403 FORBIDDEN_SCOPE`；`ahub node serve` 与 `ahub native-emit` 仅读取显式标志或 `node.json` 节点令牌，而 `ahub board` 严禁读取 `node.json` 守护令牌。单机泄露或退役时可在 Web 面板一键吊销，不影响其他机器 |

所有 API Key 在 D1 中仅保存 `SHA-256` 哈希摘要与短前缀 `key_prefix`，明文仅在签发响应中返回一次。
