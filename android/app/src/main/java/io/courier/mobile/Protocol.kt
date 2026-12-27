package io.courier.mobile

import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest

fun obj(vararg values: Pair<String, Any>) = JSONObject().apply { values.forEach { put(it.first, it.second) } }
private fun String.isFingerprint() = matches(Regex("[0-9a-f]{64}"))
fun pinOf(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
fun <T> JSONArray.mapRows(read: (JSONObject) -> T) = List(length()) { read(getJSONObject(it)) }

data class Endpoint(val host: String, val port: Int, val pin: String, val name: String) {
    fun saved() = obj("host" to host, "port" to port, "pin" to pin, "name" to name)
    companion object {
        fun parse(o: JSONObject): Endpoint {
            val host = o.getString("host")
            val parts = host.split(".")
            require(parts.size == 4 && parts.all { it.toIntOrNull() in 0..255 && it.toInt().toString() == it })
            require(parts[0].toInt() in 1..223 && parts[0] != "127")
            return Endpoint(host, o.getInt("port").also { require(it in 1024..65535) },
                o.getString("pin").also { require(it.isFingerprint()) }, o.getString("name").take(50))
        }
        fun pairing(raw: String): Pair<Endpoint, String> {
            require(raw.length < 2048)
            val o = JSONObject(raw)
            require(o.getInt("v") == 1)
            return parse(o) to o.getString("token").also { require(it.isFingerprint()) }
        }
    }
}

data class Window(val target: String, val ide: String, val title: String)
data class Session(val key: String, val title: String, val project: String, val selected: Boolean)
data class Turn(val target: String, val title: String, val session: String, val revision: String, val prompt: String,
    val text: String, val busy: Boolean, val stop: Boolean, val question: String, val choices: List<String>, val submit: Boolean,
    val asyncQuestion: Boolean = false, val questionHint: String = "", val questionHidden: Boolean = false,
    val freeform: Boolean = false, val selected: List<Int> = emptyList(),
    val readOnly: Boolean = false, val minimized: Boolean = false) {
    val cursorWindow get() = target.startsWith("cursor:uia-")
    val canAnswer get() = !readOnly && question.isNotBlank() && (cursorWindow || target == "codex:local")
    companion object {
        fun read(o: JSONObject): Turn {
            val choices = o.getJSONArray("choices")
            return Turn(o.getString("target"), o.getString("title"), o.getString("session"), o.getString("revision"),
                o.getString("prompt"), o.getString("text"), o.getBoolean("busy"), o.getBoolean("stop"),
                o.getString("question"), List(choices.length()) { choices.getString(it) }, o.getBoolean("submit"),
                o.optBoolean("asyncQuestion"), o.optString("questionHint"), o.optBoolean("questionHidden"),
                o.optBoolean("freeform"), o.optJSONArray("selected")?.let { a -> List(a.length()) { a.getInt(it) } }.orEmpty(),
                o.optBoolean("readOnly"), o.optBoolean("minimized"))
        }
    }
}
data class Task(val id: String, val target: String, val session: String, val title: String, val prompt: String,
    val text: String, val status: String, val at: Long) {
    val desktopPending get() = status == "queued" || status == "tracking"
    val inFlight get() = desktopPending || status == "running"
    fun showsCurrentTurn(turn: Turn?): Boolean {
        if (turn == null || target != turn.target || session != turn.session) return false
        if (turn.cursorWindow) return false
        // Local Codex publishes one coherent view for chat. Only the initial queue
        // receipt may precede it. Task history can contain a text copy of a card.
        if (target == "codex:local") {
            return status == "queued" && turn.question.isBlank() && prompt.trim() != turn.prompt.trim()
        }
        if (inFlight) return true
        return prompt.trim() == turn.prompt.trim() && turn.text.isNotBlank() && text.trimEnd().endsWith(turn.text.trim())
    }
    companion object {
        fun read(o: JSONObject) = Task(o.getString("id"), o.getString("target"), o.getString("session"),
            o.getString("title"), o.getString("prompt"), o.getString("text"), o.getString("status"), o.getLong("at"))
    }
}
data class Pc(val endpoint: Endpoint, val status: String = "正在连接", val online: Boolean = false, val code: String = "",
    val controlId: String = "", val controlOk: Boolean = false,
    val windows: List<Window> = emptyList(), val turns: Map<String,Turn> = emptyMap(), val tasks: List<Task> = emptyList(),
    val sessions: Map<String,List<Session>> = emptyMap(),
    val synced: Set<String> = emptySet(), val firstSnapshot: Boolean = false) {
    // Cached views are for reading only. A new connection must confirm each target.
    fun live(target: String) = online && target in synced && target in turns && windows.any { it.target == target }

    fun disconnected(reason: String, discard: Boolean = false): Pc =
        if (discard) Pc(endpoint, status = reason)
        else copy(online = false, status = reason, code = "", synced = emptySet(), firstSnapshot = false,
            sessions = emptyMap(), controlId = "", controlOk = false)

    fun update(m: JSONObject): Pc = when (m.getString("type")) {
        "ready" -> {
            require(m.getInt("v") == 1 && m.getString("pin") == endpoint.pin)
            copy(endpoint = endpoint.copy(name = m.getString("name")), status = "在线", online = true,
                code = "", synced = emptySet(), firstSnapshot = true, sessions = emptyMap(),
                controlId = "", controlOk = false)
        }
        "pending" -> copy(code = m.getString("code"), status = "待电脑确认")
        "controlResult" -> copy(controlId = m.getString("id"), controlOk = m.getBoolean("ok"))
        "windows" -> {
            val list = m.getJSONArray("windows").mapRows { Window(it.getString("target"), it.getString("ide"), it.getString("title")) }
            // A freshly started desktop sends an empty snapshot before discovery finishes.
            if (firstSnapshot && list.isEmpty()) copy(firstSnapshot = false)
            else {
                val ids = list.map { it.target }.toSet()
                copy(windows = list, turns = turns.filterKeys { it in ids }, synced = synced.intersect(ids),
                    sessions = sessions.filterKeys { it in ids }, firstSnapshot = false)
            }
        }
        "view" -> Turn.read(m.getJSONObject("view")).let { turn ->
            copy(turns = turns + (turn.target to turn), synced = synced + turn.target)
        }
        "unavailable" -> m.getString("target").let { target ->
            copy(synced = synced - target, sessions = sessions - target)
        }
        "sessions" -> copy(sessions = sessions + (m.getString("target") to m.getJSONArray("rows").mapRows {
            Session(it.getString("key"), it.getString("title"), it.getString("project"), it.getBoolean("selected"))
        }))
        "task" -> {
            val task = Task.read(m.getJSONObject("task"))
            val cached = tasks.find { it.id == task.id }
            if (cached == task || (m.optBoolean("replay") && cached != null && cached.at > task.at)) this
            else copy(tasks = (listOf(task) + tasks.filterNot { it.id == task.id }).sortedByDescending { it.at }.take(200))
        }
        else -> this
    }
}
