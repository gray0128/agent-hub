# agent-hub

纯 Go 跨机 Coding Agent 调度与执行底座，由两个零运行时依赖的静态二进制构成：

- `ahub-hub`：单机控制面（SQLite WAL + 内存 WebSocket Broker + 30s 租约回收 + 内嵌极简单页 UI），推荐绑定本机回环并经 Tailscale Serve 在私网内暴露 HTTPS/WSS。
- `ahub`：节点守护进程（`ahub node serve`，支持 ACP / `agy-desktop` / `pi` / 通用 CLI）与命令行客户端。

## 快速构建与测试

```bash
make test         # go test -race ./...
make build        # 构建 bin/ahub
make build-hub    # 构建 bin/ahub-hub
make build-cross  # 交叉编译 5 平台 ahub 与 Linux ahub-hub
```

## 部署控制面 (`ahub-hub`)

参见 [deploy/nuc/](deploy/nuc/) 中的 systemd 单元（含旁路由资源让位与 `VACUUM INTO` 热备份）与环境变量示例：

```bash
# 1. 启动服务（仅监听 127.0.0.1:8787）
ahub-hub serve --listen 127.0.0.1:8787 --db /var/lib/ahub-hub/hub.db

# 2. 签发受管 API Key（仅存 SHA-256 摘要）
ahub-hub key create --db /var/lib/ahub-hub/hub.db --name admin --scope admin --allow-unsandboxed
ahub-hub key create --db /var/lib/ahub-hub/hub.db --name node-workstation --scope node --node workstation

# 3. 经 Tailscale 私网暴露 HTTPS/WSS（零公网暴露）
tailscale serve --bg http://127.0.0.1:8787
```

## 常用 CLI

```bash
ahub auth login --url https://hub.example.com --token-stdin
ahub nodes --online
printf '%s\n' "检查构建状态" | ahub run --node workstation --dir ~/workspace/demo --agent agy-desktop -
ahub runs --limit 20
ahub wait <run_id>
ahub result <run_id>
ahub cancel <run_id>
ahub activity
ahub update
```
