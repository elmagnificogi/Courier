import { createHash } from "node:crypto";
import type { BridgeResponse } from "../types";
import type { View } from "../mobile/desktop";

export function promptDigest(text: string) {
  return createHash("sha256").update(text.replace(/\r\n?/g, "\n").trim()).digest("hex");
}

export function queueBoundary(response: BridgeResponse, prompt: string) {
  const meta = response.metadata;
  const since = Date.now();
  // A writer may close before its reply is readable. Reuse the read-only
  // follower, pinned by ID rather than searching for another identical prompt.
  const pin = meta?.status === "tracking" && typeof meta.turnId === "string" && meta.turnId
    ? { turn: meta.turnId, emptySince: since } : {};
  return { since, after: String(meta?.after ?? ""), digest: promptDigest(prompt), ...pin };
}

// An identical prompt on a desktop-owned thread has no unique receipt. Never
// let two transports concurrently submit and then claim the same turn.
const owners = new Set<string>();
export const localTasksActive = () => owners.size > 0;

export function claimLocalTask(view: Pick<View, "target" | "session">) {
  // Codex owns a thread, Cursor owns a window. IDs from different clients
  // must never collide even when the underlying session strings match.
  const thread = view.target === "codex:local";
  const key = thread ? view.session && JSON.stringify([view.target, view.session]) : view.target;
  if (key && owners.has(key)) throw new Error("另一个客户端正在操作此会话，请等当前任务结束。");
  if (key) owners.add(key);
  return () => { owners.delete(key); };
}
