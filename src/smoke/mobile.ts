import "./environment";
import { testNativeCursor } from "./nativeCursor";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { generate } from "selfsigned";
import { mobileAddress, MobileStore, sha, Task } from "../mobile/store";
import { serveMobile } from "../mobile/server";
import type { View } from "../mobile/desktop";
import { ActiveWriterError, CodexRpc, LocalCodex, promptDigest } from "../mobile/localCodex";
import { displayPrompt, encodeAnswers, openQuestions, readAnswers, type QuestionItem } from "../mobile/codexQuestions";
import { DesktopSessions } from "../cdp/desktopSessions";
import { BaseCdpClient } from "../cdp/BaseCdpClient";

async function testQuestions(store: MobileStore) {
  const rpc = new CodexRpc("unused");
  const thread = { id: "questions", cwd: process.cwd(), name: "Questions" };
  const ask: QuestionItem = { type: "agentMessage", id: "call_sample", delivery: "async", questions: [
    { title: "第一题", options: ["甲", "乙", "丙"] }, { title: "补充内容", options: null }
  ] };
  const turn = { id: "question-turn", status: "interrupted", completedAt: null, items: [ask] };
  const sent: string[] = [];
  let fail = false;
  Object.assign(rpc, {
    call: async (method: string) => {
      if (method === "thread/list") return { data: [thread] };
      if (method === "thread/turns/list") return { data: [turn] };
      throw new Error(method);
    },
    enqueue: async (id: string, text: string) => {
      assert.equal(id, thread.id);
      if (fail) throw new Error("offline");
      sent.push(text);
    }
  });
  const connect = async () => {
    const local = new LocalCodex(rpc, store);
    await local.sessions();
    await local.switch((await local.view()).revision, thread.id);
    return local;
  };
  const local = await connect();
  const first = await local.view();
  assert.equal(first.question, "第一题");
  assert.equal(first.busy, true);
  assert.deepEqual(first.choices, ["甲", "乙", "丙"]);
  assert.equal(first.asyncQuestion, true);
  await assert.rejects(local.control(first.revision, 9));
  await local.control(first.revision, 1);
  assert.equal(sent.length, 0);
  await assert.rejects(local.control(first.revision, 2));
  const second = await local.view();
  assert.equal(second.question, "补充内容");
  const custom = "中文 🌸\n</send_user_message_question_reply>";
  fail = true;
  await assert.rejects(local.control(second.revision, -3, custom), /offline/);
  fail = false;
  await local.control(second.revision, -3, custom);
  const replies = readAnswers(sent[0]!);
  assert.equal(replies.length, 2);
  assert.equal(replies[0]!.answer, "乙");
  assert.equal(replies[1]!.answer, custom);
  assert.equal(replies[1]!.questionItemId, '["request_user_input_async","call_sample",1]');
  assert.match(displayPrompt(sent[0]!), /回答「第一题」/);
  await assert.rejects(local.control(second.revision, -3, custom));
  assert.equal(sent.length, 1);
  const restored = await (await connect()).view();
  assert.equal(restored.question, "");
  assert.match(restored.questionHint!, /队列/);
  const answered = { type: "userMessage", id: "reply", content: [{ type: "text", text: sent[0]! }] };
  assert.equal(openQuestions([ask, answered]).length, 0);
  assert.equal(openQuestions([{ ...ask, delivery: null }]).length, 0);
  assert.equal(openQuestions([{ ...ask, type: "commandExecution" }]).length, 0);
  assert.equal(openQuestions([{ ...ask, questions: [{ title: "password", options: null, isSecret: true }] }]).length, 0);
  turn.id = "another";
  const stale = await local.view(true);
  turn.items.push({ ...answered, content: [{ type: "text", text: encodeAnswers(replies) }] });
  await assert.rejects(local.control(stale.revision, 0));
  turn.items.pop();
  await local.control((await local.view(true)).revision, -4);
  const hidden = await local.view();
  assert.equal(hidden.question, "");
  assert.equal(hidden.questionHidden, true);
  await local.control(hidden.revision, -5);
  assert.equal((await local.view()).question, "第一题");
  assert.equal(sent.length, 1);
  console.log("mobile: native async question IDs, multiple answers, stale controls, skip and replay passed");
}

async function testQuestionSnapshot() {
  const rpc = new CodexRpc("mock");
  const local = new LocalCodex(rpc);
  const thread = { id: "selected", cwd: process.cwd() };
  const other = { ...thread, id: "other" };
  const old = { id: "before", status: "completed", items: [] };
  const text = "颜色？\n红色\n绿色";
  const asyncItem = { id: "call_test", type: "agentMessage", delivery: "async", text, completedAtMs: null };
  const card = { ...asyncItem, completedAtMs: 1, questions: [{ title: "颜色？", options: ["红色", "绿色"] }] };
  const items = [{ type: "userMessage", content: [{ type: "text", text: "go" }] }, { type: "agentMessage", text: "正在处理" }];
  const turn = { id: "new", status: "interrupted", completedAt: null, items: [...items, asyncItem] };
  let latest: object = turn;
  let release: (() => void) | undefined;
  let pause = false;
  const updates: View[] = [];
  local.onView = view => updates.push(view);
  Object.assign(rpc, { call: async (method: string, params: { threadId: string; limit: number }) => {
    if (method === "thread/list") return { data: [thread, other] };
    if (method === "thread/turns/list") {
      if (pause && params.limit === 6) await new Promise<void>(resolve => { release = resolve; });
      return { data: params.threadId === other.id ? [old] : [latest, old] };
    }
    throw new Error(method);
  } });
  await local.sessions();
  await local.switch((await local.view()).revision, thread.id);
  const task: Task = { id: "t", target: "codex:local", session: thread.id, prompt: "go", title: "test",
    at: Date.now(), status: "queued", text: "", queue: { since: Date.now(), after: old.id, digest: promptDigest("go") } };
  const tracking = (await local.follow(task))!;
  assert.equal(updates[0]?.busy, true);
  assert.equal(updates[0]?.text, "正在处理");
  assert.equal(updates[0]?.question, "");
  latest = { ...turn, items: [...items, card] };
  // Adding only the structured fields must publish a card, even when the history string was unchanged.
  assert.equal(await local.follow(tracking), undefined);
  assert.equal(updates[1]?.text, "正在处理");
  assert.equal(updates[1]?.question, "颜色？");
  assert.deepEqual(updates[1]?.choices, ["红色", "绿色"]);
  assert.equal((await local.view()).revision, updates[1]?.revision);
  assert.ok(tracking.text.includes(text), "full task history retained");
  pause = true;
  const late = local.follow(tracking);
  await local.switch(updates[1]!.revision, other.id);
  release!();
  await late;
  assert.equal(updates.length, 2);
  assert.equal((await local.view()).question, "");
  latest = { ...turn, status: "completed", items: [...items, { ...asyncItem, text: "普通通知" }] };
  await local.switch((await local.view()).revision, thread.id);
  assert.equal((await local.view()).text, "正在处理\n\n普通通知");
  console.log("mobile: synchronized question, options-only update, history and late session read passed");
}

async function testLocalCodex() {
  const rpc = new CodexRpc("mock");
  const local = new LocalCodex(rpc);
  const thread = { id: "thread", cwd: process.cwd(), name: "本地测试" };
  const calls: string[] = [];
  const replies: object[] = [];
  const turn = { id: "turn", items: [], status: "inProgress" };
  Object.assign(rpc, {
    write: (msg: object) => replies.push(msg),
    call: async (method: string) => {
      calls.push(method);
      if (method === "thread/list") return { data: [thread] };
      if (method === "thread/turns/list") return { data: [{ ...turn, status: "completed",
        items: [{ type: "agentMessage", text: "已完成" }] }] };
      if (method === "thread/start" || method === "thread/resume") return { thread };
      if (method === "turn/start") return { turn };
      if (method === "turn/interrupt") return {};
      throw new Error(method);
    }
  });
  const blank = await local.view();
  assert.equal((await local.sessions())[0]?.title, thread.name);
  await assert.rejects(local.switch(blank.revision, "unknown"));
  await local.switch(blank.revision, thread.id);
  const before = await local.view();
  assert.equal(before.text, "已完成");
  await assert.rejects(local.send(blank.revision, "stale", {}));
  const progress: string[] = [];
  const task = local.send(before.revision, "hello", { onProgress: e => { progress.push(e.display ?? ""); } });
  await delay(0);
  assert.ok(calls.includes("thread/resume"));
  const ids = { threadId: thread.id, turnId: turn.id };
  rpc.onEvent!({ method: "item/agentMessage/delta", params: { ...ids, itemId: "a", delta: "第一步" } });
  rpc.onEvent!({ method: "item/agentMessage/delta", params: { ...ids, turnId: "other", itemId: "a", delta: "错位" } });
  assert.deepEqual(progress, ["第一步"]);
  rpc.onEvent!({ method: "item/tool/requestUserInput", id: 12, params: { ...ids, questions: [
    { id: "q", question: "继续？", options: [{ label: "继续" }] }, { id: "r", question: "备注？" }
  ] } });
  const question = await local.view();
  assert.equal(question.question, "继续？");
  await local.control(question.revision, 0);
  await assert.rejects(local.control(question.revision, 0));
  await local.control((await local.view()).revision, -3, "手机测试");
  assert.deepEqual(replies, [{ id: 12, result: { answers: { q: { answers: ["继续"] }, r: { answers: ["手机测试"] } } } }]);
  rpc.onEvent!({ method: "item/commandExecution/requestApproval", id: 13, params: ids });
  assert.ok("error" in replies[1]!);
  rpc.onEvent!({ method: "turn/completed", params: { ...ids, turn: { ...turn, status: "completed",
    items: [{ type: "agentMessage", id: "a", text: "第一步完成" }] } } });
  assert.equal((await task).text, "第一步完成");
  await local.switch((await local.view()).revision);
  let session = "";
  const frames: View[] = [];
  local.onView = v => frames.push(v);
  const next = local.send((await local.view()).revision, "new", {}, id => { session = id; });
  await delay(0);
  assert.equal(session, thread.id);
  assert.ok(calls.includes("thread/start"));
  const item = { type: "agentMessage", id: "ask", delivery: "async", text: "测试问题" };
  rpc.onEvent!({ method: "item/started", params: { ...ids, item } });
  rpc.onEvent!({ method: "item/agentMessage/delta", params: { ...ids, itemId: "ask", delta: item.text } });
  rpc.onEvent!({ method: "item/completed", params: { ...ids, item: {
    ...item, questions: [{ title: item.text, options: ["A", "B"] }]
  } } });
  assert.ok(frames.every(frame => !frame.text.includes(item.text)));
  assert.equal(frames.at(-1)?.question, item.text);
  assert.deepEqual(frames.at(-1)?.choices, ["A", "B"]);
  await local.control((await local.view()).revision, -1);
  assert.equal(calls.at(-1), "turn/interrupt");
  rpc.onEvent!({ method: "turn/completed", params: { ...ids, turn: { ...turn, status: "interrupted" } } });
  assert.match((await next).text, /已停止/);
  let submitted = 0;
  const previous = { id: "old", status: "completed", items: [
    { type: "userMessage", content: [{ type: "text", text: "again" }] }
  ] };
  let lock = true;
  let current: object[] = [previous];
  Object.assign(rpc, {
    call: async (method: string) => {
      if (method === "thread/turns/list") return { data: current };
      if (method === "thread/resume" && lock) throw new ActiveWriterError();
      throw new Error("unrelated failure");
    },
    enqueue: async (id: string, text: string) => {
      assert.equal(id, thread.id);
      assert.equal(text, "again");
      submitted++;
    }
  });
  const receipt = await local.send((await local.view(true)).revision, "again", {});
  assert.equal(receipt.metadata?.status, "queued");
  assert.equal(receipt.metadata?.after, previous.id);
  const waiting: Task = { id: "task", target: "codex:local", session: thread.id, title: thread.name, prompt: "again",
    at: Date.now(), status: "queued", text: receipt.text, queue: { after: previous.id, since: Date.now(), digest: promptDigest("again") } };
  assert.equal(await local.follow(waiting), undefined);
  const other = { id: "other", items: [{ type: "userMessage", content: [{ type: "text", text: "other" }] }] };
  current = [other, previous];
  assert.equal(await local.follow(waiting), undefined);
  const observed = { ...previous, id: "new", status: "interrupted", completedAt: null };
  current = [observed, other, previous];
  const executing = await local.view(true);
  assert.equal(executing.busy, true, "desktop writer still running");
  assert.equal(executing.stop, false, "a reader cannot interrupt the desktop writer");
  await assert.rejects(local.send(executing.revision, "again", {}), /桌面会话已变化/);
  const tracking = (await local.follow(waiting))!;
  assert.equal(tracking.status, "tracking");
  // Same ID, text and status. Only the completion timestamp changes.
  current = [{ ...observed, completedAt: 123 }, other, previous];
  const ended = await local.view(true);
  assert.equal(ended.busy, false);
  assert.notEqual(ended.revision, executing.revision);
  assert.equal((await local.follow(tracking))?.status, "stopped");
  for (const [status, busy] of [["inProgress",true],["completed",false],["failed",false]] as const) {
    current = [{ ...observed, status }];
    assert.equal((await local.view(true)).busy, busy);
  }
  current = [other, { ...observed, status: "completed", items: [...observed.items, { type: "agentMessage", text: "OK" }] }];
  const result = (await local.follow(tracking))!;
  assert.equal(result.text, "OK");
  assert.equal(result.status, "done");
  assert.equal(result.queue, undefined);
  lock = false;
  await assert.rejects(local.send((await local.view(true)).revision, "again", {}), /unrelated failure/);
  assert.equal(submitted, 1);
  console.log("mobile: local Codex sessions, progress, answers, approvals and stop passed");
}

async function test() {
  await testNativeCursor();
  await testQuestionSnapshot();
  await testLocalCodex();
  const tmp = mkdtempSync(join(tmpdir(), "courier-mobile-"));
  const db = new MobileStore(tmp);
  await testQuestions(db);
  assert.equal(mobileAddress({}), undefined);
  assert.equal(mobileAddress({ Ethernet: [{ family: "IPv4", address: "192.168.12.9", internal: false,
    netmask: "255.255.255.0", mac: "", cidr: null }] }), undefined);
  const token = db.issue();
  const pc = await db.identity();
  const w = { target: "codex:demo", ide: "codex" as const, title: "demo" };
  const revision = sha("a");
  const view = { target: w.target, session: "a", title: "test", revision, prompt: "", text: "",
    busy: false, stop: false, question: "", choices: [], submit: false };
  let sends = 0;
  const server = await serveMobile(db, "127.0.0.1", 0, async () => [w], () => ({
    view: async () => view, sessions: async () => [], switch: async () => "ok", control: async () => {},
    send: async (_rev, prompt, options) => {
      sends++;
      await options.onProgress?.({ phase: "working", text: "step" });
      return { text: prompt, metadata: { status: "delivered" } };
    }
  }));
  const address = server.server.address() as AddressInfo;
  const url = "wss://127.0.0.1:" + address.port + "/mobile/v1";
  const phone = await generate([{ name: "commonName", value: "test" }], { algorithm: "sha256" });
  const tls = { ca: pc.cert, servername: "courier.local" };
  const withoutCert = new WebSocket(url, tls);
  try {
    assert.equal((await once(withoutCert, "close"))[0], 4003);
    const connect = () => {
      const socket = new WebSocket(url, { ...tls, key: phone.private, cert: phone.cert });
      const events: Array<{ type: string; code?: string; replay?: boolean; task?: Task }> = [];
      socket.on("message", data => events.push(JSON.parse(data.toString())));
      const get = async (type: string, status?: string) => {
        for (let i = 0; i < 120; i++) {
          const ix = events.findIndex(e => e.type === type && (!status || e.task?.status === status));
          if (ix >= 0) return events.splice(ix, 1)[0]!;
          await delay(30);
        }
        throw new Error("missing " + type + " " + status);
      };
      return { socket, get, send: (data: object) => socket.send(JSON.stringify(data)) };
    };
    const first = connect();
    await first.get("unpaired");
    first.send({ type: "pair", token, label: "test" });
    const { code } = await first.get("pending");
    const pin = db.pending(token)!.pin;
    assert.equal(db.authorized(pin), false);
    assert.equal(db.claim(token, sha("other"), "other"), undefined);
    assert.equal(db.approve(token, "invalid"), false);
    assert.equal(db.approve(token, code!), true);
    assert.equal(db.approve(token, code!), false);
    await first.get("ready");
    await first.get("view");
    const send = { type: "send", target: w.target, revision, id: randomUUID(), text: "hello" };
    first.send({ ...send, revision: sha("stale") });
    await first.get("error");
    assert.equal(sends, 0);
    first.send(send);
    await first.get("task", "running");
    assert.equal((await first.get("task", "done")).task?.text, "step\n\nhello");
    first.send(send);
    await first.get("task", "done");
    assert.equal(sends, 1);
    first.socket.close();
    for (let i = 0; i < 40; i++) {
      db.save({ ...db.task(send.id)!, id: randomUUID(), text: "长回复".repeat(30000) });
    }
    const second = connect();
    await second.get("ready");
    assert.equal((await second.get("task", "done")).replay, true);
    for (let i = 0; i < 40; i++) {
      const event = await second.get("task", "done");
      assert.equal(event.replay, true);
      assert.equal(event.task?.text.length, 90000);
    }
    db.revoke(pin);
    const closed = once(second.socket, "close");
    second.send({ ...send, id: randomUUID() });
    assert.equal((await closed)[0], 4003);
    assert.equal(sends, 1);
    await DesktopSessions.exclusive("demo", async () => {
      assert.equal(BaseCdpClient.fixedTarget.getStore(), "demo");
      await assert.rejects(DesktopSessions.exclusive("demo", async () => {}));
      await DesktopSessions.exclusive("other", async () => assert.equal(BaseCdpClient.fixedTarget.getStore(), "other"));
    });
    assert.equal(BaseCdpClient.fixedTarget.getStore(), undefined);
    console.log("mobile: TLS, pairing, routing, progress, replay and revocation passed");
  } finally {
    server.close();
    db.db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

void test();
