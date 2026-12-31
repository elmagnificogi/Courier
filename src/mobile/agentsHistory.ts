import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CursorRecord, Transcript } from "./cursorHistory";
import type { View } from "./desktop";
import type { Task } from "./store";

// Only this narrow pre-click failure can follow a composer consuming its
// draft. Focus, access and stale-tab rejections never qualify for recovery.
export const draftNotices = ["找不到 Cursor 发送按钮，已保留草稿。","Cursor 发送按钮未就绪，已保留草稿。"] as const;
export function draftReceipt(task: Task) {
  return task.target.startsWith("cursor:uia-") && task.status==="failed" && task.failure==="delivery" &&
    !!task.submittedAt && !task.turnId && draftNotices.some(text=>task.text===text);
}

// Some transcripts only timestamp a user message to the minute. Missing
// timestamps or a truncated interval cannot rule out another identical turn.
export function receiptCandidates(task: Task, history: {turns: Transcript[]; next: string}, until: number) {
  if (!task.startedAt || !task.prompt) return;
  const sent = task.submittedAt || task.startedAt;
  const earliest = Math.floor(sent/60000)*60000;
  const deadline = Math.min(until,task.receiptUntil ?? until);
  if (history.next && (history.turns.at(-1)?.startedAt ?? Infinity) >= earliest) return;
  const matches = history.turns.filter(t => t.prompt === task.prompt && (!task.previousTurn || t.turnId !== task.previousTurn) &&
    (!t.startedAt || (t.startedAt >= (t.startedAt%60000 === 0 ? earliest : Math.floor(sent/1000)*1000) &&
      t.startedAt <= deadline)));
  if (matches.some(t => !t.startedAt || !t.turnId)) return;
  return matches;
}

export function recoverAgentsTask(task: Task, view: View, history: { turns: Transcript[]; next: string }): Task | undefined {
  const follow = task.status === "done" && task.provisional;
  const interrupted = task.status === "interrupted" && !!task.turnId && !task.detached;
  const draft = draftReceipt(task);
  if ((!follow && !interrupted && !draft && (task.status !== "failed" || task.failure !== "unconfirmed")) || !task.startedAt ||
      task.target !== view.target || task.session !== view.session || task.title !== view.title ||
      !view.turnId || view.busy || view.question || view.questionHidden || view.readOnly ||
      history.turns[0]?.turnId !== view.turnId) return;
  const candidates = task.turnId
    ? history.turns.filter(t=>t.turnId === task.turnId && t.prompt === task.prompt)
    : receiptCandidates(task,history,task.at);
  const turn = candidates?.[0];
  if (follow && task.turnId && candidates?.length === 1 && turn && (turn.failed || turn.stopped)) {
    const corrected:Task = { ...task, provisional:false, status:turn.stopped ? "stopped" : "failed",
      text:turn.text || (turn.stopped ? "任务已停止。" : "Cursor 执行失败。") };
    if (turn.failed && !turn.stopped) corrected.failure = "execution";
    delete corrected.finalStart;
    delete corrected.artifacts;
    return corrected;
  }
  if (candidates?.length !== 1 || !turn?.startedAt || !turn.turnId || !turn.text.trim() ||
      turn.failed || turn.stopped || turn.stepsOnly || (task.turnId && task.turnId !== turn.turnId)) return;
  if (turn.turnId === view.turnId && (view.failed || view.stopped || view.prompt !== turn.prompt ||
      view.startedAt !== turn.startedAt || !view.text.endsWith(turn.text))) return;
  // Do not clear a draft error for a streaming step or a later unrelated send.
  if (draft && (!turn.ended || !task.previousTurn || history.turns[1]?.turnId !== task.previousTurn ||
      turn.turnId !== view.turnId || turn.startedAt < Math.floor(task.submittedAt!/1000)*1000)) return;
  if (!turn.ended && turn.pendingTool) return;
  if (turn.turnId === task.previousTurn || (follow && !turn.ended &&
      (task.text === turn.text || task.text.startsWith(turn.text)))) return;
  const recovered: Task = { ...task, status:"done", turnId:turn.turnId, text:turn.text,
    provisional: !turn.ended, ...(follow ? {} : {recoveredReceipt:true}) };
  if (task.text !== turn.text) { delete recovered.finalStart; delete recovered.artifacts; }
  delete recovered.failure;
  delete recovered.awaitingReceipt;
  return recovered;
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// The standalone Agents host has its own index. Never enumerate its chats to
// a remote device or use the Agents window title as an IDE project path.
export class AgentsHistory {
  private entries = new Map<string, { stamp: string; title: string }>();
  private index: Promise<Map<string,string>> | undefined;
  private until = 0;
  private directoryStamp = -1;

  constructor(private readonly root = join(homedir(), ".grok", "agent-host-daemon"),
    private readonly cursorRoot = join(homedir(), ".cursor")) {}

  private async transcript(base: string, project: string, id: string, title: string): Promise<CursorRecord | undefined> {
    const projects = join(base,"projects");
    if (relative(projects,dirname(project))) return;
    const logs = join(project,"agent-transcripts");
    const session = join(logs,id);
    for (const path of [base,projects,project,logs,session]) {
      if (!(await lstat(path)).isDirectory()) return;
    }
    const file = join(session,id+".jsonl");
    const stat = await lstat(file);
    if (stat.isFile() && stat.size) return {id,title,file,time:stat.mtimeMs};
  }

  private async indexedTitle(id: string) {
    const dir = join(this.root, "sessions", id);
    const file = join(dir, "session.sqlite");
    const stat = await lstat(file).catch(e=>{
      if (e.code !== "ENOENT") throw e;
    });
    if (!stat) return ""; // An unused or just-created session directory.
    if (!stat.isFile()) throw new Error("Invalid session index");
    const wal = await lstat(file+"-wal").catch(e => {
      if (e.code !== "ENOENT") throw e;
    });
    if (wal && !wal.isFile()) throw new Error("Invalid session journal");
    const stamp = [stat.mtimeMs, stat.size, wal?.mtimeMs, wal?.size].join("/");
    const old = this.entries.get(id);
    if (old?.stamp === stamp) return old.title;
    const db = new DatabaseSync(file, {readOnly:true, timeout:25});
    try {
      const row = db.prepare("SELECT json_extract(value,'$.title') AS title, json_extract(value,'$.isArchived') AS archived FROM ItemTable WHERE key='agentHost:listingProjection'").get();
      const manifest = db.prepare("SELECT json_extract(value,'$.sessionId') AS id FROM ItemTable WHERE key='agentHost:sessionManifest'").get();
      if (!row || row.archived || typeof row.title !== "string") return "";
      if (manifest?.id !== id) throw new Error("Invalid session metadata");
      const title = row.title.trim();
      this.entries.set(id, {stamp,title});
      return title;
    } finally { db.close(); }
  }

  // Some desktop sessions have a manifest but no title in the daemon yet.
  // Never fall back through an archived, mismatched or malformed projection.
  async permitsDesktopRecord(id:string,title:string) {
    if (!uuid.test(id)) return false;
    const dir=join(this.root,"sessions",id);
    const stat=await lstat(dir).catch(e=>{if (e.code!=="ENOENT") throw e;});
    if (!stat) return true;
    if (!stat.isDirectory()) return false;
    const file=join(dir,"session.sqlite");
    if (!(await lstat(file).catch(()=>undefined))?.isFile()) return false;
    const db = new DatabaseSync(file,{readOnly:true,timeout:25});
    try {
      const manifest=db.prepare("SELECT json_extract(value,'$.sessionId') AS id FROM ItemTable WHERE key='agentHost:sessionManifest'").get();
      const row=db.prepare("SELECT json_extract(value,'$.title') AS title,json_extract(value,'$.isArchived') AS archived FROM ItemTable WHERE key='agentHost:listingProjection'").get();
      return manifest?.id===id && !!row && !row.archived && (!row.title || row.title===title);
    } finally { db.close(); }
  }

  private async scan(dir: string) {
    const titles = new Map<string,string>();
    const ids = (await readdir(dir,{withFileTypes:true})).filter(d=>d.isDirectory() && uuid.test(d.name)).map(d=>d.name);
    const present = new Set(ids);
    for (const id of this.entries.keys()) if (!present.has(id)) this.entries.delete(id);
    // Bound synchronous SQLite work per event-loop iteration. A duplicate
    // title remains ambiguous even when only one chat has a readable log.
    for (const id of ids) {
      const title = await this.indexedTitle(id);
      if (title) titles.set(title, titles.has(title) ? "" : id);
    }
    this.until = Date.now()+5000;
    return titles;
  }

  invalidate() {
    this.entries.clear();
    this.index = undefined;
    this.directoryStamp = -1;
    this.until = 0;
  }

  find(title:string, issue?:(reason:string)=>void) {
    return this.findIndexed(title, issue);
  }

  async findIndexed(title: string, issue?: (reason:string)=>void, onIndexed?:(count:number)=>void): Promise<CursorRecord | undefined> {
    const unavailable = (reason:string) => { issue?.(reason); return undefined; };
    if (!title || /^(Cursor Agents|New (Chat|Agent)|新建聊天|新对话|新建智能体)$/i.test(title)) return unavailable("请打开已命名的 Agents 会话");
    const sessions = join(this.root,"sessions");
    const dir = await lstat(sessions).catch(()=>undefined);
    if (!dir) return unavailable("未找到 Agents 会话索引");
    if (!dir.isDirectory() || !(await lstat(this.root)).isDirectory()) return;
    if (!this.index || this.directoryStamp !== dir.mtimeMs || (this.until && this.until < Date.now())) {
      this.directoryStamp = dir.mtimeMs;
      this.until = 0;
      this.index = this.scan(sessions).catch(() => {
        this.until = Date.now()+1000;
        return new Map<string,string>();
      });
    }
    const index = await this.index;
    const id = index.get(title);
    if (id !== undefined) onIndexed?.(id === "" ? 2 : 1);
    if (!id) return unavailable(id === "" ? "有多个同名 Agents 会话" :
      index.size ? "会话标题与 Agents 索引不符" : "暂时无法读取 Agents 索引");
    if (!(await lstat(join(sessions,id))).isDirectory() || await this.indexedTitle(id) !== title) return;
    const config = join(this.root, "data.sqlite");
    if (!(await lstat(config)).isFile()) return;
    const db = new DatabaseSync(config,{readOnly:true, timeout:25});
    let configRow;
    try {
      configRow = db.prepare(`SELECT json_extract(value,'$.projectDir') AS dir,
        json_extract(value,'$.workspacePaths') AS workspaces FROM ItemTable WHERE key=?`)
        .get("agentHostDaemon:execConfig:"+id);
    } finally { db.close(); }
    const dirPath = configRow?.dir;
    if (typeof dirPath !== "string" || !isAbsolute(dirPath)) return unavailable("缺少 Agents 项目配置");
    const project = resolve(dirPath);
    // The native Agents host can store a project's transcripts under either root.
    const base = [this.root,this.cursorRoot].find(root=>!relative(join(root,"projects"),dirname(project)));
    if (!base) return unavailable("Agents 记录位于未识别的目录");
    const record = await this.transcript(base,project,id,title).catch(()=>undefined);
    if (record) return record;
    const missing = () => unavailable("未找到该会话的正文记录");
    if (base !== this.root || typeof configRow?.workspaces !== "string") return missing();
    // Migrated sessions can retain the original transcript in Cursor's
    // workspace. Derive the exact folder from the indexed workspace only.
    const paths: unknown = JSON.parse(configRow.workspaces);
    if (!Array.isArray(paths) || paths.length !== 1 || typeof paths[0] !== "string" || !isAbsolute(paths[0])) return missing();
    const name = paths[0].replace(/:/g,"").replace(/[\\/ ]/g,"-");
    if (!name || name === "." || name === "..") return missing();
    return await this.transcript(this.cursorRoot,join(this.cursorRoot,"projects",name),id,title).catch(()=>undefined) ?? missing();
  }
}
