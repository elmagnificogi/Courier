import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { FileHandle, lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import { sha } from "./store";
import { imageLimit } from "./replyImages";

const limit = 128 * 1024 * 1024;
export const fileCommand = z.object({
  type: z.literal("file"), id: z.string().uuid(),
  detail: z.boolean().optional(),
  search: z.string().max(140).optional(),
  op: z.enum(["preview", "list", "upload", "download", "cancel", "hold", "diff"]),
  transfer: z.string().uuid().optional(), checksum: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  name: z.string().max(160).optional(), key: z.string().max(64).optional(),
  offset: z.number().int().min(0).max(limit).default(0),
  data: z.string().max(65536).optional(), done: z.boolean().optional()
});
type FileMessage = z.infer<typeof fileCommand>;
const safeName = (name: string) => !!name && name.length <= 140 && basename(name) === name &&
  !/[\x00-\x1f\x7f\/\\:*?"<>|\u202a-\u202e\u2066-\u2069]|^[. ]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name);

async function folder(dir: string, sub: "inbox" | "shared") {
  const path = join(dir, sub);
  await mkdir(path, { recursive: true });
  if (!(await lstat(path)).isDirectory()) throw new Error("文件目录不可用。");
  return path;
}

export async function shared(dir: string) {
  const root = await folder(dir, "shared");
  const entries = await readdir(root, { withFileTypes: true });
  const files = [];
  for (const item of entries) {
    if (!item.isFile() || !safeName(item.name)) continue;
    const s = await lstat(join(root, item.name)).catch(() => null);
    if (!s?.isFile() || s.nlink !== 1 || s.size > limit) continue;
    files.push({ name: item.name, size: s.size, at: Math.floor(s.mtimeMs),
      key: sha(JSON.stringify([item.name, s.size, s.mtimeMs, s.ino])) });
  }
  return files.sort((a,b) => b.at - a.at || a.name.localeCompare(b.name));
}

async function openShared(dir: string, key?: string) {
  const entry = (await shared(dir)).find(f => f.key === key);
  if (!entry) throw new Error("共享文件已变化，请刷新。");
  const path = join(dir, "shared", entry.name);
  const handle = await open(path, "r");
  try {
    const s = await handle.stat();
    if (!s.isFile() || s.nlink !== 1 || sha(JSON.stringify([entry.name, s.size, s.mtimeMs, s.ino])) !== entry.key ||
        !(await lstat(path)).isFile()) throw new Error("共享文件已变化。");
    return { entry, handle };
  } catch (e) { await handle.close(); throw e; }
}

export async function sharedImage(dir: string, key: string) {
  const { entry, handle } = await openShared(dir, key);
  try {
    if (entry.size > imageLimit || !/\.(png|jpe?g|webp|gif)$/i.test(entry.name)) throw new Error("不支持预览。");
    const data = Buffer.alloc(entry.size);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead !== entry.size) throw new Error("共享文件已变化。");
    return data;
  } finally { await handle.close(); }
}

// Only the PC can choose the repository. No filenames or flags from the phone.
async function diff() {
  const root = process.env.COURIER_MOBILE_DIFF_ROOT;
  if (!root) throw new Error("请在电脑端用 COURIER_MOBILE_DIFF_ROOT 指定允许查看差异的 Git 仓库。");
  const git = async (args: string[]) => (await promisify(execFile)("git",
    ["--no-pager", "-c", "core.quotepath=false", ...args],
    { cwd: resolve(root), timeout: 8000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 })).stdout;
  if ((await git(["rev-parse", "--show-prefix"])).trim()) throw new Error("请配置 Git 仓库根目录。");
  const raw = await git(["diff","--no-ext-diff","--no-textconv","--no-color","--no-renames","HEAD","--",".",
    ...[".env*","*.pem","*.key","*.pfx","*.p12","*.jks","*.keystore","*secret*","*credential*","*token*","*.sqlite*"]
      .map(pattern => ":(exclude,icase)" + pattern)]);
  const safe = TextSecurityGuard.sanitizeOutbound(raw);
  return safe.length > 160000 ? safe.slice(0,160000) + "\n…差异过长，已截断" : safe;
}

type Transfer = { digest: ReturnType<typeof createHash>; id: string; handle: FileHandle; offset: number; part?: string; output?: string; key?: string; name?: string; size?: number };

export class MobileFiles {
  private transfer: Transfer | undefined;
  private working = false;
  private closed = false;
  private idle: NodeJS.Timeout | undefined;
  constructor(private readonly dir: string, private readonly timeout = 60000) {}

  private async reset() {
    clearTimeout(this.idle);
    const t = this.transfer;
    this.transfer = undefined;
    if (!t) return;
    await t.handle.close().catch(() => undefined);
    if (t.part) await rm(t.part, {force:true}).catch(() => undefined);
  }

  async close() {
    this.closed = true;
    if (!this.working) await this.reset();
  }

  hold(ms: number) {
    if (!this.transfer || this.working || this.closed) throw new Error("续传已过期，请重新传输。");
    clearTimeout(this.idle);
    this.idle = setTimeout(() => void this.reset(), ms).unref();
  }

  async handle(m: FileMessage) {
    if (m.op === "hold") throw new Error("无效的文件操作。");
    if (this.closed || this.working) throw new Error("文件通道正在使用。");
    this.working = true;
    clearTimeout(this.idle);
    try {
      if (m.op === "cancel") { await this.reset(); return {done:true}; }
      if (m.op === "list") {
        const query = m.search?.trim().normalize("NFC").toLowerCase();
        const matches = (await shared(this.dir)).filter(f => !query || f.name.normalize("NFC").toLowerCase().includes(query));
        return { files: matches.slice(m.offset, m.offset + 200), total: matches.length,
          folder: resolve(this.dir, "shared"), diffEnabled: !!process.env.COURIER_MOBILE_DIFF_ROOT };
      }
      if (m.op === "diff") return { diff: await diff() };
      if (!this.transfer && !m.offset) {
        if (m.op === "upload") {
          if (!m.name || !safeName(m.name)) throw new Error("文件名无效。");
          const dir = await folder(this.dir, "inbox");
          const id = randomUUID();
          const part = join(dir, "." + id + ".part");
          this.transfer = { digest:createHash("sha256"), id:m.id, part, output:join(dir, id + "-" + m.name),
            handle:await open(part, "wx", 0o600), offset:0 };
        } else {
          const { entry, handle } = await openShared(this.dir, m.key);
          this.transfer = { digest:createHash("sha256"), id:m.id, handle, name:entry.name, key:entry.key, offset:0, size:entry.size };
        }
      }
      const t = this.transfer;
      if (!t || t.id !== m.id || t.offset !== m.offset || this.closed) throw new Error("请重新开始传输。");
      if (m.op === "upload" && t.part && t.output) {
        const data = Buffer.from(m.data ?? "", "base64");
        if (data.toString("base64") !== m.data || (!data.length && !m.done)) throw new Error("文件分块无效。");
        if (t.offset + data.length > limit) throw new Error("文件不能超过 128 MiB。");
        await t.handle.writeFile(data);
        t.digest.update(data);
        t.offset += data.length;
        if (!m.done) return { offset:t.offset };
        const checksum = t.digest.digest("hex");
        if (m.transfer && checksum !== m.checksum) throw new Error("文件校验失败，请重新上传。");
        await t.handle.close();
        if (this.closed) throw new Error("连接已断开。");
        await rename(t.part, t.output);
        this.transfer = undefined;
        return { done:true, path:t.output, offset:t.offset, ...(m.transfer ? {checksum} : {}) };
      }
      if (m.op !== "download" || t.key !== m.key || t.size === undefined) throw new Error("文件请求不匹配。");
      const bytes = Buffer.alloc(Math.min(t.size - t.offset, 256 * 1024));
      const {bytesRead} = await t.handle.read(bytes, 0, bytes.length, t.offset);
      if (!bytesRead && t.offset < t.size) throw new Error("文件已变化。");
      t.offset += bytesRead;
      const done = t.offset === t.size;
      t.digest.update(bytes.subarray(0,bytesRead));
      if (done) {
        const info = await t.handle.stat();
        const pathInfo = await lstat(join(await folder(this.dir, "shared"), t.name!));
        if (![info, pathInfo].every(s => s.isFile() && s.nlink === 1 &&
            sha(JSON.stringify([t.name, s.size, s.mtimeMs, s.ino])) === t.key))
          throw new Error("下载期间文件已变化，请重新下载。");
        await this.reset();
      }
      return {...(done && m.transfer ? {checksum:t.digest.digest("hex")} : {}),data:bytes.toString("base64",0,bytesRead),offset:t.offset,done};
    } catch (e) {
      await this.reset();
      if (e instanceof Error && !("code" in e) && !("cmd" in e)) throw e;
      throw new Error("无法读取文件或代码差异，请检查目录、大小与权限。");
    } finally {
      this.working = false;
      if (this.closed) await this.reset();
      else if (this.transfer) this.idle = setTimeout(() => void this.reset(), this.timeout).unref();
    }
  }
}

// The phone receives only opaque download keys already permitted by shared().
// A concurrent task's file must not be attributed by timestamp alone.
export async function taskFiles(dir: string, text: string, since: number) {
  if (!text) return [];
  const names = text.normalize("NFC");
  const links = new Set<string>();
  const root = resolve(dir, "shared").replace(/\\/g, "/").normalize("NFC");
  for (const match of names.matchAll(/\]\(\s*<?([^<>\r\n]+?)>?\s*\)(?=\s|$|[.,，。；）])|[`「"]([^`」"\r\n]+)[`」"]/g)) {
    let link = (match[1] ?? match[2]!).trim();
    try { link = decodeURIComponent(link); } catch { continue; }
    link = link.replace(/\\/g, "/").replace(/^file:\/\/\/(?=[A-Za-z]:)/i, "").replace(/^\.\//, "");
    const split = link.lastIndexOf("/");
    const parent = link.slice(0, split);
    if (parent === root || (process.platform === "win32" && parent.toLowerCase() === root.toLowerCase()) ||
        parent === "shared" || parent === "artifacts/mobile/shared")
      links.add(link.slice(split + 1));
  }
  return (await shared(dir)).filter(f => {
    if (links.has(f.name.normalize("NFC"))) return true;
    if (f.at + 1000 < since) return false;
    const escaped = f.name.normalize("NFC").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp("(?<![\\p{L}\\p{N}_.-])" + escaped + "(?![\\p{L}\\p{N}_-]|\\.\\w)", "u").test(names);
  }).slice(0, 20);
}

// Keep exactly one acknowledged block, scoped to the paired phone and transfer.
// A lost ACK may be retried with a new request id, including the final rename.
type Block = Awaited<ReturnType<MobileFiles["handle"]>>;
interface ResumeSlot {
  channel: MobileFiles; owner: string; expires: number; held?: boolean;
  pending?: { digest: string; result: Promise<Block> };
  last?: { digest: string; result: Block };
}
export class FileTransfers {
  private slots = new Map<string, ResumeSlot>();
  private readonly ttl = 300000;
  private readonly pauseTTL = 30*60000;
  constructor(private readonly dir: string, private readonly now = Date.now,
    private readonly connected: (pin:string)=>boolean = ()=>false) {}
  private drop(id: string) {
    const slot = this.slots.get(id);
    this.slots.delete(id);
    if (slot) void slot.channel.close();
  }
  expire(authorized: (pin: string) => boolean) {
    for (const [id,s] of this.slots) if (!authorized(s.owner) || !s.pending && this.now() >= s.expires) this.drop(id);
  }
  close() { for (const id of this.slots.keys()) this.drop(id); }
  // Keep the resumable bytes for a disconnected owner, but a dormant
  // paused slot alone must not prevent maintenance. A live write always wins.
  get busy() {
    return [...this.slots.values()].some(s=>s.pending || !s.last?.result.done && (!s.held || this.connected(s.owner)));
  }
  async handle(owner: string, message: FileMessage) {
    const {transfer,op} = message;
    if (!transfer || !["upload","download","cancel","hold"].includes(op)) throw new Error("无效的文件操作。");
    const key = JSON.stringify([owner,transfer]);
    if (op === "cancel") { this.drop(key); return {done:true}; }
    let slot = this.slots.get(key);
    if (slot && !slot.pending && this.now() >= slot.expires) {
      this.drop(key);
      slot=undefined;
    }
    if (op === "hold") {
      if (!slot?.last || slot.pending || slot.last.result.done) throw new Error("续传已过期，请重新传输。");
      if (message.offset !== slot.last.result.offset) throw new Error("请核对文件传输进度。");
      slot.channel.hold(this.pauseTTL+5000);
      slot.held = true;
      slot.expires = this.now()+this.pauseTTL;
      return {offset:message.offset,held:true};
    }
    if (!slot) {
      if (message.offset !== 0) throw new Error("续传已过期，请重新传输。");
      const own = [...this.slots].filter(([,s]) => s.owner === owner);
      if (own.length >= 12) {
        const old = own.find(([,s])=>!s.pending && s.last?.result.done);
        if (!old) throw new Error("传输任务过多，请稍后再试。");
        this.drop(old[0]);
      }
      slot = { channel:new MobileFiles(this.dir,this.ttl+5000), owner, expires:this.now()+this.ttl };
      this.slots.set(key,slot);
    }
    const request = {...message, id:transfer};
    const fingerprint = sha(JSON.stringify(request));
    if (slot.last?.digest === fingerprint) return slot.last.result;
    if (slot.pending?.digest === fingerprint) return slot.pending.result;
    if (slot.pending || slot.last?.result.done) throw new Error("请核对文件传输进度。");
    slot.held = false;
    slot.pending = { digest:fingerprint, result:slot.channel.handle(request) };
    try {
      const result = await slot.pending.result;
      slot.last = {digest:fingerprint,result};
      slot.expires = this.now()+this.ttl;
      return result;
    } catch (error) {
      if (this.slots.get(key)===slot) this.drop(key);
      throw error;
    } finally { delete slot.pending; }
  }
}
