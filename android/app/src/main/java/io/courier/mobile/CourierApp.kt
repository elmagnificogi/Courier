package io.courier.mobile

import android.Manifest
import android.app.*
import android.content.Intent
import android.content.pm.PackageManager
import android.os.*
import android.widget.Toast
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import okhttp3.*
import org.json.JSONObject
import java.util.concurrent.Executors
import javax.net.ssl.SSLException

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
    var visible = false
    override fun onCreate() {
        super.onCreate()
        settings = AppSettings.load(preferences)
        notifications.createNotificationChannel(NotificationChannel("connection", "连接状态", NotificationManager.IMPORTANCE_LOW))
        notifications.createNotificationChannel(NotificationChannel("tasks", "任务与提问", NotificationManager.IMPORTANCE_DEFAULT))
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
        pcs[pc.pin] = Pc(pc)
        links[pc.pin] = Link(pc, token)
        if (visible || backgroundActive) links[pc.pin]?.start()
    }

    fun remove(id: String) {
        links.remove(id)?.stop(true)
        pcs.remove(id)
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
        if (!ok) note("电脑未连接，请确认 ZeroTier 和 Courier 正在运行。")
        return ok
    }

    fun note(text: String) = Toast.makeText(this, text.take(180), Toast.LENGTH_LONG).show()

    fun notification(channel: String, title: String, text: String): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, channel).setSmallIcon(R.drawable.ic_courier)
            .setContentTitle(title).setContentText(text).setContentIntent(open)
            .setVisibility(Notification.VISIBILITY_PRIVATE).setAutoCancel(channel == "tasks").build()
    }

    private fun alert(id: String, computer: String, title: String, status: String) {
        if (visible || !canNotify()) return
        val alert = settings.alert(computer, title, status) ?: return
        notifications.notify(id, 2, notification("tasks", alert.title, alert.text))
    }

    private inner class Link(val endpoint: Endpoint, var token: String?) {
        val id = endpoint.pin
        var socket: WebSocket? = null
        var generation = 0
        var retry = 1L
        var starting = false
        var blocked = false
        var client: OkHttpClient? = null
        val reconnect = Runnable { start() }

        fun resume() {
            // Don't replace an active WebSocket on wake, or wait out a background backoff.
            main.removeCallbacks(reconnect)
            retry = 1L
            start()
        }

        fun start() {
            if (starting || socket != null || blocked || links[id] !== this || !visible && !backgroundActive) return
            starting = true
            val serial = ++generation
            pcs[id] = pcs.getValue(id).copy(status = "正在连接")
            worker.execute {
                val result = runCatching { client ?: secureClient(endpoint) }
                main.post {
                    if (serial != generation) return@post
                    starting = false
                    client = result.getOrNull()
                    if (client == null) {
                        lost(serial, "无法读取手机证书", true)
                    } else {
                        val url = "https://" + endpoint.host + ":" + endpoint.port + "/mobile/v1"
                        socket = client!!.newWebSocket(Request.Builder().url(url).build(), listener(serial))
                    }
                }
            }
        }

        fun stop(forget: Boolean = false) {
            main.removeCallbacks(reconnect)
            generation++
            starting = false
            blocked = false
            if (forget) socket?.send(obj("type" to "forget").toString())
            socket?.close(1000, "bye")
            socket = null
            pcs[id]?.let { pcs[id] = it.disconnected("已断开") }
        }

        fun lost(serial: Int, reason: String, fatal: Boolean) {
            if (generation != serial) return
            generation++
            socket = null
            blocked = fatal
            pcs[id] = pcs.getValue(id).disconnected(reason, discard = fatal)
            if (!fatal) {
                main.removeCallbacks(reconnect)
                main.postDelayed(reconnect, retry * 1000)
                retry = (retry * 2).coerceAtMost(if (visible) 8L else 30L)
            }
        }

        fun listener(serial: Int) = object : WebSocketListener() {
            override fun onMessage(ws: WebSocket, text: String) {
                val msg = runCatching { JSONObject(text) }.getOrNull() ?: return
                main.post {
                    if (generation != serial) return@post
                    val previous = pcs[id] ?: return@post
                    when (msg.optString("type")) {
                        "unpaired" -> {
                            if (token == null) {
                                ws.close(1000, "not paired")
                                lost(serial, "授权已失效，请重新扫码", true)
                            } else ws.send(obj("type" to "pair", "label" to Build.MODEL.take(70), "token" to token!!).toString())
                            return@post
                        }
                        "notice", "error" -> { note(msg.optString("text")); return@post }
                    }
                    val next = runCatching { previous.update(msg) }.getOrElse {
                        ws.cancel()
                        lost(serial, "协议异常，请检查版本", true)
                        return@post
                    }
                    pcs[id] = next
                    when (msg.optString("type")) {
                        "ready" -> {
                            retry = 1
                            token = null
                            saved.edit().putString(id, next.endpoint.saved().toString()).apply()
                        }
                        "task" -> if (!msg.optBoolean("replay")) {
                            val task = Task.read(msg.getJSONObject("task"))
                            if (!task.inFlight) alert(id + task.id, next.endpoint.name, task.title, task.status)
                        }
                        "view" -> {
                            val target = msg.getJSONObject("view").getString("target")
                            val turn = next.turns.getValue(target)
                            val old = previous.turns[target]
                            if (turn.question.isNotBlank() && (old?.question != turn.question ||
                                    turn.asyncQuestion && old.revision != turn.revision))
                                alert(id + target, next.endpoint.name, turn.title, "question")
                            else if (turn.question.isBlank() && old?.busy == true && !turn.busy &&
                                next.tasks.none { it.target == target && it.inFlight })
                                alert(id + target, next.endpoint.name, turn.title, "ended")
                        }
                    }
                }
            }
            override fun onClosing(ws: WebSocket, code: Int, reason: String) { ws.close(1000, "bye") }
            override fun onClosed(ws: WebSocket, code: Int, reason: String) {
                main.post { lost(serial, if (code == 4003) "配对过期或已撤销，请重新扫码" else "离线 · 重连中", code == 4003) }
            }
            override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) {
                main.post { lost(serial, if (t is SSLException) "TLS 校验失败，请核对电脑身份" else "离线 · 重连中", t is SSLException) }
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
