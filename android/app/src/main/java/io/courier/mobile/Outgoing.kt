package io.courier.mobile

import androidx.compose.foundation.layout.Row
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable

// Codex attachment prompts can end in a blank line even in cached transcripts.
// Trim only for rendering so receipt matching and retries keep the original text.
internal fun outgoingBubbleText(prompt: String) = prompt.trimEnd()

// A task receipt and a chat snapshot are separate events. Neither a busy
// flag nor a repeated prompt is enough to identify the new message.
internal fun Draft.inTranscript(turn: Turn, additions: List<String>): Boolean {
    if (steer) return previousTurn.isNotBlank() && previousTurn == turn.turnId &&
        additions.drop(steerCount).any { it.trim() == text.trim() }
    if (turn.prompt.trim() != text.trim()) return false
    // Codex always assigns a turn ID. A provisional view from an older PC
    // must not replace the outgoing bubble while turn/start is pending.
    if (turn.target == "codex:local" && turn.turnId.isBlank()) return false
    if (previousTurn.isNotBlank() && turn.turnId.isNotBlank()) return previousTurn != turn.turnId
    // Cursor UIA may never supply IDs. This only switches the visible bubble,
    // which continues to show the PC task's pending status until confirmed.
    return turn.revision != revision && (turn.busy || turn.turnId.isNotBlank() || turn.text.isNotBlank())
}

internal enum class Echo { Show, Covered, Settled }

internal fun Draft.echo(turn: Turn, task: Task?, additions: List<String>): Echo {
    if (inTranscript(turn, additions)) return Echo.Settled
    if (steer) return if (previousTurn.isNotBlank() && previousTurn != turn.turnId) Echo.Settled else Echo.Show
    if (task?.id != ticket) return Echo.Show
    // A task card temporarily covers the local copy. A final task event can
    // arrive before its view and stop matching the old turn in the meantime.
    return if (!task.inFlight || task.turnId.isNotBlank() && task.turnId == turn.turnId && turn.prompt.isNotBlank())
        Echo.Settled else Echo.Covered
}

// UIA can flatten line breaks. Use the same comparison as the PC only
// after checking the window revision and the delivery stage.
internal fun Turn.sameCursorPrompt(value: String) = prompt.isNotBlank() &&
    (prompt.trim() == value.trim() || prompt.filterNot { it.isWhitespace() } == value.filterNot { it.isWhitespace() })

// When the view beats the receipt, keep the interactive local bubble and
// its send/retry state. This affects rendering only, never delivery.
internal fun Draft.coversCursorPreview(turn: Turn?) = !steer && turn != null && turn.cursorWindow &&
    turn.turnId.isBlank() && turn.text.isBlank() && turn.revision.isNotBlank() &&
    turn.revision != revision && turn.sameCursorPrompt(text)

internal fun Turn.displayPrompt(task: Task?): String {
    if (task != null && (task.showsCurrentTurn(this) || task.coversCursorRow(this))) return task.prompt
    if (cursorWindow && prompt.isCursorBackgroundNotice() &&
        (task == null || task.prompt != prompt || !task.matches(this))) return ""
    if (prompt.isNotBlank() || task == null || !task.matches(this)) return prompt
    if (task.turnId.isNotBlank() && task.turnId == turnId) return task.prompt
    // The IDE may publish a provisional, empty turn before assigning its ID.
    return if (busy && task.inFlight && !task.awaitingView(this)) task.prompt else prompt
}

private fun Pc.readyToRetry(turn: Turn): Boolean {
    if (replaying || !live(turn.target) || turns[turn.target] != turn || turn.revision.isBlank()) return false
    val lane = lanes.find { it.target == turn.target && it.session == turn.session }
    return composerAction(turn, !activity(turn).busy, lane) == ComposerAction.Send
}

internal fun Draft.canRetry(pc: Pc, turn: Turn): Boolean =
    ticket.isNotBlank() && retry && !steer && "receipts" in pc.features &&
        revision == turn.revision && pc.readyToRetry(turn)

internal fun Draft.deliveryLabel(online: Boolean) = when {
    online && !retry -> if (steer) "追加中" else "发送中"
    steer -> "追加未确认"
    rejected -> "发送失败"
    else -> "未确认接收"
}

// Only an actual task event from Courier can move the bubble past local send.
internal fun Task.receiptLabel(): String = when {
    status != "sending" -> statusLabel
    target.startsWith("cursor:") -> "等待 Cursor 确认"
    target.startsWith("codex:") -> "等待 Codex 确认"
    else -> "等待接收确认"
}

internal fun Draft.receiptLabel(pc: Pc): String {
    if (steer) return "已追加"
    val record = pc.tasks.firstOrNull { it.id == ticket } ?: return "电脑已收"
    return record.receiptLabel()
}

@Composable
internal fun LocalMessage(message: Draft, pc: Pc, turn: Turn?, accepted: Boolean,
                          retry: () -> Unit, restore: () -> Unit) {
    val sending = !accepted && !message.retry && pc.online
    val status = if (accepted) message.receiptLabel(pc) else message.deliveryLabel(pc.online)
    if (sending || accepted) OutgoingMessage(message.text, message.sentAt, status, sending)
    else OutgoingMessage(message.text, message.sentAt, status) {
        Row {
            if (turn != null && message.canRetry(pc, turn)) TextButton(retry) {
                Text(if (message.rejected) "重试" else "用原编号重试")
            }
            TextButton(restore) { Text("恢复编辑") }
        }
    }
}

// The server permanently de-duplicates a recorded task ID, including failures.
// Only an explicit non-delivery permits a new ID. Never resend sanitized text.
internal fun Task.canResubmit(pc: Pc, turn: Turn, draft: Draft): Boolean =
    deliveryFailed && status == "failed" && turnId.isBlank() && draft.text.isEmpty() && draft.ticket.isEmpty() &&
        revision == turn.revision && matches(turn) && pc.readyToRetry(turn) &&
        pc.activity(turn).let { it.task?.id == id && it.issueKey != null } &&
        prompt.isNotBlank() && prompt.length <= 16000 && !prompt.contains("[REDACTED")
