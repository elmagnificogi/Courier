import { strict as assert } from "node:assert";
import { runInNewContext } from "node:vm";
import { setImmediate } from "node:timers/promises";
import { DesktopTurn, TurnRow, TurnTracker, turnExpression } from "../cdp/desktopTurn";
import { CommandRouter } from "../platform/CommandRouter";
import { ProgressPump, textDelta } from "../platform/liveReply";
import { QQService } from "../platform/QQService";
import { WeComAibotService } from "../platform/WeComAibotService";
import type { AgentProgressEvent } from "../types";

const row = (id: string, text: string, kind: TurnRow["kind"] = "assistant"): TurnRow => ({ id, text, kind });
const turn = (rows: TurnRow[], fields: Partial<DesktopTurn> = {}): DesktopTurn => ({
  key: "turn", prompt: "test", stop: false, busy: false, finalized: false, stopped: false, rows, ...fields
});
const update = (content: string, display = content): AgentProgressEvent => ({
  phase: "working", text: "正在回复", content, display
});

function testTurnTracker(): void {
  const old = turn([row("0", "old answer")], { key: "old", prompt: "before", finalized: true });
  const tracker = new TurnTracker(old, "test");
  assert.deepEqual(tracker.observe(old, 1), {});
  const start = turn([row("1", "正在查看项目"), row("2", "读取文件 3s", "activity")], { stop: true });
  assert.equal(tracker.observe(start, 100).progress?.display, "正在查看项目\n\n› 读取文件");
  assert.deepEqual(tracker.observe(start, 180_000), {});
  const generating = turn([row("3", "草稿".repeat(80))], { busy: true });
  tracker.observe(generating, 181000);
  assert.deepEqual(tracker.observe(generating, 301000), {});
  assert.deepEqual(tracker.observe(turn([row("x", "别的对话")], { key: "else", prompt: "另一个请求" }), 301100), {});
  const done = turn([row("3", "最终答复")], { finalized: true });
  const last = tracker.observe(done, 302000);
  assert.equal(last.progress?.content, "正在查看项目\n\n最终答复");
  assert.equal(last.progress?.display, "正在查看项目\n\n› 读取文件\n\n最终答复");
  assert.equal(tracker.observe(done, 303800).result, last.progress?.content);
  const repeated = new TurnTracker(old, "test");
  const same = turn([row("0", "old answer")], { finalized: true });
  repeated.observe(same, 10);
  assert.equal(repeated.observe(same, 2010).result, "old answer");
  const stopped = new TurnTracker(null, "test");
  stopped.observe(turn([], { stop: true }), 1);
  stopped.observe(turn([]), 1000);
  assert.match(stopped.observe(turn([]), 5000).result!, /停止/);
  assert.equal(textDelta("前言\n\n初稿", "前言\n\n终稿"), "终稿");
  assert.equal(textDelta("初稿\n\n› 运行", "结论\n\n› 运行"), "结论");
}

function testTurnExpression(): void {
  const element = (innerText: string, attrs: Record<string, string> = {}) => ({
    innerText, getAttribute: (name: string) => attrs[name], getClientRects: () => [1],
    closest: (selector: string) => selector.includes("final-assistant") && attrs.final ? {} : null,
    matches: (selector: string) => selector.includes("assistant-message") && attrs.final === "true",
    querySelector: (_selector: string) => null, querySelectorAll: (_selector: string) => []
  });
  const cursorRows = [
    element("旧消息", { "data-find-row-key": "assistant-markdown:old" }),
    element("test", { "data-find-row-key": "human:new", "data-pair-index": "2" }),
    element("private details", { "data-find-row-key": "thinking:1" }),
    element("读取配置\n非公开明细", { "data-find-row-key": "activity-group:2" }),
    element("完成", { "data-find-row-key": "assistant-markdown:3" }),
    element("", { "data-find-row-key": "turn-actions:4" })
  ];
  const cursor = runInNewContext(turnExpression("cursor", ""), { document: {
    querySelectorAll: (selector: string) => selector.startsWith(".virtualized") ? cursorRows : []
  } }) as DesktopTurn;
  assert.equal(cursor.finalized, true);
  assert.equal(cursor.rows.map(r => r.text).join("|"), "思考中|读取配置|完成");
  const codexTurn = {
    ...element("", { "data-content-search-turn-key": "abc" }),
    getClientRects: () => [],
    querySelector: (selector: string) => selector.includes("user-anchor") ? element("user") : null,
    querySelectorAll: (selector: string) => selector.includes("assistant-message") ?
      [element("运行检查", { "data-tool-status": "success" }), element("最终结果", { final: "true" })] : []
  };
  const codex = runInNewContext(turnExpression("codex", ""), { document: {
    querySelectorAll: (selector: string) => selector.includes("data-content-search-turn-key") ? [
      codexTurn, { ...element("", { "data-content-search-turn-key": "background" }),
        closest: (s: string) => s.includes("data-app-shell-active-page") ? {} : null }
    ] : []
  } }) as DesktopTurn;
  assert.equal(codex.key, "abc");
  assert.equal(codex.rows.map(r => r.text).join("|"), "运行检查|最终结果");
  assert.equal(codex.finalized, true);
}

async function testDelivery(): Promise<void> {
  const sent: string[] = [];
  const pump = new ProgressPump(async (value) => { sent.push(value.content!); });
  pump.offer(update("first"));
  await setImmediate();
  pump.offer(update("second"));
  pump.offer(update("last"));
  await pump.drain();
  assert.deepEqual(sent, ["first", "last"]);
  const qq = new QQService();
  const plain: string[] = [];
  qq["getAccessToken"] = async () => "test";
  qq["sendPrivate"] = async (_id, content) => { plain.push(content); };
  const frames: { input_state: number; index: number; content_raw: string; stream_msg_id?: string }[] = [];
  const fetch = globalThis.fetch;
  let fail = false;
  let resolveClose: (() => void) | undefined;
  globalThis.fetch = async (_url, init) => {
    frames.push(JSON.parse(String(init?.body)));
    if (frames.at(-1)?.input_state === 10) resolveClose?.();
    return Response.json(fail ? { code: 100 } : { id: "stream" });
  };
  try {
    const reply = "结果".repeat(2100) + "结尾";
    const prefix = "› 正在检查\n\n";
    await qq["relayPrivateStream"]("u", "m", "task", "qq:u", async emit => {
      await emit(update("", "› 正在检查"));
      await emit(update(reply.slice(0, 50), prefix + reply.slice(0, 50)));
      await emit(update(reply, prefix + reply));
      return reply;
    });
    assert.equal(frames[1]?.stream_msg_id, "stream");
    assert.equal(frames[1]?.index, 1);
    const ends = frames.filter(f => f.input_state === 10);
    assert.equal(ends.length, 2);
    assert.equal(ends.map(f => f.content_raw.slice(0, -1)).join(""), prefix + reply);
    assert.ok(frames.every(f => f.content_raw.length <= 4000));
    assert.equal(plain.length, 1);
    const idle = new QQService(5);
    idle["getAccessToken"] = qq["getAccessToken"];
    idle["sendPrivate"] = qq["sendPrivate"];
    const afterIdle = frames.length;
    await idle["relayPrivateStream"]("u", "idle", "task", "qq:u", async emit => {
      const closed = new Promise<void>(resolve => { resolveClose = resolve; });
      await emit(update("第一段"));
      await closed;
      await emit(update("第一段\n\n新内容"));
      return "第一段\n\n新内容和结论";
    });
    const continuation = frames.slice(afterIdle);
    assert.deepEqual(continuation.map(f => f.input_state), [1, 10, 1, 10]);
    assert.equal(continuation[2]?.index, 0);
    assert.equal(continuation[2]?.stream_msg_id, undefined);
    assert.equal(continuation[3]?.content_raw.trim(), "新内容和结论");
    assert.equal(plain.length, 2);
    fail = true;
    await qq["relayPrivateStream"]("u", "m2", "task", "qq:u", async emit => {
      await emit(update("开始执行"));
      return "失败后补发的最终答复";
    });
    assert.equal(plain.at(-1), "失败后补发的最终答复");
  } finally {
    globalThis.fetch = fetch;
  }

  const bot = new WeComAibotService();
  const outputs: { finish: boolean; content: string }[] = [];
  bot["sendCmd"] = async (_id, _cmd, body) => {
    outputs.push(body.stream as typeof outputs[number]);
    return true;
  };
  bot["router"].handle = async (_id, _prompt, options) => {
    await options?.onProgress?.(update("", "› 读取文件"));
    await options?.onProgress?.(update("完成", "› 读取文件\n\n完成"));
    return "完成";
  };
  await bot["relayText"]("wecom-aibot:user", "req", "run");
  assert.equal(outputs[1]?.content, "› 读取文件");
  assert.deepEqual(outputs.at(-1), { id: "stream-req", finish: true, content: "› 读取文件\n\n完成" });
}

async function testReopenGuard(): Promise<void> {
  const router = new CommandRouter();
  const id = "qq:owner";
  router["reopen"].set(id, { ide: "cursor", identity: "123-456", code: "790001", expires: Date.now() + 60000, allowForce: true });
  assert.match(await router.handleImText("qq:other", "确认重开 790001"), /无效/);
  assert.match(await router.handleImText(id, "确认重开 790002"), /无效/);
  assert.match(await router.handleImText(id, "取消重开"), /取消/);
  assert.match(await router.handleImText(id, "确认重开 790001"), /无效/);
  router["reopen"].set(id, { ide: "codex", identity: "999-100", code: "123456", expires: 1, allowForce: true });
  assert.match(await router.handleImText(id, "确认重开 123456"), /过期/);
  assert.equal(await router.prepareImInput(id, "本窗新对话"), "/newchat");
  assert.match(await router.handleImText(id, "启动或重开"), /重开 Cursor/);
}

export async function testDesktopRelay(): Promise<void> {
  testTurnTracker();
  testTurnExpression();
  await testDelivery();
  await testReopenGuard();
}
