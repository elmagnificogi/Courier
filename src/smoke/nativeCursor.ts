import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { CursorReviews, cursorReviewCommand } from "../mobile/cursorReview";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalNotice, cursorApprovalView, cursorLiveTurn, pendingCursorInput, phoneReview, updateCursorApproval } from "../mobile/cursorPending";
import { NativeCursor } from "../mobile/nativeCursor";
import { testAgentsHistory } from "./agentsHistory";
import { CursorHistory, readTranscript } from "../mobile/cursorHistory";
import { CursorDesktopRequired, CursorNotSubmitted, type CursorCall, type CursorFrame } from "../mobile/cursorUIA";
import { MobileStore, recoveryTask, sha, type Task } from "../mobile/store";

async function testIdeQueue() {
  const info = {target:"cursor:uia-ide", title:"demo - Cursor", ide:"cursor" as const};
  const history = new CursorHistory(info.title);
  let record = "history-A", expanded = 0;
  let frame: CursorFrame = {
    stamp:sha("stable"), tab:"Chat", tabId:"A", tabs:[{key:"tab-A",title:"Chat",selected:true}],
    prompt:"current", text:"", question:"", choices:[], selected:[], busy:true, stop:true,
    submit:false, freeform:false, hint:"", available:true, minimized:false, queueCount:2
  };
  history.list = async () => [{id:record,title:"Chat",file:"",time:1}];
  history.read = async () => ({turnId:"turn",prompt:"current",text:"",at:1,ended:false,failed:false});
  const agent = new NativeCursor(info, async (op,stamp,count) => {
    if (op === "read") return frame;
    assert.equal(op, "queue");
    assert.equal(stamp,frame.stamp);
    assert.equal(count,2);
    expanded++;
    return {...frame, queueLabels:["same","same"]};
  }, history);
  try {
    const initial = await agent.view();
    assert.equal(initial.session,record);
    assert.equal(initial.pickerKey,"tab-A");
    assert.deepEqual(initial.agentQueue,{count:2,items:[]});
    assert.deepEqual(await agent.queueDetails(initial),{count:2,items:["same","same"]});
    record="history-B";
    await assert.rejects(agent.queueDetails(initial), /会话/);
    assert.equal(expanded,1);
    record="history-A";
    frame={...frame,queueCount:1,queueLabels:["last"]};
    const last = await agent.view();
    assert.equal(last.revision,initial.revision);
    assert.deepEqual(last.agentQueue,{count:1,items:["last"]});
    await assert.rejects(agent.queueDetails(initial), /会话/);
    frame={...frame,busy:false,stop:false};
    const waiting=await agent.view();
    await assert.rejects(agent.send(waiting.revision,"do not overtake",{}),/队列/);
    frame={...frame,queueCount:0};
    assert.equal((await agent.view()).agentQueue,undefined);
    frame={...frame,queueCount:1,tabs:[],tab:"",tabId:"single-composer"};
    assert.deepEqual((await agent.view()).agentQueue,{count:1,items:["last"]});
    frame={...frame,tabs:["a","b"].map(key=>({key,title:"Chat",selected:false}))};
    assert.equal((await agent.view()).agentQueue,undefined);
    frame={...frame,tabs:[],minimized:true};
    assert.equal((await agent.view()).agentQueue,undefined);
  } finally {agent.close();}
  console.log("mobile: IDE queue preview, matching transcript, duplicate messages, stale session and clearing passed");
}

async function testCursorBinding() {
  // One transcript per tab, both containing the same command. Neither progress
  // nor the final message may be taken from a later tab or same-text turn.
  for (const change of ["before-poll", "tab", "record", "turn", "title"]) {
    let frame: CursorFrame = {
      stamp: sha("start"), tab: "A", tabId: "tab-A", tabs: [{ key:"a", title:"A", selected:true }],
      prompt:"prior", text:"old", question:"", choices:[], selected:[], busy:false, stop:false,
      submit:false, freeform:false, hint:"", available:true, minimized:false
    };
    const history = new CursorHistory("demo - Cursor");
    let id = "history-A", turnId = "prior", ended = true;
    history.list = async () => [{ id, title:frame.tab, file:"", time:1 }];
    history.read = async () => ({ turnId, prompt:frame.prompt, text:frame.text, at:Date.now(), ended, failed:false });
    const changeFrame = () => {
      ended = true;
      if (change === "record") id = "history-B";
      if (change === "turn") turnId = "next";
      if (change === "tab" || change === "before-poll") frame = { ...frame, tabId:"tab-B", tab:"B" };
      if (change === "title") frame = { ...frame, tab:"renamed" };
      frame = { ...frame, stop:false, busy:false, text:change === "title" ? "A result" : "foreign result" };
    };
    const call: CursorCall = async op => {
      if (op === "send") {
        frame = { ...frame, stamp:sha("next"), busy:true, stop:true, prompt:"继续", text:"A progress" };
        turnId = "mine";
        ended = false;
        if (change === "before-poll") changeFrame();
      }
      return frame;
    };
    const agent = new NativeCursor({target:"cursor:uia-test",title:"demo - Cursor",ide:"cursor"}, call, history);
    const seen: string[] = [];
    const result = await agent.send((await agent.view()).revision, "继续", {
      onProgress: async event => { seen.push(event.display ?? ""); changeFrame(); }
    }, () => assert.fail("must not change the pinned transcript"));
    assert.equal(result.metadata?.status, change === "title" ? "delivered" : "interrupted", change);
    assert.ok(!result.text.includes("foreign") && !seen.some(text => text.includes("foreign")), change);
    if (change === "title") assert.equal(result.text, "A result");
    if (change === "before-poll") assert.deepEqual(seen, []);
    agent.close();
  }
}

async function testAgentDelivery() {
  const info={target:"cursor:uia-agent",ide:"cursor" as const,title:"Cursor Agents",agentWindow:true};
  const empty:CursorFrame={stamp:sha("blank"),tab:"Cursor Agents",tabId:"input",editorKey:"input",tabs:[],
    prompt:"",text:"",busy:false,stop:false,submit:false,freeform:false,question:"",choices:[],selected:[],
    hint:"",available:true,minimized:false};
  for (const agentWindow of [true,false]) {
    let reads=0;
    const agent=new NativeCursor({...info,agentWindow}, async op=>{
      assert.equal(op,"read");
      reads++;
      return {...empty,usageLabel:reads===1 ? "" : "SpaceX Models: 39% used · Other Models: 50% used",minimized:reads===3};
    });
    assert.deepEqual(await agent.usage(),[]);
    const rows=[{bucket:"spacex",remaining:61},{bucket:"other",remaining:50}];
    assert.deepEqual(await Promise.all([agent.usage(),agent.usage()]),[rows,rows]);
    assert.equal(reads,2);
    assert.deepEqual(await agent.usage(),[]);
    agent.close();
  }
  const first:CursorFrame={...empty,stamp:sha("first"),prompt:"你好",messageKey:"row-1",busy:true};
  {
    let frame={...first,thinking:true};
    const observer=new NativeCursor(info,async()=>frame,undefined,undefined,{find:async()=>undefined});
    const thinking=await observer.view();
    assert.equal(thinking.agentPhase,"thinking");
    assert.equal(thinking.text,"");
    frame={...frame,thinking:false};
    const next=await observer.view();
    assert.equal(next.agentPhase,undefined);
    assert.equal(next.revision,thinking.revision);
    frame={...frame,thinking:true,busy:false};
    assert.equal((await observer.view()).agentPhase,undefined);
    observer.close();
  }
  const renamed:CursorFrame={...first,tab:"General greeting",tabId:"tab",editorKey:"other-input",
    tabs:[{key:"session",title:"General greeting",selected:true}],text:"你好。有什么我可以帮你的？",busy:false};
  {
    const key=sha("review"), command="git status";
    let frame={...first, reviewKey:key};
    let invoked=0;
    const agent=new NativeCursor(info,async (op,expected,_i,_t,_p,review,verify)=>{
      if(op==="read")return frame;
      assert.equal(op,"review");
      assert.equal(expected,frame.stamp);
      if(review?.action==="inspect")return {...frame,agentCommand:command};
      assert.equal(review?.commandHash,sha(command));
      verify!();
      invoked++;
      return frame;
    });
    const v=await agent.view();
    assert.ok(v.cursorApproval && !JSON.stringify(v).includes(command));
    const task={...v,id:"agent-review",at:Date.now(),status:"question" as const};
    assert.equal((await agent.reviewTerminal(task,"inspect",()=>{})).command,command);
    frame={...first,reviewKey:sha("changed")};
    await assert.rejects(agent.reviewTerminal(task,"allowOnce",()=>{}),/变化/);
    assert.equal(invoked,0);
    frame={...first,reviewKey:key};
    await agent.reviewTerminal(task,"deny",()=>{});
    assert.equal(invoked,1);
    agent.close();
  }
  {
    const tab={...renamed,activeChatKey:"agent:project:chat",prompt:"before",editorKey:"editor"};
    const running={...tab,activeChatKey:null,prompt:"continue",busy:true,text:"",messageKey:"row-2"};
    const completed={...running,busy:false,text:"new answer"};
    const gap={...running,tabs:[],tabId:"editor",tab:"continue"};
    const frames=[running,{...gap,available:false},completed];
    let sends=0;
    const agent=new NativeCursor(info,async op=>{
      if (op==="send") { sends++; return gap; }
      assert.equal(op,"read");
      return sends ? frames.shift() ?? completed : tab;
    },undefined,undefined,{find:async()=>undefined});
    const before=await agent.view();
    const shown:string[]=[];
    agent.onView=view=>shown.push(view.session);
    const reply=await agent.send(before.revision,"continue",{});
    assert.equal(sends,1);
    assert.equal(reply.text,"new answer");
    assert.ok(shown.length>=2 && shown.every(key=>key===before.session));
    agent.close();
  }
  await Promise.all(["first","repeated","unrelated"].map(async scenario=>{
    let frame=scenario==="repeated"?renamed:empty;
    let sends=0;
    const selected:string[]=[];
    const agent=new NativeCursor(info,async op=>{
      if(op==="send"){
        sends++;
        if(scenario==="repeated")return frame={...renamed,messageKey:"row-2"};
        frame=scenario==="unrelated"?{...renamed,messageKey:"foreign",text:"foreign"}:renamed;
        return first;
      }
      return frame;
    }, undefined, undefined, {find: async () => undefined});
    const result=await agent.send((await agent.view()).revision,"你好",{},key=>selected.push(key));
    assert.equal(sends,1);
    assert.equal(result.metadata?.status,scenario==="unrelated"?"interrupted":"delivered");
    assert.deepEqual(selected,scenario==="first"?["session"]:[]);
    if(scenario!=="unrelated")assert.equal(result.text,renamed.text);
    else assert.ok(!result.text.includes("foreign"));
    agent.close();
  }));
}

// Replay the monitor PC: Agents never exposes Stop; steps keep appearing
// beyond the 9 s empty-final grace. Use real polling and a synthetic window.
async function testAgentsLateResult(scenario:"steps"|"tool"|"receipt") {
  const repeat=scenario==="receipt";
  const info={target:"cursor:uia-slow",ide:"cursor" as const,title:"Cursor Agents",agentWindow:true};
  const frame:CursorFrame={stamp:"old",tab:"Orders",tabs:[{key:"tab",title:"Orders",selected:true}],
    tabId:"fixed",messageKey:"previous",prompt:repeat?"continue":"old",text:"old reply",busy:false,stop:false,
    submit:false,freeform:false,question:"",choices:[],selected:[],hint:"",available:true,minimized:false};
  const row={id:"pinned",title:frame.tab,file:"test.jsonl",time:1};
  const history=new CursorHistory("");
  let sends=0, reads=0, sentAt=0;
  history.read=async()=>{
    // Keep the previous identical prompt visible beyond the old 14 s deadline.
    if(!sends || (repeat && Date.now()-sentAt<15000))
      return {turnId:"previous",prompt:frame.prompt,text:"old reply",at:1,ended:true,failed:false};
    const step=Math.min(3,1+Math.floor(reads/4)), done=repeat || reads>=12;
    const tool=scenario==="tool";
    return {turnId:"received",prompt:"continue",text:done?"late reply":tool?"checking\n\n› step":"› step "+step,at:Date.now(),
      ended:done,failed:false,...(done?{}:tool?{pendingTool:true as const}:{stepsOnly:true as const})};
  };
  const agent=new NativeCursor(info,async op=>{
    if(op==="send") { sends++; sentAt=Date.now(); return {...frame,pendingDraft:!repeat}; }
    assert.equal(op,"read");
    if(sends) reads++;
    return frame; // UIA lags the verified on-disk message for this whole turn
  },history,undefined,{find:async()=>row});
  const updates:string[]=[];
  const controller=new AbortController();
  const timeout=setTimeout(()=>controller.abort(),20000);
  try {
    const result=await agent.send((await agent.view()).revision,"continue",{
      signal:controller.signal,onProgress:e=>{ updates.push(e.display ?? ""); }
    });
    assert.equal(sends,1);
    assert.equal(result.metadata?.status,"delivered");
    assert.equal(result.metadata?.turnId,"received");
    assert.equal(result.text,"late reply");
    assert.equal((await agent.view()).text,"late reply");
    assert.deepEqual(updates,repeat?["late reply"]:scenario==="tool"?["checking\n\n› step","late reply"]:
      ["› step 1","› step 2","› step 3","late reply"]);
  } finally {clearTimeout(timeout);agent.close();}
}

async function testCursorReceipt() {
  await Promise.all(["late", "empty", "cleared", "steps", "approval"].map(async scenario => {
    const history = new CursorHistory("demo - Cursor");
    let sends = 0, reads = 0;
    let frame: CursorFrame = {
      stamp: sha("start"), tab: "A", tabId: "tab-A", tabs: [{ key:"a", title:"A", selected:true }],
      prompt:"prior", text:"old", question:"", choices:[], selected:[], busy:false, stop:false,
      submit:false, freeform:false, hint:"", available:true, minimized:false
    };
    history.list = async () => [{ id:"history-A", title:frame.tab, file:"", time:1 }];
    history.read = async () => ({
      turnId: sends ? "new" : "old", prompt:frame.prompt, at:Date.now(), ended:!frame.busy && (scenario!=="approval" || reads>5), failed:false,
      text: sends && scenario === "steps" ? "› 读取文件" : frame.text,
      ...(sends && scenario === "steps" ? { stepsOnly:true as const } : {})
    });
    const agent = new NativeCursor({target:"cursor:uia-test",title:"demo - Cursor",ide:"cursor"}, async op => {
      if (op === "send") sends++;
      if (sends && op === "read") {
        reads++;
        const busy = scenario === "cleared" && reads === 1;
        frame = { ...frame, stamp:sha(String(reads)), busy, prompt:"继续",
          text: scenario==="approval" ? (reads>5?"晚到的回复":"未完成") :
            (busy || ((scenario === "late" || scenario === "steps") && reads > 1)) ? "晚到的回复" : "" };
      }
      return frame;
    }, history);
    const events: string[] = [];
    const result = await agent.send((await agent.view()).revision,"继续",{
      waitingForApproval: (session,turn) => scenario==="approval" && session==="history-A" && turn.turnId==="new" && !turn.ended,
      onProgress: event => { events.push(event.display || event.text); }
    });
    if(scenario==="approval")assert.deepEqual(events,["晚到的回复"]);
    agent.close();
    assert.equal(sends, 1);
    assert.equal(result.metadata?.turnId, "new");
    if (scenario === "late" || scenario === "empty") assert.match(events[0]!, /Cursor 已接收/);
    if (scenario === "empty") {
      assert.equal(events.length, 1);
      assert.equal(result.metadata?.status, "interrupted");
      assert.match(result.text, /已接收.*尚未同步.*请勿重复发送/);
    } else {
      assert.equal(result.metadata?.status, "delivered");
      assert.match(result.text, /晚到的回复/);
    }
  }));
}

async function testLockedCursor() {
  await Promise.all(["direct","unlock","changed","cancel","revoked","uncertain","manual","locked-again","im"].map(async scenario => {
    const info = {target:"cursor:uia-locked",title:"Cursor Agents",ide:"cursor" as const,agentWindow:true};
    let frame: CursorFrame = {stamp:sha("empty"),tab:"A",tabId:"tab",tabs:[],prompt:"",text:"",
      busy:false,stop:false,submit:false,freeform:false,question:"",choices:[],selected:[],
      hint:"",available:true,minimized:false,keyboardAvailable:false};
    let calls=0, waits=0, submitted=0;
    const controller=new AbortController();
    const cursor=new NativeCursor(info, async (op, expected, _, text) => {
      if(op==="read")return frame;
      assert.equal(op,"send");
      assert.equal(expected,frame.stamp);
      assert.equal(text,"test");
      calls++;
      if (scenario==="uncertain") throw new Error("lost response");
      if (scenario==="manual") throw new CursorNotSubmitted("draft");
      if (scenario!=="direct" && (calls===1 || scenario==="locked-again")) throw new CursorDesktopRequired("locked");
      submitted++;
      return frame={...frame,stamp:sha("sent"),messageKey:"new",prompt:"test",text:"received"};
    });
    try {
      const revision=(await cursor.view()).revision;
      const work=cursor.send(revision,"test",{
        signal:controller.signal,
        ...(scenario==="im"?{}:{waitForDesktop:()=>{
          waits++;
          if (scenario==="cancel") controller.abort();
          if (scenario==="changed") frame={...frame,stamp:sha("changed"),tabId:"new"};
          if (scenario==="unlock" || scenario==="locked-again") frame={...frame,keyboardAvailable:true};
          return scenario!=="revoked";
        }})
      });
      if (scenario==="direct" || scenario==="unlock") {
        assert.equal((await work).text,"received");
        assert.equal(submitted,1);
      } else {
        await assert.rejects(work, scenario==="changed"?/会话已变化/:scenario==="uncertain"?/lost response/:
          scenario==="manual"?/draft/:scenario==="im"?/尚未发送/:scenario==="cancel"?/aborted/i:
          scenario==="revoked"?/取消等待/:/locked/);
        assert.equal(submitted,0);
      }
      assert.equal(calls,scenario==="unlock" || scenario==="locked-again"?2:1);
      if (["direct","uncertain","manual","im"].includes(scenario))assert.equal(waits,0);
    } finally {cursor.close();}
  }));
  console.log("mobile: locked Cursor direct delivery, verified unlock, stale window, cancellation and no replay passed");
}

async function testStalledCursorTurn() {
  const dir = mkdtempSync(join(tmpdir(), "courier-live-"));
  const folder = join(dir, "Cursor", "User", "globalStorage");
  mkdirSync(folder, {recursive:true});
  const db = new DatabaseSync(join(folder, "state.vscdb"));
  const before = process.env.APPDATA;
  process.env.APPDATA = dir;
  try {
    db.exec("CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY,value TEXT)");
    const session = randomUUID(), now = Date.now() - 10000;
    const task: Task = { id:"live", session, turnId:"this", target:"cursor:uia-test", startedAt:now,
      at:now, status:"running", text:"", title:"demo", prompt:"继续", cursorProject:"demo", awaitingReceipt:false };
    const turn = {turnId:"this",prompt:task.prompt,text:"开始检查。\n\n› 执行 git status",
      ended:false,failed:false,at:now+2000,startedAt:now};
    const insert=db.prepare("INSERT INTO cursorDiskKV VALUES (?,?)");
    const put = (offset:number, value:object, key=session) => insert.run("bubbleId:"+key+":"+randomUUID(),
      JSON.stringify({type:2,createdAt:new Date(now+offset).toISOString(),...value}));
    put(-60000,{type:1,text:"继续"});
    put(-50000,{text:"private previous"});
    put(0,{type:1,text:task.prompt});
    put(400,{text:"开始检查。"});
    put(1000,{toolFormerData:{name:"run_terminal_command_v2",additionalData:{status:"success"}}});
    put(3000,{text:"有新进度。"});
    db.exec("BEGIN");
    for(let n=0;n<270;n++) put(3200+n,{text:"private",isHidden:true});
    db.exec("COMMIT");
    put(3600,{text:"private",thinking:{text:"private"}});
    put(3700,{text:"private",isThinking:true});
    put(3800,{text:"private",isInternal:true});
    put(3900,{text:"private",toolFormerData:{name:"ripgrep_raw_search",params:"private",additionalData:{status:"success"}}});
    put(4000,{text:"private other chat"},randomUUID());
    put(4100,{text:"完成搜索。"});
    const expected=turn.text+"\n\n有新进度。\n\n› 搜索\n\n完成搜索。";
    const merged=cursorLiveTurn(task,turn);
    assert.equal(merged.text,expected);
    assert.equal(cursorLiveTurn(task,merged).text,expected);
    assert.equal(cursorLiveTurn(recoveryTask(task)!,turn).text,expected);
    assert.equal(cursorLiveTurn(task,{...turn,text:"› 搜索",stepsOnly:true}).stepsOnly,undefined);
    assert.equal(cursorLiveTurn(task,{...turn,at:now+5000,text:expected}).text,expected);
    for (const other of [{prompt:"other"},{turnId:"old"},{session:randomUUID()},{startedAt:now-70000}])
      assert.equal(cursorLiveTurn({...task,...other},turn),turn);
    for (const other of [{ended:true},{failed:true},{stopped:true}]) {
      const final={...turn,...other};
      assert.equal(cursorLiveTurn(task,final),final);
    }
    const history=new CursorHistory("demo - Cursor");
    history.list=async()=>[{id:session,title:"demo",file:"",time:1}];
    history.read=async()=>turn;
    const frame:CursorFrame={stamp:sha("same"),tab:"demo",tabs:[],prompt:task.prompt,text:"完成搜索。",
      question:"",choices:[],selected:[],busy:true,stop:true,submit:false,freeform:false,hint:"",available:true,minimized:false};
    const agent=new NativeCursor({target:task.target,title:"demo - Cursor",ide:"cursor"},async()=>frame,history);
    assert.equal((await agent.view()).text,turn.text);
    agent.activeTask=(id,tid)=>id===session && tid===task.turnId ? task : undefined;
    assert.equal((await agent.view()).text,expected);
    put(5000,{text:"补充进度。"});
    const newest=expected+"\n\n补充进度。";
    assert.equal((await agent.view()).text,newest);
    put(6000,{toolFormerData:{name:"ask_question",params:JSON.stringify({questions:[{prompt:"继续吗？"}]}),
      additionalData:{status:"pending"}}});
    assert.equal(pendingCursorInput(task,turn)?.kind,"question");
    frame.question="继续吗？";
    assert.equal((await agent.view()).question,frame.question);
    agent.close();
    put(7000,{toolFormerData:{name:"run_terminal_command_v2",status:"loading",params:"private",
      additionalData:{status:"pending",reviewData:{status:"Requested"}}}});
    const approval=pendingCursorInput(task,turn);
    assert.ok(approval?.kind==="approval" && approval.progress===newest);
    assert.deepEqual(pendingCursorInput(task,cursorLiveTurn(task,turn)),approval);
    put(8000,{type:1,text:"继续"});
    put(8100,{text:"private next"});
    assert.equal(cursorLiveTurn(task,turn),turn);
    console.log("mobile: stalled Cursor transcript, long turn, review, restart and session isolation passed");
  } finally {
    if (before===undefined) delete process.env.APPDATA;
    else process.env.APPDATA=before;
    db.close();
    rmSync(dir,{recursive:true,force:true});
  }
}

async function testPendingQuestion() {
  const dir = mkdtempSync(join(tmpdir(), "courier-pending-"));
  const folder = join(dir, "Cursor", "User", "globalStorage");
  mkdirSync(folder, {recursive:true});
  const db = new DatabaseSync(join(folder, "state.vscdb"));
  try {
    db.exec("CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY,value TEXT)");
    const session = randomUUID(), now = Date.now();
    const task: Task = {id:"task",session,turnId:"turn",target:"cursor:uia-test",startedAt:now,
      at:now,status:"tracking",text:"",title:"test",prompt:"test"};
    const latest = {turnId:"turn",prompt:"test",text:"",ended:false,failed:false,at:now,startedAt:now};
    const put = (id:string, value:object) => db.prepare("INSERT OR REPLACE INTO cursorDiskKV VALUES(?,?)")
      .run("bubbleId:" + session + ":" + id, JSON.stringify({createdAt:new Date(now).toISOString(),...value}));
    const ask = (status:string) => put("ask",{type:2,toolFormerData:{name:"ask_question",status:"completed",
      additionalData:{status}, params:JSON.stringify({private:"not for display",questions:[
        {prompt:"First",options:[{label:"red"},{label:"green"}]}, {prompt:"Second",options:[{label:"small"}]}
      ]})}});
    put("user",{type:1,text:"test"});
    ask("pending");
    const input = pendingCursorInput(task,latest,dir);
    assert.ok(input?.kind === "question");
    const preview = input.text;
    assert.ok(preview.includes("1. First") && preview.includes("2.1 small") && !preview.includes("not for display"));
    assert.equal(pendingCursorInput(task,{...latest,ended:true},dir), undefined);
    assert.equal(pendingCursorInput(task,{...latest,turnId:"other"},dir), undefined);
    assert.equal(pendingCursorInput({...task,startedAt:now-61000},latest,dir), undefined);
    ask("answered");
    assert.equal(pendingCursorInput(task,latest,dir), undefined);
    const review = (status:string, state="pending", tool="run_terminal_command_v2",autoApproved=false) =>
      put("terminal",{type:2,toolFormerData:{name:tool,status:"loading", params:"private command",rawArgs:"private args",
        additionalData:{status:state,blockReason:"private reason",reviewData:{status,autoApproved}}}});
    review("Requested");
    const approval=pendingCursorInput(task,latest,dir);
    assert.ok(approval?.kind==="approval");
    const saved={...task, status:"question" as const, cursorApproval:true, revision:approval.revision,
      cursorProject:"demo",liveForm:true,text:approvalNotice};
    const view={target:task.target,session,turnId:task.turnId!,title:"demo",prompt:"test",text:"private preview",
      revision:"native",question:"",questionHint:"private hint",choices:["private choice"],selected:[0],
      submit:true,freeform:true,freeformGroups:[1],freeformGroup:1,stop:true,busy:false};
    const card=cursorApprovalView(view,saved);
    assert.ok(card.busy && card.cursorApproval && !card.stop && !card.freeform && !card.submit &&
      !card.choices.length && !card.selected?.length && !card.freeformGroups && !card.freeformGroup);
    assert.equal(card.question,approvalNotice);
    assert.notEqual(view.revision,card.revision);
    assert.ok(!JSON.stringify([approval,card]).includes("private"));
    for (const other of [{session:"elsewhere"},{target:"cursor:uia-b"},{turnId:"next"},{minimized:true},
      {readOnly:true},{question:"Live question"}]) {
      const original={...view,...other};
      assert.equal(cursorApprovalView(original,saved),original);
    }
    const restored=recoveryTask(saved);
    assert.ok(restored?.status==="tracking"&&!restored.cursorApproval&&!restored.text);
    // The same request is still pending while Cursor flushes more of this turn.
    // Include public assistant text and known step labels, never the tool payload.
    const transcript=readTranscript([
      {role:"user",message:{content:[{type:"text",text:"<user_query>test</user_query>"}]}},
      {role:"assistant",message:{content:[{type:"text",text:"已检查改动。"},
        {type:"thinking",text:"private thought"},
        {type:"tool_use",name:"Shell",input:{command:"git diff -- private/path",cwd:"private dir"}},
        {type:"tool_result",text:"private output"}]}}
    ].map(row=>JSON.stringify(row)).join("\n"),now);
    const withProgress=pendingCursorInput(task,{...latest,text:transcript.text},dir);
    assert.ok(withProgress?.kind==="approval"&&withProgress.revision===approval.revision);
    for (const mode of ["running","tracking"] as const) {
      const tracked:Task={...task,cursorProject:"demo",status:mode,text:"private preview"};
      assert.ok(updateCursorApproval(tracked,approval,mode));
      assert.equal(cursorApprovalView(view,tracked).text,"");
      assert.ok(updateCursorApproval(tracked,withProgress,mode));
      const live=cursorApprovalView(view,tracked);
      assert.equal(live.text,"已检查改动。\n\n› 执行 git diff");
      assert.ok(live.cursorProgress&&live.cursorApproval&&!live.submit&&!live.stop);
      assert.equal(live.revision,approval.revision);
      assert.equal(live.question,approvalNotice);
      assert.equal(tracked.text,live.text);
      assert.ok(!JSON.stringify([live,tracked]).includes("private"));
      assert.equal(updateCursorApproval(tracked,withProgress,mode),false);
      assert.equal(updateCursorApproval(tracked,approval,mode),false);
      assert.equal(cursorApprovalView({...view,turnId:"new"},tracked).cursorProgress,undefined);
      const resumed=recoveryTask(tracked)!;
      assert.ok(!resumed.cursorProgress&&!resumed.cursorApproval&&resumed.text===live.text);
      assert.ok(updateCursorApproval(resumed,withProgress,"tracking"));
      assert.equal(cursorApprovalView(view,resumed).text,live.text);
      assert.ok(updateCursorApproval(tracked,undefined,mode));
      assert.equal(tracked.status,mode);
      assert.ok(!tracked.cursorApproval&&!tracked.cursorProgress&&tracked.text===live.text);
    }
    const store=new MobileStore(join(dir,"mobile-test"));
    const beforeAppData=process.env.APPDATA;
    process.env.APPDATA=dir;
    try {
      const command="echo --token=demo-value --dry-run\necho MODE=sample-value", cwd="D:\\demo";
      const preview=(cmd:string)=>phoneReview({command:cmd,cwd,digest:"local"})?.command;
      assert.equal(preview("git status\r\ngit diff"),"git status\r\ngit diff");
      for (const line of ['echo --password "demo value" --dry-run',"echo --token=demo-value && git status",
        "echo 'Authorization: Bearer demo-value'", "echo API_KEY=demo-value", 'echo {"token":"demo-value"}',
        "echo --secret=demo-value --token=demo-value", "echo Cookie: a=demo-value; b=demo-value"]) {
        const masked=preview(line);
        assert.ok(masked?.includes("隐藏")&&!masked.includes("demo"));
      }
      assert.ok(preview("echo --token=demo-value && git status")?.endsWith(" && git status"));
      assert.equal(preview("echo --token=\nprivate"),undefined);
      assert.equal(preview("echo --password\n=private"),undefined);
      assert.equal(preview("echo process.env"),undefined);
      assert.equal(preview("echo https://user:demo-value@example.invalid"),undefined);
      assert.equal(preview("echo --secret='demo\nvalue'"),undefined);
      assert.equal(phoneReview({command:"git status",cwd:"D:\\token=demo-value",digest:"test"})?.cwd,
        "D:\\token=[已隐藏]");
      let desktopCommand=command;
      const prepare=(cmd=command,choices:string[]=[],id="one")=>put("terminal",{type:2,toolFormerData:{
        name:"run_terminal_command_v2",toolCallId:id,status:"loading",params:JSON.stringify({command:cmd,cwd}),
        additionalData:{status:"pending",reviewData:{status:"Requested",isShowingInput:false,
          selectedAllowlistOptionIds:choices,autoApproved:false,selectedOption:"runOnce"}}}});
      prepare();
      const pin=sha("one"), second=sha("two"), channel={}, reviews=new CursorReviews(store);
      const pair=(who:string)=>{
        const ticket=store.issue();
        assert.ok(store.approve(ticket,store.claim(ticket,who,"test")!));
      };
      // A phone paired on a previous version, without any per-IDE grant.
      store.db.prepare("INSERT INTO devices VALUES(?,?,?)").run(pin,"existing",1);
      pair(second);
      const history=new CursorHistory("demo - Cursor");
      history.list=async()=>[{id:session,title:"demo",file:"",time:now}];
      history.read=async()=>latest;
      const frame:CursorFrame={stamp:sha("current"),tab:"demo",tabs:[],tabId:"selected",prompt:"test",text:"",
        choices:[],selected:[],question:"",stop:false,busy:true,submit:false,freeform:false,available:true,minimized:false,hint:""};
      let nativeKey=sha("first"), lost=false, revoked=false;
      const clicks:string[]=[];
      const agent=new NativeCursor({title:"demo - Cursor",target:task.target,ide:"cursor"},
        async(op,expected,_index,text,_prompt,control,guard)=>{
          if(op==="read")return frame;
          assert.equal(op,"review");
          assert.equal(expected,frame.stamp);
          assert.equal(text,undefined);
          assert.equal(control?.commandHash,sha(desktopCommand));
          if(control!.action!=="inspect"){
            if(revoked)store.revoke(pin);
            guard!();
            assert.equal(control?.key,nativeKey);
            clicks.push(control!.action);
            if(lost)throw new Error("private error");
          }
          return {...frame,reviewKey:nativeKey};
        },history);
      const inspect={type:"cursorReview",id:randomUUID(),target:task.target,session,turnId:"turn",
        revision:card.revision,action:"inspect"} as const;
      const current=()=>({task:saved,view:card});
      assert.ok(cursorReviewCommand.safeParse(inspect).success);
      assert.ok(!cursorReviewCommand.safeParse({...inspect,command:"replacement"}).success);
      const read=async()=>{
        const response=await reviews.handle(channel,pin,inspect,agent,current);
        assert.ok("challenge" in response && response.command===preview(command) && response.cwd===cwd);
        assert.ok(response.command.includes("--dry-run")&&!JSON.stringify(response).includes("demo-value"));
        assert.ok(!JSON.stringify(response).includes("sample-value"));
        return {...inspect,id:randomUUID(),action:"allowOnce",confirm:true,challenge:response.challenge} as const;
      };
      await assert.rejects(reviews.handle({},sha("unpaired"),inspect,agent,current),/配对已失效/);
      const beforeRevocation=await read();
      store.revoke(pin);
      await assert.rejects(read(),/配对已失效/);
      pair(pin);
      await assert.rejects(reviews.handle(channel,pin,beforeRevocation,agent,current),/已过期/);
      const previous=await read();
      // A fresh pairing must invalidate even a preview with no intervening traffic.
      store.db.prepare("UPDATE devices SET created=2 WHERE pin=?").run(pin);
      await assert.rejects(reviews.handle(channel,pin,previous,agent,current),/已变化/);
      const secondChannel={};
      const other=await reviews.handle(secondChannel,second,inspect,agent,current);
      assert.ok("challenge" in other && other.command===preview(command));
      await assert.rejects(reviews.handle(channel,pin,{...inspect,action:"deny"},agent,current),/已变化/);
      const first=await read();
      await assert.rejects(reviews.handle({},pin,first,agent,current),/已过期/);
      nativeKey=sha("changed");
      await assert.rejects(reviews.handle(channel,pin,first,agent,current),/已变化/);
      const secondReview=await read();
      desktopCommand=command.replace("demo-value","next-value");
      assert.equal(preview(desktopCommand),preview(command));
      prepare(desktopCommand);
      await assert.rejects(reviews.handle(channel,pin,secondReview,agent,current),/已变化/);
      desktopCommand=command;
      prepare();
      const sameCommand=await read();
      prepare(command,[],"different-call");
      await assert.rejects(reviews.handle(channel,pin,sameCommand,agent,current),/已变化/);
      prepare(command,["always"]);
      await assert.rejects(read(),/不支持/);
      for (const hidden of ["\u202e", "\u200b", "\u0000", "\r"]) {
        prepare("git diff"+hidden+" --stat");
        await assert.rejects(read(),/无法完整显示/);
      }
      prepare();
      assert.ok(!JSON.stringify([pendingCursorInput(task,latest,dir),card,saved]).includes("demo-value"));
      const third=await read();
      const clock=Date.now;
      try {
        Date.now=()=>clock()+31000;
        await assert.rejects(reviews.handle(channel,pin,third,agent,current),/已过期/);
      } finally {Date.now=clock;}
      revoked=true;
      await assert.rejects(reviews.handle(channel,pin,await read(),agent,current),/配对已失效/);
      revoked=false;
      pair(pin);
      assert.deepEqual(clicks,[]);
      const decision=await read();
      const reply=await reviews.handle(channel,pin,decision,agent,current);
      assert.ok("text" in reply && reply.text.includes("允许"));
      assert.ok(!JSON.stringify([decision,reply]).includes("demo-value"));
      await assert.rejects(read(),/已提交/);
      await assert.rejects(new CursorReviews(store).handle({},pin,inspect,agent,current),/已提交/);
      await assert.rejects(reviews.handle(secondChannel,second,{...decision,challenge:other.challenge},agent,current),/已提交/);
      put("another",{type:2,toolFormerData:{name:"run_terminal_command_v2",toolCallId:"last",status:"loading",
        params:JSON.stringify({command,cwd}),additionalData:{status:"pending",reviewData:{status:"Requested",
          isShowingInput:false,selectedAllowlistOptionIds:[],autoApproved:false,selectedOption:"skip"}}}});
      const changed=pendingCursorInput(task,latest,dir);
      assert.ok(changed?.kind==="approval");
      const next={...inspect,revision:changed.revision};
      const active={view:{...card,revision:next.revision},task:{...saved,revision:next.revision}};
      const updated=()=>active;
      const last=await reviews.handle(channel,pin,next,agent,updated);
      assert.ok("challenge" in last);
      lost=true;
      await assert.rejects(reviews.handle(channel,pin,{...next,action:"deny",challenge:last.challenge,confirm:true},agent,updated),/勿重复/);
      await assert.rejects(reviews.handle(channel,pin,next,agent,updated),/已提交/);
      assert.deepEqual(clicks,["allowOnce","deny"]);
      assert.ok(!JSON.stringify(store.db.prepare("SELECT * FROM question_receipts").all()).includes(command));
      store.revoke(pin);
      assert.ok(!store.authorized(pin) && store.authorized(second));
      agent.close();
      console.log("mobile: simulated manual Cursor approval, skip, device scope, expiry, UI changes, revoke and lost receipt passed");
    } finally {
      store.db.close();
      if (beforeAppData===undefined) delete process.env.APPDATA;
      else process.env.APPDATA=beforeAppData;
    }
    review("Requested");
    assert.deepEqual(pendingCursorInput(task,latest,dir),approval);
    for(const other of [{ended:true},{failed:true},{stopped:true},{turnId:"other"},{prompt:"other"}])
      assert.equal(pendingCursorInput(task,{...latest,...other},dir),undefined);
    for (const state of ["Accepted","Rejected","Cancelled","Pending"]) {
      review(state);
      assert.equal(pendingCursorInput(task,latest,dir),undefined);
    }
    review("Requested","success");
    assert.equal(pendingCursorInput(task,latest,dir),undefined);
    review("Requested","pending","other");
    assert.equal(pendingCursorInput(task,latest,dir),undefined);
    review("Requested","pending","run_terminal_command_v2",true);
    assert.equal(pendingCursorInput(task,latest,dir),undefined);
    // In a stalled transcript Cursor has only flushed the user prompt.
    put("public",{type:2,text:"准备运行检查。"});
    put("hidden",{type:2,text:"private hidden",isHidden:true});
    put("internal",{type:2,text:"private thought",thinking:{text:"private"}});
    put("tool",{type:2,text:"private tool result",toolFormerData:{name:"run_terminal_command_v2",params:"private args",
      additionalData:{status:"success"}}});
    put("outside",{type:2,text:"private earlier message",createdAt:new Date(now-30000).toISOString()});
    put("next",{type:2,text:"正在核对改动。"});
    review("Requested");
    const fallback=pendingCursorInput(task,latest,dir);
    assert.ok(fallback?.kind==="approval");
    assert.equal(fallback.progress,"准备运行检查。\n\n› 执行命令\n\n正在核对改动。");
    put("newer",{type:2,text:"later"});
    assert.equal(pendingCursorInput(task,latest,dir),undefined);
    console.log("mobile: read-only Cursor approval, recovery, stale state and private fields passed");
    put("duplicate",{type:1,text:"test"});
    ask("pending");
    assert.equal(pendingCursorInput(task,latest,dir), undefined);
  } finally {
    db.close();
    rmSync(dir,{recursive:true,force:true});
  }
}

async function testAgentsSidebar() {
  const info={target:"cursor:uia-list",ide:"cursor" as const,title:"Cursor Agents",agentWindow:true};
  const rows=[
    {key:"agent:one:a",title:"Active",project:"One"},
    {key:"agent:one:b",title:"Other",project:"One"},
    {key:"agent:two:c",title:"Other",project:"Two"}
  ];
  const frame=(key:string,title:string):CursorFrame=>({
    stamp:sha(key),tabId:key,tab:title,tabs:[{key,title,selected:true}],prompt:"",text:"",
    activeChatKey: title==="Active" ? rows[0]!.key : null,
    question:"",choices:[],selected:[],busy:false,stop:false,submit:false,freeform:false,
    available:true,minimized:false,hint:""
  });
  let current=frame("original","Active"), lists=0, reads=0, switched=0, wrong=false;
  const agent=new NativeCursor(info,async(op,stamp,index,key)=>{
    if(op==="sessions"){lists++;return {...current,sidebar:rows};}
    if(op==="read"){reads++;return current;}
    assert.equal(op,"switch");
    assert.equal(index,-1);
    assert.equal(stamp,current.stamp);
    switched++;
    const chosen=rows.find(r=>r.key===key)!;
    return current={...frame("rebuilt-"+switched,wrong?"Unexpected":chosen.title),activeChatKey:wrong ? null : chosen.key};
  },undefined,undefined,{find:async()=>undefined});
  const before=await agent.view();
  const [list,concurrent]=await Promise.all([agent.sessions(),agent.sessions()]);
  assert.deepEqual(concurrent,list);
  assert.equal(lists,1);
  assert.equal(list.length,3);
  const initialReads=reads;
  assert.deepEqual(await agent.sessions(),list);
  assert.equal(reads,initialReads,"a warm picker does not enqueue a full window read");
  assert.equal(list[0]?.key,before.session);
  assert.ok(list[0]?.selected);
  assert.equal(new Set(list.map(s=>s.key)).size,3);
  // An Agents render can briefly expose the prompt editor but no tab.
  // Its fallback title is the latest user prompt, not a conversation key.
  {
    let ui:CursorFrame={...current,editorKey:"editor",prompt:"previous"};
    const redraw=new NativeCursor(info,async()=>ui,undefined,undefined,{find:async()=>undefined});
    const original=await redraw.view();
    for (const busy of [true,false]) {
      ui={...ui,tabs:[],tabId:"editor",tab:"continue",prompt:"continue",busy,activeChatKey:null};
      const gap=await redraw.view();
      assert.ok(gap.readOnly && !gap.session, "missing tabs must not publish a prompt-derived session");
      ui={...current,editorKey:"editor",prompt:"continue",busy,activeChatKey:null};
      assert.equal((await redraw.view()).session,original.session,"the same native tab keeps its binding");
    }
    ui={...frame("other-tab","Active"),activeChatKey:null,editorKey:"editor"};
    assert.notEqual((await redraw.view()).session,original.session,"a different tab cannot inherit history");
    redraw.close();
  }
  const other=list.find(r=>r.project==="Two")!;
  await agent.locateSession(other.key);
  assert.equal(lists,1,"a cached Agents key needs no new sidebar read");
  await assert.rejects(agent.switch(before.revision,rows[2]!.key));
  await assert.rejects(agent.switch(sha("outdated"),other.key));
  assert.equal(switched,0);
  const published:string[]=[];
  const priorReads=reads;
  await agent.switch(before.revision,other.key,v=>published.push(v.session));
  assert.deepEqual(published,[other.key]);
  assert.equal((await agent.sessions()).find(r=>r.selected)?.key,other.key);
  assert.equal(reads,priorReads+1,"only the pre-click revision check needs a separate read");
  const opened=await agent.view();
  assert.equal(opened.session,other.key);
  assert.equal(opened.title,"Other");
  assert.equal((await agent.sessions()).filter(r=>r.selected)[0]?.key,other.key);
  assert.equal(lists,1);
  await agent.switch(opened.revision,before.session);
  const back=await agent.view();
  assert.equal(back.session,before.session);
  assert.notEqual(back.tabKey,before.tabKey);
  current={...current,busy:true};
  await assert.rejects(agent.switch(back.revision,other.key));
  assert.equal(switched,2);
  current={...current,busy:false};
  wrong=true;
  await assert.rejects(agent.switch(back.revision,other.key,v=>published.push(v.session)),/未能确认/);
  assert.deepEqual(published,[other.key],"no optimistic view after an ambiguous click");
  assert.notEqual((await agent.view()).session,other.key);
  await agent.sessions();
  assert.equal(lists,2);
  await agent.resync();
  await agent.sessions();
  assert.equal(lists,3,"manual resync invalidates the picker");
  agent.close();

  // Reading the temporarily expanded sidebar must not move an existing
  // draft or paused queue to a different conversation.
  const hiddenTab=frame("hidden-tab","Other");
  let proof=rows[1]!;
  const hiddenReader=()=>new NativeCursor(info,async op=>op==="sessions"
    ? {...hiddenTab,activeChatKey:proof.key,sidebar:rows} : hiddenTab,
    undefined,undefined,{find:async()=>undefined});
  const dir=mkdtempSync(join(tmpdir(),"courier-agents-identity-"));
  const identityStore=new MobileStore(dir);
  try {
    const hidden=hiddenReader();
    hidden.useSessionStore(identityStore);
    const initial=await hidden.view();
    assert.equal(initial.pickerKey,initial.session);
    for (let attempt=0;attempt<3;attempt++) {
      const choices=await hidden.sessions(undefined,true);
      assert.equal(choices.filter(x=>x.selected).length,1);
      assert.equal(choices.find(x=>x.selected)?.key,initial.session);
      assert.equal(choices.length,3);
      assert.equal((await hidden.view()).revision,initial.revision);
      await hidden.locateSession(initial.session);
    }
    proof=rows[2]!;
    const changed=await hidden.sessions(undefined,true);
    assert.notEqual(changed.find(x=>x.selected)?.key,initial.session);
    assert.equal(changed.find(x=>x.selected)?.project,"已打开 · Two");
    assert.equal(changed.find(x=>x.key===initial.session)?.project,"One");
    hidden.close();
    const restored=hiddenReader();
    restored.useSessionStore(identityStore);
    assert.equal((await restored.view()).session,sha(proof.key));
    const restoredRows=await restored.sessions();
    assert.equal(restoredRows.find(x=>x.project==="One" && x.title==="Other")?.key,initial.session);
    await restored.locateSession(initial.session);
    proof=rows[1]!;
    assert.equal((await restored.sessions(undefined,true)).find(x=>x.selected)?.key,initial.session);
    const again=hiddenReader();
    again.useSessionStore(identityStore);
    assert.equal((await again.view()).session,initial.session,"last verified binding wins after A → B → A");
    again.close();
    restored.close();
  } finally {
    identityStore.db.close();
    rmSync(dir,{recursive:true,force:true});
  }

  let partial=false, visible=rows;
  const picker=new NativeCursor(info,async()=>({...frame("original","Active"),sidebar:visible,
    sidebarIncomplete:partial}),undefined,undefined,{find:async()=>undefined});
  await picker.locateSession(other.key);
  const full=await picker.sessions();
  await assert.rejects(picker.locateSession("nonexistent"),/变化/);
  partial=true;
  visible=rows.slice(0,1);
  const sparse=await picker.sessionList(undefined,true);
  assert.equal(sparse.incomplete,true);
  assert.deepEqual(sparse.rows,full,"an interrupted read must keep both same-title projects");
  visible=[];
  assert.deepEqual(await picker.sessions(),full,"a partial empty scan is not a deletion");
  partial=false;
  visible=rows.slice(0,1);
  const removed=await picker.sessionList();
  assert.equal(removed.incomplete,false);
  assert.deepEqual(removed.rows,full.slice(0,1),"a complete scan retires missing conversations");
  picker.close();

  // A sidebar preview and the full result can arrive on different frames.
  // Each exposed tab retains its identity when the other one gains focus.
  const one=frame("tab1","Active"), two=frame("tab2","Other");
  let at=0;
  const dual=new NativeCursor(info,async (op,_stamp,_index,_text,_a,_b,_c,preview)=>{
    const both=[one,two].map((item,i)=>({...item.tabs[0]!,selected:i===at}));
    const current={...[one,two][at]!,tabs:both,activeChatKey:null};
    if (op!=="sessions") return current;
    preview?.({tabs:both,sidebar:rows});
    return {...current,activeChatKey:rows[at]!.key,sidebar:rows};
  },undefined,undefined,{find:async()=>undefined});
  const first=await dual.view();
  at=1;
  await dual.view();
  at=0;
  const result=await dual.sessions(()=>undefined,true);
  assert.equal(result.find(row=>row.selected)?.key,first.session);
  assert.equal((await dual.view()).revision,first.revision);
  dual.close();

  const many=Array.from({length:750},(_,i)=>({key:"agent:project:"+i,project:"Project",title:"Chat "+i}));
  let pc=frame("initial","Outside");
  visible=many;
  const large=new NativeCursor(info,async op=>op==="read" ? pc : ({...pc,sidebar:visible,sidebarIncomplete:partial}),undefined,undefined,{find:async()=>undefined});
  const bookmark=(await large.sessions()).find(x=>x.title==="Chat 711")!.key;
  pc={...frame("new-tab","Chat 711"),activeChatKey:many[711]!.key};
  assert.equal((await large.view()).session,bookmark,"poll before picker must keep the original session");
  const openedOnPc=await large.sessions(undefined,true);
  assert.equal(openedOnPc.length,many.length);
  assert.equal(openedOnPc.find(x=>x.selected)?.key,bookmark);
  assert.equal((await large.view()).session,bookmark);
  await large.locateSession(bookmark);
  partial=true;
  visible=[{key:"agent:new",project:"Demo",title:"Latest"}];
  const merged=await large.sessionList(undefined,true);
  assert.ok(merged.incomplete && merged.rows.some(x=>x.title==="Latest") && merged.rows.some(x=>x.key===bookmark));
  large.close();

  // B appears while the cached sidebar still has only A. A tab name is
  // never a receipt, including after a second, complete enumeration.
  const projectA={key:"a:general",project:"A",title:"General"};
  const projectB={key:"b:general",project:"B",title:"General"};
  let side=[projectA], active=frame("init","Start"), calls=0, confirm=false;
  function newReader() {
    return new NativeCursor(info,async op=>{
      if (op==="sessions") return {...active,sidebar:side};
      if (op==="switch") {
        calls++;
        if (confirm) active={...frame("after-switch","General"),activeChatKey:projectA.key};
      }
      return active;
    },undefined,undefined,{find:async()=>undefined});
  }
  const live=newReader();
  const saved=(await live.sessions()).find(r=>r.project==="A")!.key;
  side=[projectA,projectB];
  active=frame("tab-B","General");
  assert.notEqual((await live.view()).session,saved);
  assert.ok(!(await live.sessions(undefined,true)).find(r=>r.key===saved)!.selected);
  const publishedKeys:string[]=[];
  await assert.rejects(live.switch((await live.view()).revision,saved,v=>publishedKeys.push(v.session)),/未能确认/);
  assert.equal(calls,1);
  assert.equal(publishedKeys.length,0);
  active={...active,activeChatKey:projectB.key};
  assert.equal((await live.view()).session,sha(projectB.key));
  confirm=true;
  await live.switch((await live.view()).revision,saved,v=>publishedKeys.push(v.session));
  assert.deepEqual(publishedKeys,[saved]);
  assert.equal(calls,2);
  live.close();
  side=[projectA];
  active=frame("rebuilt","General");
  const cold=newReader();
  await cold.locateSession(saved);
  assert.ok((await cold.sessions()).some(row=>row.key===saved));
  active={...active,activeChatKey:projectA.key};
  assert.equal((await cold.view()).session,saved);
  assert.equal((await cold.sessions()).filter(r=>r.key===saved).length,1);
  active={...active,activeChatKey:projectB.key};
  assert.notEqual((await cold.view()).session,saved);
  cold.close();

  let fail=false;
  const index=Object.assign(new CursorHistory("x - Demo - Cursor"),{list:async()=>{
    if (fail) throw Error("database busy");
    return [{id:"older",title:"Past",time:1,file:"unused"}];
  }});
  const ide=new NativeCursor({...info,agentWindow:false},async()=>pc,index);
  const healthy=await ide.sessionList();
  assert.equal(healthy.rows.length,2);
  fail=true;
  assert.deepEqual(await ide.sessionList(),{...healthy,incomplete:true});
  fail=false;
  assert.deepEqual(await ide.sessionList(),healthy);
  ide.close();
}

export async function testNativeCursor() {
  await testIdeQueue();
  await testAgentsSidebar();
  await testStalledCursorTurn();
  await testPendingQuestion();
  await Promise.all([testAgentsLateResult("steps"), testAgentsLateResult("receipt"), testAgentsLateResult("tool"),
    testAgentDelivery(), testCursorBinding(), testCursorReceipt(), testLockedCursor(), testAgentsHistory()]);
  const content = (role:string,text:string) => JSON.stringify({role,message:{content:[{type:"text",text}]}});
  const log = [
    content("user","<user_query>earlier</user_query>"),content("assistant","unrelated"),
    content("user","<timestamp>time</timestamp>\n<user_query>test</user_query>"),
    JSON.stringify({role:"assistant",message:{content:[{type:"tool_use",name:"Read",input:{path:"must not appear"}},
      {type:"thinking",text:"not public"},{type:"tool_use",name:"AskQuestion",input:{questions:[{prompt:"Question"}]}}]}}),
    content("assistant","complete"),JSON.stringify({type:"turn_ended",status:"success"}),"{"
  ].join("\n");
  const transcript=readTranscript(log,4);
  assert.equal(readTranscript(log.split("\n").slice(0,4).join("\n"),4).stepsOnly,true);
  const tool=JSON.stringify({role:"assistant",message:{content:[{type:"tool_use",name:"Read"}]}});
  const pendingLog=log.split("\n").slice(0,5).join("\n")+"\n"+tool;
  assert.equal(readTranscript(pendingLog,4).pendingTool,true);
  assert.equal(readTranscript(pendingLog+"\n"+content("assistant","done"),5).pendingTool,undefined);
  assert.deepEqual(transcript,{prompt:"test",text:"› 读取文件\n\ncomplete",at:4,ended:true,failed:false,turnId:transcript.turnId});
  assert.ok(transcript.turnId);
  const prefix = log.split("\n").slice(0,2).join("\n")+"\n";
  assert.equal(readTranscript(log.slice(prefix.length),5,Buffer.byteLength(prefix)).turnId,transcript.turnId);
  assert.notEqual(readTranscript(log+"\n"+log,6).turnId,transcript.turnId);
  const cancelled=JSON.stringify({type:"turn_ended",status:"error"});
  assert.deepEqual(readTranscript(log+"\n"+cancelled,4),transcript);
  assert.ok(readTranscript(log+"\n"+content("user","<user_query>next</user_query>")+"\n"+cancelled,5).failed);
  const notice="Briefly inform the user about the task result and perform any follow-up actions (if needed). If there's no follow-ups needed, don't explicitly say that.";
  const followup=content("user","<user_query>"+notice+"</user_query>");
  const after=readTranscript(log+"\n"+followup+"\n"+content("assistant","follow-up"),6);
  assert.equal(after.turnId,transcript.turnId);
  assert.equal(after.text,transcript.text+"\n\nfollow-up");
  assert.equal(readTranscript(followup,1).turnId,"");
  assert.equal(readTranscript(followup,1).prompt,"");
  const history=new CursorHistory("demo - Cursor");
  history.list=async()=>[{title:"archive",id:"old",file:"",time:4}];
  history.read=async()=>transcript;
  let f:CursorFrame={stamp:sha("card"),tab:"active",tabs:[{key:"liveTab",selected:true,title:"active"}],
    prompt:"first",text:"prior\n\nQuestion",question:"Question",choices:["RED","BLUE"],selected:[],
    submit:true,freeform:true,hint:"",available:true,minimized:false,busy:true,stop:false};
  const actions:string[]=[];
  const call:CursorCall=async(op,expected,index,text)=>{
    if(op==="read")return f;
    assert.equal(expected,f.stamp);
    actions.push(op);
    f={...f,stamp:sha(f.stamp+"v")};
    if(op==="choose")f.selected=[index!];
    if(op==="reply"){
      assert.equal(index,1);
      assert.equal(text,"Green");
      f={...f,customAnswered:[1],freeform:false,submit:true};
    }
    if(op==="submit")f={...f,busy:false,question:"",choices:[],selected:[],freeform:false,submit:false,customAnswered:[]};
    if(op==="restore")f={...f,minimized:false};
    if(op==="send")f={...f,prompt:text!,text:"",busy:true,stop:true};
    if(op==="stop")f={...f,busy:false,stop:false};
    return f;
  };
  const agent=new NativeCursor({target:"cursor:uia-test",title:"demo - Cursor",ide:"cursor"},call,history);
  const card=await agent.view();
  assert.equal(card.text,"prior");
  assert.deepEqual(card.choices,["RED","BLUE"]);
  await assert.rejects(agent.control(card.revision,9));
  await assert.rejects(agent.control(card.revision,-2));
  await assert.rejects(agent.send(card.revision,"prompt",{}));
  const pending=agent.control(card.revision,0);
  await assert.rejects(agent.control(card.revision,0));
  await pending;
  const chosen=await agent.view();
  assert.deepEqual(chosen.selected,[0]);
  await assert.rejects(agent.control(card.revision,0));
  await agent.control(chosen.revision,-2);
  await assert.rejects(agent.control(chosen.revision,-2));
  assert.deepEqual(actions,["choose","submit"]);
  f={...f,stamp:sha("second"),busy:true,question:"Second",choices:["other"],freeform:true,submit:true};
  await agent.control((await agent.view()).revision,-3,"Green");
  await agent.control((await agent.view()).revision,-2);
  assert.deepEqual(actions,["choose","submit","reply","submit"]);
  // The phone uses one flat list for a native multi-question form. It must
  // read back even the first answer, while Submit is still unavailable.
  const groups=["A","B","C","D","A","B","C"].map((s,i)=>"第 "+(i<4?1:2)+" 题 · "+s);
  let form:CursorFrame={...f,stamp:sha("form"),question:"1. First\n2. Second",choices:groups,
    submit:false,freeform:false,busy:true,selected:[]};
  const calls:string[]=[];
  let ignored=true;
  const multi=new NativeCursor(agent.info,async(op,stamp,index)=>{
    if(op==="read")return form;
    assert.equal(stamp,form.stamp);
    calls.push(op);
    form={...form,stamp:sha(form.stamp+"v")};
    if(!ignored && op==="choose"){
      const others=form.selected.filter(i=>(i<4)!==(index!<4));
      form={...form,selected:[...others,index!],submit:others.length>0};
    }
    if(!ignored && op==="submit")form={...form,question:"",selected:[],choices:[],submit:false};
    return form;
  },history);
  await assert.rejects(multi.control((await multi.view()).revision,-3,"other"));
  await assert.rejects(multi.control((await multi.view()).revision,1),/未确认选中/);
  ignored=false;
  const startForm=await multi.view();
  await multi.control(startForm.revision,2);
  const firstAnswer=await multi.view();
  assert.deepEqual(firstAnswer.selected,[2]);
  assert.equal(firstAnswer.submit,false);
  await assert.rejects(multi.control(startForm.revision,6));
  await assert.rejects(multi.control(firstAnswer.revision,-2));
  await multi.control(firstAnswer.revision,6);
  const answered=await multi.view();
  assert.deepEqual(answered.selected,[2,6]);
  assert.equal(answered.submit,true);
  ignored=true;
  await assert.rejects(multi.control(answered.revision,-2),/尚未确认/);
  ignored=false;
  await multi.control((await multi.view()).revision,-2);
  assert.equal((await multi.view()).question,"");
  assert.deepEqual(calls,["choose","choose","choose","submit","submit"]);
  multi.close();
  const emptyForm:CursorFrame={...form,question:"1. First\n2. Second",choices:groups,stamp:sha("a"),
    freeformGroups:[1,2],freeformGroup:1,freeform:true,selected:[],customAnswered:[],submit:false,busy:true};
  form=emptyForm;
  const answeredGroups:number[]=[];
  const write:CursorCall=async(op,stamp,slot,text)=>{
    if(op==="read")return form;
    assert.equal(stamp,form.stamp);
    if(op==="reply"){
      if(text==="ignored")return form;
      answeredGroups.push(slot!);
      const customAnswered=[...form.customAnswered!,slot!];
      const freeformGroups=form.freeformGroups!.filter(n=>n!==slot);
      form={...form,stamp:sha(form.stamp+"typed"),customAnswered,freeformGroups,
        freeformGroup:freeformGroups[0]??0,freeform:!!freeformGroups.length,submit:!freeformGroups.length};
    }else if(op==="submit")form={...form,stamp:sha("finished"),question:"",choices:[],submit:false};
    else if(op==="choose")form={...form,stamp:sha("preset"),selected:[slot!],submit:form.customAnswered?.[0]===1};
    return form;
  };
  const mixed=new NativeCursor(agent.info,write,history);
  const oldForm=await mixed.view();
  assert.deepEqual(oldForm.freeformGroups,[1,2]);
  await assert.rejects(mixed.control(oldForm.revision,-3,"   ",1));
  await assert.rejects(mixed.control(oldForm.revision,-3,"no third question",3));
  await assert.rejects(mixed.control(oldForm.revision,1,undefined,2));
  await assert.rejects(mixed.control(oldForm.revision,-3,"ignored",2),/未确认/);
  await mixed.control(oldForm.revision,-3,"another plan",2);
  const remaining=await mixed.view();
  assert.deepEqual(remaining.customAnswered,[2]);
  await assert.rejects(mixed.control(oldForm.revision,-3,"stale",1));
  await assert.rejects(mixed.control(remaining.revision,-3,"overwrite",2));
  await assert.rejects(mixed.control(remaining.revision,-2));
  await mixed.control(remaining.revision,-3,"default to first");
  assert.deepEqual(answeredGroups,[2,1]);
  mixed.close();
  const reconnect=new NativeCursor(agent.info,write,history);
  const full=await reconnect.view();
  assert.ok(full.submit && !full.selected?.length);
  await reconnect.control(full.revision,-2);
  form={...emptyForm,stamp:sha("mixed")};
  await reconnect.control((await reconnect.view()).revision,-3,"custom",1);
  await reconnect.control((await reconnect.view()).revision,6);
  assert.ok((await reconnect.view()).submit);
  await reconnect.control((await reconnect.view()).revision,-2);
  reconnect.close();
  f={...f,minimized:true,stamp:sha("minimized")};
  const hidden=await agent.view();
  assert.ok(hidden.readOnly && hidden.minimized);
  await assert.rejects(agent.send(hidden.revision,"no",{}));
  await agent.control(hidden.revision,-5);
  const list=await agent.sessions();
  assert.ok(list.some(t=>t.key==="history:old"));
  await agent.switch((await agent.view()).revision,"history:old");
  const record=await agent.view();
  assert.ok(record.readOnly);
  assert.equal(record.text,transcript.text);
  await assert.rejects(agent.control(record.revision,0));
  await assert.rejects(agent.send(record.revision,"no",{}));
  await agent.switch(record.revision,"live");
  const current=await agent.view();
  assert.equal(current.title,"active");
  const running=agent.send(current.revision,"message",{});
  await new Promise(resolve=>setImmediate(resolve));
  await agent.control((await agent.view()).revision,-1);
  assert.match((await running).text,/已停止/);
  assert.deepEqual(actions.slice(4),["restore","send","stop"]);
  assert.equal((await agent.view()).busy,false);
  agent.close();

  // Hold a poll open while the native stop action restores the preceding turn.
  let reads=0;
  let release!:()=>void, notify!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const reading=new Promise<void>(resolve=>{notify=resolve;});
  const returned:Array<string|undefined>=[];
  const delayed:CursorCall=async (...args)=>{
    if (args[0]==="send") returned.push(args[4]);
    if (args[0]==="read" && f.busy && ++reads===3) {
      notify();
      await held;
    }
    if (args[0]==="stop") f={...f,prompt:"earlier",text:"old result"};
    return call(...args);
  };
  const last:Task={target:agent.info.target,session:"other",title:"active",status:"stopped",
    prompt:"foreign draft",text:"",at:Date.now(),id:"original"};
  const next=new NativeCursor(agent.info,delayed,history,()=>last);
  const active=next.send((await next.view()).revision,"cancel me",{});
  await new Promise(resolve=>setImmediate(resolve));
  const revision=(await next.view()).revision;
  await reading;
  await next.control(revision,-1);
  release();
  const stopped=await active;
  assert.equal(stopped.metadata?.status,"delivered");
  assert.equal(stopped.metadata?.stopped,true);
  assert.equal(stopped.text.trim(),"任务已停止。");
  last.session="liveTab";
  last.prompt="cancel me";
  const resend=next.send((await next.view()).revision,"after stop",{});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(returned,[undefined,"cancel me"]);
  f={...f,tab:"archive",prompt:"",text:"live reply"};
  assert.equal((await next.view()).text,"live reply");
  await next.control((await next.view()).revision,-1);
  assert.match((await resend).text,/已停止/);
  last.at=Date.now()-600001;
  f={...f,tab:"active"};
  const expired=next.send((await next.view()).revision,"fresh task",{});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(returned,[undefined,"cancel me",undefined]);
  await next.control((await next.view()).revision,-1);
  await expired;
  next.close();
  console.log("mobile: Cursor native card, delayed controls, freeform, stop, restore and history passed");
}
