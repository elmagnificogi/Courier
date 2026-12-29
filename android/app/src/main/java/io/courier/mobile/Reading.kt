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

internal class Reading(val scroll: ScrollState, app: CourierApp, key: String, restore: Boolean) {
    private val prefs = app.getSharedPreferences("sessions", Context.MODE_PRIVATE)
    private val rowKey = "$key.read"
    private val offsetKey = "$key.offset"
    var restoreId by mutableStateOf(if (restore) prefs.getString(rowKey, null) else null)
    var viewport = 0
    val points = mutableStateMapOf<String, Int>()
    var collapse by mutableStateOf(false)
    var earlier by mutableIntStateOf(0)
    var font by mutableIntStateOf(prefs.getInt("font",16).coerceIn(12,24))

    fun resize(delta: Int) {
        font = (font + delta).coerceIn(12,24)
        prefs.edit().putInt("font",font).apply()
    }
    fun save() {
        if (restoreId != null || scroll.maxValue == Int.MAX_VALUE) return
        val at = scroll.value
        val row = points.filterValues { it <= at+5 }.maxByOrNull { it.value }
            ?: points.minByOrNull { it.value } ?: return
        if (at >= scroll.maxValue - 5) prefs.edit().remove(rowKey).remove(offsetKey).apply()
        else prefs.edit().putString(rowKey,row.key).putInt(offsetKey,at-row.value).apply()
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
