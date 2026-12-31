package io.courier.mobile

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.compose.runtime.*
import kotlinx.coroutines.*
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

fun draftKey(pin: String, target: String, session: String) =
    pin + "." + pinOf((target + "\u0000" + session).toByteArray())

data class Draft(val text: String = "", val revision: String = "", val ticket: String = "", val retry: Boolean = false,
                 val steer: Boolean = false, val sentAt: Long = 0, val previousTurn: String = "",
                 val steerCount: Int = 0, val rejected: Boolean = false, val steerPosition: Int = 0,
                 val queueTicket: String = "") {
    val queuePending get() = queueTicket.isNotEmpty() && !retry
    val locked get() = ticket.isNotEmpty() || queuePending

    internal fun acknowledged(id: String, accepted: Boolean, rejected: Boolean = false): Draft {
        if (id.isEmpty() || (id != ticket && id != queueTicket)) return this
        if (accepted) return Draft()
        // A negative lookup can race delivery. Keep the same enqueue ID on an unchanged retry.
        return copy(retry = true, rejected = rejected || this.rejected)
    }
    fun encoded() = obj("text" to text, "revision" to revision, "ticket" to ticket, "retry" to retry,
        "steer" to steer, "sentAt" to sentAt, "previousTurn" to previousTurn, "steerCount" to steerCount,
        "rejected" to rejected, "steerPosition" to steerPosition, "queueTicket" to queueTicket).toString()
    companion object {
        fun decode(raw: String) = JSONObject(raw).run {
            Draft(getString("text"), getString("revision"), optString("ticket"), optBoolean("retry"), optBoolean("steer"),
                optLong("sentAt"), optString("previousTurn"), optInt("steerCount"), optBoolean("rejected"), optInt("steerPosition"), optString("queueTicket"))
        }
    }
}

internal fun storageKey(alias: String): SecretKey {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    return (store.getKey(alias, null) as? SecretKey) ?: KeyGenerator.getInstance("AES", "AndroidKeyStore").run {
        init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
        generateKey()
    }
}

// This encrypted store also holds explicitly starred messages and command templates.
// Only records with a ticket participate in receipt replay.
class DraftBook(private val app: CourierApp) {
    private val prefs by lazy { app.getSharedPreferences("drafts", Context.MODE_PRIVATE) }
    private val handler = Handler(Looper.getMainLooper())
    private val dirty = mutableSetOf<String>()
    private val flush = Runnable { save() }
    private val values = mutableStateMapOf<String, Draft>()
    private val key by lazy { storageKey("courier-draft-v1") }
    // Read and commit immutable snapshots on one ordered worker. Only the main
    // thread mutates Compose state. A screen closing cannot cancel a disk write.
    @OptIn(ExperimentalCoroutinesApi::class)
    private val io = Dispatchers.IO.limitedParallelism(1)
    private val removed = mutableSetOf<String>()
    var ready by mutableStateOf(false)
        private set
    private val loaded = app.transferScope.launch {
        val result = withContext(io) {
            prefs.all.mapValues { (id, encoded) -> runCatching {
                val raw = Base64.decode(encoded as String, Base64.NO_WRAP)
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, raw.copyOf(12)))
                cipher.updateAAD(id.toByteArray())
                Draft.decode(cipher.doFinal(raw, 12, raw.size - 12).decodeToString())
            }.getOrNull() }
        }
        for ((id, draft) in result) {
            if (id.substringBefore('.') in removed || id in values) continue
            if (draft != null) values[id] = draft else app.note("有一份草稿无法解密，请在原会话核对。")
        }
        ready = true
    }

    suspend fun awaitLoaded() = loaded.join()
    operator fun get(id: String) = values[id] ?: Draft()
    fun put(id: String, draft: Draft, immediate: Boolean = false) {
        if (draft.text.isEmpty()) values.remove(id) else values[id] = draft
        dirty.add(id)
        handler.removeCallbacks(flush)
        if (immediate) save() else handler.postDelayed(flush, 300)
    }

    suspend fun persist(id: String, draft: Draft): Boolean {
        put(id, draft)
        // Commit this ticket before network I/O. Other conversations and
        // favorites keep their normal debounce on the same ordered worker.
        dirty.remove(id)
        if (dirty.isEmpty()) handler.removeCallbacks(flush)
        return commit(mapOf(id to values[id])).await()
    }

    fun save(): Deferred<Boolean> {
        handler.removeCallbacks(flush)
        if (dirty.isEmpty()) return CompletableDeferred(true)
        val changes = dirty.associateWith { values[it] }
        dirty.clear()
        return commit(changes)
    }

    private fun commit(changes: Map<String, Draft?>): Deferred<Boolean> =
        app.transferScope.async(io) {
            val ok = runCatching {
                val edit = prefs.edit()
                for ((id, draft) in changes) {
                    if (draft == null) edit.remove(id) else {
                        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                        cipher.init(Cipher.ENCRYPT_MODE, key)
                        cipher.updateAAD(id.toByteArray())
                        edit.putString(id, Base64.encodeToString(cipher.iv + cipher.doFinal(draft.encoded().toByteArray()), Base64.NO_WRAP))
                    }
                }
                edit.commit()
            }.getOrDefault(false)
            if (!ok) handler.post {
                dirty.addAll(changes.keys)
                app.note("本地草稿保存失败，请检查存储空间。")
            }
            ok
        }

    fun forget(pin: String) {
        if (!ready) removed.add(pin)
        values.keys.filter { it.startsWith(pin + ".") }.forEach { values.remove(it); dirty.remove(it) }
        app.transferScope.launch(io) {
            val edit = prefs.edit()
            prefs.all.keys.filter { it.startsWith(pin + ".") }.forEach { edit.remove(it) }
            edit.commit()
        }
    }

    fun favorites(pin: String) = values.filterKeys { it.startsWith(pin + ".star.") }.values.map { it.text }

    fun outstanding(pin: String, queues: Boolean) = values.filterKeys { it.startsWith(pin + ".") }.values
        .map { if (queues && it.queueTicket.isNotBlank()) it.queueTicket else it.ticket }
        .filter(String::isNotEmpty).distinct()

    fun receipt(pin: String, ticket: String, accepted: Boolean, rejected: Boolean = false) {
        if (ticket.isEmpty()) return
        val entry = values.entries.firstOrNull { it.key.startsWith(pin + ".") &&
            (it.value.ticket == ticket || it.value.queueTicket == ticket) } ?: return
        val updated = entry.value.acknowledged(ticket, accepted, rejected)
        if (updated != entry.value) put(entry.key, updated, immediate = true)
    }
}
