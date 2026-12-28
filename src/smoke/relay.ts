import "./environment";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connect as tlsConnect } from "node:tls";
import { generate } from "selfsigned";
import WebSocket from "ws";
import { MobileStore, sha } from "../mobile/store";
import { readRelay, tunnel } from "../mobile/relay";
import { serveMobile } from "../mobile/server";

async function test() {
  const path = process.argv[2];
  assert.ok(path, "请提供专用测试路由的配置文件路径，不能与正在使用的电脑共用。");
  const route = readRelay(path)!;
  assert.ok(route);
  const root = mkdtempSync(join(tmpdir(),"courier-paths-"));
  const store = new MobileStore(root);
  const pc = await store.identity();
  const phone = await generate([{name:"commonName", value:"lab"}],{algorithm:"sha256"});
  const window = { target:"codex:test", title:"demo", ide:"codex" as const };
  const view = { target:window.target, title:window.title, session:"s", revision:sha("sample"),
    prompt:"", text:"", busy:false, stop:false, question:"", choices:[], submit:false };
  let calls = 0;
  const service = await serveMobile(store,"",0,async()=>[window],()=>({
    sessions:async()=>[],view:async()=>view,switch:async()=>"ok",control:async()=>{},
    send:async(_revision,prompt) => {
      calls++;
      await delay(400);
      return {text:prompt,metadata:{status:"delivered"}};
    }
  }));
  const sockets:WebSocket[]=[];
  const open = (path:Socket, since=0) => {
    const ws=new WebSocket("wss://courier.local/mobile/v1?since="+since, {
      handshakeTimeout:6000,createConnection:()=>tlsConnect({socket:path,ca:pc.cert,
        servername:"courier.local",cert:phone.cert,key:phone.private})
    });
    sockets.push(ws);
    const received:Array<{type:string;code?:string;seq?:number;task?:{status:string;text:string};routes?:unknown}>=[];
    let error:Error|undefined;
    ws.on("error",e=>{error=e;});
    ws.on("message",b=>received.push(JSON.parse(b.toString())));
    const get=async(type:string)=>{
      for(let i=0;i<400;i++){
        if(error)throw error;
        const at=received.findIndex(m=>m.type===type);
        if(at>=0)return received.splice(at,1)[0]!;
        await delay(20);
      }
      throw new Error("missing "+type);
    };
    return {ws,get,send:(msg:object)=>ws.send(JSON.stringify(msg))};
  };
  try {
    await service.paths.configure("",0,route);
    for(let i=0;i<150&&!service.paths.relayReady;i++)await delay(40);
    assert.ok(service.paths.relayReady);
    await assert.rejects(tunnel({...route,phoneKey:randomBytes(32).toString("hex")}));
    const start=Date.now();
    const first=open(await tunnel(route));
    await first.get("unpaired");
    console.log("relay: public path + TLS + unpaired handshake",Date.now()-start,"ms");
    const token=store.issue();
    first.send({type:"pair",token,label:"isolated"});
    const code=(await first.get("pending")).code!;
    assert.ok(store.approve(token,code));
    const ready=await first.get("ready");
    assert.ok(!JSON.stringify(ready).includes(route.pcKey));
    await first.get("view");
    const msg={type:"send",id:randomUUID(),target:view.target,revision:view.revision,text:"relay task"};
    first.send(msg);
    const receipt=await first.get("task");
    assert.equal(receipt.task?.status,"running");
    first.ws.terminate();
    await service.paths.configure("127.0.0.1",0,route);
    await delay(500);
    const direct=open(connect(service.paths.routes.port,"127.0.0.1"),receipt.seq);
    assert.equal(JSON.stringify((await direct.get("ready")).routes).includes(route.phoneKey),true);
    assert.equal((await direct.get("task")).task?.text,msg.text);
    direct.send(msg);
    const completed=await direct.get("task");
    assert.equal(completed.task?.status,"done");
    assert.equal(calls,1);
    await service.paths.configure("",0,route);
    const before=Date.now();
    const back=open(await tunnel(route));
    await back.get("ready");
    back.send({type:"ping"});
    await back.get("pong");
    console.log("relay: reconnect + authenticated ready + ping",Date.now()-before,"ms");
    back.send(msg);
    assert.equal((await back.get("task")).task?.status,"done");
    assert.equal(calls,1);
    console.log("relay: wrong key rejected, pairing, both paths, delta and no duplicate execution passed");
  } finally {
    for (const ws of sockets)ws.terminate();
    service.close();
    store.db.close();
    rmSync(root,{recursive:true,force:true});
  }
}
void test().catch(error=>{ console.error(error.message); process.exitCode=1; });
