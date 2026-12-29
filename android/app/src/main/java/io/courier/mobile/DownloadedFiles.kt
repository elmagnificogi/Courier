package io.courier.mobile

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.webkit.MimeTypeMap
import androidx.compose.runtime.*
import kotlinx.coroutines.*
import org.json.JSONArray
import java.io.FileNotFoundException

// Only local ContentResolver results enter this index. A PC supplies a versioned
// file key, never a path, URI or intent. A new download can have the same name.
internal data class DownloadLink(val pin: String, val key: String, val uri: String,
                                 val picked: Boolean, val retained: Boolean = true)

internal fun List<DownloadLink>.withDownload(link: DownloadLink) =
    listOf(link) + filterNot { it.uri == link.uri || it.pin == link.pin && it.key == link.key }.take(127)

internal class DownloadedFiles(private val app: CourierApp) {
    private val prefs = app.getSharedPreferences("downloads", Context.MODE_PRIVATE)
    private var links by mutableStateOf(runCatching {
        JSONArray(prefs.getString("links", "[]")).mapRows {
            DownloadLink(it.getString("pin"), it.getString("key"), it.getString("uri"), it.getBoolean("picked"))
        }.filter { it.uri.startsWith("content://") }
    }.getOrDefault(emptyList()))

    operator fun get(pin: String, key: String) = links.firstOrNull { it.pin == pin && it.key == key }
    fun record(link: DownloadLink) = update(links.withDownload(link))
    fun forget(pin: String) = update(links.filterNot { it.pin == pin })
    fun forget(link: DownloadLink) = update(links - link)

    private fun update(next: List<DownloadLink>) {
        if (next == links) return
        val expired = links.filter { old ->
            old.picked && old.retained && next.none { it.uri == old.uri }
        }
        links = next
        val stored = JSONArray(next.filter { it.retained }.map {
            obj("pin" to it.pin, "key" to it.key, "uri" to it.uri, "picked" to it.picked)
        })
        prefs.edit().putString("links", stored.toString()).apply()
        if (expired.isNotEmpty()) app.transferScope.launch(Dispatchers.IO) {
            for (old in expired) runCatching {
                app.contentResolver.releasePersistableUriPermission(Uri.parse(old.uri), Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        }
    }
}

internal fun downloadMime(name: String, reported: String? = null,
                         lookup: (String) -> String? = { MimeTypeMap.getSingleton().getMimeTypeFromExtension(it) }): String {
    val extension = name.substringAfterLast('.', "").lowercase()
    if (extension == "apk") return "application/vnd.android.package-archive"
    val generic = "application/octet-stream"
    if (!reported.isNullOrBlank() && reported != generic && reported != "*/*") return reported
    return when (extension) {
        "md", "log", "kt", "ts", "tsx", "py", "yaml", "yml", "toml" -> "text/plain"
        else -> lookup(extension) ?: generic
    }
}

internal suspend fun CourierApp.openDownload(context: Context, link: DownloadLink, name: String) {
    val uri = Uri.parse(link.uri)
    val mime = try {
        withContext(Dispatchers.IO) {
            // The document may have been moved, deleted or had access revoked.
            (contentResolver.openAssetFileDescriptor(uri, "r") ?: throw FileNotFoundException()).close()
            downloadMime(name, runCatching { contentResolver.getType(uri) }.getOrNull())
        }
    } catch (e: Exception) {
        currentCoroutineContext().ensureActive()
        if (e is FileNotFoundException || e is SecurityException) {
            downloadedFiles.forget(link)
            note("文件已移走或无法访问，请重新下载。")
        } else note("暂时无法读取文件，请稍后重试。")
        return
    }
    if (downloadedFiles[link.pin, link.key] != link) return
    try {
        context.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
    } catch (_: ActivityNotFoundException) {
        note("手机上没有能打开此类文件的应用。")
    } catch (_: SecurityException) {
        note("系统未允许打开此文件，请检查应用权限。")
    }
}
