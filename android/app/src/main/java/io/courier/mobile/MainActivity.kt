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
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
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
        receive(intent)
    }
    private fun receive(intent: Intent) {
        if (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) {
            app.incoming = runCatching { readShare(this, intent) }.getOrElse {
                app.note("请分享文字或最多 $MAX_ATTACHMENTS 个可读取的文件。")
                null
            }
        } else if (intent.component?.className == SESSION_NOTIFICATION) {
            Destination.read(intent)?.let { app.destination = it }
        }
    }
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        if (state == null) receive(intent)
        enableEdgeToEdge()
        setContent {
            MaterialTheme(colorScheme = lightColorScheme(primary = pine, background = fog, surface = Color.White,
                onSurface = ink, onBackground = ink, secondaryContainer = mint, error = rust)) {
                Surface(color = fog) {
                    Box(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing).imePadding()) {
                        Home(app)
                        InboxBanner(app)
                        app.incoming?.let { if (it.choose) ShareTarget(app, it) }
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
    val tabs = app.settings.visibleTabs
    var selectedPage by rememberSaveable {
        mutableStateOf<HomeTab?>(if (app.hasPairedComputer) HomeTab.Workbench else HomeTab.Computers)
    }
    val page = app.settings.homeTab(selectedPage)
    var settingsOpen by rememberSaveable { mutableStateOf(false) }
    var searching by rememberSaveable { mutableStateOf(false) }
    var query by rememberSaveable { mutableStateOf("") }
    var focus by rememberSaveable { mutableStateOf(DeskFilter.All) }
    val list = key(page) { rememberLazyListState() }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    fun selectTab(tab: HomeTab?) {
        selectedPage = tab
        query = ""
        searching = false
        focus = DeskFilter.All
    }
    LaunchedEffect(page, settingsOpen) {
        if (settingsOpen) return@LaunchedEffect
        if (page != selectedPage) selectTab(page)
        while (page == HomeTab.Workbench) {
            now = System.currentTimeMillis()
            kotlinx.coroutines.delay(15000)
        }
    }
    var selected by rememberSaveable { mutableStateOf("") }
    var target by rememberSaveable { mutableStateOf("") }
    var pairing by rememberSaveable { mutableStateOf(false) }
    var inviting by rememberSaveable { mutableStateOf(false) }
    var detailPin by rememberSaveable { mutableStateOf("") }
    var input by remember { mutableStateOf("") }
    val pcs = app.settings.ordered(app.pcs.values).sortedByDescending { it.endpoint.pin == app.settings.defaultPc }
    var requested by rememberSaveable { mutableStateOf<String?>(null) }
    var ticket by rememberSaveable { mutableStateOf("") }
    fun closeDestination() { target = ""; requested = null; ticket = "" }
    LaunchedEffect(app.destination) {
        val d = app.destination ?: return@LaunchedEffect
        app.destination = null
        if (d.pin !in app.pcs) return@LaunchedEffect
        pairing = false
        inviting = false
        detailPin = ""
        settingsOpen = false
        selected = d.pin
        target = d.target
        ticket = d.task
        requested = d.session
    }
    fun showComputer(pin: String) {
        closeDestination()
        if (HomeTab.Computers in tabs) selectTab(HomeTab.Computers)
        else detailPin = pin
    }
    fun bind(raw: String) {
        runCatching {
            val (endpoint, token) = Endpoint.pairing(raw.trim())
            app.add(endpoint, token)
            pairing = false
            input = ""
            showComputer(endpoint.pin)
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
        BackHandler { closeDestination() }
        // A second link to another message in the same chat only changes the scroll target.
        val route = requested?.let { Destination(selected, target, it) }
        if (route != null && !route.matches(current)) key(route) {
            // Keep the original list, filters and scroll position until the exact chat arrives.
            AwaitSession(app, current, route, ::closeDestination)
        }
        else {
            if (route != null && current.live(target)) LaunchedEffect(route) { requested = null }
            key(selected, target) { Conversation(app, current, target, ::closeDestination, ticket) { ticket = "" } }
            return
        }
    }
    val opening = current != null && target.isNotEmpty()
    @Composable
    fun computerCard(pc: Pc) {
        DeviceCard(app, pc, app.settings.hideIp, reconnect = { app.reconnect(pc.endpoint.pin) }) {
            detailPin = ""
            requested = null
            ticket = ""
            selected = pc.endpoint.pin
            target = it
        }
    }
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(start = 21.dp, end = 14.dp, top = 14.dp, bottom = 16.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("Courier", fontWeight = FontWeight.Bold, fontSize = 30.sp, letterSpacing = (-1).sp)
                Label(pcs.count { it.online }.toString() + " 台在线  /  共 " + pcs.size + " 台电脑")
            }
            if (opening) IconButton({ closeDestination() }) {
                CircularProgressIndicator(Modifier.size(32.dp), strokeWidth = 2.dp)
                Icon(Icons.Default.Close, "取消等待会话", tint = pine)
            } else FilledTonalIconButton(onClick = { pcs.forEach {
                if (it.online) app.send(it.endpoint.pin, obj("type" to "refresh")) else app.reconnect(it.endpoint.pin)
            } }) { Icon(Icons.Default.Refresh, "刷新连接") }
            Button(onClick = { closeDestination(); pairing = true }, contentPadding = PaddingValues(horizontal = 14.dp)) {
                Icon(Icons.Default.Add, null); Text("配对")
            }
            val hasUpdate = app.hasUpdate
            IconButton({ closeDestination(); settingsOpen = true }) {
                BadgedBox(badge = { if (hasUpdate) UpdateDot() }) {
                    Icon(Icons.Default.Settings, if (hasUpdate) "设置，有可用更新" else "设置", tint = pine)
                }
            }
        }
        val canSearch = page != null && page != HomeTab.Computers && pcs.isNotEmpty()
        val showSearch = searching && canSearch && page == selectedPage
        val filter = if (showSearch) query.trim() else ""
        val records = if (page == HomeTab.Tasks) taskResults(pcs, filter) else emptyList()
        Transfers(app) { pin, key ->
            records.orEmpty().none { (endpoint, task) -> endpoint.pin == pin && task.artifacts.any { it.key == key } }
        }
        if (tabs.isNotEmpty()) Row(Modifier.fillMaxWidth().padding(horizontal = 18.dp), horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically) {
            tabs.forEach { tab ->
                key(tab) { FilterChip(page == tab, { closeDestination(); selectTab(tab) }, { Text(tab.label) }) }
            }
            Spacer(Modifier.weight(1f))
            if (canSearch) IconButton({
                closeDestination()
                searching = !searching
                query = ""
                focus = DeskFilter.All
            }) { Icon(if (searching) Icons.Default.Close else Icons.Default.Search,
                if (searching) "退出搜索" else "跨电脑搜索", tint = pine) }
        }
        if (showSearch) {
            BackHandler(enabled = !opening) { searching = false; query = "" }
            OutlinedTextField(query, { query = it.take(100) },
                Modifier.fillMaxWidth().padding(horizontal = 16.dp), singleLine = true, shape = rounded,
                placeholder = { Text(if (page == HomeTab.Workbench) "搜索电脑、项目、会话或任务" else "搜索电脑、提问或回复") })
        }
        if (page == HomeTab.Workbench && showSearch) {
            // Loading a history index never switches a desktop tab or resumes a task.
            pcs.forEach { pc ->
                val targets = pc.historyTargets()
                key(pc.endpoint.pin) {
                    LaunchedEffect(targets) {
                        for (entry in targets) {
                            app.loadSessions(pc.endpoint.pin, entry)
                            kotlinx.coroutines.delay(300)
                        }
                    }
                }
            }
        }
        LaunchedEffect(filter, focus, searching) { list.scrollToItem(0) }
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), state = list, contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)) {
            if (pcs.isEmpty()) item {
                Column(Modifier.fillMaxWidth().background(Color(0xFF104B43), rounded).padding(24.dp)) {
                    Image(painterResource(R.drawable.courier_logo), contentDescription = "Courier",
                        modifier = Modifier.size(48.dp).clip(RoundedCornerShape(12.dp)))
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
            if (page == null && pcs.isNotEmpty()) item {
                Column(Modifier.fillMaxWidth().padding(top = 24.dp), horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Label("首页标签已全部隐藏")
                    FilledTonalButton({ closeDestination(); settingsOpen = true }) { Text("设置首页标签") }
                }
            }
            if (page == HomeTab.Workbench && pcs.isNotEmpty()) {
                workbench(app, pcs, now, filter, focus, { focus = it }, ::showComputer)
            }
            if (page == HomeTab.Computers) items(pcs, key = { it.endpoint.pin }) { pc -> computerCard(pc) }
            if (page == HomeTab.Tasks) {
                val lanes = pcs.flatMap { pc -> pc.queueGroups().map { pc to it } }.filter { (pc, group) ->
                    filter.isEmpty() || pc.endpoint.name.contains(filter, true) || group.matches(filter)
                }
                items(lanes, key = { (pc, group) -> "queue:" + draftKey(pc.endpoint.pin, group.target, group.session) }) { (pc, group) ->
                    Surface(color = Color.White, shape = rounded) {
                        QueueControls(app, pc, group.turn, group.lane, fromTasks = true)
                    }
                }
                if (records == null) item { Label("正在搜索任务记录…") }
                else if (records.isEmpty() && pcs.isNotEmpty() && lanes.isEmpty()) item {
                    Label(if (filter.isBlank()) "暂无任务记录" else "没有匹配的任务")
                }
                items(records.orEmpty(), key = { it.first.pin + it.second.id }) { (endpoint, task) ->
                    TaskCard(task, endpoint.name, pc = app.pcs[endpoint.pin]) {
                        app.destination = Destination(endpoint.pin, task.target, task.session, task.id)
                    }
                }
            }
        }
    }

    // Keep pairing codes and offline controls accessible even when the computers tab is hidden.
    app.pcs[detailPin]?.let { pc ->
        androidx.compose.ui.window.Dialog(onDismissRequest = { detailPin = "" }) {
            Column(Modifier.fillMaxWidth().background(Color.White, rounded).verticalScroll(rememberScrollState())) {
                computerCard(pc)
                TextButton({ detailPin = "" }, Modifier.align(Alignment.End).padding(end = 12.dp)) { Text("关闭") }
            }
        }
    }
    if (inviting) InvitePanel(app, dismiss = { inviting = false }, added = { pin ->
        inviting = false
        showComputer(pin)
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
                add("cursor" to "Cursor")
                if ("launchAgents" in pc.features) add("cursorAgents" to "Cursor Agents")
                add("codex" to "Codex")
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
private fun DeviceCard(app: CourierApp, pc: Pc, hideIp: Boolean, reconnect: () -> Unit, open: (String) -> Unit) {
    Column(Modifier.fillMaxWidth().background(Color.White, rounded).padding(16.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(10.dp).background(if (pc.online) pine else Color(0xFFA8B6B3), CircleShape))
            Column(Modifier.padding(start = 10.dp).weight(1f)) {
                Text(pc.endpoint.name, fontSize = 19.sp, fontWeight = FontWeight.SemiBold)
                if (app.updates.release?.desktopUpdate(pc) == true) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        UpdateDot()
                        Label("有可用更新")
                    }
                }
                val unread = app.unread.values.filter { it.dest.pin == pc.endpoint.pin }
                val unreadChats = app.replies.tags(pc.endpoint.pin) + unread.map { it.dest.tag }
                if (unreadChats.isNotEmpty()) {
                    val approval = unread.firstNotNullOfOrNull { Approval.fromStatus(it.status) }
                    val pending = when {
                        approval != null -> "● ${approval.label}  "
                        unread.any { it.status == "question" } -> "● 待回答  "
                        else -> ""
                    }
                    Text(pending + unreadChats.size + " 个会话未读", color = if (pending.isNotEmpty()) Color(0xFFBD322A) else pine, fontSize = 13.sp)
                }
                val address = if (pc.via == "中转") pc.endpoint.relay?.host.orEmpty() else pc.endpoint.host
                Label(if (hideIp || address.isBlank()) pc.connectionLabel else address + "  ·  " + pc.connectionLabel,
                    if (pc.online) pine else muted)
            }
            if (pc.online && "launchDesktop" in pc.features) LaunchMenu(app, pc)
            if (!pc.online && pc.code.isEmpty()) IconButton(reconnect) { Icon(Icons.Default.Refresh, "重连") }
        }
        if (pc.code.isNotBlank()) {
            Label("请在这台电脑的配对终端输入", modifier = Modifier.padding(top = 16.dp))
            Text(pc.code, fontSize = 34.sp, color = pine, letterSpacing = 5.sp, fontWeight = FontWeight.Bold)
        }
        pc.windows.forEach { w ->
            val turn = pc.turns[w.target]
            val live = pc.live(w.target)
            val activity = turn?.let { pc.activity(it) }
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
                    activity?.pending == true || activity?.problem == true -> Badge(activity.label, true)
                    activity?.busy == true || activity?.state == "received" -> Badge(activity.label)
                    activity?.state == "stopped" -> Label(activity.label)
                    w.target == "codex:local" && turn.session.isEmpty() -> Label("未选会话")
                    else -> Label("空闲")
                }
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = muted)
            }
        }
    }
}

data class InboxItem(val dest: Destination, val title: String, val status: String, val revision: String)

@Composable
private fun InboxBanner(app: CourierApp) {
    val item = app.banner ?: return
    val pc = app.pcs[item.dest.pin] ?: return
    val alert = app.settings.alert(pc.endpoint.name, item.title, item.status) ?: return
    LaunchedEffect(item) {
        kotlinx.coroutines.delay(6500)
        if (app.banner == item) app.banner = null
    }
    Surface(Modifier.fillMaxWidth().padding(12.dp), shape = rounded, shadowElevation = 6.dp, color = Color.White) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f).clickable {
                app.banner = null
                app.destination = item.dest
            }.padding(16.dp)) {
                Text(alert.title, fontWeight = FontWeight.Bold, color = pine, maxLines = 1)
                Text(alert.text, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            IconButton({ app.banner = null }) { Icon(Icons.Default.Close, "关闭提醒") }
        }
    }
}
