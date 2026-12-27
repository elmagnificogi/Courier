import "dotenv/config";
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import QRCode from "qrcode";
import { MobileStore, mobileAddress, mobileDir, name, port, sha } from "./store";

async function main() {
  const store = new MobileStore();
  const enabled = join(mobileDir, "enabled");
  const [action, pin] = process.argv.slice(2);
  if (action === "list") {
    console.table(store.db.prepare("SELECT pin,label,datetime(created/1000, 'unixepoch','localtime') AS paired FROM devices").all());
    return;
  }
  if (action === "revoke" && pin) {
    console.log(store.revoke(pin) ? "已撤销该设备。" : "没有找到设备，请提供完整指纹。");
    return;
  }
  if (action === "disable") {
    rmSync(enabled, { force: true });
    console.log("已关闭手机接入，现有连接将在几秒内断开。");
    return;
  }
  if (action !== "pair" && action !== "enable") throw new Error("可用命令为 pair、enable、list、revoke <指纹>、disable");
  const host = mobileAddress();
  if (!host) throw new Error("请连接 ZeroTier。有多个虚拟地址时，在 .env 指定 COURIER_MOBILE_IP。");
  const identity = await store.identity();
  writeFileSync(enabled, "enabled");
  console.log("手机接入已启用，地址 " + host + ":" + port + "。请保持 Courier 服务在线。");
  if (action === "enable") return;
  const token = store.issue();
  const payload = JSON.stringify({ v: 1, host, port, pin: identity.pin, token, name });
  const file = join(mobileDir, "pair.png");
  try {
    await QRCode.toFile(file, payload, { width: 640 });
    console.log(await QRCode.toString(payload, { type: "terminal", small: true }));
    console.log("请在 Courier APP 扫码。三分钟内有效，请勿转发。也可打开 " + file);
    console.log("无法扫码时可在 APP 内粘贴以下配对信息\n" + payload);
    const until = Date.now() + 180000;
    while (Date.now() < until) {
      const req = store.pending(token);
      if (req) {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          const code = await rl.question("申请设备 " + req.label + "。请输入手机显示的六位确认码以授权，回车拒绝：",
            { signal: AbortSignal.timeout(Math.max(1, until - Date.now())) });
          console.log(store.approve(token, code.trim()) ? "已授权。请在手机上选择窗口。" : "已拒绝或配对已过期。");
        } finally { rl.close(); }
        return;
      }
      await delay(500);
    }
    console.log("配对已过期，请重新生成。");
  } finally {
    if (store.db.prepare("DELETE FROM tickets WHERE hash=?").run(sha(token)).changes ||
      !store.db.prepare("SELECT 1 FROM tickets").get()) rmSync(file, { force: true });
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
