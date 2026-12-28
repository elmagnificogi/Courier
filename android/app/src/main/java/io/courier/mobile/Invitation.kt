package io.courier.mobile

import android.os.SystemClock
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.DataInputStream
import java.net.InetSocketAddress
import java.net.Socket
import javax.net.ssl.SSLSocket

internal data class InviteServer(val host: String, val port: Int, val pin: String) {
    val setup get() = "courier://server/$host:$port/$pin"
    companion object {
        fun parse(input: String): InviteServer {
            val match = Regex("courier://server/([0-9.]{7,15}):([1-9][0-9]{0,4})/([a-f0-9]{64})").matchEntire(input.trim())
            requireNotNull(match)
            val (host, port, pin) = match.destructured
            require(validHost(host) && !host.startsWith("169.254.") && port.toInt() in 1..65535)
            return InviteServer(host, port.toInt(), pin)
        }
    }

    suspend fun call(op: String, token: String = "", pc: String = "") = withContext(Dispatchers.IO) {
        val tls = pinnedTls(pin).first
        Socket().use { raw ->
            raw.connect(InetSocketAddress(host, port), 5000)
            raw.soTimeout = 8500
            DataInputStream(raw.getInputStream()).readFully(ByteArray(32))
            raw.getOutputStream().write(ByteArray(49).apply { this[0] = 'I'.code.toByte() })
            (tls.socketFactory.createSocket(raw,"invite.courier.local",port,true) as SSLSocket).use { socket ->
                socket.soTimeout = 8500
                socket.startHandshake()
                val json = obj("op" to op, "token" to token, "pc" to pc, "host" to host, "port" to port)
                socket.outputStream.write((json.toString() + "\n").toByteArray())
                val stream = socket.inputStream.buffered()
                val buf = ByteArray(4096)
                var size = 0
                while (true) {
                    val ch = stream.read()
                    if (ch == 10) break
                    require(ch >= 0 && size < buf.size)
                    buf[size++] = ch.toByte()
                }
                JSONObject(String(buf,0,size,Charsets.UTF_8))
            }
        }
    }
}

internal fun comparisonCode(token: String, owner: String, pc: String): String {
    val digest = pinOf("courier-invite-v1|$token|$owner|$pc".toByteArray())
    return (digest.take(8).toLong(16) % 100000000).toString().padStart(8, '0')
}

// Keep the invitation token in memory, out of backups, saved state and logs.
internal class PendingInvite(val server: InviteServer, val token: String, val owner: String, val expires: Long) {
    init { require(token.isFingerprint() && owner.isFingerprint()) }
    val link get() = "courier://join/" + server.host + ":" + server.port + "/" + server.pin + "/" + token
    fun remaining() = ((expires - SystemClock.elapsedRealtime() + 999) / 1000).coerceAtLeast(0)
    fun endpoint(msg: JSONObject): Endpoint {
        val pc = msg.getString("pc")
        require(pc.isFingerprint() && pc != owner && msg.getString("status") == "approved")
        val route = RelayRoute.parse(obj("host" to server.host, "port" to server.port,
            "route" to msg.getString("route"), "phoneKey" to msg.getString("phoneKey")))
        return Endpoint("", 8790, pc, msg.getString("name").take(50), route)
    }
}
