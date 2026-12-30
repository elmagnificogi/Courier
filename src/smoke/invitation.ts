import "./environment";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connect } from "node:tls";
import WebSocket from "ws";
import { MobileStore } from "../mobile/store";
import { readRelay, tunnel } from "../mobile/relay";
import { serveMobile } from "../mobile/server";
import { comparisonCode, inviteRpc, joinInvitation, parseInvitation } from "../mobile/invitation";

async function main() {
  const binary = resolve(process.argv[2] ?? "relay/courier-relay");
  assert.ok(existsSync(binary), "请传入本地中转可执行文件路径");
  const tmp = mkdtempSync(join(tmpdir(),"courier-test-join-"));
  const mobile = new MobileStore(join(tmp,"phone"));
  const desktop = new MobileStore(join(tmp,"pc"));
  const outsider = new MobileStore(join(tmp,"other"));
  const phone = await mobile.identity();
  const pc = await desktop.identity();
  const other = await outsider.identity();
  const portCheck = createServer();
  portCheck.listen(0,"127.0.0.1");
  await once(portCheck,"listening");
  const address=portCheck.address();
  assert.ok(address && typeof address!=="string");
  const port=address.port;
  portCheck.close();
  await once(portCheck,"close");
  const serverPin=execFileSync(binary,["local-init",tmp,phone.pin], {encoding:"utf8",windowsHide:true}).trim();
  const relay=spawn(binary,["local",tmp,String(port)], {windowsHide:true,stdio:["ignore","ignore","pipe"]});
  let server: Awaited<ReturnType<typeof serveMobile>> | undefined;
  let ws: WebSocket | undefined;
  try {
    await once(relay.stderr,"data");
    const location={host:"127.0.0.1",port,serverPin};
    const rpc=async (op:string, token="", identity=phone) =>
      await inviteRpc(location,identity,{op,token,pc:pc.pin,host:location.host,port}) as Record<string,string>;
    assert.equal(comparisonCode("a".repeat(64),"b".repeat(64),"c".repeat(64)),"37875460");
    const uri="courier://join/192.0.2.10:443/"+serverPin+"/"+"a".repeat(64);
    assert.equal(parseInvitation(uri).port,443);
    for(const input of [uri+"?x",uri+"\" -e",uri.replace("192.0.2.10","127.0.0.1"),uri.replace("443/","65536/")])
      assert.throws(()=>parseInvitation(input));
    await assert.rejects(inviteRpc({...location,serverPin:other.pin},phone,{op:"create"}),/证书/);
    assert.equal((await rpc("create","",other)).status,"forbidden");
    const bad=(await rpc("create")).token!;
    await assert.rejects(joinInvitation(desktop,{...location,token:bad},async()=>"bad",()=>{}),/核对码/);
    assert.ok(!desktop.authorized(phone.pin));
    assert.equal((await rpc("poll",bad)).status,"invalid");
    const token=(await rpc("create")).token!;
    let approval:Promise<void> | undefined;
    await joinInvitation(desktop,{...location,token},async()=>{
      const claim=await rpc("poll",token);
      assert.equal(claim.pc,pc.pin);
      assert.equal((await rpc("approve",token)).status,"invalid");
      return comparisonCode(token,phone.pin,claim.pc!);
    },()=>{approval=(async()=>{
      assert.equal((await rpc("poll",token)).status,"ready");
      assert.equal((await rpc("approve",token,other)).status,"invalid");
      const result=await rpc("approve",token);
      assert.equal(result.status,"approved");
      assert.ok(!("pcKey" in result));
      assert.ok(!("relay" in result));
    })();});
    await approval;
    const cfg=readRelay(join(desktop.dir,"relay.json"));
    assert.ok(cfg && existsSync(join(desktop.dir,"enabled")));
    assert.ok(desktop.authorized(phone.pin) && !desktop.authorized(other.pin));
    assert.equal((await rpc("collect",token,pc)).status,"invalid");
    await assert.rejects(joinInvitation(outsider,{...location,token},async()=>"bad",()=>{}),/失效|无效/);
    await assert.rejects(joinInvitation(desktop,{...location,token},async()=>"bad",()=>{}),/已有中转/);
    // Optional transport checks borrow this temporary loopback route before
    // the invited desktop connects. Never depend on a production configuration.
    if (process.argv.includes("--with-relay")) {
      execFileSync(process.execPath, ["--import","tsx",resolve("src/smoke/relay.ts"),join(desktop.dir,"relay.json")],
        { windowsHide:true,stdio:"inherit",timeout:45000 });
    }
    server=await serveMobile(desktop,"",0,async()=>[]);
    await server.paths.configure("",0,cfg);
    for(let i=0;i<120 && !server.paths.relayReady;i++)await delay(40);
    assert.ok(server.paths.relayReady);
    const socket=await tunnel(cfg);
    ws=new WebSocket("wss://courier.local/mobile/v1",{handshakeTimeout:5000,createConnection:()=>
      connect({socket,servername:"courier.local",ca:pc.cert,cert:phone.cert,key:phone.key})});
    const [first]=await once(ws,"message");
    assert.equal(JSON.parse(String(first)).type,"ready");
    console.log("Invite: certificate pin, roles, code, approval, replay, route isolation and paired mobile TLS passed");
  } finally {
    ws?.terminate();
    server?.close();
    if (relay.exitCode==null){const closed=once(relay,"exit");relay.kill();await closed;}
    for (const store of [mobile,desktop,outsider]) store.db.close();
    rmSync(tmp,{recursive:true,force:true,maxRetries:4});
  }
}
void main().catch(e=>{console.error(e);process.exitCode=1;});
