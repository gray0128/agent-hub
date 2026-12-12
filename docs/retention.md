# 扩展域冻结决策

低频功能会持续增加迁移和评测成本。协同板、DAG 和结构化结果仍冻结扩张，ACP 只保留单试点。解冻取决于自然采用量，不能按日期自动解冻。复盘口径与解除条件见 [Gate B1](https://github.com/gray0128/agent-hub/issues/6)。

早期零写入统计不能证明列已废弃。`remote_control_url` 仍用于[审批状态](../apps/hub-worker/src/domains/runs/repo.ts)。迁移前核查实际读写和旧节点兼容性。
