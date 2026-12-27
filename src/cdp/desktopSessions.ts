import { BaseCdpClient, type ClientDomains } from "./BaseCdpClient";
import { logger } from "../logger";

type DesktopIde = "cursor" | "codex";

export interface SessionRow {
  key: string;
  title: string;
  project: string;
  selected: boolean;
}

export interface SessionList {
  targetId: string;
  rows: SessionRow[];
}

type Selection = "selected" | "stale" | "unverified" | "busy";

// Only inspect conversation navigation controls. Never click a row's menu, pin or archive buttons.
export function sessionExpression(ide: DesktopIde, key?: string, allowHistory = true): string {
  return String.raw`(async () => {
    const codex = ${ide === "codex"};
    const wanted = ${JSON.stringify(key ?? null)};
    const all = selector => Array.from(document.querySelectorAll(selector));
    const attr = (el, name) => el?.getAttribute(name) || '';
    const label = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
    const shown = el => el && !el.closest('[aria-hidden="true"],[hidden],[inert]') && el.getClientRects().length > 0;
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

    function codexRows() {
      const prefix = 'data-app-action-sidebar-';
      const read = (el, field) => attr(el, prefix + field);
      const projects = new Map();
      for (const el of all('[data-app-action-sidebar-project-row]')) {
        const id = read(el, 'project-id');
        if (id) projects.set(id, read(el, 'project-label'));
      }
      const rows = new Map();
      for (const el of all('[data-sidebar-navigation-root] [data-app-action-sidebar-thread-row]')) {
        const id = read(el, 'thread-id');
        const button = el.querySelector('button[data-interactive-row-button]');
        const title = read(el, 'thread-title') || label(button?.querySelector('[data-thread-title]'));
        if (!id || !title || !button || button.disabled || attr(button, 'aria-disabled') === 'true') continue;
        const key = JSON.stringify([read(el, 'thread-host-id'), id]);
        const project = projects.get(read(el.closest('[data-app-action-sidebar-project-list-id]'), 'project-list-id')) || '';
        const selected = read(el, 'thread-selected') === 'true' || attr(el, 'aria-current') === 'page';
        const old = rows.get(key);
        if (!old) rows.set(key, { key, title, selected, project, button, id });
        else {
          old.project ||= project;
          old.selected ||= selected;
          if (!shown(old.button) && shown(button)) old.button = button;
        }
      }
      return [...rows.values()];
    }

    const history = '.compact-agent-history-react-menu-content';
    const historyButton = () => all('[data-command-id="composer.showComposerHistory"][data-history-surface="auxiliarybar-header"],[data-command-id="composer.showComposerHistoryEditor"][data-history-composer-id]')
      .filter(shown).map(el => el.querySelector('.action-label') || el)[0];
    const historyOpen = () => all(history).some(shown);
    let opened = false;
    async function openHistory() {
      if (!${allowHistory}) return;
      if (historyOpen()) return;
      const button = historyButton();
      if (!button || all('[role="dialog"],[role="menu"]').some(shown)) return;
      button.click();
      for (let i=0; i<10; i++) {
        await pause(60);
        if (historyOpen()) {
          opened = true;
          if (document.querySelector(history + ' .compact-agent-history-react-menu-label')) break;
        }
      }
    }

    function cursorRows() {
      const raw = [];
      const add = (el, title, selected, button) => {
        if (!title || !shown(el) || !button || button.closest('.agent-tab-actions,.compact-agent-history-react-menu-actions')) return;
        const uuid = (attr(el,'data-composer-id') || el.id || '').match(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/i)?.[0];
        raw.push({key: uuid ? 'id:' + uuid : 'title:' + title, title, selected, project: '', button});
      };
      for (const el of all('.agent-tab:not(.archived)')) {
        const name = el.querySelector('.agent-tab-name-text,.agent-tab-name');
        add(el, label(name), attr(el,'data-selected') === 'true', name);
      }
      for (const name of all('.tabs-container .tab .composer-tab-label')) {
        const el = name.closest('.tab');
        add(el, label(name.querySelector('.label-name') || name), attr(el, 'aria-selected') === 'true' || el.classList.contains('active'), name);
      }
      const openTitles = new Set(raw.map(r => r.title));
      for (const name of all(history + ' .compact-agent-history-react-menu-label')) {
        const row = name.closest('[role="menuitem"],[data-component="menu-item"],li');
        const title = label(name);
        if (!row || openTitles.has(title) || row.querySelector('[aria-label="Restore"]')) continue;
        add(row, title, attr(name, 'data-selected') === 'true', name);
      }
      // Without an intrinsic ID, never guess between two equally named entries.
      const counts = new Map();
      for (const row of raw) counts.set(row.key, (counts.get(row.key) || 0) + 1);
      return raw.filter(row => counts.get(row.key) === 1);
    }

    const scan = codex ? codexRows : cursorRows;
    const selected = row => {
      if (!row || !row.selected) return false;
      if (!codex) return true;
      const editors = all('[data-app-shell-active-page="true"] [data-above-composer-conversation-id]')
        .filter(el => !el.closest('[data-app-shell-active-page="false"]'));
      return !editors.length || editors.some(el => {
        const id = attr(el, 'data-above-composer-conversation-id');
        return id && (row.id === id || row.id.endsWith(':' + id));
      });
    };

    try {
      if (!codex && (!wanted || !scan().some(row => row.key === wanted))) await openHistory();
      const rows = scan();
      if (!wanted) return rows.map(({key,title,project,selected}) => ({key,title,project,selected}));
      const row = rows.find(item => item.key === wanted);
      if (!row) return 'stale';
      if (selected(row)) return 'selected';
      if (!row.selected) row.button.click();
      for (let i=0; i<22; i++) {
        await pause(120);
        const updated = scan();
        let current = updated.find(item => item.key === wanted);
        // A Cursor history entry may gain a composer ID only after it opens as a tab.
        if (!current && !codex && wanted.startsWith('title:')) {
          const matches = updated.filter(item => item.title === row.title);
          if (matches.length === 1) current = matches[0];
        }
        if (selected(current)) return 'selected';
        if (!codex && i === 5 && !historyOpen()) await openHistory();
      }
      return 'unverified';
    } finally {
      if (opened && historyOpen()) historyButton()?.click();
    }
  })()`;
}

export class DesktopSessions {
  // Different IM adapters can share a desktop window but use separate CDP clients.
  private static readonly relays = new Map<string, number>();
  private static readonly switching = new Set<string>();
  private static readonly mobile = new Set<string>();

  static async exclusive<T>(id: string, action: () => Promise<T>): Promise<T> {
    if (this.mobile.has(id) || this.relays.has(id) || this.switching.has(id)) {
      throw new Error("此窗口正在执行任务，请等任务结束再操作。");
    }
    this.mobile.add(id);
    try { return await BaseCdpClient.fixedTarget.run(id, action); }
    finally { this.mobile.delete(id); }
  }

  constructor(private readonly ide: DesktopIde, private readonly cdp: BaseCdpClient) {}

  async relay<T>(action: (client: ClientDomains) => Promise<T>): Promise<T> {
    return this.cdp.withClient(async (client, { id }) => {
      if (DesktopSessions.switching.has(id) || (DesktopSessions.mobile.has(id) && BaseCdpClient.fixedTarget.getStore() !== id)) {
        throw new Error("Desktop session is busy");
      }
      const active = DesktopSessions.relays;
      active.set(id, (active.get(id) ?? 0) + 1);
      try {
        return await action(client);
      } finally {
        const left = (active.get(id) ?? 1) - 1;
        if (left) active.set(id, left);
        else active.delete(id);
      }
    });
  }

  async list(): Promise<SessionList | null> {
    try {
      return await this.cdp.withClient(async (client, target) => {
        const openHistory = this.ide === "cursor" && !DesktopSessions.mobile.has(target.id) && !DesktopSessions.relays.has(target.id) && !DesktopSessions.switching.has(target.id);
        if (openHistory) DesktopSessions.switching.add(target.id);
        try {
          const rows = await this.cdp.evaluateJson<SessionRow[]>(client, sessionExpression(this.ide, undefined, openHistory));
          return Array.isArray(rows) ? { targetId: target.id, rows } : null;
        } finally {
          if (openHistory) DesktopSessions.switching.delete(target.id);
        }
      });
    } catch {
      logger.warn({ ide: this.ide }, "Desktop session list unavailable");
      return null;
    }
  }

  async select(targetId: string, key: string): Promise<Selection> {
    try {
      return await this.cdp.withClient(async (client, target): Promise<Selection> => {
        if (target.id !== targetId) return "stale";
        if (DesktopSessions.mobile.has(targetId) || DesktopSessions.relays.has(targetId) || DesktopSessions.switching.has(targetId)) return "busy";
        DesktopSessions.switching.add(targetId);
        try {
          const state = await this.cdp.evaluateJson<Selection>(client, sessionExpression(this.ide, key));
          if (state !== "selected") return state === "stale" ? state : "unverified";
          if (BaseCdpClient.fixedTarget.getStore() === targetId) return "selected";
          const pages = await this.cdp.listPageTargets();
          const index = pages.findIndex(page => page.id === targetId);
          if (index < 0 || !await this.cdp.setManualTargetByPageIndex(index, targetId)) return "stale";
          return "selected";
        } finally {
          DesktopSessions.switching.delete(targetId);
        }
      });
    } catch {
      logger.warn({ ide: this.ide }, "Desktop session selection failed");
      return "unverified";
    }
  }
}
