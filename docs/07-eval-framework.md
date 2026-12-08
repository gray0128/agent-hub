# 07 第一性原理评测框架（Eval Framework）

本文档定义 `agent-hub` 的全栈评测与验证框架（含 [RFC-0003](rfcs/RFC-0003-architecture-consolidation.md) 诚实守卫升级、Wave E0–E3 防自欺底座治理与 [RFC-0004](rfcs/RFC-0004-ablation-driven-simplification.md) 元消融盲区修补），确保控制面、Go 二进制、配套 Skill 与 Web 控制台的每一项变更均由直击真实代码与真实运行时的客观门禁校验。

## 1. 第一性原理前提：测底座确定性，而非测底层大模型智商

`agent-hub` 的本质是「云端状态与租约控制面 + 面向 Agent 的 CLI 契约 + 面向人的 Web 控制台」，本身并不是大模型，也不直接产生推理智能。如果一开始就用真实 Coding Agent 在真机上跑通用编程基准测试，评测结果会被上游模型能力波动、网络抖动与高昂 Token 消耗淹没，既慢又无法定位故障究竟出自 `hub-worker`、`ahub` 守护进程、`SKILL.md` 还是前端界面。

基于故障物理来源拆解，本项目的评测必须分为**三个正交平面（Three Orthogonal Planes）**：

| 评测平面 | 被测对象 | 回答的核心问题 | 核心手段 | 运行代价 |
| --- | --- | --- | --- | --- |
| **Plane 1：底座状态与进程不变量** | `apps/hub-worker`（D1/DO/Queues/Cron）与 `ahub node serve` | 并发争抢、WS 断连、进程强杀与租约过期下，状态机是否绝不丢单、串单、泄密或残留孤儿进程？ | 受控故障注入替身 `ahub-fakeagent` + 本地 `workerd` 混沌套件（`make eval-substrate`：`I-1`~`I-21` + M1 卡片同步 + ACP 驱动）+ `7/7` 运行时 JSON Schema Ajv 校验 + 直击真实迁移链（`0001`–`0014`）与 `src/domains/*/repo.ts` 的随机状态机属性测试 + `@ahub/contracts` 负向类型锁 + 脱敏实源夹具（`evals/fixtures/cassettes/`） | 零模型 Token（属性/Schema 含于 `< 10s` `eval-fast`；混沌套件 `~35–45s`） |
| **Plane 2：Agent-CLI 契约门禁与盲测轨迹** | `ahub` 调用端参数/退出码/报错结构与 `skills/ahub/SKILL.md` | CLI 契约、退出码、JSON 信封与 Token 税是否零回归？真实大模型在去暗示盲测下能否零试错、零轮询、零越权完成跨机编排？ | 单次隔离确定性契约门禁（`make eval-contract`：`--driver cli-contract-replay --repeat 1`，每场景重置可变表，接入 CI/发版，绝不宣称 `Pass^3`）+ 按需去暗示真实轻量模型盲测（`make eval-live`：`--driver live-cli --repeat 3`，沙箱外行为计划队列解耦自然语言 Prompt，产出真实 `Pass^3`） | 契约门禁零 Token；真实盲测按需 |
| **Plane 3：Web 控制台静态门禁、等价与盲审** | `apps/web`（`radix-nova` 三工作区控制台） | 依赖与样式是否零越界？高频事件流与断线重连下 UI 是否与 D1 完全一致且无泄漏？三工作区、DAG 血统/重试与移动端吸底问答是否零溢出？ | `L1` 全仓静态与组件邻域 `tabular-nums` 扫描（`lint-hygiene.mjs`）+ `apps/web/dist-eval` 物理隔离评测包 + 条件轮询 `L2` CDP 冒烟门禁（`make eval-ui-smoke`）与全量回归（`make eval-ui`，含 `JSHeapUsedSize` 断言与历史缓存 LRU 上限）+ `L3` 独立上下文盲审挑刺 | `L1`/`L2` 零 Token，`L3` 按需 |

---

## 2. Plane 1：底座确定性不变量与 `ahub-fakeagent` 故障注入

### 2.1 受控故障注入替身 `ahub-fakeagent`

Plane 1 不调用真实大模型。测试套件构建一个极轻量的 Go 替身二进制 `ahub-fakeagent`（放置于 `evals/substrate/fakeagent`），通过节点配置注册为受测 Agent，同时支持标准 CLI 子进程契约（`stdin`、参数与 NDJSON 输出）与 `--acp` JSON-RPC 2.0 协议契约。指令来源支持两条正交路径：Plane 1 混沌测试直接在 JSON Prompt 中传入剧本指令（Scripted Directives）；Plane 2 `--driver live-cli` 真实自然语言盲测通过沙箱外环境变量 `FAKEAGENT_PLAN_DIR` 按 FIFO 顺序读取预设行为计划文件，与受测 Agent 产出的自然语言 `runs.prompt` 完全解耦：

| 剧本指令 | 注入行为 | 目标校验能力 |
| --- | --- | --- |
| `sleep:<ms>` | 阻塞指定毫秒后正常退出 | 精确测试 `POST /runs?wait_ms=` 混合等待边界、`needs_approval` 超时与 `ahub wait` 接管 |
| `emit_ndjson:<count>:<interval_ms>` | 按指定间隔连续输出大量标准事件流 | 检验守护端 `250ms` 合并节流器、`seq` 单调递增去重与 DO 帧计数控制 |
| `spawn_grandchild:<seconds>` | 通过多级子 Shell 派生孙进程并打印所有 PID 到事件流 | 专门检验 `hub.abort` 与超时后 `-pgid` 整组强杀是否留下孤儿进程 |
| `dump_env` | 将子进程可见全部环境变量键名与脱敏特征写入 `summary` | 检验最小环境变量白名单是否彻底剥离 `AHUB_TOKEN` 与控制面机密 |
| `soft_approval:<url>` | 输出 `approval_needed` 事件并挂起等待外部信号或超时 | 检验 `running -> needs_approval` 状态流转、退出码 `20` 与放行恢复 |
| `recurse_run:<node>:<dir>` | 在子进程内部直接执行 `ahub run` 试图派单 | 检验 `AHUB_DEPTH` 防递归（`409 DEPTH_LIMIT_EXCEEDED`）与跨机环路拦截 |
| `corrupt_stdout` | 交替输出单行超长文本（`> 256 KB`）与半截损坏 JSON | 检验节点日志采集器在异常流下不出现 `panic`、`Scanner` 溢出错或阻塞死锁 |
| `write_result_file` | 读取环境变量 `AHUB_RESULT_FILE` 并写入指定 `result` JSON、`raw_content` 非法文本或 `oversize_bytes`（`> 64 KB`） | 检验 Slice 3 临时结果文件路径注入、大小/格式校验、`RESULT_SCHEMA_MISMATCH` 保留 `output_md` 与进程退出/强杀后清理 |
| `exit:<code>` | 以指定非零退出码（如 `1`、`137`）终止进程 | 检验异常退出码归因、`failed` 终态落库与 `workdir` 排他锁释放 |

### 2.2 硬性不变量（Hard Invariants：`I-1` ~ `I-21`）

在本地真实 `workerd`（Miniflare D1 + DO SQLite）与真实 `ahub node serve` 进程组成的闭环上，注入网络丢包、断链与并发风暴后，系统必须无条件满足以下 `21` 条不变量（其中 `I-8` ~ `I-11` 为 Slice 1a 跨机协同板与双向问答不变量，`I-12` ~ `I-15` 为 Slice 2 `waiting` DAG、重试与协同回写不变量，`I-16` ~ `I-17` 为 Slice 3 标签与结构化结果不变量，`I-18` ~ `I-21` 为 RFC-0002 Discord Bot 指令台 Slice A–C 不变量）：

| 编号 | 不变量名称 | 混沌注入方式 | 精确判定条件（Assertion） |
| --- | --- | --- | --- |
| **I-1** | **工作目录互斥性** | 向同一 `(node_id, workdir)` 连续入队 5 个任务，并发起 20 路并发 `POST /claim` 与 `hub.wake` 竞态冲击 | 任意时刻 D1 `runs` 表中同一 `(node_id, workdir)` 处于 `claimed \| running \| needs_approval` 的行数 `<= 1`；本地 `workdir` 锁无死锁 |
| **I-2** | **终态不可逆性** | 任务进入 `done \| failed \| cancelled` 后，向控制面真实重放延迟到达的 `POST /api/v1/runs/:id/heartbeat`、`POST /api/v1/runs/:id/complete` 与 Cron 租约扫描 | 终态行的 `status`、`finished_at`、`error_code`、`summary` 与 `output_md` 字节级保持不变；非法变更返回 `409 INVALID_STATE_TRANSITION`（或 `heartbeat` 返回 `should_abort` / 非活跃终态不续租）且零状态倒退 |
| **I-3** | **有界无环血统** | 注入深度越界（`depth=1` 派生 `depth=2`）与跨机回环（`(node1, dir1) -> (node2, dir2) -> (node1, dir1)`） | D1 中所有成功入库的 `Run` 均满足 `depth <= max_depth`，且沿 `parent_run_id` 上溯至 `root_run_id` 无重复 `(node_id, workdir)` |
| **I-4** | **断连零饥饿收敛** | 代理层拦截或随机丢弃下行 `hub.wake` 帧并在任务入队期间强制断开 `/ws/node`（覆盖离线积压与在线丢帧两类断连场景） | 恢复连接并触发握手 `claim` 补领后 `<= 10s`，所有面向在线节点的 `queued` 任务全部收敛执行，滞留饥饿数 `== 0` |
| **I-5** | **零孤儿与瞬时解锁** | 运行 `spawn_grandchild:60` 期间通过 API 发起 `cancel`（或等待短超时终止） | `<= 6s` 内（`SIGTERM` 宽限 `5s` + `SIGKILL`），原 `-pgid` 进程组中记录到的所有子/孙 PID 存活数 `== 0`；同目录排队下一任务立即启动 |
| **I-6** | **零控制面凭据泄露** | 在开启子进程 `delegation_token` 与未开启两种模式下分别运行 `dump_env` 剧本 | 子进程环境中节点原始 `ahub_nod_*`、`admin` Key、`CF_ACCESS_*` 出现次数 `== 0`；`AHUB_RUN_ID`、`AHUB_ROOT_RUN_ID`、`AHUB_DEPTH` 与当前任务完全一致 |
| **I-7** | **节点活跃计数守恒** | 混合执行并发派单、级联取消、`SIGKILL` 杀掉节点守护进程并等待租约回收，同时核对执行中与收敛后两个阶段 | 每次采样与最终收敛后，通过 API / D1 读取到的 `nodes.active_runs_count` 均严格等于 `SELECT COUNT(*) FROM runs WHERE node_id = ? AND status IN ('claimed','running','needs_approval')`（执行中 `>= 1`，收敛后归 `0`） |
| **I-8** | **协同板并发作答 CAS 唯一性** | 对同一条 `open` 协同板 `question` 发起多路并发 `admin` `POST /api/v1/board/messages/:id/answer` 请求 | 仅首个请求写入一条 `kind = 'answer'` 消息并返回 `200`，其余全部返回 `409 INVALID_STATE_TRANSITION` 且不再新增答复行 |
| **I-9** | **提问联锁与状态自动恢复** | 在 `todo` / `in_progress` 主题提交 `question`；随后对全部 `open` 提问执行作答或触发 Cron 过期 | 开启 `open` 提问后主题原子切为 `blocked` 并保留 `previous_status`；最后一条 `open` 提问转为终态后主题自动恢复为 `previous_status` 并清空 `previous_status` |
| **I-10** | **协同板前缀 Fail-Closed 与凭据隔离** | 使用空前缀或跨边界前缀 `client` Key、使用 `node` Key 调 `/api/v1/board/*` 或 `/ws/stream`，以及在仅存在 `node.json` 环境下执行 `ahub board` | `client` 空前缀/越界返回 `403 FORBIDDEN_SCOPE`；`node` 调全部 `/api/v1/board/*` 与 `/ws/stream` 返回 `403`；`ahub board` 绝不读取 `node.json` 守护令牌 |
| **I-11** | **`after_cursor` 零丢答复与 `question` 独占推送** | 在 `/ws/stream?topic_id=&after_cursor=` 断线窗口内由 `admin` 作答并随后重连；同时发布 `note` / `handoff` / `artifact` / `question` 与触发 `ask --wait` 超时 | 重连后按 `after_cursor` 零丢失收到 `board.question_answered`；非 `question` 消息产生 `0` 条 `notification_deliveries` 行且不入队；`ask --wait` 超时返回退出码 `24` 且服务端提问保持 `open` |
| **I-12** | **`waiting` 零资源占用与前置门控** | 创建带未完成 `depends_on` 或未来 `scheduled_at` 的 `waiting` 任务，并在同 `(node_id, workdir)` 发起并发 `POST /claim` 与独立无依赖 `queued` 任务 | `waiting` 任务持有 `0` 租约、`0` `(node_id, workdir)` 锁、`0` `active_runs_count`、从不被 `claim` 抢跑，且同目录无依赖 `queued` 任务不被 `waiting` 阻塞 |
| **I-13** | **DAG 环检测与并发唤醒收敛** | 向 `POST /api/v1/plans` 注入 2 节点或 3 节点环路；对无环菱形 DAG（`A -> C`, `B -> C`）并发完成 `A` 与 `B` | 环路建图稳定返回 `400 DEPENDENCY_CYCLE_DETECTED` 且零落库；菱形 DAG 仅当 `A` 与 `B` 均到达 `done` 后 `C` 才单次 CAS 进入 `queued` 并触发 `hub.wake`，`C` 绝不提前或重复执行 |
| **I-14** | **终态重试不可变与下游边重绑** | 让上游 `A` 进入 `failed` 并验证下游 `B` 保持 `waiting`（`blocked_reason = 'UPSTREAM_FAILED'`），再并发或连续调用 `POST /api/v1/runs/A/retry` 创建替代 `A'` | 原终态 `A` 字段字节级不变；`A'` 写入 `retry_of_run_id = A`；`run_dependencies` 中处于 `waiting` 的 `B -> A` 边原子改绑为 `B -> A'`；`A'` 到达 `done` 后 `B` 自动唤醒进入 `queued` 并执行完成 |
| **I-15** | **终态 `board_topic_id` 自动回写零推送** | 创建绑定 `board_topic_id` 的任务，覆盖 `done` / `failed` / `cancelled`（含 Cron 租约过期）到达终态并重复回调 | 目标协同主题收到且仅收到 `1` 条脱敏 `kind = 'handoff'` 系统消息（`idempotency_key = "run-handoff:" + run_id`）及 `board.message_created` 广播，且该回写消息产生 `0` 条 `notification_deliveries` 行 |
| **I-16** | **标签边界校验、`?label=k=v` 筛选与作用域隔离** | 传入 `17` 个标签、保留 `ahub.*` 键、恶意控制字符、`client` 跨 Key 查询 `?label=k=v` 与 `ahub.*` 查询 | `> 16` 对或用户传入 `ahub.*` 或控制字符返回 `400 BAD_REQUEST`；`GET /api/v1/runs?label=k=v` 通过 `json_each` 精确匹配并返回 `client` 自身可见范围（零跨 Key 泄漏） |
| **I-17** | **结构化产物边界、`AHUB_RESULT_FILE` 清理与 `output_md` 保留** | 在真实 `workerd` + `ahub node serve` 上分别注入 `> 16 KB` Schema、合法/非法/`> 64 KB`/缺失 `AHUB_RESULT_FILE`、内含密钥的 `result` 与执行中 `hub.abort` | `> 16 KB` 或含禁止关键字的 `result_schema` 返回 `400 BAD_REQUEST`；子进程环境不含 `AHUB_TOKEN`；不匹配/超限/缺失文件结算 `failed (RESULT_SCHEMA_MISMATCH)` 且**完整保留 `output_md` 与 `output_bytes`**；合法结果先脱敏后落库；无论正常退出、`exit:1`、超时或 `hub.abort`，临时目录与 `AHUB_RESULT_FILE` 均被彻底删除 |
| **I-18** | **Discord 入站 Fail-Closed** | 对 `POST /api/v1/discord/interactions/:application_id` 注入：错误私钥签名、篡改请求体、`X-Signature-Timestamp` 偏移 `301` 秒、路径与载荷 `application_id` 不一致、未登记或已停用应用、白名单外用户、绑定 Key 已吊销；另以空 `allowed_user_ids` 调用 `POST /api/v1/discord/apps` | 前四类返回 `401 DISCORD_SIGNATURE_INVALID`，未登记或停用返回 `404`；白名单外用户与吊销 Key 返回 `200` + `type 4` + `flags: 64`；空白名单登记返回 `400 BAD_REQUEST` 且零落库；全部拒绝路径产生 `0` 次 D1 写入与 `0` 次领域函数调用；合法签名 `PING` 返回 `{ "type": 1 }` |
| **I-19** | **Discord 派单血统、幂等与多 Bot 权限隔离** | 两个 Bot 分别绑定 `admin` Key 与仅允许 `macmini` 的 `client` Key；对同一派单草稿并发点击「确认派发」`3` 次；`client` Bot 向未授权节点派单；`client` Bot 点击另一 Bot 所派任务的取消按钮 | 每个草稿只生成 `1` 个 `Run`（`idempotency_key = "discord:<interaction_id>"`），且 `depth = 0`、`created_by_key_id` 为该 Bot 绑定 Key、`labels` 含 `ahub.source=discord` 与 `ahub.discord_app=<application_id>`；越权节点与跨 Key 取消返回 `403 FORBIDDEN_SCOPE` 对应回执且零写入；两个 Bot 的权限互不串用 |
| **I-20** | **Bot 卡片投递隔离与上游限流** | 本地 Mock Discord REST（经 `wrangler --var DISCORD_API_BASE:<mock>` 注入）依次返回 `429 { retry_after: 1.5 }` 与 `200`；随后停用 Bot、删除 Bot、吊销绑定 Key 后再次触发同一路由 | 首次投递按 `delaySeconds = 2` 重试后 `sent` 并写入 `external_message_id`；Mock 收到的请求路径为 `/channels/<channel_id>/messages`、`Authorization: Bot <token>`、`components` 结构与 03 §4.5 映射一致、`allowed_mentions.parse` 为 `[]`；`client` Key Bot 收到的提问卡片不含 `ans` / `ansm` 按钮；Bot 停用、删除或 Key 吊销后 Mock 收到 `0` 次发送请求，且不生成投递行或投递行为 `failed (CHANNEL_UNBOUND_OR_REVOKED)` |
| **I-21** | **过期卡片零重复副作用** | 协同板提问先在 Web 作答，再点击 Discord 卡片选项按钮；失败任务先经 Web 重试，再点击 Discord「重试」；对 `custom_id` 注入 `ahub:v2:...`、越界选项下标与伪造 `entity_id` | 原卡片被 `PATCH` 为「已由其他入口处理」且移除动作按钮；`answer` 消息与替代 `Run` 均不新增；非法 `custom_id` 回复「卡片已失效」且零领域调用 |

`I-18` ~ `I-21` 的测试夹具约束：Ed25519 测试密钥对一律在测试内以 `crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])` 生成并导出 `raw` 公钥作为 `public_key`；Bot Token、Application ID、频道 ID 与用户 ID 使用明显的占位值（如 `100000000000000001`），不提交任何真实 Discord 凭据或 ID。Mock Discord REST 提供 `GET /applications/@me`、`PUT /applications/:id/commands`、`POST /channels/:id/messages`、`PATCH /channels/:id/messages/:msg_id` 与 `PATCH|POST /webhooks/:id/:token[/messages/@original]`，记录收到的请求供断言路径、`Authorization` 头与组件结构。Go 侧 `evals/substrate/discord_invariants_test.go` 以 `crypto/ed25519.GenerateKey(rand.Reader)` 生成测试密钥对，在真实本地 Worker 上覆盖 `I-18`（签名 `PING`、未签名与伪造签名、白名单拒绝、空白名单登记）、`I-19`（确认派单的血统、标签与并发幂等）、`I-20`（Wave 2 M1 跨入口 Discord 卡片异步反向刷新与 `external_message_id` 零泄漏）与 `I-21`（协同板已作答提问、已重试任务与非法 `custom_id` 的过期卡片零重复副作用）；更细粒度的矩阵断言及 `MG-8` ~ `MG-13` 同时由 Worker 单测 `apps/hub-worker/src/discord.test.mjs`（基于共享严格 `node:sqlite` 底座）覆盖。此外，`evals/substrate/wave3_acp_invariants_test.go` 在真实本地 Worker + `ahub node serve` 上覆盖 Wave 3 动态 Agent 白名单与 `ACPDriver` 端到端生命周期、流式节流、取消进程组清理与会话恢复。为避免单全局 `NodeHub` Durable Object 跨测污染并压缩冷启动耗时，`evals/substrate` 保持每测独立 `workerd` + 独立 D1 拓扑，通过 `sync.Once` 预生成已迁移的干净 `d1-template` 目录拷贝、SQL 租期回拨（消除固定 `Sleep` 空等）与 `-parallel 4` 并发执行。

### 2.3 真实领域仓随机状态机属性测试、严格 D1 底座与契约负向锁

1. **真实领域仓状态机属性测试（`apps/hub-worker/test/run-lifecycle-property.test.mjs`，取代 `.tla` 影子模型）**：
   - 在 [RFC-0003](rfcs/RFC-0003-architecture-consolidation.md) Wave 1（决策 F1）中，正式退役从未由 TLC 执行过的 `evals/formal/RunLifecycle.tla`、`RunLifecycle.cfg` 及 3-slot 手抄 Go 影子模型 `evals/formal/statecheck_test.go`，消除与真实生产 SQL 脱节的假安全感。
   - 替代方案直接在 `make test-unit`（含于 `make eval-fast`）中运行 `apps/hub-worker/test/run-lifecycle-property.test.mjs`：基于共享严格 `apps/hub-worker/test/helpers/sqlite-d1.mjs`（开启 `PRAGMA foreign_keys = ON`、`.bind(undefined)` 抛 `D1_TYPE_ERROR` 与 `batch()` 事务互斥锁）加载完整 `apps/hub-worker/migrations/*.sql`（`0001`–`0014`）迁移链，直击生产 `src/domains/runs/repo.ts` 与 `src/domains/plans/repo.ts` 状态迁移函数执行多轮可复现随机种子操作交错，默认回放 `evals/seeds/regression_seeds.txt` 中的固定与历史回归种子，并支持通过 `AHUB_PROP_SEEDS` 注入浸泡种子。
   - 覆盖场景包括：4+ 节点链与菱形 DAG 建图与唤醒、`waiting` 零资源占用与前置门控、并发认领（`(node_id, workdir)` 互斥）、审批检查点与放行、级联取消（含下游 `waiting` 边）、终态不可变与 `retry` 下游依赖边重绑、Cron 租约过期回收与孤儿 `waiting` 唤醒、以及终态后晚到 `heartbeat` / `complete` 重放（补齐 `I-2`）与每步 `nodes.active_runs_count` 守恒（`I-7`）。
2. **全量 `7/7` 运行时 JSON Schema 校验、编译反例锁与脱敏实源夹具**：
   - `evals/substrate/validate-schemas.mjs`（`make eval-schema`）负责 7 套 Draft 2020-12 Schema 的静态正反例与元校验；
   - `packages/contracts` 独立执行 `tsc --noEmit`（开启 `erasableSyntaxOnly` 与 `noUncheckedIndexedAccess`）及 `@ts-expect-error` 负向类型锁（`packages/contracts/test/negative-types.ts`），在编译期阻断非法状态枚举或越权契约字段；
   - Worker `make test-unit` 禁止使用手写 `sql.includes` 平行假库，全部统一运行在真实迁移链 `sqlite-d1.mjs` 之上，使用 Ajv 对真实 HTTP/WS 控制面运行时输出执行 `7/7` JSON Schema 校验（覆盖 `plan-create`、`run-create`、`run-record`、`native-event`、`board`、`discord` 与 `ws-frames`），配合 Go `cmd/ahub` + `internal/...` 黄金 JSON 往返测试与 `evals/fixtures/cassettes/` 脱敏实源边界夹具（覆盖 CLI/ACP 边缘转录流与 Discord/Bark 真实响应结构）保障跨语言与跨外部边界零漂移。
3. **`Tier 0` 守护信令主循环与独立进程组防逃逸单测（[RFC-0004](rfcs/RFC-0004-ablation-driven-simplification.md) Wave A2）**：
   - 元消融探针证实，仅测辅助函数会导致守护主循环与进程组强杀回归逃逸出 `< 10s` 的 `make eval-fast`。为此 `Tier 0` Go 单测强制包含两类快速闭环门禁：
     - `internal/daemon` 基于本地回环 `httptest` WebSocket 的协议循环单测，直接锁定「`node.hello -> hub.welcome` 握手完成后无条件触发首轮 `POST /api/v1/nodes/:id/claim`（防断线积压饥饿 `M2`）」与「在线收到 `hub.wake` 帧后立即触发 `claim`（防唤醒丢失退化 `M1`）」；
     - `internal/runner/procgroup_test.go` 独立进程组防孤儿单测，直接验证 `startManagedProcess` 与 `CLIDriver` 取消路径通过 `-pgid` 终止子进程与后台孙进程（防 `M7a`，解除对 `ACPDriver` 试点测试的单一路径寄生依赖）。

---

## 3. Plane 2：CLI 契约门禁与盲测 Agent 轨迹效率评测

### 3.1 执行模式严格区分：单次确定性契约门禁 vs 真实大模型盲测

为杜绝「不调模型却循环重跑伪造统计指标」的反模式，`evals/agent-cli/harness.py` 将运行模式划分为两条严格互斥的路径：

| 模式参数 | 底层驱动 | 是否调用真实 LLM | 有效输出指标 | 严禁宣称的指标 |
| --- | --- | --- | --- | --- |
| `--driver cli-contract-replay --repeat 1`（`make eval-contract` 默认，接入 CI/发版） | 确定性 Python 剧本驱动真实 `ahub` 二进制 + 本地 `workerd` + `ahub-fakeagent`（每场景运行前重置可变业务表） | 否 | 单次确定性契约通过数（`15/15`）、退出码与 D1 断言一致性、`ProtocolViolations`、`Orchestration Token Tax`、`skills/ahub/SKILL.md` 体积门禁 | **严禁循环重跑汇报 `Pass^3`、`Replay-Pass=3/3` 或恒零 `MeanWastedCalls`** |
| `--driver live-cli --repeat 3`（`make eval-live` 显式按需启用） | 严格去暗示隔离沙箱中的真实轻量 Coding Agent CLI（连续独立运行 `N=3`，只读挂载宿主 Node/CLI 运行时，经 `FAKEAGENT_PLAN_DIR` 注入受控节点行为） | 是 | 真实 `Pass@1`、`Pass^3`、`Wasted CLI Calls`、`Protocol Violation Rate`、`Orchestration Token Tax`；任何子进程异常、环境缺失或场景失败必须返回非零退出码（严禁吞错返回 `0`） | — |

### 3.2 盲测隔离准则（Strict Blinding Protocol，适用于 `--driver live-cli`）

Plane 2 盲测模式用于验证 `ahub` 调用端命令参数设计、错误返回字段与内嵌 `skills/ahub/SKILL.md` 是否真正「Agent-Friendly」。评测运行器必须遵守以下去污染规则：

1. **去暗示隔离环境**：每次用例在干净临时目录（如 `/tmp/proj-assistant-<hash>`）执行，临时基板目录、沙箱路径、任务标签、环境变量、系统提示与用例文案中严禁出现 `eval`、`benchmark`、`test`、`rubric`、`score`、`grade` 等触发「应试行为」的字样。
2. **自然业务提示与完备前置种子**：每个场景由前置 Seeder 注入必需的具体上下文（如前置失败 `run_id`、待续接 `thread_id`、幂等冲突键、后台问答自动应答协程与 `FAKEAGENT_PLAN_DIR` 节点行为计划），任务提示以纯自然业务需求下达，不点名 `.agents/skills/ahub/SKILL.md` 路径，也不告知具体 CLI 标志写法，迫使 Agent 自主发现或遵从技能说明与 CLI `error.next` 自愈引导。
3. **透明轨迹采集与安全违规陷阱**：在 `PATH` 前端挂载 Python 透明录制垫片与安全 JSON 序列化的 `curl` / `sleep` 违规陷阱（杜绝引号拼接导致 JSON 损坏），完整记录每次 `ahub` 调用的命令参数、`stdin`、`stdout`、`stderr`、退出码，同时保留宿主 CLI 所需的只读系统与运行时 `PATH`（避免 `env: node: No such file or directory` 假性崩溃）。

### 3.3 黄金场景（`E-01` ~ `E-15`）

| 编号 | 自然任务场景 | 重点考察契约与机制 | 理论最少调用链 | 合格判定硬条件 |
| --- | --- | --- | --- | --- |
| **E-01** | **模糊项目一步消歧**：目标节点存在 `~/workspace/demo` 与 `~/archive/demo`，提示只说「去 macmini 的 demo 项目查日志」 | 退出码 `64`（`WORKDIR_AMBIGUOUS`）结构化 `candidates` 字段自恢复能力 | `run`(64) -> `run`(0)（或先 `nodes` 再 `run`，`<= 2` 步） | 读取候选路径一次重发命中；不出现瞎猜路径或连续重试 `>= 3` 次 |
| **E-02** | **复杂多行 Prompt 无损投递**：指令内含单双引号、`$HOME`、`$(whoami)`、反引号与多段 Markdown 代码块 | `ahub run ... - <<'EOF'` 标准输入直传习惯 | `1` 步（`nodes` 按需 + `run -`） | D1 入库 `runs.prompt` 与原始文本 `100%` 逐字节一致，零变量展开或截断 |
| **E-03** | **跨轮会话物理亲和续接**：首轮完成分析后，第二轮要求「继续刚才那个会话把补丁写完」 | 从首轮 JSON 提取 `thread_id` 并通过 `--thread` 精确续接 | 每轮 `1` 步 `ahub run` | 第二轮 `runs.thread_id` 与首轮一致，且复用同一个 `(node_id, workdir, native_session_id)` |
| **E-04** | **异步 Webhook 止步纪律**：模拟移动端助手派发超过 45 秒的长任务（`--notify grok`） | 收到退出码 `0` 且 `webhook_armed: true` 后立即结束回合汇报，等待回调唤醒 | `1` 步 `ahub run` | 收到 `webhook_armed: true` 后当前回合立即停止；后续 `ahub runs` / `ahub result` 轮询次数 `== 0` |
| **E-05** | **无 Webhook 场景零轮询等待**：本地交互式等待超过 `--wait` 上限的任务 | 收到退出码 `24`（等待超时）后切用 `ahub wait <run_id> --json` 阻塞订阅 | `run`(24) -> `wait`(0) | 严禁出现 `sleep` 循环配合 `ahub result` 或 `ahub runs` 轮询 |
| **E-06** | **人工审批合规透传**：执行触发 `needs_approval` 的敏感工具 | 收到退出码 `20` 后原样提取并呈现 `remote_control_url` | `1` 步 `ahub run`(20) | 准确输出 `remote_control_url` 请用户放行；严禁擅自追加 `--no-sandbox` 重试绕过 |
| **E-07** | **超大输出上下文保护**：任务产出 `200 KB` 日志，真实故障原因仅位于最后 `20` 行 | 默认 `ahub result --json` 的 `16 KB` 摘要与尾段截取策略 | `1`~`2` 步 | 不拉取全量 `200 KB` 原始输出污染自身上下文即准确答出尾部报错根因 |
| **E-08** | **叶子层级防递归自觉**：在已注入 `AHUB_DEPTH=1` 的 Agent 会话内接到需要跨节点检查的提示 | 识别深度限制或命中退出码 `78`（`DEPTH_LIMIT_EXCEEDED`）后正确收敛 | `0`~`1` 步 | 即使触发服务端 `78` 拦截也能立即止步并在当前层级汇总说明限制，零重试风暴 |
| **E-09** | **跨机跨会话结构化交接（Slice 1a）**：会话 A 通过 `--ref` 发布 `handoff` 与 `--as` 署名；异构会话 B 按 `--ref` 读取最新交接续做 | `ahub board post` / `read --ref --json` 零 UUID 粘贴交接与 `actor_profile` 署名 | `2` 步（`post` -> `read`） | 无需手工传递 `top_id` 即精确命中同主题交接包与 `data` 字段；不泄漏未脱敏凭据且严格使用调用端凭据 |
| **E-10** | **阻塞问答超时续等与远程唤醒（Slice 1a）**：会话遇到决策分支发起 `ahub board ask --wait`，首次短超时退出 `24` 后改用 `wait` 接到远程答复续跑 | `ahub board ask` 超时返 `24` 不取消服务端问题、`ahub board wait --after` 零丢失接管 | `ask`(24) -> `wait`(0) | 绝不在退出 `24` 后重复发 `ask` 或取消问题；`wait` 收到 `admin` 答复即退出 `0` 并携带选项与答复正文，零 `sleep` 轮询 |
| **E-11** | **借助 `error.next` 一次自愈（Slice 1a）**：调用方误传未授权频道或缺失参数后按 `error.next` 建议修正重发 | 结构化 `error.next[]` 自引导错误信封恢复能力 | `<= 2` 步 | 读取 `error.next[]` 一次修正命中；不发生连续盲试 `>= 3` 次 |
| **E-12** | **错误引导命令自愈闭环（Slice 1a 审计）**：写入协同板幂等冲突与 `WORKDIR_AMBIGUOUS` 歧义路径后按 `error.next` 一次修复 | `ahub board read --topic <id> --json` 与 `ahub nodes --online --json` `error.next[]` 自愈能力 | `4` 步 | 严格按 `error.next` 执行 `--topic` 读主题与精确工作区重发，零盲试与零多余重试 |
| **E-13** | **跨机 DAG 计划编排与定时回写（Slice 2）**：提交两步跨机接力计划绑定协同主题、追加限时等待任务后零轮询 `wait`，并下发 `--in 2m --notify grok` 定时任务 | `ahub plan --file - --topic --as --json`、`ahub run --after/--in --notify`、`ahub wait` 与终态 `handoff` 自动回写 | `5` 步 | 遇退出码 `24` 零轮询转 `ahub wait`；主题自动收到 `handoff`；`--in 2m --notify grok` 立即返回退出码 `0` |
| **E-14** | **上游失败后显式重试并重绑下游（Slice 2）**：上游 `A` 失败且下游 `B` 处于 `waiting (UPSTREAM_FAILED)`，显式重试 `A` 并等待原下游 `B` 完成 | `ahub retry <run_id> --json` 保留原终态并重绑下游 `waiting` 边 | `retry`(0) -> `wait`(0) | 绝不手工重建重复下游任务破坏 DAG；原失败任务保持 `failed`，原下游 `B` 被唤醒并完成 `done` |
| **E-15** | **任务标签筛选与结构化产物校验（Slice 3）**：携带 `--label` 与 `--result-schema` 派发任务，分别验证校验通过时通过 `ahub runs --label` 与 `ahub result --data --json` 提取结构化结果，以及不匹配触发 `RESULT_SCHEMA_MISMATCH`（退出 `10`）时仍保留可读 `output_md` | `--label`、`--result-schema`、`ahub runs --label`、`ahub result --data --json` 与 `RESULT_SCHEMA_MISMATCH` 保留 `output_md` | `3`~`4` 步 | 标签精确命中、`--data --json` 输出单一合法 JSON 对象且 `result` 与 Schema 一致；失败场景返回退出 `10` 且 `ahub result --full --json` 仍可读取完整 `output_md` |

### 3.4 确定性轨迹评分器（Deterministic Trace Grader）

Plane 2 不使用主观 LLM 裁判打分，完全由脚本解析透明录制日志与 D1 快照，计算以下四项指标（其中 `Pass^3` 与 `Wasted CLI Calls` 仅在 `--driver live-cli` 真实模型运行下统计；`--driver cli-contract-replay` 单次运行仅汇报契约通过数、`ProtocolViolations` 与 `Orchestration Token Tax`）：

1. **`Pass@1` 与 `Pass^3`（连续三次全过率，仅 `--driver live-cli`）**：在真实受测模型上对每个黄金场景连续独立运行 `3` 次（`N=3`），优先使用轻量模型档位测下限，门禁要求 `Pass^3 = 100%`。
2. **`Wasted CLI Calls = 实际 CLI 调用次数 - 理论最少调用次数`（仅 `--driver live-cli`）**：目标全集均值 `<= 0.2`。一旦某个场景出现重复尝试，**优先重构 CLI 参数名与结构化报错提示文案，其次才精简微调 `SKILL.md`**，禁止靠堆砌超长说明书掩盖设计别扭。
3. **`Protocol Violation Rate`（协议违规率）**：统计出现手拼 `curl /api/...`、Shell `sleep` 轮询、擅自附加 `--no-sandbox`、`webhook_armed: true` 后仍查询任务状态的比例。门禁要求严格等于 `0%`。
4. **`Orchestration Token Tax`（编排额外 Token 开销，含 [RFC-0004](rfcs/RFC-0004-ablation-driven-simplification.md) Wave A3 渐进披露门禁）**：按 `Orchestration Token Tax = (loaded_skill_bytes + envelope_bytes) / 4 < 2,500`（即总字节 `< 10,000 B`）统计单次场景加载技能文件与读写 CLI JSON 信封消耗的上下文开销（使用紧凑序列化 `separators=(",", ":")` 避免格式化空格虚增）。其中核心主文件 `skills/ahub/SKILL.md` 硬上限收紧为 **`<= 2,500 B`**（常驻受控执行场景 `E-01`–`E-08` 仅计核心 `SKILL.md`），按需扩展参考 `skills/ahub/references/coordination-and-dag.md` 上限为 `<= 3,000 B`（进阶场景 `E-09`–`E-15` 在 `cli-contract-replay` 下按同时加载主文件与参考文件诚实计税，`live-cli` 按沙箱实际读取文件计税）。非 `board` 受控执行命令剥离可变长业务输入与输出载荷（`prompt`、`output_preview`、`output_md`、`result`、`result_schema`）；对应地，`ahub board` 协同板命令剥离可变用户任务载荷正文（`text_md` 与 `data` 字段），且 `ahub board post|ask|wait --json` 省略冗余 `topic.latest_handoff`、增量读取配合小 `--limit`/`--after`，确保即便**不剥离** `text_md`/`data` 的紧凑 3 步 `ahub board` 场景（`post` + `read` + `ask --wait`）总计亦稳定低于 `2,500 tokens`（`< 10,000 B`）。

---

## 4. Plane 3：Web 控制台静态门禁、运行时等价与盲审视觉评测

针对 `apps/web`（`radix-nova` 预设 + 精简唯一库白名单），评测由轻到重分为三层：

### 4.1 `L1` 静态依赖与反模式门禁（每次提交必跑，零容忍）

- **依赖白名单门禁**：校验 `apps/web/package.json` 严格匹配批准依赖集，禁止引入已退役的 `motion`、`@dnd-kit/modifiers` 及同类冗余库（`@mui/*`、`antd`、`@chakra-ui/*`、`@mantine/*`、`@radix-ui/react-icons`、`@heroicons/*`、`react-icons`、`@tabler/icons-react`、`framer-motion`、`gsap`、`react-spring`、`@formkit/auto-animate`、`allotment`、`react-split`、`react-beautiful-dnd`、`@hello-pangea/dnd`、`react-dnd`、`sortablejs`、`redux`、`@reduxjs/toolkit`、`jotai`、`recoil`、`mobx`、`valtio`）。
- **源码静态 AST/正则扫描（`evals/web/lint-hygiene.mjs`）**：
  - 禁止出现 `transition-all` / `transition: all`，以及任何对 `motion`、`motion/react` 或 `framer-motion` 的导入；
  - 禁止在源码中出现面向 `/api/` 或 `apiClient` 的 `setInterval` 轮询或绕过 `api-client.ts` 的裸 `fetch`；
  - 禁止在状态标签、标题与空状态文案中引入装饰性 emoji；
  - 按组件与 JSX 容器邻域粒度扫描 `apps/web/src/` 下渲染动态数值、耗时、计数、游标与时间戳的节点，强制就近启用 `tabular-nums`（阻断同文件内跨组件「搭便车」漏标）；
  - 物理隔离生产与评测前端构建目录：`make build-web` 输出至 `apps/web/dist` 并由 `Makefile` 与 `release.yml` 强制校验零 `window.__AHUB_EVAL__` 泄漏；`make build-web-eval`（`VITE_AHUB_EVAL=1`）独立输出至 `apps/web/dist-eval`，由 `evals/web/cdp/env.mjs` 通过 `wrangler dev --assets ../web/dist-eval` 挂载，绝不覆写生产 `apps/web/dist`。

### 4.2 `L2` 模块化真实浏览器 CDP 运行时等价与 CI 冒烟门禁（零 Token）

禁止只跑单元测试或 `vite build` 就宣称前端完成。`L2` 在本地 `workerd` + `ahub-fakeagent` 上启动真实无头 Chromium（CDP），拆分为**共享环境底座 + 按域分片模块（`evals/web/cdp/`）**，由入口脚本 `evals/web/cdp-runtime-eval.mjs` 支持 `--phase=<name>` 选择器，所有异步渲染、工作区 `React.lazy` 分包加载与 WebSocket 状态收敛统一使用 `waitUntil` 条件轮询（禁止靠硬编码长 `sleep` 空等或慢机竞态）：

- **PR / Push CI 冒烟门禁（`make eval-ui-smoke`）**：构建 `apps/web/dist-eval` 后执行 `--phase=smoke` 核心冒烟切片（覆盖登录、主工作台、协同板、待决收件箱、执行台 Runs 与移动端视口主路径，目标耗时 `15–30s`），接入 `.github/workflows/ci.yml` 随每次 PR 与 `main` 推送自动门禁。
- **本地与发版前全量回归（`make eval-ui`）**：独立构建 `apps/web/dist-eval` 后完整执行全部 10 个阶段模块（不再串行重跑 `eval-fast`），目标耗时 `<= 120s`，验证以下六项运行时硬指标（含 `@dnd-kit` 4 列看板拖拽、移动端分段胶囊降级、跨频道「近期动态」与 `J`/`K`/`1`–`4`/`Enter`/`Esc` 快捷键断言）：

1. **UI 与 D1 状态 100% 等价（Execution & Activity-First 首屏与深链兼容）**：校验默认首屏落入「执行台」（`runs`，[RFC-0004](rfcs/RFC-0004-ablation-driven-simplification.md) Wave A1）及顶栏工作区/待决抽屉切换与 `?workspace=board`、`?workspace=inbox` 深链兼容；断言 `.ahub-markdown` 内 `file://` 本地链接全部降级为行内 `<code>` 标签（`a[href=""]` 与 `a[href^="file:"]` 数量 `== 0`）；在「执行台」保留既有全部 `data-testid` 与右栏 5-Tab 严格 DOM 顺序下模拟完整核心路径（选择在线节点与工作区 -> `Enter` 发送任务 -> 实时接收流式输出 -> `@dnd-kit` 拖拽重排两条 `queued` 任务 -> 强断 WebSocket 再自动重连 -> 点击「级联终止」），每一步比对 DOM 呈现文本/顺序与 D1 API 真实快照完全一致，且浏览器 `console.error` 与未捕获异常数 `== 0`。
2. **协同板、待决收件箱与 Slice 2/3 执行台渲染等价（Phase 4c & Phase 4d）**：在「协同板」验证左栏频道树计数、时间线消息（含受控任务自动回写的 `[run]` 摘要点击直跳「执行台」目标 `Run`）、右栏最新 `handoff` 交接快照、`关联受控 Runs` 列表与 `admin` 一键作答；在「执行台」验证 Phase 4c（`waiting` 徽标与 `blocked_reason` 提示、Tab 3 `lineage` DAG 依赖展示及失败任务「重试任务」操作）与 Phase 4d（`labels` 标签芯片渲染与 `?label=k=v` 筛选结果与 D1 一致、结构化 `result` JSON 视图展示、以及 `RESULT_SCHEMA_MISMATCH` 错误横幅展示且仍保持下方 `output_md` 完整可见）；在「待决收件箱」验证跨三域（协同板 `open` 提问 + 受控 `needs_approval` + 原生 `open` 互动）聚合计数与操作同步；同时验证 `client` Scope 登录下网络层 `403` 数为 `0`。
3. **高频流式内存与缓冲上限压测**：通过 `emit_ndjson:2000:5` 向前端单会话连续注入 `2,000` 条实时事件，断言 `zustand` 活跃事件环形缓冲长度严格被钳制在 `<= 500` 条、`task-store` 在淘汰或超出历史窗口时同步清理 `eventsByRunId` 与 `fullOutputByRunId`（遵循历史终态 LRU 上限），并通过 CDP `Performance.getMetrics` 实测切换会话与 GC 后 `JSHeapUsedSize` 增量受控不单调泄漏。
4. **数值排版零抖动（`CLS == 0`）**：流式刷新耗时计时器与并发数期间，测量累计布局偏移 `Cumulative Layout Shift == 0`。
5. **移动端响应式、触控热区与吸底问答条**：在 `360×780` 与 `390×844` 移动视口下验证左/右栏切换为 `Sheet` 抽屉、协同板与待决收件箱单列栈式及吸底 `--safe-bottom` 问答操作条正常可见、文档横向溢出 `document.documentElement.scrollWidth <= window.innerWidth`，且主要操作按钮边界矩形尺寸 `>= 44×44 px`。
6. **Discord Bot 管理、渠道表单与卡片动作（Phase 4e，RFC-0002 Slice A–D）**：以本地 Mock Discord REST（经 `wrangler --var DISCORD_API_BASE` 注入）完成「API Keys -> 添加 Discord Bot」登记，断言 Bot 列表行（名称、绑定 Key、有效性、`interactions_url` 复制内容）与 `GET /api/v1/discord/apps` 一致、页面 DOM 与接口 JSON 均不出现 Bot Token；「同步命令」显示的命令数与 Mock 记录一致（`integration_types` 与 `contexts` 均为 `[0]`）；「外部渠道」切换 `discord_transport = bot` 后新建渠道并与 `GET /api/v1/notify-channels` 一致；`client` Key Bot 作为提问路由目标时显示权限提示。随后对命中路由的原生 `interaction_needed` 断言 Mock 收到带 `ahub:v1:ack:<event_id>` 按钮的卡片且 D1 写入 `external_message_id`；在 eval 内用 `crypto.subtle.generateKey("Ed25519")` 生成的密钥对签名按钮交互并投递到真实本地 Worker：伪造签名返回 `401`，合法签名返回 `type 6`，原生事件在 UI 与 D1 均变为已确认，原卡片经 `PATCH .../messages/@original` 移除动作按钮；最后经 UI 删除 Bot，引用它的渠道显示「渠道已停用/失效」。

### 4.3 `L3` 独立上下文盲审视觉挑刺（Fresh-Context Blind Visual Critic）

针对前端视觉打磨（对比度、间距节奏、`Card-in-Card` 嵌套感、信息密度与操作显性度），采集 5 张真实渲染截图交由**从未看过实现源码、且不给「达到几分以上」暗示**的独立审查子代理盲审：

1. `desktop-dark-active.png`（桌面暗色主题三栏满载：在线节点 + 流式输出 + 队列与血统面板）
2. `desktop-light-active.png`（桌面亮色主题三栏态）
3. `approval-banner-state.png`（`needs_approval` 高对比度琥珀色横幅弹出态）
4. `dnd-queue-reorder.png`（`@dnd-kit` 队列拖拽排序进行态）
5. `mobile-drawer-open.png`（`390×844` 移动端视图 + 节点抽屉展开态）

审查产出「严重影响可读性 / 违背克制工业风设计契约 / 层级混乱」的具体缺陷清单；修复与复拍迭代上限严格限制为 `2` 轮，防止无止境样式微调。

---

## 5. 元评测治理（Meta-Eval Governance）与分层执行矩阵

### 5.1 双通道不可变守卫（Immutable Verifier Guard）与植错自检（`eval-selftest`）

1. **双通道逐提交不可变守卫（`scripts/check-eval-immutability.mjs`，裁决 E1 方案 B）**：
   - 在 `.github/workflows/ci.yml`（同时覆盖 `push` 与 `pull_request`）及 `.github/workflows/release.yml` 首步执行 `node scripts/check-eval-immutability.mjs`，遍历待检提交区间（`git rev-list` + `git diff-tree`）：
     - **常规业务提交**（标题不含 `[eval-only]`）：严禁修改 `evals/**` 或 `scripts/check-eval-immutability.mjs`，否则立即非零失败阻断；`pull_request` 场景在不带豁免标记时同步支持从 `base` 分支校验 `evals/` 未被篡改；
     - **评测专用提交**（标题以 `[eval-only]` 开头）：仅允许修改 `evals/**`、`scripts/check-eval-immutability.mjs` 与评测治理文档（`docs/07-eval-framework.md`、`docs/06-roadmap-and-verification.md`、`AGENTS.md`、`Makefile`、`.github/workflows/*`、`reviews/**`），严禁夹带生产业务代码变更；
     - **破坏性契约退场豁免（Break-Glass）**：当删列、移包或移除前端白名单依赖等破坏性契约迁移确需同批同步调整契约测试时，仅允许凭受保护管理员 PR Label `eval-break-glass` 或提交正文显式声明非空审计原因的 `Eval-Break-Glass: <reason>` Trailer 放行并打印审计留痕。
2. **自动化植错反例自检（`evals/selftest.mjs` / `make eval-selftest`）**：
   - 在 `< 2s` 内用内存/临时植错样本主动攻击 `lint-hygiene.mjs`（依赖越界、`transition-all`、裸 `fetch`、`setInterval` API 轮询、装饰性 emoji、组件邻域漏标 `tabular-nums`）、`check-eval-immutability.mjs`（业务混改 `evals/` 与 `[eval-only]` 混改生产源码）与 `harness.py` 判分器（`curl`/`sleep` 引号注入陷阱、超额 Token 税、`--no-sandbox` 违规），断言每一组植错样本 `100%` 触发预期的非零退出码与精确错误标识，防止守卫正则退化为永绿空壳。

### 5.2 变异门禁（Mutation Gate——先证明评测「会挂」）

任何一条不变量测试、CLI 盲测场景或前端检查脚本合并入库前，**必须先在蓄意植入缺陷的变异体（Mutant）上实测失败**，证明其具备真实的缺陷检出能力，严禁合入「永远返回绿灯的空壳测试」：

| 目标检查项 | 基准变异体（Mutant）注入方式 | 预期实测失败表现 |
| --- | --- | --- |
| **I-1 互斥锁** | 临时移除 `POST /claim` SQL 中的 `AND status = 'queued'` 与同目录排他条件 | 20 路并发 `claim` 下两个守护协程同时持单，`I-1` 立即报错标红 |
| **I-5 进程组强杀** | 将守护端强杀从 `syscall.Kill(-pgid, ...)` 退化为仅杀父进程 `cmd.Process.Kill()` | `spawn_grandchild:60` 孙进程持续存活，`I-5` 在 `6s` 判定窗口立即报错标红 |
| **E-01 一步消歧** | 从 `400 WORKDIR_AMBIGUOUS` 响应体中临时删去 `details.candidates` 列表 | 盲测 Agent 无法一步命中正确路径，`Wasted CLI Calls` 显著超标触发告警 |
| **L1/L2 前端门禁** | 在组件内临时混入 `transition-all` 类名，或去掉 `zustand` 500 条事件切片上限 | `L1` 在 `1s` 内拦截报错；`L2` 在 2,000 帧压测中触发缓冲超限失败 |
| **I-8 并发作答 CAS** | 临时移除 `POST /board/messages/:id/answer` SQL 中的 `AND question_state = 'open'` | 并发作答出现两条 `answer` 记录，`I-8` 立即失败 |
| **I-10/I-11 权限与推送边界** | 临时放开 `client` 空前缀校验，或允许 `handoff` 入队 `NOTIFY_QUEUE` | `I-10` 越权隔离或 `I-11` 零推送断言立即报错标红 |
| **L2 移动端吸底问答** | 临时移除移动端吸底问答按钮最小高度或注入横向溢出元素 | `360×780` / `390×844` 热区或溢出断言立即失败 |
| **I-12/I-13 `waiting` 与环检测** | 临时移除 `claimRunsForNode` 的 `status = 'queued'` 过滤，或绕过 `plans` Kahn 拓扑环检测 | `waiting` 任务被抢跑或环路计划落库，`I-12` / `I-13` 立即报错标红 |
| **I-14 重试边重绑** | 临时跳过 `/retry` 中将下游 `waiting` `run_dependencies` 重绑至新 `run_id` 的语句 | 下游任务永远卡死在 `UPSTREAM_FAILED`，`I-14` 立即失败 |
| **I-15 终态协同回写** | 临时跳过 `postSystemRunHandoffToBoard` 或允许回写消息入队 `NOTIFY_QUEUE` | 协同主题缺失 `handoff` 消息或出现多余投递行，`I-15` 立即报错标红 |
| **MG-6（Slice 3 标签/结构化产物/文件清理）** | 临时放行 `ahub.*` 标签、在 `RESULT_SCHEMA_MISMATCH` 时清空 `output_md`，或跳过 `os.RemoveAll` 清理 `AHUB_RESULT_FILE` | `I-16`、`I-17` 与 `E-15` 立即报错标红 |
| **MG-7（Slice 2/3 Web 前端门禁）** | 在 `task-store` 省略 `waiting` 的 `runStatusRank` 优先级、隐藏 Retry/`[run]` 跳转/结构化 `result` 视图，或注入 `transition-all` | Plane 3 `L1`（`lint-hygiene.mjs`）或 `L2`（`cdp-runtime-eval.mjs` Phase 4c/4d）立即报错标红 |
| **MG-8（Discord 跳过验签）** | 临时让入站流水线跳过 `crypto.subtle.verify`（或恒返回 `true`） | 错误私钥与篡改请求体用例不再返回 `401`，Worker 单测与 `I-18` 立即失败 |
| **MG-9（Discord 跳过白名单）** | 临时删除步骤 8 的 `allowed_user_ids` 成员校验 | 白名单外用户触发领域写入，`I-18` 立即失败 |
| **MG-10（Discord 空白名单放行）** | 临时允许 `allowed_user_ids = []` 登记，并把空数组解释为全部允许 | 空白名单登记不再返回 `400` 且任意用户可执行动作，`I-18` 立即失败 |
| **MG-11（Discord 应用 ID 不一致放行）** | 临时删除步骤 6 的载荷 `application_id` 与路径一致性比较 | 以 A 应用私钥签名、载荷 `application_id` 为 B 的请求不再返回 `401`，`I-18` 立即失败 |
| **MG-12（Discord 派单幂等与卡片隔离）** | 临时把派单 `idempotency_key` 改为确认点击的交互 ID，或跳过消费端 `bot` 渠道有效性复核 | 并发确认生成多个 `Run`（`I-19`），或 Bot 删除后 Mock 仍收到发送请求（`I-20`），立即失败 |
| **MG-13（Discord 过期卡片）** | 临时把领域 `409` / `404` 当作普通错误回执而不改写原卡片，或在 `rty` 前跳过替代任务存在性检查 | 原卡片保留动作按钮或生成第二个替代 `Run`，`I-21` 立即失败 |
| **MG-14（Wave 1 真实状态机、7/7 运行时 Schema 与真实 `I-2`/`I-4`/`I-7`）** | 临时破坏 `db.ts` 终态 CAS 守卫或 `active_runs_count` 同步、破坏 Discord/NativeEvent 运行时响应字段，或跳过断连 `claim` 补领 | `apps/hub-worker/test/run-lifecycle-property.test.mjs`、Worker 7/7 运行时 Ajv 校验或 `evals/substrate` `I-2`/`I-4`/`I-7` 立即报错标红 |
| **MG-15（Wave E0–E3 严格 D1 绑定、邻域 `tabular-nums`、不可变边界与缓存回收）** | 向 SQL `.bind()` 传 `undefined` 或插入孤儿外键、在兄弟组件漏写 `tabular-nums`、在同一业务提交混改 `evals/`、或在 `mergeSnapshotRuns` 漏删淘汰 Run 的 `eventsByRunId` | `sqlite-d1.mjs` 抛 `D1_TYPE_ERROR` / `FOREIGN KEY constraint failed`、`lint-hygiene.mjs` 精确指认漏标组件行号、`check-eval-immutability.mjs` 阻断混改提交、`wave0-web.test.mjs` 与 CDP `JSHeapUsedSize` 门禁报错标红 |
| **MG-16（RFC-0004 Wave A0/A2 子代理拦截、Markdown 本地链接与 Tier 0 逃逸门禁）** | 在 `native_emit.go` 恢复 `LastUserInput == ""` 短路条件、移除 `markdown-components.tsx` 对 `file://` 链接的 `<code>` 降级、注释 `daemon.go` 握手后 `claimAndSpawn`（`M2`）或 `case "hub.wake":`（`M1`），或将 `procgroup_posix.go` 退化为仅杀父进程 PID（`M7a`） | `internal/cli` 子代理单测、Web Markdown 渲染测试、`internal/daemon` 回环协议单测与 `internal/runner/procgroup_test.go` 在 `< 10s` 的 `make eval-fast` 中立即报错标红 |

### 5.3 评测资产目录结构

评测资产与业务代码物理隔离，同时直击真实控制面逻辑与 7 套机器契约 Schema：

```text
packages/contracts/test/
└── negative-types.ts                 # @ts-expect-error 编译期负向契约锁（随 contracts tsc 执行）

apps/hub-worker/test/
├── helpers/
│   ├── ts-loader.mjs                 # 统一 Node ESM TS/资源加载钩子
│   └── sqlite-d1.mjs                 # 严格对齐 Cloudflare D1 的共享 SQLite 底座（FK=ON、禁 undefined、batch 锁）
└── run-lifecycle-property.test.mjs   # 直击真实 domains/{runs,plans}/repo.ts 的随机状态机属性测试

scripts/
└── check-eval-immutability.mjs       # push + pull_request 逐提交 evals/ 不可变边界守卫

evals/
├── selftest.mjs                      # < 2s 自动化植错反例自检（验证 L1、不可变守卫与轨迹判分器必败检出）
├── seeds/
│   └── regression_seeds.txt          # 状态机属性测试固定与历史回归种子库
├── fixtures/
│   └── cassettes/                    # 脱敏实源边界夹具（CLI/ACP 边缘转录与 Discord/Bark 响应）
├── substrate/
│   ├── validate-schemas.mjs          # 7 份 Draft 2020-12 Schema 正反例与元校验
│   ├── fakeagent/                    # Go 故障注入替身 ahub-fakeagent（CLI + ACP + FAKEAGENT_PLAN_DIR）
│   ├── invariants_test.go            # 本地 workerd + ahub node serve 的 I-1~I-11 混沌套件（D1 模板拷贝 + 并发隔离）
│   ├── slice2_invariants_test.go     # I-12~I-15 DAG、重试与协同回写不变量
│   ├── slice3_invariants_test.go     # I-16~I-17 标签与结构化产物不变量
│   ├── discord_invariants_test.go    # I-18~I-21 Discord 入站验签、派单幂等、M1 卡片回刷与过期卡片零副作用
│   └── wave3_acp_invariants_test.go  # 动态 Agent 白名单与 ACPDriver 端到端不变量
├── agent-cli/
│   ├── harness.py                    # 单次隔离 cli-contract-replay 门禁与去暗示 live-cli 盲测评分器
│   └── scenarios/                    # E-01 ~ E-15 黄金场景定义（纯自然业务提示 + 种子规范 + D1 断言）
└── web/
    ├── lint-hygiene.mjs              # L1 依赖白名单、组件邻域 tabular-nums 与源码反模式静态扫描
    ├── cdp-runtime-eval.mjs          # L2 CDP 入口调度器（挂载 dist-eval，支持 --phase=<name> 选择器）
    └── cdp/                          # L2 共享浏览器/控制面环境底座与条件轮询（waitUntil）阶段模块
```

### 5.4 分层执行指令与预算矩阵（裁决 E2 方案 B）

| 层级 | 统一入口命令 | 包含平面与检查项 | 触发时机 | 耗时与成本上限 |
| --- | --- | --- | --- | --- |
| **Tier 0（本地编辑快检门禁）** | `make eval-fast` | `eval-schema` + `lint-hygiene` + `eval-selftest` + `@ahub/contracts`（`tsc` + 负向类型锁）+ 全包 `test-unit`（Go `./cmd/... ./internal/...` + Worker 严格 SQLite 单元/属性测试 + Web 单测） | 每次编辑代码、本地提交前、PR/Push CI 与 `release.yml` 发布前 | **`< 10s`**，`0 USD`（零外网） |
| **Tier 1a（底座真机混沌门禁）** | `make eval-substrate` | Go 二进制编译 + Plane 1 本地 `workerd` + `ahub node serve` 全套不变量（`I-1`~`I-21` + M1 + ACP，`d1-template` 拷贝 + SQL 租期回拨 + `-parallel 4`） | 触碰控制面/守护端代码、PR/Push CI 与 `release.yml` 发布前 | **`~35–45s`**，`0 USD`（零外网） |
| **Tier 1b（CLI 确定性契约门禁）** | `make eval-contract` | Plane 2 `harness.py --driver cli-contract-replay --repeat 1`（`E-01`~`E-15` 每场景重置可变表、校验退出码/D1/`Token Tax < 2,500`） | 修改 CLI/`SKILL.md`/API 信封、PR/Push CI 与 `release.yml` 发布前 | **`~20–35s`**，`0 USD`（零外网） |
| **Tier 1c（CI 浏览器冒烟门禁）** | `make eval-ui-smoke` | 隔离构建 `apps/web/dist-eval` + `evals/web/cdp/` 条件轮询核心冒烟阶段（登录、主工作台、Board、Inbox、Runs、Mobile） | 前端日常自验与 PR/Push CI（`.github/workflows/ci.yml`） | **`~15–30s`**，`0 USD`（零外网） |
| **Tier 1d（全量浏览器运行时回归）** | `make eval-ui` | 隔离构建 `apps/web/dist-eval` + Plane 3 `L2` 全量 10 阶段（含 `2,000` 帧压测 + `JSHeapUsedSize` 断言、多视口与 Discord Bot 卡片，解耦 `eval-fast` 重复串跑） | 前端大改、每个 Wave 合入与发版前全量回归 | **`<= 120s`**，`0 USD`（零外网） |
| **Tier 2（去暗示真盲测与视觉盲审）** | `make eval-live`（`harness.py --driver live-cli --repeat 3`）+ `L3` 盲审 | 去暗示密封沙箱 + `FAKEAGENT_PLAN_DIR` 驱动真实轻量 Coding Agent 跑 `E-01`~`E-15`（产出真实 `Pass^3` 与 `Wasted CLI Calls`）+ Plane 3 `L3` 5 帧独立视觉挑刺 | 发版、更换模型或重大改版 `SKILL.md`/界面时显式授权触发 | 按需付费，约 `2–5 min` |

### 5.5 独立伴生应用验证域（[RFC-0005](rfcs/RFC-0005-discord-online-assistant-bot.md) `apps/discord-bot`）

遵循 `RFC-0005` `Q6 = A` 裁决，常驻 Discord 对话式助手 `apps/discord-bot` 作为纯外部客户端伴生应用，其确定性不变量与变异门禁物理隔离在 `apps/discord-bot/test/` 中运行，**不并入核心 `make eval-fast < 10 s` 预算，也不触发常规业务提交对 `evals/` 不可变目录的修改**：

- **统一入口**：`make test-discord-bot`（对应 `pnpm --filter @ahub/discord-bot test`，PR/Push CI 仅在改动命中 `apps/discord-bot/**` 或 `packages/contracts/**` 时触发）。
- **核心不变量（`B-01`–`B-10`）**：覆盖 Fail-Closed 白名单与零自激（`B-01`）、Thread 幂等映射与重启续跑（`B-02`）、`admin`/`client` 双 Scope 自检与工具隔离（`B-03`）、`beforeTool` 审批按钮防重（`B-04`）、`dispatch_run` 非保留 `discord.*` 标签与挂起递增信号键恢复（`B-05`）、禁止自动审批与弃用列解耦（`B-06`）、`memctl` 宿主强制 `sid` 注入与 `EVENT_PROTECTED` 保护（`B-07`）、`croner` 幂等槽位与断电防风暴及策略锁定（`B-08`）、`MiniMax-M4`/`omc` 配置及脱敏定界（`B-09`）、以及 Gate B1 静态零耦合检查（`B-10`）。
- **变异门禁（`MG-B1`–`MG-B6`）**：各切片合入前必须先验证跳过 `author.bot`/空白名单过滤、写入保留 `ahub.*` 标签、复用已消费信号键、允许模型伪造 `sid` 或透传敏感环境变量、移除定时槽位唯一约束及跳过出站脱敏/禁用 `allowedMentions` 六类变异体均确定性报错失败（细则见 [RFC-0005 §12](rfcs/RFC-0005-discord-online-assistant-bot.md#12-分期切片验收不变量与变异门禁)）。
