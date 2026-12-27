import { strict as assert } from "node:assert";
import { runInNewContext } from "node:vm";
import { DesktopSessions, sessionExpression, SessionRow } from "../cdp/desktopSessions";
import type { BaseCdpClient } from "../cdp/BaseCdpClient";
import { CommandRouter } from "../platform/CommandRouter";
import { config } from "../config";

function node(textContent: string, attrs: Record<string, string> = {}) {
  return {
    textContent, id: "", attrs,
    getAttribute: (name: string) => attrs[name],
    closest: (_selector: string): unknown => null,
    querySelector: (_selector: string): unknown => null,
    getClientRects: () => [1], click: () => {}
  };
}
type Element = ReturnType<typeof node>;

function simulate(ide: "cursor" | "codex", find: (selector: string) => Element[]) {
  const document = { querySelectorAll: find, querySelector: (selector: string) => find(selector)[0] };
  return async (key?: string) => runInNewContext(sessionExpression(ide, key), {
    document, setTimeout: (callback: () => void) => callback()
  });
}

async function testCodexRows() {
  const prefix = "data-app-action-sidebar-thread-";
  const project = node("", { "data-app-action-sidebar-project-id": "p", "data-app-action-sidebar-project-label": "项目" });
  const list = node("", { "data-app-action-sidebar-project-list-id": "p" });
  const active = node("", { "data-above-composer-conversation-id": "one" });
  const clicks: string[] = [];
  const thread = (id: string, selected: boolean) => {
    const row = node("", { [prefix + "id"]: "local:" + id, [prefix + "title"]: "同名会话", [prefix + "selected"]: String(selected) });
    const button = node("");
    row.querySelector = (selector) => selector === "button[data-interactive-row-button]" ? button : null;
    row.closest = selector => selector.includes("project-list-id") ? list : null;
    button.click = () => {
      clicks.push(id);
      row.attrs[prefix + "selected"] = "true";
      if (id !== "stuck") active.attrs["data-above-composer-conversation-id"] = id;
    };
    return row;
  };
  const rows = [thread("one", true), thread("two", false), thread("one", false), thread("stuck", false)];
  const read = simulate("codex", selector => selector.includes("project-row") ? [project]
    : selector.includes("thread-row") ? rows : selector.includes("above-composer") ? [active] : []);
  const sessions: SessionRow[] = await read();
  assert.equal(sessions.length, 3);
  assert.equal(sessions[0]?.project, "项目");
  assert.equal(await read(sessions[0]!.key), "selected");
  assert.deepEqual(clicks, []);
  rows.reverse();
  assert.equal(await read(sessions[1]!.key), "selected");
  assert.equal(await read(sessions[2]!.key), "unverified");
  assert.equal(await read("removed"), "stale");
  assert.deepEqual(clicks, ["two", "stuck"]);
}

async function testCursorRows() {
  let open = false;
  const toggle = node("");
  toggle.click = () => { open = !open; };
  const tab = (title: string, selected = false) => {
    const row = node("", { "data-selected": String(selected) });
    const name = node(title);
    row.querySelector = () => name;
    name.click = () => { row.attrs["data-selected"] = "true"; };
    return row;
  };
  const tabs = [tab("已打开", true), tab("另一个"), tab("重名"), tab("重名")];
  const history = node("历史会话");
  const menu = node("");
  history.closest = s => s.startsWith('[role="menuitem"]') ? menu : null;
  history.click = () => { open = false; tabs.push(tab(history.textContent, true)); };
  const read = simulate("cursor", selector => {
    if (selector.startsWith(".agent-tab:")) return tabs;
    if (selector.includes("data-command-id")) return [toggle];
    if (open && selector.includes("menu-label")) return [history];
    if (open && selector.includes("menu-content")) return [menu];
    return [];
  });
  const sessions: SessionRow[] = await read();
  assert.equal(sessions.map(s => s.title).join(","), "已打开,另一个,历史会话");
  assert.equal(open, false);
  assert.equal(await read(sessions[1]!.key), "selected");
  assert.equal(await read(sessions[2]!.key), "selected");
  assert.equal(open, false);
  assert.equal(await read("title:重名"), "stale");
}

async function testSessionRouting() {
  const router = new CommandRouter();
  const channel = "wecom:test-sessions";
  router["ideByChannel"].set(channel, "codex");
  const switched: string[] = [];
  const rows = Array.from({ length: 7 }, (_, i) => ({
    key: "private-" + i, title: i === 0 ? "TOKEN=secretvalue" : "标题 " + i, selected: i === 1, project: "项目"
  }));
  const sessions = router["bridge"].desktopSessions("codex")!;
  sessions.list = async () => ({ targetId: "original", rows: [...rows] });
  sessions.select = async (target, key) => {
    switched.push(target + "/" + key);
    return "selected";
  };
  router["bridge"].relayPrompt = async () => { throw Error("A session command must not send a prompt"); };
  const resolve = (text: string) => router.prepareImInput(channel, text);
  assert.match(await router.handleImText(channel, "菜单"), /切换会话/);
  assert.doesNotMatch(await router.handleImText(channel, "更多操作"), /继续任务/);
  assert.match(await router.handleImText(channel, "继续任务"), /会话1/);
  const first = await resolve("切换会话");
  assert.ok(typeof first !== "string");
  assert.doesNotMatch(JSON.stringify(first), /secretvalue|private-|original/);
  assert.match(first.description, /会话2（当前）/);
  const next = first.buttons.find(b => b.label === "会话第2页")!;
  const second = await resolve(next.input);
  assert.ok(typeof second !== "string");
  assert.equal(second.buttons.length, 6);
  const pick = second.buttons[1]!.input;
  rows.reverse();
  assert.match(await router.handleImText("qq:other", pick), /过期/);
  router["activeRequestByChannel"].set(channel, 1);
  assert.match(await router.handleImText(channel, pick), /正在接收/);
  router["activeRequestByChannel"].delete(channel);
  assert.match(await router.handleImText(channel, pick), /标题 4/);
  assert.match(await router.handleImText(channel, pick), /过期/);
  await resolve("会话列表");
  assert.match(await router.handleImText(channel, pick), /过期/);
  assert.match(await router.handleImText(channel, "会话2"), /标题 5/);
  assert.deepEqual(switched, ["original/private-4", "original/private-5"]);
  assert.equal(await resolve("1"), "1");
  assert.equal(await resolve("帮我看看会话2"), "帮我看看会话2");
}

async function testSessionLock() {
  const cdp = {
    withClient: async (callback: (client: object, target: object) => unknown) => callback({}, { id: "window" }),
    evaluateJson: async () => "selected",
    listPageTargets: async () => [{ id: "window" }],
    setManualTargetByPageIndex: async () => ({ id: "window" })
  } as unknown as BaseCdpClient;
  const qq = new DesktopSessions("codex", cdp);
  const wecom = new DesktopSessions("codex", cdp);
  assert.equal(await qq.select("old-window", "key"), "stale");
  await qq.relay(async () => assert.equal(await wecom.select("window", "key"), "busy"));
  assert.equal(await wecom.select("window", "key"), "selected");
}

export async function testSessions() {
  const backend = config.bridgeBackendMode;
  try {
    config.bridgeBackendMode = "cdp";
    await testCodexRows();
    await testCursorRows();
    await testSessionRouting();
    await testSessionLock();
  } finally {
    config.bridgeBackendMode = backend;
  }
}
