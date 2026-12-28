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
