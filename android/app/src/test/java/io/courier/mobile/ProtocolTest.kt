package io.courier.mobile

import org.junit.Assert.*
import org.junit.Test
import org.json.JSONObject

class ProtocolTest {
    private val pin = "a".repeat(64)
    private val endpoint = Endpoint("10.1.2.3", 8790, pin, "work")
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
