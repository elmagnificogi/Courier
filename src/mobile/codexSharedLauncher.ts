import { spawn, execFile, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { findCodex } from "./localCodex";

// Windows Electron's ws client can use a named pipe. Codex's official local
// endpoint uses AF_UNIX instead. Forward only the authenticated upgrade to
// the CLI's byte proxy. No TCP port, settings changes or message logging.
export async function desktopPipe(exe: string) {
  const pipe = "\\\\.\\pipe\\courier-codex-" + randomUUID();
  const path = "/" + randomUUID();
  const connections = new Set<Duplex>();
  let connected = false;
  const server = createServer((_req, res) => res.writeHead(404).end());
  server.on("upgrade", (req, stream, head) => {
    const key = req.headers["sec-websocket-key"];
    if (req.url !== path || req.method !== "GET" || req.headers.origin ||
        req.headers.upgrade?.toLowerCase() !== "websocket" || req.headers["sec-websocket-version"] !== "13" ||
        !key || !/^[a-zA-Z0-9+/]{22}==$/.test(key)) return stream.destroy();
    const proxy = spawn(exe, ["app-server", "proxy"], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    connections.add(stream);
    stream.on("error", () => stream.destroy());
    stream.once("close", () => { connections.delete(stream); proxy.kill(); });
    proxy.on("error", () => stream.destroy()).once("exit", () => stream.destroy());
    proxy.stdin.on("error", () => stream.destroy());
    proxy.stdout.on("error", () => stream.destroy());
    proxy.stdout.once("data", () => { connected = true; });
    proxy.stdin.write("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
      "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: " + key + "\r\n\r\n");
    if (head.length) proxy.stdin.write(head);
    stream.pipe(proxy.stdin);
    proxy.stdout.pipe(stream);
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(pipe, () => { server.off("error", fail); ok(); });
  });
  return {
    url: "ws+unix:" + pipe + ":" + path,
    connected: () => connected,
    close() { server.close(); for (const stream of connections) stream.destroy(); }
  };
}

async function available(exe: string) {
  try {
    const { stdout } = await promisify(execFile)(exe, ["app-server", "daemon", "version"],
      { windowsHide: true, timeout: 3000 });
    return !!JSON.parse(stdout).appServerVersion;
  } catch { return false; }
}

async function launch(desktop: string) {
  const exe = findCodex();
  if (process.platform !== "win32" || !exe || !desktop) throw new Error("请检查 Windows 版 Codex 和本地 CLI。");
  let owned: ChildProcess | undefined;
  let bridge: Awaited<ReturnType<typeof desktopPipe>> | undefined;
  try {
    if (!await available(exe)) {
      owned = spawn(exe, ["app-server", "--listen", "unix://"], { windowsHide: true, stdio: "ignore" });
      let failed = false;
      owned.on("error", () => { failed = true; });
      for (let i = 0; ; i++) {
        await delay(300);
        if (failed || owned.exitCode !== null || i >= 8) throw new Error("Codex 共享服务启动失败。");
        if (await available(exe)) break;
      }
    }
    bridge = await desktopPipe(exe);
    const app = spawn(desktop, [], { stdio: "ignore", env: { ...process.env, CODEX_APP_SERVER_WS_URL: bridge.url } });
    const notice = setTimeout(() => {
      if (!bridge?.connected()) console.warn("Codex 客户端尚未连接共享服务。若此版本不支持共享启动，请用普通方式打开 Codex。");
    }, 15000).unref();
    try {
      await new Promise<void>((ok, fail) => {
        app.once("error", fail);
        app.once("exit", () => ok());
      });
    } finally { clearTimeout(notice); }
  } finally {
    bridge?.close();
    // Never stop a daemon that was running before this optional launcher.
    owned?.kill();
  }
}

if (require.main === module) void launch(process.argv[2] ?? "").catch(error => {
  console.error(error instanceof Error ? error.message : "无法启动共享模式。");
  process.exitCode = 1;
});
