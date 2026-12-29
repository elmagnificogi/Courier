import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { TextSecurityGuard } from "../security/TextSecurityGuard";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const rollout = /^\d{4}\/\d{2}\/\d{2}\/rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([a-f0-9-]+)\.jsonl$/i;

// A legacy rollout can have a task_complete but no agent_message event.
// Only read the explicitly public final answer for a completed turn already
// returned by Codex. Never use a path supplied by the phone or search by prompt.
export async function legacyAnswers(thread: { id: string; path?: string | null },
  ids: string[]): Promise<Map<string, string>> {
  const answers = new Map<string, string>();
  const wanted = new Set(ids.filter(id => uuid.test(id)));
  const file = thread.path;
  if (!wanted.size || !file || !isAbsolute(file) || !uuid.test(thread.id)) return answers;
  const root = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
  const name = relative(root, file);
  if (rollout.exec(name.split(sep).join("/"))?.[1] !== thread.id) return answers;
  try {
    if (relative(await realpath(root), await realpath(file)) !== name) return answers;
    const handle = await open(file, "r");
    try {
      const info = await handle.stat();
      if (!info.isFile() || !info.size) return answers;
      const header = Buffer.alloc(Math.min(info.size, 256 * 1024));
      const head = await handle.read(header, 0, header.length, 0);
      const lf = header.subarray(0, head.bytesRead).indexOf(10);
      if (lf < 0) return answers;
      const meta = JSON.parse(header.toString("utf8", 0, lf));
      if (meta?.type !== "session_meta" || meta.payload?.id !== thread.id) return answers;

      // Only inspect the tail, irrespective of how many years of history the
      // file contains. Skip a cut first line or a still-incomplete last line.
      const length = Math.min(info.size, 4 * 1024 * 1024);
      const start = info.size - length;
      const tail = Buffer.alloc(length);
      const { bytesRead } = await handle.read(tail, 0, length, start);
      if (bytesRead !== length) return answers;
      let end = length;
      while (end > 0 && wanted.size) {
        const prev = tail.lastIndexOf(10, end - 1);
        if (prev < 0 && start > 0) break;
        const line = tail.subarray(prev + 1, end);
        end = prev;
        if (!line.includes('"task_complete"') || !line.includes('"last_agent_message"')) continue;
        try {
          const row = JSON.parse(line.toString("utf8"));
          const event = row?.payload;
          if (row?.type !== "event_msg" || event?.type !== "task_complete" || !wanted.delete(event.turn_id)) continue;
          if (typeof event.last_agent_message === "string" && event.last_agent_message.trim()) {
            answers.set(event.turn_id, TextSecurityGuard.sanitizeOutbound(event.last_agent_message.trim()).slice(-160000));
          }
        } catch { /* A partial record is not an answer. */ }
      }
    } finally { await handle.close(); }
  } catch { /* File moved, unavailable, or from another format. Keep the normal receipt. */ }
  return answers;
}
