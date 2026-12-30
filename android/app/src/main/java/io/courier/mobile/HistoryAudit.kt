package io.courier.mobile

import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

internal fun HistoryPage.confirmedEmpty(id: String) =
    version.isNotBlank() && source != "tasks" && id.isEmpty() && rows.isEmpty() && next.isEmpty() && !degraded

// Replace the whole verified range. A merge by ID alone would retain deleted
// children after regeneration, and old attachments on shorter edits.
internal fun HistoryPage.replaceHead(existing: List<PastTurn>): List<PastTurn> {
    val recent = rows.asReversed()
    if (next.isEmpty() || rows.isEmpty()) return recent
    val boundary = existing.indexOfLast { it.id == rows.last().id }
    val prefix = if (boundary >= 0) existing.take(boundary) else older.asReversed()
    return prefix.filterNot { old -> rows.any { it.id == old.id } } + recent
}

internal data class VerifiedRange(val older: List<PastTurn>, val next: String)

// Owned by one visible session and connection. Reuse only complete, ordered pages.
// Unopened pages are scanned as digests, paced by the caller, never downloaded in bulk.
internal class HistoryAudit(private val key: HistoryKey) {
    private val loaded = linkedMapOf<String, HistoryPage>()
    private val index = linkedMapOf<String, String>()
    val indexed get() = index.size
    private fun message(cursor: String) = obj("type" to "history", "id" to UUID.randomUUID().toString(),
        "target" to key.target, "session" to key.session, "cursor" to cursor, "versioned" to true)

    suspend fun scan(head: HistoryPage, count: Int, request: suspend (JSONObject) -> JSONObject,
                     install: (VerifiedRange) -> Boolean) {
        require(head.version.isFingerprint() && head.source != "tasks")
        val seen = mutableSetOf<String>()
        val ids = head.rows.mapTo(mutableSetOf()) { it.id }
        val tail = mutableListOf<PastTurn>()
        var cursor = head.next
        var weight = 0
        val keep = linkedMapOf<String, HistoryPage>()
        while (cursor.isNotEmpty() && ids.size < count) {
            check(seen.add(cursor))
            val prior = loaded[cursor]
            val msg = message(cursor)
            if (prior != null) msg.put("version", prior.version).put("known", JSONArray(prior.stamps.keys.take(6)))
            val part = readHistoryPage(key, request(msg), prior)
            check(part.source == head.source && part.version.isNotEmpty())
            check(part.rows.isNotEmpty() || part.next.isEmpty())
            check(part.rows.all { it.id.isNotBlank() && ids.add(it.id) })
            tail.addAll(part.rows)
            weight += part.weight
            if (weight <= 2_000_000 && keep.size < 20) keep[cursor] = part
            cursor = part.next
        }
        if (seen.isNotEmpty()) {
            val checkHead = request(message("").put("version", head.version))
            check(checkHead.optBoolean("unchanged") && readHistoryPage(key, checkHead, head) === head)
        }
        if (!install(VerifiedRange(tail, cursor))) return
        loaded.clear()
        loaded.putAll(keep)
        index.clear()
        index[""] = head.version
        for ((id, page) in keep) index[id] = page.version
        while (cursor.isNotEmpty()) {
            check(seen.add(cursor))
            val reply = request(message(cursor).put("audit", true))
            check(reply.getString("target") == key.target && reply.getString("session") == key.session &&
                reply.getString("source") == head.source && reply.getString("version").isFingerprint() &&
                reply.getInt("count") in 0..6 && reply.getJSONArray("rows").length() == 0)
            if (index.size < 2048) index[cursor] = reply.getString("version")
            cursor = reply.getString("next")
        }
    }
}
