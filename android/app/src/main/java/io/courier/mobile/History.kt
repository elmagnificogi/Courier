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
    val images: List<String> = emptyList())

// Codex may list a new turn before its first userMessage is persisted.
// A live turn can therefore have a prompt even when the history page does not.
internal fun PastTurn.hasContent() = prompt.isNotBlank() || steps.isNotBlank() || text.isNotBlank() || images.isNotEmpty()

internal fun PastTurn.isCurrent(currentId: String, livePrompt: String, liveText: String, liveImages: List<String> = emptyList()): Boolean {
    if (currentId.isNotBlank()) return id == currentId && (livePrompt.isNotBlank() || liveText.isNotBlank() || liveImages.isNotEmpty())
    return livePrompt.isNotBlank() && prompt.trim() == livePrompt.trim() &&
        text.isNotBlank() && liveText.trimEnd().endsWith(text.trim())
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
internal fun History(app: CourierApp, pc: Pc, turn: Turn, task: Task?, prompt: String,
                     scroll: ScrollState, anchor: ConversationAnchor, ticket: String, consumed: () -> Unit, pause: () -> Unit) {
    val pin = pc.endpoint.pin
    val live = pc.live(turn.target)
    val scope = rememberCoroutineScope()
    var rows by remember { mutableStateOf(emptyList<PastTurn>()) }
    var cursor by remember { mutableStateOf("") }
    var more by remember { mutableStateOf(true) }
    var loading by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    var source by remember { mutableStateOf("") }
    var query by remember { mutableStateOf<String?>(null) }
    val onPause by rememberUpdatedState(pause)
    fun loadPage(initial: Boolean = false) {
        if (loading || !more || !live) return
        loading = true
        error = ""
        if (!initial) onPause()
        scope.launch {
            try {
                val msg = app.request(pin, obj("type" to "history", "id" to UUID.randomUUID().toString(),
                    "target" to turn.target, "session" to turn.session, "cursor" to cursor))
                check(msg.getString("target") == turn.target && msg.getString("session") == turn.session)
                val page = msg.getJSONArray("rows").mapRows {
                    PastTurn(it.getString("id"), it.optLong("at"), it.getString("prompt"), it.optString("steps"), it.getString("text"), it.optLong("finishedAt"), it.imageKeys())
                }
                val merged = (page.asReversed().filter { it.hasContent() } + rows).distinctBy { it.id }
                if (merged.size > rows.size && query.isNullOrBlank()) anchor.onPrepend()
                source = msg.getString("source")
                rows = merged
                val next = msg.optString("next")
                more = next.isNotBlank() && next != cursor
                cursor = next
            } catch (e: Exception) {
                currentCoroutineContext().ensureActive()
                error = if (e is IllegalStateException) e.message.orEmpty() else "读取历史超时，请重试。"
            } finally { loading = false }
        }
    }
    LaunchedEffect(live) { if (live && rows.isEmpty() && more) loadPage(true) }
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
        if (live && !loading && rows.isNotEmpty() && saved != turn.turnId && rows.none { it.id == saved }) {
            if (more && error.isBlank()) { delay(450); loadPage() } else reading.restoreId = null
        }
    }
    val currentId = if (source == "tasks") task?.id.orEmpty() else turn.turnId
    val current = rows.lastOrNull()?.takeIf { it.isCurrent(currentId, prompt, turn.text, turn.images) }
    val requested = pc.tasks.find { it.id == ticket && it.target == turn.target && it.session == turn.draftScope }
    val nativeId = ticket.takeIf { it.startsWith("turn:") }?.removePrefix("turn:")
    val canSeek = requested != null || nativeId != null
    val match = if (nativeId != null && source != "tasks") rows.find { it.id == nativeId }
        else requested?.let { findHistoryRow(rows, source, it) }
    var budget by remember(ticket) { mutableIntStateOf(12) }
    var highlight by remember { mutableStateOf("") }
    val jump = remember { BringIntoViewRequester() }
    LaunchedEffect(ticket, match?.id, live, loading, cursor, pc.replaying, requested?.id, error) {
        if (ticket.isEmpty() || pc.replaying || loading) return@LaunchedEffect
        query = null
        if (match != null && match != current) {
            onPause()
            highlight = match.id
            withFrameNanos { }
            jump.bringIntoView()
            consumed()
        } else if (match == null && live && canSeek && more && error.isEmpty() && budget > 0) {
            budget--
            delay(400)
            loadPage()
        }
    }
    LaunchedEffect(highlight) { if (highlight.isNotEmpty()) { delay(2200); highlight = "" } }
    if (ticket.isNotBlank() && !pc.replaying && !loading &&
        (!live || !canSeek || match == current && current != null ||
            match == null && (!more || error.isNotEmpty() || budget == 0))) {
        TaskFallback(pc, ticket, turn.target, turn.draftScope, consumed)
    }
    val needle = query.orEmpty().trim()
    if (rows.isNotEmpty() || cursor.isNotEmpty() || error.isNotBlank()) Row(Modifier.fillMaxWidth().heightIn(min = 48.dp),
        verticalAlignment = Alignment.CenterVertically) {
        if (more && !loading) TextButton({ loadPage() }, enabled = live) { Text(if (error.isBlank()) "加载更早对话" else "重试") }
        else if (loading) Label("正在读取…")
        else if (source == "tasks") Label("仅含任务记录")
        Spacer(Modifier.weight(1f))
        if (rows.isNotEmpty()) TextButton({ onPause(); query = if (query == null) "" else null }) {
            Text(if (query == null) "搜索记录" else "退出搜索")
        }
    }
    if (error.isNotBlank()) Label(error, rust)
    query?.let { OutlinedTextField(it, { value -> query = value }, Modifier.fillMaxWidth(), singleLine = true,
        placeholder = { Text("搜索已加载的提问、步骤和回答") }) }
    val filtered = rows.filter { it != current && (needle.isBlank() ||
        it.prompt.contains(needle, true) || it.text.contains(needle, true) || it.steps.contains(needle, true)) }
    if (needle.isNotBlank()) Label("匹配 " + filtered.size + " 条历史记录")
    val attachments = remember(pc.tasks, turn.target, turn.session, rows, source) {
        buildMap<String, Task> {
            for (record in pc.tasks) {
                if (record.target != turn.target || record.session != turn.session || (record.artifacts.isEmpty() && record.images.isEmpty())) continue
                val matched = findHistoryRow(rows, source, record) ?: continue
                if (matched.id !in this) put(matched.id, record)
            }
        }
    }
    for (row in filtered) key(row.id) {
        val focus = row.id == highlight
        Column(Modifier.fillMaxWidth().readingMark(row.id).then(if (focus) Modifier.bringIntoViewRequester(jump).background(mint, rounded) else Modifier),
            verticalArrangement = Arrangement.spacedBy(6.dp)) {
            if (row.prompt.isNotBlank()) OutgoingMessage(row.prompt, row.at)
            val attachment = attachments[row.id]
            var collapsed by remember(reading?.collapse, focus) { mutableStateOf(reading?.collapse == true && !focus) }
            val pictures = (row.images + attachment?.images.orEmpty() + attachment?.imageArtifacts().orEmpty()).distinct()
            if (row.steps.isNotBlank() || row.text.isNotBlank() || pictures.isNotEmpty()) {
                if (collapsed || reading?.collapse == true)
                    TextButton({ collapsed = !collapsed }) { Text(if (collapsed) "展开此轮" else "折叠此轮") }
            }
            if (!collapsed) {
                Steps(row.steps)
                if (row.text.isNotBlank() || pictures.isNotEmpty()) Column(
                    Modifier.fillMaxWidth().background(Color.White, rounded).padding(16.dp)) {
                    Label("最终结果  " + messageTime(row.finishedAt), pine)
                    if (row.text.isNotBlank() && row.text.length <= 4000) Body(row.text, row.prompt)
                    else if (row.text.length > 4000) {
                        var expanded by remember { mutableStateOf(false) }
                        Body(if (expanded) row.text else row.text.take(1000) + "…",row.prompt,row.text)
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
}
