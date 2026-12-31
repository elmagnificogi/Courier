package io.courier.mobile

import android.app.*
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.*
import androidx.core.content.FileProvider
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.*
import okhttp3.Request
import java.io.File
import java.security.MessageDigest

internal const val MAX_APK = 150L * 1024 * 1024

private fun Context.updateFile(hash: String, suffix: String): File {
    require(hash.isFingerprint())
    return File(cacheDir, "releases/$hash.$suffix")
}

private fun File.hash(): String {
    val digest = MessageDigest.getInstance("SHA-256")
    inputStream().use { input ->
        val block = ByteArray(65536)
        while (true) {
            val n = input.read(block)
            if (n < 0) break
            digest.update(block, 0, n)
        }
    }
    return digest.hexDigest()
}

internal fun File.verifyApkHash(expected: String) {
    if (length() !in 1..MAX_APK || hash() != expected) {
        delete()
        error("安装包校验失败。")
    }
}

@Suppress("DEPRECATION")
private fun CourierApp.verifyPackage(file: File, release: Release) {
    val pm = packageManager
    val info = pm.getPackageArchiveInfo(file.path, PackageManager.GET_SIGNATURES)
    check(info != null && info.packageName == packageName && info.versionName == release.version &&
        info.applicationInfo?.flags?.and(android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) == 0 &&
        info.versionCode > BuildConfig.VERSION_CODE) { "安装包与当前版本不兼容。" }
    val current = pm.getPackageInfo(packageName, PackageManager.GET_SIGNATURES).signatures
    check(!current.isNullOrEmpty() && current.contentEquals(info.signatures)) {
        "正式版与本机安装签名不同，已保留当前应用和配对。"
    }
}

// The application owns exactly one transfer. Its partial file is bound to the
// release digest, so navigation, reconnects and process restarts cannot mix APKs.
internal class ApkDownloads(private val app: CourierApp) {
    var progress by mutableStateOf("")
        private set
    var ready by mutableStateOf<String?>(null)
        private set
    var paused by mutableStateOf<String?>(null)
        private set
    var problem by mutableStateOf("")
        private set
    private var pending: Release? = null
    private var job: Job? = null
    private var discard = false

    suspend fun restore(release: Release?) {
        if (progress.isNotEmpty()) return
        val hash = release?.apkHash ?: return
        val status = withContext(Dispatchers.IO) {
            app.updateFile(hash, "apk").isFile to (app.updateFile(hash, "part").length() > 0)
        }
        if (progress.isNotEmpty() || hash != app.updates.release?.apkHash) return
        ready = hash.takeIf { status.first }
        paused = hash.takeIf { status.second && !status.first }
    }

    fun start(release: Release) {
        if (progress.isNotEmpty() || !release.phoneUpdate(BuildConfig.VERSION_NAME)) return
        pending = release
        progress = "正在连接更新源…"
        problem = ""
        discard = false
        try {
            app.startForegroundService(Intent(app, ApkDownloadService::class.java))
        } catch (_: Exception) {
            pending = null
            progress = ""
            problem = "无法启动下载，请回到前台重试。"
        }
    }

    fun pause() {
        job?.cancel()
        if (pending != null) {
            pending = null
            progress = ""
        }
    }

    fun cancel() {
        if (job != null || pending != null) {
            discard = true
            pause()
            return
        }
        val hash = paused ?: return
        app.updateFile(hash, "part").delete()
        paused = null
        problem = ""
    }

    fun install(context: Context, release: Release) {
        context.startActivity(installIntent(app, release))
    }

    fun launch(service: ApkDownloadService, startId: Int) {
        if (job != null) return
        val release = pending ?: return service.stopSelf(startId)
        pending = null
        val hash = checkNotNull(release.apkHash)
        val part = app.updateFile(hash, "part")
        val mirror = app.updateRoute()
        job = app.transferScope.launch(start = CoroutineStart.LAZY) {
            try {
                withContext(Dispatchers.IO) {
                    part.parentFile!!.mkdirs()
                    part.parentFile!!.listFiles()?.filter {
                        it.nameWithoutExtension.isFingerprint() && it.nameWithoutExtension != hash &&
                            it.extension in setOf("part", "apk")
                    }?.forEach { it.delete() }
                    if (part.length() > MAX_APK) part.delete()
                    val render: suspend (String) -> Unit = { line ->
                        withContext(Dispatchers.Main.immediate) { progress = line }
                    }
                    val complete = part.length() > 0 && part.hash() == hash
                    val mirrored = !complete && mirror != null && try {
                        mirror.receiveApk(part, hash, render)
                        true
                    } catch (_: Exception) {
                        ensureActive()
                        false
                    }
                    if (!complete && !mirrored) {
                        val url = "https://github.com/$repo/releases/download/v${release.version}/Courier-Android-v${release.version}.apk"
                        val request = Request.Builder().url(url)
                        if (part.length() > 0) request.header("Range", "bytes=${part.length()}-")
                        val digest = MessageDigest.getInstance("SHA-256")
                        receiveUpdate(updateHttp.newCall(request.build()), part, digest, render)
                        if (digest.hexDigest() != hash) {
                            part.delete()
                            error("安装包校验失败。")
                        }
                    }
                    render("正在校验安装包…")
                    try {
                        app.verifyPackage(part, release)
                    } catch (e: Exception) {
                        part.delete()
                        throw e
                    }
                    ensureActive()
                    check(part.renameTo(app.updateFile(hash, "apk"))) { "无法保存安装包。" }
                }
                ready = hash
                service.complete(release)
            } catch (_: CancellationException) {
                if (discard) part.delete()
            } catch (e: Exception) {
                problem = if (e is IllegalStateException) e.message.orEmpty() else "下载中断，请稍后重试。"
            } finally {
                paused = hash.takeIf { part.length() > 0 }
                progress = ""
                job = null
                service.stopSelf(startId)
            }
        }.also { it.start() }
    }
}

private fun installIntent(app: CourierApp, release: Release) =
    Intent(app, InstallUpdateActivity::class.java).putExtra("hash", release.apkHash)

class ApkDownloadService : Service() {
    private val manager get() = getSystemService(NotificationManager::class.java)
    override fun onBind(intent: Intent?) = null
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        manager.createNotificationChannel(NotificationChannel("updates", "版本更新", NotificationManager.IMPORTANCE_LOW))
        val notice = Notification.Builder(this, "updates").setSmallIcon(R.drawable.ic_courier)
            .setContentTitle("正在下载 Courier 更新").setProgress(0, 0, true).setOngoing(true).build()
        startForeground(41, notice)
        (application as CourierApp).apk.launch(this, startId)
        return START_NOT_STICKY
    }

    internal fun complete(release: Release) {
        val app = application as CourierApp
        if (!app.canNotify()) return
        val open = PendingIntent.getActivity(this, 42, installIntent(app, release),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val notice = Notification.Builder(this, "updates").setSmallIcon(R.drawable.ic_courier)
            .setContentTitle("Courier ${release.version} 已下载").setContentText("点按安装更新")
            .setContentIntent(open).setAutoCancel(true).build()
        try { manager.notify(42, notice) } catch (_: SecurityException) { /* user disabled notifications */ }
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        (application as CourierApp).apk.pause()
        stopSelf(startId)
    }
}

// Only an explicit tap can launch the system installer. Re-check both digest
// and signing certificate after process death or a settings round trip.
class InstallUpdateActivity : ComponentActivity() {
    private val app get() = application as CourierApp
    private val permission = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        if (packageManager.canRequestPackageInstalls()) open() else finish()
    }
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        if (packageManager.canRequestPackageInstalls()) open()
        else if (state == null) runCatching {
            permission.launch(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
        }.onFailure { app.note("请允许 Courier 安装更新。"); finish() }
    }
    private fun open() {
        lifecycleScope.launch {
            val release = app.updates.release
            val hash = intent.getStringExtra("hash")
            if (hash == null || release == null || hash != release.apkHash || !release.phoneUpdate(BuildConfig.VERSION_NAME)) {
                app.note("版本已变化，请重新检查更新。")
                finish()
                return@launch
            }
            try {
                val file = app.updateFile(hash, "apk")
                withContext(Dispatchers.IO) {
                    file.verifyApkHash(hash)
                    app.verifyPackage(file, release)
                }
                val uri = FileProvider.getUriForFile(this@InstallUpdateActivity, "$packageName.updates", file)
                startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
            } catch (_: Exception) {
                coroutineContext.ensureActive()
                app.apk.restore(release)
                app.note("无法打开安装包，请在版本与更新中重试。")
            } finally { finish() }
        }
    }
}
