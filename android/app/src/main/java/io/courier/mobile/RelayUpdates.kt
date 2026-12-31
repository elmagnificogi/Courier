package io.courier.mobile

import kotlinx.coroutines.*
import org.json.JSONObject
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.net.InetSocketAddress
import java.net.Socket
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

private suspend fun <T> RelayRoute.updateStream(role: Char, read: suspend (DataInputStream, Socket) -> T): T =
    withContext(Dispatchers.IO) {
        Socket().use { socket ->
            socket.soTimeout = 3500
            socket.connect(InetSocketAddress(host, port), 2500)
            val input = DataInputStream(socket.getInputStream().buffered())
            val challenge = ByteArray(32).also { input.readFully(it) }
            socket.getOutputStream().write(proof(challenge, role))
            read(input, socket)
        }
    }

internal suspend fun RelayRoute.releaseIndex(): Release = updateStream('M') { input, socket ->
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
    readRelease(JSONObject(String(bytes, Charsets.UTF_8))).also { check(it.apkHash != null && it.desktop) }
}

internal suspend fun RelayRoute.receiveApk(partial: File, hash: String, progress: suspend (String) -> Unit) =
    updateStream(if (partial.length() > 0) 'P' else 'U') { input, socket ->
        val offset = partial.length()
        val expected = if (offset > 0) {
            val request = DataOutputStream(socket.getOutputStream())
            request.write(hash.bytesFromHex())
            request.writeLong(offset)
            val remaining = input.readLong()
            check(remaining in 1..(MAX_APK - offset))
            offset + remaining
        } else null
        val buffer = ByteArray(65536)
        var size = offset
        var last = 0L
        val start = System.nanoTime()
        java.io.FileOutputStream(partial, offset > 0).use { output ->
            while (true) {
                currentCoroutineContext().ensureActive()
                check(System.nanoTime() - start < 120_000_000_000L)
                val n = input.read(buffer)
                if (n < 0) break
                if (size == offset) socket.soTimeout = 8000
                size += n
                check(size <= MAX_APK && (expected == null || size <= expected))
                output.write(buffer, 0, n)
                val now = System.nanoTime()
                if (now - last >= 250_000_000L) {
                    progress("中转下载 · " + fileSizeLabel(size))
                    last = now
                }
            }
        }
        check(size > offset && (expected == null || size == expected))
        partial.verifyApkHash(hash)
    }
