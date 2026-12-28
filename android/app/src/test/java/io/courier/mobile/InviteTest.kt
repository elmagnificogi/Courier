package io.courier.mobile

import org.junit.Assert.*
import org.junit.Test

class InviteTest {
    private val pin = "a".repeat(64)
    private val owner = "b".repeat(64)
    private val pc = "c".repeat(64)
    private val setup = "courier://server/192.0.2.10:443/$pin"
    private val server = InviteServer.parse(setup)

    @Test fun strictServerLinkAndSharedComparisonCode() {
        assertEquals(setup, server.setup)
        assertEquals("37875460", comparisonCode(pin, owner, pc))
        for (invalid in listOf(setup.replace("server", "join"), setup.replace("443","0"),
            setup.replace("192.0.2.10","127.0.0.1"), "$setup?extra=true", "$setup/$owner")) {
            assertTrue(runCatching { InviteServer.parse(invalid) }.isFailure)
        }
    }

    @Test fun pendingDoesNotGrantAccessOrExposeKeys() {
        val pending = PendingInvite(server, pin, owner, 1L)
        assertFalse(pending.link.contains(owner))
        assertFalse(pending.toString().contains(pin))
        val msg = obj("status" to "ready", "pc" to pc, "name" to "工作电脑",
            "route" to "d".repeat(32), "phoneKey" to "e".repeat(64))
        assertTrue(runCatching { pending.endpoint(msg) }.isFailure)
        val endpoint = pending.endpoint(msg.put("status", "approved"))
        assertEquals(pc, endpoint.pin)
        assertEquals(listOf(true), endpoint.paths(RouteMode.AUTO))
        assertEquals(endpoint, Endpoint.parse(endpoint.saved()))
        assertTrue(runCatching { pending.endpoint(msg.put("pc", owner)) }.isFailure)
    }
}
