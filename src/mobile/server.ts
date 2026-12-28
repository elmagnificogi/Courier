import { createServer } from "node:https";
import { TLSSocket } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { logger } from "../logger";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import { Desktop, listWindows, mergeMobileWindows, View, WindowInfo } from "./desktop";
import { launchDesktop } from "../platform/IdeLauncher";
import { LocalCodex } from "./localCodex";
import { claimLocalTask, queueBoundary } from "../tasks/localOwnership";
import { MobileStore, name, sha, Task } from "./store";
import { openLocalAccess } from "./localAccess";
import { NativeCursor } from "./nativeCursor";
import { CursorHistory } from "./cursorHistory";
import { MobilePaths } from "./relay";
import { TaskFlow } from "../tasks/TaskFlow";
import { taskHistory } from "./conversationHistory";
import { fileCommand, MobileFiles } from "./files";

const hex = z.string().regex(/^[a-f0-9]{64}$/);
const target = z.string().regex(/^(cursor|codex):[a-zA-Z0-9_-]{1,120}$/);
const command = z.discriminatedUnion("type", [
  fileCommand,
  z.object({ type: z.literal("pair"), token: hex, label: z.string().min(1).max(80) }),
  z.object({ type: z.literal("refresh") }),
  z.object({ type: z.literal("launch"), ide: z.enum(["cursor", "codex", "cursorAgents"]), id: z.string().uuid() }).strict(),
  z.object({ type: z.literal("ping") }),
  z.object({ type: z.literal("receipt"), id: z.string().uuid() }),
  z.object({ type: z.literal("history"), target, session: z.string().max(2048), id: z.string().uuid(),
    cursor: z.string().max(8192).default("") }),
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
  discover = listWindows, desktop: (target: string) => Pick<Desktop, "sessions" | "view" | "switch" | "send" | "control"> = t => new Desktop(t),
  launch = process.platform === "win32" && discover === listWindows ? launchDesktop : undefined) {
  const identity = await store.identity();
  const access = discover === listWindows ? openLocalAccess() : undefined;
  const local = access?.codex();
  const native = new Map<string, NativeCursor>();
  const archives = new Map<string, CursorHistory>();
  const resolve = (key: string) => local && key === local.info.target ? local : native.get(key) ?? desktop(key);
  const server = createServer({
    cert: identity.cert, key: identity.key, minVersion: "TLSv1.2",
    // Clients use per-install self-signed certs. Verify possession in TLS and authorize the exact leaf below.
    requestCert: true, rejectUnauthorized: false, handshakeTimeout: 8000
  }, (_req, res) => { res.writeHead(404).end(); });
  server.maxConnections = 32;
  const wss = new WebSocketServer({ server, path: "/mobile/v1", maxPayload: 80000, perMessageDeflate: false });
  const clients = new Map<WebSocket, string>();
  const files = new WeakMap<WebSocket, MobileFiles>();
  const active = new Set<string>();
  const views = new Map<string, View>();
  const queued = new Map<string, Task>();
  const reservations = new Map<string, () => void>();
  let closed = false;
  let windows: WindowInfo[] = [];
  let polling = false;
  let scanned = 0;
  let scanUntil = 0;
  const launches = new Map<string, number>();
  const allowed = (socket: WebSocket) => {
    const pin = clients.get(socket);
    return pin && store.authorized(pin);
  };
  const broadcast = (event: object) => {
    for (const socket of clients.keys()) if (allowed(socket)) emit(socket, event);
  };
  const paths: MobilePaths = new MobilePaths(socket => {
    if (closed) { socket.destroy(); return; }
    // Feed both paths into the same HTTPS/TLS client-certificate verification.
    server.emit("connection", socket);
    socket.resume();
  }, () => broadcast({type:"routes",routes:paths.routes}));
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
  const replay = async (socket: WebSocket, after: number) => {
    const { high, rows } = store.changes(after);
    let paused = false;
    for (const { task, seq } of rows) {
      while (socket.bufferedAmount > 1024 * 1024) {
        if (socket.readyState !== WebSocket.OPEN || !allowed(socket)) return;
        paused = true;
        await delay(50);
      }
      if (socket.readyState !== WebSocket.OPEN || !allowed(socket)) return;
      // Live updates during a pause have already been sent by broadcast().
      if (paused && store.task(task.id)?.at !== task.at) continue;
      emit(socket, { type: "task", task: { ...task, queue: undefined }, seq, replay: true });
    }
    if (allowed(socket)) emit(socket, { type: "synced", seq: high });
  };
  const refresh = async (force = false) => {
    if (polling || !clients.size) return;
    polling = true;
    try {
      if (force || Date.now() < scanUntil || Date.now() - scanned > 10000) {
        const debug = await discover();
        if (access?.cursor) {
          const rows = await access.cursor.windows();
          windows = mergeMobileWindows(debug, rows);
          const visible = rows.filter(row => windows.some(w => w.target === row.target));
          for (const [key, agent] of native) {
            if (!visible.some(w => w.target === key && w.agentWindow === agent.info.agentWindow &&
                w.title.split(" - ").at(-2) === agent.info.title.split(" - ").at(-2))) {
              agent.close(); native.delete(key); views.delete(key);
            }
          }
          for (const w of visible) {
            if (!native.has(w.target)) native.set(w.target, access.window(w, () => store.lastCompleted(w.target)));
          }
        } else windows = debug;
        if (local) windows.push(local.info);
        scanned = Date.now();
        for (const id of views.keys()) if (!windows.some(w => w.target === id)) views.delete(id);
        for (const id of archives.keys()) if (!windows.some(w => w.title === id)) archives.delete(id);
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
    const seq = store.save(task);
    broadcast({ type: "task", seq, task: { ...task, queue: undefined } });
  };
  // Follow desktop-owned tasks independently of the phone's selected conversation.
  function follow(task: Task) {
    if (!local || !task.queue || closed) return;
    queued.set(task.session, task);
    const check = async () => {
      if (closed || queued.get(task.session) !== task) return;
      const next = await local.follow(task).catch(() => undefined);
      if (closed || queued.get(task.session) !== task) return;
      if (next) {
        queued.delete(task.session);
        save(next);
        if (!next.queue) {
          reservations.get(task.session)?.();
          reservations.delete(task.session);
        }
        follow(next);
      } else {
        setTimeout(check, local.selectedSession === task.session && clients.size ? 1500 : 3000).unref();
      }
    };
    setTimeout(check, 1500).unref();
  }
  async function dispatch(socket: WebSocket, pin: string, msg: z.infer<typeof command>) {
    if (msg.type === "pair") return;
    if (msg.type === "file") {
      const channel = files.get(socket) ?? new MobileFiles(store.dir);
      files.set(socket, channel);
      const result = await channel.handle(msg);
      if (allowed(socket)) emit(socket, { type: "file", id: msg.id, op: msg.op, ...result });
      return;
    }
    if (msg.type === "forget") { store.revoke(pin); socket.close(4003, "revoked"); return; }
    if (msg.type === "ping") return emit(socket, { type: "pong" });
    if (msg.type === "refresh") { await refresh(true); return; }
    if (msg.type === "launch") {
      if (!launch) throw new Error("此电脑不支持从手机启动客户端。");
      const agents = msg.ide === "cursorAgents";
      if (agents && !access?.cursor) throw new Error("此电脑未启用 Cursor 本机窗口接入。");
      const ide = msg.ide === "codex" ? "codex" : "cursor";
      const now = Date.now();
      if ((launches.get(ide) ?? 0) > now) throw new Error("正在检查客户端，请稍后再试。");
      launches.set(ide, now + 5000);
      let text = await launch(ide);
      if (agents && access?.cursor && allowed(socket)) text = await access.cursor.openAgents();
      if (allowed(socket)) emit(socket, { type:"launchResult", id:msg.id, ide:msg.ide, text });
      scanUntil = Date.now() + 20000;
      await refresh(true);
      return;
    }
    if (msg.type === "receipt" || msg.type === "send") {
      const existing = store.task(msg.id);
      if (existing) return emit(socket, { type: "task", task: { ...existing, queue: undefined }, replay: true });
      const accepted = store.accepted(msg.id);
      if (msg.type === "receipt" || accepted) return emit(socket, { type: "receipt", id: msg.id, accepted });
    }
    if (!windows.some(w => w.target === msg.target)) throw new Error("窗口已关闭，请刷新。");
    const agent = resolve(msg.target);
    if (msg.type === "sessions") {
      const rows = await agent.sessions();
      if (allowed(socket)) emit(socket, { type: "sessions", target: msg.target, rows });
      return;
    }
    if (msg.type === "history") {
      const sameSession = () => views.get(msg.target)?.session === msg.session;
      if (!sameSession()) throw new Error("当前会话已切换。");
      let page;
      if (msg.session && (agent instanceof LocalCodex || agent instanceof NativeCursor)) {
        page = await agent.historyPage(msg.session, msg.cursor);
      } else if (msg.session && agent instanceof Desktop) {
        if (agent.ide === "codex" && local) {
          page = await local.desktopHistory(msg.session, msg.cursor);
        } else if (agent.ide === "cursor" && msg.session.startsWith("id:")) {
          const title = windows.find(w => w.target === msg.target)!.title;
          const archive = archives.get(title) ?? new CursorHistory(title);
          archives.set(title, archive);
          const row = (await archive.list().catch(() => [])).find(r => "id:" + r.id === msg.session);
          if (row) page = await archive.page(row, msg.cursor);
        }
      }
      if (!allowed(socket) || !sameSession()) throw new Error("会话已切换，请重新打开。");
      return emit(socket, { type: "history", id: msg.id, target: msg.target, session: msg.session,
        ...(page ?? taskHistory(store.history(), msg.target, msg.session, msg.cursor)) });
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
    let release = agent instanceof NativeCursor || (agent === local && msg.type === "send")
      ? claimLocalTask(view) : undefined;
    active.add(msg.target);
    try {
      if (msg.type === "switch") {
        const text = await agent.switch(msg.revision, msg.key);
        if (text) emit(socket, { type: "notice", text });
        await refresh(true);
        return;
      }
      const policy = TextSecurityGuard.evaluatePrompt(msg.text);
      if (!policy.allowed) throw new Error(policy.reason);
      if (view.readOnly) throw new Error("请返回可操作的桌面窗口。");
      if (view.busy || view.question) throw new Error("该窗口正在运行或等待选项确认。");
      if (agent === local && queued.has(view.session)) throw new Error("此会话的上一条任务仍在桌面队列中，请勿重复发送。");
      const flow = new TaskFlow();
      // Before thread/start succeeds there is no thread ID. Scope receipts
      // (including a failed start) to this project draft, never every blank chat.
      const task: Task = { id: msg.id, startedAt: flow.startedAt, target: msg.target, session: view.session || view.projectKey || "", title: view.title,
        prompt: TextSecurityGuard.sanitizeOutbound(msg.text), text: "", status: "running", at: Date.now() };
      save(task);
      try {
        const response = await agent.send(msg.revision, msg.text, {
          onProgress: event => {
            const step = flow.progress(event);
            if (!step) return;
            task.text = step.text;
            task.status = step.status;
            save(task);
          }
        }, (session: string, title: string) => {
          task.session = session;
          task.title = title;
          save(task);
        });
        const final = flow.finish(response, agent === local || agent instanceof NativeCursor);
        task.text = final.text;
        task.status = final.status;
        if (agent === local && final.status === "queued") {
          task.queue = queueBoundary(response, msg.text);
          save(task);
          if (release) reservations.set(task.session, release);
          release = undefined;
          follow(task);
          return;
        }
      } catch (error) {
        const failed = flow.fail(error);
        task.text = failed.text;
        task.status = failed.status;
      }
      save(task);
    } finally { release?.(); active.delete(msg.target); }
  }

  wss.on("connection", (socket, req) => {
    socket.on("error", () => socket.terminate());
    const raw = (req.socket as TLSSocket).getPeerCertificate()?.raw;
    if (!raw || req.headers.origin) { socket.close(4003, "client certificate required"); return; }
    const pin = sha(raw);
    let timer: NodeJS.Timeout | undefined;
    let deadline = Date.now() + 10000;
    let waiting = false;
    const offset = Number(new URL(req.url ?? "/", "https://localhost").searchParams.get("since"));
    const authorize = () => {
      clearInterval(timer);
      clients.set(socket, pin);
      emit(socket, { type: "ready", v: 1, name, pin: identity.pin, ...(host ? {} : { routes: paths.routes }),
        features: ["history", "receipts", "delta", "files", "codexProjects", ...(launch ? ["launchDesktop"] : []),
          ...(launch && access?.cursor ? ["launchAgents"] : [])] });
      snapshot(socket);
      void refresh(true);
      void replay(socket, Number.isSafeInteger(offset) && offset > 0 ? offset : 0).catch(() => socket.terminate());
    };
    socket.on("close", () => { clearInterval(timer); clients.delete(socket); void files.get(socket)?.close(); });
    if (store.authorized(pin)) authorize();
    else {
      emit(socket, { type: "unpaired" });
      timer = setInterval(() => {
        if (store.authorized(pin)) authorize();
        else if (Date.now() > deadline) socket.close(4003, "expired");
      }, 750);
    }
    let count = 0, chunks = 0, reset = Date.now();
    socket.on("message", data => {
      if (Date.now() - reset > 10000) { count = chunks = 0; reset = Date.now(); }
      let parsed;
      try { parsed = command.parse(JSON.parse(data.toString())); }
      catch { return socket.close(4002, "invalid"); }
      const chunk = parsed.type === "file" && (parsed.op === "upload" || parsed.op === "download");
      if (chunk ? ++chunks > 4096 : ++count > 30) return socket.close(4008, "slow down");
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
        emit(socket, { type: "error", id: "id" in parsed ? parsed.id : undefined, text: error instanceof Error ? error.message : "操作失败" });
      });
    });
  });
  if (host) await new Promise<void>((listening, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.off("error", reject); listening(); });
  });
  server.on("error", error => logger.warn({ error }, "Courier mobile listener error"));
  if (local) for (const task of store.history()) if (task.target === local.info.target && task.queue) {
    try { reservations.set(task.session, claimLocalTask(task)); }
    catch { /* An IM request already owns the thread. Recover without another submission. */ }
    follow(task);
  }
  const tick = setInterval(() => {
    for (const socket of clients.keys()) if (!allowed(socket)) socket.close(4003, "revoked");
    void refresh().catch(() => logger.warn("手机窗口刷新失败"));
  }, 2000);
  return { server, paths, close: () => {
    closed = true;
    paths.close();
    clearInterval(tick);
    for (const release of reservations.values()) release();
    reservations.clear();
    local?.close();
    for (const agent of native.values()) agent.close();
    access?.close();
    for (const s of wss.clients) s.terminate();
    wss.close();
    if (server.listening) server.close();
  }};
}
