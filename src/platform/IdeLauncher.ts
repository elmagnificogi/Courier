import { spawn } from "child_process";
import { existsSync } from "fs";
import path from "path";
import { IdeTarget, config, ideDebugUrl, ideDisplayName } from "../config";
import { logger } from "../logger";

const LAUNCHABLE: ReadonlySet<IdeTarget> = new Set(["cursor", "codex"]);

export function resolveLaunchIde(arg: string, current: IdeTarget): { ide: IdeTarget } | { error: string } {
  const trimmed = arg.trim().toLowerCase();
  if (!trimmed) {
    if (LAUNCHABLE.has(current)) {
      return { ide: current };
    }
    return { error: "当前目标不能直接启动。请用 /launch cursor 或 /launch codex。" };
  }
  if (trimmed === "cursor" || trimmed === "codex") {
    return { ide: trimmed };
  }
  return { error: "用法：/launch、/launch cursor 或 /launch codex。" };
}

export interface IdeSession {
  state: "absent" | "plain" | "ambiguous" | "conflict" | "debug" | "changed" | "closed" | "blocked" | "unknown";
  identity: string;
  exe: string;
}

interface CloseRequest {
  identity: string;
  force: boolean;
}

export function inspectIde(ide: IdeTarget): Promise<IdeSession> {
  return checkSession(ide);
}

async function checkSession(ide: IdeTarget, request?: CloseRequest, processOnly = false): Promise<IdeSession> {
  const unknown: IdeSession = { state: "unknown", identity: "", exe: "" };
  if (process.platform !== "win32" || !LAUNCHABLE.has(ide)) return unknown;
  const url = new URL(ideDebugUrl(ide));
  if (!processOnly && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return unknown;
  if (request && !/^\d+-\d+$/.test(request.identity)) return unknown;
  const script = path.resolve(__dirname, "../../scripts/windows/ide-session.ps1").replace(/'/g, "''");
  const close = request ? ` -CloseIdentity '${request.identity}'${request.force ? " -ForceClose" : ""}` : "";
  const result = await runPowerShell(`& '${script}' -Ide ${ide} -Port ${debugPort(url.href, ide)}${close}${processOnly ? " -ProcessOnly" : ""}`, processOnly ? 7000 : 25000);
  if (result.code === 0) {
    try { return JSON.parse(result.stdout) as IdeSession; } catch { return unknown; }
  }
  logger.warn({ ide, code: result.code }, "Desktop process inspection failed");
  return unknown;
}

const launching = new Set<IdeTarget>();

// Mobile can only start a known desktop program, never close an existing
// process, supply arguments or request a debugging port.
export async function launchDesktop(ide: "cursor" | "codex"): Promise<string> {
  if (process.platform !== "win32" || !LAUNCHABLE.has(ide)) throw new Error("当前电脑不支持启动此客户端。");
  const name = ideDisplayName(ide);
  if (launching.has(ide)) return `${name} 正在启动，请稍候。`;
  launching.add(ide);
  try {
    const inspect = () => checkSession(ide, undefined, true).then(s => s.state);
    const state = await inspect();
    if (state === "plain" || state === "ambiguous") return `${name} 已在运行。`;
    if (state !== "absent") throw new Error(`无法检查 ${name} 的运行状态，未启动。`);
    const result = await startIde(ide, undefined, "");
    if (!result.ok) throw new Error(result.message.replace(/，(?:重启 Courier 后)?再发 \/launch(?: codex)?。$/, "。"));
    const after = await inspect();
    return after === "plain" || after === "ambiguous"
      ? `${name} 已启动，正在查找会话。` : `已请求启动 ${name}，暂未检测到进程。`;
  } finally { launching.delete(ide); }
}

export function launchIde(ide: IdeTarget): Promise<string>;
export function launchIde(ide: IdeTarget, request: CloseRequest): Promise<string | { blocked: true }>;
export async function launchIde(ide: IdeTarget, request?: CloseRequest): Promise<string | { blocked: true }> {
  const name = ideDisplayName(ide);
  if (!LAUNCHABLE.has(ide)) return "目前只能启动 Cursor 或 Codex。";
  if (process.platform !== "win32") return "启动 IDE 目前只支持 Windows。";
  if (launching.has(ide)) return `${name} 正在启动或重开，请稍候。`;
  launching.add(ide);
  try {
    const debugUrl = ideDebugUrl(ide).replace(/\/$/, "");
    const port = debugPort(debugUrl, ide);
    const session = await inspectIde(ide);
    logger.info({ ide, port, state: session.state, action: request ? (request.force ? "force" : "close") : "launch" }, "Desktop session checked");
    if (session.state === "conflict") return `端口 ${port} 已被其他进程占用，未关闭任何应用。`;
    if (session.state === "ambiguous") return `检测到多个独立的 ${name} 进程，无法安全确定要重开的实例。`;
    if (session.state === "unknown") return `无法确认本机 ${name} 的运行状态，未执行操作。`;
    if (session.state === "debug") {
      return await debugPortOpen(debugUrl) ? `${name} 已开启调试。请用「切换已有窗口」选择目标。` :
        `${name} 已占用端口 ${port}，但调试接口尚未就绪。`;
    }
    if (request && (session.state !== "plain" || session.identity !== request.identity)) {
      return "应用实例已变化，未执行关闭。请重新选择重开。";
    }
    if (session.state === "plain") {
      if (!request) return `${name} 已运行但未开启调试。发送「重开 ${name}」可确认退出后重新启动。`;
      const result = await checkSession(ide, request);
      logger.info({ ide, state: result.state, force: request.force }, "Desktop shutdown result");
      if (result.state === "blocked" && result.identity === request.identity) {
        return request.force ? `${name} 仍未退出，已停止重开。请在电脑上检查。` : { blocked: true };
      }
      if (result.state !== "closed" || result.identity !== request.identity || (await inspectIde(ide)).state !== "absent") {
        return "应用或端口状态已变化，未继续启动。请重新检查窗口。";
      }
    } else if (session.state !== "absent") {
      return "应用状态异常，未继续启动。";
    }
    const started = await startIde(ide, port, session.exe);
    if (!started.ok) return started.message;
    const ready = await waitForDebug(debugUrl, 40000);
    const current = await inspectIde(ide);
    logger.info({ ide, port, state: current.state, ready }, "Desktop launch result");
    if (ready && current.state === "debug") {
      return `已${request ? "重开" : "启动"} ${name}，调试端口 ${port} 已就绪。用「切换已有窗口」选择接收任务的窗口。`;
    }
    if (current.state === "conflict") return `启动后端口 ${port} 已被其他进程占用，未连接到 ${name}。`;
    if (current.state === "absent") return `未检测到 ${name} 进程。请检查安装路径和启动权限。`;
    if (current.state === "plain") return `${name} 正在运行，但调试端口 ${port} 仍未开启。请检查电脑上的提示或发送「重开 ${name}」。`;
    return `已请求启动 ${name}，尚未确认调试端口 ${port} 就绪。请稍后查看「切换已有窗口」。`;
  } finally {
    launching.delete(ide);
  }
}

function debugPort(debugUrl: string, ide: IdeTarget): string {
  try {
    const port = new URL(debugUrl).port;
    if (port) {
      return port;
    }
  } catch (error) {
    logger.warn({ error, debugUrl }, "Invalid IDE debug URL");
  }
  return ide === "codex" ? "9225" : "9222";
}

async function debugPortOpen(debugUrl: string): Promise<boolean> {
  try {
    const response = await fetch(`${debugUrl}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return false;
    const data = await response.json() as { webSocketDebuggerUrl?: string };
    return Boolean(data.webSocketDebuggerUrl);
  } catch {
    return false;
  }
}

async function waitForDebug(debugUrl: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await debugPortOpen(debugUrl)) {
      return true;
    }
    await delay(500);
  }
  return false;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function startIde(ide: IdeTarget, port: string | undefined, previousExe: string): Promise<{ ok: true } | { ok: false; message: string }> {
  const name = ideDisplayName(ide);
  const args = port ? [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1"] : [];
  if (ide === "codex" && /[\\/]WindowsApps[\\/]/i.test(previousExe)) return startCodexStoreApp(port);
  const exe = previousExe || findExe(ide);
  if (exe) {
    try {
      await spawnDetached(exe, args);
      return { ok: true };
    } catch (error) {
      logger.warn({ error, exe }, "Failed to spawn IDE");
      return { ok: false, message: `${name} 启动失败。` };
    }
  }
  if (ide === "codex") {
    return startCodexStoreApp(port);
  }
  return {
    ok: false,
    message: "没找到 Cursor.exe。把 CURSOR_APP_EXE 设成 Cursor.exe 的完整路径，重启 Courier 后再发 /launch。"
  };
}

function findExe(ide: IdeTarget): string | null {
  const localAppData = process.env.LOCALAPPDATA ?? "";
  const candidates =
    ide === "cursor"
      ? [
          configuredCursorExe(),
          "D:\\cursor\\Cursor.exe",
          path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Cursor", "Cursor.exe"),
          path.join(localAppData, "Programs", "cursor", "Cursor.exe"),
          path.join(localAppData, "Programs", "Cursor", "Cursor.exe")
        ]
      : [
          path.join(localAppData, "Programs", "Codex", "Codex.exe")
        ];
  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? null;
}

function configuredCursorExe(): string {
  const configured = config.cursorAppExe.trim();
  if (!configured || configured.toLowerCase() === "cursor") {
    return "";
  }
  return configured;
}

async function startCodexStoreApp(port?: string): Promise<{ ok: true } | { ok: false; message: string }> {
  const scriptPath = path.resolve(__dirname, "..", "..", "scripts", "windows", "launch-codex-debug.ps1");
  if (!existsSync(scriptPath)) {
    return { ok: false, message: "没找到 Codex 启动脚本。" };
  }
  const quoted = scriptPath.replace(/'/g, "''");
  const result = await runPowerShell(`& '${quoted}' -Quiet ${port ? "-Port " + port : "-Normal"}`, port ? 30000 : 12000);
  if (result.code === 0) {
    return { ok: true };
  }
  const detail = `${result.stdout}\n${result.stderr}`;
  logger.warn({ code: result.code, detail: detail.slice(0, 500) }, "Codex store launch failed");
  if (/not installed/i.test(detail)) {
    return { ok: false, message: "没找到 Codex。请先在电脑上安装 Codex，再发 /launch codex。" };
  }
  return { ok: false, message: "Codex 启动失败。请先完全退出已打开的 Codex，再发 /launch codex。" };
}

function spawnDetached(exe: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      detached: true,
      stdio: "ignore"
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

function runPowerShell(
  script: string,
  timeoutMs: number
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], {
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}
