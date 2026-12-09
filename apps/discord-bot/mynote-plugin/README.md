# `ahub-routines` (`my-note` 桌面辅助插件)

`ahub-routines` 是 `@ahub/discord-bot`（RFC-0005 v1.2）的配套桌面编辑辅助插件，基于 `my-note` D12 `exec` Python 3.10+ 标准库 Worker 规范实现（零第三方依赖）。

## 定位与安装边界

- **仅安装于桌面编辑机**（macOS / Omarchy / Windows 桌面端），用于编辑期模板生成、安全启停切换、全量周期任务表格总览与保存时即时校验 `Toast`。
- **`nuc` 守护端与手机 PWA 无需安装**：实际周期对账、防提权门禁与调度执行由运行在 `tailscale-nuc` 上的 `@ahub/discord-bot` 负责；`scripts/package.mjs` 会自动将该目录从 `nuc` 部署包中剔除。

## 安装与验证

```bash
./apps/discord-bot/mynote-plugin/install.sh
```

可选自定义选项（与 Bot 侧配置一致）：

```bash
mynote ext config ahub-routines --set target_buffer=routines --set default_timezone=Asia/Shanghai --set max_routines=20
```

## 提供的动作

| 插槽 | 动作 ID | 说明 |
| --- | --- | --- |
| `command` | `new-routine` | 在 `routines` Buffer 插入标准 `ahub-routine/v1` Markdown + Frontmatter 模板块（首次自动建 Buffer） |
| `command` | `toggle-routine` | 使用乐观锁安全翻转当前任务块的 `enabled` 开关 |
| `inspector` | `inspect-routines-table` | 扫描 `routines` Buffer 内全部任务块，生成含状态、中文周期、下次触发时间与异常诊断的二维表 |
| `inspector` | `inspect-routine-kv` | 展开当前任务块的全部字段、未来 3 次触发时间及 `pinned_dispatch` 审批提示 |
| `reactor` | `on-routine-saved` | 严格隔离 `target_buffer`，保存瞬间完成语法/Cron/时区/重名校验并弹出 `Toast` |
