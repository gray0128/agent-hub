# Antigravity Desktop Sidecar 桥接实机技术验证报告

- **验证日期**：2026-12-09
- **关联目标**：评估通过 Antigravity Desktop App 官方 Sidecar + `ConversationService` / `agentapi` 通道，将 `ahub` 下发任务原生落入对应 `workdir` 的 Desktop Project 侧边栏之可行性与边界条件。
- **验证环境**：macOS arm64、Antigravity Desktop App `2.39.0`（`ANTIGRAVITY_LS_VERSION = hub-2.39.0`）、内置 Node.js `v24.22.0`
- **脱敏与清理声明**：所有 `ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_SIDECAR_UI_TOKEN` 仅在内存中校验存在性与长度，未写入标准输出、日志或本文档；所有临时 Sidecar 配置、探针会话与自动生成的临时 Project 文件均已清理并核验归零。

---

## 1. 验证结论总览

| 探针编号 | 验证目标 | 结果 | 关键实测结论与架构校准项 |
| --- | --- | --- | --- |
| **Probe 1** | 无 Web UI 纯后台 Sidecar 热加载与官方凭据注入 | **通过** | Antigravity Desktop App `2.39.0` 支持热加载新启用的纯后台 `command` Sidecar（`< 1s` 拉起），无需 `has_web_ui: true` 即可自动注入 `ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_AGENTAPI_EXE` 与 `ANTIGRAVITY_APP_DATA_DIR`；注意若 `config.json` 未为 Sidecar 预设 `projectId`，Desktop App 会在 `~/.gemini/config/projects/` 自动创建一个 Sidecar 专属空项目文件 |
| **Probe 2** | `CreateConversation` 与 `agentapi new-conversation` 动态绑定 `projectId` 及模型 ID 接受度 | **通过** | 显式传 `projectId` 均精确写入目标 Project 并出现在 `ListConversations(projectId)` 结果中；实测 `gemini-4-neon-low` 与 `gemini-4-hydrogen-low` 均被精确采用（未回退 `flash`），`flash` 解析为 `gemini-4-hydrogen-tiered-high`；`agentapi new-conversation` CLI 约 `81 ms` 返回且 JSON 外层包有一层 `response.newConversation` |
| **Probe 3** | `agentapi send-message --as-user` 多轮续聊与状态切换时序 | **通过** | 可直接续聊 `CreateConversation` 创建的会话；调用返回后首轮轮询（`t = 0 ms`）即观测到 `RUN_STATE_RUNNING`，`153 ms` 落盘 `USER_INPUT`，`2,770 ms` 落盘 `PLANNER_RESPONSE:DONE`，`4,939 ms` 才由 `RUN_STATE_RUNNING` 切回 `RUN_STATE_IDLE` |
| **Probe 4** | `ask_question` 交互暂停期间的 `runState`、`transcript.jsonl` 结构与删除清理 | **通过** | 等待人工回答期间 `GetConversation.state.runState` 保持 `RUN_STATE_RUNNING`（不会转为 `IDLE`），同时 `transcript.jsonl` 已落盘 `PLANNER_RESPONSE:DONE` + `tool_calls: [{ name: "ask_question" }]`；暂停态下 `DeleteConversation` 返回 HTTP `200` 且后续 `GetConversation` 返回 `404 not_found` |

---

## 2. 分项一手证据

### 2.1 Probe 1：纯后台 Sidecar 环境变量与连通性

在 `~/.gemini/config/sidecars/<probe-id>/sidecar.json` 配置仅包含 `"command": "node"`、`"args": ["probe.mjs"]`、`"restart_policy": "never"`（不声明 `has_web_ui`，且不在 `~/.gemini/config/config.json` 中预先填写 `projectId`）后，Desktop App 热加载拉起进程，注入环境如下：

| 环境变量 | 是否注入 | 实测值 / 脱敏特征 | 说明 |
| --- | --- | --- | --- |
| `ANTIGRAVITY_LS_ADDRESS` | 是 | `localhost:<port>` | `ConversationService` HTTP+JSON 地址 |
| `ANTIGRAVITY_CSRF_TOKEN` | 是 | 32 字符非空令牌 | 请求头 `x-antigravity-csrf-token` 凭据 |
| `ANTIGRAVITY_AGENTAPI_EXE` | 是 | `/Applications/Antigravity.app/Contents/Resources/bin/language_server` | `agentapi` 子命令直连二进制 |
| `ANTIGRAVITY_APP_DATA_DIR` | 是 | `~/.gemini/antigravity` | Desktop 会话与 `brain/` 数据根目录 |
| `JETSKI_APP_DATA_DIR` | 是 | `antigravity` | 宿主数据目录标识 |
| `ANTIGRAVITY_EXECUTABLE_DATA_DIR` | 是 | `~/.gemini/antigravity/sidecar_data/<probe-id>/data` | Sidecar 持久化数据目录 |
| `ANTIGRAVITY_NODE_PATH` | 是 | `~/Library/Application Support/Antigravity/bin/agy-node` | 内置 Node 运行时路径 |
| `ANTIGRAVITY_PROJECT_ID` | 是 | 自动生成的 UUID | 若 `config.json` 未绑定 `projectId`，Desktop 会新建带 `"sidecar": {"sidecarId": "<probe-id>"}` 的项目文件 |
| `ANTIGRAVITY_SIDECAR_WEB_PORT` | 是 | 本地端口 | 即使未设 `has_web_ui: true` 亦会分配 |
| `ANTIGRAVITY_SIDECAR_UI_TOKEN` | 是 | 32 字符非空令牌 | Sidecar UI 鉴权令牌 |

实测连通性：
- `POST http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/ListConversations`（`{"pageSize": 1}`）返回 HTTP `200`。
- `~/.gemini/antigravity/bin/agentapi` 与 `ANTIGRAVITY_AGENTAPI_EXE` 均可直接调用。

---

### 2.2 Probe 2：`projectId` 动态绑定与模型 ID 实测

以目标项目（对应本地工作区目录 `~/workspace/demo` 绑定的已有 Project UUID）连续发起 4 次创建测试，随后轮询 `GetConversation` 并读取 `~/.gemini/antigravity/brain/<conversation_id>/.system_generated/logs/transcript.jsonl`：

| 子项 | 创建方式与请求参数 | `projectId` 绑定结果 | `transcript.jsonl` 实际运行模型 | 耗时 | 实测输出与 Token |
| --- | --- | --- | --- | --- | --- |
| `P2.1` | `CreateConversation` (`model: "gemini-4-neon-low"`) | 命中目标 UUID，`ListConversations` 可见 | `gemini-4-neon-low` | `9,570 ms` | `SPIKE_OK_1`（`in: 32618, out: 36`） |
| `P2.2` | `CreateConversation` (`model: "gemini-4-hydrogen-low"`) | 命中目标 UUID，`ListConversations` 可见 | `gemini-4-hydrogen-low` | `7,300 ms` | `SPIKE_OK_1`（`in: 33328, out: 47`） |
| `P2.3` | `CreateConversation` (`model: "flash"`) | 命中目标 UUID，`ListConversations` 可见 | `gemini-4-hydrogen-tiered-high` | `6,911 ms` | `SPIKE_OK_1`（`in: 33348, out: 53`） |
| `P2.4` | `agentapi new-conversation --model=gemini-4-neon-low`（通过子进程 `env.ANTIGRAVITY_PROJECT_ID` 覆写） | 命中目标 UUID | `gemini-4-neon-low` | CLI 返回 `81 ms`，执行完 `~5.7 s` | `SPIKE_OK_AGENTAPI`（`in: 36388, out: 54`） |

关键细节记录：
1. **CLI 输出结构**：`agentapi new-conversation` 返回 JSON 为 `{"response":{"newConversation":{"prompt":"...","conversationId":"..."}}}`，解析会话 ID 时需读取 `response.newConversation.conversationId`（不能直接取顶层 `newConversation`）。
2. **模型档位精确传递**：传入具体模型 ID（`gemini-4-neon-low`、`gemini-4-hydrogen-low`）时，`transcript.jsonl` 的 `PLANNER_RESPONSE.model` 与请求完全一致，未触发默认回退 `flash`。
3. **全局 Hooks 生效**：由 Desktop App 拉起的会话自动加载全局 `SessionStart` Hooks，首轮会在 `step_index = 1, 2` 注入 `SYSTEM_MESSAGE`。

---

### 2.3 Probe 3：`agentapi send-message --as-user` 多轮续聊时间线

对 `P2.1` 已完成会话（基线：`runState = "RUN_STATE_IDLE"`、`stepCount = 4`、`maxStepIndex = 3`）执行 `agentapi send-message --as-user --model=gemini-4-neon-low <id> "..."`，命令 `68 ms` 返回 exit `0`（输出 `{"response":{"sendMessage":{"recipientId":"...","content":"..."}}}`）。随后每 `150 ms` 轮询一次状态：

| 相对耗时 | `GetConversation.state.runState` | `updateTime` 变化 | `transcript.jsonl` 新增步骤 |
| --- | --- | --- | --- |
| `0 ms` | `RUN_STATE_RUNNING` | `false` | `[]` |
| `153 ms` | `RUN_STATE_RUNNING` | `true` | `4:USER_INPUT:DONE` |
| `2,770 ms` | `RUN_STATE_RUNNING` | `true` | `4:USER_INPUT:DONE`, `5:PLANNER_RESPONSE:DONE`（`SPIKE_OK_2`，`model: "gemini-4-neon-low"`） |
| `4,939 ms` | `RUN_STATE_IDLE` | `true` | 同上（收敛完成） |

工程结论：
1. `CreateConversation` 创建的会话可直接用 `agentapi send-message --as-user` 续聊，无需全部改用 `agentapi new-conversation`。
2. `PLANNER_RESPONSE:DONE` 落盘时刻（`2,770 ms`）比 `runState` 切回 `RUN_STATE_IDLE`（`4,939 ms`）早约 `2.17 s`；后续轮询器应将「观测到新增 `PLANNER_RESPONSE:DONE` 且内容非空，**且** `runState === "RUN_STATE_IDLE"`（或出现运行期工具交互）」作为回合结束条件，避免漏掉尾部状态同步或误判提前结束。

---

### 2.4 Probe 4：`ask_question` 交互阻塞状态与清理能力

向测试会话发送指令要求立即调用 `ask_question` 后，连续 3 次轮询（`t = 4,043 ms`、`4,549 ms`、`5,055 ms`）观测到一致状态：

1. `GetConversation.state.runState` 稳定维持 **`"RUN_STATE_RUNNING"`**，不会变成 `"RUN_STATE_IDLE"`。
2. `transcript.jsonl` 最后一步（`step_index: 3`）已落盘：
   ```json
   {
     "step_index": 3,
     "source": "MODEL",
     "type": "PLANNER_RESPONSE",
     "status": "DONE",
     "model": "gemini-4-hydrogen-tiered-high",
     "tool_calls": [{ "name": "ask_question", "keys": ["name", "args"] }]
   }
   ```
   且无正文 `content` 字段。
3. 在会话仍处于 `ask_question` 阻塞态时调用 `ConversationService/DeleteConversation`，返回 HTTP `200`，再次调用 `GetConversation` 返回 HTTP `404`（`code: "not_found"`）。

---

## 3. 架构校准与后续建议（供正式立项决策）

1. **核心前提已全部验证成立**：可通过「纯后台 Antigravity Sidecar + 本机 `0600` UDS + 极薄 ACP 垫片（注册为可选 Agent `agy-desktop`）」把 `ahub` 下发任务原生落入对应 `workdir` 的 Desktop Project 侧边栏，且支持 `agy models` 对应的模型/档位、多轮续聊与实时正文/工具流提取。
2. **基于实证校准的 4 项必须纳入设计的要求**：
   - **必须解析 `transcript.jsonl` 判断阻塞态**：因 `ask_question`（以及可能的交互审批）暂停时 `runState` 仍为 `RUN_STATE_RUNNING`，ACP 垫片不能只盯 `GetConversation`，必须在轮询中增量读取 `transcript.jsonl` 尾部；一旦发现未结束的 `ask_question` 等阻塞工具，立即向 `ahub` 发射状态/提示事件（注意目前无法由外部通过 API 替用户回答 `ask_question`，应提示用户前往 Desktop App 交互处理）。
   - **防止 Sidecar 空项目污染**：首次安装 Sidecar 应在 `~/.gemini/config/config.json` 中显式指定一个既有 `projectId`（或清理自动生成的 Sidecar 项目），避免在 Desktop 侧边栏多出一个空 Sidecar Project。
   - **处理好 `native-emit` 双重推送**：因 Desktop 拉起的会话不含 `AHUB_RUN_ID` 环境变量，全局 `Stop` Hook 会触发 `ahub native-emit --from-hook agy`，正式落地时必须在 `internal/cli/native_emit.go` 增加受控 `conversation_id` 登记表跳过通知。
   - **显式声明能力边界**：保留 `agy`（`agy acp`）作为主力可控/可强杀/支持沙箱的运行器；将 `agy-desktop` 定位为「面向桌面端审阅 Artifacts 与人工接管」的补充型 Agent（在文档中写明 `best-effort` 取消不强杀桌面进程、权限遵循 Desktop Project 配置而非 per-run sandbox）。
