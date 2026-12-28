import { once } from "node:events";
import { existsSync, linkSync, rmSync, writeFileSync } from "node:fs";
import { connect, isIPv4, Socket } from "node:net";
import { join } from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { relayConfig, type Relay } from "./relay";
import { MobileStore, name, sha } from "./store";

const pin = z.string().regex(/^[a-f0-9]{64}$/);
export interface Invitation { host: string; port: number; serverPin: string; token: string }
type Identity = Awaited<ReturnType<MobileStore["identity"]>>;

export function parseInvitation(text: string): Invitation {
  const match = /^courier:\/\/join\/([0-9.]{7,15}):([1-9][0-9]{0,4})\/([a-f0-9]{64})\/([a-f0-9]{64})$/.exec(text.trim());
  if (!match || !isIPv4(match[1]!) || Number(match[2]) > 65535 ||
    /^(0|127|169\.254)\./.test(match[1]!) || Number(match[1]!.split(".")[0]) >= 224)
    throw new Error("无效的 Courier 邀请链接。");
  return {host:match[1]!, port:Number(match[2]), serverPin:match[3]!, token:match[4]!};
}

// Both devices compute the comparison code locally from the pinned identities.
// Neither the desktop key nor the verification code is part of the link.
export function comparisonCode(token: string, owner: string, pc: string) {
  return String(parseInt(sha(["courier-invite-v1", token, owner, pc].join("|")).slice(0, 8), 16) % 100000000).padStart(8, "0");
}

const response = z.object({
  status:z.string(), owner:pin.optional(), relay:relayConfig.optional(), seconds:z.number().int().min(0).max(300).optional()
});

export async function inviteRpc(addr: Omit<Invitation,"token">, identity: Identity, request: object) {
  const socket = connect({host:addr.host, port:addr.port, family:4});
  let tls: TLSSocket | undefined;
  const timeout = setTimeout(() => (tls ?? socket).destroy(new Error("timeout")), 9500);
  try {
    await once(socket,"connect");
    await readChallenge(socket);
    const header = Buffer.alloc(49);
    header[0] = 73; // I: upgrade to the invitation TLS endpoint on the existing relay port.
    socket.write(header);
    tls = tlsConnect({ socket, servername:"invite.courier.local", cert:identity.cert, key:identity.key,
      minVersion:"TLSv1.2", rejectUnauthorized:false });
    await once(tls, "secureConnect");
    const cert = tls.getPeerCertificate();
    // This is a private self-signed endpoint pinned in the out-of-band link.
    if (sha(cert.raw) !== addr.serverPin || !(Date.parse(cert.valid_from) <= Date.now() && Date.now() < Date.parse(cert.valid_to)))
      throw new Error("中转证书不匹配。");
    tls.write(JSON.stringify(request) + "\n");
    let data = "";
    for await (const chunk of tls) {
      data += chunk.toString("utf8");
      if (data.length > 4096) throw new Error("response limit");
      if (data.includes("\n")) return JSON.parse(data.split("\n")[0]!) as unknown;
    }
    throw new Error("empty reply");
  } catch (error) {
    if (error instanceof Error && error.message === "中转证书不匹配。") throw error;
    throw new Error("无法连接邀请服务，请检查中转地址和网络。");
  } finally {
    clearTimeout(timeout);
    tls?.destroy();
    socket.destroy();
  }
}

async function readChallenge(socket: Socket) {
  while (!socket.read(32)) {
    if (socket.readableEnded || socket.destroyed) throw new Error("closed");
    await once(socket,"readable");
  }
}

function install(store: MobileStore, owner: string, relay: Relay) {
  const file = join(store.dir, "relay.json");
  const tmp = join(store.dir, ".invite-" + relay.route);
  const enabled = join(store.dir, "enabled");
  let installed = false;
  let activated = false;
  store.db.exec("BEGIN IMMEDIATE");
  try {
    writeFileSync(tmp, JSON.stringify(relay), { mode:0o600, flag:"wx" });
    linkSync(tmp, file); // atomic, never replace an existing machine's route
    installed = true;
    store.db.prepare("INSERT OR IGNORE INTO devices VALUES (?,?,?)").run(owner,"Courier 手机",Date.now());
    if (!existsSync(enabled)) {
      writeFileSync(enabled, "enabled", {mode:0o600,flag:"wx"});
      activated = true;
    }
    store.db.exec("COMMIT");
  } catch {
    store.db.exec("ROLLBACK");
    if (activated) rmSync(enabled,{force:true});
    if (installed) rmSync(file,{force:true});
    throw new Error("未能保存邀请。请检查现有中转配置及目录写入权限。");
  } finally { rmSync(tmp,{force:true}); }
}

export async function joinInvitation(store: MobileStore, link: Invitation, ask: (until: number) => Promise<string>,
    waiting: () => void) {
  if (existsSync(join(store.dir, "relay.json"))) throw new Error("这台电脑已有中转配置，已保留原线路。");
  const identity = await store.identity();
  const call = async (op: string) => response.parse(await inviteRpc(link,identity,{op,token:link.token,name}));
  const claim = await call("claim");
  if (claim.status !== "claimed" || !claim.owner) throw new Error("邀请无效、已被使用或已过期。");
  const until = Date.now() + (claim.seconds ?? 300) * 1000;
  // Only retry requests bound to the already claimed computer certificate.
  async function poll(op: "ready" | "collect" | "done") {
    const end = Math.min(until, Date.now() + (op === "done" ? 5000 : 30000));
    for (;;) {
      try { return await call(op); }
      catch (error) {
        if (Date.now() >= end || !(error instanceof Error) || !error.message.startsWith("无法连接")) throw error;
        await delay(1500);
      }
    }
  }
  let saved = false;
  try {
    const input = (await ask(until)).trim();
    if (input !== comparisonCode(link.token, claim.owner, identity.pin)) throw new Error("核对码不匹配，未授权这台手机。");
    let result = await poll("ready");
    waiting();
    while (result.status === "pending" && Date.now() < until) {
      await delay(1200);
      result = await poll("collect");
    }
    const route = result.relay;
    if (result.status !== "approved" || !route) throw new Error("手机已取消或邀请过期。");
    if (route.host !== link.host || route.port !== link.port) throw new Error("中转地址与邀请不一致。");
    install(store,claim.owner,route);
    saved = true;
    await poll("done").catch(() => {});
  } finally {
    if (!saved) await call("cancel").catch(() => {});
  }
}
