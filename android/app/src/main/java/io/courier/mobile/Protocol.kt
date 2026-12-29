package io.courier.mobile

import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest

fun obj(vararg values: Pair<String, Any>) = JSONObject().apply { values.forEach { put(it.first, it.second) } }

// Older desktop versions still send a success toast when opening a local chat.
internal fun showNotice(text: String) = text.isNotBlank() && text.trim().removeSuffix("。") != "已切换本机会话"

internal fun String.isFingerprint() = matches(Regex("[0-9a-f]{64}"))
fun pinOf(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
fun <T> JSONArray.mapRows(read: (JSONObject) -> T) = List(length()) { read(getJSONObject(it)) }

internal fun validHost(host: String): Boolean {
    val parts = host.split(".")
    return parts.size == 4 && parts.all { it.toIntOrNull() in 0..255 && it.toInt().toString() == it } &&
        parts[0].toInt() in 1..223 && parts[0] != "127"
}

data class RelayRoute(val host: String, val port: Int, val route: String, val phoneKey: String) {
    fun saved() = obj("host" to host, "port" to port, "route" to route, "phoneKey" to phoneKey)
    override fun toString() = "RelayRoute(redacted)"
    companion object {
        fun parse(o: JSONObject) = RelayRoute(
            o.getString("host").also { require(validHost(it)) },
            o.getInt("port").also { require(it in 1..65535) },
            o.getString("route").also { require(it.matches(Regex("[0-9a-f]{32}"))) },
            o.getString("phoneKey").also { require(it.isFingerprint()) })
    }
}

enum class RouteMode(val label: String) { AUTO("自动"), DIRECT("仅直连"), RELAY("仅中转") }

data class Endpoint(val host: String, val port: Int, val pin: String, val name: String, val relay: RelayRoute? = null) {
    fun paths(mode: RouteMode) = buildList {
        if (mode != RouteMode.RELAY && host.isNotEmpty()) add(false)
        if (mode != RouteMode.DIRECT && relay != null) add(true)
    }
    fun saved() = obj("host" to host, "port" to port, "pin" to pin, "name" to name).apply {
        if (relay != null) put("relay",relay.saved())
    }

    // Only use hints carried inside an already pinned and authenticated connection.
    fun withRoutes(routes: JSONObject): Endpoint {
        val direct = routes.optString("host")
        val path = routes.optJSONObject("relay")?.let { RelayRoute.parse(it) }
        if (direct.isBlank() && path == null && host.isBlank()) return this
        if (direct.isBlank()) return copy(relay = path)
        val port = routes.getInt("port")
        require(validHost(direct) && port in 1024..65535)
        return copy(host = direct, port = port, relay = path)
    }
    companion object {
        fun parse(o: JSONObject): Endpoint {
            val host = o.getString("host")
            val relay = o.optJSONObject("relay")?.let { RelayRoute.parse(it) }
            require(validHost(host) || (host.isEmpty() && relay != null))
            return Endpoint(host, o.getInt("port").also { require(it in 1024..65535) },
                o.getString("pin").also { require(it.isFingerprint()) }, o.getString("name").take(50), relay)
        }
        fun pairing(raw: String): Pair<Endpoint, String> {
            require(raw.length < 2048)
            val o = JSONObject(raw)
            require(o.getInt("v") == 1)
            return parse(o) to o.getString("token").also { require(it.isFingerprint()) }
        }
    }
}

data class Window(val target: String, val ide: String, val title: String, val agentWindow: Boolean = false)
data class Session(val key: String, val title: String, val project: String, val selected: Boolean,
    val projectKey: String = "", val projectLabel: String = "")
private val imageKey = Regex("[0-9a-f]{64}")
internal fun JSONObject.imageKeys(): List<String> {
    val keys = optJSONArray("images") ?: return emptyList()
    return List(minOf(keys.length(), 32)) { keys.optString(it) }.filter(imageKey::matches).distinct()
}

data class Turn(val target: String, val title: String, val session: String, val revision: String, val prompt: String,
    val text: String, val busy: Boolean, val stop: Boolean, val question: String, val choices: List<String>, val submit: Boolean,
    val asyncQuestion: Boolean = false, val questionHint: String = "", val questionHidden: Boolean = false,
    val freeform: Boolean = false, val selected: List<Int> = emptyList(),
    val readOnly: Boolean = false, val minimized: Boolean = false,
    val turnId: String = "", val startedAt: Long = 0, val finishedAt: Long = 0,
    val projectKey: String = "", val state: String = "", val workspace: String = "",
    val images: List<String> = emptyList(), val canSteer: Boolean? = null,
    val steers: List<String> = emptyList()) {
    val draftScope get() = session.ifEmpty { projectKey }
    val cursorWindow get() = target.startsWith("cursor:uia-")
    val canAnswer get() = !readOnly && question.isNotBlank() && (cursorWindow || target == "codex:local" || choices.isNotEmpty())
    val canWriteAnswer get() = canAnswer && (target == "codex:local" || freeform)
    companion object {
        fun read(o: JSONObject): Turn {
            val choices = o.getJSONArray("choices")
            return Turn(o.getString("target"), o.getString("title"), o.getString("session"), o.getString("revision"),
                o.getString("prompt"), o.getString("text"), o.getBoolean("busy"), o.getBoolean("stop"),
                o.getString("question"), List(choices.length()) { choices.getString(it) }, o.getBoolean("submit"),
                o.optBoolean("asyncQuestion"), serviceNotice(o.optString("questionHint")), o.optBoolean("questionHidden"),
                o.optBoolean("freeform"), o.optJSONArray("selected")?.let { a -> List(a.length()) { a.getInt(it) } }.orEmpty(),
                o.optBoolean("readOnly"), o.optBoolean("minimized"), o.optString("turnId"),
                o.optLong("startedAt"), o.optLong("finishedAt"), o.optString("projectKey"), o.optString("state"), o.optString("workspace"), o.imageKeys(),
                if (o.has("canSteer")) o.optBoolean("canSteer") else null,
                o.optJSONArray("steers")?.let { a -> List(a.length()) { a.getString(it) } }.orEmpty())
        }
    }
}
// The PC repeats the waiting notice in the view for phones without a dedicated pending message.
internal fun Turn.showHint(task: Task?) = questionHint.isNotBlank() &&
    !(task?.waitingForDesktop == true && task.text == questionHint)

data class PendingJob(val id: String, val text: String)
data class JobLane(val target: String, val session: String, val version: String, val items: List<PendingJob>, val title: String = "", val reason: String = "")
data class Artifact(val key: String, val name: String, val size: Long, val at: Long)
internal val issueStates = setOf("failed", "executionFailed", "unconfirmed", "interrupted")
fun statusText(status: String) = when (status) {
    "queued" -> "排队中"
    "running", "tracking" -> "执行中"
    "done" -> "已完成"
    "question" -> "待回答"
    "stopped" -> "已停止"
    "sending" -> "等待接收确认"
    "unconfirmed" -> "接收情况待核对"
    "executionFailed" -> "执行失败"
    "failed" -> "发送失败"
    "interrupted" -> "跟踪中断"
    "ended" -> "任务已结束"
    else -> "同步中断"
}

// Older PCs and cached receipts can still contain the old wording. Only
// translate known service messages, never rewrite prompts or AI replies.
internal fun serviceNotice(text: String) = when (text) {
    "答案已加入桌面队列，当前轮结束后可能才会收到。" -> "答案已加入 Codex 队列，可能要等本轮任务结束后才会处理。"
    "答案已加入桌面 Codex 队列。" -> "答案已加入 Codex 队列。"
    "桌面已变化，请刷新后重试。" -> "会话已更新，请刷新后重试。"
    "桌面会话已变化，请重新确认。" -> "会话已更新，请重新确认。"
    "桌面会话已更新，请核对后再发送。" -> "会话已更新，请核对后再发送。"
    else -> text
}

internal fun Task.recordText() = when {
    target == "codex:local" && status == "queued" && text == "已加入桌面 Codex 队列，等待原会话接收。请勿重复发送。" ->
        "任务已加入 Codex 队列，请勿重复发送。"
    target == "codex:local" && text == "本轮没有返回正文，请查看桌面 Codex。" -> "本轮没有返回正文，请查看 Codex。"
    status == "failed" -> serviceNotice(text)
    else -> text
}

internal fun taskStatus(o: JSONObject): String {
    val state = o.getString("status")
    if (state == "running" && o.optBoolean("awaitingReceipt")) return "sending"
    if (state != "failed") return state
    return when (o.optString("failure")) {
        "unconfirmed" -> "unconfirmed"
        "execution" -> "executionFailed"
        "delivery" -> "failed"
        else -> if (o.optString("turnId").isNotEmpty()) "executionFailed" else "failed"
    }
}
data class Task(val id: String, val target: String, val session: String, val title: String, val prompt: String,
    val text: String, val status: String, val at: Long, val startedAt: Long = at, val seq: Long = 0,
    val turnId: String = "", val revision: String = "", val artifacts: List<Artifact> = emptyList(),
    val images: List<String> = emptyList(), val steers: List<String> = emptyList(), private val desktopWait: Boolean = false) {
    val waitingForDesktop get() = desktopWait && status == "queued" && target.startsWith("cursor:uia-") && turnId.isEmpty()
    val statusLabel get() = if (waitingForDesktop) "未发送 · 等待解锁" else statusText(status)
    val desktopPending get() = status == "queued" || status == "tracking"
    val inFlight get() = desktopPending || status == "running" || status == "sending"
    val unfinished get() = inFlight || status == "question"
    fun matches(turn: Turn): Boolean {
        if (target != turn.target || session != turn.draftScope) return false
        if (turnId.isNotEmpty() && turn.turnId.isNotEmpty()) {
            if (turnId == turn.turnId) return true
            // A desktop queue receipt can arrive before its view.
            return inFlight && startedAt > maxOf(turn.startedAt, turn.finishedAt) && turn.startedAt > 0
        }
        if (inFlight) return true
        if (maxOf(turn.startedAt, turn.finishedAt) > at) return false
        if (status in issueStates) {
            if (turn.busy || turn.question.isNotBlank()) return false
            if (revision.isNotEmpty()) return revision == turn.revision
            return turn.text.isBlank() && (prompt.trim() == turn.prompt.trim() ||
                turn.session.isEmpty() && turn.projectKey.isNotEmpty())
        }
        if (prompt.trim() != turn.prompt.trim()) return false
        if (status == "question") return turn.question.isNotBlank()
        return turn.text.isNotBlank() && text.trimEnd().endsWith(turn.text.trim()) &&
            (turn.startedAt <= 0 || turn.startedAt >= startedAt - 2000)
    }

    // The receipt and the native chat arrive independently. Keep a new send
    // below the last confirmed answer until the desktop shows this turn.
    internal fun awaitingView(turn: Turn): Boolean {
        if (!inFlight || !matches(turn) || (target != "codex:local" && !turn.cursorWindow)) return false
        if (waitingForDesktop) return true
        if (turnId.isNotBlank() && turn.turnId.isNotBlank()) return turnId != turn.turnId
        if (revision.isNotBlank() && revision == turn.revision) return true
        return !turn.busy && turn.question.isBlank() && prompt.trim() != turn.prompt.trim()
    }

    fun showsCurrentTurn(turn: Turn?): Boolean {
        if (turn == null || target != turn.target || session != turn.session) return false
        // Native clients render the transcript, never queue notices or task copies of question cards.
        if (turn.cursorWindow || target == "codex:local") return false
        if (inFlight) return true
        return prompt.trim() == turn.prompt.trim() && turn.text.isNotBlank() && text.trimEnd().endsWith(turn.text.trim())
    }
    companion object {
        fun read(o: JSONObject) = Task(o.getString("id"), o.getString("target"), o.getString("session"),
            o.getString("title"), o.getString("prompt"), o.getString("text"), taskStatus(o), o.getLong("at"), o.optLong("startedAt", o.getLong("at")),
            o.optLong("seq"), o.optString("turnId"), o.optString("revision"),
            o.optJSONArray("artifacts")?.mapRows { Artifact(it.getString("key"), it.getString("name"),
                it.getLong("size"), it.getLong("at")) }.orEmpty(), o.imageKeys(),
            o.optJSONArray("steers")?.let { a -> List(a.length()) { a.getString(it) } }.orEmpty(),
            // Older PCs set only awaitingReceipt while a native Cursor send is waiting for the desktop.
            o.optBoolean("waitingForDesktop", o.optBoolean("awaitingReceipt")))
    }
}
data class Pc(val endpoint: Endpoint, val status: String = "正在连接", val online: Boolean = false, val code: String = "",
    val controlId: String = "", val controlOk: Boolean = false,
    val windows: List<Window> = emptyList(), val turns: Map<String,Turn> = emptyMap(), val tasks: List<Task> = emptyList(),
    val sessions: Map<String,List<Session>> = emptyMap(),
    val synced: Set<String> = emptySet(), val firstSnapshot: Boolean = false,
    val features: Set<String> = emptySet(), val sequence: Long = 0, val replaying: Boolean = false,
    val via: String = "", val rtt: Long = 0, val mode: RouteMode = RouteMode.AUTO,
    val offlineSince: Long = System.currentTimeMillis(), val busySince: Map<String,Long> = emptyMap(),
    val version: String = "", val maintenance: String = "", val lastOnline: Long = 0, val serverName: String = endpoint.name, val lanes: List<JobLane> = emptyList(),
    val clearedIssues: Set<String> = emptySet()) {
    val connectionLabel get() = if (!online || via.isEmpty()) status
        else via + "在线" + if (rtt > 0) " · " + rtt + " ms" else ""
    // Cached views are for reading only. A new connection must confirm each target.
    fun live(target: String) = online && target in synced && target in turns && windows.any { it.target == target }

    fun disconnected(reason: String, discard: Boolean = false): Pc =
        if (discard) Pc(endpoint, status = reason, mode = mode)
        else copy(online = false, status = reason, via = "", rtt = 0, code = "", synced = emptySet(), firstSnapshot = false,
            offlineSince = if (online) System.currentTimeMillis() else offlineSince,
            sessions = emptyMap(), controlId = "", controlOk = false)

    fun update(m: JSONObject): Pc = when (m.getString("type")) {
        "ready" -> {
            require(m.getInt("v") == 1 && m.getString("pin") == endpoint.pin)
            val features = m.optJSONArray("features")?.let { a -> List(a.length()) { a.getString(it) }.toSet() }.orEmpty()
            val updated = m.optJSONObject("routes")?.let { endpoint.withRoutes(it) } ?: endpoint
            copy(endpoint = updated.copy(name = m.getString("name")), status = "在线", online = true,
                version = m.optString("version"), maintenance = m.optString("maintenance"), serverName = m.getString("name"), lastOnline = System.currentTimeMillis(),
                features = features, lanes = emptyList(), replaying = "delta" in features,
                code = "", synced = emptySet(), firstSnapshot = true, sessions = emptyMap(),
                controlId = "", controlOk = false)
        }
        "outbox" -> copy(lanes = m.getJSONArray("lanes").mapRows { row ->
            JobLane(row.getString("target"), row.getString("session"), row.getString("version"),
                row.getJSONArray("items").mapRows { PendingJob(it.getString("id"), it.getString("text")) }, row.optString("title"), row.optString("reason"))
        })
        "maintenanceState" -> copy(maintenance = m.getString("text"))
        "routes" -> copy(endpoint = endpoint.withRoutes(m.getJSONObject("routes")))
        "synced" -> {
            val high = m.getLong("seq")
            val ids = m.optJSONArray("ids")?.let { a -> List(a.length()) { a.getString(it) }.toSet() }
            // A long-offline task can finish and be pruned before we reconnect.
            // Preserve events newer than this replay's high-water mark.
            copy(sequence = high, replaying = false, tasks = if (ids == null) tasks
                else tasks.filter { it.id in ids || it.seq > high })
        }
        "pending" -> copy(code = m.getString("code"), status = "待电脑确认")
        "controlResult" -> copy(controlId = m.getString("id"), controlOk = m.getBoolean("ok"))
        "windows" -> {
            val list = m.getJSONArray("windows").mapRows {
                Window(it.getString("target"), it.getString("ide"), it.getString("title"), it.optBoolean("agentWindow"))
            }
            // A freshly started desktop sends an empty snapshot before discovery finishes.
            if (firstSnapshot && list.isEmpty()) copy(firstSnapshot = false)
            else {
                val ids = list.map { it.target }.toSet()
                copy(windows = list, turns = turns.filterKeys { it in ids }, synced = synced.intersect(ids),
                    sessions = sessions.filterKeys { it in ids }, busySince = busySince.filterKeys { it in ids }, firstSnapshot = false)
            }
        }
        "view" -> Turn.read(m.getJSONObject("view")).let { turn ->
            val previous = turns[turn.target]
            val start = if (turn.busy && previous?.session == turn.session && previous.turnId == turn.turnId)
                busySince[turn.target] else null
            copy(turns = turns + (turn.target to turn), synced = synced + turn.target,
                busySince = if (turn.busy) busySince + (turn.target to (start ?: System.currentTimeMillis())) else busySince - turn.target)
        }
        "unavailable" -> m.getString("target").let { target ->
            copy(synced = synced - target, sessions = sessions - target)
        }
        "sessions" -> copy(sessions = sessions + (m.getString("target") to m.getJSONArray("rows").mapRows {
            Session(it.getString("key"), it.getString("title"), it.getString("project"), it.getBoolean("selected"),
                it.optString("projectKey"), it.optString("projectLabel"))
        }))
        "task" -> {
            val seq = m.optLong("seq")
            val task = Task.read(m.getJSONObject("task")).copy(seq = seq)
            val cached = tasks.find { it.id == task.id }
            val checkpoint = if (replaying) sequence else maxOf(sequence, seq)
            if (cached == task || cached != null && (seq > 0 && cached.seq > seq ||
                    m.optBoolean("replay") && cached.at >= task.at && cached.seq >= seq)) this
            else copy(sequence = checkpoint, tasks = retainTasks(listOf(task) + tasks.filterNot { it.id == task.id }))
        }
        else -> this
    }
}

internal fun retainTasks(tasks: List<Task>): List<Task> {
    var finished = 0
    return tasks.sortedByDescending { it.at }.filter { it.unfinished || ++finished <= 200 }
}

// Acknowledgements belong to one PC on this phone. Never change the receipt,
// queue state or desktop task. A new attempt in the same chat must still alert.
private fun issueFingerprint(vararg parts: String) = pinOf(parts.joinToString("\u0000").toByteArray())

internal fun Task.issueKey(): String? = when {
    status !in issueStates -> null
    // A desktop failure may arrive in a view before the task receipt.
    status == "executionFailed" && turnId.isNotBlank() -> issueFingerprint("turn",target,session,turnId)
    else -> issueFingerprint("task",target,session,id,status,at.toString())
}

private fun Turn.issueKey() = if (turnId.isNotBlank()) issueFingerprint("turn",target,draftScope,turnId)
    else issueFingerprint("view",target,draftScope,revision,startedAt.toString())

internal fun Pc.clearIssue(key: String): Pc {
    if (key in clearedIssues || !key.isFingerprint()) return this
    return copy(clearedIssues = (listOf(key) + clearedIssues).take(512).toSet())
}

// A native Codex turn with a persisted prompt is a receipt. Old services
// sometimes reported "done" with no assistant output. Keep this a display
// decision only: never alter the stored task, retry it, or advance a queue.
private fun Turn.emptyCodexTurn(task: Task?): Boolean {
    if (target != "codex:local" || session.isBlank() || turnId.isBlank() || prompt.isBlank() ||
        text.isNotBlank() || images.isNotEmpty() || readOnly || minimized || busy ||
        question.isNotBlank() || questionHidden || state !in setOf("", "idle", "done")) return false
    return task == null || (task.target == target && task.session == session && task.turnId == turnId &&
        task.status == "done" && task.images.isEmpty())
}

internal fun Task.hasCodexAnswer() = text.isNotBlank() && text != "本轮没有返回正文，请查看 Codex。" &&
    text != "本轮没有返回正文，请查看桌面 Codex。"

// Old PC releases can send an empty live snapshot when we switch back to a
// completed thread. Only use the matching receipt from this PC as a last resort.
internal fun Turn.savedCodexReply(task: Task?): String? {
    if (task == null || !emptyCodexTurn(task) || !task.hasCodexAnswer() ||
        task.prompt.trim() != prompt.trim() || questionHint.isNotBlank()) return null
    return task.text
}

internal fun Turn.codexReceipt(task: Task?): String? {
    if (!emptyCodexTurn(task) || savedCodexReply(task) != null) return null
    return if (finishedAt > 0) "Codex 已接收。本轮已结束，暂未读到回复。"
        else "Codex 已接收。暂未确认执行结果，请勿重复发送。"
}

internal data class ActivityState(val task: Task?, val state: String, val issueKey: String? = null) {
    val pending get() = state == "question"
    val busy get() = state == "sending" || state == "running" || state == "queued" || state == "tracking"
    val problem get() = state in issueStates
    val label get() = when (state) {
        "queued" -> task?.statusLabel ?: statusText(state)
        "cached" -> "只读缓存"
        "readonly" -> "只读"
        "idle" -> "空闲"
        "received" -> "已接收"
        "answered" -> "已回复"
        "handled" -> "已处理"
        "failed" -> statusText(if (task?.status == "failed") "failed" else "executionFailed")
        else -> statusText(state)
    }
}

// Only consider the newest receipt in this scope. Searching older receipts by
// matching prompt would resurrect a previous failed send after a desktop reply.
internal fun Pc.activity(turn: Turn): ActivityState {
    val task = tasks.firstOrNull { it.target == turn.target && it.session == turn.draftScope }?.takeIf { it.matches(turn) }
    val state = when {
        !live(turn.target) -> "cached"
        turn.readOnly || turn.state == "readonly" -> "readonly"
        turn.question.isNotBlank() || turn.state == "question" -> "question"
        task?.status == "sending" -> "sending"
        task?.desktopPending == true -> task.status
        turn.busy || turn.state == "running" || task?.inFlight == true -> "running"
        turn.state == "failed" || turn.state == "stopped" -> turn.state
        turn.codexReceipt(task) != null -> "received"
        task != null && task.status != "question" -> task.status
        turn.text.isNotBlank() || turn.state == "done" -> "answered"
        else -> "idle"
    }
    if (state !in issueStates) return ActivityState(task, state)
    val key = task?.issueKey() ?: turn.issueKey()
    return if (key in clearedIssues) ActivityState(task, "handled") else ActivityState(task, state, key)
}
