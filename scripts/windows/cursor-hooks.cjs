// Local Cursor lifecycle observer. Explicitly installed by the machine owner.
// No prompts, assistant text, commands, account IDs or transcript paths leave this process.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { homedir } = require("node:os");
const { createHash, randomUUID } = require("node:crypto");
const sha = value => createHash("sha256").update(value).digest("hex");
const events = ["beforeSubmitPrompt","preToolUse","postToolUse","postToolUseFailure","afterAgentThought","afterAgentResponse","stop"];
const terminal = new Set(["completed","aborted","error"]);
const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const ownFile = "courier-observer.cjs";
function replace(file, text) {
  const temp = file+"."+randomUUID()+".tmp";
  fs.writeFileSync(temp,text,{flag:"wx",mode:0o600});
  try { fs.renameSync(temp,file); }
  finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}

function observe(input, dir, now = Date.now()) {
  const { conversation_id:chat, generation_id:g, hook_event_name:event } = input;
  if (!events.includes(event) || typeof chat!=="string" || !id.test(chat) ||
      typeof g!=="string" || !g || g.length>256) return;
  const generation=sha(g), file=path.join(dir,sha(chat.toLowerCase())+".json");
  if (!fs.lstatSync(dir).isDirectory()) return;
  let row;
  if (fs.existsSync(file)) {
    const stat=fs.lstatSync(file);
    if (!stat.isFile() || stat.size>2048) return;
    row=JSON.parse(fs.readFileSync(file,"utf8"));
  }
  if (event==="beforeSubmitPrompt") {
    if (typeof input.prompt!=="string" || !input.prompt.trim() || row?.generation===generation) return;
    // This event precedes the backend request. It can NEVER confirm delivery.
    row={generation,since:now, promptHash:sha(generation+":"+input.prompt.replace(/\r\n?/g,"\n").trim())};
    for (const f of fs.readdirSync(dir)) {
      if (!/^[a-f0-9]{64}\.json$/.test(f)) continue;
      const old=path.join(dir,f);
      try {
        const stat=fs.lstatSync(old);
        if (stat.isFile() && now-stat.mtimeMs>86400000) fs.unlinkSync(old);
      } catch { /* another observer can expire the same file */ }
    }
  } else {
    if (row?.generation!==generation || terminal.has(row.phase) || now<row.at) return;
    if (event==="stop" && !terminal.has(input.status)) return;
    if (event==="afterAgentResponse" && typeof input.text==="string" && input.text.trim())
      row.responseHash=sha(generation+":"+sha(input.text.replace(/\r\n?/g,"\n").trim()));
    // afterAgentThought only marks the end of a block. Do not store its text.
    if (event==="afterAgentThought" || event.endsWith("ToolUse") || event==="postToolUseFailure") delete row.responseHash;
  }
  row.phase=event==="stop"?input.status:event;
  row.at=now;
  replace(file,JSON.stringify(row));
}

function configure(home, enable) {
  const root=path.join(home,".cursor"), config=path.join(root,"hooks.json");
  const dir=path.join(root,"courier-hooks"), observer=path.join(dir,ownFile);
  if (!fs.lstatSync(root).isDirectory()) throw Error("Cursor 配置目录不可用。");
  const existing=fs.existsSync(config);
  if (existing && !fs.lstatSync(config).isFile()) throw Error("不更改链接形式的配置。");
  const original=existing?fs.readFileSync(config,"utf8"):"";
  const data=existing?JSON.parse(original.replace(/^\uFEFF/,"")):{version:1,hooks:{}};
  if (data?.version!==1 || !data.hooks || typeof data.hooks!=="object" || Array.isArray(data.hooks))
    throw Error("现有 Hooks 配置格式不兼容，已保留。");
  const arg=value=>"'"+value.replaceAll("'","''")+"'";
  const command="& "+arg(process.execPath)+" "+arg(observer)+" --observe";
  for (const event of events) {
    const entries=data.hooks[event]??[];
    if (!Array.isArray(entries)) throw Error("不支持的 Hooks 事件配置。");
    const keep=entries.filter(e=>!(typeof e?.command==="string" && e.command.endsWith(" "+arg(observer)+" --observe")));
    if (enable) keep.push({command,timeout:3});
    if (keep.length) data.hooks[event]=keep;
    else if (entries.length) delete data.hooks[event];
  }
  if (enable) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir,{mode:0o700});
    if (!fs.lstatSync(dir).isDirectory()) throw Error("Hooks 目录无效。");
    const slots=path.join(dir,"events");
    if (!fs.existsSync(slots)) fs.mkdirSync(slots,{mode:0o700});
    if (!fs.lstatSync(slots).isDirectory()) throw Error("事件目录无效。");
    const script=fs.readFileSync(__filename,"utf8");
    if (fs.existsSync(observer) && (!fs.lstatSync(observer).isFile() ||
        !fs.readFileSync(observer,"utf8").startsWith("// Local Cursor lifecycle observer.")))
      throw Error("同名脚本已存在，未覆盖。");
    replace(observer,script);
  }
  if (existing!==fs.existsSync(config) || (existing && fs.readFileSync(config,"utf8")!==original))
    throw Error("Hooks 配置已变化，请重试。");
  if (existing || enable) replace(config,JSON.stringify(data,null,2)+"\n");
}

module.exports={observe,configure};
if (require.main===module) {
  const mode=process.argv[2];
  if (mode==="--observe") {
    // Always fail open, including malformed, oversized or truncated input.
    const chunks=[];
    let size=0;
    process.stdin.on("error",()=>{}).on("data",chunk=>{
      size+=chunk.length;
      if (size<=8388608) chunks.push(chunk);
    }).on("end",()=>{
      if (size>8388608) return;
      try {
        observe(JSON.parse(Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/,"")),path.join(__dirname,"events"));
      } catch { /* never block a Cursor action or log its payload */ }
    });
  } else if (mode==="--install" || mode==="--remove") {
    configure(homedir(),mode==="--install");
    console.log(mode==="--install"?"已为当前用户启用 Courier 的 Cursor 事件监听。":"已取消 Courier 的 Cursor 事件监听。");
  } else { console.error("Use --install or --remove"); process.exitCode=1; }
}
