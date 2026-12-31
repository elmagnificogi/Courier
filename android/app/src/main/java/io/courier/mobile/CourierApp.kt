package io.courier.mobile

import android.Manifest
import android.app.*
import android.content.Intent
import android.content.pm.PackageManager
import android.os.*
import android.net.ConnectivityManager
import android.net.Network
import android.widget.Toast
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import okhttp3.*
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import org.json.JSONArray
import kotlinx.coroutines.withTimeout
import java.util.UUID
import org.json.JSONObject
import java.util.concurrent.Executors

private const val PAUSED_STATUS = "离线 · 自动重连已暂停"

class CourierApp : Application() {
    internal val transferScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + kotlinx.coroutines.Dispatchers.Main.immediate)
    internal val importing = mutableStateMapOf<String, Boolean>()
    internal val transfers = mutableStateMapOf<String, TransferProgress>()
    internal val downloadedFiles by lazy { DownloadedFiles(this) }
    val pcs = mutableStateMapOf<String, Pc>()
    var settings by mutableStateOf(AppSettings())
        private set
    private val preferences by lazy { getSharedPreferences("settings", MODE_PRIVATE) }
    val hasPairedComputer get() = pcs.keys.any { saved.contains(it) }
    private val links = mutableMapOf<String, Link>()
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val saved by lazy { getSharedPreferences("computers", MODE_PRIVATE) }
    private val notifications by lazy { getSystemService(NotificationManager::class.java) }
    internal val fileCancellations = FileCancellations(
        { pin -> preferences.getString("fileCancels.$pin", null) },
        { pin, value -> preferences.edit().putString("fileCancels.$pin", value).apply() })
    private val cancelRetries = mutableMapOf<String, Runnable>()
    internal fun flushCancellations(pin: String, justAdded: String? = null) {
        cancelRetries.remove(pin)?.let { main.removeCallbacks(it) }
        val socket = links[pin]?.socket ?: return
        if (pcs[pin]?.online != true || "fileResume" !in pcs[pin]?.features.orEmpty()) return
        val batch = justAdded?.let { listOf(it) } ?: fileCancellations.pending(pin).take(12)
        if (batch.isEmpty()) return
        for (id in batch) {
            if (!socket.send(obj("type" to "file", "op" to "cancel", "id" to id, "transfer" to id).toString())) break
        }
        val retry = Runnable { flushCancellations(pin) }
        cancelRetries[pin] = retry
        main.postDelayed(retry, 12_000)
    }

    internal val cache by lazy { OfflineCache(this) }
    internal val syncHealth = SyncHealth()
    internal val usageCache = UsageCache(transferScope, request = ::request)
    internal val recentHistory = RecentHistory(transferScope, SystemClock::elapsedRealtime,
        retentionDays = { settings.cacheDays.takeIf { settings.cacheEnabled } },
        priority = { pin -> pcs[pin]?.let { cacheRank(it) } },
        changed = { pin -> if (settings.cacheEnabled) cache.schedule(pin) }) { key, message ->
        fun current() = pcs[key.pin]?.let { pc ->
            val turn = pc.turns[key.target]
            pc.live(key.target) && turn?.session == key.session && turn.historyKey(key.pin) == key
        } == true
        if (!current()) throw LinkLost()
        if ("historyVersion" in pcs.getValue(key.pin).features) message.put("versioned", true)
        else message.remove("version")
        request(key.pin, message).also { response ->
            if (!current()) throw LinkLost()
            if (message.optString("cursor").isEmpty() && response.optString("session") == key.session &&
                response.optString("target") == key.target) syncHealth.update(key) {
                it.copy(remote = response.optString("version").takeIf { v -> v.isFingerprint() }.orEmpty())
            }
        }
    }

    private val warmups = mutableMapOf<String, Job>()
    private fun preload(pc: Pc, turn: Turn) {
        if (!visible || !pc.live(turn.target)) return
        if (turn.target == "codex:local" && "usage" in pc.features) {
            usageCache.refresh(pc.endpoint.pin, turn.target)
        }
        if ("history" !in pc.features || turn.session.isBlank() || turn.historyOrigin.isNotEmpty() || turn.minimized) return
        val pin = pc.endpoint.pin
        if (warmups[pin]?.isActive == true) return
        warmups[pin] = transferScope.launch {
            try {
                // Let views arriving in the same snapshot compete for the two slots.
                delay(180)
                val latest = pcs[pin] ?: return@launch
                if (!visible || "history" !in latest.features) return@launch
                for (v in priorityHistory(latest))
                    recentHistory.prefetch(pin, v, "historyDelta" in latest.features)
            } finally { warmups.remove(pin) }
        }
    }
    val drafts by lazy { DraftBook(this) }
    internal var incoming by mutableStateOf<Incoming?>(null)
    var destination by mutableStateOf<Destination?>(null)
    val unread = mutableStateMapOf<String, InboxItem>()
    internal val replies by lazy { ReplyBook(this) }
    var banner by mutableStateOf<InboxItem?>(null)
    var reading: Destination? = null
    fun markRead(tag: String) {
        unread.remove(tag)
        if (banner?.dest?.tag == tag) banner = null
        notifications.cancel(tag, 2)
    }
    private fun clearAlerts(pin: String) {
        unread.values.filter { it.dest.pin == pin }.forEach { markRead(it.dest.tag) }
    }
    private val requests = mutableMapOf<Pair<String, String>, CompletableDeferred<JSONObject>>()
    // Keep only request IDs so late failures cannot turn into generic toasts after a review closes.
    private val reviews = linkedSetOf<Pair<String, String>>()
    private val pendingAnswers = mutableMapOf<String, Pair<String, String>>()

    private val refreshingViews = mutableMapOf<Pair<String, String>, CompletableDeferred<Unit>>()

    internal suspend fun resync(pin: String, original: Turn): String {
        val target = original.target
        val socket = links[pin]?.socket ?: throw LinkLost()
        fun current(): Pc {
            val pc = pcs[pin] ?: throw LinkLost()
            check(links[pin]?.socket === socket && pc.live(target) &&
                pc.turns[target]?.session == original.session && pc.turns[target]?.draftScope == original.draftScope) {
                "会话或连接已变化，请重新打开。"
            }
            return pc
        }
        val initial = current()
        val issue = initial.activity(original)
        val key = pin to target
        check(key !in refreshingViews) { "正在同步，请稍候。" }
        val fresh = CompletableDeferred<Unit>()
        refreshingViews[key] = fresh
        try {
            val full = "sessionResync" in initial.features
            val notice = if (full) {
                val reply = request(pin, obj("type" to "resync", "id" to UUID.randomUUID().toString(),
                    "target" to target, "session" to original.session))
                check(reply.optString("type") == "resyncResult" && reply.optString("target") == target &&
                    reply.optString("session") == original.session) { "会话已变化。" }
                reply.optString("notice")
            } else {
                // Older PCs reject unknown commands. Their forced refresh also
                // emits unchanged views, so wait for that frame before refetching.
                if (!send(pin, obj("type" to "refresh"))) throw LinkLost()
                ""
            }
            withTimeout(12000) { fresh.await() }
            val pc = current()
            val turn = pc.turns.getValue(target).copy(historyOrigin = "")
            pcs[pin] = pc.copy(turns = pc.turns + (target to turn), staleSessions = pc.staleSessions + target,
                sessionVersions = pc.sessionVersions - target, sessionRequests = pc.sessionRequests - target,
                sessionOffsets = pc.sessionOffsets - target)
            val page = if (turn.session.isNotBlank() && "history" in pc.features)
                recentHistory.resync(pin, turn) else null
            val latest = current()
            if (page != null) syncHealth.update(turn.historyKey(pin)) {
                when {
                    page.source == "tasks" -> it.copy(issue = SyncProblem.FALLBACK)
                    page.lags(turn) || page.degraded -> it.copy(issue = SyncProblem.BODY)
                    else -> it.copy(checkedAt = System.currentTimeMillis(), issue = null, indexed = 1)
                }
            }
            // A read cannot acknowledge a send. A recovered task, or an explicit
            // dismissal by the user, is required to clear the warning.
            val unresolved = issue.state == "unconfirmed" && issue.issueKey != null &&
                latest.activity(latest.turns.getValue(target)).issueKey == issue.issueKey
            if (settings.cacheEnabled) cache.schedule(pin)
            return when {
                notice.isNotBlank() -> notice
                page?.source == "tasks" && turn.text.isBlank() -> if (full)
                    "只读到任务记录，未取得当前回复。没有重发消息。"
                    else "电脑只返回了任务记录。更新电脑端后可重建会话索引。"
                unresolved -> "已读取会话，上一条消息仍待核实。没有重发。"
                full -> "已重新同步当前会话"
                else -> "已重新读取窗口和历史，电脑端升级后可重建索引。"
            }
        } finally {
            if (refreshingViews[key] === fresh) refreshingViews.remove(key)
        }
    }

    suspend fun request(pin: String, message: JSONObject): JSONObject {
        val socket = links[pin]?.socket
        val result = requestOnce(pin, message)
        if (message.optString("type") !in setOf("usage", "history") ||
            result.optString("type") != "error" || result.optLong("retryAfterMs") <= 0) return result
        // Only read requests can be retried. Never replay a switch or a mutation.
        delay(result.optLong("retryAfterMs").coerceIn(100, 10000) + 50)
        if (socket !== links[pin]?.socket) throw LinkLost()
        val retry = requestOnce(pin, message)
        if (retry.optString("type") == "error") throw IllegalStateException(serviceNotice(retry.optString("text")))
        return retry
    }

    private val reads = mutableSetOf<Pair<String, String>>()
    private suspend fun requestOnce(pin: String, message: JSONObject): JSONObject {
        val key = pin to message.getString("id")
        val result = CompletableDeferred<JSONObject>()
        check(key !in requests) { "请求正在进行" }
        if (message.optString("type") in setOf("cursorReview","codexReview")) {
            if (reviews.size >= 64) reviews.remove(reviews.first())
            reviews.add(key)
        }
        if (message.optString("type") in setOf("usage", "history")) reads.add(key)
        requests[key] = result
        try {
            if (!send(pin, message)) throw LinkLost()
            return withTimeout(30000) { result.await() }
        } finally { requests.remove(key); reads.remove(key) }
    }

    private fun disconnected(pin: String) {
        cancelRetries.remove(pin)?.let { main.removeCallbacks(it) }
        usageCache.disconnect(pin)
        recentHistory.disconnect(pin)
        refreshingViews.filterKeys { it.first == pin }.values.forEach { it.completeExceptionally(LinkLost()) }
        pcs[pin]?.takeIf { it.online }?.let {
            rememberOnline(it)
            pcs[pin] = it.copy(lastOnline = System.currentTimeMillis())
        }
        requests.filterKeys { it.first == pin }.values.forEach {
            it.completeExceptionally(LinkLost())
        }
        pendingAnswers.keys.removeAll { it.startsWith(pin) }
        reviews.removeAll { it.first == pin }
    }

    fun answerFromNotification(dest: Destination, turn: Turn, index: Int, text: String?) {
        val slot = dest.pin + dest.tag
        if (pendingAnswers.containsKey(slot)) { note("回答正在提交。"); return }
        val id = UUID.randomUUID().toString()
        val message = obj("type" to "control", "id" to id, "target" to dest.target,
            "revision" to turn.revision, "index" to index)
        if (index == -3) message.put("reply", text)
        if (send(dest.pin, message)) {
            pendingAnswers[slot] = id to turn.revision
            main.postDelayed({
                if (pendingAnswers[slot]?.first == id) {
                    pendingAnswers.remove(slot)
                    note("回答尚未确认，请打开会话核对。")
                }
            }, 20000)
        }
    }

    var visible by mutableStateOf(false)
        private set
    override fun onCreate() {
        super.onCreate()
        settings = AppSettings.load(preferences)
        transferScope.launch { drafts.awaitLoaded() }
        cache.configure(settings)
        notifications.createNotificationChannel(NotificationChannel("connection", "连接状态", NotificationManager.IMPORTANCE_LOW))
        notifications.createNotificationChannel(NotificationChannel("tasks", "任务与提问", NotificationManager.IMPORTANCE_DEFAULT))
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(
            object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    main.post { if (visible || backgroundActive) links.values.forEach { it.resume(networkChanged = true) } }
                }
            })
        saved.all.values.forEach { text ->
            runCatching { Endpoint.parse(JSONObject(text as String)) }.getOrNull()?.let { add(it) }
        }
    }

    fun updateSettings(value: AppSettings) {
        val prior = settings
        settings = value
        value.save(preferences)
        if (prior.cacheEnabled != value.cacheEnabled || prior.cacheMb != value.cacheMb || prior.cacheDays != value.cacheDays) {
            if (!value.cacheEnabled) clearCache(false)
            else {
                cache.configure(value)
                if (!prior.cacheEnabled) pcs.values.filter { it.online }.forEach { cache.schedule(it.endpoint.pin) }
            }
        }
        unread.values.toList().forEach {
            if (value.alert("", "", it.status) == null) markRead(it.dest.tag)
        }
    }

    fun clearCache(notify: Boolean = true) {
        thumbnails.evictAll()
        recentHistory.clear()
        syncHealth.clear()
        usageCache.clear()
        cache.configure(settings, clear = notify)
        pcs.toMap().forEach { (pin, pc) ->
            if (!pc.online) pcs[pin] = pc.copy(turns = emptyMap(), windows = emptyList(), tasks = emptyList(), sequence = 0,
                sessions = emptyMap(), sessionVersions = emptyMap(), sessionSavedAt = emptyMap(), stableLists = emptyMap(), staleSessions = emptySet())
            else if (pc.staleSessions.isNotEmpty()) pcs[pin] = pc.copy(
                sessions = pc.sessions - pc.staleSessions, sessionSavedAt = pc.sessionSavedAt - pc.staleSessions,
                stableLists = pc.stableLists - pc.staleSessions, sessionOffsets = pc.sessionOffsets - pc.staleSessions,
                sessionRequests = pc.sessionRequests - pc.staleSessions,
                sessionVersions = pc.sessionVersions - pc.staleSessions, staleSessions = emptySet())
        }
    }

    private fun alias(pc: Pc) = pc.copy(endpoint = pc.endpoint.copy(
        name = preferences.getString("name." + pc.endpoint.pin, null) ?: pc.serverName))

    fun rename(pin: String, value: String) {
        val pc = pcs[pin] ?: return
        preferences.edit().putString("name.$pin", value.trim().take(50).ifBlank { null }).apply()
        pcs[pin] = alias(pc)
    }

    private fun rememberOnline(pc: Pc) {
        preferences.edit().putString("version." + pc.endpoint.pin, pc.version)
            .putLong("online." + pc.endpoint.pin, System.currentTimeMillis()).apply()
    }

    fun canNotify() = notifications.areNotificationsEnabled() && (Build.VERSION.SDK_INT < 33 ||
        checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)

    fun setBackground(on: Boolean) {
        val service = Intent(this, ConnectionService::class.java)
        val enable = on && hasPairedComputer && canNotify()
        if (enable) {
            try {
                startForegroundService(service)
            } catch (_: RuntimeException) {
                updateSettings(settings.copy(background = false))
                note("无法启动后台连接，请检查系统对 Courier 的后台限制。")
                return
            }
        } else {
            stopService(service)
            if (on && hasPairedComputer) note("请在系统设置中允许 Courier 发送通知，再开启后台连接。")
        }
        updateSettings(settings.copy(background = enable))
    }

    fun add(pc: Endpoint, token: String? = null) {
        links.remove(pc.pin)?.stop()
        recentHistory.clear(pc.pin)
        syncHealth.clear(pc.pin)
        usageCache.clear(pc.pin)
        val mode = RouteMode.entries.find { it.name == preferences.getString("route." + pc.pin,null) }
            ?.takeIf { pc.paths(it).isNotEmpty() } ?: RouteMode.AUTO
        val base = alias(Pc(pc, mode = mode, clearedIssues = clearedIssues(pc.pin),
            version = preferences.getString("version." + pc.pin, "").orEmpty(),
            lastOnline = preferences.getLong("online." + pc.pin, 0)))
        replies.load(pc.pin)
        val link = Link(pc.pin, token)
        pcs[pc.pin] = if (link.paused) base.copy(status = PAUSED_STATUS) else base
        links[pc.pin] = link
        if (settings.cacheEnabled && token == null) {
            link.restoring = true
            cache.restore(base) { cached, pages ->
                if (links[pc.pin] === link) {
                    link.restoring = false
                    if (cached != null) {
                        recentHistory.restore(pc.pin, pages)
                        val current = pcs.getValue(pc.pin)
                        pcs[pc.pin] = alias(cached.copy(status = current.status, mode = current.mode, clearedIssues = current.clearedIssues))
                    }
                    link.start()
                }
            }
        } else link.start()
    }

    internal fun updateRoute() = pcs.values.filter { it.mode != RouteMode.DIRECT && it.endpoint.relay != null }
        .maxByOrNull { it.lastOnline }?.endpoint?.relay
    internal val apk by lazy { ApkDownloads(this) }
    internal val updates by lazy { ReleaseChecks(preferences, ::updateRoute) }
    internal val hasUpdate get() = updates.release?.let { release ->
        release.phoneUpdate(BuildConfig.VERSION_NAME) || pcs.values.any { release.desktopUpdate(it.version) }
    } == true
    internal var invitation by mutableStateOf<PendingInvite?>(null)

    internal fun acceptInvite(pc: Endpoint) {
        require(pc.pin !in pcs && pc.relay != null)
        saved.edit().putString(pc.pin, pc.saved().toString()).apply()
        add(pc)
    }

    fun remove(id: String) {
        links.remove(id)?.stop(true)
        pcs.remove(id)
        clearAlerts(id)
        transfers.values.filter { it.pin == id }.forEach { it.job.cancel() }
        downloadedFiles.forget(id)
        warmups.remove(id)?.cancel()
        if (incoming?.destination == id) incoming = null
        recentHistory.clear(id)
        syncHealth.clear(id)
        usageCache.clear(id)
        drafts.forget(id)
        replies.forget(id)
        forgetSessions(id)
        fileCancellations.forget(id)
        thumbnails.evictAll()
        cache.forget(id)
        preferences.edit().remove("route.$id").remove("name.$id").remove("version.$id").remove("online.$id")
            .remove("retryPaused.$id").apply()
        updateSettings(settings.copy(pcOrder = settings.pcOrder - id, defaultPc = settings.defaultPc.takeUnless { it == id }.orEmpty()))
        saved.edit().remove(id).apply()
        if (!hasPairedComputer) setBackground(false)
    }

    private var backgroundActive = false
    private val stopWhenIdle = Runnable {
        if (!visible && !backgroundActive) links.values.forEach { it.stop() }
    }

    fun serviceActive(running: Boolean) {
        backgroundActive = running
        updateConnections()
    }

    private val updateTick = object : Runnable {
        override fun run() {
            if (!visible) return
            if (apk.progress.isEmpty()) updates.check()
            main.postDelayed(this, RELEASE_RETRY_MS)
        }
    }

    fun active(show: Boolean) {
        if (show == visible) return
        visible = show
        main.removeCallbacks(updateTick)
        if (!show) {
            drafts.save()
            cache.flush()
            banner = null
        } else {
            reading?.let { markRead(it.tag) }
            updateTick.run()
            pcs.values.forEach { pc -> pc.turns.values.forEach { preload(pc, it) } }
        }
        if (show && settings.background && (!backgroundActive || !canNotify())) setBackground(true)
        updateConnections()
    }

    private fun updateConnections() {
        main.removeCallbacks(stopWhenIdle)
        if (visible) links.values.forEach { it.resume() }
        else if (!backgroundActive) main.postDelayed(stopWhenIdle, 15000)
        else links.values.forEach { it.start() }
    }

    internal fun repairLink(key: HistoryKey, turnId: String): Boolean {
        val pin = key.pin
        val pc = pcs[pin] ?: return false
        val turn = pc.turns[key.target] ?: return false
        if (!pc.live(key.target) || turn.historyKey(pin) != key || turn.turnId != turnId ||
            pc.replaying || pc.tasks.any { it.unfinished } || pc.turns.values.any {
                it.busy || it.question.isNotBlank() || it.approval != null
            } || transfers.values.activeOn(pin) || requests.keys.any { it.first == pin } ||
            pendingAnswers.keys.any { it.startsWith(pin) } || !syncHealth.claimReconnect(key, turnId)) return false
        links[pin]?.restart(full = true)
        return true
    }

    fun reconnect(id: String) {
        links[id]?.restart()
    }

    private val listTimeouts = mutableMapOf<String, SessionTimeout>()

    internal fun loadSessions(id: String, target: String, refresh: Boolean = false): Boolean {
        val pc = pcs[id] ?: return false
        if (!pc.live(target)) return false
        if (target in pc.sessionRequests) return true
        val request = UUID.randomUUID().toString()
        if (!send(id, pc.sessionQuery(target, request, refresh))) {
            pcs[id]?.let { pcs[id] = it.sessionFailure(target) }
            return false
        }
        val legacy = pc.legacyTab(target)
        pcs[id] = pc.copy(sessionRequests = pc.sessionRequests + (target to request),
            legacyListTabs = if (legacy == null) pc.legacyListTabs - target else pc.legacyListTabs + (target to legacy),
            sessionOffsets = pc.sessionOffsets - target, sessionErrors = pc.sessionErrors - target)
        val timeout = SessionTimeout(SystemClock::elapsedRealtime)
        listTimeouts[request] = timeout
        main.postDelayed(object : Runnable {
            override fun run() {
                val current = pcs[id]
                if (current == null || current.sessionRequests[target] != request) {
                    listTimeouts.remove(request)
                    return
                }
                val remaining = timeout.remaining()
                if (remaining > 0) main.postDelayed(this, remaining)
                else {
                    listTimeouts.remove(request)
                    pcs[id] = current.sessionFailure(target)
                }
            }
        }, 30_000)
        return true
    }

    fun send(id: String, data: JSONObject): Boolean {
        val target = data.optString("target")
        // Speculative reads must not show toasts if the link drops mid-refresh.
        if (data.optString("type") == "reading") return pcs[id]?.online == true &&
            links[id]?.socket?.send(data.toString()) == true
        if (data.optString("type") == "usage" || data.optString("type") == "history") return pcs[id]?.live(target) == true &&
            links[id]?.socket?.send(data.toString()) == true
        val turn = pcs[id]?.turns?.get(target)
        val approval = turn?.approval
        if (data.optString("type") in setOf("cursorReview","codexReview")) {
            val expected = ReviewTarget.current(pcs[id], target) ?: return false
            if (expected.requestType != data.optString("type")) return false
            if (!visible || getSystemService(KeyguardManager::class.java).isDeviceLocked ||
                (id to data.optString("id")) !in reviews || reading != Destination(id, target, expected.session) ||
                data.optString("session") != expected.session || data.optString("turnId") != expected.turnId ||
                data.optString("revision") != expected.revision) return false
        }
        val draftEdit = data.optString("type") == "outbox" && data.optString("op") in setOf("cancel","edit","up","down","skip","clear","restore")
        if (turn != null && approval != null && !draftEdit && data.optString("session", turn.session) == turn.session &&
            data.optString("type") in setOf("control", "send", "steer", "queueSteer", "outbox")) {
            note(approval.notice)
            return false
        }
        if (!draftEdit && target.isNotEmpty() && pcs[id]?.live(target) != true) {
            note("正在同步此窗口，请稍后再操作。")
            return false
        }
        val ok = pcs[id]?.online == true && links[id]?.socket?.send(data.toString()) == true
        if (!ok) note("电脑未连接，请检查 Courier 和连接线路。")
        return ok
    }

    fun note(text: String) = Toast.makeText(this, text.take(180), Toast.LENGTH_LONG).show()

    fun notification(channel: String, title: String, text: String, dest: Destination? = null, turn: Turn? = null): Notification {
        val builder = Notification.Builder(this, channel).setSmallIcon(R.drawable.ic_courier)
            .setContentTitle(title).setContentText(text).setContentIntent(notificationIntent(this, dest))
            // Avoid Android auto-grouping the persistent connection and task
            // into a launcher-only summary that loses the destination on tap.
            .setGroup("courier." + (dest?.tag ?: "connection"))
            .setVisibility(Notification.VISIBILITY_PRIVATE).setAutoCancel(channel == "tasks")
        if (dest != null && turn != null) builder.addAnswers(this, dest, turn)
        return builder.build()
    }

    private fun alert(dest: Destination, computer: String, title: String, status: String, turn: Turn? = null,
                      approvalTurn: String = "") {
        if (visible && reading?.tag == dest.tag) return
        val alert = settings.alert(computer, title, status) ?: return
        val approval = Approval.fromStatus(status)
        val item = if (approval != null) InboxItem(dest, approval.ide, status, approvalTurn)
            else InboxItem(dest, title, status, turn?.revision.orEmpty())
        val old = unread[dest.tag]
        if (old == item || approval != null && old != null && old.status == status && old.sameApproval(dest, approvalTurn)) return
        unread[dest.tag] = item
        if (visible) { banner = item; return }
        if (!canNotify()) return
        val text = if (!settings.hideDetails && turn != null) title + " · " + turn.question.take(180) else alert.text
        notifications.notify(dest.tag, 2, notification("tasks", alert.title, text, dest, turn))
    }

    fun setMode(id: String, mode: RouteMode) {
        val pc = pcs[id] ?: return
        if (mode == pc.mode || pc.endpoint.paths(mode).isEmpty()) return
        preferences.edit().putString("route.$id",mode.name).apply()
        pcs[id] = pc.copy(mode = mode)
        reconnect(id)
    }

    private inner class Link(val id: String, var token: String?) {
        private var fullFrame = false
        var socket: WebSocket? = null
        var generation = 0
        private val pauseKey = "retryPaused.$id"
        private val backoff = ReconnectBackoff(SystemClock::elapsedRealtime,
            initiallyPaused = token == null && preferences.getBoolean(pauseKey, false))
        val paused get() = backoff.paused
        private var manualRequested = false
        var starting = false
        var restoring = false
        var blocked = false
        private val candidates = mutableMapOf<WebSocket, Boolean>()
        private var pendingRelay: Runnable? = null
        private var cachedFor: Endpoint? = null
        private val clients = mutableMapOf<Boolean, OkHttpClient>()
        private var canProbe = false
        private var probeStarted = 0L
        private var lastProbe = 0L
        private val reconnect = Runnable { start() }

        fun resume(networkChanged: Boolean = false) {
            if (networkChanged) backoff.networkChanged()
            if (socket != null) probe() else start()
        }

        fun restart(full: Boolean = false) {
            if (full) fullFrame = true
            stop()
            blocked = false
            backoff.manualRetry()
            manualRequested = true
            start()
        }

        private fun probe() {
            val ws = socket ?: return
            val now = SystemClock.elapsedRealtime()
            if (!canProbe || probeStarted != 0L || now - lastProbe < 1500) return
            lastProbe = now
            probeStarted = now
            ws.send(obj("type" to "ping").toString())
            main.postDelayed({
                if (socket === ws && probeStarted == now) {
                    ws.cancel()
                    lost(generation, "连接超时", false)
                }
            },3200)
        }

        fun start() {
            if (restoring || starting || socket != null || blocked || links[id] !== this || !visible && !backgroundActive) return
            if (paused && !manualRequested) return
            manualRequested = false
            main.removeCallbacks(reconnect)
            val remaining = backoff.remainingMs()
            if (remaining > 0) {
                main.postDelayed(reconnect, remaining)
                return
            }
            val pc = pcs.getValue(id)
            val paths = pc.endpoint.paths(pc.mode)
            if (paths.isEmpty()) {
                pcs[id] = pc.copy(status = "所选线路不可用，请在设置中切换")
                return
            }
            starting = true
            val serial = ++generation
            val canResume = token == null && !fullFrame
            val checkpoint = if (fullFrame) 0L else pc.sequence
            pcs[id] = pc.copy(status = if (paths.size > 1) "正在选择线路" else "正在连接")
            worker.execute {
                val bases = if (canResume) StreamBases.from(pc) else StreamBases()
                val result = runCatching {
                    if (cachedFor != pc.endpoint) {
                        clients.clear()
                        cachedFor = pc.endpoint
                    }
                    paths.associateWith { viaRelay ->
                        clients.getOrPut(viaRelay) { secureClient(pc.endpoint, if (viaRelay) pc.endpoint.relay else null) }
                    }
                }
                main.post {
                    if (serial != generation) return@post
                    val available = result.getOrNull()
                    if (available == null) {
                        lost(serial, "无法读取手机证书", true)
                        return@post
                    }
                    fun dial(viaRelay: Boolean) {
                        val relay = pc.endpoint.relay.takeIf { viaRelay }
                        val host = relay?.host ?: pc.endpoint.host
                        val port = relay?.port ?: pc.endpoint.port
                        val url = "https://$host:$port/mobile/v1?stream=1&since=" + checkpoint
                        val request = Request.Builder().url(url)
                        if (bases.header.isNotEmpty()) request.header("X-Courier-Resume", bases.header)
                        val ws = available.getValue(viaRelay).newWebSocket(request.build(), listener(serial, bases))
                        candidates[ws] = viaRelay
                        main.postDelayed({
                            if (serial == generation && candidates.containsKey(ws)) {
                                ws.cancel()
                                failed(serial, ws, "连接超时", false)
                            }
                        },9000)
                    }
                    // Give a healthy direct path a short lead, never wait for its
                    // connect timeout. Only the first pinned server may claim a ticket.
                    dial(paths.first())
                    if (paths.size > 1) {
                        pendingRelay = Runnable {
                            pendingRelay = null
                            if (serial == generation && socket == null) dial(true)
                        }.also { main.postDelayed(it,120) }
                    }
                }
            }
        }

        private fun cancelRace() {
            pendingRelay?.let { main.removeCallbacks(it) }
            pendingRelay = null
            candidates.keys.forEach { it.cancel() }
            candidates.clear()
            starting = false
            canProbe = false
            probeStarted = 0L
            lastProbe = 0L
        }

        fun stop(forget: Boolean = false) {
            main.removeCallbacks(reconnect)
            manualRequested = false
            disconnected(id)
            generation++
            cancelRace()
            if (forget) socket?.send(obj("type" to "forget").toString())
            socket?.close(1000, "bye")
            socket = null
            if (!blocked && backoff.remainingMs() == 0L) pcs[id]?.let {
                pcs[id] = it.disconnected(if (paused) PAUSED_STATUS else "已断开")
            }
        }

        private fun failed(serial: Int, ws: WebSocket, reason: String, fatal: Boolean) {
            if (serial != generation) return
            if (socket !== ws) {
                if (candidates.remove(ws) == null || socket != null || candidates.isNotEmpty()) return
                pendingRelay?.let {
                    main.removeCallbacks(it)
                    it.run()
                    return
                }
            }
            lost(serial,reason,fatal)
        }

        private fun lost(serial: Int, reason: String, fatal: Boolean) {
            if (generation != serial) return
            generation++
            cancelRace()
            socket = null
            disconnected(id)
            blocked = fatal
            if (fatal) {
                fileCancellations.forget(id)
                clearAlerts(id)
                recentHistory.clear(id)
                syncHealth.clear(id)
                usageCache.clear(id)
                thumbnails.evictAll()
                cache.forget(id)
            }
            val delay = if (fatal) null else backoff.failed()
            val status = when {
                fatal -> reason
                delay == null -> {
                    main.removeCallbacks(reconnect)
                    if (saved.contains(id)) preferences.edit().putBoolean(pauseKey, true).apply()
                    PAUSED_STATUS
                }
                delay < 15_000L -> "$reason · 等待重试"
                else -> {
                    val next = android.text.format.DateFormat.format("HH:mm:ss", System.currentTimeMillis() + delay)
                    "$reason · $next 重试"
                }
            }
            pcs[id] = pcs.getValue(id).disconnected(status, discard = fatal)
            if (delay != null) start()
        }

        fun listener(serial: Int, bases: StreamBases) = object : WebSocketListener() {
            private val frames = StreamFrames(bases)
            override fun onMessage(ws: WebSocket, text: String) {
                val msg = runCatching { frames.decode(JSONObject(text)) }.getOrElse {
                    ws.cancel()
                    main.post {
                        if (generation == serial && socket === ws) fullFrame = true
                        failed(serial, ws, "正在重新同步正文", false)
                    }
                    return
                }
                main.post {
                    if (generation != serial) return@post
                    if (socket == null) {
                        val relay = candidates.remove(ws) ?: return@post
                        socket = ws
                        cancelRace()
                        pcs[id] = pcs.getValue(id).copy(via = if (relay) "中转" else "直连")
                    }
                    if (socket !== ws) return@post
                    val previous = pcs[id] ?: return@post
                    if (msg.optString("type") == "pong") {
                        if (probeStarted != 0L) pcs[id] = previous.copy(rtt = SystemClock.elapsedRealtime() - probeStarted)
                        probeStarted = 0L
                        return@post
                    }
                    val ticket = msg.optString("id")
                    val kind = msg.optString("type")
                    if (kind == "file" && msg.optString("op") == "cancel" && msg.optBoolean("done")) {
                        fileCancellations.confirmed(id, ticket)
                        return@post
                    }
                    if (kind == "synced") fullFrame = false
                    if (kind == "reading") {
                        if ("reading" in previous.features) msg.optJSONArray("rows")?.let { syncReading(id, it) }
                        return@post
                    }
                    if (kind == "cursorReviewResult" || kind == "codexReviewResult" || kind == "error" && (id to ticket) in reviews) {
                        if (reviews.remove(id to ticket)) requests[id to ticket]?.complete(msg)
                        return@post
                    }
                    if (kind == "usageResult" || kind == "agentQueueResult") {
                        requests[id to ticket]?.complete(msg)
                        return@post
                    }
                    if (kind == "outboxResult") drafts.receipt(id, ticket, true)
                    if (kind == "resyncResult" || kind == "switchResult" || kind == "outboxResult" || kind == "trackingResult" || kind == "maintenanceResult" || kind == "file" || kind == "history" || kind == "error" || kind == "launchResult") {
                        val waiter = requests[id to ticket]
                        if (waiter != null) {
                            if (kind == "error" && msg.optLong("retryAfterMs") > 0 && (id to ticket) in reads) waiter.complete(msg)
                            else if (kind == "error") waiter.completeExceptionally(IllegalStateException(serviceNotice(msg.optString("text"))))
                            else waiter.complete(msg)
                            return@post
                        }
                        if (kind == "launchResult") return@post
                    }
                    when (kind) {
                        "receipts" -> {
                            val rows = msg.optJSONArray("rows") ?: return@post
                            for (i in 0 until rows.length()) {
                                val row = rows.optJSONObject(i) ?: continue
                                drafts.receipt(id, row.optString("id"), row.optBoolean("accepted"))
                            }
                            return@post
                        }
                        "receipt" -> {
                            drafts.receipt(id, ticket, msg.optBoolean("accepted"))
                            return@post
                        }
                        "controlResult" -> {
                            // A confirmed questionnaire may need more than one control.
                            // Match each acknowledgement to its own request, not the last
                            // control observed across all windows on this computer.
                            val answer = requests[id to ticket]
                            if (answer != null) {
                                // A rejection is followed by the matching error with its reason.
                                if (msg.optBoolean("ok")) answer.complete(msg)
                                return@post
                            }
                            val slot = pendingAnswers.entries.find { it.key.startsWith(id) && it.value.first == ticket }?.key
                            if (slot != null) {
                                val tag = slot.removePrefix(id)
                                val revision = pendingAnswers.remove(slot)?.second
                                val current = previous.turns.values.find { Destination(id, it.target, it.session).tag == tag }
                                if (msg.optBoolean("ok") && Approval.fromStatus(unread[tag]?.status) == null &&
                                    (current == null || !current.canAnswer || current.revision == revision))
                                    markRead(tag)
                            }
                        }
                        "unpaired" -> {
                            if (token == null) {
                                ws.close(1000, "not paired")
                                lost(serial, "授权已失效，请重新扫码", true)
                            } else ws.send(obj("type" to "pair", "label" to Build.MODEL.take(70), "token" to token!!).toString())
                            return@post
                        }
                        "notice", "error" -> {
                            if (kind == "error") drafts.receipt(id, ticket, false, rejected = true)
                            val text = serviceNotice(msg.optString("text"))
                            if (kind == "error" || showNotice(text, visible && reading?.pin == id)) note(text)
                            return@post
                        }
                    }
                    val updated = runCatching { previous.update(msg) }.getOrElse {
                        ws.cancel()
                        lost(serial, "协议异常，请检查版本", true)
                        return@post
                    }
                    val next = if (kind == "ready") alias(updated) else updated
                    pcs[id] = next
                    if (kind == "view") refreshingViews[id to msg.getJSONObject("view").getString("target")]?.complete(Unit)
                    if ((kind == "sessions" || kind == "sessionError") && previous !== next) {
                        val target = msg.getString("target")
                        previous.sessionRequests[target]?.let { request ->
                            if (next.sessionRequests[target] != request) listTimeouts.remove(request)
                            else if (msg.optBoolean("partial") && (msg.optJSONArray("rows")?.length() ?: 0) > 0)
                                listTimeouts[request]?.progress()
                        }
                        if ((msg.has("base") || msg.optBoolean("unchanged")) && target in next.sessionErrors)
                            loadSessions(id, target, refresh = true)
                        else if (kind == "sessions" && !msg.optBoolean("partial") && settings.cacheEnabled) cache.schedule(id)
                    }
                    if (settings.cacheEnabled && (kind == "view" || kind == "task" || kind == "synced" || kind == "windows" && previous.windows != next.windows)) cache.schedule(id)
                    when (msg.optString("type")) {
                        "routes" -> saved.edit().putString(id, next.endpoint.copy(name = next.serverName).saved().toString()).apply()
                        "ready" -> {
                            backoff.connected()
                            flushCancellations(id)
                            if (preferences.contains(pauseKey)) preferences.edit().remove(pauseKey).apply()
                            rememberOnline(next)
                            token = null
                            canProbe = msg.has("routes")
                            probe()
                            saved.edit().putString(id, next.endpoint.copy(name = next.serverName).saved().toString()).apply()
                            if ("receipts" in next.features) transferScope.launch {
                                drafts.awaitLoaded()
                                val tickets = drafts.outstanding(id, "queueReceipts" in next.features)
                                val batch = "receiptBatch" in next.features
                                for ((index, ids) in tickets.chunked(if (batch) 64 else 1).withIndex()) {
                                    if (index > 0) delay(if (batch) 400L else 650L)
                                    if (generation != serial || socket !== ws) break
                                    val lookup = if (batch) obj("type" to "receipts", "ids" to JSONArray(ids))
                                        else obj("type" to "receipt", "id" to ids.first())
                                    if (!ws.send(lookup.toString())) break
                                }
                            }
                        }
                        "synced" -> replies.finishReplay(next)
                        "task" -> {
                            val task = Task.read(msg.getJSONObject("task"))
                            drafts.receipt(id, task.id, true)
                            val turn = next.turns[task.target]?.takeIf { it.session == task.session }
                            val latest = next.tasks.firstOrNull { it.id == task.id } ?: return@post
                            if (latest.noticeStatus != task.noticeStatus || latest.seq > msg.optLong("seq") && msg.optLong("seq") > 0) return@post
                            val newlyFinished = previous.tasks.any { it.id == task.id && it.unfinished && it.status != task.status }
                            val dest = Destination(id, task.target, task.session, task.id)
                            val fresh = task.status != "done" || replies.receive(dest,
                                task.turnId.ifBlank { task.id }, msg.optBoolean("replay") && !newlyFinished)
                            if (task.approval == null && unread[dest.tag]?.sameApproval(dest, task.turnId) == true) markRead(dest.tag)
                            if (task.status != "question" && unread[dest.tag]?.dest?.task == task.id &&
                                unread[dest.tag]?.status == "question" && turn?.canAnswer != true) markRead(dest.tag)
                            if (fresh && (!msg.optBoolean("replay") || newlyFinished) && !task.inFlight &&
                                task.issueKey() !in next.clearedIssues && turn?.canAnswer != true &&
                                !(task.approval != null && turn != null && turn.approval == task.approval && task.turnId == turn.turnId))
                                alert(dest, next.endpoint.name, task.title, task.noticeStatus, approvalTurn = task.turnId)
                        }
                        "view" -> {
                            val target = msg.getJSONObject("view").getString("target")
                            val turn = next.turns.getValue(target)
                            val old = previous.turns[target]
                            if (!previous.live(target) || old?.historySession != turn.historySession ||
                                old.busy && !turn.busy && turn.finishedAt > 0 ||
                                old.historyOrigin.isNotEmpty() && turn.historyOrigin.isEmpty()) preload(next, turn)
                            val task = next.activity(turn).task
                            if (!turn.busy && turn.turnId.isNotBlank()) recentHistory.finish(id, turn, task)
                            val ticket = task?.id ?: turn.turnId.takeIf { it.isNotBlank() }?.let { "turn:$it" }.orEmpty()
                            val dest = Destination(id, target, turn.draftScope, ticket)
                            val approval = turn.approval
                            if (approval == null && Approval.fromStatus(unread[dest.tag]?.status) != null) markRead(dest.tag)
                            if (turn.question.isBlank() && unread[dest.tag]?.status == "question") markRead(dest.tag)
                            if (!turn.readOnly && approval != null) {
                                if (old == null || old.approval != approval || old.readOnly || old.session != turn.session ||
                                    old.turnId != turn.turnId || old.revision != turn.revision)
                                    alert(dest, next.endpoint.name, turn.title, approval.status, approvalTurn = turn.turnId)
                            } else if (!turn.readOnly && turn.question.isNotBlank() && (old?.readOnly == true || old?.approval != null || old?.question != turn.question || old.session != turn.session ||
                                    old.revision != turn.revision))
                                alert(dest, next.endpoint.name, turn.title, "question", turn)
                            else if (turn.question.isBlank() && old?.busy == true && old.session == turn.session && !turn.busy &&
                                (turn.turnId.isBlank() || old.turnId == turn.turnId) &&
                                task == null) {
                                if (turn.state in setOf("stopped", "failed") ||
                                    replies.receive(dest, turn.turnId, replay = false))
                                    alert(dest, next.endpoint.name, turn.title, "ended")
                            }
                        }
                    }
                }
            }
            override fun onClosing(ws: WebSocket, code: Int, reason: String) { ws.close(1000, "bye") }
            override fun onClosed(ws: WebSocket, code: Int, reason: String) {
                main.post { failed(serial, ws, if (code == 4003) "配对过期或已撤销，请重新扫码" else "离线", code == 4003) }
            }
            override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) {
                main.post {
                    // A new certificate can be a few seconds ahead of the phone.
                    // Reject this connection and retry normally, retaining local history.
                    if (generateSequence(t) { it.cause }.any { it is java.security.cert.CertificateNotYetValidException }) {
                        failed(serial, ws, "证书尚未生效，请核对设备时间", false)
                        return@post
                    }
                    val invalid = t is javax.net.ssl.SSLPeerUnverifiedException ||
                        generateSequence(t) { it.cause }.any { it is java.security.cert.CertificateException }
                    failed(serial, ws, if (invalid) "证书校验失败，请核对电脑身份" else "离线", invalid)
                }
            }
        }
    }
}

// The task receipt and the live view can arrive in either order, with different ticket IDs.
internal fun InboxItem.sameApproval(other: Destination, turnId: String) = Approval.fromStatus(status) != null &&
    dest.tag == other.tag && (turnId.isNotEmpty() && revision.isNotEmpty() && revision == turnId ||
        (turnId.isEmpty() || revision.isEmpty()) && dest.task.isNotEmpty() && dest.task == other.task)

class ConnectionService : Service() {
    override fun onBind(intent: Intent?) = null
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val app = application as CourierApp
        startForeground(1, app.notification("connection", "Courier 后台连接", "正在同步已配对的电脑，点按打开 Courier"))
        app.serviceActive(true)
        return START_NOT_STICKY
    }
    override fun onDestroy() {
        val app = application as CourierApp
        app.serviceActive(false)
        super.onDestroy()
    }
}
