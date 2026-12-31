# 用脚本访问 Courier

[返回首页](../README.md) · [配置文件](config.md#配置文件) · [机器人回调](im.md#需要公网回调的配置)

在电脑上跑着 Courier，就可以用 HTTP 查状态、发命令。即使没配任何机器人，默认的 `8787` 端口也会启动。想让任务在 Cursor 云端跑，另外看[下面的配置](#用-cursor-api-执行任务)。

**先检查这个端口谁能访问。** [HTTP 服务](../src/health/HealthServer.ts)没有限定只监听本机。默认没设 `BRIDGE_API_AUTH_TOKEN` 时，能连上这个端口的人就可以发任务。用防火墙限制访问，给聊天接口设置独立的随机令牌。机器人需要公网回调时，只转发对应的路径。

## 查服务状态

```powershell
Invoke-RestMethod 'http://127.0.0.1:8787/health'
```

`GET /health` 不要求令牌。更新后在电脑本机看 `version`，从其他机器访问时响应里没有这个字段。

| 字段 | 含义 |
| --- | --- |
| `service`、`ok` | 分别返回 `courier` 和 `true`，用来确认端口上的服务能响应 |
| `busy` | Courier 检测到还有任务、等待或传输时可能为 `true`。准备重启时也检查一下桌面上还在跑的工作 |
| `backend`、`ide` | 当前后端和 IDE |
| `adapters`、`im` | 已启用的渠道和聊天入口的状态。机器人能否收到消息，还要实际发一条试试 |

## 发送一条命令

`POST /v1/chat/completions` 接收 JSON。先发 `/help` 试一下，不会让 IDE 开始新任务。

在 Courier 的 `.env` 里设置 `BRIDGE_API_AUTH_TOKEN` 后重启。在调用端的 PowerShell 里，把同一个值放到环境变量 `BRIDGE_API_AUTH_TOKEN` 里。PowerShell 不会自动读取 Courier 的 `.env`。

```powershell
$headers = @{ Authorization = "Bearer $env:BRIDGE_API_AUTH_TOKEN" }
$body = '{"messages":[{"role":"user","content":"/help"}]}'
$result = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8787/v1/chat/completions' -Headers $headers -ContentType 'application/json; charset=utf-8' -Body $body
$result.choices[0].message.content
```

- 只处理 `messages` 里最后一条有内容的 `user` 消息。`content` 用字符串。前面的聊天记录不会一并发给 IDE。
- 所有请求共用 `http:default` 这个聊天。一个脚本切了窗口，另一个脚本发消息时可能已经换了项目。HTTP 走调试窗口或 Cursor API，不提供手机上的本机会话选择。
- 响应一次返回，暂不支持流式输出。`model` 原样回传，省略时返回 `courier`。填这个字段不会切换 IDE 里的模型。
- `401 unauthorized` 先核对 `Authorization: Bearer <令牌>`。`400 invalid json` 检查请求体，`400 missing user message` 检查消息角色和内容。

## 平台回调

| 平台 | 方法 | 路径 |
| --- | --- | --- |
| [企业微信自建应用](im.md#企业微信自建应用) | GET、POST | `/platform/wecom/callback` |
| [微信公众号](im.md#微信公众号) | GET、POST | `/platform/wechat/callback` |
| [飞书](im.md#飞书) | POST | `/platform/feishu/events` |
| [QQ Webhook](im.md#qq) | POST | `/platform/qq/events` |

这些路径各用平台自己的校验方式。`BRIDGE_API_AUTH_TOKEN` 只管上面的聊天接口。

## 用 Cursor API 执行任务

如果不想操作桌面窗口，可以让 Courier 把任务发给 Cursor 的云端 Agent。先确认允许把任务内容和仓库地址发给这个服务，再改 `.env`。

```dotenv
BRIDGE_BACKEND_MODE=api
BRIDGE_IDE_TARGET=cursor
CURSOR_API_KEY=替换成你的密钥
CURSOR_API_REPOSITORY=https://github.com/owner/repo
```

重启后发 `/diag` 核对仓库。第一条任务会创建 Agent，之后的消息追加到这个 Agent。用 `/last` 尝试读取会话内容。`/newchat` 清掉 Courier 记住的 Agent ID，下一条任务会重新创建。重启服务也会丢失这个 ID。

可以用 `CURSOR_API_REF` 指定分支，`CURSOR_API_MODEL` 指定创建任务时用的模型。`CURSOR_API_BASE_URL` 默认 `https://api.cursor.com`，`CURSOR_API_TIMEOUT_MS` 默认 30000 毫秒。

这个模式下手机本机入口、桌面控件和附件操作不可用。要切回来，把 `BRIDGE_BACKEND_MODE` 改回 `cdp`，再重启。请求细节见 [CursorApiBackend.ts](../src/backends/CursorApiBackend.ts)。
