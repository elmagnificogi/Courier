import type { WindowInfo } from "../mobile/desktop";
import { LocalChat, LocalSource, imSource, preferredLocal, cdpOnly } from "./localIm";
import { autoIde } from "../cdp/AutoIde";
import { BridgeService } from "../bridge/BridgeService";
import { BridgeMode, BridgeResponse, SendPromptOptions } from "../types";
import { TaskFlow } from "../tasks/TaskFlow";
import { ChatStateStore } from "../telegram/ChatStateStore";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import { config, IdeTarget, ideDisplayName, ideSupportsDebugMode } from "../config";
import { buildMultiChoiceRelayPrompt, buildSingleChoiceRelayPrompt, chooseUsageText } from "./choosePrompt";
import { canRunWithoutIde, mainMenu, menu, menuText, noIdeMessage, prepareImInput, QuickMenu } from "./quickMenu";
import { createHash, randomInt } from "node:crypto";
import { inspectIde, launchIde, resolveLaunchIde } from "./IdeLauncher";
import { ProgressPump } from "./liveReply";
import { SessionMenu, sessionCommand } from "./sessionMenu";

interface ProgressState {
  requestId: number;
  phase: string;
  startedAt: number;
  updatedAt: number;
}

function canForceClose(channelId: string): boolean {
  const [adapter, userId, extra] = channelId.split(":");
  if (!userId || extra !== undefined) return false;
  switch (adapter) {
    case "qq": return config.qq.allowedOpenIds.includes(userId);
    case "wecom": return config.wecom.allowedUserIds.includes(userId);
    case "wecom-aibot": return config.wecomAibot.allowedUserIds.includes(userId);
    default: return false;
  }
}

export class CommandRouter {
  private readonly local = new Map<string, LocalChat>();
  private readonly sessions: SessionMenu;
  constructor(private readonly bridge = new BridgeService(), private readonly source?: LocalSource) {
    this.sessions = new SessionMenu(bridge, id => this.local.get(id));
  }

  private provider(channel: string) {
    // No implicit expansion of filesystem/session access for the HTTP endpoint or email.
    return config.bridgeBackendMode === "cdp" && /^(?:qq|qq-group|wecom|wecom-aibot|wecom-aibot-group|wechat|feishu|discord|telegram):/.test(channel)
      ? this.source ?? imSource : undefined;
  }

  isLocal(channel: string) { return this.local.has(channel); }

  private resetSession(channel: string) {
    this.sessions.clear(channel);
    this.lastPromptByChannel.delete(channel);
    this.stateStore.clearLastExchange(this.channelKeyToNumber(channel));
  }
  private readonly switching = new Set<string>();
  private readonly stateStore = new ChatStateStore();
  private readonly lastPromptByChannel = new Map<string, { prompt: string; at: number }>();
  private readonly activeRequestByChannel = new Map<string, number>();
  private readonly abortByChannel = new Map<string, AbortController>();
  private readonly progressByChannel = new Map<string, ProgressState>();
  private readonly pendingAttachmentByChannel = new Map<
    string,
    { ide: IdeTarget; kind: "photo" | "document"; createdAt: number; fileName?: string }
  >();
  private readonly ideByChannel = new Map<string, IdeTarget>();
  private readonly desktop = { inspectIde, launchIde };
  private readonly reopen = new Map<string, {
    ide: IdeTarget; identity: string; code: string; expires: number; allowForce: boolean; running?: boolean;
  }>();
  private nextRequestId = 1;

  async attachPhoto(
    channelId: string,
    filePath: string,
    options?: { prompt?: string; fileName?: string; mimeType?: string } & SendPromptOptions
  ): Promise<string> {
    return await this.attachMedia(channelId, filePath, "photo", options);
  }

  async attachMedia(
    channelId: string,
    filePath: string,
    kind: "photo" | "document",
    options?: { prompt?: string; fileName?: string; mimeType?: string } & SendPromptOptions
  ): Promise<string> {
    const ide = await this.refreshIde(channelId);
    if (!ide) return noIdeMessage;
    if (this.isLocal(channelId)) return cdpOnly;
    const prompt = String(options?.prompt ?? "").trim();
    const injectOptions: { autoSubmit: false; fileName?: string; mimeType?: string } = { autoSubmit: false };
    if (options?.fileName) {
      injectOptions.fileName = options.fileName;
    }
    if (options?.mimeType) {
      injectOptions.mimeType = options.mimeType;
    }
    const status =
      kind === "photo"
        ? await this.bridge.injectPhoto(filePath, injectOptions, ide)
        : await this.bridge.injectDocument(filePath, injectOptions, ide);
    if (/failed|无法注入|失败/i.test(status)) {
      return status;
    }
    const pending: { ide: IdeTarget; kind: "photo" | "document"; createdAt: number; fileName?: string } = {
      ide, kind,
      createdAt: Date.now()
    };
    if (options?.fileName) {
      pending.fileName = options.fileName;
    }
    this.pendingAttachmentByChannel.set(channelId, pending);
    const ideName = ideDisplayName(ide);
    if (!prompt) {
      return kind === "photo"
        ? `图已放进 ${ideName} 输入框。下一条文字会连这张图一起发出去。`
        : `文件已放进 ${ideName} 输入框。下一条文字会连这个文件一起发出去。`;
    }
    return await this.relayPrompt(channelId, prompt, ide, options);
  }

  async refreshIde(channelId: string): Promise<IdeTarget | null> {
    if (this.ideByChannel.has(channelId) || this.isLocal(channelId)) return this.currentIde(channelId);
    const source = this.provider(channelId);
    const [rows] = await Promise.all([source?.windows(), autoIde.refresh()]);
    // Recheck after asynchronous discovery. A concurrent target command wins.
    if (source && rows && !this.isLocal(channelId) && !this.ideByChannel.has(channelId)) {
      const info = preferredLocal(rows, autoIde.current);
      if (info && !this.pendingAttachmentByChannel.has(channelId) && !this.activeRequestByChannel.has(channelId))
        this.local.set(channelId, new LocalChat(info, source));
    }
    return this.currentIde(channelId);
  }

  async mainMenu(channelId: string): Promise<QuickMenu> {
    const result = mainMenu(await this.refreshIde(channelId));
    const chat = this.local.get(channelId);
    if (chat) {
      result.title = "Courier · " + chat.label;
      result.description = chat.info.ide === "codex"
        ? "点「切换会话」继续已有对话。点「新对话位置」可在当前项目或 Courier 工作目录另开对话。"
        : "无需调试。点「切换会话」选择 Cursor 标签，查看历史记录时只能阅读。";
      if (chat.info.target === "codex:local") result.buttons[0] = { label: "新对话位置", input: "新对话位置" };
    }
    return result;
  }

  async prepareImInput(channelId: string, text: string): Promise<string | QuickMenu> {
    const current = await this.refreshIde(channelId);
    const command = sessionCommand(text.trim());
    if (command) {
      if (!current) return mainMenu(null);
      if (!command.startsWith("/sessions")) return command;
      try { return await this.sessions.page(channelId, current, command); }
      catch {
        return menu("切换会话", "无法列出当前会话，请检查窗口或本机接口。", ["切换已有窗口", "返回菜单"]);
      }
    }
    const chat = this.local.get(channelId);
    if (text.trim() === "新对话位置") {
      if (chat?.info.target !== "codex:local") return this.mainMenu(channelId);
      return menu(chat.label, "先通过「切换会话」选中项目。新对话会在下一条任务发送时创建，原对话保留。",
        ["本项目新对话", "默认新对话", "切换会话", "返回菜单"]);
    }
    if (text.trim() === "本项目新对话") return "/newchat here";
    if (text.trim() === "默认新对话") return chat?.info.target === "codex:local" ? "/newchat" : this.mainMenu(channelId);
    if (chat && ["当前提问", "回答选项", "/question"].includes(text.trim())) {
      return chat.questionMenu().catch(() => menu(chat.label, "无法读取当前提问，请重新选择窗口。", ["切换已有窗口", "返回菜单"]));
    }
    if (chat && text.trim() === "更多操作") {
      return menu(chat.label, "取消等待不会终止桌面任务。需要切换模型或发送附件时请先选择 CDP 窗口。",
        ["上条回复", "当前提问", chat.info.ide === "cursor" ? "还原窗口" : "当前窗口", "取消等待", "停止任务", "返回菜单"]);
    }
    const value = await prepareImInput(current, { routedTargets: () => this.targets(channelId) }, text);
    if (chat && typeof value !== "string" && value.home) return this.mainMenu(channelId);
    if (chat && typeof value === "string" && chat.hasQuestion && /^\/choose(?:\s|$)/.test(value))
      return value.replace(/^\/choose/, "/pick");
    if (!current && typeof value === "string" && !value.startsWith("/")) return mainMenu(null);
    if (typeof value !== "string" || !/^\/(?:re)?launch(?:\s|$)/.test(value)) return value;
    const resolved = resolveLaunchIde(value.replace(/^\/(?:re)?launch/, ""), current ?? config.bridgeIdeTarget);
    if ("error" in resolved) return value;
    this.reopen.delete(channelId);
    const { ide } = resolved;
    const session = await this.desktop.inspectIde(ide);
    if (session.state !== "plain") return `/launch ${ide}`;
    const allowForce = canForceClose(channelId);
    const code = String(randomInt(100000, 1000000));
    this.reopen.set(channelId, { ide, identity: session.identity, code, expires: Date.now() + 60_000, allowForce });
    const confirm = `确认重开 ${code}`;
    return {
      title: `以调试模式重开 ${ideDisplayName(ide)}？`,
      description: allowForce
        ? "请先保存工作。确认后先正常退出，若被弹窗阻挡或约 6 秒后仍未退出，将自动强退该实例的所有窗口，可能中断任务并丢失未保存内容。60 秒内有效。"
        : "请先保存工作。确认后将请求正常关闭该实例的所有窗口，可能中断任务。退出受阻时会停止重开。60 秒内有效。",
      buttons: [{ label: confirm, input: confirm }, { label: "取消重开", input: "取消重开" }]
    };
  }

  async handleImText(channelId: string, text: string, options?: SendPromptOptions): Promise<string> {
    const input = await this.prepareImInput(channelId, text);
    return typeof input === "string" ? this.handle(channelId, input, options) : menuText(input);
  }

  async handle(channelId: string, text: string, options?: SendPromptOptions): Promise<string> {
    try {
      return await this.dispatch(channelId, text, options);
    } catch (error) {
      if (!this.isLocal(channelId)) throw error;
      return TextSecurityGuard.sanitizeOutbound(error instanceof Error ? error.message : "本机操作失败，请重新选择窗口。");
    }
  }

  private async dispatch(channelId: string, text: string, options?: SendPromptOptions): Promise<string> {
    const value = text.trim();
    if (!value) {
      return "消息为空。";
    }

    const target = await this.refreshIde(channelId);
    if (!target && !canRunWithoutIde(value)) return noIdeMessage;
    const ide = target ?? config.bridgeIdeTarget;
    const chat = this.local.get(channelId);
    if (/^\/(?:pick|answer|submit|stop|restore|question)(?:\s|$)/.test(value) || (chat?.hasQuestion && /^\/choose(?:\s|$)/.test(value))) {
      if (!chat) return "此操作需要本机入口，请用 /targets 选择 Codex 本机会话或 Cursor 本机窗口。";
      if (value === "/question") return chat.describe(value);
      return chat.control(value);
    }
    if (chat) {
      if (/^\/(?:mode|usage|context|attach)/.test(value)) return cdpOnly;
      if (value === "/last" || value === "/diag" || value === "/target" || (value === "/progress" && !this.progressByChannel.has(channelId)))
        return TextSecurityGuard.sanitizeOutbound(await chat.describe(value));
    }
    if (this.switching.has(channelId)) return "正在切换会话，请等切换结果返回后再发送。";
    if (/^\/sessions(?:\s|$)/.test(value)) {
      return menuText(await this.sessions.page(channelId, ide, value));
    }
    if (/^\/session(?:\s|$)/.test(value)) {
      if (this.activeRequestByChannel.has(channelId)) return "正在接收回复，请等任务结束或取消等待后再切换会话。";
      const pending = this.pendingAttachmentByChannel.get(channelId);
      if (pending && Date.now() - pending.createdAt <= 300_000) return "有待发送的附件，请先发送或用 /clearqueue 清理后再切换会话。";
      this.switching.add(channelId);
      try {
        const result = await this.sessions.select(channelId, ide, value);
        if (result.ok) {
          this.lastPromptByChannel.delete(channelId);
          this.stateStore.clearLastExchange(this.channelKeyToNumber(channelId));
        }
        return result.text;
      } finally {
        this.switching.delete(channelId);
      }
    }
    if (value === "/help" || value === "/start") {
      return this.helpText(channelId);
    }
    if (value === "/models") {
      return TextSecurityGuard.sanitizeOutbound(await this.bridge.listModels(ide));
    }
    if (value.startsWith("/model")) {
      const modelArg = value.replace("/model", "").trim();
      if (!modelArg) {
        return TextSecurityGuard.sanitizeOutbound(await this.bridge.getModel(ide));
      }
      return TextSecurityGuard.sanitizeOutbound(await this.bridge.setModel(modelArg, ide));
    }
    if (value.startsWith("/mode")) {
      const mode = value.replace("/mode", "").trim().toLowerCase() as BridgeMode;
      const validModes = ideSupportsDebugMode(ide) ? ["ask", "code", "plan", "debug"] : ["ask", "code", "plan"];
      if (!validModes.includes(mode)) {
        return `模式无效。请使用：/mode ${validModes.join("|")}`;
      }
      return TextSecurityGuard.sanitizeOutbound(await this.bridge.switchMode(mode, ide));
    }
    if (value === "/newchat" || value === "/newchat here") {
      const sameProject = value === "/newchat here";
      if (sameProject && chat?.info.target !== "codex:local") return "请先选择 Codex 本机会话。";
      if (chat) {
        const message = await chat.change(undefined, sameProject);
        this.resetSession(channelId);
        return message;
      }
      this.sessions.clear(channelId);
      // Allow raw output so diagnostic fields (e.g., new chat candidates) are visible to the user
      return await this.bridge.newChat(ide);
    }
    if (value === "/context") {
      return TextSecurityGuard.sanitizeOutbound(await this.bridge.contextStatus(ide));
    }
    if (value === "/usage") {
      return TextSecurityGuard.sanitizeOutbound(await this.bridge.usageStatus(ide));
    }
    if (value === "/restart") {
      return TextSecurityGuard.sanitizeOutbound(await this.bridge.restart());
    }
    if (value === "/cancel-relaunch") {
      const running = this.reopen.get(channelId)?.running;
      this.reopen.delete(channelId);
      return running ? "已取消尚未发出的强退请求。已发出的退出请求无法撤回。" : "已取消重开，不会继续关闭窗口。";
    }
    if (/^\/confirm-(?:force-)?relaunch(?:\s|$)/.test(value)) {
      const pending = this.reopen.get(channelId);
      // Reject legacy force buttons even if the old code happens to match.
      if (!pending || pending.running || pending.expires <= Date.now() || value !== `/confirm-relaunch ${pending.code}`) {
        return "重开确认已过期或无效，请重新选择「启动或重开」。";
      }
      pending.running = true;
      try {
        const { ide, identity, allowForce } = pending;
        const result = await this.desktop.launchIde(ide, { identity, force: false });
        if (typeof result === "string") return result;
        // Only fall back when this exact confirmation disclosed the risk and is still current.
        if (this.reopen.get(channelId) !== pending) return "本次重开已取消，未强退应用。";
        if (!allowForce || !canForceClose(channelId)) {
          return `${ideDisplayName(ide)} 尚未退出。请在电脑上处理任务、终端或保存提示。`;
        }
        const retry = await this.desktop.launchIde(ide, { identity, force: true });
        return typeof retry === "string" ? retry : `${ideDisplayName(ide)} 仍未退出，请在电脑上检查。`;
      } finally {
        if (this.reopen.get(channelId) === pending) this.reopen.delete(channelId);
      }
    }
    if (/^\/relaunch(?:\s|$)/.test(value)) return "请从「启动或重开」选择 Cursor 或 Codex。";
    if (value === "/launch" || value.startsWith("/launch ")) {
      return await this.bridge.launchIdeCommand(ide, value);
    }
    if (value === "/diag") {
      // Allow raw diagnostics output (no redaction) for troubleshooting
      return await this.bridge.diagnostics(ide);
    }
    if (value === "/chats" || value === "/targets") {
      if (!this.provider(channelId)) return TextSecurityGuard.sanitizeOutbound(await this.bridge.listChats(ide));
      const targets = await this.targets(channelId);
      if (!targets.length) return noIdeMessage;
      const lines = targets.map((row, i) =>
        (i + 1) + ". " + ideDisplayName(row.ide) + " · " + row.title + (row.ide === ide && (row.pinned || row.onlyWindow) ? "（当前）" : ""));
      return TextSecurityGuard.sanitizeOutbound([...lines, "发送 /target 序号 选择，/target auto 恢复自动选择。"].join("\n"));
    }
    if (value.startsWith("/target")) {
      return await this.handleTarget(channelId, value);
    }
    if (value === "/queue") {
      const pending = this.pendingAttachmentByChannel.get(channelId);
      if (!pending) {
        return "没有待处理附件。";
      }
      const age = Math.max(0, Math.round((Date.now() - pending.createdAt) / 1000));
      return `待处理：${pending.kind}${pending.fileName ? ` ${pending.fileName}` : ""}（${age}秒前）`;
    }
    if (value === "/clearqueue") {
      this.pendingAttachmentByChannel.delete(channelId);
      return "已清空附件队列。";
    }
    if (value === "/progress") {
      return this.progressStatus(channelId);
    }
    if (value.startsWith("/cancel")) {
      const arg = value.replace("/cancel", "").trim().toLowerCase();
      if (arg === "all") {
        return this.cancelAll();
      }
      return this.cancel(channelId);
    }
    if (value === "/last") {
      const latest = target ? await this.bridge.latestResponse(target) : null;
      if (latest) {
        return TextSecurityGuard.sanitizeOutbound(latest);
      }
      const stored = this.stateStore.getLastDelivered(this.channelKeyToNumber(channelId));
      return TextSecurityGuard.sanitizeOutbound(stored?.text ?? "还没有助手回复。");
    }
    if (value.startsWith("/history")) {
      return this.history(channelId, value);
    }
    if (value.startsWith("/resume")) {
      const arg = value.replace("/resume", "").trim();
      if (arg) {
        return await this.relayPrompt(channelId, arg, ide, options);
      }
      const previous = this.lastPromptByChannel.get(channelId)?.prompt
        ?? this.stateStore.getLastPrompt(this.channelKeyToNumber(channelId))?.prompt;
      if (!previous) {
        return "没有找到上一次任务。";
      }
      return await this.relayPrompt(channelId, `继续上一次任务。\n原始请求：${previous}`, ide, options);
    }
    if (value.startsWith("/choose")) {
      return await this.handleChoose(channelId, value, ide, options);
    }

    return TextSecurityGuard.sanitizeOutbound(await this.relayPrompt(channelId, value, ide, options));
  }

  private async handleChoose(channelId: string, text: string, ide: IdeTarget, options?: SendPromptOptions): Promise<string> {
    const chat = this.local.get(channelId);
    const latest = (chat ? await chat.describe("/last") : await this.bridge.latestResponse(ide))
      ?? this.stateStore.getLastDelivered(this.channelKeyToNumber(channelId))?.text;
    if (!latest) {
      return "当前没有待回答的助手问题。可先发送 /last 查看上一条回复。";
    }
    const raw = text.replace(/^\/choose/i, "").trim();
    if (!raw) {
      return chooseUsageText();
    }
    const lower = raw.toLowerCase();
    const relayPrompt = lower.startsWith("multi ")
      ? buildMultiChoiceRelayPrompt(latest, raw.slice(6).trim())
      : buildSingleChoiceRelayPrompt(latest, raw);
    if (!relayPrompt) {
      return [
        "/choose 格式无效。",
        "",
        "示例：",
        "- `/choose A`",
        "- `/choose D 先用只读模式执行`",
        "- `/choose multi A,B`",
        "- `/choose multi B,D:同时加上日志`"
      ].join("\n");
    }
    return await this.relayPrompt(channelId, relayPrompt, ide, options);
  }

  private async relayPrompt(channelId: string, prompt: string, ide: IdeTarget, options?: SendPromptOptions): Promise<string> {
    const chat = this.local.get(channelId);
    if (chat?.busy || (chat && this.activeRequestByChannel.has(channelId))) return "当前任务仍在执行，请用 /progress 查看进度。";
    const attachment = this.pendingAttachmentByChannel.get(channelId);
    if (attachment && attachment.ide !== ide && Date.now() - attachment.createdAt <= 15 * 60_000) {
      return `附件已放进 ${ideDisplayName(attachment.ide)}。请切回原窗口，或用 /clearqueue 清理后再发送。`;
    }
    const policy = TextSecurityGuard.evaluatePrompt(prompt);
    if (!policy.allowed) {
      return policy.reason ?? "已被安全策略拦截。";
    }
    const requestId = this.nextRequestId++;
    const flow = new TaskFlow();
    const startedAt = flow.startedAt;
    this.lastPromptByChannel.set(channelId, { prompt, at: startedAt });
    this.stateStore.recordPrompt(this.channelKeyToNumber(channelId), prompt, startedAt);
    this.activeRequestByChannel.set(channelId, requestId);
    this.progressByChannel.set(channelId, { requestId, phase: "running", startedAt, updatedAt: startedAt });
    const controller = new AbortController();
    this.abortByChannel.get(channelId)?.abort();
    this.abortByChannel.set(channelId, controller);
    if (options?.signal) {
      if (options.signal.aborted) {
        controller.abort();
      } else {
        options.signal.addEventListener("abort", () => controller.abort(), { once: true });
      }
    }
    const pump = options?.onProgress ? new ProgressPump(options.onProgress) : null;
    try {
      let result: BridgeResponse | undefined;
      const relayOptions: SendPromptOptions = { signal: controller.signal, onResult: value => { result = value; },
        onProgress: raw => {
          if (controller.signal.aborted) return;
          const step = flow.progress(raw);
          if (!step) return;
          const { event } = step;
          this.progressByChannel.set(channelId, { requestId, phase: event.text || event.phase, startedAt, updatedAt: Date.now() });
          pump?.offer(event);
        }
      };
      const pending = this.takePendingAttachment(channelId);
      if (chat) {
        result = await chat.send(prompt, relayOptions);
        options?.onResult?.(result);
      }
      const response = result ? result.text : pending
        ? await this.bridge.relayPromptForPendingAttachment(prompt, pending.kind, pending.fileName, relayOptions, ide)
        : await this.bridge.relayPrompt(prompt, relayOptions, ide);
      const final = flow.finish(result ?? { text: response });
      if (final.status === "done" || final.status === "question")
        this.stateStore.recordDelivered(this.channelKeyToNumber(channelId), final.reply, requestId, Date.now());
      return final.reply;
    } catch (error) {
      const failure = flow.fail(error);
      throw new Error(failure.reply);
    } finally {
      await pump?.drain();
      if (this.activeRequestByChannel.get(channelId) === requestId) {
        this.progressByChannel.delete(channelId);
        this.activeRequestByChannel.delete(channelId);
      }
      if (this.abortByChannel.get(channelId) === controller) {
        this.abortByChannel.delete(channelId);
      }
    }
  }

  private progressStatus(channelId: string): string {
    const progress = this.progressByChannel.get(channelId);
    if (!progress) {
      return "当前没有进行中的请求。";
    }
    const elapsed = Math.max(0, Math.round((Date.now() - progress.startedAt) / 1000));
    return `请求 #${progress.requestId} · ${progress.phase === "running" ? "执行中" : progress.phase}。已用时 ${elapsed} 秒。`;
  }

  private cancel(channelId: string): string {
    const requestId = this.activeRequestByChannel.get(channelId);
    const controller = this.abortByChannel.get(channelId);
    if (!requestId && !controller) {
      return "没有可取消的请求。";
    }
    controller?.abort();
    this.activeRequestByChannel.delete(channelId);
    this.progressByChannel.delete(channelId);
    return requestId
      ? `已取消进行中的请求 #${requestId}，队列会继续处理下一条。`
      : "已发出取消信号。";
  }

  private cancelAll(): string {
    const count = this.activeRequestByChannel.size;
    for (const controller of this.abortByChannel.values()) {
      controller.abort();
    }
    this.abortByChannel.clear();
    this.activeRequestByChannel.clear();
    this.progressByChannel.clear();
    return count > 0 ? `已取消 ${count} 个进行中的请求。` : "没有可取消的请求。";
  }

  private history(channelId: string, text: string): string {
    const arg = text.replace("/history", "").trim().toLowerCase();
    const chatId = this.channelKeyToNumber(channelId);
    if (arg === "clear") {
      const removed = this.stateStore.clearHistory(chatId);
      return removed > 0 ? `已清除 ${removed} 条历史记录。` : "历史记录已经是空的。";
    }
    let limit = Number(arg);
    if (!Number.isFinite(limit) || limit <= 0) {
      limit = 5;
    }
    limit = Math.min(limit, 10);
    const history = this.stateStore.getHistory(chatId, limit);
    if (history.length === 0) {
      return "还没有回复历史。";
    }
    return TextSecurityGuard.sanitizeOutbound(
      history.map((item, idx) => `${idx + 1}. [${new Date(item.at).toISOString()}] ${item.text}`).join("\n")
    );
  }

  ideLabel(channelId: string): string {
    const current = this.currentIde(channelId);
    return this.local.get(channelId)?.label ?? (current ? ideDisplayName(current) : "未连接");
  }

  private currentIde(channelId: string): IdeTarget | null {
    return this.local.get(channelId)?.info.ide ?? this.ideByChannel.get(channelId) ?? autoIde.current;
  }

  private ideFor(channelId: string): IdeTarget {
    return this.currentIde(channelId) ?? config.bridgeIdeTarget;
  }

  private async targets(channelId: string) {
    const source = this.provider(channelId);
    const [cdp, rows] = await Promise.all([this.bridge.routedTargets(), source?.windows() ?? []]);
    const current = this.local.get(channelId)?.info.target;
    const pages: (typeof cdp[number] & { local?: WindowInfo })[] = cdp.map(row => ({
      ...row, title: (source ? "CDP · " : "") + row.title,
      pinned: !current && row.pinned, onlyWindow: !current && row.onlyWindow
    }));
    for (const info of rows) {
      const ref = createHash("sha256").update("local:" + info.target).digest("hex").slice(0, 12);
      pages.push({ local: info, ide: info.ide, id: info.target, localIndex: 0, ref, pinned: current === info.target,
        onlyWindow: false, title: info.ide === "cursor" ? "本机窗口 · " + info.title : info.title });
    }
    return pages;
  }

  private async handleTarget(channelId: string, value: string): Promise<string> {
    const arg = value.replace("/target", "").trim().toLowerCase();
    const current = this.ideFor(channelId);
    if (!arg) return TextSecurityGuard.sanitizeOutbound(await this.bridge.targetStatus(current));
    const chat = this.local.get(channelId);
    if (this.activeRequestByChannel.has(channelId) || chat?.busy) return "请先结束当前任务再切换窗口。";
    const pending = this.pendingAttachmentByChannel.get(channelId);
    if (pending && Date.now() - pending.createdAt <= 900000) return "请先发送附件或用 /clearqueue 清理后再切换窗口。";
    const source = this.provider(channelId);
    this.switching.add(channelId);
    try {
      if (arg === "auto") {
        const result = chat ? undefined : await this.bridge.selectRoutedTarget("auto", current);
        chat?.close();
        this.local.delete(channelId);
        this.ideByChannel.delete(channelId);
        this.sessions.clear(channelId);
        if (!source) return TextSecurityGuard.sanitizeOutbound(result!.text);
        this.resetSession(channelId);
        await this.refreshIde(channelId);
        return "已改回自动选择，当前为 " + this.ideLabel(channelId) + "。";
      }
      const button = /^(\d+) #([a-f0-9]{12})$/.exec(arg);
      const index = Number(button?.[1] ?? arg);
      if (!Number.isInteger(index) || index <= 0) return "目标无效。请使用 /target <序号> 或 /target auto。";
      let ref = button?.[2];
      if (source) {
        const rows = await this.targets(channelId);
        const row = ref ? rows.find(r => r.ref === ref) : rows[index - 1];
        if (!row) return "窗口已关闭或列表已变化，请重新打开「切换已有窗口」。";
        if (row.local) {
          if (row.id !== chat?.info.target) {
            const next = new LocalChat(row.local, source);
            chat?.close();
            this.local.set(channelId, next);
            this.ideByChannel.delete(channelId);
            this.resetSession(channelId);
          }
          return TextSecurityGuard.sanitizeOutbound(await this.local.get(channelId)!.describe("/target"));
        }
        ref = row.ref;
      }
      const result = await this.bridge.selectRoutedTarget(index, current, ref);
      if (result.ide) {
        chat?.close();
        this.local.delete(channelId);
        if (source) this.resetSession(channelId);
        else this.sessions.clear(channelId);
        this.ideByChannel.set(channelId, result.ide);
      }
      return TextSecurityGuard.sanitizeOutbound(result.text);
    } finally {
      this.switching.delete(channelId);
    }
  }

  private channelKeyToNumber(channelId: string): number {
    let hash = 0;
    for (let i = 0; i < channelId.length; i += 1) {
      hash = (hash * 31 + channelId.charCodeAt(i)) >>> 0;
    }
    return hash;
  }

  private helpText(channelId: string): string {
    const ide = this.ideFor(channelId);
    const local = this.isLocal(channelId);
    return [
      `Courier 命令（当前${this.ideLabel(channelId)}）：`,
      ...(local ? [
        "本机入口无需调试。用 /sessions 选择已有项目，/targets 可选择 CDP 调试窗口。",
        "/question  查看提问，/pick 1  选择，/answer 内容  自填，/submit  提交选择",
        "/stop  停止可控任务，/restore  还原 Cursor 窗口",
        "模式、模型、用量和附件需要 CDP 窗口。"
      ] : []),
      ...(/^(?:qq|wecom|wechat|feishu|discord)[:-]/.test(channelId) ? ["发送「菜单」打开快捷操作。「重开 Cursor」和「重开 Codex」可将普通窗口改为调试启动。"] : []),
      ...(!local ? [
        ideSupportsDebugMode(ide) ? "/mode ask|code|plan|debug  切换模式" : "/mode ask|code|plan  切换模式",
        "/model [模型名]  查看或切换模型",
        "/context  上下文用量",
        "/usage  用量状态"
      ] : []),
      "/newchat  在当前入口新建对话",
      "/newchat here  在已选 Codex 本机会话的项目中新建对话",
      "/progress  当前请求进度",
      "切换会话 或 /sessions  列出当前窗口的会话",
      "会话2 或 /session 2  选择列表里的会话，不发送任务",
      "/cancel [all]  取消当前等待并放行队列",
      "/restart  重启 Courier 服务（不关 IDE）",
      "/last  上一条助手回复",
      "/choose A|B|C|D [自定义]  回答助手提问",
      "/history [条数|clear]  历史记录",
      "/chats 或 /targets  列出本机入口和调试窗口",
      "/target <序号>|auto  把当前对话发到这个窗口，或改回自动",
      "/launch [cursor|codex]  启动 Cursor 或 Codex，并打开远程调试",
      "/diag  诊断",
      "/whoami  查看 QQ openid，或企业微信智能机器人 userid",
      ...(!local ? ["/queue  查看待发送的图片或文件", "/clearqueue  清掉待发送的附件"] : [])
    ].join("\n");
  }

  private takePendingAttachment(
    channelId: string
  ): { ide: IdeTarget; kind: "photo" | "document"; createdAt: number; fileName?: string } | undefined {
    const pending = this.pendingAttachmentByChannel.get(channelId);
    if (!pending) {
      return undefined;
    }
    this.pendingAttachmentByChannel.delete(channelId);
    if (Date.now() - pending.createdAt > 15 * 60 * 1000) {
      return undefined;
    }
    return pending;
  }
}

