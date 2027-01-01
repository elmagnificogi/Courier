package io.courier.mobile

import android.net.Uri
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import java.util.UUID

internal const val MAX_ATTACHMENTS = 8

internal fun Draft.appendAttachments(vararg parts: String): String? {
    if (locked) return null
    return (listOf(text) + parts).filter(String::isNotBlank).joinToString("\n").takeIf { it.length <= 16000 }
}

internal data class UploadedAttachment(val path: String, val image: Boolean)

// One selection belongs to one computer. Keep successful references in order
// until the whole selection can be inserted into the original draft at once.
internal class AttachmentBatch<T>(val pin: String, selection: List<T>) {
    private val files = selection.distinct()
    private val uploaded = mutableListOf<UploadedAttachment>()
    val size get() = files.size
    val completed get() = uploaded.size

    init { require(size <= MAX_ATTACHMENTS) }

    suspend fun collect(cancel: (String) -> Unit, upload: suspend (T, String) -> UploadedAttachment): String {
        while (completed < size) {
            currentCoroutineContext().ensureActive()
            val id = UUID.randomUUID().toString()
            try {
                uploaded.add(upload(files[completed], id))
            } catch (e: Exception) {
                cancel(id)
                throw e
            }
        }
        currentCoroutineContext().ensureActive()
        // Keep adjacent images in one request, including on single-line Cursor inputs.
        return buildString {
            uploaded.forEachIndexed { index, file ->
                if (uploaded.getOrNull(index - 1)?.image == file.image) append("、")
                else {
                    if (index > 0) append("，")
                    append(if (file.image) "请分析图片" else "请查看文件")
                }
                append("「").append(file.path).append("」")
            }
        }
    }
}

internal suspend fun CourierApp.uploadAttachments(batch: AttachmentBatch<Uri>, progress: (String) -> Unit = {}): String =
    batch.collect({ cancelFile(batch.pin, it) }) { uri, id ->
        val label = if (batch.size > 1) "上传附件 ${batch.completed + 1}/${batch.size}" else "上传文件"
        progress(label)
        val image = withContext(Dispatchers.IO) { contentResolver.getType(uri)?.startsWith("image/") == true }
        val path = upload(batch.pin, uri, id, label) { progress("$label · $it") }
        UploadedAttachment(path, image)
    }
