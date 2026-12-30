package io.courier.mobile

import android.database.sqlite.SQLiteDatabase
import android.os.Handler
import android.os.Looper
import android.util.AtomicFile
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

// An allowlist deliberately excludes endpoints, credentials, control revisions,
// question choices and file attachments. Only a fresh view can authorize writes.
internal object SnapshotCodec {
    fun encode(pc: Pc, limit: Int, now: Long, history: List<SavedHistory> = emptyList()): ByteArray? {
        val windows = JSONArray()
        val turns = JSONArray()
        val tasks = JSONArray()
        pc.windows.forEach { w ->
            windows.put(obj("target" to w.target, "ide" to w.ide, "title" to w.title, "agentWindow" to w.agentWindow))
            pc.turns[w.target]?.let { t ->
                turns.put(obj("target" to t.target, "title" to t.title, "session" to t.session, "revision" to "",
                    "prompt" to t.prompt, "finalStart" to t.finalStart, "text" to (if (t.cursorApproval) "" else t.text),
                    "question" to t.question, "choices" to JSONArray(),
                    "busy" to false, "stop" to false, "submit" to false, "readOnly" to true,
                    "cursorApproval" to t.cursorApproval, "codexApproval" to t.codexApproval,
                    "images" to JSONArray(t.images), "turnId" to t.turnId, "startedAt" to t.startedAt, "finishedAt" to t.finishedAt,
                    "workspace" to t.workspace, "projectKey" to t.projectKey,
                    "steers" to JSONArray(t.steers), "steerOffsets" to JSONArray(t.steerOffsets)))
            }
        }
        val root = obj("v" to 1, "savedAt" to now, "windows" to windows, "turns" to turns, "tasks" to tasks)
        var remaining = limit - root.toString().toByteArray().size - 64
        if (remaining < 0) return null
        fun addTask(t: Task) {
            val row = obj("id" to t.id, "target" to t.target, "session" to t.session, "title" to t.title,
                "prompt" to t.prompt, "finalStart" to t.finalStart, "text" to (t.approval?.notice ?: t.text), "status" to t.status, "startedAt" to t.startedAt,
                "at" to t.at, "seq" to t.seq, "turnId" to t.turnId, "images" to JSONArray(t.images),
                "artifacts" to JSONArray(t.artifacts.map { obj("name" to it.name, "size" to it.size, "at" to it.at, "key" to it.key) }))
            if (t.waitingForDesktop) row.put("waitingForDesktop", true)
            if (t.steers.isNotEmpty() && t.approval == null)
                row.put("steers", JSONArray(t.steers)).put("steerOffsets", JSONArray(t.steerOffsets))
            if (t.cursorApproval) row.put("cursorApproval", true)
            if (t.codexApproval) row.put("codexApproval", true)
            val size = row.toString().toByteArray().size + 1
            if (size > remaining) return
            remaining -= size
            tasks.put(row)
        }
        pc.tasks.filter { it.unfinished }.forEach(::addTask)
        // Most recently used pages first. Save only display fields, never
        // continuation tokens, protocol stamps or approval controls.
        val pages = JSONArray()
        for ((key, page, savedAt) in history) {
            if (key.pin != pc.endpoint.pin || key.session.isBlank() || page.source !in setOf("codex", "cursor")) continue
            val active = pc.turns[key.target]?.takeIf { it.historyKey(key.pin) == key }
            val rows = JSONArray()
            var available = remaining - 512
            for (row in (page.rows + page.older).take(120)) {
                if (!row.hasContent() || row.id.isBlank()) continue
                if (active != null && (active.approval != null || active.questionHidden) &&
                    (active.turnId.isBlank() || row.id == active.turnId)) continue
                val message = obj("id" to row.id, "taskId" to row.taskId, "at" to row.at, "finishedAt" to row.finishedAt,
                    "prompt" to row.prompt, "text" to row.text, "steps" to row.steps, "images" to JSONArray(row.images),
                    "steers" to JSONArray(row.steers), "steerOffsets" to JSONArray(row.steerOffsets))
                available -= message.toString().toByteArray().size + 1
                if (available < 0) break
                rows.put(message)
            }
            if (rows.length() == 0) continue
            val item = obj("target" to key.target, "session" to key.session, "workspace" to key.workspace,
                "source" to page.source, "savedAt" to savedAt, "rows" to rows)
            val size = item.toString().toByteArray().size + 1
            if (size > remaining) continue
            remaining -= size
            pages.put(item)
            if (pages.length() == 12) break
        }
        if (pages.length() > 0) root.put("history", pages)
        pc.tasks.filterNot { it.unfinished }.forEach(::addTask)
        // Truncated snapshots need full receipt replay.
        root.put("sequence", if (tasks.length() == pc.tasks.size && !pc.replaying) pc.sequence else 0)
        return root.toString().toByteArray()
    }

    fun decode(pc: Pc, bytes: ByteArray, now: Long, days: Int,
               restoreHistory: (List<SavedHistory>) -> Unit = {}): Pc {
        val root = JSONObject(bytes.decodeToString())
        require(root.getInt("v") == 1 && now - root.getLong("savedAt") in 0L..days * 86400000L)
        val windows = root.getJSONArray("windows").mapRows {
            Window(it.getString("target"), it.getString("ide"), it.getString("title"), it.optBoolean("agentWindow"))
        }
        val turns = root.getJSONArray("turns").mapRows { Turn.read(it) }.associateBy { it.target }
        val restored = pc.disconnected(pc.status).copy(windows = windows, turns = turns, sequence = root.getLong("sequence"),
            tasks = retainTasks(root.getJSONArray("tasks").mapRows { Task.read(it) }))
        val pages = root.optJSONArray("history")
        if (pages != null) restoreHistory((0 until minOf(12, pages.length())).mapNotNull { index ->
            runCatching {
                val item = pages.getJSONObject(index)
                val time = item.getLong("savedAt")
                require(now - time in 0L..days * 86_400_000L)
                val key = HistoryKey(pc.endpoint.pin, item.getString("target"), item.getString("session"), item.getString("workspace"))
                require(key.session.isNotBlank() && item.getJSONArray("rows").length() in 1..120)
                val page = readHistoryPage(key, item)
                require(page.source == "codex" || page.source == "cursor")
                SavedHistory(key, page.copy(rows = page.rows.take(6), older = page.rows.drop(6),
                    next = "", stamps = emptyMap()), time)
            }.getOrNull()
        })
        return restored
    }

    fun seal(bytes: ByteArray, key: SecretKey, pin: String): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        cipher.updateAAD(pin.toByteArray())
        return cipher.iv + cipher.doFinal(bytes)
    }

    fun open(bytes: ByteArray, key: SecretKey, pin: String): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes.copyOf(12)))
        cipher.updateAAD(pin.toByteArray())
        return cipher.doFinal(bytes, 12, bytes.size - 12)
    }
}

internal class InvalidSnapshot(cause: Exception) : Exception(cause)
internal enum class CacheIssue(val label: String) {
    INVALID("缓存校验失败，已隔离"), KEY("手机密钥暂不可用"), STORAGE("存储暂不可用"), FORMAT("缓存格式或有效期异常")
}

internal fun cacheIssue(error: Throwable): CacheIssue = when (error) {
    is InvalidSnapshot, is android.database.sqlite.SQLiteDatabaseCorruptException -> CacheIssue.INVALID
    is java.security.GeneralSecurityException, is java.security.ProviderException -> CacheIssue.KEY
    is org.json.JSONException, is IllegalArgumentException -> CacheIssue.FORMAT
    else -> CacheIssue.STORAGE
}

internal class OfflineCache(private val app: CourierApp) {
    private val io = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val directory get() = File(app.noBackupFilesDir, "offline-v1")
    private val key by lazy { storageKey("courier-offline-v1") }
    private val pending = mutableMapOf<String, Runnable>()
    private val issues = java.util.concurrent.ConcurrentHashMap<String, CacheIssue>()
    private val readBlocked = mutableSetOf<String>()
    fun issue(pin: String) = issues[pin]
    fun size(pin: String, done: (Long) -> Unit) = io.execute {
        val bytes = directory.listFiles()?.filter { it.name.startsWith(pin) }?.sumOf { it.length() } ?: 0L
        main.post { done(bytes) }
    }

    private fun failedRead(pin: String, error: Throwable, legacy: Boolean = false) {
        val issue = cacheIssue(error)
        issues[pin] = issue
        readBlocked.add(pin)
        if (legacy || issue != CacheIssue.INVALID) return
        databases.remove(pin)
        val db = path(pin)
        val isolated = File(directory, "$pin.sqlite.bad")
        if (db.renameTo(isolated)) {
            // No journal from the damaged file may be replayed into the new database.
            SQLiteDatabase.deleteDatabase(db)
            readBlocked.remove(pin)
        } else issues[pin] = CacheIssue.STORAGE
    }
    private var epoch = 0
    private var warned = false
    private fun file(pin: String) = AtomicFile(File(directory, pin.also { require(it.isFingerprint()) }))
    private val databases = mutableMapOf<String, ConversationDatabase>()
    private fun path(pin: String) = File(directory, pin.also { require(it.isFingerprint()) } + ".sqlite")
    private fun database(pin: String) = databases.getOrPut(pin) { ConversationDatabase(path(pin), pin, key) }

    private fun drop(pin: String) {
        databases.remove(pin)
        SQLiteDatabase.deleteDatabase(path(pin))
    }

    private val AppSettings.limit get() = cacheMb * 1024 * 1024

    private fun trim(settings: AppSettings) {
        val now = System.currentTimeMillis()
        var used = 0L
        directory.listFiles()?.sortedByDescending { it.lastModified() }?.forEach {
            if (it.name.endsWith(".sqlite.bad")) {
                if (!settings.cacheEnabled || now - it.lastModified() > settings.cacheDays * 86400000L ||
                    used + it.length() > settings.limit) it.delete() else used += it.length()
                return@forEach
            }
            val pin = it.name.removeSuffix(".sqlite")
            if (!pin.isFingerprint()) {
                // SQLite owns rollback journals. Never remove one before recovery.
                if (!settings.cacheEnabled || !it.name.contains(".sqlite-") &&
                    !it.name.endsWith(".bak") && !it.name.endsWith(".new")) it.delete()
                return@forEach
            }
            if (!settings.cacheEnabled || now - it.lastModified() !in 0L..settings.cacheDays * 86400000L ||
                used + it.length() > settings.limit) {
                if (it.name.endsWith(".sqlite")) drop(pin) else file(pin).delete()
            } else used += it.length()
        }
    }

    fun restore(pc: Pc, done: (Pc?, List<SavedHistory>) -> Unit) {
        val settings = app.settings
        val version = epoch
        io.execute {
            var history = emptyList<SavedHistory>()
            val pin = pc.endpoint.pin
            val legacy = file(pin)
            fun decode(bytes: ByteArray) = SnapshotCodec.decode(pc, bytes, System.currentTimeMillis(),
                settings.cacheDays) { history = it }
            val existing = path(pin)
            val stored = if (existing.isFile) runCatching {
                require(existing.length() <= settings.limit)
                decode(database(pin).read())
            }.onSuccess { readBlocked.remove(pin); issues.remove(pin) }
                .onFailure { failedRead(pin, it) }.getOrNull() else null
            val restored = stored ?: runCatching {
                if (!legacy.baseFile.exists() || legacy.baseFile.length() > settings.limit) return@runCatching null
                val bytes = SnapshotCodec.open(legacy.readFully(), key, pin)
                val prior = decode(bytes)
                // Keep v1 until the transaction has committed and been read back.
                if (pin !in readBlocked) runCatching {
                    database(pin).write(bytes)
                    decode(database(pin).read())
                    legacy.delete()
                }.onFailure { failedRead(pin, it) }
                prior
            }.onFailure { failedRead(pin, it, true) }.getOrNull()
            main.post {
                if (restored != null && version == epoch && app.settings.cacheEnabled) done(restored, history)
                else done(null, emptyList())
            }
        }
    }

    fun schedule(pin: String) {
        if (!app.settings.cacheEnabled || pin in pending) return
        val job = Runnable {
            pending.remove(pin)
            val settings = app.settings
            val pc = app.pcs[pin] ?: return@Runnable
            if (!settings.cacheEnabled || pc.replaying || pc.windows.isEmpty() && pc.tasks.isEmpty()) return@Runnable
            val history = app.recentHistory.snapshot(pin)
            io.execute {
                runCatching {
                    // A failed unlock must not let a partial live snapshot overwrite
                    // the last good database. Retry the read before allowing writes.
                    if (pin in readBlocked) {
                        if (path(pin).exists()) database(pin).read()
                        else if (file(pin).baseFile.exists()) SnapshotCodec.open(file(pin).readFully(), key, pin)
                        readBlocked.remove(pin)
                    }
                    // Reserve space for per-row metadata, encryption and SQLite pages.
                    val bytes = SnapshotCodec.encode(pc, settings.limit * 3 / 4, System.currentTimeMillis(), history) ?: return@execute
                    directory.mkdirs()
                    database(pin).write(bytes)
                    file(pin).delete()
                    trim(settings)
                    if (issues[pin] != CacheIssue.INVALID) issues.remove(pin)
                }.onFailure {
                    issues[pin] = cacheIssue(it)
                    main.post { if (!warned) { warned = true; app.note("离线缓存写入失败，请检查存储空间。") } }
                }
            }
        }
        pending[pin] = job
        main.postDelayed(job, 1800)
    }

    fun flush() {
        pending.values.toList().forEach { main.removeCallbacks(it); it.run() }
    }

    fun forget(pin: String) {
        pending.remove(pin)?.let { main.removeCallbacks(it) }
        io.execute {
            file(pin).delete()
            drop(pin)
            File(directory, "$pin.sqlite.bad").delete()
            readBlocked.remove(pin)
            issues.remove(pin)
        }
    }

    fun configure(settings: AppSettings, clear: Boolean = false) {
        if (clear || !settings.cacheEnabled) {
            epoch++
            pending.values.forEach { main.removeCallbacks(it) }
            pending.clear()
        }
        io.execute {
            if (clear || !settings.cacheEnabled) { readBlocked.clear(); issues.clear() }
            trim(if (clear) settings.copy(cacheEnabled = false) else settings)
            if (clear) main.post { app.note("已清除离线缓存") }
        }
    }
}
