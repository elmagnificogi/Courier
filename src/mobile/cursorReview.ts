import { randomBytes } from "node:crypto";
import { z } from "zod";
import { sha, type MobileStore, type Task } from "./store";
import type { NativeCursor } from "./nativeCursor";
import type { View } from "./desktop";

const hex = z.string().regex(/^[a-f0-9]{64}$/);
export const cursorReviewCommand = z.object({
  type:z.literal("cursorReview"), id:z.string().uuid(), target:z.string().regex(/^cursor:uia-[a-zA-Z0-9_-]{1,100}$/),
  session:z.union([z.string().uuid(),hex]), turnId:z.string().min(1).max(256), revision:hex,
  action:z.enum(["inspect","allowOnce","deny"]), confirm:z.literal(true).optional(), challenge:hex.optional()
}).strict();
export const codexReviewCommand = cursorReviewCommand.extend({
  type:z.literal("codexReview"), target:z.literal("codex:local"), session:z.string().min(1).max(256)
});
type ReviewMessage = z.infer<typeof cursorReviewCommand> | z.infer<typeof codexReviewCommand>;
type Challenge = { value:string; binding:string; expires:number };
const stale = "审批已变化，请重新核对。";
const expired = "审批已过期，请重新核对。";
const submitted = "已提交过本次审批，请等待 Cursor 更新。";
const uncertain = "无法确认 Cursor 是否收到操作，请核对原会话，勿重复提交。";
const visibleErrors = new Set([stale, expired, submitted, "此手机未开通 Cursor 审批。", "正在核对审批，请稍候。",
  "命令包含敏感信息或无法完整显示，请在 Cursor 核对。", "未匹配到当前审批的完整命令和按钮，请在 Cursor 核对。",
  "当前审批不支持手机处理，请在 Cursor 核对。"]);

// Per TLS connection, not per device. No command text or decision is stored.
export class CursorReviews {
  private readonly challenges = new WeakMap<object, Challenge>();
  private readonly advertised = new WeakMap<object, boolean>();
  private readonly busy = new Set<string>();
  constructor(private readonly store: MobileStore, private readonly ide: "Cursor" | "Codex" = "Cursor") {}
  private enabled(pin: string) {
    return this.ide === "Cursor" ? this.store.canReviewCursor(pin) : this.store.canReviewCodex(pin);
  }

  // Only a UI hint. Every inspect and final decision still rechecks the database.
  accessChange(channel: object, pin: string) {
    const enabled = this.enabled(pin);
    if (this.advertised.get(channel) === enabled) return;
    this.advertised.set(channel,enabled);
    this.challenges.delete(channel);
    return {type:this.ide === "Cursor" ? "cursorReviewAccess" : "codexReviewAccess", enabled};
  }

  async handle(channel: object, pin: string, msg: ReviewMessage, agent: Pick<NativeCursor,"reviewTerminal">,
    current: () => {view: View; task: Task} | undefined) {
    const codex = this.ide === "Codex";
    if (codex !== (msg.type === "codexReview")) throw new Error(stale);
    const inspect = msg.action === "inspect";
    if (inspect ? msg.confirm || msg.challenge : !msg.confirm || !msg.challenge) throw new Error(stale);
    if (this.busy.has(msg.target)) throw new Error("正在核对审批，请稍候。");
    const prior = this.challenges.get(channel);
    this.challenges.delete(channel);
    const check = () => {
      if (!this.enabled(pin)) throw new Error("此手机未开通 " + this.ide + " 审批。");
      const pair = current();
      const flag = codex ? "codexApproval" : "cursorApproval";
      if (!pair || !pair.view[flag] || pair.view.readOnly || pair.view.minimized || !pair.view.busy ||
          !pair.task[flag] || pair.task.status !== "question" ||
          [pair.view, pair.task].some(x => x.target !== msg.target || x.session !== msg.session ||
            x.turnId !== msg.turnId || x.revision !== msg.revision)) throw new Error(stale);
      if (!inspect && (!prior || prior.expires <= Date.now() || prior.value !== msg.challenge)) throw new Error(expired);
      return pair.task;
    };
    const task = check();
    const receipt = (codex ? "codex-review:" : "cursor-review:") + msg.revision;
    if (this.store.receipt(receipt)) throw new Error(submitted.replace("Cursor",this.ide));
    this.busy.add(msg.target);
    let binding = "", consumed = false;
    try {
      const details = await agent.reviewTerminal(task, msg.action, (digest, key, commit) => {
        if (task !== check()) throw new Error(stale);
        binding = sha(JSON.stringify([pin,task.id,msg.target,msg.session,msg.turnId,msg.revision,digest,key]));
        if (!inspect && binding !== prior?.binding) throw new Error(stale);
        if (commit) {
          // Claim before invoking the native button. A lost response must not
          // allow a second click, even after reconnect, crash or restart.
          if (inspect || !this.store.db.prepare(
            "INSERT OR IGNORE INTO question_receipts(id,state,created) VALUES(?, 'sent', ?)").run(receipt, Date.now()).changes)
            throw new Error(submitted);
          consumed = true;
        }
      });
      const response = { type:codex ? "codexReviewResult" : "cursorReviewResult", id:msg.id };
      if (inspect) {
        if (!binding || check() !== task) throw new Error(stale);
        const value = randomBytes(32).toString("hex");
        this.challenges.set(channel, {value,binding,expires:Date.now()+30000});
        return {...response, challenge:value, command:details.command, cwd:details.cwd};
      }
      if (!consumed) throw new Error(stale);
      return {...response,text:"已向 " + this.ide + (msg.action === "allowOnce" ? " 提交本次允许。" : " 提交跳过本次。")};
    } catch (error) {
      if (consumed) throw new Error(uncertain.replace("Cursor",this.ide));
      throw new Error(error instanceof Error && visibleErrors.has(error.message) ? error.message : stale);
    } finally { this.busy.delete(msg.target); }
  }
}
