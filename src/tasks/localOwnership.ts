import { createHash } from "node:crypto";
import type { BridgeResponse } from "../types";
import type { View } from "../mobile/desktop";

export function promptDigest(text: string) {
  return createHash("sha256").update(text.replace(/\r\n?/g, "\n").trim()).digest("hex");
}

export function queueBoundary(response: BridgeResponse, prompt: string) {
  return { since: Date.now(), after: String(response.metadata?.after ?? ""), digest: promptDigest(prompt) };
}

// An identical prompt on a desktop-owned thread has no unique receipt. Never
// let two transports concurrently submit and then claim the same turn.
const owners = new Set<string>();
export const localTasksActive = () => owners.size > 0;

export function claimLocalTask(view: Pick<View, "target" | "session">) {
  const key = view.target === "codex:local" ? view.session : view.target;
  if (key && owners.has(key)) throw new Error("另一个客户端正在操作此会话，请等当前任务结束。");
  if (key) owners.add(key);
  return () => { owners.delete(key); };
}
