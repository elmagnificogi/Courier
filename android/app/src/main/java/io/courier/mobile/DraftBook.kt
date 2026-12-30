package io.courier.mobile

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.compose.runtime.mutableStateMapOf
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
                 val steerCount: Int = 0, val rejected: Boolean = false, val steerPosition: Int = 0) {
    fun encoded() = obj("text" to text, "revision" to revision, "ticket" to ticket, "retry" to retry,
        "steer" to steer, "sentAt" to sentAt, "previousTurn" to previousTurn, "steerCount" to steerCount,
        "rejected" to rejected, "steerPosition" to steerPosition).toString()
    companion object {
        fun decode(raw: String) = JSONObject(raw).run {
            Draft(getString("text"), getString("revision"), optString("ticket"), optBoolean("retry"), optBoolean("steer"),
                optLong("sentAt"), optString("previousTurn"), optInt("steerCount"), optBoolean("rejected"), optInt("steerPosition"))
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
    private val prefs = app.getSharedPreferences("drafts", Context.MODE_PRIVATE)
    private val handler = Handler(Looper.getMainLooper())
    private val dirty = mutableSetOf<String>()
    private val flush = Runnable { save() }
    private val values = mutableStateMapOf<String, Draft>()
    private val key by lazy { storageKey("courier-draft-v1") }

    init {
        prefs.all.forEach { (id, encoded) ->
            runCatching {
                val raw = Base64.decode(encoded as String, Base64.NO_WRAP)
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, raw.copyOf(12)))
                cipher.updateAAD(id.toByteArray())
                values[id] = Draft.decode(cipher.doFinal(raw, 12, raw.size - 12).decodeToString())
            }.onFailure { app.note("有一份草稿无法解密，请在原会话核对。") }
        }
    }

    operator fun get(id: String) = values[id] ?: Draft()
    fun put(id: String, draft: Draft, immediate: Boolean = false): Boolean {
        if (draft.text.isEmpty()) values.remove(id) else values[id] = draft
        dirty.add(id)
        handler.removeCallbacks(flush)
        if (immediate) return save()
        handler.postDelayed(flush, 300)
        return true
    }

    fun save(): Boolean {
        if (dirty.isEmpty()) return true
        return runCatching {
            val edit = prefs.edit()
            for (id in dirty) {
                val draft = values[id]
                if (draft == null) edit.remove(id) else {
                    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                    cipher.init(Cipher.ENCRYPT_MODE, key)
                    cipher.updateAAD(id.toByteArray())
                    edit.putString(id, Base64.encodeToString(cipher.iv + cipher.doFinal(draft.encoded().toByteArray()), Base64.NO_WRAP))
                }
            }
            check(edit.commit())
            dirty.clear()
            true
        }.getOrElse { app.note("本地草稿保存失败，请检查存储空间。"); false }
    }

    fun forget(pin: String) {
        (prefs.all.keys + values.keys).filter { it.startsWith(pin + ".") }.forEach { put(it, Draft()) }
        save()
    }

    fun favorites(pin: String) = values.filterKeys { it.startsWith(pin + ".star.") }.values.map { it.text }

    fun outstanding(pin: String) = values.filterKeys { it.startsWith(pin + ".") }.values
        .map { it.ticket }.filter(String::isNotEmpty)

    fun receipt(pin: String, ticket: String, accepted: Boolean, rejected: Boolean = false) {
        if (ticket.isEmpty()) return
        val entry = values.entries.firstOrNull { it.key.startsWith(pin + ".") && it.value.ticket == ticket } ?: return
        val draft = entry.value
        put(entry.key, if (accepted) Draft() else draft.copy(retry = true, rejected = rejected || draft.rejected), immediate = true)
    }
}
