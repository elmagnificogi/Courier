import assert from "node:assert/strict";
import { join } from "node:path";
import { MobileStore, sha, type Task } from "../mobile/store";
import { frameScope, TextStream } from "../mobile/stream";
import { recoverAgentsTask } from "../mobile/agentsHistory";
import type { View } from "../mobile/desktop";

function verifyResume() {
  const prefix = "测🙂试".repeat(25000);
  const scope = frameScope(["view","","cursor:uia-test","A","one"]);
  const proof = scope + ":" + prefix.length + ":" + sha(prefix);
  const send = (session="A",text=prefix+"结束",turnId="one") => {
    const view = {target:"cursor:uia-test",session,turnId,text};
    return new TextStream(proof).encode({type:"view",view}) as {resumed?:string; view:typeof view};
  };
  assert.equal(send().view.text,"结束");
  assert.equal(send().resumed,sha(prefix));
  assert.equal(send("B").view.text,prefix+"结束");
  assert.equal(send("A",prefix+"结束","two").resumed,undefined);
  assert.equal(send("A","改"+prefix.slice(1)).resumed,undefined);
  const task = {id:"a",target:"cursor:uia-test",session:"A",turnId:"one",text:prefix+"补全"};
  const proof2 = frameScope(["task","a",task.target,"A","one"]) + ":" + prefix.length + ":" + sha(prefix);
  const replay = new TextStream(proof2).encode({type:"task",task,replay:true}) as {task:typeof task};
  assert.equal(replay.task.text,"补全");
}

export function testSyncStress(root:string) {
  verifyResume();
  const dir = join(root,"sync-restarts");
  let db = new MobileStore(dir);
  const start = 1700000000000;
  const target = "cursor:uia-test", session = "A";
  const sample:Task = {target,session,title:"工作区",startedAt:start,submittedAt:start+1,at:start+2,
    status:"running",awaitingReceipt:true,id:"lost",prompt:"继续",text:""};
  db.save(sample);
  db.save({...sample,id:"lost2",prompt:"再查"});
  db.save({...sample,id:"not-clicked",submittedAt:0});
  db.save({...sample,id:"codex",target:"codex:local"});
  db.save({...sample,id:"pinned",turnId:"early"});
  db.interrupt();
  db.save({...sample,id:"later",turnId:"new",status:"done",text:"后续完成"});
  assert.equal(db.pendingReceipts(target,session).length,3);
  assert.equal(db.task("not-clicked")?.status,"interrupted");
  assert.equal(db.unconfirmed("codex:local",session)?.id,"codex");
  const head = {prompt:"继续",startedAt:start+10,turnId:"new",text:"后续完成",ended:true,failed:false,at:start+20};
  const earlier = {...head,turnId:"early",startedAt:start+3,text:"回复",ended:false};
  const view = {...head,target,session,title:"工作区",busy:false} as unknown as View;
  const pinned = db.task("pinned")!;
  const found = recoverAgentsTask(pinned,view,{turns:[head,earlier],next:""})!;
  assert.ok(found.provisional && db.canRecover(pinned,found));
  assert.ok(!db.canRecover(db.task("lost")!,{...found,turnId:"new"}));
  db.save(found);
  const late = recoverAgentsTask(found,view,{turns:[head,{...earlier,text:"完整正文",ended:true}],next:""})!;
  assert.equal(late.text,"完整正文");
  assert.ok(!late.provisional && db.canRecover(found,late));
  db.save(late);
  assert.ok(!db.canRecover(found,late));
  const tracked:Task={...sample,session:"agents",id:"track",status:"running",turnId:"bound",awaitingReceipt:false};
  db.save(tracked,sha("record"));
  db.save({...tracked,status:"interrupted"});
  assert.equal(db.pendingReceipts(target,"agents")[0]?.id,tracked.id);
  db.save({...tracked,status:"interrupted",detached:true});
  assert.deepEqual(db.pendingReceipts(target,"agents"),[]);
  const rejected:Task={...sample,session:"agents",id:"draft",status:"failed",failure:"delivery",text:"stale tab"};
  db.save(rejected);
  assert.deepEqual(db.pendingReceipts(target,"agents"),[]);
  db.save({...rejected,text:"找不到 Cursor 发送按钮，已保留草稿。"});
  assert.equal(db.pendingReceipts(target,"agents")[0]?.id,"draft");
  const prior = db.task("lost")!;
  db.save({...prior,id:"duplicate"});
  assert.ok(!db.canRecover(prior,{...prior,turnId:"maybe"}));
  db.db.close();

  const path = join(root,"sync-load");
  db = new MobileStore(path);
  let seed = 123456;
  const random = () => ((seed = Math.imul(seed,1664525)+1013904223 >>> 0) / 4294967296);
  type Event = {seq:number;task:Task};
  const phones = [new Map<string,Event>(),new Map<string,Event>()];
  let checkpoint = 0, crashes = 0;
  for (let batch=0;batch<20;batch++) {
    const wire:Event[] = [];
    const send = (task:Task) => wire.push({seq:db.save(task),task});
    const tasks = Array.from({length:50},(_,i)=> {
      const id = batch*50+i;
      return {...sample,id:"task-"+id,turnId:"turn-"+id,session:"s-"+Math.floor(random()*7),
        at:start+id*100,startedAt:start+id*100,submittedAt:start+id*100};
    });
    for (const task of tasks) {
      send(task);
      if (random()<0.6) send({...task,text:"处理中",at:task.at+1});
    }
    if (random()<0.7) {
      db.db.close();
      db = new MobileStore(path);
      db.interrupt();
      crashes++;
      for (const t of tasks) assert.equal(db.task(t.id)?.failure,"unconfirmed");
    }
    for (const task of tasks) {
      const final:Task = {...task,status:"done",text:"结果-"+task.id,awaitingReceipt:false,at:task.at+2};
      if (db.task(task.id)?.failure) assert.ok(db.canRecover(db.task(task.id)!,final));
      send(final);
      if (random()<0.25) send({...final,text:"补全-"+task.id});
    }
    const replay = db.changes(checkpoint);
    for (const phone of phones) {
      const pending = wire.filter(()=>random()<0.6).concat(replay.rows,wire.filter(()=>random()<0.3));
      while (pending.length) {
        const entry = pending.splice(Math.floor(random()*pending.length),1)[0]!;
        if ((phone.get(entry.task.id)?.seq ?? 0)<entry.seq) phone.set(entry.task.id,entry);
      }
      const ids = new Set(replay.ids);
      for (const id of phone.keys()) if (!ids.has(id)) phone.delete(id);
      const truth = db.changes(0).rows;
      assert.equal(phone.size,truth.length);
      for (const row of truth) assert.deepEqual(phone.get(row.task.id),row);
    }
    checkpoint = replay.high;
  }
  assert.ok(db.accepted("task-0") && !db.task("task-0"));
  db.db.close();
  console.log("sync: 1000 tasks, two replicas, seven sessions, "+crashes+" restarts, 100k prefix and late revisions passed");
}
