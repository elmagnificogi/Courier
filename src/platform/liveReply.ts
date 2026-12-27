import { logger } from "../logger";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import type { AgentProgressEvent } from "../types";

/** One in-flight send and one replaceable snapshot. CDP keeps sampling while the IM server replies. */
export class ProgressPump {
  private pending: AgentProgressEvent | undefined;
  private sending: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private nextAt = 0;

  constructor(private readonly deliver: (event: AgentProgressEvent) => void | Promise<void>, private readonly interval = 1300) {}

  offer(event: AgentProgressEvent): void {
    this.pending = event;
    this.schedule();
  }

  private schedule(): void {
    if (this.timer || this.sending || !this.pending) return;
    const remaining = this.nextAt - Date.now();
    if (remaining > 0) {
      this.timer = setTimeout(() => { this.timer = undefined; this.schedule(); }, remaining);
      return;
    }
    const event = this.pending;
    this.pending = undefined;
    this.nextAt = Date.now() + this.interval;
    this.sending = Promise.resolve().then(() => this.deliver(event))
      .catch((error) => logger.warn({ error }, "IM progress delivery failed"))
      .finally(() => { this.sending = undefined; this.schedule(); });
  }

  async drain(): Promise<void> {
    while (this.sending || this.pending) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = undefined;
      this.nextAt = 0;
      this.schedule();
      await this.sending;
    }
  }
}

export function previewText(event: AgentProgressEvent): string {
  return TextSecurityGuard.sanitizeOutbound((event.display || event.content || event.text).trim());
}

export function finalDisplay(event: AgentProgressEvent | undefined, reply: string): string {
  if (event?.display && event.content && reply.startsWith(event.content)) {
    return previewText(event) + reply.slice(event.content.length);
  }
  return reply;
}

/** A rendered paragraph may be rewritten by Markdown or a completed tool header. */
export function textDelta(previous: string, current: string): string {
  if (!previous || current.startsWith(previous)) return current.slice(previous.length);
  const old = previous.split("\n\n");
  const parts = current.split("\n\n");
  let i = 0;
  while (i < old.length && old[i] === parts[i]) i++;
  let end = parts.length;
  let oldEnd = old.length;
  while (end > i && oldEnd > i && parts[end - 1] === old[oldEnd - 1]) {
    end--;
    oldEnd--;
  }
  return parts.slice(i, end).join("\n\n");
}

/** For transports without message editing, batch new lines and reserve a reply for the conclusion. */
export class TextProgress {
  private previous = "";
  private nextAt = 0;
  private count = 0;

  constructor(private readonly send: (text: string) => Promise<void>, private readonly max = Infinity) {}

  async update(event: AgentProgressEvent): Promise<void> {
    if (Date.now() < this.nextAt || this.count >= this.max) return;
    const text = previewText(event);
    const delta = textDelta(this.previous, text).trim();
    if (!delta) return;
    const preview = delta.length > 700 ? "…" + delta.slice(-700) : delta;
    this.nextAt = Date.now() + 10000;
    await this.send(preview);
    this.previous = text;
    this.count++;
  }
}
