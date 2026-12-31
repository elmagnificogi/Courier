import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { BridgeService } from "../bridge/BridgeService";
import { version } from "../../package.json";

export { version };
export interface SourcePreview { text: string; version?: string; sourceToken?: string }
export interface Maintenance {
  unavailable?: "updateDisabled" | "updateIncomplete" | "updatePlatform";
  checkSource?(): Promise<SourcePreview>;
  restart(): Promise<string>;
  upgrade?(version: string, permitted: () => boolean, report: (text: string, restarting?: boolean) => void, sourceToken?: string): void;
  result?(): string;
}

function checkSource(root: string, script: string): Promise<SourcePreview> {
  return new Promise((resolve, reject) => {
    const worker = spawn(process.execPath, [script, "--check-source"], {
      cwd: root, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"]
    });
    const timer = setTimeout(() => {
      reject(new Error("电脑连接 GitHub 超时，请检查电脑网络或代理。"));
      worker.kill();
    }, 25000);
    worker.once("message", (message: SourcePreview & { error?: string }) => {
      if (message.error) reject(new Error(message.error));
      else resolve(message);
    });
    worker.once("error", () => reject(new Error("无法启动源码更新检查。")));
    worker.once("close", () => {
      clearTimeout(timer);
      reject(new Error("电脑未返回源码检查结果，请检查更新脚本。"));
    });
  });
}

export function computerMaintenance(root = resolve(__dirname, "../..")): Maintenance {
  const helper = join(root, "scripts/windows/desktop-update.cjs");
  const actions: Maintenance = { restart: () => BridgeService.restartCourier() };
  if (process.platform !== "win32") return { ...actions, unavailable: "updatePlatform" };
  const source = existsSync(join(root, ".git"));
  const script = source ? join(root, "scripts/windows/tray-update.cjs") : helper;
  if (!existsSync(join(root, source ? "src/index.ts" : "dist/index.js")) ||
      !existsSync(helper) || !existsSync(script)) return { ...actions, unavailable: "updateIncomplete" };
  const { remoteUpdateEnabled } = require(helper) as { remoteUpdateEnabled?: () => boolean };
  if (!remoteUpdateEnabled) return { ...actions, unavailable: "updateIncomplete" };
  if (!remoteUpdateEnabled()) return { ...actions, unavailable: "updateDisabled" };
  if (source) {
    let checking: Promise<SourcePreview> | undefined;
    actions.checkSource = () => checking ??= checkSource(root, script).finally(() => { checking = undefined; });
  }
  actions.result = () => {
    try { return readFileSync(join(root, "tmp/update-result.txt"), "utf8").slice(0, 120); }
    catch { return ""; }
  };
  actions.upgrade = (requested, permitted, report, sourceToken) => {
    if (source !== !!sourceToken) throw new Error("更新方式不匹配，请重新检查。");
    const worker = spawn(process.execPath, [script, requested, ...(sourceToken ? [sourceToken] : [])], {
      detached: true, windowsHide: true, cwd: root, stdio: ["ignore", "ignore", "ignore", "ipc"]
    });
    let committed = false, ended = false;
    const failed = () => {
      if (!committed && !ended) report("升级准备失败，请检查版本、网络、磁盘空间及 npm 环境。当前服务未变更。");
      ended = true;
    };
    worker.once("error", failed);
    worker.once("exit", failed);
    worker.once("message", message => {
      if (ended) return;
      if (message !== "prepared") {
        ended = true;
        report((message as { error?: string })?.error || "升级准备失败，服务未停止。");
        return;
      }
      if (!permitted()) {
        ended = true;
        worker.send("cancel", () => {});
        report("已取消升级，请确认授权仍有效并等待任务结束。");
        return;
      }
      worker.send("install", error => {
        if (error) return failed();
        committed = true;
        report(source ? "源码验证完成，正在重启 Courier" : "安装包验证完成，正在重启 Courier", true);
        // The worker waits for IPC disconnect before touching program files.
        setTimeout(() => process.exit(0), 900);
      });
    });
  };
  return actions;
}
