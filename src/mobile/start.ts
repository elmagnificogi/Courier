import { existsSync } from "node:fs";
import { config } from "../config";
import { version } from "../../package.json";
import { logger } from "../logger";

export function startMobile() {
  const ready = () => {
    if (process.env.COURIER_CHECK_START === "1" && process.connected && process.send) {
      delete process.env.COURIER_CHECK_START;
      process.send({ ready: version });
    }
  };
  // A local tray update is also valid on IM-only installations. The watchdog
  // still requires a healthy HTTP endpoint before accepting the new version.
  if (config.bridgeBackendMode !== "cdp" || !existsSync("artifacts/mobile/enabled")) ready();
  if (config.bridgeBackendMode !== "cdp") return;
  let current: Awaited<ReturnType<typeof import("./server").serveMobile>> | undefined;
  let store: import("./store").MobileStore | undefined;
  let lastError = "";
  const reconcile = async () => {
    const enabled = existsSync("artifacts/mobile/enabled");
    if (!enabled) {
      current?.close();
      current = undefined;
      return;
    }
    const { mobileAddress, MobileStore, port } = await import("./store");
    const { readRelay } = await import("./relay");
    const host = mobileAddress() ?? "";
    let relay;
    let problem: unknown;
    try { relay = readRelay("artifacts/mobile/relay.json"); }
    catch (error) { problem = error; }
    if (!current && !host && !relay) throw problem ?? new Error("等待 ZeroTier 地址或中转配置。");
    if (!store) { store = new MobileStore(); store.interrupt(); }
    if (!current) {
      const { serveMobile } = await import("./server");
      current = await serveMobile(store, "", 0);
    }
    const valid = Number.isInteger(port) && port >= 1024 && port <= 65535;
    await current.paths.configure(valid ? host : "",port,relay);
    if (!valid) throw new Error("手机直连端口无效。");
    if (problem) throw problem;
    ready();
    lastError = "";
  };
  const check = () => {
    void reconcile().catch(error => {
      if (String(error) !== lastError) logger.warn({ error }, "Courier 手机接入暂不可用");
      lastError = String(error);
    }).finally(() => setTimeout(check, 5000).unref());
  };
  check();
  return () => current?.busyReason() ?? "";
}
