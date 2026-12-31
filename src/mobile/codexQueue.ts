import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import { displayPrompt } from "./codexQuestions";
import type { CodexRpc } from "./localCodex";
import type { View } from "./desktop";
import { logger } from "../logger";

type QueuedSubmission = { id: string; clientUserMessageId?: string; input: Array<{ type: string; text?: string }> };
type QueuePage = { data: QueuedSubmission[]; nextCursor?: string | null };
type Row = { id: string; clientId?: string | undefined; text: string };
type Source = { at: number; rows: Row[] };
type Snapshot = { at: number; server: Source; desktop: Source; queue: View["agentQueue"] };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const sanitize = (text: string) => TextSecurityGuard.sanitizeOutbound(displayPrompt(text.trim())).slice(0, 1000);
const maxAge = 15000;

function queuePreview(input: QueuedSubmission["input"]) {
  // Never serialize attachment URLs, inline data, local paths or client metadata.
  const text = input.map(part => {
    switch (part.type) {
      case "text": return part.text ?? "";
      case "image": case "localImage": return "[图片]";
      case "audio": case "localAudio": return "[音频]";
      case "skill": return "[技能]";
      case "mention": return "[引用]";
      default: return "";
    }
  }).join("").trim();
  return sanitize(text);
}

function readDatabase<T>(file: string, read: (db: DatabaseSync) => T) {
  if (!lstatSync(file).isFile()) throw new Error("排队文件不可用。");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=20");
    return read(db);
  } finally { db.close(); }
}

// Only IDs returned by the current account's thread list reach this reader.
// The desktop can hold messages independently of the app-server. A migrated
// SQLite store always supersedes the old JSON file, including an empty queue.
function desktopRows(home: string, id: string): Row[] {
  if (!uuid.test(id)) return [];
  const sqlite = join(home, ".codex-global-state.sqlite");
  const json = join(home, ".codex-global-state.json");
  const keys = [id, "local:" + id];
  let items: unknown;
  if (existsSync(sqlite)) {
    items = readDatabase(sqlite, db => {
      const row = db.prepare("SELECT coalesce(json_extract(value, ?), json_extract(value, ?)) AS items " +
        "FROM settings WHERE scope='global' AND key='queued-follow-ups'").get(...keys.map(key => '$."' + key + '"'));
      return typeof row?.items === "string" ? JSON.parse(row.items) : [];
    });
  } else if (existsSync(json)) {
    const info = lstatSync(json);
    if (!info.isFile() || info.size > 16 * 1024 * 1024) return [];
    const queues = JSON.parse(readFileSync(json, "utf8"))?.["queued-follow-ups"];
    items = queues?.[id] ?? queues?.["local:" + id];
  }
  if (!Array.isArray(items)) return [];
  const rows: Row[] = [];
  for (const item of items) {
    if (!item || typeof item.id !== "string" || !item.id || item.id.length > 256) continue;
    const host = item.hostId ?? item.submissionOptions?.executionHostId;
    if (host != null && host !== "local") continue;
    // Never serialize the surrounding context, uploads or attachment paths.
    const text = typeof item.text === "string" ? item.text : "";
    rows.push({ id: item.id, text: rows.length < 50 ? sanitize(text) : "" });
    if (rows.length === 9999) break;
  }
  return rows;
}

// Older standalone CLIs may not implement the desktop queue method. Read only
// the local thread's ordered submissions, never resume it or replay an input.
function storedServerRows(dir: string, id: string): Row[] | undefined {
  const file = join(dir, "queue_1.sqlite");
  if (!uuid.test(id) || !existsSync(file)) return;
  return readDatabase(file, db => {
    const rows: Row[] = [];
    const stmt = db.prepare("SELECT id, json_extract(payload_json,'$.UserInput.client_id') AS client, " +
      "json_extract(payload_json,'$.UserInput.content') AS content FROM queued_items " +
      "WHERE thread_id=? ORDER BY queue_order,created_at_ms,id LIMIT 9999");
    for (const row of stmt.iterate(id)) {
      if (typeof row.id !== "string") continue;
      const content = rows.length < 50 && typeof row.content === "string" ? JSON.parse(row.content) : [];
      rows.push({id: row.id, clientId: typeof row.client === "string" ? row.client : undefined,
        text: Array.isArray(content) ? queuePreview(content) : ""});
    }
    return rows;
  });
}

function merge(server: Row[], desktop: Row[]): View["agentQueue"] {
  // Match the desktop's order. The same submission can exist in both stores
  // during handoff. Equal text alone never identifies a submission.
  const local = new Set(desktop.map(row => row.id));
  const rows = [...server.filter(row => !row.clientId || !local.has(row.clientId)), ...desktop];
  if (!rows.length) return;
  let budget = 12000;
  const items: string[] = [];
  for (const row of rows.slice(0, 50)) {
    if (budget <= 0) break;
    const preview = row.text.slice(0, budget);
    items.push(preview);
    budget -= preview.length;
  }
  return {count: Math.min(rows.length, 9999), items};
}

export class CodexQueues {
  private readonly cache = new Map<string, Snapshot>();
  private readonly pending = new Map<string, Promise<void>>();
  private retryApiAt = 0;
  constructor(private readonly rpc: Pick<CodexRpc, "call">,
    private readonly home = process.env.CODEX_HOME || join(homedir(), ".codex"),
    private readonly sqliteDir = process.env.CODEX_SQLITE_HOME || home) {}

  private async list(threadId: string) {
    const rows = new Map<string, Row>(), cursors = new Set<string>();
    let cursor: string | undefined;
    const deadline = Date.now() + 1500;
    do {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || cursors.size >= 100) throw new Error("Codex 队列分页超限。");
      const page: QueuePage = await this.rpc.call("thread/queue/list",
        { threadId, limit: 100, ...(cursor ? { cursor } : {}) }, remaining);
      for (const row of page.data) {
        if (!row.id || rows.has(row.id)) continue;
        rows.set(row.id, {id:row.id, clientId:row.clientUserMessageId, text: rows.size < 100 ? queuePreview(row.input) : ""});
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor && cursors.has(cursor)) throw new Error("Codex 队列分页游标重复。");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return [...rows.values()];
  }

  private async read(id: string, old?: Snapshot): Promise<Snapshot> {
    const previous = (part?: Source): Source => part && Date.now() - part.at < maxAge ? part : { at: 0, rows: [] };
    let server = previous(old?.server), desktop = previous(old?.desktop);
    let api: Row[] | undefined;
    if (Date.now() >= this.retryApiAt) {
      try { api = await this.list(id); }
      catch (error) {
        if (/-3260[01]/.test(String(error))) this.retryApiAt = Date.now() + 60000;
      }
    }
    const at = Date.now();
    try {
      const rows = api ?? storedServerRows(this.sqliteDir, id);
      if (rows) server = {at, rows};
    } catch { /* Keep only this thread's last good server snapshot briefly. */ }
    try { desktop = {at, rows: desktopRows(this.home, id)}; }
    catch { /* A locked settings file must not hide app-server submissions. */ }
    const queue = merge(server.rows, desktop.rows);
    if (!old || queue?.count !== old.queue?.count || server.rows.length !== old.server.rows.length ||
        desktop.rows.length !== old.desktop.rows.length)
      logger.info("Codex 排队同步（%s）服务端 %d 条，桌面暂存 %d 条，合并后 %d 条。",
        api ? "接口" : server.at === at ? "本地库" : "接口暂不可用",
        server.rows.length, desktop.rows.length, queue?.count ?? 0);
    return {at, server, desktop, queue};
  }

  refresh(id: string, force: boolean) {
    const active = this.pending.get(id), old = this.cache.get(id);
    if (active || (!force && old && Date.now() - old.at < 800)) return active;
    const job = this.read(id, old).then(snapshot => {
      this.cache.delete(id);
      this.cache.set(id, snapshot);
      if (this.cache.size > 64) this.cache.delete(this.cache.keys().next().value!);
    }).finally(() => this.pending.delete(id));
    this.pending.set(id, job);
    return job;
  }

  attach(view: View, id = view.session): View {
    const snapshot = this.cache.get(id);
    if (snapshot?.queue && Date.now() - snapshot.at < maxAge)
      return { ...view, agentQueue: snapshot.queue };
    if (!view.agentQueue) return view;
    const next = { ...view };
    delete next.agentQueue;
    return next;
  }
}
