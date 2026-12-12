# agent-hub

- 改源码先用 [AEL](.agents/skills/ael/SKILL.md) 的 `ael contract <文件>` 找绑定测试。改完跑 `make eval-fast` 和 `ael check --strict --depth`。签名漂移先评审，别自动刷新锁。
- 改 D1、帧或 CLI，先核对 [协议类型](packages/contracts/src/index.ts)、[Schema](docs/schemas/) 和调用方。CLI 参数错误走 `failUsage`，避免在 `--json` 的 stdout 混入提示。
- 改 Web 交互跑 `make eval-ui-smoke`。层级用布局表达，避免卡片套卡片。
- 改评测单独用 `[eval-only]` 提交，先用 `make eval-selftest` 证明能检出植错。
