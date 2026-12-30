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

@Composable
internal fun ComputerSettings(app: CourierApp, back: () -> Unit) {
    val settings = app.settings
    val computers = settings.ordered(app.pcs.values)
    Column(Modifier.fillMaxSize()) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "返回") }
            Text("管理电脑", fontSize = 21.sp, fontWeight = FontWeight.Bold)
        }
        LazyColumn(contentPadding = PaddingValues(14.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            if (computers.isEmpty()) item { Label("尚未配对电脑") }
            itemsIndexed(computers, key = { _, pc -> pc.endpoint.pin }) { index, pc ->
                val pin = pc.endpoint.pin
                val default = settings.defaultPc == pin
                val release = app.updates.release
                val upgrade = release?.desktopUpdate(pc.version) == true
                val scope = rememberCoroutineScope()
                var dialog by remember { mutableStateOf("") }
                var name by remember { mutableStateOf("") }
                var busy by remember { mutableStateOf(false) }
                fun move(delta: Int) {
                    val order = computers.map { it.endpoint.pin }.toMutableList()
                    order.add(index + delta, order.removeAt(index))
                    app.updateSettings(settings.copy(pcOrder = order))
                }
                Surface(shape = rounded, color = Color.White) {
                    Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            if (upgrade) UpdateDot()
                            Text(pc.endpoint.name, fontWeight = FontWeight.Bold, fontSize = 18.sp)
                        }
                        Label(pc.connectionLabel, if (pc.online) pine else muted)
                        if (!pc.online && pc.lastOnline > 0) Label("最后在线  " + messageTime(pc.lastOnline))
                        Label("Courier " + pc.version.ifEmpty { if (pc.online) "电脑端未上报版本" else "尚未获取版本" } +
                            if (upgrade) "  ·  可更新至 " + release?.version else "")
                        if (pc.online && ("cursorReviewSetup" in pc.features || "cursorReview" in pc.features ||
                                pc.windows.any { it.ide.equals("cursor", true) })) {
                            Label("Cursor 审批 · " + pc.cursorReviewHint(), if ("cursorReview" in pc.features) pine else muted)
                        }
                        if (pc.maintenance.isNotEmpty()) Label(pc.maintenance, pine)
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
                        if (pc.online && "codexReviewSetup" in pc.features) {
                            if ("codexReview" in pc.features) Label("Codex 审批 · 已开启逐条命令审批", pine)
                            else Label("Codex 审批 · 可在电脑托盘的「管理配对设备」中授权本手机")
                        }
                        if (pc.endpoint.relay == null) Label("未配置中转，直连或扫码同步")
                        if (upgrade && "upgrade" !in pc.features) Label("请在电脑端手动更新或启用远程升级。")
                        Row(Modifier.horizontalScroll(rememberScrollState())) {
                            if (pc.online && pc.scheduled) TextButton({ dialog = "cancel" }, enabled = !busy) { Text("取消预约") }
                            if (pc.online && !pc.scheduled && "restart" in pc.features)
                                TextButton({ dialog = "restart" }, enabled = !busy) { Text("重启服务") }
                            if (pc.online && !pc.scheduled && upgrade && "upgrade" in pc.features)
                                TextButton({ dialog = "upgrade" }, enabled = !busy) { Text("升级服务") }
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
                    "cancel", "restart", "upgrade" -> {
                        val action = dialog
                        val update = action == "upgrade"
                        val cancel = action == "cancel"
                        var idle by remember(action) { mutableStateOf("idleMaintenance" in pc.features && !cancel) }
                        AlertDialog(onDismissRequest = { dialog = "" },
                            title = { Text(pc.endpoint.name + when {
                                cancel -> " · 取消预约"
                                update -> " · 更新至 " + release?.version
                                else -> " · 重启 Courier"
                            }) },
                            text = { Column {
                                if (cancel) Text(pc.maintenance) else {
                                    if ("idleMaintenance" in pc.features) Row(verticalAlignment = Alignment.CenterVertically) {
                                        Checkbox(idle, { idle = it })
                                        Text(if (update) "空闲后更新" else "空闲后重启")
                                    }
                                    Text(if (idle) "等任务、队列和文件传输结束后执行，手机可断开。服务退出后预约失效。"
                                         else "连接会短暂断开，已打开的应用会保持运行。")
                                }
                            } },
                            confirmButton = { TextButton({
                                dialog = ""
                                busy = true
                                scope.launch {
                                    try {
                                        val cmd = obj("type" to "maintenance", "id" to UUID.randomUUID().toString(),
                                            "action" to action, "confirm" to true)
                                        if (idle) cmd.put("idle", true)
                                        if (update) cmd.put("version", release?.version)
                                        app.note(app.request(pin, cmd).getString("text"))
                                    } catch (_: TimeoutCancellationException) {
                                        app.note("未收到确认，请先核对电脑状态。")
                                    } catch (e: Exception) {
                                        coroutineContext.ensureActive()
                                        app.note(e.message ?: "操作失败")
                                    } finally { busy = false }
                                }
                            }, enabled = pc.online && (if (cancel) pc.scheduled else !pc.scheduled && action in pc.features && (!update || upgrade))) {
                                Text(when { cancel -> "确认取消"; idle -> "确认预约"; update -> "确认更新"; else -> "确认重启" })
                            } }, dismissButton = { TextButton({ dialog = "" }) { Text("取消") } })
                    }
                }
            }
        }
    }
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
