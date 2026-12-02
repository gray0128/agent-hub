# RFC-0002：基于 Worker 原生 Discord Interactions 的移动指令台（v1.1）

- **状态**：Implemented (Slice A–D)（Slice A–C @ `v0.3.0`；Slice D 随 [RFC-0003](RFC-0003-architecture-consolidation.md) Wave 2 M1 完成交付与端到端验证，契约已同步至 `docs/02` 与 `docs/03`）
- **版本**：v1.1（身份模型由「Discord 用户 ID 绑定 Key」改为「Discord Bot 绑定 Key」）
- **日期**：2026-11-30
- **关联现行规格**：[01-architecture.md](../01-architecture.md)、[02-data-and-state-contracts.md](../02-data-and-state-contracts.md)、[03-api-and-ws-protocol.md](../03-api-and-ws-protocol.md)、[05-web-frontend-spec.md](../05-web-frontend-spec.md)、[07-eval-framework.md](../07-eval-framework.md)、[RFC-0001](RFC-0001-coordination-primitives.md)
- **参考资料**：[Discord Interactions 概览](https://discord.com/developers/docs/interactions/overview)、[Receiving and Responding](https://discord.com/developers/docs/interactions/receiving-and-responding)、[Application Commands](https://discord.com/developers/docs/interactions/application-commands)、[Message Components](https://discord.com/developers/docs/interactions/message-components)、[Webhook Resource](https://discord.com/developers/docs/resources/webhook)

> 本文档为独立架构提案（RFC），仅用于方案评审与边界裁决，**不直接替代现行正式规格**。任何切片进入实施前，须按 [AGENTS.md](../../AGENTS.md) 契约先行原则，先同步更新 `docs/02`–`05`、`docs/schemas/*.schema.json` 与 `docs/07-eval-framework.md`。

### 修订记录

| 版本 | 变更 |
| --- | --- |
| v1.0 | 初稿：一个 Discord 用户 ID 绑定一个 `api_keys.id`；全局唯一的 Application ID、Public Key 与 Bot Token |
| v1.1 | 改为按 Bot 绑定：每个 Discord 应用（Bot）独立登记并绑定一个 Key，与现行 Grok Bot 一致；用户 ID 降级为每个 Bot 的操作者白名单；入站地址按应用 ID 区分；Bot Token 加密存入 D1；出站卡片引用具体 Bot 记录 |
| v1.1 勘误（2026-11-30，契约同步） | 按 Q2 = A 删除私信操作者来源；登记校验失败统一为 `DISCORD_APP_VERIFY_FAILED`；按 Q3 = A 补齐 `run` 与取消的确认流程、`run` / `runp` 编码与 `discord_run_drafts` 草稿表；派单幂等键明确为发起命令的交互 ID；更正重试重复点击的行为描述（`retryRun` 不会对已重试任务返回 `409`） |

---

## 1. 背景与问题

### 1.1 现状基线

`0011_notify_channels_and_routes.sql` 上线后，Discord 在 `agent-hub` 中只承担**单向出站通知**：

- 控制面通过 Discord Incoming Webhook（`notification_channels.kind = 'discord'`）按「设备 + 项目」路由规则推送受控任务、原生活动与协同板提问。
- Incoming Webhook 协议只推不收。用户在 Discord 频道中的回复、点击不会回到控制面。
- 由用户在频道设置中手动创建的 Webhook 不属于任何 Discord 应用，只能发送非交互组件（如 Link Button）；带 `custom_id` 的交互按钮必须由应用拥有的 Webhook 或 Bot 发送。

### 1.2 待解决的摩擦

人工拍板事项目前只能在 Web 控制台（受 Cloudflare Access 保护的 PWA）或 `ahub` CLI 中完成：

| 人工事项 | 现行入口 | 移动端摩擦 |
| --- | --- | --- |
| 回答协同板阻塞提问（`board_messages.kind = 'question'`） | Web「待决收件箱」或 `POST /api/v1/board/messages/:id/answer` | 收到通知后需打开 PWA、过 Access 登录再定位提问 |
| 放行 `needs_approval` 受控任务 | 远控页面审批后，再到 Web 点「放行」（`POST /api/v1/runs/:id/resolve`） | 两段式操作，第二段只能在 Web 完成 |
| 重试或取消受控任务 | Web 或 `ahub retry` / `ahub cancel` | 手机上无 CLI |
| 确认原生活动 `interaction_needed` | Web「原生活动」页 | 同上 |
| 临时派发一个受控任务 | Web 任务中心、`ahub run` 或 Grok Bot | 需要切换到另一个 App 或 Bot |

### 1.3 方案定位

在现有 `hub-worker` 内新增 Discord Interactions HTTP 端点，以 Slash Command、按钮和表单弹窗（Modal）作为**结构化移动指令台**。该方案不引入常驻进程，不调用大模型，所有业务动作复用现有领域函数与鉴权边界。

身份模型对齐现行 Grok Bot：**每个 Discord Bot 是一个独立凭证入口，绑定一个现有 Key**。运维者可以只建一个 Bot，也可以按机器或用途建多个 Bot，各自持有不同权限。

---

## 2. 设计目标与明确边界

### 2.1 设计目标

1. **零常驻进程**：只使用 Discord HTTP Interactions，不连接 Discord Gateway；入站全部落在现有 Cloudflare Worker。
2. **按 Bot 绑定、复用鉴权模型**：每个 Discord 应用绑定一个现有 `api_keys` 记录，所有动作以该 Key 的 `scope`、`allowed_nodes`、`allowed_board_prefixes` 执行；不新增并行的权限体系。
3. **支持多 Bot**：同一控制面可登记多个 Discord 应用，例如一个 `admin` 运维 Bot 与若干按机器限定的 `client` Bot，分工方式与现行 Grok Bot 一致。
4. **可点即办的通知卡片**：阻塞提问、待审批、失败任务、待互动原生活动以带按钮的卡片送达 Discord，点按钮即完成答复、放行、重试或确认。
5. **轻量派单**：派单命令通过自动补全选择节点与工作区，通过 Modal 输入长 Prompt，派发 `depth = 0` 的受控任务。
6. **结果回流复用现有路由**：派单后的完成通知走 `0011` 路由规则与统一投递账本，不新建第二条回调链路。

### 2.2 明确不做

1. **不做自然语言对话式派单**：不读取频道消息内容，不申请 `MESSAGE_CONTENT` 特权意图，不在 Worker 内调用大模型解析意图。
2. **不把 Discord 作为真源**：D1 仍是唯一状态真源；Discord 卡片只是可过期的视图，任何点击都按 D1 当前状态重新校验。
3. **不做自动审批**：按钮只代表白名单用户的人工决策；不提供「全部放行」「自动答复」类批量动作。
4. **不做公开多租户 Bot**：每个应用在 Developer Portal 关闭「Public Bot」，仅安装到运维者的私有服务器。
5. **不替代 Web 控制台**：完整输出、DAG 视图、节点控制与渠道配置仍只在 Web 提供；Discord 侧只回显脱敏摘要与跳转链接。
6. **不改变受控执行不变量**：`max_depth = 1`、`workdir` 互斥锁、终态不可逆与租约过期标记 `failed` 均保持不变。

---

## 3. Discord 平台约束

以下约束来自 Discord 官方文档，是本方案的硬边界：

| 约束 | 内容 | 对设计的影响 |
| --- | --- | --- |
| 请求签名 | 每个请求携带 `X-Signature-Ed25519` 与 `X-Signature-Timestamp`；以 `timestamp + rawBody` 为消息、应用 Public Key 为公钥做 Ed25519 验签；验签失败必须返回 `401` | 必须读取原始请求体后再解析 JSON；验签前不得访问业务数据 |
| 每个应用一把公钥 | Public Key 属于单个 Discord 应用 | 多 Bot 场景下必须先确定是哪个应用，才能选出验签公钥，见 4.1 节 |
| 端点校验 | 在 Developer Portal 保存 Interactions Endpoint URL 时，Discord 会发送 `PING`（`type: 1`），并探测非法签名请求 | 端点须对 `PING` 返回 `{ "type": 1 }`，对非法签名返回 `401` |
| 首次响应时限 | 收到交互后须在 3 秒内返回初始响应 | 写操作一律先返回延迟响应，再在 `ctx.waitUntil` 中执行 |
| 交互令牌 | `interaction.token` 在 15 分钟内有效，用于 `PATCH /webhooks/{application.id}/{interaction.token}/messages/@original` 与追加消息 | 15 分钟内的结果回写走令牌；超时后的结果走投递账本 |
| 交互类型 | `1 PING`、`2 APPLICATION_COMMAND`、`3 MESSAGE_COMPONENT`、`4 APPLICATION_COMMAND_AUTOCOMPLETE`、`5 MODAL_SUBMIT` | 路由层按 `type` 判别，未知类型返回 `400` |
| 响应类型 | `1 PONG`、`4 CHANNEL_MESSAGE_WITH_SOURCE`、`5 DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE`、`6 DEFERRED_UPDATE_MESSAGE`、`7 UPDATE_MESSAGE`、`8 APPLICATION_COMMAND_AUTOCOMPLETE_RESULT`、`9 MODAL` | 命令用 `5`，按钮用 `6`，打开表单用 `9`，自动补全用 `8` |
| 仅自己可见 | 响应 `flags: 64`（`EPHEMERAL`）只对触发者可见 | 命令回执默认使用 `EPHEMERAL`，避免在共享频道暴露信息 |
| `custom_id` | 组件与 Modal 的 `custom_id` 最长 100 字符，由应用自定义 | 采用带版本前缀的紧凑编码，见 5.5 节 |
| 交互组件来源 | 手动创建的 Webhook 只能发送非交互组件；交互按钮须由应用拥有的 Webhook 或 Bot 发送；按钮点击回传给发送该消息的应用 | 卡片由哪个 Bot 发出，点击就回到哪个 Bot 的入站地址，见 5.6 节 |
| 命令注册 | 全局命令通过 `PUT /applications/{application.id}/commands` 覆盖式注册；`integration_types` 与 `contexts` 仅对全局命令生效 | 每个 Bot 分别同步自己的命令，见 6.4 节 |

---

## 4. 总体架构

```mermaid
sequenceDiagram
    participant U as Discord 用户
    participant D as Discord
    participant W as hub-worker
    participant DB as D1
    participant Q as NOTIFY_QUEUE
    participant H as NodeHub DO

    U->>D: /ahub run 或点击卡片按钮
    D->>W: POST /api/v1/discord/interactions/{application_id}
    W->>DB: 按 application_id 读取 discord_apps（Public Key、绑定 Key、白名单）
    W->>W: Ed25519 验签 + 时间戳窗口
    alt 应用停用、Key 吊销或用户不在白名单
        W-->>D: type 4 EPHEMERAL「未授权」
    else 已授权
        W-->>D: type 5 / 6 延迟响应（3 秒内）
        W->>DB: ctx.waitUntil 中以绑定 Key 调用现有领域函数
        W->>H: 广播 run / board / native_event 更新
        W->>D: PATCH /webhooks/{app}/{token}/messages/@original
    end
    Note over W,Q: 任务完成等后续事件经 0011 路由规则入队
    Q->>D: 以该 Bot 的 Token 调用 POST /channels/{channel_id}/messages 发送交互卡片
```

### 4.1 入站端点与 Cloudflare Access

- 每个 Bot 一个入站地址：`POST /api/v1/discord/interactions/{application_id}`。Web 在登记 Bot 后展示该地址，运维者将其填入对应应用的 Interactions Endpoint URL。
- 地址中携带 `application_id`，Worker 才能在验签前选出该应用的 Public Key。`application_id` 不是秘密；即使被冒用，没有对应私钥也无法通过验签。
- 该路径位于 `/api/*` 下，已在 `wrangler.jsonc` 的 `run_worker_first` 中由 Worker 优先处理，并且现行部署已对 `/api/*` 配置 Access `Bypass`（见 [03-api-and-ws-protocol.md](../03-api-and-ws-protocol.md) §1）。因此**不需要修改 Cloudflare Access 策略**。
- 该路由在 `authenticateRequest` 之前单独分派，不接受 `Bearer`、`CF_Authorization` 或 `Cf-Access-Jwt-Assertion`；唯一的入站凭据是 Discord Ed25519 签名。

### 4.2 处理流水线

1. 校验路径中的 `application_id` 为 Discord Snowflake（17–20 位十进制）；格式不符返回 `404`。
2. 读取原始请求体（`await request.text()`），拒绝超过 64 KiB 的请求体。
3. 按 `application_id` 读取 `discord_apps` 记录；不存在或 `enabled = 0` 返回 `404`。
4. 校验 `X-Signature-Timestamp` 为十进制秒级时间戳，且与当前时间相差不超过 300 秒（本项目附加的重放窗口，不是 Discord 强制要求）。
5. 使用该记录的 Public Key 执行 `crypto.subtle.verify("Ed25519", publicKey, signature, timestamp + rawBody)`。失败返回 `401`，不写日志正文。
6. 解析 JSON；校验载荷中的 `application_id` 与路径一致，不一致返回 `401`。
7. 按 `type` 判别；`PING` 直接返回 `{ "type": 1 }`。
8. 从 `interaction.member.user.id` 取得操作者 ID（命令只注册服务器上下文 `contexts: [0]`，缺少 `member` 的交互按未授权处理），校验其在该 Bot 的 `allowed_user_ids` 中，并确认绑定 Key 仍有效；随后构造 `AuthPrincipal`。
9. 按交互类型分派到命令、组件、Modal 或自动补全处理器。

步骤 3 是验签前唯一一次 D1 读取，按主键查询单行；不存在的应用在此处直接拒绝，不进入后续流程。

### 4.3 执行模型

| 交互 | 初始响应 | 后续动作 |
| --- | --- | --- |
| 只读命令（`status`、`nodes`、`inbox`） | `type 5` + `EPHEMERAL` | `ctx.waitUntil` 查询 D1，`PATCH .../messages/@original` 回写 |
| 写命令 `retry` | `type 5` + `EPHEMERAL` | `ctx.waitUntil` 调用领域函数并回写结果 |
| 写命令 `cancel` | `type 5` + `EPHEMERAL` | `ctx.waitUntil` 读取任务并回写带「确认取消」按钮的确认卡片，点击确认后才调用领域函数 |
| `run` 带 `prompt` | `type 5` + `EPHEMERAL` | `ctx.waitUntil` 写入派单草稿并回写带「确认派发」按钮的确认卡片 |
| `run` 未带 `prompt` | 同步写入派单草稿后返回 `type 9` 打开 Modal | Modal 提交后补全草稿并回写确认卡片 |
| 确认按钮（派发或取消） | `type 6` | `ctx.waitUntil` 调用领域函数，再 `PATCH` 确认卡片为结果 |
| 卡片按钮 | `type 6` | `ctx.waitUntil` 调用领域函数，再 `PATCH` 原卡片为终态并移除按钮 |
| 卡片「自定义回答」按钮 | `type 9` 打开 Modal | Modal 提交后按卡片按钮处理 |
| 自动补全 | `type 8`（同步，最多 25 项） | 无 |

写操作的副作用全部在 `ctx.waitUntil` 中执行，原因是 3 秒时限包含网络往返，D1 写入与 `NodeHub` 广播不应占用初始响应路径。领域函数本身已具备幂等或 CAS 语义（见 5.4 节），因此 Discord 侧重复投递同一交互不会产生重复副作用。

---

## 5. 详细设计

### 5.1 身份模型：按 Bot 绑定

**绑定对象**：一个 Discord 应用（Bot）对应一条 `discord_apps` 记录，绑定一个现有 `api_keys.id`。动作权限完全由该 Key 决定。

| 字段 | 说明 |
| --- | --- |
| `application_id` | Discord 应用 ID（Snowflake），主键 |
| `name` | 显示名称；登记时从 Discord 读取应用名称写入，可修改 |
| `key_id` | 外键 `api_keys(id) ON DELETE CASCADE`，仅允许 `admin` 或 `client` Scope，禁止 `node` |
| `public_key` | 应用 Public Key（64 位十六进制），用于验签；公钥不是秘密，明文存储 |
| `bot_token_ciphertext` | Bot Token，用 `WEBHOOK_ENCRYPTION_KEY` 经 `AES-256-GCM` 加密存储，任何接口不回显 |
| `allowed_user_ids_json` | 允许操作此 Bot 的 Discord 用户 ID 数组，**必须非空**，最多 10 项 |
| `command_name` | 该 Bot 注册的顶层命令名，默认 `ahub`，须匹配 `^[a-z0-9_-]{1,32}$` |
| `enabled` | 启停开关 |
| `last_used_at` | 最近一次成功执行动作的时间 |

**与 Grok Bot 的对应关系**：

| 维度 | Grok Bot（现行） | Discord Bot（本方案） |
| --- | --- | --- |
| 身份 | 一个 `client` Key，例如 `grok-bot-macmini` | 一个 Discord 应用，绑定一个 `admin` 或 `client` Key |
| 收指令 | Bot 持 Key 调用 `ahub` CLI | Discord 把交互发到该 Bot 的入站地址，Worker 以绑定 Key 执行 |
| 发通知 | Key 上加密存储的 Webhook | 该 Bot 加密存储的 Bot Token |
| 权限 | Key 的 Scope 与 `allowed_nodes` | 相同 |
| 多实例 | 每台机器一个 Grok Bot | 可每台机器或每种用途一个 Discord Bot |

**用户白名单的作用**：Bot 安装在服务器后，同服务器其他成员也能调用它的命令。`allowed_user_ids` 限定谁能触发动作，不承担权限分级。单人使用时只填自己的用户 ID。白名单为空数组时拒绝登记，**不存在「空数组表示全部允许」的语义**。

**登记校验**（`POST /api/v1/discord/apps`，在边界一次性完成）：

1. `application_id` 为 Snowflake；`public_key` 为 64 位十六进制；`allowed_user_ids` 非空且每项为 Snowflake。
2. `key_id` 指向未吊销的 `admin` 或 `client` Key。
3. 以 Bot Token 调用 `GET {DISCORD_API_BASE}/applications/@me`，确认返回的 `id` 等于 `application_id`、`verify_key` 等于 `public_key`，并取回应用名称。任一不符返回 `400 DISCORD_APP_VERIFY_FAILED`，不落库。

**Fail-Closed 规则**：

- 应用未登记或已停用：入站返回 `404`。
- 操作者不在白名单、绑定 Key 已吊销（`revoked_at IS NOT NULL`）：返回 `type 4` + `EPHEMERAL`「当前 Discord 账号未授权」，不产生任何 D1 写入。
- 吊销 Key 时，`discord_apps` 记录保留但立即失效；删除 Key 时级联删除。

**主体构造**：新增 `AuthPrincipal.kind = "discord_app"`，其余字段从绑定的 Key 载入，与 `api_key` 主体一致。后续所有 `requireScope`、`ensureNodeAllowedForClient`、`ensureRunAccessible` 与协同板前缀校验原样生效。

### 5.2 能力矩阵

能力取决于该 Bot 绑定 Key 的 Scope，不在 Discord 层额外放大：

| Discord 动作 | 复用的领域函数 / 接口 | 绑定 `admin` Key | 绑定 `client` Key |
| --- | --- | --- | --- |
| `status`、`nodes` | `listRuns`、`listNodes` | 全部 | 仅允许节点与本 Key 创建的任务 |
| `run` | `createRun`（`POST /api/v1/runs`） | 可用 | 受 `allowed_nodes` 限制 |
| 取消任务 | `cancelRun`（`POST /api/v1/runs/:id/cancel`） | 可用 | 仅本 Key 创建的任务 |
| 重试任务 | `retryRun`（`POST /api/v1/runs/:id/retry`） | 可用 | 仅本 Key 创建的任务 |
| 放行 `needs_approval` | `resolveRunApproval`（`POST /api/v1/runs/:id/resolve`） | 可用 | 仅本 Key 创建的任务 |
| 回答协同板提问 | `answerBoardQuestion`（`POST /api/v1/board/messages/:id/answer`） | 可用 | 不可用（现行接口仅限 `admin`） |
| 确认原生活动 | `ackNativeEvent`（`POST /api/v1/native-events/:id/ack`） | 可用 | 不可用（现行接口仅限 `admin`） |
| `inbox` | 协同板未答提问 + `needs_approval` 任务 + 未确认原生互动 | 全部三类 | 仅本 Key 可见的 `needs_approval` 任务 |

### 5.3 命令集

每个 Bot 只注册一个顶层命令（名称取自 `command_name`，默认 `/ahub`），以子命令组织，便于一次性覆盖式同步。多个 Bot 在同一服务器都使用 `/ahub` 时，Discord 命令列表会标注来源应用；也可为不同 Bot 设置不同命令名，例如 `/mac`、`/mbp`。

| 子命令 | 参数 | 说明 |
| --- | --- | --- |
| `run` | `node`（自动补全，必填）、`workdir`（自动补全，必填）、`agent`（固定选项）、`prompt`（可选）、`model`（可选）、`effort`（可选） | 省略 `prompt` 时打开 Modal，使用段落输入框录入长文本 |
| `status` | `run_id`（可选，自动补全最近任务） | 无参数时列出最近 10 条可见任务 |
| `inbox` | 无 | 以 `EPHEMERAL` 卡片列出待办，并附操作按钮 |
| `nodes` | 无 | 列出可见节点在线状态、并发与默认 Agent |
| `cancel` | `run_id`（自动补全活跃任务） | 取消单个任务，不级联 |
| `retry` | `run_id`（自动补全失败或已取消任务） | 创建替代任务并重绑下游 |

**自动补全数据源**（均按该 Bot 主体的可见性过滤）：

- `node`：`listNodes` 结果。
- `workdir`：所选节点 `nodes.workspaces_json` 的 `key` 与 `path`，按用户已输入文本做前缀与子串匹配。
- `run_id`：最近任务，标签显示「节点 · 项目 · 状态 · 摘要前 40 字」。

**派单字段映射**：

| `createRun` 字段 | 取值 |
| --- | --- |
| `node_id`、`workdir`、`agent`、`model`、`effort` | 来自命令参数 |
| `prompt` | 来自参数或 Modal，落库前沿用现行脱敏与长度校验 |
| `idempotency_key` | `discord:<发起 run 子命令的 interaction.id>`（即派单草稿主键），防止同一草稿重复确认时重复派单 |
| `actor_profile` | `discord@<操作者用户 ID>`，满足现行 `^[a-z0-9][a-z0-9._@-]{0,39}$` 约束 |
| `labels` | 服务端写入保留键 `ahub.source=discord` 与 `ahub.discord_app=<application_id>`（`client` 侧不可伪造） |
| `notify` | 不设置；结果回流走 0011 路由规则 |
| `created_by_key_id` | 该 Bot 绑定的 Key |

派单成功后，回写 `run_id`、`thread_id`、脱敏后的 Prompt 摘要与 Web 任务链接。

### 5.4 卡片动作与幂等

| 卡片来源事件 | 按钮 | 领域动作 | 幂等或并发保护 |
| --- | --- | --- | --- |
| 协同板 `question_opened` | 每个 `question_options` 一个按钮，外加「自定义回答」 | `answerBoardQuestion` | 现行单语句 CAS（`question_state = 'open'`） |
| `run_needs_approval` | 「打开远控」（Link Button，指向 `remote_control_url`）、「已审批，放行」、「取消任务」 | `resolveRunApproval` / `cancelRun` | 现行 CAS 状态迁移 |
| `run_failed` | 「重试」、「在 Web 查看」（Link Button） | `retryRun` | `retryRun` 对已重试过的失败任务仍会再建替代任务，不会返回 `409`；因此 Discord 侧先检查是否已存在 `retry_of_run_id` 指向该任务的替代任务，存在即按过期卡片处理，否则以 `discord:rty:<run_id>` 为幂等键调用 |
| 原生 `interaction_needed` | 「标记已处理」、「打开任务中心」（Link Button） | `ackNativeEvent` | `ack_at` 已存在时视为成功 |

**按钮权限随发送 Bot 走**：卡片的按钮点击回传给发送该卡片的应用，因此按发送 Bot 的绑定 Key 鉴权。若路由规则把「回答协同板提问」卡片投递给绑定 `client` Key 的 Bot，点击会被领域层拒绝；Web 在创建此类路由时提示「目标 Bot 的 Key 无权执行此类动作」。

**过期卡片处理**：同一事项可能已在 Web、CLI 或其他 Discord 卡片中处理。领域函数返回 `409 INVALID_STATE_TRANSITION` 或 `404 NOT_FOUND` 时，Worker 将原卡片更新为「已由其他入口处理」并移除按钮，不视为错误。

**高风险动作二次确认**：「取消任务」与 `run` 在执行前展示一次确认按钮（`custom_id` 带 `confirm` 参数），避免误触（Q3 = A）。`custom_id` 容纳不下节点、工作区与 Prompt，因此 `run` 的待确认参数保存在 `discord_run_drafts` 草稿行中（见 6.1 节），确认按钮只携带草稿主键。

### 5.5 `custom_id` 编码

格式：`ahub:v1:<action>:<entity_id>[:<arg>]`

| `action` | `entity_id` | `arg` | 示例 |
| --- | --- | --- | --- |
| `ans` | `msg_<ulid>` | 选项下标 `0`–`7` | `ahub:v1:ans:msg_01M8...:2` |
| `ansm` | `msg_<ulid>` | 无（打开 Modal） | `ahub:v1:ansm:msg_01M8...` |
| `res` | `run_<ulid>` | 无 | `ahub:v1:res:run_01M8...` |
| `can` | `run_<ulid>` | 无或 `confirm` | `ahub:v1:can:run_01M8...:confirm` |
| `rty` | `run_<ulid>` | 无 | `ahub:v1:rty:run_01M8...` |
| `ack` | `evt_<ulid>` | 无 | `ahub:v1:ack:evt_01M8...` |
| `run` | 发起 `run` 子命令的交互 ID（Snowflake） | `confirm` | `ahub:v1:run:1234567890123456789:confirm` |
| `runp` | 发起 `run` 子命令的交互 ID（Snowflake） | 无（Prompt 输入 Modal） | `ahub:v1:runp:1234567890123456789` |

规则：

- 协同板答复使用选项下标而非选项原文，避免超过 100 字符与注入。
- `custom_id` 仅作为路由线索。每次点击都重新执行 Bot 记录查询、白名单校验与领域鉴权；`custom_id` 中不携带任何权限或身份信息。
- 解析失败或 `v1` 以外的版本一律返回 `EPHEMERAL`「卡片已失效」。

### 5.6 出站交互卡片：Discord 渠道新增 Bot 发送方式

手动创建的 Webhook 无法携带交互按钮，因此为现有 `discord` 渠道增加发送方式维度，而不是新增渠道种类：

| `discord_transport` | 引用与凭据 | 发送请求 | 能力 |
| --- | --- | --- | --- |
| `webhook`（现行默认） | 加密存储的 `webhook_url` | `POST <webhook_url>` | 只读通知，可带 Link Button |
| `bot`（新增） | `discord_app_id` 引用一条 `discord_apps` 记录；渠道密文只存目标 `channel_id` | 以该 Bot 的 Token 调用 `POST {DISCORD_API_BASE}/channels/{channel_id}/messages`，`Authorization: Bot <token>` | 交互卡片，支持 5.4 节全部按钮 |

**选择理由**：`notification_routes.channel_kind` 与 `notification_deliveries.channel_kind` 继续使用 `discord`，不需要重建这两张表的 `CHECK` 约束；发送方式差异封装在渠道记录与密文的判别联合中：

```ts
type DiscordChannelSecret =
  | { kind: "discord"; transport: "webhook"; webhook_url: string; username?: string }
  | { kind: "discord"; transport: "bot"; channel_id: string };
```

`transport = 'bot'` 的渠道在 `notification_channels.discord_app_id` 上保存所引用的应用 ID。

**有效性判定**：渠道所引用的 Bot 不存在、已停用或绑定 Key 已吊销时，该渠道视为无效；路由规则显示「渠道已停用/失效」，投递按 `CHANNEL_UNBOUND_OR_REVOKED` Fail-Closed。

**投递消费端**：

- 按事件类型组装 Embed 与 `components`（每行最多 5 个按钮）。
- 收到 `429` 时读取响应体 `retry_after`，以 `message.retry({ delaySeconds })` 重试；`401` / `403` / `404` 视为 `rejected` 并写入 `DISCORD_DELIVERY_FAILED`。
- 发送成功后，将 Discord 返回的 `message.id` 写入 `notification_deliveries.external_message_id`，供 Slice D 跨入口刷新卡片使用。

### 5.7 输出与脱敏

- 所有回写文本先经 `redactSecrets`，再按 Discord 字段上限截断（Embed 描述截断到 2000 字符以内）。
- 只回显 `summary` 与脱敏 Prompt 预览，不回显 `output_md` 全文；完整输出通过 Link Button 跳转 Web。
- 命令回执默认 `EPHEMERAL`；卡片只投递到路由规则指定的私有频道。

### 5.8 配置项

每个 Bot 的 Application ID、Public Key 与 Bot Token 均登记在 D1，不再使用全局 Worker 变量。全局配置只保留：

| 名称 | 类型 | 说明 |
| --- | --- | --- |
| `WEBHOOK_ENCRYPTION_KEY` | Secret（现行） | 复用现有加密密钥加密 Bot Token |
| `DISCORD_API_BASE` | `vars`（仅测试） | 默认 `https://discord.com/api/v10`；评测环境指向本地 Mock 服务 |

`WEBHOOK_ENCRYPTION_KEY` 缺失时，登记 Bot 返回 `503`（错误码 `DISCORD_NOT_CONFIGURED`）。

---

## 6. 契约变更草案

### 6.1 D1 迁移 `0012_discord_apps.sql`

```sql
PRAGMA foreign_keys = ON;

-- 1. Discord 应用（Bot）登记与 Key 绑定
CREATE TABLE IF NOT EXISTS discord_apps (
  application_id TEXT PRIMARY KEY,                  -- Discord Snowflake（17–20 位十进制）
  name TEXT NOT NULL DEFAULT '',
  key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL,                         -- 64 位十六进制 Ed25519 公钥
  bot_token_ciphertext TEXT NOT NULL,               -- AES-256-GCM（v1:iv:ct）
  allowed_user_ids_json TEXT NOT NULL,              -- 非空 Snowflake 数组，应用层校验
  command_name TEXT NOT NULL DEFAULT 'ahub',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_discord_apps_key
  ON discord_apps (key_id);

-- 2. Discord 渠道发送方式与引用的 Bot（新增列，无需重建表）
ALTER TABLE notification_channels
  ADD COLUMN discord_transport TEXT NOT NULL DEFAULT 'webhook'
  CHECK (discord_transport IN ('webhook', 'bot'));

ALTER TABLE notification_channels
  ADD COLUMN discord_app_id TEXT
  REFERENCES discord_apps(application_id) ON DELETE SET NULL;

-- 3. 记录外部平台消息 ID，供卡片刷新使用
ALTER TABLE notification_deliveries
  ADD COLUMN external_message_id TEXT NOT NULL DEFAULT '';

-- 4. run 子命令二次确认草稿（Q3 = A；15 分钟有效，Cron 清理）
CREATE TABLE IF NOT EXISTS discord_run_drafts (
  interaction_id TEXT PRIMARY KEY,                  -- 发起 run 子命令的交互 ID（Snowflake）
  application_id TEXT NOT NULL REFERENCES discord_apps(application_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,                            -- 发起者 Discord 用户 ID，确认时必须一致
  node_id TEXT NOT NULL,
  workdir TEXT NOT NULL,
  agent TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  prompt TEXT NOT NULL DEFAULT '',                  -- '' 表示等待 Modal 录入
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_discord_run_drafts_expires
  ON discord_run_drafts (expires_at);
```

说明：

- `discord_apps.key_id` 的 Scope 约束（禁止 `node`）与 `allowed_user_ids_json` 非空约束由应用层在写入时校验，原因是 SQLite `CHECK` 无法引用其他表，且数组内容校验放在边界解析更清晰。
- SQLite 允许 `ALTER TABLE ADD COLUMN` 携带 `REFERENCES`，前提是该列默认值为 `NULL`；`discord_app_id` 满足该条件。
- 删除 Bot 时，引用它的渠道 `discord_app_id` 置空，渠道随即判定无效，不会误用其他 Bot 发送。

### 6.2 管理接口（全部仅限 `admin`）

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/v1/discord/apps` | 列出已登记 Bot：`application_id`、`name`、绑定 Key 名称与 Scope、`allowed_user_ids`、`command_name`、`enabled`、有效性、`interactions_url`、`last_used_at`；不返回 `bot_token` |
| `POST /api/v1/discord/apps` | 请求 `{ application_id, public_key, bot_token, key_id, allowed_user_ids, command_name? }`；按 5.1 节登记校验，成功返回 `201` |
| `PATCH /api/v1/discord/apps/:application_id` | 请求 `{ key_id?, bot_token?, allowed_user_ids?, command_name?, enabled?, name? }`；省略 `bot_token` 时保留原密文，更新 `bot_token` 时重新执行 `GET /applications/@me` 校验 |
| `DELETE /api/v1/discord/apps/:application_id` | 删除登记；引用它的渠道转为无效 |
| `POST /api/v1/discord/apps/:application_id/commands/sync` | 以该 Bot 的 Token 调用 `PUT /applications/{application.id}/commands` 覆盖式注册 5.3 节命令，返回 Discord 侧命令数量；Discord 调用失败返回 `400 DISCORD_APP_VERIFY_FAILED` |

`notification_channels` 的创建与更新请求新增 `discord_transport`、`discord_app_id` 与 `channel_id` 字段：`transport = 'bot'` 时 `discord_app_id` 与 `channel_id` 必填且须为 Snowflake，`webhook_url` 禁止出现；`transport = 'webhook'` 时反之。

### 6.3 新增错误码

| 错误码 | HTTP | 场景 |
| --- | --- | --- |
| `DISCORD_NOT_CONFIGURED` | `503` | `WEBHOOK_ENCRYPTION_KEY` 缺失，无法加密或解密 Bot Token |
| `DISCORD_APP_VERIFY_FAILED` | `400` | 登记、更新或同步命令时调用 Discord 失败，或 `GET /applications/@me` 返回的 `id` / `verify_key` 与请求不符 |
| `DISCORD_SIGNATURE_INVALID` | `401` | 验签失败、时间戳超出窗口或载荷 `application_id` 与路径不一致；响应体不含细节 |
| `DISCORD_USER_NOT_ALLOWED` | 交互内 `EPHEMERAL` 文案 | 操作者不在白名单或绑定 Key 已吊销（HTTP 层仍返回 `200` 交互响应） |

### 6.4 命令注册

每个 Bot 通过 `POST /api/v1/discord/apps/:application_id/commands/sync` 独立注册自己的全局命令，设置 `integration_types: [0]`（仅服务器安装）与 `contexts: [0]`（仅服务器频道）。v1 不开放私信上下文，见 Q2。修改 `command_name` 后需重新同步。

---

## 7. 安全模型

| 威胁 | 控制措施 |
| --- | --- |
| 伪造 Discord 请求 | 按路径中的 `application_id` 取公钥做 Ed25519 验签；失败返回 `401`；载荷 `application_id` 必须与路径一致 |
| 冒用他人应用 ID 探测 | 未登记或停用的应用返回 `404`；验签前只做一次主键查询，不做任何写入 |
| 重放已签名请求 | 300 秒时间戳窗口；写操作依赖 `idempotency_key = discord:<interaction.id>` 与领域 CAS |
| 同服务器其他成员调用 Bot | 每个 Bot 的用户白名单必须非空；不在名单即拒绝，无写入；应用关闭「Public Bot」并只安装到私有服务器 |
| 篡改 `custom_id` 越权 | `custom_id` 不承载权限；每次点击重新执行 Bot 记录、白名单与领域鉴权 |
| Discord 账号被盗 | 能力上限等于该 Bot 绑定 Key；建议启用 Discord 两步验证；停用 Bot、移出白名单或吊销 Key 即刻生效；`run` 与取消动作二次确认 |
| 共享频道信息泄露 | 命令回执默认 `EPHEMERAL`；卡片仅发往路由规则指定的私有频道；所有文本先脱敏 |
| Bot Token 泄露 | 加密存入 D1，任何接口与日志不回显；登记时校验 Token 与应用一致；Developer Portal 重置后通过 `PATCH` 更新 |
| 多 Bot 权限串用 | 入站按路径定位 Bot，出站渠道显式引用 Bot；两侧都不回退到其他 Bot |
| Access 绕行 | 端点不接受任何 Web 或 Bearer 凭据，唯一入站凭据是 Discord 签名；其他 `/api/*` 路由的鉴权不受影响 |
| 递归委派 | Discord 派发的任务固定 `depth = 0`，`max_depth = 1` 门禁不变 |

---

## 8. 分期切片

| 切片 | 能力 | 契约与迁移 | 验收门禁 |
| --- | --- | --- | --- |
| **Slice A：只读指令台** | Bot 登记 CRUD、按应用 ID 的入站地址、验签、`PING`、白名单、命令同步、`status` / `nodes` / `inbox`（只读） | `0012` 第 1 部分、`AuthPrincipal.kind` 扩展、6.2 节接口 | 单测覆盖验签正反例、路径与载荷应用 ID 不一致、白名单外用户与吊销 Key 的 Fail-Closed；变异门禁：跳过验签、跳过白名单校验、空白名单放行三项必须被检出；`make eval-fast` |
| **Slice B：派单与任务操作** | `run`（Modal + 自动补全 + 确认）、`cancel`（确认）/ `retry`、延迟响应回写 | `0012` 第 4 部分（`discord_run_drafts`） | Substrate 不变量：Discord 派单生成 `depth = 0`、`ahub.source=discord` 标签与幂等去重；`client` Key Bot 越权节点返回拒绝；两个 Bot 分别绑定不同 Key 时权限互不串用 |
| **Slice C：交互卡片** | `discord_transport = 'bot'`、5.4 节全部按钮、过期卡片处理 | `0012` 第 2、3 部分、渠道请求字段扩展 | 本地 Mock Discord REST 验证卡片组件结构、`429 retry_after` 重试与按钮动作的 UI==D1 一致性；删除 Bot 后渠道失效且零投递；`make eval-ui` |
| **Slice D：跨入口卡片刷新（Wave 2 M1）** | 在 Web / CLI / Cron 处理事项（`cancelRun` / `resolveRunApproval` / `completeRun` / `ackNativeEvent` / `answerBoardQuestion` / `expireOpenBoardQuestions`）后，经 `NOTIFY_QUEUE` `{ kind: "discord_card_sync", source_kind, source_id }` 按 `external_message_id` 异步刷新对应 Discord 卡片为终态并移除动作按钮 | 无新增迁移（契约见 `docs/02` §5.3.1 与 `docs/03` §4.6） | 同一提问/审批/原生活动在 Web / CLI / Cron 终结后，Discord 卡片在一次队列周期内变为终态；覆盖 `200`/`403`/`404`/`429`/`5xx` 处置、保持 `external_message_id` 零对外暴露并通过变异门禁 |

每个切片的评测要求：

- Ed25519 测试密钥对在测试内用 `crypto.subtle.generateKey("Ed25519")` 生成，不提交任何真实 Public Key、Bot Token 或 Discord 用户 ID。
- Mock Discord REST 服务提供 `GET /applications/@me`、命令注册、消息发送与交互回写接口，记录收到的请求，断言路径、`Authorization` 头与组件结构。
- 新增断言须按 [07-eval-framework.md](../07-eval-framework.md) 通过变异门禁。

---

## 9. 部署与配置步骤（Slice A 起适用）

以下步骤以单个 `admin` Bot 为例；多 Bot 时对每个应用重复步骤 1–6。

1. 在 [Discord Developer Portal](https://discord.com/developers/applications) 创建应用，在「General Information」复制 Application ID 与 Public Key。
2. 在「Bot」页面重置并复制 Bot Token；关闭「Public Bot」。
3. 在「Installation」页面仅保留 Guild Install，勾选 `applications.commands` 与 `bot` 权限范围，Bot 权限至少包含「View Channels」「Send Messages」「Embed Links」，用安装链接将应用加入私有服务器。
4. 在 Discord 客户端「设置 -> 高级」开启「开发者模式」，右键自己的头像选择「复制用户 ID」。
5. 在 Web「API Keys」中为目标 Key（建议新建专用 `admin` Key，例如 `discord-owner`）选择「添加 Discord Bot」，填写 Application ID、Public Key、Bot Token 与自己的用户 ID。保存时控制面会向 Discord 校验 Token 与应用是否匹配。
6. 复制 Web 显示的入站地址 `https://ahub.bobocai.win/api/v1/discord/interactions/<application_id>`，填入 Developer Portal「General Information」的 Interactions Endpoint URL 并保存。Discord 会立即发送 `PING` 与非法签名探测，保存成功即表示验签链路正常。
7. 在 Web 对该 Bot 点击「同步命令」。
8. Slice C 上线后，在「通知渠道 -> 外部渠道」新建 `discord_transport = 'bot'` 的 Discord 渠道，选择该 Bot 并填写目标频道 ID（频道右键「复制频道 ID」），再在「路由规则」为需要的设备与项目绑定该渠道。

---

## 10. 备选方案对比

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 按 Discord 用户 ID 绑定 Key（v1.0） | 不采用 | 一个用户只能对应一个 Key；单人只有一个 Discord 账号时无法按机器或用途分权；全局唯一的 Bot 凭据无法支持多 Bot |
| 常驻 Discord Gateway Bot | 不采用 | 需要额外常驻进程与稳定的 Gateway 长连接；本方案的结构化指令不需要读取消息内容 |
| 单一入站地址、从未验签载荷读取 `application_id` 选公钥 | 不采用 | 安全上等价（验签仍会失败），但违背「验签前不解析载荷」的边界纪律；路径区分更直观，且每个应用在 Developer Portal 填写各自地址 |
| 新增 `discord_bot` 渠道种类 | 不采用 | 需重建 `notification_channels`、`notification_routes`、`notification_deliveries` 三张表的 `CHECK` 约束；以 `discord_transport` 与 `discord_app_id` 两列表达即可 |
| Bot Token 存为 Worker Secret | 不采用 | 多 Bot 时需要为每个 Bot 新增 Secret 并重新部署；加密存入 D1 与现行 Bot Webhook 的存储方式一致 |
| Discord 侧独立权限表 | 不采用 | 会形成与 `api_keys` 并行的第二套权限；绑定现有 Key 可直接复用全部作用域校验 |

---

## 11. 裁决记录

2026-11-30 裁决：Q1–Q4 全部采用推荐项（Q1 = A、Q2 = A、Q3 = A、Q4 = B）。

| 编号 | 问题 | 选项 | 推荐与裁决 |
| --- | --- | --- | --- |
| Q1 | 首个 Bot 绑定哪类 Key | A：专用 `admin` Key（如 `discord-owner`）；B：专用 `client` Key | **A**。回答协同板提问与确认原生活动是本方案的核心价值，现行接口仅限 `admin`；风险通过私有服务器、用户白名单、Discord 两步验证与二次确认收敛。按机器限定的 `client` Bot 可后续按需增加 |
| Q2 | 卡片投递位置 | A：私有服务器频道；B：Bot 私信 | **A**（v1）。频道可按项目拆分，且无需处理私信可达性；私信待实测 Bot 与用户共享服务器时的送达行为后再评估 |
| Q3 | `run` 是否强制二次确认 | A：强制；B：仅 Modal 提交即派发 | **A**。确认卡片展示节点、工作区、Agent 与 Prompt 摘要，误触成本高于一次点击 |
| Q4 | 是否实施 Slice D | A：实施；B：仅依赖点击时的过期提示 | **B**（Slice C 先行），**2026-12-01 随 [RFC-0003](RFC-0003-architecture-consolidation.md) D3-M1 修订为 A**：在 Wave 2 中零迁移补齐 `NOTIFY_QUEUE` `{ kind: "discord_card_sync", source_kind, source_id }` 异步反向刷新，消除 Web / CLI / Cron 处置后 Discord 频道残留未决按钮的视觉陈旧 |

---

## 12. 实施前置清单

Q1–Q4 裁决后，按切片依次完成：

1. 更新 [02-data-and-state-contracts.md](../02-data-and-state-contracts.md)：`0012` 迁移、`discord_apps`、`discord_transport`、`discord_app_id`、`external_message_id`。
2. 更新 [03-api-and-ws-protocol.md](../03-api-and-ws-protocol.md)：按应用 ID 区分的入站端点、6.2 节管理接口、6.3 节错误码、Bot 发送载荷。
3. 更新 [05-web-frontend-spec.md](../05-web-frontend-spec.md)：「API Keys」中的「添加 Discord Bot」入口与列表、「通知渠道」Discord 表单的 `discord_transport` 与 Bot 选择字段、路由创建时的权限提示。
4. 更新 `docs/schemas/*.schema.json` 中涉及渠道记录与投递记录的字段。
5. 在 [07-eval-framework.md](../07-eval-framework.md) 登记新增不变量与变异门禁。
