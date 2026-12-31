import { watch, type FSWatcher } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Transcript } from "./cursorHistory";
import { sha } from "./store";

const phases = new Set(["beforeSubmitPrompt","preToolUse","postToolUse","postToolUseFailure","afterAgentThought","afterAgentResponse",
  "completed","aborted","error"]);
const events = join(homedir(),".cursor","courier-hooks","events");
const slot = (id:string) => sha(id.toLowerCase())+".json";

// One instance per send/watch. The hook can wake a read, never choose a path,
// create a receipt, select a different tab, submit an answer or retry a click.
export class CursorHooks {
  private generation = "";
  private turn = "";
  private last = 0;
  private ready = false;
  private watcher: FSWatcher | undefined;
  private wake: (()=>void) | undefined;
  phase = "";
  constructor(private readonly start:number, private readonly dir=events) {}

  listen(id:string) {
    if (this.watcher) return;
    const name = slot(id);
    try {
      this.watcher = watch(this.dir,{persistent:false},(_,file)=>{
        if (file!==name) return;
        this.ready=true;
        this.wake?.();
      });
      this.watcher.on("error",()=>this.close());
    } catch { /* hooks not installed, keep normal polling */ }
  }

  async wait(ms:number,signal:AbortSignal) {
    if (!this.watcher) return delay(ms,undefined,{signal});
    if (!this.ready && !signal.aborted) await new Promise<void>(resolve=>{
      const finish=()=>{
        clearTimeout(timer);
        signal.removeEventListener("abort",finish);
        this.wake=undefined;
        resolve();
      };
      const timer=setTimeout(finish,ms);
      this.wake=finish;
      signal.addEventListener("abort",finish,{once:true});
    });
    this.ready=false;
  }

  close() {
    this.watcher?.close();
    this.watcher=undefined;
    this.wake?.();
  }

  // Caller has already checked the original record and the new user turn.
  // A late event from an identical older prompt must not complete this send.
  async apply(id:string, turn:Transcript):Promise<Transcript> {
    if (!turn.turnId || !turn.prompt || !this.start || (this.turn && this.turn!==turn.turnId)) return turn;
    const event=await this.refresh(id,turn.prompt,turn.at);
    if (!event) return turn;
    this.turn=turn.turnId;
    const {phase,at,responseHash}=event;
    if (turn.ended || turn.failed || turn.stopped) return turn;
    if (phase==="aborted") return {...turn,ended:true,stopped:true};
    if (phase==="error") return {...turn,ended:true,failed:true};
    if (phase==="completed" && turn.text.trim() && !turn.pendingTool && !turn.stepsOnly &&
        responseHash===sha(this.generation+":"+(turn.lastReplyDigest ?? sha(turn.text.trim()))))
      return {...turn,ended:true,finishedAt:at};
    return turn;
  }

  // A proven new UI row can appear seconds before the first transcript write.
  // Keep it active but never invent a transcript or complete an unbound turn.
  async refresh(id:string,prompt:string,observedAt=Date.now()) {
    try {
      const file=join(this.dir,slot(id));
      const info=await lstat(file);
      if (!info.isFile() || info.size>2048) return;
      const event=JSON.parse(await readFile(file,"utf8"));
      const {generation,since,at,phase,promptHash,responseHash}=event;
      if (typeof generation!=="string" || !/^[a-f0-9]{64}$/.test(generation) ||
          (this.generation && this.generation!==generation) || !phases.has(phase) ||
          !Number.isSafeInteger(at) || !Number.isSafeInteger(since) || since<this.start || since>observedAt+1000 ||
          at<since || at<this.last || at>Date.now()+1000 || Date.now()-at>86400000 ||
          promptHash!==sha(generation+":"+prompt.replace(/\r\n?/g,"\n").trim())) return;
      this.generation=generation;
      this.last=at;
      this.phase=phase;
      return {phase,at,responseHash};
    } catch { return; }
  }

  get displayPhase() {
    if (!this.active) return undefined;
    if (this.phase==="preToolUse") return "tool";
    if (this.phase==="afterAgentThought" && Date.now()-this.last<3000) return "thought";
    return undefined;
  }

  // A missing stop must never keep a task stuck if a hook is removed mid-run.
  get active() {
    return !!this.phase && !["completed","aborted","error"].includes(this.phase) &&
      Date.now()-this.last < (this.phase==="afterAgentResponse"?5000:30000);
  }
}
