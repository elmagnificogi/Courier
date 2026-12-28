package io.courier.mobile

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import okhttp3.OkHttpClient
import java.net.Proxy
import java.net.Socket
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.Principal
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.util.concurrent.TimeUnit
import javax.net.ssl.*

private const val alias = "courier.mobile.v1"

// A different client certificate requires a new approval on each computer.
private class PhoneKey : X509ExtendedKeyManager() {
    private val entry: KeyStore.PrivateKeyEntry
    init {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        if (!store.containsAlias(alias)) {
            KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply {
                initialize(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY)
                    .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_NONE, KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_SHA384,
                        KeyProperties.DIGEST_SHA512).build())
                generateKeyPair()
            }
        }
        entry = store.getEntry(alias, null) as KeyStore.PrivateKeyEntry
    }

    override fun getPrivateKey(key: String?) = if (key == alias) entry.privateKey else null
    override fun getCertificateChain(key: String?) = if (key == alias) arrayOf(entry.certificate as X509Certificate) else null
    override fun chooseClientAlias(types: Array<out String>?, issuers: Array<out Principal>?, socket: Socket?) = alias
    override fun chooseEngineClientAlias(types: Array<out String>?, issuers: Array<out Principal>?, engine: SSLEngine?) = alias
    override fun getClientAliases(type: String?, issuers: Array<out Principal>?) = arrayOf(alias)
    override fun chooseServerAlias(type: String?, issuers: Array<out Principal>?, socket: Socket?): String? = null
    override fun getServerAliases(type: String?, issuers: Array<out Principal>?): Array<String>? = null
}

private val key by lazy { PhoneKey() }

internal fun phonePin() = pinOf(key.getCertificateChain(alias)!!.first().encoded)

internal fun pinnedTls(expected: String): Pair<SSLContext, X509TrustManager> {
    val trust = object : X509TrustManager {
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, type: String?) { throw CertificateException() }
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, type: String?) {
            val leaf = chain?.firstOrNull() ?: throw CertificateException()
            leaf.checkValidity()
            if (pinOf(leaf.encoded) != expected) throw CertificateException("证书已更换")
        }
        override fun getAcceptedIssuers() = emptyArray<X509Certificate>()
    }
    val tls = SSLContext.getInstance("TLS").apply { init(arrayOf<KeyManager>(key), arrayOf<TrustManager>(trust), null) }
    return tls to trust
}

fun secureClient(endpoint: Endpoint, relay: RelayRoute? = null): OkHttpClient {
    val (tls, trust) = pinnedTls(endpoint.pin)
    return OkHttpClient.Builder()
        .apply { if (relay != null) socketFactory(RelaySockets(relay)) }
        .sslSocketFactory(tls.socketFactory, trust)
        .hostnameVerifier { host, session ->
            host == (relay?.host ?: endpoint.host) && session.peerCertificates.firstOrNull()?.let { pinOf(it.encoded) } == endpoint.pin
        }
        .proxy(Proxy.NO_PROXY).followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .pingInterval(9, TimeUnit.SECONDS).connectTimeout(4, TimeUnit.SECONDS).build()
}
