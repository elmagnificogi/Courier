import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { WebSocket } from "ws";
import { MobileStore, Task } from "../mobile/store";
import { serveMobile } from "../mobile/server";
import { LocalCodex, CodexRpc } from "../mobile/localCodex";
import { View } from "../mobile/desktop";
import { Lane, Outbox, readyForNext } from "../mobile/outbox";
import { TextStream } from "../mobile/stream";
import { activityLabel } from "../mobile/steps";
import { readTranscript } from "../mobile/cursorHistory";
import { taskFiles } from "../mobile/files";

export async function testMobileFlow(root: string, pin: string, tls: { ca: string; key: string; cert: string; servername: string }) {
  const store = new MobileStore(join(root, "flow"));
  const invite = store.issue();
  assert.ok(store.approve(invite, store.claim(invite, pin, "test")!));
  const pc = await store.identity();
  const config = { ...tls, ca: pc.cert };
  const stream = new TextStream();
  let body = "", bytes = 0, serial = 0;
  for (let i = 1; i <= 240; i++) {
    const view = { target: "codex:local", session: "a", turnId: "t", text: "x".repeat(i * 100) };
    const frame = stream.encode({ type: "view", view }) as { base?: number; frame: number; view: View };
    if (frame.base) assert.equal(frame.base, serial);
    body = (frame.base ? body : "") + frame.view.text;
    bytes += Buffer.byteLength(frame.view.text);
    serial = frame.frame;
    assert.equal(body, view.text);
  }
  assert.ok(bytes < 25000);
  for (const session of ["b","a"]) {
    const changed = { target: "codex:local", session, turnId: "t", text: "corrected" };
    assert.ok(!("base" in stream.encode({ type: "view", view: changed })));
  }
  assert.equal(activityLabel("commandExecution", { command: "npm test --secret DO_NOT_PRINT", exitCode: 0 }), "› 执行 npm test · 成功");
  assert.equal(activityLabel("fileChange", {changes:[{path:"dir/a.ts"}, {path:".env"}]}), "› 修改文件 a.ts");
  const cancelled = readTranscript([
    JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "<user_query>test</user_query>" }] } }),
    JSON.stringify({ type: "turn_ended", status: "cancelled" })
  ].join("\n"), 1);
  assert.ok(cancelled.stopped);
  const since = Date.now();
  mkdirSync(join(store.dir, "shared"));
  for (const file of ["build.zip", "unrelated.pdf", "xbuild.zip"]) writeFileSync(join(store.dir, "shared", file), "fixture");
  assert.deepEqual((await taskFiles(store.dir, "见 [文件](shared/build.zip)", since)).map(f => f.name), ["build.zip"]);
  const target = "codex:local";
  const sample: Task = { id: randomUUID(), session: "demo", status: "running", title: "t", prompt: "hello",
    text: "", at: Date.now(), turnId: "known", target };
  store.save(sample);
  store.interrupt();
  assert.equal(store.task(sample.id)?.queue?.turn, "known");
  store.save({ ...sample, status: "done" });

  const reader = new CodexRpc("unused");
  const local = new LocalCodex(reader);
  const threads = ["a", "b"].map(id => ({ id, cwd: root, name: id }));
  const turns = new Map<string, { id: string; status: string; items: { id: string; type: string; text: string }[] }>();
  const runs: Array<{ writer: CodexRpc; session: string; prompt: string; turnId: string }> = [];
  const interrupted: string[] = [];
  reader.call = async <T>(method: string, args: object) => {
    if (method === "thread/list") return { data: threads } as T;
    assert.equal(method, "thread/turns/list");
    const turn = turns.get((args as {threadId: string}).threadId);
    return { data: turn ? [turn] : [] } as T;
  };
  reader.openWriter = () => {
    const writer = new CodexRpc("unused");
    writer.call = async <T>(method: string, args: object) => {
      const { threadId, input } = args as {threadId: string; input: {text: string}[]};
      if (method === "thread/resume") return { thread: threads.find(t => t.id === threadId) } as T;
      if (method === "turn/interrupt") { interrupted.push(threadId); return {} as T; }
      assert.equal(method, "turn/start");
      const id = randomUUID();
      runs.push({ writer, session: threadId, prompt: input[0]!.text, turnId: id });
      return { turn: { id } } as T;
    };
    return writer;
  };
  const finish = (index: number, status = "completed") => {
    const run = runs[index]!;
    const turn = { id: run.turnId, status, items: [{id:"reply", type:"agentMessage", text:"reply" + index}] };
    turns.set(run.session, turn);
    run.writer.onEvent!({ method: "turn/completed", params: {threadId: run.session, turn} });
  };
  await local.sessions();
  await local.select("a");
  const service = await serveMobile(store, "127.0.0.1", 0, async () => [], undefined, undefined, undefined, local);
  const url = "wss://127.0.0.1:" + (service.server.address() as AddressInfo).port + "/mobile/v1?stream=1";
  const socket = new WebSocket(url, config);
  let current: View | undefined;
  let lane: Lane | undefined;
  const errors: string[] = [];
  socket.on("message", raw => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === "view") current = msg.view;
    if (msg.type === "outbox") lane = msg.lanes[0];
    if (msg.type === "error") errors.push(msg.text);
  });
  const wait = async (ok: () => boolean) => {
    for (let i = 0; i < 250 && !ok(); i++) await delay(20);
    assert.ok(ok(), "timed out: " + errors.join(","));
  };
  const send = (type: string, extra: object) => socket.send(JSON.stringify({
    type, target, revision: current!.revision, ...extra
  }));
  const change = (op: string, extra: object) => send("outbox", {
    op, version: lane?.version ?? "", id: randomUUID(), session: "a", ...extra
  });
  try {
    await wait(() => current?.session === "a");
    const first = randomUUID();
    send("send", { id: first, text: "A" });
    await wait(() => !!current?.stop);
    assert.equal(store.task(first)?.turnId, runs[0]?.turnId);
    change("add", {text: "later"});
    await wait(() => lane?.items.length === 1);
    change("add", {text: "second"});
    await wait(() => lane?.items.length === 2);
    change("up", {item: lane!.items[1]!.id});
    await wait(() => lane?.items[0]?.text === "second");
    change("edit", {item: lane!.items[0]!.id, text: "edited"});
    await wait(() => lane?.items[0]?.text === "edited");
    change("cancel", {item: lane!.items[1]!.id});
    await wait(() => lane?.items.length === 1);
    const saved = new Outbox(store).get(target, "a")!;
    assert.equal(saved.items[0]?.text, "edited");
    assert.ok(!readyForNext(saved, current!, store.task(first)));
    const idle = { ...current!, busy: false };
    const predecessor = store.task(first)!;
    assert.ok(!readyForNext(saved, idle, { ...predecessor, status: "stopped" }));
    assert.ok(!readyForNext(saved, idle, { ...predecessor, status: "failed" }));
    assert.ok(!readyForNext(saved, { ...idle, turnId: "other" }, { ...predecessor, status: "done" }));
    assert.throws(() => new Outbox(store).change(pin, current!, { op:"cancel", item:saved.items[0]!.id, version:"old" }), /变化/);
    assert.throws(() => new Outbox(store).change("another", current!, { op:"down", item:saved.items[0]!.id, version:saved.version }), /变化/);
    send("switch", {key: "b"});
    await wait(() => current?.session === "b");
    const second = randomUUID();
    send("send", {id: second, text: "B"});
    await wait(() => !!current?.stop);
    assert.equal(runs.length, 2);
    assert.notEqual(runs[0]!.writer, runs[1]!.writer);
    send("control", {index: -1});
    await wait(() => interrupted.length === 1);
    assert.deepEqual(interrupted, ["b"]);
    finish(0);
    await wait(() => runs.length > 2);
    assert.equal(current!.session, "b");
    assert.equal(runs[2]?.session, "a");
    assert.equal(runs[2]?.prompt, "edited");
    assert.equal(store.task(first)?.text, "reply0");
    finish(1, "interrupted");
    finish(2, "failed");
    await wait(() => store.task(second)?.status === "stopped" && store.task(saved.items[0]!.id)?.status === "failed");
    assert.equal(store.task(saved.items[0]!.id)?.failure, "execution");
    assert.deepEqual(errors, []);
    // The first entry has a durable receipt. Replaying the database state
    // between receipt commit and outbox advance must never execute it twice.
    store.db.prepare("INSERT OR REPLACE INTO outbox VALUES(?,?)").run(JSON.stringify([target,"a"]), JSON.stringify(saved));
    assert.equal(new Outbox(store).list().length, 0);
    console.log("mobile: parallel writers, scoped stop, background queue, recovery, artifacts, stream bytes " + bytes);
  } finally {
    socket.terminate();
    service.close();
    store.db.close();
  }
}
