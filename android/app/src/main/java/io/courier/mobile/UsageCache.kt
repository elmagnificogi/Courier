package io.courier.mobile

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.util.UUID

private const val REFRESH_INTERVAL_MS = 5 * 60_000L
// Keep the previous reading visible while the next refresh is in flight.
private const val MAX_AGE_MS = 2 * REFRESH_INTERVAL_MS
private fun List<UsageWindow>.nextReset() = minOfOrNull { if (it.resetsAt == 0L) Long.MAX_VALUE else it.resetsAt }
    ?: Long.MAX_VALUE

internal data class UsageSnapshot(
    val rows: List<UsageWindow> = emptyList(),
    val refreshIn: Long = 0,
    val expiresIn: Long = Long.MAX_VALUE
)

// Main dispatcher only. Limits belong to a computer and client, not a particular chat.
// Keep only the parsed numbers in memory and let an in-flight read survive navigation.
internal class UsageCache(
    private val scope: CoroutineScope,
    private val now: () -> Long = System::currentTimeMillis,
    private val request: suspend (String, JSONObject) -> JSONObject
) {
    private data class Key(val pin: String, val target: String)
    private data class Entry(val rows: List<UsageWindow>, val savedAt: Long, val refreshAt: Long)
    private val values = LinkedHashMap<Key, Entry>(16, 0.75f, true)
    private val pending = mutableMapOf<Key, Job>()

    fun peek(pin: String, target: String): UsageSnapshot {
        val key = Key(pin, target)
        val entry = values[key] ?: return UsageSnapshot()
        val time = now()
        if (time - entry.savedAt !in 0L until MAX_AGE_MS) {
            values.remove(key)
            return UsageSnapshot()
        }
        val rows = entry.rows.filter { it.resetsAt == 0L || it.resetsAt > time }
        val expiry = minOf(entry.savedAt + MAX_AGE_MS, rows.nextReset())
        return UsageSnapshot(rows, (entry.refreshAt - time).coerceIn(0, expiry - time), expiry - time)
    }

    fun refresh(pin: String, target: String, force: Boolean = false): Job? {
        val key = Key(pin, target)
        pending[key]?.let { return it }
        if (!force && peek(pin, target).refreshIn > 0) return null
        val job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                val reply = try {
                    withTimeoutOrNull(13_000L) {
                        request(pin, obj("type" to "usage", "id" to UUID.randomUUID().toString(), "target" to target))
                    }
                } catch (_: Exception) {
                    coroutineContext.ensureActive()
                    null
                }
                coroutineContext.ensureActive()
                val time = now()
                values[key] = if (reply == null) {
                    // A transport failure must not extend the previous reading's lifetime.
                    val rows = peek(pin, target).rows
                    Entry(rows, values[key]?.savedAt ?: time, minOf(time + 15_000L, rows.nextReset()))
                } else {
                    // An explicit empty reply can mean an account change. Drop all old buckets.
                    val rows = usageWindows(reply, target, time)
                    // Cursor can render the chat before the account's usage bar.
                    // Retry that empty first frame once, then resume the normal cadence.
                    val firstEmpty = target.startsWith("cursor:") && rows.isEmpty() &&
                        values[key]?.rows?.isEmpty() != true
                    val interval = if (firstEmpty) 5_000L else REFRESH_INTERVAL_MS
                    Entry(rows, time, minOf(time + interval, rows.nextReset()))
                }
                if (values.size > 24) values.remove(values.keys.first())
            } finally {
                if (pending[key] === coroutineContext[Job]) pending.remove(key)
            }
        }
        pending[key] = job
        job.start()
        return job
    }

    fun disconnect(pin: String) {
        // Revalidate on the next connection, but keep the last reading for the first frame.
        values.entries.forEach { if (it.key.pin == pin) it.setValue(it.value.copy(refreshAt = 0L)) }
        cancelPending(pin)
    }

    private fun cancelPending(pin: String?) {
        pending.keys.filter { pin == null || it.pin == pin }.forEach { pending.remove(it)?.cancel() }
    }

    fun clear(pin: String? = null) {
        values.keys.removeAll { pin == null || it.pin == pin }
        cancelPending(pin)
    }
}
