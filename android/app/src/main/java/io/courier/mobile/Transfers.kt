package io.courier.mobile

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import org.json.JSONObject
import java.security.MessageDigest
import java.util.UUID

internal class LinkLost : IllegalStateException("电脑已断开，请重新尝试。")

internal class TransferProgress(val pin: String, val name: String, val job: Job, val fileKey: String? = null) {
    var status by mutableStateOf("正在连接…")
    var paused by mutableStateOf(false)
    var held by mutableStateOf(false)
    var fraction by mutableStateOf<Float?>(null)
}

internal fun Collection<TransferProgress>.activeOn(pin: String) = any { it.pin == pin }

internal fun MessageDigest.hexDigest() = digest().joinToString("") { "%02x".format(it) }

internal suspend fun <T> CourierApp.transfer(pin: String, id: String, name: String, fileKey: String? = null,
    block: suspend (TransferProgress) -> T): T {
    val item = TransferProgress(pin, name, currentCoroutineContext().job, fileKey)
    transfers[id] = item
    try { return block(item) }
    finally { transfers.remove(id) }
}

// A confirmed pause can renew the PC slot without consuming the ordinary
// network retry budget. Old servers still use the original four-minute limit.
internal class TransferWindow(start: Long) {
    private var deadline = start + 240_000L
    fun remaining(now: Long) = (deadline - now).coerceAtLeast(0)
    fun renew(now: Long) { deadline = now + 30 * 60_000L }
    fun resume(now: Long) { deadline = minOf(deadline, now + 240_000L) }
}

internal suspend fun CourierApp.fileBlock(pin: String, id: String, msg: JSONObject, resume: Boolean): JSONObject =
    withContext(Dispatchers.Main.immediate) {
        if (!resume) return@withContext request(pin, msg)
        val item = transfers[id]
        msg.put("transfer", id)
        fun now() = android.os.SystemClock.elapsedRealtime()
        val window = TransferWindow(now())
        val offset = msg.optLong("offset")
        var inFlight = false
        while (true) {
            val remaining = window.remaining(now())
            if (pin !in pcs || remaining == 0L) error("续传已过期，请重新传输。")
            if (pcs[pin]?.online != true) {
                item?.status = "等待重连后续传"
                withTimeoutOrNull(remaining) { snapshotFlow { pcs[pin] }.first { it == null || it.online } }
                continue
            }
            val features = pcs[pin]?.features.orEmpty()
            check("fileResume" in features) { "电脑端已变化，请重新传输。" }
            try {
                // If an ACK was lost, reconcile that exact block before pausing
                // at the next boundary. Never guess the offset on the PC.
                if (item?.paused == true && !inFlight) {
                    if ("fileHold" !in features) {
                        withTimeoutOrNull(remaining) { snapshotFlow { item.paused }.first { !it } }
                    } else if (offset == 0L) {
                        snapshotFlow { item.paused }.first { !it }
                        window.renew(now())
                        window.resume(now())
                    } else {
                        val sent = now()
                        val ack = request(pin, obj("type" to "file", "op" to "hold", "transfer" to id,
                            "id" to UUID.randomUUID().toString(), "offset" to offset))
                        check(ack.optBoolean("held") && ack.optLong("offset") == offset) { "无法确认文件暂停位置。" }
                        window.renew(sent)
                        item.held = true
                        withTimeoutOrNull(120_000L) {
                            snapshotFlow { !item.paused || pcs[pin]?.online != true }.first { it }
                        }
                    }
                    continue
                }
                if (item?.held == true) {
                    item.held = false
                    window.resume(now())
                }
                inFlight = true
                return@withContext request(pin, msg.put("id", UUID.randomUUID().toString()))
            } catch (e: Exception) {
                currentCoroutineContext().ensureActive()
                if (pcs[pin]?.online == true && e !is LinkLost && e !is TimeoutCancellationException) throw e
                item?.status = "等待断点续传"
                delay(500)
            }
        }
        @Suppress("UNREACHABLE_CODE") error("已中断")
    }

// Only opaque transfer IDs are retained, and only until the longest
// PC-side resume lease expires. Never replay a legacy channel-wide cancel.
internal class FileCancellations(
    private val read: (String) -> String?,
    private val write: (String, String?) -> Unit,
    private val now: () -> Long = System::currentTimeMillis
) {
    private fun update(pin: String, add: String? = null, remove: String? = null): List<String> {
        val stored = read(pin)
        val rows = runCatching { JSONObject(stored ?: "{}") }.getOrElse { JSONObject() }
        val time = now()
        for (id in rows.keys().asSequence().toList()) {
            if (time - rows.optLong(id) !in 0L..1_800_000L || id == remove) rows.remove(id)
        }
        if (add != null) rows.put(add, time)
        val value = if (rows.length() == 0) null else rows.toString()
        if (value != stored) write(pin, value)
        return rows.keys().asSequence().toList()
    }

    fun remember(pin: String, id: String) { update(pin, add = id) }
    fun pending(pin: String) = update(pin)
    fun confirmed(pin: String, id: String) { update(pin, remove = id) }
    fun forget(pin: String) = write(pin, null)
}

internal fun CourierApp.cancelFile(pin: String, id: String) {
    val pc = pcs[pin] ?: return
    if ("fileResume" in pc.features) {
        fileCancellations.remember(pin, id)
        flushCancellations(pin, id)
    } else if (pc.online) send(pin, obj("type" to "file", "op" to "cancel", "id" to id))
}

@Composable
internal fun TransferRow(app: CourierApp, item: TransferProgress, showName: Boolean = true) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            if (showName) Text(item.name, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Label(when {
                !item.paused -> item.status
                app.pcs[item.pin]?.online != true -> "已暂停，等待重连"
                "fileHold" !in app.pcs[item.pin]?.features.orEmpty() -> "已暂停，请在 4 分钟内继续"
                item.held -> "已暂停，已保留进度"
                else -> "已暂停"
            })
            val fraction = item.fraction
            if (fraction != null) LinearProgressIndicator(progress = { fraction }, modifier = Modifier.fillMaxWidth())
            else if (item.fileKey != null) LinearProgressIndicator(Modifier.fillMaxWidth())
        }
        if ("fileResume" in app.pcs[item.pin]?.features.orEmpty())
            TextButton({ item.paused = !item.paused }) { Text(if (item.paused) "继续" else "暂停") }
        TextButton({ item.job.cancel() }) { Text("取消", color = rust) }
    }
}

// Only show a separate download bar when the screen has no corresponding file row.
@Composable
internal fun Transfers(app: CourierApp, pin: String? = null, showDownload: (String, String) -> Boolean) {
    val items = app.transfers.values
    app.downloadedFiles.completed?.takeIf {
        (pin == null || it.pin == pin) && showDownload(it.pin, it.key) && items.downloadFor(it.pin, it.key) == null
    }?.let { link ->
        key(link.tag) { DownloadComplete(app, link) }
    }
    for (item in items) {
        if (pin != null && pin != item.pin) continue
        if (item.fileKey != null && !showDownload(item.pin, item.fileKey)) continue
        Box(Modifier.padding(horizontal = 14.dp)) {
            TransferRow(app, item)
        }
    }
}
