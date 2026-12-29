package io.courier.mobile

import androidx.activity.ComponentActivity
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.util.UUID
import kotlin.math.roundToInt

internal data class UsageWindow(val label: String, val remaining: Double, val resetsAt: Long) {
    val percent get() = when {
        remaining > 0 && remaining < 1 -> "<1%"
        remaining > 99 && remaining < 100 -> ">99%"
        else -> "${remaining.roundToInt()}%"
    }
}

private fun period(minutes: Int) = when {
    minutes == 10080 -> "每周"
    minutes % 1440 == 0 -> "${minutes / 1440} 天"
    minutes % 60 == 0 -> "${minutes / 60} 小时"
    else -> "$minutes 分钟"
}

internal fun usageWindows(message: JSONObject?, target: String, now: Long): List<UsageWindow> {
    if (message?.optString("type") != "usageResult" || message.optString("target") != target) return emptyList()
    val rows = message.optJSONArray("rows") ?: return emptyList()
    return (0 until rows.length().coerceAtMost(5)).mapNotNull { index ->
        val row = rows.optJSONObject(index) ?: return@mapNotNull null
        val remaining = (row.opt("remaining") as? Number)?.toDouble() ?: return@mapNotNull null
        val reset = row.optLong("resetsAt")
        if (remaining !in 0.0..100.0 || reset != 0L && reset <= now) return@mapNotNull null
        val minutes = row.optInt("minutes").takeIf { it in 1..525600 }
        val label = when (row.optString("bucket")) {
            "primary" -> minutes?.let(::period) ?: "主要额度"
            "secondary" -> minutes?.let(::period) ?: "次要额度"
            "plan" -> minutes?.let(::period) ?: "套餐"
            "auto" -> "Auto"
            "autoComposer" -> "Auto + Composer"
            "api" -> "API"
            "other" -> "其他模型"
            "grok" -> "Grok"
            else -> return@mapNotNull null
        }
        UsageWindow(label, remaining, reset)
    }
}

@Composable
internal fun UsageStrip(app: CourierApp, pin: String, target: String) {
    val lifecycle = (LocalContext.current as? ComponentActivity)?.lifecycle ?: return
    val name = if (target == "codex:local") "Codex" else "Cursor"
    var rows by remember { mutableStateOf(emptyList<UsageWindow>()) }
    var details by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(true) }
    var refresh by remember { mutableIntStateOf(0) }
    LaunchedEffect(lifecycle, refresh) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) {
                loading = true
                rows = rows.filter { it.resetsAt == 0L || it.resetsAt > System.currentTimeMillis() }
                val reply = try {
                    withTimeoutOrNull(13000) {
                        app.request(pin, obj("type" to "usage", "id" to UUID.randomUUID().toString(), "target" to target))
                    }
                } catch (_: Exception) {
                    coroutineContext.ensureActive()
                    null
                }
                val now = System.currentTimeMillis()
                rows = usageWindows(reply, target, now)
                loading = false
                val reset = rows.filter { it.resetsAt > now }.minOfOrNull { it.resetsAt }
                delay(if (reset == null) 60000L else (reset - now).coerceIn(1000L, 60000L))
            }
        }
    }

    // Reserve one line while loading so an asynchronous result never moves the conversation.
    Row(Modifier.fillMaxWidth().clickable { details = true }.padding(horizontal = 16.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically) {
        val summary = when (rows.size) {
            0 -> "$name 用量"
            1 -> "$name  ·  ${rows.first().label}剩余 ${rows.first().percent}"
            else -> "$name 剩余  " + rows.joinToString("  ·  ") { "${it.label} ${it.percent}" }
        }
        Text(summary, Modifier.weight(1f), color = when {
            rows.isEmpty() -> muted
            rows.any { it.remaining <= 10 } -> rust
            else -> pine
        }, fontSize = 13.sp, lineHeight = 19.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, "查看剩余额度", Modifier.size(18.dp), tint = muted)
    }
    if (details) AlertDialog(onDismissRequest = { details = false }, title = { Text("$name 剩余额度") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(16.dp)) {
                if (rows.isEmpty()) Text(when {
                    loading -> "正在读取用量…"
                    name == "Cursor" -> "未读到用量。可在 Cursor 设置中将 Usage Summary 设为 Always，并展开聊天面板。仅支持显示百分比的用量栏。"
                    else -> "暂时读不到当前账号的额度，请稍后刷新。"
                })
                rows.forEach { row ->
                    val tint = if (row.remaining <= 10) rust else pine
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text(row.label)
                            Text(row.percent, color = tint, fontWeight = FontWeight.Bold)
                        }
                        LinearProgressIndicator(progress = { (row.remaining / 100).toFloat() },
                            modifier = Modifier.fillMaxWidth(), color = tint, trackColor = mint)
                        if (row.resetsAt > 0) Label("重置时间  " + messageTime(row.resetsAt))
                    }
                }
            }
        },
        dismissButton = { TextButton({ refresh++ }, enabled = !loading) { Text(if (loading) "刷新中…" else "刷新") } },
        confirmButton = { TextButton({ details = false }) { Text("关闭") } })
}
