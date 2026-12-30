import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Duplex, Readable, Writable } from "node:stream";
import type { Socket } from "node:net";
import { WebSocket } from "ws";
import { version } from "../../package.json";

// The proxy carries the WebSocket handshake, not newline-delimited JSON.
// Use the current account's local socket only. No HTTP listener or remote URL.
class ControlClient {
  private next = 0;
  private pending = new Map<number, (value?: unknown) => void>();
  private socket: WebSocket;
  readonly initialized: Promise<void>;
  private closed = false;

  constructor(exe: string, env: NodeJS.ProcessEnv, path: string, onClose: () => void) {
    const child = spawn(exe, ["app-server", "proxy", "--sock", path], { env, windowsHide: true });
    child.stderr.resume();
    const stream = Duplex.from({ readable: Readable.toWeb(child.stdout), writable: Writable.toWeb(child.stdin) });
    const ws = this.socket = new WebSocket("ws://localhost/", {
      createConnection: () => stream as Socket,
      perMessageDeflate: false, handshakeTimeout: 1800, maxPayload: 4 * 1024 * 1024
    });
    const lost = () => {
      if (this.closed) return;
      this.closed = true;
      onClose();
      for (const reject of this.pending.values()) reject();
      ws.terminate();
      stream.destroy();
      child.kill();
    };
    child.once("exit", lost).on("error", lost);
    stream.on("error", lost);
    ws.on("error", lost).once("close", lost);
    ws.on("message", raw => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.method) return; // Never handle approvals or other clients' requests.
        this.pending.get(msg.id)?.(msg.error ? undefined : msg.result);
      } catch { lost(); }
    });
    this.initialized = new Promise<void>((resolve, reject) => {
      ws.once("close", () => reject(new Error("Codex 共享服务未连接。")));
      ws.once("open", () => {
        this.call("initialize", { clientInfo: { name: "courier_mobile", version },
          capabilities: { experimentalApi: true } }).then(() => {
          ws.send(JSON.stringify({ method: "initialized", params: {} }));
          resolve();
        }).catch(reject);
      });
    }).catch(error => { lost(); throw error; });
  }

  call<T>(method: string, params: object): Promise<T> {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      if (this.closed || this.socket.readyState !== WebSocket.OPEN) return reject(new Error("Codex 连接已断开。"));
      const timeout = setTimeout(() => this.pending.get(id)?.(), method === "turn/steer" ? 12000 : 2000);
      this.pending.set(id, result => {
        this.pending.delete(id);
        clearTimeout(timeout);
        if (result === undefined) reject(new Error("Codex 未确认请求。"));
        else resolve(result as T);
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() { this.socket.terminate(); }
}

// A turn read from history can be owned by another process. Only the server
// that reports this exact turn as loaded AND active is eligible for steering.
export class SharedCodex {
  private client: ControlClient | undefined;
  private retryAt = 0;
  private closed = false;
  constructor(private readonly exe: string, private readonly env: () => NodeJS.ProcessEnv) {}

  private async connect() {
    if (this.closed || Date.now() < this.retryAt) return;
    if (!this.client) {
      const home = process.env.CODEX_HOME || join(homedir(), ".codex");
      const dir = join(home, "app-server-control");
      // Windows AF_UNIX endpoints are reparse points, so existsSync can be false.
      const entries = await readdir(dir).catch((): string[] => []);
      if (this.closed) return;
      if (!entries.includes("app-server-control.sock")) return;
      if (!this.client) {
        this.client = new ControlClient(this.exe, this.env(), join(dir, "app-server-control.sock"), () => {
          this.client = undefined;
          this.retryAt = Date.now() + 10000;
        });
      }
    }
    const client = this.client;
    await client.initialized;
    return client;
  }

  private async active(session: string, turn: string) {
    if (!session || !turn) return;
    const client = await this.connect();
    if (!client) return;
    const {thread} = await client.call<{thread: {id: string; status: {type: string; activeFlags?: string[]}}}>(
      "thread/read", { threadId: session, includeTurns: false });
    if (thread.id !== session || thread.status.type !== "active" || thread.status.activeFlags?.length !== 0) return;
    const {data} = await client.call<{data: {id: string; status: string}[]}>("thread/turns/list",
      { threadId: session, limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
    if (data[0]?.id === turn && data[0].status === "inProgress") return client;
  }

  async canSteer(session: string, turn: string) {
    return !!await this.active(session, turn).catch(() => undefined);
  }

  async steer(session: string, turn: string, text: string, id: string, permitted: () => boolean, beforeSend?: () => void) {
    const client = await this.active(session, turn).catch(() => undefined);
    if (!client || !permitted()) throw new Error("会话已变化或共享服务不可用，未追加。");
    beforeSend?.();
    // A timeout is ambiguous. Never retry, queue, resume, or start a different turn.
    const reply = await client.call<{turnId: string}>("turn/steer", {
      threadId: session, expectedTurnId: turn, clientUserMessageId: id,
      input: [{ type: "text", text, text_elements: [] }]
    }).catch(() => undefined);
    if (reply?.turnId !== turn) throw new Error("未确认 Codex 收到追加指令，请先核对原任务。");
  }

  close() {
    this.closed = true;
    this.client?.close();
  }
}
