import { AgentProgressEvent, SendPromptOptions } from "../types";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import { logger } from "../logger";
import { wait } from "./BaseCdpClient";

export interface TurnRow {
  id: string;
  kind: "assistant" | "activity";
  text: string;
}

export interface DesktopTurn {
  key: string;
  prompt: string;
  rows: TurnRow[];
  stop: boolean;
  liveTail?: boolean;
  busy: boolean;
  finalized: boolean;
  stopped: boolean;
}

/** Read rendered assistant messages and public activity headers only. Never open collapsed details. */
export function turnExpression(ide: "cursor" | "codex", selector: string): string {
  return String.raw`(() => {
    const cursor = ${ide === "cursor"};
    const configured = ${JSON.stringify(selector)};
    const list = (root, selector) => Array.from(root.querySelectorAll(selector));
    const attr = (el, key) => el?.getAttribute(key) || '';
    const visible = el => el && !el.closest('[hidden],[aria-hidden="true"],[inert],[data-app-shell-active-page="false"]') && el.getClientRects().length > 0;
    const read = el => visible(el) ? String(el.innerText || '').replace(/\r\n/g, '\n').trim() : '';
    const first = text => text.split('\n').map(s => s.trim()).find(Boolean) || '';
    const stop = list(document, 'button,[role="button"]').some(el => {
      const name = (attr(el, 'aria-label') || attr(el, 'title') || read(el)).trim();
      return visible(el) && /^(stop( generating| response| streaming| turn| agent| task)?|停止(生成|回答|回复|运行|任务)?|中止)(\s|$|\()/i.test(name);
    });
    const rows = [];
    let key = '', prompt = '', busy = false, liveTail = false, finalized = false, stopped = false;
    const assistant = (el, id) => {
      if (!el || el.closest('[data-message-kind="thinking"],[data-message-kind="tool"],[data-message-role="user"],[data-message-author-role="user"],[data-testid*="reasoning"],[data-testid*="thinking"],[data-testid*="tool-call"],[data-message-kind="human"]')) return;
      let text = read(el);
      for (const block of list(el, 'pre').filter(visible)) {
        const code = read(block.querySelector('code') || block);
        const fence = String.fromCharCode(96).repeat(3);
        const rendered = read(block);
        const end = stop && text.endsWith(rendered) ? '' : '\n' + fence;
        if (rendered && code && !code.includes(fence)) text = text.replace(rendered, () => fence + '\n' + code + end);
      }
      if (text) rows.push({kind:'assistant', id:'a:' + id, text});
    };
    const activity = (el, id, thinking = false) => {
      if (!visible(el)) return;
      const header = el.querySelector('summary,[data-testid*="header"],[role="button"][aria-expanded],button[aria-expanded]');
      const label = first(read(header) || read(el));
      const thought = thinking || /^(thinking|thought|reasoning|思考|推理)/i.test(label);
      const text = thought ? (/^(thought|已思考)/i.test(label) ? '思考完成' : '思考中') : label.slice(0, 180);
      if (/^(stopped|cancelled|canceled|已停止|已取消|已中断)/i.test(text)) stopped = true;
      if (text) rows.push({kind:'activity', id:'s:' + id, text});
    };

    const human = '[data-conversation-role="user"],[data-message-author-role="user"],[data-message-role="user"],[data-message-kind="human"],[data-message-kind="user"],[data-testid="user-message"],.composer-human-message';
    const transcript = cursor ? list(document, '.virtualized-composer-messages-row').filter(visible) : [];
    if (transcript.length) {
      const items = transcript.map(el => {
        const get = name => attr(el,name) || attr(el.querySelector('[' + name + ']'), name);
        return { el, kind:get('data-react-transcript-row-kind'), role:get('data-message-kind'),
          row:get('data-find-row-key') || get('data-react-transcript-row-key'), pair:get('data-pair-index'),
          bubbles:get('data-find-bubble-ids'), tool:get('data-tool-status') };
      });
      const index = items.findLastIndex(r => /^human:/.test(r.row) || /^(human|user)$/i.test(r.role) || /^human/i.test(r.kind));
      const user = items[index];
      const pair = user?.pair || items.findLast(r => r.pair)?.pair || '';
      key = pair || user?.row || '';
      prompt = read(user?.el);
      const after = items.slice(index + 1);
      for (const r of after) {
        if (pair && r.pair && pair !== r.pair && !/^tail-status:/.test(r.row)) continue;
        const id = r.bubbles || r.row || String(rows.length);
        const type = r.kind + ' ' + r.row + ' ' + r.role;
        if (/turn-?actions/i.test(type)) { finalized = true; continue; }
        if (/tail-?status/i.test(type)) liveTail = true;
        if (/loading|running|pending/i.test(r.tool)) busy = true;
        if (/tail-?status|thinking|reasoning|activity|work-?group|tool/i.test(type) || r.tool) {
          activity(r.el, id, /thinking|reasoning/i.test(type));
        } else if (/assistant|markdown/i.test(type) || r.el.querySelector('.agent-transcript-row-markdown')) {
          const body = r.el.querySelector('.agent-transcript-row-markdown,.anysphere-markdown-container-root');
          assistant(body || r.el, id);
        }
      }
    } else {
      // Codex keeps background chats mounted. A visible turn can itself use display:contents.
      const turns = list(document, '[data-content-search-turn-key]').filter(el =>
        visible(el) || visible(el.querySelector('[data-local-conversation-user-anchor],[data-conversation-role]')));
      const root = turns.at(-1) || document;
      key = attr(turns.at(-1), 'data-content-search-turn-key');
      const lastUser = list(root, human).filter(visible).at(-1);
      prompt = read(lastUser);
      const afterUser = el => !lastUser || Boolean(lastUser.compareDocumentPosition(el) & 4) && !lastUser.contains(el);
      const md = '[data-markdown-text-style="assistant-message"],[data-message-author-role="assistant"],[data-message-role="assistant"],[data-message-kind="assistant"],[data-message-role="ai"],[data-react-transcript-row-kind="assistantMarkdown"],.agent-transcript-row-markdown';
      const step = '[data-tool-status],[data-testid*="activity"],[data-testid*="tool-call"],[data-testid*="reasoning"],[data-testid*="thinking"],[role="status"],[role="button"],button,summary';
      const nodes = list(root, md + ',' + step).filter(el => visible(el) && afterUser(el));
      const covered = new Set();
      let n = 0, s = 0;
      for (const el of nodes) {
        if (el.closest(human) || el.closest('nav,aside,form,[contenteditable="true"]')) continue;
        let parent = el.parentElement;
        while (parent && !covered.has(parent)) parent = parent.parentElement;
        if (parent) continue;
        const id = attr(el,'data-message-id') || attr(el,'data-content-search-item-key') || attr(el,'data-item-id');
        if (el.matches(md)) {
          assistant(el, id || String(n++));
          if (el.closest('[data-local-conversation-final-assistant="true"]') || el.querySelector('[data-local-conversation-final-assistant="true"]')) finalized = true;
        } else {
          const tag = attr(el,'data-testid');
          if (root === document && !lastUser && !tag && !attr(el,'data-tool-status')) continue;
          if (!tag && !attr(el,'data-tool-status') && !el.matches('summary,[role="status"],[aria-expanded]') &&
              !/^(ran |running |searched |searching |explored |exploring |read |reading |edited |editing |worked for |waiting |waited |thought |thinking|思考|已思考|已运行|正在|已搜索|已读取|已编辑|等待|已等待|已执行|执行中)/i.test(read(el))) continue;
          if (/loading|running|pending/i.test(attr(el,'data-tool-status'))) busy = true;
          activity(el, id || String(s++), /thinking|reasoning/i.test(tag));
        }
        covered.add(el);
      }
      if (!rows.some(r => r.kind === 'assistant') && configured) {
        try {
          const fallback = list(root,configured).filter(el => visible(el) && afterUser(el) && !el.closest(human + ',nav,aside,form,[contenteditable="true"],[data-tool-status]')).at(-1);
          if (fallback) assistant(fallback, 'fallback');
        } catch { /* a custom selector must not stop capture */ }
      }
    }
    return {key, prompt, rows, stop, busy:busy && !finalized, liveTail:liveTail && !finalized, finalized, stopped};
  })()`;
}

export function assistantText(turn: DesktopTurn | null): string {
  return turn?.rows.filter(row => row.kind === "assistant").map(row => row.text).join("\n\n").trim() ?? "";
}

const compact = (s: string) => s.replace(/\s+/g, "").toLowerCase();

function phaseOf(label: string): AgentProgressEvent["phase"] {
  if (/思考|thinking/i.test(label)) return "thinking";
  if (/等待|waiting|waited/i.test(label)) return "waiting";
  return "working";
}

/** Keep off-screen bubbles while replacing the text of a still-streaming row in place. */
export class TurnTracker {
  private readonly rows = new Map<string, TurnRow>();
  private readonly baselineRows = new Map<string, string>();
  private key = "";
  private started = false;
  private sawStop = false;
  private quietSince = 0;
  private lastDisplay = "";
  private answer = "";
  private readonly prompt: string;
  constructor(private readonly baseline: DesktopTurn | null, prompt: string) {
    this.prompt = compact(prompt);
    for (const row of baseline?.rows ?? []) this.baselineRows.set(row.id, row.text);
  }

  observe(turn: DesktopTurn, now: number): { progress?: AgentProgressEvent; result?: string; stopped?: boolean } {
    const result: { progress?: AgentProgressEvent; result?: string; stopped?: boolean } = {};
    const different = Boolean(turn.key && this.baseline?.key !== turn.key);
    const visiblePrompt = compact(turn.prompt);
    const matched = Boolean(this.prompt && (visiblePrompt.includes(this.prompt) ||
      (visiblePrompt.length >= 64 && this.prompt.startsWith(visiblePrompt.slice(0, 64)))));
    if (this.key && turn.key && turn.key !== this.key && !matched) return result;
    if (turn.prompt && !matched && different && this.baseline?.prompt && !this.key) return result;
    if (turn.stop) this.sawStop = true;
    const fresh = different || (matched && compact(this.baseline?.prompt ?? "") !== visiblePrompt);
    if (!this.started && (fresh || turn.stop || turn.busy || turn.liveTail || turn.rows.some(r => this.baselineRows.get(r.id) !== r.text))) {
      this.started = true;
    }
    if (!this.started) return result;
    if (turn.key && (fresh || !this.baseline?.key)) this.key = turn.key;
    for (const row of turn.rows) {
      if (!row.text || (!fresh && this.baselineRows.get(row.id) === row.text)) continue;
      if (row.kind === "assistant" && compact(row.text) === this.prompt && !turn.finalized) continue;
      const text = row.kind === "activity" ? row.text.replace(/\s+\d+(?:\.\d+)?\s*(?:ms|s|秒)\s*$/i, "").trim() : row.text;
      if (!text) continue;
      // A single activity header can cycle through several different steps. Preserve
      // distinct steps in arrival order while keeping the assistant bubble mutable.
      const key = row.kind === "activity" ? row.id + ":" + text : row.id;
      this.rows.set(key, { ...row, text });
    }
    if (!this.rows.size && (turn.stop || turn.busy || turn.liveTail)) {
      this.rows.set("start", { kind: "activity", id: "start", text: "执行中" });
    }
    const entries = [...this.rows.values()];
    const body = entries.filter(row => row.kind === "assistant").map(row => row.text).join("\n\n");
    const parts: string[] = [];
    for (const row of entries) {
      const part = row.kind === "assistant" ? row.text : "› " + row.text;
      if (row.kind === "assistant" || parts.at(-1) !== part) parts.push(part);
    }
    const display = parts.join("\n\n");
    if (display && display !== this.lastDisplay) {
      this.lastDisplay = display;
      this.answer = body;
      this.quietSince = 0;
      const last = entries.at(-1);
      const label = last?.kind === "activity" ? last.text : last ? "正在回复" : "执行中";
      result.progress = {
        phase: phaseOf(label), text: TextSecurityGuard.sanitizeOutbound(label),
        content: TextSecurityGuard.sanitizeOutbound(body), display: TextSecurityGuard.sanitizeOutbound(display)
      };
    }
    // A stale Cursor tail can survive a manual stop. A live tool always takes precedence.
    if (!turn.stopped && (turn.stop || turn.busy || (turn.liveTail && !this.sawStop))) {
      this.quietSince = 0;
    } else if (body || this.sawStop || turn.stopped) {
      if (!this.quietSince) this.quietSince = now;
      const settleMs = turn.stopped ? 800 : turn.finalized ? 1500 : this.sawStop && !turn.liveTail ? 3500 : 9000;
      if (now - this.quietSince >= settleMs) {
        result.stopped = turn.stopped || !body;
        result.result = turn.stopped ? [body, "任务已停止。"].filter(Boolean).join("\n\n") : body || "任务已停止，未收到正文。";
      }
    }
    return result;
  }

  timeout(): string | null {
    return this.answer ? this.answer + "\n\n（已到等待上限，以上是目前捕获的内容。）" : null;
  }
}

export async function watchDesktopTurn(
  read: () => Promise<DesktopTurn | null>, baseline: DesktopTurn | null, prompt: string,
  maxMs: number, options?: SendPromptOptions
): Promise<{text: string; turnId?: string; status: "delivered" | "stopped" | "interrupted"} | null> {
  const tracker = new TurnTracker(baseline, prompt);
  const deadline = maxMs > 0 ? Date.now() + maxMs : Infinity;
  let lastReadable = Date.now();
  while (Date.now() < deadline) {
    if (options?.signal?.aborted) return { text: "已取消等待，队列将继续处理。", status: "interrupted" };
    const turn = await read();
    if (!turn && Date.now() - lastReadable > 30000)
      return { text: tracker.timeout() || "窗口持续不可读，跟踪已中断，请核对电脑端。", status: "interrupted" };
    if (turn) {
      lastReadable = Date.now();
      const update = tracker.observe(turn, Date.now());
      if (update.progress && options?.onProgress) {
        try { await options.onProgress(update.progress); }
        catch (error) { logger.warn({ error }, "IM preview failed; continuing desktop capture"); }
      }
      if (update.result) return { text: update.result, status: update.stopped ? "stopped" : "delivered",
        turnId: TextSecurityGuard.sanitizeOutbound(turn.key || "").slice(0, 256) };
    }
    await wait(options?.onProgress ? 450 : 800);
  }
  const text = tracker.timeout();
  return text ? { text, status: "interrupted" } : null;
}
