// Run from the extracted release, never from the directory being changed.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { isDeepStrictEqual } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { manifest, switchRelease, startChecked, semver } = require("./desktop-update.cjs");

function dependencies(root) {
  const lock = JSON.parse(fs.readFileSync(path.join(root,"package-lock.json"),"utf8"));
  // 0.6.9 shipped undici transitively. Compare the actual locked module tree,
  // allowing a direct dependency to name an already installed module.
  delete lock.packages[""];
  return lock.packages;
}

// A previous offline upgrade can leave a cleanly installed release as
// uncommitted files in a checkout. Only chain upgrades for an exact match.
function programDigest(root, managed) {
  const { createHash } = require("node:crypto");
  const files = [];
  function collect(name) {
    const file = path.join(root,name);
    const info = fs.lstatSync(file);
    if (info.isDirectory()) {
      for (const child of fs.readdirSync(file)) collect(name+"/"+child);
    } else if (info.isFile()) files.push(name);
    else throw Error("程序目录包含链接或特殊文件。");
  }
  for (const name of managed) collect(name);
  const result = createHash("sha256");
  for (const file of files.sort()) result.update(file+":"+createHash("sha256")
    .update(fs.readFileSync(path.join(root,file))).digest("hex")+"\n");
  return result.digest("hex");
}

function prepare(root, release) {
  const old = manifest(root), next = manifest(release);
  if (old.name !== "courier" || next.name !== "courier" || !semver.test(next.version) ||
      !semver.test(old.version) || old.version.localeCompare(next.version,"en",{numeric:true}) >= 0)
    throw Error("版本不匹配或已是新版。");
  if (!isDeepStrictEqual(dependencies(root), dependencies(release)) ||
      !Object.keys(next.dependencies).every(name => fs.existsSync(path.join(root,"node_modules",name,"package.json"))))
    throw Error("旧版依赖与更新包不一致，未更改服务。");
  if (!path.relative(root,release).startsWith(".."+path.sep) && !path.isAbsolute(path.relative(root,release)))
    throw Error("请将更新包解压到原安装目录以外。");
  const source = fs.existsSync(path.join(root,".git"));
  const managed = ["src","scripts","dist","package.json","package-lock.json","tsconfig.json"];
  if (source && execFileSync("git",["status","--porcelain","--",...managed],{cwd:root,windowsHide:true,encoding:"utf8"}).trim()) {
    const previous = old.version === "1.0.2" ? "243f8a5f3926644a9cbf5e669eae347f3e7bc07d687c5a474eb0dcb02550df37" :
      old.version === "1.0.1" ? "a9e3f54a1379aa0ff683a2924b7afd60c17aaca6901b5087d4c20463c0a9fa9a" :
      old.version === "1.0.0" ? "5c57a09cb79fd56e1a750266768fc9e133c6e265676b6eaf8e24f8f72a99f68c" :
      old.version === "0.9.9" ? "a943b24c23f2f4c6503cd7861a6aad7a93869edf909a0baeb3eedeadcc9c6144" :
      old.version === "0.9.8" ? "4ba816929487a737c4f30cd73676abe711b7ab6082311a2b6b77609ed9b53665" :
      old.version === "0.9.7" ? "a153a163f7b2bffbf0ca0a11a0d3980ad5f8c48cddc5f992510cf10feb7cf3ff" :
      old.version === "0.9.6" ? "1fe523ec3aebd85800894b42eed0d02495c226e72fe78af31fe36b5c7bd74500" :
      old.version === "0.9.5" ? "79c1b10f5e576e0b8624bd6619041e00cf57750c5cdebe15701c54d6c3aeaf9d" :
      old.version === "0.9.4" ? "630f0c6fa57113d2cc09a3425d2b2349a687074328bf09c08e1117fe74f981cb" :
      old.version === "0.9.3" ? "a2d2c4ec038eb85f284082b4ae0cb0015b5e610f44fb9bea5de0cd94e25120b8" :
      old.version === "0.9.2" ? "8913f4d8617310999e25933191a8a7087e5fea92d1d68c654bfc7e90e8c1c30b" :
      old.version === "0.9.1" ? "0bfab6cbe55112245b2665d06366f7e5fd44edcade3cf14f4678780bf33253e0" :
      old.version === "0.9.0" ? "b400c74ff453931775ffbc4b76519110a063ec3e52b684d866a386081ebd0d36" :
      old.version === "0.8.9" ? "b9352039a5e9c3437ab04e5ca472ffb6aa9a50e2c36fcd0ed4d2389b8138a6b4" :
      old.version === "0.8.8" ? "06a6244d65f6ae7689a71293e952d4f2ee84f259933c887e359013fc19902b89" :
      old.version === "0.8.7" ? "99e1a099c1dfb6c93ffa46819deaa1fbf524e8a65ec96e4574955ccceaca3ac7" :
      old.version === "0.8.6" ? "5eabddd9df0d0f04bffef4c81de1cf15d3b803690c31ee01b8cb82fc9284b7a9" :
      old.version === "0.8.5" ? "5b5ead609133a5875f7b01caf88695bb5c0f8dbafde9a70dfce7bf04eace5fd0" :
      old.version === "0.8.4" ? "7fe0aeb80282ca5986b121e140680f03705a8c5f224f8dc69e647cbd5a4fb13e" :
      old.version === "0.8.3" ? "5a345298aa2bcff84e027385358786298ace7b6d4cc3b960f90661b7cc52a2ea" :
      old.version === "0.8.2" ? "69750cfa0c87cb97fc10aed457faed4481537f80c34421a418a2d2047256c1b9" :
      old.version === "0.8.1" ? "20655e6e0a70a612c23bbfc8db9bde0bf0316a4176b9841c6c7b54b48415eb3b" :
      old.version === "0.8.0" ? "6dcbb32d8143f86fa42e025f7c1bac1f45a0b1e0d04ae8fa38d9ada1d3e8d703" :
      old.version === "0.7.16" ? "5c6e002872a32642bcac952aa9441a676abfe125824f885b7bc7cacb7a33a08e" :
      old.version === "0.7.15" ? "ca6e65e4c69bdb0c7275501b3568d72a51f9f68be05bc983c25bd76287cf60b9" :
      old.version === "0.7.14" ? "7c1816c7f072799092a77f684d3b44421f2c5c8141fee0b8aa2e0d6313cc2c8e" :
      old.version === "0.7.13" ? "2ce71a7c62bba50cf4d3761358d8657d505cd55b928b20cbb813413a79ef41bc" :
      old.version === "0.7.11" ? "7ca56760b8c6184abb2e4c0537b02997fa9ccf4cfeb5cb8950e76b825e8ff9a6" :
      old.version === "0.7.10" ? "7da26a3b25f802bb8c11ff64bddbf2180274e4e9b68d8ab210a0bf900fbf4da3" :
      old.version === "0.7.9" ? "9be5141e42b199e002d5bba278860b7343a4c5e1d4e9240ccf59a5495a8daef5" :
      old.version === "0.7.5" ? "f6b4257c529236c35b74ba9a6a18a8e6999bad616bd06a490b9cd09c1c161f07" :
      old.version === "0.7.4" ? "78d358115bab60f63e00374f9ee801b3ac86c451e1d684af7a6abed7d3d3e6d2" :
      old.version === "0.7.3" ? "5e5f87c57046be0f81c0b13f4eb17fdb0e7df5f9d3505ecde26b52adf1aaf4c4" :
      old.version === "0.7.2" ? "04c79630762204b0b818fedf8656d423c18c914cdb9cef4ff9a3024ec99aec9c" :
      old.version === "0.7.1" ? "404d387b2971593a1314b0f8d14c27486b193c1df98db5eaac04e8a74477871a" : "";
    if (programDigest(root,managed) !== previous) throw Error("现有源码有未提交修改，未覆盖。");
  }
  const temp = path.join(root,"tmp");
  if (!fs.lstatSync(temp).isDirectory()) throw Error("临时目录不安全。");
  const work = fs.mkdtempSync(path.join(temp,"offline-update-"));
  const candidate = path.join(work,"incoming"), backup = path.join(work,"previous");
  fs.mkdirSync(candidate);
  for (const name of managed) {
    const current = path.join(root,name);
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw Error("程序目录存在链接。");
    fs.cpSync(path.join(release,name),path.join(candidate,name),{recursive:true,filter:file=>{
      if (fs.lstatSync(file).isSymbolicLink()) throw Error("更新包存在链接。");
      return true;
    }});
  }
  for (const name of ["dist/index.js","dist/mobile/agentsHistory.js","src/index.ts","scripts/windows/courier-watch.cjs"])
    if (!fs.statSync(path.join(candidate,name)).isFile()) throw Error("更新包不完整。");
  return {root,source,candidate,backup,version:next.version,previous:old.version};
}

async function install(job, start = startChecked) {
  const {root,source,candidate,backup,version,previous} = job;
  try {
    await switchRelease(root,candidate,backup,()=>start(root,version,source));
  } catch (error) {
    if (error instanceof AggregateError || manifest(root).version !== previous)
      throw Error("自动回滚未完成，请使用备份恢复 "+backup);
    await start(root,previous,source);
    throw Error("更新失败，已还原并启动旧版。"+error.message);
  }
}

async function update(root, id) {
  const read = name => JSON.parse(fs.readFileSync(path.join(root,"tmp",name+".json"),"utf8"));
  if (!/^[a-f0-9-]{36}$/.test(id) || read("courier-watch").id !== id) throw Error("服务发生变化。");
  const job = prepare(root,path.resolve(__dirname,"../.."));
  const service = read("courier-service");
  if (!Number.isInteger(service.port) || service.port <= 0 || service.port > 65535) throw Error("服务端口无效。");
  const check = async () => {
    const response = await fetch("http://127.0.0.1:"+service.port+"/health",{redirect:"error",signal:AbortSignal.timeout(3000)});
    const health = await response.json();
    const watch = read("courier-watch");
    if (!response.ok || !health.ok || health.service !== "courier" || health.busy !== false || watch.id !== id ||
        watch.state !== "running" || read("courier-service").pid !== service.pid)
      throw Error(health.busyReason ? health.busyReason + "，请在空闲时再更新。" : "服务忙或状态有变化，请在空闲时再更新。");
  };
  await check();
  const args = job.source ? ["--import","tsx","src/mobile/cli.ts"] : ["dist/mobile/cli.js"];
  const state = execFileSync(process.execPath,[...args,"tray-list"],{
    cwd:root,windowsHide:true,timeout:10000,encoding:"utf8",stdio:["ignore","pipe","pipe"]
  });
  if (JSON.parse(state).active !== 0) throw Error("仍有任务在执行，请在空闲时再更新。");
  await delay(500);
  await check();
  fs.writeFileSync(path.join(root,"tmp","stop-"+id),"",{flag:"wx"});
  for (let n=0;n<80 && fs.existsSync(path.join(root,"tmp","courier-watch.json"));n++) await delay(150);
  if (fs.existsSync(path.join(root,"tmp","courier-watch.json"))) throw Error("旧服务未确认停止，未覆盖文件。");
  console.log("正在更新并验证服务，备份位置 "+job.backup);
  await install(job);
  console.log("Courier "+job.version+" 已启动并通过健康检查。");
}

module.exports = {prepare,install};
if (require.main === module) {
  update(process.argv[2],process.argv[3]).catch(error=>{
    console.error(error.message);
    process.exitCode = 1;
  });
}
