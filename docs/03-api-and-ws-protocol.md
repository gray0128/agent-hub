# 03 HTTP API、WebSocket 协议与通知队列契约

本文档定义 `agent-hub` 控制面（默认入口 `https://ahub.bobocai.win`）对外暴露的全部 REST 接口、Durable Object `NodeHub` 的双向 WebSocket 帧格式、Cloudflare Queues 通知载荷以及标准错误码。机器可读 Schema 见 [plan-create.schema.json](schemas/plan-create.schema.json)、[run-create.schema.json](schemas/run-create.schema.json)、[run-record.schema.json](schemas/run-record.schema.json)、[native-event.schema.json](schemas/native-event.schema.json)、[board.schema.json](schemas/board.schema.json)、[discord.schema.json](schemas/discord.schema.json) 与 [ws-frames.schema.json](schemas/ws-frames.schema.json)。

## 1. 通用协议约定

### 1.1 认证方式

| 入口范围 | 认证头 / 凭证 | 说明 |
| --- | --- | --- |
| Web 浏览器控制台与管理接口 | `Cf-Access-Jwt-Assertion` 请求头、同源 `Cookie: CF_Authorization` 或 `Authorization: Bearer ahub_adm_<secret>` | 生产环境由 Cloudflare Access 拦截验证并注入 JWT；单域名部署下 `/api/*` 与 `/ws/*` 对机器路径配置 `Bypass` 后，浏览器同源携 `CF_Authorization` Cookie 发起请求，Worker 强制校验同源 `Origin` / `Sec-Fetch-Site` 并对 JWT 执行 RS256 JWKS、`exp` 与 `CF_ACCESS_AUD` 验签；本地联调可开启 `admin` Token 回退 |
| 调用端 CLI（`client` / `admin`） | `Authorization: Bearer ahub_cli_<secret>` | `client` Key 受 `bound_node_id` 与 `allowed_nodes_json` 交集节点范围（覆盖受控执行 REST 接口与 `/ws/stream?run_id=` 帧过滤）、创建者归属（`created_by_key_id`）、`allow_unsandboxed`、`max_depth_limit` 约束；在协同板域受 `allowed_board_prefixes_json` 段边界前缀 Fail-Closed 授权（默认 `[]` 拒绝），且严禁代答提问（`403 FORBIDDEN_SCOPE`） |
| 节点守护端（`node`） | `Authorization: Bearer ahub_nod_<secret>` | 仅可操作 `bound_node_id` 对应的连接、认领与上报接口 |
| Discord 交互入站（`POST /api/v1/discord/interactions/:application_id`） | `X-Signature-Ed25519` + `X-Signature-Timestamp`（Discord Ed25519 签名） | 唯一入站凭据是 Discord 签名；该路由在 `authenticateRequest` 之前单独分派，忽略 `Authorization`、`CF_Authorization` 与 `Cf-Access-Jwt-Assertion`；验签与白名单通过后以 `AuthPrincipal.kind = "discord_app"` 和所登记 Bot 的绑定 Key 执行动作（见 §2.8） |

### 1.2 幂等与血统透传请求头

- `Idempotency-Key`（可选，推荐所有 `POST /api/v1/runs`、`POST /api/v1/plans` 与 `POST /api/v1/runs/:id/retry` 调用携带）：相同 `Idempotency-Key` 在载荷一致时返回已有实体（`200` / `202`）而不重复创建；若相同 Key 对应的关键参数不一致，返回 `409 IDEMPOTENCY_CONFLICT`。
- 血统字段：`POST /api/v1/runs` 与 `POST /api/v1/plans` 请求体支持可选字段 `parent_run_id`（`ahub` CLI 会自动从环境变量 `AHUB_RUN_ID` 读取并填入）。服务端据此查询父任务校验 `depth + 1 <= max_depth` 与 `(node_id, workdir)` 环路。

### 1.3 统一响应信封

成功响应均返回 JSON（流式下载 `/dl/*` 与 `/skill/SKILL.md` 除外）；错误响应统一格式为：

```json
{
  "ok": false,
  "error": {
    "code": "WORKDIR_AMBIGUOUS",
    "message": "Multiple workspaces matched project key 'my-skills'.",
    "details": {
      "candidates": [
        "cnb/my-skills",
        "github/my-skills"
      ]
    },
    "next": [
      "ahub nodes --online --json"
    ]
  }
}
```

> **`error.next` 自引导安全边界**：可选字段 `error.next?: string[]`（最多 `8` 条）为调用方提供可执行 CLI 修复建议，**严禁**从用户输入拼接，仅允许服务端由静态模板白名单与已校验安全标识符（`node_id`、`workdir`、`topic_id`、`channel`、`message_id`、`cursor`）拼装，绝不回显原始 `prompt`、正文或任何凭据。

## 2. REST API 端点清单

### 2.1 节点与工作区目录

| 方法与路径 | 允许 Scope | 功能说明 | 关键请求/响应约定 |
| --- | --- | --- | --- |
| `GET /api/v1/nodes` | `admin`, `client` | 列出所有已注册节点及其在线态、可用 Agent、模型简称及已上报工作区 | 响应 `nodes[]`（按 `client` Key 的 `bound_node_id` 与 `allowed_nodes_json` 自动过滤可见范围；`capabilities.agents` 以动态 Agent 标识符 `^[a-z0-9][a-z0-9_-]{0,31}$` 为键，每项可含可选 `protocol?: "cli" \| "acp"`（默认 `"cli"`）；`0013` 迁移退役节点级默认通知绑定后，`NodeRecord` 不再包含 `default_notify_*` 字段） |
| `PATCH /api/v1/nodes/:id` | `admin` | 修改节点显示名、`status`（如设为 `draining` 停止派发新任务）或 `max_concurrency` | 请求体 `{display_name?, status?, max_concurrency?}`；节点通知规则已统一迁入 `/api/v1/notify-routes`，传入已退役的 `default_notify_key_id` 或 `default_notify_events` 将在边界校验返回 `400 BAD_REQUEST` |
| `POST /api/v1/nodes/:id/native-events` | `node` | 节点上报脱离 `ahub` 运行的本地 Agent 官方 Hook / 扩展 / 阶段里程碑原生事件（`event_kind` 支持 `interaction_needed \| turn_summary \| progress`，`agent` 为动态标识符，须匹配 `^[a-z0-9][a-z0-9_-]{0,31}$`，如 `agy`、`pi`、`omp`、`codex`、`claude`、`grok` 或自定义原生 Hook Agent） | 仅允许 `bound_node_id == :id` 的节点凭证调用；`agent` 边界按 `AGENT_NAME_RE`（`^[a-z0-9][a-z0-9_-]{0,31}$`）校验（不合规返回 `400 BAD_REQUEST`），不要求出现在受控 `capabilities.agents` 白名单中；按 `(node_id, event_id)` 幂等去重，入库前二次脱敏；由统一决策引擎按 `notification_routes`（`route_mode = 'rule'`）与 `web_push_subscriptions`（`route_mode = 'web_push'`）多渠道扇出写入 `notification_deliveries`（若无任何匹配渠道则保留 `skipped` `NO_MATCHING_CHANNELS`；命中已失效渠道则显式记 `failed` `CHANNEL_UNBOUND_OR_REVOKED`）；当 `!deduplicated` 时经 `NodeHub` DO 向全局 `admin` `/ws/stream` 广播 `native_event.upserted`（含 `open_interaction_count`） |
| `POST /api/v1/nodes/:id/claim` | `node` | 节点认领待执行任务（WS `hub.wake` 后及重连握手后必调） | 请求 `{conn_nonce, busy_workdirs?}`；返回 `claimed_runs[]`（含 `labels` 与 `result_schema`，且为**全系统唯一返回原始未脱敏 `prompt` 的接口**，供节点本地执行；伴随广播至 `/ws/stream` 的 `run.updated` 帧仍须对 `prompt` 脱敏并截断至 `<= 1200` 字符） |
| `POST /api/v1/runs/:id/heartbeat` | `node` | 为运行中的任务续期 `90s` 租约，并检查是否已被取消 | 请求 `{lease_owner}`；返回 `{ok: true, status, should_abort: boolean, lease_expires_at}` |
| `POST /api/v1/runs/:id/approval` | `node` | 上报 `needs_approval` 持久检查点（尤其用于子进程退出型的远控审批） | 请求 `{lease_owner, remote_control_url?, native_session_id?, resolved_model?, resolved_effort?, summary?, output_md?, output_bytes?, duration_ms?}`；原子持久化字段、回填 `threads.native_session_id` 并续期租约 |
| `POST /api/v1/runs/:id/complete` | `node` | 上报任务终态（`done` / `failed` / `cancelled`）与完整输出 | 请求 `{lease_owner, status, native_session_id?, resolved_model?, resolved_effort?, summary, output_md, output_bytes, duration_ms, error_code?, error_message?, result?, result_error?}`；当 `status === "done"` 且任务配置 `result_schema` 时，先对 `result` 递归脱敏并校验 `<= 64 KB` 与 Schema，若缺失、`result_error` 非空或校验失败，则在事务内原子结算 `status = 'failed'`、`error_code = 'RESULT_SCHEMA_MISMATCH'`、`result_json = NULL` 且**完整保留 `output_md` / `output_bytes` / `summary` / `duration_ms`**，仍返回 HTTP `200`；非 `done` 终态绝不改写为 `RESULT_SCHEMA_MISMATCH`；若任务离开 `needs_approval` 或进入终态，同步异步入队 `{ kind: "discord_card_sync", source_kind: "run", source_id }`（见 §4.6） |

### 2.2 会话线程（Threads）

| 方法与路径 | 允许 Scope | 功能说明 | 关键请求/响应约定 |
| --- | --- | --- | --- |
| `GET /api/v1/threads` | `admin`, `client` | 分页查询会话列表，支持 `?node_id=&status=active|archived&q=&limit=50&cursor=` | 按 `pinned DESC, sort_order ASC, updated_at DESC` 排序（`client` Key 仅见本人创建且在允许节点内的线程） |
| `PATCH /api/v1/threads/:id` | `admin`, `client` | 更新会话标题、归档状态或置顶顺序 | 请求 `{title?, status?, pinned?, sort_order?}`（`client` Key 强制校验节点权限与线程归属） |
| `POST /api/v1/threads/:id/fork` | `admin`, `client` | 将已有会话分叉到新节点或新工作区，建立独立 `Thread` | 请求 `{node_id, workdir, agent?, title?}`；校验源/目标节点权限与线程归属；生效 `agent`（请求指定或继承源线程）须匹配 `^[a-z0-9][a-z0-9_-]{0,31}$` 并通过目标节点 `capabilities.agents` 的 Fail-Closed 白名单校验（节点离线时回退读取 D1 最近持久化的 `capabilities.agents`，未声明或禁用返回 `400 BAD_REQUEST`），携带原会话最新一轮摘要作为首条上下文提示 |

### 2.3 任务执行与 DAG 编排（Runs & Plans）

| 方法与路径 | 允许 Scope | 功能说明 | 关键请求/响应约定 |
| --- | --- | --- | --- |
| `POST /api/v1/plans` | `admin`, `client` | 幂等批量提交粗粒度跨机 DAG 执行计划（见 [plan-create.schema.json](schemas/plan-create.schema.json)） | 请求 `{ idempotency_key?, board_topic_id?, actor_profile?, parent_run_id?, nodes: PlanNodeSpec[] }`（`1..20` 节点、总边数 `<= 60`、单节点 `depends_on <= 10`，每节点允许引用计划内 `key` 或既有 `run_...`，可选 `scheduled_at` 或 `in_sec` 二选一，可选节点级 `labels` 与 `result_schema`）；支持 `Idempotency-Key`（命中返回 `200 { ok: true, plan_id, deduplicated: true, runs }`，载荷冲突含 `labels`/`result_schema` 差异返回 `409 IDEMPOTENCY_CONFLICT`）；建图前执行 Kahn 拓扑环检测（成环返回 `400 DEPENDENCY_CYCLE_DETECTED`），并逐项校验动态 `agent`（匹配 `^[a-z0-9][a-z0-9_-]{0,31}$` 且命中目标节点 `capabilities.agents` 的 Fail-Closed 白名单，离线节点回退 D1 最近持久化能力）、`labels`（`<= 16` 对、禁用 `ahub.*`）、`result_schema`（`<= 16 KB` 受限 Draft 2020-12 子集）、节点存在/`draining`、工作区、`client` 权限、`max_depth = 1`、委派环路、`scheduled_at`（`[now+60s, now+7d]`）及 `board_topic_id` 频道前缀权限；原子入库后返回 `201 { ok: true, plan_id, runs }`，仅对初始状态为 `queued` 的节点下发 `hub.wake` |
| `POST /api/v1/runs` | `admin`, `client` | 创建单个 `Run`（未传 `thread_id` 时自动新建 `Thread`；存在未完成 `depends_on` 或未来 `scheduled_at` 时初始状态为 `waiting`）。见 [run-create.schema.json](schemas/run-create.schema.json) | `agent` 为动态 Agent 标识符，须匹配 `^[a-z0-9][a-z0-9_-]{0,31}$` 并对照目标节点 `capabilities.agents` 执行 Fail-Closed 白名单准入（节点离线时回退读取 D1 最近持久化能力；未声明、已禁用或格式非法返回 `400 BAD_REQUEST`）；支持可选字段 `depends_on?: string[]`（`<= 10` 条既有 `run_...`）、`scheduled_at?: string`（`[now+60s, now+7d]`）、`board_topic_id?: string`（校验存在与频道前缀权限）、`actor_profile?: string`、`labels?: Record<string, string>`（`<= 16` 项，禁止 `ahub.*` 前缀，落库前脱敏）与 `result_schema?: Record<string, unknown>`（`<= 16 KB` 受限 Draft 2020-12 子集）；均纳入 `Idempotency-Key` 一致性比对（不一致返回 `409 IDEMPOTENCY_CONFLICT`）；支持查询参数 `?wait_ms=0..45000`；若初始状态为 `waiting` 则立即返回 `202` 含 `run` 快照且**不等待 `wait_ms`、不下发 `hub.wake`**；直接入队且在 `wait_ms` 内到达终态或 `needs_approval` 直接返回 `200`，超时仍在跑返回 `202`（绝不超过 `45000ms`） |
| `GET /api/v1/runs` | `admin`, `client` | 按条件筛选任务列表，支持 `?node_id=&thread_id=&status=&root_run_id=&plan_id=&board_topic_id=&label=k=v&limit=50` | `status` 支持 8 态（含 `waiting`）；支持可重复查询参数 `label=k=v`（最多 `8` 项、取逻辑 `AND`、按首个 `=` 切分、**允许查询 `ahub.*` 键**，缺少 `=` 或键值格式非法返回 `400 BAD_REQUEST`；底层以 SQLite `json_each` 精确匹配且严格受 `client` Scope 隔离约束）；返回 `runs[]` 摘要列表（不含大体积 `output_md`；`prompt` 统一经凭据脱敏并截断至 `<= 1200` 字符；携带 Slice 2/3 字段与派生 `blocked_reason`，可附带 `deliveries_summary`） |
| `GET /api/v1/runs/:id` | `admin`, `client` | 查询单条任务详情与输出，支持 `?view=summary|full&tail_bytes=16384` | `view=summary`（默认）按 `tail_bytes` 截断返回 `output_preview` 与 `truncated: true`，同时将 `prompt` 脱敏并截断至 `<= 1200` 字符；`view=full` 返回完整 `output_md` 与完整脱敏后的 `prompt`（保留 `$VAR` / `<PLACEHOLDER>` 占位符，绝不回传未脱敏真实凭据）；返回完整 `depends_on_run_ids`、`blocked_reason` 等 Slice 2/3 字段（含 labels、result_schema、result）及可选 `deliveries_summary` |
| `GET /api/v1/runs/:id/events` | `admin`, `client` | 增量拉取过程事件，支持 `?after_seq=0&limit=200` | 返回 `events[]` 与 `next_seq` |
| `PATCH /api/v1/runs/:id` | `admin`, `client` | 仅限任务仍处于 `queued` 或 `waiting` 时调整目标 `node_id`、`workdir`、`model`、`effort` 或 `priority_order` | 若任务处于活跃或终态返回 `409 INVALID_STATE_TRANSITION`；改派 `node_id`/`workdir` 仅限尚未建连的单轮新会话（已建连或多轮会话须走 `/fork`，否则返回 `409 INVALID_STATE_TRANSITION`），并同步校验委派环路（`409 DELEGATION_CYCLE_DETECTED`）与同步更新 `threads(node_id, workdir, project_key)`；仅当任务为 `queued` 时触发 DO `hub.wake` |
| `POST /api/v1/runs/reorder` | `admin`, `client` | 批量重排同节点待执行队列的 `priority_order`（供前端 `@dnd-kit` 拖拽排序） | 请求 `{node_id, ordered_run_ids: string[]}`（`client` Key 校检节点权限与队列条目归属） |
| `POST /api/v1/runs/:id/resolve` | `admin`, `client` | 人工在远控完成审批后手动放行结算处于 `needs_approval` 的任务 | 可选请求 `{summary?}`；CAS 置 `status='done'`、释放租约、向 `NodeHub` 发 `hub.abort(approval_resolved)` 解锁本地 `workdir`、唤醒就绪下游 `waiting` 任务、若绑定 `board_topic_id` 则自动回写 `handoff`、广播 `run.updated` 并异步入队 `discord_card_sync` 刷新关联 Discord 卡片（见 §4.6） |
| `POST /api/v1/runs/:id/cancel` | `admin`, `client` | 取消单个任务或整棵衍生/下游依赖任务树 | 请求 `{cascade?: boolean, reason?: string}`；`waiting` 与 `queued` 直接变 `cancelled`，运行中任务立即经 DO 下发 `hub.abort`；`cascade: true` 时同时沿 `root_run_id` 子树及 `run_dependencies` 下游 `waiting` 依赖边级联取消；到达终态若绑定 `board_topic_id` 则自动回写 `handoff`，并对本次实际取消的任务异步入队 `discord_card_sync`（见 §4.6） |
| `POST /api/v1/runs/:id/retry` | `admin`, `client` | 对终态 `failed` 或 `cancelled` 任务创建替代 `Run` 并重绑下游 `waiting` 依赖边 | 仅允许目标任务处于 `failed` / `cancelled`（否则返回 `409 INVALID_STATE_TRANSITION`）；可选请求 `{ idempotency_key?, model?, effort?, timeout_sec?, actor_profile? }`（支持 `Idempotency-Key`）；原子新建替代 `Run`（写入 `retry_of_run_id = :id`、复制原任务参数、`labels`、`result_schema` 与前置 `run_dependencies` 且重置 `result = null`）、将所有处于 `waiting` 状态且依赖 `:id` 的下游边重绑指向新 `run_id`、原终态记录绝对不可变；返回 `201`（幂等命中 `200`）`{ ok: true, run, rebound_run_ids, deduplicated? }`，若新任务初始为 `queued` 则下发 `hub.wake` |

> **Slice 2 / Slice 3 `RunRecord` 扩展字段与 `prompt` 脱敏边界**：
> - `RunRecord`（见 [run-record.schema.json](schemas/run-record.schema.json)）包含 Slice 2 扩展字段：`plan_id: string | null`、`plan_key: string | null`、`scheduled_at: string | null`、`retry_of_run_id: string | null`、`actor_profile: string`、`board_topic_id: string | null`、`depends_on_run_ids: string[]`、`blocked_reason: "DEPENDENCY_PENDING" | "SCHEDULED" | "UPSTREAM_FAILED" | "UPSTREAM_CANCELLED" | null`，以及 Slice 3 扩展字段：`labels: Record<string, string>`（默认 `{}`）、`result_schema: Record<string, unknown> | null`、`result: unknown | null`（经 `redactJsonValue` 递归脱敏）。
> - 除节点认领接口 `POST /api/v1/nodes/:id/claim`（`node` Scope）返回原始未脱敏 `prompt`、以及 `GET /api/v1/runs/:id?view=full` 返回完整脱敏 `prompt` 外，其余全部控制面 REST 接口（含 `POST /api/v1/plans`、`POST /api/v1/runs` 及其 `wait_ms` 长轮询返回、`GET /api/v1/runs`、`GET /api/v1/runs/:id?view=summary`、`PATCH /api/v1/runs/:id`、`POST /api/v1/runs/reorder`、`POST /api/v1/runs/:id/resolve`、`POST /api/v1/runs/:id/cancel`、`POST /api/v1/runs/:id/retry`、`POST /api/v1/threads/:id/fork`、`POST /api/v1/runs/:id/approval`、`POST /api/v1/runs/:id/complete`）与 `/ws/stream` 推送的 `RunRecord.prompt` 均统一经凭据脱敏并截断至最多 `1200` 字符（超出附加 `\n...[truncated]`），且不额外新增 `prompt_preview` 重复字段。

### 2.4 凭证管理与自举分发

| 方法与路径 | 允许 Scope | 功能说明 | 关键请求/响应约定 |
| --- | --- | --- | --- |
| `GET /api/v1/auth/me` | `admin`, `client`, `node` | 返回当前凭证或 Cloudflare Access 会话解析后的主体信息 | 响应 `{ok: true, principal: {kind, scope, bound_node_id, allowed_nodes, allowed_board_prefixes, allow_unsandboxed, max_depth_limit}}`；浏览器无本地 Token 时用于静默探测 Access 会话态 |
| `GET /api/v1/keys` | `admin` | 列出所有 API Key 元数据（只返回 `key_prefix`、`allowed_board_prefixes` 与脱敏 `notify_webhook_host`/`has_webhook`，绝不返回明文 `token` 或 Webhook 密钥） | 支持 `?scope=&include_revoked=false` |
| `POST /api/v1/keys` | `admin` | 签发新的 `admin`、`client` 或 `node` 凭证 | 请求 `{name, scope, bound_node_id?, allowed_nodes?, allowed_board_prefixes?, allow_unsandboxed?, max_depth_limit?, webhook_url?, webhook_key?}`；`allowed_board_prefixes` 仅对 `client` 生效（默认 `[]`，单项 `maxLength: 64` 且匹配 `^(\*\|[a-z0-9][a-z0-9_-]*(/[a-z0-9][a-z0-9_-]*)*)$`）；`webhook_url`/`webhook_key` 仅允许 `client` Key 设置，经 `WEBHOOK_ENCRYPTION_KEY` 加密后落库；仅本次响应返回明文 `token` |
| `PATCH /api/v1/keys/:id` | `admin` | 增量更新未吊销凭证的节点绑定、协同板前缀与独立 Bot Webhook 配置 | 请求 `{allowed_nodes?, allowed_board_prefixes?, bound_node_id?, allow_unsandboxed?, max_depth_limit?, webhook_url?, webhook_key?, clear_webhook?}`；支持 `1:1`、`N:1` 与 `M:N` 多 Bot 与节点映射调整，仅返回更新后的脱敏 `key` |
| `DELETE /api/v1/keys/:id` | `admin` | 吊销指定凭证（立即写入 `revoked_at` 并踢掉关联在线节点 WS） | 响应 `{ok: true, revoked_at}` |
| `GET /dl/install.sh` | 公开 | 一键安装脚本（供新机器与外部助手沙箱拉取 `ahub`） | 返回 `text/x-sh` |
| `GET /dl/bootstrap.md` | 公开 | 面向本地 Coding Agent 的节点安装、升级、配置初始化与系统服务托管二合一自举指南 | 返回 `text/markdown; charset=utf-8`（自动注入当前 `HUB_PUBLIC_URL`） |
| `GET /dl/client-bootstrap.md` | 公开 | 面向外部助手（如 Grok Bot）与纯 `client` 调用端 Agent 的 CLI/Skill 安装、原地升级（`--no-restart`）、同机多 Bot 凭据隔离（`AHUB_TOKEN` / `AHUB_CONFIG_DIR`）与沙箱冷重建自愈指南 | 返回 `text/markdown; charset=utf-8`（自动注入当前 `HUB_PUBLIC_URL`，严禁引导执行 `ahub node` 守护子命令） |
| `GET /dl/version.json` | 公开 | 最新版本及各平台 SHA-256 校验表（供 `ahub update` 升级校验与 Web 控制台长驻标签页版本漂移轻提示读取） | 返回 `{version, released_at, assets: {darwin_arm64: {url, sha256}, ...}}` |
| `GET /dl/ahub-<os>-<arch>` | 公开 | 分发编译好的静态 Go 二进制或重定向至 Release 资产 | 二进制流或 `302` |
| `GET /skill/SKILL.md` | 公开 | 返回最新配套 Agent Skill 核心主文档（受 [RFC-0004](rfcs/RFC-0004-ablation-driven-simplification.md) Wave A3 渐进披露约束，体积 `<= 2,500 B`） | 返回 `text/markdown; charset=utf-8` |
| `GET /skill/references/:name` | 公开 | 按编译期静态白名单返回配套 Skill 按需扩展参考文档（如 `coordination-and-dag.md`，未知文件名返回 `404 NOT_FOUND`） | 返回 `text/markdown; charset=utf-8` |

### 2.5 原生活动与投递明细（`admin` Scope）

> **强制作用域隔离**：以下全部接口均执行 `requireScope(principal, ["admin"])`；任意 `client` 或 `node` 凭证调用一律返回 `403 FORBIDDEN_SCOPE`。`NotificationDeliveryRecord` 结构字段固定为：`id`、`source_kind`（`'run' | 'native_event' | 'board_message'`）、`source_id`（`run_...` / `evt_...` / `msg_...`）、`trigger_event`（含 `'question_opened'`）、`node_id`（`board_message` 无节点时记 `'board'`，保持非空 `minLength: 1`）、`channel_kind`、`channel_id`、`channel_label`、`target_host`、`route_mode`、`status`、`attempts`、`http_status`、`error_code`、`error_message`、`sent_at`、`created_at`、`updated_at`（详见 [ws-frames.schema.json](schemas/ws-frames.schema.json)）。`0012` 新增的内部列 `notification_deliveries.external_message_id` **不属于**该结构，任何 REST 响应与 WebSocket 帧都不输出它。

| 方法与路径 | 允许 Scope | 功能说明 | 关键请求/响应约定 |
| --- | --- | --- | --- |
| `GET /api/v1/native-events` | `admin` | 分页查询原生交互会话活动记录及 `deliveries_summary` | 查询参数：`?node_id=&agent=&event_kind=&notify_status=&unacked_only=false&q=&limit=50&before_ts=&before_id=`（`agent` 若非空须匹配 `^[a-z0-9][a-z0-9_-]{0,31}$`，`limit` 夹逼 `1..100`）；`unacked_only=true` 仅返回 `event_kind = 'interaction_needed'` 且派生 `attention_state === 'open'` 的记录；响应 `200 { ok: true, events: NativeEventView[], open_interaction_count: number, next_cursor: { before_ts: string, before_id: string } \| null }` |
| `GET /api/v1/native-events/:id` | `admin` | 查询单条原生活动详情及其逐渠道投递账本 | 不存在返回 `404 NOT_FOUND`；响应 `200 { ok: true, event: NativeEventView, deliveries: NotificationDeliveryRecord[] }` |
| `POST /api/v1/native-events/:id/ack` | `admin` | 幂等确认指定 `interaction_needed`（或同会话未确认互动）已处理 | 可选请求体 `{ scope?: "single" \| "session" }`（默认 `"single"`）；`"session"` 且 `native_session_id != ''` 时一并确认同 `(node_id, agent, native_session_id)` 下全部未确认 `interaction_needed`；广播 `native_event.upserted` 至全局 `admin` `/ws/stream`，并对已确认事件异步入队 `discord_card_sync`（见 §4.6），返回 `200 { ok: true, event: NativeEventView, acked_count: number, open_interaction_count: number }` |
| `POST /api/v1/native-events/:id/redeliver` | `admin` | 对原生事件的失败通道或指定 `delivery_id` 重新入队投递 | 可选请求体 `{ delivery_id?: string }`（指定时校验归属 `('native_event', :id)`，否则 `404 NOT_FOUND`；传入明确 `delivery_id` 时同时允许重推 `failed` 或 `skipped` 明细，并以 `bypass_coalesce: true`、`0s` 延迟立即投递，不传 `delivery_id` 的批量重推仍仅针对 `failed`）；重置目标明细为 `'queued'`、重算外层 `notify_status`、投递 `{ kind: "delivery", delivery_id, bypass_coalesce? }` 并广播 `delivery.updated` 与 `native_event.upserted`，返回 `200 { ok: true, event: NativeEventView, deliveries: NotificationDeliveryRecord[], requeued_count: number }` |
| `GET /api/v1/runs/:id/deliveries` | `admin` | 查询指定受控 `Run` 的多渠道通知投递账本明细 | 任务不存在返回 `404 NOT_FOUND`；返回 `200 { ok: true, deliveries: NotificationDeliveryRecord[] }` |
| `POST /api/v1/runs/:id/redeliver` | `admin` | 对受控 `Run` 的失败通道或指定 `delivery_id` 重新入队投递（供 `InspectorPane` 单通道重推复用） | 可选请求体 `{ delivery_id?: string }`（校验归属 `('run', :id)`，否则 `404 NOT_FOUND`）；重置目标明细为 `'queued'`、重算 `runs.notify_status`、投递 `{ kind: "delivery", delivery_id }` 并广播 `delivery.updated` 与 `run.updated`，返回 `200 { ok: true, run: RunRecord, deliveries: NotificationDeliveryRecord[], requeued_count: number }` |

### 2.6 浏览器 Web Push 订阅管理（`admin` Scope）

> **强制作用域隔离**：以下 6 个接口同样全部执行 `requireScope(principal, ["admin"])`；`client` 与 `node` 凭证调用一律返回 `403 FORBIDDEN_SCOPE`。

| 方法与路径 | 允许 Scope | 功能说明 | 关键请求/响应约定 |
| --- | --- | --- | --- |
| `GET /api/v1/push/config` | `admin` | 查询控制面 Web Push VAPID 就绪状态与公钥 | 若 `VAPID_PUBLIC_KEY`、`VAPID_PRIVATE_JWK` 与 `VAPID_SUBJECT` 均已配置，返回 `200 { ok: true, enabled: true, vapid_public_key: string }`；否则返回 `200 { ok: true, enabled: false, vapid_public_key: null, reason: "VAPID_NOT_CONFIGURED" }` |
| `GET /api/v1/push-subscriptions` | `admin` | 列出已注册浏览器推送设备（支持 `?include_revoked=false`） | 返回 `200 { ok: true, subscriptions: WebPushSubscriptionRecord[] }`；仅含脱敏元数据（`id`、`label`、`endpoint_host`、`endpoint_sha256_prefix` 12 位十六进制、`node_filter`、`event_filter`、`enabled`、`failure_count`、`last_sent_at`、`last_error_code`、`last_error_message`、`revoked_at`、`created_at`、`updated_at`），**绝不回传密文、完整 `endpoint`、`p256dh` 或 `auth`** |
| `POST /api/v1/push-subscriptions` | `admin` | 注册或按 `endpoint_sha256` 幂等刷新浏览器推送订阅 | 请求 `{ label, subscription: { endpoint, keys: { p256dh, auth } }, node_filter?: string[], event_filter?: string[] }`；强制校验 `https:` 与厂商 Push 域名 SSRF 白名单（`fcm.googleapis.com`、`*.push.apple.com`、`*.push.services.mozilla.com`、`*.notify.windows.com`；仅 `ALLOW_LOOPBACK_PUSH_FOR_TEST === "true"` 时放行 `http://127.0.0.1` / `localhost`）、`65B`（`0x04` 前缀）`p256dh`、`16B` `auth` 与有效 `event_filter` 键（默认 `["run_needs_approval", "run_failed", "native_interaction_needed", "board_question_opened"]`），不合规返回 `400 BAD_REQUEST`；新建返回 `201`，续订刷新清除 `revoked_at` 并返回 `200 { ok: true, subscription }` |
| `PATCH /api/v1/push-subscriptions/:id` | `admin` | 修改订阅设备显示名、启停开关、节点或事件过滤规则 | 请求 `{ label?, enabled?, node_filter?, event_filter? }`；不存在返回 `404 NOT_FOUND`，已吊销返回 `409 INVALID_STATE_TRANSITION`，成功返回 `200 { ok: true, subscription }` |
| `DELETE /api/v1/push-subscriptions/:id` | `admin` | 解绑并吊销指定浏览器推送订阅 | 不存在返回 `404 NOT_FOUND`；写入 `revoked_at = now, enabled = 0`，返回 `200 { ok: true, revoked_at }` |
| `POST /api/v1/push-subscriptions/:id/test` | `admin` | 同步发送一条测试 Web Push（`kind: "test"`）并立即回显上游网关结果 | 不存在返回 `404 NOT_FOUND`，已吊销返回 `409 INVALID_STATE_TRANSITION`，未配置 VAPID 返回 `400 BAD_REQUEST`；同步更新 `last_sent_at` / `failure_count` / `revoked_at`（遇 `404`/`410` 自动吊销），返回 `200 { ok: true, delivered: boolean, http_status: number \| null, error_code: string, error_message: string, subscription }` |

### 2.6b 外部通知渠道（Bark / Discord）与设备+项目路由规则（`admin` Scope）

> **强制作用域隔离与凭据脱敏**：以下 9 个接口全部执行 `requireScope(principal, ["admin"])`；`client` 与 `node` 凭证调用一律返回 `403 FORBIDDEN_SCOPE`。所有 `notification_channels` 响应均仅返回脱敏元数据（`id`、`kind`、`name`、`target_host`、`has_secret`、`bark_group?`、`bark_sound?`、`has_auth_header?`、`discord_username?`、`discord_transport?`、`discord_app_id?`、`discord_app_name?`、`enabled`、`failure_count`、`last_sent_at`、`last_error_code`、`last_error_message`、`created_at`、`updated_at`），**绝不回传 `device_key`、`auth_header`、`webhook_url`、`channel_id` 或 `config_ciphertext`**。`kind = "discord"` 时恒返回 `discord_transport`（`"webhook" | "bot"`）；`discord_transport = "bot"` 时额外返回 `discord_app_id`（可为 `null`，表示所引用 Bot 已删除）与 `discord_app_name`。
>
> **Discord 发送方式字段（`0012`）**：`kind = "discord"` 的创建与更新请求按 `discord_transport` 二选一：
> - `discord_transport = "webhook"`（省略时的默认值）：沿用 `{ webhook_url, username? }`；禁止出现 `discord_app_id` 与 `channel_id`。
> - `discord_transport = "bot"`：`{ discord_app_id, channel_id }` 必填且均须匹配 Snowflake `^[0-9]{17,20}$`，`discord_app_id` 必须指向已登记的 `discord_apps` 行；禁止出现 `webhook_url` 与 `username`。`channel_id` 加密存入 `config_ciphertext`，不回显。
> - `discord_transport` 创建后不可修改；`PATCH` 携带与现有值不同的 `discord_transport`，或携带另一种发送方式的字段，均返回 `400 BAD_REQUEST`。`bot` 渠道的 `PATCH` 允许 `{ name?, enabled?, discord_app_id?, channel_id? }`；省略 `channel_id` 时保留原密文。
> - 机器可读约束见 [discord.schema.json](schemas/discord.schema.json) `#/$defs/DiscordChannelCreateRequest`。
> - 路由列表的 `channel_valid` 对 `bot` 渠道按 [02-data-and-state-contracts.md](02-data-and-state-contracts.md) §5.3 判定：渠道启用、`discord_app_id` 非空且所引用 Bot 有效。`bot` 渠道的 `POST /api/v1/notify-channels/:id/test` 以该 Bot 发送一张只含 Link Button 的测试卡片。

| 方法与路径 | 允许 Scope | 功能说明 | 关键请求/响应约定 |
| --- | --- | --- | --- |
| `GET /api/v1/notify-channels` | `admin` | 列出全部已配置的外部通知渠道（Bark / Discord） | 返回 `200 { ok: true, channels: NotifyChannelRecord[] }`（严格脱敏） |
| `POST /api/v1/notify-channels` | `admin` | 新建外部通知渠道（自建 Bark Server v2 或 Discord Incoming Webhook） | `kind = "bark"`：`{ kind: "bark", name, server_url, device_key?, group?, sound?, auth_header?, enabled? }`（`server_url` 校验 `https://` 或本地测试 `http://localhost` / `127.0.0.1`、禁止内嵌凭据；支持分填 `server_url` + `device_key` 或直接将完整 Bark App 推送 URL 贴入 `server_url` 自动拆分末段为 `device_key`）；`kind = "discord"`：`{ kind: "discord", discord_transport?: "webhook", name, webhook_url, username?, enabled? }`（官方 `discord.com` / `discordapp.com` 域名强制路径以 `/api/webhooks/<id>/<token>` 开头，同时放行自托管 HTTPS 代理）或 `{ kind: "discord", discord_transport: "bot", name, discord_app_id, channel_id, enabled? }`（见上方发送方式字段）；敏感配置经 `WEBHOOK_ENCRYPTION_KEY` 加密后落库，返回 `201 { ok: true, channel }` |
| `PATCH /api/v1/notify-channels/:id` | `admin` | 更新渠道名称、启停状态、展示参数或轮换加密凭据 | 至少 1 个字段；公共字段 `{ name?, enabled? }`；Bark 字段 `{ server_url?, device_key?, group?, sound?, auth_header?, clear_auth_header? }`；Discord 字段 `{ webhook_url?, username? }`（`webhook` 渠道）或 `{ discord_app_id?, channel_id? }`（`bot` 渠道）；禁止传入跨类型字段（`400 BAD_REQUEST`）；未传入敏感字段时保留既有密文；当传入完整新凭据（如 Bark `server_url` + `device_key`、Discord `webhook_url` 或 Bot `channel_id`）时允许在旧密文不可解密场景下直接全量覆盖写入新密文（`v2`）；不存在返回 `404 NOT_FOUND`，成功返回 `200 { ok: true, channel }` |
| `DELETE /api/v1/notify-channels/:id` | `admin` | 删除外部通知渠道并级联清理引用该渠道的路由规则 | 不存在返回 `404 NOT_FOUND`；同步删除 `notification_routes` 中 `channel_kind IN ('bark','discord') AND channel_id = :id` 的规则，返回 `200 { ok: true, deleted_id, deleted_routes_count }` |
| `POST /api/v1/notify-channels/:id/test` | `admin` | 同步向指定 Bark / Discord 渠道发送测试通知并回显上游结果 | 不存在返回 `404 NOT_FOUND`；同步更新 `last_sent_at` / `failure_count` / `last_error_code` / `last_error_message`，返回 `200 { ok: true, delivered: boolean, http_status: number \| null, error_code: string, error_message: string, channel }` |
| `GET /api/v1/notify-routes` | `admin` | 列出全部「设备 + 项目 -> 渠道」路由规则及其目标渠道健康度 | 返回 `200 { ok: true, routes: NotifyRouteRecord[] }`（每条附带实时关联的 `channel_label`、`channel_target_host`、`channel_valid`） |
| `POST /api/v1/notify-routes` | `admin` | 创建按设备（`node_id`）+ 项目（`project_match`）定向投递规则 | 请求 `{ name?, node_id?, project_match?, channel_kind, channel_id, event_filter?, enabled? }`；`node_id` 留空匹配任意节点，`project_match` 留空匹配任意项目；`channel_kind` 为 `"bark" \| "discord"` 时校验 `notification_channels` 存在且类型一致；为 `"bot_webhook"` 时校验 `api_keys` 存在、`scope === "client"`、未吊销、已配置 Webhook 且若 `node_id` 非空则允许该节点；`event_filter` 省略时默认 `DEFAULT_PUSH_EVENT_FILTER`；返回 `201 { ok: true, route }` |
| `PATCH /api/v1/notify-routes/:id` | `admin` | 修改路由规则名称、匹配范围、目标渠道、事件过滤或启停开关 | 至少 1 个字段；变更 `node_id` / `channel_kind` / `channel_id` 或重新启用时复核目标渠道有效性，不存在返回 `404 NOT_FOUND`，返回 `200 { ok: true, route }` |
| `DELETE /api/v1/notify-routes/:id` | `admin` | 删除指定路由规则 | 不存在返回 `404 NOT_FOUND`；返回 `200 { ok: true, deleted_id }` |

### 2.7 跨机协同板与双向问答（Board）

> **协同板作用域与安全边界**：
> - 全部 `/api/v1/board/*` 接口对 `node` Scope 一律返回 `403 FORBIDDEN_SCOPE`。
> - `client` Scope 按 `allowed_board_prefixes_json` 执行段边界前缀 Fail-Closed 校验（默认 `[]` 返回 `403 FORBIDDEN_SCOPE`）；`GET /api/v1/board/channels`、`GET /api/v1/board/topics` 与 `GET /api/v1/board/events` 仅返回授权前缀范围内的条目（若 `client` 指定未授权 `?channel=` 直接返回 `403 FORBIDDEN_SCOPE`）。
> - `channel` 必须匹配 `^[a-z0-9][a-z0-9_-]*(/[a-z0-9][a-z0-9_-]*)*$`（`maxLength: 64`，拒绝空段 `//`、前导 `/` 与尾随 `/`）；所有请求文本（`text_md`、`data` 与 `question_options`）在落库前执行对称 `redactSecrets` 脱敏。完整 JSON 结构见 [board.schema.json](schemas/board.schema.json)。

| 方法与路径 | 允许 Scope | 功能说明 | 关键请求/响应约定 |
| --- | --- | --- | --- |
| `GET /api/v1/board/channels` | `admin`, `client` | 返回授权范围内的频道目录、活跃主题数与未答复提问数 | 响应 `200 { ok: true, channels: BoardChannelSummary[] }`（`BoardChannelsResponse`） |
| `GET /api/v1/board/topics` | `admin`, `client` | 按 `?channel=&external_ref=&status=&has_open_question=&q=&sort=recent\|order&limit=50` 查询协同主题列表 | 响应 `200 { ok: true, topics: BoardTopic[] }`（`BoardTopicsResponse`，含 `open_question_count` 与 `latest_handoff`） |
| `POST /api/v1/board/topics` | `admin`, `client` | 创建或按 `(channel, external_ref)` 幂等获取协同主题 | 请求 `{ channel, title, external_ref?, status?, pinned?, labels?, upsert? }`（`CreateBoardTopicRequest`）；`upsert: true` 命中同锚点主题时返回 `200 { ok: true, topic, created: false }`，新建返回 `201 { ok: true, topic, created: true }`（`BoardTopicResponse`）并广播 `board.topic_updated` |
| `PATCH /api/v1/board/topics/:id` | `admin`, `client` | 更新主题 `title`、`status`（5 态）、`pinned`、`sort_order` 或 `labels` | 请求 `{ title?, status?, pinned?, sort_order?, labels? }`（`PatchBoardTopicRequest`，至少 1 个字段）；响应 `200 { ok: true, topic }`（`BoardTopicResponse`）并广播 `board.topic_updated` |
| `POST /api/v1/board/topics/reorder` | `admin`, `client` | 批量重排同频道同状态列内的主题 `sort_order`（Slice 1a 后端就绪，供 Slice 1b `@dnd-kit` 看板拖拽 UI 复用） | 请求 `{ channel, status, ordered_topic_ids }`（`ReorderBoardTopicsRequest`）；校验频道前缀并更新 `sort_order`，响应 `200 { ok: true, topics: BoardTopic[] }`（`BoardTopicsResponse`） |
| `GET /api/v1/board/topics/:id/messages` | `admin`, `client` | 按 `?after_seq=0&limit=50` 读取主题信息与消息时间线 | 响应 `200 { ok: true, topic: BoardTopic, messages: BoardMessage[], cursor: number }`（`BoardMessagesResponse`） |
| `POST /api/v1/board/topics/:id/messages` | `admin`, `client` | 向主题追加 `note` / `handoff` / `question` / `artifact` 消息（禁止直接传 `kind = 'answer'`） | 请求 `{ kind, text_md, data?, actor_profile?, source_node?, topic_status?, question_options?, question_expires_sec?, idempotency_key? }`（`CreateBoardMessageRequest`，同步支持 `Idempotency-Key` 请求头；`text_md <= 8192` 字符、`data <= 32768` UTF-8 字节、`question_options <= 8` 项、`question_expires_sec` 范围 `600..259200` 默认 `86400`）；若 `kind = 'question'` 自动联锁 `blocked` 并入队高优推送（非 `question` 绝不触发推送）；新建返回 `201`、幂等命中返回 `200 { ok: true, topic, message, cursor, deduplicated? }`（`BoardMessagePostResponse`）并广播 `board.message_created` |
| `POST /api/v1/board/messages/:id/answer` | **`admin`** | 对处于 `open` 的 `question` 独占 CAS 作答 | 请求 `{ selected_option?, answer_text?, actor_profile? }`（`AnswerBoardQuestionRequest`，`answer_text` 与 `selected_option` 至少提供一项）；非 `admin` 返回 `403 FORBIDDEN_SCOPE`；单语句 CAS 校验 `kind = 'question' AND question_state = 'open'`，冲突返回 `409 INVALID_STATE_TRANSITION`；写入 `kind = 'answer'` 消息、无剩余 `open` 问题时恢复 `previous_status`、异步入队 `{ kind: "discord_card_sync", source_kind: "board_message", source_id: :id }` 刷新对应 Discord 卡片（见 §4.6），返回 `200 { ok: true, topic, question, answer, cursor }`（`AnswerBoardQuestionResponse`）并广播 `board.question_answered` |
| `GET /api/v1/board/events` | `admin`, `client` | 按 `?channel=&topic_id=&after_cursor=0&limit=100` 增量拉取协同事件游标流 | 响应 `200 { ok: true, events: BoardEvent[], next_cursor: number }`（`BoardEventsResponse`） |

> **受控任务终态自动回写（`postSystemRunHandoffToBoard`）**：当绑定非空 `board_topic_id` 的受控 `Run` 通过 `/complete`、`/resolve`、`/cancel` 或 Cron `reapExpiredLeases` 进入终态（`done` / `failed` / `cancelled`）时，控制面在 Worker 内部调用 `postSystemRunHandoffToBoard`（以 `idempotency_key: "run-handoff:" + run.id` 去重），向目标主题追加一条脱敏 `kind = 'handoff'` 消息（`data` 含 `run_id`、`thread_id`、`plan_id`、`plan_key`、`status`、`node_id`、`workdir`、`agent`、`duration_ms`、`error_code`）并经 `NodeHub` 广播 `board.message_created`；生成回写正文摘要前必须先将代码块外的 `[label](file://...)` 归一化为行内代码 `` `label` `` 并执行链接边界安全截断，严禁切出半截残缺 Markdown 链接（[RFC-0004](rfcs/RFC-0004-ablation-driven-simplification.md) Wave A0）；系统自动回写**绝不**触发 `NOTIFY_QUEUE` 推送（即使原主题已被删除也不阻塞 `Run` 终态持久化）。
>
> **扩展域冻结约束（[RFC-0004](rfcs/RFC-0004-ablation-driven-simplification.md) Gate B1）**：§2.3 中的 `POST /api/v1/plans`、`POST /api/v1/runs/:id/retry`、`result_schema` 以及本节 `/api/v1/board/*` 接口自 `2026-12-03` 起进入功能冻结期，在通过 `2027-01-02` 30 天实证留存门禁前不新增端点、请求字段或 Discord 交互耦合。

### 2.8 Discord Bot 指令台（RFC-0002 Slice A–D）

本节落地 [RFC-0002](rfcs/RFC-0002-discord-interactions.md) 的 Slice A–C（Q1 = A、Q2 = A、Q3 = A）及 [RFC-0003](rfcs/RFC-0003-architecture-consolidation.md) Wave 2 M1 补齐的 Slice D 跨入口卡片刷新（§4.6）。数据模型见 [02-data-and-state-contracts.md](02-data-and-state-contracts.md) §1.7 与 §5.3.1，机器可读约束见 [discord.schema.json](schemas/discord.schema.json)。所有 Discord REST 调用以 `DISCORD_API_BASE`（`vars`，默认 `https://discord.com/api/v10`，评测环境指向本地 Mock）为前缀。

#### 2.8.1 Bot 管理接口（`admin` Scope）

> **强制作用域隔离与凭据脱敏**：以下 5 个接口全部执行 `requireScope(principal, ["admin"])`；`client` 与 `node` 凭证调用一律返回 `403 FORBIDDEN_SCOPE`。响应中的 `DiscordAppRecord` 字段固定为：`application_id`、`name`、`key_id`、`key_name`、`key_scope`（`"admin" | "client"`）、`allowed_user_ids`、`command_name`、`enabled`、`valid`（按 02 §1.7 `discord_app_valid` 实时计算）、`interactions_url`（`${HUB_PUBLIC_URL}/api/v1/discord/interactions/<application_id>`）、`last_used_at`、`created_at`、`updated_at`。**绝不回传 `bot_token` 或 `bot_token_ciphertext`**。`WEBHOOK_ENCRYPTION_KEY` 缺失时，需要加密或解密 Bot Token 的接口（创建、轮换 Token、同步命令）返回 `503 DISCORD_NOT_CONFIGURED`。

| 方法与路径 | 允许 Scope | 功能说明 | 关键请求/响应约定 |
| --- | --- | --- | --- |
| `GET /api/v1/discord/apps` | `admin` | 列出已登记的 Discord Bot | 返回 `200 { ok: true, apps: DiscordAppRecord[] }`，按 `created_at ASC` 排序 |
| `POST /api/v1/discord/apps` | `admin` | 登记一个 Discord 应用并绑定现有 Key | 请求 `{ application_id, public_key, bot_token, key_id, allowed_user_ids, command_name? }`（`DiscordAppCreateRequest`）。边界一次性校验：`application_id` 与 `allowed_user_ids[]` 匹配 `^[0-9]{17,20}$`，`allowed_user_ids` 为 `1..10` 项且不得重复，`public_key` 匹配 `^[0-9a-fA-F]{64}$`（入库转小写），`bot_token` 为 `1..256` 个可见 ASCII 字符，`command_name` 匹配 `^[a-z0-9_-]{1,32}$`（默认 `ahub`），任一不符返回 `400 BAD_REQUEST`；`key_id` 必须指向未吊销的 `admin` 或 `client` Key（否则 `400 BAD_REQUEST`）；`application_id` 已登记返回 `400 BAD_REQUEST`；随后以 `Authorization: Bot <bot_token>` 调用 `GET {DISCORD_API_BASE}/applications/@me`，要求 HTTP `200` 且响应 `id === application_id`、`verify_key`（转小写）`=== public_key`，否则返回 `400 DISCORD_APP_VERIFY_FAILED`（`details` 仅含 `http_status` 与不匹配字段名，不含 Token），不落库；成功后以响应 `name` 写入 `discord_apps.name`，返回 `201 { ok: true, app: DiscordAppRecord }` |
| `PATCH /api/v1/discord/apps/:application_id` | `admin` | 更新绑定 Key、白名单、命令名、启停、显示名或轮换 Bot Token | 请求 `{ key_id?, bot_token?, allowed_user_ids?, command_name?, enabled?, name? }`（`DiscordAppPatchRequest`，至少 1 个字段，各字段约束同创建）；不存在返回 `404 NOT_FOUND`；省略 `bot_token` 时保留原密文；携带 `bot_token` 时重新执行 `GET /applications/@me` 校验（`id` 与已存 `application_id`、`verify_key` 与已存 `public_key` 一致），失败返回 `400 DISCORD_APP_VERIFY_FAILED` 且不修改任何字段，成功时若未同时传 `name` 则以响应 `name` 刷新；`public_key` 不可修改（属于应用本身）；返回 `200 { ok: true, app: DiscordAppRecord }` |
| `DELETE /api/v1/discord/apps/:application_id` | `admin` | 删除登记 | 不存在返回 `404 NOT_FOUND`；删除行（`discord_run_drafts` 级联删除，引用它的 `notification_channels.discord_app_id` 置 `NULL` 并转为无效），返回 `200 { ok: true, deleted_id, invalidated_channels_count }` |
| `POST /api/v1/discord/apps/:application_id/commands/sync` | `admin` | 覆盖式注册该 Bot 的全局 Slash Command | 无请求体；不存在返回 `404 NOT_FOUND`；以该 Bot Token 调用 `PUT {DISCORD_API_BASE}/applications/{application_id}/commands`，请求体为 §2.8.4 定义的单命令数组；Discord 返回非 `2xx` 或网络失败时返回 `400 DISCORD_APP_VERIFY_FAILED`（`details.http_status`）；成功返回 `200 { ok: true, application_id, command_name, synced_count }`，`synced_count` 为 Discord 响应数组长度 |

#### 2.8.2 交互入站端点：`POST /api/v1/discord/interactions/:application_id`

- **路由与 Access**：路径位于 `/api/*` 下，已由 `wrangler.jsonc` 的 `run_worker_first` 交给 Worker，现行部署已对 `/api/*` 配置 Access `Bypass`，**不需要修改 Cloudflare Access 策略**。Worker 在 `authenticateRequest` 之前按路径前缀 `/api/v1/discord/interactions/` 单独分派，该路由不读取任何 Web 或 Bearer 凭据。其余方法返回 `405`。
- **处理流水线**（严格按序，任一步失败立即返回，不进入后续步骤）：

| 步骤 | 动作 | 失败响应 |
| --- | --- | --- |
| 1 | 校验路径参数 `application_id` 匹配 `^[0-9]{17,20}$` | `404 NOT_FOUND` |
| 2 | `await request.text()` 读取原始请求体，UTF-8 字节长度 `<= 65536`（64 KiB） | `400 BAD_REQUEST` |
| 3 | 按主键读取 `discord_apps` 单行（验签前唯一一次 D1 读取，不做任何写入） | 不存在或 `enabled = 0`：`404 NOT_FOUND` |
| 4 | `X-Signature-Timestamp` 为十进制秒级整数，且 `abs(now - ts) <= 300` 秒（本项目附加的重放窗口）；`X-Signature-Ed25519` 为 128 位十六进制 | `401 DISCORD_SIGNATURE_INVALID` |
| 5 | 以 `crypto.subtle.importKey("raw", hex(public_key), { name: "Ed25519" }, false, ["verify"])` 导入公钥，执行 `crypto.subtle.verify("Ed25519", key, hex(signature), utf8(timestamp + rawBody))` | `401 DISCORD_SIGNATURE_INVALID`（不记录请求体） |
| 6 | `JSON.parse(rawBody)`；载荷 `application_id` 必须等于路径参数 | 解析失败：`400 BAD_REQUEST`；不一致：`401 DISCORD_SIGNATURE_INVALID` |
| 7 | 按 `type` 判别：`1 PING` 直接返回 `200 { "type": 1 }`；`2` / `3` / `4` / `5` 继续；其他值 | `400 BAD_REQUEST` |
| 8 | 操作者 ID 只取 `interaction.member.user.id`（命令仅注册服务器上下文 `contexts: [0]`，不接受私信）；校验其在 `allowed_user_ids` 中，并按 02 §1.7 复核 `discord_app_valid`（绑定 Key 未吊销）；通过后构造 `AuthPrincipal { kind: "discord_app", ... }` | 缺少 `member`、不在白名单或 Key 已吊销：`200 { "type": 4, "data": { "content": "当前 Discord 账号未授权", "flags": 64 } }`（`DISCORD_USER_NOT_ALLOWED`），零 D1 写入；自动补全交互改为返回 `200 { "type": 8, "data": { "choices": [] } }` |
| 9 | 按交互类型分派到命令、组件、Modal 或自动补全处理器（§2.8.3） | 见 §2.8.3 |

- **签名失败响应体**：步骤 4–6 的 `401` 统一返回 `{ "ok": false, "error": { "code": "DISCORD_SIGNATURE_INVALID", "message": "invalid request signature" } }`，不区分具体失败原因。Discord 在保存 Interactions Endpoint URL 时会探测非法签名请求，必须得到 `401`。
- **初始响应时限**：步骤 9 的初始响应必须在 3 秒内返回。所有 D1 写入、领域函数调用与 `NodeHub` 广播都在 `ctx.waitUntil` 中执行（例外：`run` 子命令未带 `prompt` 时，返回 Modal 前同步插入一行草稿）。
- **回写通道**：延迟响应之后的结果以 `PATCH {DISCORD_API_BASE}/webhooks/{application_id}/{interaction.token}/messages/@original` 编辑原消息；需要另发仅自己可见的提示时以 `POST {DISCORD_API_BASE}/webhooks/{application_id}/{interaction.token}`（`flags: 64`）追加。两者不带 `Authorization` 头，交互令牌 15 分钟内有效。所有回写文本先经 `redactSecrets`，Embed 描述截断至 `<= 2000` 字符，并固定携带 `allowed_mentions: { parse: [] }`。

#### 2.8.3 交互分派与执行模型

| 交互 | 初始响应 | 后续动作（`ctx.waitUntil`） |
| --- | --- | --- |
| 只读子命令 `status`、`nodes`、`inbox` | `type 5` + `flags: 64` | 以 `discord_app` 主体查询并 `PATCH @original` |
| `run`（带 `prompt`） | `type 5` + `flags: 64` | 插入 `discord_run_drafts` 行，`PATCH @original` 为确认卡片（§4.5） |
| `run`（未带 `prompt`） | 同步插入草稿后返回 `type 9` Modal（`custom_id = ahub:v1:runp:<interaction_id>`，含一个 `custom_id = prompt`、`style: 2`、`max_length: 4000` 的必填段落输入框） | 无 |
| Modal 提交 `runp` | `type 5` + `flags: 64` | 校验草稿归属与有效期后写入 `prompt`，`PATCH @original` 为确认卡片 |
| 组件 `run:<interaction_id>:confirm` | `type 6` | 校验草稿后调用 `createRun`，成功后删除草稿并把确认卡片 `PATCH` 为「已派发」 |
| 子命令 `cancel` 与组件 `can:<run_id>` | `type 5` + `flags: 64` | 读取任务（按主体可见性），`PATCH @original` 为取消确认卡片（含 `can:<run_id>:confirm` 按钮） |
| 组件 `can:<run_id>:confirm` | `type 6` | 调用 `cancelRun`（`cascade: false`），把确认卡片 `PATCH` 为结果 |
| 子命令 `retry` | `type 5` + `flags: 64` | 同组件 `rty`，结果写入 `@original` |
| 组件 `res`、`rty`、`ans`、`ack` | `type 6` | 调用领域函数，把原卡片 `PATCH` 为终态并移除动作按钮（保留 Link Button） |
| 组件 `ansm:<msg_id>` | `type 9` Modal（`custom_id` 同按钮，含一个 `custom_id = answer_text`、`style: 2`、`max_length: 4000` 的必填段落输入框） | 无 |
| Modal 提交 `ansm` | `type 6` | 调用 `answerBoardQuestion({ answer_text })`，把原卡片 `PATCH` 为终态 |
| 自动补全 | `type 8`，同步返回，`choices <= 25` | 无 |

- **命令名校验**：`type 2` / `type 4` 的 `data.name` 必须等于该 Bot 的 `command_name`，否则 `type 2` 回复 `flags: 64`「命令未同步或已失效，请在 Web 重新同步命令」，`type 4` 返回 `type 8` 空选项 `{ "choices": [] }`。
- **领域调用参数**：

| 动作 | 领域函数与参数 |
| --- | --- |
| 派单确认 | `createRun({ node_id, workdir, agent, model?, effort?, prompt, actor_profile: "discord@<user_id>", idempotency_key: "discord:<interaction_id>" })`，`interaction_id` 为草稿主键；服务端在 `labels` 校验之后注入 `ahub.source=discord` 与 `ahub.discord_app=<application_id>`；不设置 `notify`，不传 `parent_run_id`（`depth = 0`） |
| 取消 | `cancelRun(run_id, { cascade: false, reason: "discord" })` |
| 重试 | 先查询是否已存在 `retry_of_run_id = run_id` 的替代任务，存在则按过期卡片处理并附替代任务链接；否则 `retryRun(run_id, { idempotency_key: "discord:rty:<run_id>" })`，不覆盖 `model`、`effort`、`timeout_sec` 与 `actor_profile` |
| 放行 | `resolveRunApproval(run_id, {})` |
| 回答（选项） | `answerBoardQuestion(msg_id, { selected_option: question_options[arg], actor_profile: "discord@<user_id>" })`；`arg` 超出当前选项范围按过期卡片处理 |
| 回答（自定义） | `answerBoardQuestion(msg_id, { answer_text, actor_profile: "discord@<user_id>" })` |
| 确认原生活动 | `ackNativeEvent(evt_id, { scope: "single" })`；已确认视为成功 |

- **结果映射**：领域函数返回 `409 INVALID_STATE_TRANSITION` 或 `404 NOT_FOUND` 时，把原卡片更新为「已由其他入口处理」并移除动作按钮，不视为错误；返回 `403 FORBIDDEN_SCOPE` 时卡片不变，追加 `flags: 64`「当前 Bot 绑定的 Key 无权执行此动作」；其他 `HubError` 追加 `flags: 64` 提示 `error.code` 与脱敏后的 `error.message`。
- **只读子命令输出**：`status` 无参数时列出最近 `10` 条可见任务，带 `run_id` 时优先展示脱敏且经 Discord 可读化处理（GFM 表格转为条目、`file://` 本地链接去路径）的完整 `output_md`（按行边界截断至 `<= 3500` 字符，无 `output_md` 时回退 `summary` / `prompt` / `workdir`）与 Web 链接；`nodes` 列出可见节点的在线状态、`active_runs_count / max_concurrency` 与默认 Agent；`inbox` 列出最多 `5` 项待办（每项一行动作按钮，`admin` 包含协同板 `open` 提问、`needs_approval` 任务与 `open` 原生互动三类，`client` 仅包含本 Key 可见的 `needs_approval` 任务），超出部分以一个指向 `${HUB_PUBLIC_URL}/?workspace=inbox` 的 Link Button 汇总。
- **自动补全数据源**（均按 `discord_app` 主体可见性过滤，`choices[].name <= 100` 字符，单次返回最多 `25` 项）：`node` 取 `listNodes`；`workdir` 取所选 `node` 选项对应节点 `workspaces_json` 的 `key` 与 `path`——空输入时优先置顶该节点最近活跃过的工作区（`admin` 综合 `threads` 与 `native_events`，`client` 仅取本 Key 创建的 `runs`），其余按忽略大小写字典序补齐至 `25` 项；输入筛选文本时按「`key` 精确 > `key` 前缀 > `key` 子串 > `path` 子串」排序，同级内按最近活跃倒序与忽略大小写字典序排列；`agent` 从所选 `node` 的 `capabilities.agents` 动态枚举已启用项（匹配 `^[a-z0-9][a-z0-9_-]{0,31}$`，离线节点回退最近持久化能力，按输入前缀与字典序筛选；确认派单时仍由 `createRun` 执行 Fail-Closed 白名单权威校验）；`model` 仅在所选 `node` 可见且 `agent` 命中该节点 `getAllowedAgentsForNode` 白名单时返回，数据源为所选节点 `capabilities.agents[agent].models`（若 `models` 为空且 `default_model` 非空则回退单条 `default_model`），跳过超过 Discord 选择项 `value` 100 字符上限的模型 ID，空输入时默认模型置顶（标注 ` · 默认`）其余保持节点目录顺序，非空输入时按「`id` / `label` / 匹配该模型的 `capabilities.aliases` 精确 > 前缀 > 子串」排序（截断最多 `25` 项，展示名格式 `Label (id)` 或 `id`）；`effort` 同样对所选 `node` 与允许 `agent` 执行 Fail-Closed 校验，通过共享 `resolveEffortState(node, agent, model)`（`model` 留空时回退该 Agent 的 `default_model`）计算支持档位，当目标模型未声明推理档位时返回 `[]`，否则按规范顺序过滤匹配项并标注默认档位 ` · 默认`；`model` 与 `effort` 均保持可选（留空遵循节点默认），若提交非 `EFFORT_LEVELS` 的非法 `effort` 值则在创建草稿阶段立即拒绝；`status` 的 `run_id` 取最近任务，`cancel` 的 `run_id` 只取 `waiting` / `queued` / `claimed` / `running` / `needs_approval`，`retry` 的 `run_id` 只取 `failed` / `cancelled`；标签格式为「节点 · 项目 · 状态 · 摘要前 40 字」。

#### 2.8.4 命令注册载荷

`POST /api/v1/discord/apps/:application_id/commands/sync` 向 `PUT {DISCORD_API_BASE}/applications/{application_id}/commands` 提交只含一个顶层命令的数组（选项类型 `1 = SUB_COMMAND`、`3 = STRING`；每个子命令中必填选项排在可选选项之前）：

```json
[
  {
    "name": "ahub",
    "type": 1,
    "description": "agent-hub 移动指令台",
    "integration_types": [0],
    "contexts": [0],
    "options": [
      {
        "type": 1, "name": "run", "description": "派发受控任务",
        "options": [
          { "type": 3, "name": "node", "description": "目标节点", "required": true, "autocomplete": true },
          { "type": 3, "name": "workdir", "description": "工作区（输入关键字筛选，默认按活跃置顶，最多 25 项）", "required": true, "autocomplete": true },
          { "type": 3, "name": "agent", "description": "Agent（按目标节点 capabilities.agents 动态补全）", "required": true, "autocomplete": true, "max_length": 32 },
          { "type": 3, "name": "prompt", "description": "指令；省略时打开输入框", "max_length": 4000 },
          { "type": 3, "name": "model", "description": "模型（按所选节点与 Agent 动态补全，留空跟随默认）", "autocomplete": true, "max_length": 128 },
          { "type": 3, "name": "effort", "description": "推理强度（按所选模型支持档位动态补全，留空跟随默认）", "autocomplete": true, "max_length": 32 }
        ]
      },
      { "type": 1, "name": "status", "description": "查看任务",
        "options": [{ "type": 3, "name": "run_id", "description": "任务 ID", "autocomplete": true }] },
      { "type": 1, "name": "inbox", "description": "查看待办" },
      { "type": 1, "name": "nodes", "description": "查看节点" },
      { "type": 1, "name": "cancel", "description": "取消任务",
        "options": [{ "type": 3, "name": "run_id", "description": "任务 ID", "required": true, "autocomplete": true }] },
      { "type": 1, "name": "retry", "description": "重试任务",
        "options": [{ "type": 3, "name": "run_id", "description": "任务 ID", "required": true, "autocomplete": true }] }
    ]
  }
]
```

顶层 `name` 取该 Bot 的 `command_name`。`integration_types: [0]` 表示仅服务器安装，`contexts: [0]` 表示仅服务器频道；v1 不开放私信上下文。

## 3. Durable Objects WebSocket 双向协议

控制面在 Durable Object `NodeHub` 中利用 **WebSocket Hibernation API** 托管两类长连接，全部帧均采用 UTF-8 JSON 文本帧。完整字段约束见 [ws-frames.schema.json](schemas/ws-frames.schema.json)。

### 3.1 节点专属通道：`wss://ahub.bobocai.win/ws/node`

连接握手必须携带 `Authorization: Bearer ahub_nod_<secret>`。`NodeHub` 从凭证解析出绑定的 `node_id`，拒绝节点越权自报 ID。

**Node -> Hub 帧**：

1. `node.hello`（建连首帧必发，后台异步目录探测就绪后可增量重发刷新）：上报 `conn_nonce`、`version`、`os`、`arch`、`max_concurrency`、`capabilities`（含以动态 Agent 标识符 `^[a-z0-9][a-z0-9_-]{0,31}$` 为键的 `agents.<agent>` 映射，每项包含 `enabled`、`available`、可选驱动协议 `protocol?: "cli" | "acp"`（默认 `"cli"`）、`default_model`、`default_effort`、`catalog_status` (`pending` | `ready` | `fallback`) 与 `models: [{id, label, efforts, default_effort}]` 结构化目录及兼容 `aliases`）以及 `workspaces`（扫描到的项目短名与规范绝对路径列表）。控制面落库后的 `NodeRecord.capabilities.agents` 原样保留上述字段，并作为受控派单 Fail-Closed 白名单与前端动态枚举的唯一依据。
2. `node.ping`：每 `25s` 发送一次，附带当前本机活跃任务 ID 列表 `active_run_ids`，同时续期节点 `last_seen_at` 及活跃任务租约。
3. `run.event` / `run.events`：实时转发 Agent 执行事件。单条帧 `run.event` 含 `run_id`、`seq`（单调递增）、`kind`（`status` | `tool_use` | `turn_end` | `approval_needed` | `stderr_warn` | `system`）、`payload` 与 `ts`；节点守护端每 `250ms` 或积满 `100` 条打包发送批量帧 `run.events`（`{type: "run.events", run_id, events: [{seq, kind, payload, ts}]}`），其中 `approval_needed` 恒定立即刷新（`0ms`），`status` 仅在单任务 `250ms` 窗口前沿立即刷新（窗口期内连续突发的 `status` 自动并入 `250ms` 批量帧，防止高频状态刷屏绕过聚合冲击 `NodeHub` DO 与 D1）。`NodeHub` 将事件批量落入 D1 `run_events`（`INSERT OR IGNORE`）并原样广播给订阅该任务的 `/ws/stream` 客户端。
4. `run.state`：即时同步 `claimed -> running` 或 `running -> needs_approval`（附 `remote_control_url`）状态切换。

**Hub -> Node 帧**：

1. `hub.welcome`：确认连接接受与心跳周期（`heartbeat_interval_ms: 25000`），附带当前是否存在可直接认领的 `status = 'queued'` 积压标志 `has_pending_runs`（**不包含 `waiting` 任务**）。
2. `hub.wake`：通知节点有新任务或重试指令待拉取（含 `reason: "run_queued" | "reconcile"` 与提示 `run_id`）。节点收到后立即并发安全地调用 `POST /api/v1/nodes/:id/claim`。
3. `hub.abort`：要求节点立即终止指定 `run_id`（含 `reason`）。节点对目标子进程组先发 `SIGTERM`，若 `5 秒` 内未退出则补发 `SIGKILL`。

### 3.2 前端与调用端实时订阅通道：`wss://ahub.bobocai.win/ws/stream`

严格区分三种订阅粒度与权限边界：
- **全局工作台订阅（Web UI / `att.scope === "admin" && !att.runId && !att.topicId`）**：不传 `run_id` 与 `topic_id`（仅限 Cloudflare Access 或 `admin` Bearer Token；`client` / `node` 凭证一律拒绝 `403 FORBIDDEN_SCOPE`），接收全机群节点上下线（`node.status`）、任务状态变更（`run.updated`）、事件增量（`run.event` / `run.events`）、原生活动增量（`native_event.upserted`）、投递账本增量（`delivery.updated`）与协同板增量（`board.topic_updated` / `board.message_created` / `board.question_answered`）。
- **单任务等待订阅（`ahub wait` / `client` / `?run_id=<id>`）**：传 `?run_id=run_xxx`（需有该任务读权限），仅接收该 `run_id` 的 `run.event`、`run.events`、`run.updated` 与脱敏 `snapshot`（**绝不携带 `native_events`、`open_interaction_count`、`open_board_question_count`，也绝不转发 `native_event.upserted`、`delivery.updated` 或 `board.*`**），并在任务到达终态或 `needs_approval` 时由客户端主动断开。
- **单主题协同订阅（`ahub board ask --wait` / `ahub board wait` / `?topic_id=<tid>&after_cursor=<c>`）**：传 `?topic_id=top_xxx`（可选 `&after_cursor=<c>`），允许 `admin` 或拥有该主题频道前缀权限的 `client` 订阅（`node` 或无前缀权限的 `client` 一律拒绝 `403 FORBIDDEN_SCOPE`）。建连时推送极简 `snapshot`（`nodes: []`、`topic`、`ts`，**绝不携带 `open_board_question_count`、`native_events` 或 `open_interaction_count`**），随即按 `board_events.cursor > after_cursor` 顺序补发断线期间遗漏的 `board.topic_updated` / `board.message_created` / `board.question_answered` 完整载荷帧实现零丢答复恢复，此后仅实时转发匹配该 `topic_id` 的 `board.*` 帧。

**Hub -> Client 帧**：
- `snapshot`：建连瞬间下发当前最新快照。全局或 `run_id` 流包含 `nodes`（`NodeRecord[]`，不含已退役的 `default_notify_*` 字段）、可选 `threads` 与 `runs`（`runs[].prompt` 脱敏截断 `<= 1200` 字符）；**仅当 `att.scope === "admin" && !att.runId && !att.topicId` 时**额外包含 `native_events`（最近最多 `100` 条）、`open_interaction_count`（`integer >= 0`）与 `open_board_question_count`（`integer >= 0`）；`?topic_id=` 流携带 `nodes: []` 与目标 `topic` 详情。
- `node.status`：节点状态变更增量（`node: NodeRecord`，不含任何 `default_notify_*` 字段）。
- `run.updated`：任意 `Run` 状态（含 `waiting -> queued` 唤醒、`waiting -> cancelled` 取消、以及上游失败/取消或重试重绑导致下游 `waiting` 任务的 `blocked_reason` / `depends_on_run_ids` 更新）、耗时、摘要、`notify_status` 或 `deliveries_summary` 变更（`run.prompt` 统一脱敏并截断至 `<= 1200` 字符）。
- `run.event` / `run.events`：实时执行流事件增量（单条或批量）。
- `native_event.upserted`（**仅全局 `admin` 流**）：`{ type: "native_event.upserted", event: NativeEventView, open_interaction_count: number }`。
- `delivery.updated`（**仅全局 `admin` 流**）：`{ type: "delivery.updated", delivery: NotificationDeliveryRecord }`。
- `board.topic_updated`（全局 `admin` 流或匹配 `topic_id` 流）：`{ type: "board.topic_updated", topic: BoardTopic, cursor?: number, open_board_question_count?: number }`（`open_board_question_count` 仅向全局 `admin` 流下发）。
- `board.message_created`（全局 `admin` 流或匹配 `topic_id` 流）：`{ type: "board.message_created", message: BoardMessage, topic?: BoardTopic, cursor: number, open_board_question_count?: number }`。
- `board.question_answered`（全局 `admin` 流或匹配 `topic_id` 流）：`{ type: "board.question_answered", question: BoardMessage, answer: BoardMessage, topic?: BoardTopic, cursor: number, open_board_question_count?: number }`。
- `error`：鉴权失效或订阅非法对象提示。

## 4. Cloudflare Queues 通知载荷契约

队列名固定为 `ahub-outbound-notify`（死信队列 `ahub-outbound-notify-dlq`）。

### 4.1 每渠道隔离队列消息与三轨目标筛选规则

控制面在触发通知时经单一纯决策引擎 `planNotificationDeliveries` 确定全部候选目标，向 D1 `notification_deliveries` 批量写入 `status = 'queued'`（或 Fail-Closed `failed` / 冷却 `skipped`）的明细行，再按每行明细向 `NOTIFY_QUEUE` 投递独立的小体积消息（`< 256 B`）：

```json
{
  "kind": "delivery",
  "delivery_id": "dlv_01J...",
  "bypass_coalesce": false
}
```

此外，`NOTIFY_QUEUE` 同时承载 RFC-0002 Slice D 跨入口 Discord 卡片反向刷新消息（见 §4.6）：

```json
{
  "kind": "discord_card_sync",
  "source_kind": "board_message",
  "source_id": "msg_01J..."
}
```

> 隔离原则：由于每条 `delivery` 消息只负责一个 `(source_kind, source_id, trigger_event, channel_kind, channel_id)` 投递目标，单条 Web Push 返回 `503` / `429` 重试时绝不会重复触发已成功的 Bot Webhook 或其他浏览器设备。`bypass_coalesce` 仅在人工指定 `delivery_id` 重推或批量重推明细时置为 `true` 以跳过防抖与冷却复核。

自 `0013` 迁移起，早期 `node_default` 与 `global_legacy`（`WEBHOOK_URL` / `GROK_WEBHOOK_URL`）路径已彻底退役，不再产生任何新投递（历史账本行保持只读审计）。所有事件统一收敛至**三轨模型（`key` / `rule` / `web_push`）**：

- **受控 `Run` 任务通知**：
  - 处于 `waiting` 状态的任务不产生排队期通知；仅当进入 `done`、`failed`、`cancelled`（含 `waiting -> cancelled`）或首次进入 `needs_approval` 时按以下三轨结算。
  - **Per-Key 回调轨（`route_mode = "key"`，`--notify` / `notify.target`）**：`--notify`（即 `notify.target` 为 `"grok"` 或 `"webhook"` 且命中 `notify.events` 过滤）仅用于开启发起方 `client` Key 自身加密 Webhook 的回调轨，严格执行 Fail-Closed（若发起方无有效 `client` Key Webhook、Key 已吊销或未配置 Webhook，记录失败诊断 `CHANNEL_UNBOUND_OR_REVOKED`，**绝不回退至已退役的 `node_default` 或 `WEBHOOK_URL` / `GROK_WEBHOOK_URL`**）。当 `notify.target === "none"`（默认，控制台显示为「按路由规则」）时跳过 `key` 轨，但不影响下方 `rule` 与 `web_push` 轨；当 `notify.target === "mute"` 时抑制本次 `Run` 全部三轨投递；当 `notify.target === "channel"`（仅 `admin` Scope 可用，须同时传合法且存在的 `notify.channel_id`）时定向投递至该外部渠道（按 `route_mode = "rule"` 写入账本）并跳过自动规则匹配（渠道已停用/失效时 Fail-Closed 标 `failed` `CHANNEL_UNBOUND_OR_REVOKED`），`web_push` 轨仍独立按订阅匹配。
  - **统一路由规则轨（`route_mode = "rule"`）**：仅当 `depth == 0` 时，按 `node_id`、工作区 `projectKey` / `run.workdir` 与 `run_<status>` 匹配启用的 `notification_routes` 规则，扇出至 `bark`、`discord`（Webhook 或 Bot 交互卡片）或 `bot_webhook`（同一 `(channel_kind, channel_id)` 与 `key` 轨冲突时按 `key` > `rule` 去重）；命中失效/已吊销目标渠道时显式落盘 `failed`（`CHANNEL_UNBOUND_OR_REVOKED`）而不被其他健康渠道静默遮蔽。`depth >= 1` 子任务对 `rule` 轨静默。
  - **浏览器推送轨（`route_mode = "web_push"`）**：仅当 `depth == 0` 时匹配 `enabled = 1 AND revoked_at IS NULL` 且 `node_filter_json` 覆盖目标节点的管理员订阅；其中人工 / `admin` 任务按 `run_<status>` 过滤，**`client` Key 创建的 `depth == 0` 任务仅匹配 `needs_approval` 与 `failed`（绝不在 `done` / `cancelled` 弹窗）**，`depth >= 1` 子任务对 Web Push 完全静默。
- **节点原生 Agent 事件通知（`native_events`）**：
  - `POST /api/v1/nodes/:id/native-events` 在 `!deduplicated` 时，按匹配 `(node_id, workdir/projectKey, native_<event_kind>)` 的启用 `notification_routes` 生成 `bark` / `discord` / `bot_webhook`（`route_mode = "rule"`）投递行，并同步为所有匹配 `node_filter_json` 与 `native_<event_kind>` 的活跃 `web_push_subscriptions` 生成 `web_push` 投递行。若最终全部渠道皆无匹配，保留 `notify_status = 'skipped'`（`NO_MATCHING_CHANNELS`）；若命中失效目标渠道则显式记 `failed`（`CHANNEL_UNBOUND_OR_REVOKED`）。
  - 对于非紧急事件（`turn_summary`、`progress`），入队阶段附带 `delaySeconds = NATIVE_NOTIFY_QUIET_SEC`（默认 `60`），并在 `native_session_id != ''` 时先将同会话在途旧队列行标为 `skipped`（`SUPERSEDED_BY_NEWER_TURN`）；同时在入库与消费双阶段校验同会话同通道 `NATIVE_NOTIFY_COOLDOWN_SEC`（默认 `300`）冷却窗（命中则置 `skipped` `SESSION_COOLDOWN_ACTIVE`）。`interaction_needed` 恒以 `delaySeconds = 0` 立即投递且不受冷却限制。
- **跨机协同板提问通知（`board_message`，仅限 `kind = 'question'`）**：
  - `POST /api/v1/board/topics/:id/messages` 在 `kind = 'question'` 且未幂等去重时，向 `notification_deliveries` 写入 `source_kind = 'board_message'`、`source_id = <msg_id>`、`trigger_event = 'question_opened'`、`node_id = source_node || 'board'`（保持 `node_id` 非空约束），并以 `delaySeconds = 0` 入队高优推送：
    - **浏览器推送轨（`route_mode = "web_push"`）**：匹配 `enabled = 1 AND revoked_at IS NULL`、`event_filter_json` 包含 `board_question_opened`，且 `node_filter_json` 为空 `[]` 或（`source_node` 非空且命中 `node_filter_json`）的订阅；
    - **统一路由规则轨（`route_mode = "rule"`）**：匹配启用规则中 `event_filter` 包含 `board_question_opened`、`node_id` 为空或命中 `source_node`，且 `project_match` 为空或命中 `topic.channel` 的渠道（`bark` / `discord` / `bot_webhook`）。
  - `note` / `handoff` / `artifact` 绝不写入 `notification_deliveries` 或向 `NOTIFY_QUEUE` 入队。

### 4.2 Bot Webhook 回调格式与 Fail-Closed 隔离

Queue Consumer 从 D1 实时校验目标路由与 Key 状态（任何失效、解绑、越权或解密失败均 **Fail-Closed**，严禁跨 Bot 或回退至已退役的 `node_default` / `global_legacy` 路径）：

1. **任务发起方专属 Bot Webhook（`route_mode = "key"`）**：**仅当**发起方凭证为 `client` Scope API Key 且显式携带 `--notify`（`notify.target !== "none"`）时锁定 `route_mode = "key"`，Fail-Closed 仅使用 `runs.created_by_key_id` 对应的加密 Webhook（已吊销、未配置或解密失败直接将投递行标 `failed` `CHANNEL_UNBOUND_OR_REVOKED` 并 `ack()`，绝不回退其他通道）。
2. **管理员路由规则绑定的 Bot 通道（`route_mode = "rule"`）**：投递瞬间按 `delivery.channel_id` 实时复核 `api_keys` 满足 `scope = 'client'`、`revoked_at IS NULL`、`notify_webhook_ciphertext != ''` 且（若来源携带具体 `node_id`）通过统一 `auth.ts` 节点可见性校验（同时校检 `bound_node_id` 与 `allowed_nodes_json`）；任一条件失效直接 Fail-Closed 标 `failed`（`CHANNEL_UNBOUND_OR_REVOKED`）并 `ack()`。

> **历史模式退场声明**：`route_mode = "node_default"` 与 `route_mode = "global_legacy"`（`GROK_WEBHOOK_URL` / `WEBHOOK_URL`）已随 `0013` 迁移退役，仅保留在历史 `notification_deliveries` 只读审计记录中；消费端遇到已退役模式时直接 Fail-Closed 标 `failed`（`CHANNEL_UNBOUND_OR_REVOKED`）并 `ack()`。

`ahub_native_event`（本地 Agent 原生会话互动、阶段里程碑或结束总结，`event_kind` 为 `interaction_needed | turn_summary | progress`）回调载荷如下（仅作只读用户通知，不代表自动放行或自动回复）：

```json
{
  "event": "ahub_native_event",
  "hub_url": "https://ahub.bobocai.win",
  "native_event_id": "evt_01J...",
  "event_id": "claude:sess_1:Stop:9f8e7d6c5b4a",
  "node_id": "macmini",
  "agent": "claude",
  "event_kind": "interaction_needed",
  "native_session_id": "sess_1",
  "workdir": "~/workspace/demo",
  "title": "需要人工确认",
  "summary": "请确认是否继续执行（敏感凭据已脱敏）。",
  "source": "claude-hook",
  "action_required": "notify_user_only",
  "created_at": "2026-11-17T12:00:00.000Z"
}
```

发送时若存在 `webhook_key` 附带认证头 `Authorization: Bearer <webhook_key>`，受控任务 `ahub_run_completed` 载荷结构如下：

```json
{
  "event": "ahub_run_completed",
  "hub_url": "https://ahub.bobocai.win",
  "run_id": "run_01J...",
  "thread_id": "thr_01J...",
  "root_run_id": "run_01J...",
  "node_id": "macmini",
  "workdir": "~/workspace/dds",
  "agent": "agy",
  "status": "done",
  "resolved_model": "gemini-4-carbon-high",
  "resolved_effort": "high",
  "native_session_id": "9956aa05-c359-49b6-8462-30ee454ee29f",
  "duration_ms": 18420,
  "remote_control_url": "",
  "prompt_preview": "请排查项目构建日志并给出根因摘要（其中敏感凭据已脱敏）。",
  "prompt_truncated": false,
  "summary": "已完成模块边界梳理，详见完整输出。",
  "output_bytes": 4820,
  "fetch_full_cmd": "ahub result run_01J... --full --json"
}
```

> 说明：`prompt_preview` 为服务端按凭据脱敏规则截断后的下发指令预览（上限 `1200` 字符），仅作异步回调上下文提示；外部 Bot（如 Grok Bot）应在 `ahub run` 下发时直接向用户展示指令原文，严禁任务完成后再调用 `ahub result` 回拉原始明文 `prompt`；`ahub result <run_id> --full --json` 仅用于显式诊断排查时拉取完整脱敏输出（`output_md`）与完整脱敏 `prompt`。

Bot Webhook 重试策略：HTTP 非 `2xx` 时抛出异常由 Cloudflare Queues 按指数退避自动重试，最多 `5` 次；超过 `5` 次转入 `ahub-outbound-notify-dlq` 并将该投递明细置 `failed`（`WEBHOOK_DELIVERY_FAILED`）、重算聚合 `notify_status`，同时调用 `NodeHub` DO 广播 `delivery.updated` 与 `run.updated` / `native_event.upserted`。

### 4.3 Web Push 出站格式（RFC 8291 / 8292）与响应处置

`web_push` 投递行由 `apps/hub-worker/src/web-push.ts` 基于 Workers 原生 `crypto.subtle` 执行端到端加密后直连浏览器厂商 Push 服务：

- **HTTP 请求头**：`Authorization: vapid t=<jwt>, k=<VAPID_PUBLIC_KEY>`（RFC 8292 `ES256`，`aud = new URL(endpoint).origin`，`exp = now + 12h`）、`Content-Type: application/octet-stream`、`Content-Encoding: aes128gcm`、`TTL: 86400`、`Urgency: high | normal`（`interaction_needed` / `needs_approval` / `failed` / `question_opened` 用 `high`，其余用 `normal`）。
- **加密前明文 JSON 结构**（UTF-8 编码严格裁剪至 `<= 3072` 字节；原生活动使用 `kind: "native_event"`，协同板提问使用 `kind: "board_message"` 与深链 `"/?workspace=inbox&source=board&id=<msg_id>"`）：

```json
{
  "v": 1,
  "kind": "native_event",
  "id": "evt_01J...",
  "tag": "ahub-native-evt_01J...",
  "urgent": true,
  "title": "[macmini · claude] 需要人工确认",
  "body": "~/workspace/demo: 是否允许执行迁移检查？",
  "target_url": "/?pane=native&session=macmini:claude:sess_1&event=evt_01J...",
  "ts": "2026-11-18T05:30:00.000Z"
}
```

```json
{
  "v": 1,
  "kind": "board_message",
  "id": "msg_01J...",
  "tag": "ahub-board-msg_01J...",
  "urgent": true,
  "title": "[proj/demo] agy-worker@linux-dev 请求确认",
  "body": "检测到下游接口存在历史字段差异，请选择处置口径",
  "target_url": "/?workspace=inbox&source=board&id=msg_01J...",
  "ts": "2026-11-22T03:05:00.000Z"
}
```

- **状态码处置与 DO 广播**：

| Push 网关状态码 | 明细 `status` | 订阅表副作用 | 队列策略 |
| --- | --- | --- | --- |
| `200` / `201` / `202` | `sent` | 更新 `last_sent_at = now`，清零 `failure_count` 与错误字段 | `message.ack()` |
| `404` / `410` | `failed`（`SUBSCRIPTION_EXPIRED`） | 自动写入 `revoked_at = now, enabled = 0` | **不重试**，`message.ack()` |
| `400` / `401` / `403` / `413` | `failed`（`PUSH_REJECTED_<status>`） | 递增 `failure_count`，记录响应原因 | **不重试**，`message.ack()` |
| `429` / `5xx` / 超时 | 重试期间保 `queued`，耗尽置 `failed` | 耗尽 5 次后递增 `failure_count`，写入 `PUSH_UPSTREAM_TIMEOUT` | 指数退避重试（最多 5 次） |

每次消费更新完成后（无论成功、确定性失败还是重试耗尽），`notify-queue.ts` 均重算 `runs` / `native_events` 的聚合 `notify_status` 与 `deliveries_summary`，并调用 `NodeHub` DO 内部接口向全局 `admin` `/ws/stream` 广播 `delivery.updated` 及最新的 `run.updated` / `native_event.upserted`。

### 4.4 外部渠道出站格式（Bark Server v2 与 Discord Incoming Webhook）

`bark` 与 `discord` 投递行由 `apps/hub-worker/src/notify-channels.ts` 解密渠道凭据并执行脱敏裁剪后直连上游服务：

- **Bark Server v2（`POST <server_url>/push`）**：请求头含 `Content-Type: application/json; charset=utf-8`（若配置 `auth_header` 则附加 `Authorization: <auth_header>`）；请求体含 `device_key`、脱敏 `title`（`<= 120` 字符）、脱敏短摘要 `body`（`<= 1000` 字符；受控任务优先取 `output_md` 首段有效正文约 `280` 字符而非末尾行）、`group`（默认 `"agent-hub"`）、`url`（`${HUB_PUBLIC_URL}${targetPath}`）、`icon`（`${HUB_PUBLIC_URL}/icons/icon-192.png`）、`level`（紧急事件 `"timeSensitive"`，其余 `"active"`）与可选 `sound`。HTTP `2xx` 且（无数字型 JSON `code` 或 `code === 200`）判为 `sent`；HTTP `429` / `5xx` / 网络超时按指数退避重试最多 `5` 次；HTTP `4xx`（非 `429`）或 JSON `code >= 400` 确定性失败并 `ack()`（`BARK_DELIVERY_FAILED`）。
- **Discord Incoming Webhook（`POST <webhook_url>`）**：请求体 `{ username, embeds: [{ title (<= 256), description (<= 3500), url, color, fields (Node / Project / Event，单项 <= 256), footer, timestamp }] }`，全部文本字段发送前均经 `redactSecrets` 脱敏；受控任务 `description` 优先取完整 `output_md`（`failed` 附带未重复的 `error_message`），在代码块外自动将 GFM 表格转为可读列表行、将 `file://` 本地链接清理为行内代码标签，超长时按行边界截断（自动闭合未结束的代码围栏）并提示点击「在 Web 查看」。HTTP `2xx`（含 `204`）判为 `sent`；HTTP `429` / `5xx` / 网络超时退避重试最多 `5` 次；HTTP `4xx`（非 `429`）确定性失败并 `ack()`（`DISCORD_DELIVERY_FAILED`）。
- 以上为 `discord_transport = "webhook"` 渠道；`discord_transport = "bot"` 渠道的格式见 §4.5。

### 4.5 Discord Bot 交互卡片出站格式与 `custom_id` v1 编码

`discord_transport = "bot"` 的投递行由消费端在发送瞬间复核渠道有效性（02 §5.3：渠道启用、`discord_app_id` 非空、所引用 Bot 满足 `discord_app_valid`），任一不满足标 `failed`（`CHANNEL_UNBOUND_OR_REVOKED`）并 `ack()`，绝不改用其他 Bot 或 Webhook。复核通过后解密 Bot Token 与 `channel_id` 并发送：

- **请求**：`POST {DISCORD_API_BASE}/channels/{channel_id}/messages`，请求头 `Authorization: Bot <bot_token>`、`Content-Type: application/json`、`User-Agent: DiscordBot (<HUB_PUBLIC_URL>, 1.0)`。
- **请求体**：

```json
{
  "embeds": [
    {
      "title": "[macmini · agy] 任务待审批",
      "description": "~/workspace/demo: 请在远控完成审批（敏感凭据已脱敏）。",
      "url": "https://ahub.bobocai.win/?run=run_01J...",
      "color": 15105570,
      "fields": [
        { "name": "Node", "value": "macmini", "inline": true },
        { "name": "Project", "value": "demo", "inline": true },
        { "name": "Event", "value": "needs_approval", "inline": true }
      ],
      "footer": { "text": "agent-hub" },
      "timestamp": "2026-11-30T09:00:00.000Z"
    }
  ],
  "components": [
    {
      "type": 1,
      "components": [
        { "type": 2, "style": 5, "label": "打开远控", "url": "https://remote.example/session/demo" },
        { "type": 2, "style": 3, "label": "已审批，放行", "custom_id": "ahub:v1:res:run_01J..." },
        { "type": 2, "style": 4, "label": "取消任务", "custom_id": "ahub:v1:can:run_01J..." }
      ]
    }
  ],
  "allowed_mentions": { "parse": [] }
}
```

- **Embed**：与 §4.4 Webhook 一致（`title <= 256`、`description <= 3500`、单个 `field.value <= 256`，受控任务优先取完整 `output_md` 并做表格/本地链接可读化，全部文本先经 `redactSecrets`），不携带 `username`。
- **组件**：`components` 为 Action Row（`type: 1`）数组，每行最多 `5` 个按钮（`type: 2`），整条消息最多 `5` 行；按钮 `label <= 80` 字符；动作按钮使用 `custom_id`，Link Button（`style: 5`）使用 `url` 且不带 `custom_id`。
- **事件与按钮映射**（「需 `admin`」的按钮在所引用 Bot 绑定 `client` Key 时不渲染；领域层在点击时仍会重新鉴权）：

| 卡片来源事件（`trigger_event`） | 动作按钮（`custom_id`） | Link Button | 需 `admin` |
| --- | --- | --- | --- |
| `question_opened`（协同板提问） | 每个 `question_options[i]` 一个按钮 `ahub:v1:ans:<msg_id>:<i>`（`style: 1`），外加「自定义回答」`ahub:v1:ansm:<msg_id>`（`style: 2`）；最多 `9` 个按钮，按每行 `5` 个折行 | 「在 Web 查看」 | 是 |
| `needs_approval` | 「已审批，放行」`ahub:v1:res:<run_id>`（`style: 3`）、「取消任务」`ahub:v1:can:<run_id>`（`style: 4`） | 「打开远控」（`remote_control_url` 为合法 `http`/`https` 且长度 `<= 512`、不含未编码方括号或脱敏占位符时），否则回退「在 Web 查看」 | 否 |
| `failed` | 「重试」`ahub:v1:rty:<run_id>`（`style: 1`） | 「在 Web 查看」 | 否 |
| `interaction_needed`（原生活动） | 「标记已处理」`ahub:v1:ack:<evt_id>`（`style: 1`） | 「打开任务中心」 | 是 |
| `done`、`cancelled`、`turn_summary`、`progress` | 无 | 「在 Web 查看」 | — |

Link Button 的 `url` 为 `${HUB_PUBLIC_URL}${targetPath}`，`targetPath` 与 §4.4 一致（`/?run=<run_id>`、`/?pane=native&session=<session_key>&event=<evt_id>`、`/?workspace=inbox&source=board&id=<msg_id>`）；若拼接结果超过 Discord Link Button `512` 字符上限，原生活动卡片回退为 `${HUB_PUBLIC_URL}/?pane=native`，其余卡片回退为 `${HUB_PUBLIC_URL}`。

- **响应处置**：

| Discord 状态码 | 明细 `status` | 队列策略 |
| --- | --- | --- |
| `200` | `sent`，写入 `external_message_id = response.id` | `message.ack()` |
| `429` | 重试期间保持 `queued` | 读取响应体 `retry_after`（秒，可为小数），`message.retry({ delaySeconds: min(43200, ceil(retry_after)) })`，计入 `5` 次重试上限 |
| `5xx` / 网络超时 | 重试期间保持 `queued` | 指数退避重试，最多 `5` 次；耗尽置 `failed`（`DISCORD_DELIVERY_FAILED`） |
| 其他 `4xx`（含 `401` / `403` / `404`） | `failed`（`DISCORD_DELIVERY_FAILED`） | **不重试**，`message.ack()` |

结果同步写入 `notification_channels.last_sent_at` / `failure_count` / `last_error_code` / `last_error_message`，并按 §4.3 末段规则重算聚合状态与广播。

#### `custom_id` v1 编码

格式：`ahub:v1:<action>:<entity_id>[:<arg>]`，总长 `<= 100` 字符，完整正则见 [discord.schema.json](schemas/discord.schema.json) `#/$defs/DiscordCustomIdV1`。

| `action` | 出现位置 | `entity_id` | `arg` |
| --- | --- | --- | --- |
| `ans` | 协同板提问卡片按钮 | `msg_<ulid>` | 选项下标 `0`–`7`（必填） |
| `ansm` | 「自定义回答」按钮及其 Modal | `msg_<ulid>` | 无 |
| `res` | 待审批卡片按钮 | `run_<ulid>` | 无 |
| `can` | 待审批卡片按钮与取消确认按钮 | `run_<ulid>` | 无（打开确认）或 `confirm`（执行取消） |
| `rty` | 失败卡片按钮 | `run_<ulid>` | 无 |
| `ack` | 原生互动卡片按钮 | `evt_<ulid>` | 无 |
| `run` | 派单确认按钮 | 发起 `run` 子命令的交互 ID（Snowflake） | `confirm`（必填） |
| `runp` | 派单 Prompt 输入 Modal | 发起 `run` 子命令的交互 ID（Snowflake） | 无 |

规则：

- 协同板答复使用选项下标而非选项原文，避免超过 `100` 字符与注入。
- `custom_id` 只是路由线索，不携带任何权限或身份信息；每次点击都重新执行 Bot 记录查询、白名单校验与领域鉴权。
- 解析失败、版本不是 `v1`、`action` 未知或 `arg` 不符合上表，一律回复 `flags: 64`「卡片已失效」，不调用任何领域函数。

#### 派单与取消确认卡片

- **派单确认**：仅自己可见；Embed 字段为节点、工作区、Agent、模型与推理强度，描述为脱敏后的 Prompt 前 `300` 字符；唯一动作按钮「确认派发」`ahub:v1:run:<interaction_id>:confirm`（`style: 3`）。成功后编辑为「已派发」，展示 `run_id`、`thread_id` 与「在 Web 查看」Link Button。
- **取消确认**：仅自己可见；Embed 展示节点、项目、状态与摘要，描述使用 [05-web-frontend-spec.md](05-web-frontend-spec.md) §6 的「危险操作：取消运行中任务」文案；唯一动作按钮「确认取消」`ahub:v1:can:<run_id>:confirm`（`style: 4`）。确认取消成功后，除更新当前确认消息外，同步经 `NOTIFY_QUEUE` 触发 §4.6 跨入口卡片刷新，将原频道卡片收敛为终态并移除动作按钮。

#### 受控回执文案

| 场景 | 文案（`flags: 64`，仅操作者可见） |
| --- | --- |
| 操作者不在白名单、缺少 `member` 或绑定 Key 已吊销（`DISCORD_USER_NOT_ALLOWED`） | 「当前 Discord 账号未授权」 |
| `custom_id` 解析失败、版本不符，或派单草稿不存在、已过期、不属于当前操作者 | 「卡片已失效」 |
| 命令名与 `command_name` 不一致 | 「命令未同步或已失效，请在 Web 重新同步命令」 |
| 领域函数返回 `403 FORBIDDEN_SCOPE` | 「当前 Bot 绑定的 Key 无权执行此动作」 |
| 领域函数返回 `409 INVALID_STATE_TRANSITION` 或 `404 NOT_FOUND`（原卡片改写，移除动作按钮） | 「已由其他入口处理」 |

### 4.6 跨入口 Discord 卡片异步反向刷新（RFC-0002 Slice D）

当事项在 Web、CLI、Cron 或 Discord 确认流中完成状态迁移后，控制面利用 `notification_deliveries.external_message_id`（零新增 D1 迁移）经 `NOTIFY_QUEUE` 异步将关联 Discord Bot 交互卡片刷新为终态：

1. **触发边界**（全部仅在 D1 事务提交后非阻塞入队 `{ kind: "discord_card_sync", source_kind, source_id }`，接口与 Cron 绝不同步等待 Discord REST）：
   - `cancelRun`：对本次实际转入 `cancelled` 的每个任务入队 `("run", run_id)`。
   - `resolveRunApproval`：放行 `needs_approval -> done` 后入队 `("run", run_id)`。
   - `completeRun` / `reapExpiredLeases`：受控任务从 `needs_approval` 或运行态进入终态后入队 `("run", run_id)`。
   - `ackNativeEvent`：对本次已确认的每个 `interaction_needed` 原生事件入队 `("native_event", evt_id)`。
   - `answerBoardQuestion` / `expireOpenBoardQuestions`：协同板 `question` 变为 `answered` 或 `expired` 后入队 `("board_message", msg_id)`。
2. **消费端查询与安全复核**：
   - 查询 `notification_deliveries WHERE source_kind = ? AND source_id = ? AND channel_kind = 'discord' AND status = 'sent' AND external_message_id != ''`（零匹配时直接 `ack()`）。
   - 逐条联表复核对应 `notification_channels`（`discord_transport = 'bot'`、`enabled = 1`）与 `discord_apps`（满足 `discord_app_valid`：未停用且绑定 Key 未吊销）；任一不满足则跳过该消息不发起外呼。
   - 读取对应业务实体的最新 D1 状态，解密 Bot Token 与目标 `channel_id`，调用 `PATCH {DISCORD_API_BASE}/channels/{discord_channel_id}/messages/{external_message_id}`（`AbortSignal.timeout(10_000)`，`Authorization: Bot <bot_token>`），将 Embed 标题与描述更新为脱敏终态摘要，移除全部动作按钮，仅保留指向 Web 控制台的 Link Button（`allowed_mentions: { parse: [] }`）。
3. **状态码处置矩阵**：

| Discord 状态码 | 处置语义 | 队列策略 |
| --- | --- | --- |
| `200` | 卡片已刷新为终态 | `message.ack()` |
| `403` / `404` | 原消息已删除或 Bot 已移出频道，视为已收敛 | **不重试**，`message.ack()` |
| `429` | 命中 Discord 频道速率限制 | 读取响应体 `retry_after`（秒），`message.retry({ delaySeconds: min(43200, ceil(retry_after)) })`，计入 `5` 次上限 |
| `5xx` / `10 秒` 超时 / 网络错误 | 上游瞬态故障 | 指数退避重试，最多 `5` 次 |
| 其他确定性 `4xx`（如 `400` / `401`） | 不可恢复客户端错误 | 记录诊断日志，**不重试**，`message.ack()` |

4. **隐私与脱敏不变量**：`notification_deliveries.external_message_id` 严格限于 D1 与 `NOTIFY_QUEUE` 消费端内部读取，**绝不出现在 `NotificationDeliveryRecord`、任何 REST 响应或 WebSocket 帧中**（受 [ws-frames.schema.json](schemas/ws-frames.schema.json) `additionalProperties: false` 强制门禁）。

## 5. 标准错误码表

| 错误码 | HTTP 状态 | 语义说明 | 调用方恢复建议 |
| --- | --- | --- | --- |
| `BAD_REQUEST` | `400` | 请求 JSON 格式非法、字段校验未通过（含动态 `agent` 不符合 `^[a-z0-9][a-z0-9_-]{0,31}$` 或未命中目标节点 `capabilities.agents` 白名单、未知 `depends_on`、`scheduled_at` 越界、`plans` 节点/边超配额、`labels` 超 `16` 项 / 使用保留 `ahub.*` 前缀 / 含控制字符或 `?label=` 格式非法、`result_schema` 超 `16 KB` 或含未支持/非法关键字、协同板 `channel`/`actor_profile` 格式非法、`data` 超出 `32 KB`、`question_options` 超过 `8` 项）、VAPID 未配置或 Push 端点未命中 SSRF 白名单 | 按响应 `error.message` 与 `error.next`（若有）修正请求参数或服务端配置后重发 |
| `DEPENDENCY_CYCLE_DETECTED` | `400` | `POST /api/v1/plans` 的节点依赖关系包含环路或自环（Kahn 拓扑排序未通过） | 检查并消除 `nodes[].depends_on` 中的循环依赖后重新提交 |
| `UNAUTHORIZED` | `401` | 缺少或无效的认证凭证 | 检查 `AHUB_TOKEN` 或重新登录 Cloudflare Access |
| `FORBIDDEN_SCOPE` | `403` | 当前 Key 无权操作目标节点、禁止关闭 `--sandbox`、跨节点上报、越权访问 `admin` 原生活动/Push 接口、`client` 缺少对应 `allowed_board_prefixes` 或尝试代答提问，或 `node` Key 访问 `/api/v1/board/*` 与 `/ws/stream` | 联系管理员在 Web 控制台调整 Key 权限、改用 `admin` 凭证，或按 `error.next` 切换至已授权频道 |
| `NOT_FOUND` | `404` | 请求的目标资源（`run_id`、`thread_id`、`native_event_id`、`topic_id`、`message_id`、`delivery_id` 或 `subscription_id`）不存在 | 刷新列表确认目标 ID 是否已过期或被清理 |
| `NODE_NOT_FOUND` | `404` | 指定 `node_id` 不存在 | 调用 `ahub nodes --json` 获取最新节点清单 |
| `NODE_DRAINING` | `409` | 目标节点正处于维护排水状态，拒绝新任务入队 | 改派其他节点或等待节点恢复 `online` |
| `WORKDIR_NOT_FOUND` | `400` | 目标节点上未匹配到对应的项目短名或路径 | 核对 `ahub nodes --json` 返回的 `workspaces` |
| `WORKDIR_AMBIGUOUS` | `400` | 传入的项目短名在节点上命中多个同名目录 | 从 `error.details.candidates` 中选取带前缀路径重发 |
| `DEPTH_LIMIT_EXCEEDED` | `409` | 跨机衍生调用深度超过 `max_depth` | 停止继续委派，在当前上下文汇总结果返回上级 |
| `DELEGATION_CYCLE_DETECTED` | `409` | 同一 `root_run_id` 祖先链试图回环调用已持锁的 `(node_id, workdir)` | 禁止循环派单，直接由当前节点处理或返回 |
| `IDEMPOTENCY_CONFLICT` | `409` | 重复的 `Idempotency-Key` 携带了不一致的参数（含协同板发消息携带不同载荷） | 更换新的幂等键或复用原请求参数 |
| `INVALID_STATE_TRANSITION` | `409` | 操作与当前状态冲突（如试图修改非 `queued`/`waiting` 任务、改派多轮已建连会话、对非 `failed`/`cancelled` 任务调用 `/retry`、覆盖终态、修改/测试已吊销 Push 订阅，或对已答复/已过期/非 `question` 消息调用 `/answer`） | 重新查询详情对齐状态；多轮会话改派请改用 `/fork` |
| `LEASE_CONFLICT` | `409` | 节点心跳、审批检查点或完成上报携带的 `lease_owner` 与云端当前租约不匹配 | 立即停止本地目录占用等待下次认领 |
| `APPROVAL_TIMEOUT` | `—`（任务 `error_code`） | 处于 `needs_approval` 状态的任务超过单轮 `timeout_sec` 上限仍未获批放行 | 检查远控或工作区变更后视需要重派新任务 |
| `RESULT_SCHEMA_MISMATCH` | `—`（任务 `error_code`） | 配置了 `result_schema` 的任务在 `done` 结算时未产出有效 JSON、超出 `64 KB` 限制或未通过 Schema 校验；任务原子落盘为 `failed` 并完整保留 `output_md` | 通过 `ahub result <run_id> --full --json` 排查原始输出与 `error_message`，修正后可执行 `ahub retry` |
| `NODE_LEASE_EXPIRED` | `410` | 节点心跳租约超时未续期，任务已被回收标为失败 | 检查节点在线状态与本地工作区后决定是否重发 |
| `INTERNAL_ERROR` | `500` | 服务端配置缺失（如未注入 `WEBHOOK_ENCRYPTION_KEY`）或加解密异常 | 检查 Worker Secret 与服务端日志并修复配置后重试 |
| `DISCORD_NOT_CONFIGURED` | `503` | `WEBHOOK_ENCRYPTION_KEY` 缺失，Discord Bot 管理接口无法加密或解密 Bot Token | 为 Worker 注入 `WEBHOOK_ENCRYPTION_KEY` 后重试 |
| `DISCORD_APP_VERIFY_FAILED` | `400` | 登记 Bot、轮换 Bot Token 或同步命令时调用 Discord 失败，或 `GET /applications/@me` 返回的 `id` / `verify_key` 与请求不符；`details` 只含 `http_status` 与不匹配字段名 | 在 Developer Portal 核对 Application ID、Public Key 与 Bot Token 后重试 |
| `DISCORD_SIGNATURE_INVALID` | `401` | 交互入站验签失败、`X-Signature-Timestamp` 超出 `300` 秒窗口或格式非法，或载荷 `application_id` 与路径不一致；响应体不含细节 | 由 Discord 平台发起，调用方无需处理；持续出现时核对登记的 Public Key |
| `DISCORD_USER_NOT_ALLOWED` | `—`（交互内 `flags: 64` 回执，HTTP 层返回 `200`） | 操作者不在该 Bot 白名单、交互缺少 `member`（非服务器上下文）或绑定 Key 已吊销；不产生任何 D1 写入 | 管理员在 Web「API Keys」调整该 Bot 的白名单或绑定 Key |

### 5.1 投递与 Web Push 诊断状态码

以下状态码落盘于 `notification_deliveries.error_code`、`native_events.notify_error` 或 `GET /api/v1/push/config` 的 `reason` 字段：

| 诊断码 | 出现位置 | 语义说明 |
| --- | --- | --- |
| `VAPID_NOT_CONFIGURED` | `GET /api/v1/push/config`（`reason`） | 服务端尚未注入 `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_JWK` / `VAPID_SUBJECT`，前端降级为页内提醒 |
| `NODE_DEFAULT_CHANNEL_UNBOUND` | `native_events.notify_error`（历史只读） | `0013` 迁移前节点未绑定 `default_notify_key_id` 的历史审计诊断码；`0013` 后新事件不再写入 |
| `DEFAULT_CHANNEL_INVALID_OR_REVOKED` | `native_events.notify_error`（历史只读） | `0013` 迁移前节点默认通道失效的历史审计诊断码；`0013` 后新事件改由 `CHANNEL_UNBOUND_OR_REVOKED` 显影 |
| `CHANNEL_UNBOUND_OR_REVOKED` | `notification_deliveries.error_code` / `native_events.notify_error` | 入库决策或投递消费期复核发现目标 `api_keys` 已吊销、解绑、无加密 Webhook 或无权访问目标节点，或 `discord_transport = 'bot'` 渠道所引用的 Bot 已删除、已停用或绑定 Key 已吊销，或遇到已退役的 `node_default` / `global_legacy` 路由模式（Fail-Closed） |
| `WEBHOOK_DELIVERY_FAILED` | `notification_deliveries.error_code` | Bot Webhook 投递在退避重试耗尽后仍返回非 `2xx` 或超时 |
| `SUBSCRIPTION_EXPIRED` | `notification_deliveries.error_code` | Push 网关返回 `404` / `410 Gone`，订阅已自动写入 `revoked_at` |
| `PUSH_REJECTED_<status>` | `notification_deliveries.error_code` | Push 网关返回确定性客户端错误（如 `400`、`401`、`403`、`413`），不重试 |
| `PUSH_UPSTREAM_TIMEOUT` | `notification_deliveries.error_code` | Push 网关返回 `429` / `5xx` 或网络超时，且 `5` 次退避重试均失败 |
| `NO_MATCHING_CHANNELS` | `native_events.notify_error` | 无任何匹配的启用路由规则与 Web Push 订阅，`notify_status` 记为 `skipped`（代表按预期仅静默归档入库的正常默认态，前端主时间线不作为异常警告展示） |
| `SUPERSEDED_BY_NEWER_TURN` | `notification_deliveries.error_code` / `native_events.notify_error` | 非紧急原生事件在静默防抖窗内被同 `(node_id, agent, native_session_id)` 的更新事件覆盖消解，`status` 记为 `skipped` |
| `SESSION_COOLDOWN_ACTIVE` | `notification_deliveries.error_code` / `native_events.notify_error` | 非紧急原生事件命中同会话同通道冷却窗，已跳过外发（仍保留 Web 原生活动记录），`status` 记为 `skipped` |
| `BARK_DELIVERY_FAILED` | `notification_deliveries.error_code` / `notification_channels.last_error_code` | Bark Server v2 投递被确定性拒绝（HTTP `4xx` 非 `429` 或 JSON `code >= 400`）或重试耗尽 |
| `DISCORD_DELIVERY_FAILED` | `notification_deliveries.error_code` / `notification_channels.last_error_code` | Discord Webhook 或 Bot 卡片投递被确定性拒绝（HTTP `4xx` 非 `429`）或重试耗尽 |
