package io.courier.mobile

import kotlinx.coroutines.*
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.security.MessageDigest
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

class RelayDownloadTest {
    private val bytes = ByteArray(190000) { it.toByte() }
    private val hash = MessageDigest.getInstance("SHA-256").apply { update(bytes) }.hexDigest()

    private suspend fun serve(roles: String, expected: String = hash, truncated: Boolean = false,
        client: suspend (RelayRoute, File) -> Unit) = coroutineScope {
        val file = File.createTempFile("courier-relay-test", ".part")
        val server = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1")).apply { soTimeout = 4500 }
        val route = RelayRoute("127.0.0.1", server.localPort, "ab".repeat(16), "cd".repeat(32))
        val worker = async(Dispatchers.IO) {
            roles.forEachIndexed { index, role ->
                server.accept().use { socket ->
                    socket.soTimeout = 4000
                    val input = DataInputStream(socket.getInputStream())
                    val output = DataOutputStream(socket.getOutputStream())
                    val nonce = ByteArray(32) { index.toByte() }
                    output.write(nonce)
                    assertArrayEquals(route.proof(nonce, role), ByteArray(49).also { input.readFully(it) })
                    when (role) {
                        'P' -> {
                            assertArrayEquals(hash.bytesFromHex(), ByteArray(32).also { input.readFully(it) })
                            val offset = input.readLong().toInt()
                            if (roles == "PP") {
                                assertEquals(if (index == 0) 0 else 47001, offset)
                                output.writeLong((bytes.size - offset).toLong())
                                output.write(bytes, offset, if (index == 0) 47001 else bytes.size - offset)
                            }
                            // Legacy relays close the connection without a length.
                        }
                        'M' -> {
                            val challenge = ByteArray(32).also { input.readFully(it) }
                            val entries = JSONArray().put(obj("name" to "Courier-Android-v1.0.2.apk",
                                "size" to bytes.size, "digest" to "sha256:$expected"))
                                .put(obj("name" to "Courier-Desktop-v1.0.2.zip", "digest" to "sha256:$hash"))
                            val raw = obj("tag_name" to "v1.0.2", "assets" to entries).toString().toByteArray()
                            val mac = Mac.getInstance("HmacSHA256")
                            mac.init(SecretKeySpec(route.phoneKey.bytesFromHex(), "HmacSHA256"))
                            mac.update("Courier release v1".toByteArray())
                            mac.update(challenge)
                            output.writeInt(raw.size)
                            output.write(raw)
                            output.write(mac.doFinal(raw))
                        }
                        'U' -> output.write(bytes, 0, if (truncated) 511 else bytes.size)
                    }
                }
            }
        }
        try {
            client(route, file)
            worker.await()
            assertFalse(File(file.parentFile, file.name + ".incoming").exists())
        } finally {
            server.close()
            file.delete()
        }
    }

    @Test fun interruptedApkReopensAtTheExactPersistedOffset() = runBlocking {
        serve("PP") { route, file ->
            route.receiveApk(file, hash) {}
            assertArrayEquals(bytes, file.readBytes())
        }
    }

    @Test fun legacyMirrorRestartsOnlyTheMatchingApk() = runBlocking {
        serve("PMU") { route, file ->
            file.writeBytes(bytes.copyOf(1234))
            route.receiveApk(file, hash) {}
            assertArrayEquals(bytes, file.readBytes())
        }
    }

    @Test fun olderManifestOrShorterRetryPreservesPartial() = runBlocking {
        for (stale in listOf(true, false)) {
            serve(if (stale) "PM" else "PMU", if (stale) "ab".repeat(32) else hash, true) { route, file ->
                val prefix = bytes.copyOf(2500)
                file.writeBytes(prefix)
                assertTrue(runCatching { route.receiveApk(file, hash) {} }.isFailure)
                assertArrayEquals(prefix, file.readBytes())
            }
        }
    }
}
