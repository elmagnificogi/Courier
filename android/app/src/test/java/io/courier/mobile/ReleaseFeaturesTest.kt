package io.courier.mobile

import org.junit.Assert.*
import org.junit.Test

class ReleaseFeaturesTest {
    @Test fun prioritizesRecentUnreadAndBookmarkedHistory() {
        fun score(last: Boolean = false, unread: Boolean = false, flags: Int = 0, id: String = "idle") =
            historyPriority(last, unread, flags, listOf("new", "often", "other", "often", "often", "older"), id)
        assertTrue(score(last = true) > score(unread = true, flags = 3))
        assertTrue(score(unread = true) > score(flags = PINNED))
        assertTrue(score(flags = PINNED) > score(flags = FAVORITE))
        assertTrue(score(flags = FAVORITE) > score(id = "often"))
        assertTrue(score(id = "often") > score(id = "older"))
        assertTrue(score(id = "older") > score())
    }
    @Test fun relayRequestsAreSeparatedFromTunnelAndHostProofs() {
        val route = RelayRoute("127.0.0.1",443,"01".repeat(16),"ab".repeat(32))
        val challenge = ByteArray(32)
        val proofs = listOf('C','M','U').map { route.proof(challenge, it) }
        assertEquals(3, proofs.map { it.takeLast(32) }.distinct().size)
        assertTrue(runCatching { route.proof(challenge, 'D') }.isFailure)
        assertTrue(runCatching { route.proof(challenge, 'H') }.isFailure)
    }
}
