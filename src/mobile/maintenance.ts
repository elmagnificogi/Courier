import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { BridgeService } from "../bridge/BridgeService";
import { version } from "../../package.json";

export { version };
export interface Maintenance {
  restart(): Promise<string>;
  upgrade?(version: string, permitted: () => boolean, report: (text: string, restarting?: boolean) => void): void;
  result?(): string;
}

export function computerMaintenance(): Maintenance {
  const root = resolve(__dirname, "../..");
  const helper = join(root, "scripts/windows/desktop-update.cjs");
  const actions: Maintenance = { restart: () => BridgeService.restartCourier() };
  if (process.platform !== "win32" || existsSync(join(root, ".git")) ||
      !existsSync(join(root, "dist/index.js")) || !existsSync(helper)) return actions;
  const { remoteUpdateEnabled } = require(helper) as { remoteUpdateEnabled?: () => boolean };
  if (!remoteUpdateEnabled?.()) return actions;
  actions.result = () => {
    try { return readFileSync(join(root, "tmp/update-result.txt"), "utf8").slice(0, 120); }
    catch { return ""; }
  };
  actions.upgrade = (requested, permitted, report) => {
    const worker = spawn(process.execPath, [helper, requested], {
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
      if (message !== "prepared" || !permitted()) {
        ended = true;
        worker.send("cancel");
        report("已取消升级，请确认授权仍有效并等待任务结束。");
        return;
      }
      worker.send("install", error => {
        if (error) return failed();
        committed = true;
        report("安装包验证完成，正在重启 Courier", true);
        // The worker waits for IPC disconnect before touching program files.
        setTimeout(() => process.exit(0), 900);
      });
    });
  };
  return actions;
}
