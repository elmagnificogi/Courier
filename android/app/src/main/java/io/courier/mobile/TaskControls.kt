package io.courier.mobile

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.*
import java.util.UUID

@Composable
internal fun QueueControls(app: CourierApp, pc: Pc, turn: Turn?, lane: JobLane?, draft: Draft = Draft(), draftId: String = "", idle: Boolean = false) {
    val target = turn?.target ?: lane?.target ?: return
    val session = turn?.session ?: lane?.session ?: return
    val title = turn?.title ?: lane?.title.orEmpty()
    val revisionNow = turn?.revision ?: "0".repeat(64)
    val pin = pc.endpoint.pin
    val scope = rememberCoroutineScope()
    var open by remember { mutableStateOf(false) }
    var editing by remember { mutableStateOf<String?>(null) }
    var value by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var confirm by remember { mutableStateOf<String?>(null) }
    var fromDraft by remember { mutableStateOf<Draft?>(null) }
    val jobs = lane?.items.orEmpty()
    fun change(op: String, item: String? = null) {
        if (busy) return
        busy = true
        val command = obj("type" to "outbox", "op" to op, "id" to UUID.randomUUID().toString(),
            "target" to target, "session" to session, "revision" to revisionNow,
            "version" to lane?.version.orEmpty(), "item" to item.orEmpty(), "text" to value.trim())
        if (item.isNullOrEmpty()) command.remove("item")
        if (op != "add" && op != "edit") command.remove("text")
        scope.launch {
            try {
                app.request(pin, command)
                if (op == "add" && fromDraft != null && app.drafts[draftId] == fromDraft && value.trim() == fromDraft?.text?.trim())
                    app.drafts.put(draftId, Draft(), immediate = true)
                editing = null
                value = ""
                fromDraft = null
                confirm = null
            } catch (e: Exception) {
                currentCoroutineContext().ensureActive()
                app.note(if (e is IllegalStateException) e.message.orEmpty() else "请刷新队列核对结果。")
            } finally { busy = false }
        }
    }
    if (!open && idle && lane == null) return
    Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
        if (turn == null) Column(Modifier.weight(1f)) {
            Label(pc.endpoint.name + " · " + title, pine)
            Text(jobs.firstOrNull()?.text.orEmpty(), maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        TextButton({ open = true }, enabled = pc.online) { Text("队列 · " + jobs.size) }
        if (turn != null) Spacer(Modifier.weight(1f))
        if (idle && jobs.isNotEmpty()) Label("核对后可继续", muted)
        if (turn != null) TextButton({
            fromDraft = draft.takeIf { it.ticket.isEmpty() && turn.question.isBlank() }
            value = fromDraft?.text.orEmpty()
            editing = ""
            open = true
        }, enabled = !busy && jobs.size < 20) { Text("加入队列") }
    }
    if (!open) return
    fun close() {
        if (busy) return
        editing = null; confirm = null; open = false; fromDraft = null
    }
    Dialog(onDismissRequest = { close() }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(color = fog, modifier = Modifier.fillMaxSize()) {
            Column(Modifier.safeDrawingPadding().imePadding().padding(16.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("待发送 · " + jobs.size, Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
                    TextButton({ close() }, enabled = !busy) { Text("返回") }
                }
                Label(pc.endpoint.name + " · " + title, pine)
                Label("电脑按顺序执行。前一项失败、停止或会话变化后暂停。")
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                if (editing != null) {
                    val item = editing.orEmpty()
                    OutlinedTextField(value, { if (it.length <= 16000) value = it },
                        Modifier.fillMaxWidth().padding(top = 12.dp), minLines = 3, maxLines = 7,
                        enabled = !busy, label = { Text(if (item.isEmpty()) "新任务" else "修改任务") })
                    Row {
                        TextButton({ editing = null; fromDraft = null }, enabled = !busy) { Text("取消") }
                        Button({ change(if (item.isEmpty()) "add" else "edit", item) },
                            enabled = !busy && value.isNotBlank() && (item.isEmpty() || jobs.any { it.id == item })) {
                            Text(if (item.isEmpty()) "确认加入" else "保存修改")
                        }
                    }
                } else {
                    Row {
                        if (turn != null) TextButton({ value = ""; editing = ""; fromDraft = null }, enabled = !busy && jobs.size < 20) { Text("新增任务") }
                        if (jobs.isNotEmpty() && idle) TextButton({ confirm = "" }, enabled = !busy) { Text("继续执行") }
                    }
                }
                LazyColumn(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    if (jobs.isEmpty()) item { Label("此会话没有待发送任务") }
                    itemsIndexed(jobs, key = { _, job -> job.id }) { index, job ->
                        Column(Modifier.fillMaxWidth().background(Color.White, rounded).padding(14.dp)) {
                            Text("${index + 1}. " + job.text, maxLines = 5, overflow = TextOverflow.Ellipsis)
                            val enabled = !busy && editing == null
                            Row(Modifier.horizontalScroll(rememberScrollState())) {
                                TextButton({ change("up", job.id) }, enabled = enabled && index > 0) { Text("上移") }
                                TextButton({ change("down", job.id) }, enabled = enabled && index < jobs.lastIndex) { Text("下移") }
                                TextButton({ editing = job.id; value = job.text; fromDraft = null }, enabled = enabled) { Text("修改") }
                                TextButton({ confirm = job.id }, enabled = enabled) { Text("移除", color = rust) }
                            }
                        }
                    }
                }
            }
        }
    }
    val selected = confirm ?: return
    val job = if (selected.isEmpty()) jobs.firstOrNull() else jobs.find { it.id == selected }
    val version = remember(selected) { lane?.version }
    val revision = remember(selected) { revisionNow }
    if (job != null) key(job.id) {
        AlertDialog(onDismissRequest = { confirm = null },
            title = { Text(if (selected.isEmpty()) "在当前会话继续执行队列？" else "移除待发送任务？") },
            text = { Text(title + "\n" + job.text.take(220)) },
            confirmButton = { TextButton({
                if (version != lane?.version || selected.isEmpty() && revision != revisionNow)
                    app.note("队列或会话已变化，请重新核对。")
                else if (selected.isEmpty()) change("resume") else change("cancel", selected)
                confirm = null
            }, enabled = !busy) { Text("确认") } },
            dismissButton = { TextButton({ confirm = null }) { Text("取消") } })
    }
}

@Composable
internal fun TrackingAction(app: CourierApp, pc: Pc, task: Task) {
    if (!pc.online || "tracking" !in pc.features) return
    val detach = task.desktopPending || task.target != "codex:local" && task.status == "running"
    if (!detach && !(task.status == "interrupted" && task.turnId.isNotEmpty() &&
            (task.target == "codex:local" || task.target.startsWith("cursor:uia-")))) return
    val scope = rememberCoroutineScope()
    var confirm by remember(task.id, detach) { mutableStateOf(false) }
    val label = if (detach) "结束跟踪" else "重新跟踪"
    TextButton({ confirm = true }) { Text(label) }
    if (confirm) AlertDialog(onDismissRequest = { confirm = false }, title = { Text(label + "？") },
        text = { Text(if (detach) "只结束 Courier 的跟踪，电脑上的任务可能仍在执行。"
            else "只查找原会话的这一轮记录，不会重新发送任务。") },
        confirmButton = { TextButton({
            confirm = false
            scope.launch {
                try {
                    app.request(pc.endpoint.pin, obj("type" to "tracking", "task" to task.id,
                        "action" to if (detach) "detach" else "resume", "id" to UUID.randomUUID().toString()))
                } catch (e: Exception) {
                    currentCoroutineContext().ensureActive()
                    app.note(e.message ?: "请核对任务状态。")
                }
            }
        }) { Text("确认") } }, dismissButton = { TextButton({ confirm = false }) { Text("取消") } })
}
