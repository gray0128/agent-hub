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
# 1. 手动启动示例（已由 systemd 启动时跳过）
sudo -u ahub-hub /usr/local/bin/ahub-hub serve --listen 127.0.0.1:8787 --db /var/lib/ahub-hub/hub.db

# 2. 用服务账户签发密钥，明文只显示一次
sudo -u ahub-hub /usr/local/bin/ahub-hub key create --db /var/lib/ahub-hub/hub.db --name web-admin --scope admin
sudo -u ahub-hub /usr/local/bin/ahub-hub key create --db /var/lib/ahub-hub/hub.db --name node-workstation --scope node --node workstation

# 3. 经 Tailscale 私网暴露 HTTPS/WSS（零公网暴露）
tailscale serve --bg http://127.0.0.1:8787
```

SQLite 错误 14（`SQLITE_CANTOPEN`）表示数据库打不开。核对 `--db` 和服务账户对数据库及所在目录的读写权限。WAL 模式还需创建 `-wal` 和 `-shm` 文件。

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

## 工作目录与派发失败

先用 `ahub nodes --online --json` 查看目标节点的 `workspaces`。新任务的 `--dir` 可以填项目短名、带父目录的项目名或目标机器的绝对路径。路径以目标节点为准，避免让本机 Shell 展开远端路径。

```bash
printf '%s\n' "检查构建状态" | ahub run --node workstation --dir demo --agent pi -
```

Hub 优先匹配完整项目名，其次匹配唯一的路径后缀。线程和任务保存解析出的绝对路径，同一节点上的项目名和对应路径共用一个执行槽。续跑沿用原线程目录，切换目录需新建或分叉线程。显式绝对路径可以指向未登记的目录，节点在启动前检查目录。

| 错误码 | 处理方式 |
| --- | --- |
| `WORKDIR_NOT_FOUND` | 提交时返回 HTTP 400 表示节点未登记该项目。任务已创建后返回此码表示节点找不到目录。检查节点、挂载和实际路径。 |
| `WORKDIR_AMBIGUOUS` | 从 `error.details.candidates` 选择一个绝对路径。 |
| `WORKDIR_INVALID` | 检查路径是否为绝对路径，是否指向了普通文件。 |
| `WORKDIR_UNAVAILABLE` | 检查目录访问权限和存储状态。 |
| `SPAWN_FAILED` | 检查 Agent 可执行文件、解释器及进程启动错误。 |

## Web 控制台

用管理令牌登录 Hub 根页面。新建任务时先选节点，再选择已登记的项目或手动输入目录。切换节点会清空已选路径。

- 近期任务初次加载 50 条，实时连接建立后显示最近 100 条。按节点、状态、Agent 和来源组合筛选，或搜索指令、目录、任务 ID 和 Discord 线程 ID。筛选只作用于已加载的记录。
- 打开 `/?run=<run_id>` 查看指令、错误、输出和执行事件。事件按序号每次读取 100 条，默认保留 14 天。入队前被拒绝的请求不会生成任务记录。
- 失败或已取消的任务可以重试。重试在原线程当前上下文中创建新任务，沿用指令、Agent、模型、推理强度、超时和沙箱设置。原记录保留，新任务通过 `retry_of` 标记原任务。重试前确认已执行的操作可以重复。

## 派发回归验证

```bash
go test ./internal/hub -run 'TestWorkspace|TestTargetNodeWorkspace'
AHUB_TEST_CHROME=/path/to/chromium go test ./internal/hub -run TestWebDispatch -count=1
```

第一组使用临时 SQLite、真实 Hub 和节点进程执行测试脚本。第二组使用支持无头模式的 Chromium 验证项目选择、筛选、事件分页和重试，并核对数据库记录。未指定浏览器时跳过第二组。
