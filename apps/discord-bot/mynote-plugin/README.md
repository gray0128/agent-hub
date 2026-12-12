# ahub-routines

在安装了 my-note 和 Python 3.10+ 的桌面编辑机运行 [install.sh](install.sh)。守护机和手机无需安装。插件只负责编辑，实际调度由独立运行的 Bot 完成。

非默认配置需与 Bot 的缓冲区、时区及任务上限一致。

```sh
mynote ext config ahub-routines --set target_buffer=routines --set default_timezone=Asia/Shanghai --set max_routines=20
```
