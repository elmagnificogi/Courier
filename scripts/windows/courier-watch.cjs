// Run in the logged-in user's session. Only supervise our own child. No system
// service, elevation or network control endpoint is needed.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const { once } = require("node:events");

const defaults = {
  startup: 45000, interval: 10000, timeout: 3000, misses: 3,
  stable: 60000, backoff: [2000, 5000, 15000, 30000, 60000, 300000]
};

function health(port, timeout) {
  return new Promise(resolve => {
    const req = http.get({ host: "127.0.0.1", port, path: "/health", agent: false }, res => {
      let text = "";
      res.on("data", chunk => {
        if (text.length + chunk.length > 65536) req.destroy(new Error("oversized health response"));
        else text += chunk;
      });
      res.on("error", () => finish());
      res.on("end", () => {
        try {
          const h = JSON.parse(text);
          if (res.statusCode === 200 && h.service === "courier" && h.ok === true) return finish(h);
        } catch {}
        finish();
      });
    });
    const timer = setTimeout(() => req.destroy(new Error("health timeout")), timeout);
    function finish(result) { clearTimeout(timer); resolve(result); }
    req.on("error", () => finish());
  });
}

// The launcher, npm, and both updaters all converge here. Never run a UI
// inside the worker or let tray startup affect the service's health check.
function startTray(root, log) {
  if (process.platform !== "win32" || process.env.COURIER_SERVICE_ONLY === "1") return;
  if (fs.existsSync(path.join(root, "artifacts/windows/background-only"))) return;
  const script = path.join(root, "scripts/windows/launch-background.ps1");
  if (!fs.existsSync(script)) return log("tray unavailable: missing launch-background.ps1");
  try {
    const shell = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
    const launcher = spawn(shell, ["-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass",
      "-File", script, "-TrayOnly"], {
      // Keep only the short launcher alive until Start-Process completes.
      cwd: root, windowsHide: true, stdio: "ignore",
      env: { ...process.env, COURIER_NODE: process.execPath }
    });
    launcher.once("error", error => log("tray launch failed: " + error.code));
    launcher.once("exit", code => { if (code) log("tray launcher exited with code " + code); });
  } catch (error) { log("tray launch failed: " + error.message); }
}

async function watch(compiled, limits = defaults) {
  const root = fs.realpathSync(path.resolve(__dirname, "../.."));
  const tmp = path.join(root, "tmp");
  fs.mkdirSync(tmp, { recursive: true });
  const record = path.join(tmp, "courier-watch.json");
  const logFile = path.join(tmp, "courier-watch.log");
  // An OS-owned lock also goes away on a crash. Never accept commands over it.
  const key = createHash("sha256").update(root.toLowerCase()).digest("hex").slice(0, 32);
  const lock = net.createServer(socket => socket.destroy());
  const windows = process.platform === "win32";
  lock.listen(windows ? "\\\\.\\pipe\\courier-watch-" + key : path.join(tmp, "watch.sock"));
  const verifying = process.env.COURIER_CHECK_START === "1" && !!process.send;
  try { await once(lock, "listening"); }
  catch (error) {
    if (!verifying && error.code === "EADDRINUSE") {
      // An explicit second launch can restore a closed icon. The tray's
      // own mutex keeps an existing icon and its open dialogs intact.
      let running = false;
      try { running = JSON.parse(fs.readFileSync(record, "utf8")).state === "running"; } catch {}
      if (running) startTray(root, log);
      return;
    }
    throw error;
  }
  const id = randomUUID();
  const stopFile = path.join(tmp, "stop-" + id);
  const entry = path.join(root, compiled ? "dist/index.js" : "src/index.ts");
  const args = compiled ? [entry] : ["--import", "tsx", entry];
  const service = path.join(root, compiled ? "dist/service.js" : "src/service.ts");
  const upgradeDeadline = verifying ? Date.now() + 35000 : 0;
  let checking = verifying, readySent = false;
  let current, retry, stopped = false, finished = false, failures = 0;
  let trayPending = true;
  function ensureTray() {
    if (!trayPending || checking || stopped || finished) return;
    trayPending = false;
    startTray(root, log);
  }
  function log(line) {
    try {
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > 1024 * 1024)
        fs.renameSync(logFile, logFile + ".1");
      fs.appendFileSync(logFile, new Date().toISOString() + " " + line + "\n");
    } catch { console.error(line); }
  }
  const startedAt = Date.now() - process.uptime() * 1000;
  function save(state) {
    const temp = record + "." + id;
    fs.writeFileSync(temp, JSON.stringify({ pid: process.pid, started: startedAt, id, state }));
    fs.renameSync(temp, record);
  }
  function state(next) {
    try { save(next); } catch { log("failed to update watch status"); }
  }
  function finish(code) {
    if (finished) return;
    finished = true;
    clearInterval(control);
    clearTimeout(retry);
    process.exitCode = code;
    try { fs.unlinkSync(record); } catch {}
    try { fs.unlinkSync(stopFile); } catch {}
    lock.close();
    if (process.connected) process.disconnect();
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    log("stopping by request");
    if (current) current.kill();
    else finish(0);
  }
  function launch() {
    if (stopped || fs.existsSync(stopFile)) return stop();
    const env = { ...process.env, COURIER_WATCH_WORKER: "1" };
    // -ServiceOnly belongs to this launch, not to a subsequent upgrade.
    delete env.COURIER_SERVICE_ONLY;
    if (compiled) env.NODE_ENV = "production";
    if (!checking) delete env.COURIER_CHECK_START;
    let child, port, readyVersion, healthySince, timer, lastBusy = false, misses = 0;
    let requested = false, restarting = false, done = false;
    try {
      child = spawn(process.execPath, args, {
        cwd: root, env, windowsHide: true, stdio: ["inherit", "inherit", "inherit", "ipc"]
      });
    } catch { return ended(1, "spawn failed"); }
    current = child;
    const started = Date.now();
    log("launch pid=" + (child.pid ?? "unknown"));
    function probeAfter(ms) {
      clearTimeout(timer);
      timer = setTimeout(probe, ms);
    }
    function restart(reason) {
      log(reason + " pid=" + child.pid);
      restarting = true;
      child.kill();
    }
    async function probe() {
      if (done || stopped) return;
      if (checking && !readySent && Date.now() >= upgradeDeadline) return restart("upgrade check timed out");
      if (!healthySince && Date.now() - started >= limits.startup) return restart("startup timed out");
      if (!port) return probeAfter(300);
      const result = await health(port, limits.timeout);
      if (done || stopped) return;
      if (result) {
        if (!healthySince) {
          state("running");
          const version = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(result.version) ? " version=" + result.version : "";
          log("healthy pid=" + child.pid + " port=" + port + version);
          ensureTray();
        }
        if (!healthySince || misses) healthySince = Date.now();
        if (Date.now() - healthySince >= limits.stable) failures = 0;
        lastBusy = result.busy === true;
        misses = 0;
        if (checking && readyVersion && !readySent && process.connected) {
          readySent = true;
          process.send({ ready: readyVersion }, error => { if (error) stop(); });
          readyVersion = undefined;
        }
      } else if (healthySince && ++misses >= limits.misses) {
        if (!lastBusy && !checking) return restart("health checks failed");
        if (misses === limits.misses) log("health unavailable; preserving busy service");
      }
      probeAfter(healthySince && !checking ? limits.interval : 500);
    }
    function ended(code, reason) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      current = undefined;
      log("exit " + reason);
      if (stopped || fs.existsSync(stopFile)) return finish(0);
      // The updater owns rollback until it disconnects after its stability check.
      if (checking) return finish(1);
      if (!restarting && code === 0) return finish(0);
      state("waiting");
      const planned = requested && code === 75;
      if (planned) trayPending = true;
      const wait = planned ? 200 : limits.backoff[Math.min(failures++, limits.backoff.length - 1)];
      log((planned ? "restart" : "retry") + " in " + wait + "ms");
      retry = setTimeout(launch, wait);
    }
    child.once("exit", (code, signal) => ended(code, String(signal ?? code)));
    child.on("error", error => {
      if (!child.pid) ended(1, "spawn " + error.code);
      else log("child error " + error.code);
    });
    child.on("message", msg => {
      if (done || stopped) return;
      if (msg?.type === "listening" && !port && Number.isInteger(msg.port) && msg.port > 0 && msg.port <= 65535) {
        port = msg.port;
        probeAfter(0);
      } else if (msg?.type === "restart" && child.connected) {
        const allowed = !checking && !restarting && !!port && [entry, service, process.execPath].every(file => fs.existsSync(file)) &&
          (compiled || fs.existsSync(path.join(root, "node_modules", "tsx", "package.json")));
        requested = allowed;
        child.send({ type: "restart-ack", id: msg.id, allowed }, () => {});
      } else if (checking && typeof msg?.ready === "string") readyVersion = msg.ready;
    });
    probeAfter(300);
  }
  const control = setInterval(() => { if (fs.existsSync(stopFile)) stop(); }, 400);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  if (checking) process.once("disconnect", () => {
    if (finished) return;
    if (!readySent) stop();
    else {
      // The updater accepted this version. Don't start a tray for a
      // candidate still subject to rollback.
      checking = false;
      ensureTray();
    }
  });
  try {
    save("starting");
    launch();
  } catch (error) {
    finish(1);
    throw error;
  }
}

module.exports = { watch };
if (require.main === module) {
  // Keep Git checkouts live, but always use the shipped build in Windows packages.
  const root = path.resolve(__dirname, "../..");
  const compiled = !fs.existsSync(path.join(root, ".git")) && fs.existsSync(path.join(root, "dist/index.js"));
  watch(compiled).catch(error => { console.error(error); process.exitCode = 1; });
}
