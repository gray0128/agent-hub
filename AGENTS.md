# AGENTS.md

`agent-hub` 构建 `cmd/ahub` 与 `cmd/ahub-hub` 两个 `CGO_ENABLED=0` 静态二进制；架构边界与核心不变量由 `.ael/system.k`、`make ael-check` 与 `make test` 机械化守卫。

- 改动包依赖、导出符号、状态流转或测试锚点：按 [AEL 指南](.agents/skills/ael/SKILL.md) 执行 `make ael-check`；未获显式授权前禁止运行 `ael lock`。
- 改动 `internal/cli/`：顶层子命令与退出码同步更新 `rootUsageText` 与 [ahub Skill](skills/ahub/SKILL.md)。
- 改动 `internal/agydesktop/`：`agy-desktop` 附着共享桌面会话且**无**每轮独立文件沙箱（`sandboxRequested` 仅记录调用方请求）；取消仅 `Detach`，禁止终止桌面会话（`TestAgyDesktopNonDestructiveAndNoSandboxBoundary`）。
