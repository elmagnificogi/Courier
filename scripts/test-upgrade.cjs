"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { releaseAsset, switchRelease, startChecked } = require("./windows/desktop-update.cjs");

async function test() {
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
    fs.writeFileSync(script(root), healthy("old"));
    fs.writeFileSync(script(incoming), "process.exit(1)");
    await assert.rejects(switchRelease(root, incoming, path.join(lab, "backup"), () => startChecked(root, "new")));
    assert.equal(version(), "old");
    await startChecked(root, "old");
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
