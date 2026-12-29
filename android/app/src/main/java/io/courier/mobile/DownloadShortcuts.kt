package io.courier.mobile

import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal fun downloadAction(name: String) = if (name.endsWith(".apk", ignoreCase = true)) "安装" else "打开"

@Composable
internal fun OpenDownloadButton(app: CourierApp, link: DownloadLink, name: String) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var opening by remember(link) { mutableStateOf(false) }
    Button({
        if (!opening) {
            opening = true
            scope.launch {
                try { app.openDownload(context, link, name) }
                finally { opening = false }
            }
        }
    }, enabled = !opening, contentPadding = PaddingValues(horizontal = 14.dp)) {
        Text(if (opening) "打开中" else downloadAction(name))
    }
}

@Composable
internal fun DownloadComplete(app: CourierApp, link: DownloadLink) {
    Row(Modifier.fillMaxWidth().background(mint, rounded).padding(start = 14.dp, top = 5.dp, bottom = 5.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Column(Modifier.weight(1f)) {
            Label(if (link.picked) "下载完成 · 已保存到所选位置" else "下载完成 · 下载/Courier", pine)
            Text(link.name, color = ink, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        OpenDownloadButton(app, link, link.name)
        IconButton({ app.downloadedFiles.dismiss(link) }) {
            Icon(Icons.Default.Close, "关闭下载提示", tint = pine)
        }
    }
}

@Composable
internal fun RecentDownloadsButton(app: CourierApp, pin: String) {
    val links = app.downloadedFiles.links
    val recent = remember(links, pin) { links.filter { it.pin == pin } }
    if (recent.isEmpty()) return
    var showing by rememberSaveable(pin) { mutableStateOf(false) }
    TextButton({ showing = true }) { Text("最近下载") }
    if (showing) Dialog({ showing = false }) {
        Surface(shape = rounded) {
            Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("最近下载", Modifier.weight(1f), fontWeight = FontWeight.Bold)
                    IconButton({ showing = false }) { Icon(Icons.Default.Close, "关闭最近下载") }
                }
                LazyColumn(Modifier.weight(1f, fill = false)) {
                    items(recent, key = { it.tag }) { link ->
                        // Downloads saved by earlier versions only stored the local URI.
                        var name by remember(link) { mutableStateOf(link.name) }
                        if (name.isEmpty()) LaunchedEffect(link) {
                            name = withContext(Dispatchers.IO) {
                                app.contentResolver.downloadName(Uri.parse(link.uri), "已下载的文件")
                            }
                        }
                        Row(Modifier.fillMaxWidth().padding(vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Column(Modifier.weight(1f)) {
                                Text(name.ifEmpty { "正在读取文件名…" }, maxLines = 3, overflow = TextOverflow.Ellipsis)
                                val pc = app.pcs[link.pin]?.endpoint?.name
                                val time = link.savedAt.takeIf { it > 0 }?.let { messageTime(it) }
                                Label(listOfNotNull(pc, time).joinToString(" · "))
                            }
                            if (name.isNotEmpty()) OpenDownloadButton(app, link, name)
                        }
                    }
                }
            }
        }
    }
}
