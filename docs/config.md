# 配置 Courier

[返回首页](../README.md) · [机器人配置](im.md) · [手机配对](mobile.md) · [HTTP 和 Cursor API](http.md)

用手机连本机的 Codex 和 Cursor，通常不需要写 `.env`。要接机器人、改端口，或者 IDE 更新以后 Courier 找不到输入框了，再改对应几项。

## 配置文件

`npm run dev` 默认读当前目录下的 `.env`。第一次配置可以从 [Cursor](../.env.cursor.example)、[Codex](../.env.codex.example)、[Windsurf](../.env.windsurf.example) 或 [VS Code](../.env.vscode.example) 的例子里挑一份。已经有 `.env` 就在原文件里改，改完重启服务。

例如想优先找 Codex，只要在 `.env` 里写一行。

```dotenv
BRIDGE_IDE_TARGET=codex
```

几个启动方式读的文件有点差别。要是手动启动能用，登录自启却连不上，先检查这里。

| 启动方式 | 读取的配置 |
| --- | --- |
| `npm run dev`、`npm start`、`npm run mobile:pair` | 默认 `.env`。可以用环境变量 `DOTENV_CONFIG_PATH` 指定文件 |
| `run-codex.bat` 等 | 指定同名的 `.env.codex`、`.env.cursor`、`.env.windsurf` 或 `.env.vscode` |
| Windows 的 `start-courier.ps1` | 先找指定的有效路径，再依次找 `.env`、`.env.cursor`、`.env.codex`、`.env.windsurf`、`.env.vscode`。找到一个就停 |

例如一直用 `run-codex.bat` 启动，另开 PowerShell 配对时也要指定同一份配置。

```powershell
$env:DOTENV_CONFIG_PATH = '.env.codex'
npm run mobile:pair
```

一份 Courier 可以同时连多个 IDE 和机器人。确实要在同一台电脑上跑两份，就分两个目录安装，分别配置 `PORT`、`COURIER_MOBILE_PORT` 和机器人账号。Windows 看护进程按安装目录区分实例。不要共用 `artifacts`。

## 本机入口

`BRIDGE_BACKEND_MODE` 默认是 `cdp`，这个设置下本机入口和调试窗口都可以用。改成 `api` 会切到 [Cursor API](http.md#用-cursor-api-执行任务)，手机和机器人的本机入口也会关掉。

| 配置 | 什么时候改 |
| --- | --- |
| `BRIDGE_IDE_TARGET` | 默认优先找 `cursor`，也可以填 `codex`、`windsurf` 或 `vscode`。要指定某一个窗口用 [`/targets`](commands.md) |
| `COURIER_IM_LOCAL=0` | 只给机器人关掉本机入口，手机照常用 |
| `COURIER_CODEX_CLI` | 自动找不到 Codex 时填可执行文件的完整路径。填 `off` 关闭本机 Codex |
| `COURIER_CODEX_SYSTEM_PROXY=true` | 让支持 `respect_system_proxy` 的 Codex CLI 使用系统代理 |
| `COURIER_CURSOR_UIA=0` | 关闭 Windows 上通过 UI Automation 操作 Cursor 的功能 |
| `CURSOR_APP_EXE` | `/launch cursor` 找不到程序时填 `Cursor.exe` 的完整路径 |

## 调试窗口

用 Windsurf、VS Code，或想让机器人往 IDE 里发附件、切模型时，需要通过 Chrome DevTools Protocol（CDP）操作桌面窗口。

1. 保存工作，完全退出要调试的 IDE。旧进程还在时，再打开一个窗口可能不会启用调试端口。
2. 在 Windows 上运行对应的启动脚本。程序装在别处时，手动给可执行文件加参数，例如 `--remote-debugging-port=9222`。
3. 打开项目和聊天面板。以 Cursor 为例，在本机打开 [调试目标列表](http://127.0.0.1:9222/json/list)，能看到窗口后再给机器人发 `/targets`，选中调试窗口，发 `/diag`。

| 程序 | 启动脚本 | 默认端口 | 更改连接地址 |
| --- | --- | --- | --- |
| Cursor | [launch-ide-cursor-debug.bat](../launch-ide-cursor-debug.bat) | 9222 | `CURSOR_REMOTE_DEBUG_URL` |
| Windsurf | [launch-ide-windsurf-debug.bat](../launch-ide-windsurf-debug.bat) | 9223 | `WINDSURF_REMOTE_DEBUG_URL` |
| VS Code | [launch-ide-vscode-debug.bat](../launch-ide-vscode-debug.bat) | 9224 | `VSCODE_REMOTE_DEBUG_URL` |
| Codex | [launch-ide-codex-debug.bat](../launch-ide-codex-debug.bat) | 9225 | `CODEX_REMOTE_DEBUG_URL` |

地址填完整的 URL，例如 `http://127.0.0.1:9222`。换端口时，启动参数和 Courier 的配置要一起改。**调试端口可以直接操作窗口，只留给本机访问。**

### 能连上，找不到输入框

先把聊天面板展开，在仓库里执行 `npx tsx scripts/cdp-preflight.ts`。对照 `/diag` 里的匹配数，看找不到的是输入框还是回复。脚本会列出可能的控件，确认选对了再把 CSS 选择器写进 `.env`。

下面列的是可以覆盖的项。默认选择器随版本调整，见 [src/config.ts](../src/config.ts)。

| 用途 | 配置项 |
| --- | --- |
| 窗口标题提示 | `CURSOR_TARGET_TITLE_HINT`、`WINDSURF_TARGET_TITLE_HINT`、`VSCODE_TARGET_TITLE_HINT`、`CODEX_TARGET_TITLE_HINT`，默认分别是 `Cursor`、`Windsurf`、`Code`、`Codex` |
| 输入框 | `CURSOR_CHAT_INPUT_SELECTOR`、`WINDSURF_CHAT_INPUT_SELECTOR`、`VSCODE_CHAT_INPUT_SELECTOR`、`CODEX_CHAT_INPUT_SELECTOR` |
| 回复 | `CURSOR_RESPONSE_SELECTOR`、`WINDSURF_RESPONSE_SELECTOR`、`VSCODE_RESPONSE_SELECTOR`、`CODEX_RESPONSE_SELECTOR` |
| 模式 | `WINDSURF_MODE_SELECTOR`、`VSCODE_MODE_SELECTOR` |
| 模型 | `CURSOR_MODEL_SELECTOR`、`WINDSURF_MODEL_SELECTOR`、`VSCODE_MODEL_SELECTOR` |
| 上下文 | `CURSOR_CONTEXT_SELECTOR`、`WINDSURF_CONTEXT_SELECTOR`、`VSCODE_CONTEXT_SELECTOR`。Cursor 还可以指定区域 `CURSOR_CONTEXT_REGION=x,y,width,height` 和悬停点 `CURSOR_CONTEXT_HOVER_POINT=x,y` |
| 单次操作超时 | `CURSOR_ACTION_TIMEOUT_MS`、`WINDSURF_ACTION_TIMEOUT_MS`、`VSCODE_ACTION_TIMEOUT_MS`、`CODEX_ACTION_TIMEOUT_MS`，默认 30000 毫秒 |
| 等待整条回复的时限 | `CURSOR_RELAY_MAX_MS`、`CODEX_RELAY_MAX_MS`，单位毫秒。默认 `0` 不限时 |
| 本地数据库 | `CURSOR_SQLITE_PATH`、`WINDSURF_SQLITE_PATH`、`VSCODE_SQLITE_PATH`。Windows 默认在 `%APPDATA%` 下找对应程序的 `User\globalStorage\state.vscdb` |

## 端口和日志

- `PORT` 默认 `8787`，供 [HTTP 接口和平台回调](http.md)使用。`COURIER_MOBILE_PORT` 默认 `8790`，是独立的手机直连端口。直连地址、电脑名称见[安装和配对](mobile.md#安装和配对)。
- `LOG_LEVEL` 默认 `info`，排查问题临时改成 `debug`，也可以设为 `warn` 或 `error`。`NODE_ENV` 默认 `development`。
- `COURIER_LOG_FILE` 指定日志文件。[Windows 启动脚本](desktop.md#排查启动问题)会设置这个路径。脚本本身需要找 Node.js 时，在启动它之前设置环境变量 `COURIER_NODE`。
