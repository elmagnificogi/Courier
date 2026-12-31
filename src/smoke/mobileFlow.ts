import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { CodexQueues } from "../mobile/codexQueue";
import { generate } from "selfsigned";
import sharp from "sharp";
import { randomUUID, X509Certificate } from "node:crypto";
import { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { testTray } from "./tray";
import { testSessionSync } from "./sessionSync";
import { testAgentsPhone } from "./agentsHistory";
import { testMobileReceipts } from "./mobileReceipts";
import { WebSocket } from "ws";
import { MobileStore, sha, Task } from "../mobile/store";
import { serveMobile } from "../mobile/server";
import { LocalCodex, CodexRpc, answerBoundary } from "../mobile/localCodex";
import { View } from "../mobile/desktop";
import { Lane, Outbox, queueReason, readyForNext } from "../mobile/outbox";
import { SessionIndex } from "../mobile/sessionIndex";
import { TextStream } from "../mobile/stream";
import { CodexUsage, codexUsage, cursorUsage } from "../mobile/usage";
import { activityLabel } from "../mobile/steps";
import { CursorHistory, readTranscript } from "../mobile/cursorHistory";
import { MobileFiles, FileTransfers, sharedImage, taskFiles } from "../mobile/files";

async function testExistingCodexQueue(root: string) {
  const home = join(root, "desktop-queue");
  mkdirSync(home);
  const id = randomUUID(), other = randomUUID();
  const first = {id:"one", text:"同文", context:{fileAttachments:[{path:"private"}]}};
  const second = {id:"two", text:"同文", pausedReason:"paused"};
  const legacy = join(home, ".codex-global-state.json");
  const existing = {[id]:[first,second], [other]:[{id:"other",text:"隔离"}]};
  writeFileSync(legacy, JSON.stringify({"queued-follow-ups":existing}));
  let data: object[] = [], offline = false;
  const rpc = new CodexRpc("unused");
  rpc.call = async <T>(method:string) => {
    assert.equal(method, "thread/queue/list");
    if (offline) throw new Error("method not found -32601");
    return {data} as T;
  };
  const view = {...await new LocalCodex(rpc).view(), session:id};
  const read = async (reader:CodexQueues, session=id) => {
    await reader.refresh(session,true);
    return reader.attach({...view,session}).agentQueue;
  };
  const mixedKeys=async (save:(rows:object)=>void) => {
    const testReader=new CodexQueues(rpc,home,home);
    const local="local:"+id;
    save({[id]:[],[local]:[first]});
    assert.deepEqual(await read(testReader),{count:1,items:["同文"]});
    assert.equal(readyForNext({target:view.target,session:id,revision:"r"} as Lane,
      testReader.attach({...view,session:id,revision:"r",busy:false,readOnly:false})),false);
    save({[id]:[first],[local]:[first,second,{id:"remote",hostId:"other"}]});
    assert.deepEqual(await read(testReader),{count:2,items:["同文","同文"]});
    for (const broken of [{[id]:[first],[local]:{invalid:true}}, {[local]:[{}]}, []]) {
      save(broken);
      await read(testReader);
      assert.ok(testReader.attach({...view,session:id}).agentQueueUnknown);
    }
    assert.ok(!testReader.attach({...view,session:""}).agentQueueUnknown,"a new project has no thread queue");
    save({[id]:[],[local]:[]});
    assert.equal(await read(testReader),undefined);
    assert.ok(!testReader.attach({...view,session:id}).agentQueueUnknown);
  };
  await mixedKeys(rows=>writeFileSync(legacy, JSON.stringify({"queued-follow-ups":rows})));
  writeFileSync(legacy, JSON.stringify({"queued-follow-ups":existing}));
  let clock = 100, fail = false;
  const reader = new CodexQueues(rpc,home,home,() => clock);
  let guards = new MobileStore(join(home,"courier"));
  reader.bind(guards);
  // A timeout must not release the next Courier task after the preview expires.
  const flaky = new CodexQueues({call: async <T>() => {
    if (fail) throw Error("timeout");
    return {data:clock === 100 ? [{id:"queued",input:[]}] : []} as T;
  }}, join(home,"missing"), join(home,"missing"), () => clock);
  const lane = {target:view.target,session:id,revision:"same"} as Lane;
  const current = () => flaky.attach({...view,session:id,revision:"same",busy:false,readOnly:false});
  await flaky.refresh(id,true);
  assert.equal(current().agentQueue?.count,1);
  fail = true;
  clock += 16000;
  await flaky.refresh(id,true);
  assert.ok(!current().agentQueue && current().agentQueueUnknown);
  assert.equal(readyForNext(lane,current()),false);
  assert.match(queueReason(lane,undefined,current()),/核对/);
  fail = false;
  await flaky.refresh(id,true);
  assert.ok(readyForNext(lane,current()));
  assert.deepEqual(await read(reader),{count:2,items:["同文","同文"]});
  assert.deepEqual(await read(reader,other),{count:1,items:["隔离"]});
  assert.equal(await read(reader,randomUUID()),undefined);
  const gate = () => reader.attach({...view,session:id,revision:"same",busy:false,readOnly:false});
  renameSync(legacy, legacy+".absent");
  assert.equal((await read(reader))?.count,2);
  assert.ok(gate().agentQueueUnknown && !readyForNext(lane,gate()));
  clock += 16000;
  for (let i=0;i<2;i++) {
    assert.equal(await read(reader),undefined);
    assert.ok(gate().agentQueueUnknown && !readyForNext(lane,gate()));
  }
  for (let n=0;n<65;n++) await read(reader,randomUUID());
  await read(reader);
  assert.ok(gate().agentQueueUnknown && !readyForNext(lane,gate()),"eviction cannot release a native queue");
  guards.db.close();
  guards = new MobileStore(join(home,"courier"));
  const restarted = new CodexQueues(rpc,home,home,() => clock);
  restarted.bind(guards);
  await read(restarted);
  assert.ok(restarted.attach(view).agentQueueUnknown,"restart must keep the guard without caching text");
  const cleanThread=randomUUID();
  await read(restarted,cleanThread);
  assert.ok(!restarted.attach(view,cleanThread).agentQueueUnknown);
  reader.bind(guards);
  renameSync(legacy+".absent",legacy);
  assert.equal((await read(reader))?.count,2);
  assert.ok(!gate().agentQueueUnknown && !readyForNext(lane,gate()));
  const sqlite = join(home, ".codex-global-state.sqlite");
  const db = new DatabaseSync(sqlite);
  const server = new DatabaseSync(join(home, "queue_1.sqlite"));
  try {
    db.exec("CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key))");
    const save = (obj: object) => db.prepare("INSERT OR REPLACE INTO settings VALUES ('global','queued-follow-ups',?)")
      .run(JSON.stringify(obj));
    await mixedKeys(save);
    // The old JSON still contains two rows after storage migration.
    save({});
    assert.equal(await read(reader), undefined);
    const remote = {id:"ssh",text:"private",submissionOptions:{executionHostId:"remote"}};
    save({["local:"+id]:[first, second, remote], ["remote:"+id]:[remote]});
    const row = (clientUserMessageId:string,text:string) => ({id:randomUUID(),clientUserMessageId,input:[{type:"text",text}]});
    data = [row("three","同文"),row("one","duplicate in transition")];
    const combined = {count:3,items:["同文","同文","同文"]};
    assert.deepEqual(await read(reader),combined);
    assert.deepEqual(await read(new CodexQueues(rpc,home,home)),combined);
    save({[id]:[second]});
    assert.deepEqual((await read(reader))?.items,["同文","duplicate in transition","同文"]);
    data = [];
    assert.deepEqual(await read(reader),{count:1,items:["同文"]});
    server.exec("CREATE TABLE queued_items(id TEXT,thread_id TEXT,payload_json TEXT,queue_order INTEGER,created_at_ms INTEGER)");
    const insert = (thread:string, order:number, text:string) => server.prepare("INSERT INTO queued_items VALUES (?,?,?,?,0)")
      .run(randomUUID(),thread,JSON.stringify({UserInput:{content:[{type:"text",text}],client_id:randomUUID()}}),order);
    insert(other,1,"private");
    insert(id,2,"后");
    insert(id,1,"先");
    offline = true;
    assert.deepEqual((await read(reader))?.items,["先","后","同文"]);
    server.exec("DELETE FROM queued_items");
    save({[id]:[first]});
    assert.deepEqual(await read(reader),{count:1,items:["同文"]});
    save({});
    assert.equal(await read(reader),undefined);
    assert.equal(JSON.parse(readFileSync(legacy,"utf8"))["queued-follow-ups"][id].length,2);
    save({[id]:[first]});
    assert.equal((await read(reader))?.count,1);
  } finally {db.close();server.close();}
  // SQLite replacement must not fall back to the stale JSON file.
  renameSync(sqlite,sqlite+".absent");
  assert.equal((await read(reader))?.count,1);
  assert.ok(gate().agentQueueUnknown && !readyForNext(lane,gate()));
  const migrated = new CodexQueues(rpc,home,home,() => clock);
  migrated.bind(guards);
  assert.equal(await read(migrated),undefined);
  assert.ok(migrated.attach(view).agentQueueUnknown);
  renameSync(sqlite+".absent",sqlite);
  const restored = new DatabaseSync(sqlite);
  try { restored.exec("UPDATE settings SET value='{}'"); } finally { restored.close(); }
  assert.equal(await read(reader),undefined);
  assert.ok(!gate().agentQueueUnknown && readyForNext(lane,gate()));
  assert.equal(guards.db.prepare("SELECT flags FROM queue_guards WHERE thread=?").get(id),undefined);
  guards.db.close();
  rpc.close();
  console.log("mobile: pre-existing Codex queues, migration, reconnect, deduplication, scoped SQL fallback and removal passed");
}

function testSessionIndex() {
  const index=new SessionIndex();
  const sample=Array.from({length:750},(_,i)=>({key:String(i),title:"Chat "+i,project:"test",selected:i===0}));
  const firstPages=[...index.frames("a",sample,false)];
  assert.equal(firstPages.length,6);
  assert.deepEqual(firstPages.flatMap(page=>"rows" in page ? page.rows : []),sample);
  const known=firstPages.at(-1)!.version!;
  const moved=sample.map((row,i)=>({...row,selected:i===505}));
  const change=[...index.frames("a",moved,false,known)][0]!;
  assert.ok("base" in change && change.base===known && !change.rows.length);
  assert.deepEqual(change.selected,["505"]);
  assert.equal([...index.frames("b",moved,false,known)].length,6);
  assert.equal([...index.frames("a",moved,true,known)].at(-1)?.version,undefined);
  const renamed=moved.slice(1);
  renamed[1]={...renamed[1]!,title:"renamed"};
  const diff=[...index.frames("a",renamed,false,change.version)][0]!;
  assert.ok("base" in diff && diff.rows.length===1 && diff.removed[0]==="0");
}

export async function testMobileFlow(root: string, pin: string, tls: { ca: string; key: string; cert: string; servername: string }) {
  testSessionSync(root);
  testSessionIndex();
  await testExistingCodexQueue(root);
  await testMobileReceipts(root,pin,tls);
  await testAgentsPhone(root,pin,tls);
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const limits = { primary: { usedPercent: 33, windowDurationMins: 10080, resetsAt: reset }, secondary: null };
  const quota = { accountId: "private", rateLimits: { limitId: "other" },
    rateLimitsByLimitId: { codex: { ...limits, credits: { balance: "private" } } } };
  const weekly = { bucket: "primary", remaining: 67, minutes: 10080, resetsAt: reset * 1000 };
  assert.deepEqual(codexUsage(quota), [weekly]);
  assert.deepEqual(codexUsage(quota, reset * 1000), []);
  assert.deepEqual(codexUsage({rateLimits:{primary:{usedPercent:101},secondary:{usedPercent:100}}}),
    [{bucket:"secondary",remaining:0}]);
  assert.deepEqual(codexUsage({rateLimits:{...limits,limitId:"another"}}), []);
  assert.deepEqual(codexUsage({rateLimits:{primary:{usedPercent:0,windowDurationMins:300},secondary:limits.primary}}),
    [{bucket:"primary",remaining:100,minutes:300},{...weekly,bucket:"secondary"}]);
  const pools = [{bucket:"spacex",remaining:61},{bucket:"other",remaining:50}];
  assert.deepEqual(cursorUsage("SpaceX Models: 39% used · Other Models: 50% used"), pools);
  assert.deepEqual(cursorUsage("SpaceX 模型：已用 39% • 其他模型：剩余 50%"), pools);
  assert.deepEqual(cursorUsage("New Models: 12% used · Other Models: 50% used"), [pools[1]]);
  assert.deepEqual(cursorUsage("99% context used · SpaceX Models: 39% used"), [pools[0]]);
  assert.deepEqual(cursorUsage("Auto: 12% used · API: 39% used"),
    [{bucket:"auto",remaining:88},{bucket:"api",remaining:61}]);
  assert.deepEqual(cursorUsage("Auto + Composer：已使用 12% · 其他模型：剩余 9%"),
    [{bucket:"autoComposer",remaining:88},{bucket:"other",remaining:9}]);
  assert.deepEqual(cursorUsage("35% of weekly usage used"), [{bucket:"plan",remaining:65,minutes:10080}]);
  for (const label of ["", "99% context used", "103% used", "message: 88% used", "Auto: 1% used · Auto: 22% used"])
    assert.deepEqual(cursorUsage(label), []);
  let polls = 0;
  const cached = new CodexUsage(async () => { if (polls++) throw new Error("offline"); return quota; });
  assert.deepEqual(await Promise.all([cached.get(),cached.get()]), [[weekly],[weekly]]);
  assert.equal(polls,1);
  assert.deepEqual(await cached.get(Date.now()+16000), []);
  assert.equal(polls,2);
  await testTray(root);
  // Keep the previous receipt while a different session fills the history limit.
  const lab = new MobileStore(join(root, "pruning"));
  try {
    const queue = new Outbox(lab);
    const view = { target:"codex:local", session:"pinned", title:"example", revision:"r", busy:false, question:"", turnId:"turn" };
    const first = { ...view, id:"anchor", text:"result", status:"done" as const, prompt:"first", at:1 };
    lab.save(first);
    queue.change(pin, view, {op:"add",version:"",text:"next"}, first);
    for (let i=0; i<202; i++) lab.save({...first,session:"other",id:String(i)});
    const lane = new Outbox(lab).get(view.target, view.session)!;
    assert.equal(lab.task(lane.after)?.status, "done");
    assert.equal(lab.history().length,201);
    queue.change(pin,view,{op:"clear",version:lane.version});
    lab.save({...first,id:"latest"});
    assert.equal(lab.task(first.id), undefined);
    assert.ok(lab.accepted(first.id));
    const old = { ...view, target:"cursor:uia-first", session:randomUUID() };
    queue.change(pin,old,{ op:"add", version:"", text:"resume me" });
    const prior = queue.get(old.target,old.session)!;
    const dest = { ...old, target:"cursor:uia-second", session:randomUUID(), stop:false, choices:[], submit:false,
      prompt:"check", text:"", revision:sha("new") };
    assert.throws(() => queue.rebind(prior,"other",prior.version,dest));
    assert.throws(() => queue.rebind(prior,pin,randomUUID(),dest));
    assert.throws(() => queue.rebind(prior,pin,prior.version,{ ...dest,busy:true }));
    queue.rebind(prior,pin,prior.version,dest);
    assert.throws(() => queue.rebind(prior,pin,prior.version,dest));
    const recovered = new Outbox(lab);
    assert.equal(recovered.get(old.target,old.session),undefined);
    const moved = recovered.get(dest.target,dest.session)!;
    assert.deepEqual(moved.items, prior.items);
    assert.notEqual(moved.version,prior.version);
    assert.ok(readyForNext(moved,dest));
    assert.ok(!readyForNext(moved,{ ...dest,revision:sha("different") }));
  } finally { lab.db.close(); }
  const store = new MobileStore(join(root, "flow"));
  const invite = store.issue();
  assert.ok(store.approve(invite, store.claim(invite, pin, "test")!));
  const pc = await store.identity();
  const config = { ...tls, ca: pc.cert };
  const stream = new TextStream();
  let body = "", bytes = 0, serial = 0;
  for (let i = 1; i <= 240; i++) {
    const view = { target: "codex:local", session: "a", turnId: "t", text: "x".repeat(i * 100) };
    const frame = stream.encode({ type: "view", view }) as { base?: number; frame: number; view: View };
    if (frame.base) assert.equal(frame.base, serial);
    body = (frame.base ? body : "") + frame.view.text;
    bytes += Buffer.byteLength(frame.view.text);
    serial = frame.frame;
    assert.equal(body, view.text);
  }
  assert.ok(bytes < 25000);
  for (const session of ["b","a"]) {
    const changed = { target: "codex:local", session, turnId: "t", text: "corrected" };
    assert.ok(!("base" in stream.encode({ type: "view", view: changed })));
  }
  assert.equal(activityLabel("commandExecution", { command: "npm test --secret DO_NOT_PRINT", exitCode: 0 }), "› 执行 npm test · 成功");
  assert.equal(activityLabel("fileChange", {changes:[{path:"dir/a.ts"}, {path:".env"}]}), "› 修改文件 a.ts");
  const cancelled = readTranscript([
    JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "<user_query>test</user_query>" }] } }),
    JSON.stringify({ type: "turn_ended", status: "cancelled" })
  ].join("\n"), 1);
  assert.ok(cancelled.stopped);
  const since = Date.now();
  mkdirSync(join(store.dir, "shared"));
  for (const file of ["build.zip", "unrelated.pdf", "xbuild.zip"]) writeFileSync(join(store.dir, "shared", file), "fixture");
  assert.deepEqual((await taskFiles(store.dir, "见 [文件](shared/build.zip)", since)).map(f => f.name), ["build.zip"]);
  const later = Date.now() + 5000;
  assert.equal((await taskFiles(store.dir, "build.zip", later)).length, 0);
  assert.equal((await taskFiles(store.dir, "[包](other/shared/build.zip)", later)).length, 0);
  assert.equal((await taskFiles(store.dir, "[包](shared/build.zip)", later))[0]?.name, "build.zip");
  const history = new CursorHistory("sample");
  const row = { file:join(store.dir,"history.jsonl"), id:"sample", title:"history", time:since };
  const entries = Array.from({length:15}, (_,i) => [
    JSON.stringify({role:"user",message:{content:[{type:"text",text:"<user_query>同一问题</user_query>"}]}}),
    JSON.stringify({role:"assistant",message:{content:[{type:"text",text:"回复"+i}]}}),
    JSON.stringify({type:"turn_ended",status:i === 1 ? "cancelled" : "completed"})
  ].join("\n")).join("\n");
  const previousId = readTranscript(entries.split("\n").slice(0,6).join("\n"),since).turnId!;
  writeFileSync(row.file,entries);
  const previous = await history.findTurn(row,previousId);
  assert.equal(previous?.text,"回复1");
  assert.ok(previous?.stopped);
  assert.equal(await history.findTurn(row,"missing"),undefined);

  let transferClock = 0;
  let connected=true;
  const transfers = new FileTransfers(store.dir,()=>transferClock,owner=>owner===pin && connected);
  const initial = {type:"file",op:"upload",id:randomUUID(),transfer:randomUUID(),name:"upload.txt",
    offset:0,data:Buffer.from("abc").toString("base64")} as const;
  const retry = {...initial,id:randomUUID()};
  const [firstAck, duplicate] = await Promise.all([transfers.handle(pin,initial),transfers.handle(pin,retry)]);
  assert.deepEqual(duplicate,firstAck);
  assert.deepEqual(await transfers.handle(pin,{...retry,id:randomUUID()}),firstAck);
  assert.ok(transfers.busy);
  const final = {...retry,id:randomUUID(),offset:3,data:Buffer.from("def").toString("base64"),done:true,checksum:sha("abcdef")};
  await assert.rejects(transfers.handle("other",final), /过期/);
  const hold = {type:"file",op:"hold",id:randomUUID(),transfer:initial.transfer,offset:3} as const;
  await assert.rejects(transfers.handle("other",hold),/过期/);
  await assert.rejects(transfers.handle(pin,{...hold,offset:5}),/核对/);
  assert.deepEqual(await transfers.handle(pin,hold),{offset:3,held:true});
  assert.ok(transfers.busy);
  connected=false;
  assert.ok(!transfers.busy,"a paused offline phone must not block maintenance");
  transferClock += 15*60000;
  transfers.expire(()=>true);
  assert.deepEqual(await transfers.handle(pin,hold),{offset:3,held:true});
  connected=true;
  assert.ok(transfers.busy);
  transferClock += 20*60000;
  transfers.expire(()=>true);
  const saved = await transfers.handle(pin,final);
  assert.deepEqual(await transfers.handle(pin,{...final,id:randomUUID()}),saved);
  assert.ok("path" in saved);
  assert.equal(readFileSync(saved.path,"utf8"),"abcdef");
  await assert.rejects(transfers.handle(pin,{...final,transfer:randomUUID(),offset:0}), /校验失败/);
  const data = Buffer.alloc(270000,42);
  writeFileSync(join(store.dir,"shared","fixture.zip"),data);
  const [shared] = await taskFiles(store.dir,"fixture.zip",since);
  const get = {type:"file",op:"download",key:shared!.key,transfer:randomUUID(),id:randomUUID(),offset:0} as const;
  const begin = await transfers.handle(pin,get);
  assert.deepEqual(await transfers.handle(pin,{...get,id:randomUUID()}),begin);
  for (let i=0; i<205; ++i) writeFileSync(join(store.dir,"shared","extra-"+i+".txt"),"extra");
  const browser = new MobileFiles(store.dir);
  const list = { type:"file", op:"list", id:randomUUID(), offset:0, search:"EXTRA-" } as const;
  const first = await browser.handle(list);
  const second = await browser.handle({...list,offset:200});
  assert.equal(first.files?.length,200);
  assert.equal(second.files?.length,5);
  assert.equal((await browser.handle({...list,search:"fixture"})).files?.[0]?.key, shared!.key);
  await browser.close();
  const pauseGet={...hold,transfer:get.transfer,offset:begin.offset!};
  await transfers.handle(pin,pauseGet);
  transferClock+=10*60000;
  transfers.expire(()=>true);
  const tail = await transfers.handle(pin,{...get,id:randomUUID(),offset:begin.offset!});
  assert.ok("checksum" in tail);
  assert.equal(tail.checksum,sha(data));
  assert.equal(tail.offset,data.length);
  const parked={...get,transfer:randomUUID()};
  await transfers.handle(pin,parked);
  await transfers.handle(pin,{...pauseGet,transfer:parked.transfer});
  connected=false;
  assert.ok(!transfers.busy);
  connected=true;
  const cancel={...pauseGet,op:"cancel" as const,transfer:parked.transfer};
  await transfers.handle("another",cancel);
  assert.ok(transfers.busy);
  await transfers.handle(pin,cancel);
  await transfers.handle(pin,cancel);
  assert.ok(!transfers.busy);
  await assert.rejects(transfers.handle(pin,{...parked,offset:begin.offset!}),/过期/);
  const expired={...get,transfer:randomUUID()};
  await transfers.handle(pin,expired);
  await transfers.handle(pin,{...pauseGet,transfer:expired.transfer});
  transferClock+=31*60000;
  transfers.expire(()=>true);
  await assert.rejects(transfers.handle(pin,{...expired,offset:begin.offset!}),/过期/);
  assert.ok(!transfers.busy);
  transfers.close();

  const target = "codex:local";
  const sample: Task = { id: randomUUID(), session: "demo", status: "running", title: "t", prompt: "hello",
    text: "", at: Date.now(), turnId: "known", target };
  store.save(sample);
  const deferred: Task = { id: randomUUID(), target: "cursor:uia-test", session:"demo", title:"A", prompt:"pending",
    status:"queued", awaitingReceipt:true, waitingForDesktop:true, at:Date.now(), text:"待解锁" };
  store.save(deferred);
  store.interrupt();
  assert.equal(store.task(sample.id)?.queue?.turn, "known");
  store.save({ ...sample, status: "question", codexApproval: true, text: "待审批", liveForm: true, awaitingReceipt: false });
  store.interrupt();
  assert.equal(store.task(sample.id)?.status, "tracking");
  assert.ok(!store.task(sample.id)?.codexApproval);
  assert.equal(store.task(sample.id)?.text, "");
  assert.equal(store.task(sample.id)?.queue?.turn, "known");
  assert.equal(store.task(deferred.id)?.status,"interrupted");
  assert.equal(store.task(deferred.id)?.waitingForDesktop,undefined);
  assert.equal(store.task(deferred.id)?.awaitingReceipt,false);
  assert.match(store.task(deferred.id)!.text,/未发送/);
  store.save({ ...sample, status: "done", text: "原轮次" });
  store.save({ ...sample, id:randomUUID(), status:"done", session:"other", text:"其他会话" });
  store.save({ ...sample, id:randomUUID(), status:"done", turnId:"different", text:"新轮次" });
  assert.equal(store.completedTurn(target, "demo", "known")?.text, "原轮次");
  assert.equal(store.completedTurn("cursor:other", "demo", "known"), undefined);
  assert.equal(store.completedTurn(target, "other", "different"), undefined);
  assert.equal(store.completedTurn(target, "demo", ""), undefined);

  const answer = "分段一\n\n› 保留原文\n\n分段二";
  const prefix = "› 读取文件\n\n正在核对 🔎\n\n";
  const terminalItem = { type:"agentMessage", phase:"final_answer", text:answer };
  assert.deepEqual(answerBoundary(prefix + answer, terminalItem), {finalStart:prefix.length});
  assert.deepEqual(answerBoundary(prefix + answer, {...terminalItem,phase:"commentary"}), {});
  assert.deepEqual(answerBoundary("截断后的不同文本", terminalItem), {});
  const pages = new CodexRpc("unused");
  const all = Array.from({length:104},(_,id)=>({id:String(id), name:"session "+id, cwd:root}));
  pages.call = async <T>(_method: string, args: object) => ((args as {cursor?:string}).cursor ?
    {data:all.slice(99)} : {data:all.slice(0,100),nextCursor:"page2"}) as T;
  const paginated = new LocalCodex(pages);
  const readPage = pages.call;
  let pageReads = 0;
  pages.call = async <T>(method:string, params:object) => {
    assert.equal(method,"thread/list");
    assert.equal((params as {currentAccountOnly:boolean}).currentAccountOnly,true);
    pageReads++;
    return readPage<T>(method,params);
  };
  await paginated.locateSession("42");
  await paginated.select("42");
  assert.equal(pageReads,1);
  await paginated.locateSession("10");
  assert.equal(pageReads,1,"a known key requires no extra page");
  await paginated.locateSession("103");
  assert.equal(pageReads,3);
  await paginated.locateSession("absent");
  await assert.rejects(paginated.select("absent"),/过期/);
  assert.equal(paginated.selectedSession,"42");
  assert.equal((await paginated.sessions()).length,104);
  await paginated.select("103");
  assert.equal(paginated.selectedSession,"103");
  pages.call = async <T>() => ({data:[],nextCursor:"repeat"}) as T;
  await assert.rejects(paginated.sessions(), /游标重复/);
  paginated.close();

  const reader = new CodexRpc("unused");
  const local = new LocalCodex(reader, store);
  const threads = ["a", "b"].map(id => ({ id, cwd: root, name: id }));
  const turns = new Map<string, { id: string; status: string; items: { id: string; type: string; text: string }[] }>();
  const runs: Array<{ writer: CodexRpc; session: string; prompt: string; turnId: string }> = [];
  const interrupted: string[] = [];
  let releaseStop: (()=>void) | undefined;
  const steers: Array<{threadId: string; expectedTurnId: string; clientUserMessageId: string; input: {text: string}[]}> = [];
  const receipts: string[] = [];
  let awaitingApproval = false;
  let nativeQueue: object[] = [];
  let queueReadFailed = false, steerHistoryReads = 0;
  reader.call = async <T>(method: string, args: object) => {
if (method === "thread/items/list") { steerHistoryReads++; return {data:[]} as T; }
        if (method === "account/rateLimits/read") return quota as T;
    if (method === "thread/list") return { data: threads } as T;
    if (method === "thread/queue/list") {
      if (queueReadFailed) throw new Error("temporary");
      const { threadId, cursor } = args as {threadId: string; cursor?: string};
      if (threadId !== "a") return {data: []} as T;
      if (!cursor && nativeQueue.length > 1) return {data: nativeQueue.slice(0,2), nextCursor: "next"} as T;
      // A concurrent change can cause a page overlap, but identical prompts
      // with different submission IDs must not collapse into one.
      return {data: cursor ? nativeQueue.slice(1) : nativeQueue} as T;
    }
    if (method === "thread/read") return { thread: { id:(args as {threadId:string}).threadId,
      status:{type:"active",activeFlags:awaitingApproval ? ["waitingOnApproval"] : []} } } as T;
    assert.equal(method, "thread/turns/list");
    const turn = turns.get((args as {threadId: string}).threadId);
    return { data: turn ? [turn] : [] } as T;
  };
  let pauseResume = false;
  let resume: (() => void) | undefined;
  reader.openWriter = () => {
    const writer = new CodexRpc("unused");
    writer.call = async <T>(method: string, args: object) => {
      const { threadId, input } = args as {threadId: string; input: {text: string}[]};
      if (method === "thread/resume") {
        if (pauseResume) await new Promise<void>(resolve => { resume = resolve; });
        return { thread: threads.find(t => t.id === threadId) } as T;
      }
      if (method === "turn/steer") {
        const command = args as typeof steers[number];
        assert.equal(runs.find(r => r.writer === writer)?.turnId, command.expectedTurnId);
        steers.push(command);
        return { turnId: command.input[0]!.text === "mismatch" ? "wrong" : command.expectedTurnId } as T;
      }
      if (method === "turn/interrupt") {
        interrupted.push(threadId);
        if (interrupted.length === 1) await new Promise<void>(resolve=>{ releaseStop = resolve; });
        return {} as T;
      }
      assert.equal(method, "turn/start");
      const id = randomUUID();
      runs.push({ writer, session: threadId, prompt: input[0]!.text, turnId: id });
      return { turn: { id } } as T;
    };
    return writer;
  };
  const finish = (index: number, status = "completed") => {
    const run = runs[index]!;
    const turn = { id: run.turnId, status, completedAt:Date.now(), items: [{id:"reply", type:"agentMessage", text:"reply" + index}] };
    turns.set(run.session, turn);
    run.writer.onEvent!({ method: "turn/completed", params: {threadId: run.session, turn} });
  };
  await local.sessions();
  await local.select("a");
  const user = (id: string, text: string) => ({ id, type: "userMessage", text: "", content: [{ type: "text", text }] });
  const reply = (id: string, text: string) => ({ id, type: "agentMessage", text });
  turns.set("a", { id:"ordered", status:"inProgress", items: [
    user("first", "go"), reply("r1", "开始🚀"), user("s1", "补充"), reply("r2", "继续"),
    user("s2", "补充"), user("s3", "再看"), reply("r3", "结果")
  ] });
  const liveOrder = await local.view(true);
  const archivedOrder = (await local.historyPage("a", "")).rows[0]!;
  for (const order of [liveOrder, archivedOrder]) {
    assert.deepEqual(order.steers, ["补充", "补充", "再看"]);
    assert.deepEqual(order.steerOffsets, ["开始🚀".length, "开始🚀\n\n继续".length, "开始🚀\n\n继续".length]);
  }
  assert.equal(liveOrder.text, "开始🚀\n\n继续\n\n结果");
  assert.equal(archivedOrder.steps, "开始🚀\n\n继续");
  const png = await sharp({ create: { width: 800, height: 400, channels: 3, background: "#07685e" } }).png().toBuffer();
  const output = { id: "image", type: "imageGeneration", status: "completed", result: png.toString("base64") };
  const imageKey = sha(png);
  const imageItems = [output, { ...output, type: "imageView" }, { ...output, status: "inProgress" }];
  assert.deepEqual(store.images.collect("a", imageItems.slice(1)), {});
  assert.deepEqual(store.images.collect("a", [{ ...output, result: undefined, id: "path" }]), {});
  turns.set("a", { id: "image-turn", status: "completed", items: imageItems.map(i => ({...i, text:""})) });
  const page = await local.historyPage("a", "");
  assert.deepEqual(page.rows[0]?.images, [imageKey]);
  assert.ok(!JSON.stringify(page).includes(output.result));
  assert.deepEqual((await local.view(true)).images, [imageKey]);
  const recovered = await local.follow({ ...sample, session:"a", queue:{ turn:"image-turn", since, after:"", digest:"" } });
  assert.deepEqual(recovered?.images, [imageKey]);
  assert.equal(recovered?.status,"done");
  turns.delete("a");
  await local.view(true);
  writeFileSync(join(store.dir, "shared", "image.png"), png);
  const [file] = await taskFiles(store.dir, "image.png", since);
  assert.deepEqual(await sharedImage(store.dir, file!.key), png);
  await assert.rejects(sharedImage(store.dir, shared!.key));
  await assert.rejects(store.images.preview("../bad", false, async () => png));
  await assert.rejects(store.images.preview("0".repeat(64), false, async () => Buffer.from("<svg/>")));
  const service = await serveMobile(store, "127.0.0.1", 0, async () => [], undefined, undefined, undefined, local);
  const url = "wss://127.0.0.1:" + (service.server.address() as AddressInfo).port + "/mobile/v1?stream=1";
  let current: View | undefined;
  let lane: Lane | undefined;
  const errors: string[] = [];
  const approvalNotices: string[] = [];
  const commands: {challenge:string; command:string; text?:string}[] = [];
  const usageResults: object[] = [];
  const outboxResults: string[] = [];
  const batchResults: {id:string; accepted:boolean}[] = [];
  const switched: string[] = [];
  const rejected: string[] = [];
  const connectPrimary = () => new WebSocket(url, config).on("message", raw => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === "receipts") batchResults.push(...msg.rows);
    if (msg.type === "codexReviewResult") commands.push(msg);
    if (msg.type === "switchResult") {
      assert.equal(msg.target,target);
      assert.equal(msg.session,current?.session,"published view must precede the matching switch acknowledgement");
      switched.push(msg.id);
    }
    if (msg.type === "error" && msg.id) rejected.push(msg.id);
    if (msg.type === "usageResult") usageResults.push(msg);
    if (msg.type === "notice" && msg.text.includes("Codex 审批未通过")) approvalNotices.push(msg.text);
    if (msg.type === "view") current = msg.view;
    if (msg.type === "receipt" && msg.accepted) receipts.push(msg.id);
    if (msg.type === "outbox") lane = msg.lanes[0];
    if (msg.type === "outboxResult") outboxResults.push(msg.id);
    if (msg.type === "error") errors.push(msg.text);
  });
  let socket = connectPrimary();
  const wait = async (ok: () => boolean) => {
    for (let i = 0; i < 250 && !ok(); i++) await delay(20);
    assert.ok(ok(), "timed out: " + errors.join(","));
  };
  const send = (type: string, extra: object) => socket.send(JSON.stringify({
    type, target, revision: current!.revision, ...extra
  }));
  const change = (op: string, extra: object) => send("outbox", {
    op, version: lane?.version ?? "", id: randomUUID(), session: "a", ...extra
  });
  let otherSocket: WebSocket | undefined;
  try {
    await wait(() => current?.session === "a");
    const rev = current!.revision;
    nativeQueue = ["first", "second"].map(id => ({id, input:[{type:"text",text:"重复"}]}));
    nativeQueue.push({id:"third",input:[{type:"image",url:"private"},{type:"localAudio",path:"private"}]});
    send("refresh", {});
    await wait(() => current?.agentQueue?.count === 3);
    assert.deepEqual(current!.agentQueue?.items, ["重复", "重复", "[图片][音频]"]);
    assert.equal(current!.revision, rev);
    assert.equal(Boolean(lane), false);
    const blockedSend=randomUUID();
    send("send",{id:blockedSend,text:"do not overtake the native queue"});
    await wait(()=>rejected.includes(blockedSend));
    assert.match(errors.pop()!,/队列/);
    assert.equal(runs.length,0);
    assert.equal((await local.fork("b").view(true)).agentQueue, undefined);
    const cdp = {...current!,target:"codex:test"};
    delete cdp.agentQueue;
    assert.deepEqual((await local.desktopQueue({...cdp,session:'["local","a"]'}, true)).agentQueue, current!.agentQueue);
    assert.equal((await local.desktopQueue({...cdp,session:'["remote","a"]'}, true)).agentQueue, undefined);
    queueReadFailed = true;
    assert.equal((await local.view(true)).agentQueue?.count, 3);
    queueReadFailed = false;
    nativeQueue = [];
    send("refresh", {});
    await wait(() => !!current && !current.agentQueue);
    assert.equal(current!.revision, rev);
    assert.equal(runs.length, 0);
    const usageId = randomUUID(), unknown = randomUUID();
    socket.send(JSON.stringify({type:"usage",target,id:usageId}));
    await wait(() => usageResults.length === 1);
    assert.deepEqual(usageResults[0],{type:"usageResult",id:usageId,target,rows:[weekly]});
    socket.send(JSON.stringify({type:"usage",target:"codex:missing",id:unknown}));
    await wait(() => usageResults.length === 2);
    assert.deepEqual(usageResults[1],{type:"usageResult",id:unknown,target:"codex:missing",rows:[]});
    const phone = await generate([{name:"commonName",value:"phone2"}],{algorithm:"sha256"});
    const secondPin = sha(new X509Certificate(phone.cert).raw);
    const token = store.issue();
    assert.ok(store.approve(token,store.claim(token,secondPin,"test2")!));
    let other: View | undefined;
    let ack: {id:string;offset:number;held?:boolean;path?:string;checksum?:string;data?:string} | undefined;
    let features: string[] = [];
    let resynced = "";
    const lists: {version:string;unchanged?:boolean;rows?:unknown[];base?:string;selected?:string[]}[] = [];
    const versions: {version:string;unchanged:boolean;rows:unknown[]}[] = [];
    const upload = { ...initial, transfer:randomUUID() };
    const finishUpload = { ...final, transfer:upload.transfer };
    function connectSecond() {
      const client = new WebSocket(url,{...config,cert:phone.cert,key:phone.private});
      client.on("message",raw=>{
        const event = JSON.parse(raw.toString());
        if (event.type === "view") other = event.view;
        if (event.type === "file") ack = event;
        if (event.type === "ready") features = event.features;
        if (event.type === "history") versions.push(event);
        if (event.type === "sessions") lists.push(event);
        if (event.type === "resyncResult") resynced = event.id;
        if (event.type === "error") errors.push(event.text);
      });
      return client;
    }
    otherSocket = connectSecond();
    await wait(()=>other?.session==="a");
    otherSocket.send(JSON.stringify({type:"switch",target,revision:other!.revision,key:"b"}));
    await wait(()=>other?.session==="b");
    assert.equal(store.selection(secondPin,target),"b");
    assert.ok(features.includes("fileHold") && features.includes("fileResume") && features.includes("queueActions") && features.includes("queueSteer"));
    assert.ok(features.includes("sessionResync") && features.includes("historyVersion"));
    assert.ok(features.includes("sessionLookup") && features.includes("sessionVersions") && features.includes("sessionDelta"));
    otherSocket.send(JSON.stringify({type:"sessions",target,request:randomUUID()}));
    await wait(()=>lists.length===1);
    assert.ok(lists[0]?.rows?.length && lists[0].version);
    otherSocket.send(JSON.stringify({type:"sessions",target,request:randomUUID(),known:lists[0].version}));
    await wait(()=>lists.length===2);
    assert.ok(lists[1]?.unchanged && !lists[1].rows);
    otherSocket.send(JSON.stringify({type:"sessions",target,request:randomUUID(),known:sha("outdated")}));
    await wait(()=>lists.length===3);
    assert.deepEqual(lists[2]?.rows,lists[0].rows);
    const requestIndex=() => ({type:"sessions",target,request:randomUUID(),delta:true});
    otherSocket.send(JSON.stringify(requestIndex()));
    await wait(()=>lists.length===4);
    otherSocket.send(JSON.stringify({type:"switch",target,revision:other!.revision,key:"a"}));
    await wait(()=>other?.session==="a");
    otherSocket.send(JSON.stringify({...requestIndex(),known:lists[3]!.version}));
    await wait(()=>lists.length===5);
    assert.equal(lists[4]!.base,lists[3]!.version);
    assert.deepEqual(lists[4]!.selected,["a"]);
    assert.deepEqual(lists[4]!.rows,[]);
    otherSocket.send(JSON.stringify({type:"switch",target,revision:other!.revision,key:"b"}));
    await wait(()=>other?.session==="b");
    assert.ok(features.includes("codexReview") && !features.includes("codexReviewSetup"));
    const history = {type:"history",target,session:"b",versioned:true};
    otherSocket.send(JSON.stringify({...history,id:randomUUID()}));
    await wait(()=>versions.length===1);
    assert.match(versions[0]!.version,/^[a-f0-9]{64}$/);
    otherSocket.send(JSON.stringify({...history,id:randomUUID(),version:versions[0]!.version}));
    await wait(()=>versions.length===2);
    assert.equal(versions[1]?.unchanged,true);
    assert.deepEqual(versions[1]?.rows,[]);
    const syncId = randomUUID();
    otherSocket.send(JSON.stringify({type:"resync",id:syncId,target,session:"b"}));
    await wait(()=>resynced===syncId);
    assert.equal(other!.session,"b");
    assert.equal(current!.session,"a");
    assert.equal(store.selection(secondPin,target),"b");
    otherSocket.send(JSON.stringify(upload));
    await wait(()=>ack?.offset === 3);
    const pause = {...hold,transfer:upload.transfer,id:randomUUID()};
    otherSocket.send(JSON.stringify(pause));
    await wait(()=>ack?.id === pause.id && ack.offset===3 && ack.held===true);
    assert.ok(!service.idle());
    assert.equal(service.busyReason(), "文件传输中");
    assert.ok(features.includes("imagePreview") && features.includes("steer") && features.includes("usage") && features.includes("historyDelta"));
    for (const [key, detail] of [[imageKey, false], [file!.key, true]] as const) {
      const id = randomUUID();
      otherSocket.send(JSON.stringify({type:"file", op:"preview", key, id, detail}));
      await wait(() => ack?.id === id);
      const info = await sharp(Buffer.from(ack!.data!, "base64")).metadata();
      assert.equal(info.format, "webp");
      assert.equal(info.width, detail ? 800 : 640);
      assert.equal(info.height, detail ? 400 : 320);
    }
    assert.equal(current!.session,"a");
    await new Promise<void>(resolve=>{ otherSocket!.once("close",resolve); otherSocket!.close(); });
    await wait(()=>service.idle());
    other = undefined;
    otherSocket = connectSecond();
    await wait(()=>other?.session==="b");
    assert.equal(service.busyReason(), "文件传输中");
    assert.equal(current!.session,"a");
    // Reconnect over a fresh TLS channel and retry the last block as if the
    // acknowledgement had been lost. The same transfer must not append twice.
    const replayBlock = {...upload,id:randomUUID()};
    otherSocket.send(JSON.stringify(replayBlock));
    await wait(()=>ack?.id === replayBlock.id);
    assert.equal(ack!.offset,3);
    otherSocket.send(JSON.stringify(finishUpload));
    await wait(()=>ack?.id === finishUpload.id);
    assert.equal(ack!.checksum,sha("abcdef"));
    assert.equal(readFileSync(ack!.path!,"utf8"),"abcdef");
    assert.ok(service.idle());
    // Re-pairing the same certificate before the next poll cannot revive an old connection.
    const disconnected = new Promise<number>(resolve => otherSocket!.once("close",code => resolve(code)));
    assert.ok(store.revoke(secondPin));
    assert.equal(store.selection(secondPin,target),undefined);
    const replacement = store.issue();
    assert.ok(store.approve(replacement,store.claim(replacement,secondPin,"test2")!));
    otherSocket.send(JSON.stringify({type:"ping"}));
    await wait(() => otherSocket?.readyState === WebSocket.CLOSED);
    assert.equal(await disconnected,4003);
    assert.ok(store.revoke(secondPin));
    const first = randomUUID();
    send("send", { id: first, text: "A" });
    await wait(() => !!current?.stop);
    assert.equal(store.task(first)?.turnId, runs[0]?.turnId);
    const flag = (activeFlags: string[]) => runs[0]!.writer.onEvent!({ method: "thread/status/changed",
      params: {threadId: "a", status: {type: "active", activeFlags}} });
    flag(["waitingOnApproval"]);
    await wait(() => !!current?.codexApproval);
    assert.equal(store.task(first)?.codexApproval, true);
    assert.equal(store.task(first)?.status, "question");
    assert.equal(current!.question, "");
    assert.equal(current!.stop, false);
    assert.equal(current!.questionHint, store.task(first)?.text);
    change("add", { text: "not queued" });
    await wait(() => errors.length === 1);
    assert.match(errors.pop()!, /审批/);
    assert.ok(!lane?.items.length);
    send("control", {index:-3, reply:"test"});
    await wait(() => errors.length === 1);
    assert.match(errors.pop()!, /审批/);
    assert.equal(steers.length, 0);
    flag([]);
    await wait(() => !!current?.stop);
    assert.ok(!current!.codexApproval && !store.task(first)?.codexApproval);
    assert.equal(store.task(first)?.status, "running");
    const denied: object[] = [];
    runs[0]!.writer.write = msg => { denied.push(msg); };
    const approval = { threadId:"a", turnId:runs[0]!.turnId, itemId:randomUUID(), kind:"command",
      command:"git status --short", cwd:root };
    runs[0]!.writer.onEvent!({method:"item/commandExecution/requestApproval",id:72,params:approval});
    await wait(() => !!current?.commandReview);
    assert.ok(!JSON.stringify(store.task(first)).includes(approval.command));
    const inspect = { id:randomUUID(), action:"inspect", session:"a", turnId:approval.turnId };
    send("codexReview",inspect);
    await wait(() => commands.length === 1);
    assert.equal(commands[0]?.command, approval.command);
    const decision = { ...inspect,id:randomUUID(),revision:current!.revision,
      action:"allowOnce", confirm:true, challenge:commands[0]!.challenge };
    send("codexReview",{ ...decision,challenge:"0".repeat(64) });
    await wait(() => errors.length === 1);
    assert.match(errors.pop()!, /已过期/);
    assert.equal(denied.length,0);
    send("codexReview",{ ...inspect,id:randomUUID() });
    await wait(() => commands.length === 2);
    send("codexReview",{ ...decision,id:randomUUID(),challenge:commands[1]!.challenge });
    await wait(() => commands.length === 3 && !current?.codexApproval);
    assert.deepEqual(denied.pop(),{id:72,result:{decision:"accept"}});
    send("codexReview",decision);
    await wait(() => errors.length === 1);
    assert.match(errors.pop()!,/变化|提交/);
    assert.equal(denied.length,0);
    const requests = ["other", "a", "a"];
    for (const [id, threadId] of requests.entries())
      runs[0]!.writer.onEvent!({method:"item/fileChange/requestApproval",id,params:{threadId,turnId:runs[0]!.turnId}});
    await wait(() => approvalNotices.length === 1);
    assert.equal(denied.length, 3);
    assert.ok(denied.every(reply => "error" in reply && !("result" in reply)));
    assert.ok(!current!.codexApproval && !store.task(first)?.codexApproval);
    runs[0]!.writer.onEvent!({method:"item/completed",params:{ threadId:"a",turnId:runs[0]!.turnId,item:output }});
    await wait(() => current?.images?.[0] === imageKey);
    assert.deepEqual(store.task(first)?.images, [imageKey]);
    const addTicket = randomUUID();
    change("add", {text:"later",id:addTicket});
    await wait(() => lane?.items.length === 1);
    const versionAfterAdd = lane!.version;
    change("add", {text:"later",id:addTicket,version:""});
    await wait(() => outboxResults.filter(id => id === addTicket).length === 2);
    assert.equal(lane!.version, versionAfterAdd);
    assert.equal(lane!.items.length,1);
    const otherText = {target,session:"a",id:addTicket,text:"different"};
    assert.throws(() => new Outbox(store).replay(pin,otherText),/另一条/);
    assert.equal(new Outbox(store).replay(secondPin,otherText),false);
    change("add", {text: "second"});
    await wait(() => lane?.items.length === 2);
    change("up", {item: lane!.items[1]!.id});
    await wait(() => lane?.items[0]?.text === "second");
    change("edit", {item: lane!.items[0]!.id, text: "edited"});
    await wait(() => lane?.items[0]?.text === "edited");
    change("cancel", {item: lane!.items[1]!.id});
    await wait(() => lane?.items.length === 1);
    const saved = new Outbox(store).get(target, "a")!;
    socket.send(JSON.stringify({type:"receipts",ids:[addTicket,addTicket,unknown]}));
    await wait(() => batchResults.length === 2);
    assert.deepEqual(batchResults,[{id:addTicket,accepted:true},{id:unknown,accepted:false}]);
    assert.ok(new Outbox(store).replay(pin,{...otherText,text:"later"}));
    assert.equal(saved.items[0]?.text, "edited");
    runs[0]!.writer.onEvent!({method:"item/agentMessage/delta",params:{
      threadId:"a", turnId:runs[0]!.turnId, itemId:"reply", delta:"reply"
    }});
    await wait(() => current?.text === "reply");
    // The phone saw "rep" when the user tapped. Two more characters
    // arrived while that request was in flight.
    const steer = { id: randomUUID(), session: "a", turnId: runs[0]!.turnId, text: "补充说明", position: 3 };
    send("steer", steer);
    await wait(() => receipts.includes(steer.id));
    assert.deepEqual(steers, [{threadId:"a", expectedTurnId:steer.turnId, clientUserMessageId:steer.id,
      input:[{type:"text",text:steer.text,text_elements:[]}]}]);
    assert.deepEqual(store.task(first)?.steers, [steer.text]);
    assert.deepEqual(store.task(first)?.steerOffsets, [3]);
    assert.equal(store.task(first)?.prompt, "A");
    assert.equal(store.task(first)?.status, "running");
    assert.equal(store.task(steer.id),undefined);
    send("steer", steer);
    send("receipt", {id:steer.id});
    await wait(() => receipts.length === 3);
    assert.equal(steers.length,1);
    send("steer",{...steer,id:randomUUID(),turnId:"other"});
    await wait(() => errors.length === 1);
    assert.match(errors.pop()!, /无法追加/);
    assert.equal(steers.length,1);
    const mismatch = {...steer,id:randomUUID(),text:"mismatch"};
    send("steer",mismatch);
    await wait(() => errors.length === 1);
    assert.match(errors.pop()!, /未确认/);
    send("steer",mismatch);
    await wait(() => errors.length === 1);
    assert.match(errors.pop()!, /编号/);
    assert.equal(steers.length,2);
    assert.equal(receipts.length,3);
    assert.equal(lane?.version,saved.version);
    assert.deepEqual(store.task(first)?.steers, [steer.text]);
    assert.equal(runs.length,1);
    assert.ok(!readyForNext(saved, current!, store.task(first)));
    const idle = { ...current!, busy: false };
    const predecessor = store.task(first)!;
    assert.ok(!readyForNext(saved, idle, { ...predecessor, status: "stopped" }));
    assert.equal(queueReason(saved,{...predecessor,status:"stopped"},idle),"上一项已停止");
    const queue = new Outbox(store);
    const demo = {...idle,session:"queue-test"};
    const version = () => queue.get(target,demo.session)?.version ?? "";
    for (const text of ["one","two"]) queue.change(pin,demo,{op:"add",text,version:version()});
    const head = queue.get(target,demo.session)!.items[0]!;
    queue.change(pin,demo,{op:"skip",item:head.id,version:version()});
    assert.equal(queue.get(target,demo.session)?.items[0]?.text,"two");
    assert.throws(()=>queue.change(pin,demo,{op:"skip",item:head.id,version:version()}),/队首/);
    queue.change(pin,demo,{op:"clear",version:version()});
    assert.ok(!queue.get(target,demo.session));
    assert.ok(!readyForNext(saved, idle, { ...predecessor, status: "failed" }));
    assert.ok(!readyForNext(saved, { ...idle, turnId: "other" }, { ...predecessor, status: "done" }));
    assert.throws(() => new Outbox(store).change(pin, current!, { op:"cancel", item:saved.items[0]!.id, version:"old" }), /变化/);
    assert.throws(() => new Outbox(store).change("another", current!, { op:"down", item:saved.items[0]!.id, version:saved.version }), /变化/);
    // Reopen the queue after reconnect, on a separate command-rate window.
    await new Promise<void>(resolve => { socket.once("close", resolve); socket.close(); });
    const beforeReconnect = current;
    const previousLane = lane;
    socket = connectPrimary();
    await wait(() => current !== beforeReconnect && current?.turnId === steer.turnId && !!current?.stop &&
      lane !== previousLane && lane?.version === saved.version);
    // Promote a non-head item. The original head must still start once when this turn finishes.
    change("add", {text:"先补充这一条"});
    await wait(() => lane?.items.length === 2);
    const promote = { id:randomUUID(), session:"a", turnId:steer.turnId, version:lane!.version,
      item:lane!.items[1]!.id, position:4 };
    assert.throws(() => new Outbox(store).steerItem(secondPin, {target,...promote}), /变化/);
    assert.throws(() => new Outbox(store).steerItem(pin, {target,...promote,version:saved.version}), /变化/);
    send("queueSteer", promote);
    await wait(() => outboxResults.includes(promote.id));
    assert.deepEqual(lane!.items, saved.items);
    assert.equal(new Outbox(store).get(target,"a")?.after,first);
    assert.equal(steers.at(-1)?.input[0]?.text,"先补充这一条");
    assert.equal(steers.at(-1)?.clientUserMessageId,promote.id);
    assert.equal(store.task(promote.item),undefined);
    assert.equal(runs.length,1);
    send("queueSteer",promote);
    await wait(() => errors.length === 1);
    assert.match(errors.pop()!,/变化/);
    assert.equal(steers.length,3);
    // A lost or mismatched acknowledgement must not release the item to automatic drain.
    change("add", {text:"mismatch"});
    await wait(() => lane?.items.length === 2);
    const uncertain = lane!.items[1]!.id;
    send("queueSteer",{...promote,id:randomUUID(),version:lane!.version,item:uncertain});
    await wait(() => errors.length === 1 && lane?.heldSteer === uncertain);
    assert.match(errors.pop()!, /未确认/);
    const held = new Outbox(store).get(target,"a")!;
    assert.equal(held.heldSteer,uncertain);
    assert.ok(!readyForNext(held,idle,{...predecessor,status:"done"}));
    assert.match(queueReason(held), /第 2 项追加结果未确认/);
    assert.throws(() => new Outbox(store).change(pin,idle,{op:"resume",version:held.version}),/未确认/);
    change("restore",{item:uncertain});
    await wait(() => lane?.items.length === 2 && !lane.heldSteer);
    assert.equal(lane!.items[1]!.id,uncertain);
    const readsBeforeRecovery = steerHistoryReads;
    const recoverId = randomUUID();
    send("queueSteer",{...promote,id:recoverId,version:lane!.version,item:uncertain});
    await wait(() => errors.length === 1 && lane?.heldSteer === uncertain);
    assert.match(errors.pop()!, /未确认/);
    // The writer reported a different turn, but the matching user message
    // subsequently arrived in the requested thread. Force an empty read first,
    // so this regression is independent of the two-second scheduler phase.
    await wait(() => steerHistoryReads > readsBeforeRecovery);
    assert.equal(lane!.heldSteer,uncertain);
    runs[0]!.writer.onEvent!({method:"item/completed",params:{
      threadId:"a",turnId:steer.turnId,item:{type:"userMessage",id:"native",clientUserMessageId:recoverId}
    }});
    await wait(() => lane?.items.length === 1 && !lane.heldSteer);
    assert.deepEqual(lane!.items,saved.items);
    assert.equal(steers.length,5);
    assert.equal(steerHistoryReads,readsBeforeRecovery+1,"no repeated history RPC while backing off");
    const failedSwitch = randomUUID();
    send("switch",{key:"b",id:failedSwitch,revision:"f".repeat(64)});
    await wait(() => rejected.includes(failedSwitch));
    assert.match(errors.pop()!, /更新/);
    const switchId = randomUUID();
    send("switch", {key: "b",id:switchId});
    await wait(() => current?.session === "b" && switched.includes(switchId));
    const second = randomUUID();
    send("send", {id: second, text: "B"});
    await wait(() => !!current?.stop);
    assert.equal(runs.length, 2);
    assert.notEqual(runs[0]!.writer, runs[1]!.writer);
    send("steer",{...steer,id:randomUUID()});
    await wait(() => errors.length === 1);
    assert.match(errors.pop()!,/无法追加/);
    assert.equal(steers.length,5);
    // Bring the second device back into the same turn and race the stop operation.
    const again = store.issue();
    assert.ok(store.approve(again,store.claim(again,secondPin,"test2")!));
    store.select(secondPin,target,"b");
    other = undefined;
    otherSocket = connectSecond();
    await wait(()=>other?.session === "b" && !!other.stop);
    send("control", {index: -1});
    await wait(() => interrupted.length === 1);
    otherSocket.send(JSON.stringify({type:"control",id:randomUUID(),revision:other!.revision,index:-1,target}));
    await wait(()=>errors.length > 0);
    assert.match(errors.pop()!,/操作正在确认/);
    releaseStop!();
    assert.deepEqual(interrupted, ["b"]);
    finish(0);
    await wait(() => runs.length > 2);
    assert.equal(current!.session, "b");
    assert.equal(runs[2]?.session, "a");
    assert.equal(runs[2]?.prompt, "edited");
    assert.equal(store.task(first)?.text, "reply0");
    assert.equal(store.task(first)?.finalStart,0);
    assert.deepEqual(store.task(first)?.steerOffsets, [3,4,4]);
    assert.deepEqual(store.task(first)?.steers, [steer.text,"先补充这一条","mismatch"]);
    assert.deepEqual(store.task(first)?.images, [imageKey]);
    assert.equal(current!.images, undefined);
    assert.equal(store.task(saved.items[0]!.id)?.images, undefined);
    finish(1, "interrupted");
    finish(2, "failed");
    await wait(() => store.task(second)?.status === "stopped" && store.task(saved.items[0]!.id)?.status === "failed");
    assert.equal(store.task(saved.items[0]!.id)?.failure, "execution");
    await wait(()=>other?.turnId === runs[1]!.turnId && !other.busy);
    assert.equal(interrupted.length,1);
    assert.ok(store.revoke(secondPin));
    otherSocket.close();
    await wait(() => current?.turnId === runs[1]!.turnId && !current.busy);
    const late = randomUUID();
    // Switch B -> A before B's writer has even acquired the thread.
    pauseResume = true;
    send("send", { id:late, text:"late" });
    await wait(() => !!resume);
    send("switch", { key:"a" });
    await wait(() => current?.session === "a");
    pauseResume = false;
    resume!();
    await wait(() => runs.length === 4 && !!store.task(late)?.turnId);
    const run = runs[3]!;
    assert.equal(run.session, "b");
    assert.equal(current!.session, "a");
    send("switch", {key:"b"});
    await wait(() => current?.session === "b" && !!current?.stop);
    assert.equal(current!.turnId, run.turnId);
    const empty = { id: run.turnId, status: "completed", items: [] };
    turns.set(run.session, empty);
    run.writer.onEvent!({ method:"turn/completed", params:{threadId:run.session, turn:empty} });
    await wait(() => store.task(late)?.status === "tracking" && current?.turnId === run.turnId &&
      !current.busy && !!current.questionHint?.includes("已接收"));
    assert.equal(store.task(late)?.queue?.turn,run.turnId);
    assert.equal(current!.text, "");
    // Leave B during readback. Its answer arrives while A is on screen.
    send("switch", {key:"a"});
    await wait(() => current?.session === "a");
    turns.set(run.session, { ...empty, items:[{id:"late",type:"agentMessage",text:"晚到的答案"}] });
    await wait(() => store.task(late)?.status === "done");
    assert.equal(store.task(late)?.text,"晚到的答案");
    assert.equal(current!.session, "a");
    assert.equal(runs.length,4);
    // Another completed task in A must not evict B's result. Reproduce
    // the transient empty desktop snapshot when switching back to B.
    turns.set(run.session, empty);
    const fifth = randomUUID();
    send("send", {id:fifth, text:"late"});
    await wait(() => runs.length === 5 && !!current?.stop);
    assert.equal(runs[4]!.session, "a");
    finish(4);
    await wait(() => store.task(fifth)?.status === "done" && current?.text === "reply4");
    send("switch", {key:"b"});
    await wait(() => current?.session === "b" && current.turnId === run.turnId);
    assert.equal(current!.text, "晚到的答案", "switching back must show B's saved reply");
    assert.ok(!current!.questionHint);
    assert.equal(runs.length, 5);
    assert.equal(errors.length, 0, errors.join(", "));
    // Start the shared-turn scenario on a fresh connection. The combined
    // scenarios otherwise exceed the 30 commands per connection in 10s.
    await new Promise<void>(resolve => { socket.once("close", resolve); socket.close(); });
    current = undefined;
    socket = connectPrimary();
    // Another client owns this turn. Steering has its own capability, never stop permission.
    const desktop = {id: randomUUID(), status: "inProgress", items: []};
    const more = {id: randomUUID(), text:"直接补充", session:"b", turnId: desktop.id};
    let sharedCalls = 0;
    let sharedActive = true;
    reader.shared.canSteer = async (session, turn) => sharedActive && session === "b" && turn === desktop.id;
    let sharedRefuse = false;
    reader.shared.steer = async (session, turn, text, id, permitted, beforeSend) => {
      assert.ok(permitted());
      if (sharedRefuse) throw new Error("共享服务不可用，未追加。");
      beforeSend?.();
      if (text === "共享队列补充") return;
      assert.deepEqual({session,turnId:turn,text,id},more);
      sharedCalls++;
    };
    turns.set("b",desktop);
    await wait(() => current?.turnId === desktop.id && !!current.canSteer);
    assert.equal(current!.stop,false);
    const writable = current!.revision;
    turns.set("b",{...desktop,items:[{id:"progress",type:"agentMessage",text:"进行中"}]});
    send("switch", {key:"b"});
    await wait(() => current?.text === "进行中");
    assert.equal(current!.revision,writable);
    send("steer",more);
    await wait(() => receipts.includes(more.id));
    send("steer",more);
    await wait(() => receipts.filter(id => id === more.id).length === 2);
    assert.equal(sharedCalls,1);
    assert.equal(store.task(more.id),undefined);
    assert.equal(runs.length,5);
    change("add",{session:"b",text:"共享队列补充"});
    await wait(() => lane?.session === "b" && lane.items.length === 1);
    const sharedItem = {session:"b",turnId:desktop.id,version:lane!.version,item:lane!.items[0]!.id};
    sharedRefuse = true;
    send("queueSteer",{...sharedItem,id:randomUUID()});
    await wait(() => errors.length === 1);
    assert.match(errors.pop()!, /未追加/);
    assert.equal(lane!.version,sharedItem.version);
    assert.equal(lane!.heldSteer,undefined);
    sharedRefuse = false;
    const sharedTicket = randomUUID();
    send("queueSteer",{...sharedItem,id:sharedTicket});
    await wait(() => outboxResults.includes(sharedTicket) && !lane);
    assert.equal(runs.length,5);
    // An approval may appear after the phone received an editable view.
    // A stale shared writer capability must not override the newer state.
    awaitingApproval = true;
    send("steer",{...more,id:randomUUID()});
    await wait(() => errors.length === 1);
    assert.match(errors.pop()!,/未追加|审批|会话已更新/);
    // The selection hasn't changed. Re-selecting with the pre-approval
    // revision can race the periodic refresh and leave an unrelated error.
    socket.send(JSON.stringify({type:"refresh"}));
    await wait(() => !!current?.codexApproval);
    assert.equal(current!.canSteer,false);
    assert.equal(sharedCalls,1);
    awaitingApproval = false;
    sharedActive = false;
    socket.send(JSON.stringify({type:"refresh"}));
    await wait(() => current?.turnId === desktop.id && !current.canSteer && !current.codexApproval);
    send("steer",{...more,id:randomUUID()});
    await wait(() => errors.length === 1);
    assert.match(errors.pop()!,/无法追加/);
    assert.equal(sharedCalls,1);
    turns.set("b",empty);
    const point = {scope:sha("session-a"),anchor:"row",offset:123,stamp:55};
    socket.send(JSON.stringify({type:"reading",rows:[point,{...point,stamp:54,offset:0}]}));
    await wait(() => store.reading(pin).length === 1);
    assert.equal(store.reading(pin)[0]?.offset,123);
    assert.equal(store.reading(secondPin).length,0);
    // A burst of stale reads can be throttled without losing the connection
    // or spending the separate budget reserved for interactive writes.
    for (let i=0; i<52; i++) socket.send(JSON.stringify({type:"receipt",id:randomUUID()}));
    const priority = randomUUID();
    send("control",{id:priority,index:-1,revision:"0".repeat(64)});
    await wait(() => errors.some(e => /操作较多/.test(e)) && rejected.includes(priority));
    assert.equal(socket.readyState,WebSocket.OPEN);
    assert.ok(errors.some(e=>/更新/.test(e)));
    errors.length = 0;
    // The first entry has a durable receipt. Replaying the database state
    // between receipt commit and outbox advance must never execute it twice.
    store.db.prepare("INSERT OR REPLACE INTO outbox VALUES(?,?)").run(JSON.stringify([target,"a"]), JSON.stringify(saved));
    assert.equal(new Outbox(store).list().length, 0);
    console.log("mobile: parallel writers, scoped stop, background queue, recovery, artifacts, stream bytes " + bytes);
  } finally {
    otherSocket?.terminate();
    socket.terminate();
    service.close();
    store.db.close();
  }

  // Reopen both SQLite and the listener. No in-memory selection survives.
  for (const chosen of ["b","project:" + sha(root)]) {
    const reopened = new MobileStore(store.dir);
    assert.equal(reopened.selection(pin,target),chosen);
    assert.equal(reopened.reading(pin)[0]?.anchor,"row");
    assert.ok(await reopened.images.preview(imageKey, false, async () => {throw new Error("cache miss");}));
    const nextReader = new CodexRpc("unused");
    nextReader.call = reader.call;
    const restarted = await serveMobile(reopened, "127.0.0.1", 0, async () => [], undefined, undefined,
      undefined, new LocalCodex(nextReader));
    const link = new WebSocket("wss://127.0.0.1:" + (restarted.server.address() as AddressInfo).port + "/mobile/v1?stream=1",config);
    let last: View | undefined;
    link.on("message",raw=>{
      const event = JSON.parse(raw.toString());
      if (event.type === "view") last = event.view;
      if (event.type === "error") errors.push(event.text);
    });
    try {
      await wait(()=>!!last);
      assert.equal(last!.session || last!.projectKey, chosen);
      if (chosen === "b") {
        assert.equal(last!.text, "晚到的答案");
        const key = "project:" + sha(root);
        link.send(JSON.stringify({type:"switch",target,revision:last!.revision,key}));
        await wait(()=>last?.projectKey === key);
      }
      assert.equal(runs.length,5);
      assert.equal(errors.length, 0, errors.join(", "));
    } finally {
      link.terminate();
      restarted.close();
      reopened.db.close();
    }
  }
  console.log("mobile: device-specific session and project restored across service restarts");
}
