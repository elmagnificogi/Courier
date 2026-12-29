import { randomBytes } from "node:crypto";
import type { BridgeService } from "../bridge/BridgeService";
import type { DesktopSessions, SessionList } from "../cdp/desktopSessions";
import { config, ideDisplayName, IdeTarget } from "../config";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import type { QuickMenu, QuickButton } from "./quickMenu";

const expired = "会话列表已过期或窗口已变化，请重新打开「切换会话」。";
type Snapshot = SessionList & { ide: IdeTarget; token: string; expires: number };

function sessionPage(count: number, page: number, grid: boolean) {
  if (!grid) return { total: Math.ceil(count / 3), start: (page - 1) * 3, end: page * 3 };
  // QQ has 5 × 5 buttons. Reserve one for the menu and one for each existing neighbour.
  // Each end page has one extra slot, or both slots go to a single page.
  const middle = 25 - 3;
  const total = Math.max(1, Math.ceil((count - 2) / middle));
  const start = page === 1 ? 0 : (page - 1) * middle + 1;
  return { total, start, end: page === total ? count : page * middle + 1 };
}

function caption(value: string, limit: number): string {
  const text = TextSecurityGuard.sanitizeOutbound(value).replace(/\s+/g, " ").replace(/[\u202a-\u202e\u2066-\u2069]/g, "").trim();
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : text;
}

export function sessionCommand(text: string): string | undefined {
  // Old QQ keyboards can still send the removed shortcut. Never replay a task from it.
  if (["切换会话", "会话列表", "继续任务"].includes(text)) return "/sessions";
  const page = /^会话第([1-9]\d{0,3})页( #[a-f0-9]{12})?$/.exec(text);
  if (page) return `/sessions ${page[1]}${page[2] ?? ""}`;
  const pick = /^(?:切换)?会话\s*([1-9]\d{0,3})( #[a-f0-9]{12})?$/.exec(text);
  if (pick) return `/session ${pick[1]}${pick[2] ?? ""}`;
  if (/^\/sessions?(?:\s|$)/.test(text)) return text;
  return undefined;
}

function notice(ide: IdeTarget, description: string): QuickMenu {
  return { title: `${ideDisplayName(ide)} · 切换会话`, description,
    buttons: ["切换已有窗口", "切换会话", "返回菜单"].map(label => ({ label, input: label })) };
}

export class SessionMenu {
  private readonly lists = new Map<string, Snapshot>();
  constructor(private readonly bridge: BridgeService,
    private readonly local?: (channel: string) => Pick<DesktopSessions, "list" | "select"> | undefined) {}

  clear(channel: string): void {
    this.lists.delete(channel);
  }

  private current(channel: string, ide: IdeTarget, token?: string): Snapshot | undefined {
    const saved = this.lists.get(channel);
    if (saved && saved.ide === ide && saved.expires > Date.now() && (!token || token === saved.token)) return saved;
    return undefined;
  }

  async page(channel: string, ide: IdeTarget, command: string): Promise<QuickMenu> {
    const args = /^\/sessions(?: ([1-9]\d{0,3})(?: #([a-f0-9]{12}))?)?$/.exec(command);
    if (!args) return notice(ide, "发送「切换会话」查看当前窗口的会话。");
    const local = this.local?.(channel);
    const source = local ?? this.bridge.desktopSessions(ide);
    if (!source) return notice(ide, config.bridgeBackendMode === "api"
      ? "API 模式下无法查看 IDE 会话。" : "请先选择 Cursor 或 Codex 窗口。");
    let list = this.current(channel, ide, args[2]);
    if (!args[1]) {
      this.clear(channel);
      const data = await source.list();
      if (!data) return notice(ide, "无法连接当前调试窗口，请先点「切换已有窗口」选择目标。");
      if (!data.rows.length) return notice(ide, local ? "本机暂无可切换的会话。可用「本窗新对话」创建会话。" : ide === "cursor"
        ? "未找到可切换的会话。请在 Cursor 展开 Agent 面板或聊天历史后重试。"
        : "未找到会话。请在 Codex 展开侧栏和项目后重试。");
      for (const [id, entry] of this.lists) {
        if (entry.expires <= Date.now() || this.lists.size >= 100) this.clear(id);
      }
      list = { ...data, ide, token: randomBytes(6).toString("hex"), expires: Date.now() + 600_000 };
      this.lists.set(channel, list);
    }
    if (!list) return notice(ide, expired);
    const page = Number(args[1] ?? 1);
    const grid = /^qq(?:-group)?:/.test(channel);
    const { total, start, end } = sessionPage(list.rows.length, page, grid);
    if (page > total) return notice(ide, "此页不存在，请重新打开「切换会话」。");
    const buttons: QuickButton[] = [];
    const token = list.token;
    const add = (label: string) => buttons.push({ label, input: `${label} #${token}` });
    const lines = list.rows.slice(start, end).map((row, i) => {
      const label = `会话${start + i + 1}`;
      add(label);
      const project = row.project ? `〔${caption(row.project, 15)}〕` : "";
      const line = `${label}${row.selected ? "（当前）" : ""} · ${project}${caption(row.title, 44)}`;
      // Keep even a full page of emoji titles within Courier's plain-text fallback budget.
      return grid && line.length > 68 ? line.slice(0, 67).replace(/[\uD800-\uDBFF]$/, "") + "…" : line;
    });
    if (page > 1) add(`会话第${page - 1}页`);
    if (page < total) add(`会话第${page + 1}页`);
    buttons.push({ label: "返回菜单", input: "返回菜单" });
    return {
      ...(grid ? { layout: "sessionGrid" as const } : {}),
      title: `${ideDisplayName(ide)} · 会话 ${page}/${total}（共 ${list.rows.length} 个）`,
      description: lines.join("\n"), buttons
    };
  }

  async select(channel: string, ide: IdeTarget, command: string): Promise<{ ok: boolean; text: string }> {
    const args = /^\/session ([1-9]\d{0,3})(?: #([a-f0-9]{12}))?$/.exec(command);
    const list = this.current(channel, ide, args?.[2]);
    const row = list && args && list.rows[Number(args[1]) - 1];
    const local = this.local?.(channel);
    const source = local ?? this.bridge.desktopSessions(ide);
    if (!list || !source || !row) return { ok: false, text: expired };
    const result = await source.select(list.targetId, row.key);
    if (result === "busy") return { ok: false, text: "这个窗口正在处理其他请求，请稍后再切换。" };
    if (this.lists.get(channel) === list) this.clear(channel);
    if (result === "stale") return { ok: false, text: expired };
    if (result !== "selected") return { ok: false, text: "未能确认切换结果。请重新打开「切换会话」查看当前标记。" };
    if (local && row.key.startsWith("history:")) {
      return { ok: true, text: `已打开只读记录「${caption(row.title, 64)}」。发送 /last 查看，发送 /sessions 返回已打开的标签。` };
    }
    return { ok: true, text: `已切换到 ${ideDisplayName(ide)} 会话「${caption(row.title, 64)}」。下一条消息会发到这里。` };
  }
}
