package io.courier.mobile

import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import kotlinx.coroutines.*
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

// One process-wide request covers the phone and every paired computer. Only
// the public release endpoint is queried, without sending any device details.
internal class ReleaseChecks(private val prefs: SharedPreferences) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    var release by mutableStateOf(Release.decode(prefs.getString("latestRelease", null)))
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
                val fresh = latest()
                prefs.edit().putString("latestRelease", fresh.encode()).apply()
                release = fresh
            } catch (e: Exception) {
                coroutineContext.ensureActive()
                if (manual) problem = "暂时无法从 GitHub 获取版本，请稍后重试。"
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

@Suppress("DEPRECATION")
private suspend fun download(app: CourierApp, release: Release) = withContext(Dispatchers.IO) {
    val version = release.version
    val url = "https://github.com/$repo/releases/download/v$version/Courier-Android-v$version.apk"
    val dir = File(app.cacheDir, "releases").apply { mkdirs() }
    val file = File(dir, "Courier.apk")
    val partial = File.createTempFile("incoming", ".apk", dir)
    try {
        val digest = MessageDigest.getInstance("SHA-256")
        http.newCall(Request.Builder().url(url).build()).execute().use { response ->
            check(response.isSuccessful) { "下载失败，请稍后重试。" }
            val buffer = ByteArray(65536)
            val input = response.body!!.byteStream()
            var size = 0
            partial.outputStream().use { out ->
                while (true) {
                    ensureActive()
                    val n = input.read(buffer)
                    if (n < 0) break
                    size += n
                    check(size <= 150 * 1024 * 1024)
                    digest.update(buffer, 0, n)
                    out.write(buffer, 0, n)
                }
            }
        }
        check(digest.digest().joinToString("") { "%02x".format(it) } == release.apkHash) { "安装包校验失败。" }
        val pm = app.packageManager
        val info = pm.getPackageArchiveInfo(partial.path, PackageManager.GET_SIGNATURES)
        check(info != null && info.packageName == app.packageName && info.versionName == version &&
            info.versionCode > BuildConfig.VERSION_CODE) { "安装包与当前版本不兼容。" }
        val current = pm.getPackageInfo(app.packageName, PackageManager.GET_SIGNATURES).signatures
        check(!current.isNullOrEmpty() && current.contentEquals(info.signatures)) {
            "正式版与本机安装签名不同，已保留当前应用和配对。"
        }
        check(partial.renameTo(file))
        file
    } finally { partial.delete() }
}

@Composable
internal fun UpdateSettings(app: CourierApp) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var busy by remember { mutableStateOf("") }
    var problem by remember { mutableStateOf("") }
    val checks = app.updates
    val release = checks.release
    var ready by remember(release) { mutableStateOf<File?>(null) }
    fun action(label: String, block: suspend () -> Unit) {
        if (busy.isNotEmpty()) return
        busy = label
        problem = ""
        scope.launch {
            try { block() }
            catch (e: Exception) {
                coroutineContext.ensureActive()
                problem = if (e is IllegalStateException) e.message.orEmpty() else "无法连接 GitHub 或读取安装包，请稍后再试。"
            } finally { busy = "" }
        }
    }
    Column(Modifier.padding(horizontal = 18.dp, vertical = 10.dp)) {
        Label("手机端 " + BuildConfig.VERSION_NAME + (release?.let { "  ·  最新正式版 " + it.version } ?: ""))
        TextButton({
            problem = ""
            ready = null
            checks.check(manual = true)
        }, enabled = busy.isEmpty() && !checks.checking) {
            if (release?.phoneUpdate(BuildConfig.VERSION_NAME) == true) {
                UpdateDot()
                Spacer(Modifier.width(8.dp))
            }
            Text(if (checks.checking) "检查中…" else busy.ifEmpty { "检查手机和电脑更新" })
        }
        if (checks.problem.isNotBlank()) Label(checks.problem, rust)
        if (release != null) {
            if (newer(release.version, BuildConfig.VERSION_NAME)) {
                if (release.apkHash == null) Label("此版本没有可校验的 APK。")
                else TextButton({
                    action("正在校验安装包…") {
                        val file = ready?.takeIf { it.exists() } ?: download(app, release).also { ready = it }
                        if (!context.packageManager.canRequestPackageInstalls()) {
                            context.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                Uri.parse("package:" + context.packageName)))
                            problem = "允许安装后，请再次点击安装。"
                        } else {
                            val uri = FileProvider.getUriForFile(context, context.packageName + ".updates", file)
                            context.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
                                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
                        }
                    }
                }, enabled = busy.isEmpty() && !checks.checking) { Text(if (ready == null) "下载安装包" else "安装更新") }
            } else Label("手机端暂无更新")
            if (app.pcs.isNotEmpty()) Label("在管理电脑中查看各台电脑的版本和升级选项。")
        }
        if (problem.isNotBlank()) Label(problem, rust)
    }
}
