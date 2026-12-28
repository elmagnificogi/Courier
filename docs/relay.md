# Courier 中转部署与接入

## 给另一台电脑接入已有服务器

每台电脑需要一份独立的接入文件。请通过私密方式传到目标电脑，妥善保管，勿提交到仓库、放入手机共享目录或将内容贴到聊天中。

1. 在目标电脑更新 Courier。若使用 PC 源码更新包，请备份本机改动并在旧项目停服后更新同名文件。保留原来的 `.env` 和 `artifacts/mobile`，原手机配对依赖此目录。已有项目不要复制其他电脑的数据库。新装需要 Node.js 22.13 或更新版本。
2. 在项目根目录执行以下命令。把示例文件路径换成这台电脑专用的实际文件。

```powershell
npm ci
npm run mobile -- relay-import "C:\private\second-pc.json"
npm run mobile -- enable
```

3. 用原有启动方式启动新版 Courier，或执行 `npm run dev`。同一台电脑只运行一份。导入配置时已在运行的新版服务会在约 5 秒后重新读取配置。
4. 另开终端运行 `npm run mobile -- status`。中转路径应显示已核对本机证书。未安装 ZeroTier 时，直连项可以不可用。
5. 已配对的新版 APP 首次直连会同步中转配置。无法直连或第一次配对时，运行 `npm run mobile:pair` 并在手机扫码。新设备仍需在电脑上输入手机显示的确认码。日常使用详见 [手机端说明](mobile.md)。

`npm run mobile -- relay-off` 删除本机启用的中转配置，保留 ZeroTier 和配对。若要撤销丢失手机的访问权，请用 `npm run mobile -- list` 查询后执行 `npm run mobile -- revoke <手机证书指纹>`。中转文件本身不包含电脑 TLS 私钥或手机证书。如果中转文件泄露，请在服务器撤销该路由并换新文件。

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

## 数据流和诊断

- 每台电脑预先建立两条出站等待连接，接入一部手机时消耗一条并立即补充。每条连接都独立认证，手机和电脑使用不同的 HMAC-SHA256 接入密钥及随机挑战。手机仅获得本路由的手机端密钥。
- 中转完成线路匹配后，原有的手机和电脑直接进行 TLS 握手。手机校验证书指纹，电脑按手机证书授权。中转能看到源 IP、路由编号、流量大小和时间，不保存聊天、文件、任务或配对内容。中转凭据并非电脑的任务执行授权。
- 服务在非特权用户下运行，限制单来源未认证连接、每个路由的并发及进程内存。应用不在断线后重复下发指令。手机按电脑、任务编号和序号核对回执并补齐进度。
- 自检中转失败时，先核对两端出站 TCP 访问、服务器的 socket 状态、电脑配置是否对应本机，以及企业网络是否只允许标准 HTTPS。服务端可用 `journalctl -u courier-relay.service` 查看启动状态。
- 开发测试可使用另发的临时路由执行 `npm run test:relay -- <专用测试配置路径>`。不要使用在线电脑的生产路由进行模拟配对。测试结束后清理临时凭据。
