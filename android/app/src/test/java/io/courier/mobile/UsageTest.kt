package io.courier.mobile

import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class UsageTest {
    private val target = "codex:local"
    private fun response(vararg rows: Any) = obj("type" to "usageResult", "target" to target,
        "rows" to JSONArray(rows.toList()))

    @Test fun independentWindowsAndReset() {
        val data = response(
            obj("bucket" to "primary", "minutes" to 300, "remaining" to 0, "resetsAt" to 2000),
            obj("bucket" to "secondary", "minutes" to 10080, "remaining" to 88, "resetsAt" to 3000))
        val rows = usageWindows(data, target, 1000)
        assertEquals(listOf("5 小时", "每周"), rows.map { it.label })
        assertEquals(listOf("0%", "88%"), rows.map { it.percent })
        assertEquals(listOf(rows.last()), usageWindows(data, target, 2000))
        assertTrue(usageWindows(data, target, 3000).isEmpty())
        assertTrue(usageWindows(data, "cursor:uia-demo", 1000).isEmpty())
    }

    @Test fun weeklyPrimaryAndMissingLimits() {
        val data = response(obj("bucket" to "primary", "minutes" to 10080, "remaining" to 67),
            obj("bucket" to "secondary", "remaining" to "0"), obj("bucket" to "primary"),
            obj("bucket" to "unknown", "remaining" to 11), "not an object")
        assertEquals(listOf(UsageWindow("每周", 67.0, 0)), usageWindows(data, target, 1))
        assertTrue(usageWindows(null, target, 1).isEmpty())
        assertTrue(usageWindows(response(), target, 1).isEmpty())
        assertTrue(usageWindows(response(obj("bucket" to "primary", "remaining" to 101)), target, 1).isEmpty())
    }

    @Test fun cursorSpaceXAndOtherModels() {
        val data = response(obj("bucket" to "spacex", "remaining" to 61),
            obj("bucket" to "other", "remaining" to 50)).put("target", "cursor:uia-demo")
        val rows = usageWindows(data, "cursor:uia-demo", 1)
        assertEquals(listOf("SpaceX", "其他模型"), rows.map { it.label })
        assertEquals(listOf("61%", "50%"), rows.map { it.percent })
    }

    @Test fun cursorBucketsAndRounding() {
        val data = response(obj("bucket" to "auto", "remaining" to 99.9),
            obj("bucket" to "api", "remaining" to 0.1)).put("target", "cursor:demo")
        val rows = usageWindows(data, "cursor:demo", 1)
        assertEquals(listOf("Auto", "API"), rows.map { it.label })
        assertEquals(listOf(">99%", "<1%"), rows.map { it.percent })
    }
}
