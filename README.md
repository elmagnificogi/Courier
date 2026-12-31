

# Courier

**用手机或聊天软件查看 AI 编程进度，回答提问，继续下发任务。**

通过 Telegram、企业微信智能机器人、微信公众号、QQ、Discord、邮件或 HTTP 客户端，远程控制本机的 Cursor、Codex、Windsurf、VS Code。
也可使用 [Courier 安卓端](docs/mobile.md) 通过 ZeroTier 直连或自建加密中转连接多台电脑，查看进度、回答提问和下发新任务。
开源的本地 IDE 桥接服务，带自愈诊断。

![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)
![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)



---



## 安卓手机连接多台电脑

同一部手机可以管理多台电脑。每台电脑各自运行 Courier，配对一次后自动重连。你可以只用 ZeroTier 直连，也可以[自建中转](docs/relay.md)，让手机和电脑跨网连接，无需 VPN。两条线路都可用时，手机优先尝试直连，连接慢时并行尝试中转，使用先接通的线路。

> 本文介绍 `main` 分支。使用 [GitHub Releases](https://github.com/elmagnificogi/Courier/releases/latest) 的安装包时，请以对应版本说明为准。各版本的变化见[更新记录](CHANGELOG.md)。安卓正式版与调试版签名不同，切换签名需要卸载原应用并重新配对。

### 连接电脑

- **[首次扫码配对](docs/mobile.md#安装和配对)** 时，先配置直连或中转，在电脑上启动 Courier，另开终端运行 `npm run mobile:pair`。手机点「配对」扫码，在电脑输入手机显示的 **6 位确认码**。从源码运行电脑端需要 Node.js 22.13 或更新版本。
- 中转已开启邀请且手机有签发权限时，可以**[用手机邀请新电脑](docs/mobile.md#用手机邀请新电脑)**。在新 Windows 电脑运行 `join-courier.cmd`，手机点「配对 → 生成邀请链接 → 生成链接」。把链接粘贴到新电脑，核对电脑名并输入 **8 位核对码**，最后在手机点「确认绑定」。旧电脑可以关机。
- 要**[切换连接线路](docs/mobile.md#双线路与升级)**，在「设置 → 每台电脑的连接线路」为每台电脑选择自动、仅直连或仅中转。在电脑运行 `npm run mobile -- status` 检查两条线路。

### 使用安卓首页

点右上角齿轮进入「设置 → 首页标签」，可以分别显示或隐藏以下三个标签。隐藏标签会保留配对、连接和任务记录。

- **工作台** 汇总各台电脑的任务。按「待回答」「进行中」「异常」筛选，或跨电脑搜索项目和会话。点任务或通知可以回到对应轮次。其他会话有新提问或结果时，前台也能收到提醒。
- **我的电脑** 列出电脑和窗口。点卡片右侧的「启动」，再选 [Cursor、Cursor Agents 或 Codex](docs/mobile.md#从手机启动电脑客户端)。需要解绑时，进入「设置 → 管理电脑」，点对应电脑的[「移除配对」](docs/mobile.md#管理授权)并确认。
- **任务记录** 按时间列出手机发出的任务。点放大镜搜索提问和回复正文，点「全文」查看完整记录。

### 继续对话

手机可以切换本机 Codex 会话并行下发任务。在执行中的对话里点「加入队列」安排后续工作，在「任务记录」管理尚未发送的任务。安卓系统分享支持把文字、图片和文件加入指定会话的草稿。详见[队列与长任务](docs/mobile.md#队列与长任务)。

在[手机设置](docs/mobile.md#手机设置)里可以管理电脑、调整顺序、选择默认电脑、开启加密离线阅读，以及手动检查新版。应用打开或回到前台时会自动检查，24 小时内最多一次，发现更新会在设置和对应的电脑卡片上显示红点。安装需要本人确认。新版电脑端支持重启服务。Windows 发布包可选开启[远程升级与失败回滚](docs/mobile.md#版本检查与服务维护)。

当前对话和历史消息中，你发送的气泡靠右，AI 回复靠左。长按消息可选择并复制文字。支持[分页查看历史、置顶和收藏会话](docs/mobile.md#工作台与历史会话)、通知栏答题、[保存草稿和重试](docs/mobile.md#草稿回执与重试)。点[「文件」](docs/mobile.md#图片文件与代码差异)可以上传截图和文档、下载共享文件，或查看电脑已授权的 Git 代码差异。

在「Codex 本机会话」点右上角「＋」，可选择这台电脑的近期项目。发送第一条消息时才新建对话，每个项目的草稿分开保存。查看历史不会占用 Codex 会话。Courier 自行执行的任务使用独立的 Codex 进程，结束后退出，方便回到电脑继续。执行期间同一会话仍可能限制其他客户端写入。

在「我的电脑」选择 Codex 本机会话、Cursor 本机窗口或可用的调试窗口。Windows x64 上普通启动的 Cursor 可以通过系统辅助功能连接安卓端，支持原生题卡、文字回答、下发任务和查看结果。详见 [安装、文件共享、权限和使用限制](docs/mobile.md)。

安卓、QQ、企业微信共用任务状态、进度去重、内容脱敏和最终结果处理逻辑。各渠道按自身能力显示流式消息或分段文字。

## 在 IM 中直接连接本机 IDE

QQ、企业微信智能机器人、企业微信自建应用、微信公众号、Telegram、飞书和 Discord 可以直接使用与安卓相同的本机接入。电脑端使用 Node.js 22.13 或更新版本，保留默认配置 `BRIDGE_BACKEND_MODE=cdp`。无需配对手机、启用手机服务、连接 ZeroTier 或配置中转。请先配置对应机器人的用户白名单，尤其要注意群聊里的会话标题和回复对其他成员也可见。

1. 发「菜单」看当前入口，发「切换已有窗口」或 `/targets` 查看所有入口。选择带「本机」的项目即可免调试使用。也可以用 `/target 2` 选择列表第 2 项。
2. 发「切换会话」或 `/sessions`，核对项目名和标题，再点编号或发 `会话2`。发「上条回复」或 `/last` 核对上下文。仅查看和切换不会发送任务。
3. 直接发文字任务。用「查看进度」检查进展，点「更多操作」里的「当前提问」回答原生题卡。部分渠道仅显示文字，命令同样有效。

**Codex 本机会话** 使用已登录账号的 Codex CLI，会分页读取当前账号的未归档会话。每个聊天独立选择会话，不改变手机或电脑正在显示的会话。要在同一个项目另开对话，先选该项目的一条会话，再点「新对话位置 → 本项目新对话」或发送 `/newchat here`。选择「默认新对话」或发送 `/newchat` 则使用 Courier 工作目录。新对话会在发送第一条任务时创建。若 Codex 客户端持有写入权，Courier 使用 `codex queue` 投递一次，再按原会话、投递前的轮次和消息内容跟踪结果。跟踪没有固定的一小时上限，排队期间请勿重发。

**Cursor 本机窗口** 适用于 Windows x64 和 .NET Framework 4.8。Cursor 与 Courier 需要运行在同一个 Windows 用户会话中，聊天面板可见。锁屏或断开远程桌面时会尝试通过无障碍控件直接填写和提交。若必须使用键盘且确认尚未提交，手机任务可等待解锁，IM 请解锁后再试。窗口最小化时发送 `/restore`。选择「已打开」会切换电脑上显示的 Cursor 标签，「历史记录」仅供阅读。发送后跟踪原标签，切换到其他标签时会中断跟踪，避免串回另一条回复。操作可能让 Cursor 获得焦点，请避免在电脑上同时输入。

**兼容和限制** 如需图片、文件注入、模型、模式或用量操作，先用 `/targets` 选择标有 CDP 的调试窗口。Windsurf、VS Code、邮件和 HTTP 接口沿用原接入方式。安卓文件共享权限不开放给 IM。设置 `COURIER_IM_LOCAL=0` 可单独关闭 IM 本机入口。设置 `COURIER_CODEX_CLI=off` 或 `COURIER_CURSOR_UIA=0` 会同时关闭两端对应的本机能力。修改后重启 Courier。

## 为什么用 Courier？

- **随时随地干活** — 从 Telegram、企业微信智能机器人、微信公众号、QQ、Discord，或 CI 里的 cURL，把任务发给本机 Cursor / Codex / Windsurf / VS Code。不需要 VNC、RDP、投屏。
- **多 IDE、多平台** — 一套桥接对应一个 IDE。可以并行跑多套实例，各自独立 bot。Discord、飞书、企业微信、微信、QQ、邮件、HTTP API 可以同时开。
- **自愈诊断** — IDE 更新改掉 CSS 选择器时，Courier 启动时会探测，从当前 DOM 里找出候选，并通过已启用的 IM 发来可执行的修复说明。
- **安全优先，代码可审计** — 入站拦截提示词外泄；出站回复会脱敏 token、密钥和机密。整套护栏开源，每一行都能看。

---



## 架构

IM 适配器把命令交给 `CommandRouter`。本机入口和安卓端共用 `LocalCodex` 与 `NativeCursor`，分别读取 Codex 的事件和 Cursor 的可见控件及本机对话记录。任务状态和进度由 `TaskFlow` 统一处理。调试窗口和 Cursor API 请求继续走 `BridgeService`。

选择调试窗口时，Courier 通过 **Chrome DevTools Protocol**（就是 Chrome DevTools 用的那套协议）连接 IDE。Cursor（9222）、Windsurf（9223）、VS Code（9224）、Codex（9225）用 `--remote-debugging-port` 启动后，Courier 会按 best-effort 去操作聊天面板。

Courier 通过 CDP 读取当前对话中渲染的文本。Cursor 识别 Composer 的正文行、活动组、生成状态和 `turn-actions`，Codex 按 `data-content-search-turn-key` 区分对话轮次，读取助手正文、公开步骤标题和 `data-local-conversation-final-assistant` 结束标记。折叠的工具详情和内部推理不展开。IDE 更新界面结构或切换到其他对话时可能漏掉部分步骤。

---



## 功能

> **预览版（**`v0.x`**）**
>
> - QQ 和企业微信发送 **菜单** 即可点选常用操作。微信公众号、飞书和 Discord 也能使用中文快捷词。Telegram 保留行内按钮，使用调试窗口时企业微信智能机器人和 QQ 支持发图片、文件。
> - 普通启动的 Cursor 和 Codex 可使用本机入口。只有 CDP 调试窗口需要 `--remote-debugging-port`。
> - 远程桌面仍应作为兜底：IDE 状态、提问、计划不一定总能被检测到。
> - Cursor 选择器已对准 `.tiptap.ProseMirror` 输入框和助手 Markdown 回复；只有本地构建不一致时才改 `.env`。
> - QQ 和企业微信的长任务会持续等待正文和结论。`CURSOR_RELAY_MAX_MS` 和 `CODEX_RELAY_MAX_MS` 适用于 CDP 进度跟踪，默认值为 0，表示不设整轮时限。若旧配置填写了 3600000，可按需改为 0 并重启。
> - QQ 私聊与企业微信智能机器人同步公开步骤和正文。QQ 群聊、企业微信自建应用分次发进度，再发终稿。
> - Cursor 与 Windsurf 的 `/start` 快捷操作：新对话 | 上一条 · Ask 模式 | Code 模式 · Plan 模式 | Context % · 重启 · 帮助。
> - VS Code 的 `/model`、`/models` 会从当前可见的模型控件做 best-effort 探测/列表；结果取决于本机聊天 UI 状态。
> - `/restart` 只重启 Courier，已打开的 IDE 保持原样。Windows 上看护进程确认接手后，原服务才会退出。
> - Context 输出尽量精简：`Context status` / `• Context 20%`（不含路径和备注）。
> - 支持标注遵循约定：`official`、`best-effort`、`unsupported-contract`。



### IDE 控制


| 功能              | Cursor                          | Windsurf                            | VS Code                                       |
| --------------- | ------------------------------- | ----------------------------------- | --------------------------------------------- |
| 提示词转发 + 捕获整轮回复  | best-effort                     | best-effort                         | best-effort                                   |
| 模式切换            | official（`ask/code/plan/debug`） | official（`ask/code/plan`，无 `debug`） | best-effort（`ask/code/plan`，无 `debug`）        |
| 模型探测 + 切换       | best-effort                     | best-effort                         | best-effort（从 DOM 探测/列出/切换，失败会明确标 unverified） |
| 新对话 / 会话管理      | official + best-effort          | official + best-effort              | best-effort（失败会明确标 unverified）                |
| 图片与文件附件         | official + best-effort          | official + best-effort              | official + best-effort                        |
| 目标/标签页选择        | best-effort                     | best-effort                         | best-effort                                   |
| Context 用量提取    | best-effort                     | best-effort                         | best-effort                                   |
| API 后端（不需要 CDP） | official（仅 Cursor）              | unavailable                         | unavailable                                   |


Codex 调试窗口也支持 CDP 桥接（默认端口 `9225`，多款 IDE 同时在线时可用 `BRIDGE_IDE_TARGET=codex` 优先选它）。提示词、图片和文件注入是 best-effort：输入框在窗口下半部分，回复从 Markdown 容器里抓。模式和模型切换只在当前界面能点到对应按钮时生效。

### 平台适配器


| 适配器               | 能力                                                                                                                                                              |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Telegram（主界面）** | 完整命令、行内按钮/快捷操作、图片/文件附件、重启通知、自动提问提醒（不一定可靠）                                                                                                                       |
| **企业微信智能机器人**     | 官方 WebSocket 长连接，本机主动连出，**不需要公网域名**。流式刷新 Cursor 正文；同一用户多任务按顺序排队、分别回复。本机入口支持文字和语音转写，图片和文件注入需要 CDP。`/whoami` 取 userid。和「设置接收消息 URL」互斥。 |
| **企业微信自建应用**      | 官方回调 + 应用消息接口，需要公网 URL。支持交互卡片和中文快捷词。同一用户多任务按顺序排队，等 Cursor 整轮结束后回 Markdown 终稿。个人微信可通过「微信插件」给该应用发消息。 |
| **微信公众号**         | 官方回调 + 客服消息。文本命令。用户需先给公众号发过消息（48 小时窗口）。                                                                                                                         |
| **QQ 机器人**        | 默认官方 WebSocket（本机出站，不需要公网）。也可改 Webhook。单聊流式刷新正文（Markdown 子集）；群聊发 Markdown 终稿。选择 CDP 窗口后，私聊和群聊可发送图片及文件（先发附件再发文字，或和文字一起发）。`/whoami` 取 openid。`/choose`、`/target`。 |
| **Discord**       | 仅文本回复（无按钮、无重启通知、附件有限）                                                                                                                                           |
| **HTTP API**      | OpenAI 兼容的 `POST /v1/chat/completions`（best-effort）                                                                                                             |
| **飞书 / Lark**     | 仅文本命令（无按钮/附件）                                                                                                                                                   |
| **邮件**            | 取正文第一行作为命令（无按钮/附件）                                                                                                                                              |




### 自愈与诊断


| 功能      | 说明                                                    |
| ------- | ----------------------------------------------------- |
| CDP 预检  | 每次启动检查连通性和选择器健康（有时会误报，实际仍可用）                          |
| 自动发现    | 扫描当前 DOM，给出带置信分的替换选择器候选                               |
| 启动告警    | 通过已启用的 IM（Telegram / 企业微信 / 微信 / QQ）发送 IDE 版本、原因和修复建议 |
| `/diag` | 按需完整诊断：选择器命中数与候选                                      |
| 非阻塞     | 桥接总会启动 — 预检问题只是警告，不会拦住服务                              |




### 安全护栏


| 层      | 保护                                                                          |
| ------ | --------------------------------------------------------------------------- |
| **入站** | 拦截提示词外泄（cookie、token、环境变量转储、密钥）                                             |
| **出站** | 脱敏 JWT、`sk-`/`ghp_` 等密钥前缀、Bearer token、cookie 和赋值形式的机密；窗口标题、普通路径不会被当成 token |
| **访问** | 按平台白名单（Telegram ID、Discord ID、邮件发件人、飞书 open ID、企业微信 UserId、微信/QQ openid）    |
| **网络** | 只在本地跑 — 无云端、无遥测、不回传                                                         |


---



## 快速开始



### 1. 创建 Telegram 机器人（可选）

在 Telegram 给 [@BotFather](https://t.me/BotFather) 发 `/newbot`，复制 token。

只用企业微信 / 微信公众号 / QQ 时，可以跳过这一步，把 `TELEGRAM_BOT_TOKEN` 留空，见 [国内 IM 接入](#国内-im-接入企业微信--微信--qq)。

### 2. 配置

```bash
cp .env.cursor.example .env
```

Windsurf / VS Code 分别用 `.env.windsurf.example`、`.env.vscode.example`。

在 `.env` 里至少填这些（走 Telegram 时）：

```env
TELEGRAM_BOT_TOKEN=your-bot-token
BRIDGE_IDE_TARGET=cursor          # 同时在线时优先选择，可填 cursor、codex、windsurf 或 vscode
TELEGRAM_ALLOWED_USER_IDS=12345   # 你的 Telegram 用户 ID
```



### 3. 准备 IDE

使用 [IM 本机入口](#在-im-中直接连接本机-ide) 时，正常启动 Cursor 并展开聊天面板，或确认本地 Codex CLI 已登录即可。需要使用调试窗口时再使用以下启动参数。

```powershell
# Cursor
"%LOCALAPPDATA%\Program Files\Cursor\Cursor.exe" --remote-debugging-port=9222

# Windsurf
"%LOCALAPPDATA%\Programs\Windsurf\Windsurf.exe" --remote-debugging-port=9223

# VS Code
"%LOCALAPPDATA%\Programs\Microsoft VS Code\Code.exe" --remote-debugging-port=9224
```



### 4. 启动 Courier

```bash
npm install
npm run dev
```

打开机器人，发送 `/help` 即可。

健康检查：[http://localhost:8787/health](http://localhost:8787/health)

### 5. Windows 开机（登录后）自动启动

Windows 默认在当前登录用户的通知区域显示 Courier 托盘。使用启动脚本、`npm start`、`npm run dev` 或加入新电脑启动服务时，看护进程会在服务就绪后启动托盘。在线或离线升级通过验证后也会补开缺失的托盘。已注册的旧版登录任务无需重新注册。

首次设置登录自启时，在项目目录执行以下命令。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows\install-autostart.ps1
```

只需后台服务时，在命令末尾加 `-BackgroundOnly`。新版会保留这个选择，恢复默认时重新执行上面的命令即可。老版本没有单独记录纯后台偏好，曾使用该模式的电脑升级后需再指定一次 `-BackgroundOnly`。单次只启动服务可用 `start-courier.ps1 -ServiceOnly`。要立即显示托盘，可运行 `npm run tray`。

托盘使用 Courier 纸飞机图标。绿色表示运行，黄色表示有任务，红色表示未连接。右键可查看状态、配对二维码、管理手机、打开日志、重启或停止服务。菜单会先显示缓存，再异步核对服务和设备。「仅退出托盘」会保留服务，定时健康检查不会重新打开图标。如果找不到图标，也可以检查 Windows 通知区域的折叠菜单。配对仍需在电脑输入手机显示的六位确认码。

在「管理配对设备」中可分别开启 Codex 和 Cursor 逐条命令审批，默认关闭。支持范围及限制见[手机审批说明](docs/mobile.md)。

安装和卸载脚本会一并检查本目录的旧启动快捷方式。Windows 不允许修改已有后台任务时，沿用该任务启动服务，由看护进程拉起托盘。无法创建计划任务时改用当前用户的启动目录。

右键选择「更新服务」可检查新版。发现更新后，点击「更新并重启」才会安装。忙碌时可预约「空闲后重启服务」或「空闲后更新」。连续两次检测到空闲才执行，服务失联时继续等待。下载和校验期间服务继续运行，切换前会再次检查任务和文件传输。预约只对确认的版本有效，可在菜单取消，退出托盘后也会取消。

- 源码版对比官方仓库的 `main` 分支，按提交号判断更新。仅在没有已跟踪文件改动、可以快进合并时更新，依赖锁文件变更时会先在临时目录安装依赖。
- Windows 发布包检查 GitHub 正式版，校验安装包大小和 SHA-256 摘要。电脑本地确认更新无需开启手机远程升级权限。

托盘只会停止或重启经核对属于本目录的新版 Courier 进程。存在未结束的手机任务、正在传输的文件或无法验证进程时，先处理任务或检查服务日志。首次从旧版升级需要按原方式重启一次。


#### Windows 服务看护

启动 Courier 时会同时启动看护进程，不用另装服务。同一目录只保留一个看护进程。托盘每 5 秒向本机服务核对运行版本，离线或旧服务没有返回版本时显示本目录的安装版本。离线升级会尝试刷新同一用户、同一目录的旧版托盘。如果正在打开配对等窗口，请完成操作后点「仅退出托盘」，再从原目录运行 `npm run tray`。

远程重启时，收到「正在重启」表示看护已接手。等手机重新显示在线后再操作。服务进程异常退出，或启动 45 秒后健康检查仍未通过，看护会依次间隔 2 秒、5 秒、15 秒、30 秒、1 分钟重试，之后每 5 分钟再试一次。连续正常运行 1 分钟后，重试间隔重置。

运行中每 10 秒检查一次本机 `/health`。连续 3 次失败，且上次检查时服务空闲，才会重启。上次检查时仍有任务，会先保留进程。手机网络断开、IDE 未打开都不会单独触发重启。

托盘「停止服务」和 `stop-courier.ps1` 会一并停止看护。端口已被占用时启动脚本会跳过，不会接管其他程序。

托盘「查看日志」按用途分为两项。请在发生问题的电脑上打开对应安装目录的日志。

- 「服务与同步日志」打开 `tmp/courier-autostart.log`，查看启动版本、中转连接、Cursor Agents 任务回执和重新同步的结果。回执诊断不记录聊天正文。
- 「看护与重启日志」打开 `tmp/courier-watch.log`，查看启动、退出、健康检查和重试。看护日志使用 UTC 时间，在国内对照手机时间要加 8 小时。上一份轮转文件为 `tmp/courier-watch.log.1`。

Cursor Agents 存在同名会话时，Courier 会用原窗口、选中的标签、消息 ID、内容和发送时间核对会话。确认后，连续追问沿用同一个会话 ID。每次发送前仍会检查窗口和标签，提交后单独跟踪新一轮的回执。切换标签会解除原绑定，重连时优先用上次已确认的回执恢复。

如提示回执未同步，请保持原会话打开，在手机点「重新同步」。这只会重新读取会话和历史，不会重发消息。证据不足时队列保持暂停，避免串话或重复发送。

#### 启动配置和卸载

Courier 需要在当前用户的 Windows 会话中连接本机 Cursor，因此在登录后启动。Node.js 从当前 PATH、用户/系统环境变量和常见安装位置查找，不写死盘符。也可以用 `COURIER_NODE` 指定 `node.exe` 的完整路径。配置文件优先使用 `DOTENV_CONFIG_PATH` 指定的文件，否则用 `.env`。没有 `.env` 时按 `.env.cursor`、`.env.codex`、`.env.windsurf`、`.env.vscode` 的顺序用第一份。同时有多份时仍只加载这一份，对话里用 `/targets` 选择要发往的 IDE 窗口。若 8787 已经在听则跳过，避免重复实例。日志在 `tmp/courier-autostart.log`。

以下命令只停止本次服务，不会取消登录自启。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/windows/stop-courier.ps1
```

卸载登录自启：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/windows/uninstall-autostart.ps1
```

登录后可以直接打开 Cursor。若 Courier 已在运行，发「菜单」即可查看当前接入方式。

---



## 国内 IM 接入（企业微信 / 微信 / QQ）

**是否需要 IDE 调试模式？** 使用「Codex 本机会话」和「Cursor 本机窗口」时无需开启调试端口。详见 [本机接入与兼容模式](#在-im-中直接连接本机-ide)。

QQ 私聊、企业微信自建应用和企业微信智能机器人分别按用户排队。排队提醒延迟或发送失败时，原有顺序保持不变。某个任务失败后，后续任务仍会继续执行。

这些适配器只走**官方 API**。企业微信自建应用和微信公众号的回调需要一条指向本机的公网 URL（cpolar / ngrok / frp / 反向代理）。**企业微信智能机器人和 QQ 默认走长连接，不需要公网。**

### 快捷菜单

私聊发 **菜单**，群聊先 @ 机器人再发 **菜单**。也可用 `/menu` 或 `/start`。直接发任务仍会转给 IDE，`/help` 保留完整命令说明。

- **本窗新对话** 在当前入口新建聊天。Codex 本机会话在下一次发消息时创建。
- **切换会话** 打开当前 Cursor 或 Codex 窗口里的已有对话。列表标注当前会话，有项目名时一并显示。点相应的编号按钮或发送 `会话2` 等文字，等收到「已切换到」再发消息。切换本身不会发任务。
- **切换已有窗口** 只改变后续任务的接收窗口。每页最多三个窗口，点「窗口1」等按钮即可切换。点击旧按钮会核对窗口身份。
- **启动或重开** 操作电脑上的应用。点「启动 Cursor」或「启动 Codex」时，已开启调试的应用会继续使用，未启动的应用会以调试模式启动。不会另外创建一个空白窗口。
- **CDP 窗口的更多操作 → 切换模式** 可选问答、编程、规划。Cursor 还可选调试。
- **查看进度** 无需等待当前任务结束。
- **本机入口的更多操作** 可查看上条回复、回答提问、停止任务或取消等待。**调试窗口** 可查看上条回复、取消等待、查看模型与用量，或进入「回答选项」点选 A 至 D。取消等待只让 Courier 放行队列，IDE 中的任务可能仍在执行。

看不到按钮时，直接发送按钮上的文字即可。旧版的「新对话」「切换窗口」「打开 Cursor」等快捷词仍然可用。仅整条消息匹配时生效，单独的 `2`、`B` 和「帮我做个菜单」仍按普通任务处理。微信公众号、飞书和 Discord 使用文字菜单。

**在手机上切换会话**

QQ 私聊和群聊使用[最多 5 行、每行 5 个按钮的键盘](https://github.com/tencent-connect/bot-docs/blob/main/docs/develop/api-v2/server-inter/message/trans/msg-btn.md)。24 个以内的会话可一次列完，剩下一个位置用于返回菜单。超过 24 个时，首页和末页各显示最多 23 个会话，中间页最多 22 个。编号跨页连续。其他渠道仍每页显示 3 个会话。

如果目标在另一个应用或窗口，先用「切换已有窗口」选择它，再点「切换会话」。也可以直接发 `会话列表`、`会话第2页`、`会话4`。Telegram 支持 `/sessions` 和 `/session 4`。会话列表有效期为 10 分钟，刷新列表会让旧按钮失效。单发数字仍作为普通消息处理。

在 CDP 模式下，Courier 读取客户端已加载的会话标题。Codex 按侧栏会话标识去重。Cursor 读取 Agent 标签、编辑器中的聊天标签和历史菜单，必要时会短暂打开历史菜单。缺少唯一标识且标题重复的条目会被跳过。找不到目标时，请在电脑上展开相应项目或历史列表后刷新。

切换 CDP 会话或已打开的 Cursor 标签会改变电脑当前显示的会话，使用同一窗口的其他人也会看到变化。正在回传任务时不能切走该窗口。群聊中会话标题对群成员可见，建议用私聊。切换成功后会清除上一会话的最近回复缓存，保留 Courier 的历史记录。

**普通模式改为调试模式（Windows）**

1. 在「启动或重开」菜单中选择「重开 Cursor」或「重开 Codex」，也可直接发送对应文字。
2. 应用处于普通模式时，请先保存工作，再于 60 秒内点击「确认重开」。没有按钮时可发送 `确认重开 六位确认码`。确认码仅限本次使用。

**白名单内的 QQ 和企业微信私聊只需确认一次，退出受阻时会自动强退。** Courier 先请求正常退出。如果应用被弹窗阻挡或约 6 秒后仍未退出，就会强制关闭同一实例的所有窗口并以调试模式启动，不再发确认卡。即使是保存提示也可能触发强退，正在运行的任务、终端可能中断，未保存的内容可能丢失。

等待正常退出时发送「取消重开」可阻止尚未发出的强退请求，已关闭的窗口不会恢复。群聊和未加入白名单的用户只能请求正常退出。私聊白名单对应 `QQ_ALLOWED_OPEN_IDS`、`WECOM_ALLOWED_USER_IDS` 或 `WECOM_AIBOT_ALLOWED_USER_IDS`。

Courier 会核对 Windows 会话、应用路径、进程号和启动时间。遇到端口冲突、实例变化或多个无法区分的独立实例时不会强退。重开后最多等待约 40 秒验证调试接口，并检查端口归属。成功后通过「切换已有窗口」选定目标。`/restart` 只重启 Courier 服务。

**各平台入口**

- **QQ** 默认尝试发送[消息按钮](https://github.com/tencent-connect/bot-docs/blob/main/docs/develop/api-v2/server-inter/message/trans/msg-btn.md)。自定义按钮受平台权限限制。Markdown 被拒后会尝试带按钮的普通文本，按钮也被拒时改发文字菜单。按钮和流式正文分开发送。
- **QQ 私聊常驻入口（可选）** 在 QQ 开放平台为机器人配置单聊快捷菜单。如果菜单支持发送文字，把内容设为 `菜单`。如果使用事件回调，把对应的 `feature_id` 填入 `QQ_MENU_FEATURE_ID`，重启 Courier。WebSocket 会订阅互动事件。Webhook 需在平台订阅 `INTERACTION_CREATE`。Courier 只用此入口打开主页。
- **QQ 按钮模板（可选）** 如果已有审核通过的按钮模板，可把模板 ID 填入 `QQ_KEYBOARD_TEMPLATE_ID`。主页模板的指令按钮设为发送「本窗新对话」「切换会话」「切换已有窗口」「查看进度」「启动或重开」「更多操作」。子菜单仍尝试动态按钮。
- **企业微信智能机器人** 收到单聊进入会话事件时，会向有权限的用户展示[交互卡片](https://github.com/WecomTeam/aibot-node-sdk#模板卡片交互)。点击菜单会更新原卡片。通过卡片发起的任务在原会话单独回传结果，直接发文字仍使用流式回复。
- **企业微信自建应用** 通过已配置的回调接收模板卡片事件。自建应用和微信公众号均可把自定义菜单的 `CLICK` 事件键设为 `courier_menu`。企业微信卡片仅限发起人操作，30 分钟后或服务重启后请重新发送「菜单」。

### 企业微信智能机器人（推荐，不需要公网）

1. 企业微信管理后台创建智能机器人，API 模式选择 **长连接**（不要同时填接收消息 URL，两种方式互斥）。
2. 记下 BotID 和长连接专用 Secret。
3. 打开适配器：

```env
WECOM_AIBOT_ENABLED=true
WECOM_AIBOT_BOT_ID=...
WECOM_AIBOT_SECRET=...
WECOM_AIBOT_ALLOWED_USER_IDS=zhangsan
```

给机器人发 `/whoami` 拿到 userid。单聊可以直接发文字、图片、文件，或图文混排；语音会按转写文本转发。文件和图片会先放进当前 IDE 输入框，同一条消息里的文字会一起发出去；只有附件时，下一条文字再带上它。

同一用户连发多条任务时，会立刻提示排队，并按顺序各自完整回复（与 QQ 私聊相同：一个 Cursor 窗口不能真正并行多个 Agent 回合）。

### 企业微信自建应用（需要公网回调）

1. 企业微信管理后台 → 应用管理 → 自建 → 创建应用，记下 `AgentId` 和 `Secret`。
2. 应用 → 接收消息 → 设置 API 接收：
  - URL：`https://<公网域名>/platform/wecom/callback`
  - Token / EncodingAESKey：与 `.env` 里的 `WECOM_TOKEN` / `WECOM_AES_KEY` 一致。
3. 打开适配器：

```env
WECOM_ENABLED=true
WECOM_CORP_ID=wwxxxxxxxx
WECOM_AGENT_ID=1000002
WECOM_SECRET=...
WECOM_TOKEN=...
WECOM_AES_KEY=...                 # 43 位
WECOM_ALLOWED_USER_IDS=zhangsan   # 企业微信 UserId 白名单
```

给应用发 `/help`。开启 **微信插件** 后，个人微信也可以给同一个企业应用发消息。自建应用没有智能机器人那种原地流式气泡，中间过程用短文本进度，终稿尽量发 Markdown；多任务同样按用户排队。

### 微信公众号

1. 公众号后台 → 设置与开发 → 基本配置 → 服务器配置。
2. URL：`https://<公网域名>/platform/wechat/callback`
3. 打开适配器：

```env
WECHAT_ENABLED=true
WECHAT_APP_ID=wx...
WECHAT_APP_SECRET=...
WECHAT_TOKEN=...
WECHAT_AES_KEY=...                # 可选；安全模式/兼容模式加密时必填
WECHAT_ALLOWED_OPEN_IDS=oXXXX     # 留空则允许所有关注者
```

回复走客服消息接口，因此用户必须在 48 小时内先给公众号发过消息。

### QQ 官方机器人

默认走 **WebSocket 长连接**：电脑能访问外网即可，Courier 主动连 QQ 网关收消息，**不需要公网 IP、域名或反代**。

1. 在 [QQ 开放平台](https://q.qq.com) 创建机器人，拿到 AppID / AppSecret。
2. 开发设置里把事件接收方式选成 **WebSocket**（不要填 Webhook 回调地址，两者通常互斥）。
3. 打开单聊 / 群聊相关事件权限（`GROUP_AND_C2C_EVENT`）。
4. 配置：

```env
QQ_ENABLED=true
QQ_EVENT_MODE=websocket          # 默认。需要公网回调时改成 webhook 或 both
QQ_APP_ID=...
QQ_APP_SECRET=...
QQ_ALLOWED_OPEN_IDS=...           # 单聊用户 openid 白名单
QQ_ALLOWED_GROUP_OPEN_IDS=...     # 可选，群 openid 白名单
QQ_MENU_FEATURE_ID=               # 可选，单聊快捷菜单回调的 feature_id
QQ_KEYBOARD_TEMPLATE_ID=          # 可选，已审核的主页按钮模板 ID
```

只有在你已经有公网 HTTPS 时，才用 Webhook：`QQ_EVENT_MODE=webhook`，回调 `https://<公网域名>/platform/qq/events`（端口限 80/443/8080/8443）。

**怎么拿到 openid：** QQ 后台不会显示这个值，也不是 QQ 号。用你的 QQ 私聊机器人，发送 `/whoami`（`/id`、`/openid` 也可以）。机器人会把 `user_openid` 回给你，抄进 `QQ_ALLOWED_OPEN_IDS` 后重启。Courier 日志里同样会打出 `userOpenId`。群里发 `/whoami` 得到的是 `group_openid`（给 `QQ_ALLOWED_GROUP_OPEN_IDS`），和单聊 openid 不是同一个。

### QQ 图片和文件

官方 `C2C_MESSAGE_CREATE` / 群消息的 `attachments` 里，图片是 `image/*`，普通文件是 `content_type=file`（群文件也走这个字段）。选择 CDP 窗口后可以注入这两种附件。本机入口会提示需要切换到调试窗口。语音消息不会当成文件。

### QQ 如何回传 IDE 输出

1. Codex 本机会话接收本机事件，约每 1.5 秒核对一次 Codex 队列中的任务。Cursor 本机窗口约每秒检查一次。CDP 模式约每 450 毫秒查看一次当前轮次。
2. 有新内容时，按界面顺序合并正文、思考状态和工具步骤标题，通常每 1.3 秒最多更新一次。等待 IM 回执不会阻塞采集。没有新内容时不重复刷屏。
3. **私聊**使用 `stream_messages` 更新同一条消息。停顿 12 秒、单条接近 4000 字或内容被改写时，先结束旧消息，随后只发送新增或改写部分。流式接口拒绝请求时，改发有限次数的文字进度并补发完整结果。
4. **群聊**最多发送两条过程预览，间隔至少 10 秒，终稿单独发 Markdown。企业微信自建应用也会按间隔推送进展。
5. 工具仍在运行时持续等待。检测到结束标记并等待正文稳定后自动收尾。历史记录只保存助手正文。

QQ Markdown 是子集（标题、加粗、列表、代码块、链接），对不上 Cursor 工作台的语法高亮、diff、工具卡片、思考折叠。单条流式消息大约 4000 字，超出部分会另发一条。

启动时优先检查 `BRIDGE_IDE_TARGET` 对应的本机入口，再考虑可连接的调试窗口和其他本机入口。发送 `/targets` 可同时看到本机和 CDP 目标。

每个 IM 聊天独立选择本机入口。窗口关闭或已选会话失效时，重新选择窗口，或发送 `/target auto` 重新检测。服务重启后请重新选择所需会话。Courier 不会将已经投递或结果不明确的任务自动改走另一条路径重发。

同一个 IDE 里开了多个窗口时，它们通常是同一个进程的多个页面，会在这份列表里各占一行。

---



## 命令



### 核心


| 命令                 | 说明                               | 示例                      |
| ------------------ | -------------------------------- | ----------------------- |
| `/newchat`         | 开一个新的 IDE 对话                     | `/newchat`              |
| `/mode <mode>`     | 切换模式：`ask`、`code`、`plan`、`debug` | `/mode code`            |
| `/model [name]`    | 探测当前模型，或按模糊匹配切换（不带参数则读当前标签）      | `/model claude sonnet`  |
| `/last`            | 取最新一条助手回复                        | `/last`                 |
| `/resume [text]`   | 继续上一件事                           | `/resume fix the tests` |
| `/choose <option>` | 回答助手提问                           | `/choose A`             |
| `/diag`            | 本机状态或 CDP 选择器诊断                   | `/diag`                 |
| `/restart`         | 重启 Courier 服务（不关 IDE）                   | `/restart`              |
| `/launch [ide]`    | 启动 Cursor 或 Codex，并打开远程调试端口。不带参数时启动当前目标 | `/launch codex`         |




### 状态与会话


| 命令                             | 说明                                        |
| ------------------------------ | ----------------------------------------- |
| `/context`                     | Context 窗口用量                              |
| `/usage`                       | 用量/账单状态                                   |
| `/progress`                    | 当前请求状态 + 已用时间                             |
| `/targets` 或 `/chats`          | 列出本机入口和调试窗口 |
| `/sessions` 或 `/sessions 2`    | 刷新当前窗口的会话列表，或打开已列出会话的第 2 页 |
| `/session 2`                    | 切换到列表中编号为 2 的会话 |
| `/target <n>` 或 `/target auto` | 把当前对话发到第 n 项，或恢复自动选择可连接的 IDE |
| `/whoami`                      | QQ 场景下查看 `user_openid` / 群 `group_openid` |
| `/history [n|clear]`           | 最近回复，或清空历史                                |
| `/cancel [all]`                | 停止后续轮询                                    |




### 附件（Telegram）


| 命令                        | 说明                      |
| ------------------------- | ----------------------- |
| 发送图片                      | 附加到 IDE 输入框（先发图，再发提示词）  |
| 发送文件                      | 附加到 IDE 输入框（先发文件，再发提示词） |
| `/attach <path>`          | 按绝对路径注入本机文件             |
| `/attach <path> | prompt` | 附加并自动提交提示词              |
| `/photomode auto|manual`  | 切换附件是否自动提交              |
| `/queue`                  | 查看待处理附件队列               |
| `/clearqueue`             | 清空附件队列                  |


> **提示：** 发图片时先发图，等送达后再打提示词。文件同样。



### 选择题（问题路由）

本机结构化提问可发 `/question` 查看，发 `/pick 1`、`选 A` 或 `/answer 自填内容` 回答。需要单独提交的 Cursor 题卡还要发 `/submit`。旧按钮会校验题目版本。如果会话由 Codex 客户端管理，Courier 会将答案和原问题编号一起加入 Codex 队列，提问卡片可能稍后才更新。涉及密钥、命令执行或文件权限的审批请在电脑上处理。

「取消等待」（`/cancel`）只结束等待。「停止任务」（`/stop`）会请求客户端停止当前任务。若 Courier 没有停止权限，请在电脑上操作。

对于普通文字选择题，可用以下命令组织下一条回复。

```
/choose A                         # 选 A
/choose D your custom answer      # 自定义回答
/choose multi A,C                 # 多选
/choose multi A,C,D:custom text   # 多选 + 自定义
```

---



## 支持的 IDE



### 最近一次本机预检

- Cursor 预检：PASS（最近一次本机运行）
- Windsurf 预检：PASS（最近一次本机运行）
- VS Code 预检：PASS（最近一次本机运行）
- 命令：按 IDE 设置 `BRIDGE_IDE_TARGET` 后执行 `npx tsx scripts/cdp-preflight.ts`



### 模式映射


| Courier 模式 | Cursor            | Windsurf          | VS Code              |
| ---------- | ----------------- | ----------------- | -------------------- |
| `ask`      | official（`Ask`）   | official（`Chat`）  | best-effort（`Ask`）   |
| `code`     | official（`Agent`） | official（`Write`） | best-effort（`Agent`） |
| `plan`     | official（`Plan`）  | official（`Plan`）  | best-effort（`Plan`）  |
| `debug`    | official（`Debug`） | unavailable       | unavailable          |




### 模型切换

- **Cursor（**`best-effort`**）**：按 CSS 选择器找下拉框（`[class*="composer-unified-dropdown-model"]` 及回退）
- **Windsurf（**`best-effort`**）**：在 Cascade 面板附近按关键词扫按钮
- **VS Code（**`best-effort`**）**：读当前模型标签，打开选择器，列出可见选项，尽量模糊匹配
- 模糊匹配顺序：精确 > 包含 > 部分词
- 示例：`/model claude sonnet`、`/model gpt-4o`、`/model auto`
- 目标模型在当前选择器里不可见时，会返回明确的 `model-not-found` / `unverified`，不会假装成功

---



## 自愈告警

IDE 更新改了 DOM 结构时，Courier 会马上抓住：
（告警有时是误报，发一条斜杠命令即可核对）

```
⚠️ Bridge Alert (Cursor v0.48.7): Selector CHAT_INPUT failed (no matches).
Likely Cause: Cursor v0.48.7 update changed the Composer layout.
Auto-Discovered: "div[role="textbox"]" (class="new-composer-input", score=350)
Quick Fix: Update CURSOR_CHAT_INPUT_SELECTOR in .env, or run /diag to see all candidates.

Run /diag anytime for a full diagnostic with auto-discovered selector candidates.
```

**告警类型：**

- **CDP 不可达** — 启动命令 + 端口冲突提示
- **没有页面目标** — 提示先打开文件夹和面板
- **选择器失效** — IDE 版本、自动发现的最佳候选（class/分数）、对应的 `.env` 变量名
- **非法 CSS** — 语法错误提示
- **模式指示缺失** — 面板可能被收起

---



## HTTP 接口


| 方法         | 路径                          | 说明                     |
| ---------- | --------------------------- | ---------------------- |
| `GET`      | `/health`                   | 桥接健康状态 + 后端模式 + 已启用适配器 |
| `POST`     | `/v1/chat/completions`      | OpenAI 兼容的聊天补全         |
| `POST`     | `/platform/feishu/events`   | 飞书事件入口                 |
| `GET/POST` | `/platform/wecom/callback`  | 企业微信 URL 验证 + 消息回调     |
| `GET/POST` | `/platform/wechat/callback` | 微信公众号回调                |
| `POST`     | `/platform/qq/events`       | QQ 机器人 Webhook         |


HTTP API 接收标准 OpenAI chat 请求体，返回兼容的 completion。可用 `BRIDGE_API_AUTH_TOKEN` 做可选 Bearer 鉴权。

---



## 进阶配置



### 多 IDE（并行实例）

用两套配置和两个 bot 跑两个桥接：

```powershell
# 终端 1 — Cursor
$env:DOTENV_CONFIG_PATH=".env.cursor"; npx tsx src/index.ts

# 终端 2 — Windsurf
$env:DOTENV_CONFIG_PATH=".env.windsurf"; npx tsx src/index.ts
```

每个实例需要自己的 bot token（或企业微信/微信/QQ 凭证）、`PORT` 和 `BRIDGE_IDE_TARGET`。Telegram 请在 @BotFather 各建一个机器人。同一个进程要同时照顾多个 IDE 时，不用再起第二份 Courier：对话里用 `/targets` 选择窗口，调试端口各自独立。两份进程仍用于两套机器人或两个 HTTP 端口。

### CDP 与 API 后端

下表仅比较调试窗口和 API 后端。默认配置还会为 IM 和安卓提供[本机入口](#在-im-中直接连接本机-ide)。


|                                    | CDP 调试窗口 | API         |
| ---------------------------------- | ------- | ----------- |
| 需要 IDE 带 `--remote-debugging-port` | ✅       | —           |
| 需要 API 凭证                          | —       | ✅（仅 Cursor） |
| 模式/模型切换                            | ✅       | —           |
| 图片/文件附件                            | ✅       | —           |
| 目标选择                               | ✅       | —           |
| 提示词转发                              | ✅       | ✅           |


在 `.env` 里设 `BRIDGE_BACKEND_MODE=api` 可走 API 模式（仅 Cursor）。

---

**配置参考**

### 必填

至少配置一种入站适配器。Telegram 不再强制。


| 变量                   | 说明                                                          |
| -------------------- | ----------------------------------------------------------- |
| `TELEGRAM_BOT_TOKEN` | 可选。来自 @BotFather 的 Telegram bot token。留空则只跑企业微信/微信/QQ/HTTP。 |




### 通用


| 变量                            | 默认值           | 说明                                     |
| ----------------------------- | ------------- | -------------------------------------- |
| `NODE_ENV`                    | `development` | 运行环境                                   |
| `LOG_LEVEL`                   | `info`        | Pino 日志级别                              |
| `PORT`                        | `8787`        | HTTP 服务端口                              |
| `BRIDGE_IDE_TARGET`           | `cursor`      | 启动时有多个 IDE 可连接时的首选项，可填 `cursor`、`codex`、`windsurf` 或 `vscode`。对话里用 `/targets` 选择窗口 |
| `BRIDGE_BACKEND_MODE`         | `cdp`         | `cdp` 或 `api`                          |
| `BRIDGE_API_AUTH_TOKEN`       | —             | HTTP API 可选 Bearer token               |
| `TELEGRAM_ALLOWED_USER_IDS`   | —             | 逗号分隔白名单                                |
| `TELEGRAM_REQUEST_TIMEOUT_MS` | `30000`       | 转发超时                                   |




### Cursor


| 变量                           | 默认值                                          | 说明                               |
| ---------------------------- | -------------------------------------------- | -------------------------------- |
| `CURSOR_REMOTE_DEBUG_URL`    | `http://127.0.0.1:9222`                      | CDP 地址                           |
| `CURSOR_TARGET_TITLE_HINT`   | `Cursor`                                     | 窗口标题过滤                           |
| `CURSOR_CHAT_INPUT_SELECTOR` | （内置）                                         | 聊天输入框 CSS 选择器覆盖                  |
| `CURSOR_RESPONSE_SELECTOR`   | （内置）                                         | 回复容器 CSS 选择器覆盖                   |
| `CURSOR_CONTEXT_SELECTOR`    | （内置）                                         | Context 指示器 CSS 选择器覆盖            |
| `CURSOR_MODEL_SELECTOR`      | `[class*="composer-unified-dropdown-model"]` | 模型下拉 CSS 选择器                     |
| `CURSOR_ACTION_TIMEOUT_MS`   | `30000`                                      | 短操作超时（聚焦、注入、无进度回调时的抓取）           |
| `CURSOR_RELAY_MAX_MS`        | `0`                                    | 带进度回调时等待 Cursor 整轮结束的上限（0 表示不限时） |
| `CURSOR_SQLITE_PATH`         | （自动探测）                                       | 状态数据库路径                          |
| `CURSOR_APP_EXE`             | `Cursor`                                     | 可执行文件提示                          |
| `CURSOR_CONTEXT_REGION`      | —                                            | OCR 裁剪区域：`x,y,width,height`      |
| `CURSOR_CONTEXT_HOVER_POINT` | —                                            | 悬停点：`x,y`                        |




### Windsurf


| 变量                             | 默认值                     | 说明                    |
| ------------------------------ | ----------------------- | --------------------- |
| `WINDSURF_REMOTE_DEBUG_URL`    | `http://127.0.0.1:9223` | CDP 地址                |
| `WINDSURF_TARGET_TITLE_HINT`   | `Windsurf`              | 窗口标题过滤                |
| `WINDSURF_CHAT_INPUT_SELECTOR` | （内置）                    | 聊天输入框 CSS 选择器覆盖       |
| `WINDSURF_RESPONSE_SELECTOR`   | （内置）                    | 回复容器 CSS 选择器覆盖        |
| `WINDSURF_MODE_SELECTOR`       | （内置）                    | 模式切换 CSS 选择器覆盖        |
| `WINDSURF_CONTEXT_SELECTOR`    | （内置）                    | Context 指示器 CSS 选择器覆盖 |
| `WINDSURF_MODEL_SELECTOR`      | （自动探测）                  | 模型按钮关键词扫描覆盖           |
| `WINDSURF_ACTION_TIMEOUT_MS`   | `30000`                 | 操作超时                  |
| `WINDSURF_SQLITE_PATH`         | （自动探测）                  | 状态数据库路径               |




### VS Code


| 变量                           | 默认值                     | 说明               |
| ---------------------------- | ----------------------- | ---------------- |
| `VSCODE_REMOTE_DEBUG_URL`    | `http://127.0.0.1:9224` | CDP 地址           |
| `VSCODE_TARGET_TITLE_HINT`   | `Code`                  | 窗口标题过滤           |
| `VSCODE_CHAT_INPUT_SELECTOR` | （内置）                    | 聊天输入框 CSS 选择器覆盖  |
| `VSCODE_RESPONSE_SELECTOR`   | （内置）                    | 回复容器 CSS 选择器覆盖   |
| `VSCODE_MODE_SELECTOR`       | —                       | 可选模式选择器覆盖        |
| `VSCODE_MODEL_SELECTOR`      | —                       | 可选模型标签/选择器覆盖     |
| `VSCODE_CONTEXT_SELECTOR`    | —                       | 可选 Context 选择器覆盖 |
| `VSCODE_ACTION_TIMEOUT_MS`   | `30000`                 | 操作超时             |
| `VSCODE_SQLITE_PATH`         | （自动探测）                  | 状态数据库路径          |




### Cursor API 后端


| 变量                      | 默认值                      | 说明                |
| ----------------------- | ------------------------ | ----------------- |
| `CURSOR_API_KEY`        | —                        | API key（API 模式必填） |
| `CURSOR_API_BASE_URL`   | `https://api.cursor.com` | API 根地址           |
| `CURSOR_API_REPOSITORY` | —                        | 仓库（API 模式必填）      |
| `CURSOR_API_MODEL`      | —                        | 模型覆盖              |
| `CURSOR_API_REF`        | —                        | Git ref           |
| `CURSOR_API_TIMEOUT_MS` | `30000`                  | API 超时            |




### Discord


| 变量                         | 默认值     | 说明                |
| -------------------------- | ------- | ----------------- |
| `DISCORD_ENABLED`          | `false` | 启用 Discord 适配器    |
| `DISCORD_BOT_TOKEN`        | —       | Discord bot token |
| `DISCORD_ALLOWED_USER_IDS` | —       | 逗号分隔白名单           |




### 邮件


| 变量                       | 默认值     | 说明             |
| ------------------------ | ------- | -------------- |
| `EMAIL_ENABLED`          | `false` | 启用邮件适配器        |
| `EMAIL_ALLOWED_FROM`     | —       | 发件人白名单（空则允许全部） |
| `EMAIL_IMAP_HOST`        | —       | IMAP 主机        |
| `EMAIL_IMAP_PORT`        | —       | IMAP 端口        |
| `EMAIL_IMAP_SECURE`      | —       | IMAP TLS       |
| `EMAIL_IMAP_USER`        | —       | IMAP 用户名       |
| `EMAIL_IMAP_PASS`        | —       | IMAP 密码        |
| `EMAIL_SMTP_HOST`        | —       | SMTP 主机        |
| `EMAIL_SMTP_PORT`        | —       | SMTP 端口        |
| `EMAIL_SMTP_SECURE`      | —       | SMTP TLS       |
| `EMAIL_SMTP_USER`        | —       | SMTP 用户名       |
| `EMAIL_SMTP_PASS`        | —       | SMTP 密码        |
| `EMAIL_POLL_INTERVAL_MS` | `30000` | IMAP 轮询间隔      |




### 飞书 / Lark


| 变量                          | 默认值     | 说明         |
| --------------------------- | ------- | ---------- |
| `FEISHU_ENABLED`            | `false` | 启用飞书适配器    |
| `FEISHU_APP_ID`             | —       | 应用 App ID  |
| `FEISHU_APP_SECRET`         | —       | 应用 Secret  |
| `FEISHU_VERIFICATION_TOKEN` | —       | 事件校验 Token |
| `FEISHU_ENCRYPT_KEY`        | —       | 签名校验 Key   |
| `FEISHU_ALLOWED_OPEN_IDS`   | —       | 逗号分隔白名单    |




### 企业微信


| 变量                       | 默认值                           | 说明                      |
| ------------------------ | ----------------------------- | ----------------------- |
| `WECOM_ENABLED`          | `false`                       | 启用企业微信适配器               |
| `WECOM_CORP_ID`          | —                             | 企业 ID                   |
| `WECOM_AGENT_ID`         | `0`                           | 自建应用 AgentId            |
| `WECOM_SECRET`           | —                             | 应用 Secret               |
| `WECOM_TOKEN`            | —                             | 回调 Token                |
| `WECOM_AES_KEY`          | —                             | 43 位 EncodingAESKey     |
| `WECOM_ALLOWED_USER_IDS` | —                             | 企业微信 UserId 白名单（空则允许全部） |
| `WECOM_API_BASE`         | `https://qyapi.weixin.qq.com` | API 根地址                 |




### 企业微信智能机器人

长连接，不需要公网。和上面的自建应用回调不是同一套凭证。


| 变量                             | 默认值                               | 说明                     |
| ------------------------------ | --------------------------------- | ---------------------- |
| `WECOM_AIBOT_ENABLED`          | `false`                           | 启用智能机器人长连接             |
| `WECOM_AIBOT_BOT_ID`           | —                                 | 机器人 BotID              |
| `WECOM_AIBOT_SECRET`           | —                                 | 长连接 Secret             |
| `WECOM_AIBOT_WS_URL`           | `wss://openws.work.weixin.qq.com` | 长连接地址。私有化部署时改成管理端给出的地址 |
| `WECOM_AIBOT_ALLOWED_USER_IDS` | —                                 | userid 白名单，逗号分隔。空则允许全部 |




### Codex

Codex 客户端基于 Electron。用 `--remote-debugging-port=9225` 启动后，Courier 连本机 CDP，优先选 `app://` 页面。


| 变量                          | 默认值                     | 说明              |
| --------------------------- | ----------------------- | --------------- |
| `CODEX_REMOTE_DEBUG_URL`    | `http://127.0.0.1:9225` | CDP 地址          |
| `CODEX_TARGET_TITLE_HINT`   | `Codex`                 | 窗口标题过滤          |
| `CODEX_CHAT_INPUT_SELECTOR` | （内置）                    | 输入框选择器覆盖        |
| `CODEX_RESPONSE_SELECTOR`   | （内置）                    | 回复容器选择器覆盖       |
| `CODEX_ACTION_TIMEOUT_MS`   | `30000`                 | 短操作超时           |
| `CODEX_RELAY_MAX_MS`        | `0`               | 带进度回调时等待整轮结束的上限 |


示例：复制 `.env.codex.example` 为 `.env.codex`，然后 `run-codex.bat`。IDE 用 `launch-ide-codex-debug.bat`。

### 微信公众号


| 变量                        | 默认值                         | 说明                    |
| ------------------------- | --------------------------- | --------------------- |
| `WECHAT_ENABLED`          | `false`                     | 启用公众号适配器              |
| `WECHAT_APP_ID`           | —                           | App ID                |
| `WECHAT_APP_SECRET`       | —                           | App Secret            |
| `WECHAT_TOKEN`            | —                           | 回调 Token              |
| `WECHAT_AES_KEY`          | —                           | 加密模式可选 EncodingAESKey |
| `WECHAT_ALLOWED_OPEN_IDS` | —                           | OpenID 白名单（空则允许全部）    |
| `WECHAT_API_BASE`         | `https://api.weixin.qq.com` | API 根地址               |




### QQ 机器人


| 变量                          | 默认值                      | 说明                                               |
| --------------------------- | ------------------------ | ------------------------------------------------ |
| `QQ_ENABLED`                | `false`                  | 启用 QQ 官方机器人适配器                                   |
| `QQ_APP_ID`                 | —                        | 机器人 AppID                                        |
| `QQ_APP_SECRET`             | —                        | 机器人 AppSecret（Webhook Ed25519 也用它）               |
| `QQ_ALLOWED_OPEN_IDS`       | —                        | 单聊 openid 白名单（空则允许全部）                            |
| `QQ_ALLOWED_GROUP_OPEN_IDS` | —                        | 群 openid 白名单（空则允许全部群）                            |
| `QQ_API_BASE`               | `https://api.bot.qq.com` | OpenAPI 根地址                                      |
| `QQ_EVENT_MODE`             | `websocket`              | `websocket` 本机出站无需公网；`webhook` 需公网回调；`both` 两种都开 |


单聊任务默认走官方流式消息刷新 Cursor 正文，无需额外开关。群聊仍为普通 Markdown 终稿。



---



## 脚本


| 脚本                                        | 说明                                |
| ----------------------------------------- | --------------------------------- |
| `npm run tray`                            | Windows 服务托盘、二维码和配对管理 |
| `npm run dev`                             | 用 `tsx` 从源码热重载运行                  |
| `npm run build`                           | 编译 TypeScript 到 `dist/`           |
| `npm run start`                           | 运行编译产物                            |
| `npm run lint`                            | ESLint 检查                         |
| `npm run typecheck`                       | TypeScript 类型检查（不产出文件）            |
| `npm run verify`                          | lint + typecheck + build          |
| `npm run test:smoke`                      | 护栏、会话持久化、快捷菜单、按钮回调与权限检查 |
| `npm run scan:secrets`                    | 扫描已跟踪文件中的高风险密钥/PII 模式             |
| `npm run verify:release`                  | 发布门禁：verify + smoke + secret scan |
| `scripts/windows/install-autostart.ps1`   | 注册 Windows 登录后自动启动 Courier        |
| `scripts/windows/stop-courier.ps1`        | 停掉当前正在运行的 Courier               |
| `scripts/windows/uninstall-autostart.ps1` | 移除登录自启计划任务，不结束已经跑着的进程         |


**诊断：**

- `npx tsx scripts/cdp-preflight.ts` — CDP 连通性 + 选择器健康检查
- `npm run scan:secrets` — 已跟踪文件里出现 token/密钥/PII 特征则失败

---



## 贡献

欢迎贡献。指南见 [CONTRIBUTING.md](CONTRIBUTING.md)。
