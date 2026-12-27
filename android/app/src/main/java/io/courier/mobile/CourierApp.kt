package io.courier.mobile

import android.Manifest
import android.app.*
import android.content.Intent
import android.content.pm.PackageManager
import android.os.*
import android.widget.Toast
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import okhttp3.*
import org.json.JSONObject
import java.util.concurrent.Executors
import javax.net.ssl.SSLException

class CourierApp : Application() {
    val pcs = mutableStateMapOf<String, Pc>()
    val keep = mutableStateOf(false)
    val foregroundEntry = mutableIntStateOf(0)
    private val links = mutableMapOf<String, Link>()
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val saved by lazy { getSharedPreferences("computers", MODE_PRIVATE) }
    private val notifications by lazy { getSystemService(NotificationManager::class.java) }
    var visible = false
    override fun onCreate() {
        super.onCreate()
        notifications.createNotificationChannel(NotificationChannel("connection", "连接状态", NotificationManager.IMPORTANCE_LOW))
        notifications.createNotificationChannel(NotificationChannel("tasks", "任务与提问", NotificationManager.IMPORTANCE_DEFAULT))
        saved.all.values.forEach { text ->
            runCatching { Endpoint.parse(JSONObject(text as String)) }.getOrNull()?.let { add(it) }
        }
    }

    fun add(pc: Endpoint, token: String? = null) {
        links.remove(pc.pin)?.stop()
        pcs[pc.pin] = Pc(pc)
        links[pc.pin] = Link(pc, token)
        if (visible || keep.value) links[pc.pin]?.start()
    }

    fun remove(id: String) {
        links.remove(id)?.stop(true)
        pcs.remove(id)
        saved.edit().remove(id).apply()
        if (pcs.isEmpty()) stopService(Intent(this, ConnectionService::class.java))
    }

    fun active(show: Boolean) {
        if (show && !visible) foregroundEntry.intValue++
        visible = show
        if (show) links.values.forEach { it.start() }
        else main.postDelayed({ if (!visible && !keep.value) links.values.forEach { it.stop() } }, 15000)
    }

    fun reconnect(id: String) {
        links[id]?.apply { stop(); start() }
    }

    fun send(id: String, data: JSONObject): Boolean {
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

    private fun alert(id: String, title: String, text: String) {
        if (visible || Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        notifications.notify(id, 2, notification("tasks", title, text))
    }

    private inner class Link(val endpoint: Endpoint, var token: String?) {
        val id = endpoint.pin
        var socket: WebSocket? = null
        var generation = 0
        var retry = 1L
        var starting = false
        var blocked = false
        var client: OkHttpClient? = null

        fun start() {
            if (starting || socket != null || blocked || links[id] !== this || !visible && !keep.value) return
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
            generation++
            starting = false
            blocked = false
            if (forget) socket?.send(obj("type" to "forget").toString())
            socket?.close(1000, "bye")
            socket = null
            pcs[id]?.let { pcs[id] = it.copy(online = false, status = "已断开") }
        }

        fun lost(serial: Int, reason: String, fatal: Boolean) {
            if (generation != serial) return
            generation++
            socket = null
            blocked = fatal
            pcs[id] = pcs.getValue(id).copy(online = false, code = "", status = reason)
            if (!fatal) {
                main.postDelayed({ start() }, retry * 1000)
                retry = (retry * 2).coerceAtMost(30)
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
                            if (!task.inFlight) alert(id + task.id, next.endpoint.name, task.title + " · " + statusText(task.status))
                        }
                        "view" -> {
                            val target = msg.getJSONObject("view").getString("target")
                            val turn = next.turns.getValue(target)
                            val old = previous.turns[target]
                            if (turn.question.isNotBlank() && (old?.question != turn.question ||
                                    turn.asyncQuestion && old.revision != turn.revision))
                                alert(id + target, next.endpoint.name, turn.title + " · 等待回答")
                            else if (old?.busy == true && !turn.busy && next.tasks.none { it.target == target && it.inFlight })
                                alert(id + target, next.endpoint.name, turn.title + " · 任务已结束")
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
        startForeground(1, app.notification("connection", "Courier 后台连接", "正在同步已配对的电脑，点按管理连接"))
        app.keep.value = true
        app.active(app.visible)
        return START_NOT_STICKY
    }
    override fun onDestroy() {
        val app = application as CourierApp
        app.keep.value = false
        app.active(app.visible)
        super.onDestroy()
    }
}
