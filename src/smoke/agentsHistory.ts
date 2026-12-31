import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { serveMobile } from "../mobile/server";
import type { View } from "../mobile/desktop";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AgentsHistory, recoverAgentsTask } from "../mobile/agentsHistory";
import { AgentsCatalog } from "../mobile/agentsCatalog";
import type { CursorFrame } from "../mobile/cursorUIA";
import { CursorHistory } from "../mobile/cursorHistory";
import { NativeCursor } from "../mobile/nativeCursor";
import { createRequire } from "node:module";
import { CursorHooks } from "../mobile/cursorHooks";
import { readyForNext, queueReason } from "../mobile/outbox";
import { MobileStore, sha, type Task } from "../mobile/store";

// Real socket + SQLite, with a deterministic Agents tab and two validated
// same-title logs. No artificial gap between the terminal frame and next send.
export async function testAgentsPhone(root:string, pin:string, tls:{key:string;cert:string;servername:string}) {
  const dir = join(root,"agents-phone");
  const target = "cursor:uia-test", session = sha("agent:p:current"), title = "Duplicate title";
  const info = {target,title:"Cursor Agents",ide:"cursor" as const,agentWindow:true};
  let frame: CursorFrame = {stamp:sha("ui"),tab:title,tabId:"tab",activeChatKey:"agent:p:current",tabs:[{key:"tab-a",title,selected:true}],
    prompt:"",text:"",busy:false,stop:false,submit:false,freeform:false,question:"",choices:[],selected:[],
    hint:"",available:true,minimized:false};
  const file = join(dir,"selected.jsonl"), other = join(dir,"other.jsonl");
  const row = (path:string) => ({id:path===file?"one":"two",file:path,title,time:statSync(path).mtimeMs});
  const pair = (at:number,prompt:string,answer:string) => [
    {role:"user",message:{content:[{type:"text",text:"<timestamp>"+new Date(at).toISOString()+
      "</timestamp><user_query>"+prompt+"</user_query>"}]}},
    {role:"assistant",message:{content:[{type:"text",text:answer}]}},
    {type:"turn_ended",status:"done"}
  ].map(r=>JSON.stringify(r)+"\n").join("");
  const inputs:string[] = [];
  const sidebar=[{key:"agent:p:current",title,project:"p"},{key:"agent:p:next",title:"Another",project:"p"}];
  let scans=0, redrawReads=0;
  let redraw=false;
  const access = {
    cursor:{windows:async()=>{scans++;return [info];},openAgents:async()=>{throw Error("unexpected launch");}},
    codex:()=>undefined, close:()=>{},
    window:()=>new NativeCursor(info,async(op,_stamp,_index,prompt,_stopped,_review,_before,preview)=>{
      if (op==="queue") {
        assert.equal(_stamp,frame.stamp);
        assert.equal(_index,2);
        return {...frame,queueLabels:["repeat","repeat"]};
      }
      if (op==="sessions") {
        preview?.({tabs:frame.tabs,sidebar});
        return {...frame,sidebar};
      }
      if (op==="switch") {
        const next=sidebar.find(s=>s.key===prompt)!;
        const key="tab-"+next.key;
        frame={...frame,activeChatKey:next.key,tab:next.title,tabId:key,stamp:key,tabs:[{title:next.title,key,selected:true}],
          text:next.title===title ? "" : "new chat body"};
        return frame;
      }
      if (op==="send") {
        inputs.push(prompt!);
        if (inputs.length===2) {
          redraw=true;
          try {
            for (let i=0; i<100 && !redrawReads; i++) await delay(20);
          } finally { redraw=false; }
        }
        await delay(20);
        appendFileSync(file,pair(Date.now(),prompt!,"answer "+inputs.length));
      } else {
        assert.equal(op,"read");
        if (redraw) {
          redrawReads++;
          return {...frame,available:false,tabs:[],tab:"",tabId:"",activeChatKey:null};
        }
      }
      return frame;
    },undefined,undefined,{find:async(_title,_issue,choose)=>choose?.([row(other),row(file)])})
  };
  const prompts = ["你好","你是谁","继续","继续","再来"];
  let lastTurn = "";
  for (const reopen of [false,true]) {
    const store = new MobileStore(dir);
    if (!reopen) {
      const token = store.issue();
      assert.ok(store.approve(token,store.claim(token,pin,"test")!));
      writeFileSync(file,pair(Date.now()-180000,"old","earlier"));
      writeFileSync(other,pair(Date.now()-120000,"你好","unrelated"));
    }
    const pc = await store.identity();
    const service = await serveMobile(store,"127.0.0.1",0,async()=>[],undefined,undefined,undefined,undefined,access);
    const url = "wss://127.0.0.1:"+(service.server.address() as AddressInfo).port+"/mobile/v1?stream=1";
    const socket = new WebSocket(url,{...tls,ca:pc.cert});
    let view:View|undefined, result:Task|undefined, failure="";
    let syncing = false, listed=false;
    const lists:string[][]=[];
    const confirmed=new Map<string,string | undefined>();
    let details:View["agentQueue"];
    const wait = async (ok:()=>boolean) => {
      for(let i=0;i<350 && !failure && !ok();i++) await delay(20);
      assert.equal(failure,"");
      assert.ok(ok(),"timeout waiting for Agents phone event");
    };
    socket.on("error",error=>{failure=error.message;});
    socket.on("message",raw=>{
      const msg = JSON.parse(raw.toString());
      if (msg.type==="error") failure=msg.text;
      if (msg.type==="view" && msg.view.target===target) {
        view=msg.view;
        if (lastTurn && !view?.turnId) failure="previously verified transcript disappeared";
      }
      if (msg.type==="sessions") {
        lists.push(msg.rows.map((r:{key:string})=>r.key));
        if (!msg.partial) listed=true;
      }
      if (msg.type==="switchResult") confirmed.set(msg.id,view?.session);
      if (msg.type==="agentQueueResult") details=msg.agentQueue;
      if (msg.type==="resyncResult") syncing=false;
      if (msg.type==="task" && !msg.replay && msg.task.status!=="running") result=msg.task;
    });
    try {
      await wait(()=>!!view);
      assert.equal(view!.session,session);
      if (reopen) assert.equal(view!.turnId,lastTurn);
      else {
        socket.send(JSON.stringify({type:"sessions",target}));
        await wait(()=>listed);
        const keys=[session,sha(sidebar[1]!.key)];
        assert.deepEqual(lists,[keys,keys],"picker preview and full response retain the same keys");
        listed=false;
        socket.send(JSON.stringify({type:"sessions",target,id:randomUUID()}));
        await wait(()=>listed);
        assert.equal(lists.length,3,"a ticketed request gets a single full response");
        const prior=scans;
        for (const key of [sha(sidebar[1]!.key),session]) {
          const id=randomUUID();
          socket.send(JSON.stringify({type:"switch",target,revision:view!.revision,key,id}));
          await wait(()=>confirmed.has(id));
          assert.equal(confirmed.get(id),key,"publish the verified view before acknowledging the switch");
          assert.equal(view!.text,key===session?"":"new chat body");
        }
        assert.equal(scans,prior,"switching an Agents chat must not rediscover all windows");
        const revision=view!.revision;
        frame={...frame,queueCount:2,queueLabels:[]};
        socket.send(JSON.stringify({type:"refresh"}));
        await wait(()=>view?.agentQueue?.count===2);
        assert.deepEqual(view!.agentQueue?.items,[]);
        socket.send(JSON.stringify({type:"agentQueue",target,id:randomUUID(),session,revision,count:2}));
        await wait(()=>!!details);
        assert.deepEqual(details,{count:2,items:["repeat","repeat"]});
        frame={...frame,queueCount:1,queueLabels:["remaining"]};
        socket.send(JSON.stringify({type:"refresh"}));
        await wait(()=>view?.agentQueue?.count===1);
        assert.deepEqual(view!.agentQueue?.items,["remaining"]);
        frame={...frame,queueCount:0,queueLabels:[]};
        socket.send(JSON.stringify({type:"refresh"}));
        await wait(()=>!view?.agentQueue);
        assert.equal(view!.revision,revision,"the queue does not become a new turn");
        assert.equal(inputs.length,0,"never resubmit a queued message");
      }
      for (const text of reopen ? prompts.slice(4) : prompts.slice(0,4)) {
        const id=randomUUID();
        socket.send(JSON.stringify({type:"send",target,revision:view!.revision,id,text}));
        if (text===prompts[1]) {
          await wait(()=>redraw || redrawReads>0);
          socket.send(JSON.stringify({type:"refresh"}));
        }
        await wait(()=>result?.id===id);
        if (inputs.length===2) assert.ok(redrawReads>0,"poll raced the second send");
        assert.equal(result!.status,"done",result!.text);
        assert.equal(result!.text,"answer "+inputs.length);
        assert.ok(result!.turnId && result!.turnId!==lastTurn);
        assert.equal(store.sync.binding(id,result!.turnId!),sha(JSON.stringify(["one",file])));
        lastTurn=result!.turnId;
        assert.equal(view!.turnId,lastTurn);
      }
      syncing=true;
      socket.send(JSON.stringify({type:"resync",target,session,id:randomUUID()}));
      await wait(()=>!syncing);
      assert.equal(view!.turnId,lastTurn);
      if (!reopen) {
        // A pending send or lost acknowledgement cannot erase the previous
        // proof of identity. None of them count as a new successful delivery.
        const next = {...result!,id:randomUUID(),turnId:"",text:""};
        for (const status of ["running","queued"] as const) {
          store.save({...next,status,awaitingReceipt:true});
          assert.equal(store.cursorReceipt(target,session)?.turnId,lastTurn);
        }
        for (const failure of ["unconfirmed","delivery"] as const) {
          store.save({...next,status:"failed",failure});
          assert.equal(store.cursorReceipt(target,session)?.turnId,lastTurn);
        }
        assert.equal(store.cursorReceipt(target,"other"),undefined);
      } else {
        frame.stamp=sha("switched");
        frame.tabId="different";
        frame.tabs=[{key:"different",title,selected:true}];
        const id=randomUUID();
        socket.send(JSON.stringify({type:"send",target,revision:view!.revision,id,text:"never click"}));
        await wait(()=>result?.id===id);
        assert.equal(result!.failure,"delivery");
      }
    } finally {
      socket.terminate();
      service.close();
      store.db.close();
    }
  }
  assert.deepEqual(inputs,prompts);
  console.log("mobile: consecutive Agents sends, repeated text, reconnect, resync and stale tab guard passed");
}

async function testCursorHooks(home:string) {
  const config=join(home,".cursor","hooks.json");
  const dir=join(home,".cursor","courier-hooks","events");
  mkdirSync(join(home,".cursor"),{recursive:true});
  const existing={version:1,hooks:{stop:[{command:"existing-hook"}]}};
  writeFileSync(config,JSON.stringify(existing));
  const bridge=createRequire(__filename)("../../scripts/windows/cursor-hooks.cjs");
  bridge.configure(home,true);
  bridge.configure(home,true);
  assert.equal(JSON.parse(readFileSync(config,"utf8")).hooks.stop.length,2);
  assert.equal(JSON.parse(readFileSync(config,"utf8")).hooks.afterAgentThought.length,1);
  const id=randomUUID(), generation_id=randomUUID();
  const start=Date.now()-1000;
  const prompt="匹配独立测试", text="测试结果";
  const post=(hook_event_name:string,args:object={},at=start+50)=>bridge.observe({conversation_id:id,
    generation_id,hook_event_name,tool_input:"private command",user_email:"private account",...args},dir,at);
  const turn={turnId:"new",at:Date.now(),prompt,text,ended:false,failed:false};
  const hooks=new CursorHooks(start,dir);
  hooks.listen(id);
  try {
    post("beforeSubmitPrompt",{prompt});
    await hooks.wait(3000,AbortSignal.timeout(4000));
    assert.equal((await hooks.apply(id,turn)).ended,false);
    assert.equal(hooks.active,true);
    assert.equal(hooks.phase,"beforeSubmitPrompt");
    assert.equal(hooks.displayPhase,undefined);
    post("afterAgentThought",{text:"not for mobile",duration_ms:123});
    await hooks.refresh(id,prompt);
    assert.equal(hooks.displayPhase,"thought");
    assert.ok(!readFileSync(join(dir,sha(id)+".json"),"utf8").includes("not for mobile"));
    post("preToolUse");
    await hooks.refresh(id,prompt);
    assert.equal(hooks.displayPhase,"tool");
    post("postToolUse");
    await hooks.refresh(id,prompt);
    assert.equal(hooks.phase,"postToolUse");
    post("stop",{generation_id:randomUUID(),status:"aborted"});
    assert.equal((await hooks.apply(id,turn)).ended,false);
    post("afterAgentResponse",{text});
    assert.equal((await hooks.apply(id,turn)).ended,false);
    post("stop",{status:"completed"});
    assert.equal((await hooks.apply(id,{...turn,stepsOnly:true})).ended,false);
    assert.equal((await hooks.apply(id,{...turn,text:"different"})).ended,false);
    assert.equal((await hooks.apply(id,turn)).ended,true);
    assert.equal((await hooks.apply(id,{...turn,turnId:"another"})).ended,false);
    assert.equal((await new CursorHooks(start+100,dir).apply(id,turn)).ended,false);
    assert.equal((await new CursorHooks(start,dir).apply(id,{...turn,prompt:"different"})).ended,false);
    assert.equal((await new CursorHooks(start,dir).apply(randomUUID(),turn)).ended,false);
    const saved=readFileSync(join(dir,sha(id)+".json"),"utf8");
    for(const secret of [id,generation_id,prompt,text,"private command","private account"]) assert.ok(!saved.includes(secret));
    for (const status of ["aborted","error"]) {
      const generation_id=randomUUID();
      post("beforeSubmitPrompt",{generation_id,prompt},start+150);
      post("stop",{generation_id,status},start+200);
      const stopped=await new CursorHooks(start+100,dir).apply(id,turn);
      assert.ok(status==="error"?stopped.failed:stopped.stopped);
      assert.ok(!(await hooks.apply(id,turn)).ended);
    }
    writeFileSync(join(dir,sha(id)+".json"),"{");
    assert.deepEqual(await hooks.apply(id,turn),turn);
    bridge.configure(home,false);
    assert.deepEqual(JSON.parse(readFileSync(config,"utf8")),existing);
    console.log("mobile: Cursor Hooks identity, tool progress, stop, privacy and configuration preservation passed");
  } finally { hooks.close(); }
}

async function testLegacyCatalog(home: string) {
  const roaming = join(home,"roaming");
  const config = join(roaming,"Cursor","User","globalStorage");
  mkdirSync(config,{recursive:true});
  const db = new DatabaseSync(join(config,"state.vscdb"));
  const catalog = new AgentsCatalog(home,roaming);
  const title = "Legacy startup";
  const add = (name:string, archived=false, wrongId=false) => {
    const id = randomUUID();
    const dir = join(home,".cursor","projects","project","agent-transcripts",id);
    mkdirSync(dir,{recursive:true});
    const file = join(dir,id+".jsonl");
    writeFileSync(file,"{}\n");
    db.prepare("INSERT INTO cursorDiskKV VALUES(?,?)").run("composerData:"+id,
      JSON.stringify({composerId:wrongId ? randomUUID() : id, name, isArchived:archived}));
    return file;
  };
  try {
    db.exec("CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY,value TEXT)");
    add(title,true);
    add(title,false,true);
    assert.equal(await catalog.find(title),undefined);
    const file = add(title);
    catalog.invalidate();
    assert.equal((await catalog.find(title))?.file,file);
    assert.equal((await catalog.find(title))?.file,file);
    // Desktop 3.37.7 supplies the name in state.vscdb and a blank daemon title.
    const id=file.slice(-42,-6);
    const daemonDir=join(home,".grok","agent-host-daemon","sessions",id);
    mkdirSync(daemonDir,{recursive:true});
    const db2=new DatabaseSync(join(daemonDir,"session.sqlite"));
    try {
      db2.exec("CREATE TABLE ItemTable(key TEXT PRIMARY KEY,value TEXT)");
      db2.prepare("INSERT INTO ItemTable VALUES(?,?)").run("agentHost:sessionManifest",JSON.stringify({sessionId:id}));
      const projection=db2.prepare("INSERT OR REPLACE INTO ItemTable VALUES(?,?)");
      for (const data of [{title:null},{title:null,isArchived:true},{title:"Different"},{title:null}]) {
        projection.run("agentHost:listingProjection",JSON.stringify(data));
        catalog.invalidate();
        assert.equal((await catalog.find(title))?.file,!data.title&&!data.isArchived?file:undefined);
      }
    } finally { db2.close(); }
    const second = add(title);
    catalog.invalidate();
    assert.equal(await catalog.find(title),undefined);
    assert.equal(await catalog.find("New Chat"),undefined);
    const target = "cursor:uia-monitor", session = "original";
    const frame: CursorFrame = {stamp:sha("opaque"),tab:title,tabId:"tab",tabs:[{key:session,title,selected:true}],
      prompt:"",text:"",busy:false,stop:false,submit:false,freeform:false,question:"",choices:[],selected:[],
      hint:"",available:true,minimized:false};
    const agent = new NativeCursor({target,ide:"cursor",title:"Cursor Agents",agentWindow:true},async op=>{
      assert.equal(op,"read"); return frame;
    },undefined,undefined,catalog);
    const minute = Math.floor(Date.now()/60000)*60000-60000;
    let task:Task = {id:"phone",target,session,title,prompt:"你好",text:"",startedAt:minute+10000,
      at:minute+25000,status:"failed",failure:"unconfirmed"};
    const reply = (at:number,text:string) => JSON.stringify({role:"user",message:{content:[{type:"text",
      text:"<timestamp>"+new Date(at).toISOString()+"</timestamp><user_query>你好</user_query>"}]}})+"\n"+
      JSON.stringify({role:"assistant",message:{content:[{type:"text",text}]}})+"\n";
    // The unrelated, newer file contains the same prompt in a different minute.
    writeFileSync(file,reply(minute,"correct"));
    writeFileSync(second,reply(minute-60000,"other"));
    assert.equal((await agent.resync()).text,"");
    agent.receiptTask = () => ({...task,session:"other"});
    assert.equal((await agent.resync()).text,"");
    agent.receiptTask = () => task;
    const view = await agent.resync();
    assert.equal(view.text,"correct");
    assert.equal((await agent.historyPage(session,""))?.rows[0]?.text,"correct");
    const done = await agent.reconcileReceipt(task,view);
    assert.equal(done?.status,"done");
    assert.equal(done?.text,"correct");
    task = done!;
    assert.equal((await agent.resync()).text,"correct");
    task = {...task,turnId:"",status:"running",awaitingReceipt:true};
    assert.equal((await agent.resync()).text,"correct");
    writeFileSync(second,reply(minute,"ambiguous"));
    assert.equal((await agent.resync()).text,"");
    assert.equal(await agent.historyPage(session,""),undefined);
    agent.close();
  } finally { db.close(); }
}

export async function testAgentsHistory() {
  const home = mkdtempSync(join(tmpdir(),"courier-agents-"));
  const root = join(home,".cursor-agents","backends","stable");
  mkdirSync(root,{recursive:true});
  const title = "Project startup setup";
  const info = {target:"cursor:uia-monitor",ide:"cursor" as const,title:"Cursor Agents",agentWindow:true};
  const frame: CursorFrame = {stamp:sha("opaque"),tab:title,tabId:"tab",tabs:[{key:"original",title,selected:true}],
    prompt:"",text:"",busy:false,stop:false,submit:false,freeform:false,question:"",choices:[],selected:[],
    hint:"",available:true,minimized:false};
  const data = new DatabaseSync(join(root,"data.sqlite"));
  data.exec("CREATE TABLE ItemTable(key TEXT PRIMARY KEY,value TEXT)");
  const project = join(root,"projects","example");
  const add = (name: string, folder=project, archived=false) => {
    const id = randomUUID();
    const dir = join(root,"sessions",id);
    mkdirSync(dir,{recursive:true});
    const db = new DatabaseSync(join(dir,"session.sqlite"));
    db.exec("CREATE TABLE ItemTable(key TEXT PRIMARY KEY,value TEXT)");
    db.prepare("INSERT INTO ItemTable VALUES(?,?)").run("agentHost:listingProjection",JSON.stringify({title:name,isArchived:archived}));
    db.prepare("INSERT INTO ItemTable VALUES(?,?)").run("agentHost:sessionManifest",JSON.stringify({sessionId:id}));
    db.close();
    data.prepare("INSERT INTO ItemTable VALUES(?,?)").run("agentHostDaemon:execConfig:"+id,JSON.stringify({projectDir:folder}));
    const logs = join(folder,"agent-transcripts",id);
    mkdirSync(logs,{recursive:true});
    return join(logs,id+".jsonl");
  };
  const minute = Math.floor(Date.now()/60000)*60000;
  const line = (role:string,text:string) => JSON.stringify({role,message:{content:[{type:"text",text}]}})+"\n";
  const pair = (at:number,answer:string) => line("user","<timestamp>"+new Date(at).toISOString()+"</timestamp><user_query>1</user_query>")+
    JSON.stringify({role:"assistant",message:{content:[{type:"thinking",thinking:"private"},{type:"tool_result",content:"raw"}]}})+"\n"+
    line("assistant",answer);
  try {
    await testCursorHooks(join(home,"hooks"));
    await testLegacyCatalog(join(home,"legacy"));
    const log = add(title);
    add(title,project,true);
    writeFileSync(add("Wrong project",join(root,"other")),pair(minute,"other"));
    writeFileSync(log,pair(minute-240000,"older")+pair(minute,"received"));
    const cursorRoot = join(home,".cursor");
    const catalog = new AgentsCatalog(home,join(home,"roaming"));
    assert.equal((await catalog.find(title))?.file,log);
    const workspace = join(cursorRoot,"projects","shared");
    const direct = add("Workspace chat",workspace);
    writeFileSync(direct,pair(minute,"workspace result"));
    const history = new AgentsHistory(root,cursorRoot);
    assert.equal((await history.find("Workspace chat"))?.file,direct);
    assert.equal(await new AgentsHistory(root,join(root,"unrelated")).find("Workspace chat"),undefined);
    const moved = add("Migrated");
    const id = moved.slice(-42,-6);
    const origin = join(root,"old workspace");
    const archived = join(cursorRoot,"projects",origin.replace(/:/g,"").replace(/[\\/ ]/g,"-"),"agent-transcripts",id);
    mkdirSync(archived,{recursive:true});
    const originalLog = join(archived,id+".jsonl");
    writeFileSync(originalLog,pair(minute,"original result"));
    data.prepare("UPDATE ItemTable SET value=? WHERE key=?").run(JSON.stringify({projectDir:project,workspacePaths:[origin]}),"agentHostDaemon:execConfig:"+id);
    assert.equal((await history.find("Migrated"))?.file,originalLog);
    assert.equal(await history.find("Wrong project"),undefined);
    let sends=0, current=frame;
    const agent = new NativeCursor(info,async op=>{
      if(op==="send"){
        sends++;
        appendFileSync(log,pair(minute,"new reply"));
      }
      return current;
    },undefined,undefined,history);
    const view = await agent.view();
    assert.equal(view.session,"original");
    assert.equal(view.prompt,"1");
    assert.equal(view.text,"received");
    const page=await agent.historyPage(view.session,"");
    assert.ok(page && page.source==="cursor");
    assert.deepEqual(page.rows.map(row=>row.text),["received","older"]);
    assert.equal(await agent.historyPage("another",""),undefined);
    assert.equal((await agent.sessions()).length,1);
    const task: Task = {id:"pending",target:info.target,session:view.session,title,prompt:"1",
      startedAt:minute+10000,at:minute+25000,status:"failed",failure:"unconfirmed",text:"unconfirmed"};
    const cursor = new CursorHistory("");
    const row = (await history.find(title))!;
    const proof=sha(JSON.stringify([row.id,row.file]));
    assert.equal((await catalog.bound(title,proof))?.id,row.id);
    assert.equal(await catalog.bound(title,sha("other")),undefined);
    const receipts = await cursor.receiptHistory(row,task.startedAt!);
    // Emulate a service restart with no live Cursor window and a newer
    // conversation in front. The watcher may only read the bound old turn.
    const lab=join(home,"restart");
    const saved=new MobileStore(lab);
    const archivedTurn={...task,id:randomUUID(),status:"running" as const,turnId:view.turnId!,text:"",awaitingReceipt:false};
    delete archivedTurn.failure;
    saved.save(archivedTurn,proof);
    saved.db.close();
    const reopened=new MobileStore(lab);
    reopened.interrupt();
    assert.equal(reopened.task(archivedTurn.id)?.status,"tracking");
    const originalLogText=readFileSync(log,"utf8");
    appendFileSync(log,JSON.stringify({type:"turn_ended",status:"success"})+"\n"+pair(minute+10000,"another turn"));
    const service=await serveMobile(reopened,"127.0.0.1",0,async()=>[],undefined,undefined,undefined,undefined,undefined,catalog);
    try {
      for(let i=0;i<100 && reopened.task(archivedTurn.id)?.status==="tracking";i++) await delay(25);
      assert.equal(reopened.task(archivedTurn.id)?.status,"done");
      assert.equal(reopened.task(archivedTurn.id)?.text,"received");
      assert.equal(reopened.task(archivedTurn.id)?.turnId,view.turnId);
    } finally {
      service.close();
      reopened.db.close();
      writeFileSync(log,originalLogText);
    }
    const fixed=recoverAgentsTask(task,view,receipts);
    assert.equal(fixed?.text,"received");
    assert.equal(fixed?.status,"done");
    assert.equal(fixed?.failure,undefined);
    const complete={...receipts.turns[0]!,ended:true};
    const prior=receipts.turns[1]!;
    const interrupted:Task={...task,status:"interrupted",turnId:complete.turnId!};
    delete interrupted.failure;
    const exact={turns:[complete,prior],next:""};
    assert.equal(recoverAgentsTask(interrupted,view,exact)?.status,"done");
    assert.equal(recoverAgentsTask({...interrupted,detached:true},view,exact),undefined);
    assert.equal(recoverAgentsTask(interrupted,view,receipts)?.provisional,true);
    assert.equal(recoverAgentsTask(interrupted,view,{turns:[{...complete,ended:false,pendingTool:true}],next:""}),undefined);
    const draft:Task={...task,failure:"delivery",text:"找不到 Cursor 发送按钮，已保留草稿。",
      submittedAt:minute,previousTurn:prior.turnId!};
    assert.equal(recoverAgentsTask(draft,view,exact)?.status,"done");
    assert.equal(recoverAgentsTask({...draft,previousTurn:"other"},view,exact),undefined);
    assert.equal(recoverAgentsTask({...draft,text:"stale tab"},view,exact),undefined);
    assert.equal(recoverAgentsTask(draft,view,receipts),undefined);
    const lane={owner:"phone",target:info.target,session:view.session,title,version:"v",after:task.id,turn:"",revision:"",items:[]};
    assert.ok(!readyForNext(lane,view,task));
    assert.match(queueReason(lane,task,view),/电脑已收上一项/);
    assert.ok(!readyForNext(lane,view,fixed));
    assert.match(queueReason(lane,fixed,view),/继续执行/);
    assert.ok(readyForNext({...lane,after:"",revision:view.revision},view));
    const waiting={...view,agentQueue:{count:1,items:[]}};
    const nextLane={...lane,after:"",revision:view.revision};
    assert.equal(readyForNext(nextLane,waiting),false);
    assert.match(queueReason(nextLane,undefined,waiting),/Cursor 队列/);
    const codex = {...waiting,target:"codex:local"};
    assert.equal(readyForNext({...nextLane,target:codex.target},codex),false);
    assert.match(queueReason({...nextLane,target:codex.target},undefined,codex),/Codex 队列/);
    for (const overrides of [{session:"other"},{target:"other"},{title:"other"},{startedAt:minute+60000},
      {failure:"delivery" as const},{turnId:"other"},{prompt:"different"}])
      assert.equal(recoverAgentsTask({...task,...overrides},view,receipts),undefined);
    assert.equal(recoverAgentsTask(task,view,{...receipts,turns:[...receipts.turns,receipts.turns[0]!]}),undefined);
    const rebuilt = await agent.resync();
    assert.equal(rebuilt.text,"received");
    assert.equal(rebuilt.session,view.session);
    assert.equal(sends,0);
    const result = await agent.send(view.revision,"1",{});
    assert.equal(result.metadata?.status,"delivered");
    assert.equal(result.text,"new reply");
    assert.notEqual(result.metadata?.turnId,view.turnId);
    assert.equal(sends,1);
    // A later desktop turn must not replace the actual receipt. Test the
    // lookup past the first page and reject both duplicated and stopped turns.
    const oldTask = {...task,id:"old",startedAt:minute-230000,at:minute-220000};
    for(let i=0;i<8;i++) appendFileSync(log,pair(minute+60000*(1+i),"later "+i));
    const later = await agent.view();
    assert.equal(later.text,"later 7");
    const old = await agent.reconcileReceipt(oldTask,later);
    assert.equal(old?.text,"older");
    assert.notEqual(old?.turnId,later.turnId);
    assert.equal(await agent.reconcileReceipt(task,later),undefined);
    const earlier = await cursor.receiptHistory(row,oldTask.startedAt);
    earlier.turns.at(-1)!.stopped=true;
    assert.equal(recoverAgentsTask(oldTask,later,earlier),undefined);
    assert.equal(sends,1);
    current={...frame,prompt:"other",text:"visible"};
    assert.equal((await agent.view()).text,"visible");
    current={...frame,reviewKey:sha("review"),messageKey:"x"};
    assert.ok((await agent.view()).cursorApproval);
    current=frame;
    // Two different backends with the same title are ambiguous, even
    // when only one of them has a readable transcript.
    const extraId = randomUUID();
    const extra = join(home,".grok","agent-host-daemon-beta","sessions",extraId);
    mkdirSync(extra,{recursive:true});
    const db = new DatabaseSync(join(extra,"session.sqlite"));
    db.exec("CREATE TABLE ItemTable(key TEXT PRIMARY KEY,value TEXT)");
    db.prepare("INSERT INTO ItemTable VALUES(?,?)").run("agentHost:listingProjection",JSON.stringify({title}));
    db.prepare("INSERT INTO ItemTable VALUES(?,?)").run("agentHost:sessionManifest",JSON.stringify({sessionId:extraId}));
    db.close();
    const extraConfig = new DatabaseSync(join(home,".grok","agent-host-daemon-beta","data.sqlite"));
    extraConfig.exec("CREATE TABLE ItemTable(key TEXT PRIMARY KEY,value TEXT)");
    extraConfig.close();
    catalog.invalidate();
    let issue = "";
    assert.equal(await catalog.find(title,reason=>{issue=reason;}),undefined);
    assert.match(issue,/多个同名/);
    add(title);
    assert.equal(await new AgentsHistory(root).find(title),undefined);
    catalog.invalidate();
    assert.equal(await catalog.find(title),undefined);
    agent.close();
  } finally {
    data.close();
    rmSync(home,{recursive:true,force:true});
  }
}
