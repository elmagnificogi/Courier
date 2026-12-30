import { createHash } from "node:crypto";
import type { Task } from "./store";
import { TextSecurityGuard } from "../security/TextSecurityGuard";

export interface ConversationRow {
  bodyStamp?: string;
  images?: string[];
  steers?: string[];
  steerOffsets?: number[];
  id: string;
  at: number;
  finishedAt: number;
  prompt: string;
  steps: string;
  text: string;
}
export interface ConversationPage {
  source: "codex" | "cursor" | "tasks";
  rows: ConversationRow[];
  next: string;
}

export function timestamp(value: unknown): number {
  const n = typeof value === "string" ? Date.parse(value) : Number(value);
  return n > 0 && Number.isFinite(n) ? Math.floor(n < 1e11 ? n * 1000 : n) : 0;
}

export function historyRow(id: string, at: number, prompt: string, text: string, steps?: string, finishedAt = 0): ConversationRow {
  if (steps === undefined) {
    const blocks = text.split("\n\n");
    const last = blocks.map(item => item.startsWith("› ")).lastIndexOf(true);
    steps = blocks.slice(0, last + 1).join("\n\n");
    text = blocks.slice(last + 1).join("\n\n");
  }
  const clean = (s: string, limit: number) => {
    const safe = TextSecurityGuard.sanitizeOutbound(s);
    return safe.length > limit ? "…（内容过长，仅显示末段）\n" + safe.slice(-limit) : safe;
  };
  const row = { id, at, finishedAt, prompt: clean(prompt, 16000), text: clean(text, 96000), steps: clean(steps, 24000) };
  if (steps.length <= 24000 && text.length <= 96000) return row;
  // Long rows and the live view have different display limits. Verify the
  // same sanitized live span, including portions omitted from the history UI.
  const body = TextSecurityGuard.sanitizeOutbound([steps,text].filter(Boolean).join("\n\n")).slice(-120000);
  return { ...row, bodyStamp:createHash("sha256").update(body.replace(/\r\n/g,"\n").trim()).digest("hex") };
}

export function taskHistory(tasks: Task[], target: string, session: string, cursor: string): ConversationPage {
  // An unnamed CDP tab cannot reliably distinguish different chats.
  const list = session ? tasks.filter(t => t.target === target && t.session === session).reverse() : [];
  const start = cursor ? list.findIndex(t => t.id === cursor) + 1 : 0;
  if (cursor && !start) throw new Error("历史记录已变化，请刷新。");
  const batch = list.slice(start, start + 6);
  return { source: "tasks", rows: batch.map(t => ({
    ...historyRow(t.id, t.startedAt ?? t.at, t.prompt, t.text.slice(t.finalStart ?? 0),
      t.finalStart == null ? undefined : t.text.slice(0,t.finalStart).trimEnd(), t.at), ...(t.images ? { images: t.images } : {}),
    ...(t.steers?.length ? { steers: t.steers, steerOffsets: t.steerOffsets ?? [] } : {}) })),
    next: start + batch.length < list.length ? batch.at(-1)!.id : "" };
}
