import { z } from "zod";

export interface UsageWindow {
  bucket: "primary" | "secondary" | "plan" | "auto" | "autoComposer" | "api" | "other" | "grok" | "spacex";
  remaining: number;
  minutes?: number;
  resetsAt?: number;
}

// Only send numeric limits and known bucket names. The RPC reply also includes
// account identifiers, billing details and promotions that do not belong on the wire.
const windowSchema = z.object({
  usedPercent: z.number().min(0).max(100),
  windowDurationMins: z.number().int().positive().max(525600).nullish(),
  resetsAt: z.number().int().positive().max(9999999999).nullish()
});
const limits = z.object({ limitId: z.string().nullish(), primary: z.unknown(), secondary: z.unknown() });
const response = z.object({ rateLimits: z.unknown(), rateLimitsByLimitId: z.object({ codex: z.unknown() }).nullish() });

export function codexUsage(raw: unknown, now = Date.now()): UsageWindow[] {
  const data = response.safeParse(raw).data;
  const limit = limits.safeParse(data?.rateLimitsByLimitId?.codex ?? data?.rateLimits).data;
  if (!limit || (limit.limitId && limit.limitId !== "codex")) return [];
  const rows: UsageWindow[] = [];
  for (const bucket of ["primary", "secondary"] as const) {
    const w = windowSchema.safeParse(limit[bucket]).data;
    if (!w || (w.resetsAt && w.resetsAt * 1000 <= now)) continue;
    rows.push({ bucket, remaining: 100 - w.usedPercent,
      ...(w.windowDurationMins ? { minutes: w.windowDurationMins } : {}),
      ...(w.resetsAt ? { resetsAt: w.resetsAt * 1000 } : {}) });
  }
  return rows;
}

// Cursor can change the display titles independently of the client version.
// Keep only known names on the wire, including the current pair of model pools.
const cursorBuckets = new Map<string, UsageWindow["bucket"]>([
  ["auto", "auto"], ["auto + composer", "autoComposer"], ["api", "api"], ["grok", "grok"],
  ["spacex models", "spacex"], ["spacex 模型", "spacex"], ["spacex模型", "spacex"],
  ["other models", "other"], ["其他模型", "other"], ["plan", "plan"], ["套餐", "plan"],
  ["included usage", "plan"], ["weekly usage", "plan"], ["每周用量", "plan"]
]);

// Input must come from the usage status bar, never the transcript, model
// context gauge, or request cost. Unsupported wording is deliberately ignored.
export function cursorUsage(label: string): UsageWindow[] {
  if (!label || label.length > 200) return [];
  const rows: UsageWindow[] = [];
  for (const part of label.split(/[·•]/)) {
    const text = part.trim().replace(/\s+/g, " ").replace(/(^|[:：]\s*)(已使用|已用|剩余)\s*(\d+(?:\.\d+)?%)$/,
      (_, start, kind, value) => start + value + (kind === "剩余" ? " remaining" : " used"));
    const match = /^(?:([^:：]+)[:：]\s*)?(\d{1,3}(?:\.\d{1,2})?)%\s+(used|remaining)$/i.exec(text);
    const plan = /^(\d{1,3}(?:\.\d{1,2})?)% of (?:your )?(weekly |included |plan )?(?:usage|limit|plan) used$/i.exec(text);
    if (!match && !plan) continue;
    const name = match?.[1]?.trim().toLowerCase();
    const bucket = name ? cursorBuckets.get(name) : "plan";
    if (!bucket) continue;
    const n = Number(match?.[2] ?? plan?.[1]);
    if (n > 100 || rows.some(row => row.bucket === bucket)) return [];
    rows.push({ bucket, remaining: match?.[3]?.toLowerCase() === "remaining" ? n : 100 - n,
      ...(name === "weekly usage" || name === "每周用量" || plan?.[2]?.trim().toLowerCase() === "weekly" ? { minutes: 10080 } : {}) });
  }
  return rows;
}

// One shared read per computer, including when multiple paired phones open
// different chats. A failed refresh never falls back to an old account's limits.
export class CodexUsage {
  private pending?: Promise<UsageWindow[]>;
  private until = 0;
  constructor(private readonly read: () => Promise<unknown>) {}
  get(now = Date.now()) {
    if (this.pending && now < this.until) return this.pending;
    this.until = Infinity;
    this.pending = this.read().then(raw => codexUsage(raw)).catch(() => []).then(rows => {
      this.until = Math.min(Date.now() + 15000, ...rows.map(row => row.resetsAt ?? Infinity));
      return rows;
    });
    return this.pending;
  }
}
