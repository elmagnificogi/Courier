package io.courier.mobile

import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test

class ReconnectTest {
    private val pc = Pc(Endpoint("10.1.2.3", 8790, "a".repeat(64), "PC"))
    private val ready = obj("type" to "ready", "v" to 1, "name" to "PC", "pin" to pc.endpoint.pin)
    private fun windows(vararg ids: String) = obj("type" to "windows", "windows" to JSONArray(
        ids.map { obj("target" to it, "ide" to "codex", "title" to it) }))
    private fun view(id: String, text: String) = obj("type" to "view", "view" to obj(
        "target" to id, "title" to id, "session" to "s", "revision" to text, "prompt" to "prompt",
        "text" to text, "busy" to false, "stop" to false, "question" to "?", "choices" to JSONArray(),
        "submit" to false))
    private fun task(at: Long, replay: Boolean) = obj("type" to "task", "replay" to replay, "task" to obj(
        "id" to "1", "target" to "a", "session" to "s", "title" to "t", "prompt" to "p",
        "text" to "result $at", "status" to "done", "at" to at))
    private fun connected() = pc.update(ready).update(windows("a", "b"))
        .update(view("a", "first")).update(view("b", "second")).update(task(2, false))

    @Test fun reconnectKeepsReadOnlyContentUntilEachWindowSyncs() {
        val before = connected().copy(sessions = mapOf("a" to listOf(Session("k", "t", "p", true))),
            controlOk = true, controlId = "old")
        assertTrue(before.live("a"))
        val offline = before.disconnected("重连中")
        assertFalse(offline.live("a"))
        assertSame(before.sessions, offline.sessions)
        assertTrue("a" in offline.staleSessions)
        assertNull(Destination(pc.endpoint.pin,"a","k").lookupKey(offline))
        assertTrue(offline.disconnected("撤销", discard = true).sessions.isEmpty())
        assertEquals("", offline.controlId)
        val waiting = offline.update(ready).update(windows("a", "b"))
        assertEquals(before.turns, waiting.turns)
        assertSame(before.sessions["a"], waiting.sessions["a"])
        assertNull(Destination(pc.endpoint.pin,"a","k").lookupKey(waiting))
        assertEquals(before.tasks, waiting.tasks)
        assertFalse(waiting.live("a"))
        val partial = waiting.update(view("b", "new"))
        assertTrue(partial.live("b"))
        assertFalse(partial.live("a"))
        assertEquals("first", partial.turns["a"]?.text)
        assertTrue(partial.update(view("a", "first")).live("a"))
    }

    @Test fun initialEmptySnapshotDoesNotFlashBlankButClosedWindowsDisappear() {
        val waiting = connected().disconnected("断开").update(ready).update(windows())
        assertEquals(2, waiting.windows.size)
        assertFalse(waiting.live("a"))
        val actual = waiting.update(windows("b"))
        assertFalse("a" in actual.turns)
        assertTrue(actual.update(windows()).turns.isEmpty())
    }

    @Test fun unavailableIsReadOnlyAndAuthenticationFailureDropsHistory() {
        val current = connected().update(obj("type" to "unavailable", "target" to "a"))
        assertFalse(current.live("a"))
        assertTrue(current.live("b"))
        assertEquals("first", current.turns["a"]?.text)
        assertTrue(current.update(view("a", "restored")).live("a"))
        val rejected = current.disconnected("授权已失效", discard = true)
        assertTrue(rejected.windows.isEmpty() && rejected.turns.isEmpty() && rejected.tasks.isEmpty())
    }

    @Test fun replayDoesNotRegressOrRebuildIdenticalRecords() {
        val waiting = connected().disconnected("断开").update(ready)
        assertSame(waiting, waiting.update(task(2, true)))
        assertSame(waiting, waiting.update(task(1, true)))
        assertEquals("result 3", waiting.update(task(3, true)).tasks.single().text)
    }

    @Test fun deltaOnlyAdvancesOnceReplayIsCompleteAndRejectsStaleSnapshots() {
        val sync = ready.put("features", JSONArray(listOf("delta", "receipts")))
        val before = connected().copy(sequence = 11).update(sync)
        assertTrue(before.replaying)
        val latest = before.update(task(3, false).put("seq", 15))
        val replay = latest.update(task(4, true).put("seq", 13))
        assertEquals("result 3", replay.tasks.single().text)
        assertEquals(11L, replay.sequence)
        val next = replay.update(obj("type" to "synced", "seq" to 14))
        assertFalse(next.replaying)
        assertEquals(14L, next.sequence)
        assertFalse(replay.caughtUp(15))
        assertTrue(next.caughtUp(15))
        assertFalse(next.caughtUp(16))
        assertEquals(16L, next.update(task(5, false).put("seq", 16)).sequence)
    }

    @Test fun workbenchAndNotificationsAreBoundToComputerWindowAndSession() {
        val current = connected()
        val first = Destination(pc.endpoint.pin, "a", "s")
        assertTrue(first.matches(current))
        assertFalse(first.copy(session = "elsewhere").matches(current))
        assertFalse(first.copy(pin = "b".repeat(64)).matches(current))
        assertNotEquals(first.tag, first.copy(target = "b").tag)
        assertNotEquals(first.tag, first.copy(session = "elsewhere").tag)
        val rows = dashboard(current)
        assertEquals(2, rows.size)
        assertTrue(rows.all { it.rank == 0 })
        val offline = dashboard(current.disconnected("信号丢失"))
        assertTrue(offline.any { it.status == "离线" })
        assertFalse(offline.any { it.rank == 0 })
        val other = current.tasks.single().copy(id = "2", status = "queued", session = "other")
        assertEquals(1, dashboard(current.copy(tasks = listOf(other))).count { it.rank == 1 })
    }

    @Test fun draftTicketRoundTripAndIsolation() {
        val key = draftKey("a","b","c")
        assertNotEquals(key, draftKey("a","b","d"))
        assertNotEquals(key, draftKey("a","bc",""))
        assertNotEquals(key, draftKey("d","b","c"))
        val draft = Draft("测试 🌸","rev","ticket",true)
        assertEquals(draft, Draft.decode(draft.encoded()))
    }

    @Test fun streamResumeRequiresExactCachedPrefixAndScope() {
        val prefix = "测🙂试".repeat(25000)
        val base = StreamBases(mapOf(listOf("view", "", "a", "s", "turn") to prefix))
        val hash = pinOf(prefix.toByteArray())
        assertTrue(base.header.endsWith(":100000:$hash"))
        assertFalse(base.header.contains("测"))
        fun next(target: String, proof: String) = view(target,"新增").apply {
            getJSONObject("view").put("turnId","turn")
            put("resumed",proof)
            put("frame",1)
        }
        val frames = StreamFrames(base)
        assertTrue(runCatching { frames.decode(next("b",hash)) }.isFailure)
        assertTrue(runCatching { frames.decode(next("a","wrong")) }.isFailure)
        assertEquals(prefix+"新增",frames.decode(next("a",hash)).getJSONObject("view").getString("text"))
        val delta = view("a","完成").put("frame",2).put("base",1)
        delta.getJSONObject("view").put("turnId","turn")
        assertEquals(prefix+"新增完成",frames.decode(delta).getJSONObject("view").getString("text"))
    }

    @Test fun twoPhonesConvergeAfterShuffledDuplicatedAndLateReplays() {
        val random = kotlin.random.Random(842)
        var first = connected().copy(tasks = emptyList())
        var second = first
        repeat(20) { batch ->
            val events = mutableListOf<org.json.JSONObject>()
            for (n in batch*50 until (batch+1)*50) {
                for (step in 1..3) {
                    val ticket = task(n.toLong(), true).put("seq", n*3+step)
                    ticket.getJSONObject("task").put("session", "s${n%7}").put("prompt","继续").put("id","task$n")
                        .put("turnId","turn$n").put("text","$n-$step").put("status",if (step == 1) "running" else "done")
                    events.add(ticket)
                    if (random.nextBoolean()) events.add(ticket)
                }
            }
            fun replay(current: Pc): Pc {
                var phone = current.disconnected("离线").update(ready)
                for (event in events.shuffled(random)) phone = phone.update(event)
                return phone.update(obj("type" to "synced","seq" to (batch+1)*150))
            }
            first = replay(first)
            second = replay(second)
            val end = (batch+1)*50
            val expected = (maxOf(0,end-200) until end).associate { "task$it" to "$it-3" }
            assertEquals(expected,first.tasks.associate { it.id to it.text })
            assertEquals(first.tasks, second.tasks)
        }
    }
}
