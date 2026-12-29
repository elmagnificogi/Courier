package io.courier.mobile

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

internal data class HistoryKey(val pin: String, val target: String, val session: String, val workspace: String)
internal fun Turn.historyKey(pin: String) = HistoryKey(pin, target, historySession, workspace)

internal data class HistoryPage(
    val source: String,
    val rows: List<PastTurn>, // newest first, just like the wire format
    val next: String,
    val stamps: Map<String, PastTurn> = emptyMap()
) {
    val weight = rows.sumOf { row ->
        row.id.length + row.prompt.length + row.text.length + row.steps.length + row.images.sumOf { it.length }
    }
}

internal fun readHistoryPage(key: HistoryKey, msg: JSONObject, base: HistoryPage? = null): HistoryPage {
    check(msg.getString("target") == key.target && msg.getString("session") == key.session)
    val source = msg.getString("source")
    val stamps = mutableMapOf<String, PastTurn>()
    val rows = msg.getJSONArray("rows").mapRows { item ->
        val reuse = item.optString("reuse")
        val row = if (reuse.isNotBlank()) {
            checkNotNull(base?.takeIf { it.source == source }?.stamps?.get(reuse)) { "历史记录已变化，请重新读取。" }
        } else PastTurn(item.getString("id"), item.optLong("at"), item.getString("prompt"),
            item.optString("steps"), item.getString("text"), item.optLong("finishedAt"), item.imageKeys())
        val stamp = reuse.ifEmpty { item.optString("stamp") }
        if (stamp.isFingerprint()) stamps[stamp] = row
        row
    }
    return HistoryPage(source, rows, msg.optString("next"), stamps)
}

// Confined to the app's main dispatcher. Only the newest page lives beyond
// the screen. Neither the transcript nor its continuation cursor is persisted.
internal class RecentHistory(
    private val scope: CoroutineScope,
    private val now: () -> Long,
    private val request: suspend (HistoryKey, JSONObject) -> JSONObject
) {
    private data class Head(val id: String, val prompt: String?, val busy: Boolean, val end: Long)
    private fun head(turn: Turn) = Head(turn.turnId, turn.historyScope(turn.prompt)?.second, turn.busy, turn.finishedAt)
    private data class Entry(val page: HistoryPage, val head: Head, val time: Long)
    private data class Pending(val head: Head, val result: Deferred<HistoryPage>)
    private val pages = LinkedHashMap<HistoryKey, Entry>(16, 0.75f, true)
    private val pending = mutableMapOf<HistoryKey, Pending>()

    private fun entry(key: HistoryKey): Entry? {
        val time = now()
        pages.entries.removeAll { time - it.value.time >= 10 * 60_000 }
        return pages[key]
    }

    fun peek(key: HistoryKey) = entry(key)?.page

    fun clear(pin: String? = null) {
        pages.keys.removeAll { pin == null || it.pin == pin }
        // Detach requests rather than cancelling their protocol listeners. A
        // late reply must never refill cleared data or bleed into a new pairing.
        pending.keys.removeAll { pin == null || it.pin == pin }
    }

    fun prefetch(pin: String, turn: Turn, delta: Boolean) {
        val key = turn.historyKey(pin)
        if (key in pending || pending.keys.count { it.pin == pin } >= 2) return
        val cached = entry(key)
        if (cached?.head == head(turn) && now() - cached.time < 60_000) return
        fetch(key, head(turn), cached?.page, delta)
    }

    suspend fun latest(pin: String, turn: Turn, delta: Boolean): HistoryPage {
        val key = turn.historyKey(pin)
        val head = head(turn)
        pending[key]?.takeIf { it.head == head }?.let { return it.result.await() }
        val cached = entry(key)
        if (cached?.head == head && now() - cached.time < 3000) return cached.page
        return fetch(key, head, cached?.page, delta).await()
    }

    private fun fetch(key: HistoryKey, head: Head, base: HistoryPage?, delta: Boolean): Deferred<HistoryPage> {
        lateinit var job: Deferred<HistoryPage>
        job = scope.async(start = CoroutineStart.LAZY) {
            try {
                val message = obj("type" to "history", "id" to UUID.randomUUID().toString(),
                    "target" to key.target, "session" to key.session, "cursor" to "")
                if (delta) message.put("known", JSONArray(base?.stamps?.keys.orEmpty().take(6)))
                val page = readHistoryPage(key, request(key, message), base)
                if (pending[key]?.result === job) {
                    // A temporary task-only fallback cannot supersede native history.
                    if (base != null && base.source != "tasks" && page.source == "tasks") return@async base
                    pages[key] = Entry(page, head, now())
                    while (pages.size > 12 || pages.values.sumOf { it.page.weight } > 2_000_000)
                        pages.remove(pages.keys.first())
                }
                page
            } finally {
                if (pending[key]?.result === job) pending.remove(key)
            }
        }
        pending[key] = Pending(head, job)
        job.start()
        return job
    }
}
