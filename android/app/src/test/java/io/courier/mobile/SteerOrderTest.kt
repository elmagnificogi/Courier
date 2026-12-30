package io.courier.mobile

import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test

class SteerOrderTest {
    private val target = "codex:local"
    private val text = "开始🚀\n\n继续\n\n完成"
    private val positions = listOf("开始🚀".length, "开始🚀\n\n继续".length)
    private val extra = listOf("再查", "再查")
    private val turn = Turn(target, "demo", "s", "rev", "原问题", text, false, false, "", emptyList(), false,
        turnId = "t", steers = extra, steerOffsets = positions)

    @Test fun repeatedSteersSplitTheAccumulatedReplyAndOnlyTheTailGrows() {
        val split = splitAtSteers(text, positions)
        assertEquals(listOf("开始🚀", "继续", "完成"), split.map { it.trim() })
        val extended = splitAtSteers(text + "！", positions)
        assertEquals(split.dropLast(1), extended.dropLast(1))
        assertEquals("完成！", extended.last().trim())
        assertEquals(text, split.joinToString(""))
        assertEquals(listOf(text), splitAtSteers(text, emptyList()))
    }

    @Test fun adjacentMessagesAndShortFramesDoNotLoseOrDuplicateCharacters() {
        assertEquals(listOf("", "开始🚀", "", ""), splitAtSteers("开始🚀", listOf(0, 3, 4)))
        assertEquals(listOf("start", "", "end"), splitAtSteers("startend", listOf(5, 5)))
        assertEquals(listOf("short", "", ""), splitAtSteers("short", listOf(30, 8)))
        assertEquals(listOf("abc", "def"), splitAtSteers("abcdef", listOf(3)))
    }

    @Test fun pendingDraftAndTaskReceiptUseSameCut() {
        val draft = Draft("再查", "rev", ticket = "send", steer = true, previousTurn = "t", steerPosition = 4)
        assertEquals(draft, Draft.decode(draft.encoded()))
        val task = Task.read(obj("target" to target, "id" to "id", "turnId" to "t", "session" to "s",
            "title" to "demo", "prompt" to "原问题", "status" to "running", "text" to text, "at" to 1,
            "steers" to JSONArray().put(draft.text), "steerOffsets" to JSONArray().put(4)))
        assertEquals(listOf(4), additionOffsets(emptyList(), emptyList(), task))
        assertEquals(Echo.Settled, draft.echo(turn, task, task.steers))
        assertEquals(positions, additionOffsets(turn.steers, turn.steerOffsets, task))
        assertEquals(listOf(4), additionOffsets(task.steers, emptyList(), task))
        assertTrue(additionOffsets(listOf("其他"), emptyList(), task).isEmpty())
    }

    @Test fun historyAndOfflineSnapshotsKeepTheSameSequence() {
        val pc = Pc(Endpoint("10.0.0.1", 8790, "pc", "demo"), windows = listOf(Window(target,"codex","demo")),
            turns = mapOf(target to turn))
        val row = turn.finishedRow(null)!!
        val key = turn.historyKey("pc")
        val page = SavedHistory(key, HistoryPage("codex", listOf(row), ""), 1000)
        val snapshot = SnapshotCodec.encode(pc, 8192, 1000, listOf(page))!!
        var past: PastTurn? = null
        val restored = SnapshotCodec.decode(pc, snapshot, 1010, 1) { past = it.single().page.rows.single() }
        assertEquals(positions, restored.turns[target]?.steerOffsets)
        assertEquals(extra, restored.turns[target]?.steers)
        assertEquals(extra, past?.steers)
        assertEquals(positions, past?.steerOffsets)
        assertEquals(positions, mergeRecent(listOf(row), listOf(row.copy(steerOffsets = emptyList()))).single().steerOffsets)
    }
}
