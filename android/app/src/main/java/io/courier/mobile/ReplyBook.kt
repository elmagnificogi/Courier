package io.courier.mobile

import android.content.Context
import androidx.compose.runtime.mutableStateMapOf
import org.json.JSONArray
import org.json.JSONObject

// A completed turn can arrive as a view, a task, a task with attachments and
// again during replay. Keep a bounded set of IDs, independent of notifications.
internal class ReplyIndex(raw: String? = null) {
    private val known = linkedMapOf<String, String>()
    var synced = false
        private set

    init {
        if (raw != null) runCatching {
            val data = JSONObject(raw)
            val entries = data.getJSONArray("entries")
            for (i in 0 until entries.length()) {
                val row = entries.getJSONArray(i)
                known[row.getString(0)] = row.getString(1)
            }
            synced = data.optBoolean("synced")
        }
    }

    fun encode() = obj("synced" to synced, "entries" to JSONArray(known.map { (key, tag) ->
        JSONArray(listOf(key, tag))
    })).toString()

    fun finishReplay() { synced = true }

    fun receive(tag: String, key: String, replay: Boolean): Boolean {
        if (key in known) return false
        known[key] = if (replay && !synced) "" else tag
        // The PC retains 200 finished tasks. Leave space for native-only turns.
        while (known.size > 512) known.remove(known.keys.first())
        return true
    }

    fun markRead(tag: String): Boolean {
        if (tag !in known.values) return false
        known.entries.forEach { if (it.value == tag) it.setValue("") }
        return true
    }

    fun counts() = known.values.filter(String::isNotEmpty).groupingBy { it }.eachCount()
    fun pending(key: String) = !known[key].isNullOrEmpty()
}

internal fun replyKey(tag: String, id: String) = pinOf((tag + "\u0000" + id).toByteArray())

internal class ReplyBook(app: CourierApp) {
    private val prefs = app.getSharedPreferences("sessions", Context.MODE_PRIVATE)
    private val index = mutableMapOf<String, ReplyIndex>()
    private val counts = mutableStateMapOf<String, Map<String, Int>>()

    fun load(pin: String) {
        if (pin in index) return
        val data = ReplyIndex(prefs.getString("$pin.replies", null))
        index[pin] = data
        counts[pin] = data.counts()
    }

    fun forget(pin: String) {
        index.remove(pin)
        counts.remove(pin)
        prefs.edit().remove("$pin.replies").apply()
    }

    private fun save(pin: String, data: ReplyIndex) {
        counts[pin] = data.counts()
        prefs.edit().putString("$pin.replies", data.encode()).apply()
    }

    fun finishReplay(pc: Pc) {
        val pin = pc.endpoint.pin
        val data = index[pin] ?: return
        // An upgrade may start from an existing delta checkpoint. Seed cached
        // completions too, so a later full replay cannot resurrect old badges.
        if (!data.synced) {
            for (t in pc.tasks) if (t.status == "done" && t.session.isNotBlank()) {
                val tag = Destination(pin, t.target, t.session).tag
                data.receive(tag, replyKey(tag, t.turnId.ifEmpty { t.id }), replay = true)
            }
            data.finishReplay()
        }
        save(pin, data)
    }

    fun receive(d: Destination, row: String, replay: Boolean): Boolean {
        if (row.isBlank() || d.session.isBlank()) return true
        val data = index[d.pin] ?: return true
        val tag = d.tag
        val fresh = data.receive(tag, replyKey(tag, row), replay)
        if (fresh && !replay) save(d.pin, data)
        return fresh
    }

    fun markRead(d: Destination) {
        val data = index[d.pin] ?: return
        if (data.markRead(d.tag)) save(d.pin, data)
    }

    fun count(d: Destination) = counts[d.pin]?.get(d.tag) ?: 0
    fun tags(pin: String) = counts[pin]?.keys.orEmpty()

    fun firstUnread(d: Destination, pc: Pc): String? {
        if (count(d) == 0) return null
        val data = index[d.pin] ?: return null
        val tag = d.tag
        return pc.tasks.asReversed().firstOrNull {
            it.target == d.target && it.session == d.session && it.status == "done" &&
                data.pending(replyKey(tag, it.turnId.ifEmpty { it.id }))
        }?.let { it.turnId.ifEmpty { it.id } } ?: pc.turns[d.target]?.takeIf {
            it.draftScope == d.session && data.pending(replyKey(tag, it.turnId))
        }?.turnId
    }
}

// Only the paired PC receives the hashed conversation key, row ID and scroll
// offset. An empty anchor is an explicit "at bottom" marker, including offline.
internal data class ReadingPosition(val scope: String, val anchor: String, val offset: Int, val stamp: Long) {
    fun encode() = obj("scope" to scope, "anchor" to anchor, "offset" to offset, "stamp" to stamp)
}

internal fun CourierApp.syncReading(pin: String, remote: JSONArray) {
    val prefs = getSharedPreferences("sessions", Context.MODE_PRIVATE)
    val edit = prefs.edit()
    val stamps = mutableMapOf<String, Long>()
    for (i in 0 until remote.length()) {
        val item = remote.optJSONObject(i) ?: continue
        val scope = item.optString("scope").takeIf { it.isFingerprint() } ?: continue
        val key = "$pin.$scope"
        val stamp = item.optLong("stamp")
        stamps[scope] = stamp
        if (stamp <= prefs.getLong("$key.stamp", 0)) continue
        edit.putLong("$key.stamp", stamp)
        val anchor = item.optString("anchor")
        if (anchor.isBlank()) edit.remove("$key.read").remove("$key.offset")
        else edit.putString("$key.read", anchor).putInt("$key.offset", item.optInt("offset"))
    }
    edit.apply()
    val local = prefs.all.mapNotNull { (name, value) ->
        if (!name.startsWith("$pin.") || !name.endsWith(".stamp") || value !is Long) return@mapNotNull null
        val scope = name.removePrefix("$pin.").removeSuffix(".stamp")
        if (!scope.isFingerprint()) return@mapNotNull null
        val key = "$pin.$scope"
        ReadingPosition(scope, prefs.getString("$key.read", null).orEmpty(), prefs.getInt("$key.offset", 0), value)
    }.sortedByDescending { it.stamp }.take(200)
    local.filter { it.stamp > (stamps[it.scope] ?: 0) }.chunked(24).forEach { sendPositions(pin, it) }
}

internal fun CourierApp.sendPositions(pin: String, positions: List<ReadingPosition>) {
    val pc = pcs[pin] ?: return
    if (pc.online && "reading" in pc.features)
        send(pin, obj("type" to "reading", "rows" to JSONArray(positions.map { it.encode() })))
}
