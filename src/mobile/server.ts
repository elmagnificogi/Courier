import { createServer } from "node:https";
import { TLSSocket } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { logger } from "../logger";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import { Desktop, listWindows, View, WindowInfo } from "./desktop";
import { CodexRpc, findCodex, LocalCodex, promptDigest } from "./localCodex";
import { MobileStore, name, sha, Task } from "./store";
import { CursorUIA } from "./cursorUIA";
import { NativeCursor } from "./nativeCursor";

const hex = z.string().regex(/^[a-f0-9]{64}$/);
const target = z.string().regex(/^(cursor|codex):[a-zA-Z0-9_-]{1,120}$/);
const command = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pair"), token: hex, label: z.string().min(1).max(80) }),
  z.object({ type: z.literal("refresh") }),
  z.object({ type: z.literal("forget") }),
  z.object({ type: z.literal("sessions"), target }),
  z.object({ type: z.literal("switch"), target, revision: hex, key: z.string().min(1).max(2048).optional() }),
  z.object({ type: z.literal("control"), target, revision: hex, id: z.string().uuid().optional(),
    index: z.number().int().min(-5).max(50), reply: z.string().trim().min(1).max(16000).optional() }),
  z.object({ type: z.literal("send"), target, revision: hex, id: z.string().uuid(), text: z.string().trim().min(1).max(16000) })
]);

function emit(socket: WebSocket, event: object) {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > 4 * 1024 * 1024) return socket.terminate();
  socket.send(JSON.stringify(event));
}

export async function serveMobile(store: MobileStore, host: string, port: number,
  discover = listWindows, desktop: (target: string) => Pick<Desktop, "sessions" | "view" | "switch" | "send" | "control"> = t => new Desktop(t)) {
  const identity = await store.identity();
  const exe = discover === listWindows && findCodex();
  const local = exe ? new LocalCodex(new CodexRpc(exe), store) : undefined;
  const uia = discover === listWindows && process.platform === "win32" && process.env.COURIER_CURSOR_UIA !== "0"
    ? new CursorUIA() : undefined;
  const native = new Map<string, NativeCursor>();
  const resolve = (key: string) => local && key === local.info.target ? local : native.get(key) ?? desktop(key);
  const server = createServer({
    cert: identity.cert, key: identity.key, minVersion: "TLSv1.2",
    // Clients use per-install self-signed certs. Verify possession in TLS and authorize the exact leaf below.
    requestCert: true, rejectUnauthorized: false, handshakeTimeout: 8000
  }, (_req, res) => { res.writeHead(404).end(); });
  server.maxConnections = 32;
  const wss = new WebSocketServer({ server, path: "/mobile/v1", maxPayload: 80000, perMessageDeflate: false });
  const clients = new Map<WebSocket, string>();
  const active = new Set<string>();
  const views = new Map<string, View>();
  const queued = new Map<string, Task>();
  let closed = false;
  let windows: WindowInfo[] = [];
  let polling = false;
  let scanned = 0;
  const allowed = (socket: WebSocket) => {
    const pin = clients.get(socket);
    return pin && store.authorized(pin);
  };
  const broadcast = (event: object) => {
    for (const socket of clients.keys()) if (allowed(socket)) emit(socket, event);
  };
  const publishView = (view: View, force = false) => {
    if (closed || (!force && JSON.stringify(views.get(view.target)) === JSON.stringify(view))) return;
    views.set(view.target, view);
    broadcast({ type: "view", view });
  };
  if (local) local.onView = publishView;
  const snapshot = (socket: WebSocket) => {
    emit(socket, { type: "windows", windows });
    for (const view of views.values()) emit(socket, { type: "view", view });
  };
  // Give slow links time to drain instead of repeatedly tripping the live stream's buffer limit.
  const replay = async (socket: WebSocket) => {
    const history = store.history();
    let paused = false;
    for (const task of history) {
      while (socket.bufferedAmount > 1024 * 1024) {
        if (socket.readyState !== WebSocket.OPEN || !allowed(socket)) return;
        paused = true;
        await delay(50);
      }
      if (socket.readyState !== WebSocket.OPEN || !allowed(socket)) return;
      // Live updates during a pause have already been sent by broadcast().
      if (paused && store.task(task.id)?.at !== task.at) continue;
      emit(socket, { type: "task", task: { ...task, queue: undefined }, replay: true });
    }
  };
  const refresh = async (force = false) => {
    if (polling || !clients.size) return;
    polling = true;
    try {
      if (force || Date.now() - scanned > 10000) {
        windows = await discover();
        if (uia) {
          const rows = windows.some(w => w.ide === "cursor") ? [] : await uia.windows();
          for (const [key, agent] of native) {
            if (!rows.some(w => w.target === key && w.title.split(" - ").at(-2) === agent.info.title.split(" - ").at(-2))) {
              agent.close(); native.delete(key); views.delete(key);
            }
          }
          for (const w of rows) {
            if (!native.has(w.target)) native.set(w.target, new NativeCursor(w, uia.forWindow(w.target),
              undefined, () => store.lastCompleted(w.target)));
          }
          windows.push(...rows);
        }
        if (local) windows.push(local.info);
        scanned = Date.now();
        for (const id of views.keys()) if (!windows.some(w => w.target === id)) views.delete(id);
        broadcast({ type: "windows", windows });
      }
      await Promise.all(windows.map(async ({ target }) => {
        const agent = resolve(target);
        // The queue watcher already reads this session and emits its complete view.
        if (!force && local && agent === local && local.selectedSession &&
            views.get(target)?.session === local.selectedSession && queued.has(local.selectedSession)) return;
        const prior = views.get(target);
        try {
          const view = await agent.view(force);
          if (views.get(target) === prior) publishView(view, force);
        } catch {
          if (views.get(target) === prior && views.delete(target)) broadcast({ type: "unavailable", target });
        }
      }));
    } finally { polling = false; }
  };
  const save = (task: Task) => {
    task.at = Date.now();
    store.save(task);
    broadcast({ type: "task", task: { ...task, queue: undefined } });
  };
  // Follow desktop-owned tasks independently of the phone's selected conversation.
  function follow(task: Task) {
    if (!local || !task.queue || closed) return;
    queued.set(task.session, task);
    const check = async () => {
      if (closed || queued.get(task.session) !== task) return;
      if (Date.now() - task.queue!.since > 3600000) {
        queued.delete(task.session);
        delete task.queue;
        task.status = "interrupted";
        task.text += "\n跟踪已超时，桌面队列可能仍在执行。请先查看电脑端。";
        save(task);
        return;
      }
      const next = await local.follow(task).catch(() => undefined);
      if (closed || queued.get(task.session) !== task) return;
      if (next) {
        queued.delete(task.session);
        save(next);
        follow(next);
      } else {
        setTimeout(check, local.selectedSession === task.session && clients.size ? 1500 : 3000).unref();
      }
    };
    setTimeout(check, 1500).unref();
  }
  async function dispatch(socket: WebSocket, pin: string, msg: z.infer<typeof command>) {
    if (msg.type === "pair") return;
    if (msg.type === "forget") { store.revoke(pin); socket.close(4003, "revoked"); return; }
    if (msg.type === "refresh") { await refresh(true); return; }
    if (!windows.some(w => w.target === msg.target)) throw new Error("窗口已关闭，请刷新。");
    const agent = resolve(msg.target);
    if (msg.type === "sessions") {
      const rows = await agent.sessions();
      if (allowed(socket)) emit(socket, { type: "sessions", target: msg.target, rows });
      return;
    }
    if (msg.type === "send") {
      const existing = store.task(msg.id);
      if (existing) return emit(socket, { type: "task", task: { ...existing, queue: undefined } });
    }
    const view = views.get(msg.target);
    if (!view || view.revision !== msg.revision) throw new Error("桌面已变化，请刷新后重试。");
    if (msg.type === "control") {
      if (msg.reply && !TextSecurityGuard.evaluatePrompt(msg.reply).allowed) throw new Error("回答被安全策略拦截。");
      const notice = await agent.control(msg.revision, msg.index, msg.reply);
      if (msg.id) emit(socket, { type: "controlResult", id: msg.id, ok: true });
      if (notice) emit(socket, { type: "notice", text: notice });
      if (agent instanceof NativeCursor) {
        // A completed action must not be reported as failed if the window closes immediately afterwards.
        await agent.view().then(next=>publishView(next,true)).catch(()=>undefined);
      } else await refresh(true);
      return;
    }
    if (active.has(msg.target)) throw new Error("该窗口仍有任务执行中。");
    active.add(msg.target);
    try {
      if (msg.type === "switch") {
        const text = await agent.switch(msg.revision, msg.key);
        emit(socket, { type: "notice", text });
        await refresh(true);
        return;
      }
      const policy = TextSecurityGuard.evaluatePrompt(msg.text);
      if (!policy.allowed) throw new Error(policy.reason);
      if (view.readOnly) throw new Error("请返回可操作的桌面窗口。");
      if (view.busy || view.question) throw new Error("该窗口正在运行或等待选项确认。");
      if (agent === local && queued.has(view.session)) throw new Error("此会话的上一条任务仍在桌面队列中，请勿重复发送。");
      const task: Task = { id: msg.id, target: msg.target, session: view.session, title: view.title,
        prompt: TextSecurityGuard.sanitizeOutbound(msg.text), text: "", status: "running", at: Date.now() };
      save(task);
      try {
        const response = await agent.send(msg.revision, msg.text, {
          onProgress: event => {
            task.text = TextSecurityGuard.sanitizeOutbound(event.display || event.content || event.text).slice(0, 120000);
            save(task);
          }
        }, (session: string, title: string) => {
          task.session = session;
          task.title = title;
          save(task);
        });
        const text = TextSecurityGuard.sanitizeOutbound(response.text);
        if (agent === local && response.metadata?.status === "queued") {
          task.text = text;
          task.status = "queued";
          task.queue = { since: Date.now(), after: String(response.metadata.after ?? ""), digest: promptDigest(msg.text) };
          save(task);
          follow(task);
          return;
        }
        if (agent === local || agent instanceof NativeCursor || text.startsWith(task.text)) task.text = text;
        else if (!task.text.endsWith(text)) {
          if (task.text.replace(/^› .*$/gm, "").replace(/\s+/g, "") !== text.replace(/\s+/g, "")) {
            task.text = (task.text ? task.text + "\n\n" : "") + text;
          }
        }
        task.text = task.text.slice(-160000);
        task.status = response.metadata?.status === "failed" ? "failed"
          : response.metadata?.status !== "delivered" || text.includes("已到等待上限") ? "interrupted"
          : (agent instanceof NativeCursor ? response.metadata?.stopped === true : /任务已停止/.test(text))
            ? "stopped" : /[?？]\s*$/.test(text) ? "question" : "done";
      } catch (error) {
        task.text = error instanceof Error ? error.message : "转发失败";
        task.status = "failed";
      }
      save(task);
    } finally { active.delete(msg.target); }
  }

  wss.on("connection", (socket, req) => {
    socket.on("error", () => socket.terminate());
    const raw = (req.socket as TLSSocket).getPeerCertificate()?.raw;
    if (!raw || req.headers.origin) { socket.close(4003, "client certificate required"); return; }
    const pin = sha(raw);
    let timer: NodeJS.Timeout | undefined;
    let deadline = Date.now() + 10000;
    let waiting = false;
    const authorize = () => {
      clearInterval(timer);
      clients.set(socket, pin);
      emit(socket, { type: "ready", v: 1, name, pin: identity.pin });
      snapshot(socket);
      void refresh(true);
      void replay(socket).catch(() => socket.terminate());
    };
    socket.on("close", () => { clearInterval(timer); clients.delete(socket); });
    if (store.authorized(pin)) authorize();
    else {
      emit(socket, { type: "unpaired" });
      timer = setInterval(() => {
        if (store.authorized(pin)) authorize();
        else if (Date.now() > deadline) socket.close(4003, "expired");
      }, 750);
    }
    let count = 0, reset = Date.now();
    socket.on("message", data => {
      if (Date.now() - reset > 10000) { count = 0; reset = Date.now(); }
      if (++count > 30) return socket.close(4008, "slow down");
      let parsed;
      try { parsed = command.parse(JSON.parse(data.toString())); }
      catch { return socket.close(4002, "invalid"); }
      if (!allowed(socket)) {
        if (waiting || parsed.type !== "pair") return socket.close(4003, "not paired");
        const code = store.claim(parsed.token, pin, parsed.label);
        if (!code) return socket.close(4003, "invalid ticket");
        waiting = true;
        deadline = Date.now() + 180000;
        emit(socket, { type: "pending", code });
        return;
      }
      void dispatch(socket, pin, parsed).catch(error => {
        if (parsed.type === "control" && parsed.id) emit(socket, { type: "controlResult", id: parsed.id, ok: false });
        emit(socket, { type: "error", text: error instanceof Error ? error.message : "操作失败" });
      });
    });
  });
  await new Promise<void>((listening, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.off("error", reject); listening(); });
  });
  server.on("error", error => logger.warn({ error }, "Courier mobile listener error"));
  if (local) for (const task of store.history()) if (task.target === local.info.target && task.queue) follow(task);
  const tick = setInterval(() => {
    for (const socket of clients.keys()) if (!allowed(socket)) socket.close(4003, "revoked");
    void refresh().catch(() => logger.warn("手机窗口刷新失败"));
  }, 2000);
  return { server, close: () => {
    closed = true;
    clearInterval(tick);
    local?.rpc.close();
    for (const agent of native.values()) agent.close();
    uia?.close();
    for (const s of wss.clients) s.terminate();
    wss.close();
    server.close();
  }};
}
