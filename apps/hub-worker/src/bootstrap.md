# ahub 执行节点

仅在本机需要执行任务时安装守护服务。只用 `ahub node status --json` 查看配置，不读取或回显凭据、令牌和 `node.json`。

## 安装或升级

先检查 PATH、`~/.local/bin` 和 Windows 的 `%LOCALAPPDATA%\Programs\ahub`。已有二进制用其完整路径执行 `ahub --url __HUB_URL__ update --json`，升级会尝试重载服务。首次安装按平台选一项。

macOS / Linux

```sh
curl -fsSL __HUB_URL__/dl/install.sh | AHUB_URL=__HUB_URL__ sh
export PATH="$HOME/.local/bin:$PATH"
```

Windows PowerShell

```powershell
$HubUrl = "__HUB_URL__"
$InstallDir = Join-Path $env:LOCALAPPDATA "Programs\ahub"
$TargetExe = Join-Path $InstallDir "ahub.exe"
$Manifest = Invoke-RestMethod -Uri "$HubUrl/dl/version.json" -UseBasicParsing
$Asset = $Manifest.assets.windows_amd64
$DownloadUrl = if ($Asset.url.StartsWith("/")) { "$HubUrl$($Asset.url)" } else { $Asset.url }
$TmpExe = Join-Path $env:TEMP ("ahub-" + [System.Guid]::NewGuid().ToString("N") + ".exe")
Invoke-WebRequest -Uri $DownloadUrl -OutFile $TmpExe -UseBasicParsing
if ($Asset.sha256) {
  $Actual = (Get-FileHash -Path $TmpExe -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($Actual -ne $Asset.sha256.ToLowerInvariant()) { throw "SHA-256 mismatch: expected $($Asset.sha256), got $Actual" }
}
New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
if (Test-Path $TargetExe) { Move-Item -Path $TargetExe -Destination "$TargetExe.old" -Force -ErrorAction SilentlyContinue }
Move-Item -Path $TmpExe -Destination $TargetExe -Force
$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not $UserPath) { $UserPath = "" }
if (($UserPath -split ";") -notcontains $InstallDir) {
  [Environment]::SetEnvironmentVariable("Path", $(if ($UserPath) { "$UserPath;$InstallDir" } else { $InstallDir }), "User")
  $env:Path = "$env:Path;$InstallDir"
}
$AHUB_BIN = $TargetExe
```

## 绑定

运行 `ahub skill install --json`，读取共享目录内的 `ahub/SKILL.md`，按需读取 `references/coordination-and-dag.md`。宿主使用独立技能目录时用 `ahub skill install --dir` 指向对应目录，如 `~/.grok/skills/ahub`，已有共享软链接则跳过。

1. 运行 `ahub node status --json`。已有令牌用 `ahub node init --json` 刷新探测，保留节点 ID 和工作区。仅在已有服务或用户要求激活时重启。
2. 首次接入若缺少令牌，运行 `ahub node init --url __HUB_URL__ --json`，报告节点 ID、工作区与可用 Agent，请管理员在 __HUB_URL__ 的「接入节点」签发该节点令牌。此时暂停激活。
3. 已提供新节点令牌时，通过标准输入执行 `ahub node init --url __HUB_URL__ --token-stdin --json`，自定义节点名用 `--id`。成功后执行 `ahub node service install --bin <二进制绝对路径> --activate --json`。

macOS 访问外置盘受限时，检查「完全磁盘访问权限」中的 `~/Applications/AhubDaemon.app`。Linux 注销后需要继续运行时检查用户 linger 设置。

## 验证版本和服务状态

```sh
"$AHUB_BIN" version --json
"$AHUB_BIN" node status --json
```

若 `service_installed: true`，还需检查用户级服务。
- **macOS**：`launchctl print "gui/$(id -u)/win.bobocai.ahub.node"`（确认 `state = running` 或 `pid` 存在）。
- **Linux**：`systemctl --user is-active ahub-node.service`。
- **Windows**：`schtasks /Query /TN "AhubNodeDaemon" /V /FO LIST`（确认计划任务已注册且最近状态为正在运行或已就绪）。

报告 `ahub` 当前版本号、`node_id`、`hub_url`、已启用 Agent 列表、`project_roots` 与系统托管服务状态（**严禁在汇报中出现任何 Token 原文**）。
