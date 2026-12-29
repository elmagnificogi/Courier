import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { FileHandle, lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import { sha } from "./store";

const limit = 128 * 1024 * 1024;
export const fileCommand = z.object({
  type: z.literal("file"), id: z.string().uuid(),
  op: z.enum(["list", "upload", "download", "cancel", "diff"]),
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
    if (files.length >= 200) break;
  }
  return files.sort((a,b) => b.at - a.at);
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

type Transfer = { id: string; handle: FileHandle; offset: number; part?: string; output?: string; key?: string; size?: number };

export class MobileFiles {
  private transfer: Transfer | undefined;
  private working = false;
  private closed = false;
  private idle: NodeJS.Timeout | undefined;
  constructor(private readonly dir: string) {}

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

  async handle(m: FileMessage) {
    if (this.closed || this.working) throw new Error("文件通道正在使用。");
    this.working = true;
    clearTimeout(this.idle);
    try {
      if (m.op === "cancel") { await this.reset(); return {done:true}; }
      if (m.op === "list") return { files: await shared(this.dir), folder: resolve(this.dir, "shared"), diffEnabled: !!process.env.COURIER_MOBILE_DIFF_ROOT };
      if (m.op === "diff") return { diff: await diff() };
      if (!this.transfer && !m.offset) {
        if (m.op === "upload") {
          if (!m.name || !safeName(m.name)) throw new Error("文件名无效。");
          const dir = await folder(this.dir, "inbox");
          const id = randomUUID();
          const part = join(dir, "." + id + ".part");
          this.transfer = { id:m.id, part, output:join(dir, id + "-" + m.name),
            handle:await open(part, "wx", 0o600), offset:0 };
        } else {
          const entry = (await shared(this.dir)).find(f => f.key === m.key);
          if (!entry) throw new Error("共享文件已变化，请刷新。");
          const path = join(this.dir, "shared", entry.name);
          const handle = await open(path, "r");
          this.transfer = { id:m.id, handle, key:entry.key, offset:0, size:entry.size };
          const s = await handle.stat();
          if (!s.isFile() || s.nlink !== 1 || sha(JSON.stringify([entry.name, s.size, s.mtimeMs, s.ino])) !== entry.key ||
              !(await lstat(path)).isFile()) throw new Error("共享文件已变化。");
        }
      }
      const t = this.transfer;
      if (!t || t.id !== m.id || t.offset !== m.offset || this.closed) throw new Error("请重新开始传输。");
      if (m.op === "upload" && t.part && t.output) {
        const data = Buffer.from(m.data ?? "", "base64");
        if (data.toString("base64") !== m.data || (!data.length && !m.done)) throw new Error("文件分块无效。");
        if (t.offset + data.length > limit) throw new Error("文件不能超过 128 MiB。");
        await t.handle.writeFile(data);
        t.offset += data.length;
        if (!m.done) return { offset:t.offset };
        await t.handle.close();
        if (this.closed) throw new Error("连接已断开。");
        await rename(t.part, t.output);
        this.transfer = undefined;
        return { done:true, path:t.output, offset:t.offset };
      }
      if (m.op !== "download" || t.key !== m.key || t.size === undefined) throw new Error("文件请求不匹配。");
      const bytes = Buffer.alloc(Math.min(t.size - t.offset, 256 * 1024));
      const {bytesRead} = await t.handle.read(bytes, 0, bytes.length, t.offset);
      if (!bytesRead && t.offset < t.size) throw new Error("文件已变化。");
      t.offset += bytesRead;
      const done = t.offset === t.size;
      if (done) await this.reset();
      return {data:bytes.toString("base64",0,bytesRead),offset:t.offset,done};
    } catch (e) {
      await this.reset();
      if (e instanceof Error && !("code" in e) && !("cmd" in e)) throw e;
      throw new Error("无法读取文件或代码差异，请检查目录、大小与权限。");
    } finally {
      this.working = false;
      if (this.closed) await this.reset();
      else if (this.transfer) this.idle = setTimeout(() => void this.reset(), 60000);
    }
  }
}

// The phone receives only opaque download keys already permitted by shared().
// A concurrent task's file must not be attributed by timestamp alone.
export async function taskFiles(dir: string, text: string, since: number) {
  if (!text) return [];
  const names = text.normalize("NFC");
  return (await shared(dir)).filter(f => {
    if (f.at + 1000 < since) return false;
    const escaped = f.name.normalize("NFC").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp("(?<![\\p{L}\\p{N}_.-])" + escaped + "(?![\\p{L}\\p{N}_-]|\\.\\w)", "u").test(names);
  }).slice(0, 20);
}
