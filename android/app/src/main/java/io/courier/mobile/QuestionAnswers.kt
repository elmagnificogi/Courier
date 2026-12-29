package io.courier.mobile

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeout
import java.util.UUID

private const val changedQuestion = "题卡或选项已变化，请核对当前问题。"
private val numberedChoice = Regex("^第 (\\d{1,2}) 题 · ")

// While Cursor's controls are unavailable, the PC sends the recovered form
// as plain text followed by a separate status paragraph. It is display-only.
private fun Turn.recoveredQuestion(task: Task?): String? {
    if (!cursorWindow || !busy || !showHint(task)) return null
    val form = questionHint.substringBeforeLast("\n\n", "")
    if (form.isBlank()) return null
    if (task?.status == "question" && task.matches(this) && task.text == form) return form
    return form.takeIf { questionHint.endsWith("\n\n暂时没连上这份问卷的选项，正在重新读取。") ||
        questionHint.endsWith("\n\n未能识别完整的 Cursor 问卷，正在重新读取。") }
}

// Only trim a complete, repeated trailing question block while the same
// question is visible below it. Never modify the transcript or its history.
internal fun Turn.replyBeforeQuestion(reply: String, task: Task?): String {
    if (reply.isBlank() || readOnly || minimized || questionHidden || approval != null) return reply
    val form = when {
        question.isNotBlank() -> (listOf(question) + choices).joinToString("\n")
        else -> recoveredQuestion(task) ?: return reply
    }
    val body = form.removePrefix("Cursor 等待回答\n\n").trim()
    val heading = question.ifBlank { body.substringBefore('\n').trimEnd() }
    val title = if (form.startsWith("Cursor 等待回答\n\n")) heading.removePrefix("1. ") else heading
    val end = reply.trimEnd()
    for (copy in listOf(form, body, heading, title, "**$title**")) {
        if (copy.isBlank() || !end.endsWith(copy)) continue
        val start = end.length - copy.length
        if (start == 0 || end[start - 1] == '\n') return end.substring(0, start).trimEnd()
    }
    return reply
}

internal data class AnswerPick(val index: Int, val text: String = "", val group: Int? = null)

// CursorWindow numbers both titles and options on a multi-question card.
// Codex presents a single question per revision, even for a grouped request.
internal class QuestionAnswers(val original: Turn) {
    private val titles = original.question.lines()
    private val numbered = original.cursorWindow && titles.size in 2..50 &&
        titles.indices.all { titles[it].startsWith("${it + 1}. ") } &&
        original.choices.all { numberedChoice.containsMatchIn(it) }
    private val groups = if (numbered) titles.size else 1
    private val slots = original.choices.map { label ->
        if (numbered) numberedChoice.find(label)!!.groupValues[1].toInt() else 1
    }
    private var picks by mutableStateOf(emptyMap<Int, AnswerPick>())
        private set

    fun selected(index: Int): Boolean {
        val pick = picks[slots[index]]
        return if (pick == null) index in original.selected else pick.index == index
    }

    fun custom(group: Int?) = picks[group ?: 1]?.takeIf { it.index == -3 }?.text

    fun choose(index: Int) {
        if (index !in slots.indices) return
        val group = slots[index]
        // Tapping the local choice again restores the unedited PC selection.
        picks = if (picks[group]?.index == index || index in original.selected) picks - group
            else picks + (group to AnswerPick(index))
    }

    fun fill(group: Int?, value: String) {
        val answer = value.trim()
        if (group in original.customTargets && answer.length in 1..16000)
            picks = picks + ((group ?: 1) to AnswerPick(-3, answer, group))
    }

    private fun answered(group: Int) = group in picks || group in original.customAnswered ||
        original.selected.any { slots.getOrNull(it) == group }

    val composerGroup get() = original.freeformGroups.firstOrNull { !answered(it) } ?: original.freeformGroup
    val ready get() = original.canAnswer && !original.minimized && !original.questionHidden &&
        if (picks.isEmpty()) original.canQuickSubmit
        else slots.all { it in 1..groups } && (1..groups).all(::answered)

    fun sameCard(turn: Turn) = turn.target == original.target && turn.session == original.session &&
        turn.turnId == original.turnId && turn.canAnswer && !turn.minimized && !turn.questionHidden &&
        turn.question == original.question && turn.choices == original.choices

    // Existing PCs accept one verified UI operation per revision. Start only
    // on explicit confirmation. Never apply a later operation to another card.
    suspend fun submit(current: () -> Turn?, apply: suspend (Turn, AnswerPick) -> Turn?) {
        check(ready) { "请先答完题卡。" }
        var before = original
        val changes = picks.toSortedMap().toList()
        for ((position, entry) in changes.withIndex()) {
            val (group, pick) = entry
            check(matches(before, current())) { changedQuestion }
            if (pick.index == -3) check(pick.group in before.customTargets) { changedQuestion }
            val after = apply(before, pick)
            // Local Codex consumes the answer itself. Some other clients also
            // advance immediately, without exposing a separate submit button.
            if (original.target == "codex:local") return
            if (after == null || !sameCard(after)) {
                check(position == changes.lastIndex && !before.submit && !original.cursorWindow) { changedQuestion }
                return
            }
            val expected = before.selected.filterNot { slots.getOrNull(it) == group }.toMutableSet()
            val custom = before.customAnswered.toSet() - group
            if (pick.index >= 0) expected.add(pick.index)
            check(after.revision != before.revision && after.selected.toSet() == expected &&
                after.customAnswered.toSet() == (if (pick.index == -3) custom + group else custom)) {
                "电脑上的选择与手机不一致，未继续提交，请核对题卡。"
            }
            before = after
        }
        check(matches(before, current()) && before.canQuickSubmit) { "题卡尚未就绪，请核对电脑上的回答。" }
        apply(before, AnswerPick(-2))
    }

    private fun matches(expected: Turn, now: Turn?) = now != null && sameCard(now) &&
        expected.revision.isNotBlank() && now.revision == expected.revision && now.selected == expected.selected &&
        now.customAnswered == expected.customAnswered && now.submit == expected.submit
}

internal suspend fun CourierApp.submitAnswers(pc: Pc, answers: QuestionAnswers) {
    val pin = pc.endpoint.pin
    val target = answers.original.target
    fun current(): Turn? = pcs[pin]?.takeIf { it.live(target) && it.lastOnline == pc.lastOnline }?.turns?.get(target)
    answers.submit(::current) { before, pick ->
        val command = if (pick.index == -3) {
            checkNotNull(AnswerTarget(pin, before, pick.group).control(pcs[pin], pick.text)) { changedQuestion }
        } else obj("type" to "control", "target" to target, "revision" to before.revision, "index" to pick.index)
        // controlResult and the updated view may arrive in either order.
        val result = request(pin, command.put("id", UUID.randomUUID().toString()))
        check(result.optString("type") == "controlResult" && result.optBoolean("ok")) { "未能确认回答，请核对题卡。" }
        withTimeout(8000) {
            snapshotFlow { current() }.first { it?.revision != before.revision }
        }
    }
}
