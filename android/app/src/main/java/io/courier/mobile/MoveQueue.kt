package io.courier.mobile

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import kotlinx.coroutines.*
import java.util.UUID

@Composable
internal fun MoveQueue(app: CourierApp, pc: Pc, lane: JobLane, enabled: Boolean) {
    var open by remember(lane.version) { mutableStateOf(false) }
    var dest by remember(lane.version) { mutableStateOf<Turn?>(null) }
    var sending by remember { mutableStateOf(false) }
    val pin = pc.endpoint.pin
    TextButton({ open = true }, enabled = enabled && !sending) { Text("迁移队列…") }
    if (!open) return
    val choices = pc.turns.values.filter { v ->
        v.target.startsWith("cursor:uia-") && pc.live(v.target) && v.session.isNotEmpty() &&
            !v.busy && !v.readOnly && !v.minimized && v.question.isBlank() && !v.questionHidden &&
            v.approval == null && pc.lanes.none { it.target == v.target && it.session == v.session }
    }
    val chosen = dest
    fun close() { open = false; dest = null }
    AlertDialog(onDismissRequest = { close() }, title = { Text("迁移到 Cursor 会话") },
        text = { Column(Modifier.verticalScroll(rememberScrollState())) {
            Text("原会话 · " + lane.title + " · " + lane.items.size + " 项")
            Label("队首 · " + lane.items.firstOrNull()?.text.orEmpty().take(120))
            if (choices.isEmpty()) Text("请先在电脑打开目标会话并等待空闲。")
            for (v in choices) TextButton({ dest = v }) {
                val title = pc.windows.find { it.target == v.target }?.title.orEmpty()
                Text((if (v == chosen) "✓ " else "") + title + " · " + v.title + "\n" +
                    v.prompt.take(80) + " · " + v.session.takeLast(8))
            }
            if (chosen != null) Text("确认后会在所选会话按顺序发送全部待发送消息。")
        } }, confirmButton = {
            TextButton({
                val v = chosen ?: return@TextButton
                close()
                sending = true
                app.transferScope.launch {
                    try {
                        app.request(pin, obj("type" to "moveQueue", "id" to UUID.randomUUID().toString(), "confirm" to true,
                            "target" to lane.target, "session" to lane.session, "version" to lane.version,
                            "destination" to v.target, "chat" to v.session, "revision" to v.revision))
                        app.note("队列已迁移")
                    } catch (e: Exception) {
                        currentCoroutineContext().ensureActive()
                        app.note(e.message ?: "请核对队列状态。")
                    } finally { sending = false }
                }
            }, enabled = enabled && chosen != null && chosen in choices && !sending) { Text("迁移并继续") }
        }, dismissButton = { TextButton({ close() }) { Text("取消") } })
}
