import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { config } from "../config";
import { logger } from "../logger";
import { AgentProgressEvent } from "../types";
import { CommandRouter } from "./CommandRouter";
import { noIdeMessage, menuText, QuickMenu } from "./quickMenu";
import { WeComMenuCards } from "./wecomMenuCards";
import { finalDisplay, previewText, TextProgress } from "./liveReply";
import { notificationHub } from "./NotificationHub";
import { MessageDeduper, splitMessage } from "./weixinCrypto";
import { decryptAibotMedia, filenameFromContentDisposition, sanitizeFileName } from "./wecomAibotCrypto";
import { collectWecomAibotInbound, stripWecomMention, WecomAibotBody } from "./wecomAibotMessages";

const STREAM_MAX_CHARS = 20000;
const MEDIA_MAX_BYTES = 15 * 1024 * 1024;
const HEARTBEAT_MS = 30_000;

interface AibotFrame {
  cmd?: string;
  headers?: { req_id?: string };
  errcode?: number;
  errmsg?: string;
  body?: WecomAibotBody & {
    msgid?: string;
    chatid?: string;
    chattype?: string;
    from?: { userid?: string };
    event?: { eventtype?: string; event_key?: string; task_id?: string };
  };
}

export class WeComAibotService {
  private readonly router = new CommandRouter();
  private readonly menus = new WeComMenuCards();
  private readonly deduper = new MessageDeduper();
  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private socketGeneration = 0;
  private stopped = false;
  private authenticated = false;
  private registered = false;
  private missedPong = 0;
  // Serialize updates to one stream without blocking time-sensitive card callbacks on other requests.
  private readonly replies = new Map<string, Promise<boolean>>();
  private readonly pendingAcks = new Map<string, (ok: boolean) => void>();
  /** Serialize Cursor jobs per userid so overlapping WeCom prompts do not race one Composer. */
  private readonly userQueue = new Map<string, Promise<void>>();
  private readonly userQueueDepth = new Map<string, number>();

  enabled(): boolean {
    return config.wecomAibot.enabled && this.hasRequiredConfig();
  }

  start(): void {
    if (!config.wecomAibot.enabled) {
      logger.info("WeCom intelligent robot adapter disabled");
      return;
    }
    if (!this.hasRequiredConfig()) {
      logger.warn("WeCom intelligent robot enabled but bot id / secret is incomplete");
      return;
    }
    this.stopped = false;
    this.registerNotifier();
    this.connect();
    logger.info("WeCom intelligent robot adapter connecting (WebSocket, no public URL required)");
  }

  async notifyAllowedUsers(text: string): Promise<void> {
    if (!this.enabled() || !this.authenticated) {
      return;
    }
    for (const userId of config.wecomAibot.allowedUserIds) {
      try {
        await this.sendCmd(`aibot_send_msg-${Date.now()}-${userId}`, "aibot_send_msg", {
          chatid: userId,
          msgtype: "markdown",
          markdown: { content: clipStream(text) }
        });
      } catch (error) {
        logger.warn({ error, userId }, "WeCom intelligent robot notify failed");
      }
    }
  }

  private hasRequiredConfig(): boolean {
    return Boolean(config.wecomAibot.botId && config.wecomAibot.secret);
  }

  private registerNotifier(): void {
    if (this.registered) {
      return;
    }
    this.registered = true;
    notificationHub.register("wecom-aibot", (text) => this.notifyAllowedUsers(text));
  }

  private connect(): void {
    if (this.stopped) {
      return;
    }
    const generation = ++this.socketGeneration;
    this.clearSocket();
    const ws = new WebSocket(config.wecomAibot.wsUrl, { perMessageDeflate: false });
    this.ws = ws;
    ws.on("open", () => {
      if (generation !== this.socketGeneration) {
        return;
      }
      this.authenticated = false;
      this.missedPong = 0;
      const reqId = `aibot_subscribe-${Date.now()}`;
      this.sendRaw({
        cmd: "aibot_subscribe",
        headers: { req_id: reqId },
        body: {
          bot_id: config.wecomAibot.botId,
          secret: config.wecomAibot.secret
        }
      });
      logger.info("WeCom intelligent robot auth frame sent");
    });
    ws.on("message", (data) => {
      if (generation !== this.socketGeneration) {
        return;
      }
      const raw = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
      this.onSocketMessage(raw);
    });
    ws.on("close", (code, reason) => {
      if (generation !== this.socketGeneration) {
        return;
      }
      const reasonText = Buffer.isBuffer(reason) ? reason.toString("utf8") : "";
      logger.info({ code, reason: reasonText }, "WeCom intelligent robot websocket closed");
      this.authenticated = false;
      this.stopHeartbeat();
      this.failPendingAck();
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    });
    ws.on("error", (error) => {
      logger.warn({ message: error.message }, "WeCom intelligent robot websocket error");
    });
  }

  private onSocketMessage(raw: string): void {
    let frame: AibotFrame;
    try {
      frame = JSON.parse(raw.replace(/[\u0000-\u0008\u000B-\u000D\u000E-\u001F]/g, "")) as AibotFrame;
    } catch (error) {
      logger.warn({ error }, "WeCom intelligent robot frame parse failed");
      return;
    }
    const reqId = frame.headers?.req_id ?? "";
    const event = frame.body?.event?.eventtype;
    if (frame.cmd === "aibot_msg_callback" ||
        (frame.cmd === "aibot_event_callback" && (event === "template_card_event" || event === "enter_chat"))) {
      void this.handleMessage(frame).catch((error) => {
        logger.warn({ error }, "WeCom intelligent robot message handling failed");
      });
      return;
    }
    if (frame.cmd === "aibot_event_callback") {
      if (event === "disconnected_event") {
        logger.warn("WeCom intelligent robot disconnected because another connection took over");
      }
      return;
    }
    if (reqId.startsWith("aibot_subscribe")) {
      if (frame.errcode !== 0) {
        logger.error({ errcode: frame.errcode, errmsg: frame.errmsg }, "WeCom intelligent robot auth failed");
        this.ws?.close();
        return;
      }
      this.authenticated = true;
      this.reconnectAttempt = 0;
      this.startHeartbeat();
      logger.info("WeCom intelligent robot authenticated");
      return;
    }
    if (reqId.startsWith("ping")) {
      this.missedPong = 0;
      return;
    }
    this.pendingAcks.get(reqId)?.(frame.errcode === 0);
  }

  private async handleMessage(frame: AibotFrame): Promise<void> {
    const body = frame.body;
    const reqId = frame.headers?.req_id ?? "";
    if (!body || !reqId) {
      return;
    }
    const userId = body.from?.userid ?? "";
    const msgId = body.msgid ?? "";
    if (this.deduper.seenBefore(`wecom-aibot:${frame.cmd}:${msgId || reqId}`)) {
      return;
    }
    const chatType = body.chattype === "group" ? "group" : "single";
    const channelId =
      chatType === "group" ? `wecom-aibot-group:${body.chatid ?? ""}:${userId}` : `wecom-aibot:${userId}`;
    const inbound = collectWecomAibotInbound(body);
    const rawText = stripWecomMention(inbound.text);
    logger.info(
      { userId, chatType, msgType: body.msgtype, media: inbound.media.length },
      "WeCom intelligent robot message received"
    );

    if (frame.cmd === "aibot_event_callback") {
      if (!userId || (config.wecomAibot.allowedUserIds.length && !config.wecomAibot.allowedUserIds.includes(userId))) return;
      if (body.event?.eventtype === "enter_chat" && chatType === "single") {
        await this.replyMenu(channelId, reqId, await this.router.mainMenu(channelId), true);
      } else if (body.event?.eventtype === "template_card_event") {
        const chatId = chatType === "group" ? body.chatid : userId;
        const { task_id: taskId, event_key: key } = body.event;
        if (!chatId || !taskId || !key) return;
        const action = this.menus.take(channelId, taskId, key);
        if (action) await this.handleCardAction(channelId, reqId, userId, chatId, taskId, action.input);
      }
      return;
    }
    if (this.isIdentityCommand(rawText)) {
      await this.replyText(reqId, this.identityText(userId, chatType, body.chatid ?? ""));
      return;
    }
    if (config.wecomAibot.allowedUserIds.length > 0 && userId && !config.wecomAibot.allowedUserIds.includes(userId)) {
      await this.replyText(
        reqId,
        `未授权用户。\n你的 userid：\n${userId}\n请写入 WECOM_AIBOT_ALLOWED_USER_IDS 后重启 Courier。`
      );
      return;
    }
    if (!userId) {
      return;
    }
    if (inbound.media.length > 0) {
      await this.enqueueUserJob(
        userId,
        reqId,
        () => this.handleMedia(channelId, reqId, rawText, inbound.media)
      );
      return;
    }
    const text = await this.router.prepareImInput(channelId, rawText);
    if (typeof text !== "string") {
      await this.replyMenu(channelId, reqId, text);
      return;
    }
    if (!text) {
      await this.replyText(reqId, "暂不支持这种消息。请发送文字、图片或文件。");
      return;
    }
    if (!this.isRelayText(text)) {
      await this.relayText(channelId, reqId, text);
      return;
    }
    await this.enqueueUserJob(userId, reqId, () => this.relayText(channelId, reqId, text));
  }

  private async replyMenu(channelId: string, reqId: string, menu: QuickMenu, welcome = false): Promise<void> {
    const cmd = welcome ? "aibot_respond_welcome_msg" : "aibot_respond_msg";
    const ok = await this.sendCmd(reqId, cmd, {
      msgtype: "template_card", template_card: this.menus.create(channelId, menu)
    });
    if (!ok && !welcome) await this.replyText(reqId, menuText(menu));
  }

  private async handleCardAction(
    channelId: string, reqId: string, userId: string, chatId: string, taskId: string, input: string
  ): Promise<void> {
    const text = await this.router.prepareImInput(channelId, input);
    // A target change must finish before the replacement card reads its IDE title.
    const targetReply = typeof text === "string" && text.startsWith("/target ")
      ? await this.router.handle(channelId, text).catch(error => {
        logger.warn({ error }, "WeCom window selection failed");
        return "切换窗口失败，请重新打开「切换已有窗口」。";
      })
      : undefined;
    // Event req_id is only valid for a card update. Send command results to the originating chat.
    const next = typeof text === "string" ? await this.router.mainMenu(channelId) : text;
    const updated = this.sendCmd(reqId, "aibot_respond_update_msg", {
      response_type: "update_template_card", userids: [userId],
      template_card: this.menus.create(channelId, next, taskId)
    });
    if (typeof text !== "string") {
      if (!await updated) await this.sendCardResult(chatId, menuText(text));
      return;
    }
    const run = async () => {
      let reply: string;
      try {
        const updates = new TextProgress((content) => this.sendCardResult(chatId, content));
        reply = targetReply ?? await this.router.handle(channelId, text, { onProgress: (event) => updates.update(event) });
      } catch (error) {
        logger.warn({ error }, "WeCom card action failed");
        reply = "请求失败，请查看 Courier 日志。";
      }
      await this.sendCardResult(chatId, reply);
    };
    if (this.isRelayText(text)) {
      await this.enqueueUserJob(userId, reqId, run, chatId);
    } else {
      await run();
    }
    await updated;
  }

  private async sendCardResult(chatId: string, text: string): Promise<void> {
    for (const content of splitMessage(text || "（空回复）", 1300)) {
      const ok = await this.sendCmd(`aibot_send_msg-${randomUUID()}`, "aibot_send_msg", {
        chatid: chatId, msgtype: "markdown", markdown: { content }
      });
      if (!ok) logger.warn("WeCom card result delivery failed");
    }
  }

  private async enqueueUserJob(userId: string, reqId: string, job: () => Promise<void>, eventChatId?: string): Promise<void> {
    const depth = (this.userQueueDepth.get(userId) ?? 0) + 1;
    this.userQueueDepth.set(userId, depth);
    const notifyQueued = async () => {
      if (depth <= 1) return;
      const notice = `已收到，前面还有 ${depth - 1} 个任务在跑，会按顺序单独回复，不会混在一起。`;
      if (eventChatId) await this.sendCardResult(eventChatId, notice);
      else await this.pushStream(reqId, `stream-${reqId}`, notice, false);
    };
    // Reserve the queue slot before awaiting the notice, even if a later card gets a faster ACK.
    const previous = this.userQueue.get(userId) ?? Promise.resolve();
    const run = Promise.all([previous.catch(() => undefined), notifyQueued()]).then(job);
    this.userQueue.set(userId, run);
    try {
      await run;
    } finally {
      if (this.userQueue.get(userId) === run) this.userQueue.delete(userId);
      const left = (this.userQueueDepth.get(userId) ?? 1) - 1;
      if (left > 0) this.userQueueDepth.set(userId, left);
      else this.userQueueDepth.delete(userId);
    }
  }

  private async handleMedia(
    channelId: string,
    reqId: string,
    text: string,
    media: Array<{ kind: "image" | "file"; url: string; aeskey: string }>
  ): Promise<void> {
    const streamId = `stream-${reqId}`;
    try {
      if (!await this.router.refreshIde(channelId)) return this.replyText(reqId, noIdeMessage);
      let lastReply = "";
      let latest: AgentProgressEvent | undefined;
      const preview = this.livePreview(channelId, reqId, streamId);
      for (let index = 0; index < media.length; index += 1) {
        const item = media[index];
        if (!item) {
          continue;
        }
        const downloaded = await this.downloadMedia(item);
        const isLast = index === media.length - 1;
        const prompt = isLast ? text.trim() : "";
        const options: {
          fileName: string;
          mimeType?: string;
          prompt?: string;
          onProgress?: (event: AgentProgressEvent) => Promise<void>;
        } = { fileName: downloaded.fileName };
        if (downloaded.mimeType) {
          options.mimeType = downloaded.mimeType;
        }
        if (prompt && this.isRelayText(prompt)) {
          options.prompt = prompt;
          options.onProgress = async (event) => {
            latest = event;
            await preview(event);
          };
          await this.pushStream(reqId, streamId, `已收到${item.kind === "image" ? "图片" : "文件"}，正在转发给 ${this.router.ideLabel(channelId)}…`, false);
          lastReply = await this.router.attachMedia(
            channelId,
            downloaded.path,
            item.kind === "image" ? "photo" : "document",
            options
          );
        } else {
          lastReply = await this.router.attachMedia(channelId, downloaded.path, item.kind === "image" ? "photo" : "document", options);
        }
      }
      await this.finishLiveReply(channelId, reqId, streamId, latest, lastReply || "附件已处理。");
    } catch (error) {
      logger.warn({ error, channelId }, "WeCom intelligent robot media failed");
      await this.replyText(reqId, "图片或文件下载失败。请再发一次，或把文件存到电脑后用 /attach 绝对路径。");
    }
  }

  private async relayText(channelId: string, reqId: string, text: string): Promise<void> {
    if (!this.isRelayText(text)) {
      await this.replyText(reqId, await this.router.handle(channelId, text));
      return;
    }
    const streamId = `stream-${reqId}`;
    if (!await this.router.refreshIde(channelId)) return this.replyText(reqId, noIdeMessage);
    await this.pushStream(reqId, streamId, `已转发给 ${this.router.ideLabel(channelId)}，正在同步回复…`, false);
    try {
      let latest: AgentProgressEvent | undefined;
      const preview = this.livePreview(channelId, reqId, streamId);
      const reply = await this.router.handle(channelId, text, {
        onProgress: async (event) => {
          latest = event;
          await preview(event);
        }
      });
      await this.finishLiveReply(channelId, reqId, streamId, latest, reply);
    } catch (error) {
      logger.warn({ error, channelId }, "WeCom intelligent robot relay failed");
      await this.pushStream(reqId, streamId, "请求失败，请查看 Courier 日志。", true);
    }
  }

  private async replyText(reqId: string, text: string): Promise<void> {
    const streamId = `stream-${reqId}`;
    await this.pushStream(reqId, streamId, text, true);
  }

  private livePreview(channelId: string, reqId: string, streamId: string) {
    const chatId = channelId.split(":")[1];
    const fallback = new TextProgress((text) => this.sendCardResult(chatId!, text));
    let streaming = true;
    return async (event: AgentProgressEvent) => {
      if (streaming) streaming = await this.pushStream(reqId, streamId, previewText(event), false);
      if (!streaming && chatId) await fallback.update(event);
    };
  }

  private async finishLiveReply(
    channelId: string, reqId: string, streamId: string, latest: AgentProgressEvent | undefined, reply: string
  ): Promise<void> {
    const display = finalDisplay(latest, reply);
    const full = display.length <= STREAM_MAX_CHARS ? display : reply;
    const accepted = await this.pushStream(reqId, streamId, full, true);
    const chatId = channelId.split(":")[1];
    if (chatId && (!accepted || full.length > STREAM_MAX_CHARS)) {
      await this.sendCardResult(chatId, accepted ? full.slice(STREAM_MAX_CHARS) : reply);
    }
  }

  private async pushStream(reqId: string, streamId: string, content: string, finish: boolean): Promise<boolean> {
    return this.sendCmd(reqId, "aibot_respond_msg", {
      msgtype: "stream",
      stream: {
        id: streamId,
        finish,
        content: finish ? content.slice(0, STREAM_MAX_CHARS) || "（空回复）" : clipStream(content)
      }
    });
  }

  private async downloadMedia(item: { kind: "image" | "file"; url: string; aeskey: string }): Promise<{
    path: string;
    fileName: string;
    mimeType?: string;
  }> {
    const response = await fetch(item.url);
    if (!response.ok) {
      throw new Error(`WeCom media download failed: ${response.status}`);
    }
    const encrypted = Buffer.from(await response.arrayBuffer());
    if (encrypted.length > MEDIA_MAX_BYTES) {
      throw new Error("WeCom media exceeds size limit");
    }
    const plain = item.aeskey ? decryptAibotMedia(encrypted, item.aeskey) : encrypted;
    const headerName = filenameFromContentDisposition(response.headers.get("content-disposition"));
    const fileName = headerName || sniffedFileName(plain, item.kind);
    const downloadDir = join(process.cwd(), "tmp", "wecom-aibot");
    mkdirSync(downloadDir, { recursive: true });
    const filePath = join(downloadDir, `${Date.now()}-${sanitizeFileName(fileName) || fileName}`);
    await writeFile(filePath, plain);
    const downloaded: { path: string; fileName: string; mimeType?: string } = { path: filePath, fileName };
    const mime = mimeFromName(fileName);
    if (mime) {
      downloaded.mimeType = mime;
    }
    logger.info({ filePath, bytes: plain.length, kind: item.kind }, "WeCom intelligent robot media saved");
    return downloaded;
  }

  private async sendCmd(reqId: string, cmd: string, body: Record<string, unknown>): Promise<boolean> {
    const prior = this.replies.get(reqId) ?? Promise.resolve(true);
    const run = prior.then(() => this.sendCmdNow(reqId, cmd, body)).catch((error) => {
      this.pendingAcks.get(reqId)?.(false);
      logger.warn({ error, cmd }, "WeCom intelligent robot send failed");
      return false;
    });
    this.replies.set(reqId, run);
    try {
      return await run;
    } finally {
      if (this.replies.get(reqId) === run) this.replies.delete(reqId);
    }
  }

  private sendCmdNow(reqId: string, cmd: string, body: Record<string, unknown>): Promise<boolean> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(reqId);
        logger.warn({ cmd }, "WeCom intelligent robot reply ack timeout");
        resolve(false);
      }, 8000);
      this.pendingAcks.set(reqId, (ok) => {
        this.pendingAcks.delete(reqId);
        clearTimeout(timer);
        resolve(ok);
      });
      this.sendRaw({ cmd, headers: { req_id: reqId }, body });
    });
  }

  private sendRaw(frame: unknown): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    this.ws.send(JSON.stringify(frame));
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.missedPong >= 3) {
        logger.warn("WeCom intelligent robot heartbeat timed out, reconnecting");
        this.ws?.close();
        return;
      }
      this.missedPong += 1;
      this.sendRaw({
        cmd: "ping",
        headers: { req_id: `ping-${Date.now()}` }
      });
    }, HEARTBEAT_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped) {
      return;
    }
    this.reconnectAttempt += 1;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.reconnectAttempt, 5));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private failPendingAck(): void {
    for (const done of this.pendingAcks.values()) done(false);
  }

  private clearSocket(): void {
    this.stopHeartbeat();
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.close();
    }
  }

  private isIdentityCommand(text: string): boolean {
    const value = text.trim().toLowerCase();
    return value === "/whoami" || value === "/id" || value === "/userid";
  }

  private identityText(userId: string, chatType: string, chatId: string): string {
    if (chatType === "group") {
      return [`群聊 chatid（仅供排查）：`, chatId || "（空）", "", "你的 userid：", userId || "（空）"].join("\n");
    }
    return ["你的企业微信 userid（填入 WECOM_AIBOT_ALLOWED_USER_IDS）：", userId || "（空）"].join("\n");
  }

  private isRelayText(text: string): boolean {
    const value = text.trim();
    if (!value.startsWith("/")) {
      return true;
    }
    return /^\/(resume|choose)(\s|$)/i.test(value);
  }
}

function clipStream(text: string): string {
  const value = text.trim() || "（空回复）";
  if (value.length <= STREAM_MAX_CHARS) {
    return value;
  }
  return `${value.slice(0, STREAM_MAX_CHARS - 20)}\n\n…（已截断）`;
}

function sniffedFileName(buffer: Buffer, kind: "image" | "file"): string {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return "wecom-image.png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "wecom-image.jpg";
  }
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString("utf8") === "%PDF") {
    return "wecom-file.pdf";
  }
  if (buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b) {
    return "wecom-file.zip";
  }
  return kind === "image" ? "wecom-image.jpg" : "wecom-file.bin";
}

function mimeFromName(fileName: string): string | undefined {
  const ext = extname(fileName).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  if (ext === ".pdf") return "application/pdf";
  if (ext === ".txt") return "text/plain";
  if (ext === ".md") return "text/markdown";
  if (ext === ".json") return "application/json";
  if (ext === ".zip") return "application/zip";
  return undefined;
}
