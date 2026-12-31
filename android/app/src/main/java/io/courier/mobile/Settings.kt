package io.courier.mobile

import android.Manifest
import kotlinx.coroutines.launch
import android.content.Intent
import android.content.SharedPreferences
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.activity.compose.BackHandler
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

enum class HomeTab(val label: String, val description: String) {
    Workbench("工作台", "查看会话进度和待回答的问题"),
    Computers("我的电脑", "管理连接、启动客户端和选择窗口"),
    Tasks("任务记录", "查找已发送的任务和回复")
}

data class AppSettings(
    val hideIp: Boolean = false,
    val followReplies: Boolean = true,
    val background: Boolean = false,
    val questionAlerts: Boolean = true,
    val resultAlerts: Boolean = true,
    val hideDetails: Boolean = false,
    val hiddenTabs: Set<HomeTab> = emptySet(),
    val cacheEnabled: Boolean = false, val cacheDays: Int = 7, val cacheMb: Int = 16,
    val defaultPc: String = "", val pcOrder: List<String> = emptyList(),
    val chooseDownloadLocation: Boolean = false
) {
    val visibleTabs get() = HomeTab.entries.filterNot { it in hiddenTabs }

    fun showTab(tab: HomeTab, show: Boolean) =
        copy(hiddenTabs = if (show) hiddenTabs - tab else hiddenTabs + tab)

    fun homeTab(preferred: HomeTab?): HomeTab? =
        preferred?.takeUnless { it in hiddenTabs } ?: visibleTabs.firstOrNull()

    fun ordered(pcs: Collection<Pc>) = pcs.sortedWith(compareBy<Pc> {
        pcOrder.indexOf(it.endpoint.pin).takeIf { index -> index >= 0 } ?: Int.MAX_VALUE
    }.thenBy { it.endpoint.name })

    fun save(prefs: SharedPreferences) {
        prefs.edit().putBoolean("hideIp", hideIp).putBoolean("followReplies", followReplies)
            .putBoolean("chooseDownloadLocation", chooseDownloadLocation)
            .putBoolean("background", background).putBoolean("questionAlerts", questionAlerts)
            .putBoolean("resultAlerts", resultAlerts).putBoolean("hideDetails", hideDetails)
            .putBoolean("cacheEnabled", cacheEnabled).putInt("cacheDays", cacheDays).putInt("cacheMb", cacheMb)
            .putString("defaultPc", defaultPc).putString("pcOrder", pcOrder.joinToString(","))
            .putStringSet("hiddenHomeTabs", hiddenTabs.map { it.name }.toSet()).apply()
    }

    companion object {
        fun load(prefs: SharedPreferences) = AppSettings(
            hideIp = prefs.getBoolean("hideIp", false),
            followReplies = prefs.getBoolean("followReplies", true),
            background = prefs.getBoolean("background", false),
            chooseDownloadLocation = prefs.getBoolean("chooseDownloadLocation", false),
            questionAlerts = prefs.getBoolean("questionAlerts", true),
            resultAlerts = prefs.getBoolean("resultAlerts", true),
            hideDetails = prefs.getBoolean("hideDetails", false),
            cacheEnabled = prefs.getBoolean("cacheEnabled", false),
            cacheDays = prefs.getInt("cacheDays", 7).coerceIn(1, 30),
            cacheMb = prefs.getInt("cacheMb", 16).coerceIn(4, 64),
            defaultPc = prefs.getString("defaultPc", "").orEmpty(),
            pcOrder = prefs.getString("pcOrder", "").orEmpty().split(",").filter { it.isFingerprint() }.distinct(),
            hiddenTabs = prefs.getStringSet("hiddenHomeTabs", null).orEmpty().mapNotNull { key ->
                HomeTab.entries.find { it.name == key }
            }.toSet()
        )
    }

    fun alert(computer: String, title: String, status: String): TaskAlert? {
        val approval = Approval.fromStatus(status)
        val question = status == "question" || approval != null
        if (question && !questionAlerts || !question && !resultAlerts) return null
        if (approval != null) return if (hideDetails) TaskAlert("Courier", "待审批")
            else TaskAlert("$computer · ${approval.label}", approval.notice)
        val label = statusText(status)
        return if (hideDetails) TaskAlert("Courier", label) else TaskAlert(computer, "$title · $label")
    }
}

data class TaskAlert(val title: String, val text: String)

@Composable
internal fun SettingsGroup(title: String, content: @Composable ColumnScope.() -> Unit) {
    Text(title, Modifier.padding(start = 8.dp, top = 18.dp, bottom = 8.dp),
        color = pine, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
    Surface(color = Color.White, shape = rounded) { Column(content = content) }
}

@Composable
private fun Option(title: String, description: String, checked: Boolean, enabled: Boolean = true,
                   change: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().toggleable(checked, enabled = enabled, role = Role.Switch, onValueChange = change)
        .padding(horizontal = 18.dp, vertical = 14.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f).padding(end = 12.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(title, color = if (enabled) ink else muted, fontWeight = FontWeight.Medium)
            Label(description)
        }
        Switch(checked, onCheckedChange = null, enabled = enabled)
    }
}

@Composable
private fun SyncDiagnostics(app: CourierApp, back: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "返回") }
            Text("同步诊断", fontSize = 22.sp, fontWeight = FontWeight.Bold)
        }
        Label("只核对各窗口当前选中的会话。重建不会重新发送任务。导出不含电脑名、正文或地址。")
        if (app.pcs.isEmpty()) Label("还没有配对电脑")
        for ((pin, pc) in app.pcs.toMap()) key(pin) {
            var bytes by remember { mutableLongStateOf(0L) }
            var generation by remember { mutableIntStateOf(0) }
            LaunchedEffect(generation) { app.cache.size(pin) { bytes = it } }
            SettingsGroup(pc.endpoint.name) {
                if (pc.turns.isEmpty()) Label("暂无会话 · ${bytes / 1024} KB · ${app.cache.issue(pin)?.label ?: "无缓存错误"}")
                for (turn in pc.turns.values) key(turn.historyKey(pin)) {
                    val chat = turn.historyKey(pin)
                    val report = syncReport(pc, turn, app.recentHistory.peek(chat), app.syncHealth[chat], bytes, app.cache.issue(pin))
                    var busy by remember { mutableStateOf(false) }
                    Column(Modifier.padding(14.dp)) {
                        Text(turn.title, fontWeight = FontWeight.Bold, maxLines = 2)
                        Text(report, fontSize = 13.sp)
                        Row {
                            TextButton({
                                busy = true
                                scope.launch {
                                    try { app.note(app.resync(pin, turn)) }
                                    catch (_: Exception) { app.note("未能重建，请检查电脑连接和会话。") }
                                    finally { generation++; busy = false }
                                }
                            }, enabled = !busy && pc.live(turn.target) && !turn.busy && turn.session.isNotBlank()) {
                                Text(if (busy) "正在核对" else "重建会话")
                            }
                            TextButton({
                                val intent = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, report)
                                runCatching { context.startActivity(Intent.createChooser(intent, "导出脱敏诊断")) }
                                    .onFailure { app.note("没有可用的导出应用") }
                            }) { Text("导出脱敏诊断") }
                        }
                    }
                }
            }
        }
    }
}

private enum class SettingsPage { Computers, Updates, Diagnostics }

@Composable
private fun SettingsLink(title: String, detail: String, update: Boolean = false, open: () -> Unit) {
    Row(Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = open)
        .padding(horizontal = 18.dp, vertical = 16.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title, Modifier.weight(1f), color = ink, fontWeight = FontWeight.Medium)
        if (update) UpdateDot()
        Label(detail, if (update) pine else muted)
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, Modifier.size(20.dp), tint = muted)
    }
}

@Composable
fun SettingsScreen(app: CourierApp, back: () -> Unit) {
    var page by rememberSaveable { mutableStateOf<SettingsPage?>(null) }
    val scroll = rememberScrollState()
    page?.let { current ->
        val close = { page = null }
        BackHandler(onBack = close)
        when (current) {
            SettingsPage.Computers -> ComputerSettings(app, close)
            SettingsPage.Updates -> UpdateSettings(app, close)
            SettingsPage.Diagnostics -> SyncDiagnostics(app, close)
        }
        return
    }
    val settings = app.settings
    val context = LocalContext.current
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) app.setBackground(true) else app.note("请在系统设置中允许 Courier 发送通知，再开启后台连接。")
    }
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically) {
            IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "返回") }
            Text("设置", fontSize = 22.sp, fontWeight = FontWeight.Bold)
        }
        Column(Modifier.fillMaxWidth().verticalScroll(scroll)
            .padding(start = 16.dp, end = 16.dp, bottom = 28.dp)) {
            Surface(Modifier.padding(top = 12.dp), color = Color.White, shape = rounded) {
                Column {
                    SettingsLink("电脑管理", "${app.pcs.size} 台") { page = SettingsPage.Computers }
                    HorizontalDivider(Modifier.padding(horizontal = 18.dp), color = fog)
                    val update = app.hasUpdate
                    SettingsLink("版本与更新", if (update) "有可用更新" else "v" + BuildConfig.VERSION_NAME, update) {
                        page = SettingsPage.Updates
                    }
                }
            }
            SettingsGroup("显示") {
                Option("隐藏 IP 地址", "电脑列表只显示名称和连接状态", settings.hideIp) {
                    app.updateSettings(settings.copy(hideIp = it))
                }
                HorizontalDivider(Modifier.padding(horizontal = 18.dp), color = fog)
                Option("自动跟随新回复", "对话有新内容时滚到最新，上滑阅读时暂停", settings.followReplies) {
                    app.updateSettings(settings.copy(followReplies = it))
                }
            }
            SettingsGroup("首页标签") {
                HomeTab.entries.forEachIndexed { index, tab ->
                    if (index > 0) HorizontalDivider(Modifier.padding(horizontal = 18.dp), color = fog)
                    Option(tab.label, tab.description, tab !in settings.hiddenTabs) { show ->
                        app.updateSettings(app.settings.showTab(tab, show))
                    }
                }
            }
            SettingsGroup("连接") {
                val paired = app.hasPairedComputer
                Option("后台连接", when {
                    !paired -> "配对电脑后即可开启"
                    settings.background -> "离开应用后保持同步，通知栏显示连接状态"
                    else -> "离开应用约 15 秒后断开，回来时自动重连"
                }, settings.background, enabled = paired) { on ->
                    if (on && Build.VERSION.SDK_INT >= 33 && !app.canNotify())
                        permission.launch(Manifest.permission.POST_NOTIFICATIONS)
                    else app.setBackground(on)
                }
                if (settings.background) {
                    HorizontalDivider(Modifier.padding(horizontal = 18.dp), color = fog)
                    Row(Modifier.fillMaxWidth().padding(start = 18.dp, end = 8.dp, top = 6.dp, bottom = 8.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        Label("锁屏后经常断开？请检查系统是否限制了 Courier 的后台用电。",
                            modifier = Modifier.weight(1f))
                        TextButton({
                            val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                Uri.fromParts("package", context.packageName, null))
                            runCatching { context.startActivity(intent) }
                                .onFailure { app.note("请在系统设置中打开 Courier 的应用详情。") }
                        }) { Text("应用详情") }
                    }
                }
            }
            if (Build.VERSION.SDK_INT >= 29) SettingsGroup("文件下载") {
                Option("每次选择保存位置", "关闭时直接保存到「下载/Courier」", settings.chooseDownloadLocation) {
                    app.updateSettings(settings.copy(chooseDownloadLocation = it))
                }
            }
            SettingsGroup("离线阅读") {
                Option("加密缓存", "加密保存最近的会话历史、当前对话和任务记录，重启后先显示缓存，连接前仅供阅读", settings.cacheEnabled) {
                    app.updateSettings(settings.copy(cacheEnabled = it))
                }
                if (settings.cacheEnabled) Column(Modifier.padding(horizontal = 18.dp)) {
                    Label("保留时间")
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        for (days in listOf(1, 7, 30)) FilterChip(settings.cacheDays == days,
                            { app.updateSettings(settings.copy(cacheDays = days)) }, { Text("$days 天") })
                    }
                    Label("所有电脑合计上限")
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        for (mb in listOf(4, 16, 64)) FilterChip(settings.cacheMb == mb,
                            { app.updateSettings(settings.copy(cacheMb = mb)) }, { Text("$mb MB") })
                    }
                    TextButton({ app.clearCache() }) { Text("清除离线缓存") }
                }
            }
            TextButton({ page = SettingsPage.Diagnostics }, Modifier.padding(start = 12.dp)) { Text("同步诊断") }
            SettingsGroup("任务提醒") {
                Option("提问和审批提醒", "有问题待回答，或 Cursor、Codex 等待审批时通知", settings.questionAlerts) {
                    app.updateSettings(settings.copy(questionAlerts = it))
                }
                HorizontalDivider(Modifier.padding(horizontal = 18.dp), color = fog)
                Option("任务结果提醒", "任务完成、停止或失败时通知", settings.resultAlerts) {
                    app.updateSettings(settings.copy(resultAlerts = it))
                }
                HorizontalDivider(Modifier.padding(horizontal = 18.dp), color = fog)
                Option("隐藏通知详情", "新通知只显示状态，隐藏电脑名和会话标题", settings.hideDetails) {
                    app.updateSettings(settings.copy(hideDetails = it))
                }
            }
            if (!settings.background) Label("开启后台连接后，离开应用也能收到任务提醒。",
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 12.dp))
        }
    }
}
