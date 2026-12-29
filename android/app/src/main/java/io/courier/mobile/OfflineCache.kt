package io.courier.mobile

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
    fun encode(pc: Pc, limit: Int, now: Long): ByteArray? {
        val windows = JSONArray()
        val turns = JSONArray()
        val tasks = JSONArray()
        pc.windows.forEach { w ->
            windows.put(obj("target" to w.target, "ide" to w.ide, "title" to w.title, "agentWindow" to w.agentWindow))
            pc.turns[w.target]?.let { t ->
                turns.put(obj("target" to t.target, "title" to t.title, "session" to t.session, "revision" to "",
                    "prompt" to t.prompt, "text" to (if (t.cursorApproval) "" else t.text),
                    "question" to t.question, "choices" to JSONArray(),
                    "busy" to false, "stop" to false, "submit" to false, "readOnly" to true,
                    "cursorApproval" to t.cursorApproval, "codexApproval" to t.codexApproval,
                    "images" to JSONArray(t.images), "turnId" to t.turnId, "startedAt" to t.startedAt, "finishedAt" to t.finishedAt, "projectKey" to t.projectKey))
            }
        }
        val root = obj("v" to 1, "savedAt" to now, "windows" to windows, "turns" to turns, "tasks" to tasks)
        var remaining = limit - root.toString().toByteArray().size - 64
        if (remaining < 0) return null
        for (t in pc.tasks.sortedByDescending { it.unfinished }) {
            val row = obj("id" to t.id, "target" to t.target, "session" to t.session, "title" to t.title,
                "prompt" to t.prompt, "text" to (t.approval?.notice ?: t.text), "status" to t.status, "startedAt" to t.startedAt,
                "at" to t.at, "seq" to t.seq, "turnId" to t.turnId, "images" to JSONArray(t.images),
                "artifacts" to JSONArray(t.artifacts.map { obj("name" to it.name, "size" to it.size, "at" to it.at, "key" to it.key) }))
            if (t.waitingForDesktop) row.put("waitingForDesktop", true)
            if (t.cursorApproval) row.put("cursorApproval", true)
            if (t.codexApproval) row.put("codexApproval", true)
            val size = row.toString().toByteArray().size + 1
            if (size > remaining) continue
            remaining -= size
            tasks.put(row)
        }
        // Truncated snapshots need full receipt replay.
        root.put("sequence", if (tasks.length() == pc.tasks.size && !pc.replaying) pc.sequence else 0)
        return root.toString().toByteArray()
    }

    fun decode(pc: Pc, bytes: ByteArray, now: Long, days: Int): Pc {
        val root = JSONObject(bytes.decodeToString())
        require(root.getInt("v") == 1 && now - root.getLong("savedAt") in 0L..days * 86400000L)
        val windows = root.getJSONArray("windows").mapRows {
            Window(it.getString("target"), it.getString("ide"), it.getString("title"), it.optBoolean("agentWindow"))
        }
        val turns = root.getJSONArray("turns").mapRows { Turn.read(it) }.associateBy { it.target }
        return pc.disconnected(pc.status).copy(windows = windows, turns = turns, sequence = root.getLong("sequence"),
            tasks = retainTasks(root.getJSONArray("tasks").mapRows { Task.read(it) }))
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

internal class OfflineCache(private val app: CourierApp) {
    private val io = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val directory get() = File(app.noBackupFilesDir, "offline-v1")
    private val key by lazy { storageKey("courier-offline-v1") }
    private val pending = mutableMapOf<String, Runnable>()
    private var epoch = 0
    private var warned = false
    private fun file(pin: String) = AtomicFile(File(directory, pin.also { require(it.isFingerprint()) }))
    private val AppSettings.limit get() = cacheMb * 1024 * 1024

    private fun trim(settings: AppSettings) {
        val now = System.currentTimeMillis()
        var used = 0L
        directory.listFiles()?.sortedByDescending { it.lastModified() }?.forEach {
            if (!settings.cacheEnabled || now - it.lastModified() !in 0L..settings.cacheDays * 86400000L ||
                used + it.length() > settings.limit || !it.name.isFingerprint()) it.delete()
            else used += it.length()
        }
    }

    fun restore(pc: Pc, done: (Pc?) -> Unit) {
        val settings = app.settings
        val version = epoch
        io.execute {
            val stored = runCatching {
                val data = file(pc.endpoint.pin)
                if (!data.baseFile.exists() || data.baseFile.length() > settings.limit) null
                else SnapshotCodec.decode(pc, SnapshotCodec.open(data.readFully(), key, pc.endpoint.pin),
                    System.currentTimeMillis(), settings.cacheDays)
            }.onFailure { file(pc.endpoint.pin).delete() }.getOrNull()
            main.post { done(stored.takeIf { version == epoch && app.settings.cacheEnabled }) }
        }
    }

    fun schedule(pin: String) {
        if (!app.settings.cacheEnabled || pin in pending) return
        val job = Runnable {
            pending.remove(pin)
            val settings = app.settings
            val pc = app.pcs[pin] ?: return@Runnable
            if (!settings.cacheEnabled || pc.replaying || pc.windows.isEmpty() && pc.tasks.isEmpty()) return@Runnable
            io.execute {
                runCatching {
                    val bytes = SnapshotCodec.encode(pc, settings.limit - 28, System.currentTimeMillis()) ?: return@execute
                    val sealed = SnapshotCodec.seal(bytes, key, pin)
                    directory.mkdirs()
                    val data = file(pin)
                    val out = data.startWrite()
                    try { out.write(sealed); data.finishWrite(out) }
                    catch (e: Exception) { data.failWrite(out); throw e }
                    trim(settings)
                }.onFailure {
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
        io.execute { file(pin).delete() }
    }

    fun configure(settings: AppSettings, clear: Boolean = false) {
        if (clear || !settings.cacheEnabled) {
            epoch++
            pending.values.forEach { main.removeCallbacks(it) }
            pending.clear()
        }
        io.execute {
            trim(if (clear) settings.copy(cacheEnabled = false) else settings)
            if (clear) main.post { app.note("已清除离线缓存") }
        }
    }
}
