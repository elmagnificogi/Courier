package io.courier.mobile

import android.content.SharedPreferences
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
import kotlinx.coroutines.*
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

internal data class Release(val version: String, val apkHash: String?, val desktop: Boolean,
    val publishedAt: Long = 0, val mirrorCheckedAt: Long = 0) {
    fun phoneUpdate(installed: String) = apkHash != null && newer(version, installed)
    fun desktopUpdate(installed: String) = desktop && newer(version, installed)
    fun desktopUpdate(pc: Pc) = !pc.sourceUpdates && desktopUpdate(pc.version)

    fun encode() = obj("version" to version, "apkHash" to apkHash.orEmpty(), "desktop" to desktop,
        "publishedAt" to publishedAt, "mirrorCheckedAt" to mirrorCheckedAt).toString()

    companion object {
        fun decode(raw: String?): Release? = runCatching {
            val saved = JSONObject(raw ?: return null)
            val version = saved.getString("version")
            require(version.matches(stableVersion))
            Release(version, saved.optString("apkHash").takeIf { it.isFingerprint() }, saved.getBoolean("desktop"),
                saved.optLong("publishedAt"), saved.optLong("mirrorCheckedAt"))
        }.getOrNull()
    }
}

private const val DAY_MS = 24L * 60 * 60 * 1000

internal const val RELEASE_RETRY_MS = 15 * 60 * 1000L
internal fun checkDue(last: Long, now: Long, failed: Boolean = false) =
    last <= 0 || now < last || now - last >= (if (failed) RELEASE_RETRY_MS else DAY_MS)

internal fun Release.freshMirror(now: Long) = mirrorCheckedAt > 0 && now - mirrorCheckedAt in 0..60 * 60 * 1000L

// One process-wide request covers the phone and every paired computer.
internal class ReleaseChecks(private val prefs: SharedPreferences, private val route: () -> RelayRoute? = { null }) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    var release by mutableStateOf(Release.decode(prefs.getString("latestRelease", null)))
        private set
    var cached by mutableStateOf(prefs.getBoolean("releaseCached", true))
        private set
    var lastSuccess by mutableLongStateOf(prefs.getLong("releaseVerifiedAt", 0))
        private set
    var checking by mutableStateOf(false)
        private set
    var problem by mutableStateOf("")
        private set

    fun check(manual: Boolean = false) {
        val now = System.currentTimeMillis()
        if (checking || !manual && !checkDue(prefs.getLong("releaseAttempt", 0), now, cached)) return
        prefs.edit().putLong("releaseAttempt", now).putBoolean("releaseCached", true).apply()
        checking = true
        problem = ""
        scope.launch {
            try {
                val mirror = route()?.let { runCatching { it.releaseIndex() }.getOrNull() }
                    ?.takeUnless { release?.let { old -> newer(old.version, it.version) } == true }
                coroutineContext.ensureActive()
                val direct = if (!manual && mirror?.freshMirror(now) == true) null else
                    runCatching { latest() }.getOrNull()
                coroutineContext.ensureActive()
                val fresh = direct ?: mirror ?: error("unavailable")
                val verified = if (direct != null) System.currentTimeMillis() else fresh.mirrorCheckedAt
                // A successful cache read is not a fresh GitHub lookup.
                cached = direct == null && (manual || !fresh.freshMirror(now))
                lastSuccess = verified
                release = fresh
                prefs.edit().putString("latestRelease", fresh.encode()).putLong("releaseVerifiedAt", verified)
                    .putBoolean("releaseCached", cached).apply()
                if (manual && cached) problem = "无法直连 GitHub，显示中转缓存。"
            } catch (e: Exception) {
                coroutineContext.ensureActive()
                cached = true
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
internal const val repo = "elmagnificogi/Courier"
private val stableVersion = Regex("""[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}""")
internal val updateHttp by lazy { OkHttpClient.Builder().callTimeout(120, TimeUnit.SECONDS).followSslRedirects(false).build() }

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
    val published = runCatching { java.time.Instant.parse(json.optString("published_at")).toEpochMilli() }.getOrDefault(0L)
    return Release(version, hash("Courier-Android-v$version.apk"), hash("Courier-Desktop-v$version.zip") != null,
        published, json.optLong("courier_checked_at"))
}

private suspend fun latest() = withContext(Dispatchers.IO) {
    val req = Request.Builder().url("https://api.github.com/repos/$repo/releases/latest").build()
    val call = updateHttp.newCall(req)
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
                if (response.code == 416) partial.delete()
                check(response.isSuccessful) { "下载失败，请稍后重试。" }
                val body = checkNotNull(response.body)
                val offset = if (response.code == 206) {
                    val bytes = partial.length()
                    val range = Regex("bytes ([0-9]+)-([0-9]+)/([0-9]+)").matchEntire(response.header("Content-Range").orEmpty())
                    check(bytes > 0 && range != null && range.groupValues[1].toLongOrNull() == bytes &&
                        range.groupValues[3].toLong() in (bytes + 1)..MAX_APK &&
                        range.groupValues[2].toLong() == range.groupValues[3].toLong() - 1) { "下载续传位置不匹配。" }
                    partial.inputStream().use { old ->
                        val block = ByteArray(65536)
                        while (true) {
                            ensureActive()
                            val n = old.read(block)
                            if (n < 0) break
                            digest.update(block, 0, n)
                        }
                    }
                    bytes
                } else {
                    check(response.code == 200)
                    0L
                }
                val total = body.contentLength().takeIf { it > 0 }?.let { " / " + fileSizeLabel(offset + it) }.orEmpty()
                val buffer = ByteArray(65536)
                val input = body.byteStream()
                var size = offset
                var last = 0L
                java.io.FileOutputStream(partial, offset > 0).use { out ->
                    while (true) {
                        ensureActive()
                        val n = input.read(buffer)
                        if (n < 0) break
                        size += n
                        check(size <= MAX_APK) { "安装包过大。" }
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

@Composable
internal fun UpdateSettings(app: CourierApp, back: () -> Unit) {
    val context = LocalContext.current
    val checks = app.updates
    val release = checks.release
    val download = app.apk
    val busy = download.progress
    LaunchedEffect(release?.apkHash) { download.restore(release) }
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
                        if (release != null) {
                            if (release.publishedAt > 0) Label("发布 " + messageTime(release.publishedAt))
                            if (release.mirrorCheckedAt > 0) Label("中转同步 " + messageTime(release.mirrorCheckedAt))
                            else if (checks.lastSuccess > 0) Label("上次核实 " + messageTime(checks.lastSuccess))
                            if (checks.cached) Label("缓存版本，尚未确认最新", rust)
                        }
                        if (checks.problem.isNotBlank()) Label(checks.problem, rust)
                    }
                    TextButton({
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
                            TextButton({ download.pause() }) { Text("暂停") }
                            TextButton({ download.cancel() }) { Text("取消") }
                        }
                        release == null -> Unit
                        release.phoneUpdate(BuildConfig.VERSION_NAME) -> Row {
                            val ready = download.ready == release.apkHash
                            val paused = download.paused == release.apkHash
                            TextButton({
                                if (ready) download.install(context, release) else download.start(release)
                            }, enabled = !checks.checking) {
                                Text(when { ready -> "安装更新"; paused -> "继续下载"; else -> "下载 " + release.version })
                            }
                            if (paused) TextButton({ download.cancel() }) { Text("取消") }
                        }
                        newer(release.version, BuildConfig.VERSION_NAME) -> Label("此版本没有可校验的 APK。")
                        newer(BuildConfig.VERSION_NAME, release.version) -> Label("已安装版本高于上次查到的正式版")
                        !checks.cached -> Label("已是最新版本")
                        else -> Unit
                    }
                    if (download.problem.isNotBlank()) Label(download.problem, rust)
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

internal val Pc.desktopVersionLabel: String
    get() = when {
        version.isBlank() -> if (online) "电脑端未上报版本" else "尚未获取版本"
        !online -> "上次连接 $version"
        else -> "已安装 $version"
    }

@Composable
private fun ComputerVersion(app: CourierApp, pc: Pc, release: Release?) {
    val upgrade = release?.desktopUpdate(pc) == true
    Column(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (upgrade) UpdateDot()
            Text(pc.endpoint.name, Modifier.weight(1f), fontWeight = FontWeight.Medium)
            Label(if (pc.online) "在线" else "离线", if (pc.online) pine else muted)
        }
        Label(pc.desktopVersionLabel + when {
            pc.sourceUpdates -> "  ·  Git 源码"
            upgrade -> "  ·  可更新至 " + release?.version
            else -> ""
        })
        if (pc.maintenanceAction != "restart") MaintenanceStatus(pc)
        if (upgrade && pc.online && !pc.scheduled) pc.updateUnavailable()?.let { Label(it) }
        MaintenanceButton(app, pc, MaintenanceAction.Upgrade)
    }
}
