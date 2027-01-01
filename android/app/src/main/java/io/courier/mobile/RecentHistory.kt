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
    val stamps: Map<String, PastTurn> = emptyMap(),
    val version: String = "",
    val taskSeq: Long = 0,
    val degraded: Boolean = false,
    val older: List<PastTurn> = emptyList()
) {
    val weight = (rows + older).sumOf { row ->
        row.id.length + row.prompt.length + row.text.length + row.steps.length +
            row.images.sumOf { it.length } + row.steers.sumOf { it.length }
    }
}

// An idle native view can reach the phone before its row is written to disk.
internal fun HistoryPage.lags(turn: Turn): Boolean {
    if (source == "tasks" || turn.busy || turn.readOnly || turn.question.isNotBlank() ||
        turn.turnId.isBlank() || turn.text.isBlank() && turn.images.isEmpty() || turn.state in setOf("failed", "stopped")) return false
    val row = rows.firstOrNull { it.id == turn.turnId } ?: return true
    fun normalized(value: String) = value.replace("\r\n", "\n").trim()
    val body = normalized(joinAnswer(row.steps, row.text))
    val live = normalized(turn.text)
    val truncated = "…（内容过长，仅显示末段）\n"
    val same = if (row.bodyStamp.isFingerprint()) pinOf(live.toByteArray()) == row.bodyStamp
        else body == live || row.text.startsWith(truncated) && live.endsWith(row.text.removePrefix(truncated))
    return !same || row.images != turn.images || row.steers != turn.steers ||
        normalized(row.prompt) != normalized(turn.prompt)
}

internal fun readHistoryPage(key: HistoryKey, msg: JSONObject, base: HistoryPage? = null): HistoryPage {
    check(msg.getString("target") == key.target && msg.getString("session") == key.session)
    val source = msg.getString("source")
    val version = msg.optString("version")
    check(version.isEmpty() || version.isFingerprint())
    if (msg.optBoolean("unchanged")) {
        check(base != null && version.isNotEmpty() && version == base.version && base.source == source &&
            msg.getJSONArray("rows").length() == 0 && msg.optString("next") == base.next &&
            msg.optLong("taskSeq") == base.taskSeq) { "会话版本已变化" }
        return base
    }
    val stamps = mutableMapOf<String, PastTurn>()
    val codex = source == "codex"
    val rows = msg.getJSONArray("rows").mapRows { item ->
        val reuse = item.optString("reuse")
        val row = if (reuse.isNotBlank()) {
            checkNotNull(base?.takeIf { it.source == source }?.stamps?.get(reuse)) { "历史记录已变化，请重新读取。" }
        } else PastTurn(item.getString("id"), item.optLong("at"), item.userPrompt(codex),
            item.optString("steps"), item.getString("text"), item.optLong("finishedAt"), item.imageKeys(),
            item.steerTexts(codex), item.steerPositions(), taskId = item.optString("taskId"), bodyStamp = item.optString("bodyStamp"))
        val stamp = reuse.ifEmpty { item.optString("stamp") }
        if (stamp.isFingerprint()) stamps[stamp] = row
        row
    }
    check(rows.map { it.id }.toSet().size == rows.size) { "历史记录重复，请重新读取。" }
    return HistoryPage(source, rows, msg.optString("next"), stamps, version, msg.optLong("taskSeq"))
}

internal data class SavedHistory(val key: HistoryKey, val page: HistoryPage, val savedAt: Long)

// Confined to the app's main dispatcher. Freshness only controls revalidation,
// never whether the phone can display a page while it waits for the computer.
internal class RecentHistory(
    private val scope: CoroutineScope,
    private val now: () -> Long,
    private val wallTime: () -> Long = System::currentTimeMillis,
    private val retentionDays: () -> Int? = { null },
    private val changed: (String) -> Unit = {},
    private val priority: (String) -> SessionRank? = { null },
    private val request: suspend (HistoryKey, JSONObject) -> JSONObject
) {
    private data class Head(val id: String, val prompt: String?, val busy: Boolean, val end: Long,
                            val body: String?, val images: List<String>, val steers: List<String>)
    // A client may patch the final answer without changing either timestamp.
    private fun head(turn: Turn) = Head(turn.turnId, if (turn.busy) turn.historyScope(turn.prompt)?.second else turn.prompt,
        turn.busy, turn.finishedAt, turn.text.takeUnless { turn.busy }, turn.images, turn.steers)
    private data class Entry(val page: HistoryPage, val head: Head?, val time: Long, val savedAt: Long)
    private data class Pending(val head: Head, val result: Deferred<HistoryPage>, var completed: PastTurn? = null)
    private val pages = LinkedHashMap<HistoryKey, Entry>(16, 0.75f, true)
    private val pending = mutableMapOf<HistoryKey, Pending>()

    private fun trim() {
        retentionDays()?.let { days ->
            val time = wallTime()
            pages.entries.removeAll { time - it.value.savedAt !in 0L..days * 86_400_000L }
        }
        if (pages.size <= 12 && pages.values.sumOf { it.page.weight } <= 2_000_000) return
        pages.entries.removeAll { it.value.page.weight > 2_000_000 }
        // LinkedHashMap iteration breaks ties by least recent use.
        val ranks = pages.keys.map { it.pin }.distinct().associateWith(priority)
        val score = pages.keys.associateWith { ranks[it.pin]?.invoke(it.target, it.session) ?: 0 }
        val candidates = pages.keys.sortedBy { score.getValue(it) }.iterator()
        while (pages.size > 12 || pages.values.sumOf { it.page.weight } > 2_000_000)
            pages.remove(candidates.next())
    }

    private fun entry(key: HistoryKey): Entry? {
        trim()
        return pages[key]
    }

    fun snapshot(pin: String): List<SavedHistory> {
        trim()
        return pages.filterKeys { it.pin == pin }.map { (key, entry) ->
            SavedHistory(key, entry.page, entry.savedAt)
        }.asReversed()
    }

    fun restore(pin: String, saved: List<SavedHistory>) {
        for (item in saved.asReversed()) {
            if (item.key.pin != pin || item.key in pages) continue
            // Disk pages have no active reader, cursor or trusted sync state.
            pages[item.key] = Entry(item.page, null, 0, item.savedAt)
        }
        trim()
    }

    fun peek(key: HistoryKey) = entry(key)?.page

    // Older pages are for instant/offline display. Only the first page is a
    // versioned base. Never send an old pagination token after a restart.
    fun rememberOlder(key: HistoryKey, source: String, displayed: List<PastTurn>) {
        val entry = entry(key) ?: return
        val page = entry.page
        if (source != page.source || source == "tasks" || page.rows.isEmpty()) return
        val boundary = displayed.indexOfLast { it.id == page.rows.last().id }
        if (boundary < 0) return
        val older = displayed.take(boundary).takeLast(120 - page.rows.size.coerceAtMost(120)).asReversed()
        if (older == page.older) return
        pages[key] = entry.copy(page = page.copy(older = older))
        trim()
        changed(key.pin)
    }

    // Keep stored cursors out of the offline snapshot. A rebuilt range can also shrink.
    fun audited(key: HistoryKey, version: String, older: List<PastTurn>): Boolean {
        val entry = entry(key) ?: return false
        if (version.isEmpty() || entry.page.version != version || key in pending) return false
        val tail = older.take((120 - entry.page.rows.size).coerceAtLeast(0))
        if (tail != entry.page.older) {
            pages[key] = entry.copy(page = entry.page.copy(older = tail))
            trim()
            changed(key.pin)
        }
        return true
    }

    fun disconnect(pin: String) {
        pending.keys.removeAll { it.pin == pin }
        pages.entries.filter { it.key.pin == pin }.forEach { it.setValue(it.value.copy(head = null)) }
    }

    // Keep the final answer when the first page was read during streaming.
    // The next refresh must get a fresh stamp for the completed row.
    fun finish(pin: String, turn: Turn, task: Task?) {
        val key = turn.historyKey(pin)
        if (turn.historyOrigin.isNotEmpty()) return
        val final = turn.finishedRow(task) ?: return
        pending[key]?.completed = final
        val cached = entry(key) ?: return
        if (cached.page.source == "tasks") return
        val page = cached.page
        if (page.rows.firstOrNull()?.id != final.id) return
        if (page.rows.first().bodyStamp.isNotEmpty() && !page.lags(turn)) return
        val row = mergeRecent(page.rows.take(1), listOf(final), fromLiveView = true).single()
        if (page.rows.first() == row) return
        val updated = page.copy(version = "", rows = listOf(row) + page.rows.drop(1),
            stamps = page.stamps.filterValues { it.id != row.id })
        pages[key] = cached.copy(page = updated)
        trim()
        changed(pin)
    }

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

    // Detach any prefetch for this chat. An old response can no longer win
    // the race, and the replacement request never sends reuse fingerprints.
    suspend fun resync(pin: String, turn: Turn): HistoryPage {
        val key = turn.historyKey(pin)
        pending.remove(key)
        return fetch(key, head(turn), entry(key)?.page, false, reportSource = true).await()
    }

    // Request the disputed row without reusing its old stamp. Other rows on
    // the same page can still be served as digest references.
    suspend fun reread(pin: String, turn: Turn): HistoryPage {
        val key = turn.historyKey(pin)
        pending.remove(key)
        val base = entry(key)?.page
        val except = base?.copy(version = "", stamps = base.stamps.filterValues { it.id != turn.turnId })
        return fetch(key, head(turn), except, true, verifyShrink = true).await()
    }

    suspend fun latest(pin: String, turn: Turn, delta: Boolean, verify: Boolean = false): HistoryPage {
        val key = turn.historyKey(pin)
        val head = head(turn)
        pending[key]?.takeIf { it.head == head }?.let { return it.result.await() }
        val cached = entry(key)
        if (!verify && cached?.head == head && now() - cached.time < 3000) return cached.page
        return fetch(key, head, cached?.page, delta).await()
    }

    private fun fetch(key: HistoryKey, head: Head, base: HistoryPage?, delta: Boolean, reportSource: Boolean = false,
                      verifyShrink: Boolean = false): Deferred<HistoryPage> {
        lateinit var job: Deferred<HistoryPage>
        job = scope.async(start = CoroutineStart.LAZY) {
            try {
                val message = obj("type" to "history", "id" to UUID.randomUUID().toString(),
                    "target" to key.target, "session" to key.session, "cursor" to "")
                if (delta) {
                    message.put("known", JSONArray(base?.stamps?.keys.orEmpty().take(6)))
                    if (base != null && base.version.isNotEmpty()) message.put("version", base.version)
                }
                fun active(): Pending = checkNotNull(pending[key]?.takeIf { it.result === job }) { "会话已更新" }
                val response = request(key, message)
                active()
                var page = try {
                    readHistoryPage(key, response, base)
                } catch (e: IllegalStateException) {
                    // A lost delta base is recoverable. Only retry this read once.
                    if (!delta) throw e
                    message.remove("known")
                    message.remove("version")
                    message.put("id", UUID.randomUUID().toString())
                    readHistoryPage(key, request(key, message))
                }
                val final = active().completed ?: base?.rows?.firstOrNull()?.takeIf {
                    it.id == head.id && it.finishedAt > 0 && it.text.isNotBlank() && base.source == page.source &&
                        (page.version.isEmpty() || head.body == joinAnswer(it.steps, it.text))
                }
                if (final != null && page.source != "tasks" && page.rows.firstOrNull()?.id == final.id) {
                    val row = page.rows.first()
                    val text = joinAnswer(row.steps, row.text)
                    val body = joinAnswer(final.steps, final.text)
                    if (text.isBlank() || (body.length > text.length && body.startsWith(text))) {
                        val updated = mergeRecent(listOf(row), listOf(final), fromLiveView = true).single()
                        page = page.copy(rows = listOf(updated) + page.rows.drop(1), version = "",
                            stamps = page.stamps.filterValues { it.id != row.id })
                    }
                }
                if (pending[key]?.result === job) {
                    // Cursor can rewrite the index while still showing a live turn.
                    // A version authenticates that read, not its completeness. Keep
                    // the old page until a second read confirms a single new turn.
                    if (base != null && base.rows.isNotEmpty() && page.source == "cursor" &&
                        key.target.startsWith("cursor:uia-") && page.next.isEmpty() &&
                        (page.rows.isEmpty() && (head.busy || !head.prompt.isNullOrBlank() ||
                            !head.body.isNullOrBlank() || head.id.isNotEmpty()) ||
                         page.rows.singleOrNull()?.id == head.id && base.rows.any { it.id != head.id } &&
                            !reportSource && !verifyShrink)) {
                        pages[key]?.let { pages[key] = it.copy(head = null) }
                        return@async base.copy(degraded = true)
                    }
                    // A temporary task-only fallback cannot supersede native history.
                    if (base != null && (base.source != "tasks" && page.source == "tasks" ||
                            base.rows.isNotEmpty() && page.rows.none { it.hasContent() } && !page.confirmedEmpty(head.id))) {
                        pages[key]?.let { pages[key] = it.copy(head = null) }
                        return@async if (reportSource) page else base.copy(degraded = true)
                    }
                    if (base != null && base.source == page.source && page !== base &&
                        page.rows.isNotEmpty() && page.next.isNotEmpty() && !reportSource) {
                        // Carry over only a continuous suffix, never bridge a page gap.
                        val previous = base.rows + base.older
                        val index = previous.indexOfFirst { it.id == page.rows.last().id }
                        if (index >= 0 && index < previous.lastIndex)
                            page = page.copy(older = previous.drop(index + 1).filter { old ->
                                page.rows.none { it.id == old.id }
                            }.take((120 - page.rows.size).coerceAtLeast(0)))
                    }
                    pages[key] = Entry(page, head, now(), wallTime())
                    trim()
                    changed(key.pin)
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
