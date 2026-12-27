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
        assertTrue(offline.sessions.isEmpty())
        assertEquals("", offline.controlId)
        val waiting = offline.update(ready).update(windows("a", "b"))
        assertEquals(before.turns, waiting.turns)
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
}
