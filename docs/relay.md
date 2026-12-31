# 自建中转

[返回首页](../README.md) · [手机配对](mobile.md) · [部署服务器](#部署一台新的中转服务器) · [开启邀请](#允许一台手机邀请新电脑) · [排查连接](#数据流和诊断)

不方便在手机和电脑上都装 ZeroTier，可以用自己的服务器中转。手机和电脑都主动连出去，电脑端不用开放公网端口。已经在用 ZeroTier 的，也可以把中转当[备用线路](mobile.md#双线路与升级)。

手里有一台空服务器，先[部署中转](#部署一台新的中转服务器)，给第一台电脑签发配置，回到下面导入。以后再加电脑，可以继续手动签发，也可以[用手机邀请新电脑](mobile.md#用手机邀请新电脑)。

## 手动导入独立配置

每台电脑用自己的接入文件。私下传到目标电脑，别放进 Git 仓库、聊天记录或手机共享目录。电脑上先[装好 Courier](desktop.md#第一次启动)，已有安装保留原来的 `.env` 和 `artifacts/mobile`。

在项目目录打开 PowerShell，把第一行的路径换成这台电脑的配置文件。

```powershell
npm run mobile -- relay-import "C:\private\second-pc.json"
npm run mobile -- enable
```

正在运行的服务约 5 秒后会重新读取配置。还没启动就用原来的方式启动，源码安装可以执行 `npm run dev`。

在另一个终端执行 `npm run mobile -- status`。中转线路应显示已经核对本机证书。没装 ZeroTier 时，直连项不可用也没关系。

已配对的手机成功直连一次就会同步中转配置。第一次配对，或现在无法直连，运行 `npm run mobile:pair` [扫码配对](mobile.md#安装和配对)。

- 停用中转用 `npm run mobile -- relay-off`，保留 ZeroTier 和原来的手机配对。
- 手机丢了要在[电脑上撤销手机授权](mobile.md#管理授权)。只关中转，手机还可以直连。
- 接入文件泄露就去服务器撤销对应的线路，重新签发。文件里没有电脑 TLS 私钥或手机证书。

## 部署一台新的中转服务器

已有服务时不用重复部署。以下示例用于独立的 Linux x86-64 主机，使用 systemd 套接字启动。默认占用公网 TCP 443，采用独立的 TCP 协议。不能直接与 HTTPS 站点共用同一个监听地址和端口，也不能经过普通 HTTP 反向代理。若端口已经使用，请先修改 `relay/courier-relay.socket` 的 ListenStream，同时修改签发命令中的端口。只需对外放行选定的中转端口。电脑不需要对外开放手机直连、HTTP 或 IDE 调试端口。

在项目的 `relay` 目录使用 Go 构建，无第三方库依赖。Windows PowerShell 示例中，先在本机运行测试，再交叉编译。

```powershell
go test ./...
$env:GOOS="linux"
$env:GOARCH="amd64"
$env:CGO_ENABLED="0"
go build -trimpath -ldflags="-s -w" -o courier-relay .
```

将二进制文件、同目录的 service 和 socket 单元文件复制到服务器的临时安装目录。以下命令在服务器安装目录内以管理员身份执行。已有同名用户或文件时请先核对，避免覆盖其他服务。

```sh
useradd -r -U -s /sbin/nologin -d /nonexistent -M courier-relay
install -d -o root -g root -m 0755 /opt/courier-relay
install -d -o courier-relay -g courier-relay -m 0700 /var/lib/courier-relay/releases
install -d -o root -g courier-relay -m 2750 /etc/courier-relay /etc/courier-relay/rooms
install -m 0755 courier-relay /opt/courier-relay/courier-relay
install -m 0644 courier-relay.socket courier-relay.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable courier-relay.socket
systemctl start courier-relay.socket courier-relay.service
systemctl is-active courier-relay.socket courier-relay.service
```

为每台电脑分别执行一次下面的命令，把文档示例 IP 和端口替换成实际的公网地址。命令只输出凭据文件的路径。用 SFTP 安全取回该文件时保留服务器上的副本。文件属于 root，服务账号仅有读取权限。新增路由不需要重启。

```sh
umask 027
/opt/courier-relay/courier-relay issue 192.0.2.10 443
```

在服务器移除某台电脑对应的路由文件后，再次接入会被拒绝。若需立刻断开已有中转连接，可重启 `courier-relay.service`，其他电脑的中转也会短暂重连。关闭整个中转时先停止并禁用 socket，再停止 service。

## 允许一台手机邀请新电脑

此功能默认关闭。已有服务器先备份原程序并升级为支持 `invite-init` 的版本，保留原有的 `rooms` 目录。使用原端口，无需增加防火墙规则。建议先确认原有线路正常。

1. 在已授权的手机上打开「配对 → 生成邀请链接」，点「复制手机证书指纹」。如果已经保存过服务器，先点「管理中转」。与原电脑执行 `npm run mobile -- list` 显示的已配对手机指纹核对。只授权自己的手机。
2. 在服务器以管理员身份执行以下命令，将占位值换成核对后的 64 位小写十六进制指纹。初始化命令仅允许首次运行，输出的是**服务器证书指纹**。请保存这个公开指纹。重启时现有连接会短暂重连。

```sh
set -e
install -d -m 0750 -o root -g courier-relay /var/lib/courier-relay
install -d -m 0700 -o courier-relay -g courier-relay /var/lib/courier-relay/invited
phone_pin='替换为核对后的手机证书指纹'
/opt/courier-relay/courier-relay invite-init "$phone_pin"
chown root:courier-relay /etc/courier-relay/invitation.json
chmod 0640 /etc/courier-relay/invitation.json
systemctl restart courier-relay.service
systemctl is-active courier-relay.service courier-relay.socket
```

3. 用实际 IPv4、端口和上一步输出的服务器指纹拼出 `courier://server/192.0.2.10:443/服务器证书指纹`，在手机的「中转配置链接」粘贴并保存。此地址只标识服务器，签发权限由手机证书决定。以后点「生成链接」即可。每台中转当前只支持一个签发手机，手机可以保存多个中转。

临时邀请保存在内存中，取消、到期或服务器重启都会使未完成的邀请失效。邀请双方使用 TLS，客户端固定服务器证书，服务端校验签发手机和领取电脑的证书。手机确认后才写入独立路由。手机仅获得手机端密钥，邀请链接不含长期接入密钥。为防止冒充，请在新电脑上只输入自己手机实际显示的核对码。

`/etc/courier-relay/invitation.json` 含服务器私钥及签发手机的 `Owner` 指纹，切勿发给客户端。换手机时核对新指纹后只替换 `Owner` 并重启服务，另外在每台电脑撤销旧手机授权。该文件缺失时邀请功能和邀请签发的线路均不加载。邀请生成的长期路由在 `/var/lib/courier-relay/invited`，手工签发的路由仍在 `/etc/courier-relay/rooms`。撤销某台电脑时移除对应路由文件，若需立即断开请重启服务。

## 数据流和诊断

- 每台电脑预先建立两条出站等待连接，接入一部手机时消耗一条并立即补充。每条连接都独立认证，手机和电脑使用不同的 HMAC-SHA256 接入密钥及随机挑战。手机仅获得本路由的手机端密钥。
- 中转完成线路匹配后，原有的手机和电脑直接进行 TLS 握手。手机校验证书指纹，电脑按手机证书授权。中转能看到源 IP、路由编号、流量大小和时间，不保存聊天、文件、任务或配对内容。中转凭据并非电脑的任务执行授权。
- 服务在非特权用户下运行，限制单来源未认证连接、每个路由的并发及进程内存。应用不在断线后重复下发指令。手机按电脑、任务编号和序号核对回执并补齐进度。
- 自检中转失败时，先核对两端出站 TCP 访问、服务器的 socket 状态、电脑配置是否对应本机，以及企业网络是否只允许标准 HTTPS。服务端可用 `journalctl -u courier-relay.service` 查看启动状态。
- 开发测试可使用另发的临时路由执行 `npm run test:relay -- <专用测试配置路径>`。不要使用在线电脑的生产路由进行模拟配对。测试结束后清理临时凭据。

## 正式版更新缓存

中转启动时会检查 GitHub 上的 Courier 正式版，之后每 30 分钟再查一次。0.9.2 起，清单带有正式版发布时间和中转核实时间。手机端按安装包摘要和已下载字节数向新版中转请求续传。若旧中转只支持完整下载，当前源码会先验证中转清单，目标版本匹配时重新下载完整 APK，失败再尝试 GitHub。1.0.2 及更早的手机端在中转续传失败后直接尝试 GitHub。仅缓存同版本的标准 Android APK 和 Windows ZIP，不缓存调试包、工作区构建或会话内容。中转只接受已配置线路的鉴权请求，不接受自定义下载地址。用户已选择「仅直连」的电脑不会给手机提供更新中转。

- **安装包缓存和中转程序分别更新。** GitHub 发布新版后，中转会自动刷新安装包。若要新增续传等协议能力，需单独部署对应版本的中转程序并重启服务。旧版手机在续传失败时，可先取消下载再点下载，重新从中转获取完整包。
- 为中转服务账号准备可写的 `/var/lib/courier-relay/releases` 目录，建议至少预留 1 GiB。设置服务环境变量 `COURIER_RELAY_UPDATES=0` 并重启可关闭缓存。
- 中转核对文件名、大小和官方 SHA-256，两份文件都通过才替换索引。上游慢或校验失败会保留已验证的旧版。可通过 `journalctl -u courier-relay.service` 查看刷新失败记录。
- 自动检查优先读取带随机数和消息认证码的版本清单，手机手动检查会再查询 GitHub。手机安装前还会检查正式包签名、包名、版本和调试标志。Windows 发布包更新器从 GitHub 独立确认版本和摘要后，优先读中转 ZIP。获取缓存或校验失败会回退 GitHub。源码工作区仍走 Git。
- 旧版电脑、手机继续沿用原有连接方式。更新缓存复用同一 TCP 端口，无需增加公网端口。
