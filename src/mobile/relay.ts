import { once } from "node:events";
import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { connect, createServer, isIPv4, Server, Socket } from "node:net";
import { z } from "zod";
import { logger } from "../logger";

const key = z.string().regex(/^[a-f0-9]{64}$/);
export const relayConfig = z.object({
  host: z.string().refine(isIPv4), port: z.number().int().positive().max(65535),
  route: z.string().regex(/^[a-f0-9]{32}$/), pcKey: key, phoneKey: key
}).strict();
export type Relay = z.infer<typeof relayConfig>;

export function readRelay(path: string): Relay | undefined {
  if (!existsSync(path)) return;
  try { return relayConfig.parse(JSON.parse(readFileSync(path,"utf8"))); }
  catch { throw new Error("中转配置无效，请重新导入本机专用配置。"); }
}

// The PC admission key must never be sent to phones (including in QR codes).
export function forPhone(c?: Relay) {
  return c ? {host:c.host, port:c.port, route:c.route, phoneKey:c.phoneKey} : null;
}

export function proof(c: Relay, role: "H" | "C", challenge: Buffer) {
  const header = Buffer.concat([Buffer.from(role), Buffer.from(c.route, "hex")]);
  const secret = Buffer.from(role === "H" ? c.pcKey : c.phoneKey, "hex");
  return Buffer.concat([header, createHmac("sha256",secret).update(header).update(challenge).digest()]);
}

export async function tunnel(route:Relay) {
  const s = connect(route.port,route.host);
  s.setTimeout(8000,()=>s.destroy(new Error("relay timed out")));
  async function read(n:number): Promise<Buffer> {
    while (true) {
      const part = s.read(n);
      if (part) return part;
      if (s.readableEnded || s.destroyed) throw new Error("admission rejected");
      await once(s,"readable");
    }
  }
  try {
    s.write(proof(route,"C",await read(32)));
    if ((await read(1)).toString()!=="S") throw new Error("no host");
    s.setTimeout(0);
    return s;
  } catch(e) {s.destroy(); throw e;}
}

type Accept = (socket: Socket) => void;

// Two outbound sockets wait at the relay. Each match consumes one and starts
// another, leaving active TLS sessions independent of failed standby attempts.
export class RelayPool {
  private sockets = new Set<Socket>();
  private ready = new Set<Socket>();
  private timers = new Set<NodeJS.Timeout>();
  private closed = false;
  private warned = false;
  get online() { return this.ready.size > 0; }

  constructor(private config: Relay, private accept: Accept) {
    this.dial(0);
    this.dial(0);
  }

  private dial(failures: number) {
    if (this.closed) return;
    const socket = connect({ host:this.config.host, port:this.config.port, family:4 });
    this.sockets.add(socket);
    socket.setNoDelay();
    socket.setTimeout(7000);
    let state: "challenge" | "response" | "idle" | "paired" = "challenge";
    const timeout = () => socket.destroy();
    socket.on("timeout",timeout);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      this.sockets.delete(socket);
      this.ready.delete(socket);
      if (this.closed || state === "paired") return;
      if (!this.online && !this.warned) {
        this.warned = true;
        logger.warn("手机中转连接中断，正在重试，直连仍可使用");
      }
      const delay = Math.min(15000, 350 * 2 ** failures) + Math.random() * 300;
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        this.dial(Math.min(6,failures+1));
      },delay);
      this.timers.add(timer);
    });
    const read = () => {
      while (state !== "paired") {
        const part: Buffer | null = socket.read(state === "challenge" ? 32 : 1);
        if (!part) return;
        if (state === "challenge" && part.length === 32) {
          state = "response";
          socket.write(proof(this.config,"H",part));
        } else if (state === "response" && part[0] === 82) { // R: registered
          state = "idle";
          failures = 0;
          socket.setTimeout(22000);
          if (!this.ready.size) logger.info("手机中转已就绪");
          this.ready.add(socket);
          this.warned = false;
        } else if (state === "idle" && part[0] === 80) { // P: heartbeat
          socket.write("p");
        } else if (state === "idle" && part[0] === 83) { // S: begin opaque tunnel
          state = "paired";
          this.ready.delete(socket);
          socket.removeListener("readable",read);
          socket.removeListener("timeout",timeout);
          socket.setTimeout(0);
          socket.write("A");
          this.accept(socket);
          this.dial(0);
        } else {
          socket.destroy();
          return;
        }
      }
    };
    socket.on("readable", read);
  }
  close() {
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    for (const socket of this.sockets) socket.destroy();
    this.ready.clear();
  }
}

// The HTTPS server owns one agent registry. An address appearing/disappearing
// must not tear down the other transport or restart an in-flight IDE task.
export class MobilePaths {
  private direct: Server | undefined;
  private pool: RelayPool | undefined;
  private config: Relay | undefined;
  private peers = new Set<Socket>();
  private host = "";
  private port = 0;

  constructor(private accept: Accept, private changed: () => void) {}
  get routes() {
    return { host:this.host, port:this.port, relay:forPhone(this.config) };
  }
  get relayReady() { return this.pool?.online ?? false; }

  async configure(host: string, port: number, relay?: Relay) {
    if (JSON.stringify(this.config) !== JSON.stringify(relay)) {
      this.pool?.close();
      this.config = relay;
      this.pool = relay ? new RelayPool(relay, this.accept) : undefined;
      this.changed();
    }
    if (host === this.host && (!host || this.port === port)) return;
    this.closeDirect();
    if (host) {
      const direct = createServer(socket => {
        this.peers.add(socket);
        socket.once("close",() => this.peers.delete(socket));
        this.accept(socket);
      });
      direct.maxConnections = 32;
      await new Promise<void>((resolve,reject) => {
        direct.once("error",reject);
        direct.listen(port,host,() => {
          direct.off("error",reject);
          direct.on("error",() => this.closeDirect());
          resolve();
        });
      });
      this.direct = direct;
      this.host = host;
      const addr = direct.address();
      this.port = typeof addr === "object" && addr ? addr.port : port;
      logger.info({host,port:this.port},"Courier 手机直连已就绪");
    }
    this.changed();
  }
  private closeDirect() {
    this.direct?.close();
    this.direct = undefined;
    this.host = "";
    for (const peer of this.peers) peer.destroy();
  }
  close() {
    this.closeDirect();
    this.pool?.close();
  }
}
