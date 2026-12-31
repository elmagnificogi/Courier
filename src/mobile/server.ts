import { createServer } from "node:https";
import { TLSSocket } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { logger } from "../logger";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import { Desktop, listWindows, mergeMobileWindows, View, WindowInfo } from "./desktop";
import { launchDesktop } from "../platform/IdeLauncher";
import { codexApprovalNotice, LocalCodex } from "./localCodex";
import { claimLocalTask, queueBoundary, localTasksActive } from "../tasks/localOwnership";
import { MobileStore, name, recoveryTask, sha, Task } from "./store";
import { openLocalAccess } from "./localAccess";
import { AgentsCatalog } from "./agentsCatalog";
import { CursorHooks } from "./cursorHooks";
import { draftReceipt } from "./agentsHistory";
import { NativeCursor } from "./nativeCursor";
import { CursorNotSubmitted } from "./cursorUIA";
import { CursorHistory, type Transcript } from "./cursorHistory";
import { approvalNotice, cursorApprovalView, cursorLiveTurn, pendingCursorInput, updateCursorApproval, type CursorApproval } from "./cursorPending";
import { codexReviewCommand, cursorReviewCommand, CursorReviews } from "./cursorReview";
import { MobilePaths } from "./relay";
import { awaitingReply, missingReply, replyGraceMs, TaskFlow, viewState } from "../tasks/TaskFlow";
import { taskHistory } from "./conversationHistory";
import { computerMaintenance, Maintenance, version } from "./maintenance";
import { SessionIndex } from "./sessionIndex";
import { TextStream } from "./stream";
import { Lane, Outbox, queueReason, readyForNext, requireClearQueue, scopeOf, steerHoldReason } from "./outbox";
import { CodexUsage } from "./usage";
import { fileCommand, MobileFiles, FileTransfers, sharedImage, taskFiles } from "./files";

const hex = z.string().regex(/^[a-f0-9]{64}$/);
const target = z.string().regex(/^(cursor|codex):[a-zA-Z0-9_-]{1,120}$/);
const command = z.discriminatedUnion("type", [
  fileCommand,
  cursorReviewCommand, codexReviewCommand,
  z.object({ type: z.literal("outbox"), target, session: z.string().min(1).max(2048), version: z.string().max(64),
    op: z.enum(["add","edit","up","down","cancel","resume","skip","clear","restore"]), item: z.string().uuid().optional(),
    text: z.string().max(16000).optional(), id: z.string().uuid(), revision: hex }).strict(),
  z.object({ type: z.literal("tracking"), id: z.string().uuid(), task: z.string().uuid(),
    action: z.enum(["resume", "detach"]) }).strict(),
  z.object({ type:z.literal("moveQueue"), id:z.string().uuid(), target, session:z.string().min(1).max(2048),
    version:z.string().uuid(), destination:target, chat:z.string().min(1).max(2048), revision:hex, confirm:z.literal(true) }).strict(),
  z.object({ type: z.literal("sourceUpdateCheck"), id: z.string().uuid() }).strict(),
  z.object({ type: z.literal("maintenance"), sourceToken: z.string().regex(/^[a-f0-9]{40}:[a-f0-9]{40}$/).optional(), action: z.enum(["restart", "upgrade", "cancel"]), confirm: z.literal(true),
    idle: z.boolean().optional(),
    version: z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/).optional(), id: z.string().uuid() }).strict(),
  z.object({ type: z.literal("pair"), token: hex, label: z.string().min(1).max(80) }),
  z.object({ type: z.literal("refresh") }),
  z.object({ type:z.literal("resync"), id:z.string().uuid(), target, session:z.string().max(2048) }).strict(),
  z.object({ type: z.literal("reading"), rows: z.array(z.object({
    scope: hex, anchor: z.string().max(256), offset: z.number().int().min(-10000000).max(10000000),
    stamp: z.number().int().positive().safe()
  }).strict()).min(1).max(24) }).strict(),
  z.object({ type: z.literal("usage"), target, id: z.string().uuid() }).strict(),
  z.object({ type:z.literal("agentQueue"), target, id:z.string().uuid(), revision:hex,
    session:z.string().min(1).max(2048), count:z.number().int().min(1).max(9999) }).strict(),
  z.object({ type: z.literal("launch"), ide: z.enum(["cursor", "codex", "cursorAgents"]), id: z.string().uuid() }).strict(),
  z.object({ type: z.literal("ping") }),
  z.object({ type: z.literal("receipt"), id: z.string().uuid() }),
  z.object({ type: z.literal("receipts"), ids: z.array(z.string().uuid()).min(1).max(64) }).strict(),
  z.object({ type: z.literal("history"), target, session: z.string().max(2048), id: z.string().uuid(),
    cursor: z.string().max(8192).default(""), known: z.array(hex).max(6).optional(), version:hex.optional(), versioned:z.boolean().optional(), audit:z.boolean().optional() }),
  z.object({ type: z.literal("forget") }),
  z.object({ type: z.literal("sessions"), target, id: z.string().uuid().optional(), refresh: z.boolean().optional(), request: z.string().uuid().optional(), known: hex.optional(), delta: z.boolean().optional() }),
  z.object({ type: z.literal("switch"), target, id: z.string().uuid().optional(), revision: hex, key: z.string().min(1).max(2048).optional() }),
  z.object({ type: z.literal("control"), target, revision: hex, id: z.string().uuid().optional(),
    index: z.number().int().min(-5).max(50), reply: z.string().trim().min(1).max(16000).optional(),
    group: z.number().int().min(1).max(50).optional() }),
  z.object({ type: z.literal("steer"), target: z.literal("codex:local"), id: z.string().uuid(),
    session: z.string().min(1).max(2048), turnId: z.string().min(1).max(256), revision: hex,
    position: z.number().int().min(0).max(160000).optional(),
    text: z.string().trim().min(1).max(16000) }).strict(),
  z.object({ type: z.literal("queueSteer"), target: z.literal("codex:local"), id: z.string().uuid(),
    session: z.string().min(1).max(2048), turnId: z.string().min(1).max(256), revision: hex,
    position: z.number().int().min(0).max(160000).optional(),
    version: z.string().uuid(), item: z.string().uuid() }).strict(),
  z.object({ type: z.literal("send"), target, revision: hex, id: z.string().uuid(), text: z.string().trim().min(1).max(16000) })
]);

const streams = new WeakMap<WebSocket, TextStream>();
function emit(socket: WebSocket, event: object) {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > 4 * 1024 * 1024) return socket.terminate();
  socket.send(JSON.stringify(streams.get(socket)?.encode(event) ?? event));
}

type LocalAccess = ReturnType<typeof openLocalAccess>;
type PhoneAccess = Omit<LocalAccess,"cursor"> & {
  cursor: Pick<NonNullable<LocalAccess["cursor"]>,"windows"|"openAgents"> | undefined
};

export async function serveMobile(store: MobileStore, host: string, port: number,
  discover = listWindows, desktop: (target: string) => Pick<Desktop, "sessions" | "view" | "switch" | "send" | "control"> &
    Partial<Pick<Desktop, "usage">> = t => new Desktop(t),
  launch = process.platform === "win32" && discover === listWindows ? launchDesktop : undefined,
  maintenance: Maintenance | undefined = discover === listWindows ? computerMaintenance() : undefined,
  reader?: LocalCodex,
  localAccess?: PhoneAccess, agentRecords = new AgentsCatalog()) {
  const identity = await store.identity();
  const access = localAccess ?? (discover === listWindows ? openLocalAccess() : undefined);
  const local = reader ?? access?.codex(store);
  const usage = local && new CodexUsage(() => local.rpc.call("account/rateLimits/read", {}, 10000));
  const writers = new Map<string, LocalCodex>();
  const steering = new Set<string>();
  const outbox = new Outbox(store);
  const reviews = new CursorReviews(store);
  const codexReviews = new CursorReviews(store,"Codex");
  const running = new Map<string, Task>();
  const probes = new Set<string>();
  const cursorWatch = new Map<string, Task>();
  const monitors = new Map<string, AbortController>();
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
  const clients = new Map<WebSocket, { pin:string; paired:number }>();
  const connected = (pin: string) => [...clients.values()].some(client => client.pin === pin);
  const transfers = new FileTransfers(store.dir,Date.now,connected);
  const indexes = new WeakMap<WebSocket,SessionIndex>();
  const files = new WeakMap<WebSocket, MobileFiles>();
  const active = new Set<string>();
  const switchingAgents = new Set<string>();
  const views = new Map<string, View>();
  const queued = new Map<string, Task>();
  const reservations = new Map<string, () => void>();
  let closed = false;
  let windows: WindowInfo[] = [];
  let polling = false, forcePending = false;
  let scanned = 0;
  let scanUntil = 0;
  let maintaining = false;
  let maintenanceText = maintenance?.result?.() ?? "";
  let restarting = false;
  const sourceChecks = new WeakMap<WebSocket, { token: string; version: string }>();
  type Plan = { pin:string; action:"restart"|"upgrade"; version:string | undefined; sourceToken:string | undefined; checks:number };
  let plan: Plan | undefined;
  let lastAction: Plan["action"] | undefined = maintenanceText ? "upgrade" : undefined;
  let planWait = "";
  const launches = new Map<string, number>();
  const allowed = (socket: WebSocket) => {
    const client = clients.get(socket);
    return client && store.pairedAt(client.pin) === client.paired;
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
  // Passive IDE turns survive a bridge restart. Courier-owned work is tracked
  // separately, including tasks whose window is no longer selected.
  function blocker(): string {
    if (transfers.busy) return "文件传输中";
    const visible = [...views.values(), ...[...browsers.values()].flatMap(b => [...b.views.values()])];
    if (visible.some(v => v.cursorApproval || v.codexApproval)) return "等待审批";
    if (visible.some(v => v.question || v.questionHidden)) return "等待回答提问";
    if (steering.size || controls.size || switchingAgents.size) return "操作确认中";
    if (queued.size) return "等待已提交的任务";
    if (active.size || running.size || cursorWatch.size || localTasksActive()) return "Courier 任务执行中";
    if (outbox.list().length) return "待发送队列尚未清空";
    if (probes.size) return "正在核对任务";
    return "";
  }
  const busyReason = () => maintaining || restarting ? "服务维护中" :
    blocker() || (plan ? planWait || "已有维护预约" : "");
  const reservation = (pin: string) => ({
    scheduled: !!plan, maintenanceAction: plan?.action ?? lastAction,
    canCancelMaintenance: !!plan && plan.pin === pin, maintenanceWait: planWait
  });
  const state = (text: string) => {
    maintenanceText = text;
    for (const [socket, owner] of clients) if (allowed(socket))
      emit(socket, { type:"maintenanceState", text, ...reservation(owner.pin) });
  };
  function clearPlan() {
    planWait = "";
    const pin = plan?.pin;
    plan = undefined;
    if (pin && !connected(pin)) browsers.delete(pin);
  }
  async function maintain(job:Plan) {
    if (!maintenance || maintaining || restarting || closed || !store.authorized(job.pin))
      throw new Error("服务维护不可用或正在执行。");
    const reason = blocker();
    if (reason) throw new Error(reason + "，请稍后再试或预约空闲后执行。");
    lastAction = job.action;
    maintaining = true;
    try {
      if (job.action === "restart") {
        restarting = true;
        const text = await maintenance.restart();
        restarting = !text.startsWith("重启失败");
        state(text);
        setTimeout(() => { maintaining = false; restarting = false; }, 10000).unref();
      } else {
        if (!maintenance.upgrade || !job.version) throw new Error("该安装未启用远程升级。");
        state((job.sourceToken ? "正在核对源码更新 " : "正在下载并校验 Courier ") + job.version);
        maintenance.upgrade(job.version, () => !closed && store.authorized(job.pin) && !blocker(), (text, committed) => {
          restarting = maintaining = !!committed;
          state(text);
        }, job.sourceToken);
      }
    } catch (error) {
      maintaining = restarting = false;
      state("维护未执行，请检查电脑状态。");
      throw error;
    }
  }
  const reasons = new Map<string, string>();
  const sendLanes = (socket: WebSocket) => {
    const owner = clients.get(socket)?.pin;
    if (!owner || !allowed(socket) || !streams.has(socket)) return;
    emit(socket, { type: "outbox", lanes: outbox.list().filter(l => l.owner === owner)
      .map(lane => ({ target: lane.target, session: lane.session, version: lane.version, title: lane.title,
        items: lane.items, heldSteer: lane.heldSteer, reason: lane.heldSteer
          ? steering.has(scopeOf(lane.target, lane.session)) ? "正在确认追加…" : steerHoldReason(lane)
          : reasons.get(lane.version) ?? "" })) });
  };
  const lanesChanged = () => {
    const activeVersions = new Set(outbox.list().map(l => l.version));
    for (const key of reasons.keys()) if (!activeVersions.has(key)) reasons.delete(key);
    for (const socket of clients.keys()) sendLanes(socket);
  };
  const explain = (lane: Lane, reason: string) => {
    if (lane !== outbox.get(lane.target,lane.session) || reasons.get(lane.version) === reason) return;
    reasons.set(lane.version, reason);
    lanesChanged();
  };
  const viewMessage = (view: View) => ({ type: "view", view: { ...view, state: viewState(view),
    ...(view.target === "codex:local" ? { canSteer: !!(view.busy && view.turnId && !view.codexApproval && !view.question &&
      !view.questionHidden && !view.readOnly && (view.stop || view.canSteer)) } : {}) } });
  // A device owns its browsing position. Writers remain exclusive per real
  // session, regardless of how many phones are reading the same conversation.
  type Browser = {
    codex: LocalCodex | undefined;
    views: Map<string, View>;
    restored: Set<string>;
    archive: Map<string, string>;
  };
  const browsers = new Map<string, Browser>();
  const selectionLock = (pin: string | undefined, target: string) => JSON.stringify(["browse",pin,target]);
  const browse = (pin: string) => {
    let browser = browsers.get(pin);
    if (!browser) {
      browser = {codex:local?.fork(), views:new Map(), restored:new Set(), archive:new Map()};
      browsers.set(pin, browser);
    }
    return browser;
  };
  function toDevice(pin: string, message: object) {
    for (const [socket, owner] of clients) if (pin === owner.pin && allowed(socket)) emit(socket, message);
  }
  function show(pin: string, b: Browser, view: View, force = false) {
    if (closed || browsers.get(pin) !== b) return;
    const project = native.get(view.target)?.project;
    if (project) view = { ...view, workspace: "cursor:" + sha(project) };
    // Older phones render the active Cursor view instead of the waiting task.
    const pending = running.get(scopeOf(view.target, view.session));
    // A concurrent refresh can see the writer between resume and turn/start.
    // Keep the original view until we have an actual receipt for this turn.
    if (view.target === "codex:local" && pending?.awaitingReceipt && view.busy && !view.turnId) return;
    if (project && view.turnId && !view.question && !view.readOnly && !view.minimized) {
      const recovered = [...cursorWatch.values()].find(t => t.status === "question" &&
        t.target === view.target && t.session === view.session && t.turnId === view.turnId);
      if (pending?.cursorApproval || recovered?.cursorApproval) {
        view = cursorApprovalView(view, pending?.cursorApproval ? pending : recovered!);
      } else if (recovered || (pending?.status === "question" && pending.turnId === view.turnId && pending.liveForm)) {
        // The database can restore the wording, never the desktop button handles.
        view = { ...view, busy: true, stop: false, submit: false, freeform: false, choices: [],
          questionHint: (recovered ?? pending!).text + "\n\n" + (view.questionHint || "暂时没连上这份问卷的选项，正在重新读取。") };
      }
    }
    if (pending?.waitingForDesktop && pending.revision === view.revision && !view.readOnly &&
        !view.question && !view.questionHidden && !view.questionHint) {
      view = { ...view, questionHint: pending.text };
    }
    // The phone normally renders the desktop view, not the task log. Surface
    // the receipt in its hint area without inserting a fake assistant message.
    if ((view.target === "codex:local" || native.has(view.target)) &&
        !view.readOnly && !view.question && !view.questionHidden && !view.questionHint &&
        !view.text.trim() && !view.images?.length && !view.failed && !view.stopped) {
      const task = running.get(scopeOf(view.target, view.session)) ??
        queued.get(scopeOf(view.target,view.session));
      if (task && !task.awaitingReceipt && task.status !== "queued" &&
          (task.turnId ? task.turnId === view.turnId : task.revision === view.revision && task.prompt === view.prompt)) {
        view = { ...view, questionHint: awaitingReply(view.target === "codex:local" ? "Codex" : "Cursor") };
      } else if (!task && !view.busy && view.turnId) {
        // A different chat can finish while this tab is away. Only use the exact
        // turn's answer, and never promote legacy empty-result notices to replies.
        const saved = store.completedTurn(view.target, view.session, view.turnId);
        if (saved && (saved.text.trim() || saved.images?.length) &&
            !["本轮没有返回正文，请查看桌面 Codex。", "本轮没有返回正文，请查看 Codex。", "Cursor 本轮没有返回正文。"].includes(saved.text)) {
          view = { ...view, text: saved.text, ...(saved.images?.length ? { images: saved.images } : {}) };
        }
      }
    }
    const old = b.views.get(view.target);
    // A poll can race the send watcher during an Agents redraw. Do not
    // replace a good conversation with an editor-only frame (its title
    // can even be the new prompt). The watcher bounds this wait and still
    // validates the real tab. Minimize, approvals and real switches pass.
    if (view.readOnly && !view.session && !view.minimized && old?.session && !old.readOnly &&
        !old.question && !old.questionHidden && !old.cursorApproval && native.get(view.target)?.info.agentWindow &&
        running.has(scopeOf(view.target, old.session))) return;
    if (!force && JSON.stringify(old) === JSON.stringify(view)) return;
    b.views.set(view.target, view);
    toDevice(pin, viewMessage(view));
    if (view.target === "codex:local" && !view.readOnly && !view.busy && !view.question &&
        !view.questionHidden && (view.session || view.projectKey) &&
        (!old || old.session !== view.session || old.projectKey !== view.projectKey || old.busy))
      b.codex?.rpc.prepareWriter?.();
    if ((view.cursorApproval || view.codexApproval) && old?.revision !== view.revision &&
        [...clients].some(([socket, owner]) => owner.pin === pin && allowed(socket) && socket.readyState === WebSocket.OPEN))
      logger.info((view.codexApproval ? "Codex" : "Cursor") + " approval notice sent to paired mobile connection");
    if (view.target === "codex:local" && !view.question && !view.questionHidden && !view.busy &&
        view.turnId && !view.readOnly && old?.revision !== view.revision)
      resolveQuestions(view.target, view.session, view.turnId);
  }
  async function refreshDevice(pin: string, b: Browser, target: string, force: boolean) {
    const before = b.views.get(target);
    const reader = b.codex;
    const isCodex = reader?.info.target === target;
    try {
      if (!b.restored.has(target)) {
        const key = store.selection(pin, target);
        if (key && reader && isCodex) {
          await reader.locateSession(key,true);
          try { await reader.select(key); }
          catch {
            store.select(pin, target);
            toDevice(pin, {type:"notice", text:"上次会话或项目已不可用，请重新选择。"});
          }
        } else if (key && native.has(target)) b.archive.set(target, key);
        b.restored.add(target);
      }
      if (reader && isCodex) {
        const selected = reader.selectedSession;
        const agent = writers.get(selected ?? "") ?? reader;
        let next = await agent.view(force);
        if (agent === reader && next.busy && next.turnId && next.session === selected &&
            !next.readOnly && !next.codexApproval && !next.question && !next.questionHidden &&
            await reader.rpc.shared.canSteer(next.session, next.turnId)) {
          // Streaming text changes the reader's revision on every update. Bind
          // drafts to this writable turn, never to a transient partial answer.
          next = { ...next, canSteer: true, revision: sha(JSON.stringify(["steer", selected, next.turnId])) };
        }
        if (selected && next.session === selected && !next.busy && agent === reader)
          void checkReceipts(reader,next).catch(()=>undefined);
        if (reader.selectedSession === selected && (writers.get(selected ?? "") ?? reader) === agent &&
            b.views.get(target) === before) show(pin, b, next, force);
      } else {
        const id = b.archive.get(target);
        if (id) {
          const archived = await native.get(target)?.archived(id);
          if (b.archive.get(target) !== id) return;
          if (archived) { show(pin, b, archived, force); return; }
          b.archive.delete(target);
          store.select(pin, target);
        }
        if (views.has(target)) show(pin, b, views.get(target)!, force);
      }
    } catch {
      if (b.views.get(target) === before) {
        b.views.delete(target);
        toDevice(pin, { type:"unavailable", target });
      }
    }
  }
  const publishView = (view: View, force = false) => {
    if (closed || (!force && JSON.stringify(views.get(view.target)) === JSON.stringify(view))) return;
    views.set(view.target, view);
    for (const [pin, b] of browsers)
      if (!b.archive.has(view.target) && b.restored.has(view.target)) show(pin, b, view, force);
  };
  const snapshot = (socket: WebSocket) => {
    emit(socket, { type: "windows", windows });
    // Only a new successful probe can grant write access after reconnecting.
  };
  // Give slow links time to drain instead of repeatedly tripping the live stream's buffer limit.
  const replay = async (socket: WebSocket, after: number) => {
    const { high, ids, rows } = store.changes(after);
    let paused = false;
    for (const { task, seq } of rows) {
      while (socket.bufferedAmount > 1024 * 1024) {
        if (socket.readyState !== WebSocket.OPEN || !allowed(socket)) return;
        paused = true;
        await delay(50);
      }
      if (socket.readyState !== WebSocket.OPEN || !allowed(socket)) return;
      // Live updates during a pause have already been sent by broadcast().
      if (paused && !store.isCurrent(task.id,seq)) continue;
      emit(socket, { type: "task", task: { ...task, queue: undefined }, seq, replay: true });
    }
    if (allowed(socket)) emit(socket, { type: "synced", seq: high, ids });
  };
  let recoverUntil = 0;
  const checking = new Set<string>();
  const checked = new Map<string,number>();
  async function checkReceipts(agent: NativeCursor | LocalCodex, view: View, force = false) {
    const {target,session} = view;
    const key = scopeOf(target,session);
    if (!session || view.busy || view.readOnly || checking.has(key) || running.has(key) ||
        (!force && Date.now() < (checked.get(key) ?? 0))) return 0;
    if (checked.size >= 256) checked.delete(checked.keys().next().value!);
    checked.set(key,Date.now()+8000);
    checking.add(key);
    let found = 0;
    try {
      for (const task of store.pendingReceipts(target,session)) {
        if (closed || running.has(key)) break;
        const result = await agent.reconcileReceipt(task,view).catch(()=>undefined);
        if (closed || running.has(key) || !result || !store.canRecover(task,result)) continue;
        if (agent instanceof NativeCursor && (native.get(target)!==agent ||
            views.get(target)?.turnId !== view.turnId || views.get(target)?.session !== session)) break;
        save(result,true);
        found++;
      }
    } finally { checking.delete(key); }
    return found;
  }

  const refresh = async (force = false) => {
    if (!plan && !clients.size && !outbox.list().length && Date.now() > recoverUntil) return;
    if (polling) { forcePending ||= force; return; }
    polling = true;
    const pending = plan;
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
            if (!native.has(w.target)) {
              const cursor = access.window(w, () => store.lastCompleted(w.target));
              if (w.agentWindow) cursor.useSessionStore(store);
              if (w.agentWindow) cursor.receiptBinding = (task,turn) => store.sync.binding(task,turn);
              if (w.agentWindow) cursor.receiptTask = (session,tracking) =>
                (tracking ? running.get(scopeOf(w.target,session)) : undefined) ??
                store.cursorReceipt(w.target,session);
              cursor.activeTask = (session, turnId) => {
                const task = running.get(scopeOf(w.target, session));
                if (task?.turnId === turnId) return task;
                return [...cursorWatch.values()].find(t => t.target === w.target && t.session === session && t.turnId === turnId);
              };
              cursor.onView = next => {
                if (native.get(w.target) !== cursor) return;
                const task = running.get(scopeOf(next.target, next.session));
                if (task) recordView(task, next);
                publishView(next);
              };
              native.set(w.target, cursor);
            }
          }
        } else windows = debug;
        if (local) windows.push(local.info);
        scanned = Date.now();
        for (const b of browsers.values()) for (const id of b.restored)
          if (!windows.some(w => w.target === id)) {
            b.restored.delete(id); b.views.delete(id); b.archive.delete(id);
          }
        for (const id of views.keys()) if (!windows.some(w => w.target === id)) views.delete(id);
        for (const id of archives.keys()) if (!windows.some(w => w.title === id)) archives.delete(id);
        broadcast({ type: "windows", windows });
      }
      await Promise.all(windows.map(async ({ target }) => {
        if (switchingAgents.has(target)) return;
        if (target !== local?.info.target) {
          const prior = views.get(target);
          try {
            const snapshot = await resolve(target).view(force);
            const view = local ? await local.desktopQueue(snapshot, force) : snapshot;
            if (switchingAgents.has(target)) return;
            if (views.get(target) === prior) {
              views.set(target, view);
              const agent = native.get(target);
              if (agent && view.turnId && view.turnId === prior?.turnId && view.session === prior.session &&
                  !prior.busy && view.text === prior.text && !view.busy)
                void checkReceipts(agent,view).catch(()=>undefined);
            }
          } catch {
            if (switchingAgents.has(target)) return;
            if (views.get(target) === prior) {
              views.delete(target);
              for (const [pin,b] of browsers) if (!b.archive.has(target)) {
                b.views.delete(target);
                toDevice(pin,{type:"unavailable",target});
              }
            }
          }
        }
        await Promise.all([...browsers].map(([pin,b]) => refreshDevice(pin,b,target,force)));
      }));
      if (pending && pending === plan && !closed) {
        if (!store.authorized(pending.pin)) {
          clearPlan();
          state("已取消维护，设备授权已撤销。");
        } else {
          const available = windows.every(w => w.target === local?.info.target
            ? browsers.get(pending.pin)?.views.has(w.target) : views.has(w.target));
          const wait = blocker() || (!available ? "等待窗口状态同步" : "");
          if (planWait !== wait) { planWait = wait; state(maintenanceText); }
          if (wait) pending.checks = 0;
          else if (++pending.checks >= 2) {
            clearPlan();
            await maintain(pending);
          }
        }
      }
    } catch (error) {
      if (pending) pending.checks = 0;
      throw error;
    } finally {
      polling = false;
      if (forcePending && !closed) {
        forcePending = false;
        void refresh(true).catch(() => logger.warn("手机窗口刷新失败"));
      }
    }
  };
  const save = (task: Task, preserveTime = false) => {
    if (closed) return;
    if (task.status === "done" && !task.artifacts && task.text) {
      const expected = task.text;
      void taskFiles(store.dir, expected, task.startedAt ?? task.at).then(files => {
        if (!files.length || closed) return;
        const current = store.task(task.id);
        if (current?.status === "done" && current.text === expected) save({ ...current, artifacts: files },true);
      }).catch(() => undefined);
    }
    if (!preserveTime) task.at = Date.now();
    if (task.provisional || task.failure === "unconfirmed" || draftReceipt(task) ||
        (task.status === "interrupted" && !task.detached && hasAgentBinding(task))) recoverUntil = Date.now()+60000;
    // Only the first verified client receipt, never the phone's enqueue
    // request, a replay, or a local "sending" event. No message data in logs.
    const client = task.target === "codex:local" ? "Codex" : native.has(task.target) ? "Cursor" : undefined;
    const confirmed = client && !preserveTime && !task.confirmedAt && task.submittedAt &&
      task.awaitingReceipt === false && (task.status === "running" || task.status === "question" ||
        (task.turnId && (task.status === "tracking" || task.status === "done")));
    if (confirmed) task.confirmedAt = task.at;
    const seq = store.save(task, native.get(task.target)?.binding?.(task));
    broadcast({ type: "task", seq, task: { ...task, queue: undefined } });
    if (confirmed && task.startedAt && task.submittedAt) logger.info({ client,
      prepareMs: task.submittedAt - task.startedAt, receiptMs: task.at - task.submittedAt,
      totalMs: Date.now() - task.startedAt }, "手机消息已获客户端确认");
  };
  const resolveQuestions = (target: string, session: string, turnId?: string) => {
    for (const prior of store.pendingQuestions(target, session)) {
      if (prior.queue || prior.liveForm || (turnId && prior.turnId && prior.turnId !== turnId)) continue;
      save({ ...prior, status: "done" });
    }
  };
  // Follow desktop-owned tasks independently of the phone's selected conversation.
  function follow(task: Task, fresh = false) {
    if (!local || !task.queue || closed) return;
    const scope = scopeOf(task.target,task.session);
    queued.set(scope, task);
    // Only accelerate the first match after a successful enqueue. Restored
    // queues and long-running turns keep the normal background cadence.
    const probes = fresh && !task.queue.turn ? [0, 150, 350, 700, 1200] : [];
    const selected = (b: Browser) => b.codex?.selectedSession === task.session;
    const refreshSelected = () => {
      for (const [pin, b] of browsers) if (selected(b))
        void refreshDevice(pin, b, task.target, true).catch(() => undefined);
    };
    const check = async () => {
      if (closed || queued.get(scope) !== task) return;
      const next = await local.follow(task, id => {
        if (closed || queued.get(scope) !== task || !task.queue || task.queue.turn) return;
        task.turnId = id;
        task.queue.turn = id;
        task.status = "tracking";
        task.awaitingReceipt = false;
        task.text = awaitingReply("Codex");
        save(task);
        refreshSelected();
      }).catch(() => {
        // Keep the pinned ID and retry. A transient reader failure cannot
        // authorize submitting the next draft.
        return undefined;
      });
      if (closed || queued.get(scope) !== task) return;
      if (next) {
        queued.delete(scope);
        // The poll may have started before a concurrent steer was acknowledged.
        if (task.steers && task.turnId === next.turnId) {
          next.steers = task.steers;
          if (task.steerOffsets) next.steerOffsets = task.steerOffsets;
        }
        save(next);
        if (!next.queue) {
          reservations.get(task.session)?.();
          reservations.delete(task.session);
        }
        follow(next);
        if (!next.queue || task.status !== next.status) refreshSelected();
      } else {
        const probe = !task.queue?.turn ? probes.shift() : undefined;
        const visible = clients.size && [...browsers.values()].some(selected);
        setTimeout(check, probe ?? (visible ? 1500 : 3000)).unref();
      }
    };
    setTimeout(check, probes.shift() ?? 1500).unref();
  }
  const controls = new Set<string>();
  async function dispatch(socket: WebSocket, pin: string, msg: z.infer<typeof command>) {
    if (msg.type !== "control" && msg.type !== "codexReview" && msg.type !== "cursorReview")
      return handleCommand(socket,pin,msg);
    const session = msg.type === "control" ? browsers.get(pin)?.views.get(msg.target)?.session : msg.session;
    const key = scopeOf(msg.target,session ?? "");
    if (controls.has(key) || steering.has(key)) throw new Error("该会话的操作正在确认，请稍后核对。");
    controls.add(key);
    try { await handleCommand(socket,pin,msg); }
    finally {
      controls.delete(key);
      if (!closed) void refresh(true).catch(()=>undefined);
    }
  }
  async function handleCommand(socket: WebSocket, pin: string, msg: z.infer<typeof command>) {
    if (msg.type === "pair") return;
    if (restarting && ["moveQueue","send", "steer", "queueSteer", "launch", "control", "switch", "file", "outbox","tracking"].includes(msg.type))
      throw new Error("服务正在重启，请等待电脑重新上线。");
    if (msg.type === "file") {
      if (msg.op === "preview") {
        const key = msg.key ?? "";
        const data = await store.images.preview(key, !!msg.detail, () => sharedImage(store.dir, key));
        if (allowed(socket)) emit(socket, { type: "file", id: msg.id, op: msg.op, data });
        return;
      }
      const channel = files.get(socket) ?? new MobileFiles(store.dir);
      files.set(socket, channel);
      const result = msg.transfer ? await transfers.handle(pin,msg) : await channel.handle(msg);
      if (allowed(socket)) emit(socket, { type: "file", id: msg.id, op: msg.op, ...result });
      return;
    }
    if (msg.type === "forget") { store.revoke(pin); outbox.revoke(pin); socket.close(4003, "revoked"); return; }
    if (msg.type === "ping") return emit(socket, { type: "pong" });
    if (msg.type === "reading") {
      store.saveReading(pin, msg.rows);
      return;
    }
    if (msg.type === "usage") {
      const { id, target } = msg;
      // Don't assume a separate debug window is signed into the local Codex account.
      const window = windows.find(w => w.target === target);
      const rows = window && target === local?.info.target ? await usage?.get() :
        window?.ide === "cursor" ? await (native.get(target) ?? desktop(target)).usage?.().catch(() => []) : [];
      if (!closed && allowed(socket)) emit(socket, { type: "usageResult", id, target,
        rows: windows.some(w => w.target === target) ? rows ?? [] : [] });
      return;
    }
    if (msg.type === "refresh") { await refresh(true); return; }
    if (msg.type === "sourceUpdateCheck") {
      if (!maintenance?.checkSource || !maintenance.upgrade || maintaining || restarting || plan)
        throw new Error("当前无法检查源码更新。");
      sourceChecks.delete(socket);
      const preview = await maintenance.checkSource();
      if (closed || !allowed(socket)) return;
      if (preview.sourceToken && preview.version)
        sourceChecks.set(socket, { token:preview.sourceToken, version:preview.version });
      return emit(socket, { type:"maintenanceResult", id:msg.id, ...preview });
    }
    if (msg.type === "maintenance") {
      if (!maintenance || maintaining || restarting) throw new Error("服务维护不可用或正在执行。");
      if (msg.action === "cancel") {
        if (!plan || plan.pin !== pin) throw new Error("没有本机可取消的预约。");
        clearPlan();
        state("已取消预约");
      } else {
        if (plan) throw new Error("已有维护预约，请先取消。");
        if (msg.action === "upgrade" && (!maintenance.upgrade || !msg.version))
          throw new Error("该安装未启用远程升级。");
        if (msg.action === "upgrade" && maintenance.checkSource) {
          const checked = sourceChecks.get(socket);
          if (!checked || checked.token !== msg.sourceToken || checked.version !== msg.version)
            throw new Error("源码版本未经确认或连接已变化，请重新检查更新。");
          sourceChecks.delete(socket);
        } else if (msg.sourceToken) throw new Error("更新方式不匹配，请重新检查。");
        const job = { pin, action:msg.action, version:msg.version, sourceToken:msg.sourceToken, checks:0 };
        if (msg.idle) {
          browse(pin);
          plan = job;
          lastAction = job.action;
          planWait = blocker();
          state(msg.action === "restart" ? "空闲后重启服务" : "空闲后更新至 " + msg.version);
        } else await maintain(job);
      }
      return emit(socket, { type:"maintenanceResult", id:msg.id, text:maintenanceText });
    }
    if (msg.type === "moveQueue") {
      const lane = outbox.get(msg.target,msg.session);
      const view = await native.get(msg.destination)?.view();
      if (!lane || !view || view.target !== msg.destination || view.session !== msg.chat || view.revision !== msg.revision ||
          lane.owner !== pin || !lane.target.startsWith("cursor:uia-") || active.has(msg.destination) ||
          running.has(scopeOf(msg.destination,msg.chat)) || queued.has(scopeOf(msg.destination,msg.chat)) ||
          !allowed(socket) || closed || maintaining || restarting || windows.some(w => w.target === msg.target) ||
          !windows.some(w => w.target === msg.destination) || !movable(lane))
        throw new Error("窗口或会话已变化，请重新核对。");
      outbox.rebind(lane,pin,msg.version,view);
      lanesChanged();
      return emit(socket, { type:"outboxResult", id:msg.id });
    }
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
    if (msg.type === "receipts") {
      const rows = [...new Set(msg.ids)].map(id => {
        const steer = store.receipt("steer:" + pin + ":" + id);
        return { id, accepted: !!outbox.receipt(pin, id) || (steer ? steer !== "pending" : store.accepted(id)) };
      });
      return emit(socket, { type: "receipts", rows });
    }
    if (msg.type === "receipt" && outbox.receipt(pin, msg.id))
      return emit(socket, { type: "receipt", id: msg.id, accepted: true });
    if (msg.type === "outbox" && msg.op === "add" && outbox.replay(pin, msg))
      return emit(socket, { type: "outboxResult", id: msg.id });
    // A steer has its own receipt, never a task or an outbox entry. Keep a
    // tombstone on ambiguous failures so reconnects cannot inject it twice.
    if (msg.type === "steer" || msg.type === "receipt" || msg.type === "send") {
      const state = store.receipt("steer:" + pin + ":" + msg.id);
      if (state) {
        if (msg.type === "send" || (msg.type === "steer" && state !== sha(JSON.stringify([msg.session, msg.turnId, msg.text]))))
          throw new Error("该编号已用于追加，请先核对原任务。");
        return emit(socket, { type: "receipt", id: msg.id, accepted: state !== "pending" });
      }
    }
    if (msg.type === "receipt" || msg.type === "send") {
      const existing = store.task(msg.id);
      if (existing) return emit(socket, { type: "task", task: { ...existing, queue: undefined }, replay: true });
      const accepted = store.accepted(msg.id);
      if (msg.type === "receipt" || accepted) return emit(socket, { type: "receipt", id: msg.id, accepted });
    }
    if (msg.type === "tracking") {
      const task = store.task(msg.task);
      if (!task) throw new Error("找不到任务。");
      if (msg.action === "detach") {
        const taskScope = scopeOf(task.target, task.session);
        if (queued.get(taskScope)?.id === task.id) {
          queued.delete(taskScope);
          reservations.get(task.session)?.();
          reservations.delete(task.session);
        } else if (monitors.has(task.id)) {
          monitors.get(task.id)!.abort();
          return emit(socket, { type: "trackingResult", id: msg.id });
        } else if (!cursorWatch.delete(task.id)) throw new Error("此任务当前无法解除跟踪。");
        if (task.cursorApproval || task.codexApproval) {
          delete task.cursorApproval;
          delete task.cursorProgress;
          delete task.codexApproval;
          task.liveForm = false;
          task.text = "已结束跟踪。";
        }
        delete task.queue;
        save({ ...task, status: "interrupted", detached:true });
      } else {
        const recovered = recoveryTask(task, hasAgentBinding(task));
        if (task.status !== "interrupted" || !recovered || queued.has(scopeOf(task.target,task.session)) ||
            running.has(scopeOf(task.target, task.session))) throw new Error("没有可安全恢复的轮次。");
        if (recovered.queue && local) {
          reservations.set(task.session, claimLocalTask(task));
          save(recovered);
          follow(recovered);
        } else if (recovered.cursorProject || hasAgentBinding(recovered)) {
          save(recovered);
          watchCursor(recovered);
        } else throw new Error("本机接入不可用。");
      }
      return emit(socket, {type: "trackingResult", id: msg.id});
    }
    if (msg.type === "outbox" && steering.has(scopeOf(msg.target, msg.session)))
      throw new Error("正在确认追加，请稍后再操作队列。");
    if (msg.type === "outbox" && msg.op !== "add" && msg.op !== "resume") {
      // Editing an existing draft never requires reopening the IDE. CAS is
      // scoped to both the paired phone and the original conversation.
      outbox.change(pin, { target: msg.target, session: msg.session, title: "", revision: "",
        busy: false, question: "" }, msg);
      lanesChanged();
      return emit(socket, { type: "outboxResult", id: msg.id });
    }
    if (!windows.some(w => w.target === msg.target)) throw new Error("窗口已关闭，请刷新。");
    const browser = browse(pin);
    const agent = msg.target === local?.info.target ? browser.codex! : resolve(msg.target);
    if (msg.type === "agentQueue") {
      const {target,session,id,revision,count}=msg;
      const current=()=>{
        const v=browser.views.get(target);
        if (!closed && allowed(socket) && native.get(target)===agent && !browser.archive.has(target) &&
            v?.session===session && v.revision===revision && v.agentQueue?.count===count) return v;
      };
      const view=current();
      if (!(agent instanceof NativeCursor) || !view || switchingAgents.has(target))
        throw new Error("会话已变化，请重新查看队列。");
      const agentQueue=await agent.queueDetails(view);
      if (current()?.tabKey===view.tabKey && view.tabKey)
        emit(socket,{type:"agentQueueResult",id,target,session,revision,agentQueue});
      else throw new Error("队列已变化，请重新查看。");
      return;
    }
    if (msg.type === "resync") {
      const {target,session,id} = msg;
      const current = () => !closed && allowed(socket) && browsers.get(pin) === browser &&
        browser.views.get(target)?.session === session && windows.some(w=>w.target===target);
      const stale = "当前会话已切换，请重新打开后再同步。";
      if (!current()) throw new Error(stale);
      // Reset only this socket's text bases. Keep the durable receipt journal,
      // selection, active writer and queue untouched.
      streams.get(socket)?.reset(target,session);
      if (agent instanceof LocalCodex || browser.archive.has(target)) {
        await refreshDevice(pin,browser,target,true);
      } else {
        const prior = views.get(target);
        const view = agent instanceof NativeCursor ? await agent.resync() : await agent.view();
        if (!current() || view.session !== session ||
            (agent instanceof NativeCursor && native.get(target) !== agent)) throw new Error(stale);
        if (views.get(target) === prior) views.set(target,view);
        if (views.get(target)?.session !== session) throw new Error(stale);
        await refreshDevice(pin,browser,target,true);
      }
      if (!current()) throw new Error(stale);
      const fresh = browser.views.get(target)!;
      const found = (agent instanceof NativeCursor || agent instanceof LocalCodex) && !browser.archive.has(target)
        ? await checkReceipts(agent,fresh,true).catch(()=>0) : 0;
      if (!current()) throw new Error(stale);
      let notice = found ? "已找回 " + found + " 条回复。" : "";
      if (agent instanceof NativeCursor && agent.info.agentWindow && !browser.archive.has(target)) {
        if (!notice && (!fresh.turnId || store.unconfirmed(target,session)))
          notice = agent.receiptStatus(fresh,session);
        // Only fixed diagnostic strings and presence flags. Never log
        // prompts, titles, file paths, task identifiers or reply content.
        logger.info({hasPrompt:!!fresh.prompt,hasReply:!!fresh.text,hasTurn:!!fresh.turnId,
          busy:!!fresh.busy,notice}, "Cursor Agents 重新同步");
      }
      if (!current()) throw new Error(stale);
      sendLanes(socket);
      return emit(socket,{type:"resyncResult",id,target,session,notice});
    }
    if (msg.type === "codexReview") {
      const writer = writers.get(msg.session);
      if (!writer) throw new Error(codexApprovalNotice);
      const result = await codexReviews.handle(socket, pin, msg, writer, () => {
        if (closed || maintaining || restarting || !allowed(socket) || socket.readyState !== WebSocket.OPEN ||
            writers.get(msg.session) !== writer || browser.codex?.selectedSession !== msg.session) return;
        const view = browser.views.get(msg.target);
        const task = running.get(scopeOf(msg.target,msg.session));
        return view && task ? {view,task} : undefined;
      });
      if (allowed(socket)) emit(socket,result);
      return;
    }
    if (msg.type === "cursorReview") {
      if (!(agent instanceof NativeCursor)) throw new Error("当前审批不支持手机处理，请在 Cursor 核对。");
      // A native Agents window can own the task, without a Courier submission.
      const live: Task = {id:"agents:" + msg.revision, target:msg.target,session:msg.session,turnId:msg.turnId,
        title:"",prompt:"",text:"",status:"question",cursorApproval:true,revision:msg.revision,at:0};
      const result = await reviews.handle(socket, pin, msg, agent, () => {
        if (closed || maintaining || restarting || !allowed(socket) || socket.readyState !== WebSocket.OPEN ||
            native.get(msg.target) !== agent || browser.archive.has(msg.target)) return;
        const view = browser.views.get(msg.target);
        const task = running.get(scopeOf(msg.target,msg.session)) ?? [...cursorWatch.values()].find(t =>
          t.target === msg.target && t.session === msg.session && t.turnId === msg.turnId && t.revision === msg.revision);
        if (agent.info.agentWindow && view?.cursorApproval) return {view,task:live};
        return view && task ? {view,task} : undefined;
      });
      if (allowed(socket)) emit(socket,result);
      if (msg.action !== "inspect") void refresh(true).catch(() => undefined);
      return;
    }
    if (msg.type === "sessions") {
      // The Android picker accepts incremental lists. Ticketed requests
      // (search, IM-style lookups) must receive only one complete result.
      const {rows:sessions,incomplete} = agent instanceof NativeCursor
        ? await agent.sessionList(msg.id || msg.known ? undefined : rows=>{
            if (allowed(socket) && native.get(msg.target)===agent && !browser.archive.has(msg.target))
              emit(socket,{type:"sessions",target:msg.target,request:msg.request,rows,partial:true});
          }, msg.refresh)
        : {rows:agent instanceof LocalCodex && msg.request
          ? await agent.pickerSessions(!!msg.refresh || !msg.known) : await agent.sessions(),incomplete:false};
      if (agent instanceof NativeCursor && native.get(msg.target)!==agent) throw new Error("窗口已变化，请刷新会话。");
      const archive = browser.archive.get(msg.target);
      const rows = archive ? [
        { key:"live", title:"返回当前 Cursor 窗口", project:"Cursor", selected:false },
        ...sessions.filter(row=>row.key.startsWith("history:")).map(row=>({...row,selected:row.key==="history:"+archive}))
      ] : sessions;
      if (!allowed(socket)) return;
      const partial = incomplete;
      if (msg.delta && msg.request && !msg.id) {
        const index=indexes.get(socket) ?? new SessionIndex();
        indexes.set(socket,index);
        for (const frame of index.frames(msg.target,rows,partial,msg.known)) {
          while (socket.bufferedAmount>1024*1024 && socket.readyState===WebSocket.OPEN && allowed(socket)) await delay(50);
          if (socket.readyState!==WebSocket.OPEN || !allowed(socket)) return;
          emit(socket,{type:"sessions",request:msg.request,target:msg.target,...frame});
        }
        return;
      }
      const version = msg.request && !partial ? sha(JSON.stringify(rows)) : undefined;
      const unchanged = !!version && version === msg.known;
      emit(socket, { type:"sessions", id:msg.id, request:msg.request, target:msg.target,
        ...(unchanged ? {unchanged:true} : {rows}), version, incomplete:partial });
      return;
    }
    if (msg.type === "history") {
      const sameSession = () => browser.views.get(msg.target)?.session === msg.session;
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
      const result = page ?? taskHistory(store.history(), msg.target, msg.session, msg.cursor);
      if (msg.versioned) {
        const delta = store.sync.page(msg.target,msg.session,result,msg.version,msg.known,msg.cursor);
        return emit(socket, {type:"history",id:msg.id,target:msg.target,session:msg.session,
          source:result.source,next:result.next,...delta,...(msg.audit ? {rows:[],count:result.rows.length} : {})});
      }
      // The complete ordered list still describes the page boundary. Only omit
      // payloads the caller already holds, after the normal session checks.
      const known = !msg.cursor && msg.known;
      const rows = known ? result.rows.map(row => {
        const stamp = sha(JSON.stringify([result.source, row]));
        return known.includes(stamp) ? { reuse: stamp } : { ...row, stamp };
      }) : result.rows;
      return emit(socket, { type: "history", id: msg.id, target: msg.target, session: msg.session,
        source: result.source, next: result.next, rows });
    }
    const view = browser.views.get(msg.target);
    if (msg.type === "outbox") {
      if (!view || view.session !== msg.session || (msg.op === "resume" && view.revision !== msg.revision))
        throw new Error("请核对当前会话后再操作。");
      if (view.codexApproval) throw new Error(codexApprovalNotice);
      const scope = scopeOf(view.target, view.session);
      const task = running.get(scope) ?? queued.get(scope);
      if (!task && !view.busy && !view.question && view.revision !== msg.revision)
        throw new Error("当前轮次已经变化，请核对后再加入队列。");
      outbox.change(pin, view, msg, task);
      lanesChanged();
      return emit(socket, { type: "outboxResult", id: msg.id });
    }
    if (!view || view.revision !== msg.revision) throw new Error("会话已更新，请刷新后重试。");
    if (view.codexApproval && msg.type !== "switch") throw new Error(codexApprovalNotice);
    if (msg.type === "steer" || msg.type === "queueSteer") {
      if (controls.has(scopeOf(msg.target,msg.session))) throw new Error("该会话的操作正在确认。");
      const writer = writers.get(msg.session);
      const scope = scopeOf(msg.target, msg.session);
      const task = writer ? running.get(scope) : queued.get(scope);
      const selected = () => allowed(socket) && browser.views.get(msg.target)?.revision === msg.revision &&
        !active.has(selectionLock(pin, msg.target)) && writers.get(msg.session) === writer;
      if (!(agent instanceof LocalCodex) || agent.selectedSession !== msg.session ||
          view.session !== msg.session || view.turnId !== msg.turnId ||
          !view.busy || view.readOnly || view.question || view.questionHidden || !selected() ||
          (writer ? !view.stop || task?.turnId !== msg.turnId : !view.canSteer))
        throw new Error("当前任务无法追加，请核对会话和轮次。");
      if (steering.has(scope)) throw new Error("上一条追加指令仍在确认中。");
      const entry = msg.type === "queueSteer" ? outbox.steerItem(pin, msg) : undefined;
      const text = msg.type === "steer" ? msg.text : entry!.item.text;
      const policy = TextSecurityGuard.evaluatePrompt(text);
      if (!policy.allowed) throw new Error(policy.reason);
      if (store.accepted(msg.id)) throw new Error("该编号已用于其他任务。");
      const key = "steer:" + pin + ":" + msg.id;
      if (entry && store.receipt(key)) throw new Error("追加请求已处理，请核对原任务。");
      const position = Math.min(msg.position ?? view.text.length, view.text.length);
      store.markReceipt(key, "pending");
      let held: Lane | undefined;
      const beforeSend = () => {
        if (closed || restarting || !selected() || socket.readyState !== WebSocket.OPEN)
          throw new Error("连接或会话已变化，未追加。");
        if (entry) held = outbox.holdSteer(entry.lane, entry.item, { id: msg.id, turn: msg.turnId, position });
      };
      steering.add(scope);
      try {
        if (writer) await writer.steer(msg.session, msg.turnId, text, msg.id, beforeSend);
        else {
          const fresh = await agent.view(true);
          if (fresh.session !== msg.session || fresh.turnId !== msg.turnId || !fresh.busy ||
              fresh.readOnly || fresh.codexApproval || fresh.question || fresh.questionHidden) throw new Error("任务已变化，未追加。");
          await agent.rpc.shared.steer(msg.session, msg.turnId, text, msg.id,
            () => !!selected() && agent.selectedSession === msg.session && !closed, beforeSend);
        }
        store.markReceipt(key, sha(JSON.stringify([msg.session, msg.turnId, text])));
        if (held) outbox.finishSteer(held);
      } finally {
        steering.delete(scope);
        if (held) lanesChanged();
      }
      const current = running.get(scope) ?? queued.get(scope);
      const original = task && (current?.id === task.id ? current : store.task(task.id));
      if (original?.turnId === msg.turnId) recordSteer(original, text, position);
      if (entry) return emit(socket, { type: "outboxResult", id: msg.id });
      return toDevice(pin, { type: "receipt", id: msg.id, accepted: true });
    }
    if (msg.type === "control") {
      if (view.cursorApproval) throw new Error(approvalNotice);
      if (msg.group !== undefined && (!(agent instanceof NativeCursor) || msg.index !== -3 ||
          !view.freeformGroups?.includes(msg.group))) throw new Error("请核对当前提问和题号。");
      if ((msg.index === -3) !== !!msg.reply) throw new Error("请核对回答内容。");
      if (msg.reply && !TextSecurityGuard.evaluatePrompt(msg.reply).allowed) throw new Error("回答被安全策略拦截。");
      if (browser.archive.has(msg.target)) throw new Error("历史记录仅供查看。");
      const owner = agent instanceof LocalCodex ? writers.get(view.session) ?? agent : agent;
      const notice = owner instanceof NativeCursor
        ? await owner.control(msg.revision, msg.index, msg.reply, msg.group)
        : await owner.control(msg.revision, msg.index, msg.reply);
      if (agent instanceof NativeCursor) {
        // Publish the new revision before unlocking the next choice on the phone.
        // A failed refresh must not turn a completed action into a retry.
        await agent.view().then(next=>publishView(next,true)).catch(()=>undefined);
      }
      if (msg.id) emit(socket, { type: "controlResult", id: msg.id, ok: true });
      if (notice) emit(socket, { type: "notice", text: notice });
      if (!(agent instanceof NativeCursor)) await refresh(true);
      return;
    }
    if (msg.type === "switch") {
      const switched = () => {
        const next = browser.views.get(msg.target);
        if (!next || browsers.get(pin)!==browser) throw new Error("尚未确认目标会话，请刷新。");
        if (msg.id && allowed(socket)) emit(socket, { type: "switchResult", id: msg.id, target: msg.target,
          session: next.session, projectKey: next.projectKey ?? "", pickerKey: next.pickerKey ?? "" });
      };
      // Switching Codex's local reader changes only this phone. Keep a
      // per-phone lock for selection and for the initial new-thread handoff.
      const switchKey = agent instanceof LocalCodex ? selectionLock(pin,msg.target) : msg.target;
      if (active.has(switchKey)) throw new Error("该窗口仍有操作执行中。");
      if (agent instanceof NativeCursor) {
        const archive = msg.key?.startsWith("history:") ? msg.key.slice(8) : "";
        if (archive || msg.key === "live") {
          const next = archive ? await agent.archived(archive) : await agent.view();
          if (!next || browser.views.get(msg.target)?.revision !== msg.revision || !allowed(socket))
            throw new Error("记录已变化，请重新选择。");
          if (archive) browser.archive.set(msg.target, archive);
          else browser.archive.delete(msg.target);
          store.select(pin, msg.target, archive);
          show(pin, browser, next, true);
          return switched();
        }
        if (browser.archive.has(msg.target)) throw new Error("请先返回当前 Cursor 窗口。");
      }
      const release = agent instanceof NativeCursor ? claimLocalTask(view) : undefined;
      active.add(switchKey);
      try {
        if (msg.key && (agent instanceof LocalCodex || agent instanceof NativeCursor && agent.info.agentWindow)) {
          await agent.locateSession(msg.key);
          if (closed || restarting || !allowed(socket) || socket.readyState !== WebSocket.OPEN ||
              browsers.get(pin) !== browser || browser.views.get(msg.target)?.revision !== msg.revision ||
              (agent instanceof NativeCursor && native.get(msg.target) !== agent))
            throw new Error("会话已变化，请重新打开。");
        }
        // Switching a native tab changes one known window. Publish that
        // verified view before the acknowledgement, even during discovery.
        if (agent instanceof NativeCursor) {
          switchingAgents.add(msg.target);
          try {
            await agent.switch(msg.revision,msg.key,next=>{
              if (native.get(msg.target)!==agent) throw new Error("窗口已变化，请重新选择。");
              publishView(next,true);
            });
          } finally { switchingAgents.delete(msg.target); }
          return switched();
        }
        const text = agent instanceof LocalCodex ? await agent.select(msg.key) : await agent.switch(msg.revision, msg.key);
        if (text) emit(socket, { type: "notice", text });
        if (agent instanceof LocalCodex) {
          store.select(pin, msg.target, msg.key);
          // Use the same writer/selection checks as a normal refresh. A writer
          // may finish or publish a newer frame while the switch is in flight.
          await refreshDevice(pin, browser, msg.target, true);
        } else {
          const snapshot=await agent.view();
          publishView(local ? await local.desktopQueue(snapshot,true) : snapshot,true);
        }
        const selected=browser.views.get(msg.target);
        if (!selected || (msg.key && (selected.session || selected.projectKey)!==msg.key) ||
            (!msg.key && (agent instanceof LocalCodex ? selected.session || selected.projectKey :
              selected.busy || selected.prompt || selected.text))) throw new Error("未能确认切换结果，请刷新会话。");
      } finally { release?.(); active.delete(switchKey); }
      return switched();
    }
    if (outbox.get(view.target, view.session)) throw new Error("此会话有待发送任务，请先处理队列。");
    requireClearQueue(view);
    await execute(agent instanceof LocalCodex ? agent.fork() : agent, view, msg.id, msg.text, undefined, pin);
  }

  type Agent = ReturnType<typeof resolve>;
  async function execute(agent: Agent, view: View, id: string, prompt: string, lane?: Lane, initiator?: string) {
    const { target, revision } = view;
    let scope = scopeOf(target, view.session);
    const browseKey = agent instanceof LocalCodex ? selectionLock(initiator,target) : target;
    const key = agent instanceof LocalCodex && view.session ? scope : browseKey;
    if (controls.has(scope) || active.has(key) || running.has(scope) || queued.has(scope) || (active.has(browseKey) && !lane))
      throw new Error("此会话仍有任务执行中。");
    if (view.readOnly || view.busy || view.question || view.questionHidden) throw new Error("此会话尚未就绪。");
    const policy = TextSecurityGuard.evaluatePrompt(prompt);
    if (!policy.allowed) throw new Error(policy.reason);
    if (store.accepted(id)) throw new Error("已接收此任务，请核对记录。");
    let release = agent instanceof NativeCursor || agent instanceof LocalCodex ? claimLocalTask(view) : undefined;
    const flow = new TaskFlow();
    const task: Task = { id, revision, startedAt: flow.startedAt, target, session: view.session || view.projectKey || "",
      title: view.title, prompt: TextSecurityGuard.sanitizeOutbound(prompt), text: "",
      status: "running", awaitingReceipt: true, at: Date.now(), previousTurn:view.turnId ?? "", submittedAt:0 };
    if (agent instanceof NativeCursor && agent.project) task.cursorProject = agent.project;
    const monitor = agent instanceof LocalCodex ? undefined : new AbortController();
    if (monitor) monitors.set(id, monitor);
    let submitted = false, replyTimedOut = false;
    let locked = true;
    active.add(key);
    running.set(scope, task);
    try {
      resolveQuestions(target, view.session);
      save(task);
      if (agent instanceof NativeCursor && agent.info.agentWindow) logger.info("电脑已接收手机的 Cursor Agents 任务");
      if (lane) {
        outbox.started(lane, id);
        lanesChanged();
      }
      if (agent instanceof LocalCodex) {
        if (view.session) writers.set(view.session, agent);
        const sender = lane?.owner ?? initiator;
        agent.canReviewCommand = () => !!sender && !closed && store.authorized(sender);
        agent.onUnsupportedApproval = () => {
          const owner = lane?.owner ?? initiator;
          if (owner && !closed && writers.get(task.session) === agent)
            toDevice(owner, { type: "notice", text: "本次 Codex 审批未通过，可能已超时或暂不支持手机处理。请在电脑上核对任务结果。" });
        };
        agent.onView = next => {
          if (closed || writers.get(next.session) !== agent) return;
          recordView(task, next);
          for (const [pin, b] of browsers)
            if (b.codex?.selectedSession === next.session) show(pin, b, next);
        };
      }
      try {
        const response = await agent.send(revision, prompt, {
          ...(monitor ? { signal: monitor.signal } : {}),
          ...(agent instanceof Desktop && agent.ide === "codex" && local ?
            { checkDesktopQueue: (current:View) => local.desktopQueue(current,true) } : {}),
          ...(agent instanceof NativeCursor ? {
            waitingForApproval: (session: string, turn: Transcript, hasQuestion: boolean) => {
              if (closed || !task.cursorProject || !turn.turnId || session !== task.session ||
                  (task.turnId && task.turnId !== turn.turnId)) return false;
              const pending = hasQuestion ? undefined : pendingCursorInput({ ...task, turnId: turn.turnId }, turn);
              if (pending) task.turnId = turn.turnId;
              if (syncApproval(task, pending?.kind === "approval" ? pending : undefined, "running")) return true;
              // A question may reach SQLite before the desktop exposes the
              // interactive form. Show its wording, never synthesize buttons.
              if (pending?.kind !== "question") return false;
              if (task.status !== "question" || task.text !== pending.text) {
                task.liveForm = true;
                task.awaitingReceipt = false;
                task.status = "question";
                task.text = pending.text;
                save(task);
                const current = views.get(task.target);
                if (current?.session === session && current.turnId === turn.turnId) publishView(current, true);
              }
              return true;
            },
            waitForDesktop: () => {
              const owner = lane?.owner ?? initiator;
              if (closed || !owner || !store.authorized(owner) || monitor?.signal.aborted) return false;
              if (task.status !== "queued") {
                submitted = false;
                task.status = "queued";
                task.waitingForDesktop = true;
                task.text = "消息尚未发送到 Cursor。解锁电脑或重连远程桌面后，Courier 会核对会话再发送。";
                save(task);
              }
              return true;
            }
          } : {}),
          onSubmitting: () => {
            if (agent instanceof NativeCursor && task.status === "queued") {
              delete task.waitingForDesktop;
              task.status = "running";
              task.text = "";
              task.startedAt = Date.now();
              save(task);
            }
            submitted = true;
            if (!closed) { task.submittedAt = Date.now(); save(task); }
          },
          onProgress: event => {
            const step = flow.progress(event);
            if (!step || closed || task.cursorApproval || task.codexApproval) return;
            const status = task.liveForm ? "question" : step.status;
            if (!task.awaitingReceipt && task.text === step.text && task.status === status) return;
            task.text = step.text;
            task.status = status;
            task.awaitingReceipt = false;
            save(task);
          }
        }, (session: string, title: string) => {
          if (closed) return;
          if (agent instanceof LocalCodex) {
            if (!view.session) {
              release = claimLocalTask({ target, session });
              if (initiator) {
                browsers.get(initiator)?.codex?.adopt(agent);
                store.select(initiator, target, session);
              }
              active.delete(key);
              locked = false;
            }
            writers.set(session, agent);
          }
          if (task.session === session && task.title === title) return;
          running.delete(scope);
          scope = scopeOf(target, session);
          running.set(scope, task);
          task.session = session;
          task.title = title;
          save(task);
        });
        if (closed) return;
        replyTimedOut = response.metadata?.noReply === true;
        const final = flow.finish(response, agent instanceof LocalCodex || agent instanceof NativeCursor);
        const turnId = response.metadata?.turnId;
        if (typeof turnId === "string" && turnId) task.turnId = turnId;
        task.text = final.text;
        task.status = final.status;
        if (final.status === "done" && response.metadata?.provisional === true) task.provisional = true;
        const offset = response.metadata?.finalStart;
        if (task.status === "done" && typeof offset === "number" && Number.isInteger(offset) &&
            offset >= 0 && offset < final.text.length && response.text.trim().slice(-160000) === final.text)
          task.finalStart = offset;
        if (task.status === "failed") task.failure = "execution";
        if (agent instanceof LocalCodex && (final.status === "queued" || final.status === "tracking"))
          task.queue = queueBoundary(response, prompt);
      } catch (error) {
        if (closed) return;
        const message = flow.fail(error).reply;
        if (agent instanceof NativeCursor && task.status === "queued" && monitor?.signal.aborted) {
          task.status = "stopped";
          task.text = "已取消等待，Cursor 未发送。";
        } else if (task.turnId || !task.awaitingReceipt) {
          task.status = "interrupted";
          if (task.turnId && agent instanceof LocalCodex) Object.assign(task, recoveryTask(task));
          if (!task.queue) task.text = [task.text, message].filter(Boolean).join("\n\n");
        } else {
          task.status = "failed";
          task.failure = submitted && !(error instanceof CursorNotSubmitted) ? "unconfirmed" : "delivery";
          task.text = message;
          if (task.failure === "unconfirmed" && agent instanceof NativeCursor && agent.info.agentWindow &&
              message.startsWith("尚未确认 Cursor 已接收")) {
            task.text = "电脑已收到消息，" + agent.receiptStatus(views.get(target), task.session) + "。请勿重复发送。";
          }
        }
      }
      if (task.cursorApproval && task.text === approvalNotice) task.text = "";
      delete task.cursorApproval;
      delete task.cursorProgress;
      delete task.codexApproval;
      delete task.liveForm;
      delete task.waitingForDesktop;
      task.awaitingReceipt = false;
      if (monitor?.signal.aborted && task.status==="interrupted") task.detached=true;
      if (task.queue) {
        save(task);
        if (release) reservations.set(task.session, release);
        release = undefined;
        follow(task, true);
      } else if (task.status === "interrupted" && !task.detached && task.turnId &&
          ((!replyTimedOut && task.cursorProject) || hasAgentBinding(task))) {
        if (!task.cursorProject && (task.text===missingReply("Cursor") || task.text===missingReply("Cursor",false)))
          task.text = awaitingReply("Cursor");
        task.status = "tracking";
        save(task);
        watchCursor(task);
      } else save(task);
      if (agent instanceof NativeCursor && agent.info.agentWindow) {
        const reason = task.failure === "unconfirmed" ? agent.receiptStatus(views.get(target),task.session) : undefined;
        logger.info({status:task.status,failure:task.failure,hasTurn:!!task.turnId,reason},"Cursor Agents 手机任务回执");
      }
    } finally {
      if (agent instanceof LocalCodex) {
        delete agent.onView;
        delete agent.onUnsupportedApproval;
        if (writers.get(task.session) === agent) writers.delete(task.session);
      }
      release?.();
      monitors.delete(id);
      running.delete(scope);
      if (locked) active.delete(key);
      if (!closed && clients.size && agent instanceof LocalCodex)
        void refresh(true).catch(() => undefined);
    }
  }

  function recordView(task: Task, view: View) {
    if (task.session !== view.session || !running.has(scopeOf(task.target, task.session))) return;
    if (native.get(view.target)?.info.agentWindow && task.cursorApproval && !view.cursorApproval) {
      delete task.turnId;
      delete task.cursorApproval;
      task.status="running";
      task.liveForm=false;
      task.text=view.text;
      save(task);
    }
    if (!view.turnId) {
      // A UIA-only frame can expose a message element without a transcript ID.
      // onView is called after the adapter verified the new row and pinned tab.
      if (!task.turnId && native.has(view.target)) {
        task.revision = view.revision;
        if (task.awaitingReceipt) {
          task.awaitingReceipt = false;
          task.liveForm = !!view.question;
          task.status = view.question ? "question" : "running";
          task.text = view.question || view.text || awaitingReply("Cursor");
          save(task);
        }
      }
      return;
    }
    const waiting = !!view.question || !!view.codexApproval || !!view.cursorApproval;
    if (task.turnId && task.turnId !== view.turnId) return;
    const newImages = view.images && view.images.length > (task.images?.length ?? 0);
    if (task.turnId === view.turnId && !!task.liveForm === waiting &&
        !!task.codexApproval === !!view.codexApproval && !!task.cursorApproval === !!view.cursorApproval &&
        (!(view.codexApproval || view.cursorApproval) || task.revision === view.revision) && !newImages) return;
    if (view.codexApproval || view.cursorApproval) task.revision = view.revision;
    if (view.cursorApproval) task.cursorApproval = true;
    else delete task.cursorApproval;
    if (view.codexApproval) task.codexApproval = true;
    else delete task.codexApproval;
    if (newImages && view.images) task.images = view.images;
    task.turnId = view.turnId;
    task.liveForm = waiting;
    task.status = waiting ? "question" : "running";
    task.awaitingReceipt = false;
    task.text = view.codexApproval ? view.questionHint || codexApprovalNotice : waiting ? view.text + "\n\n" + view.question :
      view.text || awaitingReply(view.target === "codex:local" ? "Codex" : "Cursor");
    save(task);
  }

  // Keep the raw window frame in views so clearing the notice restores it.
  function syncApproval(task: Task, approval: CursorApproval | undefined, resume: "running" | "tracking") {
    if (!updateCursorApproval(task, approval, resume)) return !!approval;
    const current = views.get(task.target);
    if (current?.session === task.session && current.turnId === task.turnId) publishView(current, true);
    save(task);
    return !!approval;
  }

  function hasAgentBinding(task:Task) {
    return !task.cursorProject && task.target.startsWith("cursor:uia-") && !!task.turnId &&
      !!store.sync.binding(task.id,task.turnId);
  }

  // Read only the exact transcript/turn observed before a tab change or restart.
  function watchCursor(task: Task) {
    if (!task.turnId) return;
    const binding = !task.cursorProject && store.sync.binding(task.id,task.turnId);
    if (!task.cursorProject && !binding) return;
    const history = new CursorHistory(binding ? "" : "Courier - " + task.cursorProject + " - Cursor");
    let stableSince=0;
    const hooks=binding && task.submittedAt ? new CursorHooks(task.submittedAt) : undefined;
    cursorWatch.set(task.id, task);
    let misses = 0;
    let lostForm = 0;
    let emptySince: number | undefined;
    const poll = async () => {
      if (closed || cursorWatch.get(task.id) !== task) return;
      let pending: string | undefined;
      let approval: CursorApproval | undefined;
      const record = binding ? agentRecords.bound(task.title,binding)
        : history.list().then(rows => rows.find(r => r.id === task.session));
      const turn = await record.then(async row => {
        if (!row) return;
        let latest = await history.read(row);
        if (latest.turnId !== task.turnId) return history.findTurn(row, task.turnId!);
        if (hooks && latest.prompt===task.prompt) latest=await hooks.apply(row.id,latest);
        if (!latest.ended) {
          const live = views.get(task.target);
          if (live?.session === task.session && live.turnId === task.turnId && live.question && !live.readOnly) {
            pending = [live.question, ...live.choices].join("\n");
          } else if (!binding) {
            const input = pendingCursorInput(task, latest);
            if (input?.kind === "approval") approval = input;
            else pending = input?.text;
          }
        }
        return binding || approval || pending ? latest : cursorLiveTurn(task, latest);
      }).catch(() => undefined);
      if (closed || cursorWatch.get(task.id) !== task) return;
      if (!turn || turn.turnId !== task.turnId || (binding && turn.prompt!==task.prompt)) {
        stableSince=0;
        if (++misses >= 10) {
          cursorWatch.delete(task.id);
          syncApproval(task, undefined, "tracking");
          save({ ...task, status: "interrupted" });
          return;
        }
      } else {
        misses = 0;
        if (syncApproval(task, approval, "tracking")) {
          stableSince=0;
          lostForm = 0;
          emptySince = undefined;
          setTimeout(poll, 3000).unref();
          return;
        }
        if (pending) {
          stableSince=0;
          lostForm = 0;
          emptySince = undefined;
          if (task.status !== "question" || task.text !== pending) {
            task.status = "question";
            task.liveForm = true;
            task.text = pending;
            save(task);
          }
          setTimeout(poll, 3000).unref();
          return;
        }
        if (task.status === "question") {
          // Let a transient locked database or a tab change settle before clearing the card.
          if (!turn.ended && ++lostForm < 3) {
            setTimeout(poll, 3000).unref();
            return;
          }
          task.status = "tracking";
          task.liveForm = false;
          task.text = turn.text || awaitingReply("Cursor");
          if (!turn.ended) save(task);
        }
        // Some migrated Agents logs have no end event. Only settle actual
        // assistant text after a quiet interval, never tool summaries.
        const live=views.get(task.target);
        if (!binding || hooks?.active || turn.ended || turn.stepsOnly || turn.pendingTool || !turn.text.trim() ||
            task.text!==turn.text || (live && live.turnId===turn.turnId && live.busy)) stableSince=0;
        else stableSince ||= Date.now();
        if (turn.ended && !turn.stopped && !turn.failed && (!turn.text.trim() || turn.stepsOnly)) {
          if (emptySince === undefined) {
            emptySince = Date.now();
            task.text = awaitingReply("Cursor");
            save(task);
          } else if (Date.now() - emptySince >= (binding ? 60000 : replyGraceMs)) {
            cursorWatch.delete(task.id);
            save({ ...task, text: missingReply("Cursor"), status: "interrupted" });
            return;
          }
        } else if (turn.ended || (stableSince && Date.now()-stableSince>=15000)) {
          cursorWatch.delete(task.id);
          if (!turn.ended) task.provisional=true;
          const text = turn.text || (turn.stopped ? "任务已停止。" : "Cursor 已接收，但执行失败。");
          save({ ...task, text, status: turn.stopped ? "stopped" : turn.failed ? "failed" : "done",
            ...(turn.failed ? { failure: "execution" as const } : {}) });
          return;
        } else {
          emptySince = undefined;
          if (turn.text && turn.text !== task.text) { task.text = turn.text; save(task); }
        }
      }
      setTimeout(poll, 3000).unref();
    };
    void poll();
  }

  const nextCheck = new WeakMap<Lane, { at: number; delay: number }>();
  async function reconcile(lane: Lane, scope: string) {
    const request = lane.steerRequest;
    const item = lane.items.find(i => i.id === lane.heldSteer);
    const prior = nextCheck.get(lane);
    if (!local || lane.target !== local.info.target || !request || !item) return;
    // Back off history RPCs only. A userMessage can arrive on the active
    // writer immediately after the first history probe returned empty.
    const allowHistory = !prior || prior.at <= Date.now();
    if (!allowHistory && !writers.has(lane.session)) return;
    const key = "steer:" + lane.owner + ":" + request.id;
    const digest = sha(JSON.stringify([lane.session, request.turn, item.text]));
    probes.add(scope);
    const pause = Math.min((prior?.delay ?? 7500) * 2, 300000);
    if (allowHistory) nextCheck.set(lane, { at: Date.now() + pause, delay: pause });
    try {
      const reader = writers.get(lane.session) ?? local;
      if (store.receipt(key) !== digest && !await reader.receivedSteer(lane.session, request.turn, request.id, allowHistory)) return;
      if (closed || !store.authorized(lane.owner) || lane !== outbox.get(lane.target, lane.session)) return;
      store.markReceipt(key, digest);
      outbox.finishSteer(lane);
      lanesChanged();
      const task = running.get(scope) ?? queued.get(scope);
      if (task?.turnId === request.turn) recordSteer(task, item.text, request.position);
    } finally { probes.delete(scope); }
  }

  function recordSteer(original: Task, text: string, position: number) {
    original.steerOffsets = [...(original.steerOffsets ?? original.steers?.map(() => 0) ?? []), position];
    original.steers = [...(original.steers ?? []), TextSecurityGuard.sanitizeOutbound(text)];
    while (original.steers.length > 1 && original.steers.join("").length > 48000) {
      original.steers.shift();
      original.steerOffsets.shift();
    }
    save(original);
  }

  function movable(lane:Lane) {
    const scope = scopeOf(lane.target,lane.session);
    return !lane.heldSteer && !active.has(lane.target) && !running.has(scope) && !queued.has(scope) &&
      !probes.has(scope) && !steering.has(scope) && ![...cursorWatch.values()].some(t => t.target === lane.target);
  }
  async function drain(lane: Lane) {
    const { target, session, owner, after } = lane;
    const scope = scopeOf(target, session);
    const first = lane.items[0];
    if (!store.authorized(owner)) { outbox.revoke(owner); return; }
    if (!first || steering.has(scope) || probes.has(scope)) return;
    if (lane.heldSteer) return reconcile(lane, scope);
    if ([...cursorWatch.values()].some(t => t.target === target && t.session === session && t.cursorApproval))
      return explain(lane, "等待电脑上的 Cursor 审批");
    const previous = after ? store.task(after) : undefined;
    const cursor = native.get(target);
    if (previous?.status === "failed" && previous.failure === "unconfirmed" && cursor?.info.agentWindow)
      return explain(lane, "队列暂停 · " + cursor.receiptStatus(views.get(target),session));
    if (after && (previous?.status !== "done" || previous.recoveredReceipt)) return explain(lane, queueReason(lane,previous));
    if (running.has(scope) || queued.has(scope) || active.has(target)) return explain(lane, "等待窗口空闲");
    if (!windows.some(w => w.target === target) && target !== local?.info.target) {
      if (!target.startsWith("cursor:uia-") || !movable(lane)) return explain(lane,"等待原窗口上线");
      // Only a stable transcript UUID AND the original completed turn can authorize automatic routing.
      const candidates = [...native.values()].filter(agent => previous?.cursorProject &&
        agent.project === previous.cursorProject && !agent.info.agentWindow);
      const dest = candidates.length === 1 ? views.get(candidates[0]!.info.target) : undefined;
      if (!polling && previous && previous.target === target && previous.session === session &&
          /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(session) && dest && dest.session === session &&
          !!previous.turnId && previous.turnId === dest.turnId && !dest.failed && !dest.stopped &&
          readyForNext(lane, {...dest,target}, previous) && !outbox.get(dest.target,session)) {
        outbox.rebind(lane,owner,lane.version,dest);
        lanesChanged();
        return;
      }
      return explain(lane, "等待原窗口上线，或手动选择新的 Cursor 会话");
    }
    probes.add(scope);
    try {
      const source = resolve(target);
      if (source instanceof LocalCodex && !source.knows(session)) await source.sessions();
      const agent = source instanceof LocalCodex ? source.fork(session) : source;
      const snapshot = await agent.view(true);
      const view = local ? await local.desktopQueue(snapshot, true) : snapshot;
      if (closed || maintaining || restarting || steering.has(scope) || lane !== outbox.get(target, session) || !store.authorized(owner)) return;
      const reason = queueReason(lane, previous, view);
      if (reason) return explain(lane, reason);
      await execute(agent, view, first.id, first.text, lane);
    } finally { probes.delete(scope); }
  }

  wss.on("connection", (socket, req) => {
    socket.on("error", () => socket.terminate());
    const raw = (req.socket as TLSSocket).getPeerCertificate()?.raw;
    if (!raw || req.headers.origin) { socket.close(4003, "client certificate required"); return; }
    const pin = sha(raw);
    let timer: NodeJS.Timeout | undefined;
    let deadline = Date.now() + 10000;
    let waiting = false;
    const params = new URL(req.url ?? "/", "https://localhost").searchParams;
    if (params.get("stream") === "1") streams.set(socket, new TextStream(req.headers["x-courier-resume"]));
    const offset = Number(params.get("since"));
    const authorize = () => {
      const paired = store.pairedAt(pin);
      if (paired == null) return false;
      clearInterval(timer);
      clients.set(socket, {pin, paired});
      browse(pin);
      emit(socket, { type: "ready", v: 1, version, maintenance: maintenanceText, ...reservation(pin), name, pin: identity.pin, ...(host ? {} : { routes: paths.routes }),
        features: [...(streams.has(socket) ? ["fileSearch", "moveQueue", "fileResume", "fileHold", "queueActions", "queueReceipts", "receiptBatch", "switchAck", "sessionLookup", "sessionVersions", "sessionDelta", "reading", "outbox", "parallel", "tracking", "stream", "delivery", "usage", "historyDelta", "historyVersion", "pageAudit", "streamResume", "sessionResync", ...(local ? ["steer", "steerPosition", "queueSteer", "queueRestore"] : [])] : []), "history", "receipts", "delta", "files", "imagePreview", "codexProjects", ...(launch ? ["launchDesktop"] : []),
          ...(local ? ["codexReview"] : []),
          ...(access?.cursor ? ["cursorReview","agentReview","agentQueue","sessionRefresh"] : []),
          ...(launch && access?.cursor ? ["launchAgents"] : []), ...(maintenance ? ["restart", "idleMaintenance"] : []),
          ...(maintenance?.upgrade ? [maintenance.checkSource ? "sourceUpdate" : "upgrade"] :
            maintenance?.unavailable ? [maintenance.unavailable] : [])] });
      if (streams.has(socket)) emit(socket, { type: "reading", rows: store.reading(pin) });
      snapshot(socket);
      sendLanes(socket);
      void refresh(true);
      void replay(socket, Number.isSafeInteger(offset) && offset > 0 ? offset : 0).catch(() => socket.terminate());
      return true;
    };
    socket.on("close", () => { clearInterval(timer); clients.delete(socket);
      if (plan?.pin !== pin && !connected(pin)) browsers.delete(pin);
      void files.get(socket)?.close(); });
    if (!authorize()) {
      emit(socket, { type: "unpaired" });
      timer = setInterval(() => {
        if (!authorize() && Date.now() > deadline) socket.close(4003, "expired");
      }, 750);
    }
    let count = 0, reads = 0, priority = 0, chunks = 0, previews = 0, reset = Date.now();
    socket.on("message", data => {
      if (Date.now() - reset >= 10000) { count = reads = priority = chunks = previews = 0; reset = Date.now(); }
      let parsed;
      try { parsed = command.parse(JSON.parse(data.toString())); }
      catch { return socket.close(4002, "invalid"); }
      const chunk = parsed.type === "file" && (parsed.op === "upload" || parsed.op === "download");
      if (parsed.type === "file" && parsed.op === "preview") {
        if (++previews > 64) return emit(socket, { type: "error", id: parsed.id, text: "图片请求过多，请稍后重试。" });
      } else if (chunk) {
        if (++chunks > 4096) return socket.close(4008, "slow down");
      } else {
        // Background refreshes must not spend the budget for stop, approval or send.
        const background = ["ping","resync","refresh","usage","agentQueue","history","sessions","receipts","receipt","reading"].includes(parsed.type);
        const urgent = ["control","cursorReview","codexReview","send","steer","queueSteer"].includes(parsed.type);
        const n = background ? ++reads : urgent ? ++priority : ++count;
        const limit = background ? 48 : 30;
        if (n > limit * 4) return socket.close(4008, "slow down");
        if (n > limit) {
          if (parsed.type === "ping") return emit(socket, { type: "pong" });
          if (parsed.type === "sessions" && parsed.request)
            return emit(socket,{type:"sessionError",target:parsed.target,request:parsed.request});
          if (parsed.type === "control" && parsed.id) emit(socket, { type: "controlResult", id: parsed.id, ok: false });
          return emit(socket, { type: "error", id: "id" in parsed ? parsed.id : undefined,
            retryAfterMs: Math.max(1, reset + 10000 - Date.now()), text: "操作较多，请稍后重试。" });
        }
      }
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
        if (parsed.type === "sessions" && parsed.request)
          return emit(socket, { type:"sessionError", target:parsed.target, request:parsed.request });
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
  for (const task of store.history()) if (task.status === "tracking" && !task.queue &&
      (task.cursorProject || hasAgentBinding(task))) watchCursor(task);
  const recovering = store.history().filter(t=>t.failure === "unconfirmed" || t.provisional || draftReceipt(t) ||
    (t.status==="interrupted" && !t.detached && hasAgentBinding(t)));
  if (recovering.some(t=>t.target.startsWith("cursor:uia-"))) recoverUntil = Date.now()+60000;
  if (local) void (async () => {
    for (const task of recovering) {
      if (closed || task.target !== local.info.target) continue;
      const result = await local.reconcileReceipt(task).catch(()=>undefined);
      if (result && !closed && store.canRecover(task,result)) save(result,true);
    }
  })().catch(()=>undefined);
  const tick = setInterval(() => {
    transfers.expire(pin => store.authorized(pin));
    if (!maintaining && !restarting) for (const lane of outbox.list())
      void drain(lane).catch(() => explain(lane, "暂时无法操作原会话，请检查电脑"));
    if (maintenanceText === "正在验证新版 Courier") {
      const result = maintenance?.result?.();
      if (result && result !== maintenanceText) {
        state(result);
      }
    }
    for (const socket of clients.keys()) if (!allowed(socket)) socket.close(4003, "revoked");
    void refresh(!!plan && !!plan.checks).catch(() => logger.warn("手机窗口刷新失败"));
  }, 2000);
  return { server, paths, busyReason, idle: () => !busyReason(), close: () => {
    closed = true;
    transfers.close();
    paths.close();
    clearInterval(tick);
    for (const release of reservations.values()) release();
    reservations.clear();
    for (const monitor of monitors.values()) monitor.abort();
    for (const writer of writers.values()) writer.close();
    local?.close();
    for (const agent of native.values()) agent.close();
    access?.close();
    for (const s of wss.clients) s.terminate();
    wss.close();
    if (server.listening) server.close();
  }};
}
