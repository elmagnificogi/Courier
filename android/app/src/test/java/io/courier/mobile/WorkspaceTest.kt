package io.courier.mobile

import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test

class WorkspaceTest {
    private val target = "codex:local"
    private val turn = Turn(target, "测试", "s", "rev", "做检查", "", false, false, "", emptyList(), false)
    private val pc = Pc(Endpoint("10.0.0.1", 8790, "a".repeat(64), "工作电脑"), online = true,
        windows = listOf(Window(target, "codex", "Codex")), synced = setOf(target), turns = mapOf(target to turn))

    @Test fun sessionFiltersRespectExistingBookmarksAndProjectSearch() {
        val marked = listOf(
            MarkedSession(Session("both", "检查更新", "src", true, projectLabel = "Courier / src"), 3),
            MarkedSession(Session("pin", "置顶记录", "src", false), 2),
            MarkedSession(Session("star", "检查版本", "docs", false), 1),
            MarkedSession(Session("plain", "更新记录", "Courier", false), 0))
        fun keys(tab: SessionFilter, query: String = "") =
            marked.matchingSessions(query).filter { tab.accepts(it.marks) }.map { it.row.key }
        assertEquals(listOf("both", "pin", "star", "plain"), keys(SessionFilter.All))
        assertEquals(listOf("both", "pin"), keys(SessionFilter.Pinned))
        assertEquals(listOf("both", "star"), keys(SessionFilter.Favorites, "检查"))
        assertEquals(listOf("both", "plain"), keys(SessionFilter.All, " courIER "))
        assertTrue(keys(SessionFilter.Pinned, "docs").isEmpty())
        assertEquals(1, marked.first().marks xor PINNED)
        assertEquals(2, marked.first().marks xor FAVORITE)
    }

    @Test fun projectPickerAndDraftScope() {
        val rows = listOf(
            Session("first", "一", "src", false, "project:first", "other / src"),
            Session("s", "二", "src", true, "project:second", "app / src"),
            Session("third", "三", "src", false, "project:second", "app / src"),
            Session("legacy", "旧版", "src", false))
        val projects = recentProjects(rows, turn, "SRC")
        assertEquals(listOf("project:second", "project:first"), projects.map { it.key })
        assertEquals(2, projects.first().count)
        assertEquals(1, recentProjects(rows, turn, " APP ").size)
        val empty = turn.copy(session = "")
        val keys = (projects.map { empty.copy(projectKey = it.key) } + empty + turn)
            .map { draftKey(pc.endpoint.pin, target, it.draftScope) }
        assertEquals(4, keys.distinct().size)
    }

    @Test fun projectKeysSurviveProtocolAndOldServersRemainReadable() {
        val row = obj("key" to "one", "title" to "对话", "project" to "src", "selected" to false)
        fun load() = pc.update(obj("type" to "sessions", "target" to target, "rows" to JSONArray().put(row)))
            .sessions.getValue(target).single()
        assertEquals("", load().projectKey)
        row.put("projectKey", "project:one").put("projectLabel", "local / src")
        assertEquals("project:one", load().projectKey)
        assertEquals("local / src", load().projectLabel)
    }

    @Test fun workbenchFindsAgentsButNeverMatchesByTitleAcrossProjects() {
        val t = "cursor:uia-agents"
        val chats = listOf(Session("keyA","SameTitle","work-alpha",false),
            Session("keyB","SameTitle","work-beta",false),Session("live","SameTitle","window",false))
        val connected = pc.copy(windows=listOf(Window(t,"cursor","demo",true)), synced=setOf(t),
            features=setOf("sessionLookup","switchAck"), turns=mapOf(t to turn.copy(target=t)),
            sessions=mapOf(t to chats))
        assertEquals(listOf("keyA","keyB"), connected.searchDesk("sametitle").map { it.dest.session })
        assertEquals("keyB", connected.searchDesk("beta").single().dest.lookupKey(connected))
        assertTrue(connected.disconnected("offline").searchDesk("beta").isEmpty())
    }

    @Test fun nativeBacklogPreventsImmediateSendEvenDuringAnIdleFrame() {
        for (t in listOf("codex:local","cursor:uia-ide","cursor:uia-agents","cursor:debug")) {
            val view = turn.copy(target=t, agentQueue=AgentQueue(2,emptyList()))
            val ready = pc.copy(windows=listOf(Window(t,t.substringBefore(":"),"test")), synced=setOf(t),
                turns=mapOf(t to view), features=setOf("outbox"))
            assertEquals(ComposerAction.Queue,ready.composerAction(view,true,null))
            assertNull(ready.copy(features=emptySet()).composerAction(view,true,null))
            assertEquals(ComposerAction.Send,ready.composerAction(view.copy(agentQueue=null),true,null))
        }
    }

    @Test fun searchKeepsHostAndSessionIdentityWithoutDuplicatingCurrentConversation() {
        val cursor = "cursor:uia-1"
        val first = pc.copy(windows = pc.windows + Window(cursor, "cursor", "cursor"),
            turns = pc.turns + (cursor to turn.copy(target = cursor, session = "tab-other")),
            synced = setOf(target, cursor), sessions = mapOf(
                target to listOf(Session("s", "当前", "Project", true), Session("old", "旧会话", "Project", false)),
                cursor to listOf(Session("tab-key", "Project", "项目", false),
                    Session("history:old", "Project", "项目", false))))
        val second = first.copy(endpoint = first.endpoint.copy(name = "家里", pin = "b".repeat(64)))
        val rows = listOf(first, second).flatMap { it.searchDesk("PROJ") }
        assertEquals(6, rows.size)
        assertEquals(6, rows.map { it.dest.tag }.distinct().size)
        assertTrue(rows.none { it.dest.session == "tab-key" })
        assertEquals(2, rows.count { it.dest == Destination(it.dest.pin, cursor, "old") })
        assertTrue(first.disconnected("离线").searchDesk("PROJ").isEmpty())
        assertTrue(first.searchDesk("无此项目").isEmpty())
    }

    @Test fun openSessionUsesTheExactDestinationEvenIfTitlesMatch() {
        val d = Destination(pc.endpoint.pin, target, "old", "task")
        val wrong = Session("different", "同名", "src", false)
        val expected = Session("old", "同名", "src", false, projectKey = "project:original")
        val ready = pc.copy(sessions = mapOf(target to listOf(wrong, expected)),
            turns = mapOf(target to turn.copy(revision = "latest")))
        val command = d.switchCommand(pc, ready)!!
        assertEquals("switch", command.getString("type"))
        assertEquals("old", command.getString("key"))
        assertEquals("latest", command.getString("revision"))
        assertEquals(target, command.getString("target"))
        assertEquals("project:original", d.copy(session = "project:original").switchCommand(pc, ready)!!.getString("key"))
        assertNull(d.switchKey(listOf(wrong)))
        assertNull(d.copy(session = "").switchKey(listOf(wrong.copy(key = ""))))
        assertNull(d.copy(session = "project:other").switchCommand(pc, ready))
        assertNull(d.copy(session = "s").switchCommand(pc, ready))
        assertNull(d.copy(pin = "b".repeat(64)).switchCommand(pc, ready))
        assertNull(d.copy(target = "other").switchCommand(pc, ready))
        assertNull(d.switchCommand(pc, ready.disconnected("离线")))
        assertNull(d.switchCommand(pc, ready.copy(lastOnline = 123)))
        assertNull(d.switchCommand(pc, ready.copy(turns = mapOf(target to turn.copy(session = "another")))))
    }

    @Test fun directSessionLookupRequiresLiveSupportedPcAndAnExactExistingChatKey() {
        val live = pc.copy(features = setOf("sessionLookup","switchAck"))
        val dest = Destination(pc.endpoint.pin,target,"old")
        assertEquals("old",dest.switchCommand(live,live)!!.getString("key"))
        assertNull(dest.lookupKey(pc))
        assertNull(dest.lookupKey(live.disconnected("离线")))
        assertNull(dest.switchCommand(live,live.copy(lastOnline=77)))
        for (key in listOf("", "live", "project:new", "history:item")) assertNull(dest.copy(session=key).lookupKey(live))
        val native = "cursor:uia-window"
        val agents = live.copy(windows=listOf(Window(native,"cursor","test",true)),synced=setOf(native),
            turns=mapOf(native to turn.copy(target=native)))
        val exact = dest.copy(target=native,session="ref")
        assertEquals("ref", exact.lookupKey(agents))
        val ide = agents.copy(windows=listOf(Window(native,"cursor","test")))
        assertNull(exact.lookupKey(ide))
        val uuid="d7c681c6-0c9c-4a6c-ba03-cfc62188dac0"
        assertEquals("history:$uuid",exact.copy(session=uuid).lookupKey(ide))
        val legacy = pc.copy(sessions = mapOf(target to listOf(Session("old","title","",false))), staleSessions=setOf(target))
        assertNull(dest.lookupKey(legacy))
    }

    @Test fun cursorHistoryStaysReadOnlyAndUnrelatedTabsAreNeverSelected() {
        val d = Destination(pc.endpoint.pin, "cursor:uia-12", "old")
        val rows = listOf(Session("tab", "同名", "", true), Session("history:old", "同名", "", false),
            Session("live", "返回当前窗口", "", false))
        assertEquals("history:old", d.switchKey(rows))
        assertEquals("tab", d.copy(session = "tab").switchKey(rows))
        assertNull(d.copy(session = "live").switchKey(rows))
        assertNull(d.copy(session = "missing").switchKey(rows))
        assertNull(d.copy(target = target).switchKey(rows))
    }

    @Test fun filtersDistinguishWaitingFromRunningAndOffline() {
        val waiting = pc.copy(turns = mapOf(target to turn.copy(busy = true, question = "请选择")))
        val queued = Task("t", target, "s", "任务", "检查", "测试结果", "queued", 100)
        val running = pc.copy(tasks = listOf(queued))
        val failed = pc.copy(tasks = listOf(queued.copy(status = "failed", prompt = turn.prompt)))
        assertTrue(DeskFilter.Questions.accepts(dashboard(waiting).single()))
        assertFalse(DeskFilter.Running.accepts(dashboard(waiting).single()))
        assertTrue(DeskFilter.Running.accepts(dashboard(running).single()))
        assertTrue(DeskFilter.Problems.accepts(dashboard(failed).single()))
        val offline = dashboard(waiting.disconnected("离线"))
        assertEquals(1, offline.count(DeskFilter.Problems::accepts))
        assertFalse(offline.any(DeskFilter.Questions::accepts))
        assertTrue(queued.matchesSearch("电脑", "结果"))
    }

    @Test fun disconnectsAndRetriesKeepCachedRowsBehindOnlineConversations() {
        val old = Task("t", target, "old", "项目旧记录", "检查", "完成", "done", 10)
        val online = pc.copy(tasks = listOf(old), sessions = mapOf(target to
            listOf(Session("search", "项目搜索结果", "", false))))
        val second = pc.copy(endpoint = pc.endpoint.copy(pin = "b".repeat(64), name = "家里"),
            turns = mapOf(target to turn.copy(title = "项目缓存", startedAt = 500, finishedAt = 600)),
            tasks = listOf(old.copy(id = "new", session = "new", at = 900, status = "running")))
        fun rows(other: Pc, query: String = "") =
            listOf(other, online).flatMap { it.searchDesk(query) }.sortedWith(deskOrder)
        val offline = second.disconnected("离线")
        val sorted = rows(offline)
        assertEquals(listOf("测试", "项目旧记录", "项目旧记录", "项目缓存", "家里"), sorted.map { it.title })
        assertEquals(listOf(0L, 10L, 900L, 600L, 0L), sorted.map { it.at })
        assertEquals("离线", sorted.single(DeskFilter.Problems::accepts).status)
        assertEquals(sorted.map { it.dest }, rows(offline.disconnected("正在重试")).map { it.dest })
        assertEquals(listOf("old", "search", "new", "s"), rows(offline, "项目").map { it.dest.session })
        val empty = offline.copy(windows = emptyList(), turns = emptyMap(), tasks = emptyList())
        assertEquals("家里", rows(empty).last().title)
        assertEquals("家里", rows(empty.copy(online = true, firstSnapshot = true)).last().title)
    }

    @Test fun replayDoesNotPromoteCachedQuestionsOrRunningTasksBeforeSync() {
        val other = pc.copy(endpoint = pc.endpoint.copy(pin = "b".repeat(64)), tasks = listOf(
            Task("q", target, "q", "提问", "检查", "?", "question", 200),
            Task("r", target, "r", "任务", "检查", "", "running", 100))).disconnected("离线")
        val ready = other.update(obj("type" to "ready", "v" to 1, "name" to "公司",
            "pin" to other.endpoint.pin, "features" to JSONArray().put("delta")))
        fun sorted(host: Pc) = (dashboard(host) + dashboard(pc)).sortedWith(deskOrder)
        assertEquals(pc.endpoint.pin, sorted(ready).first().dest.pin)
        assertFalse(sorted(ready).any { DeskFilter.Questions.accepts(it) || DeskFilter.Running.accepts(it) })
        val synced = ready.update(obj("type" to "synced", "seq" to 3, "ids" to JSONArray().put("r")))
        assertEquals("r", sorted(synced).first().dest.session)
        assertFalse(sorted(synced).any(DeskFilter.Questions::accepts))
    }

    @Test fun failedStartCannotBeRetriedInAnotherProjectByAccident() {
        val draft = turn.copy(session = "", projectKey = "project:second", prompt = "")
        val failed = Task("task", target, "project:first", "原项目", "检查", "目录失效", "failed", 100)
        val other = pc.copy(turns = mapOf(target to draft), tasks = listOf(failed))
        val row = dashboard(other).single { it.problem }
        assertFalse(row.dest.matches(other))
        val original = other.copy(turns = mapOf(target to draft.copy(projectKey = "project:first")))
        assertTrue(row.dest.matches(original))
        assertEquals("检查", dashboard(original).single { it.problem }.preview)
    }
}
