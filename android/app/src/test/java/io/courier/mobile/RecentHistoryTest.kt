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
        assertNotNull(cache.peek(key))
        cache.latest("pc", turn.copy(turnId = "two"), true)
        assertEquals(4, count)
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

    @Test fun offlineSnapshotIsImmediatelyReadableBeforeTheFirstSync() = runBlocking {
        val pc = Pc(Endpoint("10.0.0.1", 8790, key.pin, "Lab"), windows = listOf(Window(turn.target, "codex", "demo")),
            turns = mapOf(turn.target to turn), online = true, features = setOf("history"))
        val original = readHistoryPage(key, page(row("one"), row("prior").put("stamp", stamp)))
        val raw = SnapshotCodec.encode(pc, 4096, 1000, listOf(SavedHistory(key, original, 900)))!!
        assertFalse(raw.decodeToString().contains(stamp))
        assertFalse(raw.decodeToString().contains("older"))
        val network = CompletableDeferred<JSONObject>()
        val cache = RecentHistory(scope, { 10 }, wallTime = { 1001 }, retentionDays = { 1 }) { _, msg ->
            assertEquals(0, msg.getJSONArray("known").length())
            network.await()
        }
        val restored = SnapshotCodec.decode(Pc(pc.endpoint), raw, 1001, 1) { cache.restore(key.pin, it) }
        assertFalse(restored.live(turn.target))
        val current = restored.turns.getValue(turn.target)
        assertTrue(current.readOnly)
        assertEquals(key, current.historyKey(key.pin))
        val refresh = async(start = CoroutineStart.UNDISPATCHED) { cache.latest(key.pin, turn, true) }
        assertFalse(refresh.isCompleted)
        assertEquals(listOf("one", "prior"), cache.peek(key)!!.rows.map { it.id })
        network.complete(page(row("one"), row("prior", "更新后")))
        assertEquals("更新后", refresh.await().rows.last().text)
        assertEquals("更新后", cache.peek(key)!!.rows.last().text)
    }

    @Test fun offlinePagesRespectSizeExpiryPairingAndApprovalExclusions() {
        val pc = Pc(Endpoint("10.0.0.1", 8790, "pc", "Lab"), windows = listOf(Window(turn.target, "codex", "demo")),
            turns = mapOf(turn.target to turn.copy(codexApproval = true)))
        val original = readHistoryPage(key, page(row("one", "hidden command"), row("prior")))
        val saved = SavedHistory(key, original, 1000)
        val raw = SnapshotCodec.encode(pc, 4096, 5000, listOf(saved,
            saved.copy(key = key.copy(pin = "other", session = "wrong pc")),
            saved.copy(page = readHistoryPage(key, page(row("large", "x".repeat(5000)))))))!!
        assertTrue(raw.size <= 4096)
        assertFalse(raw.decodeToString().contains("hidden command"))
        assertFalse(raw.decodeToString().contains("wrong pc"))
        var pages = emptyList<SavedHistory>()
        SnapshotCodec.decode(pc, raw, 5001, 1) { pages = it }
        assertEquals("prior", pages.single().page.rows.single().id)
        SnapshotCodec.decode(pc, raw, 86_401_001L, 1) { pages = it }
        assertTrue(pages.isEmpty())
    }

    @Test fun fallbackUsesOnlyCompletedPredecessorsInThisConversation() {
        val t = turn.copy(startedAt = 500)
        val ok = Task("receipt", t.target, t.session, "demo", t.prompt, "› 步骤\n\n结果", "done", 300,
            startedAt = 200, turnId = "prior")
        val records = listOf(ok.copy(session = "other"), ok.copy(target = "cursor:uia-x"), ok.copy(status = "failed"),
            ok.copy(turnId = t.turnId), ok.copy(turnId = ""), ok.copy(at = 600), ok.copy(codexApproval = true))
        assertNull(t.initialHistory(null, records))
        val seed = t.initialHistory(null, records + ok + ok.copy(id = "duplicate"))!!
        assertEquals("tasks", seed.source)
        assertEquals("结果", seed.rows.single().text)
        val native = readHistoryPage(key, page(row("one"), row("prior")))
        assertSame(native, t.initialHistory(native, listOf(ok)))
        val answer = readHistoryPage(key, page(row("one")))
        assertSame(answer, t.copy(text = "").initialHistory(answer, listOf(ok)))
        assertNull(t.copy(turnId = "").initialHistory(null, listOf(ok)))
    }

    @Test fun completedFrameUpdatesCachedPartialTextAndRemovesItsOldStamp() = runBlocking {
        val cache = RecentHistory(scope, { 0 }) { _, _ -> page(row("one", "进行").put("stamp", stamp)) }
        cache.latest(key.pin, turn.copy(busy = true), true)
        cache.finish(key.pin, turn, null)
        assertEquals(turn.text, cache.peek(key)!!.rows.single().text)
        assertTrue(cache.peek(key)!!.stamps.isEmpty())
    }

    @Test fun reopeningKeepsVerifiedFinalParagraphsSeparateFromToolCommentary() = runBlocking {
        val steps = "› 检查\n\n正在核对结果"
        val answer = "已完成。\n\n第二段也属于最终结果。"
        val entry = row("one", answer).put("steps", steps).put("stamp", stamp).put("finishedAt", 200)
        val cache = RecentHistory(scope, { 0 }) { _, _ -> page(entry) }
        val completed = turn.copy(text = joinAnswer(steps, answer), finishedAt = 200)
        val original = cache.latest(key.pin, completed, true)
        cache.finish(key.pin, completed, null)
        val cached = cache.peek(key)!!
        assertEquals(answer, cached.rows.single().text)
        assertEquals(steps, cached.rows.single().steps)
        assertEquals(original.stamps, cached.stamps)
        cache.finish(key.pin, completed.copy(text = "› 检查\n\n新的结果"), null)
        assertEquals("新的结果", cache.peek(key)!!.rows.single().text)
    }

    @Test fun onlyAnAmbiguousReceiptNeedsTheFirstHistoryResponse() {
        val current = turn.copy(startedAt = 500)
        val receipt = Task("receipt", current.target, current.session, "demo", "上一题",
            "› 检查\n\n正在核对结果\n\n已完成。", "done", 200, turnId = "previous")
        val row = current.initialHistory(null, listOf(receipt))!!.rows.single()
        assertEquals("previous", row.provisionalTurnId)
        assertTrue(row.awaitingSplit(current.target, true))
        assertFalse(row.awaitingSplit(current.target, false))
        assertFalse(row.awaitingSplit("cursor:uia-1", true))
        assertFalse(row.copy(text = "已完成。").awaitingSplit(current.target, true))
        assertFalse(row.copy(steps = "").awaitingSplit(current.target, true))
        assertFalse(row.copy(provisionalTurnId = "").awaitingSplit(current.target, true))
    }
}
