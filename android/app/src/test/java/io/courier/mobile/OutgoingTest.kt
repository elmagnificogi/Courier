package io.courier.mobile

import org.junit.Assert.*
import org.junit.Test

class OutgoingTest {
    @Test fun outgoingBubbleDropsTrailingBlankLinesButPreservesIndentationAndParagraphs() {
        assertEquals("有一个报错了", outgoingBubbleText("有一个报错了\n"))
        val body = "    第一行\r\n\r\n  第二行"
        assertEquals(body, outgoingBubbleText(body + "\r\n \t\r\n"))
        assertEquals(body, outgoingBubbleText(body))
    }

    private val old = Turn("codex:local", "test", "s", "r1", "继续", "旧结果",
        false, false, "", emptyList(), false, turnId = "one")
    private val draft = Draft("继续", "r1", "send", sentAt = 100, previousTurn = "one")
    private val task = Task("send", old.target, "s", "test", "新任务", "", "sending", 100, revision = "r1")
    private val pc = Pc(Endpoint("", 8790, "a".repeat(64), "test"), online = true,
        synced = setOf(old.target), features = setOf("receipts"), turns = mapOf(old.target to old),
        windows = listOf(Window(old.target, "codex", "test")))

    @Test fun agentsAcknowledgedWindowRowIsOneBubbleBeforeTheTranscriptExists() {
        // recordView adopts the new UIA revision before Cursor writes turnId.
        val view = old.copy(target = "cursor:uia-agents", revision = "visible", prompt = "新任务", text = "", turnId = "")
        val receipt = task.copy(target = view.target, revision = view.revision, status = "running")
        val draft = draft.copy(text = receipt.prompt)
        for (frame in listOf(view, view.copy(busy = true), view.copy(text = "› 读取文件"),
            view.copy(text = "开始检查"), view.copy(turnId = "two", revision = "saved"))) {
            val arriving = receipt.takeIf { it.awaitingView(frame) }
            val prompt = frame.displayPrompt(if (arriving == null) receipt else null)
            val echo = draft.echo(frame, receipt, emptyList())
            val bubbles = listOfNotNull(prompt.takeIf { it.isNotBlank() }, arriving?.prompt,
                draft.text.takeIf { echo == Echo.Show })
            assertEquals(listOf(receipt.prompt), bubbles)
        }
    }

    @Test fun cursorPreviewBeforeTheTaskEventKeepsOnlyTheSendingBubble() {
        val send = draft.copy(text = "两行\n内容")
        val view = old.copy(target = "cursor:uia-agents", revision = "newRow", prompt = "两行 内容",
            text = "", turnId = "")
        assertEquals(Echo.Show, send.echo(view, null, emptyList()))
        assertTrue(send.coversCursorPreview(view))
        assertFalse(send.coversCursorPreview(view.copy(revision = send.revision)))
        assertFalse(send.coversCursorPreview(view.copy(prompt = "不同消息")))
        assertFalse(send.copy(steer = true).coversCursorPreview(view))
        val ack = task.copy(target = view.target, prompt = send.text, status = "running", revision = view.revision)
        assertFalse(ack.awaitingView(view))
        assertEquals(send.text, view.displayPrompt(ack))
        assertFalse(ack.copy(session = "another").coversCursorRow(view))
        assertFalse(ack.copy(target = "cursor:uia-other").coversCursorRow(view))
    }

    @Test fun earlierIdenticalPromptAndRealWarningsArePreserved() {
        val view = old.copy(target = "cursor:uia-agents", turnId = "")
        val send = task.copy(target = view.target, prompt = view.prompt)
        assertTrue(send.awaitingView(view))
        assertTrue(send.copy(status = "queued").awaitingView(view))
        assertTrue(send.copy(status = "running", turnId = "new").awaitingView(view.copy(turnId = "old")))
        assertFalse(draft.coversCursorPreview(view))
        val notice = "Cursor 已接收，正在同步回复…"
        assertFalse(view.copy(questionHint = notice).showHint(send))
        assertFalse(view.copy(questionHint = "Codex 已接收，正在同步回复…").showHint(send))
        assertEquals("", send.copy(status = "running", text = notice).recordText())
        assertEquals(notice, send.copy(status = "done", text = notice).recordText())
        assertTrue(view.copy(questionHint = "请在电脑上处理当前提问").showHint(send))
    }

    @Test fun busyBeforePromptDoesNotRemoveTheNewBubble() {
        for (target in listOf("codex:local", "cursor:uia-one")) {
            val receipt = task.copy(target = target)
            val busy = old.copy(target = target, revision = "r2", busy = true)
            assertTrue(receipt.awaitingView(busy))
            val blank = busy.copy(turnId = "", prompt = "", text = "")
            assertFalse(receipt.awaitingView(blank))
            assertEquals(receipt.prompt, blank.displayPrompt(receipt))
            assertEquals("", blank.copy(session = "other").displayPrompt(receipt))
            val visible = blank.copy(prompt = receipt.prompt)
            assertFalse(receipt.awaitingView(visible))
            assertEquals(receipt.prompt, visible.displayPrompt(receipt))
            val identified = receipt.copy(turnId = "two", status = "running")
            assertTrue(identified.awaitingView(old.copy(target = target)))
            assertEquals(receipt.prompt, blank.copy(turnId = "two").displayPrompt(identified))
            assertFalse(identified.awaitingView(visible.copy(turnId = "two")))
        }
    }

    @Test fun repeatedPromptsAndSteersNeedANewOccurrence() {
        assertFalse(draft.inTranscript(old, emptyList()))
        assertFalse(draft.inTranscript(old.copy(busy = true, revision = "r2"), emptyList()))
        assertTrue(draft.inTranscript(old.copy(turnId = "two", revision = "r2"), emptyList()))
        val steer = draft.copy(steer = true, steerCount = 1)
        assertFalse(steer.inTranscript(old, listOf("继续")))
        assertTrue(steer.inTranscript(old, listOf("继续", "继续")))
        assertFalse(steer.inTranscript(old.copy(turnId = "two"), listOf("继续", "继续")))
        assertEquals(steer, Draft.decode(steer.encoded()))
        assertEquals(Draft("旧草稿", "r1"), Draft.decode("""{"text":"旧草稿","revision":"r1"}"""))
    }

    @Test fun waitingForTheClientRequiresAnActualPcEvent() {
        assertEquals("发送中", draft.deliveryLabel(true))
        assertEquals("电脑已收", draft.receiptLabel(pc))
        assertEquals("等待 Codex 确认", draft.receiptLabel(pc.copy(tasks = listOf(task))))
        assertEquals("等待 Cursor 确认", task.copy(target = "cursor:uia-1").receiptLabel())
        val queue = task.copy(status = "queued")
        assertEquals(queue.statusLabel, draft.receiptLabel(pc.copy(tasks = listOf(queue))))
        assertEquals("电脑已收", draft.receiptLabel(pc.copy(tasks = listOf(task.copy(id = "other")))))
        assertEquals("执行中", task.copy(status = "tracking", turnId = "two").receiptLabel())
        val provisional = old.copy(revision = "r2", busy = true, turnId = "", text = "")
        assertFalse(draft.inTranscript(provisional, emptyList()))
        assertFalse(draft.copy(previousTurn = "").inTranscript(provisional, emptyList()))
    }

    @Test fun retriesRequireTheOriginalLiveConversation() {
        val failed = draft.copy(retry = true, rejected = true)
        assertTrue(failed.canRetry(pc, old))
        assertEquals(failed, Draft.decode(failed.encoded()))
        assertTrue(failed.copy(rejected = false).canRetry(pc, old))
        assertFalse(draft.canRetry(pc, old))
        assertFalse(failed.copy(steer = true).canRetry(pc, old))
        assertFalse(failed.canRetry(pc, old.copy(revision = "changed")))
        assertFalse(failed.canRetry(pc.copy(features = emptySet()), old))
        assertFalse(failed.canRetry(pc.disconnected("离线"), old))
        assertFalse(failed.canRetry(pc.copy(replaying = true), old))
        assertFalse(failed.canRetry(pc.copy(tasks = listOf(task)), old))
        assertFalse(failed.canRetry(pc.copy(lanes = listOf(JobLane(old.target, "s", "v", emptyList()))), old))
        assertFalse(failed.canRetry(pc.copy(turns = mapOf(old.target to old.copy(session = "other"))), old))
    }

    @Test fun missingConfirmationIsDistinctFromRejection() {
        assertEquals("发送中", draft.deliveryLabel(true))
        assertEquals("未确认接收", draft.deliveryLabel(false))
        assertEquals("未确认接收", draft.copy(retry = true).deliveryLabel(true))
        assertEquals("发送失败", draft.copy(retry = true, rejected = true).deliveryLabel(true))
        assertEquals("追加中", draft.copy(steer = true).deliveryLabel(true))
        assertEquals("追加未确认", draft.copy(steer = true, retry = true).deliveryLabel(true))
    }

    @Test fun earlyCompletionDoesNotEraseTheBubbleBeforeTheTranscriptArrives() {
        val send = draft.copy(text = task.prompt)
        assertEquals(Echo.Show, send.echo(old, null, emptyList()))
        assertEquals(Echo.Covered, send.echo(old, task, emptyList()))
        val finished = task.copy(status = "done", turnId = "two")
        val beforeView = pc.copy(tasks = listOf(finished)).activity(old)
        assertEquals(Echo.Show, send.echo(old, beforeView.task, emptyList()))
        val current = old.copy(prompt = task.prompt, turnId = "two", revision = "r2")
        assertEquals(Echo.Settled, send.echo(current, null, emptyList()))
        assertEquals(Echo.Settled, send.echo(current, finished, emptyList()))
        assertEquals(Echo.Settled, send.echo(old, task.copy(status = "failed"), emptyList()))
        assertEquals(Echo.Show, send.echo(old, task.copy(id = "other"), emptyList()))
    }

    @Test fun pcReceiptDoesNotImplyAnIdeReplyOrPermitResending() {
        val pending = task.copy(target = "cursor:uia-monitor", status = "unconfirmed",
            text = "尚未确认 Cursor 已接收，请先在电脑检查，避免重复发送。")
        assertEquals("电脑已收 · 待同步", pending.statusLabel)
        assertTrue(pending.recordText().contains("暂未同步到 Cursor 回执"))
        assertEquals("未找到 Agents 会话索引", pending.copy(text = "未找到 Agents 会话索引").recordText())
        assertEquals("发送失败", pending.copy(status = "failed").statusLabel)
        assertEquals("未确认接收", draft.deliveryLabel(false))
    }

    @Test fun onlyExplicitDeliveryFailureCanStartAnotherTask() {
        val row = obj("target" to old.target, "session" to "s", "id" to "send", "title" to "test",
            "prompt" to "新任务", "text" to "error", "at" to 100, "status" to "failed", "revision" to "r1")
        fun allowed(record: Task, draft: Draft = Draft()) =
            record.canResubmit(pc.copy(tasks = listOf(record)), old, draft)
        assertFalse(allowed(Task.read(row)))
        for (failure in listOf("execution", "unconfirmed")) assertFalse(allowed(Task.read(row.put("failure", failure))))
        val failed = Task.read(row.put("failure", "delivery"))
        assertTrue(allowed(failed))
        assertFalse(allowed(failed.copy(turnId = "one")))
        assertFalse(allowed(failed.copy(revision = "older")))
        assertFalse(allowed(failed.copy(session = "other")))
        assertFalse(allowed(failed.copy(prompt = "[REDACTED_TOKEN]")))
        assertFalse(allowed(failed, Draft("没发出的草稿")))
        assertFalse(allowed(failed, draft))
    }

    @Test fun sendingShowsNewestEvenWhenAutoFollowIsOff() {
        val anchor = ConversationAnchor()
        anchor.onSend()
        assertEquals(800, anchor.adjustment(850, 850, 50, false))
        assertEquals(0, anchor.adjustment(850, 950, 850, false))
    }
}
