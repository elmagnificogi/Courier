package io.courier.mobile

import kotlin.random.Random

private val retrySeconds = longArrayOf(1, 2, 4, 8, 15, 30, 60, 120, 300)

// One schedule per computer. A direct + relay race counts as a single attempt.
internal class ReconnectBackoff(
    private val now: () -> Long,
    private val jitter: () -> Long = { Random.nextLong(150) },
    initiallyPaused: Boolean = false
) {
    var paused = initiallyPaused
        private set
    private var step = 0
    private var nextAttempt = 0L
    private var onlineSince: Long? = null

    fun remainingMs() = (nextAttempt - now()).coerceAtLeast(0L)

    // No deadline after the final attempt. A failed manual try stays paused.
    fun failed(): Long? {
        if (paused) return null
        val time = now()
        // A connection that repeatedly drops just after "ready" must also slow down.
        onlineSince?.let { if (time - it >= 30_000L) step = 0 }
        onlineSince = null
        if (step == retrySeconds.size) {
            paused = true
            nextAttempt = 0L
            return null
        }
        val delay = (retrySeconds[step++] * 1000 + jitter()).coerceAtMost(retrySeconds.last() * 1000)
        nextAttempt = time + delay
        return delay
    }

    fun connected() {
        if (paused) {
            paused = false
            step = 0
        }
        nextAttempt = 0L
        onlineSince = now()
    }

    // A new network gets one immediate try without restarting the fast retry sequence.
    fun networkChanged() {
        nextAttempt = 0L
    }

    fun manualRetry() {
        // Only a successful handshake lifts an existing pause.
        step = 0
        nextAttempt = 0L
        onlineSince = null
    }
}
