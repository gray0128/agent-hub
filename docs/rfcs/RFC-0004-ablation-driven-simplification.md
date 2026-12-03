# RFC-0004：第一性原理消融驱动的噪声治理、首屏重心复位与扩展域冻结门禁

- **状态**：`Implemented (Wave A0–A3); Gate B1 Active until 2027-01-02`（Wave A0/A2/A3/A1 本地实施与三平面门禁全部闭环；Gate B1 冻结纪律持续生效至 `2027-01-02` 实证复盘）
- **来源审查报告**：[2026-12-03-first-principles-ablation-study.md](../../reviews/resolved/2026-12-03-first-principles-ablation-study.md)（`REV-20261203-ABLATION`）
- **创建日期**：2026-12-03
- **前置基线**：`v0.4.0`（[RFC-0003](RFC-0003-architecture-consolidation.md) Wave 0–4 + 评测防自欺底座 Wave E0–E3，D1 迁移链 `0001`–`0014`）
- **同步受控契约**：[01-architecture.md](../01-architecture.md)、[02-data-and-state-contracts.md](../02-data-and-state-contracts.md)、[03-api-and-ws-protocol.md](../03-api-and-ws-protocol.md)、[04-ahub-cli-and-node-daemon.md](../04-ahub-cli-and-node-daemon.md)、[05-web-frontend-spec.md](../05-web-frontend-spec.md)、[06-roadmap-and-verification.md](../06-roadmap-and-verification.md)、[07-eval-framework.md](../07-eval-framework.md)

---

## 1. 背景与第一性原理实证依据

基于 `HEAD 4f86844` 执行的全仓公理化分解、连续 20 天生产 D1 只读效用统计、三平面构建体积裁剪、8 组承重机制（`M1`–`M8`）受控破坏实验、评测底座变异逃逸探针以及生产控制台真机页面巡检（`L-01`–`L-06`），确认当前架构呈现显著的「底层脊柱刚性、上层表面失衡」特征：

1. **最小不可约内核（$K_0$）具备严格物理必要性**：围绕跨 NAT 状态局部性与非幂等本地子进程并发安全构建的 8 组底层机制（`NodeHub` Durable Object `hub.wake` 唤醒、`/ws/node` 握手强制 `claim` 补领、D1 同 `(node_id, workdir)` CAS 互斥锁、Cron 过期租约回收、跨机 `max_depth` 与祖先目录环拦截、`ahub native-emit` 的 `AHUB_RUN_ID` 防重入门禁、Unix `-pgid` / Windows Job Object 整组强杀与最小环境变量白名单、按 `delivery_id` 独立入队与 `60 s`/`300 s` 原生通知静默冷却），任一消融均在真机闭环中触发确定性延迟恶化（`53 ms -> 990 ms`）、断线永久饥饿、同目录多进程并发写冲突、孙进程孤儿残留、凭据外泄或通知风暴。
2. **上层业务子系统效用极端分化**：20 天生产实证中，真实日常价值集中于「本地原生活动归集与通知路由」（`native_events` 连续 16 天活跃，贡献全站 `95.8%` 的通知投递）与「单机根级受控任务派发」（`runs` `100%` 为 `depth = 0`）；而 [RFC-0001](RFC-0001-coordination-primitives.md) 引入的跨机协同板与看板（`S1`）、云端 DAG 计划与定时重试（`S2`）、`2,093` 行受限 JSON Schema 子集结果校验器（`S3`）在发布演练日后连续 10 天自然业务增量为 `0`，却占据至少 `38.7%` 的 Worker 打包体积（`680.1 kB -> 417.1 kB`）与 `20.6%` 的 Web 总构建体积（`1,099.6 kB -> 873.4 kB`）。
3. **真机界面与采集链路暴露四类高频损耗**：
   - **原生活动 `60.8%` 子代理逃逸污染（`L-03`）**：`internal/cli/native_emit.go` 对 `agy` 转录流的子代理过滤额外要求 `payload.LastUserInput == ""`，被宿主 `Stop` Hook 回填父代理派发提示词直接短路，且每次子代理生成独立 `native_session_id` 击穿 `300 s` 会话冷却器，导致 Web 可见原生会话组中 `60.8%`（全库 `30.7%`）为子代理噪声。
   - **Web 首屏入口与 API 预取 `98.8%` 倒挂（`L-01` / `L-02`）**：默认落入零日常流量的 `协同板`（且默认跨频道聚合态下看板拖拽禁用），首屏并发触发 13 个请求解码 `477.9 kB` JSON，其中 `98.8%`（`472.1 kB`）服务于未展示的 `native-events`、`runs` 与 `nodes`；`待决收件箱` 空态占据全屏 `98%` 留白，而最高频的 `原生活动` 深埋于三级导航。
   - **跨栏同屏复读、视口浪费与 Markdown 自跳转缺陷（`L-04` / `L-05` / `L-06`）**：浏览 `原生活动` 时右侧常驻无关受控 `Run` 的空 `InspectorPane`（占用约 `28%` 桌面宽度）；左栏「节点」默认展开全部工作目录胶囊（生产实测 `165` 个）；协同板右栏逐字重复同屏时间线交接正文；全站 `.ahub-markdown` 未拦截 `file://` 链接导致清洗后渲染为 `<a href="">` 触发根域名自跳转，系统交接摘要硬截断切碎尾部 Markdown 链接；原生活动默认仅归档不外发时展示伪异常文案 `跳过原因: NO_MATCHING_CHANNELS`；常驻旧标签页缺乏前端静态包版本落后提示。
   - **`Tier 0` 快速门禁存在两处逃逸盲区与调用方 Skill 税偏高**：删除守护端 `hub.wake` 分支（`M1`）或握手后 `claim` 补领（`M2`）时 `internal/daemon` 单元测试仍全绿通过；`-pgid` 强杀孙进程在 `Tier 0` 仅靠试点用例 `acp_driver_test.go` 间接覆盖；`skills/ahub/SKILL.md` 达 `4,431 B`（约 `1,107 tokens`），其中 `42%` 篇幅为低频 `board` / `plan` / `--result-schema` 细则。

---

## 2. 决策总览矩阵

本 RFC 将 `REV-20261203-ABLATION` 的五项建议（`A0`、`A1`、`A2`、`A3`、`B1`）全部转化为正式工程契约：其中 **Wave A0–A3** 为零 D1 表迁移、零对外 JSON Schema 破坏的立即收敛项；**Gate B1** 为即日起生效的扩展域范围冻结纪律与 `2027-01-02` 实证退场门禁。

| 决策编号 | 治理主题 | 核心契约变更 | D1 / Wire Schema 变更 | 量化目标与验收指标 |
| --- | --- | --- | --- | --- |
| **Wave A0** | 真机高频缺陷与噪声止血 | 修正 `ahub native-emit` `agy` 子代理过滤短路；Web Markdown `file://`/空 `href` 降级为内联代码且交接截断保护链接边界；静默处理默认归档 `NO_MATCHING_CHANNELS`；补充前端构建版本漂移轻提示 | 无 | `agy` 无人工输入子代理会话拦截率 `100%`；`.ahub-markdown a[href=""]` 与 `a[href^="file:"]` 数量 `== 0`；默认仅归档事件零伪报错横幅 |
| **Wave A1** | Web 信息架构复位与按需水合 | 默认工作区由 `board` 切回 `runs`（支持直达「受控会话」与「原生活动」）；`BoardWorkspace` 及看板拖拽懒加载且 `/api/v1/board/*` 按需拉取；`PendingInbox` 收敛为顶栏按需抽屉/弹层（保留 `?workspace=inbox` 深链）；`原生活动` 态自动收起无关受控右栏、节点目录默认折叠、单节点零依赖弱化 `委派拓扑`、协同板右栏去重 | 无（保留全部 URL 深链与关键 `data-testid`） | 到达高频执行/原生活动视图的关键路径 JS 净减 `>= 100 kB`；首屏零 `/api/v1/board/*` 盲目预取；`原生活动` 阅读态横向可用宽度提升约 `28%` |
| **Wave A2** | `Tier 0` 逃逸单测补齐与 CLI 解耦 | `internal/daemon` 新增本地回环 WS 握手补领（`M2`）与 `hub.wake` 认领（`M1`）单测；`internal/runner` 新增独立 `procgroup_test.go`（`M7a`）；抽离 `internal/cli/flags.go` 消除核心命令对 `board.go`/`plan.go` 的反向文件耦合 | 无 | 注入 `M1`、`M2`、`M7a` 变异时 `make eval-fast`（`< 10 s`）均确定性非零拦截 |
| **Wave A3** | `SKILL.md` 渐进披露分层 | 主文件 `skills/ahub/SKILL.md` 压至 `<= 2,500 B`（聚焦高频受控派发与原生事件核心契约），低频 `board` / `plan` / `retry` / `--result-schema` 细则下沉至 `skills/ahub/references/coordination-and-dag.md`，由 `go:embed`、`ahub skill install` 与 `/skill/*` 同步分发 | 新增公开只读 `GET /skill/references/:name` | 常驻 `SKILL.md` 体积由 `4,431 B` 降至 `<= 2,500 B`（常驻编排上下文税下降 `>= 43%`），`E-01`–`E-15` 契约全绿 |
| **Gate B1** | 扩展域冻结与 30 天留存裁决 | 即日起冻结 `S1`（`Board`）、`S2`（`Plans/DAG`）、`S3`（`Result Schema`）功能扩张并维持 `ACPDriver` 单试点边界；标记 `runs.artifact_r2_key` 与 `runs.remote_control_url` 为已弃用零写入列；设立 `2027-01-02` 生产实证留存门禁 | 冻结期无迁移；退场期走 `Eval-Break-Glass` 独立提案 | 冻结期内上述三域新增列/端点/视图数 `== 0`；`2027-01-02` 按自然非测试业务记录 `< 5` 条阈值裁决退场 |

---

## 3. 分项正式规格

### 3.1 Wave A0：真机高频噪声止血与渲染缺陷修复

#### 3.1.1 `ahub native-emit` 对 `agy` 子代理会话的无条件轨迹判定

更新 [04-ahub-cli-and-node-daemon.md](../04-ahub-cli-and-node-daemon.md) §4.4 中 `agy` `Stop` Hook 的子代理识别契约：

- **根因**：`agy` 在派生子代理（如 `research`、`browser`、`self` 子会话）时，子代理独立会话的 Transcript 包含子代理启动记录（`hasSubagentEntry == true`）且不包含真实终端用户输入步骤（`hasUserInput == false`），但宿主触发 `Stop` Hook 传入的 JSON 载荷会将父代理下发的任务指令填入 `lastUserInput`。因此旧版以 `strings.TrimSpace(payload.LastUserInput) == ""` 作为前置条件会被 `100%` 短路绕过。
- **新契约**：当 `agy` Hook 载荷已显式携带子代理血统字段（`parentConversationId != ""` 或 `rootConversationId != "" && rootConversationId != conversationId`），**或者**白名单校验后流式扫描 `transcriptPath` 判定 `tail.hasSubagentEntry && !tail.hasUserInput && !tail.hasAskQuestion` 时，**无论 `payload.LastUserInput` 是否非空**，`ahub native-emit` 必须立即返回跳过状态（`skipped: true, reason: "subagent_session"`），绝不向 `POST /api/v1/nodes/:id/native-events` 发起上报。
- **互动透传例外保留**：若子代理末尾步骤显式调用了 `ask_question` 阻塞等待人工输入（`tail.hasAskQuestion == true`），仍允许按 `interaction_needed` 上报，确保真实阻塞提问不被误吞。

#### 3.1.2 Web Markdown `file://` 本地协议降级与链接感知摘要截断

更新 [05-web-frontend-spec.md](../05-web-frontend-spec.md) §1.2 / §2.3 与 [03-api-and-ws-protocol.md](../03-api-and-ws-protocol.md) §2.7：

1. **Web Markdown 链接安全降级（`apps/web/src/components/workbench/markdown-components.tsx`）**：
   - 统一自定义 `MARKDOWN_COMPONENTS.a` 渲染器，对齐 `v0.3.1` Discord 出站清洗契约：当原始 `href` 缺失、为空串 `""`、以 `file://`（不区分大小写）开头，或不属于允许外跳的显式安全协议（`http:`、`https:`、`mailto:`，以及页内锚点 `#` 或站内相对查询 `/?...`）时，**严禁渲染 `<a>` 标签**，必须降级渲染为不可点击的行内等宽代码标签 `<code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em] text-foreground">{children}</code>`（若同时可提取本地路径 basename 或保留原链接文本 `children`，优先展示可读 `children` 文本）。
   - 合法外部 `http:` / `https:` 链接统一附加 `target="_blank" rel="noopener noreferrer"`，防止在单页控制台内原地覆盖跳转。
2. **Markdown 链接边界感知截断（控制面摘要与 `postSystemRunHandoffToBoard`）**：
   - 控制面生成 `runs.summary`、通知预览及 `postSystemRunHandoffToBoard` 系统交接正文截断时，必须先将代码块外的 `[label](file://...)` 归一化为行内代码 `` `label` ``，并在执行字符长度上限裁剪时回退避开未闭合的 `[...](...)` 或行内反引号区间，严禁产出半截残缺语法（如 `[report.md](f...`）。

#### 3.1.3 原生活动默认静默归档去警报化与前端版本漂移提示

更新 [05-web-frontend-spec.md](../05-web-frontend-spec.md) §3.1 / §5 / §6 与 [03-api-and-ws-protocol.md](../03-api-and-ws-protocol.md) §2.4 / §5.1：

1. **静默归档常态展示契约**：自 `0011` 与 `0013` 迁移起，本地原生活动在未命中特定路由规则或浏览器订阅时的预期默认行为即是「仅静默归集至任务中心，不触发外发打断」（落盘为 `notify_status = "skipped"`, `notify_error = "NO_MATCHING_CHANNELS"`）。`NativeActivityPane` 主时间线卡片遇到 `notify_status === "skipped" && notify_error === "NO_MATCHING_CHANNELS"` 时，**严禁渲染整行警告/提示条 `跳过原因: NO_MATCHING_CHANNELS`**，保持卡片干净；仅在用户主动点开单条事件的「投递明细」诊断视图时以中性说明文字「未匹配外发路由（仅归档）」呈现。对于 `SUPERSEDED_BY_NEWER_TURN`、`SESSION_COOLDOWN_ACTIVE` 等真实防抖/冷却跳过，或 `notify_status === "failed" | "partial"` 的投递异常，保持显式诊断展示不变。
2. **常驻标签页前端构建版本漂移提示**：Vite 构建注入静态常量 `__AHUB_WEB_VERSION__`（取根 `package.json` 或发布版本号）；`useHubSession` 在首次认证成功及浏览器标签页从后台恢复可见（`visibilitychange -> visible`，节流间隔 `>= 10 分钟`）时经 `apiClient` 低频读取公开端点 `GET /dl/version.json`：若远端 `version` 非空、非 `"dev"` 且与当前页面运行构建版本不一致，在顶栏渲染非阻塞单行更新提示条（含「刷新加载新版本」按钮调用 `window.location.reload()`），消除长驻数天未刷新的旧标签页静默滞留问题。

---

### 3.2 Wave A1：Web 信息架构重心复位、按需水合与跨栏去重

更新 [05-web-frontend-spec.md](../05-web-frontend-spec.md) §3、§4、§5：

1. **首屏默认工作区反转（`Execution & Activity-First`）**：
   - `WorkbenchState.workspaceMode` 初始默认值由 `"board"` 调整为 `"runs"`（即打开 `https://ahub.bobocai.win/` 无 URL 查询参数时直接进入高频控制台主工作区）。
   - 顶栏一级工作区导航调整为以高频研发流为核心：「`执行台`」（`runs`，默认激活，左栏承载「受控会话」「原生活动」「节点」；同时顶栏保留 `admin` 可见的「`原生活动`」一键直达入口，文案由易歧义的 `互动 N` 明确为 `原生活动` 并在 `openInteractionCount > 0` 时附琥珀色 `tabular-nums` 待处理角标）与按需进入的「`协同板`」（`board`）。
   - **代码分割反转**：`RunsWorkspace` 作为默认首屏直出或首帧优先水合模块；`BoardWorkspace`、`BoardKanbanView` 及其专属看板列拖拽排序逻辑全部经 `apps/web/src/lib/lazy-views.ts` 异步按需加载（认证后空闲态可低优后台预取，绝不阻塞首屏交互）。
2. **首屏 API 按需水合对齐（消除 `98.8%` 跨工作区盲目预取）**：
   - 首屏进入 `runs` 时，`useHubSession` 仅请求当前工作区必需的认证与核心运行快照（`GET /api/v1/auth/me`、`/ws/stream` 实时快照及当前激活子视图所需列表）；**严禁在首屏未进入 `board` 且未打开待决抽屉时并发请求 `GET /api/v1/board/channels` 与 `GET /api/v1/board/topics`**（顶栏待决角标中的协同板未答复提问数直接读取 `/ws/stream` `snapshot.open_board_question_count`）。
   - 当用户切换至 `workspaceMode === "board"`、展开待决抽屉且存在 `openBoardQuestionCount > 0`，或通过 `?workspace=board` / `?topic=` 深链进入时，再按需触发协同板数据水合。
   - 受控任务完整正文 `GET /api/v1/runs/:id?view=full` 与过程事件 `GET /api/v1/runs/:id/events` 仅在当前实际渲染 `ConversationPane`（即 `workspaceMode === "runs" && leftTab !== "native"`）且选中目标 `Run` 时按需拉取，禁止在后台不可见态自动预拉取大体积历史全文。
3. **`待决收件箱`（`PendingInbox`）由常驻全屏页签收敛为顶栏按需抽屉/视图**：
   - 移除顶栏常驻占满全屏 `98%` 留白的独立一级空白页签；改为顶栏右侧/中部紧凑「`待决`」触发按钮（合并计数 `totalPending = openBoardQuestionCount + needsApprovalRunCount + openInteractionCount`，计数 `> 0` 时高亮琥珀色 `tabular-nums` 徽标，计数 `== 0` 时保持低调次级样式）。
   - 点击「`待决`」按钮打开响应式侧边抽屉（`Sheet`）承载 `PendingInbox` Master-Detail 处理流（保留全部键盘快捷键 `J`/`K`/`1`–`4`/`Enter`/`Esc` 与就地作答/放行/确认能力）；同时保留 URL 深链 `/?workspace=inbox&source=...&id=...` 完整兼容（命中该深链时自动展开待决视图或渲染等效 `PendingInbox` 容器，确保既有 Web Push / Discord Link Button 深链零失效）。
4. **三处跨栏同屏去重与视口释放**：
   - **`原生活动` 态右栏自动避让**：在 `RunsWorkspace` 桌面端布局中，当 `leftTab === "native"` 时默认收起右侧受控 `Run` 专属 `InspectorPane`，将原占约 `28%` 的右栏宽度完整归还给 `NativeActivityPane` 阅读流；仅当管理员在某条原生事件上点击查看「投递明细」或主动展开「节点控制」时才按需展开右栏对应标签页（切回 `leftTab === "threads"` 时自动恢复三栏受控检视布局）。
   - **左栏「节点」目录树默认折叠**：`FleetThreadsPane` 切换至「节点」（`fleet-tab-nodes`）时，各节点卡片默认折叠其下属工作目录胶囊列表（仅展示在线状态、并发槽位、可用 Agent 与 `N 个工作区` `tabular-nums` 折叠摘要按钮，支持按单节点展开或顶部一键展开/搜索过滤），消除首开直接平铺上百个目录胶囊及与右栏 Tab 4「节点控制」的重复列表堆叠。
   - **单节点零依赖 `委派拓扑` 静默化与协同板右栏去重**：右栏 `InspectorPane` 严格保留 5 个标签页 DOM 顺序（`events` -> `queue` -> `lineage` -> `control` -> `deliveries`）；当选中任务处于根级无拓扑态（`depth === 0`、无父子衍生任务、`plan_id === null`、`depends_on_run_ids.length === 0` 且无下游依赖任务）时，Tab 3 `lineage` 仅展示简洁单行无依赖状态说明，不再渲染重复的单节点卡片套盒。`BoardWorkspace` 右栏 `BoardTopicInspector` 在同屏已展示 `timeline` 时间线时不再重复渲染 `latest_handoff.text_md` 长正文，仅展示结构化锚点元数据（`repo` / `branch` / `commit_sha` / `pr_url` / `next_action`）、状态切换与关联受控 `Runs`。

---

### 3.3 Wave A2：`Tier 0` 快速门禁盲区修补与 Go CLI 共享参数解耦

更新 [04-ahub-cli-and-node-daemon.md](../04-ahub-cli-and-node-daemon.md) §1 与 [07-eval-framework.md](../07-eval-framework.md) §2 / §5.2：

1. **`internal/daemon` 协议主循环回环单测（封堵 `M1` / `M2` 逃逸）**：
   - 在 `internal/daemon/daemon_test.go`（或 `internal/daemon/loop_test.go`）新增基于本地内存/回环 `httptest.Server`（升级 `/ws/node` WebSocket 并拦截 `POST /api/v1/nodes/:id/claim`）的快速确定性单元测试（单测耗时 `< 1 s`，纳入 `make eval-fast`）：
     - **`TestServeClaimsImmediatelyAfterHello`（对应 `M2`）**：预先挂载 1 条离线积压 `queued` 任务，服务端在收到 `node.hello` 并回发 `hub.welcome` 后**故意不下发任何 `hub.wake`**，断言守护端在 `<= 500 ms` 内主动发起首轮 `POST /api/v1/nodes/:id/claim` 并认领执行；若注释握手后 `claimAndSpawn` 调用，本测试必须立即失败。
     - **`TestServeClaimsImmediatelyOnHubWake`（对应 `M1`）**：首轮空队列握手完成后，服务端主动推送 `{ "type": "hub.wake", "reason": "run_enqueued" }`，断言守护端在远小于心跳周期（`<= 500 ms`）内立即发起 `POST /api/v1/nodes/:id/claim`；若移除 `case "hub.wake":` 分支，本测试必须立即失败。
2. **`internal/runner` 独立进程组防孤儿单测（封堵 `M7a` 寄生依赖）**：
   - 新增 `internal/runner/procgroup_test.go`，不经过 `ACPDriver`，直接通过 `startManagedProcess` 与 `CLIDriver` 取消路径拉起派生后台孙进程的 Shell/Go 子进程，写入孙进程 PID 后取消 `context.Context`，断言进程组终止逻辑在宽限期内使父进程与孙进程全部退出（`kill(grandchildPID, 0)` 返回 `ESRCH`）；若将 `-pgid` 退化为仅杀父进程 PID，本测试必须在 `make eval-fast` 中直接挂红。
3. **`internal/cli` 共享标志解析辅助解耦**：
   - 新建 `internal/cli/flags.go`，集中承载跨子命令复用的通用参数解析与本地边界校验函数（包含 `resolveActorProfile`、`parseRunLabelsFlag`、`parseAfterRunIDs`、`stringSliceFlag` 等），消除 `run.go` / `runs.go` 对低频扩展文件 `board.go` / `plan.go` 的隐性同包跨文件依赖，使未来模块裁剪边界清晰可测。

---

### 3.4 Wave A3：配套 `SKILL.md` 渐进披露与编排 Token 税压降

更新 [03-api-and-ws-protocol.md](../03-api-and-ws-protocol.md) §2.4、[04-ahub-cli-and-node-daemon.md](../04-ahub-cli-and-node-daemon.md) §5 与 [07-eval-framework.md](../07-eval-framework.md) §3.4：

1. **双层渐进披露结构（Progressive Disclosure）**：
   - **核心常驻文件 `skills/ahub/SKILL.md`（硬上限收紧至 `<= 2,500 B`，约 `<= 625 tokens`）**：覆盖 `95%+` 日常场景所需的全部核心规则——节点与目录发现（`ahub nodes --online --json`）、单任务派发与会话续接（`ahub run ... - <<'EOF'`、`--thread`、`--notify`）、零轮询等待与结果读取（`ahub wait`、`ahub result`、`ahub cancel`、`ahub resolve`）、原生活动巡检与里程碑上报（`ahub activity`、`ahub native-emit`）、标准退出码（`0`/`10`/`20`/`24`/`64`/`75`/`78`）、`AHUB_DEPTH` 防递归铁律，以及末尾紧凑的**进阶能力按需索引表**（明确列出当任务涉及跨机协同板 `ahub board`、批量 DAG `ahub plan` / `ahub retry`、`--after` / `--in` / `--topic` / `--as` 或 `--label` / `--result-schema` / `ahub result --data` 时，先读取同目录下的 `references/coordination-and-dag.md`）。
   - **按需扩展参考 `skills/ahub/references/coordination-and-dag.md`（硬上限 `<= 3,000 B`）**：完整承载 Slice 1a/2/3 的命令标志、JSON 计划示例、`AHUB_RESULT_FILE` 写入约定与 `RESULT_SCHEMA_MISMATCH` 恢复流程。
2. **编译内嵌、安装与公开端点对齐**：
   - `skills/embed.go` 扩展为同时导出主技能文本与 `references/` 映射（`//go:embed ahub/SKILL.md ahub/references/*.md`）。
   - `ahub skill install [--dir <path>]` 将 `SKILL.md` 与 `references/coordination-and-dag.md` 一并幂等写入目标技能目录（`<dir>/SKILL.md` 与 `<dir>/references/coordination-and-dag.md`）；`bootstrap.md` 与 `client-bootstrap.md` 同步更新目录级拷贝命令与远程拉取说明。
   - Worker 控制面保持 `GET /skill/SKILL.md` 返回核心 `SKILL.md`（`<= 2,500 B`），并新增公开只读端点 `GET /skill/references/:name`（严格按编译期静态白名单匹配文件名如 `coordination-and-dag.md`，返回 `text/markdown; charset=utf-8`，未知名称返回 `404 NOT_FOUND`）。
   - Plane 2 `Orchestration Token Tax` 计量诚实对齐：常规场景仅计入核心 `SKILL.md` 字节数；若被测 Agent 在执行 `E-09`–`E-15` 期间读取了 `references/coordination-and-dag.md`（`cli-contract-replay` 对 `E-09`–`E-15` 默认按加载 `SKILL.md + coordination-and-dag.md` 计税），两者合计加 JSON 信封仍须严格满足 `< 2,500 tokens`（`< 10,000 B`）。

---

### 3.5 Gate B1：低频扩展域功能冻结与 30 天实证留存门禁（`2027-01-02`）

更新 [01-architecture.md](../01-architecture.md)、[02-data-and-state-contracts.md](../02-data-and-state-contracts.md) 与 [06-roadmap-and-verification.md](../06-roadmap-and-verification.md)：

1. **即日起生效的功能冻结（Feature Freeze）**：
   - **冻结对象**：
     - `S1` 跨机协同板与看板（`board_topics`、`board_messages`、`board_events`、`/api/v1/board/*`、`ahub board`、`BoardWorkspace` / `BoardKanbanView`）；
     - `S2` 云端 DAG 计划、定时唤醒与不可变重试（`run_dependencies`、`POST /api/v1/plans`、`POST /api/v1/runs/:id/retry`、`scheduled_at`、`ahub plan` / `ahub retry`）；
     - `S3` 受限 JSON Schema 子集结果校验器（`apps/hub-worker/src/json-schema-subset.ts`、`runs.result_schema_json`、`--result-schema`）；
     - `S7` `ACPDriver` 受控执行面试点（维持现有单试点边界，不向既有 5 家主力 CLI 适配器强制扩张，也不改动 `ahub native-emit`）。
   - **冻结纪律**：在达成下方留存解锁条件前，上述模块仅允许合入安全修复、数据损坏修复以及本 RFC 规定的减法/懒加载改造（Wave A0–A3），**严禁新增 D1 表或列、严禁新增 REST/WS 动作、严禁新增 Discord 交互耦合、严禁新增前端视图或专用评测阶段**。
2. **零写入历史遗留列弃用标记（Deprecated Zero-Write Columns）**：
   - 将 `runs.artifact_r2_key`（自 `0001` 预留但从未启用 R2 绑定，生产非空率 `0%`）与 `runs.remote_control_url`（自移除 CLI 覆写远控守护配置后生产非空率 `0%`）正式标记为**已弃用冻结列**：保留现有 SQLite 列定义与兼容默认值 `""` 以避免无谓表重建，但禁止任何新功能读取、扩展或依赖这两列，待下次 `runs` 表结构迁移时顺带物理移除。
3. **`2027-01-02` 30 天实证留存裁决门禁（Empirical Retention Gate）**：
   - **观测窗口**：`2026-12-03` 至 `2027-01-02`（30 个自然日）。
   - **统计口径**：对生产 D1 执行只读聚合查询，剔除标题或标签含 `[E2E`、`eval`、`smoke` 或发版人工验收脚本产生的合成数据，分别统计 `S1`（真实跨会话协同主题与问答）、`S2`（真实业务 DAG 计划与依赖边）、`S3`（携带非空 `result_schema_json` 的真实业务 `Run`）的自然使用记录数。
   - **裁决动作**：
     - **达标留存（`>= 5` 条独立自然业务记录）**：解除对应子域的功能冻结，纳入常规演进维护。
     - **未达标受控退场（`< 5` 条独立自然业务记录）**：编写退场实施提案并经用户确认后，凭 `Eval-Break-Glass:` 审计流程分批退场：
       1. **第一顺位（最高减重比）**：退役 `apps/hub-worker/src/json-schema-subset.ts`（净删约 `2,093` 行源码及配套单测，Worker 包体积直降约 `64.5 kB`），同步在下一次 D1 重建迁移中物理清理 `runs.result_schema_json`、`runs.artifact_r2_key` 与 `runs.remote_control_url`；
       2. **第二顺位**：若 `S1` / `S2` 仍为零自然采用，归档移除前端看板/协同板分包与云端 `plans`/`board` 路由，将跨机长周期任务协同彻底收口至仓库版本化文档与外部共享记忆体系。

---

## 4. 明确不改动边界（Non-Goals）

1. **绝不削弱 $K_0$ 承重内核**：不移除、不简化 `NodeHub` Durable Object WebSocket 唤醒与流广播、握手后强制 `claim` 补领、D1 同 `(node_id, workdir)` CAS 互斥、Cron 过期租约回收、`max_depth = 1` 与祖先环路拒绝、`ahub native-emit` 受控环境门禁、进程组/Job Object 整树强杀、环境变量白名单剥离，以及按 `delivery_id` 独立入队与原生事件防抖冷却。
2. **Wave A0–A3 零破坏性协议变更**：不修改 `docs/schemas/*.schema.json` 的必填字段或枚举集合，不执行任何 D1 `ALTER TABLE` / 表重建迁移，保证新旧节点二进制与控制面平滑滚动升级。
3. **保留深链与无障碍可达性**：Web 默认工作区切回 `runs` 与 `PendingInbox` 抽屉化后，既有 URL 查询参数（`?workspace=board`、`?workspace=inbox`、`?topic=`、`?pane=native`、`?run=`）与键盘无障碍操作路径全部保留兼容。

---

## 5. 分波次实施顺序与不可变评测门禁编排

为严格遵守 [07-eval-framework.md](../07-eval-framework.md) §5.1 的双通道不可变守卫（`scripts/check-eval-immutability.mjs`：常规业务提交禁改 `evals/**`，`[eval-only]` 提交禁改业务代码），后续编码实施须按以下独立可验证波次推进：

1. **Wave A0（高频缺陷止血）**：修改 `internal/cli/native_emit.go`（补齐 Go 单测）、`apps/hub-worker/src/domains/board/` 摘要截断（补齐 Worker 单测）、`apps/web/src/components/workbench/{markdown-components.tsx,NativeActivityPane.tsx}` 与版本漂移检查 Hook（补齐 Web 单测）。**零触碰 `evals/`**，单次常规提交通过 `make eval-fast` + `make eval-ui-smoke`。
2. **Wave A2（`Tier 0` 逃逸单测与 CLI 解耦）**：新增 `internal/daemon` 握手/唤醒回环单测、`internal/runner/procgroup_test.go` 与抽离 `internal/cli/flags.go`。先在本地临时注入 `M1`/`M2`/`M7a` 变异验证必败（Mutation Gate），恢复后通过 `make eval-fast`。**零触碰 `evals/`**。
3. **Wave A3（`SKILL.md` 分层瘦身）**：
   - 步骤 3a（`[eval-only]` 提交）：更新 `evals/agent-cli/harness.py` 沙箱拷贝逻辑以同步复制 `skills/ahub/references/` 目录（若存在），并在 `E-09`–`E-15` 轨迹计税中纳入按需参考文件字节数，同时兼容旧版单文件 `SKILL.md`；
   - 步骤 3b（常规业务提交）：拆分 `skills/ahub/SKILL.md`（`<= 2,500 B`）与 `skills/ahub/references/coordination-and-dag.md`、更新 `skills/embed.go`、`ahub skill install`、`/skill/references/:name`、`bootstrap.md` / `client-bootstrap.md` 与 `internal/cli/plan_test.go` 字节上限断言，跑通 `make eval-fast` + `make eval-contract`。
4. **Wave A1（Web 信息架构复位与按需水合）**：
   - 步骤 4a（`[eval-only]` 提交）：先将 `evals/web/cdp/phases/{smoke,board,inbox,kanban}.mjs` 中依赖「无参根路径 `/` 默认打开 `BoardWorkspace` 或顶栏常驻全屏 `inbox` 页签」的导航前置步骤改为显式兼容 `?workspace=board` / 待决触发器（在旧版与新版 UI 上均可运行）；
   - 步骤 4b（常规业务提交；若确需同批锁步调整 CDP 选择器，须附带非空 `Eval-Break-Glass: RFC-0004 Wave A1 Web default workspace inversion and inbox drawer consolidation` 审计 Trailer）：实施 `RunsWorkspace` 默认首屏、`BoardWorkspace` 懒加载与 `/api/v1/board/*` 按需水合、`PendingInbox` 抽屉化、`原生活动` 右栏自动收起、节点目录默认折叠与跨栏去重，跑通 `make eval-fast` + `make eval-ui-smoke` + 全量 `make eval-ui` + 清洁生产包 `make build-web`。
5. **Gate B1（`2027-01-02` 到期复盘）**：到期运行生产 D1 只读统计脚本，将复盘结论回写审查台账并按 §3.5.3 执行留存或退场提案。
