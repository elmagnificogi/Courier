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

    @Test fun cursorBackgroundNoticesBelongToThePreviousAnswerOnly() {
        val template = "Briefly inform the user about the task result and perform any follow-up actions (if needed). If there's no follow-ups needed, don't explicitly say that."
        val original = prev.copy(prompt = "更新并重启", steps = "› 检查", text = "已完成升级",
            steers = emptyList(), images = emptyList())
        val extra = original.copy(id = "auto", prompt = template, steps = "› 读取文件", text = "服务正常")
        val again = extra.copy(id = "auto-2", steps = "", text = "已就绪")
        val genuine = original.copy(id = "next", prompt = template + " Explain.")
        val rows = listOf(original, extra, again, genuine)
        val shown = visibleHistory(rows, "cursor", null, false, null)
        assertEquals(listOf(original.id, genuine.id), shown.map { it.id })
        assertEquals("更新并重启", shown.first().prompt)
        assertEquals("已完成升级\n\n服务正常\n\n已就绪", shown.first().text)
        assertEquals("› 检查\n\n› 读取文件", shown.first().steps)
        assertEquals(shown.take(1), visibleHistory(rows, "cursor", genuine, false, null))
        assertEquals("服务正常", visibleHistory(listOf(extra), "cursor", null, false, null).single().text)
        assertEquals("", visibleHistory(listOf(extra), "cursor", null, false, null).single().prompt)
        for (source in listOf("codex", "tasks")) assertEquals(rows, visibleHistory(rows, source, null, false, null))
        assertEquals(template, extra.prompt)
        val live = old.copy(target = "cursor:uia-remote", prompt = template)
        assertEquals("", live.displayPrompt(null))
        assertEquals(template, old.copy(prompt = template).displayPrompt(null))
        assertEquals(template, live.displayPrompt(send.copy(target = live.target, prompt = template, turnId = live.turnId)))
    }

    @Test fun agentsRedrawKeepsOnlyHistoryUntilTheActualTabReturns() {
        val prior = old.copy(target = "cursor:uia-a", tabKey = "tab", workspace = "")
        val window = Window(prior.target, "cursor", "Agents", agentWindow = true)
        val pc = Pc(Endpoint("host", 1, "pc", "home"), windows = listOf(window), turns = mapOf(prior.target to prior))
        fun frame(session: String = "", tab: String = "", workspace: String = "") = obj("type" to "view",
            "view" to obj("target" to prior.target, "title" to "Agents", "session" to session, "tabKey" to tab,
                "workspace" to workspace, "revision" to "refresh", "prompt" to "", "text" to "", "question" to "",
                "busy" to false, "stop" to false, "choices" to org.json.JSONArray(), "submit" to false,
                "readOnly" to session.isEmpty()))
        val gap = pc.update(frame()).update(frame())
        val held = gap.turns.getValue(prior.target)
        assertEquals(prior.historyKey("pc"), held.historyKey("pc"))
        assertTrue(held.readOnly && held.session.isEmpty() && held.draftScope.isEmpty())
        assertTrue(held.turnId.isEmpty() && held.question.isEmpty() && held.agentQueue == null)
        assertEquals(prior.historyKey("pc"), gap.update(frame("s", "tab")).turns.getValue(prior.target).historyKey("pc"))
        assertEquals("other", gap.update(frame("other", "new")).turns.getValue(prior.target).historySession)
        assertEquals("", pc.update(frame(workspace = "else")).turns.getValue(prior.target).historySession)
        assertEquals("", pc.copy(windows = listOf(window.copy(agentWindow = false)))
            .update(frame()).turns.getValue(prior.target).historySession)
    }

    @Test fun cursorWritingItsTranscriptKeepsOnlyTheReadingScope() {
        val prior = old.copy(target = "cursor:uia-window", tabKey = "tab", workspace = "work")
        val task = send.copy(target = prior.target, status = "running")
        val temp = next.copy(target = prior.target, session = "a".repeat(64), tabKey = prior.tabKey,
            workspace = prior.workspace, turnId = "")
        val frame = temp.keepHistory(prior, listOf(task))
        assertEquals(prior.session, frame.historySession)
        assertEquals(temp.session, frame.draftScope)
        assertFalse(task.matches(frame))
        assertEquals(prior.session, temp.copy(text = "进行中").keepHistory(frame, listOf(task)).historySession)
        assertEquals(prior.session, prior.copy(turnId = "new").keepHistory(frame, listOf(task)).historySession)
        for (other in listOf(temp.copy(tabKey = "else"), temp.copy(target = "cursor:uia-other"),
            temp.copy(workspace = "else"), temp.copy(turnId = "other"), temp.copy(session = "other"),
            temp.copy(prompt = "另一个问题"), temp.copy(busy = false), temp.copy(readOnly = true))) {
            assertEquals(other.session, other.keepHistory(prior, listOf(task)).historySession)
        }
        assertEquals(temp.session, temp.keepHistory(prior, emptyList()).historySession)
        assertEquals(temp.session, temp.keepHistory(prior, listOf(task.copy(status = "done"))).historySession)
    }

    @Test fun idlessWindowPreservesTheLastVisibleReplyThroughAnEmptyOrLatePage() {
        val view = old.copy(target = "cursor:uia-agents", turnId = "")
        val draft = Draft("继续", view.revision, ticket = "outgoing")
        val saved = view.beforeSend(draft, null)!!
        assertFalse(saved.replaced(view, null))
        assertTrue(saved.replaced(next.copy(target = view.target, turnId = ""), null))
        assertNull(view.beforeSend(draft.copy(steer = true), null))
        assertNull(view.copy(busy = true).beforeSend(draft, null))
        val visible = saved.row
        assertEquals(prev.copy(id = visible.id), visible)
        assertEquals(listOf(visible), saved.mergePrevious(emptyList()))
        val current = prev.copy(id = draft.ticket, text = "")
        val withSnapshot = listOf(earlier, visible, current)
        assertEquals(withSnapshot, saved.mergePrevious(listOf(earlier, current)))
        assertEquals(withSnapshot, saved.mergePrevious(withSnapshot))
        val latePage = listOf(earlier, prev, current)
        assertEquals(latePage, saved.mergePrevious(latePage))
        val another = saved.copy(row = visible.copy(id = "real-task"))
        assertEquals(listOf(earlier, prev, another.row, current), another.mergePrevious(latePage))
    }

    @Test fun debugWindowReceiptKeepsPreviousNativeRowUntilWindowCatchesUp() {
        val view = old.copy(target = "cursor:debug")
        val receipt = send.copy(target = view.target)
        val saved = view.beforeSend(Draft(receipt.prompt, view.revision, ticket = receipt.id,
            previousTurn = view.turnId), null)!!
        assertTrue(saved.receiptAhead(view, receipt))
        assertFalse(saved.receiptAhead(view, receipt.copy(id = "another")))
        assertFalse(saved.receiptAhead(next.copy(target = view.target), receipt))
    }
}
