package io.courier.mobile

import android.content.ContentResolver
import android.content.Intent
import android.content.ContentValues
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.RequiresApi
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import org.json.JSONObject
import java.io.OutputStream
import java.security.MessageDigest
import java.util.Base64
import java.util.UUID

internal fun CourierApp.downloading(pin: String, key: String) =
    transfers.values.any { it.pin == pin && it.fileKey == key }

@Composable
internal fun rememberDownload(app: CourierApp, pin: String, result: (String) -> Unit = {}): (Artifact) -> Unit {
    // The picker may recreate the activity. Keep the original PC and file together.
    var pending by rememberSaveable(pin) { mutableStateOf<Bundle?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
        val saved = pending
        pending = null
        if (uri != null && saved != null && saved.getString("pin") == pin) {
            val file = Artifact(saved.getString("key").orEmpty(), saved.getString("name").orEmpty(), saved.getLong("size"), 0)
            app.startDownload(pin, file, uri, result)
        }
    }
    return { file ->
        if (pending == null && !app.downloading(pin, file.key)) {
            result("")
            if (Build.VERSION.SDK_INT >= 29 && !app.settings.chooseDownloadLocation) {
                app.startDownload(pin, file, null, result)
            } else {
                pending = Bundle().apply {
                    putString("pin", pin)
                    putString("key", file.key)
                    putString("name", file.name)
                    putLong("size", file.size)
                }
                try { picker.launch(file.name) }
                catch (_: android.content.ActivityNotFoundException) {
                    pending = null
                    app.note("无法打开系统文件选择器。")
                }
            }
        }
    }
}

private fun CourierApp.startDownload(pin: String, file: Artifact, destination: Uri?, result: (String) -> Unit) {
    if (downloading(pin, file.key)) return
    if ("fileResume" !in pcs[pin]?.features.orEmpty() && transfers.values.any { it.pin == pin }) {
        note("请等待当前文件传输完成。")
        return
    }
    transferScope.launch {
        val id = UUID.randomUUID().toString()
        var requested = false
        val message = try {
            val saved = transfer(pin, id, "下载 · " + file.name, file.key) { item ->
                if (pcs[pin]?.online != true) {
                    item.status = "等待电脑重新连接…"
                    withTimeout(30_000) { snapshotFlow { pcs[pin] }.first { it == null || it.online } }
                }
                val pc = checkNotNull(pcs[pin]) { "电脑已取消配对。" }
                val resume = "fileResume" in pc.features
                item.status = "正在准备下载…"
                withContext(Dispatchers.IO) {
                    check(file.size in 0L..128L * 1024 * 1024) { "文件大小超出限制。" }
                    val total = fileSizeLabel(file.size)
                    suspend fun write(uri: Uri) {
                        val stream = contentResolver.openOutputStream(uri, "wt") ?: error("无法保存文件。")
                        stream.use { out ->
                            withContext(Dispatchers.Main.immediate) {
                                item.status = "等待电脑发送 · $total"
                                item.fraction = 0f
                                requested = true
                            }
                            var last = 0L
                            receiveDownload(out, file.size, resume, next = { offset ->
                                fileBlock(pin, id, fileMessage("download", id).put("key", file.key).put("offset", offset), resume)
                            }) { offset ->
                                val now = SystemClock.elapsedRealtime()
                                if (last == 0L || now - last >= 200 || offset == file.size) {
                                    last = now
                                    val label = "已下载 " + fileSizeLabel(offset) + " / " + total
                                    withContext(Dispatchers.Main.immediate) {
                                        item.status = label
                                        item.fraction = if (file.size == 0L) 1f else offset.toFloat() / file.size
                                    }
                                }
                            }
                        }
                    }
                    if (destination != null) {
                        check(destination.scheme == ContentResolver.SCHEME_CONTENT) { "请使用系统文件选择器选择保存位置。" }
                        write(destination)
                        val retained = runCatching {
                            contentResolver.takePersistableUriPermission(destination, Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        }.isSuccess
                        SavedDownload(destination, "已保存到所选位置。", retained)
                    } else if (Build.VERSION.SDK_INT >= 29) {
                        contentResolver.saveToDownloads(file.name, ::write)
                    } else error("请先选择保存位置。")
                }
            }
            downloadedFiles.record(DownloadLink(pin, file.key, saved.uri.toString(), destination != null, saved.retained))
            saved.message
        } catch (e: Exception) {
            if (requested) cancelFile(pin, id)
            currentCoroutineContext().ensureActive()
            when (e) {
                is TimeoutCancellationException -> "等待电脑响应超时，请检查连接。"
                is IllegalStateException -> e.message ?: "下载失败，请重试。"
                else -> "下载未完成，请检查存储空间和保存位置。"
            }
        }
        result(message)
        note(message)
    }
}

private data class SavedDownload(val uri: Uri, val message: String, val retained: Boolean = true)

// Called on Dispatchers.IO. Only publish our own new row after verification and close.
// A user-chosen document may belong to another provider and must never be deleted here.
@RequiresApi(29)
private suspend fun ContentResolver.saveToDownloads(name: String, write: suspend (Uri) -> Unit): SavedDownload {
    check(name.isNotBlank() && name != "." && name != ".." && name.none { it == '/' || it == '\\' || it.isISOControl() }) {
        "文件名无效。"
    }
    val mime = downloadMime(name)
    val fields = ContentValues().apply {
        put(MediaStore.MediaColumns.DISPLAY_NAME, name)
        put(MediaStore.MediaColumns.MIME_TYPE, mime)
        put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Courier")
        put(MediaStore.MediaColumns.IS_PENDING, 1)
    }
    val uri = insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, fields) ?: error("无法创建下载文件。")
    var published = false
    try {
        write(uri)
        currentCoroutineContext().ensureActive()
        val ready = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
        check(update(uri, ready, null, null) == 1) { "无法保存下载文件。" }
        published = true
        // MediaStore adds a suffix if the original name is already taken.
        val actual = runCatching {
            query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
                if (it.moveToFirst()) it.getString(0) else null
            }
        }.getOrNull() ?: name
        return SavedDownload(uri, "已保存到「下载/Courier/$actual」")
    } finally {
        if (!published) runCatching { delete(uri, null, null) }
    }
}

internal suspend fun receiveDownload(out: OutputStream, length: Long, resume: Boolean,
    next: suspend (Long) -> JSONObject, progress: suspend (Long) -> Unit) {
    val digest = if (resume) MessageDigest.getInstance("SHA-256") else null
    var offset = 0L
    while (true) {
        currentCoroutineContext().ensureActive()
        val response = next(offset)
        val bytes = Base64.getDecoder().decode(response.getString("data"))
        val done = response.getBoolean("done")
        offset += bytes.size
        check(response.getLong("offset") == offset && offset <= length && (done || bytes.isNotEmpty())) {
            "下载位置不一致，请重试。"
        }
        digest?.update(bytes)
        if (done) {
            check(offset == length) { "文件不完整，请重试。" }
            if (digest != null) check(digest.hexDigest() == response.getString("checksum")) { "下载校验失败。" }
        }
        out.write(bytes)
        progress(offset)
        if (done) return
    }
}
