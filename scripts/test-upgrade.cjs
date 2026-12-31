"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { releaseAsset, switchRelease, startChecked, remoteUpdateEnabled, canReuseDependencies, updateMessage } = require("./windows/desktop-update.cjs");
const { sourcePlan, gitClient, releasePlan, checkedSource } = require("./windows/tray-update.cjs");

function testVersionOnlyUpdate(lab) {
  const root = fs.mkdtempSync(path.join(lab, "installed-"));
  const incoming = fs.mkdtempSync(path.join(lab, "candidate-"));
  const pkg = (dir, data) => {
    fs.mkdirSync(dir, {recursive:true});
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(data));
  };
  function write(dir, version, integrity = "old") {
    const data = {name:"courier",version,dependencies:{demo:"1.2.3"}};
    pkg(dir, data);
    const packages = {"":data, "node_modules/demo":{version:"1.2.3"},
      "node_modules/child":{version:"1.0.0",integrity}, "node_modules/optional":{version:"1.0.0",optional:true}};
    fs.writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify({version,packages}));
  }
  write(root, "1.0.0");
  write(incoming, "1.0.2");
  pkg(path.join(root, "node_modules/demo"), {version:"1.2.3"});
  assert.equal(canReuseDependencies(root, incoming), false);
  const nested = path.join(root, "node_modules/child");
  pkg(nested, {version:"1.0.0"});
  assert.equal(canReuseDependencies(root, incoming), true);
  write(incoming, "1.0.2", "changed");
  assert.equal(canReuseDependencies(root, incoming), false);
  write(incoming, "1.0.2");
  pkg(nested, {version:"1.0.1"});
  assert.equal(canReuseDependencies(root, incoming), false);
  assert.match(updateMessage({code:"ENOSPC"}, ""), /磁盘空间/);
  assert.equal(updateMessage(new Error("private npm output"), "safe"), "safe");
}

async function testSourceUpdate(lab) {
  const root = fs.mkdtempSync(path.join(lab, "source-"));
  const git = gitClient(root);
  git("init", "-b", "main");
  assert.equal(fs.realpathSync.native(git("rev-parse", "--show-toplevel")), fs.realpathSync.native(root));
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Courier test");
  git("config", "commit.gpgsign", "false");
  const pkg = path.join(root, "package.json");
  const write = v => {
    const data = { name:"courier",version:v,dependencies:{demo:"1.2.3"} };
    fs.writeFileSync(pkg, JSON.stringify(data));
    fs.writeFileSync(path.join(root, "package-lock.json"), JSON.stringify({
      version:v, packages:{"":data,"node_modules/demo":{version:"1.2.3"}}
    }));
  };
  fs.mkdirSync(path.join(root, "node_modules/demo"), { recursive:true });
  fs.writeFileSync(path.join(root, "node_modules/demo/package.json"), '{"version":"1.2.3"}');
  write("0.9.0");
  git("add", "package.json", "package-lock.json");
  git("commit", "-m", "first");
  const old = git("rev-parse", "HEAD");
  git("switch", "-c", "incoming");
  write("0.10.0");
  git("commit", "-am", "second");
  const target = git("rev-parse", "HEAD");
  git("switch", "main");
  git("remote", "add", "origin", root);
  assert.throws(() => sourcePlan(root, git), /官方仓库/);
  // Only substitute the remote location. Fetch, fast-forward and recovery are real.
  const local = (...args) => args[0] === "remote" ? "https://github.com/elmagnificogi/Courier.git" :
    git(...args.map(s => s === "refs/heads/main" ? "refs/heads/incoming" : s));
  const plan = sourcePlan(root, local);
  assert.equal(plan.version, "0.10.0");
  assert.equal(checkedSource(root, local, plan.version, plan.token).token, old + ":" + target);
  assert.throws(() => checkedSource(root, local, "0.10.1", plan.token), /重新检查/);
  assert.throws(() => checkedSource(root, local, plan.version, old + ":" + old), /重新检查/);
  assert.equal(git("rev-parse", "HEAD"), old);
  assert.equal(fs.existsSync(path.join(root, ".git", "FETCH_HEAD")), false);
  const work = () => fs.mkdtempSync(path.join(lab, "prepare-"));
  let changed = false;
  const raced = checkedSource(root, (...args) => changed && args[0] === "ls-remote" ? old : local(...args));
  changed = true;
  await assert.rejects(raced.prepare(work()), /重新检查/);
  assert.equal(git("rev-parse", "HEAD"), old);
  const canceled = await plan.prepare(work());
  assert.equal(git("rev-parse", "HEAD"), old);
  write("0.9.1");
  assert.throws(() => sourcePlan(root, local), /本地改动/);
  await assert.rejects(canceled(() => assert.fail()), /本地改动/);
  write("0.9.0");
  const rollback = await plan.prepare(work());
  await assert.rejects(rollback(() => { throw Error("failed startup"); }), /failed startup/);
  assert.equal(git("rev-parse", "HEAD"), old);
  assert.equal(JSON.parse(fs.readFileSync(pkg)).version, "0.9.0");
  const install = await plan.prepare(work());
  await install(() => assert.equal(git("rev-parse", "HEAD"), target));
  assert.equal(sourcePlan(root, local), undefined);
  write("0.10.1");
  assert.throws(() => checkedSource(root, local), /本地改动/);
  write("0.10.0");
  assert.throws(() => checkedSource(root, local, plan.version, plan.token), /重新检查/);
  git("switch", "incoming");
  write("0.9.9");
  git("commit", "-am", "downgrade");
  git("switch", "main");
  assert.throws(() => checkedSource(root, local), /阻止降级/);
}

async function test() {
  assert.equal(remoteUpdateEnabled({}), true);
  assert.equal(remoteUpdateEnabled({ COURIER_ALLOW_UPDATE: "1" }), true);
  for (const value of ["0", "", "false", "invalid"]) {
    assert.equal(remoteUpdateEnabled({ COURIER_ALLOW_UPDATE: value }), false);
  }

  const entry = { name: "Courier-Desktop-v0.10.0.zip", size: 10, digest: "sha256:" + "a".repeat(64) };
  const data = { tag_name: "v0.10.0", assets: [entry] };
  const asset = releaseAsset(data, "0.10.0", "0.9.0");
  assert.equal(asset.url, "https://github.com/elmagnificogi/Courier/releases/download/v0.10.0/" + entry.name);
  assert.throws(() => releaseAsset(data, "0.10.0", "1.0.0"));
  assert.throws(() => releaseAsset(data, "0.10.0", "0.10.0"));
  assert.throws(() => releaseAsset(data, "../other", "0.9.0"));
  for (const invalid of [{ prerelease: true }, { draft: true }, { assets: [entry, entry] },
    { assets: [{ ...entry, digest: null }] }, { assets: [{ ...entry, size: 300000000 }] }]) {
    assert.throws(() => releaseAsset({ ...data, ...invalid }, "0.10.0", "0.9.0"));
  }

  const lab = fs.mkdtempSync(path.join(tmpdir(), "courier-upgrade-"));
  try {
    testVersionOnlyUpdate(lab);
    await testSourceUpdate(lab);
    fs.writeFileSync(path.join(lab, "package.json"), JSON.stringify({ version:"0.9.0" }));
    assert.equal(releasePlan(lab, data).version, "0.10.0");
    const replaced = { ...data, assets: [{ ...entry, digest: "sha256:" + "b".repeat(64) }] };
    const deferred = releasePlan(lab, data, async () => ({ ok:true, json:async () => replaced }));
    assert.notEqual(deferred.token, releasePlan(lab, replaced).token);
    await assert.rejects(deferred.prepare(lab), /Approved release asset changed/);
    assert.equal(releasePlan(lab, { tag_name:"v0.9.0" }), undefined);
    assert.equal(releasePlan(lab, { tag_name:"v0.8.0" }), undefined);
    assert.throws(() => releasePlan(lab, { ...data, assets:[] }), /安装包/);
    console.log("Tray: version check, dirty checkout, fast-forward and source rollback passed");
    const root = path.join(lab, "app"), incoming = path.join(lab, "incoming");
    for (const dir of [root, incoming]) {
      fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: dir === root ? "old" : "new" }));
      fs.writeFileSync(path.join(dir, ".env"), dir === root ? "unchanged" : "do not install");
    }
    fs.mkdirSync(path.join(root, "artifacts"));
    fs.writeFileSync(path.join(root, "artifacts", "pairing"), "keep");
    const script = dir => path.join(dir, "dist", "index.js");
    const version = () => JSON.parse(fs.readFileSync(path.join(root, "package.json"))).version;
    const healthy = v => 'process.send({ready:"' + v + '"});process.once("disconnect",()=>process.exit(0))';
    const log = path.join(root,"tmp","courier-autostart.log");
    fs.writeFileSync(script(root), healthy("old"));
    fs.writeFileSync(script(incoming), "process.exit(1)");
    await assert.rejects(switchRelease(root, incoming, path.join(lab, "backup"), () => startChecked(root, "new")));
    assert.equal(version(), "old");
    const originalLog = process.env.COURIER_LOG_FILE;
    try {
      delete process.env.COURIER_LOG_FILE;
      fs.mkdirSync(path.dirname(log),{recursive:true});
      fs.writeFileSync(script(root),'require("node:fs").appendFileSync(process.env.COURIER_LOG_FILE,"ready");'+healthy("old"));
      await startChecked(root, "old");
      assert.equal(fs.readFileSync(log,"utf8"),"ready");
    } finally {
      if (originalLog !== undefined) process.env.COURIER_LOG_FILE = originalLog;
    }
    fs.writeFileSync(script(incoming), healthy("new"));
    await switchRelease(root, incoming, path.join(lab, "second"), () => startChecked(root, "new"));
    assert.equal(version(), "new");
    assert.equal(fs.readFileSync(path.join(root, ".env"), "utf8"), "unchanged");
    assert.equal(fs.readFileSync(path.join(root, "artifacts", "pairing"), "utf8"), "keep");
    console.log("Upgrade: stable releases, rejected downgrades, isolated startup, rollback and data retention passed");
  } finally {
    // Windows briefly retains the fixture's working directory during IPC teardown.
    await fs.promises.rm(lab, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  }
}
test().catch(error => { console.error(error); process.exitCode = 1; });
