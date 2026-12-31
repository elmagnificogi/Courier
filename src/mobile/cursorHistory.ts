import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { commandLabel, fileLabel } from "./steps";
import { TextSecurityGuard } from "../security/TextSecurityGuard";

import { ConversationPage, historyRow, timestamp } from "./conversationHistory";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const clean = (s: string) => TextSecurityGuard.sanitizeOutbound(s);
const labels = new Map([["Shell","执行命令"],["Read","读取文件"],["Grep","搜索"],["WebSearch","搜索资料"],
  ["Write","写入文件"],["StrReplace","修改文件"],["ReadLints","检查代码"]]);
export interface CursorRecord { id: string; title: string; file: string; time: number }
export interface Transcript { lastReplyDigest?: string; pendingTool?: true; stepsOnly?: true; prompt: string; text: string; ended: boolean; failed: boolean; stopped?: boolean; at: number; startedAt?: number; finishedAt?: number; turnId?: string }

// Agents writes this background-task completion instruction as a user_query.
// Match the entire template only. A quotation or another English prompt is real.
const backgroundNotice = "Briefly inform the user about the task result and perform any follow-up actions (if needed). If there's no follow-ups needed, don't explicitly say that.";
export function isCursorBackgroundNotice(text: string) {
  return text.trim() === backgroundNotice;
}

function userQuery(block: {type?: string; text?: unknown} | null) {
  return block?.type === "text" && typeof block.text === "string"
    ? /<user_query>([\s\S]*?)<\/user_query>/i.exec(block.text)?.[1]?.trim() : undefined;
}

// Only public assistant text and safe step summaries. Never include raw tool data.
export function readTranscript(lines: string, at: number, offset = 0): Transcript {
  let startedAt = 0, finishedAt = 0, hasReply = false, pendingTool = false;
  let prompt = "", ended = false, failed = false, stopped = false, turnId = "", lastReply = "";
  const output: string[] = [];
  const answers: string[] = [];
  // Keep each completed answer out of the collapsible step prefix, even
  // when the follow-up itself runs tools before returning more text.
  function keepAnswer() {
    let start = output.length;
    while (start > 0 && !output[start-1]!.startsWith("› ")) start--;
    for (const part of output.splice(start)) answers.push(part);
  }
  for (const line of lines.split("\n")) {
    const position = offset;
    offset += Buffer.byteLength(line) + 1;
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      const blocks = row?.message?.content;
      // Cursor may remove a cancelled prompt and append its end marker
      // immediately after the preceding, already completed turn.
      if (row?.type === "turn_ended" && prompt && !ended) {
        ended = true;
        finishedAt = timestamp(row.timestamp ?? row.createdAt) || finishedAt;
        failed = row.status === "error" || row.status === "failed";
        stopped = ["stopped", "cancelled", "canceled", "interrupted", "aborted"].includes(row.status);
      }
      if (!Array.isArray(blocks)) continue;
      for (const block of blocks) {
        if (row.role === "user" && block?.type === "text") {
          const query = userQuery(block);
          if (query && isCursorBackgroundNotice(query)) {
            if (prompt) keepAnswer();
            continue;
          }
          if (query) {
            answers.length = 0;
            prompt = query;
            startedAt = timestamp(row.timestamp ?? row.createdAt ?? /<timestamp>(.*?)<\/timestamp>/.exec(block.text)?.[1]);
            finishedAt = 0;
            // Some Cursor versions omit a message ID. The absolute byte offset
            // remains stable even when the rolling transcript tail moves.
            const key = row.uuid ?? row.message?.id ?? row.id;
            turnId = createHash("sha256").update(typeof key === "string" && key ? key : position + ":" + line).digest("hex");
            output.length = 0;
            hasReply = pendingTool = false;
            lastReply = "";
            ended = failed = stopped = false;
          }
        } else if (prompt && row.role === "assistant") {
          finishedAt = timestamp(row.timestamp ?? row.createdAt) || finishedAt;
          if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
            lastReply = block.text.trim();
            output.push(lastReply);
            hasReply = true;
            pendingTool = false;
          }
          if (block?.type === "tool_use") {
            pendingTool = true;
            let label = labels.get(block.name);
            if (block.name === "Shell") label = commandLabel(block.input?.command);
            if (["Write","StrReplace"].includes(block.name)) {
              const name = fileLabel(block.input?.path ?? block.input?.file_path);
              if (name) label += " " + name;
            }
            if (label && output.at(-1) !== "› " + label) output.push("› " + label);
          }
        }
      }
    } catch { /* A single incomplete line does not invalidate the preceding snapshot. */ }
  }
  if (answers.length) keepAnswer();
  return { prompt: clean(prompt).slice(0,16000), text: clean(output.concat(answers).join("\n\n")).slice(-120000), ended, failed, ...(stopped ? { stopped } : {}), at, turnId,
    ...(lastReply && !ended ? {lastReplyDigest:createHash("sha256").update(lastReply.replace(/\r\n?/g,"\n")).digest("hex")} : {}),
    ...(pendingTool && !ended ? {pendingTool:true} : {}),
    ...(!hasReply && output.length ? { stepsOnly: true } : {}),
    ...(startedAt ? { startedAt } : {}), ...(finishedAt ? { finishedAt } : {}) };
}

export class CursorHistory {
  private records: CursorRecord[] = [];
  private until = 0;
  private last: { id: string; size: number; data: Transcript } | undefined;
  readonly project: string;
  constructor(title: string) {
    this.project = title.split(/\s+[-–—]\s+/).at(-2)?.trim() ?? "";
  }

  invalidate() {
    this.records = [];
    this.until = 0;
    this.last = undefined;
  }

  async list(force = false): Promise<CursorRecord[]> {
    if (!this.project) return [];
    if (!force && this.until > Date.now()) return this.records;
    // Assemble off to the side. Failed scans cannot replace a good index.
    const records:CursorRecord[] = [];
    let incomplete=false;
    const base = join(homedir(), ".cursor", "projects");
    const suffix = "-" + this.project.toLowerCase().replace(/[\\/: ]/g, "-");
    const roots = (await readdir(base,{withFileTypes:true}).catch(error=>{
      if (error.code === "ENOENT" && !this.records.length) return [];
      throw error;
    }))
      .filter(f=>f.isDirectory() && f.name.toLowerCase().endsWith(suffix));
    // Never infer a directory from a partial name shared by multiple projects.
    if (roots.length !== 1 || !process.env.APPDATA) {
      if (this.records.length) throw new Error("暂时无法核对 Cursor 项目。");
      return [];
    }
    const dir = join(base, roots[0]!.name, "agent-transcripts");
    const files = (await readdir(dir, {withFileTypes:true}).catch(error=>{
      if (error.code === "ENOENT" && !this.records.length) return [];
      throw error;
    })).filter(f=>f.isDirectory() && uuid.test(f.name));
    const candidates = await Promise.all(files.map(async row => {
      const file = join(dir,row.name,row.name+".jsonl");
      const s = await lstat(file).catch(error=>{
        if (error.code !== "ENOENT") incomplete=true;
        return undefined;
      });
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
            records.push({...row,title:clean(data.name.trim()).slice(0,200)});
          }
        } catch { incomplete=true; }
      }
    } finally { db.close(); }
    if (incomplete) throw new Error("未能完整读取 Cursor 历史记录。");
    this.records = records;
    this.until = Date.now() + 5000;
    return this.records;
  }

  async page(row: CursorRecord, cursor: string): Promise<ConversationPage> {
    const { turns, next } = await this.scan(row, cursor);
    return { source: "cursor", next, rows: turns.map(t =>
      historyRow(t.turnId!, t.startedAt ?? 0, t.prompt, t.text, undefined, t.finishedAt)) };
  }

  async findTurn(row: CursorRecord, id: string) {
    const latest = await this.read(row);
    if (latest.turnId === id) return latest;
    let cursor = "";
    do {
      const page = await this.scan(row, cursor);
      const match = page.turns.find(t => t.turnId === id);
      if (match) return match;
      if (cursor && Number(page.next) >= Number(cursor)) break;
      cursor = page.next;
    } while (cursor);
    return undefined;
  }

  // Include preceding pages until identical prompts in the same minute
  // can be ruled out. A truncated interval is never accepted as a receipt.
  async receiptHistory(row: CursorRecord, since: number) {
    const earliest = Math.floor(since/60000)*60000;
    const turns: Transcript[] = [];
    let next = "";
    do {
      const page = await this.scan(row,next);
      turns.push(...page.turns);
      if (!page.next || (next && Number(page.next) >= Number(next))) return { turns, next:page.next };
      next = page.next;
    } while (turns.length < 60 && (turns.at(-1)?.startedAt ?? Infinity) >= earliest);
    return {turns,next};
  }

  private async scan(row: CursorRecord, cursor: string, limit = 6) {
    const handle = await open(row.file, "r");
    try {
      const { size } = await handle.stat();
      const end = cursor ? Number(cursor) : size;
      if (!Number.isSafeInteger(end) || end < 0 || end > size) throw new Error("历史记录已变化，请刷新。");
      const turns: Transcript[] = [];
      // Read backwards. Cursors are absolute byte boundaries so appends do not
      // shift the previous page. Parse only the public blocks readTranscript allows.
      let pos = end, next = 0, tail = Buffer.alloc(0);
      while (pos > 0 && turns.length < limit) {
        const length = Math.min(pos, 256 * 1024);
        pos -= length;
        const chunk = Buffer.alloc(length);
        const read = await handle.read(chunk, 0, length, pos);
        if (read.bytesRead !== length) throw new Error("历史记录正在变化，请重试。");
        const data = Buffer.concat([chunk, tail]);
        let right = data.length;
        for (let i = length - 1; i >= (pos === 0 ? -1 : 0); i--) {
          if (i >= 0 && data[i] !== 10) continue;
          const begin = i + 1;
          const lf = data.indexOf(10, begin);
          const line = data.toString("utf8", begin, lf < 0 ? right : lf);
          if (!/<user_query>/i.test(line)) continue;
          // Only real prompts move the byte boundary. The next block read
          // includes any intervening notices and their assistant replies.
          try {
            const entry = JSON.parse(line);
            if (entry.role !== "user" || !Array.isArray(entry.message?.content) ||
                !entry.message.content.map(userQuery).some((q?: string) => q && !isCursorBackgroundNotice(q))) continue;
          } catch { continue; }
          const block = data.toString("utf8", begin, right);
          const turn = readTranscript(block, 0, pos + begin);
          if (!turn.prompt || !turn.turnId) continue;
          turns.push(turn);
          right = begin;
          next = pos + begin;
          if (turns.length === limit) break;
        }
        tail = data.subarray(0, right);
        if (tail.length > 8 * 1024 * 1024) throw new Error("单轮记录过大，请在电脑查阅。");
      }
      return { turns, next: turns.length === limit && next > 0 ? String(next) : "" };
    } finally { await handle.close(); }
  }

  async read(row: CursorRecord): Promise<Transcript> {
    const handle=await open(row.file,"r");
    try {
      const s=await handle.stat();
      if(this.last?.id===row.id && this.last.data.at===s.mtimeMs && this.last.size===s.size) return this.last.data;
      const length=Math.min(4*1024*1024,s.size);
      const buf=Buffer.alloc(length);
      const {bytesRead}=await handle.read(buf,0,length,s.size-length);
      const start=s.size-length;
      const first=start ? buf.subarray(0,bytesRead).indexOf(10)+1 : 0;
      const lines=buf.toString("utf8",first,bytesRead);
      let data=readTranscript(lines,s.mtimeMs,start+first);
      // A large task may push the actual query outside the live tail.
      if (start && !data.turnId && lines.includes(backgroundNotice)) {
        const original=(await this.scan(row,"",1)).turns[0];
        if (original) data={...original,at:s.mtimeMs};
      }
      this.last={id:row.id, size:s.size, data};
      return data;
    } finally { await handle.close(); }
  }
}
