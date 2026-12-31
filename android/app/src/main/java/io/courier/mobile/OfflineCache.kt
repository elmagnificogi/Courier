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
    fun encode(pc: Pc, limit: Int, now: Long, history: List<SavedHistory> = emptyList(),
               rank: SessionRank = { _, _ -> 0 }): ByteArray? =
        SnapshotWriter().build(pc, limit, now, history, rank)?.let { rows ->
            CacheRows.join(rows.mapValues { it.value.bytes })
        }

    fun decode(pc: Pc, bytes: ByteArray, now: Long, days: Int,
               restoreHistory: (List<SavedHistory>) -> Unit = {}): Pc {
        val root = JSONObject(bytes.decodeToString())
        require(root.getInt("v") == 1 && now - root.getLong("savedAt") in 0L..days * 86400000L)
        val windows = root.getJSONArray("windows").mapRows {
            Window(it.getString("target"), it.getString("ide"), it.getString("title"), it.optBoolean("agentWindow"))
        }
        val turns = root.getJSONArray("turns").mapRows { Turn.read(it) }.associateBy { it.target }
        val sessions = mutableMapOf<String, List<Session>>()
        val versions = mutableMapOf<String, String>()
        val saved = mutableMapOf<String, Long>()
        val indexes = root.optJSONArray("sessions") ?: JSONArray()
        for (i in 0 until indexes.length()) runCatching {
            val item = indexes.getJSONObject(i)
            val target = item.getString("target")
            val at = item.getLong("savedAt")
            require(windows.any { it.target == target } && now - at in 0L..days * 86_400_000L)
            val rows = item.getJSONArray("rows").mapRows { it.sessionRow() }
            require(rows.distinctBy { it.key }.size == rows.size)
            sessions[target] = rows
            saved[target] = at
            item.optString("version").takeIf { it.isFingerprint() }?.let { versions[target] = it }
        }
        val restored = pc.disconnected(pc.status).copy(windows = windows, turns = turns, sequence = root.getLong("sequence"),
            sessions = sessions, stableLists = emptyMap(), staleSessions = sessions.keys, sessionVersions = versions, sessionSavedAt = saved,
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
                    directory.mkdirs()
                    val db = database(pin)
                    val records = db.writer.build(pc, settings.limit * 3 / 4, System.currentTimeMillis(),
                        history, app.cacheRank(pc)) ?: return@execute
                    db.writeRecords(records)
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
            if (clear || !settings.cacheEnabled) { readBlocked.clear(); issues.clear(); databases.clear() }
            trim(if (clear) settings.copy(cacheEnabled = false) else settings)
            if (clear) main.post { app.note("已清除离线缓存") }
        }
    }
}
