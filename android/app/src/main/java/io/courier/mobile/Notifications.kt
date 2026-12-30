package io.courier.mobile

import android.app.*
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch
import java.util.UUID

private const val DOWNLOAD_NOTICE = 3

internal fun CourierApp.cancelDownloadNotice(link: DownloadLink) {
    getSystemService(NotificationManager::class.java).cancel(link.tag, DOWNLOAD_NOTICE)
}

internal fun CourierApp.notifyDownload(link: DownloadLink) {
    if (!canNotify()) return
    val manager = getSystemService(NotificationManager::class.java)
    manager.createNotificationChannel(NotificationChannel("downloads", "下载完成", NotificationManager.IMPORTANCE_LOW))
    val intent = Intent(this, OpenDownloadActivity::class.java).setData(Uri.parse("courier://download/" + link.tag))
    val open = PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_IMMUTABLE)
    val action = "点按" + downloadAction(link.name)
    val notice = Notification.Builder(this, "downloads").setSmallIcon(R.drawable.ic_courier)
        .setContentTitle("下载完成 · $action")
        .setContentText(if (settings.hideDetails) "Courier" else link.name)
        .setVisibility(Notification.VISIBILITY_PRIVATE).setAutoCancel(true).setContentIntent(open).build()
    try { manager.notify(link.tag, DOWNLOAD_NOTICE, notice) }
    catch (_: SecurityException) { /* Notification permission was revoked during the transfer. */ }
}

// Resolve only the exact locally recorded download, even after process death.
// Never take a file URI or a target application from the notification intent.
class OpenDownloadActivity : ComponentActivity() {
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        val app = application as CourierApp
        val tag = intent.data?.lastPathSegment
        val link = app.downloadedFiles.links.firstOrNull { it.tag == tag }
        lifecycleScope.launch {
            try {
                if (link == null) app.note("下载记录已失效，请在最近下载中查看。")
                else app.openDownload(this@OpenDownloadActivity, link, link.name)
            } finally { finish() }
        }
    }
}

data class Destination(val pin: String, val target: String, val session: String, val task: String = "") {
    val tag get() = pinOf((pin + "\u0000" + target + "\u0000" + session).toByteArray())
    fun matches(pc: Pc) = pin == pc.endpoint.pin && pc.turns[target]?.draftScope == session
    fun put(intent: Intent): Intent = intent.putExtra("pin", pin).putExtra("target", target)
        .putExtra("session", session).putExtra("task", task)
    companion object {
        fun read(intent: Intent): Destination? {
            val pin = intent.getStringExtra("pin") ?: return null
            val target = intent.getStringExtra("target") ?: return null
            return Destination(pin, target, intent.getStringExtra("session").orEmpty(), intent.getStringExtra("task").orEmpty())
        }
    }
}

internal const val SESSION_NOTIFICATION = "io.courier.mobile.OpenSessionNotification"

fun notificationIntent(context: Context, dest: Destination?): PendingIntent {
    val intent = Intent(context, MainActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    if (dest != null) {
        intent.setClassName(context, SESSION_NOTIFICATION)
        dest.put(intent).data = Uri.parse("courier://open/" + dest.tag)
    }
    return PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
}

fun Notification.Builder.addAnswers(app: CourierApp, dest: Destination, turn: Turn) {
    if (!turn.canAnswer || app.settings.hideDetails) return
    fun action(label: String, index: Int, input: Boolean = false) {
        val intent = dest.put(Intent(app, AnswerReceiver::class.java))
            .setData(Uri.parse("courier://answer/" + UUID.randomUUID()))
            .putExtra("revision", turn.revision).putExtra("index", index)
        val flags = if (!input) PendingIntent.FLAG_IMMUTABLE else if (Build.VERSION.SDK_INT >= 31)
            PendingIntent.FLAG_MUTABLE else 0
        val pending = PendingIntent.getBroadcast(app, 0, intent, PendingIntent.FLAG_ONE_SHOT or flags)
        val action = Notification.Action.Builder(null, label.take(32), pending)
        if (Build.VERSION.SDK_INT >= 31) action.setAuthenticationRequired(true)
        if (input) action.addRemoteInput(RemoteInput.Builder("answer").setLabel("填写回答").build())
        addAction(action.build())
    }
    val free = turn.canQuickReply
    if (turn.canQuickSubmit) action("提交回答", -2)
    else turn.choices.take(if (free) 2 else 3).forEachIndexed { i, choice -> action(choice, i) }
    if (free) action("回复", -3, true)
}

class AnswerReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val app = context.applicationContext as CourierApp
        val dest = Destination.read(intent) ?: return
        val pc = app.pcs[dest.pin]
        val turn = pc?.turns?.get(dest.target)
        val choice = intent.getIntExtra("index", -99)
        val text = RemoteInput.getResultsFromIntent(intent)?.getCharSequence("answer")?.toString()?.trim()
        if (app.settings.hideDetails || !app.settings.questionAlerts ||
            context.getSystemService(KeyguardManager::class.java).isDeviceLocked ||
            pc == null || !pc.live(dest.target) || !dest.matches(pc) || turn == null ||
            turn.revision != intent.getStringExtra("revision") || !turn.canAnswer ||
            (choice !in turn.choices.indices && !(choice == -2 && turn.canQuickSubmit) &&
                !(choice == -3 && turn.canQuickReply && !text.isNullOrBlank() && text.length <= 16000))) {
            app.note("问题已变化或连接未就绪，请打开 Courier 核对。")
            return
        }
        app.answerFromNotification(dest, turn, choice, text)
    }
}
