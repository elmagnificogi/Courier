import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, delimiter, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import type { BridgeResponse, SendPromptOptions } from "../types";
import type { View, WindowInfo } from "./desktop";
import { CodexQuestions, displayPrompt, itemPrompt, openQuestions, type AsyncQuestion, type QuestionItem } from "./codexQuestions";
import { sha, type MobileStore, type Task } from "./store";

const target = "codex:local";
const sanitize = (value: string) => TextSecurityGuard.sanitizeOutbound(value);
type Thread = { id: string; name?: string; preview?: string; cwd: string; status?: {type: string} };
type Item = QuestionItem & { phase?: string; text?: string; completedAtMs?: number | null };
type Turn = { id: string; status: string; items: Item[]; completedAt?: number | null };
type Question = { id: string; question: string; isSecret?: boolean; options?: Array<{ label: string }> };
type RequestId = number | string;
interface Event {
  method: string;
  id?: RequestId;
  params: { threadId?: string; turnId?: string; itemId?: string; delta?: string; item?: Item; turn?: Turn; questions?: Question[]; requestId?: RequestId };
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

export class ActiveWriterError extends Error {
  constructor() { super("该会话由桌面 Codex 管理。"); }
}

export class CodexRpc {
  private sequence = 0;
  private readonly pending = new Map<number, (value: unknown, error?: { code?: number; message?: string }) => void>();
  private child?: ChildProcessWithoutNullStreams;
  private ready: Promise<unknown> | undefined;
  onEvent?: (event: Event) => void;
  onExit?: () => void;
  constructor(private readonly exe: string) {}

  private start() {
    const child = spawn(this.exe, ["app-server", "--stdio", "-c", "features.default_mode_request_user_input=true"],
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
    return this.invoke("initialize", { clientInfo: { name: "courier_mobile", title: "Courier", version: "0.1.0" },
      capabilities: { experimentalApi: true } }).then(() => this.write({ method: "initialized", params: {} }))
      .catch(error => { child.kill(); throw error; });
  }

  write(message: object) { this.child?.stdin.write(JSON.stringify(message) + "\n"); }
  private invoke(method: string, params: object): Promise<unknown> {
    const id = ++this.sequence;
    return new Promise((ok, fail) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        fail(new Error("Codex 本地接口超时，请先检查电脑上的任务状态。"));
      }, 20000);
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

  async call<T>(method: string, params: object): Promise<T> {
    this.ready ??= this.start();
    await this.ready;
    return await this.invoke(method, params) as T;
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
        throw new Error("桌面正在使用此会话，当前 Codex CLI 不支持排队，请更新 CLI。");
      }
      throw new Error("无法确认桌面 Codex 是否收到任务。请核对电脑端队列后再决定是否重发。");
    }
  }
  close() { this.child?.kill(); }
}

function itemText(item: Item) {
  switch (item.type) {
    case "agentMessage": case "plan": return item.text ?? "";
    case "commandExecution": return "› 执行命令";
    case "fileChange": return "› 修改文件";
    case "webSearch": return "› 搜索资料";
    case "mcpToolCall": case "dynamicToolCall": return "› 调用工具";
    default: return "";
  }
}

function turnPrompt(turn?: Turn) {
  const user = turn?.items.find(i => i.type === "userMessage");
  return user ? itemPrompt(user) : "";
}

function unfinished(turn: Turn) {
  // A different app-server can report an unfinished turn as interrupted until completedAt is written.
  return turn.status === "inProgress" || (turn.status === "interrupted" && turn.completedAt == null);
}

export function promptDigest(text: string) {
  return sha(text.replace(/\r\n?/g, "\n").trim());
}

export class LocalCodex {
  readonly info: WindowInfo = { ide: "codex", target, title: "Codex 本机会话 · " + basename(process.cwd()) };
  private threads = new Map<string, Thread>();
  private selected: Thread | undefined;
  private active: View | undefined;
  private turnId = "";
  private asking: { id: RequestId; questions: Question[]; answers: Record<string, { answers: string[] }> } | undefined;
  private busy = false;
  private lastRead: { id: string; time: number; view: View; turn: string; questions: AsyncQuestion[] } | undefined;
  private readonly forms: CodexQuestions;
  private liveItems: QuestionItem[] = [];
  private readVersion = 0;
  onView?: (view: View) => void;
  constructor(readonly rpc: CodexRpc, store?: MobileStore) { this.forms = new CodexQuestions(store); }

  get selectedSession() { return this.selected?.id; }

  private activeView() {
    return this.forms.decorate({ ...this.active! }, this.turnId, openQuestions(this.liveItems));
  }

  async sessions() {
    const { data } = await this.rpc.call<{data: Thread[]}>("thread/list", {
      currentAccountOnly: true, limit: 100, sortKey: "updated_at", archived: false
    });
    this.threads = new Map(data.map(t => [t.id, t]));
    return data.map(t => ({ key: t.id, project: basename(t.cwd), title: sanitize((t.name || t.preview || "无标题").slice(0, 160)),
      selected: t.id === this.selected?.id }));
  }

  async view(force = false): Promise<View> {
    if (this.active) return this.activeView();
    const thread = this.selected;
    if (!force && thread && this.lastRead?.id === thread.id && Date.now() - this.lastRead.time < 2000)
      return this.forms.decorate(this.lastRead.view, this.lastRead.turn, this.lastRead.questions);
    const version = this.readVersion;
    const turn = thread ? (await this.rpc.call<{data: Turn[]}>("thread/turns/list", {
      threadId: thread.id, limit: 1, sortDirection: "desc", itemsView: "full"
    })).data[0] : undefined;
    if (thread !== this.selected || this.active || version !== this.readVersion) return this.view();
    return this.readTurn(thread, turn);
  }

  // A Codex question contains a plain-text mirror of its options. The chat renders
  // that item only as a card. Task history keeps the full transcript separately.
  private readTurn(thread: Thread | undefined, turn: Turn | undefined): View {
    const prompt = turnPrompt(turn);
    const questions = openQuestions(turn?.items ?? []);
    const cards = new Set(questions.map(q => q.group));
    // Hold an unfinished async item until its question metadata arrives. A
    // finished turn can also contain plain notices without an item timestamp.
    const pending = turn && unfinished(turn);
    const text = turn?.items.filter(i => !cards.has(i.id) &&
      !(pending && i.type === "agentMessage" && i.delivery === "async" && i.completedAtMs === null))
      .map(itemText).filter(Boolean).join("\n\n") ?? "";
    const session = thread?.id ?? "";
    const view = { target, title: thread ? sanitize((thread.name || thread.preview || "本机会话").slice(0, 160)) :
      "新任务 · " + basename(process.cwd()), session, prompt: sanitize(displayPrompt(prompt)).slice(0, 16000), text: sanitize(text).slice(-120000),
      busy: turn?.status === "inProgress", stop: false, question: "", choices: [], submit: false,
      revision: sha(JSON.stringify([session, turn?.id, turn?.status, prompt, text])) };
    this.readVersion++;
    if (thread) this.lastRead = { id: thread.id, time: Date.now(), view, turn: turn?.id ?? "", questions };
    return this.forms.decorate(view, turn?.id ?? "", questions);
  }

  // Read the owning desktop's persisted turns. A successful queue command is only a receipt.
  async follow(task: Task): Promise<Task | undefined> {
    const queue = task.queue;
    if (!queue) return;
    const version = this.readVersion;
    const { data } = await this.rpc.call<{ data: Turn[] }>("thread/turns/list", {
      threadId: task.session, limit: 6, sortDirection: "desc", itemsView: "full"
    });
    // Publish even when the text is unchanged: options may have been populated
    // since the previous read. Never apply an old poll after switching sessions.
    if (this.selected?.id === task.session && !this.active && version === this.readVersion && data[0]) {
      this.onView?.(this.readTurn(this.selected, data[0]));
    }
    const boundary = data.findIndex(t => t.id === queue.after);
    const newer = boundary >= 0 ? data.slice(0, boundary) : data;
    const turn = queue.turn ? data.find(t => t.id === queue.turn) :
      (queue.after && boundary < 0 ? undefined : newer.reverse().find(t => promptDigest(turnPrompt(t)) === queue.digest));
    if (!turn) return;
    const text = sanitize(turn.items.map(itemText).filter(Boolean).join("\n\n")).slice(-160000);
    if (unfinished(turn)) {
      const display = text || "桌面 Codex 正在执行，等待回复…";
      if (task.status === "tracking" && task.text === display) return;
      return { ...task, status: "tracking", text: display, queue: { ...queue, turn: turn.id } };
    }
    const done: Task = { ...task, status: turn.status === "failed" ? "failed" : turn.status === "interrupted" ? "stopped" :
      /[?？]\s*$/.test(text) ? "question" : "done", text: text || "本轮没有返回正文，请查看桌面 Codex。" };
    delete done.queue;
    return done;
  }

  async switch(revision: string, key?: string) {
    if (this.busy || this.forms.busy || (await this.view()).revision !== revision) throw new Error("会话状态已变化。");
    if (key && !this.threads.has(key)) throw new Error("会话列表已过期。");
    this.selected = key ? this.threads.get(key) : undefined;
    this.readVersion++;
    this.lastRead = undefined;
    return key ? "已切换手机查看的会话。" : "下一条消息将在当前 Courier 项目中新建 Codex 会话。";
  }

  private showQuestion() {
    const ask = this.asking;
    if (!this.active) return;
    const q = ask?.questions[0];
    this.active = { ...this.active, question: q ? sanitize(q.question) : "",
      choices: q?.options?.map(o => sanitize(o.label)) ?? [],
      revision: sha(JSON.stringify([this.turnId, ask?.id, q?.id])) };
    this.onView?.(this.activeView());
  }

  async control(revision: string, index: number, reply?: string) {
    const view = await this.view(true);
    if (!this.selected || revision !== view.revision || this.selected.id !== view.session) throw new Error("该操作已过期。");
    if (index === -1 && this.active?.stop && this.turnId) {
      await this.rpc.call("turn/interrupt", { threadId: this.selected.id, turnId: this.turnId });
      return;
    }
    if (view.asyncQuestion || (view.questionHidden && index === -5)) {
      const turn = this.active ? this.turnId : this.lastRead?.turn;
      const questions = this.active ? openQuestions(this.liveItems) : this.lastRead?.questions;
      if (!turn || !questions) throw new Error("原问题已失效。");
      return this.forms.answer(view, turn, questions, index, reply, async message => {
        if (this.active) {
          await this.rpc.call("turn/steer", { threadId: view.session, expectedTurnId: turn,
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
    if (!ask || !q || !answer || q.isSecret) throw new Error("该提问无法通过手机回答。");
    ask.answers[q.id] = { answers: [answer] };
    ask.questions.shift();
    if (!ask.questions.length) {
      this.rpc.write({ id: ask.id, result: { answers: ask.answers } });
      this.asking = undefined;
    }
    this.showQuestion();
  }

  async send(revision: string, prompt: string, options: SendPromptOptions,
    onSelected?: (session: string, title: string) => void): Promise<BridgeResponse> {
    if (this.busy || this.forms.busy) throw new Error("此会话正在执行。");
    this.busy = true;
    try {
      const before = await this.view(true);
      if (before.busy || before.question || before.revision !== revision) throw new Error("桌面会话已变化，请重新确认。");
      const previous = this.selected;
      let thread: Thread;
      const after = this.lastRead?.turn ?? "";
      try {
        ({ thread } = previous
          ? await this.rpc.call<{thread: Thread}>("thread/resume", { threadId: previous.id, excludeTurns: true })
          : await this.rpc.call<{thread: Thread}>("thread/start", { cwd: process.cwd() }));
      } catch (error) {
        if (!(error instanceof ActiveWriterError) || !previous) throw error;
        if ((await this.view(true)).revision !== revision) throw new Error("桌面会话已更新，请核对后再发送。");
        await this.rpc.enqueue(previous.id, prompt);
        return { text: "已加入桌面 Codex 队列，等待原会话接收。请勿重复发送。", metadata: { status: "queued", after } };
      }
      if ((previous && previous.id !== thread.id) || thread.status?.type === "active") throw new Error("会话正在运行或已变化。");
      this.readVersion++;
      this.selected = thread;
      this.active = { ...before, session: thread.id, title: before.session ? before.title : sanitize(prompt.slice(0, 64)),
        revision: sha(JSON.stringify([thread.id, before.revision, prompt, Date.now()])),
        prompt: sanitize(prompt), text: "", busy: true, stop: false };
      onSelected?.(thread.id, this.active.title);
      this.turnId = "";
      this.onView?.(this.activeView());
      const entries = new Map<string, string>();
      const cards = new Set<string>();
      let lastUpdate = 0;
      return await new Promise<BridgeResponse>((done, fail) => {
        const timer = setTimeout(() => fail(new Error("已到同步上限，请检查电脑上的会话。")), 3600000);
        const finish = (result: BridgeResponse) => { clearTimeout(timer); done(result); };
        const failed = (error: Error) => { clearTimeout(timer); fail(error); };
        this.rpc.onExit = () => failed(new Error("Codex 本地连接已断开。"));
        this.rpc.onEvent = ({ method, params: p, id }) => {
          if (id !== undefined) {
            if (method === "item/tool/requestUserInput" && p.threadId === thread.id && (!this.turnId || p.turnId === this.turnId) && p.questions?.length &&
                !p.questions.some(q => q.isSecret) && !this.asking) {
              this.asking = { id, questions: p.questions, answers: {} };
              this.showQuestion();
            } else {
              // Never grant execution, filesystem or external tool approval from a generic chat action.
              this.rpc.write({ id, error: { code: -32601, message: "Not supported by Courier" } });
            }
            return;
          }
          if (p?.threadId !== thread.id || !this.active) return;
          if (method === "serverRequest/resolved" && this.asking && this.asking.id === p.requestId) {
            this.asking = undefined;
            this.showQuestion();
          }
          if (method === "turn/started" && p.turn && !this.turnId) this.turnId = p.turn.id;
          if (this.turnId && (p.turnId ?? p.turn?.id ?? this.turnId) !== this.turnId) return;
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
          if (method === "item/agentMessage/delta" && p.itemId) {
            if (cards.has(p.itemId)) return;
            entries.set(p.itemId, (entries.get(p.itemId) ?? "") + (p.delta ?? ""));
          } else if ((method === "item/started" || method === "item/completed") && p.item && (asyncItem || itemText(p.item))) {
            entries.set(p.item.id, itemText(p.item));
          } else if (method === "turn/completed" && p.turn) {
            for (const item of p.turn.items ?? []) if (itemText(item)) entries.set(item.id, itemText(item));
            const result = sanitize([...entries.values()].join("\n\n"));
            const stopped = p.turn.status === "interrupted";
            finish({ text: stopped ? result + "\n任务已停止。" : result || "本轮没有返回正文，请查看 Codex。",
              metadata: { status: p.turn.status === "failed" ? "failed" : "delivered" } });
            return;
          } else return;
          const text = sanitize([...entries].filter(([id]) => !cards.has(id)).map(([, value]) => value).join("\n\n")).slice(-120000);
          this.active = { ...this.active, text };
          if (!asyncItem && Date.now() - lastUpdate < 250) return;
          lastUpdate = Date.now();
          this.onView?.(this.activeView());
          if (asyncItem && p.item && cards.has(p.item.id)) return;
          void options.onProgress?.({ phase: "working", text: "执行中", display: text });
        };
        this.rpc.call<{turn: Turn}>("turn/start", { threadId: thread.id, input: [{ type: "text", text: prompt, text_elements: [] }] })
          .then(({ turn }) => { this.turnId = turn.id; if (this.active) this.active.stop = true; }, failed);
      });
    } finally {
      delete this.rpc.onEvent;
      delete this.rpc.onExit;
      this.active = undefined;
      this.lastRead = undefined;
      this.asking = undefined;
      this.liveItems = [];
      this.busy = false;
    }
  }
}
