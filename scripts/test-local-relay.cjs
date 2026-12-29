// Never borrow the user's routing keys or bind the test relay to a public interface.
const net = require("node:net");
const { once } = require("node:events");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { randomBytes } = require("node:crypto");

async function test() {
  const exe = path.resolve(process.argv[2]);
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  probe.close();
  await once(probe, "close");
  const key = n => randomBytes(n).toString("hex");
  const config = { host: "127.0.0.1", port, route: key(16), pcKey: key(32), phoneKey: key(32) };
  const root = fs.mkdtempSync(path.join(tmpdir(), "courier-relay-test-"));
  const filename = path.join(root, config.route + ".json");
  let server;
  try {
    fs.writeFileSync(filename, JSON.stringify(config), { flag: "wx", mode: 0o600 });
    server = spawn(exe, ["local", root, String(port)], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    const [log] = await Promise.race([
      once(server.stderr, "data", { signal: AbortSignal.timeout(8000) }),
      once(server, "exit").then(() => { throw Error("Relay exited before startup"); })
    ]);
    if (!String(log).includes("Courier relay ready")) throw Error("Relay startup failed");
    const result = spawnSync(process.execPath, ["--require", "tsx/cjs", "src/smoke/relay.ts", filename],
      { stdio: "inherit", windowsHide: true, timeout: 60000 });
    if (result.status !== 0) throw result.error || Error("Relay test failed");
  } finally {
    server?.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
test().catch(error => { console.error(error); process.exitCode = 1; });
