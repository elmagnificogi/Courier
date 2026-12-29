package io.courier.mobile

import org.junit.Assert.*
import org.junit.Test

class SettingsTest {
    private val defaults = AppSettings()

    @Test fun existingDisplayAndConnectionDefaults() {
        assertFalse(defaults.hideIp)
        assertTrue(defaults.followReplies)
        assertEquals(listOf(HomeTab.Workbench, HomeTab.Computers, HomeTab.Tasks), defaults.visibleTabs)
        assertFalse(defaults.background)
        assertEquals(TaskAlert("PC", "开发 · 已完成"), defaults.alert("PC", "开发", "done"))
        assertEquals(TaskAlert("PC", "开发 · 等待回答"), defaults.alert("PC", "开发", "question"))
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
        assertEquals(TaskAlert("Courier", "等待回答"), hidden.alert("PC", "开发", "question"))
        assertEquals(TaskAlert("Courier", "任务已结束"), hidden.alert("PC", "开发", "ended"))
        assertEquals(TaskAlert("Courier", "发送失败"), hidden.alert("PC", "开发", "failed"))
        assertNull(hidden.copy(questionAlerts = false).alert("PC", "开发", "question"))
        assertNull(hidden.copy(resultAlerts = false).alert("PC", "开发", "done"))
    }
}
