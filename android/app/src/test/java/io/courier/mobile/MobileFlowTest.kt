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

    @Test fun sameTurnHistoryFillsEmptyLiveAnswerWithoutRepeatingPrompt() {
        val turn = Turn("codex:local", "Project", "s", "rev", "继续", "", false, false,
            "", emptyList(), false, turnId = "new")
        val row = PastTurn("new", 10L, "继续", "› 读取文件", "补读到的结果", 20L)
        // The current history row is hidden as a duplicate of the live question.
        assertTrue(row.isCurrent(turn.turnId, turn.prompt, turn.text))
        assertEquals(row, turn.historyReply("codex", row))
        assertEquals(row, turn.copy(target = "cursor:uia-a").historyReply("cursor", row))
        assertNull(turn.historyReply("cursor", row))
        assertNull(turn.historyReply("tasks", row))
        assertNull(turn.historyReply("codex", row.copy(id = "old")))
        assertNull(turn.historyReply("codex", row.copy(prompt = "另一轮")))
        assertNull(turn.copy(turnId = "").historyReply("codex", row.copy(id = "")))
        assertNull(turn.historyReply("codex", row.copy(text = "")))
        assertNull(turn.copy(text = "正式结果").historyReply("codex", row))
        assertNull(turn.copy(busy = true).historyReply("codex", row))
        assertNull(turn.copy(question = "继续？").historyReply("codex", row))
        assertNull(turn.copy(questionHidden = true).historyReply("codex", row))
        assertNull(turn.copy(state = "failed").historyReply("codex", row))
        val picture = row.copy(text = "", images = listOf("b".repeat(64)))
        assertEquals(picture, turn.historyReply("codex", picture))
    }

    @Test fun pictureOnlyRepliesKeepSafeReferencesAcrossScreens() {
        val id = "a".repeat(64)
        val payload = obj("id" to "t", "target" to "codex:local", "session" to "s", "title" to "test",
            "revision" to "rev", "prompt" to "", "text" to "", "status" to "done", "at" to 1L,
            "busy" to false, "stop" to false, "question" to "", "choices" to JSONArray(), "submit" to false,
            "images" to JSONArray(listOf(id, id, "https://example.com/pic", "../file", "")))
        val turn = Turn.read(payload)
        val task = Task.read(payload)
        assertEquals(listOf(id), turn.images)
        assertEquals(turn.images, task.images)
        val history = PastTurn("t", 1L, "", "", "", 0L, payload.imageKeys())
        assertTrue(history.hasContent())
        assertTrue(history.isCurrent("t", "", "", turn.images))
        assertFalse(history.isCurrent("t", "", ""))
        assertEquals(listOf(id), task.copy(artifacts = listOf(Artifact(id,"result.PNG",512L,1L),
            Artifact("b","other.svg",100L,1L), Artifact("c","big.png",17L*1024*1024,1L))).imageArtifacts())
        payload.remove("images")
        assertTrue(Turn.read(payload).images.isEmpty())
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

    @Test fun activeTasksShareOneLabelButQueuedTasksStayDistinct() {
        for (status in listOf("running", "tracking")) {
            assertEquals("执行中", statusText(status))
            assertEquals("执行中", ActivityState(null, status).label)
        }
        assertEquals("排队中", statusText("queued"))
    }

    @Test fun activeTasksSyncWithoutOfferingToDetach() {
        val task = Task("t", "codex:local", "s", "test", "prompt", "", "queued", 100)
        for (target in listOf("codex:local", "cursor:uia-one", "cursor:cdp")) {
            for (status in listOf("sending", "queued", "running", "tracking", "question", "done", "stopped"))
                assertNull(task.copy(target = target, status = status).trackingOption())
        }
        val waiting = task.copy(target = "cursor:uia-one", desktopWait = true)
        assertEquals(TrackingOption.CancelWait, waiting.trackingOption())
        assertNull(waiting.copy(turnId = "accepted").trackingOption())
        val lost = task.copy(status = "interrupted")
        assertNull(lost.trackingOption())
        assertEquals(TrackingOption.Resume, lost.copy(turnId = "turn").trackingOption())
        assertEquals(TrackingOption.Resume, lost.copy(target = waiting.target, turnId = "turn").trackingOption())
        assertNull(lost.copy(target = "cursor:cdp", turnId = "turn").trackingOption())
    }

    @Test fun chatTaskAndNotificationUseTheSameStatus() {
        for ((status, expected) in mapOf("queued" to "排队中", "running" to "执行中",
            "tracking" to "执行中", "question" to "待回答", "stopped" to "已停止", "interrupted" to "跟踪中断")) {
            val task = Task("t", "codex:local", "s", "test", "prompt", "", status, 100)
            assertEquals(expected, task.statusLabel)
            assertEquals(expected, ActivityState(task, status).label)
            assertEquals("test · $expected", AppSettings().alert("PC", "test", status)?.text)
        }
    }

    @Test fun legacyQueueTextIsOnlyTranslatedOnReceipts() {
        val old = "已加入桌面 Codex 队列，等待原会话接收。请勿重复发送。"
        val task = Task("t", "codex:local", "s", "test", "prompt", old, "queued", 100)
        assertEquals("任务已加入 Codex 队列，请勿重复发送。", task.recordText())
        assertEquals(old, task.copy(status = "done").recordText())
        assertEquals(old, task.copy(target = "cursor:uia-one").recordText())
        assertEquals("答案已加入 Codex 队列。", serviceNotice("答案已加入桌面 Codex 队列。"))
        assertEquals("请检查远程桌面。", serviceNotice("请检查远程桌面。"))
    }

    @Test fun distinguishDeliveryFromExecutionAndLegacyMessages() {
        val o = obj("status" to "failed")
        assertEquals("failed", taskStatus(o))
        assertEquals("unconfirmed", taskStatus(o.put("failure","unconfirmed")))
        assertEquals("executionFailed", taskStatus(o.put("failure","execution")))
        assertEquals("sending", taskStatus(obj("status" to "running", "awaitingReceipt" to true)))
        assertNotEquals(statusText("failed"),statusText("executionFailed"))
    }

    @Test fun readingStopsAtAdjacentQuestionsAndSkipsCurrentLine() {
        val marks = listOf(600,30,800,240)
        assertEquals(240, readingTarget(marks,598,false))
        assertEquals(800, readingTarget(marks,602,true))
        assertNull(readingTarget(marks,30,false))
        assertNull(readingTarget(marks,800,true))
    }

    @Test fun selectingChatTextOnlyOffersCopyAndSelectAll() {
        assertTrue(isCopyAction(android.R.id.copy))
        assertTrue(isCopyAction(android.R.id.selectAll))
        assertFalse(isCopyAction(android.R.id.shareText))
        assertFalse(isCopyAction(android.R.id.cut))
        assertFalse(isCopyAction(android.R.id.paste))
        assertFalse(isCopyAction(0))
    }

    @Test fun projectShortcuts() {
        val turn = Turn("codex:local","t","a","r","","",false,false,"",emptyList(),false,workspace="project:x")
        assertEquals(commandKey("pc",turn),commandKey("pc",turn.copy(session="b")))
        assertEquals(commandKey("pc",turn),commandKey("pc",turn.copy(session="",workspace="",projectKey="project:x")))
        assertNotEquals(commandKey("pc",turn),commandKey("pc",turn.copy(workspace="project:y")))
        assertNotEquals(commandKey("pc",turn),commandKey("other",turn))
        assertEquals(standardCommands,readCommands("invalid"))
        assertEquals(emptyList<Shortcut>(),readCommands("[]"))
        assertEquals(listOf(Shortcut("测试","执行单测")), readCommands("""[{"name":"测试","text":"执行单测"}]"""))
    }

    @Test fun chunkDigestIsLowercaseAndZeroPadded() {
        val hash = java.security.MessageDigest.getInstance("SHA-256")
        hash.update("ab".toByteArray())
        hash.update("c".toByteArray())
        assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",hash.hexDigest())
    }

    @Test fun oneComposerFollowsTheCurrentSessionAndPrioritizesAnswers() {
        val turn = Turn("codex:local","t","a","r","","",false,false,"",emptyList(),false)
        val pc = Pc(Endpoint("10.1.2.3",8790,"a".repeat(64),"PC"), online = true,
            windows = listOf(Window(turn.target,"codex","Codex")), synced = setOf(turn.target),
            turns = mapOf(turn.target to turn), features = setOf("outbox"))
        val lane = JobLane(turn.target,"a","v",listOf(PendingJob("id","one")))
        assertEquals(ComposerAction.Send,pc.composerAction(turn,true,null))
        assertEquals(ComposerAction.Queue,pc.composerAction(turn.copy(busy = true),false,null))
        assertEquals(ComposerAction.Queue,pc.composerAction(turn,false,null))
        assertEquals(ComposerAction.Queue,pc.composerAction(turn,true,lane))
        assertEquals(ComposerAction.Answer,pc.composerAction(turn.copy(question = "继续？"),false,lane))
        assertNull(pc.composerAction(turn.copy(readOnly = true),false,lane))
        assertNull(pc.composerAction(turn.copy(questionHidden = true),false,lane))
        assertNull(pc.composerAction(turn.copy(session = ""),false,null))
        assertNull(pc.copy(online = false).composerAction(turn,true,null))
        assertNull(pc.copy(features = emptySet()).composerAction(turn,false,null))
    }

    @Test fun agentStatusNeedsLiveEvidenceAndDoesNotBecomeAnAnswer() {
        for (target in listOf("cursor:uia-agents", "codex:local")) {
            val frame = obj("target" to target, "title" to "Project", "session" to "chat", "turnId" to "one",
                "revision" to "same", "prompt" to "test", "text" to "", "busy" to true, "stop" to true,
                "question" to "", "choices" to JSONArray(), "submit" to false, "agentPhase" to "thinking")
            val turn = Turn.read(frame)
            val task = Task("task", target, "chat", "Project", "test", "", "running", 1,
                turnId = "one", revision = "same")
            assertEquals("正在思考", turn.liveActivityLabel(task))
            assertEquals("", turn.text)
            assertEquals("正在调用工具", turn.copy(agentPhase = "tool").liveActivityLabel(task))
            assertEquals("正在生成回复", turn.copy(agentPhase = "responding").liveActivityLabel(task))
            assertEquals("思考完成", turn.copy(agentPhase = "thought").liveActivityLabel(task))
            assertEquals("正在处理", turn.copy(agentPhase = "untrusted").liveActivityLabel(task))
            frame.remove("agentPhase")
            assertEquals("正在处理", Turn.read(frame).liveActivityLabel(null))
            assertNull(turn.copy(busy = false).liveActivityLabel(task))
            assertNull(turn.copy(question = "请回答").liveActivityLabel(task))
            assertNull(turn.copy(codexApproval = true).liveActivityLabel(task))
            assertNull(turn.copy(state = "stopped").liveActivityLabel(task))
            assertNull(turn.copy(readOnly = true).liveActivityLabel(task))
            for (status in listOf("sending", "queued", "done", "failed", "unconfirmed"))
                assertNull(turn.liveActivityLabel(task.copy(status = status)))
            assertNull(turn.copy(turnId = "new").liveActivityLabel(task))
            val early = turn.copy(turnId = "")
            assertNull(early.liveActivityLabel(null))
            assertEquals(if (early.cursorWindow) "正在思考" else null, early.liveActivityLabel(task.copy(turnId = "")))
            assertEquals(if (early.cursorWindow) "正在思考" else null,
                early.copy(revision = "busy").liveActivityLabel(task.copy(turnId = "")))
            assertNull(early.liveActivityLabel(task.copy(session = "other")))
            assertNull(early.liveActivityLabel(task.copy(prompt = "other")))
        }
    }

    @Test fun unsentDraftCanBeSentAfterTheReplyWithoutReconfirming() {
        for (target in listOf("cursor:uia-agents", "codex:local")) {
            val finished = Turn(target, "project", "chat", "done", "hi", "reply", false, false,
                "", emptyList(), false, turnId = "first")
            val draft = Draft("继续", "streaming", previousTurn = "first")
            assertTrue(ComposerAction.Send.enabled(draft, finished, null))
            assertEquals("done", draft.forComposerSend(finished, false)?.revision)
            assertEquals("done", Draft("旧草稿", "old").forComposerSend(finished, false)?.revision)
            assertEquals("streaming", draft.revision)
            assertNull(draft.copy(ticket = "sent").forComposerSend(finished, false))
            assertNull(draft.copy(queueTicket = "queued").forComposerSend(finished, false))
            assertNull(draft.forComposerSend(finished.copy(question = "确认？"), false))
            assertNull(draft.forComposerSend(finished.copy(readOnly = true), false))
            assertNull(draft.forComposerSend(finished.copy(busy = true), false))
        }
    }

    @Test fun steerFollowsStreamingUpdatesButNeverAnotherTurn() {
        val turn = Turn("codex:local", "project", "s", "updated", "task", "step", true, true,
            "", emptyList(), false, turnId = "one")
        val draft = Draft("补充要求", "first", previousTurn = "one")
        val choice = SendChoice(draft, "one", null, offerSteer = true)
        assertTrue(choice.canSteer(turn, draft, ComposerAction.Choose))
        assertEquals("updated", draft.forComposerSend(turn, true)?.revision)
        assertNull(draft.forComposerSend(turn.copy(turnId = "two"), true))
        assertNull(draft.forComposerSend(turn.copy(busy = false), true))
        assertNull(draft.forComposerSend(turn.copy(codexApproval = true), true))
        assertTrue(ComposerAction.Send.enabled(draft, turn.copy(busy = false), null))
    }

    @Test fun answerInputBelongsOnlyToTheCurrentQuestion() {
        val turn = Turn("codex:local","project","s","q1","task","",true,true,
            "请选择",emptyList(),false,turnId = "one")
        val reply = Draft("我的答案","q1",previousTurn = "one")
        assertEquals(reply, reply.answerInput(turn))
        assertEquals(Draft(), reply.answerInput(turn.copy(revision = "q2")))
        assertEquals(Draft(), reply.answerInput(turn.copy(turnId = "two")))
    }

    @Test fun steerIsBoundToAnOwnedCodexTurnAndDoesNotConsumeQueueCapacity() {
        val turn = Turn("codex:local","t","a","r","","",true,true,"",emptyList(),false,turnId = "one")
        val pc = Pc(Endpoint("10.1.2.3",8790,"a".repeat(64),"PC"), online = true,
            windows = listOf(Window(turn.target,"codex","Codex")), synced = setOf(turn.target),
            turns = mapOf(turn.target to turn), features = setOf("outbox","steer"))
        val full = JobLane(turn.target,"a","v",List(20) { PendingJob("job$it","later") })
        val draft = Draft("先运行测试","r")
        assertEquals(ComposerAction.Steer,pc.composerAction(turn,false,full))
        assertTrue(pc.canQueue(turn,false,null))
        assertTrue(ComposerAction.Steer.enabled(draft,turn,full))
        assertFalse(ComposerAction.Queue.enabled(draft,turn,full))
        assertFalse(ComposerAction.Steer.enabled(draft,turn.copy(revision = "changed"),null))
        assertEquals(ComposerAction.Queue,pc.composerAction(turn.copy(stop = false),false,null))
        assertEquals(ComposerAction.Queue,pc.composerAction(turn.copy(canSteer = false),false,null))
        val shared = Turn.read(obj("target" to turn.target, "title" to "Codex", "session" to "a", "turnId" to "one",
            "revision" to "r", "prompt" to "", "text" to "", "busy" to true, "stop" to false,
            "question" to "", "choices" to JSONArray(), "submit" to false, "canSteer" to true, "steers" to JSONArray().put(draft.text)))
        assertEquals(listOf(draft.text), shared.steers)
        assertFalse(shared.stop)
        assertEquals(ComposerAction.Steer, pc.composerAction(shared,false,full))
        assertEquals(ComposerAction.Answer, pc.composerAction(shared.copy(question = "继续？"),false,null))
        assertNull(pc.composerAction(shared.copy(readOnly = true),false,null))
        assertNull(pc.composerAction(shared.copy(questionHidden = true),false,null))
        assertNull(pc.copy(online = false).composerAction(shared,false,null))
        assertEquals(ComposerAction.Queue,pc.composerAction(turn.copy(turnId = ""),false,null))
        assertEquals(ComposerAction.Queue,pc.copy(features=setOf("outbox")).composerAction(turn,false,null))
        assertEquals(ComposerAction.Answer,pc.composerAction(turn.copy(question = "继续？"),false,full))
        assertNull(pc.composerAction(turn.copy(questionHidden = true),false,null))
        val pending = draft.copy(ticket = "id", steer = true)
        assertEquals(pending,Draft.decode(pending.encoded()))
        assertFalse(ComposerAction.Steer.enabled(pending,turn,null))
        val task = Task.read(obj("id" to "id","target" to turn.target,"session" to "a","title" to "t",
            "prompt" to "go","text" to "","at" to 0,"status" to "running","steers" to JSONArray().put(draft.text)))
        assertEquals(listOf(draft.text),task.steers)
    }

    @Test fun oneSendButtonOffersOnlyAvailableActions() {
        val turn = Turn("codex:local","project","s","rev","task","",true,false,"",emptyList(),false,
            turnId = "turn", canSteer = true)
        val pc = Pc(Endpoint("localhost",8790,"a".repeat(64),"PC"), online = true,
            windows = listOf(Window(turn.target,"codex","Codex")), synced = setOf(turn.target),
            turns = mapOf(turn.target to turn), features = setOf("outbox","steer"))
        val choice = pc.composerAction(turn,false,null)
        assertEquals(ComposerAction.Choose, choice)
        assertEquals("追加 / 排队", choice?.label)
        assertNotEquals(ComposerAction.Send.label, choice?.label)
        assertEquals("排队", pc.composerAction(turn.copy(canSteer = false),false,null)?.label)
        assertEquals("立即追加", pc.copy(features = setOf("steer")).composerAction(turn,false,null)?.label)
        val draft = Draft("测试","rev")
        val request = SendChoice(draft,turn.turnId,null,offerSteer = true)
        assertTrue(request.canSteer(turn,draft,choice))
        assertTrue(request.matches(turn,null,draft))
        assertFalse(request.canSteer(turn,draft,ComposerAction.Queue))
        assertFalse(request.canSteer(turn,draft,ComposerAction.Answer))
        assertFalse(request.canSteer(turn.copy(turnId = "other"),draft,choice))
        assertFalse(request.canSteer(turn.copy(revision = "changed"),draft,choice))
        assertFalse(request.canSteer(turn,draft.copy(text = "新消息"),choice))
        assertFalse(request.canSteer(turn,draft.copy(ticket = "sent"),choice))
        assertFalse(request.copy(offerSteer = false).canSteer(turn,draft,choice))
    }

    @Test fun sendingChoicesSurviveLateSteerAndResumeAfterApproval() {
        val turn = Turn("codex:local","project","s","rev","task","",true,false,"",emptyList(),false,
            turnId = "one", canSteer = false)
        val pc = Pc(Endpoint("localhost",8790,"a".repeat(64),"PC"), online = true,
            windows = listOf(Window(turn.target,"codex","Codex")), synced = setOf(turn.target),
            turns = mapOf(turn.target to turn), features = setOf("outbox","steer"))
        val draft = Draft("补充","rev")
        val choice = SendChoice(draft,turn.turnId,null,pc.offersSteer(turn))
        fun action(t: Turn) = pc.composerAction(t, false, null)
        assertEquals(ComposerAction.Queue,action(turn))
        assertTrue(choice.offerSteer)
        assertFalse(choice.canSteer(turn,draft,action(turn)))
        val shared = turn.copy(canSteer = true)
        assertEquals(ComposerAction.Choose, action(shared))
        assertTrue(choice.canSteer(shared,draft,action(shared)))
        assertTrue(pc.canQueue(shared,false,null))
        val approval = shared.copy(codexApproval = true)
        assertNull(action(approval))
        assertFalse(pc.offersSteer(approval))
        assertFalse(choice.canSteer(approval,draft,action(approval)))
        assertEquals("追加 / 排队", action(approval.copy(codexApproval = false))?.label)
        assertFalse(pc.offersSteer(shared.copy(question = "请确认")))
        assertFalse(pc.offersSteer(shared.copy(turnId = "")))
        assertFalse(pc.copy(features = setOf("outbox")).offersSteer(shared))
        assertFalse(pc.offersSteer(shared.copy(target = "cursor:uia-one")))
    }

    @Test fun queuedSteerUsesOnlyTheSelectedItemAtTheCurrentStreamPosition() {
        val turn = Turn("codex:local","project","s","rev","task","first",true,false,"",emptyList(),false,
            turnId = "one", canSteer = true)
        val job = PendingJob("two", "第二条")
        val lane = JobLane(turn.target,turn.session,"v1",listOf(PendingJob("one","第一条"),job))
        val pc = Pc(Endpoint("localhost",8790,"a".repeat(64),"PC"), online = true,
            windows = listOf(Window(turn.target,"codex","Codex")), synced = setOf(turn.target),
            turns = mapOf(turn.target to turn), features = setOf("outbox","steer","queueSteer"), lanes = listOf(lane))
        val selected = QueueConfirmation(QueueAction.Steer,job,lane.version,turn.revision,turn.turnId)
        fun request(current: Pc) = selected.steerCommand(current, turn.target, turn.session)
        fun updated(t: Turn) = pc.copy(turns = mapOf(turn.target to t))
        val command = request(updated(turn.copy(text = "first plus")))!!
        assertEquals("queueSteer", command.getString("type"))
        assertEquals("two", command.getString("item"))
        assertEquals("one", command.getString("turnId"))
        assertEquals("v1", command.getString("version"))
        assertFalse(command.has("text"))
        assertEquals(10, command.getInt("position"))
        assertNull(request(pc.copy(features = pc.features - "queueSteer")))
        assertNull(request(pc.copy(replaying = true)))
        assertNull(request(pc.disconnected("offline")))
        assertNull(request(pc.copy(lanes = listOf(lane.copy(version = "v2")))))
        val paused = lane.copy(heldSteer = job.id)
        assertNull(request(pc.copy(lanes = listOf(paused))))
        assertFalse(pc.canQueue(turn, false, paused))
        assertFalse(ComposerAction.Queue.enabled(Draft(text = "下一条"), turn, paused))
        assertNull(pc.composerAction(turn.copy(canSteer = false), false, paused))
        assertNull(request(pc.copy(lanes = listOf(lane.copy(items = listOf(job.copy(text = "修改")))))))
        for (changed in listOf(turn.copy(session = "other"),turn.copy(revision = "new"),turn.copy(turnId = "two"),
            turn.copy(canSteer = false),turn.copy(busy = false),turn.copy(readOnly = true),
            turn.copy(codexApproval = true),turn.copy(question = "请选择"),turn.copy(questionHidden = true))) {
            assertNull(request(updated(changed)))
        }
    }

    @Test fun queueDestructiveActionsStayBoundToTheSelectedJobAndVersion() {
        val first = PendingJob("one", "first")
        val second = PendingJob("two", "second")
        val lane = JobLane("codex:local", "s", "v1", listOf(first, second))
        val remove = QueueConfirmation(QueueAction.Remove, second, lane.version, "rev")
        assertTrue(remove.matches(lane, "stream"))
        assertEquals("cancel", remove.action.op)
        assertEquals(second.id, remove.itemId)
        assertFalse(remove.matches(null, "rev"))
        assertFalse(remove.matches(lane.copy(version = "v2"), "rev"))
        assertFalse(remove.matches(lane.copy(items = listOf(first)), "rev"))
        val skip = remove.copy(action = QueueAction.Skip, job = first)
        assertTrue(skip.matches(lane, "rev"))
        assertFalse(skip.matches(lane.copy(items = lane.items.reversed()), "rev"))
        assertEquals("skip", skip.action.op)
        assertEquals(first.id, skip.itemId)
        val resume = skip.copy(action = QueueAction.Resume)
        assertNull(resume.itemId)
        assertFalse(resume.matches(lane, "changed"))
        assertNull(skip.copy(action = QueueAction.Clear).itemId)
    }

    @Test fun queueConfirmationOnlyAcceptsTheOriginalDraftTurnAndQueue() {
        val turn = Turn("codex:local","t","a","r","","",true,false,"",emptyList(),false,turnId = "one")
        val lane = JobLane(turn.target,"a","v",listOf(PendingJob("id","one")))
        val draft = Draft("新任务","old")
        val request = SendChoice(draft,turn.turnId,lane.version,offerSteer = false)
        assertTrue(request.matches(turn.copy(revision = "streaming"),lane,draft))
        assertFalse(request.matches(turn.copy(turnId = "two"),lane,draft))
        assertFalse(request.matches(turn,lane.copy(version = "next"),draft))
        assertFalse(request.matches(turn,null,draft))
        assertFalse(request.matches(turn,lane,draft.copy(text = "其他内容")))
        assertFalse(request.matches(turn,lane.copy(items = List(20) { lane.items.single() }),draft))
        for (mode in ComposerAction.entries) {
            assertFalse(mode.enabled(Draft(" ","r"),turn,lane))
            assertFalse(mode.enabled(Draft("one","r",ticket = "pending"),turn,lane))
        }
        assertFalse(ComposerAction.Send.enabled(draft,turn,null))
        assertFalse(ComposerAction.Answer.enabled(draft,turn,lane))
        assertTrue(ComposerAction.Send.enabled(draft,turn.copy(busy = false),null))
    }

    @Test fun separateQueuesBySession() {
        val pc = Pc(Endpoint("10.1.2.3", 8790, "a".repeat(64), "PC"))
        fun lane(session: String) = obj("target" to "codex:local", "session" to session, "version" to "v",
            "items" to JSONArray().put(obj("id" to "id", "text" to session)))
        val updated = pc.update(obj("type" to "outbox", "lanes" to JSONArray().put(lane("a").put("reason","上一项已停止")).put(lane("b"))))
        assertEquals(listOf("上一项已停止",""),updated.lanes.map { it.reason })
        assertEquals(listOf("a","b"), updated.lanes.map { it.items.single().text })
        assertTrue(updated.update(obj("type" to "outbox", "lanes" to JSONArray())).lanes.isEmpty())
    }
}
