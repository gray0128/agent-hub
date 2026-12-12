# agent-hub

通过 Web 或 `ahub` 把编码任务发给工作机。工作机只需出站连接，断线时未领取的任务留在云端。失联前已领取的任务可能已经改过文件，租约过期后请先检查工作区再重试。

## 接入

默认控制面为 [ahub.bobocai.win](https://ahub.bobocai.win)。自建实例请替换域名并设置 `AHUB_URL`。

- 执行任务的机器使用[节点安装指南](https://ahub.bobocai.win/dl/bootstrap.md)（[模板](apps/hub-worker/src/bootstrap.md)）。
- 只派单的 Bot 使用[调用端安装指南](https://ahub.bobocai.win/dl/client-bootstrap.md)（[模板](apps/hub-worker/src/client-bootstrap.md)），每个 Bot 使用独立凭据。Webhook 回调指令从控制台复制。
- 调度入口见 [ahub 技能](skills/ahub/SKILL.md)，协作、定时与结构化结果见[扩展参考](skills/ahub/references/coordination-and-dag.md)。

## 开发与运维

使用 Go 1.24、Node.js 22、pnpm 10 和 `npm i -g @0xff-ai/ael@0.2.0`。运行 `pnpm install --frozen-lockfile`，再运行 `make eval-fast ael-check`。其他入口见 [Makefile](Makefile)、[仓库指引](AGENTS.md) 和 [AEL 契约](.ael/system.k)。

部署前核对[生产边界](docs/operations.md)和[扩展域冻结决策](docs/retention.md)。Discord Bot 独立部署，可选安装 [my-note 桌面插件](apps/discord-bot/mynote-plugin/README.md)。
