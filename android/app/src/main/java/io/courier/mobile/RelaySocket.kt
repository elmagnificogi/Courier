package io.courier.mobile

import java.io.DataInputStream
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketAddress
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import javax.net.SocketFactory

internal fun String.bytesFromHex() = chunked(2).map { it.toInt(16).toByte() }.toByteArray()

fun RelayRoute.proof(nonce: ByteArray, role: Char = 'C'): ByteArray {
    require(role == 'C' || role == 'M' || role == 'U' || role == 'P')
    require(nonce.size == 32)
    val header = byteArrayOf(role.code.toByte()) + route.bytesFromHex()
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(phoneKey.bytesFromHex(), "HmacSHA256"))
    mac.update(header)
    return header + mac.doFinal(nonce)
}

// The broker only admits the connection. OkHttp then performs the usual
// certificate-pinned mutual TLS handshake with the paired PC on this socket.
class RelaySockets(private val relay: RelayRoute) : SocketFactory() {
    override fun createSocket(): Socket = object : Socket() {
        override fun connect(endpoint: SocketAddress, timeout: Int) {
            try {
                super.connect(InetSocketAddress(relay.host,relay.port),timeout)
                soTimeout = 6000
                val input = DataInputStream(getInputStream())
                val nonce = ByteArray(32)
                input.readFully(nonce)
                getOutputStream().write(relay.proof(nonce))
                if (input.read() != 'S'.code) throw IOException("中转暂时无法接通电脑。")
                soTimeout = 0
            } catch (e: Exception) {
                close()
                throw IOException("中转连接失败",e)
            }
        }
    }
    override fun createSocket(host: String, port: Int): Socket = createSocket().apply { connect(InetSocketAddress(host,port),4000) }
    override fun createSocket(host: InetAddress, port: Int): Socket = createSocket(host.hostAddress!!,port)
    override fun createSocket(host: String, port: Int, local: InetAddress, localPort: Int): Socket =
        createSocket().apply { bind(InetSocketAddress(local,localPort)); connect(InetSocketAddress(host,port),4000) }
    override fun createSocket(host: InetAddress, port: Int, local: InetAddress, localPort: Int): Socket =
        createSocket(host.hostAddress!!,port,local,localPort)
}
