package io.courier.mobile

import org.junit.Assert.*
import org.junit.Test

class SettingsTest {
    private val defaults = AppSettings()

    @Test fun existingDisplayAndConnectionDefaults() {
        assertFalse(defaults.hideIp)
        assertTrue(defaults.followReplies)
        assertFalse(defaults.background)
        assertEquals(TaskAlert("PC", "开发 · 已完成"), defaults.alert("PC", "开发", "done"))
        assertEquals(TaskAlert("PC", "开发 · 等待回答"), defaults.alert("PC", "开发", "question"))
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
