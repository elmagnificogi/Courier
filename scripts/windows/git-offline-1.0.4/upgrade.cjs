"use strict";
// One-off upgrade for the official Courier Git checkout, v1.0.2 -> v1.0.4.
const path = require("node:path");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const base = "a3db9610ca19e16b4191c919aac1353af1d0acdd";
const target = "b3df6739a144baf891fe98c602eb76e4ea193367";
const file = path.join(__dirname, "Courier-v1.0.4.bundle");
const root = path.resolve(process.argv[2] || process.cwd());
const git = (...args) => execFileSync("git.exe", args, {
  cwd:root, windowsHide:true, stdio:["ignore","pipe","pipe"], encoding:"utf8",
  env:{...process.env,GIT_TERMINAL_PROMPT:"0",GCM_INTERACTIVE:"never",GIT_ALLOW_PROTOCOL:"file"}
}).trim();
const check = (ok, message) => { if (!ok) throw Error(message); };
try {
  check(!process.env.GIT_DIR && !process.env.GIT_WORK_TREE && !process.env.GIT_INDEX_FILE, "请从普通 Windows 窗口运行。");
  check(fs.existsSync(path.join(root, ".git")) && fs.existsSync(path.join(root, "scripts/windows/tray-update.cjs")),
    "未找到 Git 安装。请将原来的 Courier 仓库文件夹拖到对应的 cmd 脚本上。");
  check(git("branch","--show-current")==="main" && /^https:\/\/github\.com\/elmagnificogi\/Courier(?:\.git)?$/i.test(git("remote","get-url","origin")),
    "仅支持官方 HTTPS 仓库的 main 分支。");
  check(process.argv[2] && ["--check","--update"].includes(process.argv[3]),"请把原项目文件夹拖到对应的 cmd 脚本上。");
  check(path.resolve(git("rev-parse","--show-toplevel")).toLowerCase()===root.toLowerCase(),"请选择 Courier 仓库根目录。");
  const head = git("rev-parse","HEAD");
  const previous = [process.env.npm_config_cache, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA,"npm-cache")];
  const hits=[];
  for (const dir of new Set(previous.filter(Boolean))) {
    try {
      const folder=path.join(dir,"_logs");
      for (const f of fs.readdirSync(folder).filter(x=>x.endsWith(".log")).sort().slice(-60)) {
        const full=path.join(folder,f), stat=fs.lstatSync(full);
        if(!stat.isFile() || stat.size>8*1024*1024)continue;
        const text=fs.readFileSync(full,"utf8");
        const cwd=text.match(/^\d+\s+verbose cwd (.+)$/mi)?.[1]?.trim();
        if(!cwd || !/^(?:courier|tray)-update-[\w-]+[\\/]npm$/i.test(path.relative(path.join(root,"tmp"),cwd)))continue;
        const code=text.match(/^\d+\s+error code ([A-Z0-9_]+)\s*$/mi)?.[1];
        if(code)hits.push([stat.mtime,code]);
      }
    } catch {}
  }
  console.log("当前提交 "+head.slice(0,7));
  if(!hits.length) console.log("未找到相关 npm 错误记录，不能据此判断是否发生网络错误。");
  else hits.sort((a,b)=>a[0]-b[0]).slice(-3).forEach(([t,c])=>console.log("Courier 更新 npm 错误  "+t.toLocaleString()+"  "+c));
  if (process.argv[3]==="--check") {
    console.log("只读检查结束，未改动程序。");
    process.exit(0);
  }
  if (head === target) {
    console.log("已经是 1.0.4，请重启 Courier 服务。");
    process.exit(0);
  }
  check([base, "9087809dd5ff0ca87bc558f700581258ddaf82c0"].includes(head), "仅适用于 1.0.2（a3db961 或 9087809）。当前版本不匹配，未更新。");
  const clean = () => check(git("rev-parse","HEAD")===head && git("branch","--show-current")==="main" &&
    !git("status","--porcelain","--untracked-files=no"),"本地文件有改动或分支已经变化，未覆盖。");
  clean();
  check(createHash("sha256").update(fs.readFileSync(file)).digest("hex")==="__BUNDLE_SHA256__", "离线包校验失败。");
  git("bundle","verify",file);
  check(git("bundle","list-heads",file,"refs/tags/v1.0.4")===target+" refs/tags/v1.0.4","目标标签校验失败。");
  git("fetch","--no-tags","--no-write-fetch-head","--no-recurse-submodules",file,"refs/tags/v1.0.4");
  check(!git("diff","--name-only",head,target,"--","artifacts","tmp","node_modules",".env",".env.cursor"),"升级涉及本机数据，停止。");
  check(git("merge-base",head,target)===head, "目标不能快进，已停止。");
  for(const name of ["package.json","package-lock.json"]){
    const get = ref => {
      const pkg = JSON.parse(git("show",ref+":"+name));
      delete pkg.version;
      if(name==="package-lock.json") delete pkg.packages[""].version;
      return pkg;
    };
    check(require("node:util").isDeepStrictEqual(get(head),get(target)),"依赖发生变化，不能离线更新。");
  }
  const pkg = require(path.join(root, "package.json"));
  const lock = require(path.join(root,"package-lock.json"));
  for(const name of [...Object.keys(pkg.dependencies),"tsx"]) {
    const location = "node_modules/"+name;
    const manifest = path.join(root,location,"package.json");
    check(fs.existsSync(manifest) && JSON.parse(fs.readFileSync(manifest,"utf8")).version===lock.packages[location].version,
      "缺少或需要修复依赖 "+name+"，未更新。");
  }
  clean();
  git("merge","--ff-only","--no-overwrite-ignore","--no-edit",target);
  check(git("rev-parse","HEAD")===target && !git("status","--porcelain","--untracked-files=no"),"请用 git status 核对工作区。");
  console.log("已更新到 1.0.4（b3df673）。请从托盘重启服务，已退出则按原方式启动。");
} catch(error) {
  console.error(error.stderr ? "Git 操作失败，请检查文件占用或本地改动。\n"+error.stderr : error.message);
  process.exitCode=1;
}
