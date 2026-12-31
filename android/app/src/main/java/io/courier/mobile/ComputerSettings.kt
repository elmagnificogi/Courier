package io.courier.mobile

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.*
import java.util.UUID
import org.json.JSONObject

@Composable
internal fun ComputerSettings(app: CourierApp, back: () -> Unit) {
    val settings = app.settings
    val computers = settings.ordered(app.pcs.values)
    Column(Modifier.fillMaxSize()) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "返回") }
            Text("电脑管理", fontSize = 21.sp, fontWeight = FontWeight.Bold)
        }
        LazyColumn(contentPadding = PaddingValues(14.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            if (computers.isEmpty()) item { Label("尚未配对电脑") }
            itemsIndexed(computers, key = { _, pc -> pc.endpoint.pin }) { index, pc ->
                val pin = pc.endpoint.pin
                val default = settings.defaultPc == pin
                var dialog by remember { mutableStateOf("") }
                var name by remember { mutableStateOf("") }
                fun move(delta: Int) {
                    val order = computers.map { it.endpoint.pin }.toMutableList()
                    order.add(index + delta, order.removeAt(index))
                    app.updateSettings(settings.copy(pcOrder = order))
                }
                Surface(shape = rounded, color = Color.White) {
                    Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(pc.endpoint.name, Modifier.weight(1f), fontWeight = FontWeight.Bold, fontSize = 18.sp)
                            Label(pc.desktopVersionLabel)
                        }
                        Label(pc.connectionLabel, if (pc.online) pine else muted)
                        if (!pc.online && pc.lastOnline > 0) Label("最后在线  " + messageTime(pc.lastOnline))
                        MaintenanceStatus(pc)
                        Row(Modifier.horizontalScroll(rememberScrollState())) {
                            TextButton({ name = pc.endpoint.name; dialog = "name" }) { Text("改名") }
                            TextButton({ move(-1) }, enabled = index > 0) { Text("上移") }
                            TextButton({ move(1) }, enabled = index < computers.lastIndex) { Text("下移") }
                            TextButton({ app.updateSettings(settings.copy(defaultPc = if (default) "" else pin)) }) {
                                Text(if (default) "默认电脑 ✓" else "设为默认")
                            }
                        }
                        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            RouteMode.entries.forEach { mode ->
                                FilterChip(pc.mode == mode, { app.setMode(pin, mode) }, { Text(mode.label) },
                                    enabled = pc.endpoint.paths(mode).isNotEmpty())
                            }
                        }
                        if (pc.endpoint.relay == null) Label("未配置中转，直连或扫码同步")
                        Row(Modifier.horizontalScroll(rememberScrollState())) {
                            MaintenanceButton(app, pc, MaintenanceAction.Restart)
                            MaintenanceButton(app, pc, MaintenanceAction.Upgrade, checkFirst = true)
                            TextButton({ dialog = "remove" }) { Text("移除配对", color = rust) }
                        }
                    }
                }
                when (dialog) {
                    "remove" -> RemoveComputerDialog(pc, { dialog = "" }) { dialog = ""; app.remove(pin) }
                    "name" -> AlertDialog(onDismissRequest = { dialog = "" }, title = { Text("本机备注") },
                        text = { OutlinedTextField(name, { name = it.take(50) }, singleLine = true,
                            placeholder = { Text(pc.serverName) }, supportingText = { Text("留空恢复原名称") }) },
                        confirmButton = { TextButton({ app.rename(pin, name); dialog = "" }) { Text("保存") } },
                        dismissButton = { TextButton({ dialog = "" }) { Text("取消") } })
                }
            }
        }
    }
}

internal enum class MaintenanceAction(val command: String, val label: String) {
    Restart("restart", "重启服务"), Upgrade("upgrade", "更新服务"), Cancel("cancel", "取消预约")
}

internal val Pc.sourceUpdates get() = "sourceUpdate" in features

internal fun Pc.updateUnavailable(): String? = when {
    "updateDisabled" in features -> "电脑已关闭手机更新。请在电脑的 .env 中将 COURIER_ALLOW_UPDATE 改为 1，再重启服务。"
    "updateIncomplete" in features -> "电脑缺少更新脚本或程序文件，请在电脑上补全安装。"
    "updatePlatform" in features -> "手机更新服务目前仅支持 Windows 电脑。"
    sourceUpdates || "upgrade" in features -> null
    else -> "电脑未提供手机更新。若是 Git 安装，请先在电脑托盘点「更新服务」，升级到 1.0.2 或更高版本。若是 Windows 发布包，请检查电脑的 COURIER_ALLOW_UPDATE 是否关闭。"
}

internal data class SourcePreview(val text: String, val version: String? = null, val token: String? = null)

internal fun sourcePreview(reply: JSONObject): SourcePreview {
    val text = reply.getString("text")
    if (!reply.has("sourceToken") && !reply.has("version")) return SourcePreview(text)
    val version = reply.optString("version")
    val token = reply.optString("sourceToken")
    if (!version.matches(Regex("""\d{1,6}\.\d{1,6}\.\d{1,6}""")) ||
        !token.matches(Regex("[a-f0-9]{40}:[a-f0-9]{40}")) || token.take(40) == token.takeLast(40))
        return SourcePreview("电脑返回的源码版本无效，请重新检查。")
    return SourcePreview("官方 main · v$version\n" + token.take(7) + " → " + token.substring(41, 48), version, token)
}

@Composable
internal fun MaintenanceStatus(pc: Pc) {
    if (pc.maintenance.isNotBlank()) Label(pc.maintenance, pine)
    if (pc.scheduled && !pc.canCancelMaintenance) Label("由其他手机预约")
    if (pc.scheduled && pc.maintenanceWait.isNotBlank()) Label(pc.maintenanceWait)
}

internal fun Pc.maintenanceFor(requested: MaintenanceAction): MaintenanceAction? {
    if (!online) return null
    if (!scheduled) return requested
    if (!canCancelMaintenance) return null
    val owner = if (maintenanceAction == "upgrade") MaintenanceAction.Upgrade else MaintenanceAction.Restart
    return MaintenanceAction.Cancel.takeIf { requested == owner }
}

@Composable
internal fun MaintenanceButton(app: CourierApp, pc: Pc, requested: MaintenanceAction, checkFirst: Boolean = false) {
    val action = pc.maintenanceFor(requested) ?: return
    val cancel = action == MaintenanceAction.Cancel
    val update = action == MaintenanceAction.Upgrade
    val checks = app.updates
    val source = update && pc.sourceUpdates
    val release = if (update && !source) checks.release else null
    val releaseVersion = release?.takeIf { it.desktopUpdate(pc) }?.version
    val unavailable = if (update) pc.updateUnavailable() else null
    val supported = if (update) unavailable == null else cancel || action.command in pc.features
    if ((!supported || update && !source && releaseVersion == null) && !(update && checkFirst)) return
    val scope = app.transferScope
    var busy by remember { mutableStateOf(false) }
    var confirm by remember(action, pc.version, pc.features) { mutableStateOf(false) }
    TextButton({
        if (update && !source && checkFirst && supported) checks.check(manual = true)
        confirm = true
    }, enabled = !busy) { Text(action.label) }
    if (!confirm) return
    var preview by remember(pc.endpoint.pin, pc.version, source) { mutableStateOf<SourcePreview?>(null) }
    if (source && supported) LaunchedEffect(pc.endpoint.pin, pc.version) {
        preview = try {
            sourcePreview(app.request(pc.endpoint.pin, obj("type" to "sourceUpdateCheck",
                "id" to UUID.randomUUID().toString())))
        } catch (_: TimeoutCancellationException) {
            SourcePreview("电脑检查更新超时，请稍后重试。")
        } catch (e: Exception) {
            coroutineContext.ensureActive()
            SourcePreview(e.message ?: "检查源码更新失败。")
        }
    }
    val version = if (source) preview?.version else releaseVersion
    val message = when {
        !update -> null
        unavailable != null -> unavailable
        source && preview == null -> "正在检查电脑上的 Git 工作区和官方 main…"
        source -> preview?.text?.takeIf { version == null }
        checks.checking -> "正在检查 Courier 正式版…"
        checks.problem.isNotEmpty() && checkFirst && version == null -> checks.problem
        release == null -> "暂时无法获取正式版，请稍后再试。"
        pc.version.isBlank() -> "这台电脑未上报版本，请先在电脑端更新。"
        !release.desktop -> "正式版 ${release.version} 暂无可校验的电脑端更新包。"
        version == null -> "当前版本 ${pc.version}，正式版 ${release.version}，暂无可用更新。"
        else -> null
    }
    if (message != null) {
        AlertDialog(onDismissRequest = { confirm = false }, title = { Text(pc.endpoint.name + " · 更新服务") },
            text = { Text(message) }, confirmButton = { TextButton({ confirm = false }) { Text("关闭") } })
        return
    }
    var idle by remember(action, version) { mutableStateOf("idleMaintenance" in pc.features && !cancel) }
    AlertDialog(onDismissRequest = { confirm = false },
        title = { Text(pc.endpoint.name + when {
            cancel -> " · 取消预约"
            update -> " · 更新服务"
            else -> " · 重启 Courier"
        }) },
        text = { Column {
            if (cancel) Text(pc.maintenance) else {
                if (update) {
                    Text(preview?.text ?: "Courier ${pc.version} → $version")
                    if (!source && checks.cached) Label("使用上次查到的版本，电脑会再次核对正式版。")
                }
                if ("idleMaintenance" in pc.features) Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(idle, { idle = it })
                    Text(if (update) "空闲后更新" else "空闲后重启")
                }
                Text(if (idle) "等任务、队列和文件传输结束后执行，手机可断开。服务退出后预约失效。"
                     else "连接会短暂断开，已打开的应用会保持运行。")
            }
        } },
        confirmButton = { TextButton({
            confirm = false
            busy = true
            scope.launch {
                try {
                    val cmd = obj("type" to "maintenance", "id" to UUID.randomUUID().toString(),
                        "action" to action.command, "confirm" to true)
                    if (idle) cmd.put("idle", true)
                    if (update) cmd.put("version", version)
                    preview?.token?.let { cmd.put("sourceToken", it) }
                    app.note(app.request(pc.endpoint.pin, cmd).getString("text"))
                } catch (_: TimeoutCancellationException) {
                    app.note("未收到确认，请先核对电脑状态。")
                } catch (e: Exception) {
                    coroutineContext.ensureActive()
                    app.note(e.message ?: "操作失败")
                } finally { busy = false }
            }
        }) {
            Text(when { cancel -> "确认取消"; idle -> "确认预约"; update -> "确认更新"; else -> "确认重启" })
        } }, dismissButton = { TextButton({ confirm = false }) { Text("取消") } })
}

@Composable
private fun RemoveComputerDialog(pc: Pc, dismiss: () -> Unit, onConfirm: () -> Unit) {
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text("移除「" + pc.endpoint.name + "」？") },
        text = {
            Text("将删除手机上这台电脑的配对记录、草稿、会话标记和离线缓存。" +
                if (pc.online) "同时会尝试撤销电脑端授权。"
                else "电脑当前离线，请在电脑端手动撤销授权。")
        },
        confirmButton = { TextButton(onConfirm) { Text("移除", color = rust) } },
        dismissButton = { TextButton(dismiss) { Text("取消") } }
    )
}
