# 技术调研报告台账

本目录用于集中归档独立于正式规格目录（`docs/`）之外的技术调研、方案选型与可行性评估报告，并按处理状态物理隔离：

- `pending/`：待决策、待转化为正式 RFC/规格文档，或已转化为正式文档但尚未完成全部实施与验证闭环的调研报告。
- `converted/`：结论已全部转化为正式项目文档（`docs/` 或 `docs/rfcs/`）且对应实施与验证均已闭环的调研报告。

> **治理边界**：调研报告仅作方案评审与技术选型参考，**严禁直接作为开发、重构或联调实施依据**。任何报告中的结论与建议，均须先经确认并转化为正式项目文档正文内容后方可实施；全部转化并验证闭环后，方可从 `pending/` 移入 `converted/` 并更新下方台账。

## 调研报告状态台账

| 报告 ID | 日期 | 报告文件 | 状态 | 转化后的正式文档 | 闭环进度说明 |
| --- | --- | --- | --- | --- | --- |
| `RES-20261208-DISCORD-BOT` | 2026-12-08 | [2026-12-08-discord-online-bot-architecture.md](converted/2026-12-08-discord-online-bot-architecture.md) | `converted` | [RFC-0005-discord-online-assistant-bot.md](../docs/rfcs/RFC-0005-discord-online-assistant-bot.md)（`Accepted` / 已上线） + [Slice 0 Spike](../docs/spikes/2026-12-08-rfc-0005-discord-bot-spike.md) | 已定案 `RFC-0005`（`Q1`–`Q6` 全选 A）并完成 Slice 0 实机 Spike（`0b07a34`）、Phase A Slice 1–4 代码与 42 项单测（`60b9cc0`）及 Phase B `nuc` 真机上线与 `#菠小菜` 6 项 E2E / 双 Bot 共存验收，正式归档至 `converted/` |
