import type { BridgeService } from "../bridge/BridgeService";
import { config, ideDisplayName, ideSupportsDebugMode, IdeTarget } from "../config";
import { TextSecurityGuard } from "../security/TextSecurityGuard";

export const noIdeMessage = "暂无可连接的 IDE。请打开 Cursor 聊天面板或检查本机 Codex CLI，也可以用「启动或重开」连接调试窗口。";

const offlineCommands = new Set([
  "/help", "/start", "/queue", "/clearqueue", "/progress", "/cancel", "/cancel_all", "/restart", "/history", "/last",
  "/launch", "/relaunch", "/cancel-relaunch", "/confirm-relaunch", "/confirm-force-relaunch", "/targets", "/chats", "/diag", "/photomode"
]);

export function canRunWithoutIde(value: string): boolean {
  return offlineCommands.has(value) || /^\/(?:help all$|(?:target|history|cancel|launch|relaunch|confirm-relaunch|confirm-force-relaunch|photomode) )/.test(value);
}

export interface QuickButton {
  label: string;
  input: string;
}

export interface QuickMenu {
  home?: boolean;
  layout?: "sessionGrid";
  title: string;
  description: string;
  buttons: QuickButton[];
}

// Only whole messages are shortcuts. Never treat a bare number or A/B/C/D as a command.
const shortcuts = new Map<string, string>([
  ["新对话", "/newchat"], ["本窗新对话", "/newchat"], ["查看进度", "/progress"], ["上条回复", "/last"],
  ["取消等待", "/cancel"], ["操作帮助", "/help"],
  ["当前模型", "/model"], ["查看用量", "/usage"], ["上下文用量", "/context"],
  ["历史回复", "/history"], ["当前窗口", "/target"], ["自动选择", "/target auto"],
  ["问答模式", "/mode ask"], ["编程模式", "/mode code"], ["规划模式", "/mode plan"],
  ["调试模式", "/mode debug"], ["打开 Cursor", "/launch cursor"], ["打开 Codex", "/launch codex"],
  ["启动 Cursor", "/launch cursor"], ["启动 Codex", "/launch codex"],
  ["重开 Cursor", "/relaunch cursor"], ["重开 Codex", "/relaunch codex"],
  ["取消重开", "/cancel-relaunch"], ["当前提问", "/question"], ["提交选择", "/submit"],
  ["停止任务", "/stop"], ["还原窗口", "/restore"]
]);

export function menu(title: string, description: string, labels: string[]): QuickMenu {
  return { title, description, buttons: labels.map((label) => ({ label, input: label })) };
}

export function mainMenu(ide: IdeTarget | null): QuickMenu {
  if (!ide) {
    return { ...menu("Courier · 未连接", noIdeMessage,
      ["启动或重开", "切换已有窗口", "自动选择", "查看进度", "更多操作", "返回菜单"]), home: true };
  }
  return {
    ...menu(`Courier · ${ideDisplayName(ide)}`, "切换会话可打开当前窗口的历史对话。要换应用或项目窗口，请点「切换已有窗口」。",
      ["本窗新对话", "切换会话", "切换已有窗口", "查看进度", "启动或重开", "更多操作"]),
    home: true
  };
}

type TargetSource = Pick<BridgeService, "routedTargets">;

async function windowMenu(ide: IdeTarget | null, bridge: TargetSource, page: number): Promise<QuickMenu> {
  if (config.bridgeBackendMode === "api") return menu("切换窗口", "API 模式下无法选择窗口。", ["返回菜单"]);
  const targets = await bridge.routedTargets();
  if (!targets.length) {
    return menu("切换已有窗口", "暂无本机入口或调试窗口。可打开 Cursor 聊天面板后刷新。",
      ["启动 Cursor", "启动 Codex", "切换已有窗口", "返回菜单"]);
  }
  const count = Math.ceil(targets.length / 3);
  const current = page > count ? 1 : page;
  const offset = (current - 1) * 3;
  const buttons: QuickButton[] = [];
  const lines = targets.slice(offset, offset + 3).map((target, i) => {
    const label = `窗口${offset + i + 1}`;
    buttons.push({ label, input: `${label} #${target.ref}` });
    const title = TextSecurityGuard.sanitizeOutbound(target.title).replace(/\s+/g, " ");
    const mark = target.ide === ide && (target.pinned || target.onlyWindow) ? "（当前）" : "";
    return `${label} · ${ideDisplayName(target.ide)}${mark} ${Array.from(title).slice(0, 42).join("")}`;
  });
  if (count > 1) {
    const next = current % count + 1;
    buttons.push({ label: `窗口第${next}页`, input: `窗口第${next}页` });
  }
  const result = menu(`切换已有窗口 · ${current}/${count}`, lines.join("\n"), ["自动选择", "返回菜单"]);
  result.buttons.unshift(...buttons);
  return result;
}

export async function prepareImInput(ide: IdeTarget | null, bridge: TargetSource, text: string): Promise<string | QuickMenu> {
  const value = text.trim();
  switch (value) {
    case "菜单":
    case "快捷菜单":
    case "返回菜单":
    case "/start":
    case "/menu":
      return mainMenu(ide);
    case "更多操作":
      return menu("更多操作", "取消等待会放行队列，IDE 中的任务可能仍在执行。",
        ["上条回复", "取消等待", "回答选项", "切换模式", "模型与用量", "返回菜单"]);
    case "启动或重开":
      return menu("调试启动", "启动会复用已开启调试的应用。重开普通模式应用只需确认一次，请先保存工作。不会另建空白窗口。",
        ["启动 Cursor", "启动 Codex", "重开 Cursor", "重开 Codex", "操作帮助", "返回菜单"]);
    case "模型与用量":
      return menu("模型与用量", ide ? ideDisplayName(ide) : "未连接",
        ["当前模型", "上下文用量", "查看用量", "当前窗口", "历史回复", "返回菜单"]);
    case "回答选项":
      return menu("回答选项", "按上条回复中的选项作答，点击即发送。", ["选 A", "选 B", "选 C", "选 D", "上条回复", "返回菜单"]);
    case "切换模式":
      if (!ide) return mainMenu(null);
      return menu("切换模式", ideDisplayName(ide),
        ["问答模式", "编程模式", "规划模式", ...(ideSupportsDebugMode(ide) ? ["调试模式"] : []), "返回菜单"]);
    case "切换窗口":
    case "切换已有窗口":
      return windowMenu(ide, bridge, 1);
  }
  if (/^确认重开(?:\s|$)/.test(value)) return "/confirm-relaunch " + value.slice(4).trim();
  if (/^确认强退(?:\s|$)/.test(value)) return "/confirm-force-relaunch " + value.slice(4).trim();
  const page = /^窗口第([1-9]\d?)页$/.exec(value);
  if (page) return windowMenu(ide, bridge, Number(page[1]));
  const target = /^(?:切换)?窗口\s*([1-9]\d?)( #[a-f0-9]{12})?$/.exec(value);
  if (target) return `/target ${target[1]}${target[2] ?? ""}`;
  const pick = /^选择\s*([1-9]\d?)$/.exec(value);
  if (pick) return "/pick " + pick[1];
  const choice = /^选\s*([a-d])$/i.exec(value);
  if (choice) return `/choose ${choice[1]?.toUpperCase()}`;
  return shortcuts.get(value) ?? value;
}

export function menuText(value: QuickMenu): string {
  if (value.layout === "sessionGrid") {
    const navigation = value.buttons.map(button => button.label).filter(label => !/^会话\d+$/.test(label));
    return [value.title, value.description, `点编号或发送「${value.buttons[0]?.label}」等文字切换。`, navigation.join(" · ")].join("\n");
  }
  return [value.title, value.description, "可直接发送以下文字", value.buttons.map((button) => button.label).join(" · ")].join("\n");
}
