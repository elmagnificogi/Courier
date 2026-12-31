import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import { displayPrompt } from "./codexQuestions";
import type { CodexRpc } from "./localCodex";
import { sha, type MobileStore } from "./store";
import type { View } from "./desktop";
import { logger } from "../logger";

type QueuedSubmission = { id: string; clientUserMessageId?: string; input: Array<{ type: string; text?: string }> };
type QueuePage = { data: QueuedSubmission[]; nextCursor?: string | null };
type Row = { id: string; clientId?: string | undefined; text: string };
type Source = { at: number; rows: Row[] };
type Snapshot = { desktopUnknown: boolean; serverUnknown: boolean; unknown: boolean; at: number; server: Source; desktop: Source; queue: View["agentQueue"] };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const sanitize = (text: string) => TextSecurityGuard.sanitizeOutbound(displayPrompt(text.trim())).slice(0, 1000);
const maxAge = 15000;
const serverPending = 1, desktopPending = 2, sqliteProfile = 4;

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
// Missing storage differs from a successful read with no entries for this thread.
function desktopRows(home: string, id: string, useSqlite: boolean): Row[] | undefined {
  if (!uuid.test(id)) return [];
  const sqlite = join(home, ".codex-global-state.sqlite");
  const json = join(home, ".codex-global-state.json");
  const keys = [id, "local:" + id];
  // The desktop can migrate just one key at a time. An empty legacy
  // bucket does not imply that the local:<thread> bucket is empty.
  let buckets: unknown[];
  if (useSqlite) {
    buckets = readDatabase(sqlite, db => {
      const row = db.prepare("SELECT json_type(value) AS rootType, json_extract(value, ?) AS legacy, json_extract(value, ?) AS scoped, " +
        "json_type(value, ?) AS legacyType, json_type(value, ?) AS scopedType " +
        "FROM settings WHERE scope='global' AND key='queued-follow-ups'").get(...[...keys,...keys].map(key => '$."' + key + '"'));
      if (!row) return [];
      if (row.rootType !== "object") throw new Error("队列格式不受支持");
      return ["legacy","scoped"].map(key => {
        const type = row[key+"Type"];
        if (type == null || type === "null") return [];
        if (type !== "array") throw new Error("队列格式不受支持");
        return JSON.parse(String(row[key]));
      });
    });
  } else if (existsSync(json)) {
    const info = lstatSync(json);
    if (!info.isFile() || info.size > 16 * 1024 * 1024) throw new Error("无法读取队列文件");
    const queues = JSON.parse(readFileSync(json, "utf8"))?.["queued-follow-ups"];
    if (queues != null && (typeof queues !== "object" || Array.isArray(queues))) throw new Error("队列格式不受支持");
    buckets = keys.map(key => queues?.[key] ?? []);
  } else return undefined;
  if (!buckets.every(Array.isArray)) throw new Error("队列格式不受支持");
  const rows: Row[] = [];
  const seen = new Set<string>();
  for (const items of buckets) for (const item of items) {
    if (!item || typeof item.id !== "string" || !item.id || item.id.length > 256) throw new Error("队列消息缺少有效标识");
    const host = item.hostId ?? item.submissionOptions?.executionHostId;
    if (host != null && host !== "local" || seen.has(item.id)) continue;
    seen.add(item.id);
    // Never serialize the surrounding context, uploads or attachment paths.
    const text = typeof item.text === "string" ? item.text : "";
    rows.push({ id: item.id, text: rows.length < 50 ? sanitize(text) : "" });
    if (rows.length === 9999) return rows;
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
  // Unlike previews these flags survive LRU eviction and Courier restarts.
  // Persist no message IDs, contents or file paths. The empty key is profile-wide.
  private readonly guards = new Map<string,number>();
  private storage?: MobileStore;
  private get profile() { return sha(JSON.stringify([resolve(this.home),resolve(this.sqliteDir)])); }

  bind(store: MobileStore) {
    if (this.storage === store) return;
    this.storage = store;
    for (const row of store.db.prepare("SELECT thread,flags FROM queue_guards WHERE profile=?").all(this.profile))
      this.guards.set(String(row.thread), Number(row.flags));
  }

  private guard(id:string, flags:number) {
    if ((this.guards.get(id) ?? 0) === flags) return;
    const db = this.storage?.db;
    if (flags) {
      db?.prepare("INSERT OR REPLACE INTO queue_guards(profile,thread,flags) VALUES(?,?,?)").run(this.profile,id,flags);
      this.guards.set(id,flags);
    } else {
      db?.prepare("DELETE FROM queue_guards WHERE profile=? AND thread=?").run(this.profile,id);
      this.guards.delete(id);
    }
  }
  constructor(private readonly rpc: Pick<CodexRpc, "call">,
    private readonly home = process.env.CODEX_HOME || join(homedir(), ".codex"),
    private readonly sqliteDir = process.env.CODEX_SQLITE_HOME || home,
    private readonly now = Date.now) {}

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
    const previous = (part?: Source): Source => part && this.now() - part.at < maxAge ? part : { at: 0, rows: [] };
    let server = previous(old?.server), desktop = previous(old?.desktop);
    let api: Row[] | undefined;
    if (Date.now() >= this.retryApiAt) {
      try { api = await this.list(id); this.retryApiAt = 0; }
      catch (error) {
        if (/-3260[01]/.test(String(error))) this.retryApiAt = Date.now() + 60000;
      }
    }
    const at = this.now();
    const flags = this.guards.get(id) ?? 0;
    let unknown = false;
    try {
      const rows = api ?? storedServerRows(this.sqliteDir, id);
      if (rows) server = {at, rows};
      // A legacy CLI may have no queue API and no store. A timeout or a
      // previously observed backlog disappearing is never proof of an empty queue.
      else unknown = !!(flags & serverPending) || Date.now() >= this.retryApiAt || !!old?.server.rows.length || !!old?.serverUnknown;
    } catch { unknown = true; }
    const serverUnknown = unknown;
    let desktopUnknown = false;
    try {
      // A migrated profile can leave an obsolete JSON file alongside SQLite.
      // Never treat that file as proof of an empty queue during a database swap.
      if (!this.guards.has("") && existsSync(join(this.home, ".codex-global-state.sqlite")))
        this.guard("", sqliteProfile);
      const rows = desktopRows(this.home, id, this.guards.has(""));
      if (rows) desktop = {at, rows};
      else desktopUnknown = !!(flags & desktopPending) || !!old?.desktop.rows.length || !!old?.desktopUnknown;
    } catch { desktopUnknown = true; }
    // Only positive reads may clear a known backlog. An unsupported source
    // that has never reported pending work does not block other threads.
    this.guard(id, (serverUnknown ? flags & serverPending : server.rows.length ? serverPending : 0) |
      (desktopUnknown ? flags & desktopPending : desktop.rows.length ? desktopPending : 0));
    unknown ||= desktopUnknown;
    const queue = merge(server.rows, desktop.rows);
    if (!old || queue?.count !== old.queue?.count || server.rows.length !== old.server.rows.length ||
        desktop.rows.length !== old.desktop.rows.length)
      logger.info("Codex 排队同步（%s）服务端 %d 条，桌面暂存 %d 条，合并后 %d 条。",
        api ? "接口" : server.at === at ? "本地库" : "接口暂不可用",
        server.rows.length, desktop.rows.length, queue?.count ?? 0);
    return {at, server, desktop, queue, unknown, serverUnknown, desktopUnknown};
  }

  refresh(id: string, force: boolean) {
    const active = this.pending.get(id), old = this.cache.get(id);
    if (active || (!force && old && this.now() - old.at < 800)) return active;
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
    const next = { ...view };
    delete next.agentQueue;
    delete next.agentQueueUnknown;
    if (!id) return next;
    if (!snapshot || this.now() - snapshot.at >= maxAge || snapshot.unknown) next.agentQueueUnknown = true;
    if (snapshot?.queue && this.now() - snapshot.at < maxAge) next.agentQueue = snapshot.queue;
    return next;
  }
}
