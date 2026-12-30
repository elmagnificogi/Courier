import "dotenv/config";
import { once } from "node:events";
import { connect, Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { existsSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import QRCode from "qrcode";
import { readRelay, forPhone, tunnel } from "./relay";
import { MobileStore, mobileAddress, mobileDir, name, port, sha } from "./store";

// Exercise the full transport without a phone key, pairing, or IDE access.
async function diagnose(store: MobileStore, relayPath: string) {
  const host = mobileAddress();
  const relay = readRelay(relayPath);
  if (!host && !relay) throw new Error("未发现直连地址或中转配置。");
  const identity = await store.identity();
  async function verify(label: string, dial: () => Socket | Promise<Socket>) {
    const started = performance.now();
    let socket: Socket | undefined;
    try {
      socket = await dial();
      const secure = tlsConnect({socket,servername:"courier.local",ca:identity.cert});
      secure.setTimeout(6000,()=>secure.destroy(new Error("timeout")));
      await once(secure,"secureConnect");
      if (sha(secure.getPeerCertificate().raw) !== identity.pin) throw new Error("wrong PC");
      console.log(label + "可用，已核对本机证书，建连耗时 " + Math.round(performance.now()-started) + " ms");
      return true;
    } catch {
      console.log(label + "不可用，请检查网络、配置及 Courier 运行状态。");
      return false;
    } finally {socket?.destroy();}
  }
  const results = await Promise.all([
    host ? verify("ZeroTier 直连",()=>connect(port,host)) : console.log("未检测到 ZeroTier 地址。"),
    relay ? verify("中转",()=>tunnel(relay)) : console.log("未配置中转。")
  ]);
  if (!results.includes(true)) process.exitCode = 1;
}

async function main() {
  const store = new MobileStore();
  const enabled = join(mobileDir, "enabled");
  const [action, pin] = process.argv.slice(2);
  const fileRelay = join(mobileDir, "relay.json");
  if (action === "tray-list") {
    console.log(JSON.stringify({
      devices: store.db.prepare("SELECT pin,label,created FROM devices ORDER BY created DESC").all()
        .map(row => ({ ...row, cursorReview: store.canReviewCursor(String(row.pin)), codexReview: store.canReviewCodex(String(row.pin)) })),
      active: store.history().filter(t => ["running","queued","tracking","question"].includes(t.status)).length
    }));
    return;
  }
  if (action === "status") {
    if (!existsSync(enabled)) throw new Error("手机接入已停用。");
    await diagnose(store,fileRelay);
    return;
  }
  if (action === "relay-import" && pin) {
    const settings = readRelay(pin);
    if (!settings) throw new Error("没有找到中转配置文件。");
    writeFileSync(fileRelay, JSON.stringify(settings), {mode:0o600});
    console.log("本机中转已配置。手机接入开启时将在几秒内应用。");
    return;
  }
  if (action === "relay-off") {
    rmSync(fileRelay,{force:true});
    console.log("已删除本机中转配置，手机仍可通过 ZeroTier 直连。");
    return;
  }
  if (action === "list") {
    console.table(store.db.prepare("SELECT pin,label,datetime(created/1000, 'unixepoch','localtime') AS paired FROM devices").all()
        .map(row => ({ ...row, cursorReview: store.canReviewCursor(String(row.pin)), codexReview: store.canReviewCodex(String(row.pin)) })));
    return;
  }
  if (action === "cursor-review" || action === "codex-review") {
    const ide = action === "codex-review" ? "codex" : "cursor";
    const mode = process.argv[4];
    if (!pin || (mode !== "on" && mode !== "off")) throw new Error(action + " <手机完整指纹> on|off");
    const paired = process.argv[5];
    store.setReview(ide, pin, mode === "on", paired === undefined ? undefined : Number(paired));
    const name = ide === "codex" ? "Codex" : "Cursor";
    console.log(mode === "on" ? "已开启这台手机的 " + name + " 逐条审批。旧版手机请重新连接。" : "已关闭这台手机的 " + name + " 审批。");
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
  const gui = action === "tray-pair";
  if (!gui && action !== "pair" && action !== "enable") throw new Error("可用命令为 pair、enable、status、list、cursor-review <指纹> on|off、revoke <指纹>、disable、relay-import <本机配置文件>、relay-off");
  const host = mobileAddress() ?? "";
  const relay = forPhone(readRelay(fileRelay));
  if (!host && !relay) throw new Error("请连接 ZeroTier，或导入本机中转配置。");
  const identity = await store.identity();
  writeFileSync(enabled, "enabled");
  if (!gui) console.log("手机接入已启用。" + (host ? "直连 " + host + ":" + port + "。" : "") +
    (relay ? "已配置中转。" : "") + "请保持 Courier 服务在线。");
  if (action === "enable") return;
  const token = store.issue();
  const payload = JSON.stringify({ v: 1, host, port, pin: identity.pin, token, name, ...(relay ? {relay} : {}) });
  const file = join(mobileDir, "pair.png");
  const cancel = new AbortController();
  if (gui) {
    process.stdin.once("end", () => cancel.abort());
    process.stdin.resume();
  }
  try {
    if (gui) console.log(JSON.stringify({qr: (await QRCode.toBuffer(payload, { width: 360 })).toString("base64")}));
    else {
      await QRCode.toFile(file, payload, { width: 640 });
      console.log(await QRCode.toString(payload, { type: "terminal", small: true }));
      console.log("请在 Courier APP 扫码。三分钟内有效，请勿转发。也可打开 " + file);
      console.log("无法扫码时可在 APP 内粘贴以下配对信息\n" + payload);
    }
    const until = Date.now() + 180000;
    while (!cancel.signal.aborted && Date.now() < until) {
      const req = store.pending(token);
      if (req) {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          if (gui) console.log(JSON.stringify({device:req.label}));
          const code = await rl.question(gui ? "" : "申请设备 " + req.label + "。请输入手机显示的六位确认码以授权，回车拒绝：",
            { signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(Math.max(1, until - Date.now()))]) });
          const approved = store.approve(token, code.trim());
          if (gui) console.log(JSON.stringify({ approved }));
          else console.log(approved ? "已授权。请在手机上选择窗口。" : "已拒绝或配对已过期。");
        } finally { rl.close(); }
        return;
      }
      await delay(500);
    }
    if (!gui) console.log("配对已过期，请重新生成。");
  } finally {
    if (gui) process.stdin.pause();
    const cleared = store.db.prepare("DELETE FROM tickets WHERE hash=?").run(sha(token)).changes;
    if (!gui && (cleared || !store.db.prepare("SELECT 1 FROM tickets").get())) rmSync(file, { force: true });
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
