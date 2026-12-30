package io.courier.mobile

import android.content.Context
import androidx.compose.foundation.ScrollState
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import kotlin.math.roundToInt

internal fun readingTarget(points: Collection<Int>, position: Int, forward: Boolean) =
    if (forward) points.filter { it > position + 5 }.minOrNull() else points.filter { it < position - 5 }.maxOrNull()

internal class Reading(val scroll: ScrollState, private val app: CourierApp, private val key: String,
                       restore: Boolean, firstUnread: String? = null) {
    private val prefs = app.getSharedPreferences("sessions", Context.MODE_PRIVATE)
    private val rowKey = "$key.read"
    private val offsetKey = "$key.offset"
    var restoreId by mutableStateOf(if (restore) prefs.getString(rowKey, null) ?: firstUnread else null)
    var viewport = 0
    val points = mutableStateMapOf<String, Int>()
    var collapse by mutableStateOf(false)
    var earlier by mutableIntStateOf(0)

    fun save() {
        if (restoreId != null || scroll.maxValue == Int.MAX_VALUE) return
        val at = scroll.value
        val row = points.filterValues { it <= at+5 }.maxByOrNull { it.value }
            ?: points.minByOrNull { it.value } ?: return
        val bottom = at >= scroll.maxValue - 5
        val anchor = if (bottom) "" else row.key
        val offset = if (bottom) 0 else at - row.value
        if (anchor == prefs.getString(rowKey, null).orEmpty() && offset == prefs.getInt(offsetKey, 0)) return
        val pin = key.substringBefore('.')
        if (pin !in app.pcs || anchor.length > 256 || offset !in -10000000..10000000) return
        val stamp = maxOf(System.currentTimeMillis(), prefs.getLong("$key.stamp", 0) + 1)
        val edit = prefs.edit().putLong("$key.stamp", stamp)
        if (bottom) edit.remove(rowKey).remove(offsetKey)
        else edit.putString(rowKey, anchor).putInt(offsetKey, offset)
        edit.apply()
        app.sendPositions(pin, listOf(ReadingPosition(key.substringAfter('.'), anchor, offset, stamp)))
    }
    suspend fun move(forward: Boolean) {
        restoreId = null
        val dest = readingTarget(points.values,scroll.value,forward)
        if (dest == null && !forward) earlier++
        scroll.scrollTo((dest ?: if (forward) scroll.maxValue else 0).coerceAtLeast(0))
    }
    suspend fun restore(position: Int) {
        scroll.scrollTo((position + prefs.getInt(offsetKey,0)).coerceAtLeast(0))
        restoreId = null
    }
}

internal val LocalReading = staticCompositionLocalOf<Reading?> { null }

@Composable
internal fun Modifier.readingMark(id: String): Modifier {
    val state = LocalReading.current ?: return this
    if (id.isBlank()) return this
    DisposableEffect(state,id) { onDispose { state.points.remove(id) } }
    return onGloballyPositioned {
        state.points[id] = it.positionInRoot().y.roundToInt() - state.viewport + state.scroll.value
    }
}
