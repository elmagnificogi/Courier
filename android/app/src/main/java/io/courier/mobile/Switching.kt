package io.courier.mobile

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.util.UUID

// Older IDE bridges report a transcript UUID and a UIA runtime ID, neither
// of which is the tab key. Only trust a fresh list read on this same tab.
internal fun Pc.legacyTab(target: String): String? {
    val t = turns[target] ?: return null
    return t.tabKey.takeIf { it.isNotBlank() && t.cursorWindow && t.pickerKey.isEmpty() &&
        !t.readOnly && !t.minimized && windows.none { w -> w.target == target && w.agentWindow } }
}

// Keep the server's versioned list intact. Only the live view knows which row
// is current, even if a delayed list or an unchanged delta arrives afterwards.
internal fun Pc.pickerSelection(target: String): String? {
    if (!live(target)) return null
    val turn = turns.getValue(target)
    return when {
        turn.minimized -> null
        turn.cursorWindow && turn.readOnly -> turn.session.takeIf { it.isNotBlank() }?.let { "history:$it" }
        turn.pickerKey.isNotBlank() -> turn.pickerKey
        target in legacyListTabs && legacyListTabs[target] == legacyTab(target) &&
            target !in sessionRequests && target !in staleSessions && target !in sessionErrors ->
            sessions[target]?.singleOrNull { it.selected }?.key ?: turn.session
        else -> turn.session.takeIf { it.isNotBlank() }
    }
}

internal fun Pc.matchesSwitch(before: Turn, key: String?, ack: JSONObject?): Boolean {
    val target = before.target
    if (!live(target)) return false
    val t = turns.getValue(target)
    if (t.minimized) return false
    if (ack?.has("session") == true && (ack.optString("session") != t.session ||
        ack.optString("projectKey") != t.projectKey || ack.optString("pickerKey") != t.pickerKey)) return false
    return when {
        key == "live" -> t.cursorWindow && !t.readOnly
        key?.startsWith("history:") == true -> t.cursorWindow && t.readOnly && pickerSelection(target) == key
        t.readOnly -> false
        target == "codex:local" && (key == null || key.startsWith("project:")) ->
            t.session.isEmpty() && t.projectKey == key.orEmpty() &&
                (ack != null || t.draftScope != before.draftScope || t.revision != before.revision)
        key != null -> pickerSelection(target) == key
        else -> !t.busy && t.prompt.isBlank() && t.text.isBlank() && t.question.isBlank() &&
            (t.tabKey != before.tabKey || t.session != before.session || t.pickerKey != before.pickerKey ||
                t.revision != before.revision && ack?.has("session") == true)
    }
}

// Shared by the conversation list, project chooser and new-chat dialog.
// Set the guard synchronously, including a second tap before recomposition.
internal class SwitchAction {
    var pending by mutableStateOf(false)
        private set
    var problem by mutableStateOf("")
        private set

    fun clear() { if (!pending) problem = "" }

    fun start(scope: CoroutineScope, task: suspend () -> Unit, close: () -> Unit) {
        if (pending) return
        pending = true
        problem = ""
        scope.launch {
            try {
                task()
                close()
            } catch (failure: Exception) {
                coroutineContext.ensureActive()
                problem = if (failure is LinkLost) "切换时连接中断，请核对当前会话。" else (failure as? IllegalStateException)?.message.orEmpty()
                    .ifBlank { "连接中断，请核对当前会话。" }
            } finally { pending = false }
        }
    }
}

// A successful WebSocket write is not a receipt. Observe the latest state
// after the ack so an earlier matching view also works. Never retry mutations.
internal suspend fun confirmSwitch(
    origin: Pc, target: String, key: String?, states: Flow<Pc?>, timeoutMs: Long = 15_000L,
    submit: suspend (JSONObject) -> JSONObject?
) {
    val before = origin.turns.getValue(target)
    fun connected(pc: Pc?): Pc {
        check(pc != null && pc.endpoint.pin == origin.endpoint.pin && pc.lastOnline == origin.lastOnline &&
            pc.live(target)) { "连接已变化，请重新选择。" }
        return pc
    }
    val confirmed = withTimeoutOrNull(timeoutMs) {
        val current = connected(states.first())
        val latest = current.turns.getValue(target)
        check(origin.live(target) && latest.revision == before.revision && latest.draftScope == before.draftScope &&
            latest.tabKey == before.tabKey && latest.pickerKey == before.pickerKey) { "会话已变化，请重新选择。" }
        val request = obj("type" to "switch", "target" to target, "revision" to before.revision)
        if (key != null) request.put("key", key)
        val id = if ("switchAck" in current.features) UUID.randomUUID().toString() else null
        if (id != null) request.put("id", id)
        val ack = submit(request)
        if (id != null) check(ack?.optString("type") == "switchResult" && ack.optString("id") == id &&
            ack.optString("target") == target) { "未收到对应窗口的切换回执。" }
        states.first { connected(it).matchesSwitch(before, key, ack) }
        true
    }
    check(confirmed == true) { "暂未确认切换结果，请刷新会话列表后核对。" }
}

internal suspend fun CourierApp.switchSession(pc: Pc, target: String, key: String?) {
    val pin = pc.endpoint.pin
    confirmSwitch(pc, target, key, snapshotFlow { pcs[pin] }) { command ->
        if (command.has("id")) request(pin, command)
        else {
            check(send(pin, command)) { "连接中断，请重新选择。" }
            null
        }
    }
}
