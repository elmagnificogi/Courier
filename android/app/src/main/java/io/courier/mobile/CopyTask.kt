package io.courier.mobile

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import kotlinx.coroutines.*
import java.security.MessageDigest
import java.util.Base64
import java.util.UUID

@Composable
internal fun CopyTask(app: CourierApp, pc: Pc, task: Task) {
    if (task.prompt.isBlank() || app.pcs.size < 2) return
    var show by remember(task.id) { mutableStateOf(false) }
    TextButton({ show = true }, enabled = app.incoming == null) { Text("复制到其他电脑") }
    if (!show) return
    var value by remember { mutableStateOf(task.prompt) }
    var context by remember { mutableStateOf(false) }
    val selected = remember { mutableStateListOf<Artifact>() }
    val text = if (context) value + "\n\n原会话回复\n" + task.text else value
    AlertDialog(onDismissRequest = { show = false }, title = { Text("复制任务 · " + pc.endpoint.name) },
        text = { Column(Modifier.verticalScroll(rememberScrollState())) {
            Label("请检查原电脑路径和敏感内容。选好会话后可编辑草稿，需手动发送。")
            OutlinedTextField(value, { value = it }, maxLines = 6, label = { Text("任务内容") })
            if (task.text.isNotBlank()) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(context, { context = it })
                    Text("附上这条回复")
                }
                if (context) Text(task.text)
            }
            for (file in task.artifacts) Row(verticalAlignment = Alignment.CenterVertically) {
                Checkbox(file in selected, { if (it) selected.add(file) else selected.remove(file) },
                    enabled = pc.online && "fileResume" in pc.features)
                Text(file.name + " · " + fileSizeLabel(file.size))
            }
            if (text.length > 16000) Text("超过 16000 字，请精简。")
        } }, confirmButton = {
            TextButton({
                show = false
                app.incoming = Incoming(text, emptyList(), source = pc.endpoint.pin, artifacts = selected.toList())
            }, enabled = value.isNotBlank() && text.length <= 16000 && app.incoming == null) { Text("选择电脑") }
        }, dismissButton = { TextButton({ show = false }) { Text("取消") } })
}

// Keep only a block in memory. The destination publishes its .part only after both digests agree.
internal suspend fun CourierApp.copyArtifact(source: String, dest: String, file: Artifact, progress: (String) -> Unit): String {
    require(source != dest && file.size in 0L..(128L * 1024 * 1024))
    val read = UUID.randomUUID().toString()
    val write = UUID.randomUUID().toString()
    return transfer(dest, write, "复制 · " + file.name) { item ->
        try {
            withContext(Dispatchers.IO) {
                val digest = MessageDigest.getInstance("SHA-256")
                var offset = 0L
                var path: String
                while (true) {
                    val block = fileBlock(source, read, fileMessage("download").put("key", file.key).put("offset", offset), true)
                    val bytes = Base64.getDecoder().decode(block.getString("data"))
                    val done = block.getBoolean("done")
                    check(block.getLong("offset") == offset + bytes.size && offset + bytes.size <= file.size && (done || bytes.isNotEmpty()))
                    digest.update(bytes)
                    for (i in bytes.indices step 49152) {
                        val end = minOf(i + 49152, bytes.size)
                        val chunk = Base64.getEncoder().encodeToString(bytes.copyOfRange(i, end))
                        val result = fileBlock(dest, write, fileMessage("upload").put("name", file.name)
                            .put("offset", offset).put("data", chunk).put("done", false), true)
                        offset += end - i
                        check(result.getLong("offset") == offset)
                    }
                    withContext(Dispatchers.Main.immediate) {
                        item.status = "已复制 " + fileSizeLabel(offset)
                        progress(item.status)
                    }
                    if (done) {
                        val sum = digest.hexDigest()
                        check(offset == file.size && sum == block.getString("checksum"))
                        val result = fileBlock(dest, write, fileMessage("upload").put("name", file.name).put("offset", offset)
                            .put("data", "").put("done", true).put("checksum", sum), true)
                        check(result.getString("checksum") == sum && result.getLong("offset") == offset)
                        path = result.getString("path")
                        break
                    }
                }
                path
            }
        } catch (e: Exception) {
            cancelFile(source, read)
            cancelFile(dest, write)
            throw e
        }
    }
}
