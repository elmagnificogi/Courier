import { randomUUID } from "node:crypto";
import { sha, type MobileStore, type Task } from "./store";
import type { View } from "./desktop";
import { TextSecurityGuard } from "../security/TextSecurityGuard";

export interface Pending { id: string; text: string }
export interface Lane {
  target: string; session: string; owner: string; version: string; title: string;
  after: string; turn: string; revision: string; items: Pending[];
  // Persisted before dispatch. A lost reply or crash must not turn a steer into a new task.
  heldSteer?: string;
  steerRequest?: { id: string; turn: string; position: number };
}
export interface Edit {
  op: "add" | "edit" | "up" | "down" | "cancel" | "resume" | "clear" | "skip" | "restore";
  id?: string;
  version: string; item?: string | undefined; text?: string | undefined;
}

export const scopeOf = (target: string, session: string) => JSON.stringify([target, session]);

// An editable entry has not reached an IDE. Only the phone which created
// the lane may edit it. CAS also fences an asynchronous desktop probe.
export class Outbox {
  private lanes = new Map<string, Lane>();
  constructor(private store: MobileStore) {
    for (const row of store.db.prepare("SELECT data FROM outbox").all()) {
      const lane: Lane = JSON.parse(String(row.data));
      // Crash between saving the task receipt and advancing the lane.
      const first = lane.items[0];
      if (first && store.accepted(first.id)) this.started(lane, first.id);
      else this.lanes.set(scopeOf(lane.target, lane.session), lane);
    }
  }
  list() { return [...this.lanes.values()]; }
  get(target: string, session: string) { return this.lanes.get(scopeOf(target, session)); }
  // Keep only the fingerprint and resulting item ID. A receipt survives drain,
  // cancellation, history pruning and a service restart.
  receipt(owner: string, id: string) {
    return this.store.receipt("queue:" + owner + ":" + id);
  }
  private fingerprint(target: string, session: string, text?: string) {
    return sha(JSON.stringify([target, session, text?.trim()]));
  }
  replay(owner: string, request: { id: string; target: string; session: string; text?: string | undefined }) {
    const previous = this.receipt(owner, request.id);
    if (!previous) return false;
    if (!previous.startsWith(this.fingerprint(request.target, request.session, request.text) + ":"))
      throw new Error("排队编号已用于另一条消息。");
    return true;
  }
  private put(lane: Lane, ticket?: string) {
    const scope = scopeOf(lane.target, lane.session);
    if (!lane.items.length) {
      this.store.db.prepare("DELETE FROM outbox WHERE scope=?").run(scope);
      this.lanes.delete(scope);
    } else {
      lane.version = randomUUID();
      const db = this.store.db;
      if (ticket) db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("INSERT OR REPLACE INTO outbox VALUES(?,?)").run(scope, JSON.stringify(lane));
        if (ticket) {
          const item = lane.items.at(-1)!;
          this.store.markReceipt("queue:" + lane.owner + ":" + ticket,
            this.fingerprint(lane.target, lane.session, item.text) + ":" + item.id);
          db.exec("COMMIT");
        }
      } catch (error) {
        if (ticket) db.exec("ROLLBACK");
        throw error;
      }
      this.lanes.set(scope, lane);
    }
  }
  rebind(lane: Lane, owner: string, version: string, dest: View) {
    if (!lane.target.startsWith("cursor:uia-") || !dest.target.startsWith("cursor:uia-") ||
        this.get(lane.target, lane.session) !== lane || lane.version !== version || lane.owner !== owner ||
        this.get(dest.target, dest.session) || lane.heldSteer || !dest.session || dest.busy || dest.readOnly ||
        dest.question || dest.questionHidden || dest.cursorApproval || dest.minimized)
      throw new Error("队列或目标会话已变化，请重新核对。");
    const moved: Lane = { ...lane, target:dest.target, session:dest.session, title:dest.title,
      version:randomUUID(), after:"", turn:dest.turnId ?? "", revision:dest.revision };
    const old = scopeOf(lane.target, lane.session), key = scopeOf(dest.target, dest.session);
    const db = this.store.db;
    // One statement, with a version guard and a unique destination scope.
    const result = db.prepare("UPDATE outbox SET scope=?,data=? WHERE scope=? AND json_extract(data,'$.version')=?")
      .run(key, JSON.stringify(moved), old, version);
    if (!result.changes) throw new Error("队列已更新，请刷新。");
    this.lanes.delete(old);
    this.lanes.set(key,moved);
  }
  revoke(owner: string) {
    for (const lane of this.list()) if (lane.owner === owner) this.put({ ...lane, items: [] });
  }
  started(lane: Lane, id: string) {
    this.put({ ...lane, after: id, turn: "", revision: "", items: lane.items.slice(1) });
  }
  steerItem(owner: string, request: { target: string; session: string; version: string; item: string }) {
    const lane = this.get(request.target, request.session);
    if (!lane || lane.owner !== owner || lane.version !== request.version)
      throw new Error("队列已变化或属于另一台手机，请刷新。");
    if (lane.heldSteer) throw new Error(steerHoldReason(lane));
    const item = lane.items.find(entry => entry.id === request.item);
    if (!item) throw new Error("任务已开始或已移除。");
    return { lane, item };
  }
  holdSteer(lane: Lane, item: Pending, request: NonNullable<Lane["steerRequest"]>) {
    if (lane !== this.get(lane.target, lane.session) || lane.heldSteer || !lane.items.includes(item))
      throw new Error("队列已变化，未追加。");
    const held = { ...lane, heldSteer: item.id, steerRequest: request };
    this.put(held);
    return held;
  }
  finishSteer(held: Lane) {
    if (!held.heldSteer || this.get(held.target, held.session) !== held) return;
    const { heldSteer, ...lane } = held;
    delete lane.steerRequest;
    // Do not advance the anchor: the remaining jobs still follow the same running turn.
    this.put({ ...lane, items: held.items.filter(item => item.id !== heldSteer) });
  }
  change(owner: string, view: Pick<View, "target" | "session" | "title" | "revision" | "turnId" | "readOnly" | "busy" | "question">, edit: Edit, active?: Task) {
    const { target, session } = view;
    if (!session || view.readOnly) throw new Error("请先打开可操作的原会话。");
    if (edit.op === "add" && edit.id && this.replay(owner, {target, session, id:edit.id, text:edit.text})) return;
    const previous = this.get(target, session);
    if ((previous && previous.owner !== owner) || (previous?.version ?? "") !== edit.version)
      throw new Error("队列已变化或属于另一台手机，请刷新。");
    if (edit.op === "restore") {
      if (!previous?.heldSteer || previous.heldSteer !== edit.item) throw new Error("待核对项已变化。");
      const restored = { ...previous };
      delete restored.heldSteer;
      delete restored.steerRequest;
      return this.put(restored);
    }
    if (previous?.heldSteer && edit.op !== "clear" &&
        !(edit.op === "cancel" && edit.item === previous.heldSteer)) throw new Error(steerHoldReason(previous));
    const items = previous?.items.slice() ?? [];
    const index = items.findIndex(item => item.id === edit.item);
    if (edit.op === "add" || edit.op === "edit") {
      const text = edit.text?.trim();
      if (!text || text.length > 16000 || !TextSecurityGuard.evaluatePrompt(text).allowed ||
          TextSecurityGuard.sanitizeOutbound(text) !== text) throw new Error("任务内容为空、过长或含敏感内容，无法保存。");
      if (edit.op === "add") {
        if (items.length >= 20) throw new Error("每个会话最多排队 20 个任务。");
        items.push({ id: randomUUID(), text });
      } else if (index >= 0) items[index] = { id: items[index]!.id, text };
      else throw new Error("任务已开始或已移除。");
    } else if (edit.op === "clear") {
      items.length = 0;
    } else if (edit.op === "skip") {
      if (!previous || index !== 0) throw new Error("队首已变化，请重新核对。");
      items.shift();
    } else if (edit.op === "resume") {
      if (!previous || active || view.busy || view.question) throw new Error("请等待当前任务结束。");
    } else {
      if (index < 0) throw new Error("任务已开始或已移除。");
      const [item] = items.splice(index, 1);
      if (edit.op !== "cancel") items.splice(Math.max(0, index + (edit.op === "up" ? -1 : 1)), 0, item!);
    }
    const anchor = previous && edit.op !== "resume" ? previous : {
      after: active?.id ?? "", turn: view.turnId ?? "", revision: view.busy || view.question ? "" : view.revision
    };
    this.put({ target, session, owner, title: previous?.title ?? view.title, version: "", items,
      after: anchor.after, turn: anchor.turn, revision: anchor.revision }, edit.op === "add" ? edit.id : undefined);
  }
}

export function steerHoldReason(lane: Lane) {
  const index = lane.items.findIndex(item => item.id === lane.heldSteer);
  return `第 ${index + 1} 项追加结果未确认，队列已暂停。请核对原会话，已收到可移除该项，确定未收到可恢复排队。`;
}

// A desktop queue may be non-empty between two turns even when busy=false.
export function requireClearQueue(view: View) {
  if (view.agentQueueUnknown) throw new Error("正在核对原生队列，请稍后重试或加入排队。");
  if (view.agentQueue) throw new Error("原生队列还有待处理的消息，请加入排队。");
}

export function readyForNext(lane: Lane, view: View, previous?: Task) {
  if (lane.heldSteer || view.agentQueueUnknown || view.agentQueue || view.busy || view.question || view.questionHidden || view.readOnly ||
      view.target !== lane.target || view.session !== lane.session) return false;
  if (!lane.after && lane.revision) return lane.revision === view.revision;
  if (view.failed || view.stopped) return false;
  if (!lane.after) return !!lane.turn && lane.turn === view.turnId;
  if (!previous || previous.recoveredReceipt || previous.id !== lane.after || previous.status !== "done" || previous.session !== lane.session ||
      previous.target !== lane.target || previous.at < (view.startedAt ?? 0)) return false;
  if (previous.turnId || view.turnId) return !!previous.turnId && previous.turnId === view.turnId;
  return previous.prompt === view.prompt && !!view.text && previous.text.endsWith(view.text);
}

export function queueReason(lane: Lane, previous?: Task, view?: View): string {
  if (lane.heldSteer) return steerHoldReason(lane);
  if (lane.after) {
    if (!previous) return "上一项记录已过期";
    if (previous.recoveredReceipt) return "已找回上一项回复，请核对队列后点「继续执行」";
    switch (previous.status) {
      case "stopped": return "上一项已停止";
      case "failed": return previous.failure === "unconfirmed" ? "电脑已收上一项，等待同步回执" : "上一项失败";
      case "question": return previous.codexApproval ? "等待电脑上的 Codex 审批" : "等待回答上一项提问";
      case "interrupted": return "上一项跟踪中断";
      case "done": break;
      default: return "等待上一项完成";
    }
  }
  if (!view) return "等待原窗口上线";
  if (view.session !== lane.session) return "当前窗口已切换会话";
  if (view.readOnly) return "原会话当前只读";
  if (view.codexApproval) return "等待电脑上的 Codex 审批";
  if (view.question || view.questionHidden) return "等待回答提问";
  if (view.agentQueueUnknown) return "等待核对 Codex 原生队列";
  if (view.agentQueue) return view.target.startsWith("codex:") ? "等待 Codex 队列处理完毕" : "等待 Cursor 队列处理完毕";
  if (view.busy) return "等待当前任务完成";
  return readyForNext(lane,view,previous) ? "" : "会话已变化，请核对后继续";
}
