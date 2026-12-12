# 生产边界

## Cloudflare

[实例配置](../apps/hub-worker/wrangler.jsonc)包含 D1、Durable Object、队列、定时器和静态资源绑定。部署前核对目标账户、域名、数据库及[迁移顺序](../apps/hub-worker/migrations/)。[主分支工作流](../.github/workflows/ci.yml)在配置部署凭据后可能直接迁移远端 D1 并发布，回滚 Worker 不会回滚数据。

运行时机密通过 Worker Secrets 注入，字段见 [Env](../apps/hub-worker/src/types.ts)。仅在本地测试启用 `ALLOW_LOOPBACK_PUSH_FOR_TEST`。

- 管理员冷启动只配置 `BOOTSTRAP_ADMIN_TOKEN_SHA256` 摘要。生产登录核对 `CF_ACCESS_TEAM_DOMAIN` 与 `CF_ACCESS_AUD`，避免 Access 应用与目标域名错配。
- 轮换 `WEBHOOK_ENCRYPTION_KEY` 时，把旧值保留在 `WEBHOOK_ENCRYPTION_KEY_PREV`。确认旧密文已迁移后再撤销，否则既有通知地址可能无法解密。
- Web Push 的 VAPID 公私钥必须配对，更换前考虑浏览器重新订阅。节点只需出站 HTTPS/WSS，无需开放入站端口。

## 宿主

Discord Bot 的[环境样例](../apps/discord-bot/deploy/bot.env.example)、[服务单元](../apps/discord-bot/deploy/ahub-discord-bot.service)与[回滚脚本](../apps/discord-bot/deploy/upgrade-nuc.sh)独立于 Worker。替换发布目录前保留持久数据及密钥，恢复旧版本前核对 SQLite 格式。

`agy-desktop` 连接用户自己的桌面会话。取消只尽力脱离，不能承诺杀死桌面进程或提供每轮独立沙箱。远控服务由宿主管理，节点只探测。即使无法生成跳转链接，也要保留人工审批现场。
