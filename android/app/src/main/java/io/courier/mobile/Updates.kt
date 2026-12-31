package io.courier.mobile

import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.FileProvider
import kotlinx.coroutines.*
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

internal data class Release(val version: String, val apkHash: String?, val desktop: Boolean) {
    fun phoneUpdate(installed: String) = apkHash != null && newer(version, installed)
    fun desktopUpdate(installed: String) = desktop && newer(version, installed)

    fun encode() = obj("version" to version, "apkHash" to apkHash.orEmpty(), "desktop" to desktop).toString()

    companion object {
        fun decode(raw: String?): Release? = runCatching {
            val saved = JSONObject(raw ?: return null)
            val version = saved.getString("version")
            require(version.matches(stableVersion))
            Release(version, saved.optString("apkHash").takeIf { it.isFingerprint() }, saved.getBoolean("desktop"))
        }.getOrNull()
    }
}

private const val DAY_MS = 24L * 60 * 60 * 1000

internal fun checkDue(last: Long, now: Long) = last <= 0 || now < last || now - last >= DAY_MS

// One process-wide request covers the phone and every paired computer.
internal class ReleaseChecks(private val prefs: SharedPreferences, private val route: () -> RelayRoute? = { null }) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    var release by mutableStateOf(Release.decode(prefs.getString("latestRelease", null)))
        private set
    var lastSuccess by mutableLongStateOf(prefs.getLong("lastReleaseSuccess", 0))
        private set
    var checking by mutableStateOf(false)
        private set
    var problem by mutableStateOf("")
        private set

    fun check(manual: Boolean = false) {
        val now = System.currentTimeMillis()
        if (checking || !manual && !checkDue(prefs.getLong("lastReleaseCheck", 0), now)) return
        // Record attempts too, so an unreachable GitHub does not trigger a
        // request every time the phone wakes. Manual refresh always bypasses it.
        prefs.edit().putLong("lastReleaseCheck", now).apply()
        checking = true
        problem = ""
        scope.launch {
            try {
                val relay = route()
                val cached = relay?.let { runCatching { it.releaseIndex() }.getOrNull() }
                coroutineContext.ensureActive()
                val fresh = if (cached != null && !manual && release?.let { newer(it.version, cached.version) } != true)
                    cached else try { latest() } catch (e: Exception) {
                        coroutineContext.ensureActive()
                        cached?.takeIf { release?.let { old -> newer(old.version, it.version) } != true } ?: throw e
                    }
                lastSuccess = System.currentTimeMillis()
                prefs.edit().putString("latestRelease", fresh.encode()).putLong("lastReleaseSuccess", lastSuccess).apply()
                release = fresh
            } catch (e: Exception) {
                coroutineContext.ensureActive()
                if (manual) problem = "暂时无法获取版本，请稍后重试。"
            } finally {
                checking = false
            }
        }
    }
}

@Composable
internal fun UpdateDot() {
    androidx.compose.material3.Badge(containerColor = androidx.compose.ui.graphics.Color(0xFFBD322A))
}
private const val repo = "elmagnificogi/Courier"
private val stableVersion = Regex("""[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}""")
private val http by lazy { OkHttpClient.Builder().callTimeout(120, TimeUnit.SECONDS).followSslRedirects(false).build() }

internal fun newer(version: String, installed: String): Boolean {
    val base = installed.substringBefore('-')
    if (!version.matches(stableVersion) || !base.matches(stableVersion)) return false
    val a = version.split('.').map(String::toInt)
    val b = base.split('.').map(String::toInt)
    for (i in a.indices) if (a[i] != b[i]) return a[i] > b[i]
    return '-' in installed
}

internal fun readRelease(json: JSONObject): Release {
    check(!json.optBoolean("draft") && !json.optBoolean("prerelease"))
    val version = json.getString("tag_name").removePrefix("v")
    require(version.matches(stableVersion))
    val assets = json.getJSONArray("assets").mapRows { it }
    fun hash(name: String): String? {
        val asset = assets.singleOrNull { it.optString("name") == name } ?: return null
        val digest = asset.optString("digest")
        return digest.removePrefix("sha256:").takeIf { digest.startsWith("sha256:") && it.isFingerprint() }
    }
    return Release(version, hash("Courier-Android-v$version.apk"), hash("Courier-Desktop-v$version.zip") != null)
}

private suspend fun latest() = withContext(Dispatchers.IO) {
    val req = Request.Builder().url("https://api.github.com/repos/$repo/releases/latest").build()
    val call = http.newCall(req)
    call.timeout().timeout(15, TimeUnit.SECONDS)
    call.execute().use { response ->
        check(response.isSuccessful) { "获取版本失败，GitHub 返回 " + response.code }
        readRelease(JSONObject(response.body!!.string()))
    }
}

internal suspend fun receiveUpdate(call: Call, partial: File, digest: MessageDigest, progress: suspend (String) -> Unit) =
    withContext(Dispatchers.IO) {
        // A blocked OkHttp read does not see coroutine cancellation until the socket closes.
        val abort = launch(start = CoroutineStart.UNDISPATCHED) {
            try { awaitCancellation() }
            finally { if (!this@withContext.isActive) call.cancel() }
        }
        try {
            call.execute().use { response ->
                check(response.isSuccessful) { "下载失败，请稍后重试。" }
                val body = checkNotNull(response.body)
                val total = body.contentLength().takeIf { it > 0 }?.let { " / " + fileSizeLabel(it) }.orEmpty()
                val buffer = ByteArray(65536)
                val input = body.byteStream()
                var size = 0L
                var last = 0L
                partial.outputStream().use { out ->
                    while (true) {
                        ensureActive()
                        val n = input.read(buffer)
                        if (n < 0) break
                        size += n
                        check(size <= 150 * 1024 * 1024) { "安装包过大。" }
                        digest.update(buffer, 0, n)
                        out.write(buffer, 0, n)
                        val now = System.nanoTime() / 1_000_000
                        if (last == 0L || now - last >= 200) {
                            last = now
                            val label = "已下载 " + fileSizeLabel(size) + total
                            progress(label)
                        }
                    }
                }
            }
        } catch (e: java.io.IOException) {
            // Closing a blocked call throws IOException. Preserve a user cancellation.
            ensureActive()
            throw e
        } finally { abort.cancel() }
    }

@Suppress("DEPRECATION")
private suspend fun download(app: CourierApp, release: Release, progress: (String) -> Unit) = withContext(Dispatchers.IO) {
    val version = release.version
    val url = "https://github.com/$repo/releases/download/v$version/Courier-Android-v$version.apk"
    val dir = File(app.cacheDir, "releases").apply { mkdirs() }
    val file = File(dir, "Courier.apk")
    val partial = File.createTempFile("incoming", ".apk", dir)
    try {
        val route = withContext(Dispatchers.Main.immediate) { app.updateRoute() }
        val mirrored = if (route == null) false else try {
            route.receiveApk(partial, checkNotNull(release.apkHash)) { label ->
                withContext(Dispatchers.Main.immediate) { progress(label) }
            }
            true
        } catch (_: Exception) {
            ensureActive()
            false
        }
        if (!mirrored) {
            val digest = MessageDigest.getInstance("SHA-256")
            val call = http.newCall(Request.Builder().url(url).build())
            receiveUpdate(call, partial, digest) { label ->
                withContext(Dispatchers.Main.immediate) { progress(label) }
            }
            check(digest.hexDigest() == release.apkHash) { "安装包校验失败。" }
        }
        withContext(Dispatchers.Main.immediate) { progress("正在校验安装包…") }
        val pm = app.packageManager
        val info = pm.getPackageArchiveInfo(partial.path, PackageManager.GET_SIGNATURES)
        check(info != null && info.packageName == app.packageName && info.versionName == version &&
            info.applicationInfo?.flags?.and(android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) == 0 &&
            info.versionCode > BuildConfig.VERSION_CODE) { "安装包与当前版本不兼容。" }
        val current = pm.getPackageInfo(app.packageName, PackageManager.GET_SIGNATURES).signatures
        check(!current.isNullOrEmpty() && current.contentEquals(info.signatures)) {
            "正式版与本机安装签名不同，已保留当前应用和配对。"
        }
        ensureActive()
        check(partial.renameTo(file))
        file
    } finally { partial.delete() }
}

@Composable
internal fun UpdateSettings(app: CourierApp, back: () -> Unit) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var busy by remember { mutableStateOf("") }
    var job by remember { mutableStateOf<Job?>(null) }
    var problem by remember { mutableStateOf("") }
    val checks = app.updates
    val release = checks.release
    var ready by remember(release) { mutableStateOf<File?>(null) }
    fun install(release: Release) {
        if (busy.isNotEmpty()) return
        busy = if (ready == null) "正在连接更新源…" else "准备安装…"
        problem = ""
        job = scope.launch {
            try {
                val cached = ready
                val file = if (cached != null && withContext(Dispatchers.IO) { cached.exists() }) cached
                    else download(app, release) { busy = it }.also { ready = it }
                if (!context.packageManager.canRequestPackageInstalls()) {
                    context.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + context.packageName)))
                    problem = "允许安装后，请再次点击安装。"
                } else {
                    val uri = FileProvider.getUriForFile(context, context.packageName + ".updates", file)
                    context.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
                }
            } catch (e: Exception) {
                coroutineContext.ensureActive()
                problem = if (e is IllegalStateException) e.message.orEmpty() else "无法下载或读取安装包，请稍后再试。"
            } finally { busy = ""; job = null }
        }
    }
    Column(Modifier.fillMaxSize()) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "返回") }
            Text("版本与更新", fontSize = 21.sp, fontWeight = FontWeight.Bold)
        }
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState())
            .padding(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 28.dp)) {
            Surface(color = Color.White, shape = rounded) {
                Row(Modifier.fillMaxWidth().padding(start = 18.dp, end = 10.dp, top = 12.dp, bottom = 12.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(release?.let { "正式版 " + it.version } ?: "尚未获取正式版", fontWeight = FontWeight.SemiBold)
                        if (release != null) Label(if (checks.lastSuccess > 0) "上次检查 " + messageTime(checks.lastSuccess)
                            else "上次保存的版本")
                        if (checks.problem.isNotBlank()) Label(checks.problem, rust)
                    }
                    TextButton({
                        problem = ""
                        checks.check(manual = true)
                    }, enabled = busy.isEmpty() && !checks.checking) {
                        Text(if (checks.checking) "检查中…" else "检查更新")
                    }
                }
            }
            SettingsGroup("手机端") {
                Column(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 14.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (release?.phoneUpdate(BuildConfig.VERSION_NAME) == true) UpdateDot()
                        Text("已安装 " + BuildConfig.VERSION_NAME, fontWeight = FontWeight.Medium)
                    }
                    when {
                        busy.isNotEmpty() -> Row(verticalAlignment = Alignment.CenterVertically) {
                            Label(busy, modifier = Modifier.weight(1f))
                            TextButton({ job?.cancel() }) { Text("取消") }
                        }
                        release == null -> Unit
                        release.phoneUpdate(BuildConfig.VERSION_NAME) -> TextButton(
                            { install(release) }, enabled = !checks.checking
                        ) { Text(if (ready == null) "下载 " + release.version else "安装更新") }
                        newer(release.version, BuildConfig.VERSION_NAME) -> Label("此版本没有可校验的 APK。")
                        newer(BuildConfig.VERSION_NAME, release.version) -> Label("已安装版本高于上次查到的正式版")
                        else -> Label("已是最新版本")
                    }
                    if (problem.isNotBlank()) Label(problem, rust)
                }
            }
            SettingsGroup("电脑端") {
                val computers = app.settings.ordered(app.pcs.values)
                if (computers.isEmpty()) Label("尚未配对电脑", modifier = Modifier.fillMaxWidth().padding(18.dp))
                computers.forEachIndexed { index, pc ->
                    key(pc.endpoint.pin) {
                        if (index > 0) HorizontalDivider(Modifier.padding(horizontal = 18.dp), color = fog)
                        ComputerVersion(app, pc, release)
                    }
                }
            }
        }
    }
}

@Composable
private fun ComputerVersion(app: CourierApp, pc: Pc, release: Release?) {
    val upgrade = release?.desktopUpdate(pc.version) == true
    Column(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (upgrade) UpdateDot()
            Text(pc.endpoint.name, Modifier.weight(1f), fontWeight = FontWeight.Medium)
            Label(if (pc.online) "在线" else "离线", if (pc.online) pine else muted)
        }
        Label(when {
            pc.version.isBlank() -> if (pc.online) "电脑端未上报版本" else "尚未获取版本"
            !pc.online -> "上次连接 " + pc.version
            else -> "已安装 " + pc.version
        } + if (upgrade) "  ·  可更新至 " + release?.version else "")
        if (pc.maintenance.isNotBlank()) Label(pc.maintenance, pine)
        if (upgrade && pc.online && !pc.scheduled && "upgrade" !in pc.features) {
            Label("请在电脑端手动更新或启用远程升级。")
        }
        MaintenanceButton(app, pc, MaintenanceAction.Upgrade)
    }
}
