package io.courier.mobile

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test

class UsageCacheTest {
    private val target = "codex:local"
    private var now = 1_000_000L
    private fun weekly(percent: Int) = obj("bucket" to "primary", "minutes" to 10080, "remaining" to percent)
    private fun reply(target: String, vararg rows: Any) = obj("type" to "usageResult",
        "target" to target, "rows" to JSONArray(rows.toList()))

    @Test fun firstFrameAndRepeatedVisitsShareOneRead() = runBlocking {
        var reads = 0
        val cache = UsageCache(this, { now }) { _, msg ->
            assertEquals("usage", msg.getString("type"))
            assertTrue(msg.getString("id").isNotBlank())
            reply(msg.getString("target"), weekly(70 - ++reads))
        }
        assertTrue(cache.peek("a", target).rows.isEmpty())
        val first = cache.refresh("a", target)!!
        assertSame(first, cache.refresh("a", target))
        first.join()
        assertEquals(300_000L, cache.peek("a", target).refreshIn)
        now += 60_000
        assertNull(cache.refresh("a", target))
        now += 235_000
        assertEquals("69%", cache.peek("a", target).rows.single().percent)
        assertEquals(5_000L, cache.peek("a", target).refreshIn)
        assertNull(cache.refresh("a", target))
        assertEquals(1, reads)
        now += 5_000
        val refresh = cache.refresh("a", target)!!
        assertSame(refresh, cache.refresh("a", target))
        assertEquals("69%", cache.peek("a", target).rows.single().percent)
        refresh.join()
        assertEquals(300_000L, cache.peek("a", target).refreshIn)
        assertEquals("68%", cache.peek("a", target).rows.single().percent)
        cache.refresh("a", target, force = true)!!.join()
        assertEquals("67%", cache.peek("a", target).rows.single().percent)
    }

    @Test fun expiredWindowIsRemovedEvenDuringSlowRefresh() = runBlocking {
        val reset = now + 5000
        val cache = UsageCache(this, { now }) { _, _ ->
            reply(target, weekly(64), obj("bucket" to "secondary", "remaining" to 3,
                "minutes" to 300, "resetsAt" to reset))
        }
        cache.refresh("a", target)!!.join()
        val initial = cache.peek("a", target)
        assertEquals(5000L, initial.refreshIn)
        assertEquals(5000L, initial.expiresIn)
        val refresh = cache.refresh("a", target, force = true)!!
        now = reset
        assertEquals(listOf("每周"), cache.peek("a", target).rows.map { it.label })
        assertEquals(0L, cache.peek("a", target).refreshIn)
        refresh.join()
        now += 600_000
        assertTrue(cache.peek("a", target).rows.isEmpty())
    }

    @Test fun separateComputersAndClientsAndClear() = runBlocking {
        val cache = UsageCache(this, { now }) { pin, msg ->
            val client = msg.getString("target")
            reply(client, weekly(if (pin == "b") 30 else if (client == target) 20 else 10))
        }
        cache.refresh("a", target)!!.join()
        cache.refresh("a", "cursor:1")!!.join()
        cache.refresh("b", target)!!.join()
        assertEquals("20%", cache.peek("a", target).rows.single().percent)
        assertEquals("10%", cache.peek("a", "cursor:1").rows.single().percent)
        assertTrue(cache.peek("a", "cursor:2").rows.isEmpty())
        cache.clear("a")
        assertTrue(cache.peek("a", target).rows.isEmpty())
        assertTrue(cache.peek("a", "cursor:1").rows.isEmpty())
        assertEquals("30%", cache.peek("b", target).rows.single().percent)
        cache.clear()
        assertTrue(cache.peek("b", target).rows.isEmpty())
    }

    @Test fun reconnectRevalidatesAndUnpairCancelsSlowRead() = runBlocking {
        val started = CompletableDeferred<Unit>()
        val finish = CompletableDeferred<Unit>()
        var reads = 0
        val cache = UsageCache(this, { now }) { _, _ ->
            if (++reads == 2) {
                started.complete(Unit)
                finish.await()
            }
            reply(target, weekly(40 + reads))
        }
        cache.refresh("a", target)!!.join()
        cache.disconnect("a")
        val slow = cache.refresh("a", target)!!
        started.await()
        assertSame(slow, cache.refresh("a", target, force = true))
        assertEquals("41%", cache.peek("a", target).rows.single().percent)
        cache.clear("a")
        val replacement = cache.refresh("a", target)!!
        finish.complete(Unit)
        slow.join()
        replacement.join()
        assertTrue(slow.isCancelled)
        assertEquals("43%", cache.peek("a", target).rows.single().percent)
    }

    @Test fun transportFailurePreservesOnlyUnexpiredValuesAndDoesNotExtendLifetime() = runBlocking {
        var online = true
        val cache = UsageCache(this, { now }) { _, _ ->
            if (!online) throw LinkLost()
            reply(target, weekly(50))
        }
        cache.refresh("a", target)!!.join()
        online = false
        now += 300_000
        cache.refresh("a", target)!!.join()
        assertEquals("50%", cache.peek("a", target).rows.single().percent)
        assertEquals(15_000L, cache.peek("a", target).refreshIn)
        now += 299_000
        cache.refresh("a", target)!!.join()
        assertEquals(1000L, cache.peek("a", target).refreshIn)
        now += 1000
        assertTrue(cache.peek("a", target).rows.isEmpty())
    }

    @Test fun cursorRetriesAnEmptyFirstFrameOnlyOnce() = runBlocking {
        val cursor = "cursor:uia-test"
        var reads = 0
        val cache = UsageCache(this, { now }) { _, _ ->
            if (++reads <= 2) reply(cursor) else reply(cursor, obj("bucket" to "spacex", "remaining" to 61))
        }
        cache.refresh("a", cursor)!!.join()
        assertEquals(5_000L, cache.peek("a", cursor).refreshIn)
        assertNull(cache.refresh("a", cursor))
        now += 5_000L
        cache.refresh("a", cursor)!!.join()
        assertEquals(300_000L, cache.peek("a", cursor).refreshIn)
        cache.refresh("a", cursor, force = true)!!.join()
        assertEquals("61%", cache.peek("a", cursor).rows.single().percent)
        assertEquals(300_000L, cache.peek("a", cursor).refreshIn)
    }

    @Test fun emptyReplyAndClockRollbackDiscardOldNumbers() = runBlocking {
        var empty = false
        val cache = UsageCache(this, { now }) { _, _ ->
            if (empty) reply(target) else reply(target, weekly(44))
        }
        cache.refresh("a", target)!!.join()
        empty = true
        cache.refresh("a", target, force = true)!!.join()
        assertTrue(cache.peek("a", target).rows.isEmpty())
        empty = false
        cache.refresh("a", target, force = true)!!.join()
        now--
        assertTrue(cache.peek("a", target).rows.isEmpty())
    }
}
