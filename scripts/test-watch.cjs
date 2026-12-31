"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");

const worker = String.raw`
const fs = require("node:fs");
const n = fs.existsSync("attempt") ? Number(fs.readFileSync("attempt")) + 1 : 1;
fs.writeFileSync("attempt", String(n));
process.once("disconnect", () => process.exit(1));
const mode = () => fs.readFileSync("mode", "utf8");
if (mode() === "fail" || n === 1) process.exit(1);
if (mode() !== "timeout") {
  const server = require("node:http").createServer((_req,res) => {
    const state = mode();
    if (state === "crash") process.exit(1);
    if (state === "upgrade") process.exit(0);
    if (state === "hang" || (state === "once" && n === 3)) return;
    if (state === "restart") {
      fs.writeFileSync("mode","ok");
      process.send({type:"restart",id:"test"});
    }
    fs.writeFileSync("seen", state);
    res.end(JSON.stringify({service:"courier",ok:true,busy:state === "busy"}));
  });
  server.listen(0,"127.0.0.1",() => {
    process.send({type:"listening",port:server.address().port});
    if (process.env.COURIER_CHECK_START === "1") process.send({ready:"1.0.0"});
  });
  process.on("message", m => {
    if (m.type === "restart-ack" && m.id === "test") {
      if (m.allowed) process.exit(75);
      fs.writeFileSync("denied","1");
    }
  });
}
`;

async function test() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "courier-watch-"));
  const file = name => path.join(dir, name);
  const read = name => fs.existsSync(file(name)) ? fs.readFileSync(file(name), "utf8") : "";
  const log = () => read("tmp/courier-watch.log");
  const mode = text => fs.writeFileSync(file("mode"), text);
  const count = () => Number(read("attempt"));
  async function until(predicate, ms = 9000) {
    const deadline = Date.now() + ms;
    while (!predicate()) {
      if (Date.now() > deadline) throw Error("Timed out\n" + log());
      await delay(40);
    }
  }
  const procs = [];
  const windows = process.platform === "win32";
  const trayCount = () => read("tray-starts").length;
  function launch(check = false, serviceOnly = false) {
    const p = spawn(process.execPath, ["run.cjs"], {
      cwd: dir, windowsHide: true, env: { ...process.env, COURIER_CHECK_START: check ? "1" : "0",
        COURIER_SERVICE_ONLY: serviceOnly ? "1" : "0" },
      stdio: ["ignore", "ignore", "inherit", "ipc"]
    });
    procs.push(p);
    return p;
  }
  function stop() {
    const { id } = JSON.parse(read("tmp/courier-watch.json"));
    fs.writeFileSync(file("tmp/stop-" + id), "");
  }
  try {
    fs.mkdirSync(file("dist"));
    fs.mkdirSync(file("scripts/windows"), {recursive:true});
    for (const name of ["courier-watch.cjs", "launch-background.ps1", "tray-refresh.ps1", "watch-control.ps1", "stop-courier.ps1"])
      fs.copyFileSync(path.join(__dirname, "windows", name), file("scripts/windows/" + name));
    fs.writeFileSync(file("run.cjs"), 'require("./scripts/windows/courier-watch.cjs").watch(true,' +
      '{startup:1400,interval:100,timeout:120,misses:3,stable:60000,backoff:[100,250,600,1200]})');
    fs.writeFileSync(file("dist/index.js"), worker);
    // The detached stub exits immediately. Health polls must not cause
    // an unconditional respawn loop.
    fs.writeFileSync(file("scripts/windows/courier-tray.ps1"), [
      "param([switch]$TrayOnly)",
      'if (!$TrayOnly -or ![IO.File]::Exists($env:COURIER_NODE)) { exit 2 }',
      '[IO.File]::AppendAllText((Join-Path (Get-Location).Path "tray-starts"), "x")'
    ].join("\r\n"));
    mode("ok");
    const watch = launch();
    await until(() => count() === 2 && log().includes("healthy pid="));
    if (windows) await until(() => trayCount() === 1);
    const duplicate = launch();
    await until(() => duplicate.exitCode !== null);
    assert.equal(duplicate.exitCode, 0);
    if (windows) await until(() => trayCount() === 2);
    assert.equal(count(), 2);
    mode("restart");
    await until(() => read("seen") === "ok" && count() === 2 && read("denied") === "1");
    fs.writeFileSync(file("dist/service.js"), "");
    mode("restart");
    await until(() => count() === 3 && log().includes("restart in ") && log().split("healthy pid=").length === 3);
    if (windows) await until(() => trayCount() === 3);
    mode("once");
    await until(() => count() === 4 && log().includes("health checks failed"));
    mode("busy");
    await until(() => read("seen") === "busy");
    await delay(180);
    mode("hang");
    await until(() => log().includes("preserving busy"));
    assert.equal(count(), 4);
    mode("crash");
    await until(() => log().includes("retry in 600ms"));
    mode("timeout");
    await until(() => log().includes("startup timed out"));
    stop();
    await until(() => watch.exitCode === 0);
    assert.equal(count(), 5);
    assert.equal(read("tmp/courier-watch.json"), "");
    mode("fail");
    const failedUpgrade = launch(true);
    await until(() => failedUpgrade.exitCode !== null);
    assert.equal(failedUpgrade.exitCode, 1);
    assert.equal(count(), 6);
    mode("ok");
    const upgrade = launch(true);
    const [ready] = await once(upgrade, "message", {signal: AbortSignal.timeout(9000)});
    assert.equal(ready.ready, "1.0.0");
    assert.equal(trayCount(), windows ? 3 : 0, "a candidate must not show a tray before acceptance");
    upgrade.disconnect();
    if (windows) await until(() => trayCount() === 4);
    mode("upgrade");
    await until(() => upgrade.exitCode === 0);
    assert.equal(count(), 7);
    if (windows) {
      const preference = file("artifacts/windows/background-only");
      fs.mkdirSync(path.dirname(preference), { recursive:true });
      mode("ok");
      for (const oneShot of [false, true]) {
        if (!oneShot) fs.writeFileSync(preference, "1");
        const background = launch(false, oneShot);
        await until(() => read("tmp/courier-watch.json").includes('"running"'));
        await delay(500);
        // The tray's explicit exit uses the local stop script, including while busy.
        if (oneShot) {
          mode("busy");
          await until(() => read("seen") === "busy");
          const attempts = count();
          execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
            "-File", file("scripts/windows/stop-courier.ps1")], {cwd:dir, windowsHide:true, timeout:15000});
          await until(() => background.exitCode === 0);
          assert.equal(read("tmp/courier-watch.json"), "");
          assert.equal(count(), attempts);
        } else {
          stop();
          await until(() => background.exitCode === 0);
        }
        if (!oneShot) fs.unlinkSync(preference);
        assert.equal(trayCount(), 4);
      }
      console.log("Tray: default, requested restart, upgrade validation, background and service-only passed");
    }
    console.log("Watch: retry, one instance, restart, hang, busy, crash, startup timeout, stop and upgrade passed");
  } finally {
    for (const p of procs) if (p.exitCode === null && !p.signalCode) p.kill();
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}
test().catch(error => { console.error(error); process.exitCode = 1; });
