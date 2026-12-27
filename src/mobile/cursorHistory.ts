import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TextSecurityGuard } from "../security/TextSecurityGuard";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const clean = (s: string) => TextSecurityGuard.sanitizeOutbound(s);
const labels = new Map([["Shell","执行命令"],["Read","读取文件"],["Grep","搜索"],["WebSearch","搜索资料"],
  ["Write","写入文件"],["StrReplace","修改文件"],["ReadLints","检查代码"]]);
export interface CursorRecord { id: string; title: string; file: string; time: number }
export interface Transcript { prompt: string; text: string; ended: boolean; failed: boolean; at: number }

// Only public assistant text and a small set of generic activity labels.
// Ignore tool parameters, system/context blocks, thoughts and partially written JSON.
export function readTranscript(lines: string, at: number): Transcript {
  let prompt = "", ended = false, failed = false;
  const output: string[] = [];
  for (const line of lines.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      const blocks = row?.message?.content;
      // Cursor may remove a cancelled prompt and append its end marker
      // immediately after the preceding, already completed turn.
      if (row?.type === "turn_ended" && prompt && !ended) {
        ended = true;
        failed = row.status === "error";
      }
      if (!Array.isArray(blocks)) continue;
      for (const block of blocks) {
        if (row.role === "user" && block?.type === "text") {
          const query = /<user_query>([\s\S]*?)<\/user_query>/i.exec(block.text)?.[1]?.trim();
          if (query) {
            prompt = query;
            output.length = 0;
            ended = failed = false;
          }
        } else if (prompt && row.role === "assistant") {
          if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) output.push(block.text.trim());
          if (block?.type === "tool_use") {
            const label = labels.get(block.name);
            if (label && output.at(-1) !== "› " + label) output.push("› " + label);
          }
        }
      }
    } catch { /* A single incomplete line does not invalidate the preceding snapshot. */ }
  }
  return { prompt: clean(prompt).slice(0,16000), text: clean(output.join("\n\n")).slice(-120000), ended, failed, at };
}

export class CursorHistory {
  private records: CursorRecord[] = [];
  private until = 0;
  private last: { id: string; size: number; data: Transcript } | undefined;
  readonly project: string;
  constructor(title: string) {
    this.project = title.split(/\s+[-–—]\s+/).at(-2)?.trim() ?? "";
  }

  async list(force = false): Promise<CursorRecord[]> {
    if (!this.project) return [];
    if (!force && this.until > Date.now()) return this.records;
    this.until = Date.now() + 5000;
    const base = join(homedir(), ".cursor", "projects");
    const suffix = "-" + this.project.toLowerCase().replace(/[\\/: ]/g, "-");
    const roots = (await readdir(base,{withFileTypes:true}).catch(()=>[]))
      .filter(f=>f.isDirectory() && f.name.toLowerCase().endsWith(suffix));
    // Never infer a directory from a partial name shared by multiple projects.
    this.records = [];
    if (roots.length !== 1 || !process.env.APPDATA) return [];
    const dir = join(base, roots[0]!.name, "agent-transcripts");
    const files = (await readdir(dir, {withFileTypes:true}).catch(()=>[])).filter(f=>f.isDirectory() && uuid.test(f.name));
    const candidates = await Promise.all(files.map(async row => {
      const file = join(dir,row.name,row.name+".jsonl");
      const s = await lstat(file).catch(()=>undefined);
      return s?.isFile() ? {file, time:s.mtimeMs, id:row.name} : null;
    }));
    // ID lookups only. Never lock the user database for writing or scan other conversations.
    const db = new DatabaseSync(join(process.env.APPDATA,"Cursor","User","globalStorage","state.vscdb"),
      { readOnly: true, timeout: 100 });
    try {
      const query = db.prepare("SELECT value FROM cursorDiskKV WHERE key=?");
      const sorted = candidates.filter(r=>r!==null).sort((a,b)=>b.time-a.time);
      for (const row of sorted.slice(0,500)) {
        const raw = query.get("composerData:"+row.id)?.value;
        if (typeof raw!=="string" && !(raw instanceof Uint8Array)) continue;
        try {
          const data = JSON.parse(typeof raw==="string"?raw:Buffer.from(raw).toString("utf8"));
          const folder = data.workspaceIdentifier?.uri?.fsPath;
          if (typeof folder !== "string" || basename(folder).toLowerCase() !== this.project.toLowerCase() ||
              folder.toLowerCase().replace(/:/g,"").replace(/[\\\/ ]/g,"-") !== roots[0]!.name.toLowerCase()) continue;
          if (data.composerId===row.id && !data.isArchived && typeof data.name==="string" && data.name.trim()) {
            this.records.push({...row,title:clean(data.name.trim()).slice(0,200)});
          }
        } catch { /* Ignore incompatible database versions. */ }
      }
    } finally { db.close(); }
    return this.records;
  }

  async read(row: CursorRecord): Promise<Transcript> {
    const handle=await open(row.file,"r");
    try {
      const s=await handle.stat();
      if(this.last?.id===row.id && this.last.data.at===s.mtimeMs && this.last.size===s.size) return this.last.data;
      const length=Math.min(4*1024*1024,s.size);
      const buf=Buffer.alloc(length);
      const {bytesRead}=await handle.read(buf,0,length,s.size-length);
      const data=readTranscript(buf.toString("utf8",0,bytesRead),s.mtimeMs);
      this.last={id:row.id, size:s.size, data};
      return data;
    } finally { await handle.close(); }
  }
}
