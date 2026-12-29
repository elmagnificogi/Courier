import { viewState } from "../tasks/TaskFlow";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { config, enabledAdapterNames, ideDisplayName, IdeTarget } from "../config";
import { logger } from "../logger";
import type { QuickMenu } from "./quickMenu";
import type { View, WindowInfo } from "../mobile/desktop";
import type { LocalCodex } from "../mobile/localCodex";
import type { Task } from "../mobile/store";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import type { BridgeResponse, SendPromptOptions } from "../types";
import { claimLocalTask, queueBoundary } from "../tasks/localOwnership";

type Agent = Pick<LocalCodex, "info" | "sessions" | "view" | "send" | "onView"> & {
  switch(revision: string, key?: string): Promise<string>;
  control(revision: string, index: number, text?: string): Promise<string | void>;
  follow?: LocalCodex["follow"];
  close?: () => void;
  rpc?: Pick<LocalCodex["rpc"], "close">;
};

export interface LocalSource {
  windows(): Promise<WindowInfo[]>;
  open(info: WindowInfo, lastTask: () => Task | undefined): Agent;
}

const clean = (text: string) => TextSecurityGuard.sanitizeOutbound(text);
export const cdpOnly = "本机入口不支持这项操作。需要附件、模式或模型控制时，请用 /targets 选择对应的 CDP 调试窗口。";
const changed = "本机窗口或会话已变化，请重新选择「切换已有窗口」或「切换会话」。";
const noQuestion = "当前没有可操作的提问。发送 /question 查看当前状态。";

export let imSource: LocalSource | undefined;
let lastScan: WindowInfo[] = [];

export function imStatus(cdp: IdeTarget | null) {
  const selected = preferredLocal(lastScan, cdp);
  return { ide: selected?.ide ?? cdp, access: selected ? "local" : cdp ? config.bridgeBackendMode : null,
    local: [...new Set(lastScan.map(row => row.ide))] };
}

// Load only in the service, not HTTP clients or API mode. node:sqlite is
// optional for CDP-only installations on Node 20.
export async function startImLocal() {
  if (config.bridgeBackendMode !== "cdp" || process.env.COURIER_IM_LOCAL === "0") return;
  if (!enabledAdapterNames().some(adapter => adapter !== "http" && adapter !== "email")) return;
  try {
    const { openLocalAccess } = await import("../mobile/localAccess");
    const access = openLocalAccess();
    let pending: Promise<WindowInfo[]> | undefined;
    let scanned = 0;
    let codex: WindowInfo | undefined;
    let checked = 0;
    const probe = async () => {
      if (Date.now() - checked < (codex ? 300000 : 30000)) return codex;
      const agent = access.codex();
      codex = undefined;
      if (agent) {
        const timer = setTimeout(() => agent.rpc.close(), 5000);
        try {
          await agent.rpc.call("thread/list", { currentAccountOnly: true, limit: 1, archived: false });
          codex = agent.info;
        } catch {
          logger.warn("Codex 本机接口暂不可用，将继续检查调试窗口。");
        } finally { clearTimeout(timer); agent.rpc.close(); }
      }
      checked = Date.now();
      return codex;
    };
    const scan = async () => {
      const [rows, local] = await Promise.all([access.cursor?.windows() ?? [], probe()]);
      lastScan = local ? [...rows, local] : rows;
      scanned = Date.now();
      return lastScan;
    };
    const source: LocalSource = {
      async windows() {
        if (Date.now() - scanned < 1500) return lastScan;
        return pending ??= scan().finally(() => { pending = undefined; });
      },
      open(info, lastTask) {
        const agent = info.ide === "cursor" ? access.window(info, lastTask) : access.codex();
        if (!agent) throw new Error(changed);
        return agent;
      }
    };
    const ready = await source.windows();
    imSource = source;
    return ready;
  } catch {
    logger.warn("本机接入未启用，请检查 Node.js 版本和本机 IDE。保留 CDP 接入。");
  }
}

export function preferredLocal(rows: WindowInfo[], cdp: IdeTarget | null) {
  const preferred = config.bridgeIdeTarget;
  const match = rows.find(row => row.ide === preferred);
  if (match) return match;
  if (cdp) return rows.find(row => row.ide === cdp);
  return rows[0];
}

export function localLabel(info: WindowInfo) {
  if (info.ide === "cursor" && info.agentWindow) return "Cursor · Agents";
  return ideDisplayName(info.ide) + (info.ide === "cursor" ? " · 本机窗口" : " · 本机会话");
}

function questionText(view: View) {
  const choices = view.choices.map((choice, i) => (i + 1) + ". " + choice + (view.selected?.includes(i) ? " ✓" : ""));
  const hints = [choices.length ? "/pick 1 选择第 1 项" : "",
    view.freeformGroup ? "/answer 内容 自填第 " + view.freeformGroup + " 题" :
      view.freeform || view.target === "codex:local" ? "/answer 内容 自填回答" : "",
    view.submit ? "选好后发 /submit 提交" : ""].filter(Boolean);
  return clean([view.question, ...choices, hints.join("，")].join("\n"));
}

function unavailable(view: View) {
  if (view.minimized) return "Cursor 已最小化，请发送 /restore 还原窗口。";
  return view.questionHint || "当前会话只读，请用 /sessions 返回可操作的窗口。";
}

// One instance per IM conversation. The Codex process may be recycled without
// dropping the selected thread, the Cursor tab identity or an answer draft.
export class LocalChat {
  private readonly agent: Agent;
  private lastTask?: Task;
  private tab = "";
  private archive = "";
  private questionRevision = "";
  private switching = false;
  private controlling = false;
  private running = false;
  private idle: NodeJS.Timeout | undefined;
  private listRevision = "";

  constructor(readonly info: WindowInfo, source: LocalSource) {
    this.agent = source.open(info, () => this.lastTask);
  }

  get busy() { return this.running || this.switching || this.controlling; }
  get hasQuestion() { return !!this.questionRevision; }
  get label() { return localLabel(this.info); }

  close() {
    clearTimeout(this.idle);
    this.agent.rpc?.close();
    this.agent.close?.();
  }

  private touch() {
    if (!this.agent.rpc) return;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      if (this.busy) this.touch();
      else this.agent.rpc?.close();
    }, 300000).unref();
  }

  private async read() {
    this.touch();
    const view = await this.agent.view(true);
    if (this.archive && (!view.readOnly || view.session !== this.archive)) throw new Error(changed);
    if (this.tab && !view.readOnly && this.tab !== view.tabKey) throw new Error(changed);
    return view;
  }

  private show(view: View) {
    this.questionRevision = view.question ? view.revision : "";
    return view.question ? questionText(view) : "";
  }

  async list() {
    this.touch();
    const before = await this.agent.view(true);
    const rows = await this.agent.sessions();
    this.listRevision = before.revision;
    return { targetId: this.info.target, rows };
  }

  async select(targetId: string, key: string) {
    if (this.busy) return "busy" as const;
    if (this.info.target !== targetId || !this.listRevision) return "stale" as const;
    await this.change(key);
    return "selected" as const;
  }

  async change(key?: string, sameProject = false) {
    if (this.busy) throw new Error("本机任务尚未结束，请稍后再切换会话。");
    this.switching = true;
    this.touch();
    try {
      const view = await this.agent.view(true);
      if (sameProject) {
        if (this.info.target !== "codex:local") throw new Error("请先选择 Codex 本机会话。");
        const rows = await this.agent.sessions();
        key = rows.find(row => view.session ? row.key === view.session : row.projectKey === view.projectKey)?.projectKey;
        if (!key) throw new Error("请先用「切换会话」选择目标项目中的一条对话，再点「本项目新对话」。");
      }
      if (key && this.info.ide === "cursor" && view.revision !== this.listRevision) throw new Error(changed);
      const release = this.info.ide === "cursor" ? claimLocalTask(view) : undefined;
      const message = await this.agent.switch(view.revision, key).finally(() => release?.());
      this.tab = "";
      this.archive = key?.startsWith("history:") ? key.slice("history:".length) : "";
      this.questionRevision = this.listRevision = "";
      const current = await this.read();
      this.tab = current.tabKey || "";
      return message;
    } finally { this.switching = false; }
  }

  async describe(command: string) {
    const view = await this.read();
    const question = this.show(view);
    if (command === "/last") return [view.text, question].filter(Boolean).join("\n\n") || unavailableOrEmpty(view);
    if (command === "/question") return question || (view.readOnly ? unavailable(view) : "当前没有待回答的提问。");
    const state = viewState(view);
    const status = state === "readonly" ? unavailable(view) : state === "question" ? "等待回答" :
      state === "running" || this.running ? "执行中" : state === "failed" ? "执行失败" :
      state === "stopped" ? "已停止" : "空闲";
    const hint = !view.session && this.info.ide === "codex"
      ? (view.projectKey ? "下一条消息将在上方项目中新建对话。" : "下一条消息将在 Courier 工作目录新建会话。发送 /sessions 可选已有项目。") : "";
    return [this.label + " · " + view.title, status, question, hint].filter(Boolean).join("\n");
  }

  async questionMenu(): Promise<QuickMenu> {
    const view = await this.read();
    const description = this.show(view) || (view.readOnly ? unavailable(view) : "当前没有待回答的提问。");
    const token = " #" + view.revision.slice(0, 12);
    const buttons = view.choices.slice(0, 4).map((_, i) => ({
      label: "选择" + (i + 1), input: "/pick " + (i + 1) + token
    }));
    if (view.submit) buttons.push({ label: "提交选择", input: "/submit" + token });
    buttons.push({ label: "返回菜单", input: "返回菜单" });
    return { title: this.label + " · 当前提问", description, buttons };
  }

  async control(command: string) {
    if (this.controlling || this.switching) return "正在操作，请勿重复提交。";
    this.controlling = true;
    try {
      const view = await this.read();
      if (!/^\/(?:choose|pick|answer)\s+\S|^\/(?:stop|restore|submit)(?: #[a-f0-9]{12})?$/.test(command))
        return "查看 /question，按提示发送 /pick 编号、/answer 内容或 /submit。";
      const token = command.startsWith("/answer") ? null : / #([a-f0-9]{12})$/.exec(command);
      if (token && token[1] !== view.revision.slice(0, 12)) return "原问题已过期，请重新查看「当前提问」。";
      if (token) command = command.slice(0, token.index);
      if (command === "/restore") {
        if (!view.minimized) return "当前窗口无需还原。";
        return await this.agent.control(view.revision, -5) || "已请求还原窗口。";
      }
      if (view.readOnly) return unavailable(view);
      if (command === "/stop") {
        if (!view.stop) return "当前任务无法在此停止，请在电脑端检查。/cancel 只取消等待。";
        return await this.agent.control(view.revision, -1) || "已请求停止当前任务。";
      }
      if (!view.question) { this.questionRevision = ""; return noQuestion; }
      if (view.revision !== this.questionRevision) return "请先核对当前问题，再次发送答案。\n" + this.show(view);
      const arg = command.replace(/^\/\w+\s*/, "").trim();
      const custom = /^\/answer(?:\s|$)/.test(command);
      const index = custom ? -3 : command === "/submit" ? -2 :
        /^[a-z]$/i.test(arg) ? arg.toUpperCase().charCodeAt(0) - 65 : /^\d+$/.test(arg) ? Number(arg) - 1 : -1;
      if (index === -2 && !view.submit) return "此题不需要单独提交。";
      if (index === -1 || index >= view.choices.length) return "请发送 /pick 加选项编号。";
      if (custom && (!arg || arg.length > 16000 || !TextSecurityGuard.evaluatePrompt(arg).allowed)) return "回答为空、过长或被安全策略拦截。";
      const notice = await this.agent.control(view.revision, index, custom ? arg : undefined);
      this.questionRevision = "";
      const next = await this.read().catch(() => undefined);
      const question = next ? this.show(next) : "";
      return [notice || "已提交回答。", question].filter(Boolean).join("\n");
    } finally { this.controlling = false; }
  }

  async send(prompt: string, options: SendPromptOptions): Promise<BridgeResponse> {
    const signal = options.signal;
    if (!signal) return this.track(prompt, options);
    const cancelled = { text: "已取消等待，电脑上的任务可能仍在执行。", metadata: { status: "interrupted" } };
    if (signal.aborted) return cancelled;
    // Releasing an IM reply must not kill an app-server turn. The RPC keeps
    // its ownership and can still accept /stop until it actually finishes.
    let cancel!: () => void;
    const aborted = new Promise<BridgeResponse>(resolve => {
      cancel = () => resolve(cancelled);
      signal.addEventListener("abort", cancel, { once: true });
    });
    try { return await Promise.race([this.track(prompt, options), aborted]); }
    finally { signal.removeEventListener("abort", cancel); }
  }

  private async track(prompt: string, options: SendPromptOptions): Promise<BridgeResponse> {
    if (this.busy) throw new Error("此会话仍在执行，请先查看 /progress。");
    if (prompt.length > 16000) throw new Error("本机入口每条消息最多 16000 个字符。");
    this.running = true;
    let release: (() => void) | undefined;
    try {
      const view = await this.read();
      if (view.readOnly) throw new Error(unavailable(view));
      if (view.question) throw new Error("当前有待回答的问题，未发送新任务。\n" + this.show(view));
      if (view.busy) throw new Error("当前任务仍在执行，未重复提交。");
      options.signal?.throwIfAborted();
      this.tab = view.tabKey || "";
      this.questionRevision = "";
      const task: Task = { id: randomUUID(), target: view.target, session: view.session, title: view.title,
        prompt: clean(prompt), text: "", status: "running", at: Date.now() };
      release = claimLocalTask(view);
      this.agent.onView = next => {
        if (options.signal?.aborted || (task.queue && (!task.queue.turn || task.queue.turn !== next.turnId))) return;
        const state = viewState(next);
        if (state !== "question") this.questionRevision = "";
        if (state === "question" && this.questionRevision !== next.revision) {
          const text = this.show(next);
          void options.onProgress?.({ phase: "waiting", text, display: [next.text, text].filter(Boolean).join("\n\n") });
        }
      };
      const result = await this.agent.send(view.revision, prompt, options, (session, title) => {
        task.session = session;
        task.title = title;
      });
      if ((result.metadata?.status === "queued" || result.metadata?.status === "tracking") && this.agent.follow) {
        task.status = result.metadata.status;
        task.text = result.text;
        task.queue = queueBoundary(result, prompt);
        await options.onProgress?.({ phase: "working", text: task.text });
        let readFailures = 0;
        while (task.queue) {
          await delay(1500, undefined, { signal: options.signal });
          const next = await this.agent.follow(task).then(result => {
            readFailures = 0;
            return result;
          }).catch(() => {
            if (++readFailures >= 20) throw new Error("连续无法读取桌面队列，跟踪已中断。请核对原会话，避免重复发送。");
            return undefined;
          });
          if (!next) continue;
          if (!next.queue) return { text: next.text, metadata: { status: next.status } };
          Object.assign(task, next);
          if (next.status !== "question") await options.onProgress?.({ phase: "working", text: "执行中", display: task.text });
        }
      }
      if (result.metadata?.stopped) this.lastTask = { ...task, status: "stopped", at: Date.now() };
      return result;
    } finally {
      delete this.agent.onView;
      release?.();
      this.running = false;
      this.touch();
    }
  }
}

function unavailableOrEmpty(view: View) {
  return view.readOnly ? unavailable(view) : "当前会话还没有助手回复。";
}
