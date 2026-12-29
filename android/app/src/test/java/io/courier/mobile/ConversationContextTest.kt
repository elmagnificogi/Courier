package io.courier.mobile

import org.junit.Assert.*
import org.junit.Test

class ConversationContextTest {
    private val old = Turn("codex:local", "demo", "s", "base", "继续", "› 检查\n\n上一轮结果",
        false, false, "", emptyList(), false, turnId = "prev", startedAt = 100, finishedAt = 200,
        images = listOf("image"), steers = listOf("补充"))
    private val send = Task("receipt", old.target, old.session, old.title, "继续", "排队通知", "sending",
        300, revision = old.revision)
    private val next = old.copy(turnId = "new", revision = "changed", startedAt = 310, finishedAt = 0,
        busy = true, text = "", images = emptyList(), steers = emptyList())
    private val prev = old.finishedRow(null)!!
    private val earlier = prev.copy(id = "earlier", at = 10, finishedAt = 50, text = "更早的结果")

    @Test fun repeatedPromptMovesFromReceiptToTranscriptOnce() {
        val before = listOf(earlier, prev)
        for (status in listOf("sending", "running", "queued", "tracking")) {
            val task = send.copy(status = status, turnId = if (status == "tracking") "new" else "")
            assertTrue(task.awaitingView(old))
            assertFalse(task.showsCurrentTurn(old))
            assertFalse(task.awaitingView(next))
            assertFalse(task.showsCurrentTurn(next))
            assertEquals(before, visibleHistory(before, "codex", prev, true, task))
            assertEquals(before, visibleHistory(before, "codex", null, false, null))
        }
        assertFalse(send.copy(status = "failed").awaitingView(old))
        assertFalse(send.copy(status = "queued").awaitingView(old.copy(session = "other")))
        assertFalse(send.copy(target = "cursor:uia-one").awaitingView(old))
        assertFalse(send.copy(status = "tracking", turnId = old.turnId).awaitingView(old))
        assertFalse(send.copy(status = "tracking", turnId = "other").awaitingView(next))
    }

    @Test fun historyMayArriveBeforeTheLiveView() {
        val incoming = prev.copy(id = "new", at = 310, text = "", finishedAt = 0)
        val rows = listOf(earlier, prev, incoming)
        assertEquals(listOf(earlier), visibleHistory(rows, "codex", prev, false, null))
        assertEquals(listOf(earlier, prev), visibleHistory(rows, "codex", prev, true, send))
        assertEquals(listOf(earlier, prev), visibleHistory(rows, "codex", incoming, false, null))
        val notice = incoming.copy(id = send.id, text = send.text)
        assertEquals(listOf(earlier), visibleHistory(listOf(earlier, prev, notice), "tasks", prev, false, send))
    }

    @Test fun completedViewAndLoadedPagesSurviveOverlappingHistory() {
        assertEquals("› 检查", prev.steps)
        assertEquals("上一轮结果", prev.text)
        val partial = prev.copy(steps = "", text = "进行中", images = emptyList(), steers = emptyList(), finishedAt = 0)
        val completed = mergeRecent(listOf(earlier, partial), listOf(prev))
        assertEquals(listOf(earlier, prev), completed)
        val later = next.copy(busy = false, text = "本轮结果", finishedAt = 400).finishedRow(null)!!
        val expected = listOf(earlier, prev, later)
        assertEquals(expected, mergeRecent(completed, listOf(partial, later)))
        assertEquals(expected, mergeRecent(listOf(earlier, later), listOf(prev, later)))
        assertEquals(expected, mergeRecent(expected, listOf(partial, later)))
        assertEquals(expected, mergeRecent(expected, emptyList()))
    }

    @Test fun provisionalIdsAndProgressDoNotReplaceEarlierMessages() {
        assertEquals(old.historyScope(old.prompt), next.historyScope("另一条"))
        assertEquals(old.historyScope(old.prompt), next.copy(turnId = "").historyScope("另一条"))
        assertNull(next.finishedRow(send))
        assertNull(old.copy(turnId = "").finishedRow(send))
        assertNull(old.copy(question = "是否继续？").finishedRow(send))
        assertNull(old.copy(text = "", images = emptyList()).finishedRow(send))
        val cursor = old.copy(target = "cursor:uia-one")
        assertTrue(send.copy(target = cursor.target).awaitingView(cursor))
        assertEquals(prev, cursor.finishedRow(null))
        assertNotNull(cursor.copy(turnId = "").historyScope("旧窗口"))
        assertNotNull(old.copy(target = "other").historyScope(old.prompt))
    }
}
