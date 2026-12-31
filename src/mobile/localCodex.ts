import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { promisify } from "node:util";
import { version as courierVersion } from "../../package.json";
import { existsSync, readdirSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import type { BridgeResponse, SendPromptOptions } from "../types";
import type { View, WindowInfo } from "./desktop";
import { CodexQuestions, type QuestionDelivery, displayPrompt, itemPrompt, openQuestions, validAnswer, type AsyncQuestion, type QuestionItem } from "./codexQuestions";
import { sha, type MobileStore, type Task } from "./store";

import { activityLabel, type StepDetails } from "./steps";
import { legacyAnswers } from "./codexHistory";
import { SharedCodex } from "./sharedCodex";
import { phoneReview, type ReviewDetails } from "./cursorPending";
import { awaitingReply, missingReply, replyGraceMs, resultStatus } from "../tasks/TaskFlow";
import { promptDigest } from "../tasks/localOwnership";
export { promptDigest };
import { ConversationPage, historyRow, timestamp } from "./conversationHistory";

const target = "codex:local";
const sanitize = (value: string) => TextSecurityGuard.sanitizeOutbound(value);
type ThreadStatus = { type: string; activeFlags?: string[] };
type Thread = { id: string; name?: string; preview?: string; cwd: string; status?: ThreadStatus;
  historyMode?: "legacy" | "paginated"; path?: string | null };
type Project = { key: string; cwd: string; label: string };
type Session = { key: string; project: string; title: string; selected: boolean; projectKey?: string; projectLabel?: string };

// Only a recent, local directory returned for the current account can be a
// launch target. Never treat a phone-supplied string as a filesystem path.
function projectsOf(threads: Thread[]) {
  const projects = new Map<string, Project>();
  const names = new Set<string>();
  for (const { cwd } of threads) {
    if (!cwd || !isAbsolute(cwd) || /^[\\/]{2}/.test(cwd) || !basename(cwd) || projects.has(cwd)) continue;
    const key = "project:" + sha(cwd);
    const short = sanitize([basename(dirname(cwd)), basename(cwd)].filter(Boolean).join(" / "));
    const label = names.has(short) ? short + " · " + key.slice(-6) : short;
    names.add(short);
    projects.set(cwd, { key, cwd, label });
  }
  return projects;
}
type Item = QuestionItem & StepDetails & { clientUserMessageId?: string; result?: unknown; status?: string; phase?: string; text?: string; completedAtMs?: number | null };
type Turn = { id: string; status: string; items: Item[]; startedAt?: number | null; completedAt?: number | null;
  error?: { codexErrorInfo?: unknown } | null };
type Question = { id: string; question: string; isSecret?: boolean; options?: Array<{ label: string }> };
type RequestId = number | string;
interface Event {
  method: string;
  id?: RequestId;
  params: { threadId?: string; turnId?: string; status?: ThreadStatus; willRetry?: boolean; itemId?: string; delta?: string; item?: Item; turn?: Turn; questions?: Question[]; requestId?: RequestId };
}

export const codexApprovalNotice = "Codex 正在等待审批，请在电脑上查看。";
const approvals = new Set(["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval"]);
function awaitingApproval(status?: ThreadStatus) {
  return status?.type === "active" && Array.isArray(status.activeFlags) && status.activeFlags.includes("waitingOnApproval");
}

function approvalView(view: View): View {
  // Old clients treat any non-empty Codex question as a reply box. Send only a hint.
  return { target, title: view.title, session: view.session, turnId: view.turnId ?? "", workspace: view.workspace ?? "",
    prompt: view.prompt, startedAt: view.startedAt ?? 0, text: "", question: "", questionHint: codexApprovalNotice,
    choices: [], busy: true, submit: false, stop: false, freeform: false, codexApproval: true,
    revision: sha(JSON.stringify(["codex-approval", view.session, view.turnId])) };
}

export function findCodex() {
  if (process.env.COURIER_CODEX_CLI === "off") return;
  if (process.env.COURIER_CODEX_CLI) return existsSync(process.env.COURIER_CODEX_CLI) ? resolve(process.env.COURIER_CODEX_CLI) : undefined;
  const exe = process.platform === "win32" ? "codex.exe" : "codex";
  const candidates = (process.env.PATH || "").split(delimiter).filter(Boolean).map(dir => join(dir, exe));
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const bin = join(process.env.LOCALAPPDATA, "OpenAI", "Codex", "bin");
    try {
      candidates.push(...readdirSync(bin).map(dir => join(bin, dir, exe)).filter(existsSync)
        .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs));
    } catch { /* standalone CLI only */ }
  }
  return candidates.find(existsSync);
}

function codexEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(QQ|WECHAT|WECOM|FEISHU|TELEGRAM|DISCORD|SMTP|IMAP|COURIER|BRIDGE|HTTP_API|BOT)_/i.test(key)));
}

type QueuedSubmission = { id: string; input: Array<{ type: string; text?: string }> };
type QueuePage = { data: QueuedSubmission[]; nextCursor?: string | null };
type QueueSnapshot = { at: number; queue?: View["agentQueue"] };

function queuePreview(input: QueuedSubmission["input"]) {
  // Never serialize attachment URLs, inline data, local paths or client metadata.
  const text = input.map(part => {
    switch (part.type) {
      case "text": return part.text ?? "";
      case "image": case "localImage": return "[图片]";
      case "audio": case "localAudio": return "[音频]";
      case "skill": return "[技能]";
      case "mention": return "[引用]";
      default: return "";
    }
  }).join("").trim();
  return sanitize(displayPrompt(text)).slice(0, 1000);
}

// The shared reader may not get queue/changed events from a different writer.
// Refresh alongside the visible turn, coalescing multiple phones on one thread.
class CodexQueues {
  private readonly cache = new Map<string, QueueSnapshot>();
  private readonly pending = new Map<string, Promise<void>>();
  private unsupported = false;
  constructor(private readonly rpc: CodexRpc) {}

  private async list(threadId: string): Promise<View["agentQueue"]> {
    const ids = new Set<string>(), cursors = new Set<string>(), items: string[] = [];
    let cursor: string | undefined, budget = 12000;
    const deadline = Date.now() + 1500;
    do {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || cursors.size >= 100) throw new Error("Codex 队列分页超限。");
      const page: QueuePage = await this.rpc.call("thread/queue/list",
        { threadId, limit: 100, ...(cursor ? { cursor } : {}) }, remaining);
      for (const row of page.data) {
        if (!row.id || ids.has(row.id)) continue;
        ids.add(row.id);
        if (items.length < 50 && budget > 0) {
          const preview = queuePreview(row.input).slice(0, budget);
          items.push(preview);
          budget -= preview.length;
        }
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor && cursors.has(cursor)) throw new Error("Codex 队列分页游标重复。");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return ids.size ? { count: ids.size, items } : undefined;
  }

  refresh(id: string, force: boolean) {
    const active = this.pending.get(id);
    if (active || this.unsupported || (!force && Date.now() - (this.cache.get(id)?.at ?? 0) < 800)) return active;
    const job = this.list(id).then(queue => {
      this.cache.delete(id);
      this.cache.set(id, { at: Date.now(), queue });
      if (this.cache.size > 64) this.cache.delete(this.cache.keys().next().value!);
    }).catch(error => {
      // Older CLIs do not support this optional RPC. A transient failure is
      // not evidence of an empty queue; keep the last good result briefly.
      if (/-3260[01]/.test(String(error))) this.unsupported = true;
    }).finally(() => this.pending.delete(id));
    this.pending.set(id, job);
    return job;
  }

  attach(view: View, id = view.session): View {
    const snapshot = this.cache.get(id);
    if (snapshot?.queue && Date.now() - snapshot.at < 15000)
      return { ...view, agentQueue: snapshot.queue };
    if (!view.agentQueue) return view;
    const next = { ...view };
    delete next.agentQueue;
    return next;
  }
}

export class ActiveWriterError extends Error {
  constructor() { super("该会话由另一个 Codex 进程管理。"); }
}

export class CodexRpc {
  private sequence = 0;
  private readonly pending = new Map<number, (value: unknown, error?: { code?: number; message?: string }) => void>();
  private child?: ChildProcessWithoutNullStreams;
  private ready: Promise<unknown> | undefined;
  onEvent?: (event: Event) => void;
  onExit?: () => void;
  readonly queues = new CodexQueues(this);
  readonly shared: SharedCodex;
  constructor(private readonly exe: string) { this.shared = new SharedCodex(exe, codexEnvironment); }

  private start() {
    const args = ["app-server", "--stdio", "-c", "features.default_mode_request_user_input=true"];
    // Only override the networking policy for Courier's own app-server.
    if (process.env.COURIER_CODEX_SYSTEM_PROXY === "true")
      args.push("-c", "features.respect_system_proxy=true");
    const child = spawn(this.exe, args,
      { windowsHide: true, env: codexEnvironment() });
    this.child = child;
    child.stderr.resume();
    const lost = () => {
      if (this.child !== child) return;
      this.ready = undefined;
      delete this.child;
      for (const cb of this.pending.values()) cb(null, {});
      this.onExit?.();
    };
    child.on("error", lost).on("exit", lost);
    child.stdin.on("error", lost);
    createInterface({ input: child.stdout }).on("line", line => {
      if (this.child !== child) return;
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.method) {
        if (this.onEvent) this.onEvent(message);
        else if (message.id !== undefined) this.write({ id: message.id, error: { code: -32601, message: "No active turn" } });
      }
      else this.pending.get(message.id)?.(message.result, message.error);
    });
    return this.invoke("initialize", { clientInfo: { name: "courier_mobile", title: "Courier", version: courierVersion },
      capabilities: { experimentalApi: true } }).then(() => this.write({ method: "initialized", params: {} }))
      .catch(error => { child.kill(); throw error; });
  }

  write(message: object) { this.child?.stdin.write(JSON.stringify(message) + "\n"); }
  private invoke(method: string, params: object, timeout = 20000): Promise<unknown> {
    const id = ++this.sequence;
    return new Promise((ok, fail) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        fail(new Error("Codex 本地接口超时，请先检查电脑上的任务状态。"));
      }, timeout);
      this.pending.set(id, (value, error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (method === "thread/resume" && error?.code === -32600 && /already has an active writer/i.test(error.message ?? "")) {
          fail(new ActiveWriterError());
        } else if (error) fail(new Error("Codex 本地接口调用失败（" + method + "，" + (error.code ?? "连接中断") + "）。"));
        else ok(value);
      });
      this.write({ method, id, params });
    });
  }

  async call<T>(method: string, params: object, timeout?: number): Promise<T> {
    this.ready ??= this.start();
    await this.ready;
    return await this.invoke(method, params, timeout) as T;
  }
  async enqueue(threadId: string, text: string) {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(threadId)) throw new Error("无效的会话编号。");
    try {
      // The existing writer drains this queue. Never start a competing daemon or retry a possibly accepted message.
      await promisify(execFile)(this.exe, ["queue", "--thread", threadId, "--message=" + text],
        { windowsHide: true, env: codexEnvironment(), timeout: 15000, maxBuffer: 65536 });
    } catch (error) {
      const details = error as { stderr?: string };
      if (/unrecognized subcommand|unexpected argument/i.test(details.stderr ?? "")) {
        throw new Error("此会话已被占用。当前版本的 Codex CLI 不支持排队，请更新后重试。");
      }
      throw new Error("无法确认 Codex 是否收到任务。请先检查 Codex 队列，避免重复发送。");
    }
  }
  // A writer can hold Codex's exclusive lock even after turn/completed.
  // Keep history/queue polling on the long-lived connection, and give each
  // submitted turn its own stdio process. Never terminate the user's desktop.
  // One unbound process per shared reader. Only initialize stdio here:
  // no thread, project, prompt or writer lock until send revalidates the view.
  private spare?: { rpc: CodexRpc; expiry: NodeJS.Timeout };
  prepareWriter() {
    if (!this.child || this.spare) return;
    const rpc = new CodexRpc(this.exe);
    const discard = () => {
      if (this.spare?.rpc === rpc) this.takeSpare()?.close();
    };
    this.spare = { rpc, expiry: setTimeout(discard, 45000).unref() };
    rpc.onExit = discard;
    try {
      rpc.ready = rpc.start();
      void rpc.ready.catch(discard);
    } catch { discard(); }
  }

  private takeSpare() {
    const spare = this.spare;
    if (!spare) return;
    delete this.spare;
    clearTimeout(spare.expiry);
    delete spare.rpc.onExit;
    return spare.rpc;
  }

  openWriter() { return this.takeSpare() ?? new CodexRpc(this.exe); }

  close() { this.takeSpare()?.close(); this.shared.close(); this.child?.kill(); }

  async finishWriter() {
    const child = this.child;
    if (!child) return;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        child.kill();
        resolve();
      }, 1500);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
      // EOF lets app-server flush the last turn and release its store.
      child.stdin.end();
    });
  }
}

// A live status is independent of the transcript. In particular, never
// collect reasoning content or use it to decide whether an answer arrived.
function itemPhase(type: string): View["agentPhase"] {
  switch (type) {
    case "reasoning": return "thinking";
    case "agentMessage": return "responding";
    case "commandExecution": case "fileChange": case "webSearch":
    case "mcpToolCall": case "dynamicToolCall": return "tool";
    default: return undefined;
  }
}

function itemText(item: Item) {
  if (item.questions?.some(q => q?.isSecret)) return "";
  switch (item.type) {
    case "agentMessage": case "plan": return item.text ?? "";
    case "commandExecution": case "fileChange": return activityLabel(item.type, item);
    case "webSearch": return "› 搜索资料";
    case "mcpToolCall": case "dynamicToolCall": return "› 调用工具";
    default: return "";
  }
}

// Offsets address the sanitized UTF-16 text sent over the wire, never raw
// tool payloads. If redaction or truncation changed the boundary, omit it.
export function answerBoundary(display: string, last?: Pick<Item, "type" | "phase" | "text">) {
  if (last?.type !== "agentMessage" || last.phase === "commentary" || !last.text?.trim()) return {};
  const final = sanitize(last.text).trim();
  const body = display.trimEnd();
  if (!final || !body.endsWith(final)) return {};
  const index = body.length - final.length;
  return index === 0 || body.slice(0, index).trimEnd().length === 0 ||
    /\n\n\s*$/.test(body.slice(0, index)) ? { finalStart: index } : {};
}

function isReply(item: Item) {
  return (item.type === "agentMessage" || item.type === "plan") && !!item.text?.trim();
}

function emptyCompletion(turn: Turn) {
  return turn.status === "completed" && !!turn.id && !turn.error &&
    !turn.items.some(i => isReply(i) || i.type === "imageGeneration" || i.questions?.length);
}

function codexFailure(turn: Turn, progress: string) {
  const reason = turn.error?.codexErrorInfo;
  const message = reason === "contextWindowExceeded" ? "Codex 已接收，但会话超出上下文上限。请在电脑上压缩上下文或新建会话。" :
    reason === "modelNotFound" ? "Codex 已接收，但原会话使用的模型不可用。请在电脑上重新选择模型。" : "";
  if (!message) return progress || "Codex 已接收，但执行失败。";
  return progress ? progress + "\n\n" + message : message;
}

function turnPrompt(turn?: Turn) {
  const user = turn?.items.find(i => i.type === "userMessage");
  return user ? itemPrompt(user) : "";
}

// Desktop turns can have no Courier task. Surface their additional user messages
// directly, excluding structured question replies already rendered by the form.
function turnSteers(items: Item[], visible: Item[], length: number) {
  const first = items.findIndex(i => i.type === "userMessage");
  if (first < 0 || !items.some((i, index) => index > first && i.type === "userMessage")) return {};
  const shown = new Set(visible);
  const steers: string[] = [], steerOffsets: number[] = [];
  // Count backwards over the visible, sanitized transcript. Both JS and
  // Android use UTF-16 offsets. The front of long replies may be truncated.
  let remaining = 48000, suffix = 0;
  for (let index = items.length - 1; index > first; index--) {
    const item = items[index]!;
    if (item.type !== "userMessage") {
      if (shown.has(item)) {
        const part = itemText(item);
        if (part) suffix += sanitize(part).length + 2;
      }
      continue;
    }
    const raw = itemPrompt(item);
    if (!raw.trim() || displayPrompt(raw) !== raw) continue;
    const text = sanitize(raw).slice(0, 16000);
    if (text.length > remaining) break;
    remaining -= text.length;
    steers.push(text);
    steerOffsets.push(Math.max(0, length - suffix));
  }
  return steers.length ? { steers: steers.reverse(), steerOffsets: steerOffsets.reverse() } : {};
}

function unfinished(turn: Turn) {
  // A different app-server can report an unfinished turn as interrupted until completedAt is written.
  return turn.status === "inProgress" || (turn.status === "interrupted" && turn.completedAt == null);
}

export class LocalCodex {
  readonly info: WindowInfo = { ide: "codex", target, title: "Codex 本机会话 · " + basename(process.cwd()) };
  private threads = new Map<string, Thread>();
  private projects = new Map<string, Project>();
  private newProject: Project | undefined;
  private selected: Thread | undefined;
  private active: View | undefined;
  private approval = false;
  canReviewCommand?: () => boolean;
  private command?: { id:RequestId; revision:string; details:ReviewDetails; timer:NodeJS.Timeout };
  private clearCommand() {
    if (this.command) clearTimeout(this.command.timer);
    delete this.command;
  }

  async reviewTerminal(task: Task, action: "inspect" | "allowOnce" | "deny",
    guard: (digest:string, key:string, commit:boolean) => void) {
    const pending = this.command;
    if (!pending || !this.writer || !this.active || task.session !== this.active.session ||
        task.turnId !== this.turnId || task.revision !== pending.revision || !this.canReviewCommand?.())
      throw new Error("审批已变化，请重新核对。");
    guard(pending.details.digest, pending.revision, action !== "inspect");
    if (action !== "inspect") {
      this.writer.write({ id: pending.id, result: { decision: action === "allowOnce" ? "accept" : "decline" } });
      this.clearCommand();
      this.approval = false;
      this.onView?.(this.activeView());
    }
    return pending.details;
  }
  onUnsupportedApproval?: () => void;
  private turnId = "";
  private asking: { id: RequestId; questions: Question[]; answers: Record<string, { answers: string[] }> } | undefined;
  private busy = false;
  private writer: CodexRpc | undefined;
  private lastRead: { id: string; time: number; view: View; turn: string; questions: AsyncQuestion[] } | undefined;
  private readonly forms: CodexQuestions;
  private liveItems: QuestionItem[] = [];
  private readVersion = 0;
  onView?: (view: View) => void;
  constructor(readonly rpc: CodexRpc, private readonly store?: MobileStore, private readonly delivery?: QuestionDelivery) {
    this.forms = new CodexQuestions(store, delivery);
  }

  // Share the multiplexed reader, never the writer, form or stop handle.
  knows(session: string) { return this.threads.has(session) || this.selectedSession === session; }

  fork(session?: string) {
    const run = new LocalCodex(this.rpc, this.store, this.delivery);
    run.selected = session ? this.threads.get(session) ?? (this.selected?.id === session ? this.selected : undefined) : this.selected;
    if (session && !run.selected) throw new Error("请先刷新会话列表。");
    if (!session) {
      run.newProject = this.newProject;
      run.threads = new Map(this.threads);
      run.projects = this.projects;
    }
    return run;
  }

  adopt(run: LocalCodex) {
    if (!run.selected) return;
    this.selected = run.selected;
    this.threads.set(run.selected.id, run.selected);
    this.newProject = undefined;
    this.readVersion++;
    this.lastRead = undefined;
  }

  get selectedSession() { return this.selected?.id; }

  close() {
    this.writer?.close();
    this.rpc.close();
  }

  private activeView() { return this.rpc.queues.attach(this.activeSnapshot()); }

  private activeSnapshot() {
    const view = { ...this.active!, turnId: this.turnId };
    if (this.command) return { ...approvalView(view), revision:this.command.revision, commandReview:true, questionHint:"Codex 终端命令待审批。" };
    if (this.approval && !view.question) return approvalView(view);
    return this.forms.decorate(view, this.turnId, openQuestions(this.liveItems));
  }

  async sessions(): Promise<Session[]> {
    const found = new Map<string, Thread>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page: {data: Thread[]; nextCursor?: string | null} = await this.rpc.call("thread/list", {
        currentAccountOnly: true, limit: 100, sortKey: "updated_at", archived: false, ...(cursor ? {cursor} : {})
      });
      for (const thread of page.data) if (!found.has(thread.id)) found.set(thread.id, thread);
      cursor = page.nextCursor || undefined;
      if (cursor && seen.has(cursor)) throw new Error("Codex 会话分页游标重复，请刷新。");
      if (cursor) seen.add(cursor);
    } while (cursor);
    const data = [...found.values()];
    this.threads = found;
    this.projects = projectsOf(data);
    return data.map(t => {
      const project = this.projects.get(t.cwd);
      return { key: t.id, project: sanitize(basename(t.cwd)), ...(project ? {projectKey: project.key, projectLabel: project.label} : {}),
        title: sanitize((t.name || t.preview || "无标题").slice(0, 160)), selected: t.id === this.selected?.id };
    });
  }

  private async checkedProject(key: string) {
    const project = [...this.projects.values()].find(p => p.key === key);
    if (!project || !await stat(project.cwd).then(s => s.isDirectory(), () => false)) {
      throw new Error("项目已失效或目录不可用，请刷新后重新选择。");
    }
    return project;
  }

  async historyPage(session: string, cursor: string): Promise<ConversationPage> {
    if (!session || this.selected?.id !== session) throw new Error("请先选中要查看的会话。");
    const page = await this.readHistory(session, cursor);
    if (this.selected?.id !== session) throw new Error("会话已切换。");
    return page;
  }

  // A CDP window may show a different thread than the local mobile selection.
  // Resolve only local, current-account IDs without switching either window.
  private async desktopThread(key: string) {
    let parsed: unknown;
    try { parsed = JSON.parse(key); } catch { return; }
    if (!Array.isArray(parsed) || parsed.length !== 2 || parsed[0] !== "local" || typeof parsed[1] !== "string") return;
    const id = parsed[1];
    if (!this.threads.has(id)) await this.sessions();
    if (this.threads.has(id)) return id;
  }

  async desktopHistory(key: string, cursor: string) {
    const id = await this.desktopThread(key);
    if (id) return this.readHistory(id, cursor);
  }

  async desktopQueue(view: View, force: boolean) {
    if (!view.target.startsWith("codex:") || view.target === target || !view.session || view.readOnly || view.minimized) return view;
    const id = await this.desktopThread(view.session).catch(() => undefined);
    if (!id) return view;
    await this.rpc.queues.refresh(id, force);
    return this.rpc.queues.attach(view, id);
  }

  // Never resume a thread or submit input to recover an answer. The turn list
  // is authoritative for identity and status, even if it omitted the final item.
  private async recoverAnswers(thread: Thread, turns: Turn[]): Promise<Turn[]> {
    const missing = turns.filter(emptyCompletion);
    if (!missing.length || !thread.historyMode) return turns;
    const answers = thread.historyMode === "legacy"
      ? await legacyAnswers(thread, missing.map(t => t.id))
      : new Map<string, string>();
    if (thread.historyMode === "paginated") {
      for (const turn of missing) {
        // The final message is normally among the newest items. Keep this
        // lookup bounded and never inspect command output or private items.
        const page = await this.rpc.call<{data: {turnId: string; item: Item}[]}>("thread/items/list", {
          threadId: thread.id, turnId: turn.id, limit: 32, sortDirection: "desc",
          deferOutput: { commandExecution: true, mcpToolCall: true }
        }).catch(() => undefined);
        const entry = page?.data?.find(({turnId, item}) => turnId === turn.id &&
          item?.type === "agentMessage" && (!item.phase || item.phase === "final_answer") &&
          item.delivery !== "async" && !item.questions?.length && !!item.text?.trim());
        if (entry?.item.text) answers.set(turn.id, entry.item.text);
      }
    }
    if (!answers.size) return turns;
    return turns.map(turn => {
      const text = answers.get(turn.id);
      if (!text || !emptyCompletion(turn)) return turn;
      const reply: Item = { type: "agentMessage", id: "recovered:" + turn.id, phase: "final_answer", text };
      return { ...turn, items: [...turn.items, reply] };
    });
  }

  // A crash between turn/start and its RPC response leaves no turn ID.
  // Only accept a unique completed turn in the original account and time window.
  async reconcileReceipt(task: Task): Promise<Task | undefined> {
    if (task.target !== this.info.target || !task.startedAt || !task.session || task.failure !== "unconfirmed") return;
    if (!this.threads.has(task.session)) await this.sessions();
    const thread = this.threads.get(task.session);
    if (!thread) return;
    const since = Math.floor((task.submittedAt || task.startedAt)/1000)*1000;
    const matches: Turn[] = [];
    let cursor = "";
    for (let i=0;i<10;i++) {
      const page: {data:Turn[]; nextCursor?:string} = await this.rpc.call("thread/turns/list",{
        threadId:task.session,limit:6,sortDirection:"desc",itemsView:"full",...(cursor ? {cursor} : {})
      });
      for (const turn of page.data) {
        if (turn.id === task.previousTurn || sanitize(turnPrompt(turn)) !== task.prompt) continue;
        const start = timestamp(turn.startedAt);
        if (!start) return;
        if (start >= since && start <= (task.receiptUntil ?? task.at)) matches.push(turn);
      }
      const oldest = timestamp(page.data.at(-1)?.startedAt);
      if (!page.nextCursor || (oldest && oldest < since)) break;
      if (page.nextCursor === cursor || i === 9) return;
      cursor = page.nextCursor;
    }
    const match = matches[0];
    if (matches.length !== 1 || !match?.id || match.status !== "completed" || match.error) return;
    const [turn] = await this.recoverAnswers(thread,[match]);
    if (!turn) return;
    const text = turn.items.filter(i=>!i.questions?.some(q=>q.isSecret) && itemText(i)).map(itemText).join("\n\n");
    if (!text.trim() || !turn.items.some(i=>i.type==="agentMessage" && i.phase !== "commentary" && itemText(i))) return;
    const result: Task = {...task,turnId:turn.id,status:"done",recoveredReceipt:true,
      text:sanitize(text).slice(-160000), ...this.store?.images.collect(task.session,turn.items)};
    delete result.failure;
    return result;
  }

  private async readHistory(session: string, cursor: string): Promise<ConversationPage> {
    const page = await this.rpc.call<{ data: Turn[]; nextCursor?: string }>("thread/turns/list", {
      threadId: session, limit: 6, sortDirection: "desc", itemsView: "full", ...(cursor ? { cursor } : {})
    });
    const thread = this.threads.get(session) ?? (this.selected?.id === session ? this.selected : undefined);
    const turns = thread ? await this.recoverAnswers(thread, page.data) : page.data;
    const rows = turns.map(turn => {
      const visible = turn.items.filter(i => !i.questions?.some(q => q.isSecret) && itemText(i));
      const last = visible.at(-1);
      const final = last?.type === "agentMessage" && last.phase !== "commentary" ? last : undefined;
      const steps = final ? visible.slice(0, -1) : visible;
      const row = historyRow(turn.id, timestamp(turn.startedAt ?? turn.completedAt), displayPrompt(turnPrompt(turn)),
        final ? itemText(final) : "", steps.map(itemText).join("\n\n"), timestamp(turn.completedAt));
      return { ...row, ...turnSteers(turn.items, visible, [row.steps, row.text].filter(Boolean).join("\n\n").length),
        ...this.store?.images.collect(session, turn.items) };
    });
    return { source: "codex", rows, next: page.nextCursor ?? "" };
  }

  // The flag belongs to the thread, not to a particular turn. Only attach it
  // to a live head, and check the head again after a positive metadata read.
  // Another process may report notLoaded. Never resume the thread to find out.
  private async approvalForHead(session: string, turn?: Turn): Promise<boolean> {
    if (!session || !turn?.id || !unfinished(turn) || turn.completedAt != null) return false;
    try {
      const { thread } = await this.rpc.call<{thread: Thread}>("thread/read",
        { threadId: session, includeTurns: false }, 1200);
      if (thread?.id !== session || !awaitingApproval(thread.status)) return false;
      const { data } = await this.rpc.call<{data: Turn[]}>("thread/turns/list",
        { threadId: session, limit: 1, sortDirection: "desc", itemsView: "notLoaded" }, 1200);
      const head = data[0];
      return !!head && head.id === turn.id && unfinished(head) && head.completedAt == null;
    } catch { return false; }
  }

  async view(force = false): Promise<View> {
    const id = this.selectedSession;
    const [view] = await Promise.all([this.snapshot(force), id && this.rpc.queues.refresh(id, force)]);
    if (id !== this.selectedSession) return this.view();
    return this.rpc.queues.attach(view);
  }

  private async snapshot(force = false): Promise<View> {
    if (this.active) return this.activeSnapshot();
    const thread = this.selected;
    if (!force && thread && this.lastRead?.id === thread.id && Date.now() - this.lastRead.time < 2000)
      return this.forms.decorate(this.lastRead.view, this.lastRead.turn, this.lastRead.questions);
    const version = this.readVersion;
    const page = thread ? await this.rpc.call<{data: Turn[]}>("thread/turns/list", {
      threadId: thread.id, limit: 1, sortDirection: "desc", itemsView: "full"
    }) : undefined;
    const turn = thread && page ? (await this.recoverAnswers(thread, page.data))[0] : undefined;
    const approval = !!thread && await this.approvalForHead(thread.id, turn);
    if (thread !== this.selected || this.active || version !== this.readVersion) return this.snapshot();
    return this.readTurn(thread, turn, approval);
  }

  // A Codex question contains a plain-text mirror of its options. The chat renders
  // that item only as a card. Task history keeps the full transcript separately.
  private readTurn(thread: Thread | undefined, turn: Turn | undefined, approval: boolean): View {
    const prompt = turnPrompt(turn);
    const questions = openQuestions(turn?.items ?? []);
    const cards = new Set(questions.map(q => q.group));
    // Hold an unfinished async item until its question metadata arrives. A
    // finished turn can also contain plain notices without an item timestamp.
    const pending = !!turn && unfinished(turn);
    const visible = turn?.items.filter(i => !cards.has(i.id) &&
      !(pending && i.type === "agentMessage" && i.delivery === "async" && i.completedAtMs === null)) ?? [];
    const text = visible.map(itemText).filter(Boolean).join("\n\n");
    const display = sanitize(text).slice(-120000);
    const session = thread?.id ?? "";
    const project = !thread ? this.newProject : undefined;
    const workspace = project?.key ?? (!thread ? "project:" + sha(process.cwd()) :
      thread.cwd && isAbsolute(thread.cwd) ? "project:" + sha(thread.cwd) : "");
    // Shared/queued conversations may only expose snapshots. A completed
    // reasoning item in an unfinished turn is not a live thinking signal.
    const lastItem = visible.at(-1);
    const phase = pending && lastItem?.status === "inProgress" ? itemPhase(lastItem.type) : undefined;
    const view: View = { target, ...(phase ? {agentPhase:phase} : {}), ...(!pending ? answerBoundary(display, visible.filter(itemText).at(-1)) : {}),
      ...turnSteers(turn?.items ?? [], visible, display.length), ...this.store?.images.collect(session, turn?.items ?? []), turnId: turn?.id ?? "", startedAt: timestamp(turn?.startedAt), finishedAt: timestamp(turn?.completedAt),
      ...(project ? { projectKey: project.key } : {}), ...(workspace ? { workspace } : {}),
      title: thread ? sanitize((thread.name || thread.preview || "本机会话").slice(0, 160)) :
      "新任务 · " + (project?.label ?? basename(process.cwd())), session, prompt: sanitize(displayPrompt(prompt)).slice(0, 16000), text: display,
      busy: pending, stop: false, stopped: !pending && turn?.status === "interrupted",
      failed: turn?.status === "failed", question: "", choices: [], submit: false,
      revision: sha(JSON.stringify([session, turn?.id, turn?.status, pending, prompt, text, project?.key])) };
    this.readVersion++;
    if (approval) {
      const notice = approvalView(view);
      if (thread) this.lastRead = { id: thread.id, time: Date.now(), view: notice, turn: turn?.id ?? "", questions: [] };
      return notice;
    }
    if (thread) this.lastRead = { id: thread.id, time: Date.now(), view, turn: turn?.id ?? "", questions };
    return this.forms.decorate(view, turn?.id ?? "", questions);
  }

  // Pages are newest first. The CLI returns a receipt, not a turn ID. Until
  // pinned, use the first identical prompt *after* the pre-enqueue boundary.
  // null means a previously known ID was missing from a complete search.
  private async queuedTurn(session: string, queue: NonNullable<Task["queue"]>,
    onHead: (turn: Turn) => void): Promise<Turn | null | undefined> {
    const visited = new Set<string>();
    let candidate: Turn | undefined;
    let cursor: string | undefined;
    for (;;) {
      const page: { data: Turn[]; nextCursor?: string | null } = await this.rpc.call("thread/turns/list", {
        threadId: session, limit: 6, sortDirection: "desc", itemsView: "full", ...(cursor ? { cursor } : {})
      });
      // Historical pages are only for task recovery. Never roll the chat UI back.
      if (!cursor && page.data[0]) onHead(page.data[0]);
      for (const turn of page.data) {
        if (turn.id === queue.after) return queue.turn ? null : candidate;
        if (queue.turn) {
          if (turn.id === queue.turn) return turn;
        } else if (promptDigest(turnPrompt(turn)) === queue.digest) candidate = turn;
      }
      if (!page.nextCursor) return queue.turn || queue.after ? null : candidate;
      if (visited.has(page.nextCursor)) throw new Error("Codex 历史分页游标重复。");
      cursor = page.nextCursor;
      visited.add(cursor);
    }
  }

  async follow(task: Task, onMatched?: (id: string) => void): Promise<Task | undefined> {
    const queue = task.queue;
    if (!queue) return;
    // Elapsed time is never evidence of completion.
    const version = this.readVersion;
    let head: Turn | undefined;
    let turn = await this.queuedTurn(task.session, queue, latest => { head = latest; });
    // Pin the verified match before potentially slow approval/history lookups.
    if (!queue.turn && turn?.id && unfinished(turn)) onMatched?.(turn.id);
    const approval = !!turn && turn.id === head?.id && await this.approvalForHead(task.session, turn);
    if (turn && emptyCompletion(turn)) {
      // The phone can be reading a different session or have just reconnected.
      // Resolve the pinned thread via the account list, never via the active tab.
      if (!this.threads.has(task.session) && this.selected?.id !== task.session)
        await this.sessions().catch(() => undefined);
      const thread = this.threads.get(task.session) ?? (this.selected?.id === task.session ? this.selected : undefined);
      if (thread) turn = (await this.recoverAnswers(thread, [turn]))[0];
    }
    // Publish only after recovery. Never cache the raw, empty head over a
    // recovered reply, or publish an old page after switching sessions.
    const selected = this.selected;
    if (head && this.onView && selected?.id === task.session && !this.active && version === this.readVersion) {
      const latest = turn && turn.id === head.id ? turn : (await this.recoverAnswers(selected, [head]))[0];
      if (this.selected === selected && !this.active && version === this.readVersion)
        this.onView(this.rpc.queues.attach(this.readTurn(selected, latest, approval)));
    }
    if (approval && turn) {
      if (task.codexApproval && task.status === "question" && queue.turn === turn.id) return;
      return { ...task, status: "question", text: codexApprovalNotice, codexApproval: true, liveForm: true,
        turnId: turn.id, awaitingReceipt: false, queue: { since: queue.since, after: queue.after, digest: queue.digest, turn: turn.id } };
    }
    const wasApproval = !!task.codexApproval;
    if (wasApproval) {
      task = { ...task, liveForm: false, status: "tracking", text: awaitingReply("Codex") };
      delete task.codexApproval;
    }
    // A completion receipt is stronger than a temporary gap in desktop history.
    const missing = (): Task | undefined => {
      if (queue.emptySince === undefined || Date.now() - queue.emptySince < replyGraceMs) return;
      const next: Task = { ...task, status: "interrupted", text: missingReply("Codex") };
      delete next.queue;
      return next;
    };
    if (!turn && queue.emptySince !== undefined) return missing();
    if (turn === null) {
      // Allow temporary holes during desktop startup/compaction. Never fall
      // back to a different turn or resubmit a possibly accepted command.
      if (!queue.missingSince) return { ...task, queue: { ...queue, missingSince: Date.now() } };
      if (Date.now() - queue.missingSince < 30000) return;
      const lost: Task = { ...task, status: "interrupted",
        text: task.text + "\n在会话记录中找不到原任务，请先核对执行结果。" };
      delete lost.queue;
      return lost;
    }
    const recovered = { ...queue };
    delete recovered.missingSince;
    if (!turn) return queue.missingSince ? { ...task, queue: recovered } : undefined;
    const text = sanitize(turn.items.map(itemText).filter(Boolean).join("\n\n")).slice(-160000);
    const pictures = this.store?.images.collect(task.session, turn.items, task.images);
    const waiting = this.forms.pending(task.session, turn.id, openQuestions(turn.items));
    if (unfinished(turn)) {
      const status = waiting ? "question" : "tracking";
      delete recovered.emptySince;
      const display = text || awaitingReply("Codex");
      if (!wasApproval && queue.emptySince === undefined && !queue.missingSince && task.status === status && task.text === display && queue.turn === turn.id &&
          pictures?.images?.length === task.images?.length) return;
      return { ...task, ...pictures, turnId: turn.id, status, text: display, queue: { ...recovered, turn: turn.id } };
    }
    const status = turn.status === "failed" ? "failed" : turn.status === "interrupted" ? "stopped" :
      resultStatus(text, { status: waiting ? "question" : "done" });
    if (status === "done" && !pictures?.images?.length && !turn.items.some(isReply)) {
      if (queue.emptySince !== undefined) return missing();
      return { ...task, turnId: turn.id, status: "tracking", text: awaitingReply("Codex"),
        queue: { ...recovered, turn: turn.id, emptySince: Date.now() } };
    }
    const done: Task = { ...task, ...pictures, turnId: turn.id, status,
      text: status === "failed" ? codexFailure(turn, text) : text || (status === "stopped" ? "任务已停止。" :
        waiting ? "Codex 正在等待回答。" : "图片已生成") };
    if (status === "done") Object.assign(done, answerBoundary(done.text, turn.items.filter(itemText).at(-1)));
    if (status === "failed") done.failure = "execution";
    delete done.queue;
    return done;
  }

  async switch(revision: string, key?: string) {
    if (this.busy || this.forms.busy || (await this.view()).revision !== revision) throw new Error("会话状态已变化。");
    return this.select(key);
  }

  async select(key?: string) {
    const project = key?.startsWith("project:") ? await this.checkedProject(key) : undefined;
    if (key && !project && !this.threads.has(key)) throw new Error("会话列表已过期。");
    this.selected = key && !project ? this.threads.get(key) : undefined;
    this.newProject = project;
    this.readVersion++;
    this.lastRead = undefined;
    if (project) return "下一条消息将在「" + project.label + "」新建 Codex 会话。";
    return key ? "" : "下一条消息将在当前 Courier 项目中新建 Codex 会话。";
  }

  private showQuestion() {
    const ask = this.asking;
    if (!this.active) return;
    const q = ask?.questions[0];
    this.active = { ...this.active, question: q ? sanitize(q.question) : "",
      choices: q?.options?.map(o => sanitize(o.label)) ?? [],
      freeform: !!q,
      questionHint: !q ? "" : (q.options?.length ? "选择一项或填写其他答案。" : "请填写答案。") +
        (ask!.questions.length > 1 ? "最后一题答完后一起提交。" : ""),
      revision: sha(JSON.stringify([this.turnId, ask?.id, q?.id, q?.question, q?.options])) };
    this.onView?.(this.activeView());
  }

  // A missing item (or a matching text) proves nothing. Never resume a
  // thread or issue a second write in order to check a lost acknowledgement.
  async receivedSteer(session: string, turn: string, id: string) {
    const matches = (item: Item) => item?.type === "userMessage" &&
      (item.clientUserMessageId === id || item.id === id);
    if (this.active?.session === session && this.turnId === turn && this.liveItems.some(matches)) return true;
    const page = await this.rpc.call<{data: {turnId: string; item: Item}[]}>("thread/items/list", {
      threadId: session, turnId: turn, limit: 100, sortDirection: "desc",
      deferOutput: { commandExecution: true, mcpToolCall: true }
    }, 3000).catch(() => undefined);
    return !!page?.data?.some(row => row.turnId === turn && matches(row.item));
  }

  private steering = false;

  // A reader, even with the correct thread ID, cannot write to another
  // process's active turn. Never resume, enqueue or start a turn as a fallback.
  async steer(session: string, turnId: string, text: string, id: string, beforeSend?: () => void) {
    const writer = this.writer;
    if (!writer || !this.active?.stop || this.active.session !== session || !turnId || this.turnId !== turnId)
      throw new Error("当前任务已变化，未追加。");
    const view = this.activeView();
    if (view.codexApproval) throw new Error(codexApprovalNotice);
    if (this.asking || view.question || view.questionHidden || view.readOnly)
      throw new Error("请先处理当前提问。");
    if (this.steering) throw new Error("上一条追加指令仍在确认中。");
    beforeSend?.();
    this.steering = true;
    try {
      const result = await writer.call<{turnId: string}>("turn/steer", {
        threadId: session, expectedTurnId: turnId, clientUserMessageId: id,
        input: [{ type: "text", text, text_elements: [] }]
      });
      if (result?.turnId !== turnId) throw new Error("轮次不匹配");
    } catch {
      throw new Error("未确认 Codex 收到追加指令，请先核对原任务。");
    } finally {
      this.steering = false;
    }
  }

  async control(revision: string, index: number, reply?: string) {
    const view = await this.view(true);
    if (view.codexApproval) throw new Error(codexApprovalNotice);
    if (!this.selected || revision !== view.revision || this.selected.id !== view.session) throw new Error("该操作已过期。");
    if (index === -1 && this.active?.stop && this.turnId) {
      await this.writer!.call("turn/interrupt", { threadId: this.selected.id, turnId: this.turnId });
      return;
    }
    if (view.asyncQuestion || (view.questionHidden && index === -5)) {
      const turn = this.active ? this.turnId : this.lastRead?.turn;
      const questions = this.active ? openQuestions(this.liveItems) : this.lastRead?.questions;
      if (!turn || !questions) throw new Error("原问题已失效。");
      return this.forms.answer(view, turn, questions, index, reply, async message => {
        if (this.active) {
          await this.writer!.call("turn/steer", { threadId: view.session, expectedTurnId: turn,
            input: [{ type: "text", text: message, text_elements: [] }] });
          return "sent";
        }
        await this.rpc.enqueue(view.session, message);
        return "queued";
      });
    }
    if (!this.active || this.active.revision !== revision) throw new Error("该操作已过期。");
    const ask = this.asking;
    const q = ask?.questions[0];
    const answer = index === -3 ? reply?.trim() : q?.options?.[index]?.label;
    if (!ask || !q || q.isSecret || !validAnswer(answer)) throw new Error("该提问无法远程回答。");
    ask.answers[q.id] = { answers: [answer] };
    ask.questions.shift();
    if (!ask.questions.length) {
      this.writer!.write({ id: ask.id, result: { answers: ask.answers } });
      this.asking = undefined;
    }
    this.showQuestion();
  }

  async send(revision: string, prompt: string, options: SendPromptOptions,
    onSelected?: (session: string, title: string) => void): Promise<BridgeResponse> {
    if (this.busy || this.forms.busy) throw new Error("此会话正在执行。");
    this.busy = true;
    try {
      options.signal?.throwIfAborted();
      this.rpc.prepareWriter?.();
      const before = await this.view(true);
      if (before.busy || before.question || before.revision !== revision) throw new Error("会话已更新，请重新确认。");
      options.signal?.throwIfAborted();
      const previous = this.selected;
      let cwd = process.cwd();
      if (!previous && this.newProject) {
        // Refresh the account's allowlist on send, even after a long-lived draft.
        await this.sessions();
        cwd = (await this.checkedProject(this.newProject.key)).cwd;
        options.signal?.throwIfAborted();
      }
      let thread: Thread;
      const after = this.lastRead?.turn ?? "";
      const writer = this.writer = this.rpc.openWriter();
      try {
        ({ thread } = previous
          ? await writer.call<{thread: Thread}>("thread/resume", { threadId: previous.id, excludeTurns: true })
          : await writer.call<{thread: Thread}>("thread/start", { cwd }));
      } catch (error) {
        if (!(error instanceof ActiveWriterError) || !previous) throw error;
        // Resume was refused: this process never owned the thread. Let it
        // exit in parallel, without delaying the real CLI queue receipt.
        this.writer = undefined;
        void writer.finishWriter().catch(() => writer.close());
        if ((await this.view(true)).revision !== revision) throw new Error("会话已更新，请核对后再发送。");
        options.signal?.throwIfAborted();
        options.onSubmitting?.();
        await this.rpc.enqueue(previous.id, prompt);
        return { text: "任务已加入 Codex 队列，请勿重复发送。", metadata: { status: "queued", after } };
      }
      if ((previous && previous.id !== thread.id) || thread.status?.type === "active") throw new Error("会话正在运行或已变化。");
      if (!previous && this.newProject && resolve(thread.cwd) !== resolve(cwd)) throw new Error("Codex 返回的目录与所选项目不一致，未发送任务。");
      this.readVersion++;
      this.selected = thread;
      this.newProject = undefined;
      options.signal?.throwIfAborted();
      this.active = { ...before, session: thread.id, title: before.session ? before.title : sanitize(prompt.slice(0, 64)),
        revision: sha(JSON.stringify([thread.id, before.revision, prompt, Date.now()])),
        prompt: sanitize(prompt), turnId: "", stopped: false, failed: false, startedAt: Date.now(), finishedAt: 0, text: "", busy: true, stop: false };
      if (thread.cwd && isAbsolute(thread.cwd)) this.active.workspace = "project:" + sha(thread.cwd);
      delete this.active.agentPhase;
      delete this.active.finalStart;
      delete this.active.images;
      delete this.active.steers;
      delete this.active.steerOffsets;
      delete this.active.projectKey;
      onSelected?.(thread.id, this.active.title);
      this.turnId = "";
      // Publish only after turn/start returns our turn ID.
      const entries = new Map<string, string>();
      const phases = new Map<string, Item>();
      let phaseItem: string | undefined;
      const endedReasoning = new Set<string>();
      const cards = new Set<string>();
      let lastUpdate = 0, retries = 0, hasReply = false;
      return await new Promise<BridgeResponse>((done, fail) => {
        let complete = false;
        const finish = (result: BridgeResponse) => { complete = true; done(result); };
        const failed = (error: unknown) => { complete = true; fail(error); };
        writer.onExit = () => failed(new Error("Codex 本地连接已断开。"));
        const setApproval = (value: boolean) => {
          if (this.approval === value || !this.active || complete) return;
          this.approval = value;
          this.onView?.(this.activeView());
        };
        // Only a command requested by this writer for our exact turn is actionable.
        // A history/status event never supplies an approval handle.
        const offerCommand = (id: RequestId, params: Event["params"]) => {
          if (!this.canReviewCommand?.() || !this.turnId || params.threadId !== thread.id ||
              params.turnId !== this.turnId || this.asking || this.command || !params.itemId) return false;
          const p = params as Record<string, unknown>;
          if ((p.kind != null && p.kind !== "command") || p.networkApprovalContext || p.additionalPermissions ||
              p.environmentId || typeof p.command !== "string" || p.command.length > 16000 ||
              typeof p.cwd !== "string" || p.cwd.length > 2048 || !isAbsolute(p.cwd)) return false;
          const digest = sha(JSON.stringify([id,p]));
          const details = phoneReview({ command:p.command, cwd:p.cwd, digest });
          if (!details || details.command !== p.command || details.cwd !== p.cwd) return false;
          const revision = sha(JSON.stringify(["codex-review",thread.id,this.turnId,digest]));
          const timer = setTimeout(() => {
            if (complete || this.command?.revision !== revision) return;
            this.clearCommand();
            writer.write({id, result:{decision:"decline"}});
            unsupported();
            this.onView?.(this.activeView());
          }, 300000);
          this.command = {id, revision, details, timer};
          this.onView?.(this.activeView());
          return true;
        };
        const earlyRejections = new Set<string>();
        let notified = false;
        const unsupported = () => {
          setApproval(false);
          if (!notified && !complete) {
            notified = true;
            this.onUnsupportedApproval?.();
          }
        };
        const receive = ({ method, params: p, id }: Event) => {
          if (complete) return;
          if (id !== undefined) {
            if (method === "item/commandExecution/requestApproval" && offerCommand(id, p)) return;
            if (!this.command && method === "item/tool/requestUserInput" && p.threadId === thread.id && p.turnId === this.turnId && p.questions?.length &&
                !this.asking && p.questions.every(q => q?.id && q.id !== "__proto__" && q.question?.trim() && !q.isSecret &&
                  sanitize(q.question) === q.question && (q.options ?? []).every(o => o.label && sanitize(o.label) === o.label)) &&
                new Set(p.questions.map(q => q.id)).size === p.questions.length) {
              this.asking = { id, questions: [...p.questions], answers: {} };
              this.showQuestion();
            } else {
              // Never grant execution, filesystem or external tool approval from a generic chat action.
              writer.write({ id, error: { code: -32601, message: "Not supported by Courier" } });
              if (approvals.has(method) && p?.threadId === thread.id && p.turnId) {
                if (!this.turnId) earlyRejections.add(p.turnId);
                else if (p.turnId === this.turnId) unsupported();
              }
            }
            return;
          }
          if (p?.threadId !== thread.id || !this.active) return;
          if ((p.turnId && p.turnId !== this.turnId) || (p.turn?.id && p.turn.id !== this.turnId)) return;
          // Only use events from the verified turn/start response. Updates
          // may precede that response and be replayed from the early buffer.
          if (p.turnId === this.turnId && this.turnId) {
            const summary = method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/summaryPartAdded";
            if (method === "item/completed" && p.item?.type === "reasoning") endedReasoning.add(p.item.id);
            if (summary && p.itemId && endedReasoning.has(p.itemId)) return;
            const start = method === "item/started" && p.item?.delivery !== "async";
            const key = summary ? p.itemId : p.item?.id;
            const phase = summary ? "thinking" : start && p.item ? itemPhase(p.item.type) : undefined;
            if (phase && key && (start || !phaseItem || phaseItem === key)) {
              phaseItem = key;
              if (this.active.agentPhase !== phase) {
                this.active = { ...this.active, agentPhase:phase };
                this.onView?.(this.activeView());
              }
            } else if ((method === "item/completed" && key && phaseItem === key) ||
                method === "item/agentMessage/delta" || method === "error") {
              phaseItem = undefined;
              if (this.active.agentPhase) {
                delete this.active.agentPhase;
                lastUpdate = 0;
                if (method === "item/completed") this.onView?.(this.activeView());
              }
            }
            if (summary) return;
          }
          if (method === "thread/status/changed") {
            setApproval(awaitingApproval(p.status));
            return;
          }
          if (method === "turn/completed" && !p.turn?.id && !p.turnId) return;
          if (method === "turn/completed" || (method === "serverRequest/resolved" && this.command && this.command.id === p.requestId)) {
            const pending = this.command;
            this.clearCommand();
            setApproval(false);
            if (pending) this.onView?.(this.activeView());
          }
          if (method === "serverRequest/resolved" && this.asking && this.asking.id === p.requestId) {
            this.asking = undefined;
            this.showQuestion();
          }
          if (method === "error" && p.willRetry === true && p.turnId === this.turnId && !this.asking) {
            // Retry metadata is transient. Never include raw network errors in a
            // forwarded message, nor a retry label in the final transcript.
            const notice = "Codex 连接中断，正在重试（第 " + (++retries) + " 次）";
            const prior = sanitize([...entries].filter(([key]) => !cards.has(key)).map(([, value]) => value).join("\n\n"));
            const display = [prior, "› " + notice].filter(Boolean).join("\n\n").slice(-120000);
            this.active = { ...this.active, text: display };
            this.onView?.(this.activeView());
            void options.onProgress?.({ phase: "working", text: notice, display });
            lastUpdate = 0;
            return;
          }
          if (method === "item/completed" && p.item?.type === "imageGeneration" || method === "turn/completed") {
            const items = method === "turn/completed" ? p.turn?.items ?? [] : [p.item!];
            const images = this.store?.images.collect(thread.id, items, this.active.images).images;
            if (images && images.length !== this.active.images?.length) {
              this.active = { ...this.active, images };
              this.onView?.(this.activeView());
            }
          }
          const asyncItem = p.item?.delivery === "async" && (method === "item/started" || method === "item/completed");
          if ((method === "item/started" || method === "item/completed") && p.item &&
              (p.item.delivery === "async" || p.item.type === "userMessage")) {
            if (asyncItem) {
              if (method === "item/started" || p.item.questions?.length) cards.add(p.item.id);
              else cards.delete(p.item.id);
            }
            const existing = this.liveItems.findIndex(i => i.id === p.item!.id);
            if (existing < 0) this.liveItems.push(p.item);
            else this.liveItems[existing] = p.item;
          }
          if (p.item?.type === "agentMessage" && (method === "item/started" || method === "item/completed"))
            phases.set(p.item.id, p.item);
          if (method === "item/agentMessage/delta" && p.itemId) {
            if (cards.has(p.itemId)) return;
            if (p.delta?.trim()) hasReply = true;
            entries.set(p.itemId, (entries.get(p.itemId) ?? "") + (p.delta ?? ""));
          } else if ((method === "item/started" || method === "item/completed") && p.item && (asyncItem || itemText(p.item))) {
            if (!cards.has(p.item.id) && isReply(p.item)) hasReply = true;
            entries.set(p.item.id, itemText(p.item));
          } else if (method === "turn/completed" && p.turn) {
            for (const item of p.turn.items ?? []) if (itemText(item)) {
              entries.set(item.id, itemText(item));
              phases.set(item.id, item);
            }
            const result = sanitize([...entries.values()].join("\n\n"));
            const last = [...entries.keys()].at(-1);
            const split = answerBoundary(result.trim().slice(-160000), last ? phases.get(last) : undefined);
            const stopped = p.turn.status === "interrupted";
            const turnId = this.turnId;
            const waiting = this.forms.pending(thread.id, turnId, openQuestions(p.turn.items ?? this.liveItems));
            const failed = p.turn.status === "failed";
            if (!stopped && !failed && !waiting && !this.active.images?.length &&
                (!result.trim() || (!hasReply && !p.turn.items?.some(isReply)))) {
              // Close the writer normally so the desktop can flush its history.
              // Only follow this turn, never submit the prompt a second time.
              finish({ text: awaitingReply("Codex"), metadata: { turnId, status: "tracking" } });
              return;
            }
            finish({ text: stopped ? result + "\n任务已停止。" : failed ? codexFailure(p.turn, result) :
                result || (waiting ? "Codex 正在等待回答。" : "图片已生成"),
              metadata: { ...split, turnId, stopped, status: failed ? "failed" : waiting ? "question" : "delivered" } });
            return;
          } else return;
          const text = sanitize([...entries].filter(([id]) => !cards.has(id)).map(([, value]) => value).join("\n\n")).slice(-120000);
          this.active = { ...this.active, text };
          if (!asyncItem && Date.now() - lastUpdate < 250) return;
          lastUpdate = Date.now();
          this.onView?.(this.activeView());
          if (this.asking || (asyncItem && p.item && cards.has(p.item.id))) return;
          void options.onProgress?.({ phase: "working", text: "执行中", display: text });
        };
        // Resuming a thread can interleave old notifications with the new
        // start response. Only the response to our own RPC identifies our turn.
        const early: Event[] = [];
        writer.onEvent = event => {
          // A thread-only status during resume may belong to the preceding turn.
          if (event.method === "thread/status/changed" && event.id === undefined) return;
          if (event.params?.threadId === thread.id &&
              (event.id === undefined || event.method === "item/tool/requestUserInput" ||
                (event.method === "item/commandExecution/requestApproval" && this.canReviewCommand?.()))) early.push(event);
          else receive(event);
        };
        options.onSubmitting?.();
        writer.call<{turn: Turn}>("turn/start", { threadId: thread.id, input: [{ type: "text", text: prompt, text_elements: [] }] })
          .then(({ turn }) => {
            if (complete || this.writer !== writer || !this.active) return;
            if (!turn?.id) throw new Error("尚未确认 Codex 接收的轮次，请勿重复发送。");
            this.turnId = turn.id;
            this.active.stop = true;
            writer.onEvent = receive;
            this.onView?.(this.activeView());
            if (earlyRejections.has(turn.id)) unsupported();
            earlyRejections.clear();
            for (const event of early) receive(event);
            early.length = 0;
          }).catch(failed);
      });
    } finally {
      this.clearCommand();
      if (this.active) this.active.stop = false;
      if (this.writer) {
        delete this.writer.onEvent;
        delete this.writer.onExit;
        await this.writer.finishWriter();
        this.writer = undefined;
      }
      this.active = undefined;
      this.approval = false;
      this.lastRead = undefined;
      this.asking = undefined;
      this.liveItems = [];
      this.busy = false;
    }
  }
}
