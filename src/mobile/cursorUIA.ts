import { execFile, spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { logger } from "../logger";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import { sha, mobileDir } from "./store";
import type { WindowInfo } from "./desktop";

// Only a definitive pre-submit failure can rule out a duplicate delivery.
export class CursorNotSubmitted extends Error {}
// Emitted only before SendInput and before invoking Send, never on a timeout.
export class CursorDesktopRequired extends CursorNotSubmitted {}

export interface NativeTab { key: string; title: string; selected: boolean }
export interface AgentChat { key: string; title: string; project: string }
export interface CursorFrame {
  sidebar?: AgentChat[] | null;
  thinking?: boolean;
  usageLabel?: string;
  pendingDraft?: boolean;
  sendTiming?: {fillMs:number;buttonMs:number;checks:number;invokeMs?:number;readMs?:number};
  reviewKey?: string; agentCommand?: string;
  formState?: string;
  freeformGroups?: number[] | null; freeformGroup?: number; customAnswered?: number[];
  keyboardAvailable?: boolean;
  tabId?: string;
  messageKey?: string; editorKey?: string;
  stamp: string; tab: string; prompt: string; text: string; question: string; choices: string[];
  busy: boolean; stop: boolean; submit: boolean; freeform: boolean; selected: number[];
  available: boolean; minimized: boolean; hint: string; tabs: NativeTab[];
}
export interface ReviewControl { action: "inspect" | "allowOnce" | "deny"; commandHash: string; key: string }
export type Operation = "read" | "sessions" | "choose" | "reply" | "submit" | "switch" | "new" | "stop" | "restore" | "send" | "review";
export type CursorCall = (op: Operation, expected?: string, index?: number, text?: string, stoppedPrompt?: string,
  review?: ReviewControl, beforeWrite?: () => void) => Promise<CursorFrame>;

async function compile() {
  const source = resolve("scripts/windows/CursorWindow.cs");
  const framework = join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319");
  const dir = join(mobileDir, "uia");
  await mkdir(dir, { recursive: true });
  const base = join(dir, "CursorWindow-" + sha(await readFile(source)).slice(0, 16));
  // Always build at service start. Never execute a pre-existing binary from a checkout.
  const build = (exe: string) => promisify(execFile)(join(framework, "csc.exe"), ["/nologo", "/target:exe", "/platform:x64", "/optimize+",
    "/reference:System.Web.Extensions.dll", ...["UIAutomationClient", "UIAutomationTypes", "WindowsBase"]
      .map(lib => "/reference:" + join(framework, "WPF", lib + ".dll")), "/out:" + exe, source],
  { windowsHide: true, timeout: 20000 });
  // Windows locks a running helper. Another Courier instance or a read-only
  // diagnostic can use a separate slot without touching the live worker.
  for (const suffix of ["", "-2", "-3"]) {
    const exe = base + suffix + ".exe";
    try { await build(exe); return exe; }
    catch (error) {
      if (!/CS0016|CS2012/.test(String((error as { stdout?: string }).stdout))) throw error;
    }
  }
  throw new Error("Cursor 辅助进程正在被其他实例使用。");
}

// Only one request is in flight. A stalled accessibility provider cannot block
// the bridge indefinitely. Never retry an action whose outcome is unknown.
export class CursorUIA {
  private executable: Promise<string> | undefined;
  private worker: ReturnType<typeof this.start> | undefined;
  private tail: Promise<void> = Promise.resolve();
  private disabledUntil = 0;
  private closed = false;
  private opening = false;

  private start(exe: string) {
    const child = spawn(exe, [], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    const lines = createInterface({ input: child.stdout });
    const responses = lines[Symbol.asyncIterator]();
    const clear = () => { if (this.worker?.child === child) this.worker = undefined; };
    child.on("exit", clear);
    child.on("error", clear);
    child.stdin.on("error", clear);
    return { child, responses };
  }

  private request<T>(command: object, beforeWrite?: () => void): Promise<T> {
    const run = async () => {
      this.executable ??= compile().catch(error => { this.executable = undefined; throw error; });
      const exe = await this.executable;
      if (this.closed) throw new Error("Cursor 连接已关闭。");
      const worker = this.worker ??= this.start(exe);
      // Include the bounded composer readiness checks as well as typing and read-back.
      const sending = "op" in command && command.op === "send";
      const timer = setTimeout(() => worker.child.kill(), sending ? 20000 : 9000);
      try {
        beforeWrite?.();
        worker.child.stdin.write(JSON.stringify(command) + "\n");
        const response = await worker.responses.next();
        if (response.done) throw new Error("Cursor 无障碍服务未响应，请检查电脑是否已解锁、Cursor 窗口是否可用。");
        const row = JSON.parse(response.value);
        if (!row.ok && row.notSubmitted === true && row.needsDesktop === true)
          throw new CursorDesktopRequired(row.error);
        if (!row.ok) throw row.notSubmitted === true ? new CursorNotSubmitted(row.error) : new Error(row.error);
        return row.data as T;
      } finally { clearTimeout(timer); }
    };
    const result = this.tail.then(run);
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  async windows(): Promise<WindowInfo[]> {
    if (this.closed || Date.now() < this.disabledUntil) return [];
    try {
      const rows = await this.request<{target: string; title: string; agentWindow?: boolean}[]>({op:"list"});
      return rows.map(w => ({ target:w.target, ide:"cursor", title:TextSecurityGuard.sanitizeOutbound(w.title).slice(0,180),
        ...(w.agentWindow ? {agentWindow:true} : {}) }));
    } catch {
      this.disabledUntil = Date.now() + 60000;
      logger.warn("无法启动 Cursor 无障碍接口，请检查 Windows .NET Framework 4.8。");
      return [];
    }
  }

  async openAgents() {
    if (this.opening) return "正在打开 Cursor Agents。";
    this.opening = true;
    try {
      const until = Date.now() + 9000;
      do {
        const result = await this.request<"existing"|"requested"|"waiting">({op:"openAgents"});
        if (result === "existing") return "Cursor Agents 已打开。";
        if (result === "requested") return "已请求打开 Cursor Agents。";
        await delay(750);
      } while (Date.now() < until && !this.closed);
      throw new Error("未找到 Agents 入口，请检查 Cursor 版本和窗口是否已最小化。");
    } finally { this.opening = false; }
  }

  forWindow(target: string): CursorCall {
    return (op, expected, index, text, stoppedPrompt, review, beforeWrite) =>
      this.request<CursorFrame>({ op, target, expected, index, text, stoppedPrompt, review }, beforeWrite);
  }

  close() { this.closed = true; this.worker?.child.kill(); }
}
