package io.courier.mobile

import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test

class MobileFlowTest {
    private fun frame(id: Long, session: String, body: String, prior: Long? = null) =
        obj("type" to "view", "frame" to id, "view" to obj("target" to "codex:local", "session" to session,
            "text" to body, "turnId" to "t")).apply { if (prior != null) put("base", prior) }

    @Test fun historySkipsEmptyPlaceholdersAndMatchesLiveTurnsById() {
        val pending = PastTurn("new", 12L, " ", "", "", 0L)
        assertFalse(pending.hasContent())
        val partial = pending.copy(steps = "› 检查文件")
        assertTrue(partial.hasContent())
        assertTrue(partial.isCurrent("new", "检查一下", ""))
        val answer = pending.copy(text = "完成")
        assertTrue(answer.hasContent())
        assertFalse(answer.isCurrent("new", "", ""))
        val earlier = answer.copy(id = "old", prompt = "继续")
        assertFalse(earlier.isCurrent("new", "继续", "完成"))
        assertTrue(earlier.isCurrent("", "继续", "检查中\n\n完成"))
        assertFalse(earlier.isCurrent("", "其他任务", "完成"))
    }

    @Test fun interleavedStreamsAndReset() {
        val stream = StreamFrames()
        val long = "快🌙".repeat(100)
        stream.decode(frame(1, "a", long))
        stream.decode(frame(2, "b", long + "b"))
        assertEquals(long + "a", stream.decode(frame(3, "a", "a", 1)).getJSONObject("view").getString("text"))
        assertEquals(long + "b!", stream.decode(frame(4, "b", "!", 2)).getJSONObject("view").getString("text"))
        assertEquals("改写", stream.decode(frame(5, "a", "改写")).getJSONObject("view").getString("text"))
        assertThrows(IllegalArgumentException::class.java) { StreamFrames().decode(frame(6, "b", "lost", 4)) }
    }

    @Test fun distinguishDeliveryFromExecutionAndLegacyMessages() {
        val o = obj("status" to "failed")
        assertEquals("failed", taskStatus(o))
        assertEquals("unconfirmed", taskStatus(o.put("failure","unconfirmed")))
        assertEquals("executionFailed", taskStatus(o.put("failure","execution")))
        assertEquals("sending", taskStatus(obj("status" to "running", "awaitingReceipt" to true)))
        assertNotEquals(statusText("failed"),statusText("executionFailed"))
    }

    @Test fun separateQueuesBySession() {
        val pc = Pc(Endpoint("10.1.2.3", 8790, "a".repeat(64), "PC"))
        fun lane(session: String) = obj("target" to "codex:local", "session" to session, "version" to "v",
            "items" to JSONArray().put(obj("id" to "id", "text" to session)))
        val updated = pc.update(obj("type" to "outbox", "lanes" to JSONArray().put(lane("a")).put(lane("b"))))
        assertEquals(listOf("a","b"), updated.lanes.map { it.items.single().text })
        assertTrue(updated.update(obj("type" to "outbox", "lanes" to JSONArray())).lanes.isEmpty())
    }
}
