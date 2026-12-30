package io.courier.mobile

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.*
import java.util.UUID

internal data class Incoming(val text: String, val files: List<Uri>, val choose: Boolean = true,
    val id: String = UUID.randomUUID().toString(), val source: String = "", val destination: String = "",
    val artifacts: List<Artifact> = emptyList()) {
    val count get() = files.size + artifacts.size
}

@Suppress("DEPRECATION")
internal fun readShare(context: Context, intent: Intent): Incoming {
    val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.trim().orEmpty()
    val streams = if (intent.action == Intent.ACTION_SEND_MULTIPLE)
        intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM).orEmpty()
    else listOfNotNull(intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
    val files = streams.ifEmpty {
        intent.clipData?.let { data ->
            require(data.itemCount <= 8)
            (0 until data.itemCount).mapNotNull { data.getItemAt(it).uri }
        }.orEmpty()
    }.distinct()
    require(text.length <= 16000 && files.size <= 8 && (files.isNotEmpty() || text.isNotBlank()))
    for (uri in files) {
        require(uri.scheme == "content" && !uri.authority.isNullOrBlank())
        val provider = context.packageManager.resolveContentProvider(uri.authority!!, 0)
        require(provider?.applicationInfo?.uid != context.applicationInfo.uid && uri.authority != context.packageName + ".updates")
    }
    return Incoming(text, files)
}

@Composable
internal fun ShareTarget(app: CourierApp, share: Incoming) {
    AlertDialog(onDismissRequest = { app.incoming = null }, title = { Text(if (share.source.isEmpty()) "分享到 Courier" else "复制到另一台电脑") }, text = {
        Column(Modifier.verticalScroll(rememberScrollState())) {
            Text(share.text.take(150))
            if (share.count > 0) Label("附件 · " + share.count)
            Label("选择电脑和窗口，进入后还可以切换会话。确认前不会上传。")
            if (app.pcs.values.none { pc -> pc.endpoint.pin != share.source && pc.windows.any { pc.live(it.target) } }) Label("等待电脑上线…")
            for (pc in app.settings.ordered(app.pcs.values)) {
                val pin = pc.endpoint.pin
                if (pin == share.source) continue
                for (window in pc.windows) {
                    val turn = pc.turns[window.target] ?: continue
                    TextButton({
                        app.incoming = share.copy(choose = false, destination = pin)
                        app.destination = Destination(pin, window.target, turn.draftScope)
                    }, enabled = pc.live(window.target)) {
                        Text(pc.endpoint.name + " · " + window.ide + " · " + turn.title)
                    }
                }
            }
        }
    }, confirmButton = { TextButton({ app.incoming = null }) { Text("取消分享") } })
}

@Composable
internal fun ImportShare(app: CourierApp, pc: Pc, turn: Turn, share: Incoming, draftId: String, enabled: Boolean) {
    val uploading = share.id in app.importing
    var progress by remember { mutableStateOf("") }
    val pin = pc.endpoint.pin
    if (share.source.isNotBlank() && share.destination != pin) return
    val available = enabled && (share.count == 0 || "files" in pc.features) &&
        (share.artifacts.isEmpty() || "fileResume" in pc.features && app.pcs[share.source]?.online == true)
    Column(Modifier.fillMaxWidth().background(mint).padding(horizontal = 16.dp, vertical = 6.dp)) {
        Label(progress.ifBlank { "分享至 " + pc.endpoint.name + " · " + turn.title + "  附件 " + share.count })
        if (share.text.isNotEmpty()) Text(share.text.take(100), maxLines = 2)
        Row(Modifier.horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically) {
            TextButton({
                if (share.id in app.importing) return@TextButton
                app.importing[share.id] = true
                app.transferScope.launch {
                    try {
                        val pieces = mutableListOf(share.text)
                        for (file in share.artifacts) {
                            val path = app.copyArtifact(share.source, pin, file) { progress = it }
                            pieces.add("请查看文件「" + path + "」")
                        }
                        for (uri in share.files) {
                            val id = UUID.randomUUID().toString()
                            try {
                                val path = app.upload(pin, uri, id) { progress = it }
                                val image = app.contentResolver.getType(uri)?.startsWith("image/") == true
                                pieces.add((if (image) "请分析图片" else "请查看文件") + "「" + path + "」")
                            } catch (e: Exception) {
                                app.cancelFile(pin, id)
                                throw e
                            }
                        }
                        if (pin !in app.pcs) return@launch
                        val prior = app.drafts[draftId]
                        val result = (listOf(prior.text) + pieces).filter { it.isNotBlank() }.joinToString("\n")
                        check(!prior.locked && result.length <= 16000)
                        check(app.drafts.persist(draftId, Draft(result, if (prior.text.isBlank()) turn.revision else prior.revision)))
                        if (app.incoming == share) app.incoming = null
                        if (share.count > 0) app.note("附件已加入原会话草稿。")
                    } catch (e: Exception) {
                        currentCoroutineContext().ensureActive()
                        progress = "导入未完成，请检查文件权限、连接或草稿长度。"
                        app.note(progress)
                    } finally { app.importing.remove(share.id) }
                }
            }, enabled = available && !uploading) { Text(if (share.count == 0) "加入草稿" else "上传并加入草稿") }
            TextButton({ app.incoming = share.copy(choose = true) }, enabled = !uploading) { Text("换电脑") }
            TextButton({ app.incoming = null }, enabled = !uploading) { Text("取消") }
        }
    }
}
