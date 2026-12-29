import { autoIde } from "../cdp/AutoIde";
import { CursorAutomationClient } from "../cursor/CursorAutomationClient";
import { CursorContextExtractor } from "../cursor/CursorContextExtractor";
import { CursorSqliteDiagnostics } from "../cursor/CursorSqliteDiagnostics";
import { spawn } from "child_process";
import { createHash } from "node:crypto";
import fs from "fs";
import path from "path";
import { WindsurfAutomationClient } from "../windsurf/WindsurfAutomationClient";
import { ImageInjectionService } from "../media/ImageInjectionService";
import { BridgeMode, SendPromptOptions } from "../types";
import { config, IDE_TARGETS, IdeTarget, ideDisplayName } from "../config";
import { CodexAutomationClient } from "../codex/CodexAutomationClient";
import { CursorApiBackend } from "../backends/CursorApiBackend";
import { logger } from "../logger";
import { VscodeAutomationClient } from "../vscode/VscodeAutomationClient";
import { launchIde, resolveLaunchIde } from "../platform/IdeLauncher";

type IdeClient = CursorAutomationClient | WindsurfAutomationClient | VscodeAutomationClient | CodexAutomationClient;

export class BridgeService {
  private readonly apiBackend = new CursorApiBackend();
  private readonly sqliteDiagnostics = new CursorSqliteDiagnostics();
  private readonly clients: Record<IdeTarget, IdeClient>;
  private readonly injectors: Record<IdeTarget, ImageInjectionService>;
  private readonly contexts = new Map<IdeTarget, CursorContextExtractor>();

  constructor() {
    this.clients = {
      cursor: new CursorAutomationClient(),
      windsurf: new WindsurfAutomationClient(),
      vscode: new VscodeAutomationClient(),
      codex: new CodexAutomationClient()
    };
    this.injectors = {
      cursor: new ImageInjectionService("cursor"),
      windsurf: new ImageInjectionService("windsurf"),
      vscode: new ImageInjectionService("vscode"),
      codex: new ImageInjectionService("codex")
    };
  }

  private resolve(ide?: IdeTarget): IdeTarget {
    return ide ?? autoIde.current ?? config.bridgeIdeTarget;
  }

  private client(ide?: IdeTarget): IdeClient {
    return this.clients[this.resolve(ide)];
  }

  private injector(ide?: IdeTarget): ImageInjectionService {
    return this.injectors[this.resolve(ide)];
  }

  private contextExtractor(ide?: IdeTarget): CursorContextExtractor {
    const key = this.resolve(ide);
    const existing = this.contexts.get(key);
    if (existing) {
      return existing;
    }
    const created = new CursorContextExtractor(key);
    this.contexts.set(key, created);
    return created;
  }

  async restart(): Promise<string> {
    return BridgeService.restartCourier();
  }

  static async restartCourier(): Promise<string> {
    // Relaunch Courier itself (not the IDE). A detached watchdog waits for this
    // process to release the port, then runs start-courier.ps1 / npm run start.
    const cwd = path.resolve(__dirname, "..", "..");
    const env = { ...process.env };
    const port = String(config.port || 8787);
    const tmpDir = path.join(cwd, "tmp");
    const restartFlag = path.join(tmpDir, "courier-restart.flag");

    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.writeFileSync(restartFlag, `${Date.now()}\n`, "utf8");
    } catch (error) {
      logger.warn({ error }, "Failed to write courier restart flag");
    }

    try {
      if (process.platform === "win32") {
        const startScript = path.resolve(cwd, "scripts", "windows", "start-courier.ps1");
        const escaped = startScript.replace(/'/g, "''");
        const command = [
          `$ErrorActionPreference='Continue'`,
          `$deadline=(Get-Date).AddSeconds(45)`,
          `do {`,
          `  $listening=Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue`,
          `  if (-not $listening) { break }`,
          `  Start-Sleep -Seconds 1`,
          `} while ((Get-Date) -lt $deadline)`,
          `Start-Sleep -Seconds 1`,
          `& '${escaped}'`
        ].join("; ");
        const child = spawn(
          "powershell.exe",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command],
          {
            cwd,
            env,
            detached: true,
            stdio: "ignore",
            windowsHide: true
          }
        );
        child.unref();
      } else {
        const entry = path.resolve(cwd, "src", "index.ts");
        const child = spawn(
          "sh",
          ["-c", `sleep 2; exec "${process.execPath}" --import tsx "${entry}"`],
          {
            cwd,
            env,
            detached: true,
            stdio: "ignore"
          }
        );
        child.unref();
      }
    } catch (error) {
      logger.error({ error }, "Failed to spawn Courier restart watchdog");
      return "重启失败：无法拉起守护进程。";
    }

    // Give IM adapters time to flush the acknowledgement before we die.
    setTimeout(() => {
      process.exit(0);
    }, 1200);

    return "Courier 正在重启，约几秒后恢复；无需关 IDE。";
  }

  async launchIdeCommand(current: IdeTarget, raw: string): Promise<string> {
    const arg = raw.replace(/^\/launch\b/i, "").trim();
    const resolved = resolveLaunchIde(arg, current);
    if ("error" in resolved) {
      return resolved.error;
    }
    return launchIde(resolved.ide);
  }

  async switchMode(mode: BridgeMode, ide?: IdeTarget): Promise<string> {
    if (config.bridgeBackendMode === "api") {
      return (await this.apiBackend.switchMode(mode)).text;
    }
    const result = await this.client(ide).setMode(mode);
    return result.text;
  }

  async relayPrompt(prompt: string, options?: SendPromptOptions, ide?: IdeTarget): Promise<string> {
    const result = config.bridgeBackendMode === "api"
      ? await this.apiBackend.relayPrompt(prompt)
      : await this.client(ide).sendPrompt(prompt, options);
    options?.onResult?.(result);
    return result.text;
  }

  async relayPromptForPendingAttachment(
    prompt: string,
    kind: "photo" | "document",
    fileName?: string,
    options?: SendPromptOptions,
    ide?: IdeTarget
  ): Promise<string> {
    const relayOptions: SendPromptOptions = {
      preferAttachmentComposer: true,
      attachmentKind: kind,
      ...options
    };
    if (fileName) {
      relayOptions.attachmentFileName = fileName;
    }
    const result = await this.client(ide).sendPrompt(prompt, relayOptions);
    options?.onResult?.(result);
    return result.text;
  }

  async latestResponse(ide?: IdeTarget): Promise<string | null> {
    if (config.bridgeBackendMode === "api") {
      return await this.apiBackend.latestResponse();
    }
    return await this.client(ide).latestAssistantSnippet();
  }

  async newChat(ide?: IdeTarget): Promise<string> {
    if (config.bridgeBackendMode === "api") {
      return (await this.apiBackend.newChat()).text;
    }
    const result = await this.client(ide).newChat();
    return result.text;
  }

  async getModel(ide?: IdeTarget): Promise<string> {
    if (config.bridgeBackendMode === "api") {
      return "API 后端模式下无法探测模型。";
    }
    const result = await this.client(ide).getModel();
    return result.text;
  }

  async setModel(modelName: string, ide?: IdeTarget): Promise<string> {
    if (config.bridgeBackendMode === "api") {
      return "API 后端模式下无法切换模型。";
    }
    const result = await this.client(ide).setModel(modelName);
    return result.text;
  }

  async listModels(ide?: IdeTarget): Promise<string> {
    if (config.bridgeBackendMode === "api") {
      return "API 后端模式下无法列出模型。";
    }
    const target = this.resolve(ide);
    const selected = this.clients[target];
    if (target === "windsurf" && selected instanceof WindsurfAutomationClient) {
      const result = await selected.listModels();
      return result.text;
    }
    if (target === "vscode" && selected instanceof VscodeAutomationClient) {
      const result = await selected.listModels();
      return result.text;
    }
    if (target === "codex" && selected instanceof CodexAutomationClient) {
      const result = await selected.listModels();
      return result.text;
    }
    return "目前只有 Windsurf、VS Code 和 Codex 支持列出模型。";
  }

  async contextStatus(ide?: IdeTarget): Promise<string> {
    const context = await this.contextExtractor(ide).readContextPercentage();

    const percentText = context.percent === null ? "不可用" : `${context.percent}%`;
    return [
      "Context 状态",
      `• Context ${percentText}`
    ].join("\n");
  }

  async usageStatus(ide?: IdeTarget): Promise<string> {
    const context = await this.contextExtractor(ide).readContextPercentage();

    const lines = [
      "用量状态",
      `• Context ${context.percent === null ? "不可用" : `${context.percent}%`}`,
      `• Token 用量：没有稳定的公开接口，目前只能按界面上的 Context 做 best-effort 估算。`
    ];
    return lines.join("\n");
  }

  async routedTargets() {
    if (config.bridgeBackendMode === "api") return [];
    const groups = await Promise.all(
      IDE_TARGETS.map(async (ide) => {
        const client = this.clients[ide];
        const pages = (await client.listChatTargets()).filter(target => target.type === "page");
        if (!pages.length) return [];
        const selection = await client.targetSelectionStatus();
        return pages
          .slice(0, 10)
          .map((target, index) => ({
            ide,
            localIndex: index + 1,
            id: target.id,
            ref: createHash("sha256").update(ide + ":" + target.id).digest("hex").slice(0, 12),
            title: target.title || "（无标题）",
            pinned: selection.mode === "manual" && selection.manualTargetId === target.id,
            onlyWindow: pages.length === 1
          }));
      })
    );
    return groups.flat();
  }

  desktopSessions(ide: IdeTarget) {
    const client = this.client(ide);
    return config.bridgeBackendMode !== "api" && "sessions" in client ? client.sessions : null;
  }

  async listChats(current?: IdeTarget): Promise<string> {
    if (config.bridgeBackendMode === "api") {
      return "API 后端模式下无法列出目标。";
    }
    const pages = await this.routedTargets();
    if (pages.length === 0) {
      return "没有找到已打开调试端口的窗口。Cursor 用 9222，Codex 用 9225。";
    }
    const active = this.resolve(current);
    const lines = pages.map((page, index) => {
      const currentWindow = page.ide === active && (page.pinned || page.onlyWindow);
      const mark = currentWindow ? " [当前]" : "";
      return `${index + 1}. ${ideDisplayName(page.ide)}  ${page.title}${mark}`;
    });
    return ["可用目标：", ...lines, "用 /target <序号> 把当前对话发到这一项，/target auto 恢复自动选择可连接的 IDE。"].join("\n");
  }

  async selectRoutedTarget(
    selection: "auto" | number,
    current?: IdeTarget,
    expectedRef?: string
  ): Promise<{ text: string; ide: IdeTarget | null }> {
    if (config.bridgeBackendMode === "api") {
      return { text: "API 后端模式下无法选择目标。", ide: null };
    }
    if (selection === "auto") {
      const ide = this.resolve(current);
      await this.client(ide).selectTarget("auto");
      await autoIde.refresh();
      const next = autoIde.current;
      return { text: next ? `已改回自动选择，之后发到 ${ideDisplayName(next)}。` : "已改回自动选择，暂无可连接的 IDE。", ide: null };
    }
    const pages = await this.routedTargets();
    // A menu may outlive a window, and CDP can reorder its targets between calls.
    const chosen = expectedRef ? pages.find((page) => page.ref === expectedRef) : pages[selection - 1];
    const stale = { text: "窗口已关闭或列表已变化，请重新打开「切换窗口」。", ide: null };
    if (!chosen) {
      if (expectedRef) return stale;
      return { text: `目标序号 ${selection} 无效。请用 /targets 查看（1-${pages.length}）。`, ide: null };
    }
    const result = await this.client(chosen.ide).selectTarget(chosen.localIndex, chosen.id);
    if (result.metadata?.target_id !== chosen.id) return stale;
    return { text: `当前对话改发到 ${ideDisplayName(chosen.ide)}：${chosen.title}`, ide: chosen.ide };
  }

  async targetStatus(ide?: IdeTarget): Promise<string> {
    if (config.bridgeBackendMode === "api") {
      return "API 后端模式下无法选择目标。";
    }
    const target = this.resolve(ide);
    const selection = await this.client(target).targetSelectionStatus();
    if (selection.mode === "auto") {
      return `当前对话：${ideDisplayName(target)}，窗口自动选择。发 /targets 查看全部。`;
    }
    return `当前对话：${ideDisplayName(target)}，窗口 ${selection.manualTargetTitle ?? "未知"}。`;
  }

  async diagnostics(ide?: IdeTarget): Promise<string> {
    if (config.bridgeBackendMode === "api") {
      return await this.apiBackend.diagnostics();
    }

    const target = this.resolve(ide);
    const ideName = ideDisplayName(target);
    const diag = await this.client(target).diagnostics();

    const sel: {
      newChatCandidates?: number;
      newChatBestLabel?: string;
      fallbackTextboxCandidates?: number;
      fallbackResponseCandidates?: number;
    } =
      (diag && typeof diag === "object" && "selectorHealth" in diag && typeof diag.selectorHealth === "object"
        ? (diag.selectorHealth as {
            newChatCandidates?: number;
            newChatBestLabel?: string;
            fallbackTextboxCandidates?: number;
            fallbackResponseCandidates?: number;
          })
        : {}) || {};

    const lines = [
      `桥接诊断（${ideName}）`,
      `- ideTarget: ${target}`,
      `- cdpReachable: ${diag.cdpReachable}`,
      `- versionEndpointReachable: ${diag.versionEndpointReachable}`,
      `- targets: total=${diag.targetCount}, pages=${diag.pageTargetCount}`,
      `- selectedTargetTitle: ${diag.selectedTargetTitle ?? "none"}`,
      `- chatInputFocusable: ${diag.chatInputFocusable === null ? "n/a" : diag.chatInputFocusable}`,
      `- detectedMode: ${diag.detectedMode ?? "unknown"}`,
      `- selectorHealth.chatInputMatches: ${diag.selectorHealth.configuredChatInputMatches}`,
      `- selectorHealth.responseMatches: ${diag.selectorHealth.configuredResponseMatches}`,
      `- selectorHealth.fallbackTextboxCandidates: ${sel.fallbackTextboxCandidates ?? "n/a"}`,
      `- selectorHealth.fallbackResponseCandidates: ${sel.fallbackResponseCandidates ?? "n/a"}`,
      `- selectorHealth.newChatCandidates: ${sel.newChatCandidates ?? "n/a"}`,
      `- selectorHealth.newChatBestLabel: ${sel.newChatBestLabel ?? "none"}`
    ];

    // Cursor-specific extras
    if (target === "cursor") {
      const context = await this.contextExtractor(target).readContextPercentage();
      const sqlite = await this.sqliteDiagnostics.probe();
      const percentText = context.percent === null ? "不可用" : `${context.percent}%`;
      const contextLine = `- context: **${percentText}** (source=${context.source}, confidence=${context.confidence})`;

      lines.push(contextLine, `- sqlite: ${sqlite}`);
    }

    return lines.join("\n");
  }

  async injectPhoto(
    filePath: string,
    options?: { autoSubmit?: boolean; fileName?: string; mimeType?: string; prompt?: string },
    ide?: IdeTarget
  ): Promise<string> {
    if (config.bridgeBackendMode === "api") {
      return "API 后端模式下无法注入图片。";
    }
    const result = await this.injector(ide).injectPhotoFromTelegramFile(filePath, options);
    return result.text;
  }

  async injectDocument(
    filePath: string,
    options?: { autoSubmit?: boolean; fileName?: string; mimeType?: string; prompt?: string },
    ide?: IdeTarget
  ): Promise<string> {
    if (config.bridgeBackendMode === "api") {
      return "API 后端模式下无法注入文件。";
    }
    const result = await this.injector(ide).injectDocumentFromTelegramFile(filePath, options);
    return result.text;
  }
}
