# Telegram 双向消息机器人

用户私聊机器人，机器人把消息转发到管理员群的独立话题；管理员在话题里回复，机器人把回复转发给用户。

## Docker 部署

复制 `.env.example` 为 `.env`，填写 Bot Token、管理员 Telegram ID、话题群 ID、Webhook 地址和 Webhook 密钥。Webhook 地址使用 HTTPS 并以 `/webhook` 结尾。将公网域名反代到 `127.0.0.1:13000` 后执行 `docker compose up -d`。已有部署可以挂载原数据目录并从数据库读取原来的机器人设置。本地测试可以用 `docker build -t telegram-chatbot .` 构建镜像。

## 验证

第一次发送消息时，机器人会暂存该消息并发一道选择题。🇨🇭 表示加法，🇧🇼 表示减法，🇯🇲 表示乘法。四个选项分别是同一组数字的和、差、积、商。答对后，机器人会转发暂存的第一条消息。默认时限为 300 秒，允许答错 3 次。

`/reset` 重置自己的验证状态并立即发新题。管理员可用 `/reset 用户ID` 要求指定用户在下次联系时重新验证。重置会使旧题和旧验证链接失效。

Turnstile 回退需要 `TURNSTILE_HOSTNAME`、`TURNSTILE_SITE_KEY` 和 `TURNSTILE_SECRET_KEY`。可在 Telegram 管理菜单里打开或关闭。启用后，答题消息会提供 Turnstile 按钮，在 Telegram 的 Mini App 内打开。通过验证后自动关闭并回到聊天。

## 管理

| 命令 | 操作 |
| --- | --- |
| `/admin`、`/help` | 打开管理菜单、查看命令 |
| `/stats`、`/search 查询`、`/info 用户ID` | 查看统计和用户资料 |
| `/conversations`、`/history 用户ID` | 浏览最近会话和历史消息 |
| `/send 用户ID 文字` | 发送消息。也可以回复一条媒体消息并运行 `/send 用户ID` |
| `/ban`、`/unban`、`/wl`、`/unwl`、`/whitelist` | 管理封禁和白名单 |
| `/filters`、`/addfilter`、`/delfilter` | 管理消息过滤规则 |
| `/settings`、`/set KEY VALUE` | 查看和修改机器人设置 |
| `/deletechat 用户ID`、`/deleteuser 用户ID` | 删除会话或用户资料 |
| `/audit`、`/webhook`、`/chatid` | 查看审计日志、Webhook 状态和聊天 ID |
| `/database [kv\|d1\|hyperdrive]` | 查看或切换存储 |
| `/backup`、`/restore`、`/clear_data` | 导出加密备份、回复备份文件进行恢复、清除业务数据。需配置 `BACKUP_PASSWORD` |

管理命令在管理员和机器人的私聊中运行。`/chatid` 也可在群内运行。备份文件使用服务器上的 `BACKUP_PASSWORD` 加密。恢复保留当前机器人凭证、管理员名单和群设置。

运行 `npm ci`、`npm ci --prefix server`、`npm run lint` 和 `npm test` 检查代码。
