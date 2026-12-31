package io.courier.mobile

import org.junit.Assert.*
import org.junit.Test
import org.json.JSONObject

class ProtocolTest {
    private val pin = "a".repeat(64)
    private val endpoint = Endpoint("10.1.2.3", 8790, pin, "work")
    @Test fun nativeQueueIsLiveReadOnlyAndScopedToTheSelectedAgentsChat() {
        val target = "cursor:uia-agents"
        val q = obj("count" to 2, "items" to org.json.JSONArray(listOf("重复", "重复")))
        val frame = obj("target" to target, "session" to "one", "revision" to pin, "title" to "chat",
            "prompt" to "current", "text" to "", "busy" to true, "stop" to true, "submit" to false,
            "question" to "", "choices" to org.json.JSONArray(), "agentQueue" to q)
        val update = obj("type" to "view", "view" to frame)
        val first = Pc(endpoint, online = true, windows = listOf(Window(target,"cursor","Agents",true))).update(update)
        assertEquals(2, first.queueGroups().single().count)
        assertTrue(first.lanes.isEmpty() && first.tasks.isEmpty())
        val lane = JobLane(target,"one","version",listOf(PendingJob("id","重复")))
        val mixed = first.copy(lanes=listOf(lane))
        val group = mixed.queueGroups().single()
        assertEquals(3, group.count)
        assertEquals(listOf("重复","重复"), group.turn?.agentQueue?.items)
        assertTrue(group.matches("重复"))
        q.remove("items")
        q.put("count",1)
        val collapsed = mixed.update(update)
        assertEquals(2, collapsed.queueGroups().single().count)
        assertEquals(emptyList<String>(), collapsed.turns[target]?.agentQueue?.items)
        assertTrue(first.disconnected("offline").queueGroups().isEmpty())
        frame.put("session","two")
        val switched = collapsed.update(update)
        assertEquals(2, switched.queueGroups().size)
        assertNull(switched.queueGroups().first().turn)
        frame.remove("agentQueue")
        val done = switched.update(update)
        assertNull(done.turns[target]?.agentQueue)
        assertEquals(lane, done.queueGroups().single().lane)
        assertTrue(first.update(update).queueGroups().isEmpty())
        assertNull(AgentQueue.read(frame.put("target","unsupported").put("agentQueue",q)))
        assertNull(AgentQueue.read(frame.put("target",target).put("readOnly",true)))
    }

    @Test fun nativeQueueChangesWithoutNewTurnAndClearsOnSwitchOrDequeue() {
        for (target in listOf("codex:local", "codex:window", "cursor:uia-ide", "cursor:debug")) {
            val q = obj("count" to 2, "items" to org.json.JSONArray(listOf("同一条", "同一条")))
            val frame = obj("target" to target, "session" to "a", "revision" to pin, "title" to "chat",
                "prompt" to "current", "text" to "", "busy" to true, "stop" to true, "submit" to false,
                "question" to "", "choices" to org.json.JSONArray(), "agentQueue" to q)
            val update = obj("type" to "view", "view" to frame)
            val ide = target.substringBefore(':')
            val pc = Pc(endpoint, online = true, windows = listOf(Window(target,ide,"work",true))).update(update)
            assertEquals(listOf("同一条", "同一条"), pc.queueGroups().single().turn?.agentQueue?.items)
            assertTrue(pc.lanes.isEmpty() && pc.tasks.isEmpty())
            q.put("count", 1).put("items", org.json.JSONArray(listOf("新内容")))
            val changed = pc.update(update)
            assertEquals(listOf("新内容"), changed.queueGroups().single().turn?.agentQueue?.items)
            q.remove("items")
            val folded = changed.update(update)
            assertEquals(1, folded.queueGroups().single().count)
            assertTrue(folded.queueGroups().single().turn?.agentQueue?.items?.isEmpty() == true)
            assertTrue(changed.disconnected("offline").queueGroups().isEmpty())
            frame.remove("agentQueue")
            assertTrue(changed.update(update).queueGroups().isEmpty())
            frame.put("session", "b")
            assertTrue(changed.update(update).queueGroups().isEmpty())
        }
    }

    @Test fun agentsAndLaunchArePerComputer() {
        val ready = obj("type" to "ready", "pin" to pin, "v" to 1, "name" to "work")
        val old = Pc(endpoint).update(ready)
        assertFalse("launchDesktop" in old.features)
        val pc = old.update(ready.put("features", org.json.JSONArray(listOf("launchDesktop", "launchAgents"))))
        assertTrue("launchDesktop" in pc.features && "launchAgents" in pc.features)
        val windows = pc.update(obj("type" to "windows", "windows" to org.json.JSONArray(listOf(
            obj("target" to "cursor:uia-one", "ide" to "cursor", "title" to "project - Cursor"),
            obj("target" to "cursor:uia-two", "ide" to "cursor", "title" to "Grok Build 3.36.4", "agentWindow" to true)
        )))).windows
        assertEquals(listOf(false, true), windows.map { it.agentWindow })
    }
    @Test fun suppressOnlyLegacySessionSwitchConfirmation() {
        assertFalse(showNotice("已切换本机会话。"))
        assertFalse(showNotice("已切换本机会话"))
        assertFalse(showNotice(""))
        assertTrue(showNotice("下一条消息将在「Courier」新建 Codex 会话。"))
        assertTrue(showNotice("会话状态已变化。"))
    }

    @Test fun nativeQuestionAndReceipt() {
        val view = obj("target" to "codex:local", "title" to "test", "session" to "s", "revision" to pin,
            "prompt" to "test", "text" to "", "busy" to true, "stop" to false, "submit" to false,
            "question" to "请选择", "choices" to org.json.JSONArray(listOf("一", "二")),
            "asyncQuestion" to true, "questionHint" to "第 1 / 2 题")
        val pc = Pc(endpoint).update(obj("type" to "view", "view" to view))
        val turn = pc.turns.getValue("codex:local")
        assertTrue(turn.asyncQuestion)
        assertEquals("第 1 / 2 题", turn.questionHint)
        assertEquals(listOf("一", "二"), turn.choices)
        val ack = pc.update(obj("type" to "controlResult", "id" to "answer", "ok" to true))
        assertEquals("answer", ack.controlId)
        assertTrue(ack.controlOk)
        assertFalse(ack.update(obj("type" to "controlResult", "id" to "other", "ok" to false)).controlOk)
    }
    @Test fun nativeCursorCardAndReadOnlyHistory() {
        val turn = Turn.read(obj("target" to "cursor:uia-test", "session" to "one", "revision" to pin,
            "title" to "demo", "prompt" to "test", "text" to "进度", "question" to "选择",
            "choices" to org.json.JSONArray(listOf("甲", "乙")), "selected" to org.json.JSONArray(listOf(0)),
            "freeform" to true, "busy" to true, "stop" to false, "submit" to true))
        assertTrue(turn.canAnswer && turn.freeform && turn.submit)
        assertEquals(listOf(0), turn.selected)
        assertFalse(turn.copy(readOnly = true).canAnswer)
        assertFalse(Task("a", turn.target, "one", "test", "test", "旧消息", "running", 42).showsCurrentTurn(turn))
    }
    private fun questionPc(turn: Turn) = Pc(endpoint, online = true, synced = setOf(turn.target),
        windows = listOf(Window(turn.target, "test", turn.title)), turns = mapOf(turn.target to turn))

    @Test fun cursorApprovalIsOnlyAStatusNotice() {
        val row = obj("target" to "cursor:uia-one", "title" to "test", "session" to "s", "turnId" to "round",
            "revision" to pin, "prompt" to "", "text" to "未标记内容", "question" to "旧问题", "cursorApproval" to true,
            "busy" to true, "stop" to true, "submit" to true, "freeform" to true,
            "choices" to org.json.JSONArray(listOf("旧选项")), "selected" to org.json.JSONArray(listOf(0)))
        val turn = Turn.read(row)
        val pc = questionPc(turn)
        assertTrue(turn.text.isEmpty())
        assertTrue(turn.cursorApproval && turn.choices.isEmpty() && !turn.stop && !turn.submit)
        assertFalse(turn.canAnswer || turn.canWriteAnswer || turn.canQuickReply || turn.canQuickSubmit)
        assertNull(pc.composerAction(turn, false, null))
        assertNull(AnswerTarget(pin, turn, null).control(pc, "已失效"))
        assertEquals("Cursor 终端命令待审批。", turn.question)
        assertEquals("Cursor 待审批", pc.activity(turn).label)
        assertTrue(pc.activity(turn).pending)
        val task = Task.read(row.put("id", "t").put("status", "question").put("at", 1))
        assertEquals("Cursor 待审批", task.statusLabel)
        assertTrue(task.unfinished)
        assertEquals(turn.question, task.text)
        assertFalse(Task.read(row.put("status", "done")).cursorApproval)
        assertTrue(Turn.read(row.put("cursorApproval", false)).canAnswer)
    }

    @Test fun cursorApprovalShowsOnlyMarkedProgressForAnIdentifiedNativeTurn() {
        val progress = "已读取项目\n\n› 核对文件\n\n需要确认下一步"
        val row = obj("target" to "cursor:uia-one", "title" to "test", "session" to "s", "turnId" to "round",
            "revision" to pin, "prompt" to "检查项目", "text" to progress, "busy" to true,
            "id" to "task", "status" to "question", "at" to 1, "cursorApproval" to true, "cursorProgress" to true,
            "command" to "private-command", "cwd" to "private-directory", "challenge" to "private-challenge",
            "questionHint" to "private-hint", "choices" to org.json.JSONArray(listOf("private-choice")),
            "freeform" to true, "submit" to true, "stop" to true)
        val turn = Turn.read(row)
        val task = Task.read(row)
        assertEquals(progress, turn.text)
        assertEquals(progress, task.recordText())
        assertFalse(task.showsCurrentTurn(turn))
        assertEquals(Approval.Cursor.notice, turn.question)
        assertTrue(turn.questionHint.isEmpty() && turn.choices.isEmpty())
        assertFalse(turn.canAnswer || turn.freeform || turn.stop || turn.submit)
        for ((key, value) in listOf("cursorProgress" to false, "cursorProgress" to "true", "turnId" to "",
            "session" to " ", "target" to "cursor:debug", "target" to "cursor:uia-", "text" to obj("k" to "v"))) {
            val invalid = JSONObject(row.toString()).put(key, value)
            assertTrue(Turn.read(invalid).text.isEmpty())
            assertEquals(Approval.Cursor.notice, Task.read(invalid).text)
        }
        val pc = questionPc(turn).copy(tasks = listOf(task))
        val bytes = SnapshotCodec.encode(pc, 4096, 1000)!!
        assertFalse(bytes.decodeToString().contains("private-"))
        assertFalse(bytes.decodeToString().contains("已读取项目"))
        val offline = SnapshotCodec.decode(Pc(endpoint), bytes, 1010, 1)
        assertTrue(offline.turns.getValue(turn.target).text.isEmpty())
        assertEquals(Approval.Cursor.notice, offline.tasks.single().text)
    }

    private val cursorNotice = Turn("cursor:uia-one", "test", "s", pin, "", "", true, false,
        Approval.Cursor.notice, emptyList(), false, turnId = "round", cursorApproval = true)
    private fun reviewPc(turn: Turn = cursorNotice) = questionPc(turn).copy(features = setOf("cursorReview"))
    private fun inspected(target: ReviewTarget, requestId: String = "i") = CommandReview.read(target,
        obj("type" to "cursorReviewResult", "id" to requestId, "challenge" to "c".repeat(64),
            "command" to "  first line\nsecond line ", "cwd" to "Cursor 默认目录（工作区 A）"), requestId, 100L)!!

    @Test fun commandReviewIsBoundToDeviceIdeAndLiveRequest() {
        val codex = cursorNotice.copy(target = "codex:local", codexApproval = true, cursorApproval = false, commandReview = true)
        val pc = questionPc(codex).copy(features = setOf("cursorReview", "codexReviewSetup"))
        assertNull(ReviewTarget.current(pc, codex.target))
        val granted = pc.update(obj("type" to "codexReviewAccess", "enabled" to true))
        val target = ReviewTarget.current(granted, codex.target)!!
        assertEquals("codexReview", target.message("inspect").getString("type"))
        val result = obj("type" to "cursorReviewResult", "id" to "read", "command" to "git status",
            "cwd" to "C:/test", "challenge" to "c".repeat(64))
        assertNull(CommandReview.read(target, result, "read", 100))
        val card = CommandReview.read(target, result.put("type","codexReviewResult"), "read", 100)!!
        assertNotNull(card.confirm(target, ReviewChoice.AllowOnce, 200))
        assertNull(card.confirm(target, ReviewChoice.AllowOnce, 201))
        assertNull(ReviewTarget.current(granted.copy(turns = mapOf(codex.target to codex.copy(commandReview = false))), codex.target))
        val cursor = reviewPc()
        val agents = cursor.copy(windows = cursor.windows.map { it.copy(agentWindow = true) })
        assertNull(ReviewTarget.current(agents, cursorNotice.target))
        assertNotNull(ReviewTarget.current(agents.copy(features = agents.features + "agentReview"), cursorNotice.target))
    }

    @Test fun pairedPhoneCanReviewWithoutSeparateSetup() {
        val pc = reviewPc().copy(features = setOf("cursorReview", "agentReview", "codexReview"))
        assertNotNull(ReviewTarget.current(pc, cursorNotice.target))
        val codex = cursorNotice.copy(target = "codex:local", codexApproval = true, cursorApproval = false, commandReview = true)
        val codexPc = questionPc(codex).copy(features = pc.features)
        assertNotNull(ReviewTarget.current(codexPc, codex.target))
        assertNull(ReviewTarget.current(codexPc.disconnected("offline"), codex.target))
    }

    @Test fun legacyPcCanChangeReviewAccessWithoutLosingThePendingTurn() {
        val target = cursorNotice.target
        val waiting = reviewPc().copy(features = setOf("cursorReviewSetup", "files"))
        val enable = obj("type" to "cursorReviewAccess", "enabled" to true)
        assertNull(ReviewTarget.current(waiting, target))
        assertTrue(waiting.cursorReviewHint(cursorNotice).contains("更新"))
        val granted = waiting.update(enable)
        assertEquals(waiting.turns, granted.turns)
        assertTrue("files" in granted.features)
        assertNotNull(ReviewTarget.current(granted, target))
        val revoked = granted.update(obj("type" to "cursorReviewAccess", "enabled" to false))
        assertEquals(waiting, revoked)
        assertNull(ReviewTarget.current(revoked, target))
        assertEquals(waiting, granted.update(obj("type" to "cursorReviewAccess", "enabled" to "true")))
        val offline = waiting.disconnected("offline")
        assertEquals(offline, offline.update(enable))
        val legacy = waiting.copy(features = emptySet())
        assertEquals(legacy, legacy.update(enable))
        val agents = granted.copy(windows = granted.windows.map { it.copy(agentWindow = true) })
        assertNull(ReviewTarget.current(agents, target))
        assertTrue(agents.cursorReviewHint(cursorNotice).contains("Agents"))
    }

    @Test fun cursorReviewRequiresFreshLiveNoticeAndIsNeverAQuickAnswer() {
        val pc = reviewPc()
        val target = ReviewTarget.current(pc, cursorNotice.target)!!
        assertFalse(cursorNotice.canAnswer || cursorNotice.canQuickReply || cursorNotice.canQuickSubmit)
        for (other in listOf(pc.copy(features = emptySet()), pc.copy(online = false), pc.copy(synced = emptySet()),
            reviewPc(cursorNotice.copy(cursorApproval = false)), reviewPc(cursorNotice.copy(readOnly = true)),
            reviewPc(cursorNotice.copy(minimized = true)), reviewPc(cursorNotice.copy(busy = false)),
            reviewPc(cursorNotice.copy(codexApproval = true)), reviewPc(cursorNotice.copy(turnId = "")))) {
            assertNull(ReviewTarget.current(other, cursorNotice.target))
        }
        for (other in listOf(pc.copy(lastOnline = 123L), reviewPc(cursorNotice.copy(session = "b")),
            reviewPc(cursorNotice.copy(turnId = "next")), reviewPc(cursorNotice.copy(revision = "b".repeat(64))),
            reviewPc(cursorNotice.copy(state = "running")))) {
            val card = inspected(target)
            assertNull(card.confirm(ReviewTarget.current(other, target.target), ReviewChoice.AllowOnce, 101))
            assertNull(card.confirm(target, ReviewChoice.AllowOnce, 102))
        }
        assertNull(inspected(target).confirm(target, ReviewChoice.Deny, 30100))
    }

    @Test fun reviewIsReadExplicitlyAndOneDecisionConsumesIt() {
        val target = ReviewTarget.current(reviewPc(), cursorNotice.target)!!
        for (choice in ReviewChoice.entries) {
            val read = target.message("inspect")
            assertEquals("cursorReview", read.getString("type"))
            assertEquals("inspect", read.getString("action"))
            assertFalse(read.has("challenge") || read.has("confirm"))
            val card = inspected(target, read.getString("id"))
            assertEquals("  first line\nsecond line ", card.command)
            assertEquals("Cursor 默认目录（工作区 A）", card.cwd)
            val result = card.confirm(target, choice, 30099)!!
            assertNotEquals(read.getString("id"), result.getString("id"))
            assertEquals(choice.action, result.getString("action"))
            assertTrue(result.getBoolean("confirm"))
            assertEquals("c".repeat(64), result.getString("challenge"))
            assertFalse(result.has("command") || result.has("cwd") || result.has("reply"))
            assertNull(card.confirm(target, ReviewChoice.Deny, 30099))
        }
        val reply = obj("type" to "cursorReviewResult", "id" to "i", "command" to "text", "cwd" to "dir")
        assertNull(CommandReview.read(target, reply, "i", 100))
        assertNull(CommandReview.read(target, reply.put("challenge", pin), "other", 100))
        assertNull(CommandReview.read(target, reply.put("command", "a\u202eb"), "i", 100))
        assertEquals("手机配对已失效，请重新连接。", CommandReview.error("手机配对已失效，请重新连接。"))
        assertFalse(CommandReview.error("unexpected value").contains("unexpected"))
    }

    @Test fun codexApprovalSuppressesStaleChoicesAndAllReplyPathsEvenWithBlankQuestion() {
        val row = obj("target" to "codex:local", "title" to "test", "session" to "s", "turnId" to "round",
            "revision" to pin, "prompt" to "", "text" to "旧内容", "question" to "", "codexApproval" to true,
            "cursorProgress" to true,
            "questionHint" to "旧提示", "asyncQuestion" to true, "questionHidden" to true,
            "busy" to true, "stop" to true, "submit" to true, "freeform" to true,
            "choices" to org.json.JSONArray(listOf("旧选项")), "selected" to org.json.JSONArray(listOf(0)))
        val turn = Turn.read(row)
        val pc = questionPc(turn).copy(features = setOf("outbox", "steer"))
        assertTrue(turn.codexApproval && !turn.cursorApproval)
        assertEquals("Codex 正在等待审批。", turn.question)
        assertEquals("Codex 待审批", pc.activity(turn).label)
        assertTrue(turn.text.isEmpty() && turn.questionHint.isEmpty() && turn.choices.isEmpty())
        assertFalse(turn.asyncQuestion || turn.questionHidden || turn.stop || turn.submit || turn.freeform)
        assertFalse(turn.canAnswer || turn.canWriteAnswer || turn.canQuickReply || turn.canQuickSubmit)
        assertNull(AnswerTarget(pin, turn, null).control(pc, "旧回答"))
        assertNull(pc.composerAction(turn, true, null))
        assertFalse(pc.canQueue(turn, false, null))
        val task = Task.read(row.put("id", "t").put("status", "question").put("at", 1))
        assertTrue(task.codexApproval && task.unfinished)
        assertEquals("Codex 待审批", task.statusLabel)
        assertEquals(turn.question, task.text)
        assertFalse(Task.read(row.put("status", "done")).codexApproval)
        assertTrue(Turn.read(row.put("codexApproval", false).put("question", "请回答").put("questionHidden", false)).canWriteAnswer)
    }

    @Test fun approvalNoticeMatchesTaskAndViewForOnlyOneTurn() {
        val dest = Destination(pin, "cursor:uia-one", "s", "t")
        val item = InboxItem(dest, "Cursor", "approval", "round")
        assertTrue(item.sameApproval(dest.copy(task = "turn:round"), "round"))
        assertTrue(item.copy(status = Approval.Codex.status).sameApproval(dest, "round"))
        assertFalse(item.sameApproval(dest, "another"))
        assertFalse(item.sameApproval(dest.copy(session = "other"), "round"))
        assertFalse(item.copy(status = "question").sameApproval(dest, "round"))
    }

    @Test fun singleAndSequentialRepliesDoNotSendGroup() {
        val cursor = Turn("cursor:uia-one", "test", "s", pin, "", "", true, false,
            "输入路径", emptyList(), false, freeform = true)
        val codex = cursor.copy(target = "codex:local", freeform = false)
        for (turn in listOf(cursor, codex, codex.copy(asyncQuestion = true), cursor.copy(target = "codex:debug"),
            cursor.copy(target = "cursor:debug"))) {
            assertTrue(turn.canQuickReply)
            val form = AnswerTarget(pin, turn, null)
            val message = form.control(questionPc(turn), "  自定义方案  ")!!
            assertEquals(-3, message.getInt("index"))
            assertEquals("自定义方案", message.getString("reply"))
            assertFalse(message.has("group"))
            assertNull(AnswerTarget(pin, turn, 1).control(questionPc(turn), "误投"))
            assertNull(form.control(questionPc(turn), "  "))
            assertNull(form.control(questionPc(turn), "a".repeat(16001)))
        }
        assertFalse(cursor.copy(freeform = false).canQuickReply)
        assertFalse(cursor.canQuickSubmit)
        val answered = cursor.copy(customAnswered = listOf(1), submit = true)
        assertTrue(answered.canQuickSubmit)
        assertFalse(answered.copy(readOnly = true).canQuickSubmit)
    }

    @Test fun groupedCursorReplyIsBoundToItsOriginalQuestion() {
        val turn = Turn.read(obj("target" to "cursor:uia-test", "session" to "one", "revision" to pin,
            "turnId" to "turn", "title" to "demo", "prompt" to "", "text" to "", "question" to "两题",
            "choices" to org.json.JSONArray(), "freeform" to true, "freeformGroup" to 1,
            "freeformGroups" to org.json.JSONArray(listOf(1, 3)), "customAnswered" to org.json.JSONArray(listOf(3)),
            "busy" to true, "stop" to false, "submit" to false))
        assertEquals(1, turn.freeformGroup)
        assertEquals(listOf(1, 3), turn.customTargets)
        assertFalse(turn.canQuickReply)
        assertFalse(turn.canQuickSubmit)
        assertTrue(turn.copy(submit = true).canQuickSubmit)
        val form = AnswerTarget(pin, turn, 3)
        val message = form.control(questionPc(turn.copy(freeform = false)), "方案")!!
        assertEquals(3, message.getInt("group"))
        assertEquals(pin, message.getString("revision"))
        assertNull(AnswerTarget(pin, turn, 2).control(questionPc(turn), "错题"))
        assertNull(AnswerTarget(pin, turn, null).control(questionPc(turn), "缺少题号"))
        assertNull(form.control(questionPc(turn).copy(online = false), "离线"))
        for (changed in listOf(turn.copy(readOnly = true), turn.copy(minimized = true),
            turn.copy(session = "two"), turn.copy(turnId = "other"), turn.copy(revision = "new"),
            turn.copy(freeformGroups = listOf(1)), turn.copy(question = ""))) {
            assertNull(form.control(questionPc(changed), "过期"))
        }
    }

    @Test fun pairing() {
        val token = "b".repeat(64)
        val qr = endpoint.saved().put("v", 1).put("token", token)
        val (pc, key) = Endpoint.pairing(qr.toString())
        assertEquals(endpoint, pc)
        assertEquals(token, key)
        assertFalse(pc.saved().has("token"))
        for (value in listOf("127.0.0.1", "0.0.0.0", "10.0.0.300", "evil/path", "example.com")) {
            assertTrue(runCatching { Endpoint.pairing(qr.put("host", value).toString()) }.isFailure)
        }
    }
    @Test fun desktopWaitIsNotAnAcceptedCursorTask() {
        val target = "cursor:uia-test"
        val row = obj("id" to "t", "target" to target, "session" to "s", "title" to "demo",
            "prompt" to "new", "text" to "等待", "status" to "queued", "at" to 500, "awaitingReceipt" to true)
        val turn = Turn(target, "demo", "s", pin, "old", "previous", false, false, "", emptyList(), false, startedAt = 100)
        val legacy = Task.read(row)
        assertTrue(legacy.waitingForDesktop)
        row.remove("awaitingReceipt")
        val wait = Task.read(row.put("waitingForDesktop", true))
        val pc = Pc(endpoint, online = true, windows = listOf(Window(target, "cursor", "Cursor")),
            turns = mapOf(target to turn), synced = setOf(target), tasks = listOf(wait))
        assertEquals("queued", wait.status)
        assertTrue(wait.inFlight)
        assertFalse(wait.showsCurrentTurn(turn))
        assertFalse(turn.copy(questionHint = wait.text).showHint(wait))
        assertTrue(turn.copy(questionHint = "请重新打开聊天面板").showHint(wait))
        assertEquals("未发送 · 等待解锁", pc.activity(turn).label)
        assertEquals(wait.statusLabel, dashboard(pc).single().status)
        assertEquals(wait.startedAt, dashboard(pc).single().since)
        val snapshot = SnapshotCodec.encode(pc, 4096, 1000)!!
        assertTrue(SnapshotCodec.decode(Pc(endpoint), snapshot, 1010, 1).tasks.single().waitingForDesktop)
        assertFalse(wait.copy(status = "running").waitingForDesktop)
        assertFalse(wait.copy(turnId = "accepted").waitingForDesktop)
        assertEquals("排队中", wait.copy(target = "codex:local").statusLabel)
        assertFalse(Task.read(row.put("awaitingReceipt", true).put("waitingForDesktop", false)).waitingForDesktop)
    }
    @Test fun queuedTaskFollowsOldReplyOnlyInItsSession() {
        val old = Turn("codex:local", "test", "s", pin, "old", "previous", false, false, "", emptyList(), false)
        val queued = Task("t", "codex:local", "s", "test", "new", "waiting", "queued", 42)
        assertTrue(queued.inFlight)
        assertFalse(queued.showsCurrentTurn(old))
        assertTrue(queued.awaitingView(old))
        assertFalse(queued.awaitingView(old.copy(session = "other")))
        assertFalse(queued.copy(status = "tracking").showsCurrentTurn(old))
        assertFalse(queued.showsCurrentTurn(old.copy(session = "other")))
        assertFalse(queued.copy(status = "failed").inFlight)
    }
    @Test fun delayedTaskUpdatesCannotSplitTheQuestionFromItsButtons() {
        val target = "codex:local"
        val old = Turn(target, "test", "s", pin, "old", "previous", false, false, "", emptyList(), false)
        val card = old.copy(prompt = "new", text = "进度", question = "选哪个？", choices = listOf("甲", "乙"), asyncQuestion = true)
        val transcript = Task("t", target, "s", "test", "new", "进度\n选哪个？\n甲\n乙", "tracking", 42)
        for (status in listOf("tracking", "running", "done", "question")) {
            val task = transcript.copy(status = status)
            assertFalse(task.showsCurrentTurn(old))
            assertFalse(task.showsCurrentTurn(card))
        }
        assertFalse(transcript.copy(status = "queued").showsCurrentTurn(card))
        assertTrue(transcript.copy(target = "cursor:1").showsCurrentTurn(old.copy(target = "cursor:1")))
    }
    @Test fun isolatedHistory() {
        val task = obj("type" to "task", "task" to obj("id" to "123", "target" to "codex:A", "title" to "Test",
            "session" to "s1", "prompt" to "hello", "text" to "one", "status" to "running", "at" to 12))
        val pc = Pc(endpoint).update(task)
        task.getJSONObject("task").put("text","done").put("status","done")
        val next = pc.update(task).update(JSONObject(task.toString()))
        assertEquals(1, next.tasks.size)
        assertEquals("one", pc.tasks.single().text)
        assertEquals("done", next.tasks.single().text)
        val updated = Turn("codex:A", "Test", "s1", pin, "hello", "ok", false, false, "", emptyList(), false)
        assertFalse(next.tasks.single().showsCurrentTurn(updated))
        assertTrue(next.tasks.single().showsCurrentTurn(updated.copy(text = "done")))
        assertTrue(Pc(endpoint.copy(pin = "c".repeat(64))).tasks.isEmpty())
        assertTrue(runCatching { pc.update(obj("type" to "ready", "pin" to "c".repeat(64), "v" to 1)) }.isFailure)
    }
    @Test fun copyOnlyCompleteCodeBlocksWithoutFenceOrLanguage() {
        val source = "示例\n```kt\n  val x = 1\n```\n~~~\n中文\n~~~\n```\n未完成"
        assertEquals(listOf("  val x = 1", "中文"), codeBlocks(source))
    }
}
