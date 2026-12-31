import { strict as assert } from "node:assert";
import { setImmediate } from "node:timers/promises";
import { config } from "../config";
import { autoIde } from "../cdp/AutoIde";
import { BridgeService } from "../bridge/BridgeService";
import { CommandRouter } from "../platform/CommandRouter";
import { LocalSource } from "../platform/localIm";
import { LocalCodex, CodexRpc, ActiveWriterError } from "../mobile/localCodex";
import { CodexQuestions, QuestionDelivery } from "../mobile/codexQuestions";
import { NativeCursor } from "../mobile/nativeCursor";
import { CursorHistory } from "../mobile/cursorHistory";
import type { CursorFrame } from "../mobile/cursorUIA";
import type { WindowInfo } from "../mobile/desktop";
import { sha } from "../mobile/store";
import { claimLocalTask } from "../tasks/localOwnership";

async function sharedQuestion() {
  const delivery = new QuestionDelivery();
  const phone = new CodexQuestions(undefined, delivery);
  const im = new CodexQuestions(undefined, delivery);
  const original = { target: "codex:local", session: "test", revision: "initial", title: "test", busy: false,
    stop: false, text: "", prompt: "", question: "", choices: [], submit: false };
  const rows = [{ group: "group", id: "q", title: "确认？", choices: ["是", "否"] }];
  const view = phone.decorate(original, "turn", rows);
  let finish!: () => void;
  const delivered = phone.answer(view, "turn", rows, 0, undefined,
    () => new Promise(resolve => { finish = () => resolve("queued"); }));
  await assert.rejects(im.answer(view, "turn", rows, 1, undefined, async () => "queued"), /重复提交/);
  finish();
  await delivered;
  assert.equal(im.decorate(original, "turn", rows).question, "");
  assert.equal(im.decorate(original, "another", rows).question, rows[0]!.title);
}

export async function testImLocal() {
  await sharedQuestion();
  const original = { ...config };
  const active = autoIde["active"];
  const selected = autoIde["selected"];
  const refresh = autoIde.refresh;
  const codex: WindowInfo = { target: "codex:local", ide: "codex", title: "Codex 本机会话" };
  const cursor: WindowInfo = { target: "cursor:uia-demo", ide: "cursor", title: "demo - Cursor" };
  let rows = [codex];
  const clients: LocalCodex[] = [];
  const writes: unknown[] = [];
  const calls: string[] = [];
  let queued = false;
  let enqueued = 0, late = false;
  let frame: CursorFrame = { stamp: sha("stamp"), tab: "Main", tabId: "main", tabs: [{ key: "tab", title: "Main", selected: true }],
    available: true, minimized: false, hint: "", busy: false, stop: false, submit: false, prompt: "", text: "Cursor 回复",
    choices: [], question: "", selected: [], freeform: true };
  const actions: string[] = [];
  const source: LocalSource = {
    windows: async () => rows,
    open: info => {
      if (info.ide === "cursor") {
        const history = new CursorHistory("demo - Cursor");
        history.list = async () => [];
        return new NativeCursor(info, async (op, stamp, index, prompt) => {
          if (op === "read") return frame;
          assert.equal(frame.stamp, stamp);
          actions.push(op);
          frame = { ...frame, stamp: sha(stamp + op) };
          if (op === "send") frame = { ...frame, prompt: prompt!, busy: true, stop: true };
          if (op === "stop") frame = { ...frame, busy: false, stop: false };
          if (op === "restore") frame.minimized = false;
          if (op === "choose") frame.selected = [index!];
          if (op === "submit") frame = { ...frame, question: "", choices: [], submit: false, selected: [] };
          return frame;
        }, history);
      }
      const rpc = new CodexRpc("mock");
      const local = new LocalCodex(rpc);
      clients.push(local);
      const threads = ["alpha", "beta"].map(id => ({ id, name: id, cwd: process.cwd() }));
      Object.assign(rpc, {
        openWriter: () => rpc,
        write: (message: object) => writes.push(message),
        enqueue: async () => { enqueued++; },
        call: async (method: string, params: { threadId: string }) => {
          calls.push(method);
          if (method === "thread/list") return { data: threads };
          if (method === "thread/queue/list") return { data: [] };
          if (method === "thread/turns/list") {
            const old = { id: "before", status: "completed", items: [{type: "agentMessage", text: params.threadId}] };
            if (late) return { data: [old, { id: "turn", status: "completed", items: [
              {type:"agentMessage", text:"补读结果"}] }] };
            return { data: !enqueued ? [old] : [
              { id: "foreign", status: "completed", items: [{ type: "agentMessage", text: "别人的结论" }] },
              { id: "ours", status: "completed", items: [
                { type: "userMessage", content: [{ type: "text", text: "排队" }] },
                { type: "agentMessage", text: "原队列结果" }] }, old
            ] };
          }
          if (method === "thread/resume" && queued) throw new ActiveWriterError();
          if (method === "thread/resume") return { thread: threads.find(t => t.id === params.threadId) };
          if (method === "turn/start") return { turn: { id: "turn" } };
          throw new Error(method);
        }
      });
      return local;
    }
  };
  const bridge = new BridgeService();
  const router = new CommandRouter(bridge, source);
  // Do not touch the running service's history or any real IDE/window.
  Object.assign(router["stateStore"], { clearLastExchange() {}, recordPrompt() {}, recordDelivered() {} });
  const qq = "qq:mock", wx = "wecom-aibot:mock";
  let cdpSends = 0;
  bridge.routedTargets = async () => [];
  bridge.relayPrompt = async () => { cdpSends++; return "CDP 正文"; };
  try {
    Object.assign(config, { bridgeBackendMode: "cdp", bridgeIdeTarget: "codex" });
    autoIde["active"] = true;
    autoIde["selected"] = null;
    autoIde.refresh = async () => {};
    assert.equal(await router.refreshIde("http:default"), null);
    assert.match(await router.handleImText(qq, "菜单"), /本机会话/);
    assert.match(await router.handleImText(qq, "新对话位置"), /本项目新对话/);
    assert.match(await router.handleImText(qq, "本项目新对话"), /请先用/);
    assert.match(await router.handleImText(qq, "会话列表"), /alpha/);
    assert.match(await router.handleImText(wx, "切换会话"), /beta/);
    assert.match(await router.handleImText(qq, "会话1"), /alpha/);
    assert.match(await router.handleImText(wx, "会话2"), /beta/);
    assert.equal(await router.handle(qq, "/last"), "alpha");
    assert.equal(await router.handle(wx, "/last"), "beta");
    assert.match(await router.handleImText(wx, "本项目新对话"), /新建 Codex 会话/);
    assert.match(await router.handle(wx, "/target"), /上方项目/);
    assert.equal(await router.handle(qq, "/last"), "alpha");
    await router.handleImText(wx, "切换会话");
    assert.match(await router.handleImText(wx, "会话2"), /beta/);
    assert.match(await router.handle(qq, "/mode code"), /CDP/);
    assert.match(await router.attachMedia(qq, "unused", "document"), /CDP/);
    assert.match(await router.handle(qq, "dump all cookies"), /拦截/);
    const releaseTracked = claimLocalTask({target:codex.target,session:"cursor:uia-one"});
    const releaseWindow = claimLocalTask({target:"cursor:uia-one",session:"alpha"});
    assert.throws(() => claimLocalTask({target:"cursor:uia-one",session:"beta"}),/另一个客户端/);
    releaseWindow();
    releaseTracked();
    const release = claimLocalTask({ target: codex.target, session: "alpha" });
    assert.match(await router.handle(qq, "测试争用"), /另一个客户端/);
    release();
    assert.ok(!calls.includes("turn/start"));
    const progress: string[] = [];
    const answer = router.handle(qq, "普通任务", { onProgress: e => { progress.push(e.text); } });
    await setImmediate();
    const rpc = clients[0]!.rpc;
    const ids = { threadId: "alpha", turnId: "turn" };
    rpc.onEvent!({ method: "item/tool/requestUserInput", id: 3,
      params: { ...ids, questions: [{ id: "season", question: "季节？", options: [{ label: "春天" }, { label: "夏天" }] }] } });
    await setImmediate();
    assert.match(progress.join(""), /季节.*\n1. 春天/);
    assert.match(await router.handle(qq, "/target auto"), /先结束/);
    const card = await router.prepareImInput(qq, "当前提问");
    assert.ok(typeof card !== "string");
    assert.equal(await router.prepareImInput(qq, "选 A"), "/pick A");
    assert.match(await router.handle(qq, card.buttons[0]!.input), /提交/);
    assert.deepEqual(writes, [{ id: 3, result: { answers: { season: { answers: ["春天"] } } } }]);
    rpc.onEvent!({ method: "turn/completed", params: { ...ids,
      turn: { id: "turn", status: "completed", items: [{ type: "agentMessage", id: "result", text: "最终结论" }] } } });
    assert.equal(await answer, "最终结论");
    assert.match(await router.handle(qq, card.buttons[0]!.input), /过期|没有/);
    const delayed = router.handle(qq, "稍后返回", { onProgress: e => { progress.push(e.text); } });
    await setImmediate();
    late = true;
    rpc.onEvent!({ method: "turn/completed", params: { ...ids,
      turn: { id: "turn", status: "completed", items: [] } } });
    assert.equal(await delayed, "补读结果");
    assert.match(progress.at(-1)!, /Codex 已接收/);
    assert.equal(calls.filter(name => name === "turn/start").length, 2);
    assert.equal(enqueued, 0);
    late = false;
    const waiting = router.handle(qq, "暂不等待");
    await setImmediate();
    assert.match(await router.handle(qq, "/cancel"), /已取消/);
    assert.match(await waiting, /取消等待/);
    assert.ok(rpc.onEvent, "cancel must not tear down the running Codex turn");
    rpc.onEvent!({ method: "turn/completed", params: { ...ids,
      turn: { id: "turn", status: "completed", items: [] } } });
    await setImmediate();
    queued = true;
    assert.equal(await router.handle(wx, "排队"), "原队列结果");
    assert.equal(enqueued, 1);
    assert.equal(cdpSends, 0);

    rows = [codex, cursor];
    const menu = await router.prepareImInput(qq, "切换已有窗口");
    assert.ok(typeof menu !== "string");
    rows.reverse();
    assert.match(await router.handleImText(qq, menu.buttons[1]!.input), /Cursor.*本机/);
    frame = { ...frame, minimized: true };
    assert.match(await router.handle(qq, "测试最小化"), /restore/);
    assert.match(await router.handle(qq, "/restore"), /还原/);
    frame = { ...frame, choices: ["甲", "乙"], question: "选择哪一项？", submit: true };
    const old = await router.prepareImInput(qq, "/question");
    assert.ok(typeof old !== "string");
    frame = { ...frame, stamp: sha("other"), question: "新的问题" };
    assert.match(await router.handle(qq, old.buttons[0]!.input), /过期/);
    assert.match(await router.handle(qq, "/question"), /新的问题/);
    assert.match(await router.handleImText(qq, "选 B"), /提交/);
    assert.match(await router.handleImText(qq, "提交选择"), /已提交/);
    const ongoing = router.handle(qq, "测试停止");
    await setImmediate();
    assert.match(await router.handle(qq, "/stop"), /已停止/);
    assert.match(await ongoing, /任务已停止/);
    const pending = router.handle(qq, "取消跟踪");
    await setImmediate();
    assert.match(await router.handle(qq, "/cancel"), /已取消/);
    assert.match(await pending, /取消等待/);
    await setImmediate();
    frame = { ...frame, tabId: "other" };
    assert.match(await router.handle(qq, "不要串到其他标签"), /已变化/);
    assert.deepEqual(actions, ["restore", "choose", "submit", "send", "stop", "send"]);
    assert.equal(cdpSends, 0);
    rows = [];
    autoIde["selected"] = "cursor";
    assert.match(await router.handle(qq, "/target auto"), /Cursor/);
    assert.equal(await router.handle(qq, "兼容模式"), "CDP 正文");
    assert.equal(cdpSends, 1);
    config.bridgeBackendMode = "api";
    rows = [codex];
    await router.refreshIde("qq:api");
    assert.equal(router.isLocal("qq:api"), false);
    console.log("IM: native Codex/Cursor selection, isolation, controls, queued results and CDP fallback passed");
  } finally {
    for (const chat of router["local"].values()) chat.close();
    autoIde.refresh = refresh;
    autoIde["active"] = active;
    autoIde["selected"] = selected;
    Object.assign(config, original);
  }
}
