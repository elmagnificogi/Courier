package io.courier.mobile

import org.junit.Assert.*
import org.junit.Test

class SyncReliabilityTest {
    @Test fun initialReplayIsQuietAndSubsequentReplaysOnlyAddNewTurns() {
        val index = ReplyIndex()
        index.receive("chat", "before-pairing", replay = true)
        index.receive("chat", "live", replay = false)
        index.finishReplay()
        val reconnected = ReplyIndex(index.encode())
        assertTrue(reconnected.synced)
        assertFalse(reconnected.receive("chat", "before-pairing", replay = true))
        assertTrue(reconnected.receive("chat", "offline", replay = true))
        assertFalse(reconnected.receive("chat", "offline", replay = false))
        assertEquals(mapOf("chat" to 2), reconnected.counts())
    }

    @Test fun readStateIsScopedAndDoesNotReappearAfterAnAttachmentUpdate() {
        val index = ReplyIndex()
        index.finishReplay()
        val a = Destination("pc1", "codex:local", "s").tag
        val b = Destination("pc2", "codex:local", "s").tag
        val c = Destination("pc1", "codex:local", "other").tag
        for (tag in listOf(a, b, c)) index.receive(tag, replyKey(tag, "turn"), replay = false)
        assertTrue(index.markRead(a))
        val saved = ReplyIndex(index.encode())
        assertFalse(saved.receive(a, replyKey(a, "turn"), replay = false))
        assertFalse(saved.pending(replyKey(a, "turn")))
        assertEquals(mapOf(b to 1, c to 1), saved.counts())
    }

    @Test fun enqueueSurvivesRestartAndNegativeLookupPreservesItsId() {
        val draft = Draft("do this", "v", queueTicket = "queue")
        val pending = Draft.decode(draft.encoded())
        assertTrue(pending.locked)
        val turn = Turn("codex:local", "Title", "s", "v", "prompt", "", true, true, "", emptyList(), false)
        assertFalse(ComposerAction.Choose.enabled(pending, turn, null))
        val retry = pending.acknowledged("queue", false)
        assertFalse(retry.locked)
        assertEquals("queue", retry.queueTicket)
        assertEquals(Draft(), retry.acknowledged("queue", true))
        val edited = Draft("newer text", "v")
        assertSame(edited, edited.acknowledged("queue", true))
        assertEquals(Draft("old", "v"), Draft.decode("""{"text":"old","revision":"v"}"""))
    }

    @Test fun restoreOnlyAppliesToTheHeldItemAndVersion() {
        val job = PendingJob("one", "original")
        val lane = JobLane("codex:local", "s", "v", listOf(job), "Title", "", "one")
        val action = QueueConfirmation(QueueAction.Restore, job, "v", "rev")
        assertTrue(action.matches(lane, "newer"))
        assertEquals("one", action.itemId)
        assertFalse(action.matches(lane.copy(heldSteer = ""), "rev"))
        assertFalse(action.matches(lane.copy(version = "other"), "rev"))
    }

    @Test fun structuredReceiptShowsMultiParagraphAnswerOnFirstFrame() {
        val prefix = "› 读取文件\n\n核对结果 🔍\n\n"
        val body = "第一段\n\n› 这是原文\n\n第二段"
        val row = obj("id" to "ticket", "target" to "codex:local", "session" to "s", "title" to "Title",
            "turnId" to "previous", "prompt" to "prompt", "text" to prefix + body, "status" to "done", "at" to 50,
            "finalStart" to prefix.length)
        val current = Turn("codex:local", "Title", "s", "v", "next", "", true, true, "", emptyList(), false,
            turnId = "next", startedAt = 100)
        val seed = current.initialHistory(null, listOf(Task.read(row)))!!.rows.single()
        assertEquals(prefix.trimEnd(), seed.steps)
        assertEquals(body, seed.text)
        assertFalse(seed.awaitingSplit("codex:local", true))
        val cached = current.copy(turnId = "previous", busy = false, text = prefix + body, finalStart = prefix.length)
        assertEquals(body, cached.finishedRow(null)?.text)
        assertEquals(splitAnswer(body), splitAnswer(body, Int.MAX_VALUE))
    }
}
