import type { AgentProgressEvent, BridgeResponse } from "../types";
import { TextSecurityGuard } from "../security/TextSecurityGuard";

export type TaskStatus = "queued" | "tracking" | "running" | "done" | "question" | "stopped" | "failed" | "interrupted";
const clean = (s: string) => TextSecurityGuard.sanitizeOutbound(s);

// Desktop completion can precede the last public message on disk. This grace
// period only applies once an identified turn is idle, never to a running task.
export const replyGraceMs = 9000;
export const awaitingReply = (agent: "Cursor" | "Codex") => agent + " 已接收，正在同步回复…";
export function missingReply(agent: "Cursor" | "Codex", ended = true) {
  return agent + " 已接收这条消息。" + (ended ? "本轮已结束，尚未同步到回复。" : "尚未确认执行结果。") + "请勿重复发送。";
}

export function previewText(event: AgentProgressEvent) {
  return clean((event.display || event.content || event.text).trim());
}

export function finalDisplay(event: AgentProgressEvent | undefined, reply: string) {
  if (!event) return reply;
  const prior = previewText(event).slice(-120000);
  if (!prior || reply.startsWith(prior)) return reply;
  // A transient receipt is replaced by the final answer in a streaming IM bubble.
  if (!event.content && (prior === awaitingReply("Cursor") || prior === awaitingReply("Codex"))) return reply;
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

// Only the adapter knows whether a question is actionable. Reply text can
// contain arbitrary instructions, punctuation and even quoted error messages.
export function resultStatus(_text: string, meta?: BridgeResponse["metadata"]): TaskStatus {
  if (meta?.stopped === true) return "stopped";
  switch (meta?.status) {
    case "queued": case "failed": case "tracking": case "running":
    case "question": case "stopped": case "interrupted": return meta.status;
    case undefined: case "done": case "delivered": return "done";
    default: return "interrupted";
  }
}

export type ViewState = "idle" | "readonly" | "running" | "question" | "stopped" | "failed" | "done";

export function viewState(view: { readOnly?: boolean; question: string; codexApproval?: boolean; busy: boolean; text: string;
  stopped?: boolean; failed?: boolean }): ViewState {
  if (view.readOnly) return "readonly";
  if (view.codexApproval || view.question.trim()) return "question";
  if (view.busy) return "running";
  if (view.failed) return "failed";
  if (view.stopped) return "stopped";
  return view.text.trim() ? "done" : "idle";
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
    let reply = clean(response.text).trim() || this.lastContent;
    let status = resultStatus(reply, response.metadata);
    if (!reply && status === "done") {
      // A progress label is not a final answer or a delivery receipt.
      status = "interrupted";
      reply = response.metadata?.turnId || response.metadata?.status === "delivered"
        ? "客户端已接收，尚未同步到回复。请勿重复发送。"
        : "尚未确认客户端已接收，请勿重复发送。";
    }
    reply ||= this.rendered || "任务已结束。";
    const text = completeSnapshot || status === "queued" ? reply : finalDisplay(this.latest, reply);
    return { status, text: text.slice(-160000), reply };
  }

  fail(error: unknown) {
    return this.finish({ text: error instanceof Error ? error.message : "转发失败", metadata: { status: "failed" } });
  }
}
