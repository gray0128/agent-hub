# `agent-hub` 验证与评测底座（Eval Harness）深度审计报告

- **报告 ID**：`REV-20261202-EVAL`
- **审计日期**：2026-12-02
- **审计基准**：`HEAD 5d48d55`（`v0.4.0`，含 D1 迁移 `0001`–`0014`、Worker 9 限界上下文域、Go `runner.Driver` 双协议层与 Web `React.lazy` 拆包）
- **审计方法**：`eval-harness` 自动诊断探针（`audit-eval-harness.py`）+ 全量门禁本机实跑计时与内存钩子注入复验 + 源码逐行对照五条防自欺铁律与八大实证反模式（`AP-01`–`AP-08`）
- **当前状态**：**已闭环（Resolved — Converted to Formal Docs & Verified End-to-End）** —— `E1`–`E3` 三项治理裁决已转化为 [docs/07-eval-framework.md](../../docs/07-eval-framework.md)、[docs/06-roadmap-and-verification.md](../../docs/06-roadmap-and-verification.md) 与 [AGENTS.md](../../AGENTS.md)，Wave E0–E3 全部实施并通过端到端验证闭环

> **使用声明**：本文档为验证与评测底座审查报告及决策留痕记录，**严禁直接作为开发、重构或联调实施依据**。报告中的结论与改造建议须先经确认并转化为正式项目文档正文后方可实施；全部转化并验证闭环后，方可从 `reviews/pending/` 移入 `reviews/resolved/` 并更新 [reviews/README.md](../README.md) 状态台账。

---

## 1. 核心诊断结论

`agent-hub` 的评测顶层定性与选型方向准确：项目围绕「确定性 Go CLI 与共享契约包（原型 A）+ 有状态并发控制面与节点守护进程（原型 B）+ 重交互三工作区 Web 控制台（原型 C）+ 面向外部 Coding Agent 的 `SKILL.md` 契约表面」构建三正交平面，**未引入任何脱离生产回路的 LLM Judge、主观打分量表或 Rogan-Gladen 统计仪式**。经过 RFC-0003 Wave 0–4 收口后，`7/7` JSON Schema 运行时 Ajv 校验、直击真实迁移链与领域仓的随机状态机属性测试、本地 `workerd + ahub node serve` 混沌套件以及 `17.25s` 的无头 Chromium CDP 冒烟门禁均已就位。

但在逐项实跑测量与源码核查下，现行评测底座仍存在 **4 项 P0 级防自欺铁律违规、3 项 P1 级保真度与自检缺口、3 项 P2 级细粒度守卫与契约漂移**。自动探针输出 `FAIL=1, WARN=0, PASS=6` 的表象下，有多项实质问题因目录范围、参数改名或字符串子串匹配产生了**探针假阳性（漏检）**：

1. **不可变评测底座缺失且不能照搬仅限 PR 的静态模板（铁律 2 / `AP-04`）**：CI 无任何阻断业务提交混改 `evals/` 的物理防线；且本仓自 `v0.2.0` 以来最近 14 次提交 `100%` 直推 `main`（`0` 次走 PR），若照搬仅在 `pull_request` 触发并强行 `git checkout <base> -- evals/` 的通用模板，既在日常直推流中完全空转，又会在字段退场类破坏性契约迁移时制造双向 CI 死锁。
2. **Plane 2 真盲测物理不通且确定性回放仍带伪统计与状态污染（铁律 1 & 3 / `AP-01` & `AP-08`）**：实跑 `harness.py --driver live-cli` 在启动模型前即因 `HOME`/`PATH` 截断以 `rc=127 (env: node: No such file or directory)` 瞬时崩溃；深层架构上，`ahub-fakeagent` 将故障行为指令硬绑在 `runs.prompt` JSON 内，与自然语言盲测天然互斥，且 `E-08`–`E-15` 缺少前置数据种子与具体参数化提示词；默认的 `--driver cli-contract-replay` 仍对零随机性脚本空转 `--repeat 3` 输出 `Replay-Pass=3/3` 与 `MeanWastedCalls=0.000`，未接入 CI，且因跨轮共享同一未清理 D1 实例与 `json.dumps` 空格膨胀，在 `--scenario E-11 --repeat 13` 时直接触发 `tokens~2606 >= 2500` 失败（`rc=1`）。
3. **快慢执行层严重倒挂（铁律 5）**：[docs/07-eval-framework.md](../../docs/07-eval-framework.md#L229) 声称 `<= 20s`、要求每次改码必跑的 `make eval-fast` 实测耗时 **`219.05s`**（超预算 `11` 倍，比浏览器 `make eval-ui-smoke` 慢 `12.7` 倍），根因是重复跑 Go 单测、串行执行 `14` 次 `wrangler d1 migrations apply`（`39.9s`）与 `14` 次 `wrangler dev` 冷启动，以及 `6` 处 `3.5s` 租约硬 `Sleep`（`21.0s`）；全量 10 阶段 CDP 耗时 `155.9s`，其中 **`403` 处顶层无条件 `await sleep(...)` 吞噬了 `72.77s`（占 `46.7%`）**，串联使 `make eval-ui` 达 **`~376.2s`**（超 `180s` 预算 `2.09` 倍）。
4. **评测构建污染生产目录与平行假库残留（铁律 1 / `AP-02` & `AP-05`）**：`make build-web-eval` 直接覆写 `apps/web/dist` 注入 `window.__AHUB_EVAL__`，跑完 `eval-ui-smoke` 后若直接执行 `wrangler deploy` 将把全量 Store 调试钩子发往生产；Worker 测试中残留 [notify-queue.test.mjs](../../apps/hub-worker/src/notify-queue.test.mjs#L47-L380) **334 行手写 `sql.includes(...)` 假库 `createMockDb`**（仍在模拟 `0013` 已删除的 `default_notify_key_id` 列，且对未识别 `UPDATE` 无条件返回 `changes: 1`），另有 `13` 份手抄 SQLite 适配器静默将 `.bind(undefined)` 洗白为 `null`、`9` 个 SQLite 测试未开启 `PRAGMA foreign_keys = ON`。

---

## 2. 原型定性、探针复核与实测耗时基线

### 2.1 被测表面与仓库原型矩阵

| 子系统表面 | 对应代码范围 | 原型归属 | 允许最高验证层 | 当前合规判定 |
| --- | --- | --- | --- | --- |
| Go 单二进制 CLI 与共享契约 | `cmd/ahub`、`internal/cli`、`internal/api`、`packages/contracts` | **原型 A**：确定性内核 / CLI | Layer 2（静态守卫 + 负向类型锁 + 黄金往返测试） | 无统计冗余；缺 `packages/contracts` 独立 `tsc` 执行与 `@ts-expect-error` 锁，`test-unit` 漏 `./cmd/...` |
| 云端控制面与节点守护进程 | `apps/hub-worker`（D1/DO/Queues/Cron）、`internal/daemon`、`internal/runner` | **原型 B**：有状态并发控制面 / 守护进程 | Layer 3（属性测试 + `fakeagent` 驱动真实 `workerd`/守护进程混沌套件） | 具备属性测试与 `I-1`–`I-20` 真机闭环；残留 `notify-queue.test.mjs` 334 行假库与 `I-21` 真机缺口 |
| 三工作区 Web 控制台 | `apps/web`（协同板 / 待决收件箱 / 执行台） | **原型 C**：重交互 Web 工作台 | Layer 3（`L1` 静态扫描 + `L2` Chromium CDP 等价/压测 + 按需 `L3` 盲审） | 具备 `L1` 与 10 阶段 CDP；`tabular-nums` 整文件匹配漏检 2 处真实逃逸，CDP 含 403 处硬 `sleep` 且缺 JS Heap 断言 |
| 外部 Agent CLI 编排契约 | `skills/ahub/SKILL.md` + `ahub --json` 错误自愈信封 | **原型 D 边界（仅外部 CLI 盲测面）** | Layer 4（单次确定性契约门禁 + 按需去暗示真实轻量模型盲测 `Pass^3`） | 未滥用 LLM Judge；但确定性回放仍跑 `--repeat 3`，`--driver live-cli` 启动即崩且盲测架构未打通 |

### 2.2 `audit-eval-harness.py` 自动探针逐项真伪复核

运行 `python3 scripts/audit-eval-harness.py --repo /Volumes/fanxiang/github/agent-hub` 返回退出码 `1`（`FAIL=1, WARN=0, PASS=6, SKIP=1`）。逐项对照源码实况复核如下：

| 探针检查项 | 探针状态 | 源码复审真实判定 | 复核依据与探针盲区说明 |
| --- | --- | --- | --- |
| `CHECK-01:IMMUTABLE_VERIFIER` | **`FAIL`** | **真实失败** | `.github/workflows/ci.yml` 与 `release.yml` 均无 `evals/` 修改边界守卫；最近 25 次触碰 `evals/` 的提交全部与业务代码混改。 |
| `CHECK-02:FAKE_PASS_POWER_K` | `PASS` | **探针漏检（部分违规）** | Wave 1 将 `--driver contract` 改名为 `--driver cli-contract-replay` 绕过了探针正则，但 [Makefile:53](../../Makefile#L53) 仍默认传 `--repeat 3`，[harness.py:1304-1311](../../evals/agent-cli/harness.py#L1304-L1311) 仍输出确定性脚本三连跑的 `Replay-Pass=3/3` 与恒零 `MeanWastedCalls=0.000`。 |
| `CHECK-03:TWIN_DRIFT_RISK` | `PASS` | **探针漏检（严重违规）** | 探针仅扫描 `evals/` 目录，漏掉了位于 `apps/hub-worker/src/notify-queue.test.mjs` 内已与 `0013` 迁移严重漂移的 **334 行手写 `createMockDb` 平行替身**（注：`evals/substrate/fakeagent/main.go` 833 行属于合规的外部子进程故障注入器）。 |
| `CHECK-04:PREMATURE_STAT_CEREMONY` | `PASS` | **真实通过** | 零 LLM Judge、零主观打分、零 Rogan-Gladen / McNemar 过度设计。 |
| `CHECK-05:MUTATION_OR_PLANTED_GATE` | `PASS` | **探针假阳性（部分缺失）** | 探针仅因测试报错文案含 `"MG-3"` 字样判过；全仓无自动执行的 `eval-selftest`（植错反例集）、无 `@ts-expect-error` 负向类型锁、无 `evals/seeds/regression_seeds.txt`。 |
| `CHECK-06:SWALLOWED_ERROR_EXIT_ZERO` | `PASS` | **局部通过（有衍生隐患）** | `evals/` 无 `except: return 0`，但 `notify-queue.test.mjs:374` 假库对未知 `UPDATE` 无条件返回 `changes: 1`，且 13 处 `createSqliteD1` 将 `undefined` 绑定吞为 `null`。 |
| `CHECK-07:UI_RUNTIME_EQUIVALENCE` | `PASS` | **部分通过** | `eval-ui-smoke` 已入 CI 且全量 10 阶段 CDP 可跑通，但 `46.7%` 耗时花在固定 `sleep`，且未实现文档承诺的 `JSHeapUsedSize` 断言。 |
| `CHECK-08:JUDGE_CALIBRATION_AND_TRACE` | `SKIP` | **真实跳过（符合原型）** | 当前无需模型评委，全部采用确定性状态与轨迹判分。 |

### 2.3 全仓门禁实测耗时与物理限制器基线（Explain the Number）

在 macOS arm64 本机实测全部评测命令（运行 `eval-ui-smoke` / `cdp-runtime-eval.mjs` 后均已重跑 `make build-web` 还原生产包并确认零 `__AHUB_EVAL__` 残留）：

| 入口命令 | [docs/07](../../docs/07-eval-framework.md#L226-L233) 声称预算 | 本机实测耗时 | 退出码 | 物理限制器（Limiter）与审计诊断 |
| --- | --- | --- | --- | --- |
| `make eval-schema` | 未单列 | **`0.23s`** | `0` | 7 套 Draft 2020-12 Schema / 175 条正反例纯内存 Ajv 校验 |
| `node evals/web/lint-hygiene.mjs` | 绑在 `eval-fast` 末步 | **`0.12s`** | `0` | 58 个前端源码文件扫描；本属毫秒级 Tier 0，却被排在 `216s` Go 混沌测试之后 |
| `make test-unit` | Tier 0a（`<= 15s`） | **`7.68s`** | `0` | Go `./internal/...`（漏 `./cmd/...`）+ Worker 23 文件 / 135 测试 + Web 4 文件 / 28 测试 |
| `make eval-ui-smoke` | Tier 1a（`60–90s`） | **`17.25s`** | `0` | `build-web-eval`（污染 `apps/web/dist`）+ 1 次 `wrangler dev` + Headless Chrome 核心冒烟（含 21 处固定 `sleep`） |
| `node evals/web/cdp-runtime-eval.mjs` | `eval-ui` 子步骤 | **`155.9s`** | `0` | 10 阶段全绿（`runs` `73.2s`、`discord` `23.3s`、`kanban` `21.2s`、`slice2` `15.6s`）；**`403` 处顶层固定 `sleep` 空等 `72.77s`（`46.7%`）** |
| **`make eval-fast`** | **Tier 0b（`<= 20s`）** | **`219.05s`** | `0` | **超预算 `11` 倍**：重复跑 `go test ./internal/...` + `evals/substrate` 串行 `14` 次 `wrangler d1 migrations apply`（`14 × 2.85s = 39.9s`）+ `14` 次 `wrangler dev` 冷启动 + `6` 处 `3.5s` 租约硬 `Sleep`（`21.0s`） |
| **`make eval-ui`** | **Tier 1b（`<= 180s`）** | **`~376.2s`** | `0` | **超预算 `2.09` 倍**：`Makefile` 强绑前置依赖 `eval-fast`（`219.05s`）后再串行跑 `build-web-eval` + 全量 CDP（`155.9s`） |
| `make eval-agent` | Tier 2a（`~60s`） | **`38.77s`** | `0` | 单 `LocalSubstrate` 空跑确定性脚本 `--repeat 3`（45 轮）；未进 CI；`--scenario E-11 --repeat 13` 因跨轮污染以 `rc=1` 失败 |
| `python3 evals/agent-cli/harness.py --driver live-cli` | Tier 2b（`2–5 min`） | **`0.4s` 崩溃** | **`127`** | 0 Token 即挂：`LIVE_CLI_FAILED (pi): exited with code 127: env: node: No such file or directory` |

---

## 3. 分级实证问题清单

### 3.1 P0 级：防自欺铁律违背、快慢倒挂与生产产物污染

#### P0-1｜违反铁律 2（`AP-04`）：`evals/` 缺乏提交级物理隔离，且照搬仅限 PR 的模板会引发主干空转与契约死锁

- **证据位置**：[.github/workflows/ci.yml](../../.github/workflows/ci.yml#L9-L46)、[.github/workflows/release.yml](../../.github/workflows/release.yml#L12-L34)、[evals/substrate/validate-schemas.mjs](../../evals/substrate/validate-schemas.mjs#L12-L27)、[evals/web/lint-hygiene.mjs](../../evals/web/lint-hygiene.mjs#L56-L84)
- **已证实事实**：
  1. `ci.yml` 与 `release.yml` 均无检查 `evals/` 改动边界的步骤，近期所有波次提交均在同一 Commit 内同时修改生产实现与 `evals/`。
  2. 核查 `git log --oneline --decorate -n 25`，自 `v0.2.0`（`c8bf4bf`）以来的**最近 14 次提交 `100%` 直接推送至 `main`（`0` 次经由 GitHub PR）**。若直接套用仅设 `if: github.event_name == 'pull_request'` 的守卫模板，日常主干推送将 `100%` 绕过门禁。
  3. `validate-schemas.mjs` 直接读取 `docs/schemas/*.schema.json` 并构造测试载荷，`lint-hygiene.mjs` 精确锁死 `apps/web/package.json` 依赖集合。当发生字段退役或依赖移除（如 Wave 2 `0013` 删列、Wave 4 移除依赖）时，若机械执行 `git checkout "${BASE_SHA}" -- evals/` 且禁止同单更新：先提 `[eval-only]` 会在旧业务代码上挂红，先提业务迁移又会被检出的旧 `evals/` 挂红，形成**双向 CI 死锁（Catch-22）**。
- **根治方向**：实施同时覆盖 `push` 与 `pull_request` 的**逐提交（`git rev-list` + `git diff-tree`）边界守卫**——常规新增与修复按「Commit 1：业务与包内单测通过既有 `evals/` → Commit 2：`[eval-only]` 补新不变量/CDP 断言」严格拆提交（天然无死锁）；破坏性契约退场仅允许凭管理员受保护 PR Label 或显式 `Eval-Break-Glass:` 审计 Trailer 放行。

#### P0-2｜违反铁律 1 & 3（`AP-01` & `AP-08`）：Plane 2 `harness.py` 真盲测五重阻断 + 确定性回放伪指标与跨轮污染

- **证据位置**：[evals/agent-cli/harness.py](../../evals/agent-cli/harness.py#L80-L1316)、[evals/substrate/fakeagent/main.go](../../evals/substrate/fakeagent/main.go#L147-L175)、[evals/agent-cli/scenarios/E-08.json](../../evals/agent-cli/scenarios/E-08.json) 至 [E-15.json](../../evals/agent-cli/scenarios/E-15.json)
- **已证实事实**：
  1. **`live-cli` 运行时环境自断手脚**：[harness.py:1147](../../evals/agent-cli/harness.py#L1147) 默认解析 `~/.local/bin/pi`（依赖 `$HOME` 或 `/opt/homebrew/bin/node`），而 [harness.py:281,1165](../../evals/agent-cli/harness.py#L281) 同时把 `HOME` 改为空沙箱目录并把 `PATH` 截断为 `{sandbox.bin_dir}:{cli_bin.parent}:/usr/bin:/bin`，本机零 Token 实跑即报 `rc=127: env: node: No such file or directory`，且 [harness.py:1262-1263](../../evals/agent-cli/harness.py#L1262-L1263) 直接短路至硬编码单条 `run_live_cli_smoke()`，全仓零代码读取 `E-01`–`E-15` 的 `task_prompt` 与大部分 `assertions`。
  2. **`ahub-fakeagent` 与自然语言盲测存在架构死结**：[fakeagent/main.go:147-175](../../evals/substrate/fakeagent/main.go#L147-L175) 仅当 `runs.prompt` 以 `{` 开头且包含 `{"directives":[...]}` 时才触发延迟、挂起或写结果文件；真实盲测下 Agent 发送自然语言提示词，`fakeagent` 恒在 `< 1ms` 直接返回 `done`，导致 `E-04`（超等待窗触发 `webhook_armed`）、`E-05`（退出码 `24` 接 `wait`）、`E-06`（退出码 `20` 审批透传）、`E-15`（写 `AHUB_RESULT_FILE`）在物理上 **100% 无法复现目标状态**。
  3. **`E-08`–`E-15` 缺乏可执行盲测上下文与去暗示隔离**：多份 JSON 中的 `task_prompt` 仅为抽象考纲描述（未提供前置失败 `run_id`、`topic_id`、`idempotency_key`、具体 Schema 或 `E-10` 后台自动答复协程）；同时 [harness.py:80](../../evals/agent-cli/harness.py#L80) 使用 `ahub-agent-eval-` 目录前缀（经 `ahub nodes --json` 直接暴露给受测模型），[harness.py:1002](../../evals/agent-cli/harness.py#L1002) 硬编码 `--label env=eval`，[harness.py:1154-1157](../../evals/agent-cli/harness.py#L1154-L1157) 直接点名 `.agents/skills/ahub/SKILL.md` 与具体参数。
  4. **违规陷阱脚本存在 Shell/JSON 注入崩溃漏洞**：[harness.py:270-272](../../evals/agent-cli/harness.py#L270-L272) 用 `/bin/sh` 直接拼接 `echo '{"cmd":"curl","args":"'"$*"'"}'`；一旦受测 Agent 传入含双引号的参数（如 `curl -H "Authorization: Bearer ..."`），`violations.jsonl` 即损坏，触发 [L1080](../../evals/agent-cli/harness.py#L1080) `JSONDecodeError`，进入 [L1126-L1127](../../evals/agent-cli/harness.py#L1126-L1127) `except` 块后二次调用 `sandbox.violations()` 直接令整个评测进程未捕获崩溃。
  5. **确定性回放伪循环、跨轮状态污染与 `Token Tax` 计量失真**：`cli-contract-replay` 默认 `--repeat 3` 且未进 CI；15 个场景与多轮重跑共用同一未清理 `LocalSubstrate` D1，实测 `--scenario E-11 --repeat 13` 因 `proj/demo` 累积历史 Topic 触发 `tokens~2606 >= 2500` 失败（`rc=1`）；[harness.py:1104](../../evals/agent-cli/harness.py#L1104) `json.dumps` 漏传 `separators=(",", ":")` 插入空格，导致剥离载荷后的 `token_tax (2606)` 反而大于原始 `raw_token_tax (2494)`；[harness.py:415](../../evals/agent-cli/harness.py#L415) 剥离字段列表（含未写入 `docs/07` 的 `result`/`result_schema`，却漏掉可变长输入回显 `prompt`）与规格正文不一致。

#### P0-3｜违反铁律 5（三层执行节奏）：`eval-fast` 超预算 11 倍，`eval-ui` 含 `72.77s` 固定 `sleep` 空等且存在 `React.lazy` 慢机竞态

- **证据位置**：[Makefile](../../Makefile#L32-L51)、[evals/substrate/invariants_test.go](../../evals/substrate/invariants_test.go#L108-L305)、[evals/web/cdp/phases/smoke.mjs](../../evals/web/cdp/phases/smoke.mjs#L101-L125)
- **已证实事实**：
  1. `evals/substrate` 内 5 个测试文件共 **14 处**调用 `newTestHarness(t)`，每次串行重跑 `pnpm exec wrangler d1 migrations apply DB --local`（单次 `2.85s`，合计 `39.9s` 重复灌入相同的 14 个静态 SQL 文件）并冷启动独立 `wrangler dev`；外加 `invariants_test.go:1003,1452,4291` 与 `slice2_invariants_test.go:1299,1589,1770` 共 **6 处 `time.Sleep(3500 * time.Millisecond)`**（合计 `21.0s`）干等 `LEASE_TTL_SECONDS:3` 过期，以及 [Makefile:42](../../Makefile#L42) 重复跑第二遍 `go test -v ./internal/...`，导致本应 `< 10s` 的编辑快检变成 `219.05s`。
  2. **架构约束警示**：控制面 `NodeHub` 是单全局 Durable Object（`idFromName("global")`），`/cdn-cgi/handler/scheduled` 全局扫描所有租约与孤儿任务，且多条测试硬编码 `"macmini"` 节点与全表 `COUNT(*)` 断言，**严禁将 14 个测试合并共享单一 `wrangler dev` 实例**；正确提速路径是在保持「每测独立 `workerd` + 独立 D1」隔离的前提下，用 `sync.Once` 预生成干净 `d1-template` 文件拷贝 + SQL 租期回拨 + `-parallel 4` 受控并发。
  3. 全量扫描 `evals/web/cdp/**/*.mjs` 检出 **`403` 处顶层无条件 `await sleep(...)`，累计纯空等 `72.77s`（占 `155.9s` 的 `46.7%`：`runs.mjs` 155 处 `28.94s`、`kanban.mjs` 68 处 `10.98s`、`slice2.mjs` 59 处 `10.43s`）**。更紧迫的是：Wave 4 将 `PendingInbox` 与 `RunsWorkspace` 改为 `React.lazy` 异步分包后，[smoke.mjs:101-103,122-125](../../evals/web/cdp/phases/smoke.mjs#L101-L125) 切换工作区后仅 `await sleep(200)` 即直接点击目标选择器，在 CI 双核慢机异步 chunk 加载超 `200ms` 时将触发偶发假红。

#### P0-4｜共享可变构建目录风险：`build-web-eval` 覆写生产 `apps/web/dist` 残留 `window.__AHUB_EVAL__`

- **证据位置**：[Makefile](../../Makefile#L24-L31)、[apps/hub-worker/wrangler.jsonc](../../apps/hub-worker/wrangler.jsonc#L14-L19)、[.github/workflows/release.yml](../../.github/workflows/release.yml#L28-L34)
- **已证实事实**：
  1. `build-web-eval`（被 `eval-ui-smoke` 与 `eval-ui` 自动调用）将含 `window.__AHUB_EVAL__` 的评测包直接写入 `apps/web/dist`，与 `wrangler.jsonc` 生产静态资产目录 `../web/dist` 共用同一物理路径。本地执行完 `make eval-ui-smoke` 后若直接手动执行 `wrangler deploy`，评测钩子将绕过 `Makefile` `build-web` 检查泄漏至线上。
  2. 核查本仓 Wrangler `4.160.1` 源码确认：`wrangler dev --assets ../web/dist-eval` 对 `config.assets` 采用浅合并，可完整保留 `binding: "ASSETS"`、`single-page-application` 与 `run_worker_first` 配置；同时**切勿**在 `wrangler.jsonc` 顶层写入 `build.command`，否则 `evals/substrate` 14 次启动 `wrangler dev` 会每次重复触发前端 Vite 打包。

---

### 3.2 P1 级：替身保真度失真、植错先行缺失与编译盲区

#### P1-1｜违反铁律 1（`AP-02` & `AP-05`）：`notify-queue.test.mjs` 内藏 334 行已漂移的手写 SQL 假库，且 16 个 SQLite 测试契约不统一

- **证据位置**：[apps/hub-worker/src/notify-queue.test.mjs](../../apps/hub-worker/src/notify-queue.test.mjs#L47-L380)、`apps/hub-worker/{src,test}/*.test.mjs`、[apps/hub-worker/package.json](../../apps/hub-worker/package.json#L8)
- **已证实事实**：
  1. **334 行平行假库严重漂移且静默吞错**：`notify-queue.test.mjs` 未使用 `node:sqlite`，而是用纯内存 `Map` + `if (sql.includes(...))` 手写了 `createMockDb`——第 `70`、`119`、`125-130`、`145-154` 行仍在模拟已在 Wave 2 `0013_retire_node_default_notify.sql` 中物理删除的 `nodes.default_notify_key_id` 等幽灵列，对生产 [domains/notifications/queue.ts](../../apps/hub-worker/src/domains/notifications/queue.ts#L284-L360) 实际查询的 `board_messages`、`board_topics`、`notification_channels`、`run_dependencies` **零实现**；且在 [L374](../../apps/hub-worker/src/notify-queue.test.mjs#L374) 对所有未命中分支的 SQL **无条件返回 `{ success: true, meta: { changes: 1 } }`**，即使 `UPDATE` 写错表名或列名也静默判绿。
  2. **16 个 SQLite 测试碎片化复制**：`apps/hub-worker` 共 `23` 个 `.test.mjs` 文件，其中 `16` 个使用 `node:sqlite` `DatabaseSync`（`12` 个名为 `createSqliteD1`、`4` 个异名），`13` 个手写 `p === undefined ? null : p` 抹掉了真实 Cloudflare D1 必抛的 `D1_TYPE_ERROR`，`9` 个未开启 `PRAGMA foreign_keys = ON`（含 `schema-runtime.test.mjs`、`discord.test.mjs`、`notify-channels.test.mjs`），`15` 个 `batch()` 缺事务互斥锁；全仓另有 `24` 处（Worker `20` + Web `4`）重复粘贴 `registerHooks` TS 加载器。
  3. **零改码内存注入实测验证**：本次审计通过 `node --import` 模块加载钩子在内存中将全部 `.test.mjs` 的 `undefined ? null : p` 替换为抛 `TypeError("D1_TYPE_ERROR")` 并强制注入 `PRAGMA foreign_keys = ON`，实跑全部 `23` 个 Worker 测试文件达成 **`135/135` 全绿（`EXIT: 0`）**，证明现行生产领域 SQL 无潜伏违规，可零业务阻力切换至严格共享底座。
  4. **手工维护测试清单漏跑风险**：`apps/hub-worker/package.json:8` 手工硬编码 `23` 个测试文件路径，新增 `.test.mjs` 若忘改 `package.json` 将在本地与 CI 静默漏跑；此外 `I-21`（过期卡片零重复副作用）仅跑在未开外键的 `discord.test.mjs` 上，未合入 `evals/substrate/discord_invariants_test.go` 真机套件。

#### P1-2｜违反铁律 3（`AP-05`）：缺少自动化植错自检（`eval-selftest`）、负向类型编译锁与回归种子库

- **证据位置**：[evals/web/lint-hygiene.mjs](../../evals/web/lint-hygiene.mjs)、[apps/hub-worker/test/import-cycles.test.mjs](../../apps/hub-worker/test/import-cycles.test.mjs)、[apps/hub-worker/test/run-lifecycle-property.test.mjs](../../apps/hub-worker/test/run-lifecycle-property.test.mjs#L678)
- **已证实事实**：
  1. `lint-hygiene.mjs`（含依赖白名单、`no-transition-all`、`no-decorative-emoji`、`single-api-client`、`no-api-polling`、`no-card-in-card`、`tabular-nums`、PNG/ICO 头校验）与 `harness.py` 违规/Token 税判分器均无配套的 `planted-error` 自动化自检脚本；后续修改规则正则若误伤灵敏度，CI 仍会显示全绿。
  2. `packages/contracts` 尚无任何 `@ts-expect-error` 负向契约测试锁死非法状态字面量或越界字段。
  3. `run-lifecycle-property.test.mjs` 仅硬编码运行 `[101, 202, ..., 808]` 8 个固定常量种子，不支持读取 `evals/seeds/regression_seeds.txt` 或通过环境变量注入夜间随机浸泡种子。

#### P1-3｜契约包 `tsconfig.json` 零执行悬空、TypeScript 主版本跨包分裂与 `cmd/ahub` 单测漏检

- **证据位置**：[packages/contracts/tsconfig.json](../../packages/contracts/tsconfig.json#L8-L10)、[packages/contracts/package.json](../../packages/contracts/package.json)、[apps/hub-worker/package.json](../../apps/hub-worker/package.json#L15)、[apps/web/package.json](../../apps/web/package.json#L42)、[Makefile](../../Makefile#L33)
- **已证实事实**：
  1. `packages/contracts/tsconfig.json` 专门启用了 `"erasableSyntaxOnly": true`（保障 Node 22 原生类型剥离不因 `enum`/`namespace` 崩溃）与 `"noUncheckedIndexedAccess": true`，但 `packages/contracts/package.json` 无 `typecheck` 脚本与 `typescript` 依赖，全仓没有任何命令执行过这份最严契约配置；而消费它的 `apps/hub-worker/tsconfig.json` 未开 `erasableSyntaxOnly`，`apps/web/tsconfig.json` 同时未开 `erasableSyntaxOnly` 与 `noUncheckedIndexedAccess`。
  2. `apps/hub-worker` 使用 `"typescript": "^7.0.2"`，而 `apps/web` 使用 `"typescript": "^5.9.3"`，跨包编译器主版本不一致。
  3. [Makefile:33](../../Makefile#L33) `test-unit` 仅运行 `go test -v ./internal/...`，漏掉了入口包 `./cmd/ahub/...`。

---

### 3.3 P2 级：前端细粒度守卫逃逸、内存上限与契约文档漂移

#### P2-1｜`lint-hygiene.mjs` 整文件匹配导致 2 处真实 `tabular-nums` 漏标逃逸

- **证据位置**：[evals/web/lint-hygiene.mjs](../../evals/web/lint-hygiene.mjs#L413-L424)、[apps/web/src/components/workbench/NativeActivityPane.tsx](../../apps/web/src/components/workbench/NativeActivityPane.tsx#L303-L330)、[apps/web/src/components/workbench/BoardTopicTimeline.tsx](../../apps/web/src/components/workbench/BoardTopicTimeline.tsx#L201-L220)
- **已证实事实**：`lint-hygiene.mjs:417` 仅判断整文件 `!stripped.includes("tabular-nums")`。逐行核查 DOM 层级确认已有两处真实动态数值节点逃逸门禁：
  1. `NativeActivityPane.tsx:327-330`：外层 `<article>` 无 `tabular-nums`，第 `303` 行的 `tabular-nums` 容器在第 `323` 行闭合，第 `329` 行渲染 `确认于 ${formatShortTime(ev.ack_at)}` 的兄弟 `<span>` 未启用 `tabular-nums`。
  2. `BoardTopicTimeline.tsx:202-216`：独立子组件 `HandoffDataSummary` 渲染动态计数 `${val.length} 项`，整棵子树无 `tabular-nums`，仅因同文件另一组件含 `tabular-nums` 而混过检查。

#### P2-2｜`task-store.ts` 删 Run 漏清 `eventsByRunId`、历史终态缓存无上限与 CDP 缺 `JSHeapUsedSize` 断言

- **证据位置**：[apps/web/src/stores/task-store.ts](../../apps/web/src/stores/task-store.ts#L311-L316)、[evals/web/cdp/phases/runs.mjs](../../evals/web/cdp/phases/runs.mjs#L437-L478)、[docs/07-eval-framework.md](../../docs/07-eval-framework.md#L152)
- **已证实事实**：
  1. `task-store.ts:313-316` 在 `mergeSnapshotRuns` 淘汰已不在快照内的旧 Run 时执行了 `delete nextFullOutput[prev.id]`，却**漏删了 `eventsByRunId[prev.id]`**；且当快照达 `100` 条截断窗口（`beyondTruncatedWindow`）时，历史终态 Run 的 `eventsByRunId` 与 `fullOutputByRunId` 无 LRU 容量上限。
  2. `docs/07-eval-framework.md:152` 承诺断言「JS Heap 在任务结束并切换会话后不持续单调增长」，但 `evals/web/` 全目录零处调用 CDP `Performance.getMetrics` 读取 `JSHeapUsedSize`。

#### P2-3｜三方契约冲突、耦合局部变量名的脆弱单测与外部实源脏夹具缺位

- **证据位置**：[AGENTS.md](../../AGENTS.md#L26-L28)、[evals/web/lint-hygiene.mjs](../../evals/web/lint-hygiene.mjs#L56-L84)、[apps/web/test/wave4-web-refactor.test.mjs](../../apps/web/test/wave4-web-refactor.test.mjs#L636-L659)、[docs/07-eval-framework.md](../../docs/07-eval-framework.md#L71-L233)
- **已证实事实**：
  1. **三方门禁契约冲突（违反 `AGENTS.md` §1 契约先行）**：`AGENTS.md:26,28` §3 仍规定允许 `motion（统一从 motion/react 导入）` 与 `@dnd-kit/modifiers`；`lint-hygiene.mjs:56-84` 白名单已禁止二者，但第 `390` 行仍残留死报错 `"必须从 motion/react 导入"`；而 `wave4-web-refactor.test.mjs:652-659` 又强制断言二者必须被移除。
  2. **`docs/07` 与实现细节漂移**：`docs/07:71` 仍写迁移 `0001`–`0012` 与 `src/db.ts`（现为 `0001`–`0014` 与 `src/domains/*/repo.ts`），漏记 Wave 2 M1 卡片回刷与 `wave3_acp_invariants_test.go`；`docs/07:141` 误称 `lint-hygiene.mjs` 扫描生产包 `__AHUB_EVAL__`（实为 `Makefile:27`）。
  3. **脆弱源码正则测试与缺实源录制包（铁律 4 / `AP-07`）**：`apps/web/test/wave*.test.mjs` 多处用正则匹配组件内部私有局部变量名（如 `canViewDeliveries`、`proto === "acp"`）；5 家本地 CLI、`opencode acp` 与 Discord/Bark 边界尚无脱敏实源脏响应夹具（`evals/fixtures/cassettes/`）。

---

## 4. 明确维持现状清单（Justified No-Action）

以下既有评测与架构设计经核查准确稳健，**明确不折腾、不引入反模式**：

1. **零 LLM Judge 与零主观统计仪式**：生产回路不含业务侧随机大模型推理，维持 100% 确定性状态、Schema 与轨迹判分，绝不引入 `EvalCanonicalTrace` 二元评委或 Rogan-Gladen 校准层。
2. **直击真实迁移链的状态机属性测试（不恢复 `.tla` 影子模型）**：`run-lifecycle-property.test.mjs` 直接加载 `migrations/*.sql` 驱动生产 `domains/{runs,plans}/repo.ts`，比手抄影子模型保真度更高，仅需补齐种子库与严格 D1 绑定。
3. **每测独立 `workerd` + 独立 D1 强隔离拓扑**：不合并共享单实例 `wrangler dev`，避免单全局 `NodeHub` DO、Cron 扫描与 `"macmini"` 固定节点产生跨测状态污染。
4. **`wrangler.jsonc` 不挂顶层 `build.command`**：构建前置约束放在 `Makefile` 与 CI 流水线中，避免拖慢本地 `workerd` 混沌套件冷启动。

---

## 5. 待决策议题与分层重构路线图

### 5.1 需确认的三项治理裁决

| 议题编号 | 决策问题 | 候选方案对比 | 推荐裁决 |
| --- | --- | --- | --- |
| **E1：`evals/` 不可变守卫机制** | 如何在主干直推为主的工作流下落实铁律 2 且不引发破坏性契约迁移死锁？ | A. 照搬仅限 `pull_request` + `git checkout <base> -- evals/` 模板（主干直推空转，删列时死锁）；B. 覆盖 `push` + `pull_request` 的逐提交 `git diff-tree` 拆提交守卫，配显式管理员 Label / `Eval-Break-Glass:` 审计豁免通道 | **方案 B** |
| **E2：Tier 0 / Tier 1 命令切分** | 如何化解 `make eval-fast` 声称 `<= 20s` 实测 `219s` 的快慢倒挂？ | A. 保持 `make eval-fast` 包含 `evals/substrate`，仅靠模板拷贝与并发压至 `~40s`；B. 将 `make eval-fast` 收敛为真 `< 10s` Tier 0（`eval-schema` + `lint-hygiene` + `eval-selftest` + `contracts tsc` + 全包 `test-unit`），将 `evals/substrate` 拆为独立 Tier 1 `make eval-substrate`（压至 `~35–45s`，CI 与发版必跑） | **方案 B** |
| **E3：前端动效与拖拽依赖契约裁决** | 如何消除 `AGENTS.md` §3、`lint-hygiene.mjs` 与 `wave4` 单测对 `motion` / `@dnd-kit/modifiers` 的三方冲突？ | A. 确认退役无用依赖，同步从 `AGENTS.md` §3 表格移除 `motion` 与 `@dnd-kit/modifiers`（改为纯 CSS 合成属性过渡）并删 `lint-hygiene.mjs:390` 死规则；B. 保留未来重引入许可，仅放宽 `wave4` 测试与白名单 | **方案 A** |

### 5.2 按优先级排序的实施路线图（待确认并转入正式文档后执行）

1. **Wave E0（零风险物理隔离与契约盲区止血，P0/P1）**：
   - `build-web-eval` 改输出至 `apps/web/dist-eval`（加入 `.gitignore`），`evals/web/cdp/env.mjs` 传 `--assets ../web/dist-eval`，`release.yml` 补入 `make build-web` 零泄漏门禁；
   - 接入 `tsc --noEmit -p packages/contracts/tsconfig.json`、对齐跨包 TypeScript 版本并将 `Makefile` Go 测试扩至 `./cmd/... ./internal/...`；
   - 同步裁决更新 `AGENTS.md` §3 与 `docs/07-eval-framework.md` 漂移描述。
2. **Wave E1（Worker 测试保真度统一与 `eval-selftest`，P1）**：
   - 抽取共享 `apps/hub-worker/test/helpers/sqlite-d1.mjs`（开启 `.bind(undefined)` 抛 `D1_TYPE_ERROR`、`PRAGMA foreign_keys = ON` 与 `batch` 互斥锁）和统一 TS 加载器，`package.json` 改用通配发现测试；
   - 淘汰 `notify-queue.test.mjs` 334 行 `createMockDb` 迁回真实迁移链 SQLite，并将 `I-21` 补入 `evals/substrate/discord_invariants_test.go`；
   - 新增 `< 2s` 的 `evals/selftest.mjs`（遍历植错样本验证静态守卫与轨迹判分器 100% 非零退出）、`packages/contracts` `@ts-expect-error` 负向锁与 `evals/seeds/regression_seeds.txt`。
3. **Wave E2（重切 Tier 0 / Tier 1 节奏、CDP 去硬 `sleep` 与双通道不可变守卫，P0）**：
   - 按裁决 E2 拆分 `< 10s` `make eval-fast` 与 `~35–45s` `make eval-substrate`（`sync.Once` 预生成 `d1-template` 文件拷贝 + SQL 回拨租期替代 `6 × 3.5s` `Sleep` + `-parallel 4`）；
   - 将 CDP 403 处顶层固定 `sleep`（优先处理 `smoke.mjs` `React.lazy` 切换与 `runs.mjs` / `kanban.mjs` / `slice2.mjs` 重灾区）替换为 `waitUntil` 条件轮询，解耦 `make eval-ui` 使其压入 `<= 90–120s`；
   - 在 `ci.yml` 与 `release.yml` 落地双通道逐提交 `immutable-verifier-guard`（使 `audit-eval-harness.py` `CHECK-01` 归零）。
4. **Wave E3（Plane 2 契约门禁入 CI、真盲测打通与 P2 收尾，P0/P2）**：
   - 拆出单次隔离运行的 `make eval-contract`（`--repeat 1`、每场景清空可变业务表、修 `json.dumps` 紧凑分隔符与字段剥离口径、修 `curl`/`sleep` Python 安全写 JSON、删伪统计词）接入 `ci.yml` 与 `release.yml`；
   - 为 `ahub-fakeagent` 增加沙箱外行为计划队列解耦 `runs.prompt`，为 `E-01`–`E-15` 补齐前置 Seeder、自动问答协程、无暗示工作区命名与只读宿主 CLI/Node 运行时挂载，跑通 `make eval-live` 真实轻量模型 `Pass^3` 首轮基线；
   - 修复 `NativeActivityPane.tsx` 与 `BoardTopicTimeline.tsx` 的 `tabular-nums` 漏标并升级 `lint-hygiene.mjs` 邻域扫描，修复 `task-store.ts` 删 Run 漏清 `eventsByRunId` + 增加历史 LRU 上限 + CDP `JSHeapUsedSize` 断言，清理脆弱局部变量正则并沉淀首批 `evals/fixtures/cassettes/`。

---

## 6. 转化与闭环检查清单（迁入 `resolved/` 门禁）

本报告完成以下全部事项后，方可从 `reviews/pending/` 迁入 `reviews/resolved/`：

- [x] 决策项 `E1`、`E2`、`E3` 经确认并同步更新至 [docs/07-eval-framework.md](../../docs/07-eval-framework.md)、[docs/06-roadmap-and-verification.md](../../docs/06-roadmap-and-verification.md) 与 [AGENTS.md](../../AGENTS.md)
- [x] `python3 scripts/audit-eval-harness.py --repo .` 重新运行达成 `FAIL=0`（实测 `FAIL=0 · WARN=0 · PASS=7 · SKIP=1`）
- [x] Wave E0–E3 全部改造通过「必败变异体 / 植错样本非零退出 → 修复后转绿 `0`」成对验证（含 `make eval-selftest` `0.99s` 自动化植错自检、`@ahub/contracts` 12 处 `@ts-expect-error` 负向类型锁、`lint-hygiene.mjs` JSX 子树祖先栈先红后绿）
- [x] Tier 0（`make eval-fast` 热缓存 **`2.89s`** / 冷缓存 **`8.52s`** `< 10s`）、Tier 1（`make eval-substrate` **`40.44s`**、`make eval-ui-smoke` **`11.90s`**、`make eval-contract` **`14.87s`** `15/15` + `E-11 --repeat 13` **`9.11s`**）与全量 `make eval-ui`（**`116.35s <= 120s`**，`CLS=0`，`heapDelta=179KB`）实测耗时全部落入规格预算内，生产 `apps/web/dist` 物理隔离零 `__AHUB_EVAL__` 泄漏，且本地 `pi` / `agy` 真机 `--driver live-cli` 盲测已打通并修复 `SKILL.md` 大日志 `--full` Token 爆炸隐患
