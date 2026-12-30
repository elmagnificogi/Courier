import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { MobileStore, sha } from "../mobile/store";

// Run the same line protocol as the tray against a disposable PC. The SQL
// fixture represents the phone's claim, without exposing the QR to a decoder.
export async function testTray(root: string) {
  const cwd = join(root, "tray");
  const store = new MobileStore(join(cwd, "artifacts", "mobile"));
  const args = ["--import", pathToFileURL(require.resolve("tsx")).href, resolve("src/mobile/cli.ts")];
  const opts = { cwd, windowsHide:true, timeout:15000, env:{ ...process.env,
    DOTENV_CONFIG_PATH:join(cwd,".env"), DOTENV_CONFIG_QUIET:"true", NODE_NO_WARNINGS:"1" } };
  const pin = sha("simulated phone");
  try {
    writeFileSync(join(store.dir, "relay.json"),JSON.stringify({
      host:"127.0.0.1",port:8888,route:sha("route").slice(0,32),pcKey:sha("pc"),phoneKey:sha("phone")
    }));
    for (const approve of [false,true]) {
      const child = spawn(process.execPath,[...args,"tray-pair"],opts);
      const exited = once(child,"close");
      const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
      const read = async () => {
        const line = await lines.next();
        assert.ok(!line.done,"tray protocol closed unexpectedly");
        return JSON.parse(line.value);
      };
      try {
        assert.ok((await read()).qr.startsWith("iVBOR"));
        assert.ok(!existsSync(join(store.dir,"pair.png")));
        if (approve) {
          store.db.prepare("UPDATE tickets SET pin=?,label=?,code=?").run(pin,"测试手机","123456");
          assert.equal((await read()).device,"测试手机");
          child.stdin.write("123456\n");
          assert.equal((await read()).approved,true);
        }
        child.stdin.end();
        assert.equal((await exited)[0],0);
        assert.equal(store.authorized(pin),approve);
        assert.equal(store.db.prepare("SELECT 1 FROM tickets").get(),undefined);
      } finally {
        if (child.exitCode == null && child.signalCode == null) child.kill();
        await exited;
      }
    }
    const list = () => JSON.parse(execFileSync(process.execPath,[...args,"tray-list"],opts).toString());
    const created = list().devices[0].created;
    assert.ok(Number.isSafeInteger(created));
    assert.deepEqual(list(),{devices:[{pin,label:"测试手机",created,cursorReview:false,codexReview:false}],active:0});
    execFileSync(process.execPath,[...args,"codex-review",pin,"on",String(created)],opts);
    assert.ok(store.canReviewCodex(pin) && !store.canReviewCursor(pin));
    const review = (mode: string) => execFileSync(process.execPath,[...args,"cursor-review",pin,mode,String(created)],opts);
    assert.throws(() => store.setCursorReview(pin,true,created-1), /配对已变化/);
    assert.ok(!store.canReviewCursor(pin));
    review("on");
    assert.equal(list().devices[0].cursorReview,true);
    review("off");
    assert.ok(!store.canReviewCursor(pin));
    execFileSync(process.execPath,[...args,"revoke",pin],opts);
    assert.ok(!store.authorized(pin) && !store.canReviewCodex(pin));
    console.log("mobile: tray QR, cancel, confirmation, list and revoke passed");
  } finally { store.db.close(); }
}
