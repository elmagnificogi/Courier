package io.courier.mobile

import org.junit.Assert.*
import org.junit.Test

class RoutesTest {
    private val relay = RelayRoute("192.0.2.10",443,"c".repeat(32),"d".repeat(64))
    private val old = Endpoint("10.0.0.3",8790,"a".repeat(64),"work")
    private val ready = obj("type" to "ready", "v" to 1,"name" to "work","pin" to old.pin)
    private val paths = obj("host" to "", "port" to 0, "relay" to relay.saved())

    @Test fun oldPairingLearnsRelayOverPinnedConnection() {
        val current = Pc(old).update(ready)
        assertEquals(old,current.endpoint)
        val both = current.update(ready.put("routes",paths)).endpoint
        assertEquals(old.host,both.host)
        assertEquals(old.pin,both.pin)
        assertEquals(both,Endpoint.parse(both.saved()))
        assertEquals(listOf(false,true),both.paths(RouteMode.AUTO))
        assertEquals(listOf(true),both.paths(RouteMode.RELAY))
        assertEquals(listOf(false),both.paths(RouteMode.DIRECT))
        assertFalse(both.toString().contains(relay.phoneKey))
        assertTrue(runCatching { current.update(ready.put("pin","e".repeat(64))) }.isFailure)
    }

    @Test fun relayOnlyQrLearnsDirectPathAndHandlesRemoval() {
        val qr=old.copy(host="",relay=relay).saved().put("token","0".repeat(64)).put("v",1)
        val ep = Endpoint.pairing(qr.toString()).first
        assertEquals(listOf(true),ep.paths(RouteMode.AUTO))
        assertTrue(ep.paths(RouteMode.DIRECT).isEmpty())
        val direct=ep.withRoutes(obj("host" to old.host,"port" to old.port))
        assertEquals(old,direct)
        assertTrue(runCatching { Endpoint.parse(old.copy(host="").saved()) }.isFailure)
        assertTrue(runCatching { RelayRoute.parse(relay.saved().put("phoneKey","bad")) }.isFailure)
        assertTrue(runCatching { RelayRoute.parse(relay.saved().put("host","127.0.0.1")) }.isFailure)
    }

    @Test fun admissionIsBoundToTheCurrentChallenge() {
        val proof=relay.proof(ByteArray(32))
        assertEquals(49,proof.size)
        assertEquals('C'.code.toByte(),proof.first())
        assertFalse(proof.contentEquals(relay.proof(ByteArray(32){1})))
        assertFalse(proof.contentEquals(relay.copy(route="f".repeat(32)).proof(ByteArray(32))))
    }
}
