import { existsSync } from "node:fs";
import { config } from "../config";
import { logger } from "../logger";

export function startMobile() {
  if (config.bridgeBackendMode !== "cdp") return;
  let current: { host: string; close: () => void } | undefined;
  let store: import("./store").MobileStore | undefined;
  let lastError = "";
  const reconcile = async () => {
    const enabled = existsSync("artifacts/mobile/enabled");
    if (!enabled && !current) return;
    const { mobileAddress, MobileStore, port } = await import("./store");
    const host = enabled ? mobileAddress() : undefined;
    if (current && current.host !== host) { current.close(); current = undefined; }
    if (!enabled || current) return;
    if (!host) throw new Error("等待 ZeroTier 地址。多个地址时请设置 COURIER_MOBILE_IP。");
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("手机端口无效。");
    if (!store) { store = new MobileStore(); store.interrupt(); }
    const { serveMobile } = await import("./server");
    const listener = await serveMobile(store, host, port);
    current = { host, close: listener.close };
    lastError = "";
    logger.info({ host, port }, "Courier 手机接入已就绪");
  };
  const check = () => {
    void reconcile().catch(error => {
      if (String(error) !== lastError) logger.warn({ error }, "Courier 手机接入暂不可用");
      lastError = String(error);
    }).finally(() => setTimeout(check, 5000).unref());
  };
  check();
}
