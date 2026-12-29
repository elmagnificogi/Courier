type Frame = { id?: string; target: string; session: string; turnId?: string; text: string };

// One ordered WebSocket, one dictionary. Never splice text across a reconnect,
// session or turn. Keep replay self-contained and bound per-phone memory.
export class TextStream {
  private frames = new Map<string, { serial: number; text: string }>();
  private serial = 0;

  encode(event: object): object {
    const msg = event as { type?: string; replay?: boolean; view?: Frame; task?: Frame };
    if (msg.replay || (msg.type !== "task" && msg.type !== "view")) return event;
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
    if (!prior || !row.text.startsWith(prior.text)) return { ...msg, frame: serial };
    return { ...msg, frame: serial, base: prior.serial, [msg.type]: { ...row, text: row.text.slice(prior.text.length) } };
  }
}
