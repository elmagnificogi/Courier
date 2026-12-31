package io.courier.mobile

import org.junit.Assert.*
import org.junit.Test

class SettingsTest {
    private val defaults = AppSettings()

    @Test fun desktopVersionUsesThePairedPcReportAndMarksOfflineValues() {
        val pc = Pc(Endpoint("host", 1, "pin", "Home"))
        fun Pc.connected(version: String) = update(obj("type" to "ready", "v" to 1,
            "name" to endpoint.name, "pin" to endpoint.pin, "version" to version))
        assertEquals("尚未获取版本", pc.desktopVersionLabel)
        assertEquals("电脑端未上报版本", pc.connected("").desktopVersionLabel)
        val home = pc.connected("0.9.9")
        val office = Pc(Endpoint("other", 2, "other-pin", "Office")).connected("0.9.1")
        assertEquals("已安装 0.9.9", home.desktopVersionLabel)
        assertEquals("已安装 0.9.1", office.desktopVersionLabel)
        val offline = home.copy(online = false)
        assertEquals("上次连接 0.9.9", offline.desktopVersionLabel)
        assertEquals("已安装 1.0.0", offline.connected("1.0.0").desktopVersionLabel)
    }

    @Test fun desktopUpdateChannelsAndOldComputersAreDistinct() {
        val pc = Pc(Endpoint("host", 1, "pin", "Home"), online = true, version = "1.0.0")
        val release = Release("1.0.2", null, true)
        val git = pc.copy(features = setOf("sourceUpdate", "restart"))
        val zip = pc.copy(features = setOf("upgrade", "restart"))
        assertTrue(pc.updateUnavailable()!!.contains("托盘"))
        assertTrue(pc.copy(features = setOf("updateDisabled")).updateUnavailable()!!.contains("关闭"))
        assertTrue(pc.copy(features = setOf("updateIncomplete")).updateUnavailable()!!.contains("缺少"))
        assertTrue(pc.copy(features = setOf("updatePlatform")).updateUnavailable()!!.contains("Windows"))
        assertNull(git.updateUnavailable())
        assertNull(zip.updateUnavailable())
        assertFalse(release.desktopUpdate(git))
        assertTrue(release.desktopUpdate(zip))
        val current = "a".repeat(40)
        val token = current + ":" + "b".repeat(40)
        val reply = obj("text" to "已是最新")
        assertNull(sourcePreview(reply).version)
        reply.put("version", "1.0.0")
        assertNull(sourcePreview(reply).token)
        for (invalid in listOf("main", "$current:$current", token + "0")) {
            assertNull(sourcePreview(reply.put("sourceToken", invalid)).version)
        }
        val preview = sourcePreview(reply.put("sourceToken", token))
        assertEquals(token, preview.token)
        assertEquals("1.0.0", preview.version)
        assertTrue(preview.text.contains("aaaaaaa → bbbbbbb"))
    }

    @Test fun existingDisplayAndConnectionDefaults() {
        assertFalse(defaults.hideIp)
        assertTrue(defaults.followReplies)
        assertEquals(listOf(HomeTab.Workbench, HomeTab.Computers, HomeTab.Tasks), defaults.visibleTabs)
        assertFalse(defaults.background)
        assertEquals(TaskAlert("PC", "开发 · 已完成"), defaults.alert("PC", "开发", "done"))
        assertEquals(TaskAlert("PC", "开发 · 待回答"), defaults.alert("PC", "开发", "question"))
    }

    @Test fun terminalApprovalUsesQuestionPreferencesAndFixedText() {
        for (kind in Approval.entries) {
            assertEquals(TaskAlert("PC · ${kind.ide} 待审批", kind.notice), defaults.alert("PC", "项目", kind.status))
            assertEquals(TaskAlert("Courier", "待审批"), defaults.copy(hideDetails = true).alert("PC", "项目", kind.status))
            assertNull(defaults.copy(questionAlerts = false).alert("PC", "项目", kind.status))
        }
    }

    @Test fun everyHomeTabCombinationPreservesVisibleSelectionOrFallsBackInOrder() {
        val tabs = HomeTab.entries
        for (mask in 0 until (1 shl tabs.size)) {
            val visible = tabs.filterIndexed { index, _ -> mask and (1 shl index) != 0 }
            val settings = tabs.fold(defaults) { state, tab -> state.showTab(tab, tab in visible) }
            assertEquals(visible, settings.visibleTabs)
            assertEquals(visible.firstOrNull(), settings.homeTab(null))
            for (page in tabs) {
                val expected = if (page in visible) page else visible.firstOrNull()
                assertEquals(expected, settings.homeTab(page))
            }
        }
    }

    @Test fun restoringOneTabLeavesOthersHiddenAndPreservesPreferences() {
        val settings = defaults.copy(background = true, hideIp = true, hiddenTabs = HomeTab.entries.toSet())
        assertNull(settings.homeTab(HomeTab.Workbench))
        val restored = settings.showTab(HomeTab.Tasks, true)
        assertEquals(listOf(HomeTab.Tasks), restored.visibleTabs)
        assertEquals(HomeTab.Tasks, restored.homeTab(null))
        assertEquals(settings, restored.showTab(HomeTab.Tasks, false))
    }

    @Test fun questionAndResultFiltersAreIndependent() {
        val questions = defaults.copy(resultAlerts = false)
        val results = defaults.copy(questionAlerts = false)
        assertNotNull(questions.alert("PC", "开发", "question"))
        assertNull(results.alert("PC", "开发", "question"))
        for (event in listOf("done", "stopped", "failed", "interrupted", "ended")) {
            assertNull(questions.alert("PC", "开发", event))
            assertNotNull(results.alert("PC", "开发", event))
        }
    }

    @Test fun privateAlertsHideBothNamesAndRespectFilters() {
        val hidden = defaults.copy(hideDetails = true)
        assertEquals(TaskAlert("Courier", "待回答"), hidden.alert("PC", "开发", "question"))
        assertEquals(TaskAlert("Courier", "任务已结束"), hidden.alert("PC", "开发", "ended"))
        assertEquals(TaskAlert("Courier", "发送失败"), hidden.alert("PC", "开发", "failed"))
        assertNull(hidden.copy(questionAlerts = false).alert("PC", "开发", "question"))
        assertNull(hidden.copy(resultAlerts = false).alert("PC", "开发", "done"))
    }
}
