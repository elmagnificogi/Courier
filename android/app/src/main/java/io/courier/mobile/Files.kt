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

internal fun fileMessage(op: String, id: String = UUID.randomUUID().toString()) = obj("type" to "file", "id" to id, "op" to op)
internal fun fileSizeLabel(bytes: Long) = when {
    bytes < 1024 -> "$bytes B"
    bytes < 1048576 -> (bytes / 1024).toString() + " KiB"
    else -> "%.1f MiB".format(bytes / 1048576.0)
}

internal suspend fun CourierApp.upload(pin: String, uri: Uri, id: String, label: String, progress: (String) -> Unit): String = transfer(pin,id,label) {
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
                withContext(Dispatchers.Main.immediate) { val label = "已上传 " + fileSizeLabel(offset); transfers[id]?.status = label; progress(label) }
            } while (n >= 0)
            response.getString("path")
        }
    }
}

@Composable
private fun DownloadRow(app: CourierApp, pc: Pc, file: Artifact, download: (Artifact) -> Unit,
                        panel: Boolean = false, enabled: Boolean = true) {
    val pin = pc.endpoint.pin
    val active = app.transfers.values.downloadFor(pin, file.key)
    Column(Modifier.fillMaxWidth()) {
        // Keep the filename in the same place as the actions change width.
        Text(file.name)
        if (active != null) {
            TransferRow(app, active, showName = false)
        } else Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            val link = app.downloadedFiles[pin, file.key]
            val canDownload = enabled && pc.online
            val meta = fileSizeLabel(file.size) + if (panel) " · " + messageTime(file.at) else ""
            Label(meta, modifier = Modifier.weight(1f))
            if (link != null) {
                TextButton({ download(file) }, enabled = canDownload) { Text("重新下载") }
                OpenDownloadButton(app, link, file.name)
            } else if (panel) OutlinedButton({ download(file) }, enabled = canDownload) { Text("下载") }
            else TextButton({ download(file) }, enabled = canDownload) { Text("下载") }
        }
    }
}

@Composable
internal fun ArtifactCards(app: CourierApp, pc: Pc, task: Task) {
    if (task.artifacts.isEmpty()) return
    val pin = pc.endpoint.pin
    var status by remember(pin, task.id) { mutableStateOf("") }
    val download = rememberDownload(app, pin) { status = it }
    Column(Modifier.fillMaxWidth().background(mint, rounded).padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Label("任务产物", pine)
        for (file in task.artifacts) key(file.key) {
            DownloadRow(app, pc, file, download)
        }
        if (status.isNotBlank()) Label(status)
    }
}

@Composable
fun FilePanel(app: CourierApp, pc: Pc, attach: Boolean, close: () -> Unit, insert: (String) -> Unit) {
    val pin = pc.endpoint.pin
    val scope = rememberCoroutineScope()
    var files by remember { mutableStateOf(emptyList<Artifact>()) }
    var search by remember(pin) { mutableStateOf("") }
    var applied by remember(pin) { mutableStateOf("") }
    var next by remember(pin) { mutableIntStateOf(0) }
    var total by remember(pin) { mutableIntStateOf(0) }
    var folder by remember { mutableStateOf("") }
    var diffEnabled by remember { mutableStateOf(false) }
    var diff by remember { mutableStateOf<String?>(null) }
    var status by remember { mutableStateOf("") }
    var working by remember { mutableStateOf(false) }
    var retry by remember(pin) { mutableStateOf<AttachmentBatch<Uri>?>(null) }
    val download = rememberDownload(app, pin)
    val channelBusy = "fileResume" !in pc.features && app.transfers.values.any { it.pin == pin }
    val onInsert by rememberUpdatedState(insert)
    val canAttach by rememberUpdatedState(attach)
    fun run(action: suspend (String) -> Unit) {
        if (working) return
        working = true
        status = "正在连接…"
        scope.launch {
            try {
                action(UUID.randomUUID().toString())
                status = ""
            } catch (e: Exception) {
                currentCoroutineContext().ensureActive()
                status = if (e is IllegalStateException) e.message.orEmpty() else "传输中断，请重试。"
            } finally { working = false }
        }
    }
    fun refresh(append: Boolean = false) = run { id ->
        val query = if (append) applied else search.trim()
        val offset = if (append) next else 0
        val result = app.request(pin, fileMessage("list", id).put("offset", offset).put("search", query))
        folder = result.optString("folder")
        diffEnabled = result.optBoolean("diffEnabled")
        val page = result.getJSONArray("files").mapRows {
            Artifact(it.getString("key"), it.getString("name"), it.getLong("size"), it.getLong("at"))
        }
        files = if (append) (files + page).distinctBy { it.key } else page
        next = offset + page.size
        total = if (page.isEmpty()) next else result.optInt("total", next)
        applied = query
    }
    fun uploadSelection(batch: AttachmentBatch<Uri>) {
        if (working || batch.pin != pin) return
        working = true
        retry = null
        status = "正在连接…"
        app.transferScope.launch {
            try {
                // Android can stop the activity while the system picker is open.
                withTimeout(30_000) { snapshotFlow { app.pcs[pin] }.first { it?.online == true } }
                // Transfers already shows this file's index, size and controls.
                status = ""
                val references = app.uploadAttachments(batch)
                if (pin in app.pcs && canAttach) onInsert(references)
                else app.note("已上传到电脑收件箱，请在原会话核对后引用。")
            } catch (e: Exception) {
                status = ""
                currentCoroutineContext().ensureActive()
                retry = batch
                status = when (e) {
                    is TimeoutCancellationException -> "连接超时，请重试。"
                    is IllegalStateException -> e.message.orEmpty()
                    else -> "上传中断，请检查文件权限和连接。"
                }
            } finally { working = false }
        }
    }
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { selection ->
        val selected = selection.distinct()
        when {
            selected.isEmpty() -> Unit
            selected.size > MAX_ATTACHMENTS -> status = "一次最多选择 $MAX_ATTACHMENTS 个附件，请重新选择。"
            else -> uploadSelection(AttachmentBatch(pin, selected))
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
            Transfers(app, pin) { _, key -> diff != null || files.none { it.key == key } }
            if (working) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (status.isNotEmpty()) Label(status, if (working) pine else rust)
            if (diff == null) {
                val canUpload = attach && !working && pc.online && !channelBusy
                retry?.let { batch ->
                    OutlinedButton({ uploadSelection(batch) }, Modifier.fillMaxWidth(), enabled = canUpload) {
                        Text("重试上传 · 已完成 ${batch.completed}/${batch.size}")
                    }
                }
                Button({ pick.launch(arrayOf("*/*")) }, Modifier.fillMaxWidth(), enabled = canUpload) {
                    Text("上传图片或文件到草稿")
                }
                Label("可多选，最多 $MAX_ATTACHMENTS 个附件，每个不超过 128 MiB")
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("电脑共享文件", Modifier.weight(1f), fontWeight = FontWeight.Bold)
                    RecentDownloadsButton(app, pin)
                    TextButton({ refresh() }, enabled = !working && pc.online) { Text("刷新") }
                }
                if (folder.isNotEmpty()) {
                    SelectionContainer { Label(folder) }
                    TextButton({ onInsert("请将生成的文件保存到「" + folder + "」") }, enabled = attach && !working) {
                        Text("将输出目录加入草稿")
                    }
                }
                if ("fileSearch" in pc.features) Row(verticalAlignment = Alignment.CenterVertically) {
                    OutlinedTextField(search, { search = it.take(140) }, Modifier.weight(1f),
                        singleLine = true, placeholder = { Text("搜索文件名") })
                    TextButton({ refresh() }, enabled = !working && pc.online) { Text("搜索") }
                }
                LazyColumn(Modifier.weight(1f).fillMaxWidth()) {
                    if (!working && files.isEmpty()) item { Label("暂无共享文件") }
                    items(files, key = { it.key }) { file ->
                        Box(Modifier.padding(vertical = 8.dp)) {
                            DownloadRow(app, pc, file, download, panel = true, enabled = !working && !channelBusy)
                        }
                    }
                    if (next < total) item {
                        TextButton({ refresh(true) }, enabled = !working && pc.online) {
                            Text("加载更多 · 已显示 " + files.size + " / " + total)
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
