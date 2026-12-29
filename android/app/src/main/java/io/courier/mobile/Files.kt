package io.courier.mobile

import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import java.util.UUID
import java.security.MessageDigest

private data class SharedFile(val key: String, val name: String, val size: Long, val at: Long)
private fun fileMessage(op: String, id: String = UUID.randomUUID().toString()) = obj("type" to "file", "id" to id, "op" to op)
private fun size(bytes: Long) = when {
    bytes < 1024 -> "$bytes B"
    bytes < 1048576 -> (bytes / 1024).toString() + " KiB"
    else -> "%.1f MiB".format(bytes / 1048576.0)
}

internal suspend fun CourierApp.upload(pin: String, uri: Uri, id: String, progress: (String) -> Unit): String = transfer(pin,id,"上传文件") {
    val resume = "fileResume" in pcs[pin]?.features.orEmpty()
    val digest = MessageDigest.getInstance("SHA-256")
    withContext(Dispatchers.IO) {
        val name = contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
            if (it.moveToFirst()) it.getString(0) else null
        }?.take(140) ?: "attachment"
        val input = contentResolver.openInputStream(uri) ?: error("无法打开文件。")
        input.use {
            val buffer = ByteArray(48 * 1024)
            var offset = 0L
            var response: org.json.JSONObject
            do {
                val n = input.read(buffer)
                val data = if (n < 0) "" else Base64.encodeToString(buffer, 0, n, Base64.NO_WRAP)
                if (n > 0) digest.update(buffer, 0, n)
                val message = fileMessage("upload", id).put("name", name).put("offset", offset).put("data", data).put("done", n < 0)
                if (resume && n < 0) message.put("checksum", digest.hexDigest())
                response = fileBlock(pin, id, message, resume)
                if (resume && n < 0) check(response.getString("checksum") == message.getString("checksum")) { "上传校验失败" }
                offset += maxOf(n, 0)
                check(response.getLong("offset") == offset) { "上传位置不一致，请重试。" }
                withContext(Dispatchers.Main.immediate) { val label = "已上传 " + size(offset); transfers[id]?.status = label; progress(label) }
            } while (n >= 0)
            response.getString("path")
        }
    }
}

@Composable
internal fun ArtifactCards(app: CourierApp, pc: Pc, task: Task) {
    if (task.artifacts.isEmpty()) return
    val pin = pc.endpoint.pin
    val scope = app.transferScope
    var selected by rememberSaveable(task.id) { mutableStateOf("") }
    var status by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    val save = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
        val file = task.artifacts.find { it.key == selected }
        if (uri != null && file != null && !busy) {
            busy = true
            scope.launch {
                val id = UUID.randomUUID().toString()
                try {
                    withTimeout(30000) { snapshotFlow { app.pcs[pin] }.first { it?.online == true } }
                    app.download(pin, uri, file.key, file.size, id) { status = it }
                    status = "已保存 " + file.name
                } catch (e: Exception) {
                    app.cancelFile(pin, id)
                    currentCoroutineContext().ensureActive()
                    status = "下载未完成，请检查连接或共享文件是否变化。"
                } finally { busy = false }
            }
        }
    }
    Column(Modifier.fillMaxWidth().background(mint, rounded).padding(14.dp)) {
        Label("任务产物", pine)
        for (file in task.artifacts) Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(file.name)
                Label(size(file.size))
            }
            TextButton({ selected = file.key; save.launch(file.name) }, enabled = pc.online && !busy) { Text("下载") }
        }
        if (status.isNotBlank()) Label(status)
    }
}

private suspend fun CourierApp.download(pin: String, uri: Uri, key: String, length: Long, id: String, progress: (String) -> Unit) = transfer(pin, id, "下载文件") {
    val resume = "fileResume" in pcs[pin]?.features.orEmpty()
    val digest = MessageDigest.getInstance("SHA-256")
    withContext(Dispatchers.IO) {
        val out = contentResolver.openOutputStream(uri, "wt") ?: error("无法保存文件。")
        out.use {
            var offset = 0L
            do {
                val response = fileBlock(pin, id, fileMessage("download", id).put("key", key).put("offset", offset), resume)
                val bytes = Base64.decode(response.getString("data"), Base64.NO_WRAP)
                offset += bytes.size
                check(response.getLong("offset") == offset && offset <= length) { "下载位置不一致，请重试。" }
                digest.update(bytes)
                if (resume && response.getBoolean("done")) check(digest.hexDigest() == response.getString("checksum")) { "下载校验失败" }
                out.write(bytes)
                withContext(Dispatchers.Main.immediate) { val label = "已下载 " + size(offset) + " / " + size(length); transfers[id]?.status = label; progress(label) }
            } while (!response.getBoolean("done"))
            check(offset == length) { "文件不完整，请重试。" }
        }
    }
}

@Composable
fun FilePanel(app: CourierApp, pc: Pc, attach: Boolean, close: () -> Unit, insert: (String) -> Unit) {
    val pin = pc.endpoint.pin
    val scope = rememberCoroutineScope()
    var files by remember { mutableStateOf(emptyList<SharedFile>()) }
    var folder by remember { mutableStateOf("") }
    var diffEnabled by remember { mutableStateOf(false) }
    var diff by remember { mutableStateOf<String?>(null) }
    var status by remember { mutableStateOf("") }
    var working by remember { mutableStateOf(false) }
    var downloadKey by rememberSaveable { mutableStateOf("") }
    var length by rememberSaveable { mutableLongStateOf(0L) }
    val onInsert by rememberUpdatedState(insert)
    val canAttach by rememberUpdatedState(attach)
    fun run(transfer: Boolean = false, action: suspend (String) -> Unit) {
        if (working) return
        working = true
        status = "正在连接…"
        (if (transfer) app.transferScope else scope).launch {
            val id = UUID.randomUUID().toString()
            try {
                // Android may stop the activity while the system file picker is open.
                // Wait for the original computer to reconnect before opening a destination.
                if (transfer) withTimeout(30000) {
                    snapshotFlow { app.pcs[pin] }.first { it?.online == true }
                }
                action(id)
                status = ""
            } catch (e: Exception) {
                if (transfer) app.cancelFile(pin, id)
                currentCoroutineContext().ensureActive()
                status = if (e is IllegalStateException) e.message.orEmpty() else "传输中断，请重试。"
            } finally { working = false }
        }
    }
    fun refresh() = run { id ->
        val result = app.request(pin, fileMessage("list", id))
        folder = result.optString("folder")
        diffEnabled = result.optBoolean("diffEnabled")
        files = result.getJSONArray("files").mapRows {
            SharedFile(it.getString("key"), it.getString("name"), it.getLong("size"), it.getLong("at"))
        }
    }
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) run(true) { id ->
            val image = app.contentResolver.getType(uri)?.startsWith("image/") == true
            val path = app.upload(pin, uri, id) { status = it }
            if (canAttach) onInsert((if (image) "请分析图片" else "请查看文件") + "「" + path + "」")
            else app.note("已上传到电脑收件箱，请在原会话核对后引用。")
        }
    }
    val save = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
        if (uri != null && downloadKey.isNotBlank()) run(true) { id ->
            app.download(pin, uri, downloadKey, length, id) { status = it }
            app.note("已保存到所选位置。")
        }
    }
    LaunchedEffect(pin) { refresh() }
    Dialog(onDismissRequest = { if (diff != null) diff = null else close() },
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        Column(Modifier.fillMaxSize().background(fog).safeDrawingPadding().padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(if (diff == null) "文件 · " + pc.endpoint.name else "代码差异 · HEAD", Modifier.weight(1f),
                    fontSize = 20.sp, fontWeight = FontWeight.Bold)
                TextButton({ if (diff != null) diff = null else close() }) { Text("返回") }
            }
            Transfers(app,pin)
            if (working) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (status.isNotEmpty()) Label(status, if (working) pine else rust)
            if (diff == null) {
                Button({ pick.launch(arrayOf("*/*")) }, Modifier.fillMaxWidth(), enabled = attach && !working && pc.online) {
                    Text("上传图片或文件到草稿")
                }
                Label("单个文件上限 128 MiB")
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("电脑共享文件", Modifier.weight(1f), fontWeight = FontWeight.Bold)
                    TextButton({ refresh() }, enabled = !working && pc.online) { Text("刷新") }
                }
                if (folder.isNotEmpty()) {
                    SelectionContainer { Label(folder) }
                    TextButton({ onInsert("请将生成的文件保存到「" + folder + "」") }, enabled = attach && !working) {
                        Text("将输出目录加入草稿")
                    }
                }
                LazyColumn(Modifier.weight(1f).fillMaxWidth()) {
                    if (!working && files.isEmpty()) item { Label("暂无共享文件") }
                    items(files, key = { it.key }) { file ->
                        Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text(file.name)
                                Label(size(file.size) + " · " + messageTime(file.at))
                            }
                            OutlinedButton({
                                downloadKey = file.key
                                length = file.size
                                save.launch(file.name)
                            }, enabled = !working && pc.online) { Text("下载") }
                        }
                    }
                }
                if (diffEnabled) OutlinedButton({
                    run { id -> diff = app.request(pin, fileMessage("diff", id)).getString("diff").ifBlank { "暂无已跟踪文件改动。" } }
                }, Modifier.fillMaxWidth(), enabled = !working && pc.online) { Text("查看代码差异") }
            } else {
                Label("电脑授权仓库中已跟踪文件相对 HEAD 的改动，包含其他本地修改。")
                val lines = remember(diff) { diff.orEmpty().lines() }
                LazyColumn(Modifier.weight(1f).background(Color.White).padding(8.dp)) {
                    items(lines) { line ->
                        Text(line, color = when {
                            line.startsWith("+") -> pine
                            line.startsWith("-") -> rust
                            else -> ink
                        }, fontFamily = FontFamily.Monospace, fontSize = 13.sp, lineHeight = 18.sp)
                    }
                }
            }
        }
    }
}
