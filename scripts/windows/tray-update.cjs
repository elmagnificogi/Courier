// Shared by the tray and the mobile update worker. Never accept a ref, URL or path from a client.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { execFileSync } = require("node:child_process");
const { repo, semver, manifest, latest, releaseAsset, stage, installDependencies,
  canReuseDependencies, updateMessage, UpdateError,
  switchRelease, startChecked, remoteUpdateEnabled, update } = require("./desktop-update.cjs");

class Notice extends UpdateError {}
const network = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
if (!network.HTTPS_PROXY && process.env.COURIER_TRAY_PROXY) network.HTTPS_PROXY = process.env.COURIER_TRAY_PROXY;

function sourcePlan(root, git) {
  const current = git("rev-parse", "HEAD");
  const origin = git("remote", "get-url", "origin").replace(/\.git$/, "").toLowerCase();
  if (origin !== ("https://github.com/" + repo).toLowerCase() || git("branch", "--show-current") !== "main") {
    throw new Notice("仅支持官方仓库的 main 分支。请手动更新当前工作区。");
  }
  function unchanged(expected) {
    if (git("branch", "--show-current") !== "main" || git("rev-parse", "HEAD") !== expected ||
        git("status", "--porcelain", "--untracked-files=no")) {
      throw new Notice("工作区有本地改动或分支已变化，请先处理后重新检查。");
    }
  }
  unchanged(current);
  const remoteHead = () => git("ls-remote", "--exit-code", "origin", "refs/heads/main").split(/\s/)[0];
  const target = remoteHead();
  if (!/^[a-f0-9]{40}$/.test(target)) throw new Notice("无法读取官方 main 分支。");
  if (target === current) return;
  // Checking from the phone must not clobber FETCH_HEAD or remote tracking refs.
  git("fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--refmap=", "origin", "refs/heads/main");
  if (git("rev-parse", "--verify", target + "^{commit}") !== target || git("merge-base", current, target) !== current) {
    throw new Notice("分支已变化或不能快进更新，请手动同步代码。");
  }
  const files = git("diff", "--name-only", "--no-renames", "-z", current, target, "--").split("\0");
  if (files.some(file => /^(?:artifacts|tmp|node_modules)\//i.test(file) ||
      (/^\.env(?:\.|$)/i.test(file) && !file.endsWith(".example")))) {
    throw new Notice("更新涉及本机配置或数据目录，请手动检查。");
  }
  const pkg = JSON.parse(git("show", target + ":package.json"));
  if (pkg.name !== "courier" || !semver.test(pkg.version)) throw new Notice("目标版本信息无效。");
  return {
    version: pkg.version, token: current + ":" + target,
    label: "源码版 main · " + current.slice(0, 7) + " → " + target.slice(0, 7) + "（v" + pkg.version + "）",
    async prepare(work) {
      const deps = path.join(work, "dependencies");
      fs.mkdirSync(deps);
      if (files.includes("package-lock.json") || (files.includes("package.json") && fs.existsSync(path.join(root, "package-lock.json")))) {
        const npm = path.join(work, "npm");
        fs.mkdirSync(npm);
        for (const name of ["package.json", "package-lock.json"]) {
          fs.writeFileSync(path.join(npm, name), git("show", target + ":" + name));
        }
        if (!canReuseDependencies(root, npm)) {
          installDependencies(npm, network);
          fs.renameSync(path.join(npm, "node_modules"), path.join(deps, "node_modules"));
        }
      }
      unchanged(current);
      if (remoteHead() !== target) throw new Notice("官方 main 已变化，请重新检查更新。");
      return async verify => {
        unchanged(current);
        git("merge", "--ff-only", "--no-overwrite-ignore", target);
        try {
          await switchRelease(root, deps, path.join(work, "previous"), verify);
        } catch (error) {
          // Never discard edits made while the new service was starting.
          try {
            unchanged(target);
            git("reset", "--keep", current);
          } catch (restore) {
            throw new AggregateError([error, restore], "Unable to restore source checkout");
          }
          throw error;
        }
      };
    }
  };
}

function gitClient(root) {
  return (...args) => {
    try {
      return execFileSync("git", args, { cwd: root, env: network, encoding: "utf8",
        timeout: 45000, windowsHide: true, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }).trim();
    } catch (error) {
      if (error.code === "ENOENT") throw new Notice("找不到 Git，请检查电脑上的 Git 安装和 PATH。");
      if (args[0] === "ls-remote" || args[0] === "fetch")
        throw new Notice("Git 无法读取官方 main，请检查电脑的 GitHub 连接和代理。");
      throw error;
    }
  };
}

function releasePlan(root, data, request) {
  const current = manifest(root).version;
  const version = data.tag_name?.replace(/^v/, "");
  if (!semver.test(current) || !semver.test(version)) throw new Notice("无法识别发布版本。");
  const parts = current.split(".").map(Number);
  const next = version.split(".").map(Number);
  const index = next.findIndex((n, i) => n !== parts[i]);
  if (index < 0 || next[index] < parts[index]) return;
  let digest;
  try { digest = releaseAsset(data, version, current).digest; }
  catch { throw new Notice("新版缺少可校验的 Windows 安装包，请稍后再试。"); }
  return {
    version, token: current + ":" + version + ":" + digest, label: "正式版 v" + current + " → v" + version,
    async prepare(work) {
      const candidate = await stage(root, work, version, request, network, digest);
      return verify => {
        if (fs.existsSync(path.join(root, ".git")) || manifest(root).version !== current) {
          throw new Notice("安装目录已变化，请重新检查。");
        }
        return switchRelease(root, candidate, path.join(work, "previous"), verify);
      };
    }
  };
}

async function run(root, send, answer) {
  const source = fs.existsSync(path.join(root, ".git"));
  let work, errorText = "检查失败，请检查 GitHub 连接、代理和 Git 环境。";
  try {
    const pkg = manifest(root);
    if (pkg.name !== "courier") throw new Notice("无法确认 Courier 安装目录。");
    let plan;
    if (source) {
      plan = sourcePlan(root, gitClient(root));
    } else {
      let request = fetch;
      if (network.HTTPS_PROXY) {
        const dispatcher = new (require("undici").ProxyAgent)(network.HTTPS_PROXY);
        request = (url, options) => fetch(url, { ...options, dispatcher });
      }
      plan = releasePlan(root, await latest(request), request);
    }
    if (!plan) return send("done", "已是最新版本 · v" + pkg.version + (source ? "（main）" : ""));
    send("confirm", plan.label, plan.token);
    if (await answer() !== "prepare") return;
    errorText = "更新准备失败，请检查网络、磁盘空间和 npm 环境。服务未停止。";
    send("progress", "正在准备并校验更新，当前服务继续运行…");
    const tmp = path.join(root, "tmp");
    fs.mkdirSync(tmp, { recursive: true });
    work = fs.mkdtempSync(path.join(tmp, "tray-update-"));
    const install = await plan.prepare(work);
    send("prepared", "正在核对任务并重启服务…");
    if (await answer() !== "install") return;
    errorText = "更新未完成，请检查工作区和启动日志。";
    await install(() => startChecked(root, plan.version, source));
    send("updated", "服务已更新并通过启动检查。\n" + plan.label);
  } catch (error) {
    if (error instanceof AggregateError) {
      work = undefined;
      return send("recovery", "文件恢复不完整，请检查 tmp 下的 tray-update 备份。");
    }
    send("error", updateMessage(error, errorText));
  } finally {
    if (work) fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

// Preview and installation run in separate processes. Rebuild the plan from
// the official main branch each time, including after an idle reservation.
function checkedSource(root, git, version, token) {
  const plan = sourcePlan(root, git);
  if (token && (!plan || plan.token !== token || plan.version !== version)) {
    throw new Notice("电脑或官方 main 已变化，请重新检查更新。");
  }
  if (plan) {
    const current = manifest(root).version;
    const old = current.split(".").map(Number);
    const next = plan.version.split(".").map(Number);
    const i = next.findIndex((n, k) => n !== old[k]);
    if (!semver.test(current) || (i >= 0 && next[i] < old[i])) {
      throw new Notice("官方 main 版本低于本机版本，已阻止降级。");
    }
  }
  return plan;
}

async function mobileSource(root, args) {
  if (process.platform !== "win32" || !remoteUpdateEnabled() || !fs.existsSync(path.join(root, ".git")) ||
      manifest(root).name !== "courier") throw new Notice("当前安装不支持源码更新。");
  const check = args.length === 1 && args[0] === "--check-source";
  if (!check && (args.length !== 2 || !semver.test(args[0]) || !/^[a-f0-9]{40}:[a-f0-9]{40}$/.test(args[1]))) {
    throw new Notice("请先检查更新。");
  }
  const git = gitClient(root);
  const plan = check ? checkedSource(root, git) : checkedSource(root, git, args[0], args[1]);
  if (check) {
    process.send(plan ? { text: plan.label, version: plan.version, sourceToken: plan.token }
      : { text: "已是官方 main 最新提交 · v" + manifest(root).version });
    return;
  }
  await update(root, plan.version, plan);
}

module.exports = { gitClient, sourcePlan, releasePlan, checkedSource };
if (require.main === module && process.send) {
  mobileSource(path.resolve(__dirname, "../.."), process.argv.slice(2))
    .catch(error => {
      if (process.connected) process.send({ error: updateMessage(error,
        "源码更新准备失败，请检查电脑的 Git 和 GitHub 网络。服务未停止。") });
      process.exitCode = 1;
    }).finally(() => { if (process.connected) process.disconnect(); });
} else if (require.main === module) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();
  // Closing the dialog during preparation is a cancellation, never consent.
  process.stdout.on("error", () => input.close());
  const send = (type, text, token) => {
    if (!process.stdout.destroyed) process.stdout.write(JSON.stringify({ type, text, token }) + "\n");
  };
  run(path.resolve(__dirname, "../.."), send, async () => (await lines.next()).value)
    .catch(() => { process.exitCode = 1; }).finally(() => input.close());
}
