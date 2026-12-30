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
    var fraction by mutableStateOf<Float?>(null)
}

internal fun MessageDigest.hexDigest() = digest().joinToString("") { "%02x".format(it) }

internal suspend fun <T> CourierApp.transfer(pin: String, id: String, name: String, fileKey: String? = null,
    block: suspend (TransferProgress) -> T): T {
    val item = TransferProgress(pin, name, currentCoroutineContext().job, fileKey)
    transfers[id] = item
    try { return block(item) }
    finally { transfers.remove(id) }
}

internal suspend fun CourierApp.fileBlock(pin: String, id: String, msg: JSONObject, resume: Boolean): JSONObject =
    withContext(Dispatchers.Main.immediate) {
        if (!resume) return@withContext request(pin, msg)
        val item = transfers[id]
        msg.put("transfer", id)
        val deadline = android.os.SystemClock.elapsedRealtime() + 240000
        while (true) {
            if (item?.paused == true) withTimeout(deadline - android.os.SystemClock.elapsedRealtime()) {
                snapshotFlow { item.paused }.first { !it }
            }
            if (pin !in pcs || android.os.SystemClock.elapsedRealtime() >= deadline) error("续传已过期，请重新传输。")
            if (pcs[pin]?.online != true) {
                item?.status = "等待重连后续传"
                withTimeout(deadline - android.os.SystemClock.elapsedRealtime()) { snapshotFlow { pcs[pin] }.first { it == null || it.online } }
            }
            check("fileResume" in pcs[pin]?.features.orEmpty()) { "电脑端已变化，请重新传输。" }
            try {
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

internal fun CourierApp.cancelFile(pin: String, id: String) {
    if (pcs[pin]?.online == true) {
        val cancel = obj("type" to "file", "op" to "cancel", "id" to id)
        if ("fileResume" in pcs[pin]?.features.orEmpty()) cancel.put("transfer",id)
        send(pin,cancel)
    }
}

@Composable
internal fun TransferRow(app: CourierApp, item: TransferProgress, showName: Boolean = true) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            if (showName) Text(item.name, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Label(if (item.paused) "已暂停，请在 4 分钟内继续" else item.status)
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
