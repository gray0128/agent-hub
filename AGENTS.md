# AGENTS.md

本文件规定 `agent-hub` 仓库的工程契约、构建门禁与验证标准。

## 1. 纯 Go 双二进制架构

- `cmd/ahub`：节点守护进程与 CLI 客户端，强制 `CGO_ENABLED=0` 静态编译，支持 5 平台（`darwin/arm64`、`darwin/amd64`、`linux/amd64`、`linux/arm64`、`windows/amd64`），**禁止**引入 SQLite 依赖。
- `cmd/ahub-hub`：单二进制控制面（`internal/hub`：6 表 SQLite WAL + 内存 WS Broker + 30s 租约回收协程 + `go:embed` 极简管理页），强制 `CGO_ENABLED=0` 静态编译（使用纯 Go `modernc.org/sqlite`）。
- 外部输入（HTTP JSON、WebSocket 帧、本地配置文件）仅在边界解析与校验一次；内部模块传递强类型结构。

## 2. CLI 与守护进程纪律

- 支持 `--json` 的 CLI 子命令在传入 `--json` 时，`stdout` 仅输出单个合法 JSON 对象（含参数解析失败场景）；诊断日志与进度提示统一输出至 `stderr`。
- 读取长文本 Prompt 的命令须支持 `-`（从 `stdin` 读取）。
- `ahub node serve` 必须以独立进程组（Unix `Setpgid: true`）启动本地 Coding Agent 子进程；收到 `hub.abort` 或超时时终止整个进程组（`-pgid`）。
- 启动子进程前必须执行最小环境变量白名单过滤，显式剥离 `AHUB_TOKEN` 等控制面凭据。

## 3. 核心不变量（由 `go test -race ./...` 守卫）

1. 终态不可变：已进入 `done` / `failed` / `cancelled` 的 Run 拒绝任何晚到写回（`HTTP 409 INVALID_STATE_TRANSITION`）。
2. 租约过期不重放：超过 `lease_expires_at` 的活跃 Run 由回收协程置为 `failed (NODE_LEASE_EXPIRED)`，禁止自动重入队列。
3. 目录互斥与并发上限：`POST /api/v1/nodes/:id/claim` 在单事务内强制 `(node_id, workdir)` 互斥与 `max_concurrency` 上限。
4. 断线重连零饥饿：节点完成 `node.hello` 握手后立即触发 `claim` 扫描。
5. 进程组中止：`POST /api/v1/runs/:id/cancel` 经 `hub.abort` 终止整个子进程组并释放目录锁。
6. 凭据安全：`api_keys` 仅存 SHA-256 摘要，绝不存储或回显明文；绝不在代码、文档或夹具中提交真实 Token 或私有主机地址。

## 4. 验证标准

- 任何代码改动须通过 `make test`（`go test -race ./...`）与 `make build-cross`。
