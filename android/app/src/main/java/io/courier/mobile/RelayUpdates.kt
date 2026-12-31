package io.courier.mobile

import kotlinx.coroutines.*
import org.json.JSONObject
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.IOException
import java.io.EOFException
import java.net.InetSocketAddress
import java.net.Socket
import java.nio.file.Files
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

private suspend fun <T> RelayRoute.updateStream(role: Char, read: suspend (DataInputStream, Socket) -> T): T =
    withContext(Dispatchers.IO) {
        Socket().use { socket ->
            val abort = launch(start = CoroutineStart.UNDISPATCHED) {
                try { awaitCancellation() }
                finally { if (!this@withContext.isActive) socket.close() }
            }
            try {
                socket.soTimeout = 3500
                socket.connect(InetSocketAddress(host, port), 2500)
                val input = DataInputStream(socket.getInputStream().buffered())
                val challenge = ByteArray(32).also { input.readFully(it) }
                socket.getOutputStream().write(proof(challenge, role))
                read(input, socket)
            } catch (e: IOException) {
                ensureActive()
                throw e
            } finally { abort.cancel() }
        }
    }

private suspend fun RelayRoute.releaseManifest(): JSONObject = updateStream('M') { input, socket ->
    val challenge = ByteArray(32).also { SecureRandom().nextBytes(it) }
    socket.getOutputStream().write(challenge)
    val n = input.readInt()
    check(n in 1..4096)
    val bytes = ByteArray(n).also { input.readFully(it) }
    val received = ByteArray(32).also { input.readFully(it) }
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(phoneKey.bytesFromHex(), "HmacSHA256"))
    mac.update("Courier release v1".toByteArray())
    mac.update(challenge)
    check(MessageDigest.isEqual(received, mac.doFinal(bytes)))
    JSONObject(String(bytes, Charsets.UTF_8))
}

internal suspend fun RelayRoute.releaseIndex(): Release =
    readRelease(releaseManifest()).also { check(it.apkHash != null && it.desktop) }

// A legacy relay can only stream its latest APK from byte zero. Never append
// that response to a partial file, or replace a longer prefix on a failed retry.
private suspend fun RelayRoute.legacyApk(partial: File, hash: String, progress: suspend (String) -> Unit) {
    val manifest = releaseManifest()
    val release = readRelease(manifest)
    check(release.apkHash == hash && release.desktop) { "中转还没有同步目标版本。" }
    val asset = manifest.getJSONArray("assets").mapRows { it }
        .single { it.optString("name") == "Courier-Android-v${release.version}.apk" }
    val size = asset.getLong("size")
    check(size in 1..MAX_APK)
    val fresh = File(partial.parentFile, partial.name + ".incoming")
    fresh.delete()
    try {
        progress("中转不支持续传，正在重新下载…")
        updateStream('U') { input, socket ->
            socket.soTimeout = 8000
            copyApk(input, fresh, 0, size, progress)
        }
        fresh.verifyApkHash(hash)
        Files.move(fresh.toPath(), partial.toPath(), REPLACE_EXISTING)
    } finally {
        if (fresh.length() > partial.length() && fresh.length() < size) {
            runCatching { Files.move(fresh.toPath(), partial.toPath(), REPLACE_EXISTING) }
        }
        fresh.delete()
    }
}

internal suspend fun RelayRoute.receiveApk(partial: File, hash: String, progress: suspend (String) -> Unit) {
    // P also accepts offset zero. The digest pins the requested release even
    // when the mirror changes versions between checking and downloading.
    repeat(2) { attempt ->
        val offset = partial.length()
        var accepted = false
        try {
            updateStream('P') { input, socket ->
                val request = DataOutputStream(socket.getOutputStream())
                request.write(hash.bytesFromHex())
                request.writeLong(offset)
                val remaining = input.readLong()
                check(remaining in 1..(MAX_APK - offset))
                accepted = true
                socket.soTimeout = 8000
                copyApk(input, partial, offset, offset + remaining, progress)
            }
            partial.verifyApkHash(hash)
            return
        } catch (e: IOException) {
            currentCoroutineContext().ensureActive()
            if (!accepted) return legacyApk(partial, hash, progress)
            if (attempt != 0) throw e
            progress("中转连接中断，正在续传…")
        }
    }
}

private suspend fun copyApk(input: DataInputStream, file: File, offset: Long, expected: Long,
    progress: suspend (String) -> Unit) {
    val buffer = ByteArray(65536)
    var size = offset
    var last = 0L
    val start = System.nanoTime()
    java.io.FileOutputStream(file, offset > 0).use { output ->
        while (size < expected) {
            currentCoroutineContext().ensureActive()
            if (System.nanoTime() - start > 120_000_000_000L) throw IOException("中转下载超时。")
            val n = input.read(buffer, 0, minOf(buffer.size.toLong(), expected - size).toInt())
            if (n < 0) throw EOFException("中转下载中断。")
            output.write(buffer, 0, n)
            size += n
            val now = System.nanoTime()
            if (now - last >= 250_000_000L) {
                progress("中转下载 · " + fileSizeLabel(size) + " / " + fileSizeLabel(expected))
                last = now
            }
        }
    }
}
