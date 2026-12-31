// Isolated updater for Windows releases and verified source plans. No paths, command
// lines or download URLs are supplied by the mobile client.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { once } = require("node:events");
const { isDeepStrictEqual } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { pipeline } = require("node:stream/promises");
const assert = require("node:assert/strict");
const repo = "elmagnificogi/Courier";
const maxBytes = 256 * 1024 * 1024;
const managed = ["dist", "src", "scripts", "node_modules", "package-lock.json", "package.json", "tsconfig.json"];
const semver = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const manifest = root => JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

// The service advertises this capability and the detached updater rechecks it.
function remoteUpdateEnabled(env = process.env) {
  return (env.COURIER_ALLOW_UPDATE ?? "1") === "1";
}

function releaseAsset(data, requested, installed) {
  assert(semver.test(requested) && semver.test(installed));
  const a = requested.split(".").map(Number), b = installed.split(".").map(Number);
  const i = a.findIndex((n, k) => n !== b[k]);
  assert(i >= 0 && a[i] > b[i]);
  assert(data.tag_name === "v" + requested && !data.draft && !data.prerelease);
  const name = "Courier-Desktop-v" + requested + ".zip";
  const assets = data.assets.filter(x => x.name === name);
  assert.equal(assets.length, 1);
  const { size, digest } = assets[0];
  assert(size > 0 && size <= maxBytes && /^sha256:[a-f0-9]{64}$/.test(digest));
  return { size, digest, url: "https://github.com/" + repo + "/releases/download/v" + requested + "/" + name };
}

async function latest(request = fetch) {
  const response = await request("https://api.github.com/repos/" + repo + "/releases/latest",
    { headers: { "User-Agent": "Courier-Updater" }, signal: AbortSignal.timeout(15000), redirect: "error" });
  if (!response.ok) throw new UpdateError("GitHub 版本查询失败，HTTP " + response.status + "。");
  return response.json();
}

// npm rewrites both root versions on every release. Never ignore a change
// to any package entry, integrity hash, dependency range or override.
function canReuseDependencies(root, candidate) {
  try {
    const read = dir => {
      const pkg = manifest(dir);
      const lock = JSON.parse(fs.readFileSync(path.join(dir, "package-lock.json"), "utf8"));
      if (pkg.name !== "courier" || lock.version !== pkg.version || lock.packages[""].version !== pkg.version)
        throw Error("Inconsistent version");
      delete pkg.version;
      delete lock.version;
      delete lock.packages[""].version;
      return { pkg, lock };
    };
    const current = read(root);
    if (!isDeepStrictEqual(current, read(candidate))) return false;
    const modules = path.join(root, "node_modules");
    if (!fs.lstatSync(modules).isDirectory() || fs.existsSync(path.join(candidate, "node_modules"))) return false;
    const entries = current.lock.packages;
    for (const name of Object.keys({ ...current.pkg.dependencies, ...current.pkg.devDependencies })) {
      if (!entries["node_modules/" + name]) return false;
    }
    for (const [name, entry] of Object.entries(entries)) {
      if (!name) continue;
      if (!name.startsWith("node_modules/") || name.includes("\\") || name.split("/").includes("..") ||
          entry.link || !entry.version) return false;
      const dir = path.join(root, name);
      if (entry.optional && !fs.existsSync(dir)) continue;
      if (manifest(dir).version !== entry.version) return false;
    }
    return true;
  } catch { return false; }
}

// Only pass short, classified failures to the tray or phone. Raw npm output
// can include private registry addresses, proxy credentials and local paths.
class UpdateError extends Error {}
function updateMessage(error, fallback) {
  if (error instanceof UpdateError) return error.message;
  if (error?.code === "ENOSPC") return "磁盘空间不足，请清理 Courier 所在磁盘后重试。";
  if (["EPERM", "EACCES", "EBUSY"].includes(error?.code))
    return "更新文件被占用或无写入权限（" + error.code + "），请检查 Courier 目录。";
  return fallback;
}

function installDependencies(candidate, env = process.env) {
  const cli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (!fs.existsSync(cli)) throw new UpdateError("当前 Node.js 缺少 npm，请安装带 npm 的 Node.js 后重试。");
  try {
    execFileSync(process.execPath, [cli, "ci", "--include=dev", "--ignore-scripts", "--prefer-offline", "--no-fund", "--no-audit"],
      { cwd: candidate, env, windowsHide: true, timeout: 180000, stdio: ["ignore", "ignore", "pipe"] });
  } catch (error) {
    const code = /^npm (?:ERR!|error) code ([A-Z][A-Z_0-9]{1,30})\s*$/m.exec(String(error.stderr))?.[1] ?? error.code;
    const label = /^[A-Z][A-Z_0-9]{1,30}$/.test(code) ? "（" + code + "）" : "";
    const reason = updateMessage({ code }, /^(?:ENOTCACHED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONN|E40[13])/.test(code)
      ? "请检查 npm 镜像、代理和网络。" : "请查看 npm 缓存目录下的 _logs。");
    throw new UpdateError("安装依赖失败" + label + "，服务未停止。" + reason);
  }
}

// Only the payload travels through the relay. The expected digest and version
// always come directly from GitHub, including for unattended tray upgrades.
async function relayArchive(root, asset, archive) {
  const { connect, isIPv4 } = require("node:net");
  const { createHmac } = require("node:crypto");
  const file = path.join(root, "artifacts", "mobile", "relay.json");
  if (!fs.existsSync(file)) return false;
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  assert(isIPv4(config.host) && Number.isInteger(config.port) && config.port > 0 && config.port <= 65535);
  assert(/^[a-f0-9]{32}$/.test(config.route) && /^[a-f0-9]{64}$/.test(config.pcKey));
  const socket = connect(config.port, config.host);
  const timer = setTimeout(() => socket.destroy(new Error("relay timeout")), 120000);
  socket.setTimeout(3500, () => socket.destroy(new Error("relay unavailable")));
  try {
    const header = Buffer.concat([Buffer.from("D"), Buffer.from(config.route, "hex")]);
    const hash = createHash("sha256");
    let length = 0, challenge = Buffer.alloc(0);
    await pipeline(socket, async function* (source) {
      for await (const chunk of source) {
        if (challenge.length < 32) {
          assert(challenge.length + chunk.length <= 32);
          challenge = Buffer.concat([challenge, chunk]);
          if (challenge.length === 32) {
            const mac = createHmac("sha256", Buffer.from(config.pcKey, "hex")).update(header).update(challenge);
            socket.write(Buffer.concat([header, mac.digest()]));
          }
          continue;
        }
        socket.setTimeout(8000);
        length += chunk.length;
        assert(length <= asset.size);
        hash.update(chunk);
        yield chunk;
      }
    }, fs.createWriteStream(archive, { flags:"wx" }));
    assert(length === asset.size && "sha256:" + hash.digest("hex") === asset.digest);
    return true;
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

async function stage(root, work, version, request = fetch, env = process.env, expectedDigest) {
  const asset = releaseAsset(await latest(request), version, manifest(root).version);
  if (expectedDigest) assert.equal(asset.digest, expectedDigest, "Approved release asset changed");
  const archive = path.join(work, "desktop.zip");
  const mirror = path.join(work, "mirror.zip");
  if (await relayArchive(root, asset, mirror).catch(() => false)) {
    fs.renameSync(mirror, archive);
  } else {
    let zip;
    try {
      zip = await request(asset.url, { signal: AbortSignal.timeout(120000) });
    } catch { throw new UpdateError("Windows 更新包下载失败，请检查电脑的 GitHub 连接和代理。"); }
    if (!zip.ok) throw new UpdateError("Windows 更新包下载失败，HTTP " + zip.status + "。");
    assert(zip.body && new URL(zip.url).protocol === "https:");
    const hash = createHash("sha256");
    let length = 0;
    await pipeline(zip.body, async function* (source) {
      for await (const chunk of source) {
        length += chunk.length;
        assert(length <= asset.size);
        hash.update(chunk);
        yield chunk;
      }
    }, fs.createWriteStream(archive, { flags: "wx" }));
    if (length !== asset.size || "sha256:" + hash.digest("hex") !== asset.digest)
      throw new UpdateError("Windows 更新包大小或 SHA-256 校验不符，已停止更新。");
  }
  const stageDir = path.join(work, "incoming");
  fs.mkdirSync(stageDir);
  try {
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File",
      path.join(__dirname, "extract-release.ps1"), archive, stageDir], { windowsHide: true, timeout: 90000, stdio: "ignore" });
  } catch (error) {
    throw new UpdateError(updateMessage(error, "解压 Windows 更新包失败，请检查 PowerShell、磁盘空间和目录权限。"));
  }
  const files = fs.readdirSync(stageDir, { withFileTypes: true });
  const candidate = files.length === 1 && files[0].isDirectory() ? path.join(stageDir, files[0].name) : stageDir;
  const pkg = manifest(candidate);
  assert(pkg.name === "courier" && pkg.version === version);
  for (const file of ["dist/index.js", "src/index.ts", "scripts/windows/start-courier.ps1", "package-lock.json"]) {
    assert(fs.statSync(path.join(candidate, file)).isFile());
  }
  if (!canReuseDependencies(root, candidate)) installDependencies(candidate, env);
  return candidate;
}

// Only swap program files. Pairings, configuration, logs and user data stay
// in place. Undo even a partially completed swap (e.g. a locked directory).
async function switchRelease(root, candidate, backup, verify) {
  fs.mkdirSync(backup);
  const undo = [];
  const move = (from, to) => {
    fs.renameSync(from, to);
    undo.unshift(() => fs.renameSync(to, from));
  };
  try {
    for (const name of managed) {
      const incoming = path.join(candidate, name);
      if (!fs.existsSync(incoming)) continue;
      const current = path.join(root, name);
      if (fs.existsSync(current)) move(current, path.join(backup, name));
      move(incoming, current);
    }
    await verify();
  } catch (error) {
    const failures = [];
    for (const restore of undo) {
      try { restore(); } catch (failure) { failures.push(failure); }
    }
    if (failures.length) throw new AggregateError(failures, "Restore incomplete");
    throw error;
  }
}

async function startChecked(root, version, source = false) {
  const args = source ? ["--import", "tsx", path.join(root, "src", "index.ts")] : [path.join(root, "dist", "index.js")];
  const child = spawn(process.execPath, args, {
    cwd: root, env: { ...process.env, COURIER_CHECK_START: "1", COURIER_QUIET_START: "1",
      // A detached offline update has no stdout consumer or launcher env.
      COURIER_LOG_FILE: process.env.COURIER_LOG_FILE?.trim() || path.join(root, "tmp", "courier-autostart.log") },
    windowsHide: true, detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"]
  });
  try {
    const [message] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(45000) }),
      once(child, "exit").then(() => { throw Error("Service exited"); })
    ]);
    assert(message?.ready === version);
    await delay(2500);
    assert(child.exitCode === null && child.signalCode === null);
    if (child.connected) child.disconnect();
    child.unref();
  } catch (error) {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    throw error;
  }
}

async function update(root, version, sourcePlan) {
  assert(process.send && process.platform === "win32" && remoteUpdateEnabled());
  const source = Boolean(sourcePlan);
  assert(source === fs.existsSync(path.join(root, ".git")) && manifest(root).name === "courier");
  const temp = path.join(root, "tmp");
  fs.mkdirSync(temp, { recursive: true });
  const work = fs.mkdtempSync(path.join(temp, "courier-update-"));
  const result = text => fs.writeFileSync(path.join(temp, "update-result.txt"), text);
  let preserve = false;
  try {
    const previous = manifest(root).version;
    let install;
    if (source) install = await sourcePlan.prepare(work);
    else {
      const candidate = await stage(root, work, version);
      install = verify => switchRelease(root, candidate, path.join(work, "previous"), verify);
    }
    const reply = once(process, "message", { signal: AbortSignal.timeout(12000) });
    process.send("prepared");
    const [decision] = await reply;
    if (decision !== "install") return;
    await once(process, "disconnect", { signal: AbortSignal.timeout(15000) });
    await delay(1600);
    try {
      result("正在验证新版 Courier");
      await install(() => startChecked(root, version, source));
    } catch (error) {
      preserve = true;
      if (error instanceof AggregateError) {
        result("文件恢复不完整，请检查 tmp 中的升级备份");
        throw error;
      }
      result("升级失败，已恢复 " + previous);
      await startChecked(root, previous, source);
      preserve = false;
      return;
    }
    result("已升级至 " + version);
  } finally {
    if (!preserve) fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

module.exports = { canReuseDependencies, updateMessage, UpdateError, repo, semver, manifest, latest, releaseAsset, relayArchive, stage, installDependencies, switchRelease, startChecked, remoteUpdateEnabled, update };
if (require.main === module) {
  update(process.cwd(), process.argv[2]).catch(error => {
    if (process.connected) process.send({ error: updateMessage(error, "更新准备失败，请检查下载和安装包校验。服务未停止。") });
    process.exitCode = 1;
  })
    .finally(() => { if (process.connected) process.disconnect(); });
}
