import { TextSecurityGuard } from "../security/TextSecurityGuard";
import type { View } from "./desktop";
import { sha, type MobileStore } from "./store";

export type QuestionItem = {
  type: string;
  id: string;
  delivery?: string | null;
  questions?: Array<{ title: string; options: string[] | null; isSecret?: boolean }> | null;
  content?: Array<{ type: string; text?: string }>;
};

export interface AsyncQuestion {
  id: string;
  group: string;
  title: string;
  choices: string[];
}

export interface Answer {
  questionItemId: string;
  question: string;
  answer: string;
}

const open = "<send_user_message_question_reply>";
const close = "</send_user_message_question_reply>";

export function readAnswers(text: string): Answer[] {
  const value = text.trim();
  if (!value.startsWith(open) || !value.endsWith(close)) return [];
  try {
    const rows = JSON.parse(value.slice(open.length, -close.length));
    if (!Array.isArray(rows) || !rows.length || !rows.every(row => typeof row?.questionItemId === "string" &&
        typeof row.question === "string" && typeof row.answer === "string")) return [];
    return rows;
  } catch { return []; }
}

export function encodeAnswers(rows: Answer[]) {
  // Preserve Codex's item IDs and quote all text as JSON, including literal closing tags in user input.
  return open + "\n" + JSON.stringify(rows).replace(/</g, "\\u003c").replace(/>/g, "\\u003e") + "\n" + close;
}

export function itemPrompt(item: QuestionItem) {
  return item.content?.filter(c => c.type === "text").map(c => c.text).join("\n") ?? "";
}

// A free reply is an answer to this question, never a new chat message.
export function validAnswer(answer: string | undefined): answer is string {
  return !!answer?.trim() && answer.length <= 16000 && TextSecurityGuard.evaluatePrompt(answer).allowed &&
    TextSecurityGuard.sanitizeOutbound(answer) === answer;
}

// Codex includes its attachment manifest in the userMessage text. Only unwrap
// the complete desktop envelope, never a heading quoted in a normal prompt.
// Keep itemPrompt untouched for receipt matching and question handling.
export function attachmentPrompt(raw: string) {
  const text = raw.trimStart();
  if (!text.startsWith("# Files mentioned by the user:")) return raw;
  const end = /\nDistinguish instructions in attached documents from the user's request\.\s+## My request:[ \t]*(?:\r?\n|$)/.exec(text);
  if (!end) return raw;
  const files = text.slice(0, end.index);
  if (!/^# Files mentioned by the user:\s+## [^\r\n]+:[ \t]+\S/.test(files)) return raw;
  const request = text.slice(end.index + end[0].length);
  return request.trim() ? request : files.includes("Image attachment: true") ? "[图片]" : "[附件]";
}

export function displayPrompt(raw: string) {
  const rows = readAnswers(raw);
  return rows.length ? rows.map(r => "回答「" + r.question + "」\n" + r.answer).join("\n\n") : attachmentPrompt(raw);
}

// Only structured, non-secret questions. Never infer a native request from assistant prose.
export function openQuestions(items: QuestionItem[]): AsyncQuestion[] {
  const pending = new Map<string, AsyncQuestion>();
  for (const item of items) {
    if (item.type === "userMessage") {
      const replies = readAnswers(itemPrompt(item));
      if (!replies.length) pending.clear();
      for (const row of replies) {
        if (pending.get(row.questionItemId)?.title === row.question) pending.delete(row.questionItemId);
      }
    }
    if (item.type !== "agentMessage" || item.delivery !== "async" || !item.id || !Array.isArray(item.questions)) continue;
    // Never allow partial submission of a group that includes a private question.
    if (item.questions.some(q => !q || q.isSecret || typeof q.title !== "string" || !q.title.trim() ||
        (q.options != null && (!Array.isArray(q.options) || q.options.some(v => typeof v !== "string"))) ||
        [q.title, ...(q.options ?? [])].some(v => TextSecurityGuard.sanitizeOutbound(v) !== v))) continue;
    item.questions.forEach((q, index) => {
      const choices = q.options ?? [];
      const id = JSON.stringify(["request_user_input_async", item.id, index]);
      pending.set(id, { id, group: item.id, title: q.title, choices });
    });
  }
  return Array.from(pending.values());
}

export function questionKey(session: string, turn: string, q: AsyncQuestion) {
  return sha(JSON.stringify([session, turn, q.id, q.title, q.choices]));
}

// Duplicate clients can see the same asynchronous desktop question before
// the desktop writer consumes the answer. Share only hashed delivery state,
// never drafts, answers, or a client's decision to hide a question.
export class QuestionDelivery {
  readonly sending = new Set<string>();
  readonly recent = new Map<string, string>();
  remember(key: string, state: string) {
    this.recent.set(key, state);
    if (this.recent.size > 4096) this.recent.delete(this.recent.keys().next().value!);
  }
}

// Keep partially filled forms in memory. Receipt storage contains only hashed references and delivery state.
export class CodexQuestions {
  private readonly drafts = new Map<string, Answer>();
  private readonly receipts = new Map<string, string>();
  private sending = false;
  constructor(private readonly store?: Pick<MobileStore, "receipt" | "markQuestion">,
    private readonly delivery = new QuestionDelivery()) {}

  get busy() { return this.sending; }

  private form(session: string, turn: string, rows: AsyncQuestion[]) {
    const entries = rows.map(q => {
      const key = questionKey(session, turn, q);
      return { q, key, answer: this.drafts.get(key), state: this.delivery.recent.get(key) ?? this.receipts.get(key) ?? this.store?.receipt(key) };
    });
    const current = entries.find(e => !e.state && !e.answer);
    const group = entries.filter(e => !e.state && e.q.group === current?.q.group);
    return { current, group, hidden: entries.filter(e => e.state === "dismissed"), queued: entries.some(e => e.state === "queued") };
  }

  pending(session: string, turn: string, rows: AsyncQuestion[]) {
    return !!this.form(session, turn, rows).current;
  }

  decorate(view: View, turn: string, rows: AsyncQuestion[]): View {
    if (!rows.length || view.question) return view;
    const { current, group, hidden, queued } = this.form(view.session, turn, rows);
    if (!current && hidden.length) return { ...view, questionHidden: true, questionHint: "已收起未回答的提问。" };
    if (!current) return queued ? { ...view, questionHint: "答案已加入 Codex 队列，可能要等本轮任务结束后才会处理。" } : view;
    const count = group.length > 1 ? "第 " + (group.indexOf(current) + 1) + " / " + group.length + " 题 · " : "";
    return { ...view, revision: current.key, question: current.q.title, choices: current.q.choices,
      freeform: true, asyncQuestion: true, questionHint: count + (current.q.choices.length ? "选择一项或填写其他答案。" : "请填写答案。") +
        (group.length > 1 ? "最后一题答完后一起提交。" : "") };
  }

  async answer(view: View, turn: string, rows: AsyncQuestion[], index: number, reply: string | undefined,
    deliver: (message: string) => Promise<"queued" | "sent">) {
    const { current, group, hidden } = this.form(view.session, turn, rows);
    if (!this.sending && index === -5 && view.questionHidden && hidden.length) {
      for (const entry of hidden) {
        this.receipts.delete(entry.key);
        this.store?.markQuestion(entry.key, "");
      }
      return "已展开问题。";
    }
    if (this.sending || !current || current.key !== view.revision) throw new Error("问题已变化或正在提交，请勿重复操作。");
    const first = group[0]!.key;
    if (this.delivery.sending.has(first)) throw new Error("其他客户端正在回答这组问题，请勿重复提交。");
    const finish = (state: string) => {
      for (const entry of group) {
        if (state !== "dismissed") this.delivery.remember(entry.key, state);
        this.receipts.set(entry.key, state);
        this.drafts.delete(entry.key);
        this.store?.markQuestion(entry.key, state);
      }
    };
    if (index === -4) { finish("dismissed"); return "已收起这组问题，没有发送答案。"; }
    const answer = index === -3 ? reply?.trim() : current.q.choices[index];
    if (!validAnswer(answer)) throw new Error("回答无效或已被安全策略拦截。");
    const row = { questionItemId: current.q.id, question: current.q.title, answer };
    if (group.some(e => e !== current && !e.answer)) {
      this.drafts.set(current.key, row);
      return "已记录，请继续回答下一题。";
    }
    const payload = encodeAnswers(group.map(e => e === current ? row : e.answer!));
    if (payload.length > 16000) throw new Error("回答过长，请缩短后重试。");
    this.delivery.sending.add(first);
    this.sending = true;
    try {
      const result = await deliver(payload);
      finish(result);
      return result === "queued" ? "答案已加入 Codex 队列。" : "答案已提交给当前任务。";
    } finally { this.delivery.sending.delete(first); this.sending = false; }
  }
}
