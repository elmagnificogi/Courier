package io.courier.mobile

import android.graphics.BitmapFactory
import android.util.Base64
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.layout.*
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import java.util.UUID

internal fun Task.imageArtifacts() = artifacts.filter {
    it.size in 1L..(16L * 1024 * 1024) && it.name.substringAfterLast('.', "").lowercase() in
        setOf("png", "jpg", "jpeg", "webp", "gif")
}.map { it.key }

private val slots = Semaphore(2)
internal val thumbnails = object : LruCache<String, ImageBitmap>(12 * 1024 * 1024) {
    override fun sizeOf(key: String, value: ImageBitmap) = value.width * value.height * 4
}

private suspend fun CourierApp.loadPicture(pin: String, key: String, detail: Boolean): ImageBitmap = slots.withPermit {
    val cacheKey = "$pin/$key"
    if (!detail) thumbnails.get(cacheKey)?.let { return@withPermit it }
    val reply = request(pin, obj("type" to "file", "id" to UUID.randomUUID().toString(),
        "op" to "preview", "key" to key, "detail" to detail))
    val image = withContext(Dispatchers.Default) {
        val data = reply.getString("data")
        require(data.length <= 1_400_000)
        val bytes = Base64.decode(data, Base64.DEFAULT)
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        val side = if (detail) 2048 else 640
        require(bounds.outWidth in 1..side && bounds.outHeight in 1..side)
        checkNotNull(BitmapFactory.decodeByteArray(bytes, 0, bytes.size)).asImageBitmap()
    }
    if (!detail && pin in pcs) thumbnails.put(cacheKey, image)
    image
}

@Composable
internal fun ReplyImages(app: CourierApp, pc: Pc, keys: List<String>) {
    if (keys.isEmpty() || pc.online && "imagePreview" !in pc.features) return
    val pin = pc.endpoint.pin
    var selected by remember(pin) { mutableStateOf<String?>(null) }
    Column(Modifier.fillMaxWidth().padding(top = 6.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        for (pair in keys.chunked(2)) Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for (id in pair) key(pin, id) {
                var visible by remember { mutableStateOf(false) }
                val frame = if (keys.size == 1) Modifier.height(248.dp) else Modifier.aspectRatio(1f)
                Box(Modifier.weight(1f).then(frame)
                    .clip(rounded).onGloballyPositioned { visible = !it.boundsInWindow().isEmpty }) {
                    if (visible) Picture(app, pc, id, false) { selected = id }
                }
            }
            if (pair.size == 1 && keys.size > 1) Spacer(Modifier.weight(1f))
        }
    }
    selected?.takeIf { it in keys }?.let { id ->
        Dialog({ selected = null }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
            Box(Modifier.fillMaxSize().background(Color.Black)) {
                Picture(app, pc, id, true) { selected = null }
                TextButton({ selected = null }, Modifier.align(Alignment.TopEnd).statusBarsPadding()
                    .background(Color.Black.copy(alpha = .6f), rounded)) { Text("关闭", color = Color.White) }
            }
        }
    }
}

@Composable
private fun Picture(app: CourierApp, pc: Pc, id: String, detail: Boolean, open: () -> Unit) {
    val pin = pc.endpoint.pin
    var image by remember(pin, id) { mutableStateOf(thumbnails.get("$pin/$id")) }
    var loaded by remember(pin, id) { mutableStateOf(!detail && image != null) }
    var failed by remember { mutableStateOf(false) }
    var retry by remember { mutableIntStateOf(0) }
    LaunchedEffect(pin, id, pc.online, retry) {
        if (!pc.online || loaded) return@LaunchedEffect
        failed = false
        try {
            image = app.loadPicture(pin, id, detail)
            loaded = true
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            failed = true
        }
    }
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        image?.let { bitmap ->
            var zoom by remember { mutableFloatStateOf(1f) }
            var offset by remember { mutableStateOf(Offset.Zero) }
            val action = if (!detail) Modifier.clickable(onClickLabel = "查看大图", onClick = open)
            else Modifier.pointerInput(id) {
                detectTransformGestures { center, pan, scale, _ ->
                    val next = (zoom * scale).coerceIn(1f, 6f)
                    val half = Offset(size.width / 2f, size.height / 2f)
                    val shifted = offset + pan + (center - half - offset) * (1f - next / zoom)
                    val limit = half * (next - 1f)
                    offset = Offset(shifted.x.coerceIn(-limit.x, limit.x), shifted.y.coerceIn(-limit.y, limit.y))
                    zoom = next
                }
            }.graphicsLayer {
                scaleX = zoom
                scaleY = zoom
                translationX = offset.x
                translationY = offset.y
            }
            Image(bitmap, "回复图片", Modifier.fillMaxSize().then(action))
        }
        if (!loaded) when {
            !pc.online -> if (image == null) Text("连接电脑后加载图片", color = if (detail) Color.White else pine)
            failed -> TextButton({ retry++ }, Modifier.background(Color.White, rounded)) { Text("加载失败，点按重试") }
            else -> CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
        }
    }
}
