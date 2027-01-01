# 在电脑上运行 Courier

[返回首页](../README.md) · [手机配对](mobile.md) · [配置机器人](im.md) · [更新](#更新) · [排查启动问题](#排查启动问题)

在运行 Codex 或 Cursor 的电脑上装 Courier。两台电脑就各装一份，给它们取不同的名字，手机上比较好认。每台电脑有自己的身份和任务记录，别把一台的 `artifacts` 目录拷到另一台。

## 第一次启动

### Windows 安装包

从 [Releases](https://github.com/elmagnificogi/Courier/releases/latest) 下载 `Courier-Desktop-vX.Y.Z.zip`，完整解压到一个有写权限、以后不用挪动的目录。在这个目录打开 PowerShell。

先看目录里有没有 `runtime\node.exe` 和 `node_modules`。离线包已经带齐的东西不用再装。缺 Node.js 时安装 22.13 或更高版本，缺依赖时用带 npm 的 Node.js 执行 `npm ci --include=dev`。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows\start-courier.ps1
```

已经在手机上生成了中转邀请的，直接用 [join-courier.cmd](mobile.md#用手机邀请新电脑)。第一次扫码配对用托盘里的「配对二维码」。

### Git 源码

按[首页的命令](../README.md#从源码启动)安装依赖。已经装好的，在仓库根目录用 `npm run dev` 直接跑源码，改完代码需要重启。想跑编译结果，先 `npm run build`，再 `npm start`。

Windows 也可以用上面的启动脚本。它在 Git 仓库里跑 `src/index.ts`，在带编译结果的发布包里跑 `dist/index.js`。用终端启动时先别关窗口，想让它一直在后台跑就设置[登录自启](#登录自启)。

### 确认启动结果

打开 [http://127.0.0.1:8787/health](http://127.0.0.1:8787/health)。在本机看 `version` 就知道跑的是哪一版。刚拉完代码，文件里的版本可能已经变了，进程还在跑旧版。

`ok` 为 `true` 说明 Courier 能响应。手机要另外[配对](mobile.md)，机器人要在 [`.env` 里填凭据和白名单](im.md)。只用手机可以不填机器人配置。

## 登录自启

在 Windows 上，用平时打开 IDE 的账号执行一次。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows\install-autostart.ps1
```

以后登录这个账号，Courier 就会启动。电脑刚开机、还停在登录界面时，Courier 还没起来。要操作 Cursor，两个程序得在同一个 Windows 会话里。

默认注册名为 `Courier` 的登录任务。已有的后台任务能继续用。没有权限新建任务时，脚本会尝试在当前用户的启动目录建快捷方式。另一份安装已经占用了同名任务时，先核对路径。

- 不想要托盘图标，安装命令末尾加 `-BackgroundOnly`。恢复默认就不带参数再运行一次。旧版没保存过这个偏好，升级后可能要重新指定。
- 只有这一次不想开托盘，给 `start-courier.ps1` 加 `-ServiceOnly`。
- 取消登录自启，用 `uninstall-autostart.ps1`。它不会停掉当前服务。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows\uninstall-autostart.ps1
```

## 托盘和重启

通知区域里的绿色 C 是 Courier 图标。看它右下角的状态点，绿色表示服务在线，黄色表示忙碌，红色表示连不上，灰色表示正在连接。右键能看版本、配对、管理手机、重启和查日志。找不到图标时，先看看折叠菜单。源码安装也可以在项目目录运行 `npm run tray`。

点「退出 Courier」并确认后，后台服务和看护进程会一起停止，托盘图标随之消失。手机和 IM 将断开，未完成的任务跟踪和文件传输会中断。如果无法确认服务已停，托盘会保留并提示原因。退出不改变下次登录时的自启设置。只改了 `.env`，点「重启服务」即可。

还有消息在排队、文件没传完或客户端正在等你回答时，可以选「空闲后重启服务」。托盘连续两次确认空闲才会执行。退出 Courier 会取消托盘预约。

要在终端手动停服，先确认任务已结束、文件已传完，再执行下面的命令。脚本会直接请求看护进程停止。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows\stop-courier.ps1
```

## 更新

平时直接用托盘的「更新服务」。核对版本或提交号，选「更新并重启」。服务忙时可选「空闲后更新」，等候期间可以取消。准备新版时旧服务仍在运行。

- **Git 源码**按提交号比较，即使版本号没变也可能有更新。从 1.0.2 起，已配对的安卓手机也可以检查和确认源码更新。托盘和手机均要求当前分支是 `main`，`origin` 指向本项目的 GitHub HTTPS 地址，已跟踪文件没有改动，并且能快进合并。仅版本号变化且本机依赖与锁文件匹配时，沿用现有依赖。依赖有变化或缺失时，先在临时目录安装，失败时原服务继续运行。
- **Windows 发布包**按 GitHub 正式版检查，核对包大小和 SHA-256。已配对的手机默认可以发起更新。设置 `COURIER_ALLOW_UPDATE=0` 并重启服务可关闭两种安装方式的手机远程更新，电脑托盘仍可更新。详见[版本检查与服务维护](mobile.md#版本检查与服务维护)。

### 手动更新源码

先看 `git status`，处理好自己的改动。服务空闲后从托盘停止，再在仓库目录执行。

```sh
git pull --ff-only origin main
npm ci --include=dev
npm run build
```

每一步成功后再继续。用原来的方式启动一次，回到 `/health` 看运行版本。不要用另一份安装里的配置或数据库覆盖这里的 `.env` 和 `artifacts`。

### 离线更新

把带 `Update-Courier.cmd` 的新版完整解压到**原安装目录以外**。保持旧服务在线、空闲，双击新目录的 `Update-Courier.cmd`，核对原目录和版本，输入 `Y` 确认。

离线更新会复用旧目录的依赖。依赖不匹配时会在停服前退出。更新器会保留配置和配对，新版启动验证失败时尝试回滚。若提示恢复不完整，按提示找到备份目录。

在 Git 仓库上用离线包会留下未提交的文件改动。平时用 Git 的，建议继续用 Git 更新。

如果 1.0.2 源码版因 GitHub 或 npm 连接问题无法在线更新，可用 [Git 离线升级工具](../scripts/windows/git-offline-1.0.4/README.md) 快进到 1.0.4，保留 Git 提交历史。

## 排查启动问题

| 现象 | 先查什么 |
| --- | --- |
| 没有托盘图标 | 先打开 `/health`。服务在线就检查托盘折叠菜单和 `-BackgroundOnly` 设置。 |
| 终端能跑，登录后没起来 | 检查登录任务的账号、工作目录和 Node.js 路径。启动脚本支持用环境变量 `COURIER_NODE` 指定 `node.exe` 的完整路径。 |
| 改了配置没变化 | 检查实际加载的[配置文件](config.md#配置文件)。改完重启，再看本机 `/health`。 |
| 脚本说端口已占用 | 先看 `/health` 的 `service`。启动脚本不会接管其他程序。同一目录只会有一个看护进程。 |
| 服务在线，手机连不上 | 在电脑上运行 `npm run mobile -- status`，再检查[手机的线路和重连状态](mobile.md#双线路与升级)。 |

用 Windows 启动脚本启动后，在托盘点「查看日志」。直接用 npm 启动时也看启动它的终端。

- `tmp/courier-autostart.log` 记录服务启动、机器人连接、中转和会话同步。
- `tmp/courier-watch.log` 记录进程号、版本、退出和重试。时间用 UTC，和北京时间相差 8 小时。上一份日志在同名文件后加 `.1`。

Windows 看护进程会给新服务 45 秒启动时间。正常运行时每 10 秒查一次健康状态，连续 3 次失败且上次状态是空闲，才会重启。异常退出后的重试间隔依次是 2 秒、5 秒、15 秒、30 秒、1 分钟，之后每 5 分钟一次。连续正常运行 1 分钟后重置。手机掉线或 IDE 没开，本身不会触发重启。
