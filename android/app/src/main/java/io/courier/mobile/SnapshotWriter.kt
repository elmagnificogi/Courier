package io.courier.mobile

import java.util.IdentityHashMap
import org.json.JSONArray
import org.json.JSONObject

internal class CacheRecord(val bytes: ByteArray) {
    val digest by lazy(LazyThreadSafetyMode.NONE) { pinOf(bytes) }
    constructor(row: JSONObject) : this(row.toString().toByteArray())
}

internal typealias SessionRank = (String, String) -> Int

// Confined to the cache I/O executor, one writer per paired PC. Cache only
// objects that made the last snapshot. Never store live control credentials.
internal class SnapshotWriter {
    private var saved = IdentityHashMap<Any, CacheRecord>()
    private var indexes = mapOf<String, EncodedList>()
    private data class EncodedList(val source: SavedSessionList, val data: CacheRecord, val cap: Int,
                                   val truncatedRank: CachePriority?)

    private fun turn(t: Turn) =
        obj("target" to t.target, "title" to t.title, "session" to t.session, "revision" to "",
            "prompt" to t.prompt, "finalStart" to t.finalStart, "text" to (if (t.cursorApproval) "" else t.text),
            "question" to t.question, "choices" to JSONArray(),
            "busy" to false, "stop" to false, "submit" to false, "readOnly" to true,
            "cursorApproval" to t.cursorApproval, "codexApproval" to t.codexApproval,
            "images" to JSONArray(t.images), "turnId" to t.turnId, "startedAt" to t.startedAt, "finishedAt" to t.finishedAt,
            "workspace" to t.workspace, "projectKey" to t.projectKey,
            "steers" to JSONArray(t.steers), "steerOffsets" to JSONArray(t.steerOffsets))

    private fun task(t: Task): JSONObject {
        val row = obj("id" to t.id, "target" to t.target, "session" to t.session, "title" to t.title,
            "prompt" to t.prompt, "finalStart" to t.finalStart, "text" to (t.approval?.notice ?: t.text), "status" to t.status, "startedAt" to t.startedAt,
            "at" to t.at, "seq" to t.seq, "turnId" to t.turnId, "images" to JSONArray(t.images),
            "artifacts" to JSONArray(t.artifacts.map { obj("name" to it.name, "size" to it.size, "at" to it.at, "key" to it.key) }))
        if (t.waitingForDesktop) row.put("waitingForDesktop", true)
        if (t.steers.isNotEmpty() && t.approval == null)
            row.put("steers", JSONArray(t.steers)).put("steerOffsets", JSONArray(t.steerOffsets))
        if (t.cursorApproval) row.put("cursorApproval", true)
        if (t.codexApproval) row.put("codexApproval", true)
        return row
    }

    private fun message(row: PastTurn) =
        obj("id" to row.id, "taskId" to row.taskId, "at" to row.at, "finishedAt" to row.finishedAt,
            "prompt" to row.prompt, "text" to row.text, "steps" to row.steps, "images" to JSONArray(row.images),
            "steers" to JSONArray(row.steers), "steerOffsets" to JSONArray(row.steerOffsets))

    private fun session(s: Session) =
        obj("key" to s.key, "project" to s.project, "title" to s.title, "selected" to s.selected).apply {
            if (s.projectKey.isNotEmpty()) put("projectKey", s.projectKey)
            if (s.projectLabel.isNotEmpty()) put("projectLabel", s.projectLabel)
        }

    private fun index(target: String, source: SavedSessionList, cap: Int, now: Long, rank: SessionRank,
                      retained: MutableMap<String, EncodedList>): CacheRecord? {
        val previous = indexes[target]
        if (previous != null && previous.source.rows === source.rows && previous.source.savedAt == source.savedAt &&
            previous.source.version == source.version && previous.data.bytes.size <= cap &&
            (previous.truncatedRank == null || previous.cap >= cap && previous.truncatedRank == rank)) {
            retained[target] = previous
            return previous.data
        }
        val rows = source.rows
        val metadata = obj("target" to target, "savedAt" to (source.savedAt ?: now))
        val allowance = cap - metadata.toString().toByteArray().size - 96
        if (allowance < 1) return null
        val encoded = mutableMapOf<Int, Pair<JSONObject, Int>>()
        fun pack(order: List<Int>, skipLarge: Boolean = false): List<Int> {
            var remaining = allowance
            val chosen = mutableListOf<Int>()
            for (i in order) {
                val (_, size) = encoded.getOrPut(i) {
                    val data = session(rows[i])
                    data to (data.toString().toByteArray().size + 1)
                }
                if (size > remaining) {
                    if (skipLarge && remaining >= 48) continue
                    break
                }
                remaining -= size
                chosen.add(i)
            }
            return chosen
        }
        var chosen = pack(rows.indices.toList())
        if (chosen.size != rows.size) {
            // Only truncated lists need preference lookups. Restore the selected
            // subset in PC order and never advertise a complete delta base.
            val scores = rows.map { rank(target, it.key) + if (it.selected) 512 else 0 }
            chosen = pack(rows.indices.sortedByDescending { scores[it] }, skipLarge = true).sorted()
        }
        if (chosen.isEmpty()) return null
        val array = JSONArray()
        for (i in chosen) array.put(encoded.getValue(i).first)
        if (chosen.size == rows.size && source.version != null) metadata.put("version", source.version)
        val data = CacheRecord(metadata.put("rows", array))
        if (source.savedAt != null && (chosen.size == rows.size || rank is CachePriority))
            retained[target] = EncodedList(source, data, cap, if (chosen.size == rows.size) null else rank as CachePriority)
        return data
    }

    fun build(pc: Pc, limit: Int, now: Long, history: List<SavedHistory> = emptyList(),
              rank: SessionRank = { _, _ -> 0 }): Map<String, CacheRecord>? {
        val rows = linkedMapOf<String, CacheRecord>()
        val keep = IdentityHashMap<Any, CacheRecord>()
        val lists = mutableMapOf<String, EncodedList>()
        var remaining = limit - 192
        fun add(slot: String, item: Any, create: () -> JSONObject): Boolean {
            val record = saved[item] ?: CacheRecord(create())
            if (record.bytes.size + 1 > remaining) return false
            remaining -= record.bytes.size + 1
            rows[slot] = record
            keep[item] = record
            return true
        }
        for ((i, w) in pc.windows.withIndex()) {
            if (!add("windows/$i", w) {
                obj("target" to w.target, "ide" to w.ide, "title" to w.title, "agentWindow" to w.agentWindow)
            }) return null
            val t = pc.turns[w.target] ?: continue
            if (!add("turns/$i", t) { turn(t) }) return null
        }
        var tasks = 0
        fun addTask(t: Task) {
            if (add("tasks/$tasks", t) { task(t) }) tasks++
        }
        pc.tasks.filter { it.unfinished }.forEach(::addTask)

        var budget = remaining / 4
        val candidates = pc.windows.mapIndexedNotNull { i, w ->
            val stable = pc.listForCache(w.target)
            if (stable.rows.isEmpty()) null else Triple(i, w.target, stable)
        }.sortedBy { it.third.rows.size }
        for ((n, entry) in candidates.withIndex()) {
            val (slot, target, stable) = entry
            val share = minOf(768 * 1024, budget / (candidates.size - n))
            // Small changes in streamed text shouldn't repack a full index.
            val cap = (if (share >= 32768) share / 4096 * 4096 else share) - 1
            val data = index(target, stable, cap, now, rank, lists) ?: continue
            rows["sessions/$slot"] = data
            budget -= data.bytes.size + 1
            remaining -= data.bytes.size + 1
        }
        var pages = 0
        val priorities = history.associate { it.key to rank(it.key.target, it.key.session) }
        for ((key, page, savedAt) in history.sortedByDescending { priorities[it.key] }) {
            if (key.pin != pc.endpoint.pin || key.session.isBlank() || page.source !in setOf("codex", "cursor")) continue
            val active = pc.turns[key.target]?.takeIf { it.historyKey(key.pin) == key }
            val header = CacheRecord(obj("target" to key.target, "session" to key.session, "workspace" to key.workspace,
                "source" to page.source, "savedAt" to savedAt))
            val cost = header.bytes.size + 12
            if (cost >= remaining) continue
            remaining -= cost
            rows["history/$pages"] = header
            var count = 0
            for (row in (page.rows + page.older).take(120)) {
                if (!row.hasContent() || row.id.isBlank()) continue
                if (active != null && (active.approval != null || active.questionHidden) &&
                    (active.turnId.isBlank() || row.id == active.turnId)) continue
                if (!add("messages/$pages/$count", row) { message(row) }) break
                count++
            }
            if (count == 0) {
                rows.remove("history/$pages")
                remaining += cost
            } else {
                pages++
                if (pages == 12) break
            }
        }
        pc.tasks.filterNot { it.unfinished }.forEach(::addTask)
        val sequence = if (tasks == pc.tasks.size && !pc.replaying) pc.sequence else 0L
        val manifest = JSONArray()
        for ((id, data) in rows) manifest.put(obj("key" to id, "digest" to data.digest))
        rows["snapshot"] = CacheRecord(obj("v" to 1, "savedAt" to now, "sequence" to sequence, "records" to manifest))
        saved = keep
        indexes = lists
        return rows
    }
}
