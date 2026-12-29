import { TextSecurityGuard } from "../security/TextSecurityGuard";

// Only render known operations. Never echo a raw shell line, tool payload,
// stdout, environment, or arguments that can contain credentials.
export interface StepDetails {
  command?: string;
  exitCode?: number | null;
  status?: string;
  changes?: Array<{path?: string}>;
}

export function commandLabel(raw: unknown) {
  if (typeof raw !== "string") return "执行命令";
  const op = raw.trim().match(/(?:^|["'\s])((?:npm|pnpm|yarn)\s+(?:test|ci|install|run\s+(?:test|lint|build|typecheck|verify)(?::[a-z-]+)?)|git\s+(?:status|diff|log|add|commit|push|pull|fetch|switch|checkout)|go\s+(?:test|build)|cargo\s+(?:test|check|build)|(?:python3?\s+-m\s+)?pytest|(?:gradlew?|gradlew\.bat)\s+(?:test|assembleDebug|lintDebug)|dotnet\s+(?:test|build))(?=\s|["']|$)/i)?.[1];
  return op ? "执行 " + op.replace(/\s+/g, " ") : "执行命令";
}

export function fileLabel(path: unknown) {
  if (typeof path !== "string") return "";
  const name = path.split(/[\\/]/).pop() ?? "";
  if (!name || name.length > 96 || /[\x00-\x1f\x7f]|(?:\.env|secret|token|password|credential|\.pem|\.key)/i.test(name)) return "";
  return TextSecurityGuard.sanitizeOutbound(name);
}

export function activityLabel(type: string, item: StepDetails) {
  const failed = item.status === "failed" || typeof item.exitCode === "number" && item.exitCode !== 0;
  const done = item.status === "completed" || item.exitCode === 0;
  const result = failed ? " · 失败" : done ? " · 成功" : item.status === "inProgress" ? " · 进行中" : "";
  if (type === "commandExecution") return "› " + commandLabel(item.command) + result;
  if (type === "fileChange") {
    const files = Array.isArray(item.changes) ? item.changes.map(c => fileLabel(c?.path)).filter(Boolean) : [];
    return "› 修改文件" + (files.length ? " " + files.slice(0, 6).join("、") + (files.length > 6 ? " 等" : "") : "") + result;
  }
  return "";
}
