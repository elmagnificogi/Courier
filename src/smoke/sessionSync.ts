import { testSyncStress } from "./syncStress";
import assert from "node:assert/strict";
import { join } from "node:path";
import { MobileStore, sha, type Task } from "../mobile/store";
import { historyRow, type ConversationPage } from "../mobile/conversationHistory";

export function testSessionSync(dir: string) {
  testSyncStress(dir);
  const long = "a".repeat(100000);
  assert.equal(historyRow("x",1,"q",long).bodyStamp,sha(long));
  assert.notEqual(historyRow("x",1,"q","b"+long.slice(1)).bodyStamp,sha(long));
  const path = join(dir, "session-sync");
  let db = new MobileStore(path);
  const target = "cursor:uia-demo", session = "a";
  const task: Task = { id:"A", title:"demo", prompt:"继续", target, session, text:"",
    at:10, status:"running", awaitingReceipt:true };
  db.save(task);
  const completed: Task = { ...task, status:"done", awaitingReceipt:false, turnId:"1", text:"结果", at:20 };
  db.save(completed, "verified");
  db.save({ ...completed, id:"B", turnId:"2", steers:["再看一下"], at:30 });
  const page: ConversationPage = { source:"cursor", next:"older", rows:["2","1"].map(id =>
    ({id, at:10, prompt:"继续", text:"结果", steps:"", finishedAt:20})) };
  const first = db.sync.page(target, session, page);
  assert.equal(first.rows.length, 2);
  assert.deepEqual(first.rows.map(r=>r.taskId), ["B","A"]);
  db.db.close();
  db = new MobileStore(path);
  assert.equal(db.sync.binding("A","1"), "verified");
  assert.equal(db.sync.binding("A","2"), undefined);
  const again = db.sync.page(target, session, page, first.version);
  assert.equal(again.unchanged, true);
  assert.deepEqual(again.rows, []);
  const changed = db.sync.page(target, session, { ...page, rows:[{ ...page.rows[0]!, text:"补全" }, page.rows[1]!] },
    first.version, first.rows.map(r => r.stamp!));
  assert.notEqual(first.version, changed.version);
  assert.equal(changed.rows[0]?.text, "补全");
  assert.equal(changed.rows[1]?.reuse, first.rows[1]?.stamp);
  assert.ok(!db.sync.page(target, "b", page, first.version).unchanged);
  const older = db.sync.page(target,session,page,undefined,[],"older");
  assert.notEqual(older.version,first.version);
  assert.ok(db.sync.page(target,session,page,older.version,[],"older").unchanged);
  const edited = {...page,rows:[{...page.rows[0]!,images:["new"]}]};
  assert.ok(!db.sync.page(target,session,edited,older.version,[],"older").unchanged);
  const rows = db.db.prepare("SELECT * FROM message_events ORDER BY seq").all();
  assert.deepEqual(rows.map(r => r.status), ["running","done","done"]);
  assert.equal(rows[1]?.turn, "1");
  assert.equal(rows[2]?.turn, "2");
  assert.equal(db.db.prepare("SELECT count(*) AS n FROM task_messages WHERE task='B'").get()?.n, 3);
  const legacy = {...task,id:"legacy",session:"old"};
  db.db.prepare("INSERT INTO tasks(id,data) VALUES(?,?)").run(legacy.id,JSON.stringify(legacy));
  const before = db.changes(0).high;
  db.db.close();
  db = new MobileStore(path);
  assert.equal(db.changes(0).high,before);
  assert.equal(db.db.prepare("SELECT count(*) AS n FROM message_events WHERE task='legacy'").get()?.n,1);
  for (let i=0;i<202;i++) db.save({...completed,id:"new-"+i,turnId:String(i+100)});
  assert.equal(db.sync.binding("A","1"), undefined);
  assert.ok(db.accepted("A") && !db.task("A"));
  assert.equal(db.db.prepare("SELECT count(*) AS n FROM task_messages WHERE task='A'").get()?.n,0);
  assert.equal(db.db.prepare("SELECT count(*) AS n FROM message_events WHERE task='A'").get()?.n,0);
  db.db.close();
}
