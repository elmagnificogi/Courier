import { BaseCdpClient, ClientDomains } from "../cdp/BaseCdpClient";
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
  images?: string[];
  target: string; session: string; title: string; revision: string; prompt: string; text: string;
  tabKey?: string; turnId?: string; startedAt?: number; finishedAt?: number;
  workspace?: string;
  canSteer?: boolean;
  steers?: string[];
  projectKey?: string;
  busy: boolean; stop: boolean; stopped?: boolean; failed?: boolean; question: string; choices: string[]; submit: boolean;
  asyncQuestion?: boolean; questionHidden?: boolean; questionHint?: string;
  selected?: number[]; freeform?: boolean; readOnly?: boolean; minimized?: boolean;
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
function controlsExpression(action?: { index: number; question: string; choices: string[] }) {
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
    const groups = all(document,'[data-testid*="question"] [role="radiogroup"],[data-testid*="user-input-question"],[data-testid*="question-options"]')
      .filter(e=>!e.closest('nav,aside,[role="menu"],[data-testid*="approval"],[data-testid*="permission"]'));
    const group = groups.length === 1 ? groups[0] : null;
    const form = group?.closest('form,[data-testid*="question"],[data-testid*="request-user-input"]') || group;
    const items = group ? all(group, '[role="radio"],label:has(input[type="radio"]),[data-testid*="question-option"]')
      .filter(e=>!e.querySelector('[role="radio"]')) : [];
    const choices = items.map(e=>label(e).slice(0,300));
    const question = group && choices.length ? String(form.innerText || group.getAttribute('aria-label') || '').trim().slice(0,2000) : '';
    const submit = question ? all(form,'button').filter(e=>/^(submit|continue|next|提交|继续|下一步|确认选择)$/i.test(label(e))) : [];
    const selected = items.flatMap((el,i) => el.getAttribute("aria-checked")==="true" ||
      el.querySelector('input[type="radio"]:checked') ? [i] : []);
    if (!action) return { question, choices, selected, submit:submit.length===1, stop:stops.length===1 };
    if (!question || question !== action.question || JSON.stringify(choices)!==JSON.stringify(action.choices)) return false;
    const el = action.index===-2 && submit.length===1 ? submit[0] : items[action.index];
    if (!el || el.type==='submit' && action.index!==-2) return false;
    el.click(); return true;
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
    const [turn, sessions, controls] = await Promise.all([
      this.cdp.evaluateJson<DesktopTurn>(client, turnExpression(this.ide, selector)),
      this.cdp.evaluateJson<SessionRow[]>(client, sessionExpression(this.ide, undefined, false)),
      this.cdp.evaluateJson<Pick<View, "choices" | "question" | "stop" | "submit" | "selected">>(client, controlsExpression())
    ]);
    if (!turn || !sessions || !controls) throw new Error("当前窗口暂时无法读取。");
    const active = sessions.filter(row => row.selected);
    if (active.length > 1) throw new Error("无法确定当前会话，请在电脑上选定一个对话。");
    const session = active[0]?.key ?? "";
    const text = turn.rows.map(r => (r.kind === "activity" ? "› " : "") + r.text).join("\n\n");
    const busy = !!(turn.busy || turn.stop || controls.stop);
    const revision = sha(JSON.stringify([this.target, session, turn.key, turn.prompt, busy, controls, busy ? "" : text]));
    return { target: this.target, session, title: clean(active[0]?.title ?? "当前会话").slice(0, 180),
      revision, prompt: clean(turn.prompt), text: clean(text), busy, stopped: turn.stopped, ...controls,
      turnId: clean(turn.key || "").slice(0, 256),
      question: clean(controls.question), choices: controls.choices.map(clean) };
  }

  view() { return this.read(client => this.inspect(client)); }

  private async verify(client: ClientDomains, revision: string, idle = true) {
    const current = await this.inspect(client);
    if (revision !== current.revision) throw new Error(stale);
    if (idle && (current.busy || current.question)) throw new Error("当前有任务或待回答的提问。");
    return current;
  }

  async control(revision: string, index: number) {
    return this.read(async client => {
      const { question, choices } = await this.verify(client, revision, false);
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

  send(revision: string, prompt: string, options: SendPromptOptions) {
    return DesktopSessions.exclusive(this.id, async () => {
      await this.read(client => this.verify(client, revision));
      return this.agent.sendPrompt(prompt, { ...options, beforeSubmit: async client => {
        await this.verify(client, revision);
        options.onSubmitting?.();
      }});
    });
  }
}
