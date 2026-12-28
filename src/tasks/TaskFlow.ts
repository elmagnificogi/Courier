import type { AgentProgressEvent, BridgeResponse } from "../types";
import { TextSecurityGuard } from "../security/TextSecurityGuard";

export type TaskStatus = "queued" | "tracking" | "running" | "done" | "question" | "stopped" | "failed" | "interrupted";
const clean = (s: string) => TextSecurityGuard.sanitizeOutbound(s);

export function previewText(event: AgentProgressEvent) {
  return clean((event.display || event.content || event.text).trim());
}

export function finalDisplay(event: AgentProgressEvent | undefined, reply: string) {
  if (!event) return reply;
  const prior = previewText(event).slice(-120000);
  if (!prior || reply.startsWith(prior)) return reply;
  if (event.display && event.content && reply.startsWith(event.content)) {
    return prior + reply.slice(event.content.length);
  }
  const withoutSteps = prior.replace(/^› .*$/gm, "").replace(/\s+/g, "");
  if (prior.endsWith(reply) || withoutSteps === reply.replace(/\s+/g, "")) return prior;
  // The client corrected a partial answer. Retain the activity prefix, but
  // do not concatenate the superseded draft with the corrected answer.
  if (event.content && prior.endsWith(event.content)) return prior.slice(0, -event.content.length) + reply;
  return prior + "\n\n" + reply;
}

export function resultStatus(text: string, meta?: BridgeResponse["metadata"]): TaskStatus {
  if (meta?.status === "queued" || meta?.status === "failed" || meta?.status === "tracking" ||
      meta?.status === "question" || meta?.status === "interrupted") return meta.status;
  if (meta?.stopped || meta?.status === "stopped" || /任务已停止/.test(text)) return "stopped";
  if ((meta?.status && meta.status !== "delivered" && meta.status !== "done") || text.includes("已到等待上限")) return "interrupted";
  return /[?？]\s*$/.test(text) ? "question" : "done";
}

// A single timeline per request. The IM transport can stream display while
// sending only the conclusion when it falls back to plain text.
export class TaskFlow {
  readonly startedAt = Date.now();
  private latest?: AgentProgressEvent;
  private terminal = false;
  private lastContent = "";
  private rendered = "";

  progress(raw: AgentProgressEvent) {
    if (this.terminal) return;
    const event: AgentProgressEvent = { phase: raw.phase, text: clean(raw.text) };
    if (raw.content) event.content = clean(raw.content);
    if (raw.display) event.display = clean(raw.display);
    const text = previewText(event).slice(-120000);
    if (!text || (text === this.rendered && event.content === this.latest?.content && event.phase === this.latest?.phase)) return;
    this.latest = event;
    this.rendered = text;
    if (event.content) this.lastContent = event.content;
    return { status: "running" as const, event, text };
  }

  finish(response: BridgeResponse, completeSnapshot = false) {
    this.terminal = true;
    const reply = clean(response.text).trim() || this.lastContent || this.rendered || "本轮未捕获到正文。";
    const status = resultStatus(reply, response.metadata);
    const text = completeSnapshot || status === "queued" ? reply : finalDisplay(this.latest, reply);
    return { status, text: text.slice(-160000), reply };
  }

  fail(error: unknown) {
    return this.finish({ text: error instanceof Error ? error.message : "转发失败", metadata: { status: "failed" } });
  }
}
