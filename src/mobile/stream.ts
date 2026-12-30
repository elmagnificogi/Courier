import { createHash } from "node:crypto";

const digest = (s:string) => createHash("sha256").update(s).digest("hex");

type Frame = { id?: string; target: string; session: string; turnId?: string; text: string };

// Scope and body digests travel inside the authenticated TLS handshake.
export function frameScope(parts: string[]) {
  return digest(parts.map(s=>s.length+":"+s).join(""));
}
export class TextStream {
  private frames = new Map<string, { serial: number; text: string }>();
  private serial = 0;
  private readonly bases = new Map<string,{length:number;hash:string}>();

  constructor(header?: string | string[]) {
    if (typeof header !== "string" || header.length > 1200) return;
    for (const item of header.split(",").slice(0,8)) {
      const match = /^([0-9a-f]{64}):([1-9]\d{2,5}):([0-9a-f]{64})$/.exec(item);
      if (match && Number(match[2]) >= 128) this.bases.set(match[1]!,{length:Number(match[2]),hash:match[3]!});
    }
  }

  reset(target: string, session: string) {
    this.bases.clear();
    for (const key of this.frames.keys()) {
      const [, , window, chat] = JSON.parse(key);
      if (window === target && chat === session) this.frames.delete(key);
    }
  }

  encode(event: object): object {
    const msg = event as { type?: string; replay?: boolean; view?: Frame; task?: Frame };
    if ((msg.replay && !this.bases.size) || (msg.type !== "task" && msg.type !== "view")) return event;
    const row = msg.type === "view" ? msg.view : msg.task;
    if (!row || typeof row.text !== "string") return event;
    const key = JSON.stringify([msg.type, row.id, row.target, row.session, row.turnId]);
    const prior = this.frames.get(key);
    this.frames.delete(key);
    const serial = ++this.serial;
    if (row.text.length >= 128) {
      if (this.frames.size >= 24) this.frames.delete(this.frames.keys().next().value!);
      this.frames.set(key, { serial, text: row.text });
    }
    if (this.bases.size) {
      const scope = frameScope([msg.type,row.id ?? "",row.target,row.session,row.turnId ?? ""]);
      const base = this.bases.get(scope);
      this.bases.delete(scope);
      if (!prior && base && row.text.length >= base.length && digest(row.text.slice(0,base.length)) === base.hash)
        return {...msg,frame:serial,resumed:base.hash,[msg.type]:{...row,text:row.text.slice(base.length)}};
    }
    if (!prior || !row.text.startsWith(prior.text)) return { ...msg, frame: serial };
    return { ...msg, frame: serial, base: prior.serial, [msg.type]: { ...row, text: row.text.slice(prior.text.length) } };
  }
}
