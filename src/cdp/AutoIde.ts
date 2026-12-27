import { isCodexChatPage } from "../codex/CodexCdpClient";
import { config, IDE_TARGETS, ideDebugUrl, ideDisplayName, IdeTarget } from "../config";

export function conflictingIde(ide: IdeTarget, userAgent: string | null): IdeTarget | null {
  const ua = userAgent ?? "";
  const actual = /\b(?:Codex|ChatGPT)\//i.test(ua) ? "codex"
    : /Windsurf\//i.test(ua) ? "windsurf"
    : /Cursor\//i.test(ua) ? "cursor"
    : /\bCode\//i.test(ua) ? "vscode" : null;
  // Some Codex builds use a Cursor-like UA. The app:// page check still applies.
  return actual === ide || (ide === "codex" && actual === "cursor") ? null : actual;
}

interface DebugPage {
  id?: string;
  type: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

export function usablePage(ide: IdeTarget, page: DebugPage): boolean {
  if (!page?.id || page.type !== "page" || !page.webSocketDebuggerUrl) return false;
  if (ide === "codex") return isCodexChatPage(page);
  return /^(?:vscode-file|file):\/\/.*\/workbench(?:-dev)?\.html(?:[?#]|$)/i.test(page.url);
}

async function probe(ide: IdeTarget) {
  const endpoint = ideDebugUrl(ide).replace(/\/$/, "");
  const signal = AbortSignal.timeout(1000);
  async function read(path: string) {
    const res = await fetch(endpoint + path, { signal, redirect: "error" });
    if (!res.ok) throw new Error("CDP unavailable");
    return res.json();
  }
  try {
    const [version, pages] = await Promise.all([read("/json/version"), read("/json/list")]);
    const conflict = conflictingIde(ide, version?.["User-Agent"]);
    const ready = !conflict && Array.isArray(pages) && pages.some(page => usablePage(ide, page));
    return { ide, ready, conflict };
  } catch {
    // Closed ports are normal at login. Recheck on the next request.
    return { ide, ready: false, conflict: null };
  }
}

class AutoIde {
  private active = false;
  private selected: IdeTarget | null = null;
  private pending: Promise<unknown> | undefined;
  private checkedAt = 0;

  get current(): IdeTarget | null {
    return this.active ? this.selected : config.bridgeIdeTarget;
  }

  async start(): Promise<string[]> {
    this.active = config.bridgeBackendMode === "cdp";
    if (!this.active) return [];
    this.selected = null;
    const results = await this.discover();
    return results.flatMap(({ ide, conflict }) => conflict
      ? [`⚠️ ${ideDisplayName(ide)} 的调试端口 ${new URL(ideDebugUrl(ide)).port} 已被 ${ideDisplayName(conflict)} 占用。`]
      : []);
  }

  // Share one check across adapters and the prepare/dispatch phases of a message.
  async refresh(): Promise<void> {
    if (!this.active || (this.selected && Date.now() - this.checkedAt < 1000)) return;
    this.pending ??= this.discover().finally(() => { this.pending = undefined; });
    await this.pending;
  }

  private async discover() {
    // Keep a working destination even if another IDE starts later.
    const previous = this.selected;
    if (previous && (await probe(previous)).ready) {
      this.checkedAt = Date.now();
      return [];
    }
    const results = await Promise.all(IDE_TARGETS.filter(ide => ide !== previous).map(probe));
    const ready = results.filter(item => item.ready);
    this.selected = (ready.find(item => item.ide === config.bridgeIdeTarget) ?? ready[0])?.ide ?? null;
    this.checkedAt = Date.now();
    return results;
  }
}

export const autoIde = new AutoIde();
