# Courier 1.0.2 → 1.0.4 离线升级

适用于 Windows 上从官方 HTTPS 仓库安装的 Git 源码版。目标电脑需要已有的 Git、Node.js 和 Courier 依赖。升级只支持 `main` 分支的 `a3db961` 或 `9087809` 快进到 `b3df673`。Windows 发布包请使用[电脑端指南](https://github.com/elmagnificogi/Courier/blob/v1.0.4/docs/desktop.md)中的离线更新方法。

## 在目标电脑上使用

将整个 ZIP 解压到原仓库以外的目录。以下两个入口都接收**原 Courier 仓库文件夹**，无需管理员权限。

1. 拖到 `Check-Courier.cmd` 可只读查看当前提交和最近的 Courier 更新 npm 错误码。日志可能已被清理，找不到记录时无法确定失败原因。
2. 等任务、队列和传输结束，关闭更新窗口并取消其他更新预约，再拖到 `Update-Courier.cmd`。脚本校验离线包、提交和依赖，发现已跟踪文件有本地改动时会停止。
3. 显示升级成功后，从托盘点「重启服务」，确认版本变为 1.0.4。

升级从本地 Git 数据包读取提交，复用现有依赖，保留配置和配对。只使用可信来源的完整压缩包，并在运行前核对打包时输出的 ZIP 摘要。

## 在有完整版本历史的电脑上打包

在含有正式标签 `v1.0.4` 和此工具的 Courier 仓库根目录运行 PowerShell 命令。

```powershell
./scripts/windows/git-offline-1.0.4/build.ps1
```

默认输出到 `artifacts/offline/Courier-Git-1.0.2-to-1.0.4.zip`。可用 `-OutputDirectory` 指定其他目录，脚本不会覆盖已有 ZIP。
