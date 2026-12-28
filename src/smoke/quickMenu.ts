import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type WebSocket from "ws";
import { config } from "../config";
import { CommandRouter } from "../platform/CommandRouter";
import { QQService } from "../platform/QQService";
import { WeComAibotService } from "../platform/WeComAibotService";
import { WeComService } from "../platform/WeComService";
import { encryptWeixinMessage, sha1Signature } from "../platform/weixinCrypto";
import type { WeComMenuCards } from "../platform/wecomMenuCards";

type Card = ReturnType<WeComMenuCards["create"]>;

function mockSessions(router: CommandRouter) {
  const selected: string[] = [];
  const sessions = router["bridge"].desktopSessions("codex")!;
  sessions.list = async () => ({
    targetId: "window", rows: [{ key: "key", title: "历史任务", project: "测试", selected: false }]
  });
  sessions.select = async (target, key) => { selected.push(target + "/" + key); return "selected"; };
  return selected;
}

function simulateExit(router: CommandRouter, blocked: boolean) {
  const attempts: string[] = [];
  Object.assign(router["desktop"], {
    inspectIde: async () => ({ state: "plain", identity: "123-456", exe: "test" }),
    launchIde: async (ide: string, request: { identity: string; force: boolean }) => {
      attempts.push(`${ide} ${request.identity} ${request.force ? "force" : "normal"}`);
      return blocked && !request.force ? { blocked: true } : "调试端口已就绪";
    }
  });
  return attempts;
}

async function testShortcuts(): Promise<void> {
  const router = new CommandRouter();
  const resolve = (text: string) => router.prepareImInput("qq:test", text);
  for (const input of ["1", "A", "修改菜单", "帮我切换窗口看看", "选项 B", "/target 2"]) {
    assert.equal(await resolve(input), input);
  }
  assert.equal(await resolve("选 A"), "/choose A");
  assert.equal(await resolve("窗口2"), "/target 2");
  assert.equal(await resolve("查看进度"), "/progress");
  assert.match(await router.handleImText("wechat:test", "菜单"), /切换已有窗口/);
  router["ideByChannel"].set("qq:test", "codex");
  assert.doesNotMatch(await router.handleImText("qq:test", "切换模式"), /调试模式/);
  router["ideByChannel"].set("qq:test", "cursor");
  assert.match(await router.handleImText("qq:test", "切换模式"), /调试模式/);

  const bridge = router["bridge"];
  const targets = ["first", "second", "third", "fourth"].map((id) => ({ id, title: id, type: "page", url: "" }));
  for (const [ide, client] of Object.entries(bridge["clients"])) {
    client.listChatTargets = async () => ide === "cursor" ? targets : [];
    client.targetSelectionStatus = async () => ({ mode: "auto", manualTargetId: null, manualTargetTitle: null });
  }
  const selected: string[] = [];
  bridge["clients"].cursor.selectTarget = async (index, expectedId) => {
    const id = targets[Number(index) - 1]?.id;
    assert.ok(id && id === expectedId);
    selected.push(id);
    return { text: id, metadata: { target_id: id } };
  };
  const windows = await resolve("切换窗口");
  assert.ok(typeof windows !== "string");
  assert.equal(windows.buttons.length, 6);
  assert.match(await router.handleImText("qq:test", "窗口第2页"), /fourth/);
  const button = windows.buttons[0]!;
  targets.reverse();
  assert.match(await router.handleImText("qq:test", button.input), /first/);
  targets.pop();
  assert.match(await router.handleImText("qq:test", button.input), /窗口已关闭/);
  assert.deepEqual(selected, ["first"]);
}

async function testQqMenu(): Promise<void> {
  const qq = new QQService();
  Object.assign(config.qq, {
    allowedOpenIds: ["user"], allowedGroupOpenIds: ["group"], keyboardTemplateId: "", menuFeatureId: "menu"
  });
  qq["getAccessToken"] = async () => "mock";
  const sent: string[] = [];
  let rejectKeyboard = false;
  globalThis.fetch = async (_url, init) => {
    const body = String(init?.body);
    sent.push(body);
    return Response.json(rejectKeyboard && body.includes('"keyboard"') ? { code: 40001 } : { id: "sent" });
  };
  const body = () => JSON.parse(sent.at(-1)!);
  await qq["processPrivate"]("user", "m1", "菜单");
  assert.equal(body().msg_id, "m1");
  assert.equal(body().keyboard.content.rows.length, 3);
  const button = body().keyboard.content.rows[1].buttons[1];
  assert.equal(button.action.enter, true);
  assert.equal(button.action.data, "查看进度");
  await qq["processPrivate"]("user", "m2", button.action.data);
  assert.match(body().content, /没有进行中的请求/);
  await qq["processGroup"]("group", "user", "g1", "菜单");
  assert.deepEqual(body().keyboard.content.rows[0].buttons[0].action.permission.specify_user_ids, ["user"]);
  await qq["processGroup"]("group", "other", "g2", "菜单");
  assert.equal(sent.length, 3);
  rejectKeyboard = true;
  await qq["processPrivate"]("user", "m3", "菜单");
  assert.equal(body().msg_type, 0);
  assert.equal(body().keyboard, undefined);
  assert.equal(body().msg_seq, 3);
  assert.match(body().content, /切换已有窗口/);
  rejectKeyboard = false;
  config.qq.keyboardTemplateId = "test-template";
  const event = { d: { type: 12, id: "123", user_openid: "user", data: { resolved: { feature_id: "menu" } } } };
  await qq["handleMenuInteraction"](event);
  assert.deepEqual(JSON.parse(sent.at(-2)!), { code: 0 });
  assert.equal(body().event_id, "INTERACTION_CREATE:123");
  assert.equal(body().msg_id, undefined);
  assert.equal(body().keyboard.id, "test-template");
  await qq["handleMenuInteraction"](event);
  assert.equal(sent.length, 8);
  await qq["handleMenuInteraction"]({ d: { ...event.d, id: "124", user_openid: "other" } });
  assert.deepEqual(body(), { code: 4 });
  await qq["handleMenuInteraction"]({ d: { ...event.d, id: "125", data: { resolved: { feature_id: "/restart" } } } });
  assert.deepEqual(body(), { code: 1 });
  const relayed: string[] = [];
  qq["relayPrivateStream"] = async (_id, _msg, text) => { relayed.push(text); };
  await qq["processPrivate"]("user", "m4", "选 B");
  await qq["processPrivate"]("user", "m5", "帮我做个菜单");
  assert.deepEqual(relayed, ["/choose B", "帮我做个菜单"]);

  qq["router"]["ideByChannel"].set("qq:user", "codex");
  const selected = mockSessions(qq["router"]);
  await qq["processPrivate"]("user", "s1", "切换会话");
  assert.match(body().markdown.content, /历史任务/);
  const pick = body().keyboard.content.rows[0].buttons[0].action.data;
  await qq["processPrivate"]("user", "s2", pick);
  assert.match(body().content, /已切换到/);
  assert.deepEqual(selected, ["window/key"]);
  assert.deepEqual(relayed, ["/choose B", "帮我做个菜单"]);

  const sessions = qq["router"]["bridge"].desktopSessions("codex")!;
  const rows = Array.from({ length: 71 }, (_, i) => ({
    key: "id-" + (i + 1), title: "标题" + (i + 1) + "🍋".repeat(50), project: "项目".repeat(12), selected: i === 22
  }));
  type Button = { id: string; action: { data: string; permission: { specify_user_ids: string[] } }; render_data: { label: string } };
  const keyboard = (): Button[] => {
    const grid: { buttons: Button[] }[] = body().keyboard.content.rows;
    assert.ok(grid.length <= 5 && grid.every(row => row.buttons.length <= 5));
    const buttons = grid.flatMap(row => row.buttons);
    assert.equal(new Set(buttons.map(button => button.id)).size, buttons.length);
    assert.equal(buttons.at(-1)?.action.data, "返回菜单");
    return buttons;
  };
  for (const sizes of [[23], [24], [23, 2], [23, 23], [23, 22, 2], [23, 22, 22, 4]]) {
    const count = sizes.reduce((a, b) => a + b, 0);
    sessions.list = async () => ({ targetId: "window", rows: rows.slice(0, count) });
    let input = "切换会话";
    let index = 0;
    for (const [page, size] of sizes.entries()) {
      await qq["processPrivate"]("user", `grid-${count}-${page}`, input);
      const buttons = keyboard();
      const content: string = body().markdown.content;
      assert.ok(content.length <= 1800 && !/[\uD800-\uDFFF]/u.test(content));
      assert.equal(content.match(/^会话\d+/gm)?.length, size);
      if (!page) assert.match(content, /会话23（当前）/);
      for (const button of buttons.slice(0, size)) {
        index++;
        assert.equal(button.render_data.label, String(index));
        assert.ok(button.action.data.startsWith(`会话${index} #`));
      }
      if (page) assert.ok(buttons[size]?.action.data.startsWith(`会话第${page}页 #`));
      if (page + 1 < sizes.length) {
        input = buttons.at(-2)!.action.data;
        assert.ok(input.startsWith(`会话第${page + 2}页 #`));
      }
    }
    assert.equal(index, count);
  }
  await qq["processPrivate"]("user", "pick-71", keyboard()[3]!.action.data);
  assert.equal(selected.at(-1), "window/id-71");
  qq["router"]["ideByChannel"].set("qq-group:group:user", "codex");
  await qq["processGroup"]("group", "user", "grid-group", "切换会话");
  assert.equal(keyboard().length, 25);
  for (const button of keyboard()) assert.deepEqual(button.action.permission.specify_user_ids, ["user"]);
  rejectKeyboard = true;
  await qq["processPrivate"]("user", "grid-text", "切换会话");
  assert.match(body().content, /会话第2页/);
  assert.equal(body().keyboard, undefined);
  rejectKeyboard = false;

  const attempts = simulateExit(qq["router"], true);
  await qq["processPrivate"]("user", "r1", "重开 Codex");
  assert.match(body().markdown.content, /自动强退.*未保存/);
  const normal = body().keyboard.content.rows[0].buttons[0].action.data;
  assert.match(normal, /^确认重开 \d{6}$/);
  await qq["processPrivate"]("user", "r2", normal.replace("重开", "强退"));
  assert.match(body().content, /无效/);
  assert.equal(attempts.length, 0);
  const beforeConfirm = sent.length;
  await qq["processPrivate"]("user", "r3", normal);
  assert.equal(sent.length, beforeConfirm + 1);
  assert.equal(body().keyboard, undefined);
  assert.match(body().content, /已就绪/);
  await qq["processPrivate"]("user", "r4", normal);
  assert.match(body().content, /无效/);
  assert.deepEqual(attempts, ["codex 123-456 normal", "codex 123-456 force"]);
  for (const id of ["qq-group:group:user", "qq:other", "wecom-aibot-group:g:user"]) {
    const request = await qq["router"].handleImText(id, "重开 Cursor");
    assert.doesNotMatch(request, /自动强退/);
    const reply = await qq["router"].handleImText(id, request.match(/确认重开 \d{6}/)![0]);
    assert.match(reply, /尚未退出/);
    assert.equal(attempts.at(-1), "cursor 123-456 normal");
  }
}

async function testReopenInFlight(): Promise<void> {
  const router = new CommandRouter();
  const id = "qq:user";
  config.qq.allowedOpenIds = ["user"];
  for (const action of ["cancel", "revoke", "replace"]) {
    const attempts: boolean[] = [];
    let finish!: () => void;
    const waiting = new Promise<void>(resolve => { finish = resolve; });
    Object.assign(router["desktop"], {
      inspectIde: async () => ({ state: "plain", identity: "123-456", exe: "test" }),
      launchIde: async (_ide: string, request: { force: boolean }) => {
        attempts.push(request.force);
        await waiting;
        return { blocked: true };
      }
    });
    const menu = await router.handleImText(id, "重开 Codex");
    const confirm = menu.match(/确认重开 \d{6}/)![0];
    const result = router.handleImText(id, confirm);
    await setImmediate();
    assert.match(await router.handleImText(id, confirm), /无效/);
    if (action === "cancel") await router.handleImText(id, "取消重开");
    if (action === "revoke") config.qq.allowedOpenIds = [];
    if (action === "replace") await router.handleImText(id, "重开 Cursor");
    finish();
    assert.match(await result, /取消|尚未退出/);
    assert.deepEqual(attempts, [false]);
    if (action === "replace") assert.equal(router["reopen"].get(id)?.ide, "cursor");
    config.qq.allowedOpenIds = ["user"];
  }
}

async function testAibotMenu(): Promise<void> {
  config.wecomAibot.allowedUserIds = ["user", "other"];
  const bot = new WeComAibotService();
  const frames: string[] = [];
  let rejectCards = false;
  bot["ws"] = {
    readyState: 1,
    send: (raw: string) => {
      frames.push(raw);
      const { headers, body } = JSON.parse(raw);
      bot["onSocketMessage"](JSON.stringify({ headers, errcode: rejectCards && body.template_card ? 1 : 0 }));
    }
  } as unknown as WebSocket;
  const last = () => JSON.parse(frames.at(-1)!);
  const group = { chattype: "group", chatid: "group", from: { userid: "user" } };
  await bot["handleMessage"]({ cmd: "aibot_msg_callback", headers: { req_id: "1" },
    body: { ...group, msgtype: "text", text: { content: "@bot 菜单" } } });
  const card: Card = last().body.template_card;
  const click = (id: string, userid: string, key: string) => bot["handleMessage"]({
    cmd: "aibot_event_callback", headers: { req_id: id },
    body: { ...group, from: { userid }, event: { eventtype: "template_card_event", event_key: key, task_id: card.task_id } }
  });
  const key = card.button_list.find((button) => button.text === "更多操作")!.key;
  await click("2", "user", "/restart");
  await click("3", "other", key);
  assert.equal(frames.length, 1);
  await click("4", "user", key);
  assert.equal(last().cmd, "aibot_respond_update_msg");
  assert.equal(last().body.template_card.task_id, card.task_id);
  assert.deepEqual(last().body.userids, ["user"]);
  await click("5", "user", key);
  assert.equal(frames.length, 2);
  const more: Card = last().body.template_card;
  await click("6", "user", more.button_list.find((button) => button.text === "取消等待")!.key);
  assert.equal(last().cmd, "aibot_send_msg");
  assert.equal(last().body.chatid, "group");
  assert.match(last().body.markdown.content, /没有可取消的请求/);
  bot["onSocketMessage"](JSON.stringify({ cmd: "aibot_event_callback", headers: { req_id: "welcome" },
    body: { from: { userid: "user" }, event: { eventtype: "enter_chat" } } }));
  await setImmediate();
  assert.equal(last().cmd, "aibot_respond_welcome_msg");
  assert.equal(last().body.msgtype, "template_card");
  const attempts = simulateExit(bot["router"], true);
  const origin = { from: { userid: "user" } };
  await bot["handleMessage"]({ cmd: "aibot_msg_callback", headers: { req_id: "reopen" },
    body: { ...origin, msgtype: "text", text: { content: "重开 Cursor" } } });
  const tap = async (id: string, label: string) => {
    const menu: Card = last().body.template_card;
    const key = menu.button_list.find(button => button.text.startsWith(label))!.key;
    await bot["handleMessage"]({ cmd: "aibot_event_callback", headers: { req_id: id },
      body: { ...origin, event: { eventtype: "template_card_event", event_key: key, task_id: menu.task_id } } });
  };
  assert.match(last().body.template_card.main_title.desc, /自动强退.*未保存/);
  await tap("confirm", "确认重开");
  assert.equal(last().cmd, "aibot_send_msg");
  assert.match(last().body.markdown.content, /已就绪/);
  assert.deepEqual(attempts, ["cursor 123-456 normal", "cursor 123-456 force"]);
  const bridge = bot["router"]["bridge"];
  bot["router"]["ideByChannel"].set("wecom-aibot:user", "cursor");
  for (const [ide, client] of Object.entries(bridge["clients"])) {
    client.listChatTargets = async () => ide === "codex" ? [{ id: "main", title: "Demo", url: "", type: "page" }] : [];
    client.targetSelectionStatus = async () => ({ mode: "auto", manualTargetId: null, manualTargetTitle: null });
  }
  bridge["clients"].codex.selectTarget = async () => ({ text: "ok", metadata: { target_id: "main" } });
  await bot["handleMessage"]({ cmd: "aibot_msg_callback", headers: { req_id: "windows" },
    body: { ...origin, msgtype: "text", text: { content: "切换已有窗口" } } });
  await tap("select-window", "窗口1");
  assert.equal(JSON.parse(frames.at(-2)!).body.template_card.main_title.title, "Courier · Codex");
  assert.match(last().body.markdown.content, /Codex/);
  const selected = mockSessions(bot["router"]);
  await bot["handleMessage"]({ cmd: "aibot_msg_callback", headers: { req_id: "sessions" },
    body: { ...origin, msgtype: "text", text: { content: "菜单" } } });
  await tap("list", "切换会话");
  assert.match(last().body.template_card.main_title.desc, /历史任务/);
  await tap("switch", "会话1");
  assert.match(last().body.markdown.content, /已切换到/);
  assert.deepEqual(selected, ["window/key"]);
  rejectCards = true;
  await bot["handleMessage"]({ cmd: "aibot_msg_callback", headers: { req_id: "7" },
    body: { ...group, msgtype: "text", text: { content: "菜单" } } });
  assert.match(last().body.stream.content, /查看进度/);

  let finishTask!: () => void;
  let finishNotice!: () => void;
  const busy = new Promise<void>((resolve) => { finishTask = resolve; });
  const slow = new Promise<void>((resolve) => { finishNotice = resolve; });
  const order: number[] = [];
  bot["sendCardResult"] = async () => slow;
  const first = bot["enqueueUserJob"]("user", "8", async () => { await busy; order.push(1); });
  const second = bot["enqueueUserJob"]("user", "9", async () => { order.push(2); }, "group");
  const third = bot["enqueueUserJob"]("user", "10", async () => { order.push(3); });
  await bot["handleMessage"]({ cmd: "aibot_msg_callback", headers: { req_id: "11" },
    body: { ...group, msgtype: "text", text: { content: "查看进度" } } });
  assert.equal(last().headers.req_id, "11");
  finishTask();
  await setImmediate();
  assert.deepEqual(order, [1]);
  finishNotice();
  await Promise.all([first, second, third]);
  assert.deepEqual(order, [1, 2, 3]);
  assert.equal(bot["userQueue"].size, 0);
}

async function testWeComMenu(): Promise<void> {
  const svc = new WeComService();
  const aesKey = randomBytes(32).toString("base64").slice(0, 43);
  Object.assign(config.wecom, { enabled: true, aesKey, corpId: "corp", agentId: "123", token: "test",
    secret: "test", allowedUserIds: ["user"] });
  svc["getAccessToken"] = async () => "mock";
  const sent: string[] = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(String(init?.body));
    return Response.json({ errcode: 0 });
  };
  const callback = async (event: string, key: string, task = "") => {
    const xml = `<xml><FromUserName>user</FromUserName><AgentID>123</AgentID><MsgType>event</MsgType>
      <Event>${event}</Event><EventKey>${key}</EventKey><TaskId>${task}</TaskId></xml>`;
    const encrypt = encryptWeixinMessage(xml, aesKey, "corp");
    const query = new URLSearchParams({ timestamp: "1", nonce: "2", msg_signature: sha1Signature(["test", "1", "2", encrypt]) });
    const response = await svc.handleRequest("POST", query, `<xml><Encrypt>${encrypt}</Encrypt></xml>`);
    assert.equal(response.status, 200);
    await setImmediate();
  };
  await callback("CLICK", "courier_menu");
  const card: Card = JSON.parse(sent[0]!).template_card;
  const key = card.button_list.find((button) => button.text === "查看进度")!.key;
  await callback("template_card_event", key, card.task_id);
  await callback("template_card_event", key, card.task_id);
  assert.match(JSON.parse(sent[1]!).text.content, /没有进行中的请求/);
  assert.equal(sent.length, 2);
  const attempts = simulateExit(svc["router"], false);
  await svc["processMessage"]("user", "重开 Cursor");
  const latestCard = (): Card => JSON.parse(sent.at(-1)!).template_card;
  const confirm = latestCard();
  const proceed = confirm.button_list.find(button => button.text.startsWith("确认重开"))!;
  assert.equal(proceed.style, 2);
  assert.match(confirm.main_title.desc, /自动强退.*未保存/);
  await callback("template_card_event", proceed.key, confirm.task_id);
  assert.match(JSON.parse(sent.at(-1)!).text.content, /已就绪/);
  await svc["processMessage"]("user", proceed.text);
  assert.match(JSON.parse(sent.at(-1)!).text.content, /无效/);
  assert.deepEqual(attempts, ["cursor 123-456 normal"]);
}

async function testChannelResults() {
  for (const channel of ["qq:one", "wecom:two", "wecom-aibot:three"]) {
    const router = new CommandRouter();
    const delivered: string[] = [];
    const previews: string[] = [];
    Object.assign(router["stateStore"], { recordPrompt: () => {},
      recordDelivered: (_channel: number, reply: string) => delivered.push(reply) });
    router["bridge"].relayPrompt = async (input, options) => {
      const step = {phase:"working" as const, text:"检查", display:"› 检查\n\n正在处理", content:"正在处理"};
      await options?.onProgress?.(step);
      await options?.onProgress?.(step);
      if (input === "error") throw new Error("ghp_abcdefghijkl");
      options?.onResult?.({text: input, metadata:{status: input === "failed" ? "failed" : "delivered"}});
      return input;
    };
    const send = (text:string) => router["relayPrompt"](channel, text, "codex", {
      onProgress: event => { previews.push(event.display!); }
    });
    assert.equal(await send("结果 ghp_abcdefghijkl"),"结果 [REDACTED_TOKEN]");
    assert.deepEqual(previews, ["› 检查\n\n正在处理"]);
    assert.equal(await send("选哪个？"),"选哪个？");
    assert.equal(await send("failed"),"failed");
    await assert.rejects(send("error"), /\[REDACTED_TOKEN\]/);
    assert.deepEqual(delivered, ["结果 [REDACTED_TOKEN]","选哪个？"]);
    assert.equal(router["progressByChannel"].size,0);
    assert.equal(router["activeRequestByChannel"].size,0);
  }
}

async function testRelayQueues() {
  for (const platform of ["QQ", "WeCom", "Aibot"]) {
    const qq = new QQService(), wecom = new WeComService(), bot = new WeComAibotService();
    const order: string[] = [];
    let releaseA!: () => void, releaseB!: () => void;
    const active = new Promise<void>(resolve => { releaseA = resolve; });
    const delayed = new Promise<void>(resolve => { releaseB = resolve; });
    const notice = async (id: string) => {
      if (id === "B") await delayed;
      if (id === "C") throw new Error("simulated notice failure");
    };
    Object.assign(qq, { sendPrivate: async (_user: string, _text: string, id: string) => notice(id) });
    Object.assign(bot, { pushStream: notice });
    const offer = (id: string, user = "u") => {
      const job = async () => {
        order.push(id);
        if (id === "A") await active;
        if (id === "B") throw new Error("simulated task failure");
      };
      if (platform === "QQ") return qq["enqueuePrivateJob"](user, id, job);
      if (platform === "WeCom") return wecom["enqueueUserJob"](user, job, () => notice(id));
      return bot["enqueueUserJob"](user, id, job);
    };
    const first = offer("A"), second = assert.rejects(offer("B"), /simulated task failure/), third = offer("C");
    await setImmediate();
    assert.deepEqual(order, ["A"], platform);
    await offer("independent", "other");
    releaseA();
    await first;
    await setImmediate();
    assert.deepEqual(order, ["A", "independent"], platform);
    releaseB();
    await Promise.all([second, third]);
    await offer("D");
    assert.deepEqual(order, ["A", "independent", "B", "C", "D"], platform);
    for (const map of [qq["privateRelayQueue"], qq["privateQueueDepth"], wecom["userQueue"],
      wecom["userQueueDepth"], bot["userQueue"], bot["userQueueDepth"]]) assert.equal(map.size, 0, platform);
  }
}

export async function testQuickMenus(): Promise<void> {
  const original = { qq: { ...config.qq }, wecom: { ...config.wecom }, wecomAibot: { ...config.wecomAibot },
    bridgeBackendMode: config.bridgeBackendMode };
  const fetch = globalThis.fetch;
  try {
    config.bridgeBackendMode = "cdp";
    await testShortcuts();
    await testQqMenu();
    await testReopenInFlight();
    await testAibotMenu();
    await testWeComMenu();
    await testRelayQueues();
    await testChannelResults();
  } finally {
    globalThis.fetch = fetch;
    Object.assign(config, original);
  }
}
