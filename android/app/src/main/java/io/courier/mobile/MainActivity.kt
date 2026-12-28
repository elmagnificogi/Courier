package io.courier.mobile

import android.os.Bundle
import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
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
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.withContext
import java.util.UUID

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
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        Destination.read(intent)?.let { app.destination = it }
    }
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        if (state == null) Destination.read(intent)?.let { app.destination = it }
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
    var page by rememberSaveable { mutableIntStateOf(if (app.hasPairedComputer) 2 else 0) }
    var settingsOpen by rememberSaveable { mutableStateOf(false) }
    var searching by rememberSaveable { mutableStateOf(false) }
    var query by rememberSaveable { mutableStateOf("") }
    var focus by rememberSaveable { mutableStateOf(DeskFilter.All) }
    val list = key(page) { rememberLazyListState() }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(page) {
        while (page == 2) {
            now = System.currentTimeMillis()
            kotlinx.coroutines.delay(15000)
        }
    }
    var selected by rememberSaveable { mutableStateOf("") }
    var target by rememberSaveable { mutableStateOf("") }
    var remove by remember { mutableStateOf("") }
    var pairing by rememberSaveable { mutableStateOf(false) }
    var inviting by rememberSaveable { mutableStateOf(false) }
    var input by remember { mutableStateOf("") }
    val pcs = app.pcs.values.sortedBy { it.endpoint.name }
    var requested by rememberSaveable { mutableStateOf<String?>(null) }
    var ticket by rememberSaveable { mutableStateOf("") }
    LaunchedEffect(app.destination) {
        val d = app.destination ?: return@LaunchedEffect
        app.destination = null
        if (d.pin !in app.pcs) return@LaunchedEffect
        pairing = false
        remove = ""
        settingsOpen = false
        selected = d.pin
        target = d.target
        ticket = d.task
        requested = d.session
    }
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
    if (settingsOpen) {
        BackHandler { settingsOpen = false }
        SettingsScreen(app) { settingsOpen = false }
        return
    }
    val current = app.pcs[selected]
    if (current != null && target.isNotEmpty()) {
        val back = { target = ""; requested = null }
        BackHandler { back() }
        val route = requested?.let { Destination(selected, target, it, ticket) }
        if (route != null && !route.matches(current)) TaskLanding(app, current, route, back)
        else {
            if (route != null && current.live(target)) LaunchedEffect(route) { requested = null }
            key(selected, target) { Conversation(app, current, target, back) }
        }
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
            IconButton({ settingsOpen = true }) { Icon(Icons.Default.Settings, "设置", tint = pine) }
        }
        Row(Modifier.fillMaxWidth().padding(horizontal = 18.dp), horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically) {
            listOf(2 to "工作台", 0 to "我的电脑", 1 to "任务记录").forEach { (index, text) ->
                FilterChip(page == index, { page = index; query = ""; searching = false }, { Text(text) })
            }
            Spacer(Modifier.weight(1f))
            if (page != 0 && pcs.isNotEmpty()) IconButton({
                searching = !searching
                query = ""
                focus = DeskFilter.All
            }) { Icon(if (searching) Icons.Default.Close else Icons.Default.Search,
                if (searching) "退出搜索" else "跨电脑搜索", tint = pine) }
        }
        val filter = query.trim()
        if (searching && page != 0 && pcs.isNotEmpty()) {
            BackHandler { searching = false; query = "" }
            OutlinedTextField(query, { query = it.take(100) },
                Modifier.fillMaxWidth().padding(horizontal = 16.dp), singleLine = true, shape = rounded,
                placeholder = { Text(if (page == 2) "搜索电脑、项目、会话或任务" else "搜索电脑、提问或回复") })
        }
        if (page == 2 && searching) {
            // Loading a history index never switches a desktop tab or resumes a task.
            pcs.forEach { pc ->
                val targets = pc.historyTargets()
                key(pc.endpoint.pin) {
                    LaunchedEffect(targets) {
                        for (entry in targets) app.send(pc.endpoint.pin, obj("type" to "sessions", "target" to entry))
                    }
                }
            }
        }
        val records = if (page == 1) taskResults(pcs, filter) else emptyList()
        LaunchedEffect(filter, focus, searching) { list.scrollToItem(0) }
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), state = list, contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)) {
            if (pcs.isEmpty()) item {
                Column(Modifier.fillMaxWidth().background(Color(0xFF104B43), rounded).padding(24.dp)) {
                    Icon(Icons.AutoMirrored.Filled.Send, null, tint = mint, modifier = Modifier.size(40.dp))
                    Spacer(Modifier.height(22.dp))
                    Text("连接第一台电脑", fontSize = 24.sp, fontWeight = FontWeight.Bold, color = Color.White)
                    Spacer(Modifier.height(12.dp))
                    Text("电脑配置中转或两端加入同一 ZeroTier 网络，然后在电脑的 Courier 目录运行", color = mint)
                    SelectionContainer { Text("npm run mobile:pair", color = Color.White,
                        fontFamily = FontFamily.Monospace, modifier = Modifier.padding(vertical = 16.dp)) }
                    Button({ pairing = true }, colors = ButtonDefaults.buttonColors(containerColor = mint, contentColor = pine)) {
                        Text("扫码配对")
                    }
                }
            }
            if (page == 2 && pcs.isNotEmpty()) workbench(app, pcs, now, filter, focus, { focus = it }) {
                page = 0; searching = false; query = ""
            }
            if (page == 0) items(pcs, key = { it.endpoint.pin }) { pc ->
                DeviceCard(app, pc, app.settings.hideIp, { remove = pc.endpoint.pin }, { app.reconnect(pc.endpoint.pin) }) {
                    selected = pc.endpoint.pin
                    target = it
                }
            }
            if (page == 1) {
                if (records == null) item { Label("正在搜索任务记录…") }
                else if (records.isEmpty() && pcs.isNotEmpty()) item {
                    Label(if (filter.isBlank()) "暂无任务记录" else "没有匹配的任务")
                }
                items(records.orEmpty(), key = { it.first.pin + it.second.id }) { (endpoint, task) ->
                    TaskCard(task, endpoint.name) {
                        app.destination = Destination(endpoint.pin, task.target, task.session, task.id)
                    }
                }
            }
        }
    }

    if (inviting) InvitePanel(app, dismiss = { inviting = false }, added = {
        inviting = false
        page = 0
        searching = false
        query = ""
    })
    if (pairing) AlertDialog(onDismissRequest = { pairing = false }, title = { Text("添加电脑") }, text = {
        Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Button({ pairing = false; input = ""; inviting = true }, Modifier.fillMaxWidth()) {
                Text(if (app.invitation == null) "生成邀请链接" else "查看待确认邀请")
            }
            HorizontalDivider(color = fog)
            Label("已有电脑配对码")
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
private fun taskResults(pcs: List<Pc>, query: String): List<Pair<Endpoint, Task>>? {
    // Results can be 160k characters each. Keep full-text scans off the main
    // thread, and don't repeat the scan whenever only a live window updates.
    val sources = pcs.map { it.endpoint to it.tasks }
    val records = remember(sources) {
        sources.flatMap { (endpoint, tasks) -> tasks.map { endpoint to it } }.sortedByDescending { it.second.at }
    }
    if (query.isEmpty()) return records
    var hits by remember(query, pcs.map { it.endpoint.pin }) { mutableStateOf<List<Pair<Endpoint, Task>>?>(null) }
    LaunchedEffect(records, query) {
        hits = withContext(Dispatchers.Default) {
            records.filter { (endpoint, task) ->
                ensureActive()
                task.matchesSearch(endpoint.name, query)
            }
        }
    }
    return hits
}

@Composable
private fun LaunchMenu(app: CourierApp, pc: Pc) {
    val scope = rememberCoroutineScope()
    var expanded by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    Box {
        TextButton({ expanded = true }, enabled = !busy) {
            if (busy) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
            else {
                Text("启动")
                Icon(Icons.Default.ArrowDropDown, null)
            }
        }
        DropdownMenu(expanded, { expanded = false }) {
            val commands = buildList {
                add("cursor" to "启动 Cursor")
                if ("launchAgents" in pc.features) add("cursorAgents" to "打开 Cursor Agents")
                add("codex" to "启动 Codex")
            }
            for ((ide, label) in commands) {
                DropdownMenuItem(text = { Text(label) }, onClick = {
                    expanded = false
                    busy = true
                    scope.launch {
                        try {
                            val result = app.request(pc.endpoint.pin, obj("type" to "launch", "ide" to ide,
                                "id" to UUID.randomUUID().toString()))
                            app.note(pc.endpoint.name + " · " + result.getString("text"))
                        } catch (_: TimeoutCancellationException) {
                            app.note("未收到启动结果，请刷新电脑列表。")
                        } catch (e: Exception) {
                            coroutineContext.ensureActive()
                            app.note(e.message ?: "无法启动客户端")
                        } finally { busy = false }
                    }
                })
            }
        }
    }
}

@Composable
private fun DeviceCard(app: CourierApp, pc: Pc, hideIp: Boolean, remove: () -> Unit, reconnect: () -> Unit, open: (String) -> Unit) {
    Column(Modifier.fillMaxWidth().background(Color.White, rounded).padding(16.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(10.dp).background(if (pc.online) pine else Color(0xFFA8B6B3), CircleShape))
            Column(Modifier.padding(start = 10.dp).weight(1f)) {
                Text(pc.endpoint.name, fontSize = 19.sp, fontWeight = FontWeight.SemiBold)
                val address = if (pc.via == "中转") pc.endpoint.relay?.host.orEmpty() else pc.endpoint.host
                Label(if (hideIp || address.isBlank()) pc.connectionLabel else address + "  ·  " + pc.connectionLabel,
                    if (pc.online) pine else muted)
            }
            if (pc.online && "launchDesktop" in pc.features) LaunchMenu(app, pc)
            if (!pc.online && pc.code.isEmpty()) IconButton(reconnect) { Icon(Icons.Default.Refresh, "重连") }
            IconButton(remove) { Icon(Icons.Default.Close, "移除电脑", tint = muted) }
        }
        if (pc.code.isNotBlank()) {
            Label("请在这台电脑的配对终端输入", modifier = Modifier.padding(top = 16.dp))
            Text(pc.code, fontSize = 34.sp, color = pine, letterSpacing = 5.sp, fontWeight = FontWeight.Bold)
        }
        pc.windows.forEach { w ->
            val turn = pc.turns[w.target]
            val live = pc.live(w.target)
            val task = pc.tasks.firstOrNull { it.target == w.target && it.session == turn?.draftScope }
            HorizontalDivider(Modifier.padding(top = 12.dp), color = fog)
            Row(Modifier.fillMaxWidth().clickable(enabled = live || turn != null) { open(w.target) }.padding(vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f).padding(end = 10.dp)) {
                    Label(when {
                        w.agentWindow -> "Cursor · Agents"
                        w.target == "codex:local" -> "Codex · 本机会话"
                        w.target.startsWith("cursor:uia-") -> "Cursor · 本机窗口"
                        w.ide == "cursor" -> "Cursor"
                        else -> "Codex"
                    }, pine)
                    Text(turn?.title?.takeUnless { it == "当前会话" } ?: w.title, fontWeight = FontWeight.Medium,
                        maxLines = 2, overflow = TextOverflow.Ellipsis)
                    if (w.target != "codex:local" && turn != null && turn.title != w.title && turn.title != "当前会话")
                        Text(w.title, color = muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                when {
                    !live && turn != null -> Label("只读缓存")
                    !pc.online -> Label("离线")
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
