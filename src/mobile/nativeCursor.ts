import { setTimeout as delay } from "node:timers/promises";
import type { BridgeResponse, SendPromptOptions } from "../types";
import { awaitingReply, missingReply, replyGraceMs } from "../tasks/TaskFlow";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import { logger } from "../logger";
import type { View, WindowInfo } from "./desktop";
import { sha, type MobileStore, type Task } from "./store";
import { cursorQueue, CursorDesktopRequired, CursorNotSubmitted, type AgentChat, type CursorCall, type CursorFrame, type SidebarPreview } from "./cursorUIA";
import { CursorHistory, isCursorBackgroundNotice, type CursorRecord, type Transcript } from "./cursorHistory";
import { draftNotices, receiptCandidates, recoverAgentsTask } from "./agentsHistory";
import { AgentsCatalog } from "./agentsCatalog";
import { requireClearQueue } from "./outbox";
import { CursorHooks } from "./cursorHooks";
import { cursorLiveTurn, cursorReviewDetails, phoneReview } from "./cursorPending";
import { cursorUsage } from "./usage";

const stale = "Cursor 窗口、会话或提问已变化，请核对后再操作。";
const clean = (s:string) => TextSecurityGuard.sanitizeOutbound(s);
const same = (a:string,b:string) => a.replace(/\s/g,"") === b.replace(/\s/g,"");

function activeTab(frame: CursorFrame) {
  const selected = frame.tabs.filter(t => t.selected);
  if (selected.length > 1 || (frame.tabs.length > 1 && !selected.length)) return "";
  return frame.tabId || selected[0]?.key || frame.tab;
}

// Only clients with a cancellable, visible wait and a live authorization
// check may defer a send. IM calls still get the same background UIA attempt.
interface CursorSendOptions extends SendPromptOptions {
  waitForDesktop?: () => boolean;
  waitingForApproval?: (session:string, turn:Transcript, hasQuestion:boolean) => boolean;
}

interface CursorOrigin {
  view: View;
  postClick: CursorFrame;
  tab: string;
  transcript: Transcript | undefined;
  messageKey: string | undefined;
  recordId: string | undefined;
  firstChat: { editor: string; receipt: string | undefined } | undefined;
}

export class NativeCursor {
  onView?: (view: View) => void;
  activeTask?: (session: string, turnId: string) => Task | undefined;
  receiptBinding?: (task: string, turn: string) => string | undefined;
  private confirmed?: { session: string; turn: string; record: string };
  binding(task: Task) {
    const proof = this.confirmed;
    return proof && proof.session === task.session && proof.turn === task.turnId ? proof.record : undefined;
  }

  receiptTask?: (session:string, tracking:boolean) => Task | undefined;
  private readonly history: CursorHistory;
  private agentRow: { session: string; tab: string; row: CursorRecord; verified: boolean } | undefined;
  private archive = "";
  private pending = false;
  private tracking: AbortController | undefined;
  private expected?: { tab:string; record:string; prior:string; priorPrompt:string; prompt:string; since:number;
    previousRow:string | undefined; accepted?:string };
  private closed = false;
  private formState = "";
  private hookView?: { session:string; revision:string; hooks:CursorHooks };
  private ongoing: Promise<CursorFrame> | undefined;
  // An Agents sidebar selection creates a new UIA tab. Keep the phone's
  // original session key for drafts and receipts, never for the UIA stamp.
  private readonly aliases = new Map<string,{session:string;tabId:string}>();
  // The first public key belongs to the conversation. Discovering its
  // sidebar row later must not invalidate drafts, receipts or idle queues.
  private readonly rowSessions = new Map<string,string>();
  private readonly sessionRows = new Map<string,string>();
  private readonly indexedRows = new Set<string>();
  private readonly unboundTabs = new Map<string,string>();
  private sessionStore?: Pick<MobileStore,"rememberAgentSession">;
  private readonly sidebar = new Map<string,AgentChat>();
  private sidebarUntil = 0;
  private historyRows: CursorRecord[] = [];
  private selectedEditor: string | undefined;
  private recentTabs?: { tabs:CursorFrame["tabs"]; at:number };
  private listing: Promise<CursorFrame> | undefined;

  private sessionKey(key: string) { return this.aliases.get(key)?.session ?? key; }

  useSessionStore(store: Pick<MobileStore,"agentSessions"|"rememberAgentSession">) {
    this.sessionStore = store;
    for (const {rowKey,session,tabKey,tabId} of store.agentSessions(this.info.target)) {
      this.rowSessions.set(rowKey,session);
      this.sessionRows.set(session,rowKey);
      this.aliases.set(tabKey,{session,tabId});
    }
  }

  private sidebarKey(row:AgentChat) {
    const id=sha(row.key);
    return this.rowSessions.get(id) ?? id;
  }

  constructor(readonly info:WindowInfo, private readonly call:CursorCall, history?:CursorHistory,
    private readonly lastTask?:()=>Task | undefined,
    private readonly agents: (Pick<AgentsCatalog,"find"> & Partial<Pick<AgentsCatalog,"invalidate">>) | undefined = info.agentWindow ? new AgentsCatalog() : undefined) {
    // An Agents window can span multiple projects. Its title cannot identify
    // a project, so never use it to infer an unrelated IDE transcript.
    this.history=history ?? new CursorHistory(info.agentWindow ? "" : info.title);
  }

  close() { this.closed=true; }

  private withProgress(session: string, turn: Transcript) {
    if (!turn.turnId || turn.ended) return turn;
    const task = this.activeTask?.(session, turn.turnId);
    if (!task || task.session !== session || task.target !== this.info.target) return turn;
    return cursorLiveTurn(task, turn);
  }

  private async inspect() {
    if (this.closed) throw new Error(stale);
    this.ongoing ??= this.call("read").finally(()=>{this.ongoing=undefined;});
    return this.ongoing;
  }

  // A request can precede the first view or arrive while viewing history.
  // Share an in-flight read, without focusing the window or changing the chat.
  async usage() {
    const frame = await this.inspect();
    return this.closed || frame.minimized ? [] : cursorUsage(frame.usageLabel ?? "");
  }

  private receiptIssue = "";
  receiptStatus(view: View | undefined, session: string) {
    if (!view || view.minimized) return "请还原 Agents 窗口核对上一项";
    if (view.session !== session) return "请切回原会话核对上一项";
    if (view.busy || view.question || view.readOnly) return "等待原会话空闲后核对";
    return this.receiptIssue || "未找到唯一对应的回复，请核对上一项";
  }

  // Never break a title tie by recency. Consult only validated same-title
  // candidates and the task associated with the selected UIA tab.
  private async chooseReceipt(rows:readonly CursorRecord[], session:string, title:string) {
    const bound = this.agentRow;
    // A task is persisted BEFORE the guarded UI click. Its prompt cannot
    // identify the chat yet. Keep the previously verified UUID on the same
    // tab, but always revalidate it against the current catalog.
    if (bound?.verified && bound.session === session && bound.row.title === title)
      return rows.find(r=>r.id === bound.row.id && r.file === bound.row.file);
    const task = this.receiptTask?.(session,!!this.tracking);
    if (!task?.startedAt || task.target !== this.info.target || task.session !== session ||
        task.title !== title || !task.prompt || task.waitingForDesktop ||
        !(task.status === "running" || (task.status === "failed" && task.failure === "unconfirmed") ||
          (["done","tracking","interrupted"].includes(task.status) && task.turnId))) return;
    // A persisted binding can narrow a search, never authorize a click. Still
    // require the original matching turn, tab and unambiguous time interval.
    const proof = task.turnId && this.receiptBinding?.(task.id,task.turnId);
    const possible = rows.filter(r=>r.time >= task.startedAt! &&
      (!proof || sha(JSON.stringify([r.id,r.file])) === proof));
    if (!possible.length || possible.length > 16) return;
    const until = task.status === "running" ? Date.now() : task.at;
    let matched: CursorRecord | undefined;
    for (const row of possible) {
      const page = await this.history.receiptHistory(row,task.startedAt);
      const turns = receiptCandidates(task,page,until);
      if (!turns) return;
      const hits = task.turnId ? turns.filter(t=>t.turnId===task.turnId) : turns;
      if (!hits.length) continue;
      if (matched || hits.length !== 1) return;
      matched = row;
    }
    if (matched && this.receiptTask?.(session,!!this.tracking)?.id === task.id) return matched;
  }

  private async match(f:CursorFrame) {
    this.receiptIssue = "未识别到选中的 Agents 标签";
    if (!f.tab) return;
    if (this.agents) {
      const selected = f.tabs.filter(t=>t.selected);
      const tab = activeTab(f);
      const session = selected[0] && this.sessionKey(selected[0].key);
      if (this.agentRow?.tab !== tab || this.agentRow.session !== session ||
          this.agentRow.row.title !== f.tab) this.agentRow = undefined;
      if (!tab || !session || selected.length !== 1 || selected[0]?.title !== f.tab ||
          f.reviewKey || f.formState || clean(f.tab) !== f.tab) return;
      this.receiptIssue = "暂时无法读取 Agents 记录";
      const bound = this.agentRow;
      let tied = false;
      const record = await this.agents.find(f.tab,reason=>{this.receiptIssue=reason;}, rows=>{
        tied = true;
        return this.chooseReceipt(rows,session,f.tab);
      }).catch(()=>undefined);
      if (!record) return;
      if (bound?.verified && (bound.row.id !== record.id || bound.row.file !== record.file)) {
        this.receiptIssue = "原会话记录已变化，请重新同步";
        return;
      }
      const turn = await this.history.read(record).catch(()=>undefined);
      if (!turn?.turnId || !turn.prompt) { this.receiptIssue = "未读到 Agents 消息正文"; return; }
      // The accessibility tree can still be showing the preceding message
      // after the pinned Agents transcript has already appended our new row.
      const expected = this.expected;
      const staleRow = !!expected?.previousRow && f.messageKey===expected.previousRow &&
        turn.turnId!==expected.prior && same(clean(f.prompt),expected.priorPrompt);
      const staleUI = !!f.prompt && (staleRow || !same(clean(f.prompt),turn.prompt));
      if (staleUI && !(expected && expected.tab === tab && expected.record === sha(JSON.stringify([record.id,record.file])) &&
          turn.turnId !== expected.prior && turn.at >= expected.since && same(clean(f.prompt),expected.priorPrompt) &&
          turn.prompt === expected.prompt && (!expected.accepted || expected.accepted===turn.turnId) &&
          !f.question && !f.reviewKey)) {
        this.receiptIssue = "窗口与会话记录不一致"; return;
      }
      if (!f.prompt && f.busy && turn.ended) return;
      if (expected && !this.tracking && (!staleUI || expected.tab!==tab)) delete this.expected;
      this.confirmed = { session, turn:turn.turnId, record:sha(JSON.stringify([record.id,record.file])) };
      this.receiptIssue = "";
      if (bound?.row.id !== record.id || bound.row.file !== record.file || (tied && !bound.verified))
        this.agentRow = { session, tab, row:record, verified:tied };
      return {record,turn,staleUI};
    }
    const rows=(await this.history.list().catch(()=>[])).filter(r=>r.title===clean(f.tab));
    if (rows.length!==1) return;
    const record=rows[0]!;
    const turn=await this.history.read(record).catch(()=>undefined);
    // A long reply can scroll the prompt out of the UIA tree before Cursor
    // writes the new turn. Don't display an older, completed reply in its place.
    if (!f.prompt && f.busy && turn?.ended) return;
    if (turn?.prompt && (!f.prompt || same(clean(f.prompt),turn.prompt))) return {record,turn};
  }

  private rememberTabs(f:CursorFrame) {
    if (!this.info.agentWindow) return;
    if (!f.available || f.minimized || !f.tabs.length) {
      delete this.recentTabs;
      // A prompt can outlive the tab strip during a UIA redraw. This is not
      // evidence that the tabs closed. Recheck both key and tabId on return.
      if (f.available && !f.minimized && !f.tabs.length && !f.prompt && !f.text && !f.busy)
        this.selectedEditor=undefined;
    } else {
      // A cached title can become ambiguous between polls. Only a selected
      // native row or an exact, verified sidebar click establishes a binding.
      const open = new Set(f.tabs.map(t=>t.key));
      for (const key of this.aliases.keys()) if (!open.has(key)) this.aliases.delete(key);
      for (const key of this.unboundTabs.keys()) if (!open.has(key)) this.unboundTabs.delete(key);
      const selected=f.tabs.filter(t=>t.selected);
      const tab=selected.length===1 ? selected[0] : undefined;
      this.selectedEditor=tab ? f.editorKey : undefined;
      if (tab) {
        const tabId=activeTab(f);
        if (this.aliases.get(tab.key)?.tabId!==tabId) this.aliases.delete(tab.key);
        if (f.activeChatKey && tab.title===f.tab && tabId) {
          const row=sha(f.activeChatKey);
          const exposed=this.unboundTabs.get(tab.key)===tabId;
          const session=this.rowSessions.get(row) ??
            // A previously published project row may already be bookmarked.
            // A transient preview during this very scan is not a prior binding.
            (exposed && !this.indexedRows.has(row) && !this.sessionRows.has(tab.key) ? tab.key : row);
          this.bindTab(tab.key,tabId,session,row);
        }
      }
      this.recentTabs={tabs:f.tabs,at:Date.now()};
    }
  }

  private bindTab(key:string,tabId:string,session:string,row:string) {
    const binding=this.aliases.get(key);
    if (binding?.session===session && binding.tabId===tabId && this.sessionRows.get(session)===row) return;
    if (this.sessionRows.has(session) && this.sessionRows.get(session)!==row) throw new Error(stale);
    this.sessionStore?.rememberAgentSession(this.info.target,row,session,key,tabId);
    this.rowSessions.set(row,session);
    this.sessionRows.set(session,row);
    const prior=this.sidebar.get(row);
    if (prior && session!==row) {
      this.sidebar.delete(row);
      this.sidebar.set(session,prior);
    }
    for (const [old,binding] of this.aliases)
      if (binding.session===session) this.aliases.delete(old);
    this.unboundTabs.delete(key);
    this.aliases.set(key,{session,tabId});
  }

  private nativeQueue(f:CursorFrame):View["agentQueue"] {
    if (f.available && !f.minimized && activeTab(f)) return cursorQueue(f);
  }

  async queueDetails(view:View) {
    if (this.closed || this.pending || this.archive || view.target!==this.info.target ||
        !view.agentQueue || view.readOnly || !view.tabKey) throw new Error(stale);
    const matches=async (f:CursorFrame)=>{
      if (activeTab(f)!==view.tabKey || this.nativeQueue(f)?.count!==view.agentQueue?.count) return false;
      // An IDE session may use the transcript UUID instead of the tab key.
      if (!this.info.agentWindow) {
        const current=(await this.snapshot(f)).view;
        return current.session===view.session && current.revision===view.revision;
      }
      const tab=f.tabs.find(t=>t.selected);
      return !!tab && this.sessionKey(tab.key)===view.session;
    };
    const frame=await this.inspect();
    if (!await matches(frame) || this.closed || this.pending || this.archive) throw new Error(stale);
    const next=await this.call("queue",frame.stamp,view.agentQueue.count);
    if (!await matches(next) || this.closed || this.pending || this.archive) throw new Error(stale);
    return this.nativeQueue(next)!;
  }

  private async snapshot(f:CursorFrame):Promise<{view:View; turn?:Transcript}> {
    // Some UIA versions also surface the synthetic row. It is neither a
    // new human prompt nor evidence that the user switched conversations.
    if (isCursorBackgroundNotice(f.prompt)) f={...f,prompt:"",messageKey:""};
    this.rememberTabs(f);
    const target=this.info.target;
    const base:View={target,session:"",title:clean(f.tab||this.info.title),revision:f.stamp,prompt:"",text:"",
      question:"",choices:[],stop:false,busy:false,submit:false};
    if (this.archive) {
      const row=(await this.history.list()).find(r=>r.id===this.archive);
      if (row) {
        const turn=await this.history.read(row);
        return {view:{...base,session:row.id,title:row.title,readOnly:true,prompt:turn.prompt,text:turn.text,
          turnId:turn.turnId ?? "", startedAt:turn.startedAt ?? 0, finishedAt:turn.finishedAt ?? 0,
          revision:sha(row.id+f.stamp+turn.at),questionHint:"历史记录仅供查看。点「会话」可返回当前窗口。"}};
      }
      this.archive="";
    }
    if (f.minimized || !f.available) return {view:{ ...base,readOnly:true,minimized:f.minimized,
      questionHint:f.minimized?"Cursor 已最小化，还原窗口后即可继续同步。":f.hint }};
    // InspectAgents uses the prompt as the title when tabs are absent.
    // Never turn that label into a new routing key for an existing editor.
    if (this.info.agentWindow && !f.tabs.length && this.selectedEditor && this.selectedEditor===f.editorKey)
      return {view:{...base,readOnly:true}};
    const queue=this.nativeQueue(f);
    if (queue) base.agentQueue=queue;
    const match=await this.match(f);
    const tab=f.tabs.find(t=>t.selected);
    // Preserve the live Agents tab key used by paired phones and persisted queues.
    const session=(!this.agents && match?.record.id) || (tab && this.sessionKey(tab.key)) || sha(target+f.tab);
    if (tab) {
      base.pickerKey=this.sessionKey(tab.key);
      if (this.info.agentWindow && !this.aliases.has(tab.key) && activeTab(f))
        this.unboundTabs.set(tab.key,activeTab(f));
    }
    const turn=match && this.withProgress(session, match.turn);
    const staleUI=match && "staleUI" in match && match.staleUI;
    const prompt=clean((!staleUI && f.prompt)||turn?.prompt||"").slice(0,16000);
    const live=staleUI ? "" : clean(f.text);
    let text=turn?.text || (this.agents && turn && !f.prompt ? "" : live);
    if (live && text && !text.endsWith(live)) {
      if (live.startsWith(text)) text=live;
      else if (turn?.stepsOnly && f.prompt) text += "\n\n" + live;
    }
    if (this.info.agentWindow && f.reviewKey && /^[a-f0-9]{64}$/.test(f.reviewKey) && f.messageKey &&
        !f.question && !f.formState && !f.minimized && !turn) {
      return { view:{...base, session, prompt, title:base.title, tabKey:activeTab(f), busy:true, cursorApproval:true,
        question:"Cursor 终端命令待审批。", turnId:sha(JSON.stringify([target,f.tabId,f.messageKey])),
        revision:sha(JSON.stringify(["agents",session,f.messageKey,f.reviewKey]))} };
    }
    const question=clean(f.question);
    const choices=f.choices.map(clean);
    // Don't publish the same structured prompt a second time in the transcript.
    if (question) {
      for (const mirror of [[question,...choices].join("\n"),question]) {
        if(text.endsWith(mirror))text=text.slice(0,-mirror.length).trimEnd();
      }
    }
    const selected=f.selected;
    // Native selection and custom input are already part of the frame stamp.
    const revision=sha(JSON.stringify(this.agents && match
      ? [target,f.stamp,session,turn?.turnId,match.record.id]
      : [target,f.stamp,session,turn?.turnId]));
    const view:View={...base,session,revision,tabKey:activeTab(f),prompt,text:text.slice(-120000),question,choices,selected,
      turnId:turn?.turnId ?? "", startedAt:turn?.startedAt ?? 0, finishedAt:turn?.finishedAt ?? 0,
      busy:f.busy,stop:f.stop,failed:!!turn?.failed,stopped:!!turn?.stopped,submit:f.submit,freeform:f.freeform,questionHint:f.hint};
    if (question && (question!==f.question || choices.some((c,i)=>c!==f.choices[i]))) {
      Object.assign(view,{question:"",choices:[],submit:false,freeform:false,questionHint:"提问含有敏感信息，请在电脑上操作。"});
    } else if (question) {
      if(f.customAnswered?.length)view.customAnswered=f.customAnswered;
      if(f.freeformGroups){
        view.freeformGroups=f.freeformGroups;
        if(f.freeformGroup && f.freeform)view.freeformGroup=f.freeformGroup;
      }
    }
    if (!question && !staleUI && !turn?.ended && !f.reviewKey && !f.formState) {
      if (f.thinking && f.busy) view.agentPhase="thinking";
      // A periodic refresh can interleave with the send watcher. Only reuse
      // an observed hook on the exact same verified window and chat row.
      else if (this.hookView?.session===session && this.hookView.revision===revision) {
        if (this.hookView.hooks.active) view.busy=true;
        const phase=this.hookView.hooks.displayPhase;
        if (phase) view.agentPhase=phase;
      }
    }
    // Only structural counts and fixed parser states, never questions or answers.
    const formState = (f.formState || "") + (question && !view.question ? " filtered" : "");
    if (formState !== this.formState) {
      this.formState = formState;
      if (formState) logger.info("Cursor form %s", formState);
    }
    return turn?{view,turn}:{view};
  }

  get project() { return this.history.project; }

  async view() {return (await this.snapshot(await this.inspect())).view;}

  async resync() {
    if (this.closed || this.pending) throw new Error("Cursor 正在切换或提交操作，请稍后重试。");
    // Preserve the tab and any in-flight send. A manual read is never a click.
    await this.ongoing?.catch(()=>undefined);
    if (this.closed || this.pending) throw new Error(stale);
    this.history.invalidate();
    this.sidebarUntil=0;
    this.agents?.invalidate?.();
    this.lastCheck.clear();
    if (!this.tracking) this.agentRow = undefined;
    return this.view();
  }

  // The browser supplies neither a command nor a UI selector. At each stage
  // match the active native tab, transcript, pending call and visible buttons.
  async reviewTerminal(task: Task, action: "inspect" | "allowOnce" | "deny",
    guard: (digest:string, key:string, commit:boolean) => void) {
    if (this.pending) throw new Error("正在核对审批，请稍候。");
    const staleReview = "审批已变化，请重新核对。";
    const unsupported = "未匹配到当前审批的完整命令和按钮，请在 Cursor 核对。";
    if (this.closed || this.archive || this.info.target !== task.target || !task.turnId) throw new Error(staleReview);
    this.pending = true;
    try {
      const frame = await this.call("read");
      const {view,turn} = await this.snapshot(frame);
      if (this.info.agentWindow) {
        if (this.closed || !frame.reviewKey || !view.cursorApproval || view.revision !== task.revision ||
            view.session !== task.session || view.turnId !== task.turnId) throw new Error(staleReview);
        const key = frame.reviewKey;
        const inspect = await this.call("review",frame.stamp,undefined,undefined,undefined,{action:"inspect",commandHash:"",key});
        const command = inspect.agentCommand;
        if (inspect.reviewKey !== key || !command || command.length > 16000 || this.closed) throw new Error(unsupported);
        const digest = sha(command);
        const details = phoneReview({command,cwd:"Cursor Agents 未提供工作目录",digest});
        if (!details || command !== details.command) throw new Error("命令包含敏感信息或无法完整显示，请在 Cursor 核对。");
        guard(digest,key,false);
        if (action !== "inspect") await this.call("review",frame.stamp,undefined,undefined,undefined,
          {action,commandHash:digest,key}, () => { if(this.closed) throw new Error(staleReview); guard(digest,key,true); });
        return details;
      }
      if (!task.cursorProject || task.cursorProject !== this.project || !turn || this.closed || !activeTab(frame) || frame.formState || view.question || view.readOnly ||
          !frame.available || view.session !== task.session || view.turnId !== task.turnId) throw new Error(staleReview);
      const details = cursorReviewDetails(task, turn);
      if (!details) throw new Error("当前审批不支持手机处理，请在 Cursor 核对。");
      const preview = phoneReview(details);
      if (!preview) throw new Error("命令包含敏感信息或无法完整显示，请在 Cursor 核对。");
      const commandHash = sha(details.command.replace(/\r\n/g,"\n"));
      const native = await this.call("review",frame.stamp,undefined,undefined,undefined,
        {action:"inspect",commandHash,key:""}).catch(() => undefined);
      const key = native?.reviewKey;
      if (!key || !/^[a-f0-9]{64}$/.test(key)) throw new Error(unsupported);
      const verify = (commit: boolean) => {
        if (this.closed || cursorReviewDetails(task,turn)?.digest !== details.digest) throw new Error(staleReview);
        guard(details.digest,key,commit);
      };
      verify(false);
      if (action !== "inspect") {
        // The helper is serialized across windows. Recheck authorization
        // and consume the receipt at the front of that queue, just before I/O.
        await this.call("review",frame.stamp,undefined,undefined,undefined,{action,commandHash,key},() => verify(true));
      }
      return preview;
    } finally { this.pending=false; }
  }

  private async boundRow(session: string) {
    if (!this.agents) return (await this.history.list()).find(r => r.id === session);
    const bound = this.agentRow;
    if (!bound || bound.session !== session) return;
    const row = await this.agents.find(bound.row.title,undefined,
      rows=>this.chooseReceipt(rows,session,bound.row.title)).catch(()=>undefined);
    if (row?.id === bound.row.id && row.file === bound.row.file && this.agentRow === bound) return row;
  }

  private readonly lastCheck = new Map<string,number>();

  async reconcileReceipt(task: Task, view: View) {
    if (!task.startedAt || !view.turnId || this.closed || this.pending || this.tracking) return;
    const key = JSON.stringify([task.id, view.session, view.turnId, view.revision, view.text.length]);
    if (Date.now()-(this.lastCheck.get(key) ?? 0) < (task.provisional ? 8000 : 30000)) return;
    if (this.lastCheck.size >= 256) this.lastCheck.delete(this.lastCheck.keys().next().value!);
    this.lastCheck.set(key,Date.now());
    const row = await this.boundRow(view.session);
    if (!row || row.time < task.startedAt) return;
    const proof = task.turnId && this.receiptBinding?.(task.id,task.turnId);
    if (task.status==="interrupted" && (!proof || !this.agents || task.detached)) return;
    if (proof && proof !== sha(JSON.stringify([row.id,row.file]))) return;
    const history = await this.history.receiptHistory(row,task.startedAt);
    if (task.turnId && history.next && !history.turns.some(t=>t.turnId === task.turnId)) {
      const match = await this.history.findTurn(row,task.turnId);
      if (match) history.turns.push(match);
    }
    if (task.status==="interrupted" && !history.turns.find(t=>t.turnId===task.turnId)?.ended &&
        Date.now()-row.time<15000) return;
    if (!this.closed && !this.pending && !this.tracking && (!this.agents ||
        (this.agentRow?.row.id === row.id && this.agentRow.session === view.session)))
      return recoverAgentsTask(task, view, history);
  }

  async historyPage(session: string, cursor: string) {
    const row = await this.boundRow(session);
    if (!row) return;
    const page = await this.history.page(row,cursor);
    if (!this.agents || (this.agentRow?.row.id === row.id && this.agentRow.session === session)) return page;
  }

  async archived(session: string): Promise<View | undefined> {
    const row = (await this.history.list()).find(r => r.id === session);
    if (!row) return;
    const turn = await this.history.read(row);
    return {target:this.info.target,session,title:row.title,readOnly:true,prompt:turn.prompt,text:turn.text,
      turnId:turn.turnId ?? "", startedAt:turn.startedAt ?? 0, finishedAt:turn.finishedAt ?? 0,
      revision:sha(row.id + turn.at),questionHint:"历史记录仅供查看。点「会话」可返回当前窗口。",
      busy:false,stop:false,submit:false,question:"",choices:[]};
  }

  private async sessionFrame(preview?:SidebarPreview):Promise<Pick<CursorFrame,"tabs"|"available"|"minimized"|"sidebar"|"sidebarIncomplete">> {
    if (!this.info.agentWindow || this.closed) return this.inspect();
    // A recent poll already knows which tab is selected. The cache is for
    // the picker only. Every click still uses a fresh stamp and native row.
    if (Date.now()<this.sidebarUntil) {
      if (this.recentTabs && Date.now()-this.recentTabs.at<4000)
        return {tabs:this.recentTabs.tabs,available:true,minimized:false};
      const frame=await this.inspect();
      this.rememberTabs(frame);
      return frame;
    }
    if (this.tracking || this.pending) return {...await this.inspect(),sidebarIncomplete:true};
    // Only an explicit picker request may enumerate folded projects.
    this.listing ??= this.call("sessions",undefined,undefined,undefined,undefined,undefined,undefined,preview)
      .finally(()=>{this.listing=undefined;});
    const frame=await this.listing;
    this.rememberTabs(frame);
    const complete=frame.available && !frame.minimized && !frame.busy && !frame.question && !frame.formState &&
      !frame.reviewKey && !frame.sidebarIncomplete && !!frame.sidebar;
    this.sidebarUntil=complete && frame.sidebar?.length ? Date.now()+120000 : 0;
    return {...frame,sidebarIncomplete:!complete};
  }

  private pickerRows(f:Pick<CursorFrame,"tabs"|"minimized"|"sidebar"|"sidebarIncomplete">) {
    const project=this.info.agentWindow ? "Cursor Agents" : this.history.project;
    if (this.info.agentWindow && !f.minimized) {
      // Missing sections are not deletions. Merge by native project/chat key,
      // never by title. A complete enumeration may retire cached rows.
      const known=Array.from(this.sidebar.values());
      const rows=f.sidebarIncomplete
        ? [...new Map([...known,...(f.sidebar ?? [])].map(row=>[row.key,row])).values()]
        : f.sidebar ?? known;
      // Use the same deterministic project/row key whether or not Cursor
      // already has a tab open when Courier starts.
      this.sidebar.clear();
      for (const row of rows) this.sidebar.set(this.sidebarKey(row),row);
    }
    const tabs=f.tabs.map(t=>({key:this.sessionKey(t.key),selected:!this.archive&&t.selected,title:clean(t.title),project:"已打开 · "+project}));
    if (this.info.agentWindow && !f.minimized) {
      const byKey=new Map(tabs.map(tab=>[tab.key,tab]));
      for (const [key,row] of this.sidebar) {
        const opened=byKey.get(key);
        if (opened) opened.project="已打开 · "+clean(row.project);
        else tabs.push({key,title:clean(row.title),project:clean(row.project),selected:false});
      }
    }
    if (!tabs.some(t=>t.selected)) tabs.unshift({key:"live",title:"返回当前 Cursor 窗口",project,selected:!this.archive});
    return tabs;
  }

  // Direct lookups never click. switch() still checks the fresh window stamp,
  // the exact project/row or tab key and the post-click selected tab.
  async locateSession(key:string) {
    if (this.sidebar.has(key) || this.recentTabs?.tabs.some(t=>this.sessionKey(t.key)===key)) return;
    if (!(await this.sessions(undefined,true)).some(row=>row.key===key)) throw new Error(stale);
  }

  async sessions(preview?:(rows:(AgentChat & {selected:boolean})[])=>void, refresh = false) {
    return (await this.sessionList(preview,refresh)).rows;
  }

  async sessionList(preview?:(rows:(AgentChat & {selected:boolean})[])=>void, refresh = false) {
    if (refresh) this.sidebarUntil = 0;
    const first:SidebarPreview | undefined = preview && !this.sidebar.size ? ({tabs,sidebar})=>{
      const rows=sidebar;
      if (!this.closed && rows.length) preview(this.pickerRows({tabs,minimized:false,sidebar:rows,sidebarIncomplete:true}));
    } : undefined;
    const frame=await this.sessionFrame(first);
    const tabs=this.pickerRows(frame);
    if (this.info.agentWindow) {
      for (const row of this.sidebar.values()) this.indexedRows.add(sha(row.key));
      return {rows:tabs,incomplete:!!frame.sidebarIncomplete || frame.minimized || !frame.available};
    }
    const project=this.history.project;
    const history=await this.history.list(true).catch(()=>undefined);
    if (history) this.historyRows=history;
    return {rows:tabs.concat(this.historyRows.map(r=>({key:"history:"+r.id,title:r.title,project:"历史记录 · "+project,selected:this.archive===r.id}))),
      incomplete:!history || frame.minimized || !frame.available};
  }

  private async exclusive<T>(revision:string, action:(frame:CursorFrame,v:View,turn?:Transcript)=>Promise<T>) {
    if(this.pending)throw new Error("正在操作 Cursor，请勿重复点击。");
    this.pending=true;
    try {
      const frame=await this.call("read");
      const {view,turn}=await this.snapshot(frame);
      if (revision!==view.revision) throw new Error(stale);
      return await action(frame,view,turn);
    } finally { this.pending=false; }
  }

  async switch(revision:string,key?:string, publish?:(view:View)=>void) {
    return this.exclusive(revision,async (f)=>{
      if (key?.startsWith("history:")) {
        const record=(await this.history.list()).find(r=>"history:"+r.id===key);
        if (!record)throw new Error(stale);
        this.archive=record.id;
        return "已打开只读记录。";
      }
      if(key==="live"){this.archive="";return "已返回当前窗口。";}
      if(f.busy||f.minimized)throw new Error("请先完成当前任务。");
      let after=f;
      if(!key){
        after=await this.call("new",f.stamp);
        this.sidebarUntil=0;
        if(after.stamp===f.stamp)throw new Error("未确认新对话已打开，请检查 Cursor。");
      }else{
        const index=f.tabs.findIndex(t=>this.sessionKey(t.key)===key);
        if(index<0) {
          const row=this.sidebar.get(key);
          if(!this.info.agentWindow || !row || !f.available || f.question || f.formState || f.reviewKey || this.tracking) throw new Error(stale);
          // The phone can choose only a key from the enumerated window. The
          // helper rechecks the project and unique trigger before clicking.
          try {
            after=await this.call("switch",f.stamp,-1,row.key);
            const selected=after.tabs.filter(t=>t.selected);
            const exact=after.activeChatKey===row.key;
            const ambiguous=[...this.sidebar.values()].some(other=>other.key!==row.key && other.title===row.title);
            const changed=after.stamp!==f.stamp && activeTab(after)!==activeTab(f);
            // A same-title transition or a no-op needs positive project evidence.
            if(!after.available || after.minimized || selected.length!==1 || selected[0]!.title!==row.title ||
               after.tab!==row.title || !activeTab(after) ||
               (!exact && (!!after.activeChatKey || !changed || ambiguous || f.tab===row.title)))
              throw new Error("未能确认 Cursor Agents 已切换，请刷新会话列表。");
            this.bindTab(selected[0]!.key,activeTab(after),key,sha(row.key));
            this.agentRow=undefined;
          } catch(error) {
            this.sidebarUntil=0;
            throw error;
          }
        }else if(!f.tabs[index]!.selected) {
          after=await this.call("switch",f.stamp,index,f.tabs[index]!.key);
          this.rememberTabs(after);
          if(!after.tabs.some(t=>t.selected&&this.sessionKey(t.key)===key))throw new Error("无法确认标签是否已切换，请检查 Cursor 窗口。");
        }
      }
      this.archive="";
      if (!publish) this.rememberTabs(after);
      // Reuse the verified post-click frame without waiting for another UIA
      // read or the next poll. Bind the tab alias before reading its history.
      if (publish) {
        const {view}=await this.snapshot(after);
        if (this.closed || view.minimized || view.readOnly ||
            (key ? (view.pickerKey ?? view.session)!==key : !!(view.prompt || view.text || view.busy))) throw new Error(stale);
        publish(view);
      }
      return key?"已切换 Cursor 标签。":"已请求 Cursor 新建对话。";
    });
  }

  async control(revision:string,index:number,reply?:string,group?:number) {
    return this.exclusive(revision,async (f,v)=>{
      if(group!==undefined && (index!==-3 || !v.freeformGroups?.includes(group)))throw new Error(stale);
      if(v.minimized && index===-5) {await this.call("restore",f.stamp);return "已请求还原 Cursor。";}
      if(v.readOnly)throw new Error(stale);
      if(index===-1 && v.stop) {
        const after=await this.call("stop",f.stamp);
        if(after.stop || !after.available || after.minimized) throw new Error("未确认任务已停止，请核对 Cursor。");
        this.tracking?.abort();
        return "任务已停止。";
      }
      if(!v.question)throw new Error(stale);
      const sameTab=(after:CursorFrame)=>after.available && !after.minimized &&
        !!activeTab(f) && activeTab(f)===activeTab(after);
      if(!activeTab(f))throw new Error(stale);
      if(index===-2 && v.submit) {
        if(!f.customAnswered?.length&&!f.selected.length)throw new Error("请先选择一项或填写其他答案。");
        const after=await this.call("submit",f.stamp);
        if(!sameTab(after) || after.stamp===f.stamp || after.question===f.question ||
            (!after.question && after.formState))
          throw new Error("尚未确认 Cursor 已继续，请核对当前提问。");
        return "选择已提交给 Cursor。";
      }
      if (index===-3) {
        // Resolve a legacy unscoped answer against the exact revision shown on
        // that phone. No shared "current input" state between paired devices.
        const slot=group??(v.freeform?(v.freeformGroups?v.freeformGroup:1):undefined);
        const text=reply?.trim();
        if(!slot || (v.freeformGroups&&!v.freeformGroups.includes(slot)))throw new Error(stale);
        if(!text || text.length>16000 || !TextSecurityGuard.evaluatePrompt(text).allowed)
          throw new Error("回答为空、过长或已被安全策略拦截。");
        const after=await this.call("reply",f.stamp,slot,text);
        if(!sameTab(after) || after.stamp===f.stamp || after.question!==f.question ||
            JSON.stringify(f.choices)!==JSON.stringify(after.choices) || !after.customAnswered?.includes(slot))
          throw new Error("未确认 Cursor 收到本题的自定义答案，请刷新后核对。");
        return after.submit?"已填写，请核对后点「提交选择」。":"已填写，请继续回答。";
      }
      if (!(index>=0 && index<v.choices.length))throw new Error(stale);
      const after=await this.call("choose",f.stamp,index);
      if (!sameTab(after)) throw new Error(stale);
      if (after.question===f.question) {
        if (JSON.stringify(f.choices)!==JSON.stringify(after.choices)) throw new Error(stale);
        if (index>=0 && !after.selected.includes(index) && !f.selected.includes(index))
          throw new Error("Cursor 未确认选中该项，请刷新后核对。");
      } else if (after.formState && !after.question) throw new Error(stale);
      return after.question===f.question && after.submit?"请核对后点「提交选择」。":"已操作 Cursor 选项。";
    });
  }

  private async waitForInput(view:View, stamp:string, options:CursorSendOptions) {
    const { signal, waitForDesktop } = options;
    if (!signal || !waitForDesktop) throw new CursorDesktopRequired("消息尚未发送到 Cursor。请解锁电脑或重连远程桌面后再试。");
    const check = () => {
      if (signal.aborted || this.closed || !waitForDesktop())
        throw new CursorNotSubmitted("已取消等待，Cursor 未发送。");
    };
    for (;;) {
      check();
      await delay(2000, undefined, { signal });
      check();
      const frame = await this.inspect();
      if (frame.keyboardAvailable === false && frame.stamp === stamp && frame.available && !frame.minimized &&
          !frame.busy && !frame.question && activeTab(frame) === view.tabKey) continue;
      const now = (await this.snapshot(frame)).view;
      check();
      requireClearQueue(now);
      if (!frame.keyboardAvailable || now.readOnly || now.busy || now.question ||
          now.session !== view.session || now.tabKey !== view.tabKey || now.revision !== view.revision)
        throw new CursorNotSubmitted("等待期间 Cursor 会话已变化，消息未发送。");
      return;
    }
  }

  async send(revision:string,prompt:string,options:CursorSendOptions,onSelected?:(id:string,title:string)=>void):Promise<BridgeResponse> {
    const tracking=new AbortController();
    let start=Date.now();
    const before=await this.exclusive(revision,async (f,v,turn)=>{
      const identity=activeTab(f);
      if(this.tracking||v.busy||v.question||v.readOnly||!identity)throw new Error(stale);
      requireClearQueue(v);
      // Early cancellation can put our own task back into the editor. The UIA
      // tab key may have been replaced by a transcript ID after the stop.
      const last=this.lastTask?.();
      const tab=f.tabs.find(t=>t.selected);
      const stopped=last?.status==="stopped" && last.target===v.target && last.title===v.title &&
        tab && (last.session===tab.key || last.session===v.session) &&
        start>=last.at && start-last.at<600000 ? last.prompt : undefined;
      options.signal?.throwIfAborted();
      // A blank Agents composer has no tab yet. Remember the actual input
      // and the message element returned by the click, not just its text.
      const firstEditor = this.info.agentWindow && !f.tabs.length && !f.prompt && !f.text ? f.editorKey : undefined;
      options.onSubmitting?.();
      let sent: CursorFrame;
      try {
        sent = await this.call("send",f.stamp,undefined,prompt,stopped);
      } catch (error) {
        // Never retry a click, a partial keyboard write, or a lost UIA response.
        if (!(error instanceof CursorDesktopRequired)) throw error;
        await this.waitForInput(v, f.stamp, options);
        options.signal?.throwIfAborted();
        start = Date.now();
        options.onSubmitting?.();
        sent = await this.call("send", f.stamp, undefined, prompt,
          stopped && last && start-last.at < 600000 ? stopped : undefined);
      }
      if (sent.sendTiming) logger.info({ ...sent.sendTiming, pendingDraft:!!sent.pendingDraft }, "Cursor 发送控件耗时");
      delete this.expected;
      if (this.agents && turn?.turnId && this.agentRow?.tab===identity) {
        const row=this.agentRow.row;
        this.expected={ tab:identity,record:sha(JSON.stringify([row.id,row.file])),prior:turn.turnId,
          priorPrompt:v.prompt,prompt:clean(prompt),since:start,previousRow:f.messageKey };
      }
      this.tracking=tracking;
      return { view:v, postClick:sent, tab:identity, transcript:turn, messageKey:f.messageKey,
        recordId:turn && this.agentRow?.tab === identity ? this.agentRow.row.id : undefined,
        firstChat:firstEditor ? { editor:firstEditor, receipt:same(sent.prompt,prompt) ? sent.messageKey : undefined } : undefined };
    });
    const hooks = this.info.agentWindow ? new CursorHooks(start) : undefined;
    try {
      if (before.recordId) hooks?.listen(before.recordId);
      const signal = options.signal ? AbortSignal.any([options.signal, tracking.signal]) : tracking.signal;
      return await this.followCursor(signal,start,before,clean(prompt),options,hooks,onSelected);
    } finally {
      delete this.hookView;
      hooks?.close();
      // Keep only a proven turn while UIA catches up after a fast disk receipt.
      if (!this.expected?.accepted) delete this.expected;
      this.tracking=undefined;
    }
  }

  private async followCursor(signal:AbortSignal,start:number,origin:CursorOrigin,prompt:string,options:CursorSendOptions,
    hooks:CursorHooks|undefined, onSelected?: (id:string,title:string)=>void):Promise<BridgeResponse> {
    const before=origin.view;
    let seen=false, previous="", lastDisplay="", stable=0, misses=0;
    let emptySince: number | undefined;
    let endedSeen = false;
    const agents = !!this.info.agentWindow;
    const pendingDraft = agents && origin.postClick.pendingDraft;
    const confirmUntil = agents ? Date.now() + (pendingDraft ? 18000 : 30000) : start + 14000;
    const checkTimeout = () => {
      if (Date.now() < confirmUntil) return;
      if (pendingDraft) throw new CursorNotSubmitted(draftNotices[1]);
      throw new Error("尚未确认 Cursor 已接收，请先在电脑检查，避免重复发送。");
    };
    let session=origin.transcript ? before.session : undefined;
    let turnId: string | undefined;
    let pinnedTab=origin.tab, reportedSession=before.session, reportedTitle=before.title;
    let first=origin.firstChat;
    let recordId=origin.recordId;
    let lastProgress = Date.now();
    const progress = async (display: string, hasBody: boolean) => {
      if (hasBody) previous=display;
      const text = display.trim() ? display : previous || awaitingReply("Cursor");
      if (text === lastDisplay) return;
      lastDisplay=text;
      lastProgress=Date.now();
      stable=0;
      await options.onProgress?.({phase:"working", text:display.trim() ? "Cursor 正在处理" : text, display:text});
    };
    const finish = (turn?: Transcript): BridgeResponse | undefined => {
      const id=turnId ?? "";
      if (turn?.stopped) return {text:previous || "任务已停止。",metadata:{turnId:id,status:"delivered",stopped:true}};
      if (turn?.failed) return {text:previous || "Cursor 已接收，但执行失败。",metadata:{turnId:id,status:"failed"}};
      // A missing Stop control does not mean an Agents turn is finished.
      // Do not start the empty-reply grace period on a live transcript, or
      // settle a progress paragraph while a later tool is still executing.
      if (agents && !turn?.ended && (!previous || turn?.stepsOnly || turn?.pendingTool || hooks?.active)) {
        // A quiet, bound turn can move to the read-only watcher without
        // keeping the entire Agents window reserved.
        if (Date.now()-lastProgress>=90000) {
          return {text:missingReply("Cursor",false),metadata:{turnId:id,status:"interrupted"}};
        }
        stable=0;
        emptySince=undefined;
        return;
      }
      if (previous) {
        if (turn?.ended || ++stable>=5) return {text:previous,metadata:{turnId:id,status:"delivered",
          provisional:!turn?.ended}};
        return;
      }
      // An empty final frame can arrive before the transcript or markdown.
      // Keep reading the same turn. A busy frame or a question resets this timer.
      if (turn?.ended && !endedSeen) {
        endedSeen=true;
        emptySince=undefined;
      }
      emptySince ??= Date.now();
      if (Date.now()-emptySince >= replyGraceMs)
        return {text:missingReply("Cursor", endedSeen),metadata:{turnId:id,status:"interrupted",noReply:endedSeen || !id}};
    };
    // 'send' already inspected the window after Invoke. Run this frame through
    // exactly the same tab, transcript and receipt checks as subsequent reads.
    let unreadableSince: number | undefined;
    let postClick: CursorFrame | undefined = origin.postClick;
    const probes = [80, 160, 320, 640];
    while(!this.closed) {
      const initial=postClick;
      postClick=undefined;
      if (!initial) {
        try {
          const ms=seen ? 1000 : probes.shift() ?? 1000;
          if (hooks) await hooks.wait(ms,signal);
          else await delay(ms,undefined,{signal});
        } catch (error) {
          if (!signal.aborted) throw error;
        }
      }
      if (signal.aborted || this.closed) break;
      if (this.pending) continue;
      const frame=initial ?? await this.inspect();
      const snapshotView=await this.snapshot(frame);
      const view=snapshotView.view;
      let turn=snapshotView.turn;
      // Stop can restore the previous prompt while a read is still in flight.
      // Let the control finish before deciding that the user switched chats.
      if (signal.aborted || this.closed) break;
      if (this.pending) continue;
      // A newer turn can replace the visible one between polls. Resolve the
      // pinned turn before handing tracking back to the background monitor.
      const tab=activeTab(frame);
      const displaced = tab === pinnedTab && view.session === session && turnId && turn?.turnId && turnId !== turn.turnId;
      if (view.minimized || displaced) {
        if (session && turnId) {
          const row = await this.boundRow(session).catch(() => undefined);
          const current = row && await this.history.read(row).catch(() => undefined);
          let snapshot = current?.turnId===turnId ? current :
            row && await this.history.findTurn(row,turnId).catch(() => undefined);
          if (snapshot?.turnId === turnId) {
            const latest=current === snapshot;
            if (row && hooks && latest && snapshot.prompt===prompt) snapshot=await hooks.apply(row.id,snapshot);
            if (latest && options.waitingForApproval?.(session,snapshot,false)) {
              lastProgress=Date.now();
              stable=0;emptySince=undefined;continue;
            }
            const live = latest ? this.withProgress(session, snapshot) : snapshot;
            await progress(live.text, !!live.text.trim() && !live.stepsOnly);
            if (snapshot.ended) {
              const result=finish(snapshot);
              if (result) return result;
              continue;
            }
            emptySince=undefined;
          }
        }
        if (view.minimized) {
          if (!seen) checkTimeout();
          continue;
        }
      }
      if (agents && view.readOnly && !view.session) {
        // The editor's ID is not a new tab. Wait briefly for a real tab
        // before comparing identities, without ever retrying the click.
        unreadableSince ??= Date.now();
        if (!seen) checkTimeout();
        if (Date.now()-unreadableSince < 5000) continue;
        break;
      }
      unreadableSince=undefined;
      // Verify the original tab before accepting even the first progress event.
      // A repeated prompt ("继续") is not an identity.
      if (tab && tab!==pinnedTab) {
        // Only the initial empty-to-first-tab transition may change identity.
        // An existing tab switch, even to another identical prompt, ends tracking.
        // The new tab can appear a frame before its first message row.
        if (first && !first.receipt && frame.tabs.length===1 && frame.tabs[0]?.selected &&
            frame.editorKey===first.editor && !frame.messageKey && !frame.prompt && Date.now()<confirmUntil) continue;
        if (!first || frame.tabs.length!==1 || !frame.tabs[0]?.selected || !frame.messageKey ||
            view.readOnly || !same(view.prompt,prompt) ||
            (first.receipt ? frame.messageKey!==first.receipt : frame.editorKey!==first.editor)) break;
        pinnedTab=tab;
        first=undefined;
      }
      if (turn && this.agents) {
        const bound = this.agentRow;
        if (!bound || bound.tab !== tab || (recordId && bound.row.id !== recordId)) break;
        recordId = bound.row.id;
        // A late index lookup can uncover a previous identical prompt. Neither
        // a missing UIA prompt nor its re-render is evidence of a new turn.
        if (!seen && !origin.transcript && (turn.at < start || (turn.startedAt && turn.startedAt < start-60000))) {
          checkTimeout();
          continue;
        }
      }
      if (turn && session && view.session!==session && !(this.agents && recordId && tab===pinnedTab)) break;
      if (turnId && turn?.turnId && turnId!==turn.turnId) break;
      const oldTurn = !!turn?.turnId && turn.turnId===origin.transcript?.turnId;
      const matches=tab===pinnedTab && !view.readOnly && !oldTurn && same(view.prompt,prompt);
      const newMessage=!!frame.prompt && !!frame.messageKey && frame.messageKey!==origin.messageKey;
      const newTurn=!!turn?.turnId && (turn.at>=start || (!!recordId && !!origin.transcript && !oldTurn));
      // An old answer can still grow while the same prompt is being sent.
      // Neither a busy flag nor changed assistant text identifies a new message.
      const changedRow=!!frame.prompt && !same(frame.prompt,before.prompt);
      if(!seen && matches && (newTurn || (pendingDraft ? newMessage && changedRow : newMessage || changedRow))) {
        seen=true;
        if (agents) logger.info({source:newTurn?"transcript":"window", elapsedMs:Date.now()-start,
          busy:view.busy,hasTurn:!!turnId || !!turn?.turnId},"Cursor Agents 已定位新消息");
      }
      if(!seen) {
        checkTimeout();
        continue;
      }
      if(!matches) {
        stable=0;
        emptySince=undefined;
        if (view.busy && (!view.prompt || oldTurn) && tab===pinnedTab) continue;
        if (++misses>=4) break;
        continue;
      }
      misses=0;
      if (first && frame.messageKey && !first.receipt) first.receipt=frame.messageKey;
      // Agents renames the tab after the first reply. Keep the task under
      // the session key shown in the phone, without releasing the tab lock.
      if (this.info.agentWindow && view.session &&
          (reportedSession!==view.session || reportedTitle!==view.title)) {
        if (turn) session=view.session;
        reportedSession=view.session;
        reportedTitle=view.title;
        onSelected?.(reportedSession,reportedTitle);
      }
      // Promote a UIA-only tab to a transcript once. A temporary history read
      // failure must never rebind this task to another conversation.
      if (turn && !session) {
        session=view.session;
        if(session!==before.session) onSelected?.(session,view.title);
      }
      if (turn?.turnId) {
        turnId=turn.turnId;
        if (this.expected) this.expected.accepted=turnId;
      }
      if (hooks && recordId && (!turn || turn.prompt===prompt)) {
        hooks.listen(recordId);
        const phase=hooks.phase;
        if (turn) turn=await hooks.apply(recordId,turn);
        else if (same(frame.prompt,prompt)) await hooks.refresh(recordId,prompt);
        if (signal.aborted || this.closed) break;
        if (phase!==hooks.phase) {
          lastProgress=Date.now();
          logger.info({phase:hooks.phase,elapsedMs:lastProgress-start},"Cursor Agents Hook 已匹配");
        }
        this.hookView={session:view.session,revision:view.revision,hooks};
        if (hooks.active && !turn?.ended) {
          view.busy=true;
          if (!view.question && !view.cursorApproval && view.agentPhase!=="thinking") {
            const next=hooks.displayPhase;
            if (next) view.agentPhase=next;
            else delete view.agentPhase;
          }
        }
      }
      // A terminal approval can stay open for minutes without the composer
      // reporting busy. Don't mistake a stable frame for a final answer.
      if (turn?.turnId && options.waitingForApproval?.(view.session,turn,!!view.question)) {
        lastProgress=Date.now();
        stable=0;emptySince=undefined;continue;
      }
      this.onView?.(view);
      if(!view.question) {
        const hasBody=!!view.text.trim() && (!turn?.stepsOnly || (same(frame.prompt,prompt) &&
          !!frame.text.trim() && view.text.endsWith(clean(frame.text)) && view.text !== turn.text));
        await progress(view.text,hasBody);
      }
      if (view.busy || view.question) {lastProgress=Date.now();stable=0;emptySince=undefined;continue;}
      // Keep the existing settling window for UIA-only answers.
      if (initial && !turn?.ended && !turn?.failed && !turn?.stopped) continue;
      const result=finish(turn);
      if (result) return result;
    }
    if (options.signal?.aborted) return {text:"已取消等待，任务可能仍在执行。",metadata:{turnId:turnId ?? "",status:"interrupted"}};
    if (signal.aborted) return {text:previous+"\n任务已停止。",metadata:{turnId:turnId ?? "",status:"delivered",stopped:true}};
    const notice=seen ? missingReply("Cursor",endedSeen) : "尚未确认 Cursor 已接收，请先核对原会话，避免重复发送。";
    return {text:[previous,notice].filter(Boolean).join("\n\n"),metadata:{turnId:turnId ?? "",status:"interrupted"}};
  }
}
