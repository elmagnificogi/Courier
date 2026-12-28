package io.courier.mobile

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.*
import java.util.UUID

data class PastTurn(val id: String, val at: Long, val prompt: String, val steps: String, val text: String, val finishedAt: Long)

@Composable
private fun Steps(steps: String) {
    if (steps.isBlank()) return
    var show by remember { mutableStateOf(false) }
    TextButton({ show = !show }) { Text(if (show) "收起执行步骤" else "查看执行步骤") }
    if (show) SelectionContainer { Label(steps, ink) }
}

@Composable
fun History(app: CourierApp, pc: Pc, turn: Turn, task: Task?, prompt: String, scroll: ScrollState, pause: () -> Unit) {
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
                    PastTurn(it.getString("id"), it.optLong("at"), it.getString("prompt"), it.optString("steps"), it.getString("text"), it.optLong("finishedAt"))
                }
                val oldHeight = scroll.maxValue
                val oldOffset = scroll.value
                source = msg.getString("source")
                rows = (page.asReversed() + rows).distinctBy { it.id }
                val next = msg.optString("next")
                more = next.isNotBlank() && next != cursor
                cursor = next
                if (!initial && oldHeight != Int.MAX_VALUE && query.isNullOrBlank()) {
                    withFrameNanos { }
                    withFrameNanos { }
                    if (oldOffset < 100 && scroll.maxValue > oldHeight)
                        scroll.scrollTo(oldOffset + scroll.maxValue - oldHeight)
                }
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
    val currentId = if (source == "tasks") task?.id.orEmpty() else turn.turnId
    val current = rows.lastOrNull()?.takeIf {
        val sameTurn = it.id == currentId || (currentId.isEmpty() && it.text.isNotBlank() && turn.text.trimEnd().endsWith(it.text.trim()))
        sameTurn && prompt.isNotBlank() && it.prompt.trim() == prompt.trim()
    }
    val needle = query.orEmpty().trim()
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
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
    for (row in filtered) key(row.id) {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Label("我  " + messageTime(row.at), modifier = Modifier.align(Alignment.End))
            SelectionContainer(Modifier.align(Alignment.End)) {
                Text(row.prompt, Modifier.background(mint, rounded).padding(14.dp))
            }
            Steps(row.steps)
            if (row.text.isNotBlank()) Column(Modifier.fillMaxWidth().background(Color.White, rounded).padding(14.dp)) {
                Label("最终结果  " + messageTime(row.finishedAt), pine)
                if (row.text.length <= 4000) Body(row.text)
                else {
                    var expanded by remember { mutableStateOf(false) }
                    Body(if (expanded) row.text else row.text.take(1000) + "…")
                    TextButton({ expanded = !expanded }) { Text(if (expanded) "收起" else "展开全文") }
                }
            }
            HorizontalDivider(color = mint)
        }
    }
    if (filtered.isNotEmpty()) Label("当前对话", pine)
}
