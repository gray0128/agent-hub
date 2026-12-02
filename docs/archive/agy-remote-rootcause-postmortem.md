# `agy` 远控审批断联事件架构复盘（脱敏归档）

> **归档声明**：本文档为历史架构复盘归档（依据 [RFC-0003](../rfcs/RFC-0003-architecture-consolidation.md) §4.5.3 与 [AGENTS.md](../../AGENTS.md) §4，已移除与个人本机代理、钥匙串及外部私有守护配置相关的运维细则，仅保留面向 `agent-hub` 仓库的通用架构结论）。现行权威规格请以 [01-architecture.md](../01-architecture.md)–[07-eval-framework.md](../07-eval-framework.md)（特别是 [04-ahub-cli-and-node-daemon.md](../04-ahub-cli-and-node-daemon.md) §4.2）为准。

---

## 1. 事件背景与根因抽象

在无头工作节点（如示例节点 `macmini`）上长期运行受控 `agy` 任务期间，当任务触发敏感工具审批（`NEEDS_HUMAN_APPROVAL`）并尝试获取远控审批链接时，曾暴露出三类架构边界混杂问题：

1. **控制面多写者冲突**：旧版 `internal/runner/adapters.go` 中的 `ensureRemoteControlURL` 在 `status` 探测未命中时，直接调用 `agy remote-control start` 改写宿主级服务配置，与宿主侧外置包装壳或系统服务管理器产生多写者竞态，导致守护配置被反复覆写与重启震荡。
2. **只读探测未校验真实运行态与本地健康状态**：部分 CLI 的 `status` 输出在守护进程已停止或本地授权失效时仍可能打印静态说明链接，若仅靠正则匹配 URL 会向用户返回不可达的虚假远控地址。
3. **节点执行面与宿主运维面职责越界**：OAuth 令牌刷新、本机网络出网策略与系统级服务监管属于宿主节点运维边界，不应由 `ahub node serve` 任务执行器在单次 Run 生命周期内隐式接管或修复。

---

## 2. 沉淀至 `agent-hub` 的架构不变量

本次复盘直接固化了 `agent-hub` 节点守护端面向外部 Agent 远控能力的四项设计约束：

| 编号 | 架构约束 | 具体要求 |
| --- | --- | --- |
| **A-1** | **守护配置单一写者（Single Writer）** | `ahub node serve` 对宿主外部 Agent 守护进程严禁执行 `start`、`stop` 或服务配置写入，只允许执行短超时只读探测（`probeRemoteControlURL`）。 |
| **A-2** | **审批态优雅降级而非误杀任务** | 当远控地址不可用（守护未运行、探测超时、输出未包含有效地址或本地凭证健康快照标记熔断/过期）时，任务仍正常进入 `needs_approval`（保留底层 `native_session_id` 与工作区现场），`run.state` 按 [ws-frames.schema.json](../schemas/ws-frames.schema.json) 省略空 `remote_control_url`。 |
| **A-3** | **显式可观测的降级事件与摘要** | 远控不可用时，节点向控制面发出 `approval_needed`（附 `remote_control_available: false` 与具体 `reason`）及 `system` 诊断事件（`stage: "remote_control_unavailable"`），并在退出型 `NEEDS_HUMAN_APPROVAL` 默认摘要中写明降级原因，确保 Web 控制台与外部通知可准确提示人工介入。 |
| **A-4** | **探测作用域严格收窄** | 远控探测仅在 `run.Agent == "agy"` 场景下执行，绝不对其他 Agent 触发多余外部子进程调用；同时 `agent-hub` 常规受控调度不以远控服务存活为前置条件（远控不可用仅影响审批跳转链接展示）。 |

---

## 3. 仓内落地与验证映射

上述约束已完整合入 `agent-hub` 代码与正式规范：

- **节点执行器改造**：[internal/runner/adapters.go](../../internal/runner/adapters.go) 将 `ensureRemoteControlURL` 重构为只读 `probeRemoteControlURL` 与可选 `checkLocalAuthHealthSnapshot`（无外部健康快照文件时透明跳过，保持零耦合），并移除全部 `agy remote-control start` 写路径。
- **自动化回归测试**：[internal/runner/adapters_test.go](../../internal/runner/adapters_test.go) 覆盖永不调用 `start` 哨兵断言、`not running` / 尾随标点过滤、健康快照熔断短路以及远控不可用时的 `needs_approval` 结构化降级事件与摘要断言。
- **现行权威规范**：[04-ahub-cli-and-node-daemon.md](../04-ahub-cli-and-node-daemon.md) §4.2 已正式规定 `agy` 仅允许只读探测远控守护状态，严禁调用 `start` 覆写宿主配置。
