# 用聊天软件收发任务

[返回首页](../README.md) · [机器人命令](commands.md) · [配置文件](config.md#配置文件)

只想在聊天软件里用 Courier，装好电脑端就行。安卓客户端、ZeroTier 和中转都可以跳过。电脑没有公网地址，优先用企业微信智能机器人或 QQ 的长连接。

| 已经在用 | 电脑怎么收消息 |
| --- | --- |
| [企业微信智能机器人](#企业微信智能机器人)、[QQ](#qq)、[Discord](#discord) | 电脑主动连出去 |
| [Telegram](#telegram) | 机器人轮询 |
| [企业微信自建应用](#企业微信自建应用)、[微信公众号](#微信公众号)、[飞书](#飞书) | 平台回调，需有能访问到的 HTTPS 地址 |
| [邮件](#邮件) | IMAP 查未读邮件，SMTP 回信 |

从 [`.env.cursor.example`](../.env.cursor.example) 或 [`.env.codex.example`](../.env.codex.example) 复制一份 `.env`。已有配置就直接改原文件。下文每段只列对应平台的配置，把示例值换成自己的。多个机器人可以共用同一份文件。

**先填白名单。** 这几种接入的白名单留空时不限制对应的用户、群或发件人。群聊里会话名、项目名和回复对其他人也可见，建议先在私聊里试。多个 ID 用英文逗号分隔。

Courier 会[拦截部分索要凭据的消息、遮住部分敏感字段](../src/security/TextSecurityGuard.ts)，也有识别不出来的情况。别往对话里发密码、令牌和完整的 `.env`。

## 企业微信智能机器人

在企业微信管理后台创建智能机器人，API 模式选长连接，记下 BotID 和长连接 Secret。用这种方式不用填接收消息 URL。

```dotenv
WECOM_AIBOT_ENABLED=true
WECOM_AIBOT_BOT_ID=你的BotID
WECOM_AIBOT_SECRET=你的长连接Secret
WECOM_AIBOT_ALLOWED_USER_IDS=zhangsan
```

还不知道自己的 `userid`，可以先把白名单填成 `pending`，启动 Courier，给机器人发 `/whoami`。把返回的 `userid` 填回去，再重启。身份查询在检查白名单之前处理。

收到 `WeCom intelligent robot authenticated` 日志后，私聊发「菜单」。能看到按钮就直接点。文字消息会在原回复里更新进度，语音按转写结果处理。图片和文件要先[切到 CDP 窗口](commands.md#图片和文件)。连发几条任务会按用户排队。

私有部署可改 `WECOM_AIBOT_WS_URL`，默认 `wss://openws.work.weixin.qq.com`。如果手里的是企业 ID、AgentId 和应用 Secret，用下面的[自建应用](#企业微信自建应用)。

## QQ

在 [QQ 开放平台](https://q.qq.com) 建机器人，取 AppID 和 AppSecret，打开要用的单聊、群聊事件权限（`GROUP_AND_C2C_EVENT`）。默认用 WebSocket。

```dotenv
QQ_ENABLED=true
QQ_APP_ID=你的AppID
QQ_APP_SECRET=你的AppSecret
QQ_EVENT_MODE=websocket
QQ_ALLOWED_OPEN_IDS=pending
QQ_ALLOWED_GROUP_OPEN_IDS=pending
```

启动 Courier，私聊机器人发 `/whoami`（也可以用 `/id` 或 `/openid`），把返回的 `user_openid` 填进 `QQ_ALLOWED_OPEN_IDS`。这里填 QQ 号没用。只用私聊，群白名单可以保留 `pending`。

需要群聊时，在群里 @ 机器人发 `/whoami`。把 `group_openid` 填进 `QQ_ALLOWED_GROUP_OPEN_IDS`。群消息还会用 `member_openid` 检查 `QQ_ALLOWED_OPEN_IDS`，如果和私聊 ID 不同，把允许操作的成员 ID 也加进去。改完重启。

私聊会持续更新同一条消息，内容过长或长时间没有新进度时会分条发。群聊最多发两次进度预览，最后单发结果。按钮不可用时，直接发「切换会话」等文字。

以下几项按需配置。

- 有公网回调时可把 `QQ_EVENT_MODE` 改成 `webhook` 或 `both`。回调地址是 `/platform/qq/events`，API 地址 `QQ_API_BASE` 默认为 `https://api.bot.qq.com`。
- 单聊快捷菜单可以直接发「菜单」。使用事件回调时，把 `feature_id` 填入 `QQ_MENU_FEATURE_ID`。用 Webhook 还要订阅 `INTERACTION_CREATE`。
- 有审核通过的主页按钮模板时，填 `QQ_KEYBOARD_TEMPLATE_ID`。模板按钮分别发送「本窗新对话」「切换会话」「切换已有窗口」「查看进度」「启动或重开」「更多操作」。

## Telegram

给 [BotFather](https://t.me/BotFather) 发 `/newbot`，把拿到的 token 和自己的数字用户 ID 写进配置。Telegram 用 token 启用，不用另设开关。

```dotenv
TELEGRAM_BOT_TOKEN=你的机器人Token
TELEGRAM_ALLOWED_USER_IDS=123456789
```

启动后发 `/start`，用 `/help all` 看命令。`TELEGRAM_REQUEST_TIMEOUT_MS` 不填时，代码默认用 `120000` 毫秒。部分示例文件显式写了 `30000`，复制后会按文件里的值执行。

## Discord

```dotenv
DISCORD_ENABLED=true
DISCORD_BOT_TOKEN=你的机器人Token
DISCORD_ALLOWED_USER_IDS=123456789
```

机器人要能读取消息正文。用文字发 `/help` 或 `/targets`，没有 Telegram 的行内按钮。

## 需要公网回调的配置

下面的路径都相对于你的公网域名。例如把 `https://bot.example.com/platform/wecom/callback` 转发到 `http://127.0.0.1:8787/platform/wecom/callback`。只转发用到的回调路径。这个端口还提供[可以下发任务的 HTTP 接口](http.md)，不要把整个端口映射到公网。

### 企业微信自建应用

在应用管理里创建自建应用，配置接收消息的 URL、Token 和 EncodingAESKey。回调路径是 `/platform/wecom/callback`，支持 GET 校验和 POST 消息。

```dotenv
WECOM_ENABLED=true
WECOM_CORP_ID=你的企业ID
WECOM_AGENT_ID=1000002
WECOM_SECRET=你的应用Secret
WECOM_TOKEN=你的回调Token
WECOM_AES_KEY=你的43位EncodingAESKey
WECOM_ALLOWED_USER_IDS=zhangsan
```

应用会分条发送进度和最终回复。自定义菜单用 `CLICK` 事件时，键值填 `courier_menu`。企业微信的交互卡片只供发起人操作，过期或服务重启后重新发「菜单」。`WECOM_API_BASE` 默认是 `https://qyapi.weixin.qq.com`。

### 微信公众号

服务器配置填 `/platform/wechat/callback`，支持 GET 校验和 POST 消息。使用加密消息时填 `WECHAT_AES_KEY`。

```dotenv
WECHAT_ENABLED=true
WECHAT_APP_ID=你的AppID
WECHAT_APP_SECRET=你的AppSecret
WECHAT_TOKEN=你的回调Token
WECHAT_AES_KEY=
WECHAT_ALLOWED_OPEN_IDS=你的OpenID
```

先从微信给公众号发消息。Courier 通过客服消息接口回文字，受平台回复窗口限制。自定义菜单也可以用 `CLICK` 和 `courier_menu`。`WECHAT_API_BASE` 默认是 `https://api.weixin.qq.com`。

### 飞书

订阅 `im.message.receive_v1`，事件地址填 `/platform/feishu/events`。用发送人的 `open_id` 配置白名单。

```dotenv
FEISHU_ENABLED=true
FEISHU_APP_ID=你的AppID
FEISHU_APP_SECRET=你的AppSecret
FEISHU_VERIFICATION_TOKEN=你的VerificationToken
FEISHU_ENCRYPT_KEY=你的签名校验Key
FEISHU_ALLOWED_OPEN_IDS=你的OpenID
```

[当前实现](../src/platform/FeishuService.ts)读取 JSON 里的文字消息，向发送人回信。`FEISHU_ENCRYPT_KEY` 用于检查请求签名，代码没有解密加密事件正文的步骤。

## 邮件

建议单独准备一个邮箱。Courier 会轮询收件箱，把纯文本正文的第一行非空文字当作命令。它会把处理过的邮件标成已读，白名单外的邮件也一样。

```dotenv
EMAIL_ENABLED=true
EMAIL_ALLOWED_FROM=me@example.com
EMAIL_IMAP_HOST=imap.example.com
EMAIL_IMAP_PORT=993
EMAIL_IMAP_SECURE=true
EMAIL_IMAP_USER=bot@example.com
EMAIL_IMAP_PASS=你的收信凭据
EMAIL_SMTP_HOST=smtp.example.com
EMAIL_SMTP_PORT=587
EMAIL_SMTP_SECURE=false
EMAIL_SMTP_USER=bot@example.com
EMAIL_SMTP_PASS=你的发信凭据
EMAIL_POLL_INTERVAL_MS=30000
```

轮询间隔最短 10 秒。邮件走[调试窗口或 Cursor API](config.md)，不能选择 Codex 本机会话和 Cursor 本机窗口。

## 验证接入

改完配置重启 Courier。在本机打开 [`/health`](http://127.0.0.1:8787/health)，看 `adapters` 有没有对应的名字。这里列的是已启用的渠道，凭据对不对还要看连接日志和实际回复。

先发 `/help`，再按[机器人命令](commands.md)选一个会话，发 `/last` 核对上下文。这几步都不用让 IDE 执行新任务。
