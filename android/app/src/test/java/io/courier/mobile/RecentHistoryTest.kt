package io.courier.mobile

import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class RecentHistoryTest {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
    private val turn = Turn("codex:local", "demo", "s", "v1", "重试", "完成", false, false,
        "", emptyList(), false, turnId = "one", workspace = "demo")
    private val key = turn.historyKey("pc")
    private val stamp = "a".repeat(64)
    private fun row(id: String, text: String = "已加载") =
        obj("id" to id, "prompt" to "重试", "text" to text)
    private fun page(vararg rows: JSONObject, source: String = "codex", session: String = "s") =
        obj("source" to source, "session" to session, "target" to turn.target, "next" to "older",
            "rows" to JSONArray(rows.toList()))

    @Test fun openingJoinsPreloadAndReturningHasContentBeforeRefresh() = runBlocking {
        var count = 0
        var now = 0L
        val wait = CompletableDeferred<JSONObject>()
        val cache = RecentHistory(scope, { now }) { _, msg ->
            count++
            val known = msg.getJSONArray("known")
            if (count == 1) {
                assertEquals(0, known.length())
                wait.await()
            } else {
                assertEquals(stamp, known.getString(0))
                page(row("two"), obj("reuse" to stamp))
            }
        }
        cache.prefetch("pc", turn, true)
        val read = async(start = CoroutineStart.UNDISPATCHED) { cache.latest("pc", turn, true) }
        assertEquals(1, count)
        wait.complete(page(row("one").put("stamp", stamp)))
        val first = read.await()
        assertSame(first, cache.peek(key))
        assertSame(first, cache.latest("pc", turn, true))
        assertEquals(1, count)
        val next = cache.latest("pc", turn.copy(turnId = "two"), true)
        assertEquals(2, count)
        assertEquals(listOf("two", "one"), next.rows.map { it.id })
        assertSame(first.rows.first(), next.rows.last())
        assertEquals("older", next.next)
        now = 4000
        cache.latest("pc", turn.copy(turnId = "two"), true)
        assertEquals(3, count)
        now += 610_000
        assertNull(cache.peek(key))
    }

    @Test fun noMixingBetweenComputersWindowsWorkspacesOrSessions() = runBlocking {
        val cache = RecentHistory(scope, { 0 }) { _, msg ->
            assertFalse(msg.has("known"))
            page(row("one"))
        }
        cache.latest("pc", turn, false)
        assertNotNull(cache.peek(key))
        for (other in listOf(key.copy(pin = "other"), key.copy(target = "cursor:uia-1"),
                key.copy(session = "another"), key.copy(workspace = "different"))) assertNull(cache.peek(other))
        cache.clear("other")
        assertNotNull(cache.peek(key))
        cache.clear("pc")
        assertNull(cache.peek(key))
    }

    @Test fun delayedOlderReplyAndRemovedPairingCannotRepopulateCache() = runBlocking {
        val slow = CompletableDeferred<JSONObject>()
        var calls = 0
        val cache = RecentHistory(scope, { 0 }) { _, _ ->
            if (++calls == 1) slow.await() else page(row("two"))
        }
        cache.prefetch("pc", turn, true)
        cache.latest("pc", turn.copy(turnId = "two"), true)
        slow.complete(page(row("one")))
        assertEquals("two", cache.peek(key)?.rows?.single()?.id)
        val pending = CompletableDeferred<JSONObject>()
        val another = RecentHistory(scope, { 0 }) { _, _ -> pending.await() }
        another.prefetch("pc", turn, true)
        another.clear()
        pending.complete(page(row("one")))
        assertNull(another.peek(key))
    }

    @Test fun neverReusesAMissingStampOrAnotherSource() {
        val one = readHistoryPage(key, page(row("one").put("stamp", stamp)))
        val ref = obj("reuse" to stamp)
        assertThrows(IllegalStateException::class.java) { readHistoryPage(key, page(ref)) }
        assertThrows(IllegalStateException::class.java) { readHistoryPage(key, page(ref, source = "tasks"), one) }
        assertThrows(IllegalStateException::class.java) { readHistoryPage(key, page(ref, session = "wrong"), one) }
    }

    @Test fun boundedPagesAndTemporaryFallback() = runBlocking {
        var tasks = false
        val cache = RecentHistory(scope, { 0 }) { k, _ ->
            page(row("one"), source = if (tasks) "tasks" else "codex", session = k.session)
        }
        cache.latest("pc", turn, true)
        tasks = true
        assertEquals("codex", cache.latest("pc", turn.copy(busy = true), true).source)
        repeat(12) { cache.latest("pc", turn.copy(session = "s$it"), true) }
        assertNull(cache.peek(key))
        assertNotNull(cache.peek(key.copy(session = "s11")))
    }
}
