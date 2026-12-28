package io.courier.mobile

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.os.Build
import android.os.PersistableBundle
import android.os.SystemClock
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.*
import org.json.JSONObject
import java.io.File
import java.util.Locale

private fun CourierApp.copyInvite(text: String) {
    val clip = ClipData.newPlainText("Courier", text)
    if (Build.VERSION.SDK_INT >= 33) clip.description.extras = PersistableBundle().apply {
        putBoolean(android.content.ClipDescription.EXTRA_IS_SENSITIVE, true)
    }
    getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
    if (Build.VERSION.SDK_INT < 33) note("已复制")
}

@Composable
internal fun InvitePanel(app: CourierApp, dismiss: () -> Unit, added: (String) -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val file = remember { File(app.filesDir, "invite-servers.txt") }
    var servers by remember { mutableStateOf(runCatching { file.readLines().mapNotNull {
        runCatching { InviteServer.parse(it) }.getOrNull()
    }.distinct() }.getOrDefault(emptyList())) }
    var server by remember { mutableStateOf(servers.firstOrNull()) }
    var setup by remember { mutableStateOf(servers.isEmpty()) }
    var input by remember { mutableStateOf("") }
    var owner by remember { mutableStateOf("") }
    var error by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    val pending = app.invitation
    var seconds by remember(pending) { mutableLongStateOf(pending?.remaining() ?: 0L) }
    var pc by remember(pending) { mutableStateOf("") }
    var name by remember(pending) { mutableStateOf("") }
    var ready by remember(pending) { mutableStateOf(false) }
    fun close() { if (!busy) dismiss() }
    fun update(invite: PendingInvite, msg: JSONObject) {
        if (app.invitation !== invite) return
        when (val status = msg.getString("status")) {
            "waiting" -> error = ""
            "claimed", "ready", "approved" -> {
                val pin = msg.getString("pc")
                require(pin.isFingerprint() && (pc.isEmpty() || pc == pin))
                pc = pin
                name = msg.getString("name").take(50)
                ready = status == "ready"
                error = ""
                if (status == "approved") {
                    app.acceptInvite(invite.endpoint(msg))
                    app.invitation = null
                    added(pin)
                }
            }
            "storage" -> error = "中转无法保存配置，请检查服务器权限。"
            else -> {
                app.invitation = null
                error = "邀请已失效，请重新生成。"
            }
        }
    }
    LaunchedEffect(Unit) {
        try { owner = withContext(Dispatchers.IO) { phonePin() } }
        catch (e: Exception) { currentCoroutineContext().ensureActive(); error = "无法读取手机证书" }
    }
    LaunchedEffect(pending) {
        if (pending == null) return@LaunchedEffect
        while (isActive && app.invitation === pending) {
            seconds = pending.remaining()
            if (seconds == 0L && !busy) {
                app.invitation = null
                error = "邀请已过期"
                break
            }
            delay(1000)
        }
    }
    LaunchedEffect(pending, busy) {
        if (pending == null || busy) return@LaunchedEffect
        while (isActive && app.invitation === pending) {
            try { update(pending, pending.server.call("poll", pending.token)) }
            catch (e: Exception) { currentCoroutineContext().ensureActive(); error = "连接中断，正在重试…" }
            delay(1700)
        }
    }
    fun runAction(action: suspend () -> Unit) {
        if (busy) return
        busy = true
        error = ""
        scope.launch {
            try { action() }
            catch (e: Exception) { currentCoroutineContext().ensureActive(); error = "邀请服务不可用，请核对地址、证书和网络。" }
            finally { busy = false }
        }
    }

    AlertDialog(onDismissRequest = { close() }, title = { Text(when {
        pending == null -> "邀请新电脑"
        pc.isEmpty() -> "等待新电脑接入"
        else -> "核对新电脑"
    }) }, text = {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (pending == null) {
                if (!setup) {
                    Label("选择中转服务器")
                    servers.forEachIndexed { index, item ->
                        val label = if (app.settings.hideIp) "中转 " + (index + 1) else item.host + ":" + item.port
                        FilterChip(item == server, { server = item }, { Text(label) }, enabled = !busy)
                    }
                    TextButton({ setup = true; error = "" }, enabled = !busy) { Text("管理中转") }
                } else {
                    OutlinedTextField(input, { input = it.take(300) }, Modifier.fillMaxWidth(), label = { Text("中转配置链接") })
                    FilledTonalButton({
                        val parsed = runCatching { InviteServer.parse(input) }.getOrNull()
                        if (parsed == null) { error = "请粘贴 courier://server/ 开头的配置链接" }
                        else {
                            val next = (servers + parsed).distinct()
                            runCatching { file.writeText(next.joinToString("\n") { it.setup }) }.onSuccess {
                                servers = next; server = parsed; setup = false; error = ""; input = ""
                            }.onFailure { error = "保存失败" }
                        }
                    }, enabled = input.isNotBlank()) { Text("保存中转") }
                    TextButton({ app.copyInvite(owner) }, enabled = owner.isNotEmpty()) { Text("复制手机证书指纹") }
                    if (servers.isNotEmpty()) TextButton({ setup = false; error = "" }) { Text("返回选择") }
                }
            } else {
                Label("单次有效  ·  " + String.format(Locale.ROOT, "%02d:%02d", seconds / 60, seconds % 60), pine)
                if (pc.isEmpty()) {
                    Text("在新电脑打开邀请链接，或运行 npm run mobile:join 后粘贴。")
                    FilledTonalButton({ app.copyInvite(pending.link) }, Modifier.fillMaxWidth()) { Text("复制邀请链接") }
                    OutlinedButton({
                        val share = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, pending.link)
                        runCatching { context.startActivity(Intent.createChooser(share, "发送到新电脑")) }
                            .onFailure { app.note("请改用复制链接") }
                    }, Modifier.fillMaxWidth()) { Text("分享链接") }
                } else {
                    Text(name, fontSize = 19.sp, fontWeight = FontWeight.Bold)
                    if (pc in app.pcs) Label("已绑定这台电脑，请取消邀请。", rust)
                    else if (!ready) {
                        Label("只在你面前的新电脑输入核对码")
                        Text(comparisonCode(pending.token, pending.owner, pc), fontFamily = FontFamily.Monospace,
                            color = pine, fontSize = 28.sp, letterSpacing = 2.sp)
                    } else Text("核对完成。绑定后可查看这台电脑的会话并下发任务。")
                }
            }
            if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (error.isNotBlank()) Label(error, rust)
        }
    }, confirmButton = {
        if (pending == null && !setup) {
            Button({
                val chosen = server ?: return@Button
                runAction {
                    val start = SystemClock.elapsedRealtime()
                    val msg = chosen.call("create")
                    when (msg.getString("status")) {
                        "waiting" -> app.invitation = PendingInvite(chosen, msg.getString("token"), owner, start + 300000)
                        "forbidden" -> error = "这台手机没有签发权限"
                        "limit" -> error = "待处理邀请过多，请稍后重试"
                        else -> error = "生成邀请失败"
                    }
                }
            }, enabled = !busy && server != null && owner.isNotEmpty()) { Text("生成链接") }
        } else if (pending != null && ready && pc !in app.pcs) {
            Button({ runAction { update(pending, pending.server.call("approve",pending.token,pc)) } },
                enabled = !busy && seconds > 10) { Text("确认绑定") }
        }
    }, dismissButton = {
        TextButton({
            if (pending == null) close()
            else runAction {
                val msg = pending.server.call("cancel",pending.token)
                if (msg.optString("status") == "cancelled") { app.invitation = null; dismiss() }
                else error = "邀请状态已变化"
            }
        }, enabled = !busy) { Text(if (pending == null) "关闭" else "取消邀请") }
    })
}
