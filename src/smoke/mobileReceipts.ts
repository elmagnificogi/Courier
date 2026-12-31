import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import type { CursorFrame } from "../mobile/cursorUIA";
import type { View } from "../mobile/desktop";
import { ActiveWriterError, CodexRpc, LocalCodex } from "../mobile/localCodex";
import { CodexQueues } from "../mobile/codexQueue";
import { NativeCursor } from "../mobile/nativeCursor";
import { serveMobile } from "../mobile/server";
import { MobileStore, type Task } from "../mobile/store";

async function cursorFrames() {
  const info = { target:"cursor:uia-ack", title:"Cursor Agents", ide:"cursor" as const, agentWindow:true };
  const initial: CursorFrame = { stamp:"a", tab:"title", tabId:"tab", tabs:[{key:"tab",title:"title",selected:true}],
    prompt:"继续", text:"old", busy:false, stop:false, submit:false, freeform:false, question:"",
    choices:[], selected:[], hint:"", available:true, minimized:false };
  for (const immediate of [true,false]) {
    const stop = new AbortController();
    const fresh = { ...initial, stamp:"b", messageKey:"new", busy:true, text:"" };
    const stale = { ...initial, stamp:"c", busy:true, text:"old + late delta" };
    let sent = 0, reads = 0, receipts = 0;
    const cursor = new NativeCursor(info, async op => {
      if (op === "send") { sent++; return immediate ? fresh : stale; }
      assert.equal(op,"read");
      if (sent) { reads++; return fresh; }
      return initial;
    }, undefined, undefined, {find:async()=>undefined});
    cursor.onView = view => {
      assert.equal(view.text, "");
      assert.equal(reads, immediate ? 0 : 1);
      receipts++;
      stop.abort();
    };
    await cursor.send((await cursor.view()).revision, "继续", {signal:stop.signal});
    cursor.close();
    assert.equal(sent,1);
    assert.equal(receipts,1);
  }
}

// Keep cleanup and the approval RPC blocked until the phone sees a real
// turn. Neither one is a prerequisite for the queue or the turn receipt.
export async function testMobileReceipts(root:string, pin:string, tls:{key:string;cert:string;servername:string}) {
  await cursorFrames();
  const store = new MobileStore(join(root,"queue-ack"));
  const invite = store.issue();
  assert.ok(store.approve(invite,store.claim(invite,pin,"test")!));
  const ca = (await store.identity()).cert;
  // Never let a developer's queue_1.sqlite mask an unimplemented mock RPC.
  const home = join(root, "queue-ack");
  class ReceiptReader extends CodexRpc {
    override readonly queues = new CodexQueues(this, home, home);
  }
  const reader = new ReceiptReader("unused");
  const agent = new LocalCodex(reader,store);
  const thread = { id:randomUUID(), name:"queue", cwd:root };
  const text = "继续", target = agent.info.target, id = randomUUID();
  const user = { id:"u", type:"userMessage", content:[{type:"text",text}] };
  const old = { id:"old", status:"completed", items:[user,{id:"a", type:"agentMessage",text:"old answer"}] };
  const latest = { id:"new", status:"inProgress", items:[user] };
  let submits = 0, probes = 0, closing = false;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  reader.call = async <T>(method:string) => {
    if (method === "thread/list") return {data:[thread]} as T;
    if (method === "thread/queue/list") return {data:[]} as T;
    if (method === "thread/read") { await blocked; return {thread} as T; }
    assert.equal(method,"thread/turns/list");
    return {data:submits && ++probes >= 2 ? [latest,old] : [old]} as T;
  };
  reader.shared.canSteer = async () => false;
  reader.openWriter = () => {
    const writer = new CodexRpc("unused");
    writer.call = async method => { assert.equal(method,"thread/resume"); throw new ActiveWriterError(); };
    writer.finishWriter = async () => { closing=true; await blocked; };
    return writer;
  };
  reader.enqueue = async (session,prompt) => {
    assert.equal(session,thread.id);
    assert.equal(prompt,text);
    submits++;
  };
  await agent.sessions();
  await agent.select(thread.id);
  const service = await serveMobile(store,"127.0.0.1",0,async()=>[],undefined,undefined,undefined,agent);
  const port = (service.server.address() as AddressInfo).port;
  const client = new WebSocket("wss://127.0.0.1:"+port+"/mobile/v1?stream=1",{...tls,ca});
  const events:Task[] = [];
  let view:View | undefined;
  client.on("message",raw=>{
    const msg=JSON.parse(raw.toString());
    if (msg.type==="task" && msg.task.id===id) events.push(msg.task);
    if (msg.type==="view") view=msg.view;
  });
  const wait = async (condition:()=>boolean) => {
    for (let i=0;i<400 && !condition();i++) await delay(10);
    assert.ok(condition(),"receipt blocked");
  };
  try {
    await wait(()=>view?.turnId===old.id);
    client.send(JSON.stringify({type:"send",id,target,text,revision:view!.revision}));
    await wait(()=>events.some(t=>t.turnId===latest.id));
    assert.ok(closing);
    assert.equal(submits,1);
    assert.ok(events.some(t=>t.status==="queued" && !t.turnId));
    assert.ok(events.every(t=>!t.turnId || t.turnId===latest.id));
    assert.ok(events.every(t=>t.status!=="running" || t.awaitingReceipt));
    assert.equal(store.task(id)?.queue?.turn,latest.id);
    assert.ok(events.every(t=>!t.confirmedAt || t.turnId===latest.id));
    assert.ok(events.some(t=>t.confirmedAt && t.submittedAt && t.confirmedAt>=t.submittedAt));
    release();
    await wait(()=>view?.turnId===latest.id);
    console.log("mobile: immediate and delayed Cursor rows, Codex queue boundary and receipt before approval passed");
  } finally {
    release();
    client.terminate();
    service.close();
    store.db.close();
  }
}
