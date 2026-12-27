package io.courier.mobile

import android.Manifest
import android.content.Intent
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions

val ink = Color(0xFF192D2B)
val pine = Color(0xFF006B5C)
val muted = Color(0xFF576D6A)
val fog = Color(0xFFF1F5F4)
val mint = Color(0xFFCCF3E6)
val rust = Color(0xFF9D451B)
val rounded = RoundedCornerShape(20.dp)

class MainActivity : ComponentActivity() {
    private val app get() = application as CourierApp
    override fun onStart() { super.onStart(); app.active(true) }
    override fun onStop() { app.active(false); super.onStop() }
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        enableEdgeToEdge()
        setContent {
            MaterialTheme(colorScheme = lightColorScheme(primary = pine, background = fog, surface = Color.White,
                onSurface = ink, onBackground = ink, secondaryContainer = mint, error = rust)) {
                Surface(color = fog) {
                    Box(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing).imePadding()) {
                        Home(app)
                    }
                }
            }
        }
    }
}

@Composable
fun Label(text: String, color: Color = muted, modifier: Modifier = Modifier) {
    Text(text, modifier, color, fontSize = 13.sp, lineHeight = 19.sp)
}

@Composable
fun Badge(label: String, attention: Boolean = false) {
    Text(label, Modifier.background(if (attention) Color(0xFFFFE6CC) else mint, CircleShape)
        .padding(horizontal = 10.dp, vertical = 4.dp), if (attention) rust else pine, fontSize = 12.sp, fontWeight = FontWeight.Medium)
}

@Composable
fun Home(app: CourierApp) {
    var page by rememberSaveable { mutableStateOf(0) }
    var selected by rememberSaveable { mutableStateOf("") }
    var target by rememberSaveable { mutableStateOf("") }
    var remove by remember { mutableStateOf("") }
    var pairing by rememberSaveable { mutableStateOf(false) }
    var input by remember { mutableStateOf("") }
    val pcs = app.pcs.values.sortedBy { it.endpoint.name }
    fun bind(raw: String) {
        runCatching {
            val (endpoint, token) = Endpoint.pairing(raw.trim())
            app.add(endpoint, token)
            pairing = false
            input = ""
            page = 0
        }.onFailure { app.note("无法识别配对信息，请使用 Courier 电脑端生成的二维码。") }
    }
    val scan = rememberLauncherForActivityResult(ScanContract()) { result -> result.contents?.let { bind(it) } }
    fun startBackground() { app.startForegroundService(Intent(app, ConnectionService::class.java)) }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
        if (it) startBackground() else app.note("允许通知后可开启后台连接和任务提醒。")
    }
    val current = app.pcs[selected]
    if (current != null && target.isNotEmpty()) {
        BackHandler { target = "" }
        key(selected, target) { Conversation(app, current, target) { target = "" } }
        return
    }
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(start = 21.dp, end = 14.dp, top = 14.dp, bottom = 16.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("Courier", fontWeight = FontWeight.Bold, fontSize = 30.sp, letterSpacing = (-1).sp)
                Label(pcs.count { it.online }.toString() + " 台在线  /  共 " + pcs.size + " 台电脑")
            }
            FilledTonalIconButton(onClick = { pcs.forEach {
                if (it.online) app.send(it.endpoint.pin, obj("type" to "refresh")) else app.reconnect(it.endpoint.pin)
            } }) { Icon(Icons.Default.Refresh, "刷新连接") }
            Button(onClick = { pairing = true }, contentPadding = PaddingValues(horizontal = 14.dp)) {
                Icon(Icons.Default.Add, null); Text("配对")
            }
        }
        Row(Modifier.padding(horizontal = 18.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            listOf("我的电脑", "任务记录").forEachIndexed { index, text ->
                FilterChip(page == index, { page = index }, { Text(text) })
            }
        }
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)) {
            if (pcs.isEmpty()) item {
                Column(Modifier.fillMaxWidth().background(Color(0xFF104B43), rounded).padding(24.dp)) {
                    Icon(Icons.AutoMirrored.Filled.Send, null, tint = mint, modifier = Modifier.size(40.dp))
                    Spacer(Modifier.height(22.dp))
                    Text("连接第一台电脑", fontSize = 24.sp, fontWeight = FontWeight.Bold, color = Color.White)
                    Spacer(Modifier.height(12.dp))
                    Text("手机和电脑加入同一个 ZeroTier 网络，在电脑的 Courier 目录运行", color = mint)
                    SelectionContainer { Text("npm run mobile:pair", color = Color.White,
                        fontFamily = FontFamily.Monospace, modifier = Modifier.padding(vertical = 16.dp)) }
                    Button({ pairing = true }, colors = ButtonDefaults.buttonColors(containerColor = mint, contentColor = pine)) {
                        Text("扫码配对")
                    }
                }
            }
            if (page == 0) items(pcs, key = { it.endpoint.pin }) { pc ->
                DeviceCard(pc, { remove = pc.endpoint.pin }, { app.reconnect(pc.endpoint.pin) }) {
                    selected = pc.endpoint.pin
                    target = it
                }
            }
            if (page == 1) {
                val tasks = pcs.flatMap { pc -> pc.tasks.map { pc to it } }.sortedByDescending { it.second.at }
                if (tasks.isEmpty() && pcs.isNotEmpty()) item { Label("还没有手机下发的任务。连接电脑后可同步最近记录。") }
                items(tasks, key = { it.first.endpoint.pin + it.second.id }) { (pc, task) ->
                    TaskCard(task, pc.endpoint.name) {
                        if (pc.online && pc.windows.any { it.target == task.target }) {
                            selected = pc.endpoint.pin
                            target = task.target
                        } else app.note("原窗口已离线，仍可查看任务记录。")
                    }
                }
            }
        }
        if (pcs.isNotEmpty()) Row(Modifier.fillMaxWidth().background(Color.White).padding(horizontal = 20.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("后台连接", fontWeight = FontWeight.Medium)
                Label(if (app.keep.value) "已开启任务提醒" else "关闭时，离开 APP 后会断开")
            }
            Switch(app.keep.value, { on ->
                if (!on) app.stopService(Intent(app, ConnectionService::class.java))
                else if (Build.VERSION.SDK_INT >= 33) permission.launch(Manifest.permission.POST_NOTIFICATIONS)
                else startBackground()
            })
        }
    }

    if (pairing) AlertDialog(onDismissRequest = { pairing = false }, title = { Text("添加电脑") }, text = {
        Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Text("在已开启 ZeroTier 的电脑上运行 npm run mobile:pair，扫描二维码，再把手机显示的六位码输入电脑。")
            FilledTonalButton({ scan.launch(ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                .setOrientationLocked(false).setBeepEnabled(false).setPrompt("扫描 Courier 配对二维码")) }, Modifier.fillMaxWidth()) {
                Text("打开相机扫码")
            }
            OutlinedTextField(input, { input = it.take(2048) }, label = { Text("或粘贴电脑端配对信息") }, maxLines = 4)
        }
    }, confirmButton = { TextButton({ bind(input) }, enabled = input.isNotBlank()) { Text("使用配对信息") } },
        dismissButton = { TextButton({ pairing = false; input = "" }) { Text("取消") } })

    app.pcs[remove]?.let { pc ->
        AlertDialog(onDismissRequest = { remove = "" }, title = { Text("移除 " + pc.endpoint.name + "？") },
            text = { Text("本机会删除记录并尝试撤销授权。电脑离线时，请在电脑端用 npm run mobile -- list 和 revoke 撤销授权。") },
            confirmButton = { TextButton({ app.remove(remove); remove = "" }) { Text("移除", color = rust) } },
            dismissButton = { TextButton({ remove = "" }) { Text("取消") } })
    }
}

@Composable
private fun DeviceCard(pc: Pc, remove: () -> Unit, reconnect: () -> Unit, open: (String) -> Unit) {
    Column(Modifier.fillMaxWidth().background(Color.White, rounded).padding(16.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(10.dp).background(if (pc.online) pine else Color(0xFFA8B6B3), CircleShape))
            Column(Modifier.padding(start = 10.dp).weight(1f)) {
                Text(pc.endpoint.name, fontSize = 19.sp, fontWeight = FontWeight.SemiBold)
                Label(pc.endpoint.host + "  ·  " + pc.status, if (pc.online) pine else muted)
            }
            if (!pc.online && pc.code.isEmpty()) IconButton(reconnect) { Icon(Icons.Default.Refresh, "重连") }
            IconButton(remove) { Icon(Icons.Default.Close, "移除电脑", tint = muted) }
        }
        if (pc.code.isNotBlank()) {
            Label("请在这台电脑的配对终端输入", modifier = Modifier.padding(top = 16.dp))
            Text(pc.code, fontSize = 34.sp, color = pine, letterSpacing = 5.sp, fontWeight = FontWeight.Bold)
        }
        if (pc.online && pc.windows.none { it.target != "codex:local" }) {
            Label(if (pc.windows.isEmpty()) "未发现调试窗口。请检查 IDE 调试端口或安装 Codex CLI。"
                else "未发现调试窗口，可使用 Codex 本机会话。部分 Cursor 版本禁止远程调试。",
                modifier = Modifier.padding(top = 14.dp))
        }
        if (pc.online) pc.windows.forEach { w ->
            val turn = pc.turns[w.target]
            val task = pc.tasks.firstOrNull { it.target == w.target && it.session == turn?.session }
            HorizontalDivider(Modifier.padding(top = 12.dp), color = fog)
            Row(Modifier.fillMaxWidth().clickable { open(w.target) }.padding(vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f).padding(end = 10.dp)) {
                    Label(when {
                        w.target == "codex:local" -> "Codex · 本机会话"
                        w.target.startsWith("cursor:uia-") -> "Cursor · 本机窗口"
                        w.ide == "cursor" -> "Cursor"
                        else -> "Codex"
                    }, pine)
                    Text(turn?.title?.takeUnless { it == "当前会话" } ?: w.title, fontWeight = FontWeight.Medium,
                        maxLines = 2, overflow = TextOverflow.Ellipsis)
                    if (turn != null && turn.title != w.title && turn.title != "当前会话")
                        Text(w.title, color = muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                when {
                    turn == null -> Label("读取中")
                    turn.minimized -> Label("已最小化")
                    turn.readOnly -> Label("只读")
                    turn.question.isNotBlank() -> Badge("待回答", true)
                    task?.desktopPending == true -> Badge(statusText(task.status), false)
                    turn.busy || task?.inFlight == true -> Badge("执行中")
                    task?.status == "failed" -> Badge("发送失败", true)
                    w.target == "codex:local" && turn.session.isEmpty() -> Label("未选会话")
                    turn.text.trimEnd().lastOrNull() in listOf('?', '？') -> Badge("待回答", true)
                    else -> Label("空闲")
                }
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = muted)
            }
        }
    }
}
