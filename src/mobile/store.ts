import { draftNotices } from "./agentsHistory";
import { SessionJournal } from "./sessionJournal";
import { ReplyImages } from "./replyImages";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, randomInt, X509Certificate } from "node:crypto";
import { hostname, networkInterfaces } from "node:os";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { generate } from "selfsigned";
import type { TaskStatus } from "../tasks/TaskFlow";

export const mobileDir = resolve("artifacts", "mobile");
export const name = (process.env.COURIER_MOBILE_NAME || hostname()).slice(0, 50);
export const port = Number(process.env.COURIER_MOBILE_PORT || 8790);
export const sha = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");

export function mobileAddress(nics = networkInterfaces()): string | undefined {
  const found = Object.entries(nics).flatMap(([nic, addrs]) =>
    /zerotier|^zt[a-z0-9]+$/i.test(nic) ? (addrs ?? []).filter(a =>
      a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.")
    ).map(a => a.address) : []);
  const configured = process.env.COURIER_MOBILE_IP;
  return configured ? found.find(ip => ip === configured) : found.length === 1 ? found[0] : undefined;
}

export interface Task {
  id: string;
  target: string;
  session: string;
  title: string;
  prompt: string;
  steers?: string[];
  steerOffsets?: number[];
  finalStart?: number;
  text: string;
  status: TaskStatus;
  startedAt?: number;
  awaitingReceipt?: boolean;
  waitingForDesktop?: boolean;
  failure?: "delivery" | "unconfirmed" | "execution";
  recoveredReceipt?: true;
  submittedAt?: number;
  confirmedAt?: number;
  previousTurn?: string;
  receiptUntil?: number;
  provisional?: boolean;
  liveForm?: boolean;
  cursorApproval?: boolean;
  cursorProgress?: boolean;
  codexApproval?: boolean;
  cursorProject?: string;
  detached?: boolean;
  images?: string[];
  artifacts?: Array<{ name: string; key: string; size: number; at: number }>;
  turnId?: string;
  revision?: string;
  queue?: { since: number; after: string; digest: string; turn?: string; missingSince?: number; emptySince?: number };
  at: number;
}

export function recoveryTask(task: Task, boundAgent = false): Task | undefined {
  if (!task.session || !task.turnId) return;
  if (task.target === "codex:local") return { ...task, status: "tracking", awaitingReceipt: false, liveForm: false,
    ...(task.codexApproval ? { codexApproval: false, text: "" } : {}),
    queue: { turn: task.turnId, after: "", digest: "", since: task.startedAt ?? task.at } };
  if (task.cursorProject || (boundAgent && task.target.startsWith("cursor:uia-")))
    return { ...task, status: "tracking", awaitingReceipt: false, liveForm: false, detached:false,
    cursorApproval: false, cursorProgress: false,
    text: task.liveForm && !(task.cursorApproval && task.cursorProgress) ? "" : task.text };
}

export class MobileStore {
  readonly db: DatabaseSync;
  readonly images: ReplyImages;
  readonly sync: SessionJournal;

  constructor(readonly dir = mobileDir) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, "mobile.sqlite"));
    this.images = new ReplyImages(this.db);
    this.db.exec("PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL;" +
      "CREATE TABLE IF NOT EXISTS identity(id INTEGER PRIMARY KEY, cert TEXT, key TEXT);" +
      "CREATE TABLE IF NOT EXISTS selections(pin TEXT, target TEXT, choice TEXT, PRIMARY KEY(pin,target));" +
      "CREATE TABLE IF NOT EXISTS reading(pin TEXT, scope TEXT, anchor TEXT, offset INTEGER, stamp INTEGER, PRIMARY KEY(pin,scope));" +
      "CREATE TABLE IF NOT EXISTS devices(pin TEXT PRIMARY KEY, label TEXT, created INTEGER);" +
      "CREATE TABLE IF NOT EXISTS cursor_review_devices(pin TEXT PRIMARY KEY, paired INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS question_receipts(id TEXT PRIMARY KEY, state TEXT, created INTEGER);" +
      "CREATE TABLE IF NOT EXISTS tickets(hash TEXT PRIMARY KEY, expires INTEGER, pin TEXT, label TEXT, code TEXT);" +
      "CREATE TABLE IF NOT EXISTS tasks(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, data TEXT);" +
      "CREATE INDEX IF NOT EXISTS task_turn ON tasks(json_extract(data,'$.target')," +
      "json_extract(data,'$.session'),json_extract(data,'$.turnId')) WHERE json_extract(data,'$.status')='done';" +
      "CREATE TABLE IF NOT EXISTS outbox(scope TEXT PRIMARY KEY, data TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS codex_review_devices(pin TEXT PRIMARY KEY, paired INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS task_receipts(id TEXT PRIMARY KEY);" +
      "INSERT OR IGNORE INTO task_receipts SELECT id FROM tasks;");
    this.sync = new SessionJournal(this.db);
  }

  async identity() {
    const read = () => this.db.prepare("SELECT cert,key FROM identity WHERE id=1").get() as
      { cert: string; key: string } | undefined;
    if (!read()) {
      const pems = await generate([{ name: "commonName", value: "courier.local" }], {
        algorithm: "sha256", keySize: 2048, notAfterDate: new Date(Date.now() + 3650 * 86400000),
        extensions: [{ name: "basicConstraints", cA: false }, { name: "extKeyUsage", serverAuth: true }]
      });
      this.db.prepare("INSERT OR IGNORE INTO identity VALUES(1,?,?)").run(pems.cert, pems.private);
    }
    const tls = read()!;
    return { ...tls, pin: sha(new X509Certificate(tls.cert).raw) };
  }

  issue() {
    this.db.exec("DELETE FROM tickets");
    const token = randomBytes(32).toString("hex");
    this.db.prepare("INSERT INTO tickets(hash,expires) VALUES (?,?)").run(sha(token), Date.now() + 180000);
    return token;
  }

  claim(token: string, pin: string, label: string) {
    const code = String(randomInt(100000, 1000000));
    const update = this.db.prepare("UPDATE tickets SET pin=?,label=?,code=? WHERE hash=? AND expires>? AND pin IS NULL");
    update.run(pin, label.replace(/[\p{C}]/gu, ""), code, sha(token), Date.now());
    return this.pending(token, pin)?.code;
  }

  pending(token: string, pin?: string) {
    const row = this.db.prepare("SELECT pin,label,code FROM tickets WHERE hash=? AND expires>? AND pin IS NOT NULL")
      .get(sha(token), Date.now()) as { pin: string; label: string; code: string } | undefined;
    return !pin || row?.pin === pin ? row : undefined;
  }

  approve(token: string, code: string) {
    const row = this.db.prepare("DELETE FROM tickets WHERE hash=? AND code=? AND expires>? RETURNING pin,label")
      .get(sha(token), code, Date.now());
    if (!row) return false;
    this.db.prepare("DELETE FROM cursor_review_devices WHERE pin=?").run(row.pin!);
    this.db.prepare("DELETE FROM codex_review_devices WHERE pin=?").run(row.pin!);
    this.db.prepare("INSERT OR REPLACE INTO devices VALUES (?,?,?)").run(row.pin!, row.label!, Date.now());
    return true;
  }

  authorized(pin: string) {
    return !!this.db.prepare("SELECT 1 FROM devices WHERE pin=?").get(pin);
  }

  canReviewCodex(pin: string) {
    return !!this.db.prepare("SELECT 1 FROM devices d JOIN codex_review_devices r ON d.pin=r.pin AND d.created=r.paired WHERE d.pin=?").get(pin);
  }

  canReviewCursor(pin: string) {
    return !!this.db.prepare("SELECT 1 FROM devices d JOIN cursor_review_devices r ON d.pin=r.pin AND d.created=r.paired WHERE d.pin=?").get(pin);
  }

  // Local administration only. Pairing a phone never grants terminal review.
  setCursorReview(pin: string, enabled: boolean, paired?: number) {
    this.setReview("cursor", pin, enabled, paired);
  }

  setReview(ide: "codex" | "cursor", pin: string, enabled: boolean, paired?: number) {
    const table = ide === "codex" ? "codex_review_devices" : "cursor_review_devices";
    const device = this.db.prepare("SELECT created FROM devices WHERE pin=?").get(pin);
    if (!device) throw new Error("请使用已配对手机的完整指纹。");
    if (paired !== undefined && paired !== device.created) throw new Error("配对已变化，请重新选择设备。");
    if (enabled) {
      const result = this.db.prepare(`INSERT OR REPLACE INTO ${table} SELECT pin,created FROM devices WHERE pin=? AND created=?`)
        .run(pin,device.created!);
      if (!result.changes) throw new Error("配对已变化，请重新选择设备。");
    } else this.db.prepare(`DELETE FROM ${table} WHERE pin=? AND paired=?`).run(pin,device.created!);
  }

  receipt(id: string) {
    return this.db.prepare("SELECT state FROM question_receipts WHERE id=?").get(id)?.state as string | undefined;
  }

  markQuestion(id: string, state: string) {
    this.markReceipt(id, state);
  }

  markReceipt(id: string, state: string) {
    if (!state) { this.db.prepare("DELETE FROM question_receipts WHERE id=?").run(id); return; }
    this.db.prepare("INSERT OR REPLACE INTO question_receipts VALUES(?,?,?)").run(id, state, Date.now());
  }

  selection(pin: string, target: string) {
    return this.db.prepare("SELECT choice FROM selections WHERE pin=? AND target=?").get(pin, target)?.choice as string | undefined;
  }

  select(pin: string, target: string, choice?: string) {
    if (!choice) this.db.prepare("DELETE FROM selections WHERE pin=? AND target=?").run(pin, target);
    else if (this.authorized(pin)) this.db.prepare("INSERT OR REPLACE INTO selections VALUES(?,?,?)").run(pin, target, choice);
  }

  reading(pin: string) {
    return this.db.prepare("SELECT scope,anchor,offset,stamp FROM reading WHERE pin=? ORDER BY stamp DESC LIMIT 200").all(pin);
  }

  saveReading(pin: string, rows: {scope: string; anchor: string; offset: number; stamp: number}[]) {
    if (!this.authorized(pin)) return;
    const put = this.db.prepare("INSERT INTO reading VALUES(?,?,?,?,?) ON CONFLICT(pin,scope) DO UPDATE SET " +
      "anchor=excluded.anchor,offset=excluded.offset,stamp=excluded.stamp WHERE excluded.stamp>reading.stamp");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const r of rows) put.run(pin, r.scope, r.anchor, r.offset, r.stamp);
      this.db.prepare("DELETE FROM reading WHERE rowid IN (SELECT rowid FROM reading WHERE pin=? ORDER BY stamp DESC LIMIT -1 OFFSET 200)").run(pin);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  revoke(pin: string) {
    this.db.prepare("DELETE FROM reading WHERE pin=?").run(pin);
    this.db.prepare("DELETE FROM cursor_review_devices WHERE pin=?").run(pin);
    this.db.prepare("DELETE FROM codex_review_devices WHERE pin=?").run(pin);
    this.db.prepare("DELETE FROM selections WHERE pin=?").run(pin);
    return this.db.prepare("DELETE FROM devices WHERE pin=?").run(pin).changes === 1;
  }

  save(task: Task, record?: string) {
    // Keep a small id-only tombstone when message bodies age out. An old
    // client retry must not cause a second execution after history pruning.
    const payload = JSON.stringify(task);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT OR IGNORE INTO task_receipts VALUES(?)").run(task.id);
      const row = this.db.prepare("INSERT OR REPLACE INTO tasks(id,data) VALUES(?,?)").run(task.id, payload);
      this.sync.record(task, Number(row.lastInsertRowid), record);
      // In-flight receipts cannot increase the completed-history count.
      // Avoid parsing up to 200 full reply bodies on the critical send path.
      const active = ["running","queued","tracking","question"].includes(task.status) || task.failure === "unconfirmed";
      const pruned = active ? [] : this.db.prepare(`DELETE FROM tasks WHERE seq IN (SELECT seq FROM tasks
          WHERE json_extract(data,'$.status') NOT IN ('running','queued','tracking','question')
          AND coalesce(json_extract(data,'$.failure'),'') <> 'unconfirmed'
          ORDER BY seq DESC LIMIT -1 OFFSET 200)
          AND id NOT IN (SELECT json_extract(data,'$.after') FROM outbox WHERE json_extract(data,'$.after') IS NOT NULL) RETURNING id`).all();
      for (const old of pruned) {
        this.db.prepare("DELETE FROM cursor_bindings WHERE task=?").run(String(old.id));
        this.db.prepare("DELETE FROM message_events WHERE task=?").run(String(old.id));
        this.db.prepare("DELETE FROM task_messages WHERE task=?").run(String(old.id));
      }
      this.db.exec("COMMIT");
      return Number(row.lastInsertRowid);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  accepted(id: string) {
    return !!this.db.prepare("SELECT 1 FROM task_receipts WHERE id=?").get(id);
  }

  changes(after: number) {
    const high = Number(this.db.prepare("SELECT max(seq) AS seq FROM tasks").get()?.seq ?? 0);
    const rows = this.db.prepare("SELECT seq,data FROM tasks WHERE seq>? ORDER BY seq").all(after <= high ? after : 0);
    const ids = this.db.prepare("SELECT id FROM tasks").all().map(row => String(row.id));
    return { high, ids, rows: rows.map(row => ({ seq: Number(row.seq), task: JSON.parse(String(row.data)) as Task })) };
  }

  isCurrent(id: string, seq: number) {
    return !!this.db.prepare("SELECT 1 FROM tasks WHERE id=? AND seq=?").get(id,seq);
  }

  task(id: string): Task | undefined {
    const row = this.db.prepare("SELECT data FROM tasks WHERE id=?").get(id);
    return row && JSON.parse(String(row.data));
  }

  latestForSession(target: string, session: string): Task | undefined {
    const row = this.db.prepare(`SELECT data FROM tasks WHERE json_extract(data,'$.target')=?
      AND json_extract(data,'$.session')=? ORDER BY seq DESC LIMIT 1`).get(target, session);
    return row && JSON.parse(String(row.data));
  }

  // A newly queued send or a pre-click rejection has no transcript identity.
  // Keep the last usable evidence even if the service or phone reconnects.
  cursorReceipt(target: string, session: string): Task | undefined {
    const row = this.db.prepare(`SELECT data FROM tasks WHERE json_extract(data,'$.target')=?
      AND json_extract(data,'$.session')=? AND (
        (json_extract(data,'$.status')='done' AND length(json_extract(data,'$.turnId'))>0)
        OR (json_extract(data,'$.status') IN ('tracking','interrupted') AND id IN (SELECT task FROM cursor_bindings))
        OR (json_extract(data,'$.status')='failed' AND json_extract(data,'$.failure')='unconfirmed'))
      ORDER BY (json_extract(data,'$.status')='done') DESC, seq DESC LIMIT 1`).get(target,session);
    return row && JSON.parse(String(row.data));
  }

  unconfirmed(target: string, session: string): Task | undefined {
    return this.pendingReceipts(target,session).find(t => t.failure === "unconfirmed");
  }

  pendingReceipts(target: string, session: string): Task[] {
    return this.db.prepare(`SELECT data FROM tasks WHERE json_extract(data,'$.target')=?
      AND json_extract(data,'$.session')=? AND
      ((json_extract(data,'$.status')='failed' AND json_extract(data,'$.failure')='unconfirmed') OR
       (json_extract(data,'$.status')='done' AND json_extract(data,'$.provisional')=1) OR
       (json_extract(data,'$.status')='interrupted' AND coalesce(json_extract(data,'$.detached'),0)=0
         AND id IN (SELECT task FROM cursor_bindings)) OR
       (json_extract(data,'$.status')='failed' AND json_extract(data,'$.failure')='delivery'
         AND json_extract(data,'$.submittedAt')>0 AND json_extract(data,'$.text') IN (?,?)))
      ORDER BY seq DESC`).all(target,session,...draftNotices).map(r=>JSON.parse(String(r.data)) as Task);
  }

  // Re-read after I/O. Neither a later completion nor another phone can claim the same turn twice.
  canRecover(task: Task, result: Task) {
    const current = this.task(task.id);
    if (!current || result.id !== task.id || result.target !== task.target || result.session !== task.session ||
        current.target !== task.target || current.session !== task.session || !result.turnId || current.at !== task.at || current.status !== task.status ||
        current.text !== task.text || current.turnId !== task.turnId ||
        current.failure !== task.failure || current.provisional !== task.provisional ||
        result.turnId === task.previousTurn || (task.turnId && result.turnId !== task.turnId)) return false;
    const owner = this.completedTurn(task.target,task.session,result.turnId);
    if (owner && owner.id !== task.id) return false;
    return !!task.turnId || !this.pendingReceipts(task.target,task.session).some(other =>
      other.id !== task.id && (other.turnId ? other.turnId === result.turnId : other.prompt === task.prompt &&
        Math.floor((other.startedAt ?? 0)/60000) <= Math.floor((task.receiptUntil ?? task.at)/60000) &&
        Math.floor((task.startedAt ?? 0)/60000) <= Math.floor((other.receiptUntil ?? other.at)/60000)));
  }

  lastCompleted(target: string): Task | undefined {
    const row = this.db.prepare(`SELECT data FROM tasks WHERE json_extract(data,'$.target')=?
      AND json_extract(data,'$.status') NOT IN ('running','failed') ORDER BY seq DESC LIMIT 1`).get(target);
    return row && JSON.parse(String(row.data));
  }

  completedTurn(target: string, session: string, turnId: string): Task | undefined {
    if (!session || !turnId) return;
    const row = this.db.prepare(`SELECT data FROM tasks WHERE json_extract(data,'$.status')='done'
      AND json_extract(data,'$.target')=? AND json_extract(data,'$.session')=? AND json_extract(data,'$.turnId')=?
      ORDER BY seq DESC LIMIT 1`).get(target, session, turnId);
    return row && JSON.parse(String(row.data));
  }

  pendingQuestions(target: string, session: string) {
    return this.db.prepare(`SELECT data FROM tasks WHERE json_extract(data,'$.status')='question'
      AND json_extract(data,'$.target')=? AND json_extract(data,'$.session')=?`)
      .all(target, session).map(row => JSON.parse(String(row.data)) as Task);
  }

  history() {
    return this.db.prepare("SELECT data FROM tasks ORDER BY seq").all().map(r => JSON.parse(String(r.data)) as Task);
  }

  interrupt() {
    for (const task of this.history()) {
      // A deferred UIA action has no IDE receipt. Never replay a keyboard
      // operation after a restart, even if a replacement window has the same title.
      if (task.target.startsWith("cursor:uia-") && task.status === "queued" && task.awaitingReceipt && !task.queue) {
        delete task.waitingForDesktop;
        this.save({ ...task, status: "interrupted", awaitingReceipt: false,
          text: "服务已重启，已取消等待解锁，Cursor 未发送。" });
        continue;
      }
      if (task.status === "running" || (task.status === "question" && task.awaitingReceipt === false && task.liveForm)) {
        const resume = recoveryTask(task, !!task.turnId && !!this.sync.binding(task.id,task.turnId));
        if (!resume && task.session && task.startedAt && (task.target.startsWith("cursor:uia-") ||
            task.target === "codex:local") && task.submittedAt !== 0) {
          this.save({ ...task, status:"failed", failure:"unconfirmed", awaitingReceipt:false,
            // Don't match identical prompts typed hours later while the service was down.
            receiptUntil: Math.min(Date.now(),task.at + 60000),
            liveForm:false, cursorApproval:false, codexApproval:false,
            text:"服务重启，正在核对原会话，请勿重复发送。" });
          continue;
        }
        this.save(resume ?? { ...task, status: "interrupted", awaitingReceipt: false });
      }
      // Legacy releases inferred questions from punctuation. Real forms are
      // restored from the desktop's live view, never from that heuristic.
      if (task.status === "question" && !task.turnId && !task.revision && !task.queue)
        this.save({ ...task, status: "done" });
    }
  }
}
