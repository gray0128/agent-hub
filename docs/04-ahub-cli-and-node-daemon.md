# 04 Go 单二进制 `ahub` 与 Skill 规格

`ahub` 是使用 Go 1.24+ 编写的零外部依赖静态单二进制（`CGO_ENABLED=0`），同时承担「调用端 CLI」与「节点守护端 `ahub node serve`」两项职能。无论是运行在云端容器的外部助手（如 Grok Bot）、各台工作机上的本地 Coding Agent，还是常驻后台接收任务的节点守护进程，全部共享同一份可交叉编译的可执行文件。

## 1. 模块布局与构建契约

```text
cmd/ahub/main.go                 # 根命令分发与全局标志解析（--url / --token / --json）
internal/
├── config/                      # 读取 ~/.config/ahub/{credentials,node.json}（支持 AHUB_CONFIG_DIR 覆盖）
├── api/                         # REST 客户端 + /ws/node 与 /ws/stream WebSocket 客户端
├── cli/                         # 调用端命令（auth / nodes / run / plan / retry / wait / result / resolve / cancel / threads / runs / activity / board / native-emit / skill / update；跨子命令共享参数与校验辅助集中于 flags.go，消除核心 run/runs 对 board.go/plan.go 的反向文件耦合）
├── daemon/                      # node serve 主循环、断线抖动退避重连、heartbeat 续租、needs_approval 租约驻留、本地 workdir 互斥锁、node.reload 哨兵监听
├── redact/                      # 对称凭据文本脱敏（与控制面 redact.ts 对齐，提交前预脱敏）
├── runner/                      # runner.Driver 接缝（Probe / Execute）、拆分后的 CLIDriver 适配器、S1 ACPDriver（JSON-RPC 2.0 over stdio，受 RFC-0004 B1 约束维持单试点边界）、跨平台进程组与防孤儿管控（Unix Setpgid / Linux Pdeathsig / Windows Job Object）、最小环境变量白名单
├── agydesktop/                  # Antigravity Desktop Sidecar UDS 桥接、ACP 垫片、受控会话防双推登记表与幂等安装/卸载（可选 Opt-in，Windows 返回不支持占位保五平台编译）
├── service/                     # macOS LaunchAgent plist、Linux systemd --user unit 与 Windows ahub-shim.exe + schtasks 生成与启停
└── selfupdate/                  # /dl/version.json 校验、SHA-256 核对与跨平台原子自替换
skills/ahub/                     # 通过 go:embed 内嵌于二进制中（核心 SKILL.md <= 2,500 B + references/coordination-and-dag.md 按需扩展参考）
```

### 跨平台编译目标

- `darwin/arm64`、`darwin/amd64`
- `linux/amd64`、`linux/arm64`
- `windows/amd64`

构建时统一注入 `-trimpath` 与 `-ldflags="-s -w -X main.version=<tag>"`，禁用 CGO 以保证容器内与各发行版开箱即用。

## 2. 凭据与配置解析顺序

调用端与守护端遵循统一的配置优先级（高优先级覆盖低优先级）：

1. 命令行标志：`--url`、`--token`
2. 环境变量：`AHUB_URL`（默认 `https://ahub.bobocai.win`）、`AHUB_TOKEN`
3. 凭据文件：`~/.config/ahub/credentials`（可通过环境变量 `AHUB_CONFIG_DIR` 重定向配置目录，权限强制校验或写入为 `0600`，JSON 格式 `{ "url": "...", "token": "..." }`）；节点运行配置保存在同目录下的 `node.json`（仅此两文件，不存在 `config.json`）。

> **节点守护端与原生 Hook 凭证隔离例外**：`ahub node serve` 与 `ahub native-emit` 除命令行显式传入 `--url` / `--token` 外，固定仅从 `node.json` 读取 `hub_url` 与 `token`，**显式忽略**环境变量 `AHUB_URL`、`AHUB_TOKEN` 与客户端 `credentials` 文件，防止本机同时配置了调用端 `client` 凭证时触发 `403 FORBIDDEN_SCOPE`。

> **协同板 `ahub board` 调用端凭据严格隔离**：`ahub board`（`post` / `read` / `ask` / `wait`）固定走 `config.ResolveCredentials`（`--token` / `AHUB_TOKEN` / `<AHUB_CONFIG_DIR>/credentials`），**严禁**读取 `node.json` 中的 `ahub_nod_*` 守护令牌（即使未配置调用端凭据也不回退 `node.json`）。

## 3. 调用端 CLI 命令与退出码契约

### 3.1 全局约束

- **流分离原则**：传入 `--json` 时，`stdout` 仅允许输出一个合法的 JSON 对象（包括 `ahub activity --json`、`ahub board ... --json` 及命令行参数解析失败时的错误信封）；所有调试信息、等待心跳提示与错误堆栈统一写往 `stderr`。
- **防 Shell 截断**：`ahub run`、`ahub plan`（`--file -`）、`ahub board post` 与 `ahub board ask` 必须支持传入 `-` 从 `stdin` 读取多行原始正文或计划 JSON，严禁要求调用方将长代码块转义后塞入命令行参数。
- **角色署名（`--as <profile>` / `AHUB_PROFILE`）**：`ahub run`、`ahub plan`、`ahub retry`、`ahub board post` 与 `ahub board ask` 统一支持通过 `--as <profile>` 或环境变量 `AHUB_PROFILE` 署名调用角色（正则 `^[a-z0-9][a-z0-9._@-]{0,39}$`，不合规本地直接返回退出码 `64`），并持久化于 `runs.actor_profile` / `board_messages.actor_profile`；权限边界仍完全归属原 `api_key`。
- **协同板客户端预脱敏**：`ahub board post` 与 `ahub board ask` 在发起 HTTP 请求前，先对 `text_md`、`data` 字符串值与 `question_options` 调用 `internal/redact.Text` 预脱敏。
- **自引导错误渲染**：若控制面错误响应携带 `error.next[]`，非 `--json` 模式下将其打印为可复制的 `Next:` 修复命令至 `stderr`；`--json` 模式下在 `stdout` 原样透传 `error.next`。
- **上下文窗口保护**：`ahub result <run_id>` 默认只拉取 `summary` 与尾部最多 `16 KB` 预览（附带 `"truncated": true, "output_bytes": N`），只有显式指定 `--full` 时才拉取完整 `output_md`。
- **统一 `RunRecord` 脱敏与摘要截断边界**：所有返回 `RunRecord` 的调用端命令（`run`、`plan`、`retry`、`wait`、`result`、`runs`、`resolve`、`cancel`）均通过统一的本地净化函数处理：清空内部字段 `lease_owner`、对 `prompt` 执行 `redact` 凭据脱敏（保留 `$VAR` 与 `<PLACEHOLDER>` 占位符，并覆盖空格传参、`X-API-Key` 与带空格引号值），并在非 `--full` 模式下将 `prompt` 截断至不超过 `1536` UTF-8 字节；仅 `ahub result <run_id> --full` 请求服务端 `?view=full` 获取完整脱敏后的 `prompt` 与 `output_md`（仅作显式诊断排查用途，外部 Bot 应在 `ahub run` 下发时直接展示指令原文），调用端 CLI 绝不返回未脱敏凭据原文。
- **共享宿主多 Bot 凭据隔离**：当多个外部助手（如同一账号下共享云端 Linux 计算机 `$HOME` 的多个 Grok Bot）共用同一宿主文件系统时，严禁将不同 Bot 的 `client` Token 混写进默认 `~/.config/ahub/credentials`；优先在各 Bot / Routine 独立环境变量中注入 `AHUB_TOKEN`，若使用本地文件登录则必须按 Bot 隔离 `AHUB_CONFIG_DIR`（如 `~/.config/ahub-bots/<bot_slug>`）并通过 `ahub auth login --token-stdin` 写入，防止节点白名单与加密 Webhook 串台。

### 3.2 核心子命令列表

| 命令与常用参数 | 功能说明 |
| --- | --- |
| `ahub auth login [--url <url>] [--token <token> \| --token-stdin] [--json]` | 调用 `GET /api/v1/auth/me` 校验并写入 `0600` 凭据至 `<AHUB_CONFIG_DIR>/credentials`（默认 `~/.config/ahub/credentials`）；支持 `--token-stdin` 从标准输入安全读取 Token，`--json` 仅返回 `ok`、`url`、`credentials_path` 与 `principal`，绝不回显明文 Token |
| `ahub auth status [--verify] [--json]` | 零密钥泄露检查当前调用端凭据状态（返回 `ok`、`url`、`config_dir`、`credentials_path`、`credentials_exists`、`has_token` 与 `token_source` (`flag` \| `env` \| `file` \| `none`)）；传入 `--verify` 时额外调用 `GET /api/v1/auth/me` 返回 `verified: true` 与 `principal` |
| `ahub nodes [--online] [--json]` | 从云端读取节点清单、在线态、可用 Agent、模型简称及项目短名列表 |
| `ahub run -n <node> -d <dir> -a <agent> [-m <model@effort>] [--thread <thr_id>] [--after <run_id> ...] [--in <duration>] [--topic <top_id>] [--as <profile>] [--label <k=v> ...] [--result-schema <json\|@file\|->] [--no-sandbox] [--timeout 15m] [--wait 45s] [--notify grok] [--idempotency-key <k>] [--json] <prompt \| ->` | 创建任务并入队（未传 `--thread` 时新建会话；传入 `--after` 或 `--in` 时初始进入 `waiting`）。CLI 自动读取环境中的 `AHUB_RUN_ID` 作为 `parent_run_id`，`--in`（支持 `1m..7d`）本地换算为 UTC RFC 3339 `scheduled_at`。支持可重复 `--label k=v`（本地校验 `<= 16` 对、键值正则、禁止 `ahub.*` 前缀，不合规退出 `64`）与 `--result-schema <json\|@file\|->`（支持内联 JSON、`@path` 文件或 `-` 从 `stdin` 读取；本地校验为普通 JSON 对象且 `<= 16384` UTF-8 字节，若 `<prompt>` 与 `--result-schema` 同时使用 `-` 读取 `stdin` 则本地直接退出 `64`）。若入库结果为 `waiting` 且未显式指定 `--wait`，立即输出 JSON 并以退出码 `0` 返回而不阻塞；若直接入队则执行两阶段等待预算（默认 `--wait` 为 `45s`，HTTP `?wait_ms=min(wait, 45000)` + `/ws/stream` 续等），输出 `RunRecord` 经统一脱敏、清空 `lease_owner` 并截断 `prompt` 至 `1536` UTF-8 字节 |
| `ahub plan --file <path\|-> [--topic <top_id>] [--idempotency-key <k>] [--as <profile>] [--json]` | 从本地文件或 `stdin`（`--file -`）读取 DAG 计划 JSON 并调用 `POST /api/v1/plans` 幂等批量建图（支持 `--topic` 统一绑定协同主题与 `--as` 统一署名；遇到成环 `DEPENDENCY_CYCLE_DETECTED` 返回退出码 `64`）；输出 `{ ok, plan_id, deduplicated?, runs }`（全部 `runs[]` 经统一净化） |
| `ahub retry <run_id> [--model <m@e>] [--effort <e>] [--timeout <dur>] [--as <profile>] [--idempotency-key <k>] [--json]` | 调用 `POST /api/v1/runs/:id/retry` 对 `failed` / `cancelled` 任务创建替代 `Run` 并重绑下游 `waiting` 依赖（原终态记录保持不可变）；输出 `{ ok, run, rebound_run_ids, deduplicated? }`（经统一净化） |
| `ahub wait <run_id> [--timeout 15m] [--json]` | 连接 `/ws/stream?run_id=<id>` 零轮询阻塞等待任务到达终态或 `needs_approval`（若目标当前处于 `waiting`，在 `stderr` 提示当前 `blocked_reason` / `scheduled_at` 并持续等待唤醒；超时仍未到达终态或仍为 `waiting` 返回退出码 `24`；停机态统一带 `5s` 超时拉取摘要预览并净化输出） |
| `ahub result <run_id> [--data] [--full] [--tail 16384] [--json]` | 读取指定任务的结果摘要、脱敏后的指令元数据 `prompt`（默认摘要模式超出 `1536` 字节截断，传 `--full` 仅用于显式排查完整脱敏正文与 `output_md`，绝不返回未脱敏明文并清空内部 `lease_owner`）、耗时、模型、`remote_control_url`、输出正文及结构化 `result`。传入 `--data` 时专注提取结构化产物：`--data --json` 严格在 `stdout` 输出单个合法 JSON 对象 `{ "ok": true, "run_id": "<id>", "status": "<status>", "result": <value\|null>, "error_code"?: "...", "error_message"?: "..." }`（满足 `AGENTS.md §2` 单对象契约），不带 `--json` 时格式化打印 `result` JSON（`null` 打印 `null`）；若任务处于 `failed` / `cancelled`（含 `RESULT_SCHEMA_MISMATCH`），输出后仍以退出码 `10` 返回 |
| `ahub resolve <run_id> [--summary <text>] [--json]` | 人工在远控完成审批后，将处于 `needs_approval` 的子进程退出型任务放行结算为 `done`，释放 `(node_id, workdir)` 租约与本地目录锁并继续调度排队任务（输出 `run` 经统一脱敏、清空 `lease_owner` 并截断 `prompt` 至 `1536` UTF-8 字节） |
| `ahub runs [--node <n>] [--status <s>] [--plan <pln_id>] [--topic <top_id>] [--label <k=v> ...] [--limit 20] [--json]` | 查看任务队列与历史列表（支持 `--status waiting`、`--plan`、`--topic` 与可重复 `--label k=v`（最多 `8` 项、本地校验缺少 `=` 或格式非法退出 `64`、允许查询 `ahub.*` 键）筛选；每条 `RunRecord` 均清空 `lease_owner`、对 `prompt` 脱敏并截断至 `1536` UTF-8 字节） |
| `ahub threads [--node <n>] [--q <keyword>] [--json]` | 查询历史会话线程 ID 以便跨轮续接 |
| `ahub activity [--node <n>] [--agent <a>] [--kind interaction_needed\|turn_summary\|progress] [--unacked] [--limit 20] [--json]` | 只读巡检各节点本地原生交互式会话活动记录（调用 `GET /api/v1/native-events`）；仅限 `admin` Scope 凭证调用（`client` / `node` 凭证一律返回 `403 FORBIDDEN_SCOPE`，退出码 `78`）；`--json` 时 `stdout` 仅输出单个合法 JSON 对象 |
| `ahub board post <channel> [--ref <ext_ref>] [--title <t>] [--kind note\|handoff\|artifact] [--status todo\|in_progress\|blocked\|done\|archived] [--as <profile>] [--node <n>] [--data <json\|@file\|->] [--idempotency-key <k>] [--json] <text \| ->` | 向指定频道主题（可按 `--ref` 幂等复用或新建）发送 `note` / `handoff` / `artifact` 消息（Slice 1a 不支持 `--notify`、绝不触发推送）；提交前执行 `redact.Text` 预脱敏，支持 `--as` / `AHUB_PROFILE` 署名与 `-` 从 `stdin` 读取正文；`--json` 输出紧凑 `BoardTopic`（返回 `message` 时省略可选冗余 `topic.latest_handoff`） |
| `ahub board read [<channel>] [--ref <ext_ref>] [--topic <top_id>] [--status <s>] [--after <seq_or_cursor>] [--limit 50] [--json]` | 读取授权范围内的频道主题列表、主题内消息流或指定游标之后的增量协同事件（`--limit` 默认 `50`，增量读取建议使用较小 `--limit` 或 `--after` 控制上下文体积；`--json` 保留每条消息的 `actor_scope`、`actor_profile` 与 `source_node` 来源标识） |
| `ahub board ask <channel> [--ref <ext_ref>] [--title <t>] [--as <profile>] [--node <n>] [--option <opt> ...] [--expires 24h] [--wait 30m] [--json] <question \| ->` | 发布 `kind = 'question'` 阻塞提问（自动联锁主题为 `blocked` 并直发高优推送）；默认通过 `/ws/stream?topic_id=<tid>&after_cursor=<c>` 阻塞等待 `30m`（支持断线后按最新 `after_cursor` 自动重连防丢答复）；答复到达返回退出码 `0` 与紧凑 `BoardTopic` + `question`/`answer` JSON（省略可选冗余 `topic.latest_handoff`） |
| `ahub board wait <channel> --topic <top_id> [--after <cursor>] [--timeout 30m] [--json]` | 针对已有协同主题或尚未答复的提问通过 `/ws/stream?topic_id=<tid>&after_cursor=<c>` 续等答复或新事件；答复到达返回紧凑 `BoardTopic` + `question`/`answer` JSON（省略可选冗余 `topic.latest_handoff`），超时返回退出码 `24` 且绝不取消服务端问题 |
| `ahub cancel <run_id> [--cascade] [--reason <text>] [--json]` | 取消单个任务；加 `--cascade` 时级联终止整棵 `root_run_id` 任务树（`cancelled_runs[]` 中每条 `RunRecord` 均经统一脱敏、清空 `lease_owner` 并截断 `prompt` 至 `1536` UTF-8 字节） |
| `ahub native-emit [--from-hook claude\|codex\|agy\|pi\|omp\|grok\|cli] [--config <path>] [--agent <a>] [--kind interaction_needed\|turn_summary\|progress] [--event-id <id>] [--session-id <sid>] [--dir <path>] [--title <text>] [--source <s>] [--summary <text\|->] [--include-transcript-summary] [--json]` | 供本机 Agent 官方 Hook / 扩展或长耗时任务主动里程碑调用：在 `node.json` 显式启用 `native_notify.enabled` 时，将脱离 `ahub` 运行的本地会话互动、回合总结或阶段里程碑（`--kind progress`）脱敏上报至 `POST /api/v1/nodes/:id/native-events`；严禁挂载 `PreToolUse` / `PostToolUse` 等高频工具调用钩子；若检测到 `AHUB_RUN_ID` / `AHUB_DEPTH` 非空或 Hook 重入标记则立即静默跳过防双推与循环；凭证仅读取 `--url` / `--token` 或 `node.json`（忽略 `AHUB_TOKEN` / `AHUB_URL` 与客户端 `credentials`） |
| `ahub skill print \| install [--dir <path>]` | 打印内嵌核心 `SKILL.md`，或将 `SKILL.md` 与 `references/coordination-and-dag.md` 同步安装到指定 Agent Skill 目录（默认 `~/.agents/skills/ahub/`） |
| `ahub update [--check] [--target <path>] [--no-restart] [--json]` | 查询 `/dl/version.json` 并校验 SHA-256 原子替换当前二进制；默认在更新本机活跃二进制后自动向运行中的 `ahub node serve` 触发优雅排空重启（Unix 发 `SIGHUP`，Windows 写 `node.reload` 哨兵），或在未运行进程间回退系统服务重载（`--no-restart` 或指定 `--target` 时跳过重启） |
| `ahub node init [--id <node_id>] [--name <display_name>] [--url <hub_url>] [--token <token> \| --token-stdin] [--root <dir> ...] [--max-concurrency <n>] [--config <path>] [--force] [--json]` | 幂等创建或更新 `0600` 权限 `~/.config/ahub/node.json`，自动探测主机名、已有工作区根目录与本机已安装 Agent（`agy`/`pi`/`omp`/`codex`/`claude`），`--json` 输出脱敏（仅含布尔值 `has_token`） |
| `ahub node status [--config <path>] [--target-dir <dir>] [--json]` | 零密钥泄露检查节点配置文件、工作区根、已启用 Agent、`has_token`、系统服务托管状态及 macOS `AhubDaemon.app` 签名与代码目录一致性，供 Agent 自举与巡检调用 |
| `ahub node service install\|uninstall\|status [--bin <path>] [--config <path>] [--target-dir <dir>] [--recreate-app] [--activate] [--json]` | 生成、卸载或查询 macOS `LaunchAgent`（含冻结一次签名的 `~/Applications/AhubDaemon.app` 启动壳）、Linux `systemd --user` 单元与 Windows `ahub-node-runner.cmd` + `AhubNodeDaemon` 计划任务（配独立副本 `ahub-shim.exe`）；指定 `--activate` 时加载并重启守护进程使新版本立即生效；指定 `--recreate-app` 时显式重建 `.app` 壳 |
| `ahub node agy-desktop install\|status\|uninstall\|sidecar\|acp [--project-id <uuid>] [--bin <path>] [--config <path>] [--socket <path>] [--registry <path>] [--allow-desktop-policy-on-sandbox] [--json]` | 可选（Opt-in）管理 Antigravity Desktop Sidecar UDS 桥接与 `agents.agy-desktop` 注册；`install` / `status` / `uninstall` 与所有参数错误在 `--json` 下仅输出单个合法 JSON 对象 |

### 3.3 标准退出码

| 退出码 | 含义 | 适用场景与后续动作 |
| --- | --- | --- |
| `0` | 成功或已安全转交后台通知 | 任务到达 `done`；或指定 `--notify` 后超出 `--wait` 窗口，任务继续在后台跑并在 JSON 中返回 `"status": "running", "webhook_armed": true` |
| `10` | 任务执行失败 | 目标 `Run` 到达 `failed`（含节点租约过期、子进程非零退出或 `RESULT_SCHEMA_MISMATCH`） |
| `20` | 等待人工审批 | 目标 `Run` 到达 `needs_approval`，输出中包含 `remote_control_url`，应立即向用户展示放行链接 |
| `24` | 等待超时 | 未设置 `--notify` 的 `ahub run --wait` / `ahub wait` 达到等待上限（含 `waiting` 未唤醒）；或 `ahub board ask --wait` / `ahub board wait` 达到超时（**绝不自动取消服务端 `open` 问题**，输出保留 `topic_id`、`message_id` 与 `cursor` 供后续 `ahub board wait` 续等） |
| `64` | 参数或目录解析错误 | 缺少必填参数、`--as` / `AHUB_PROFILE` / `channel` / `data_json` / `--label`（含用户传入 `ahub.*` 或 `> 16` 对）/ `--result-schema`（非法 JSON 对象或 `> 16 KB`）/ 双 `-` `stdin` 冲突、`--in` 超出 `[1m, 7d]`、`DEPENDENCY_CYCLE_DETECTED`、项目短名不存在（`WORKDIR_NOT_FOUND`）或重名需消歧（`WORKDIR_AMBIGUOUS`，输出候选路径） |
| `75` | 网络临时错误 | DNS、TLS 或控制面 `5xx` 瞬时不可达，支持调用方安全重试 |
| `78` | 策略拦截 | 递归深度超限（`DEPTH_LIMIT_EXCEEDED`）、环路检测拦截（`DELEGATION_CYCLE_DETECTED`）或 Token Scope 越权（`FORBIDDEN_SCOPE`，如 `client` / `node` 调用 `ahub activity`、`client` 无协同板频道前缀或误用 `node` 令牌调用 `ahub board`） |

## 4. 节点守护端 `ahub node` 规格

### 4.1 节点本地配置文件（`~/.config/ahub/node.json`）

```json
{
  "node_id": "macmini",
  "display_name": "Mac mini",
  "hub_url": "https://ahub.bobocai.win",
  "max_concurrency": 4,
  "project_roots": [
    "~/workspace",
    "~/projects"
  ],
  "skip_dirs": [
    "Library",
    "Applications",
    "node_modules"
  ],
  "remote_control_name": "macmini",
  "native_notify": {
    "enabled": false,
    "allowed_roots": [
      "~/workspace",
      "~/projects"
    ],
    "include_transcript_summary": false,
    "events": [
      "interaction_needed",
      "turn_summary",
      "progress"
    ]
  },
  "agents": {
    "agy": {
      "enabled": true,
      "protocol": "cli",
      "command": "agy",
      "default_model": "gemini-4-hydrogen-high"
    },
    "pi": {
      "enabled": true,
      "command": "pi"
    },
    "omp": {
      "enabled": true,
      "command": "omp"
    },
    "codex": {
      "enabled": false,
      "command": "codex"
    },
    "claude": {
      "enabled": false,
      "command": "claude",
      "models": [
        "opus",
        "sonnet",
        "haiku"
      ]
    },
    "acp_pilot": {
      "enabled": false,
      "protocol": "acp",
      "command": "agent-acp-bin",
      "args": ["--acp"]
    }
  }
}
```

`agents` 映射支持任意符合 `^[a-z0-9][a-z0-9_-]{0,31}$` 的动态 Agent 标识符，每个条目支持可选字段 `protocol`（枚举 `"cli" | "acp"`，未配置时运行时兼容默认 `"cli"`；`ahub node init` 自动探测时会为支持标准 ACP 的 `codebuddy`（`args: ["--acp"]`）、`agy`（`args: ["acp"]`）、`omp`（`args: ["acp"]`）与 `opencode`（`args: ["acp"]`）默认写入 `"protocol": "acp"`，同时保留既有显式配置不覆盖）；守护端在 `node.hello` 中如实上报 `capabilities.agents.<name>.protocol`，供云端 Fail-Closed 白名单准入与 Web 控制台展示。

### 4.2 `runner.Driver` 协议接缝、模块化 `CLIDriver` 与 S1 `ACPDriver` 试点

节点守护进程在 `internal/runner` 中定义统一的 `Driver` 协议接缝，承接「能力探测」与「受控任务执行」两类职责，按 `node.json` 中每个 Agent 的 `protocol`（默认 `"cli"`，试点项可显式声明 `"acp"`）路由至 `CLIDriver` 或 `ACPDriver`：

```go
type Driver interface {
    Probe(ctx context.Context, cfg config.AgentConfig) (api.AgentCapability, error)
    Execute(ctx context.Context, spec RunSpec, sink EventSink) Result
}
```

- **`Probe`**：在异步并发探测窗口内（单命令限时 `15s`、基于 `BuildBaseSanitizedEnv` 剥离 `AHUB_TOKEN` 并绑定进程组超时强杀）返回归一化 `api.AgentCapability`（含 `enabled`、`available`、`protocol`、`default_model`、`default_effort`、`catalog_status` 与 `models[]`）。
- **`Execute`**：接收强类型 `RunSpec`（包含 `RunRecord`、节点配置、Agent 配置、净化环境变量与本次任务独立的 `AHUB_RESULT_FILE` 沙箱路径）与 `EventSink`（事件/状态回调），单调计时并返回结构化 `Result`。

#### 4.2.1 模块化 `CLIDriver` 拆分与 `stdin` Prompt 迁移

`CLIDriver` 将原单体 `adapters.go` 拆分为公共执行底座与按 Agent 独立的适配器模块（`cli_agy.go`、`cli_codex.go`、`cli_claude.go`、`cli_codebuddy.go`、`cli_pi.go`、`cli_omp.go`），每个适配器独立封装命令构造、模型/强度映射与本家输出协议解析，彻底消除跨引擎的无类型共享启发式 NDJSON 分发：

- **`stdin` Prompt 迁移契约**：凡原生支持从标准输入读取 Prompt 的 CLI 适配器（如 `codex` 通过 `-`、`claude` 通过 `-p --output-format json`、`codebuddy` 通过 `-p --output-format stream-json` 管道读入，以及后续支持 `stdin` 的 CLI 适配器），统一经子进程 `stdin` 管道传入 Prompt 并在写完后立即关闭 `stdin`（EOF），不再把业务正文拼入命令行 `argv`，彻底规避操作系统 `ARG_MAX` 截断与 `ps` 进程表正文暴露风险；仅对尚不支持 `stdin` 的 CLI（如 `agy -p=<prompt>`）保留标志传参。

| Agent | 适配器文件 | 无头调用命令模板与 Prompt 通道 | 会话续接参数 | 输出解析规则 |
| --- | --- | --- | --- | --- |
| `agy` | `cli_agy.go` | `agy --output-format json [--sandbox \| --dangerously-skip-permissions] [--project <project_id>] [--model <m>] [--effort <e>] [--print-timeout <t>] -p=<prompt>`（标志传参） | `--conversation <native_session_id>` | 解析单对象 JSON 提取 `status`、`conversation_id`、`response`、`error`；**严禁采信返回的累计耗时，必须由 Go 守护端 `time.Since(startedAt)` 单调计时**；当 `status == "NEEDS_HUMAN_APPROVAL"` 时只读探测远控守护状态（严禁调用 `start` 覆写系统守护配置）并回填 `remote_control_url`，不可达时保持空串并在结果摘要与诊断事件中注明原因 |
| `pi` | `cli_pi.go` | `pi --mode json -p [--approve] [--model <m>] [--thinking <e>]`（仅 `--no-sandbox` 即 `!sandbox` 时追加 `--approve`；支持 `stdin` 管道传 Prompt，不支持时回退位置参数） | `--session <native_session_id>` | 独立按白名单逐行解析 v3 NDJSON 事件流：从 `session.id` 提取 `native_session_id`；将 `tool_execution_start` 映射为精简 `tool_use`（仅保留 `tool`、`tool_call_id` 与截断至 `512` 字符的 `command`/`path`/`file`/`summary`）；仅在 `tool_execution_end` 且 `isError == true` 时上报 `stderr_warn`；`turn_end` 提取 `provider/model` 与思考/用量摘要并剥离 `toolResults` 与完整消息体；静默丢弃 `message_update`、`tool_execution_update`、`agent_start`、`turn_start`、`message_start`、`message_end` 等高频流式增量（仅在内存缓冲 `text_delta` 供取消时恢复已生成正文）；从 `agent_end`/`message_end` 提取最终助手文本（仅限 `role == "assistant"` 且 `type == "text"` 分片），中途取消时严禁将原始 NDJSON `stdout` 落库为 `output_md` |
| `omp` | `cli_omp.go` | `omp --mode=json -p [--auto-approve] --max-time=<t> [--model=<m>] [--thinking=<e>]`（仅 `--no-sandbox` 即 `!sandbox` 时追加 `--auto-approve`；支持 `stdin` 管道传 Prompt，不支持时回退位置参数） | `--resume=<native_session_id>` | 独立按白名单逐行解析 v3 NDJSON 事件流、静默过滤流式 delta 并实时映射精简工具/轮次事件 |
| `codex` | `cli_codex.go` | `codex exec --json [-m <m>] [-c model_reasoning_effort="<e>"] [-s workspace-write \| --dangerously-bypass-approvals-and-sandbox] -`（Prompt 经 `stdin` 传入） | `codex exec resume --json [-m <m>] [-c model_reasoning_effort="<e>"] [-s workspace-write \| --dangerously-bypass-approvals-and-sandbox] <native_session_id> -`（续聊与首轮保持完全一致的沙箱标志） | 独立解析 `thread.started`（会话 ID）、`item.started`（`command_execution`/`mcp_tool_call`/`file_change`/`web_search` 映射为精简 `tool_use`）、丢弃 `item.updated`（仅在内存更新 `agent_message` 缓冲）、从 `item.completed`（`agent_message`）提取 `output_md`、`turn.completed` 映射精简 `turn_end`、`turn.failed`/`error` 标记失败 |
| `claude` | `cli_claude.go` | `claude -p --output-format json [--dangerously-skip-permissions] [--model <m>] [--effort <e>]`（Prompt 经 `stdin` 管道传入并关闭 EOF） | `--session-id <id>`（若传 `effort` 且非 `auto`/`off`，同样透传 `--effort <e>`） | 独立解析 `result`（提取正文与 `session_id` 并处理 `is_error`），不与 `codex`/`pi`/`omp` 共享启发式解析分支 |
| `codebuddy` | `cli_codebuddy.go` | `codebuddy -p --output-format stream-json [--dangerously-skip-permissions] [--model <m>] [--effort <e>]`（仅 `!sandbox` 且 `args` 未覆写权限标志时追加 `--dangerously-skip-permissions`；`auto`/`off` 或 `args` 已覆写时省略 `--effort`；Prompt 经 `stdin` 管道传入并关闭 EOF） | `--resume <native_session_id>` | 独立解析单行 NDJSON：`system/init` 仅首次去重发射 `status(session)` 并提取 `session_id`/`cwd`/`model`；`assistant` `tool_use` 块映射精简 `tool_use`，`text` 块更新 `StreamedText`，忽略 `thinking`；`user` `tool_result` 且 `is_error == true` 上报 `stderr_warn`；`result` 提取 `result` 正文，当 `is_error == true` 或 `subtype` 以 `error` 开头时即使退出码为 `0` 仍标记失败并汇总 `errors[]`，同时发射 `turn_end` 与 `agent_end` |

#### 4.2.2 S1 `ACPDriver` 受控执行面试点（JSON-RPC 2.0 over stdio）

为在不破坏既有 5 家 CLI 适配器的前提下验证标准 Agent Client Protocol（ACP）接入路径，节点守护端在 `runner.Driver` 接缝下提供 `ACPDriver` 受控执行面试点（[RFC-0003](rfcs/RFC-0003-architecture-consolidation.md) §4.4.3）：

1. **启用与能力申报**：在 `node.json` 中为对应 Agent 配置 `"protocol": "acp"`、`command` 与可选 `args`（如 `codebuddy --acp`、`agy acp`、`omp acp`、`opencode acp`）；`ACPDriver.Probe` 通过临时拉起目标二进制执行 JSON-RPC `initialize` 握手探测可用性与元信息（当 `initialize` 未自带 `models` 时自动执行一次临时 `session/new` 解析 `models` 与 `configOptions` 中的模型/思考强度选项，遇到未鉴权 `-32000` 报错显式标记 `available: false` 并回退；若会话支持 `session/close` 则立即关闭并在必要时回退至对应 CLI 目录探针如 `omp models --json`），受超时与进程组强杀约束，并在 `node.hello` 中上报 `capabilities.agents.<agent>.protocol = "acp"`。
2. **JSON-RPC 2.0 over stdio 执行流**：`ACPDriver.Execute` 拉起配置的子进程，通过换行分隔的 JSON-RPC 2.0 帧在 `stdin` / `stdout` 上完成 `initialize` -> `session/new`（或携带既有 `native_session_id` 时调用 `session/load`）-> 按需调用 `session/set_config_option` / `session/set_model` 同步请求模型、`thought_level`（思考强度）及 `sandbox` / 非交互 `mode` 权限隔离模式（当 `sandbox=true` 时同步设置 `sandbox="true"`，若服务端返回显式 RPC 拒绝错误则于锁定 `native_session_id` 前按 `SANDBOX_UNSUPPORTED` Fail-Closed 终止并保留 `native_session_id = ""`；仅在存在非交互沙箱选项 `auto` 或 `acceptEdits`/`accept-edits` 时切换对应 `mode`，绝不降级为必然弹窗询问的 `default`/Always Ask）-> `session/prompt`；将流式 `session/update` 通知合并节流（对 `agent_thought_chunk` 与 `agent_message_chunk` 按时间/长度窗口合并摘要并跳过空 `tool_call_update` 增量心拍）后映射为标准 `status` / `tool_use` / `turn_end` 事件与完整助手正文输出；收到 `hub.abort` 或达到 `timeout_sec` 时先发送 `session/cancel` 通知，随后沿统一进程组/Job Object 终止链路清理子进程树。
3. **共享安全与状态机不变量**：`ACPDriver` 与 `CLIDriver` 复用同一套 `BuildSanitizedEnv`（剥离 `AHUB_TOKEN`，注入 `AHUB_RUN_ID`、`AHUB_THREAD_ID`、`AHUB_ROOT_RUN_ID`、`AHUB_DEPTH`）、`AHUB_RESULT_FILE` `0700` 临时产物沙箱与 `defer os.RemoveAll` 清理、跨平台防孤儿强杀、本地 `workdir` 互斥锁以及云端 8 态 `RunRecord` 生命周期。
4. **明确不改动边界**：S1 试点仅覆盖 `ahub node serve` 受控执行面，**绝不改动 `ahub native-emit` 本地旁路 Hook 机制**，亦不强制将既有 5 家 CLI Agent 迁移至 ACP。

#### 4.2.3 `agy-desktop` Antigravity Desktop Sidecar 桥接契约（Opt-in）

为使指定任务直接落入 Antigravity Desktop App 对应 `workdir` 的 Project 侧边栏供桌面审阅与人工接管，`ahub` 在保持 `agy`（`agy acp`）作为主力可控运行器的同时，提供可选 Agent `agy-desktop`（`ahub node init` 默认不自动启用，仅在显式执行 `ahub node agy-desktop install` 后激活）：

1. **总体链路与默认路径**：`ahub node serve` 经 `ACPDriver` 拉起 `ahub node agy-desktop acp`（标准 ACP stdio 垫片），经本机 `0600` 权限 Unix Domain Socket（默认 `~/.config/ahub/agy-desktop.sock`，父目录 `0700`；Windows 返回 `ErrUnsupportedPlatform` 保五平台 `CGO_ENABLED=0` 编译）对接由 Antigravity Desktop 托管启停的 `ahub node agy-desktop sidecar`；Sidecar 通过官方注入的 `ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN` 与 `ANTIGRAVITY_AGENTAPI_EXE` 驱动 `ConversationService` HTTP+JSON 与 `agentapi send-message --as-user`。
2. **UDS 极窄受控接口（严禁暴露 CSRF Token）**：
   - `GET /v1/health`：2s 超时探活 `ConversationService/ListConversations`，Desktop 离线时返回不可达，ACP `initialize` 返 `-32000` 使节点能力自动标 `available: false`（`initialize` 阶段直接返回非空模型列表，保证周期探活零空会话创建）。
   - `POST /v1/conversations`：调用 `CreateConversation`（带目标 `projectId` 与 `tags: ["ahub-managed"]`，不带 `prompt`）创建空占位并登记。
   - `DELETE /v1/conversations/{id}`：仅允许删除本进程登记且尚未发送过消息的空占位会话（例如 `sandbox=true` 拒单回滚），已发消息会话返回 HTTP `409`。
   - `POST /v1/conversations/{id}/send`：登记受控会话表 `~/.config/ahub/agy-desktop-managed.json`（`active: true`），首轮按需调用 `UpdateConversation` 写入标题，并以子进程 `ANTIGRAVITY_PROJECT_ID=<projectId>` 执行 `agentapi send-message --as-user`。
   - `GET /v1/conversations/{id}/poll?after_step=<n>`：拉取 `GetConversation` 状态与 `transcript.jsonl` 增量结构化步骤（4 MiB 单行有界读取）；收敛须满足 `runState == "RUN_STATE_IDLE"` 且（观测到新 `PLANNER_RESPONSE:DONE` 或曾见 `RUN_STATE_RUNNING` 且超过 `1500ms` 宽限窗）连续 2 次一致。
   - `POST /v1/conversations/{id}/detach`：将登记表置为 `active: false` 并写入 `suppress_until = now + 60s`。
3. **显式能力边界（`Q1`–`Q3` 全选 A）**：
   - **取消语义（best-effort detach）**：因官方 API 无 `CancelConversation`，收到 `hub.abort` 或超时时 `session/cancel` 仅解除等待、触发 `detach` 并在 `stderr` 注明 Desktop 会话可能继续执行至自然结束。
   - **权限与沙箱边界**：Desktop 会话遵循 Antigravity Desktop 全局与目标 Project 权限策略，无法按 Run 强制终端沙箱，亦不透传 `AHUB_RUN_ID`、`AHUB_DEPTH` 与 `AHUB_RESULT_FILE`（不适用于要求 `result_schema_json` 的任务）；`sandbox=true` 下发至 `agy-desktop` 默认 Fail-Closed 拒绝（`SANDBOX_UNSUPPORTED` 并回滚空占位），仅当 `agents.agy-desktop.args` 显式包含 `--allow-desktop-policy-on-sandbox` 时放行。
   - **Project 归属与空项目防污染**：`install` 时默认绑定 `~/.gemini/config/projects/` 中首个既有非 Sidecar 项目（或 `--project-id`）作为 Sidecar 注册占位；实际派单复用 `ResolveAgyProject(workdir)` 按目标 `workdir` 动态覆盖 `projectId`，未命中既有 Project 时直接 Fail-Closed 报错，命中父目录 Project 时在 Prompt 头部注入 `[ahub workdir: <workdir>]`。
   - **`ask_question` 阻塞态**：等待人工回答期间 `runState` 保持 `RUN_STATE_RUNNING`；垫片通过增量解析 `transcript.jsonl` 检出末步 `ask_question` / `notify_user` 后立即向事件流发射 `waiting_input` 更新与 `stderr` 提示，并持续等待直至用户在 Desktop App 完成回答后收敛或达到 `timeout_sec`。

#### `agy` 项目归属解析规则

- 若 `agents.agy.args` 中尚未显式指定 `--project` 或 `--new-project`，`BuildCommandSpec` 会扫描 `~/.gemini/config/projects/*.json`（忽略 `default-cli-project`），将 `run.Workdir` 与各项目中的 `projectResources.resources[].folderUri` 及 `gitFolder.folderUri` 匹配，并按「精确目录匹配优先于最长父目录匹配 -> 完整项目（`!isWorkspaceOnly`）优先 -> 含项目级权限或配置优先 -> `id` 字典序」择优注入 `--project <project_id>`，避免新建或续聊会话落入 `CLI Project`（`default-cli-project`）导致归类错位与项目级权限失效。

#### 模型简称、本地目录采集与思考强度映射表

- 思考强度支持标准值：`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`、`ultra`、`auto`（同步兼容 `carbon@high` 合写语法）。
- `agy` 家族自动展开：支持短别名（`carbon` -> `gemini-4-carbon-<effort>`、`argon` -> `gemini-4-argon-<effort>`、`hydrogen` -> `gemini-4-hydrogen-<effort>`、`neon` -> `gemini-4-neon-<effort>`、`flash` -> `gemini-3.8-flash-<effort>`、`opus` -> `claude-opus-5-5-<effort>`、`sonnet` -> `claude-sonnet-5-5-<effort>`）以及完整基础模型 ID（如 `gemini-4-carbon`、`gpt-oss-120b`）按所选 `effort` 展开；若 `default_model` 自带 `-low`/`-medium`/`-high`/`-xhigh`/`-max` 后缀且调用显式指定 `effort`，则替换后缀并保留兼容档位夹逼（除 `gemini-4-hydrogen` 与 `gemini-4-neon` 原生支持 `xhigh` 外，已知家族其余型号的 `xhigh`/`max` 自动对齐 `-high`）；对于 `gemini-pro-orchestrator*` 等无档位独立模型，保持原 ID 不追加后缀且不传递 `--effort`。`ahub node init` 初始化及节点省略 `agents.agy.default_model` 时，`agy` 默认模型统一为 `gemini-4-hydrogen-high`（上报 `default_model: "gemini-4-hydrogen"`、`default_effort: "high"`）。
- 节点侧各 Agent 模型目录采集路径：
  - `agy`：执行 `agy models` 解析账号实时可用型号与显示名，将同源 `-low`/`-medium`/`-high`/`-xhigh`/`-max` 条目聚合为基础模型 ID + 规范梯度排序后的可选 `efforts[]`（`off < minimal < low < medium < high < xhigh < max < ultra < auto`），保留 `gemini-pro-orchestrator*` 等独立模型（`efforts: []`）。
  - `omp`：执行 `omp models --json` 读取已配置 Provider 的 `selector`、`name` 与单模型 `thinking` 数组。
  - `pi`：执行 `pi --list-models` 解析 `<provider>/<model>` 与 `thinking` 标记（`yes` 对应 `off..max`），并仅按白名单读取 `$PI_CODING_AGENT_DIR/settings.json`（默认 `~/.pi/agent/settings.json`）中的 `defaultProvider`、`defaultModel`、`defaultThinkingLevel` 与 `modelThinkingLevels`，将匹配模型的默认强度与全局默认配置同步到能力快照。
  - `codex`：读取 `~/.codex/config.toml`（`model`、`model_reasoning_effort`、`model_catalog_json` 与 `[model_providers.*]`）及 `~/.codex/models_cache.json`（过滤 `visibility == "list"` 条目，提取 `slug`、`display_name`、`default_reasoning_level` 与 `supported_reasoning_levels`），并将 `config.toml` 显式配置的 `model_reasoning_effort` 同步反映在活动默认模型的 `default_effort` 上（其余模型保留目录各自默认值），不向外上报任何密钥或鉴权 URL。
  - `claude`：读取 `~/.claude/settings.json` 中的 `model`、`effortLevel` 与模型名称/强度环境变量（`ANTHROPIC_MODEL`、`ANTHROPIC_REASONING_MODEL`、`ANTHROPIC_DEFAULT_*_MODEL`、`CLAUDE_CODE_EFFORT_LEVEL`），合并 `node.json` 的可选 `agents.claude.models`、`default_model` 与 `opus`/`sonnet`/`haiku` 预设；默认申报 `efforts: ["low", "medium", "high", "max"]`（未显式配置时 `default_effort: "high"`），运行命令透传 `--effort <e>`（`auto` / `off` 或被 `agents.claude.args` 手动覆盖时省略）。
  - `codebuddy`：读取 `$CODEBUDDY_CONFIG_DIR`（默认 `~/.codebuddy`）下 `settings.json`（仅白名单读取 `model` 与可选默认思考强度）及 `local_storage/*.info`（按 CLI Agent 的 `models` 列表过滤，提取 `id`、`name`、`isDefault` 与 `reasoning.supportedEfforts`/`defaultEffort`，并将本地或 `node.json` 覆盖的默认强度同步到对应活动模型条目，绝不读取或上报任何凭据/鉴权字段）；本地缓存缺失时回退在净化环境下限时执行 `codebuddy --help` 解析 `Currently supported: (...)` 模型列表。
  - 通用 / `CLIDriver.Probe`：合并 `node.json` 的 `default_model`、`default_effort` 与 `models` 后，将最终活动默认模型的显式 `default_effort`（若在 `models[].efforts` 合法集合内）同步至对应 `models[]` 条目的 `default_effort`。
- `pi` / `omp` 省略 `model` 时保持各自本机默认配置文件选择，也可传 `provider/model` 全称。

### 4.3 守护生命周期、进程组隔离与系统托管

1. **连接与自愈**：`ahub node serve` 主动建立 `wss://<hub_url>/ws/node`（`DialWebSocket` 升级握手限时 `20s`，`node.hello -> hub.welcome` 首帧握手限时 `15s`），发送 `node.hello` 后立即执行 `POST /api/v1/nodes/:id/claim` 清扫积压任务；本地工作区扫描限时 `5s`（单飞后台协程防泄漏，若因外置盘休眠或 TCC 弹窗超时，先携带已缓存或空工作区列表完成上线并输出告警日志，待后台扫描返回后自动补发 `node.hello` 刷新工作区）；各 Agent 本地模型目录采集采用异步**并发**单飞探测（单 CLI 命令限时 `15s`、基于 `BuildBaseSanitizedEnv` 剥离 `AHUB_TOKEN` 并在超时后强杀独立进程组）：首帧 `node.hello` 绝不阻塞在外部 CLI 探测上，待后台并发采集就绪后自动补发 `node.hello` 增量刷新；若任一已启用 Agent 因超时或冷启动落入 `fallback`，守护端按 `30s` 短间隔自动退避重探直至恢复 `ready`，否则按 `10m` 周期自动重探本地 CLI 与配置文件，仅当能力快照较上次已上报状态发生实际变化时才补发 `node.hello`；心跳周期同时执行带 `10s` 超时的底层 WebSocket `Ping/Pong` 探活与 `node.ping` 写校验，超时或写失败立即主动断开进入退避重连；断线时采用 `1s -> 2s -> 4s ...`（上限 `30s` + 随机抖动）指数退避重连，重连成功必定重新扫描队列。
2. **本地 `workdir` 互斥与并发**：守护端维护按规范化 `workdir` 键控的本地锁，同一目录同时只允许运行一个任务，不同目录并发度受 `max_concurrency` 控制。
3. **环境变量隔离、血统注入与 `AHUB_RESULT_FILE` 临时产物通道**：
   - 拉起子进程时构建干净环境变量列表，仅保留最小运行时集合（`PATH`、`HOME`、`USER`、`LOGNAME`、`SHELL`、`LANG`、`LC_ALL`、`TMPDIR`、`TERM`、`SSH_AUTH_SOCK`、`CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`CODEBUDDY_CONFIG_DIR`、`PI_CODING_AGENT_DIR`、`XDG_*`）。
   - **严禁**将节点自身的 `AHUB_TOKEN` 透传给子进程；若本机允许子 Agent 发起跨机委派，须在配置文件显式配置低权限 `client` Scope 的 `delegation_token` 写入子进程 `AHUB_TOKEN`。
   - 强制注入：`AHUB_RUN_ID`、`AHUB_THREAD_ID`、`AHUB_ROOT_RUN_ID`、`AHUB_DEPTH`（子进程调 `ahub run` 时自动携带，供云端拦截递归）。
   - **结构化产物临时通道（`AHUB_RESULT_FILE`）与启动期孤儿清理**：拉起每个受控子进程前，守护端创建独立 `0700` 权限临时目录（`os.MkdirTemp("", "ahub-result-*")`）并生成路径 `filepath.Join(dir, "result.json")`（不预先创建空文件），将 `AHUB_RESULT_FILE=<path>` 注入子进程环境变量（仍剥离 `AHUB_TOKEN`），并注册 `defer os.RemoveAll(dir)` 确保无论正常退出、非零退出、超时还是收到 `hub.abort`（`SIGTERM`/`SIGKILL`）均彻底清理临时目录与文件。同时，`ahub node serve` 启动阶段主动扫描 `os.TempDir()`，清理此前守护进程异常崩溃或宿主机断电遗留的孤儿 `ahub-result-*` 临时目录，防止历史产物残盘。当且仅当子进程拟结算为 `status == "done"` 时检查该路径：若文件存在且大小 `> 65536` 字节（`64 KB`）或内容非合法 JSON，则向 `POST /api/v1/runs/:id/complete` 上报 `result_error`；若文件存在且合法，解析后随 `result` 字段上报；若文件不存在，则同时省略 `result` 与 `result_error`，交由控制面依据 `result_schema_json` 是否存在决定放行或标记 `RESULT_SCHEMA_MISMATCH`。
4. **独立进程组强杀与跨平台防孤儿加固**（全部仅使用 Go 标准库 `syscall`，不新增 `go.mod` 外部依赖）：
   - **Unix（macOS / Linux）**：设置 `SysProcAttr{Setpgid: true}`。收到 `hub.abort` 或超时时，向 `-pgid` 发送 `SIGTERM`，等待 `5 秒` 后未退出则向 `-pgid` 发送 `SIGKILL`，防止孙进程残留持锁。
   - **Linux 条件编译防孤儿（`Pdeathsig`）**：在 `//go:build linux` 路径额外设置 `SysProcAttr{Pdeathsig: syscall.SIGKILL}`，确保 `ahub node serve` 异常崩溃或被 `SIGKILL` 终止时内核自动清理直系子进程。
   - **Windows Job Object 防孤儿**：在 `//go:build windows` 路径通过标准库 `syscall` 调用 Win32 Job Object API（`CreateJobObjectW`、`SetInformationJobObject` 配置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`、`AssignProcessToJobObject`）将每个 Agent 子进程及其衍生进程树绑定至独立 Job Object，在收到 `hub.abort`、任务超时或守护进程退出关闭句柄时一次性终止整棵进程树。
5. **系统托管、TCC 持久化与升级后自动平滑重载（`ahub node service install` / `ahub update`）**：
   - **macOS 固定签名壳 `AhubDaemon.app`**：首次执行 `ahub node service install` 时在 `~/Applications/AhubDaemon.app` 生成轻量静态可执行壳并执行一次 ad-hoc `codesign --identifier win.bobocai.ahub.daemon --force --deep --sign -`（默认幂等冻结，不再于日常 `ahub update` 时覆写 `.app` 主二进制与 `CDHash`，除非显式传入 `--recreate-app`）。`LaunchAgent` `~/Library/LaunchAgents/win.bobocai.ahub.node.plist` 通过 `<bin_in_app> node shim --bin <~/.local/bin/ahub> --config <node.json>` 启动守护进程，使系统只需对 `AhubDaemon.app` 授予一次「完全磁盘访问权限」，后续 `ahub update` 替换 `~/.local/bin/ahub` 时外置盘 TCC 授权持续有效。
   - **升级后优雅排空重载（`SIGHUP` / `node.reload` 哨兵 + Exit Code `42`）**：`ahub node serve` 写明自身 PID 到 `~/.config/ahub/node.pid`（支持 Unix `SIGHUP` 与跨平台 `<config_dir>/node.reload` 哨兵文件）；收到排空信号后立即停止接收新任务，等待当前活跃子进程与已托管审批完成并回传云端终态后，优雅关闭 WebSocket 并以退出码 `42`（`ExitReload`）退出；外层 `ahub node shim` 捕获退出码 `42` 后在 `200ms` 后立即重新拉起磁盘上的新版本 `<bin> node serve`（macOS 原生 `spawn` 继承 `AhubDaemon.app` 进程树与 TCC 权限；若为直连 `LaunchAgent`/`systemd` 则回退由服务管理器按退出重启或 `launchctl kickstart -k` / `systemctl --user restart`）。
   - **远程自更新防自杀保护**：当 `ahub update` 处于远程任务子进程环境（`AHUB_RUN_ID` 非空）触发时，仅向在线 `node.pid` 发送排空信号（Unix 发 `SIGHUP`，Windows 写 `node.reload`），确保当前任务报告完 `done` 再退出重启，严禁在任务执行途中强杀父守护进程。
   - **Linux**：写入 `~/.config/systemd/user/ahub-node.service`（开启 `Restart=always` 与 `loginctl enable-linger` 提示）；`ahub update` 时同样优先发 `SIGHUP` 排空退出或空闲状态下执行 `systemctl --user restart ahub-node.service`。
   - **Windows**：`ahub node service install` 将当前二进制另存为独立监控副本 `ahub-shim.exe` 并生成 `<target_dir 或 config_dir>/ahub-node-runner.cmd`（经 `ahub-shim.exe node shim --bin <ahub.exe> --config <node.json>` 启动，避免监控父进程锁定主 `ahub.exe` 替换路径）；启用 `--activate` 时注册并运行登录触发计划任务 `AhubNodeDaemon`（`schtasks /Create /F /SC ONLOGON /TN "AhubNodeDaemon"`）。`node.pid` 存活探测通过 `tasklist /FI "PID eq <pid>" /FO CSV /NH` 解析进程名与 PID 防止假阳性；`ahub update` 通过写入 `<config_dir>/node.reload` 哨兵触发守护端排空后返回退出码 `42`，由 `ahub-shim.exe` 极速拉起新版 `ahub.exe`。

### 4.4 本地 Agent 原生 Hook 适配矩阵与隐私边界（`ahub native-emit`）

`ahub native-emit` 严格采用官方 Hook / 扩展事件推送机制及显式长耗时阶段里程碑（`event_kind` 支持 `interaction_needed`、`turn_summary` 与 `progress`，其中 `progress` 通过 `--from-hook cli` 或省略 `--from-hook` 并传入 `--kind progress --session-id <sid> --dir "$PWD" --title <text> --summary -` 触发；`--agent` 接受任意符合 `^[a-z0-9][a-z0-9_-]{0,31}$` 的动态 Agent 标识符），**默认关闭（`native_notify.enabled: false`）**，**严禁接入 `PreToolUse` / `PostToolUse` 等高频工具级钩子**，且**严禁扫描全盘会话或无关聊天/凭据文件**；S1 `ACPDriver` 试点**不改动**本节旁路 Hook 协议：

| Agent | 官方接入方式 | 已覆盖事件 | 未覆盖 / 已知限制 |
| --- | --- | --- | --- |
| `claude` | `~/.claude/settings.json`（`Notification`、`Stop` Hook） | `interaction_needed`（`Notification`，自动跳过 `idle_prompt`）、`turn_summary`（`Stop` `last_assistant_message`；自动跳过 `SubagentStop`/`SubagentEnd` 及含 `agent_id`/`subagent_type`/`parent_session_id` 的子代理事件） | 未读外部全盘历史，依赖 Hook 传入 JSON |
| `codebuddy` | `~/.codebuddy/settings.json`（`Notification`、`Stop` Hook 调 `ahub native-emit --from-hook codebuddy`） | `interaction_needed`（`Notification`，自动跳过 `idle_prompt`）、`turn_summary`（`Stop` `last_assistant_message`；自动跳过 `SubagentStop`/`SubagentEnd` 及含 `agent_id`/`subagent_type`/`parent_session_id` 的子代理事件） | 未读外部全盘历史，依赖 Hook 传入 JSON |
| `codex` | `~/.codex/config.toml`（`notify = [...]`） | `turn_summary`（`agent-turn-complete`） | Codex TUI 审批/互动提示不经 `notify` 触发 |
| `agy` | `~/.gemini/config/hooks.json` 或 `.agents/hooks.json`（`Stop` Hook） | `turn_summary`（跳过 `fullyIdle: false`、`exit_plan_mode` 交接、子代理会话——含 `parentConversationId`、`rootConversationId != conversationId` 或转录流满足 `hasSubagentEntry && !hasUserInput && !hasAskQuestion`，**无论宿主 `Stop` Hook 是否向 `lastUserInput` 回填派发指令均一律按 `subagent_session` 跳过**，以及 `~/.config/ahub/agy-desktop-managed.json` 中处于 `active` 或 `60s` 冷却窗内的 `agy-desktop` 受控会话 `managed_by_ahub_desktop`；结合 `executionId` 与 `(lastStep, lineCount)` 构造幂等键防跨回合碰撞；开启 `include_transcript_summary` 时提取末条回复，若末步调用 `ask_question` 则上报 `interaction_needed`） | 仅靠内置弹窗但未落盘至 Transcript 的非工具交互不触发 `Stop`；受控会话超过 `60s` 冷却窗后若在 Desktop 人工续聊将自动恢复原生通知 |
| `pi` | `~/.pi/agent/extensions/ahub-native-notify.ts` 自动加载扩展 | `turn_summary`（`agent_settled`/`agent_end`）、`interaction_needed`（`ui_prompt_start`） | 无 UI 的 headless `-p` 默认跳过防刷屏 |
| `omp` | `~/.omp/agent/extensions/ahub-native-notify.ts` 自动加载扩展（或 `--from-hook omp`） | `turn_summary`（`agent_settled`/`agent_end`）、`interaction_needed`（`tool_approval_requested` / `ui_prompt_start`） | 无 UI 的 headless `-p` 默认跳过防刷屏 |
| `grok` | `~/.grok/hooks/ahub-native-notify.json`（`Notification`、`Stop` 调 `ahub native-emit --from-hook grok`） | `interaction_needed`（`Notification`，自动跳过 `idle_prompt` 与 `task_complete`）、`turn_summary`（`Stop`，跳过 `stop_hook_active` 与 `SubagentStop`/子代理字段） | 依赖 Grok Hook 传入 `cwd`/`last_assistant_message` |

`ahub native-emit` 强制执行以下安全与幂等边界：

1. **凭证隔离**：除命令行显式传入 `--url` / `--token` 外，固定只读取 `node.json` 中的 `hub_url` 与 `token`，忽略环境变量 `AHUB_URL`、`AHUB_TOKEN` 与客户端 `credentials` 文件。
2. **目录白名单回退与先校验后读盘**：`native_notify.allowed_roots` 为空时默认回退复用 `node.json` 的 `project_roots`（两者均为空时 Fail-Closed 跳过）；**必须在工作区白名单校验通过之后**才允许打开读取 `agy` 的 `transcriptPath`，禁止对未授权路径触发磁盘读取。支持可选 `native_notify.events` 在节点出网前过滤 `event_kind`（留空则不过滤）。
3. **大体积 Transcript 流式读取与子代理无条件拦截（[RFC-0004](rfcs/RFC-0004-ablation-driven-simplification.md) Wave A0）**：扫描 `agy` 的 `transcriptPath` 时采用流式 `bufio.Reader` 逐行读取并跳过超过 `4 MB` 的超长非目标行；只要转录流确认 `hasSubagentEntry == true`、`hasUserInput == false` 且 `hasAskQuestion == false`，**严禁附加 `payload.LastUserInput == ""` 前置判空条件**（防止宿主 `Stop` Hook 将父代理任务提示词填入 `lastUserInput` 引发过滤短路及跨会话冷却穿透），立即作为 `subagent_session` 静默跳过。
4. **无单调轮次 ID Hook 的幂等键**：对于缺乏原生单调轮次 ID 的 Hook（如 `claude` `Notification` 重复审批通知，或未传有效/唯一 `executionId` 的 `agy` `Stop`），在未显式指定 `--event-id` 时将 `executionId`、Transcript 末尾 `step_index`/行号或短时间粒度桶纳入 `event_id` 哈希维度，避免同会话重复审批、跨回合同 `executionNum` 碰撞或第 2 轮起总结通知被 `(node_id, event_id)` 去重静默丢弃。
5. **出站前脱敏、长度有界与多渠道扇出**：上报前在节点本地对 `title`（上限 `200` 字符）与 `summary`（上限 `4000` 字符）执行 `redact.Text` 脱敏；云端 `POST /api/v1/nodes/:id/native-events` 执行二次脱敏落库后，在 `notification_deliveries` 按匹配的 `notification_routes` 规则（Bark / Discord / Bot Webhook）与 `web_push_subscriptions` 多渠道扇出并独立入队，外层 `notify_status` 聚合为 `none | queued | sent | partial | failed | skipped`。

## 5. 配套 `SKILL.md` 单一事实源与渐进披露契约

本仓库以 [skills/ahub/SKILL.md](../skills/ahub/SKILL.md) 及同目录下的按需参考文档 `skills/ahub/references/coordination-and-dag.md` 作为配套 Agent Skill 的**唯一权威事实源（Single Source of Truth）**；本节不再复制其全文，避免规格文档与内嵌 Skill 发生双写漂移（[RFC-0003](rfcs/RFC-0003-architecture-consolidation.md) §4.5.3、[RFC-0004](rfcs/RFC-0004-ablation-driven-simplification.md) §3.4）。

- **双层渐进披露（Wave A3）**：
  - 核心主文件 [skills/ahub/SKILL.md](../skills/ahub/SKILL.md) 仅保留日常高频主干契约（`nodes`、`run`、`wait`、`result`、`resolve`、`cancel`、`runs`、`threads`、`activity`、`native-emit`、`-` 标准输入防截断、防轮询与 `AHUB_DEPTH` 防递归铁律）及末尾紧凑进阶能力路由索引，**文件体积硬上限收紧为 `<= 2,500 B`（约 `<= 625 tokens`）**。
  - 低频扩展规格（跨机协同板 `ahub board`、批量 DAG `ahub plan` / `ahub retry`、`--after` / `--in` / `--topic` / `--as` 以及 `--label` / `--result-schema` / `AHUB_RESULT_FILE`）下沉至 `skills/ahub/references/coordination-and-dag.md`（体积上限 `<= 3,000 B`），仅当调用方任务确需上述扩展原语时按需读取。
- **编译内嵌与分发入口**：`skills/ahub/SKILL.md` 与 `skills/ahub/references/*.md` 在 Go 编译期通过 `go:embed` 静态内嵌至 `ahub` 单二进制，并由控制面与 CLI 同步对外分发：
  - 本地终端与 Agent 安装：`ahub skill print`（输出核心 `SKILL.md` 原文）或 `ahub skill install [--dir <path>]`（默认写入 `~/.agents/skills/ahub/SKILL.md` 与 `~/.agents/skills/ahub/references/coordination-and-dag.md`）；
  - 云端公开获取：`GET /skill/SKILL.md` 与白名单只读路由 `GET /skill/references/:name`（`text/markdown; charset=utf-8`）。
- **体积与编排税硬门禁**：受 Plane 2 编排 Token 开销契约约束（见 [07-eval-framework.md](07-eval-framework.md) §3.4），核心 `skills/ahub/SKILL.md` 必须满足 `<= 2,500 B`，且即便加载 `references/coordination-and-dag.md` 的进阶场景，总编排开销仍须满足 `Orchestration Token Tax < 2,500 tokens`（`< 10,000 B`）。任何新增或修改 CLI 子命令、参数或退出码语义的变更，须直接更新对应事实源文件并复核体积上限，不得在本节维护第二份副本。
