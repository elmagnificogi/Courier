import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const imageLimit = 16 * 1024 * 1024;
const cacheLimit = 80 * 1024 * 1024;
const unsupported = "无法预览此图片，请刷新会话后重试。";

// Do not feed markup, PDFs or local paths to the image decoder.
function raster(data: Buffer) {
  return data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ||
    data.subarray(0, 3).toString("hex") === "ffd8ff" ||
    /^GIF8[79]a/.test(data.toString("latin1", 0, 6)) ||
    (data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP");
}

type ImageItem = { type: string; id: string; status?: unknown; result?: unknown };

export class ReplyImages {
  private pending = 0;

  constructor(private readonly db: DatabaseSync) {
    db.exec("CREATE TABLE IF NOT EXISTS reply_images(id TEXT UNIQUE, key TEXT UNIQUE, data BLOB)");
  }

  // Only completed output items are public replies. In particular, never use
  // imageView, user input, savedPath, tool output paths or URLs as sources.
  collect(session: string, items: ImageItem[], previous: string[] = []): { images?: string[] } {
    const keys = new Set(previous);
    for (const item of items) {
      if (keys.size >= 32) break;
      if (item.type !== "imageGeneration" || item.status !== "completed" || !item.id) continue;
      try {
        const id = JSON.stringify([session, item.id]);
        const hit = this.db.prepare("SELECT key FROM reply_images WHERE id=?").get(id);
        if (hit) { keys.add(String(hit.key)); continue; }
        if (typeof item.result !== "string" || item.result.length > Math.ceil(imageLimit / 3) * 4 + 64) continue;
        const data = Buffer.from(item.result.replace(/^data:image\/(png|jpeg|webp|gif);base64,/i, ""), "base64");
        if (data.length > imageLimit || !raster(data)) continue;
        const key = createHash("sha256").update(data).digest("hex");
        // Keep large blobs out of task replay, history pages and the Android offline snapshot.
        this.db.prepare("INSERT OR IGNORE INTO reply_images VALUES(?,?,?)").run(id, key, data);
        this.db.prepare(`DELETE FROM reply_images WHERE rowid IN (
          SELECT rowid FROM (SELECT rowid, sum(length(data)) OVER (ORDER BY rowid DESC) AS total,
            row_number() OVER (ORDER BY rowid DESC) AS n FROM reply_images) WHERE total > ? OR n > 512)`).run(cacheLimit);
        keys.add(key);
      } catch { /* An unavailable preview must never fail a turn or cause a resend. */ }
    }
    return keys.size ? { images: [...keys] } : {};
  }

  async preview(key: string, detail: boolean, shared: () => Promise<Buffer>) {
    if (!/^[a-f0-9]{64}$/.test(key) || this.pending >= 4) throw new Error(unsupported);
    this.pending++;
    try {
      const cached = this.db.prepare("SELECT data FROM reply_images WHERE key=?").get(key)?.data;
      const data = cached instanceof Uint8Array ? Buffer.from(cached) : await shared();
      if (data.length > imageLimit || !raster(data)) throw new Error(unsupported);
      const { default: sharp } = await import("sharp");
      for (const side of detail ? [2048, 1280, 768] : [640, 384]) {
        const result = await sharp(data, { limitInputPixels: 32_000_000 }).rotate()
          .resize(side, side, { fit: "inside", withoutEnlargement: true })
          .webp({ quality: detail ? 88 : 80 }).toBuffer();
        if (result.length <= (detail ? 1024 : 256) * 1024) return result.toString("base64");
      }
      throw new Error(unsupported);
    } catch { throw new Error(unsupported); }
    finally { this.pending--; }
  }
}
