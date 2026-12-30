package io.courier.mobile

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.*
import java.util.UUID

data class PastTurn(val id: String, val at: Long, val prompt: String, val steps: String, val text: String, val finishedAt: Long,
    val images: List<String> = emptyList(), val steers: List<String> = emptyList(), val steerOffsets: List<Int> = emptyList(),
    val provisionalTurnId: String = "", val structured: Boolean = false)

// Cursor can publish the UIA tab hash while its transcript still describes
// the previous prompt. Keep only the display history under the original ID.
// Sending, approvals, drafts and queue operations always use the actual session.
internal val Turn.historySession get() = historyOrigin.ifEmpty { session }

internal fun Turn.keepHistory(previous: Turn?, tasks: List<Task>): Turn {
    if (!cursorWindow || previous == null || target != previous.target || readOnly || !busy ||
        turnId.isNotBlank() || tabKey.isBlank() || previous.tabKey != tabKey || workspace != previous.workspace ||
        previous.historySession.isBlank() || previous.historySession == session || !session.isFingerprint()) return this
    if (previous.historyOrigin.isNotEmpty() && previous.session != session) return this
    val receipt = tasks.firstOrNull { it.target == target && it.session == previous.historySession } ?: return this
    if (!receipt.inFlight || receipt.waitingForDesktop || prompt.isBlank() || receipt.prompt.trim() != prompt.trim()) return this
    return copy(historyOrigin = previous.historySession)
}

// ID-less windows need a new page when the prompt changes, not a fresh list.
internal fun Turn.historyScope(prompt: String) =
    if (target == "codex:local" || cursorWindow && turnId.isNotBlank()) null else turnId to prompt

internal fun Turn.additions(confirmed: Task?): List<String> =
    confirmed?.steers?.takeIf { it.size > steers.size } ?: steers

internal fun additionOffsets(messages: List<String>, offsets: List<Int>, task: Task?): List<Int> = when {
    task == null -> offsets
    task.steers.size > messages.size -> task.steerOffsets
    task.steers == messages && offsets.isEmpty() -> task.steerOffsets
    else -> offsets
}

// Split only the displayed copy. Offsets point into the accumulated response,
// not the last network delta. Equal offsets mean consecutive user messages.
internal fun splitAtSteers(text: String, offsets: List<Int>): List<String> {
    if (offsets.isEmpty()) return listOf(text)
    return buildList {
        var start = 0
        for (offset in offsets) {
            var end = offset.coerceIn(start, text.length)
            if (end in 1 until text.length && text[end].isLowSurrogate() && text[end - 1].isHighSurrogate()) end++
            add(text.substring(start, end))
            start = end
        }
        add(text.substring(start))
    }
}

internal fun joinAnswer(steps: String, text: String) = listOf(steps, text).filter { it.isNotEmpty() }.joinToString("\n\n")

internal fun splitAnswer(answer: String, finalStart: Int = -1): Pair<String, String> {
    if (finalStart in answer.indices && !answer[finalStart].isLowSurrogate())
        return answer.substring(0, finalStart).trimEnd() to answer.substring(finalStart)
    val parts = answer.split("\n\n")
    val index = parts.indexOfLast { it.startsWith("› ") } + 1
    return parts.take(index).joinToString("\n\n") to parts.drop(index).joinToString("\n\n")
}

// Keep the completed live reply available when the next turn starts, even
// if the first history request only saw a partial answer or is still in flight.
internal fun Turn.finishedRow(task: Task?): PastTurn? {
    if (historyScope(prompt) != null || turnId.isBlank() || busy || question.isNotBlank() ||
        questionHidden || readOnly || minimized || state in setOf("failed", "stopped")) return null
    val confirmed = task?.takeIf { it.turnId == turnId && it.matches(this) }
    val answer = text.ifBlank { savedCodexReply(confirmed).orEmpty() }
    if (answer.isBlank() && images.isEmpty()) return null
    val offset = if (text.isBlank()) confirmed?.finalStart ?: -1 else finalStart
    val (steps, body) = splitAnswer(answer, offset)
    return PastTurn(turnId, startedAt, prompt.ifBlank { confirmed?.prompt.orEmpty() }, steps, body,
        finishedAt, images, additions(confirmed), additionOffsets(steers, steerOffsets, confirmed))
}

// A Cursor Agents window may only have task receipts. A response started on
// the PC can be visible in the window without ever appearing in that list.
internal data class SentHistory(val draft: Draft, val row: PastTurn)

internal fun Turn.beforeSend(draft: Draft, task: Task?): SentHistory? {
    if (draft.steer || session.isBlank() || historyScope(prompt) == null || busy || readOnly ||
        question.isNotBlank() || questionHidden || (text.isBlank() && images.isEmpty())) return null
    val saved = task?.takeIf { !it.unfinished && it.matches(this) }
    val (steps, body) = splitAnswer(text, finalStart)
    return SentHistory(draft, PastTurn(saved?.id ?: "visible:${draft.ticket}", startedAt, prompt, steps, body,
        finishedAt, images, additions(saved), additionOffsets(steers, steerOffsets, saved)))
}

internal fun SentHistory.replaced(turn: Turn, task: Task?) =
    task?.id == draft.ticket && task.showsCurrentTurn(turn) || draft.inTranscript(turn, emptyList())

// A debug window uses the task as the live bubble immediately. Until the
// window catches up, its turn ID still points at the preceding history row.
internal fun SentHistory.receiptAhead(turn: Turn, task: Task?) =
    task?.id == draft.ticket && task.showsCurrentTurn(turn) && !draft.inTranscript(turn, emptyList())

// A delayed task page and the locally visible answer can arrive in either
// order. Compare only the immediate predecessor. Identical prompts alone
// never establish identity, and two real task IDs always stay distinct.
internal fun SentHistory.mergePrevious(rows: List<PastTurn>): List<PastTurn> {
    if (rows.any { it.id == row.id }) return rows
    val at = rows.indexOfFirst { it.id == draft.ticket }.takeIf { it >= 0 } ?: rows.size
    val prior = rows.getOrNull(at - 1)
    if (row.id.startsWith("visible:") && prior != null && !prior.id.startsWith("visible:") &&
        prior.prompt == row.prompt && prior.text == row.text && prior.steps == row.steps &&
        prior.images == row.images && prior.steers == row.steers) return rows
    return rows.toMutableList().apply { add(at, row) }
}

// Both lists are oldest first. Overlapping rows retain their position, even
// if the desktop is still writing the last turn. Do not lose a visible answer
// or the user's follow-ups to a shorter snapshot of the same ID.
internal fun mergeRecent(rows: List<PastTurn>, recent: List<PastTurn>, fromLiveView: Boolean = false): List<PastTurn> {
    if (recent.isEmpty()) return rows
    val result = rows.toMutableList()
    var insertAt = result.size
    // Insert missing turns before the next known ID. A complete live snapshot
    // can arrive before the page containing its immediate predecessors.
    for (row in recent.asReversed()) {
        val index = result.indexOfLast { it.id == row.id }
        if (index < 0) {
            result.add(insertAt, row)
            continue
        }
        insertAt = index
        val old = result[index]
        // A live frame flattens commentary and final text. For an identical
        // transcript keep the exact split already supplied by native history.
        val keepSplit = fromLiveView && old.text.isNotBlank() && old.steps != row.steps &&
            joinAnswer(old.steps, old.text) == joinAnswer(row.steps, row.text)
        result[index] = row.copy(
            prompt = row.prompt.ifBlank { old.prompt },
            steps = if (keepSplit) old.steps else row.steps.ifBlank { old.steps },
            text = if (keepSplit || old.finishedAt > 0 && row.finishedAt == 0L && old.text.isNotBlank()) old.text
                else row.text.ifBlank { old.text },
            at = row.at.takeIf { it > 0 } ?: old.at,
            finishedAt = row.finishedAt.takeIf { it > 0 } ?: old.finishedAt,
            images = (row.images + old.images).distinct(),
            steers = if (row.steers.size >= old.steers.size) row.steers else old.steers,
            steerOffsets = if (row.steers.size < old.steers.size || row.steers == old.steers && row.steerOffsets.isEmpty())
                old.steerOffsets else row.steerOffsets
        )
    }
    return result
}

// Codex may list a new turn before its first userMessage is persisted.
// A live turn can therefore have a prompt even when the history page does not.
internal fun PastTurn.hasContent() = prompt.isNotBlank() || steps.isNotBlank() || text.isNotBlank() || images.isNotEmpty()

internal fun PastTurn.isCurrent(currentId: String, livePrompt: String, liveText: String, liveImages: List<String> = emptyList()): Boolean {
    if (currentId.isNotBlank()) return id == currentId && (livePrompt.isNotBlank() || liveText.isNotBlank() || liveImages.isNotEmpty())
    return livePrompt.isNotBlank() && prompt.trim() == livePrompt.trim() &&
        text.isNotBlank() && liveText.trimEnd().endsWith(text.trim())
}

// Only recover the exact native turn. Task history may contain transport notices
// instead of assistant output, and identical prompts can belong to different turns.
internal fun Turn.historyReply(source: String, row: PastTurn?): PastTurn? {
    if (row == null || turnId.isBlank() || row.id != turnId || session.isBlank() ||
        text.isNotBlank() || busy || question.isNotBlank() || questionHidden || minimized ||
        state == "failed" || state == "stopped" || (row.text.isBlank() && row.images.isEmpty())) return null
    if (!(source == "codex" && target == "codex:local" || source == "cursor" && cursorWindow)) return null
    if (prompt.isNotBlank() && row.prompt.isNotBlank() && prompt.trim() != row.prompt.trim()) return null
    return row
}

// History can be a turn ahead of the live stream. Only render rows up to
// the selected turn, and never duplicate its pending receipt.
internal fun visibleHistory(rows: List<PastTurn>, source: String, current: PastTurn?, archived: Boolean,
                           arriving: Task?): List<PastTurn> {
    if (source == "tasks") return rows.filterNot { it == current || it.id == arriving?.id }
    if (current == null) return rows.filterNot { it.id == arriving?.turnId }
    return rows.takeWhile { it.id != current.id }.let { if (archived) it + current else it }
}

internal data class HistoryCheck(val reply: PastTurn?, val archived: Boolean, val loading: Boolean, val reload: () -> Unit)

// A receipt has no boundary between commentary after the last tool call
// and a multi-paragraph final answer. Only defer that provisional body
// during the first native read. Cached pages and offline content render immediately.
internal fun PastTurn.awaitingSplit(target: String, readingFirstPage: Boolean) =
    !structured && readingFirstPage && target == "codex:local" && provisionalTurnId.isNotEmpty() &&
        steers.isEmpty() && images.isEmpty() && steps.isNotBlank() && text.contains("\n\n")

// A synced task can be available before the first history response, including
// on a phone upgraded from the older offline snapshot format. Use only known
// predecessors. A duplicate prompt or a later receipt isn't proof of ordering.
internal fun Turn.initialHistory(page: HistoryPage?, tasks: List<Task>): HistoryPage? {
    if (session.isBlank() || historyOrigin.isNotEmpty() || turnId.isBlank() || startedAt <= 0 ||
        target != "codex:local" && !cursorWindow) return page
    if (page != null && (page.rows.any { it.id != turnId && it.hasContent() } ||
            historyReply(page.source, page.rows.singleOrNull()) != null)) return page
    val previous = tasks.asSequence().filter { t ->
        t.target == target && t.session == session && t.status == "done" && !t.deliveryFailed &&
            !t.codexApproval && !t.cursorApproval && t.turnId.isNotBlank() && t.turnId != turnId &&
            t.at in 1L..startedAt && (t.text.isNotBlank() || t.images.isNotEmpty())
    }.distinctBy { it.turnId }.take(6).map { t ->
        val (steps, body) = splitAnswer(t.text, t.finalStart)
        PastTurn(t.id, t.startedAt, t.prompt, steps, body, t.at, t.images, t.steers, t.steerOffsets, t.turnId, t.finalStart in t.text.indices)
    }.toList()
    return if (previous.isEmpty()) page else HistoryPage("tasks", previous, "")
}

@Composable
private fun Steps(steps: String) {
    if (steps.isBlank()) return
    var show by remember { mutableStateOf(false) }
    TextButton({ show = !show }) { Text(if (show) "收起执行步骤" else "查看执行步骤") }
    if (show) SelectionContainer { Label(steps, ink) }
}

internal fun findHistoryRow(rows: List<PastTurn>, source: String, task: Task): PastTurn? {
    if (source == "tasks") return rows.find { it.id == task.id }
    if (task.turnId.isNotBlank()) return rows.find { it.id == task.turnId }
    // Older services have no stable ID. Require both times and exact prompt.
    return rows.singleOrNull { it.at > 0 && it.at in (task.startedAt - 1000)..task.at &&
        it.prompt.trim() == task.prompt.trim() && it.finishedAt > 0 &&
        kotlin.math.abs(it.finishedAt - task.at) <= 2000 && it.text.isNotBlank() && task.text.endsWith(it.text) }
}

@Composable
internal fun TaskFallback(pc: Pc, ticket: String, target: String, session: String?, consumed: () -> Unit) {
    val task = pc.tasks.find { it.id == ticket && it.target == target && it.session == session }
    AlertDialog(onDismissRequest = consumed, title = { Text("原任务") }, text = {
        Column(Modifier.verticalScroll(rememberScrollState())) {
            if (task != null) {
                Label("暂时无法定位原对话，以下是该任务的记录。")
                TaskCard(task, pc.endpoint.name, showOpen = false, pc = pc, open = consumed)
            } else Label("原任务尚未同步或已过期。")
        }
    }, confirmButton = { TextButton(consumed) { Text("返回当前对话") } })
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun conversationHistory(app: CourierApp, pc: Pc, turn: Turn, task: Task?, arriving: Task?, prompt: String, sent: SentHistory?,
                     scroll: ScrollState, anchor: ConversationAnchor, ticket: String, consumed: () -> Unit, pause: () -> Unit): HistoryCheck {
    val pin = pc.endpoint.pin
    val live = pc.live(turn.target) && "history" in pc.features && turn.historyOrigin.isEmpty()
    val scope = rememberCoroutineScope()
    val seed = remember { turn.initialHistory(app.recentHistory.peek(turn.historyKey(pin)), pc.tasks) }
    var rows by remember { mutableStateOf(seed?.rows.orEmpty().asReversed().filter { it.hasContent() }) }
    var cursor by remember { mutableStateOf(seed?.next.orEmpty()) }
    var more by remember { mutableStateOf(seed == null || cursor.isNotBlank()) }
    var seeded by remember { mutableStateOf(seed != null) }
    var loading by remember { mutableStateOf(false) }
    val head = turn.turnId to turn.historyScope(prompt)?.second
    var requestedHead by remember { mutableStateOf<Pair<String, String?>?>(null) }
    var updatingHead by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    var source by remember { mutableStateOf(seed?.source.orEmpty()) }
    var query by remember { mutableStateOf<String?>(null) }
    val onPause by rememberUpdatedState(pause)
    val previous by rememberUpdatedState(sent?.takeIf { it.replaced(turn, task) })
    fun loadPage(initial: Boolean = false, refresh: Boolean = false) {
        if (loading || (!more && !refresh && !initial) || !live) return
        if (initial) requestedHead = head
        updatingHead = initial && source.isNotBlank()
        loading = true
        error = ""
        if (!initial && !refresh) onPause()
        scope.launch {
            try {
                if (refresh) {
                    // Refresh is read-only even on older PCs. Agents windows without a
                    // native turn ID can only refresh their live view.
                    if (!app.send(pin, obj("type" to "refresh"))) return@launch
                    if (turn.turnId.isBlank()) {
                        delay(1000)
                        return@launch
                    }
                }
                val result = if (initial) app.recentHistory.latest(pin, turn, "historyDelta" in pc.features)
                else readHistoryPage(turn.historyKey(pin), app.request(pin, obj("type" to "history",
                    "id" to UUID.randomUUID().toString(), "target" to turn.target, "session" to turn.session,
                    "cursor" to if (refresh) "" else cursor)))
                val page = result.rows
                val origin = result.source
                if (refresh) {
                    // Keep the reading position, older pages and their pagination cursor.
                    val reply = turn.historyReply(origin, page.singleOrNull { it.id == turn.turnId })
                    if (reply != null && (source == origin || rows.isEmpty())) {
                        source = origin
                        rows = rows.filterNot { it.id == reply.id } + reply
                    }
                    return@launch
                }
                val recent = page.asReversed().filter { it.hasContent() }
                if (initial && recent.isEmpty() && rows.isNotEmpty()) return@launch
                // A transient task-only fallback has different IDs and cursors.
                // It must never replace an already loaded native transcript.
                if (origin == "tasks" && source.isNotBlank() && source != origin) return@launch
                if (initial && source.isNotBlank() && source == origin) {
                    if (seeded) {
                        // A gap wider than a page must not splice two unrelated
                        // ranges together or skip the turns between them.
                        seeded = false
                        if (recent.isNotEmpty()) {
                            val updated = mergeRecent(rows.filter { old -> recent.any { it.id == old.id } }, recent)
                            if (updated.size > rows.size && query.isNullOrBlank()) anchor.onPrepend()
                            rows = updated
                            cursor = result.next
                            more = cursor.isNotBlank()
                        }
                        return@launch
                    }
                    // Refresh only the newest page. The cursor still belongs to
                    // the oldest page the user has loaded.
                    val updated = mergeRecent(rows, recent)
                    if (updated.size > rows.size && query.isNullOrBlank()) anchor.onPrepend()
                    rows = updated
                    return@launch
                }
                val merged = when {
                    source == origin -> (recent + rows).distinctBy { it.id }
                    source.isBlank() && origin == "tasks" -> previous?.mergePrevious(recent) ?: recent
                    source.isBlank() -> mergeRecent(recent, rows, fromLiveView = true)
                    else -> recent
                }
                if (merged.size > rows.size && query.isNullOrBlank()) anchor.onPrepend()
                seeded = false
                source = origin
                rows = merged
                val next = result.next
                more = next.isNotBlank() && next != cursor
                cursor = next
            } catch (e: Exception) {
                currentCoroutineContext().ensureActive()
                error = if (e is IllegalStateException) e.message.orEmpty() else "读取历史超时，请重试。"
            } finally { loading = false; updatingHead = false }
        }
    }
    LaunchedEffect(live, head, loading, turn.busy) {
        // A turn can change during pagination. Coalesce changes until the
        // outstanding request finishes, skipping the provisional empty ID.
        if (!live) requestedHead = null
        else if (!loading && (requestedHead == null || requestedHead != head &&
                (turn.turnId.isNotBlank() || !turn.busy && head.second != null)))
            loadPage(initial = true)
    }
    // Include the preceding answer in this very composition. Waiting for an
    // effect to insert it would briefly collapse the scroll range on send.
    val displayed = if (source.isEmpty() || source == "tasks") previous?.mergePrevious(rows) ?: rows else rows
    if (displayed !== rows) SideEffect { rows = displayed }
    val finished = if (live && source != "tasks" && !turn.busy)
        remember(turn, task) { turn.finishedRow(task) } else null
    LaunchedEffect(finished) {
        if (finished != null) rows = mergeRecent(rows, listOf(finished), fromLiveView = true)
    }
    LaunchedEffect(live, scroll) {
        snapshotFlow { scroll.value == 0 && scroll.maxValue > 0 && scroll.isScrollInProgress }
            .collect { top -> if (top && rows.isNotEmpty() && error.isEmpty()) loadPage() }
    }
    val reading = LocalReading.current
    LaunchedEffect(reading?.earlier) {
        if (reading != null && reading.earlier > 0 && more && !loading) loadPage()
    }
    LaunchedEffect(reading?.restoreId, loading, cursor, live) {
        val saved = reading?.restoreId ?: return@LaunchedEffect
        if (live && !loading && rows.isNotEmpty() && saved != turn.turnId && rows.none { it.id == saved || it.provisionalTurnId == saved }) {
            if (more && error.isBlank()) { delay(450); loadPage() } else reading.restoreId = null
        }
    }
    val currentId = if (source == "tasks") task?.id.orEmpty() else turn.turnId
    val current = when {
        currentId.isNotBlank() -> displayed.findLast { it.isCurrent(currentId, prompt, turn.text, turn.images) }
        turn.target == "codex:local" -> null // Provisional turn, possibly repeating the previous prompt.
        else -> rows.lastOrNull()?.takeIf { it.isCurrent("", prompt, turn.text, turn.images) }
    }
    val recovered = turn.historyReply(source, current)
    // Move the divider just once, when the phone gets its receipt. Before
    // history is available, keep showing the original live answer in place.
    val archived = arriving != null && current != null && source != "tasks" && !turn.busy &&
        turn.question.isBlank() && !turn.questionHidden && (finished != null || recovered != null)
    // The first page is often fetched before the desktop has written the final answer.
    // On completion, recheck an empty turn once. Never poll repeatedly or resend.
    val needsRead = live && turn.turnId.isNotBlank() && turn.prompt.isNotBlank() &&
        (turn.target == "codex:local" || turn.cursorWindow) && !turn.busy &&
        !turn.readOnly && !turn.questionHidden && turn.question.isBlank() &&
        turn.text.isBlank() && turn.images.isEmpty() && task?.turnId == turn.turnId &&
        (task.status == "done" || task.status == "interrupted") && recovered == null
    LaunchedEffect(needsRead, turn.turnId) {
        if (needsRead) {
            delay(1500)
            if (!loading && error.isBlank()) loadPage(refresh = true)
        }
    }
    val requested = pc.tasks.find { it.id == ticket && it.target == turn.target && it.session == turn.draftScope }
    val nativeId = ticket.takeIf { it.startsWith("turn:") }?.removePrefix("turn:")
    val canSeek = requested != null || nativeId != null
    val match = if (nativeId != null && source != "tasks") rows.find { it.id == nativeId }
        else requested?.let { findHistoryRow(rows, source, it) }
    var budget by remember(ticket) { mutableIntStateOf(12) }
    val jump = remember { BringIntoViewRequester() }
    LaunchedEffect(ticket, match?.id, live, loading, cursor, pc.replaying, requested?.id, error) {
        if (ticket.isEmpty() || pc.replaying || loading) return@LaunchedEffect
        query = null
        if (match != null && match != current) {
            onPause()
            withFrameNanos { }
            jump.bringIntoView()
            consumed()
        } else if (match == null && live && canSeek && more && error.isEmpty() && budget > 0) {
            budget--
            delay(400)
            loadPage()
        }
    }
    if (ticket.isNotBlank() && !pc.replaying && !loading &&
        (!live || !canSeek || match == current && current != null ||
            match == null && (!more || error.isNotEmpty() || budget == 0))) {
        TaskFallback(pc, ticket, turn.target, turn.draftScope, consumed)
    }
    val needle = query.orEmpty().trim()
    if (rows.isNotEmpty() || cursor.isNotEmpty() || error.isNotBlank()) Row(Modifier.fillMaxWidth().heightIn(min = 48.dp),
        verticalAlignment = Alignment.CenterVertically) {
        if (more && (!loading || updatingHead)) TextButton({ loadPage() }, enabled = live && !loading) { Text(if (error.isBlank()) "加载更早对话" else "重试") }
        else if (loading && !updatingHead) Label("正在读取…")
        else if (source == "tasks") Label("仅含任务记录")
        Spacer(Modifier.weight(1f))
        if (rows.isNotEmpty()) TextButton({ onPause(); query = if (query == null) "" else null }) {
            Text(if (query == null) "搜索记录" else "退出搜索")
        }
    }
    if (error.isNotBlank()) Label(error, rust)
    query?.let { OutlinedTextField(it, { value -> query = value }, Modifier.fillMaxWidth(), singleLine = true,
        placeholder = { Text("搜索已加载的提问、步骤和回答") }) }
    val includePrior = previous?.receiptAhead(turn, task) == true
    val earlier = visibleHistory(displayed, source, current, archived || includePrior, arriving)
    val filtered = earlier.filter { needle.isBlank() ||
        it.prompt.contains(needle, true) || it.text.contains(needle, true) || it.steps.contains(needle, true) }
    if (needle.isNotBlank()) Label("匹配 " + filtered.size + " 条历史记录")
    val attachments = remember(pc.tasks, turn.target, turn.session, rows, source) {
        buildMap<String, Task> {
            for (record in pc.tasks) {
                if (record.target != turn.target || record.session != turn.session || (record.artifacts.isEmpty() && record.images.isEmpty() && record.steers.isEmpty())) continue
                val matched = findHistoryRow(rows, source, record) ?: continue
                if (matched.id !in this) put(matched.id, record)
            }
        }
    }
    // The task receipt and the desktop history use different row IDs for
    // the same turn. Keep the already measured bubble when the page arrives.
    val readingFirstPage = live && seeded && (requestedHead == null || loading)
    for (row in filtered) key(row.provisionalTurnId.ifEmpty { row.id }) {
        val focus = row.id == match?.id
        Column(Modifier.fillMaxWidth().readingMark(row.provisionalTurnId.ifEmpty { row.id }).then(if (focus) Modifier.bringIntoViewRequester(jump) else Modifier),
            verticalArrangement = Arrangement.spacedBy(6.dp)) {
            if (row.prompt.isNotBlank()) OutgoingMessage(row.prompt, row.at)
            val attachment = attachments[row.id]
            val additions = attachment?.steers?.takeIf { it.size > row.steers.size } ?: row.steers
            var collapsed by remember(reading?.collapse) { mutableStateOf(reading?.collapse == true && !focus) }
            if (focus && collapsed) SideEffect { collapsed = false }
            val parts = remember(row, attachment?.steerOffsets, additions) {
                val offsets = additionOffsets(row.steers, row.steerOffsets, attachment)
                splitAtSteers(joinAnswer(row.steps, row.text), List(additions.size) { offsets.getOrNull(it) ?: 0 })
            }
            additions.forEachIndexed { index, message ->
                if (!collapsed) EarlierReply(parts[index], false, row.id)
                OutgoingMessage(message, 0L)
            }
            val pictures = (row.images + attachment?.images.orEmpty() + attachment?.imageArtifacts().orEmpty()).distinct()
            if (row.steps.isNotBlank() || row.text.isNotBlank() || pictures.isNotEmpty()) {
                if (collapsed || reading?.collapse == true)
                    TextButton({ collapsed = !collapsed }) { Text(if (collapsed) "展开此轮" else "折叠此轮") }
            }
            if (!collapsed) {
                val (steps, tail) = if (additions.isEmpty()) row.steps to row.text
                    else {
                        val remaining = parts.last().removePrefix("\n\n")
                        val start = if (row.structured || source == "codex") remaining.length - row.text.length else -1
                        splitAnswer(remaining, start)
                    }
                Steps(steps)
                if (pictures.isNotEmpty() || tail.isNotBlank() && !row.awaitingSplit(turn.target, readingFirstPage)) Column(
                    Modifier.fillMaxWidth().background(Color.White, rounded).padding(16.dp)) {
                    Label("最终结果  " + messageTime(row.finishedAt), pine)
                    if (tail.isNotBlank() && tail.length <= 4000) Body(tail)
                    else if (tail.length > 4000) {
                        var expanded by remember { mutableStateOf(false) }
                        Body(if (expanded) tail else tail.take(1000) + "…")
                        TextButton({ expanded = !expanded }) { Text(if (expanded) "收起" else "展开全文") }
                    }
                    ReplyImages(app, pc, pictures)
                }
            }
            if (attachment != null) ArtifactCards(app, pc, attachment)
            HorizontalDivider(color = mint)
        }
    }
    if (filtered.isNotEmpty()) Label("当前对话", pine)
    return HistoryCheck(recovered, archived, loading) { loadPage(refresh = true) }
}
