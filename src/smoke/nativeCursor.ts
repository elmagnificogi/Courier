import { strict as assert } from "node:assert";
import { NativeCursor } from "../mobile/nativeCursor";
import { CursorHistory, readTranscript } from "../mobile/cursorHistory";
import { CursorDesktopRequired, CursorNotSubmitted, type CursorCall, type CursorFrame } from "../mobile/cursorUIA";
import { sha, type Task } from "../mobile/store";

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
  const first:CursorFrame={...empty,stamp:sha("first"),prompt:"你好",messageKey:"row-1",busy:true};
  const renamed:CursorFrame={...first,tab:"General greeting",tabId:"tab",editorKey:"other-input",
    tabs:[{key:"session",title:"General greeting",selected:true}],text:"你好。有什么我可以帮你的？",busy:false};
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
    });
    const result=await agent.send((await agent.view()).revision,"你好",{},key=>selected.push(key));
    assert.equal(sends,1);
    assert.equal(result.metadata?.status,scenario==="unrelated"?"interrupted":"delivered");
    assert.deepEqual(selected,scenario==="first"?["session"]:[]);
    if(scenario!=="unrelated")assert.equal(result.text,renamed.text);
    else assert.ok(!result.text.includes("foreign"));
    agent.close();
  }));
}

async function testCursorReceipt() {
  await Promise.all(["late", "empty", "cleared", "steps"].map(async scenario => {
    const history = new CursorHistory("demo - Cursor");
    let sends = 0, reads = 0;
    let frame: CursorFrame = {
      stamp: sha("start"), tab: "A", tabId: "tab-A", tabs: [{ key:"a", title:"A", selected:true }],
      prompt:"prior", text:"old", question:"", choices:[], selected:[], busy:false, stop:false,
      submit:false, freeform:false, hint:"", available:true, minimized:false
    };
    history.list = async () => [{ id:"history-A", title:frame.tab, file:"", time:1 }];
    history.read = async () => ({
      turnId: sends ? "new" : "old", prompt:frame.prompt, at:Date.now(), ended:!frame.busy, failed:false,
      text: sends && scenario === "steps" ? "› 读取文件" : frame.text,
      ...(sends && scenario === "steps" ? { stepsOnly:true as const } : {})
    });
    const agent = new NativeCursor({target:"cursor:uia-test",title:"demo - Cursor",ide:"cursor"}, async op => {
      if (op === "send") sends++;
      if (sends && op === "read") {
        reads++;
        const busy = scenario === "cleared" && reads === 1;
        frame = { ...frame, stamp:sha(String(reads)), busy, prompt:"继续",
          text: (busy || ((scenario === "late" || scenario === "steps") && reads > 1)) ? "晚到的回复" : "" };
      }
      return frame;
    }, history);
    const events: string[] = [];
    const result = await agent.send((await agent.view()).revision,"继续",{
      onProgress: event => { events.push(event.display || event.text); }
    });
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

export async function testNativeCursor() {
  await Promise.all([testAgentDelivery(), testCursorBinding(), testCursorReceipt(), testLockedCursor()]);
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
  assert.deepEqual(transcript,{prompt:"test",text:"› 读取文件\n\ncomplete",at:4,ended:true,failed:false,turnId:transcript.turnId});
  assert.ok(transcript.turnId);
  const prefix = log.split("\n").slice(0,2).join("\n")+"\n";
  assert.equal(readTranscript(log.slice(prefix.length),5,Buffer.byteLength(prefix)).turnId,transcript.turnId);
  assert.notEqual(readTranscript(log+"\n"+log,6).turnId,transcript.turnId);
  const cancelled=JSON.stringify({type:"turn_ended",status:"error"});
  assert.deepEqual(readTranscript(log+"\n"+cancelled,4),transcript);
  assert.ok(readTranscript(log+"\n"+content("user","<user_query>next</user_query>")+"\n"+cancelled,5).failed);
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
    if(op==="reply")assert.equal(text,"Green");
    if(op==="submit")f={...f,busy:false,question:"",choices:[],selected:[],freeform:false,submit:false};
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
