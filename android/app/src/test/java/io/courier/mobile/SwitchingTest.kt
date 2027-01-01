package io.courier.mobile

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class SwitchingTest {
    private val target = "codex:local"
    private val turn = Turn(target, "同名", "a", "r1", "问题", "", false, false, "", emptyList(), false)
    private fun pc(view: Turn, agents: Boolean = false) = Pc(
        Endpoint("10.0.0.1", 8790, "a".repeat(64), "工作电脑"), online = true,
        windows = listOf(Window(view.target, view.target.substringBefore(":"), "窗口", agents)),
        features = setOf("switchAck"), lastOnline = 11, synced = setOf(view.target),
        turns = mapOf(view.target to view))
    private val a = pc(turn)
    private val b = pc(turn.copy(session = "b", revision = "r2"))
    private fun ack(request: JSONObject) = obj("type" to "switchResult", "target" to target,
        "id" to request.getString("id"), "session" to "b")

    @Test fun workbenchRechecksRejectedAgentSwitchWithoutReplayingIt() = runBlocking {
        val cursor = "cursor:uia-agents"
        val origin = pc(turn.copy(target = cursor), true).copy(features = setOf("sessionLookup", "switchAck"),
            tasks = listOf(Task("old", cursor, "b", "同名", "拉取、更新，重启", "已完成", "done", 10)))
        val destination = Destination(origin.endpoint.pin, cursor, "b", "old")
        for (session in listOf("b", "other")) {
            val states = MutableStateFlow<Pc?>(origin)
            var sends = 0
            var reads = 0
            val result = runCatching {
                destination.awaitSession(origin, states, false, refresh = {
                    reads++
                    states.value = pc(turn.copy(target = cursor, session = session, revision = "r2"), true)
                }, load = { error("direct lookup") }, switch = {
                    assertEquals("b", it.getString("key"))
                    sends++
                    error("Cursor 窗口、会话或提问已变化，请核对后再操作。")
                }, refreshMs = 50)
            }
            assertEquals(session == "b", result.isSuccess)
            assertEquals(1, sends)
            assertEquals(1, reads)
        }
    }

    @Test fun workbenchWaitsForExactViewAndDoesNotResendAfterRotationOrReconnect() = runBlocking {
        val origin = a.copy(features = setOf("sessionLookup", "switchAck"))
        val d = Destination(origin.endpoint.pin, target, "b")
        val states = MutableStateFlow<Pc?>(origin)
        var sends = 0
        suspend fun open(sent: Boolean) = d.awaitSession(origin, states, sent, refresh = { error("refresh") },
            load = { error("lookup") }, switch = { sends++ }, timeoutMs = 500)
        val first = async(start = CoroutineStart.UNDISPATCHED) { open(false) }
        assertEquals(1, sends)
        assertFalse(first.isCompleted)
        first.cancel()
        val restored = async(start = CoroutineStart.UNDISPATCHED) { open(true) }
        states.value = b
        restored.await()
        states.value = b.copy(lastOnline = 12)
        assertTrue(runCatching { open(false) }.isFailure)
        assertEquals(1, sends)
    }

    @Test fun liveViewWinsOverOldListEvenWhenTheListArrivesLater() {
        for (t in listOf(target, "cursor:uia-agents", "cursor:debug")) {
            val state = pc(turn.copy(target=t,session="b"), t.endsWith("agents")).copy(features=emptySet())
            fun row(key:String) = obj("key" to key,"title" to "同名","project" to "demo","selected" to (key=="a"))
            val after = state.update(obj("type" to "sessions","target" to t,
                "rows" to JSONArray().put(row("a")).put(row("b"))))
            assertEquals("b",after.pickerSelection(t))
            assertEquals("b",after.copy(staleSessions=setOf(t)).pickerSelection(t))
            assertNull(after.disconnected("offline").pickerSelection(t))
            assertTrue(after.sessions.getValue(t).first().selected) // untouched delta baseline
        }
    }

    @Test fun cursorUsesPickerKeyInsteadOfTranscriptOrAutomationId() {
        val t = "cursor:uia-tab"
        val live = Turn.read(obj("target" to t,"title" to "Tab","session" to "record","revision" to "r",
            "prompt" to "","text" to "","busy" to false,"stop" to false,"question" to "",
            "choices" to JSONArray(),"submit" to false,"pickerKey" to "tab","tabKey" to "automation"))
        val history = live.copy(readOnly=true,pickerKey="",session="archive")
        assertEquals("tab",pc(live).pickerSelection(t))
        assertTrue(pc(live).matchesSwitch(history,"tab",null))
        assertFalse(pc(live).matchesSwitch(history,"automation",null))
        assertTrue(pc(history).matchesSwitch(live,"history:archive",null))
        assertFalse(pc(live).matchesSwitch(history,"history:record",null))
        assertTrue(pc(live).matchesSwitch(history,"live",null))
        assertFalse(pc(live.copy(minimized=true)).matchesSwitch(history,"live",null))
        assertFalse(pc(live).matchesSwitch(live,null,null))
        assertTrue(pc(live.copy(tabKey="new")).matchesSwitch(live,null,null))
        assertFalse(pc(live.copy(tabKey="new",text="旧内容")).matchesSwitch(live,null,null))
    }

    @Test fun oldCursorTabOnlyUsesAListReadOnThatSameTab() {
        val target = "cursor:uia-legacy"
        val current = turn.copy(target=target,tabKey="runtime-B",session="transcript")
        val state = pc(current).copy(sessions=mapOf(target to listOf(Session("tab-B","同名","proj",true))),
            legacyListTabs=mapOf(target to "runtime-B"))
        assertTrue(state.matchesSwitch(current,"tab-B",null))
        assertFalse(state.copy(legacyListTabs=mapOf(target to "runtime-A")).matchesSwitch(current,"tab-B",null))
        assertFalse(state.copy(staleSessions=setOf(target)).matchesSwitch(current,"tab-B",null))
        assertFalse(state.copy(sessionRequests=mapOf(target to "pending")).matchesSwitch(current,"tab-B",null))
    }

    @Test fun switchingRequiresBothReceiptAndViewInEitherOrder() = runBlocking {
        for (early in listOf(true,false)) {
            val current = MutableStateFlow<Pc?>(a)
            val reply = CompletableDeferred<Unit>()
            var sent = 0
            val result = async(start=CoroutineStart.UNDISPATCHED) {
                confirmSwitch(a,target,"b",current) { request ->
                    sent++
                    assertEquals("b",request.getString("key"))
                    assertEquals("r1",request.getString("revision"))
                    reply.await()
                    ack(request)
                }
            }
            if (early) current.value = b else reply.complete(Unit)
            yield()
            assertFalse(result.isCompleted)
            if (early) reply.complete(Unit) else current.value = b
            result.await()
            assertEquals(1,sent)
        }
    }

    @Test fun staleViewWrongAckTimeoutDisconnectAndRejectionNeverResend() = runBlocking {
        for (mode in listOf("changed","target","id","timeout","offline","reconnected","reject","wrong-view","wrong-session")) {
            val states = MutableStateFlow<Pc?>(if (mode=="changed") b else a)
            var sent = 0
            val failure = runCatching {
                confirmSwitch(a,target,"b",states,150L) { request ->
                    sent++
                    states.value = when (mode) {
                        "offline" -> b.disconnected("offline")
                        "reconnected" -> b.copy(lastOnline=22)
                        "reject" -> error("目标已关闭")
                        "wrong-view" -> a
                        else -> b
                    }
                    when (mode) {
                        "target","id" -> ack(request).put(mode,"wrong")
                        "timeout" -> CompletableDeferred<JSONObject>().await()
                        "wrong-session" -> ack(request).put("session","other")
                        else -> ack(request)
                    }
                }
            }.exceptionOrNull()
            assertTrue(mode,failure is IllegalStateException)
            assertEquals(mode,if (mode=="changed") 0 else 1,sent)
        }
    }

    @Test fun projectAndLegacySwitchStillRequireMatchingLiveView() = runBlocking {
        val draft = turn.copy(session="",projectKey="project:new")
        assertFalse(pc(draft).matchesSwitch(turn,null,null))
        assertFalse(pc(draft).matchesSwitch(turn,"project:other",null))
        assertFalse(pc(draft.copy(session="old")).matchesSwitch(turn,"project:new",null))
        assertTrue(pc(draft).matchesSwitch(turn,"project:new",null))
        val old = a.copy(features=emptySet())
        val states = MutableStateFlow<Pc?>(old)
        confirmSwitch(old,target,"b",states) { cmd ->
            assertFalse(cmd.has("id"))
            states.value = b.copy(features=emptySet())
            null
        }
    }

    @Test fun repeatedTapsStayOpenOnFailureAndAllowExplicitRetry() = runBlocking {
        val action = SwitchAction()
        var submits = 0
        var closed = 0
        val release = CompletableDeferred<Unit>()
        repeat(3) {
            action.start(this, { submits++; release.await(); error("电脑拒绝切换") }) { closed++ }
        }
        yield()
        assertTrue(action.pending)
        assertEquals(1,submits)
        release.complete(Unit)
        yield()
        assertFalse(action.pending)
        assertEquals("电脑拒绝切换",action.problem)
        assertEquals(0,closed)
        action.start(this, { submits++ }) { closed++ }
        yield()
        assertEquals(2,submits)
        assertEquals(1,closed)
        assertEquals("",action.problem)
    }
}
