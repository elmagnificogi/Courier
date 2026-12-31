// Registered directly with node.exe: a URL never passes through a command shell.
const { resolve } = require("node:path");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline/promises");
const { stdin, stdout } = require("node:process");
process.chdir(resolve(__dirname, "../.."));
const cli = createInterface({ input: stdin, output: stdout });
const fromLink = process.argv.length > 2;
async function main() {
  if (!stdin.isTTY || process.argv.length > 3) throw Error("请在新电脑的终端打开邀请。");
  const { existsSync } = require("node:fs");
  const compiled = !existsSync(".git") && existsSync("dist/mobile/invitation.js");
  if (!compiled) require("tsx/cjs");
  const { parseInvitation, joinInvitation } = require(compiled ? "../../dist/mobile/invitation.js" : "../../src/mobile/invitation.ts");
  const { MobileStore, name } = require(compiled ? "../../dist/mobile/store.js" : "../../src/mobile/store.ts");
  const input = fromLink ? process.argv[2] : await cli.question("在手机点「配对 → 生成邀请链接 → 生成链接」，粘贴链接后按回车\n");
  const invite = parseInvitation(input);
  console.log("中转服务器 " + invite.host + ":" + invite.port);
  console.log("绑定后，这台手机可读取本机 IDE 对话、访问共享文件、下发任务和审批命令。仅使用你本人手机生成的邀请。");
  console.log("请核对手机上显示的电脑名为 " + name + "。");
  if (fromLink && (await cli.question("输入 Y 继续，回车退出  ")).trim().toUpperCase() !== "Y") return;
  const store = new MobileStore();
  try {
    await joinInvitation(store, invite, until => cli.question("请输入你手机 Courier 上的 8 位核对码  ",
        {signal:AbortSignal.timeout(Math.max(1,until-Date.now()))}),
      () => console.log("请在手机上确认绑定…"));
  } finally { store.db.close(); }
  console.log("绑定成功。已启用这台电脑独立的中转线路。");
  if (process.platform === "win32") {
    const child = spawn(resolve(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile","-WindowStyle","Hidden","-ExecutionPolicy","Bypass","-File",resolve(__dirname,"launch-background.ps1")],
      {windowsHide:true,stdio:"ignore"});
    child.on("error", () => console.error("请手动启动 Courier 服务。"));
    child.once("exit", code => { if (code) console.error("请手动启动 Courier 服务。"); });
  } else console.log("请保持 Courier 服务运行。");
}
main().catch(error => {
  process.exitCode = 1;
  console.error(error.name === "AbortError" ? "邀请已过期。" :
    error.code === "MODULE_NOT_FOUND" ? "请先在 Courier 目录运行 npm ci。" :
    /^[\u4e00-\u9fff]/.test(error.message) ? error.message : "无法接入，请检查邀请、网络和本地配置。");
}).finally(async () => {
  if (fromLink && stdin.isTTY && !cli.closed) await cli.question("回车关闭窗口").catch(() => {});
  cli.close();
});
