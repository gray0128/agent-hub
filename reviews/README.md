# 架构与代码审查报告台账

本目录用于集中归档独立于正式规格目录（`docs/`）之外的架构审计、代码审查与治理评估报告，并按处理状态物理隔离：

- `pending/`：待决策、待转化为正式文档，或已转化为正式文档但尚未完成全部实施与验证闭环的审查报告。
- `resolved/`：结论已全部转化为正式项目文档（`docs/` 或 `docs/rfcs/`）且对应实施与验证均已闭环的审查报告。

> **治理边界**：审查报告仅作评审决策依据与审计留痕，**严禁直接作为开发、重构或联调实施依据**。任何报告中的结论与建议，均须先经确认并转化为正式项目文档正文内容后方可实施；全部转化并验证闭环后，方可从 `pending/` 移入 `resolved/` 并更新下方台账。

## 审查报告状态台账

| 报告 ID | 日期 | 报告文件 | 状态 | 转化后的正式文档 | 闭环进度说明 |
| --- | --- | --- | --- | --- | --- |
| `REV-20261203-ABLATION` | 2026-12-03 | [2026-12-03-first-principles-ablation-study.md](resolved/2026-12-03-first-principles-ablation-study.md) | `resolved` | [RFC-0004-ablation-driven-simplification.md](../docs/rfcs/RFC-0004-ablation-driven-simplification.md)、[01](../docs/01-architecture.md)–[07](../docs/07-eval-framework.md) | Wave A0–A3 本地实施与全量三平面门禁（MG-16 五组变异、`eval-fast` `3.32s`、`eval-ui-smoke` `8.93s`、`eval-ui` 11 阶段 `CLS=0`、`eval-substrate` `40.58s`、`eval-contract` `15/15`、`build-web`、`build-cross`、`check-eval-immutability.mjs`）全部闭环并迁入 `resolved/`；`Gate B1` 扩展域冻结纪律生效中，待 `2027-01-02` 执行 30 天自然业务留存复盘 |
| `REV-20261202-EVAL` | 2026-12-02 | [2026-12-02-eval-harness-audit.md](resolved/2026-12-02-eval-harness-audit.md) | `resolved` | [07-eval-framework.md](../docs/07-eval-framework.md)、[06-roadmap-and-verification.md](../docs/06-roadmap-and-verification.md)、[AGENTS.md](../AGENTS.md) | `E1`–`E3` 裁决与 Wave E0–E3 全部转化并验证闭环：`audit-eval-harness.py` `FAIL=0`、`make eval-fast` `2.89s`（冷 `8.52s`）、`make eval-substrate` `40.44s`、`make eval-contract` `14.87s`（`15/15`）、`make eval-ui-smoke` `11.90s`、`make eval-ui` `116.35s`（`CLS=0`、`heapDelta=179KB`）、`dist-eval` 物理隔离与真机 `live-cli` 盲测全部通过 |
| `REV-20261201-KEEL` | 2026-12-01 | [2026-12-01-keel-architecture-health-audit.md](resolved/2026-12-01-keel-architecture-health-audit.md) | `resolved` | [RFC-0003-architecture-consolidation.md](../docs/rfcs/RFC-0003-architecture-consolidation.md) | Wave 0–4 本地实施与全量回归门禁（`make test-unit` / `eval-fast` / `eval-ui-smoke` / `eval-ui` / `eval-agent` / `build-web` / `build-cross`）全部闭环并迁入 `resolved/`；远端 D1 `0013`/`0014` 迁移与发版部署待用户显式确认后按 RFC-0003 §6 执行 |
