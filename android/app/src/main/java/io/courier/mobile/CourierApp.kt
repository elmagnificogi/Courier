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
import kotlinx.coroutines.withTimeout
import java.util.UUID
import org.json.JSONObject
import java.util.concurrent.Executors

class CourierApp : Application() {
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
    val drafts by lazy { DraftBook(this) }
    var destination by mutableStateOf<Destination?>(null)
    private val requests = mutableMapOf<Pair<String, String>, CompletableDeferred<JSONObject>>()
    private val pendingAnswers = mutableMapOf<String, Pair<String, String>>()

    suspend fun request(pin: String, message: JSONObject): JSONObject {
        val key = pin to message.getString("id")
        val result = CompletableDeferred<JSONObject>()
        check(key !in requests) { "请求正在进行" }
        requests[key] = result
        try {
            check(send(pin, message)) { "连接已断开" }
            return withTimeout(30000) { result.await() }
        } finally { requests.remove(key) }
    }

    private fun disconnected(pin: String) {
        requests.filterKeys { it.first == pin }.values.forEach {
            it.completeExceptionally(IllegalStateException("电脑已断开，请重新尝试。"))
        }
        pendingAnswers.keys.removeAll { it.startsWith(pin) }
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

    var visible = false
    override fun onCreate() {
        super.onCreate()
        settings = AppSettings.load(preferences)
        notifications.createNotificationChannel(NotificationChannel("connection", "连接状态", NotificationManager.IMPORTANCE_LOW))
        notifications.createNotificationChannel(NotificationChannel("tasks", "任务与提问", NotificationManager.IMPORTANCE_DEFAULT))
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(
            object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    main.post { if (visible || backgroundActive) links.values.forEach { it.resume() } }
                }
            })
        saved.all.values.forEach { text ->
            runCatching { Endpoint.parse(JSONObject(text as String)) }.getOrNull()?.let { add(it) }
        }
    }

    fun updateSettings(value: AppSettings) {
        settings = value
        value.save(preferences)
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
        val mode = RouteMode.entries.find { it.name == preferences.getString("route." + pc.pin,null) }
            ?.takeIf { pc.paths(it).isNotEmpty() } ?: RouteMode.AUTO
        pcs[pc.pin] = Pc(pc,mode = mode)
        links[pc.pin] = Link(pc.pin, token)
        if (visible || backgroundActive) links[pc.pin]?.start()
    }

    internal var invitation by mutableStateOf<PendingInvite?>(null)

    internal fun acceptInvite(pc: Endpoint) {
        require(pc.pin !in pcs && pc.relay != null)
        saved.edit().putString(pc.pin, pc.saved().toString()).apply()
        add(pc)
    }

    fun remove(id: String) {
        links.remove(id)?.stop(true)
        pcs.remove(id)
        drafts.forget(id)
        forgetSessions(id)
        preferences.edit().remove("route.$id").apply()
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

    fun active(show: Boolean) {
        if (show == visible) return
        visible = show
        if (!show) drafts.save()
        if (show && settings.background && (!backgroundActive || !canNotify())) setBackground(true)
        updateConnections()
    }

    private fun updateConnections() {
        main.removeCallbacks(stopWhenIdle)
        if (visible) links.values.forEach { it.resume() }
        else if (!backgroundActive) main.postDelayed(stopWhenIdle, 15000)
        else links.values.forEach { it.start() }
    }

    fun reconnect(id: String) {
        links[id]?.apply { stop(); start() }
    }

    fun send(id: String, data: JSONObject): Boolean {
        val target = data.optString("target")
        if (target.isNotEmpty() && pcs[id]?.live(target) != true) {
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

    private fun alert(dest: Destination, computer: String, title: String, status: String, turn: Turn? = null) {
        if (visible || !canNotify()) return
        val alert = settings.alert(computer, title, status) ?: return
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
        var socket: WebSocket? = null
        var generation = 0
        var retry = 0
        var starting = false
        var blocked = false
        private val candidates = mutableMapOf<WebSocket, Boolean>()
        private var pendingRelay: Runnable? = null
        private var cachedFor: Endpoint? = null
        private val clients = mutableMapOf<Boolean, OkHttpClient>()
        private var canProbe = false
        private var probeStarted = 0L
        private var lastProbe = 0L
        val reconnect = Runnable { start() }

        fun resume() {
            main.removeCallbacks(reconnect)
            retry = 0
            if (socket != null) probe() else start()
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
                    lost(generation,"连接超时 · 正在切换线路",false)
                }
            },3200)
        }

        fun start() {
            if (starting || socket != null || blocked || links[id] !== this || !visible && !backgroundActive) return
            val pc = pcs.getValue(id)
            val paths = pc.endpoint.paths(pc.mode)
            if (paths.isEmpty()) {
                pcs[id] = pc.copy(status = "所选线路不可用，请在设置中切换")
                return
            }
            starting = true
            val serial = ++generation
            pcs[id] = pc.copy(status = if (paths.size > 1) "正在选择线路" else "正在连接")
            worker.execute {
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
                        val url = "https://$host:$port/mobile/v1?since=" + pc.sequence
                        val ws = available.getValue(viaRelay).newWebSocket(Request.Builder().url(url).build(), listener(serial))
                        candidates[ws] = viaRelay
                        main.postDelayed({
                            if (serial == generation && candidates.containsKey(ws)) {
                                ws.cancel()
                                failed(serial,ws,"连接超时 · 重连中",false)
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
            disconnected(id)
            generation++
            cancelRace()
            blocked = false
            if (forget) socket?.send(obj("type" to "forget").toString())
            socket?.close(1000, "bye")
            socket = null
            pcs[id]?.let { pcs[id] = it.disconnected("已断开") }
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
            pcs[id] = pcs.getValue(id).disconnected(reason, discard = fatal)
            if (!fatal) {
                main.removeCallbacks(reconnect)
                val delay = (250L shl retry).coerceAtMost(if (visible) 8000 else 30000)
                main.postDelayed(reconnect, delay + kotlin.random.Random.nextLong(150))
                retry = (retry + 1).coerceAtMost(7)
            }
        }

        fun listener(serial: Int) = object : WebSocketListener() {
            override fun onMessage(ws: WebSocket, text: String) {
                val msg = runCatching { JSONObject(text) }.getOrNull() ?: return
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
                    if (kind == "file" || kind == "history" || kind == "error" || kind == "launchResult") {
                        val waiter = requests[id to ticket]
                        if (waiter != null) {
                            if (kind == "error") waiter.completeExceptionally(IllegalStateException(msg.optString("text")))
                            else waiter.complete(msg)
                            return@post
                        }
                        if (kind == "launchResult") return@post
                    }
                    when (kind) {
                        "receipt" -> {
                            drafts.receipt(id, ticket, msg.optBoolean("accepted"))
                            return@post
                        }
                        "controlResult" -> {
                            val slot = pendingAnswers.entries.find { it.key.startsWith(id) && it.value.first == ticket }?.key
                            if (slot != null) {
                                val tag = slot.removePrefix(id)
                                val revision = pendingAnswers.remove(slot)?.second
                                val current = previous.turns.values.find { Destination(id, it.target, it.session).tag == tag }
                                if (msg.optBoolean("ok") && (current == null || !current.canAnswer || current.revision == revision))
                                    notifications.cancel(tag, 2)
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
                            if (kind == "error") drafts.receipt(id, ticket, false)
                            val text = msg.optString("text")
                            if (kind == "error" || showNotice(text)) note(text)
                            return@post
                        }
                    }
                    val next = runCatching { previous.update(msg) }.getOrElse {
                        ws.cancel()
                        lost(serial, "协议异常，请检查版本", true)
                        return@post
                    }
                    pcs[id] = next
                    when (msg.optString("type")) {
                        "routes" -> saved.edit().putString(id, next.endpoint.saved().toString()).apply()
                        "ready" -> {
                            retry = 0
                            token = null
                            canProbe = msg.has("routes")
                            probe()
                            saved.edit().putString(id, next.endpoint.saved().toString()).apply()
                            if ("receipts" in next.features) drafts.outstanding(id).take(20).forEach {
                                ws.send(obj("type" to "receipt", "id" to it).toString())
                            }
                        }
                        "task" -> {
                            val task = Task.read(msg.getJSONObject("task"))
                            drafts.receipt(id, task.id, true)
                            val turn = next.turns[task.target]?.takeIf { it.session == task.session }
                            val newlyFinished = previous.tasks.any { it.id == task.id && it.inFlight }
                            if ((!msg.optBoolean("replay") || newlyFinished) && !task.inFlight &&
                                next.tasks.firstOrNull { it.id == task.id }?.status == task.status && turn?.canAnswer != true)
                                alert(Destination(id, task.target, task.session, task.id), next.endpoint.name, task.title, task.status)
                        }
                        "view" -> {
                            val target = msg.getJSONObject("view").getString("target")
                            val turn = next.turns.getValue(target)
                            val old = previous.turns[target]
                            val dest = Destination(id, target, turn.session)
                            if (turn.question.isNotBlank() && (old?.question != turn.question || old.session != turn.session ||
                                    old.revision != turn.revision))
                                alert(dest, next.endpoint.name, turn.title, "question", turn)
                            else if (turn.question.isBlank() && old?.busy == true && old.session == turn.session && !turn.busy &&
                                next.tasks.none { it.target == target && it.session == turn.session && (it.inFlight || System.currentTimeMillis() - it.at < 5000) })
                                alert(dest, next.endpoint.name, turn.title, "ended")
                        }
                    }
                }
            }
            override fun onClosing(ws: WebSocket, code: Int, reason: String) { ws.close(1000, "bye") }
            override fun onClosed(ws: WebSocket, code: Int, reason: String) {
                main.post { failed(serial, ws, if (code == 4003) "配对过期或已撤销，请重新扫码" else "离线 · 重连中", code == 4003) }
            }
            override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) {
                main.post {
                    val invalid = t is javax.net.ssl.SSLPeerUnverifiedException ||
                        generateSequence(t) { it.cause }.any { it is java.security.cert.CertificateException }
                    failed(serial, ws, if (invalid) "证书校验失败，请核对电脑身份" else "离线 · 重连中", invalid)
                }
            }
        }
    }
}

fun statusText(status: String) = when (status) {
    "queued" -> "桌面排队中"
    "tracking" -> "桌面执行中"
    "running" -> "执行中"
    "done" -> "已完成"
    "question" -> "待回复"
    "stopped" -> "已停止"
    "failed" -> "发送失败"
    else -> "同步中断"
}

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
