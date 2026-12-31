import { BaseCdpClient, ClientDomains } from "../cdp/BaseCdpClient";
import { cursorUsage } from "./usage";
import { requireClearQueue } from "./outbox";
import { cursorQueue, type CursorFrame } from "./cursorUIA";
import { setTimeout as delay } from "node:timers/promises";
import { conflictingIde, usablePage } from "../cdp/AutoIde";
import { DesktopSessions, sessionExpression, SessionRow } from "../cdp/desktopSessions";
import { DesktopTurn, turnExpression } from "../cdp/desktopTurn";
import { CodexAutomationClient } from "../codex/CodexAutomationClient";
import { CodexCdpClient } from "../codex/CodexCdpClient";
import { CursorAutomationClient } from "../cursor/CursorAutomationClient";
import { CursorCdpClient } from "../cursor/CursorCdpClient";
import { config, ideDebugUrl } from "../config";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import { SendPromptOptions } from "../types";
import { sha } from "./store";
import { validAnswer } from "./codexQuestions";

type Ide = "cursor" | "codex";
export interface WindowInfo { target: string; ide: Ide; title: string; agentWindow?: boolean }

// Agents uses a separate renderer. Prefer its native adapter while keeping
// the IDE's CDP target. A running IDE must not hide a second native window.
export function mergeMobileWindows(debug: WindowInfo[], native: WindowInfo[]) {
  const merged = [...debug];
  const matched = new Set<number>();
  for (const row of native) {
    const i = debug.findIndex((w, index) => !matched.has(index) && w.ide === "cursor" && w.title.trim() === row.title.trim());
    if (i === -1) merged.push(row);
    else {
      matched.add(i);
      if (row.agentWindow) merged[i] = row;
    }
  }
  return merged;
}
export interface View {
  // Transient, display-only. Never participates in delivery, revision or history.
  agentPhase?: "thinking" | "thought" | "tool" | "responding";
  agentQueue?: { count:number; items:string[] };
  agentQueueUnknown?: boolean;
  images?: string[];
  target: string; session: string; title: string; revision: string; prompt: string; text: string;
  tabKey?: string; pickerKey?: string; turnId?: string; startedAt?: number; finishedAt?: number;
  workspace?: string;
  canSteer?: boolean;
  commandReview?: boolean;
  steers?: string[];
  steerOffsets?: number[];
  finalStart?: number;
  projectKey?: string;
  busy: boolean; stop: boolean; stopped?: boolean; failed?: boolean; question: string; choices: string[]; submit: boolean;
  asyncQuestion?: boolean; questionHidden?: boolean; questionHint?: string;
  selected?: number[]; freeform?: boolean; readOnly?: boolean; minimized?: boolean;
  freeformGroups?: number[]; customAnswered?: number[]; freeformGroup?: number;
  cursorApproval?: boolean;
  cursorProgress?: boolean;
  codexApproval?: boolean;
}
const clean = (value: string) => TextSecurityGuard.sanitizeOutbound(value).slice(0, 96000);
const stale = "当前窗口、会话或提问已经变化，请刷新后再操作。";

async function windows(ide: Ide): Promise<WindowInfo[]> {
  const url = ideDebugUrl(ide).replace(/\/$/, "");
  const signal = AbortSignal.timeout(1500);
  try {
    const [version, list] = await Promise.all(["/json/version", "/json/list"].map(async path =>
      (await fetch(url + path, { signal, redirect: "error" })).json()));
    if (conflictingIde(ide, version["User-Agent"]) || !Array.isArray(list)) return [];
    return list.filter(p => usablePage(ide, p) && /^[a-zA-Z0-9_-]+$/.test(p.id)).slice(0, 32)
      .map(p => ({ target: ide + ":" + p.id, ide, title: clean(String(p.title || ide)).slice(0, 180) }));
  } catch { return []; }
}

export async function listWindows() {
  return (await Promise.all([windows("cursor"), windows("codex")])).flat();
}

// Only address a single visible question. No generic dialog clicks, shell approvals or arbitrary selectors.
export function controlsExpression(action?: { index: number; question: string; choices: string[]; reply?: string }) {
  return String.raw`(() => {
    const action = ${JSON.stringify(action ?? null)};
    const visible = e => e && !e.closest('[aria-hidden="true"],[hidden],[inert],[data-app-shell-active-page="false"]') &&
      !e.disabled && e.getAttribute("aria-disabled")!=="true" && e.getClientRects().length;
    const all = (root, selector) => Array.from(root.querySelectorAll(selector)).filter(visible);
    const label = e => String(e.getAttribute('aria-label') || e.innerText || e.title || '').trim();
    const stops = all(document,'button,[role="button"]').filter(e =>
      /^(stop( generating| response| streaming| turn| agent| task)?|停止(生成|回答|回复|运行|任务)?|中止)(\s|$|\()/i.test(label(e)));
    if (action?.index === -1) {
      if (stops.length !== 1) return false;
      stops[0].click(); return true;
    }
    const blocked = 'nav,aside,[role="menu"],[role="alertdialog"],[data-testid*="approval" i],[data-testid*="permission" i],[data-is-secret="true"]';
    const groups = all(document,'[data-testid*="question"] [role="radiogroup"],[data-testid*="user-input-question"],[data-testid*="question-options"]')
      .filter(e=>!e.closest(blocked));
    // A single card can wrap one radiogroup. Never infer a target across sibling questions.
    const group = groups.find(e=>groups.every(n=>e===n || n.contains(e))) || null;
    const form = group?.closest('[data-testid*="user-input-question"],[data-testid*="request-user-input"]') ||
      group?.closest('[data-testid*="question"]') || group;
    const safe = form && !form.closest(blocked) && !form.querySelector('input[type="password"],[autocomplete*="password"],[autocomplete="one-time-code"],[data-is-secret="true"]');
    const fields = safe ? all(form,'textarea,input:not([type]),input[type="text"]') : [];
    const field = fields.length === 1 && !fields[0].readOnly && !fields[0].closest(blocked) &&
      fields[0].getAttribute("aria-readonly")!=="true" &&
      fields[0].closest('[data-testid*="freeform"],[data-testid*="question-answer"],[data-testid*="user-input-question"],[data-testid*="request-user-input"]') &&
      !fields[0].closest('[data-testid*="composer"],[role="search"],[contenteditable="true"]') ? fields[0] : null;
    const items = safe ? all(group, '[role="radio"],label:has(input[type="radio"]),[data-testid*="question-option"]')
      .filter(e=>!e.closest(blocked) && !e.querySelector('[role="radio"]')) : [];
    const choices = items.map(e=>label(e).slice(0,300));
    const question = safe && (choices.length || field) ? String(form.innerText || group.getAttribute('aria-label') || '').trim().slice(0,2000) : '';
    const submit = question ? all(form,'button').filter(e=>!e.closest(blocked) && /^(submit|continue|next|提交|继续|下一步|确认选择)$/i.test(label(e))) : [];
    const selected = items.flatMap((el,i) => el.getAttribute("aria-checked")==="true" ||
      el.querySelector('input[type="radio"]:checked') ? [i] : []);
    const filled = !!field && field.value.length>0;
    if (!action) return { question, choices, selected, submit:submit.length===1, stop:stops.length===1,
      freeform:!!(question && field && !filled), customAnswered:filled && field.value.trim() ? [1] : [] };
    if (!question || question !== action.question || JSON.stringify(choices)!==JSON.stringify(action.choices)) return false;
    if (action.index===-3) {
      if (!field || filled || !action.reply?.trim() || (field.maxLength>=0 && action.reply.length>field.maxLength) ||
          (field.tagName==='INPUT' && /[\r\n]/.test(action.reply))) return false;
      const proto = field.tagName==='TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto,'value')?.set;
      if (!setter) return false;
      setter.call(field,action.reply);
      field.dispatchEvent(new Event('input',{bubbles:true}));
      // Controlled components can revert a write on the next render. Never submit or retry it.
      return new Promise(resolve=>setTimeout(()=>resolve(field.isConnected && form.contains(field) && visible(field) &&
        (field.tagName==='TEXTAREA'||field.type==='text') && field.value===action.reply),120));
    }
    const el = action.index===-2 && submit.length===1 ? submit[0] : items[action.index];
    if (!el || el.type==='submit' && action.index!==-2) return false;
    el.click(); return true;
  })()`;
}

export function cursorQueueExpression() {
  return String.raw`(() => {
    const shown = el => el.getClientRects().length && !el.closest('[hidden],[inert],[aria-hidden="true"],.virtualized-composer-messages-row,.aislash-editor-input');
    const all = (root, selector) => Array.from(root.querySelectorAll(selector)).filter(shown);
    const bars = all(document, '.composer-bar');
    if (bars.length !== 1) return null;
    const headers = all(bars[0], '.composer-toolbar-section-header-label');
    const counts = headers.map(h => /^(?:([1-9]\d{0,3})\s*(?:Queued(?:\s+Messages?)?|条(?:消息)?已排队|条排队消息|已排队)|(?:已排队|排队中|队列)\s*([1-9]\d{0,3})(?:\s*条(?:消息)?)?)$/i.exec(h.innerText.trim()))
      .filter(Boolean).map(m => Number(m[1] || m[2]));
    if (counts.length > 1) return null;
    const lists = all(bars[0], '.composer-toolbar-queue-item-list');
    const rows = lists.flatMap(list => all(list, '.composer-toolbar-queue-item'));
    const queueCount = counts[0] || rows.length;
    if (!queueCount) return null;
    if (queueCount !== rows.length) return {queueCount};
    const queueLabels = rows.slice(0, 50).map(row => {
      if (row.classList.contains('editing') || row.querySelector('textarea,input,[contenteditable="true"],[data-is-secret="true"]')) return '';
      const query = row.getAttribute('data-queue-item-query');
      if (query != null) return query.slice(0, 1000);
      // Question responses and older IDE builds may have no query attribute.
      const copy = row.cloneNode(true);
      copy.querySelectorAll('button,[role="button"],[data-queue-action],.composer-toolbar-queue-item-indicator,.composer-toolbar-queue-item-actions').forEach(el => el.remove());
      return (copy.textContent || '').trim().slice(0, 1000);
    });
    return {queueCount,queueLabels};
  })()`;
}

export class Desktop {
  readonly ide: Ide;
  readonly id: string;
  private readonly cdp: BaseCdpClient;
  private readonly agent: CursorAutomationClient | CodexAutomationClient;
  constructor(readonly target: string) {
    this.ide = target.startsWith("codex:") ? "codex" : "cursor";
    this.id = target.split(":")[1]!;
    this.cdp = this.ide === "codex" ? new CodexCdpClient() : new CursorCdpClient();
    this.agent = this.ide === "codex" ? new CodexAutomationClient() : new CursorAutomationClient();
  }

  private read<T>(action: (client: ClientDomains) => Promise<T>) {
    return BaseCdpClient.fixedTarget.run(this.id, () => this.cdp.withClient(action));
  }

  async sessions() {
    const list = await BaseCdpClient.fixedTarget.run(this.id, () => this.agent.sessions.list());
    if (!list) throw new Error("会话列表暂不可用。");
    return list.rows.slice(0, 500).map(r => ({ ...r, title: clean(r.title).slice(0, 220), project: clean(r.project).slice(0, 90) }));
  }

  private async inspect(client: ClientDomains): Promise<View> {
    const selector = this.ide === "codex" ? config.codexResponseSelector : config.cursorResponseSelector;
    // Sample the selected tab and its queue together without another round trip.
    const navigation = sessionExpression(this.ide, undefined, false);
    const queue = this.ide === "cursor" ? cursorQueueExpression() : "null";
    const [turn, nav, controls] = await Promise.all([
      this.cdp.evaluateJson<DesktopTurn>(client, turnExpression(this.ide, selector)),
      this.cdp.evaluateJson<{rows: SessionRow[]; queue: Pick<CursorFrame, "queueCount" | "queueLabels"> | null}>(client,
        `(async () => ({rows: await ${navigation}, queue: ${queue}}))()`),
      this.cdp.evaluateJson<Pick<View, "choices" | "question" | "stop" | "submit" | "selected" | "freeform" | "customAnswered">>(client, controlsExpression())
    ]);
    const sessions = nav?.rows;
    if (!turn || !sessions || !controls) throw new Error("当前窗口暂时无法读取。");
    const active = sessions.filter(row => row.selected);
    if (active.length > 1) throw new Error("无法确定当前会话，请在电脑上选定一个对话。");
    const session = active[0]?.key ?? "";
    const agentQueue = session && nav?.queue ? cursorQueue(nav.queue) : undefined;
    const text = turn.rows.map(r => (r.kind === "activity" ? "› " : "") + r.text).join("\n\n");
    const busy = !!(turn.busy || turn.stop || controls.stop);
    const revision = sha(JSON.stringify([this.target, session, turn.key, turn.prompt, busy, controls, busy ? "" : text]));
    return { target: this.target, session, title: clean(active[0]?.title ?? "当前会话").slice(0, 180),
      revision, ...(agentQueue ? { agentQueue } : {}), prompt: clean(turn.prompt), text: clean(text), busy, stopped: turn.stopped, ...controls,
      turnId: clean(turn.key || "").slice(0, 256),
      question: clean(controls.question), choices: controls.choices.map(clean) };
  }

  view() { return this.read(client => this.inspect(client)); }

  async usage() {
    if (this.ide !== "cursor") return [];
    const label = await this.read(client => this.cdp.evaluateJson<string>(client, `(() => {
      const bars = [...document.querySelectorAll('[data-composer-react-lifecycle-host="usage-status-bar"]')]
        .filter(e => e.getClientRects().length && !e.closest('[aria-hidden="true"],[hidden],[inert]'));
      return bars.length === 1 ? bars[0].innerText.trim().slice(0,201) : "";
    })()`));
    return cursorUsage(label ?? "");
  }

  private async verify(client: ClientDomains, revision: string, idle = true) {
    const current = await this.inspect(client);
    if (revision !== current.revision) throw new Error(stale);
    if (idle && (current.busy || current.question)) throw new Error("当前有任务或待回答的提问。");
    return current;
  }

  async control(revision: string, index: number, reply?: string): Promise<string | void> {
    return this.read(async client => {
      const { question, choices, freeform, customAnswered } = await this.verify(client, revision, false);
      if (index === -3) {
        const answer = reply?.trim();
        if (!freeform || !validAnswer(answer)) throw new Error("该问题暂时无法填写此答案。");
        if (customAnswered?.length) throw new Error("原窗口已有自填答案，未覆盖。");
        // BaseCdpClient logs failing expressions. Never log a user's free-text answer.
        const expression = controlsExpression({ index, question, choices, reply: answer });
        const result = await Promise.race([
          client.Runtime.evaluate({ expression, returnByValue: true, awaitPromise: true }).catch(() => null),
          delay(8000, null, { ref: false })
        ]);
        if (result?.exceptionDetails || result?.result?.value !== true)
          throw new Error("未确认自填答案已写入，未自动提交。");
        return "已填写，请核对后点「提交选择」。";
      }
      if (!await this.cdp.evaluateJson(client, controlsExpression({ index, question, choices }))) throw new Error(stale);
    });
  }

  async switch(revision: string, key?: string) {
    return DesktopSessions.exclusive(this.id, async () => {
      await this.read(client => this.verify(client, revision));
      if (!key) return (await this.agent.newChat()).text;
      if (await this.agent.sessions.select(this.id, key) !== "selected") throw new Error(stale);
      return "已切换会话";
    });
  }

  send(revision: string, prompt: string, options: SendPromptOptions & { checkDesktopQueue?: (v:View)=>Promise<View> }) {
    return DesktopSessions.exclusive(this.id, async () => {
      await this.read(client => this.verify(client, revision));
      return this.agent.sendPrompt(prompt, { ...options, beforeSubmit: async client => {
        const current=await this.verify(client, revision);
        requireClearQueue(options.checkDesktopQueue ? await options.checkDesktopQueue(current) : current);
        options.onSubmitting?.();
      }});
    });
  }
}
