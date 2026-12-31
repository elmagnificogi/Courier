import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sha } from "./store";
import { AgentsHistory } from "./agentsHistory";
import type { CursorRecord } from "./cursorHistory";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const directory = async (path: string) => (await lstat(path).catch(()=>undefined))?.isDirectory() === true;
const folders = async (path: string) => (await readdir(path,{withFileTypes:true}).catch(()=>[]))
  .filter(e=>e.isDirectory()).map(e=>e.name);

// Cursor has used several per-user profile layouts. A title is only a lookup
// key. Each reader must still verify the indexed UUID and its transcript.
export class AgentsCatalog {
  private stores: AgentsHistory[] = [];
  private until = 0;
  private discovering: Promise<AgentsHistory[]> | undefined;
  private legacy: { title:string; records:CursorRecord[]; issue:string; until:number } | undefined;
  private readonly cursor: string;

  constructor(private readonly home = homedir(), private readonly roaming = process.env.APPDATA) {
    this.cursor = join(home,".cursor");
  }

  invalidate() {
    this.discovering = undefined;
    this.stores = [];
    this.until = 0;
    this.legacy = undefined;
  }

  private async discover() {
    const stores: AgentsHistory[] = [];
    const add = async (root:string) => {
      if (await directory(join(root,"sessions"))) stores.push(new AgentsHistory(root,this.cursor));
    };
    const profile = async (root:string) => {
      await add(root);
      const backends = join(root,"backends");
      if (await directory(backends)) for (const backend of await folders(backends))
        await add(join(backends,backend));
    };
    const grok = join(this.home,".grok");
    if (await directory(grok)) for (const name of await folders(grok))
      if (/^agent-host-daemon(?:-[\w.-]+)?$/.test(name)) await profile(join(grok,name));
    for (const name of await folders(this.home)) {
      if (/^\.(cursor-agents|molten-glass)(?:-[\w.-]+)?$/.test(name)) await profile(join(this.home,name));
    }
    return stores;
  }

  private async readers(): Promise<AgentsHistory[]> {
    if (Date.now() < this.until) return this.stores;
    const task = this.discovering ??= this.discover();
    try {
      const stores = await task;
      if (this.discovering !== task) return this.readers();
      this.stores = stores;
      this.until = Date.now()+15000;
      return stores;
    } finally {
      if (this.discovering === task) this.discovering = undefined;
    }
  }

  // Some versions have no daemon store. Use only metadata keyed by the
  // transcript UUID in Cursor's existing globalStorage, never scan unrelated chat bodies.
  private async legacyRecords(title:string, issue:(reason:string)=>void) {
    const projects = join(this.cursor,"projects");
    if (!this.roaming || !(await directory(this.cursor)) || !(await directory(projects))) {
      issue("未找到 Agents 索引或 Cursor 项目目录");
      return;
    }
    const dbFile = join(this.roaming,"Cursor","User","globalStorage","state.vscdb");
    if (!(await lstat(dbFile).catch(()=>undefined))?.isFile()) {
      issue("未找到 Agents 和 Cursor 会话索引");
      return;
    }
    const db = new DatabaseSync(dbFile,{readOnly:true,timeout:50});
    try {
      const query = db.prepare(`SELECT json_extract(value,'$.composerId') AS id,
        json_extract(value,'$.name') AS title, json_extract(value,'$.isArchived') AS archived,
        json_extract(value,'$.workspaceIdentifier.uri.fsPath') AS folder
        FROM cursorDiskKV WHERE key=? AND json_valid(CAST(value AS TEXT))`);
      const found: CursorRecord[] = [];
      for (const project of await folders(projects)) {
        const logs = join(projects,project,"agent-transcripts");
        if (!(await directory(logs))) continue;
        for (const id of await folders(logs)) {
          if (!uuid.test(id)) continue;
          const row = query.get("composerData:"+id);
          if (row?.id !== id || row.archived || typeof row.title !== "string" || row.title.trim() !== title) continue;
          if (typeof row.folder === "string" &&
              row.folder.replace(/:/g,"").replace(/[\\/ ]/g,"-").toLowerCase() !== project.toLowerCase()) {
            issue("Cursor 会话与项目目录不符");
            return;
          }
          const file = join(logs,id,id+".jsonl");
          const stat = await lstat(file).catch(()=>undefined);
          if (!stat?.isFile() || !stat.size) { issue("Cursor 会话没有可用的正文记录"); return; }
          found.push({id,title,file,time:stat.mtimeMs});
        }
      }
      if (!found.length) issue("Cursor 项目索引没有匹配当前标签");
      return found;
    } finally { db.close(); }
  }

  // Restore a read-only watch only for the exact validated transcript that
  // produced the receipt. A title or the newest same-named chat isn't proof.
  async bound(title:string, proof:string) {
    if (!proof) return;
    const matches = (r:CursorRecord) => r.title===title && sha(JSON.stringify([r.id,r.file]))===proof;
    const row = await this.find(title,undefined,async rows=>{
      const valid=rows.filter(matches);
      return valid.length===1 ? valid[0] : undefined;
    });
    return row && matches(row) ? row : undefined;
  }

  async find(title:string, issue?:(reason:string)=>void,
    select?:(candidates:readonly CursorRecord[])=>Promise<CursorRecord | undefined>): Promise<CursorRecord|undefined> {
    if (!title || /^(Cursor Agents|New (Chat|Agent)|新建聊天|新对话|新建智能体)$/i.test(title)) {
      issue?.("请打开已命名的 Agents 会话");
      return;
    }
    const stores = await this.readers();
    let found:CursorRecord|undefined;
    let reason = "";
    let matches = 0;
    let indexedIssue = "";
    for (const store of stores) {
      let indexed = false;
      const record = await store.findIndexed(title, value=>{reason=value;}, count=>{matches+=count; indexed=true;});
      if (indexed) indexedIssue = reason;
      // Even an unreadable second transcript makes a title ambiguous.
      if (matches > 1) {
        issue?.("有多个同名 Agents 会话");
        return;
      }
      if (record) found = record;
    }
    if (found) return found;
    // 3.37 can have an empty daemon projection for a live desktop chat.
    // Do not override a positive, ambiguous or unreadable indexed match.
    if (matches) { issue?.(indexedIssue || reason); return; }
    let cached = this.legacy;
    if (cached?.title !== title || cached.until <= Date.now()) {
      let reason = "";
      const records = await this.legacyRecords(title, value=>{reason=value;});
      cached = {title,records:records ?? [],issue:reason,until:Date.now()+5000};
      this.legacy = cached;
    }
    if (!cached.records.length) { issue?.(reason || cached.issue); return; }
    // Cache metadata only. A new turn can arrive at any time, and a cached
    // directory must not redirect a lookup through a replacement link.
    const candidates: CursorRecord[] = [];
    for (const record of cached.records) {
      for (const store of stores) if (!await store.permitsDesktopRecord(record.id,title)) {
        issue?.("Agents 索引与会话记录不一致"); return;
      }
      let dir = dirname(record.file);
      while (dir !== this.home) {
        if (!(await directory(dir)) || dirname(dir) === dir) {
          issue?.("Cursor 会话目录已变化，请重新同步");
          return;
        }
        dir = dirname(dir);
      }
      const info = await lstat(record.file).catch(()=>undefined);
      if (!info?.isFile() || !info.size) { issue?.("Cursor 会话没有可用的正文记录"); return; }
      candidates.push({...record,time:info.mtimeMs});
    }
    if (candidates.length === 1) return candidates[0];
    const row = await select?.(candidates);
    if (row && candidates.includes(row)) return row;
    issue?.(select ? "同名会话中未找到唯一回执，请核对原会话后重新同步" : "有多个同名 Cursor 会话");
    return;
  }
}
