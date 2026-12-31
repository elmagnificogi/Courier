# <img src="docs/images/courier.jpg" alt="" width="42" height="42" align="absmiddle"> Courier

Courier 让你在手机上接着用电脑里的 Codex 和 Cursor。

比如出门前让 Codex 给订单列表加上分页。半小时后打开 Courier，工作台上这条任务标着「待回答」。点进去一看，Codex 在问旧接口要不要留。选「先保留，兼容旧版客户端」，点「完成回复」，它就能接着改。回到电脑上，还是原来那条会话。

一部安卓手机可以连多台电脑。不想装手机端，也可以用企业微信、QQ、Telegram 等机器人。每台电脑各跑一份 Courier，远程用的时候要保持开机。

[下载安装包](https://github.com/elmagnificogi/Courier/releases/latest) · [Windows 安装和更新](docs/desktop.md) · [安卓配对](docs/mobile.md) · [机器人配置](docs/im.md)

<p align="center">
  <a href="docs/images/workbench.png"><img src="docs/images/workbench.png" width="32%" alt="工作台汇总两台电脑上的任务，订单列表分页正在等你回答"></a>
  <a href="docs/images/codex_question.png"><img src="docs/images/codex_question.png" width="32%" alt="在手机上回答 Codex 的提问，选择保留旧版订单接口"></a>
  <a href="docs/images/task_result.png"><img src="docs/images/task_result.png" width="32%" alt="在原会话查看分页接口和测试结果，下载接口文档 orders-api.md"></a>
</p>
<p align="center"><sub>示例会话「订单列表分页」 · 工作台查看进度 → 回答提问 → 下载接口文档（点图放大）</sub></p>

## 从源码启动

装好 Git 和 Node.js 22.13 或更高版本，在要跑任务的电脑上执行。

```sh
git clone https://github.com/elmagnificogi/Courier.git
cd Courier
npm ci --include=dev
npm run dev
```

打开 [本机状态页](http://127.0.0.1:8787/health)，看到 `"service": "courier"` 和 `"ok": true`，说明服务起来了。`version` 是这次启动实际加载的版本。

Codex 用本机已经登录的 Codex CLI。Cursor 在 Windows x64 上正常打开项目，展开聊天面板就行。两者都不用开调试端口。

默认的 `8787` 端口也能[通过 HTTP 发任务](docs/http.md)。请用防火墙限制访问，别把整个端口暴露到公网。

## 用安卓手机

在 Android 8.0 或更新的手机上装好 [Courier APK](https://github.com/elmagnificogi/Courier/releases/latest)，让手机和电脑加入同一个 ZeroTier 网络。

右键 Windows 托盘里的绿色 C 图标，点「配对二维码」。也可以在 Courier 目录另开一个终端执行 `npm run mobile:pair`。

![Windows 托盘菜单中的「配对二维码」入口](docs/images/windows_tray.png)

手机点「配对」扫码，在**电脑上**输入手机显示的 6 位确认码。配好后，进「我的电脑」选窗口和会话，先看一下上条回复，确认项目选对了再发消息。

<details>
<summary>查看「我的电脑」截图，区分直连和中转</summary>

<a href="docs/images/computers.png"><img src="docs/images/computers.png" width="320" alt="我的电脑中，办公电脑通过中转在线，家用电脑通过直连在线"></a>

</details>

不想装 ZeroTier，可以[自建中转](docs/relay.md)。已经有中转并且手机有邀请权限，可以[发链接给新电脑](docs/mobile.md#用手机邀请新电脑)，原来的电脑不用开机。

## 用聊天软件

只用机器人可以跳过手机配对。企业微信智能机器人和 QQ 默认由电脑连出去，不用准备公网域名。按[机器人配置](docs/im.md)填好 `.env` 和用户白名单，重启 Courier。

先选窗口，再选会话。以第 2 个窗口、第 3 条会话为例，按下面的顺序逐条发，编号按机器人返回的列表改。

`/targets` → `/target 2` → `/sessions` → `/session 3` → `/last`

看一眼上条回复，确认项目选对了，直接发下一条任务。

## 其他用法

| 要做的事 | 看这里 |
| --- | --- |
| 让 Courier 登录后自动启动，查重启日志 | [Windows 托盘和服务](docs/desktop.md) |
| 给正在跑的任务追加要求、排队、回答问题、审批命令 | [手机上的任务](docs/mobile-tasks.md) |
| 找回历史回复、传文件、看代码差异 | [会话记录和文件](docs/mobile-data.md) |
| 切项目、换模型、停止任务 | [机器人命令](docs/commands.md) |
| 接 Windsurf、VS Code，或调试 Cursor 和 Codex | [调试窗口和配置项](docs/config.md) |
| 从脚本调用 Courier，或改用 Cursor API | [HTTP 接口](docs/http.md) |
| 编译、测试、参与开发 | [贡献指南](CONTRIBUTING.md) |

这里写的是 `main` 分支的用法。安装包以[对应版本的发布说明](https://github.com/elmagnificogi/Courier/releases)为准。

[更新记录](CHANGELOG.md) · [安全问题](SECURITY.md) · [MIT 许可](LICENSE)
