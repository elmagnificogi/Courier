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

internal enum class ComposerAction(val label: String) {
    Send("发送"), Steer("追加"), Queue("排队"), Answer("回答");

    fun enabled(draft: Draft, turn: Turn, lane: JobLane?): Boolean {
        if (draft.text.isBlank() || draft.ticket.isNotEmpty()) return false
        // A streaming response can change the revision between keystrokes.
        // Enqueue is confirmed separately against its original turn and lane.
        return if (this == Queue) (lane?.items?.size ?: 0) < 20 else draft.revision == turn.revision
    }
}

internal fun Pc.composerAction(turn: Turn?, idle: Boolean, lane: JobLane?): ComposerAction? = when {
    turn == null || !live(turn.target) || turn.readOnly || turn.approval != null -> null
    turn.canWriteAnswer -> ComposerAction.Answer
    turn.question.isNotBlank() || turn.questionHidden -> null
    idle && !turn.busy && turn.state != "running" && lane == null -> ComposerAction.Send
    "steer" in features && turn.target == "codex:local" && turn.busy && turn.stop &&
        turn.session.isNotBlank() && turn.turnId.isNotBlank() -> ComposerAction.Steer
    "outbox" in features && turn.session.isNotBlank() -> ComposerAction.Queue
    else -> null
}

internal fun Pc.canQueue(turn: Turn, idle: Boolean, lane: JobLane?) =
    "outbox" in features && composerAction(turn, idle, lane) in setOf(ComposerAction.Queue, ComposerAction.Steer)

internal data class QueueRequest(val draft: Draft, val turnId: String, val version: String?) {
    fun matches(turn: Turn, lane: JobLane?, saved: Draft) =
        draft == saved && ComposerAction.Queue.enabled(draft, turn, lane) &&
            turnId == turn.turnId && version == lane?.version
}

@Composable
internal fun QueueControls(app: CourierApp, pc: Pc, turn: Turn?, lane: JobLane?, draftId: String = "",
                          idle: Boolean = false, request: QueueRequest? = null, closeRequest: () -> Unit = {}) {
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
    val jobs = lane?.items.orEmpty()
    fun change(op: String, item: String? = null, source: Draft? = null) {
        if (busy) return
        busy = true
        val command = obj("type" to "outbox", "op" to op, "id" to UUID.randomUUID().toString(),
            "target" to target, "session" to session, "revision" to revisionNow,
            "version" to lane?.version.orEmpty(), "item" to item.orEmpty(), "text" to (source?.text ?: value).trim())
        if (item.isNullOrEmpty()) command.remove("item")
        if (op != "add" && op != "edit") command.remove("text")
        scope.launch {
            try {
                app.request(pin, command)
                if (source != null) {
                    if (app.drafts[draftId] == source) app.drafts.put(draftId, Draft(), immediate = true)
                    closeRequest()
                }
                editing = null
                value = ""
                confirm = null
            } catch (e: Exception) {
                currentCoroutineContext().ensureActive()
                app.note(if (e is IllegalStateException) e.message.orEmpty() else "请刷新队列核对结果。")
            } finally { busy = false }
        }
    }
    if (request != null && turn != null) {
        val valid = pc.canQueue(turn, idle, lane) &&
            request.matches(turn, lane, app.drafts[draftId])
        AlertDialog(onDismissRequest = { if (!busy) closeRequest() },
            title = { Text("加入队列？") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Label(pc.endpoint.name + " · " + title, pine)
                    Text(request.draft.text, Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()))
                    when {
                        busy -> LinearProgressIndicator(Modifier.fillMaxWidth())
                        !valid -> Label("会话或队列已变化，请返回核对。", rust)
                        else -> Label("加入后排在第 ${jobs.size + 1} 位。")
                    }
                }
            },
            confirmButton = { TextButton({
                change("add", source = request.draft)
            }, enabled = valid && !busy) { Text("确认加入") } },
            dismissButton = { TextButton(closeRequest, enabled = !busy) { Text("返回") } })
    }
    if (!open && jobs.isEmpty() && turn?.question.isNullOrBlank() && turn?.questionHidden != true) return
    Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
        if (turn == null) Column(Modifier.weight(1f)) {
            Label(pc.endpoint.name + " · " + title, pine)
            Text(jobs.firstOrNull()?.text.orEmpty(), maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        TextButton({ open = true }, enabled = pc.online) { Text("队列 · " + jobs.size) }
        if (turn != null) Spacer(Modifier.weight(1f))
        if (idle && jobs.isNotEmpty()) Text(lane?.reason.orEmpty().ifBlank { "核对后可继续" }, Modifier.weight(2f), color = muted, maxLines = 2)
    }
    if (!open) return
    fun close() {
        if (busy) return
        editing = null; confirm = null; open = false
    }
    Dialog(onDismissRequest = { close() }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(color = fog, modifier = Modifier.fillMaxSize()) {
            Column(Modifier.safeDrawingPadding().imePadding().padding(16.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("待发送 · " + jobs.size, Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
                    TextButton({ close() }, enabled = !busy) { Text("返回") }
                }
                Label(pc.endpoint.name + " · " + title, pine)
                Label(lane?.reason.orEmpty().ifBlank { "电脑按顺序执行。前一项失败、停止或会话变化后暂停。" })
                if (turn == null && jobs.isNotEmpty()) Label("可在原会话核对后继续执行。")
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                if (editing != null) {
                    val item = editing.orEmpty()
                    OutlinedTextField(value, { if (it.length <= 16000) value = it },
                        Modifier.fillMaxWidth().padding(top = 12.dp), minLines = 3, maxLines = 7,
                        enabled = !busy, label = { Text(if (item.isEmpty()) "新任务" else "修改任务") })
                    Row {
                        TextButton({ editing = null }, enabled = !busy) { Text("取消") }
                        Button({ change(if (item.isEmpty()) "add" else "edit", item) },
                            enabled = !busy && value.isNotBlank() && (item.isEmpty() || jobs.any { it.id == item })) {
                            Text(if (item.isEmpty()) "确认加入" else "保存修改")
                        }
                    }
                } else {
                    Row(Modifier.horizontalScroll(rememberScrollState())) {
                        if (jobs.isNotEmpty() && "queueActions" in pc.features) {
                            TextButton({ confirm = "skip" }, enabled = !busy) { Text("跳过首项") }
                            TextButton({ confirm = "clear" }, enabled = !busy) { Text("清空队列", color = rust) }
                        }
                        if (turn != null) TextButton({ value = ""; editing = "" }, enabled = !busy && jobs.size < 20) { Text("新增任务") }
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
                                TextButton({ editing = job.id; value = job.text }, enabled = enabled) { Text("修改") }
                                TextButton({ confirm = job.id }, enabled = enabled) { Text("移除", color = rust) }
                            }
                        }
                    }
                }
            }
        }
    }
    val selected = confirm ?: return
    val job = if (selected in setOf("", "skip", "clear")) jobs.firstOrNull() else jobs.find { it.id == selected }
    val version = remember(selected) { lane?.version }
    val revision = remember(selected) { revisionNow }
    if (job != null) key(job.id) {
        AlertDialog(onDismissRequest = { confirm = null },
            title = { Text(when (selected) {
                "clear" -> "清空全部 ${jobs.size} 条待发送任务？"
                "skip" -> "移除队首任务并保留其余任务？"
                "" -> "在当前会话继续执行队列？"
                else -> "移除待发送任务？"
            }) },
            text = { Text(title + "\n" + job.text.take(220)) },
            confirmButton = { TextButton({
                if (version != lane?.version || selected.isEmpty() && revision != revisionNow)
                    app.note("队列或会话已变化，请重新核对。")
                else when (selected) {
                    "" -> change("resume")
                    "clear" -> change("clear")
                    "skip" -> change("skip", job.id)
                    else -> change("cancel", selected)
                }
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
    var confirm by remember(task.id, detach, task.waitingForDesktop) { mutableStateOf(false) }
    val label = when {
        task.waitingForDesktop -> "取消等待"
        detach -> "结束跟踪"
        else -> "重新跟踪"
    }
    TextButton({ confirm = true }) { Text(label) }
    if (confirm) AlertDialog(onDismissRequest = { confirm = false }, title = { Text(label + "？") },
        text = { Text(when {
            task.waitingForDesktop -> "取消后，电脑解锁时不会再重试。已发出的消息无法撤回。"
            detach -> "只结束 Courier 的跟踪，电脑上的任务可能仍在执行。"
            else -> "只查找原会话的这一轮记录，不会重新发送任务。"
        }) },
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
        }) { Text(if (task.waitingForDesktop) label else "确认") } },
        dismissButton = { TextButton({ confirm = false }) { Text(if (task.waitingForDesktop) "继续等待" else "取消") } })
}
