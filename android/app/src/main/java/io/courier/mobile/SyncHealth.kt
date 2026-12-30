package io.courier.mobile

import java.text.DateFormat
import java.util.Date

internal enum class SyncProblem(val label: String) {
    READ("读取超时或会话变化"), BODY("最新回复待核对"), PAGE("历史分页待核对"), FALLBACK("暂时只有任务记录"),
    RETRY("自动核对未完成，请检查电脑上的原会话")
}

internal data class SyncStatus(val remote: String = "", val checkedAt: Long = 0,
    val indexed: Int = 0, val issue: SyncProblem? = null, val attemptedTurn: String? = null)

internal class SyncHealth {
    private val entries = LinkedHashMap<HistoryKey, SyncStatus>(16, 0.75f, true)
    operator fun get(key: HistoryKey) = entries[key] ?: SyncStatus()
    fun update(key: HistoryKey, change: (SyncStatus) -> SyncStatus) {
        entries[key] = change(get(key))
        if (entries.size > 64) entries.remove(entries.keys.first())
    }
    fun clear(pin: String? = null) { entries.keys.removeAll { pin == null || it.pin == pin } }
    fun claimReconnect(key: HistoryKey, turn: String): Boolean {
        if (get(key).attemptedTurn == turn) return false
        update(key) { it.copy(attemptedTurn = turn) }
        return true
    }
}

// The exported text has a strict allowlist. No hostnames, session identifiers,
// raw exceptions, user-controlled labels, prompts, file paths or message bodies.
internal fun syncReport(pc: Pc, turn: Turn, page: HistoryPage?, status: SyncStatus, bytes: Long,
                        cache: CacheIssue?): String {
    fun String?.versionCode() = this?.takeIf { it.isFingerprint() }?.take(10) ?: "无"
    val checked = if (status.checkedAt > 0) DateFormat.getDateTimeInstance().format(Date(status.checkedAt)) else "尚未核对"
    val awaiting = pc.tasks.count { it.target == turn.target && it.session == turn.session && it.status == "unconfirmed" }
    val missing = page == null || page.degraded || page.source == "tasks" || page.lags(turn)
    return buildString {
        appendLine("Courier " + BuildConfig.VERSION_NAME + " · " + if (pc.live(turn.target)) "在线" else "离线")
        appendLine("会话版本  手机 ${page?.version.versionCode()}  电脑 ${status.remote.versionCode()}")
        appendLine("任务序号  手机 ${pc.sequence}  会话最近更新 ${page?.taskSeq ?: 0}")
        appendLine("最近核对  $checked")
        appendLine("待确认 $awaiting 条 · 已检查 ${status.indexed} 页")
        appendLine("本地记录 ${(page?.rows?.size ?: 0) + (page?.older?.size ?: 0)} 条 · " +
            if (missing) "历史待核对" else if (page?.next?.isNotEmpty() == true) "还有更早记录" else "已读到开头")
        appendLine("本机缓存 ${bytes / 1024} KB · ${cache?.label ?: "无缓存错误"}")
        append("最近异常  ${status.issue?.label ?: "无"}")
    }
}
