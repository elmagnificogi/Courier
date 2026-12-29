import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { z } from "zod";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import { awaitingReply } from "../tasks/TaskFlow";
import { sha, type Task } from "./store";
import type { Transcript } from "./cursorHistory";
import type { View } from "./desktop";

const questionSet = z.object({
  questions: z.array(z.object({
    prompt: z.string().trim().min(1).max(4000),
    options: z.array(z.object({ label: z.string().trim().min(1).max(4000) })).max(50).optional()
  })).min(1).max(20)
});

export const approvalNotice = "Cursor 等待终端审批，打开会话核对。";
export type CursorApproval = { kind: "approval"; revision: string; progress: string };
export type CursorPending = { kind: "question"; text: string } | CursorApproval;

// A pending command can outlive several transcript updates. Keep the same
// approval identity while the public reply grows, including after reconnect.
export function updateCursorApproval(task: Task, approval: CursorApproval | undefined, resume: "running" | "tracking") {
  if (!approval && !task.cursorApproval) return false;
  const previous = task.cursorApproval && task.cursorProgress ? task.text : "";
  if (approval) {
    const progress = approval.progress || previous;
    const text = progress || approvalNotice;
    if (task.cursorApproval && task.revision === approval.revision && task.text === text &&
        !!task.cursorProgress === !!progress) return false;
    task.cursorApproval = true;
    task.cursorProgress = !!progress;
    task.revision = approval.revision;
    task.text = text;
  } else {
    delete task.cursorApproval;
    delete task.cursorProgress;
    delete task.revision;
    task.text = previous || awaitingReply("Cursor");
  }
  task.status = approval ? "question" : resume;
  task.liveForm = !!approval;
  task.awaitingReceipt = false;
  return true;
}

// The ordinary view stays display-only. A separate, device-scoped exchange
// is required to inspect a command. Never include it in task or view replay.
export function cursorApprovalView(view: View, task: Task): View {
  if (!task.cursorApproval || !task.revision || !task.turnId || task.status !== "question" ||
      task.target !== view.target || task.session !== view.session || task.turnId !== view.turnId ||
      view.readOnly || view.minimized || view.question) return view;
  const card: View = { ...view, revision: task.revision, cursorApproval: true, busy: true, stop: false,
    cursorProgress: !!task.cursorProgress, text: task.cursorProgress ? task.text : "",
    question: approvalNotice, questionHint: "", choices: [], selected: [], submit: false, freeform: false };
  delete card.freeformGroup;
  delete card.freeformGroups;
  delete card.customAnswered;
  delete card.asyncQuestion;
  delete card.questionHidden;
  return card;
}

// The transcript can stall at the user message. Inspect only the tip of this
// session. Ordinary polling never returns command arguments or tool output.
export function pendingCursorInput(task: Task, latest: Transcript, appData = process.env.APPDATA): CursorPending | undefined {
  return readPending(task, latest, appData);
}

export interface ReviewDetails { command: string; cwd: string; digest: string }

export function cursorReviewDetails(task: Task, latest: Transcript, appData = process.env.APPDATA) {
  let details: ReviewDetails | undefined;
  if (!task.cursorApproval || !task.revision || task.status !== "question") return;
  readPending(task, latest, appData, result => { details = result; });
  return details;
}

const reviewFields = z.object({command:z.string().min(1).max(12000),cwd:z.string().max(2048).optional()});
// Mask values before returning the preview to the paired device. Only the
// desktop has the original command, including for the second identity check.
const credential = /(?:\b|_)(?:password|passwd|secret|token|authorization|cookie|api[_-]?key|private[_-]?key)\b["']?[ \t]*(?:[:=][ \t]*|[ \t]+(?=\S))/gi;
function reviewLine(line: string): string | undefined {
  let result = "", at = 0;
  for (const field of line.matchAll(credential)) {
    if (field.index < at) continue;
    const from = field.index + field[0].length;
    const tail = line.slice(from);
    // Don't guess where a multiline value ends. Quoted arguments may contain
    // spaces; keep any following arguments and operators visible.
    const value = /^(?:(?:Bearer|Basic)[ \t]+)?(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[a-zA-Z0-9+_.~\/=-]+)(?=$|[\s"'&,;|)\]}])/i.exec(tail);
    if (!tail.trim() || /^(?:"""|'''|@["']|<<)/.test(tail) ||
        (!value && /^(?:(?:Bearer|Basic)[ \t]+)?["']/i.test(tail))) return;
    result += line.slice(at, from);
    if (!value || /cookie/i.test(field[0])) {
      if (/[\x60\\]$/.test(line)) return;
      return result + "[本行剩余内容已隐藏]";
    }
    result += "[已隐藏]";
    at = from + value[0].length;
  }
  return result + line.slice(at);
}

export function phoneReview({command, cwd, digest}: ReviewDetails): ReviewDetails | undefined {
  const text = command + "\n" + cwd;
  if (!command.trim() || !cwd.trim() || /[\r\n]/.test(cwd) || !TextSecurityGuard.evaluatePrompt(text).allowed ||
      /[\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Cc}]/u.test(text.replace(/\r?\n/g,"")) ||
      /-----BEGIN |:\/\/[^/\s@]+@/i.test(text)) return;
  if (/(?:\b|_)(?:password|passwd|secret|token|authorization|cookie|api[_-]?key|private[_-]?key)\b["']?[ \t]*\r?\n\s*[:=]/i.test(text)) return;
  const lines = command.split(/\r?\n/).map(reviewLine);
  const directory = reviewLine(cwd);
  if (lines.includes(undefined) || !directory) return;
  const preview = TextSecurityGuard.sanitizeOutbound(lines.join("\n"));
  const safeDir = TextSecurityGuard.sanitizeOutbound(directory);
  const masked = preview !== command.replace(/\r\n/g,"\n") || safeDir !== cwd;
  return { command: masked ? "【部分内容已隐藏，执行时仍使用原值】\n" + preview : command, cwd: safeDir, digest };
}

function matchesTask(task: Task, latest: Transcript) {
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(task.session) &&
    task.target.startsWith("cursor:uia-") && !!task.turnId && !!task.startedAt &&
    !latest.ended && !latest.failed && !latest.stopped && latest.turnId === task.turnId &&
    latest.prompt.trim() === task.prompt.trim();
}

// Search this session's row IDs backwards. A single turn can contain far
// more than 256 events, so only limit the number of matching user messages.
function currentUser(db: DatabaseSync, prefix: string, task: Task, latest: Transcript) {
  const [user, prior] = db.prepare(`SELECT rowid, json_extract(value,'$.createdAt') AS at, json_extract(value,'$.text') AS prompt
    FROM cursorDiskKV WHERE rowid IN (
      SELECT rowid FROM cursorDiskKV WHERE key >= ? AND key < ?
    ) AND json_extract(value,'$.type')=1 ORDER BY rowid DESC LIMIT 2`).all(prefix, prefix+"~");
  if (!user || !task.startedAt || typeof user.prompt !== "string" || user.prompt.trim() !== task.prompt.trim()) return;
  const sent = Date.parse(String(user.at));
  if (!Number.isFinite(sent) || sent < task.startedAt - 2000 || sent > task.startedAt + 30000 ||
      (latest.startedAt && Math.abs(sent - latest.startedAt) > 60000)) return;
  if (typeof prior?.prompt === "string" && prior.prompt.trim() === user.prompt.trim() &&
      Date.parse(String(prior.at)) >= task.startedAt - 2000) return;
  return { start: Number(user.rowid), sent };
}

// JSONL may stop advancing midway through a reply. Keep its richer step
// labels and add only later public messages from this exact turn. Never
// select tool params, results, terminal previews or hidden messages.
function publicProgress(db: DatabaseSync, prefix: string, user: {start:number; sent:number}, latest: Transcript,
  end = Number.MAX_SAFE_INTEGER, until = Date.now()) {
  const rows = db.prepare(`SELECT json_extract(value,'$.createdAt') AS at,
      CASE WHEN json_type(value,'$.toolFormerData') IS NULL AND json_type(value,'$.text')='text'
        THEN json_extract(value,'$.text') END AS reply,
      CASE WHEN json_extract(value,'$.toolFormerData.additionalData.status')='success'
        THEN json_extract(value,'$.toolFormerData.name') END AS tool
    FROM cursorDiskKV WHERE rowid IN (
      SELECT rowid FROM cursorDiskKV WHERE key>=? AND key<? AND rowid>? AND rowid<?
    ) AND json_extract(value,'$.type')=2 AND json_type(value,'$.thinking') IS NULL
      AND NOT coalesce(json_extract(value,'$.isHidden'),0)
      AND NOT coalesce(json_extract(value,'$.isThinking'),0)
      AND NOT coalesce(json_extract(value,'$.isInternal'),0)
    ORDER BY rowid DESC`).iterate(prefix, prefix+"~", user.start, end);
  const lines: string[] = [];
  let length = 0, hasReply = false;
  const base = latest.stepsOnly ? "" : latest.text.trimEnd();
  const transcript = "\n\n" + base + "\n\n";
  for (const row of rows) {
    const at = Date.parse(String(row.at));
    if (!Number.isFinite(at) || at < user.sent || at > until) continue;
    let text = typeof row.reply === "string" ? row.reply.trim() : "";
    const reply = !!text;
    if (row.tool === "run_terminal_command_v2") text = "› 执行命令";
    if (row.tool === "read_file_v2" || row.tool === "read_file") text = "› 读取文件";
    if (row.tool === "rg" || row.tool === "glob_file_search" || row.tool === "ripgrep_raw_search") text = "› 搜索";
    if (!text || text === lines[lines.length-1]) continue;
    if (base) {
      if (reply && transcript.includes("\n\n" + TextSecurityGuard.sanitizeOutbound(text) + "\n\n")) break;
      if (at <= latest.at) continue;
    }
    if (reply) hasReply = true;
    lines.push(text);
    length += text.length;
    if (length >= 120000) break;
  }
  if (!lines.length || (latest.stepsOnly && !hasReply)) return latest;
  const extra = TextSecurityGuard.sanitizeOutbound(lines.reverse().join("\n\n"));
  if (!hasReply && base.endsWith(extra)) return latest;
  const text = (base ? base + "\n\n" + extra : extra).slice(-120000);
  const turn = { ...latest, text };
  if (hasReply) delete turn.stepsOnly;
  else if (!base) turn.stepsOnly = true;
  return turn;
}

export function cursorLiveTurn(task: Task, latest: Transcript, appData = process.env.APPDATA): Transcript {
  if (!appData || !matchesTask(task, latest)) return latest;
  const prefix = "bubbleId:" + task.session + ":";
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(join(appData, "Cursor", "User", "globalStorage", "state.vscdb"),
      { readOnly: true, timeout: 75 });
    db.exec("BEGIN");
    const user = currentUser(db, prefix, task, latest);
    return user ? publicProgress(db, prefix, user, latest) : latest;
  } catch {
    return latest;
  } finally { db?.close(); }
}

function readPending(task: Task, latest: Transcript, appData: string | undefined,
  inspect?: (details: ReviewDetails) => void): CursorPending | undefined {
  if (!appData || !matchesTask(task, latest)) return;
  const prefix = "bubbleId:" + task.session + ":";
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(join(appData, "Cursor", "User", "globalStorage", "state.vscdb"),
      { readOnly: true, timeout: 75 });
    db.exec("BEGIN");
    const form = db.prepare(`SELECT rowid, key, json_extract(value,'$.createdAt') AS at,
        json_extract(value,'$.toolFormerData.name') AS tool,
        CASE WHEN json_extract(value,'$.toolFormerData.name')='ask_question'
          THEN json_extract(value,'$.toolFormerData.params') END AS fields
      FROM cursorDiskKV WHERE rowid = (
        SELECT max(rowid) FROM cursorDiskKV WHERE key >= ? AND key < ?
      ) AND json_extract(value,'$.type')=2 AND (
          json_extract(value,'$.toolFormerData.name')='ask_question' OR
          (json_extract(value,'$.toolFormerData.name')='run_terminal_command_v2'
            AND json_extract(value,'$.toolFormerData.status')='loading'
            AND json_extract(value,'$.toolFormerData.additionalData.reviewData.status')='Requested'
            AND json_extract(value,'$.toolFormerData.additionalData.reviewData.autoApproved') IS NOT 1))
        AND json_extract(value,'$.toolFormerData.additionalData.status')='pending'`).get(prefix, prefix+"~");
    if (!form) return;
    const user = currentUser(db, prefix, task, latest);
    const asked = Date.parse(String(form.at));
    if (!user || !Number.isFinite(asked) || asked < user.sent || user.start >= Number(form.rowid)) return;
    if (form.tool === "run_terminal_command_v2") {
      const revision = sha(JSON.stringify(["cursor-approval",task.target,task.session,task.turnId,form.key,asked]));
      if (inspect && task.revision === revision) {
        const review = db.prepare(`SELECT json_extract(value,'$.toolFormerData.params') AS args,
            json_extract(value,'$.toolFormerData.toolCallId') AS callId,
            json_extract(value,'$.toolFormerData.additionalData.reviewData') AS review
          FROM cursorDiskKV WHERE key=?`).get(form.key!);
        if (!review || typeof review.args !== "string" || review.args.length > 512000 ||
            typeof review.callId !== "string" || !review.callId || typeof review.review !== "string") return;
        // No edited commands, additional answers, or changes to Cursor's allowlist.
        const flags = JSON.parse(review.review);
        if (flags.isShowingInput !== false || flags.autoApproved !== false ||
            !Array.isArray(flags.selectedAllowlistOptionIds) || flags.selectedAllowlistOptionIds.length ||
            !["rejectAndTellWhatToDoDifferently","run","runOnce","allowOnce","skip"].includes(flags.selectedOption)) return;
        const args = reviewFields.parse(JSON.parse(review.args));
        const cwd = args.cwd && args.cwd !== "." ? args.cwd : "Cursor 默认目录（工作区 " + task.cursorProject + "）";
        inspect({command: args.command, cwd, digest:sha(JSON.stringify([revision,review.callId,review.args,review.review,cwd]))});
      }
      let progress = latest.text;
      if (!inspect) {
        try {
          progress = publicProgress(db, prefix, user, latest, Number(form.rowid), asked).text;
        } catch { /* A progress read must not hide the approval. */ }
      }
      return { kind: "approval", revision, progress };
    }
    if (typeof form.fields !== "string" || form.fields.length > 64000) return;
    const { questions } = questionSet.parse(JSON.parse(form.fields));
    const text = questions.map((q,i) => [String(i+1) + ". " + q.prompt,
      ...(q.options ?? []).map((choice,j) => "  " + (i+1) + "." + (j+1) + " " + choice.label)
    ].join("\n")).join("\n\n");
    if (text.length > 16000 || text !== TextSecurityGuard.sanitizeOutbound(text))
      return { kind: "question", text: "Cursor 有待回答的问题，请在电脑上查看。" };
    return { kind: "question", text: "Cursor 等待回答\n\n" + text };
  } catch {
    return;
  } finally { db?.close(); }
}
