import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Task } from "./store";
import type { ConversationPage, ConversationRow } from "./conversationHistory";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type WireRow = Partial<ConversationRow> & { stamp?: string; reuse?: string; taskId?: string };

// task.id is assigned before submission. A native turn is an optional, later
// association. In particular two equal prompts must never share a message ID.
export class SessionJournal {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS message_events(
        seq INTEGER PRIMARY KEY, task TEXT NOT NULL, scope TEXT NOT NULL, turn TEXT,
        at INTEGER NOT NULL, status TEXT NOT NULL, waiting INTEGER NOT NULL, failure TEXT);
      CREATE INDEX IF NOT EXISTS events_task ON message_events(task,seq);
      CREATE INDEX IF NOT EXISTS events_scope ON message_events(scope,seq);
      CREATE INDEX IF NOT EXISTS events_done_turn ON message_events(scope,turn,seq) WHERE status='done';
      CREATE TABLE IF NOT EXISTS task_messages(
        task TEXT NOT NULL, role TEXT NOT NULL, ordinal INTEGER NOT NULL, body TEXT NOT NULL,
        position INTEGER, seq INTEGER NOT NULL, PRIMARY KEY(task,role,ordinal));
      CREATE TABLE IF NOT EXISTS cursor_bindings(
        task TEXT PRIMARY KEY, turn TEXT NOT NULL, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_heads(
        scope TEXT PRIMARY KEY, version TEXT NOT NULL, observed INTEGER NOT NULL);
    `);
    // Do not advance the existing replay cursor during upgrade. Also handles
    // tasks written by a temporarily downgraded desktop.
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const table of ["task_messages","message_events","cursor_bindings"])
        db.exec("DELETE FROM " + table + " WHERE task NOT IN (SELECT id FROM tasks)");
      for (const row of db.prepare(`SELECT seq,data FROM tasks WHERE NOT EXISTS
        (SELECT 1 FROM message_events e WHERE e.seq=tasks.seq AND e.task=tasks.id)`).all())
        this.record(JSON.parse(String(row.data)), Number(row.seq));
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
  }

  binding(task: string, turn: string) {
    const row = this.db.prepare("SELECT record FROM cursor_bindings WHERE task=? AND turn=?").get(task,turn);
    return row && String(row.record);
  }

  // Called inside MobileStore.save's transaction. Keep the state trail without
  // duplicating a growing transcript at every token or persisting review controls.
  record(task: Task, seq: number, record?: string) {
    if (record && task.turnId && (task.status === "done" || task.status === "running" || task.status === "question"))
      this.db.prepare("INSERT OR REPLACE INTO cursor_bindings VALUES(?,?,?)").run(task.id,task.turnId,record);
    const scope = hash([task.target,task.session]);
    this.db.prepare("INSERT INTO message_events VALUES(?,?,?,?,?,?,?,?)").run(
      seq,task.id,scope,task.turnId || null,task.at,task.status,Number(!!task.awaitingReceipt),task.failure ?? null);
    const put = this.db.prepare(`INSERT INTO task_messages VALUES(?,?,?,?,?,?)
      ON CONFLICT(task,role,ordinal) DO UPDATE SET body=excluded.body,position=excluded.position,seq=excluded.seq
      WHERE body<>excluded.body OR position IS NOT excluded.position`);
    const message = (role: string, body: string, ordinal = 0, position?: number) =>
      put.run(task.id,role,ordinal,body,position ?? null,seq);
    message("user",task.prompt);
    task.steers?.forEach((text,i) => message("steer",text,i,task.steerOffsets?.[i]));
    if (task.text && !task.cursorApproval && !task.codexApproval && !task.liveForm) {
      if (task.status === "done") {
        if (task.finalStart) message("progress",task.text.slice(0,task.finalStart));
        message("assistant",task.text.slice(task.finalStart ?? 0));
      } else if (task.status === "failed" || task.status === "interrupted" || task.status === "stopped") {
        message("notice",task.text);
      } else message(task.status === "question" ? "question" : "progress",task.text);
    }
    // Bound the per-task journal during long streams while retaining the initial receipt.
    this.db.prepare(`DELETE FROM message_events WHERE task=? AND seq < (
      SELECT seq FROM message_events WHERE task=? ORDER BY seq DESC LIMIT 1 OFFSET 254)
      AND seq > (SELECT min(seq) FROM message_events WHERE task=?)`).run(task.id,task.id,task.id);
  }

  // Never join on a title, timestamp or prompt. A native row can also come
  // from someone typing at the computer and have no Courier task.
  link(target: string, session: string, page: ConversationPage) {
    if (!session || page.source === "tasks") return page.rows;
    const scope = hash([target,session]);
    const match = this.db.prepare(`SELECT e.task FROM message_events e JOIN tasks t ON t.seq=e.seq
      WHERE e.scope=? AND e.turn=? AND e.status='done' LIMIT 2`);
    return page.rows.map(row => {
      const hits = row.id ? match.all(scope,row.id) : [];
      return hits.length === 1 ? { ...row, taskId:String(hits[0]!.task) } : row;
    });
  }

  // A content version covers the ordered page, its boundary, native source
  // and last task update. Changing a body without changing a turn ID counts.
  page(target: string, session: string, page: ConversationPage, previous?: string, known: string[] = [], cursor = "") {
    const scope = hash([target,session]);
    const taskSeq = Number(this.db.prepare("SELECT max(seq) AS n FROM message_events WHERE scope=?").get(scope)?.n ?? 0);
    const linked = this.link(target,session,page);
    const stamps = linked.map(row => hash([page.source,row]));
    const pageScope = cursor ? hash([scope,cursor]) : scope;
    const version = hash([pageScope,cursor ? 0 : taskSeq,page.source,page.next,stamps]);
    if (this.db.prepare("SELECT version FROM session_heads WHERE scope=?").get(pageScope)?.version !== version) {
      this.db.prepare("INSERT OR REPLACE INTO session_heads VALUES(?,?,?)").run(pageScope,version,Date.now());
      this.db.exec("DELETE FROM session_heads WHERE rowid IN (SELECT rowid FROM session_heads ORDER BY observed DESC LIMIT -1 OFFSET 512)");
    }
    const unchanged = version === previous;
    const rows: WireRow[] = unchanged ? [] : linked.map((row,i) => {
      const stamp = stamps[i]!;
      return known.includes(stamp) ? { reuse:stamp } : { ...row, stamp };
    });
    return { version, taskSeq:cursor ? 0 : taskSeq, unchanged, rows };
  }
}
