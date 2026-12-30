package io.courier.mobile

import org.junit.Assert.*
import org.junit.Test

class ReconnectBackoffTest {
    private var time = 10_000L
    private val backoff = ReconnectBackoff({ time }, { 0L })

    @Test fun tenthFailurePausesOnlyThatComputer() {
        val other = ReconnectBackoff({ time }, { 0L })
        for (seconds in listOf(1, 2, 4, 8, 15, 30, 60, 120, 300)) {
            val delay = seconds * 1000L
            assertEquals(delay, backoff.failed())
            assertFalse(backoff.paused)
            assertEquals(delay, backoff.remainingMs())
            assertEquals(0L, other.remainingMs())
            time += delay
        }
        assertNull(backoff.failed())
        assertTrue(backoff.paused)
        assertEquals(0L, backoff.remainingMs())
        time += 86_400_000L
        backoff.networkChanged()
        assertTrue(backoff.paused)
        assertNull(backoff.failed())
        assertFalse(other.paused)
        assertEquals(1000L, other.failed())
    }

    @Test fun restoredPauseSurvivesManualFailureUntilSuccessfulHandshake() {
        val restored = ReconnectBackoff({ time }, { 0L }, initiallyPaused = true)
        assertTrue(restored.paused)
        restored.networkChanged()
        assertTrue(restored.paused)
        restored.manualRetry()
        assertNull(restored.failed())
        assertTrue(restored.paused)
        restored.manualRetry()
        restored.connected()
        assertFalse(restored.paused)
        assertEquals(1000L, restored.failed())
    }

    @Test fun repeatedResumesDoNotMoveDeadlineOrClearFailureCount() {
        repeat(6) { time += backoff.failed()!! }
        assertEquals(60_000L, backoff.failed())
        time += 10_000L
        repeat(10) { assertEquals(50_000L, backoff.remainingMs()) }
        time += 55_000L
        assertEquals(0L, backoff.remainingMs())
        assertEquals(120_000L, backoff.failed())
    }

    @Test fun networkChangeAllowsOneAttemptAndManualReconnectStartsOver() {
        repeat(7) { time += backoff.failed()!! }
        assertEquals(120_000L, backoff.failed())
        backoff.networkChanged()
        assertEquals(0L, backoff.remainingMs())
        assertEquals(300_000L, backoff.failed())
        backoff.manualRetry()
        assertEquals(0L, backoff.remainingMs())
        assertEquals(1000L, backoff.failed())
    }

    @Test fun onlyStableConnectionsReturnToFastRetries() {
        repeat(5) { time += backoff.failed()!! }
        backoff.connected()
        time += 29_999L
        assertEquals(30_000L, backoff.failed())
        time += 30_000L
        backoff.connected()
        time += 30_000L
        assertEquals(1000L, backoff.failed())
    }

    @Test fun jitterNeverExceedsFiveMinutes() {
        val schedule = ReconnectBackoff({ time }, { 149L })
        assertEquals(1149L, schedule.failed())
        repeat(7) { time += schedule.failed()!! }
        assertEquals(300_000L, schedule.failed())
        assertNull(schedule.failed())
    }

    @Test fun flappingUntilLastAttemptPausesUnlessConnectionStabilizes() {
        for (stable in listOf(false, true)) {
            val schedule = ReconnectBackoff({ time }, { 0L })
            repeat(9) {
                time += schedule.failed()!!
                schedule.connected()
                time += 1000L
            }
            if (stable) time += 30_000L
            assertEquals(if (stable) 1000L else null, schedule.failed())
            assertEquals(!stable, schedule.paused)
        }
    }
}
