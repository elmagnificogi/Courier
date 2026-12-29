package io.courier.mobile

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import javax.crypto.spec.SecretKeySpec

class TaskLifecycleTest {
    private val endpoint = Endpoint("10.0.0.1", 8790, "a".repeat(64), "家里")
    private val target = "codex:local"
    private val view = Turn(target, "新对话", "session", "control-token", "你好", "你好，有什么可以帮你的？",
        false, false, "", emptyList(), false, turnId = "turn2", startedAt = 3000, finishedAt = 4000)
    private val task = Task("t", target, view.session, view.title, view.prompt, view.text, "done", 4050,
        startedAt = 2970, seq = 22, turnId = "turn2", revision = "old-control-token")
    private val pc = Pc(endpoint, online = true, windows = listOf(Window(target, "codex", "Codex")),
        turns = mapOf(target to view), tasks = listOf(task), synced = setOf(target), sequence = 22)

    @Test fun punctuationAndQuotedStatusesNeverOverrideAnEvent() {
        assertEquals("done", pc.activity(view).state)
        assertFalse(pc.activity(view.copy(text = "把提示语改成任务已停止。")).pending)
        assertTrue(pc.activity(view.copy(busy = true, question = "选择一项")).pending)
        val queued = pc.copy(tasks = listOf(task.copy(id = "q", turnId = "", status = "queued", startedAt = 5000)))
        assertEquals("queued", queued.activity(view).state)
        assertEquals(1, dashboard(queued).single().rank)
    }

    @Test fun samePromptDoesNotResurrectAnOlderFailure() {
        val old = task.copy(status = "failed", turnId = "turn1")
        assertNull(pc.copy(tasks = listOf(old)).activity(view).task)
        assertFalse(old.copy(turnId = "", at = 2999).matches(view))
        assertFalse(old.copy(turnId = "", revision = "").matches(view))
        assertTrue(old.copy(turnId = "", revision = view.revision).matches(view))
        assertFalse(task.matches(view.copy(session = "other")))
        assertFalse(task.matches(view.copy(target = "cursor:uia-42")))
    }

    @Test fun retentionAndReplayDoNotLoseUnresolvedTasksOrResurrectPrunedOnes() {
        val pending = listOf("running", "tracking", "queued", "question").map { task.copy(id = it, status = it) }
        val ended = (1..230).map { task.copy(id = "done-$it", at = task.at + it) }
        val retained = retainTasks(pending + ended)
        assertEquals(204, retained.size)
        assertTrue(retained.containsAll(pending))
        assertFalse(retained.contains(ended.first()))
        val replay = pc.copy(tasks = pending + task.copy(seq = 99), replaying = true)
        val synced = replay.update(obj("type" to "synced", "seq" to 24, "ids" to JSONArray(listOf("queued"))))
        assertEquals(setOf("queued", "t"), synced.tasks.map { it.id }.toSet())
    }

    @Test fun lookupUsesTaskOrNativeIdAndRejectsAmbiguousLegacyMessages() {
        val row = PastTurn(view.turnId, 3000, view.prompt, "", view.text, 4000)
        val rows = listOf(row.copy(id = "other"), row)
        assertEquals(row, findHistoryRow(rows, "codex", task))
        assertNull(findHistoryRow(rows, "codex", task.copy(turnId = "")))
        assertNull(findHistoryRow(rows, "tasks", task))
        assertEquals("t", findHistoryRow(listOf(row.copy(id = task.id)), "tasks", task)?.id)
    }

    @Test fun cacheIsScopedEncryptedExpiringAndCannotBeUsedForControl() {
        assertFalse(AppSettings().cacheEnabled)
        val raw = SnapshotCodec.encode(pc, 4096, 1000)!!
        assertFalse(raw.decodeToString().contains("control-token"))
        assertFalse(raw.decodeToString().contains(endpoint.host))
        val key = SecretKeySpec(ByteArray(32) { it.toByte() }, "AES")
        val sealed = SnapshotCodec.seal(raw, key, endpoint.pin)
        assertFalse(sealed.decodeToString().contains(view.text))
        assertThrows(Exception::class.java) { SnapshotCodec.open(sealed, key, "b".repeat(64)) }
        val data = SnapshotCodec.open(sealed, key, endpoint.pin)
        val off = SnapshotCodec.decode(Pc(endpoint), data, 1010, 1)
        assertEquals(pc.sequence, off.sequence)
        assertEquals(task.turnId, off.tasks.single().turnId)
        assertFalse(off.live(target))
        assertTrue(off.turns.getValue(target).readOnly)
        assertEquals(view.text, off.turns.getValue(target).text)
        assertThrows(IllegalArgumentException::class.java) { SnapshotCodec.decode(pc, raw, 86401001, 1) }
        val truncated = SnapshotCodec.encode(pc.copy(tasks = listOf(task.copy(text = "z".repeat(8000)))), 2048, 1000)!!
        assertEquals(0, JSONObject(truncated.decodeToString()).getLong("sequence"))
    }

    @Test fun automaticChecksUseAFullDayAndHandleClockChanges() {
        val last = 200000000L
        assertTrue(checkDue(0, last))
        assertFalse(checkDue(last, last))
        assertFalse(checkDue(last, last + 86399999))
        assertTrue(checkDue(last, last + 86400000))
        assertTrue(checkDue(last, last - 1))
    }

    @Test fun cachedReleaseOnlyMarksKnownOlderTargetsWithInstallers() {
        val latest = Release("0.3.1", "a".repeat(64), true)
        assertEquals(latest, Release.decode(latest.encode()))
        assertNull(Release.decode("broken"))
        assertNull(Release.decode(null))
        assertTrue(latest.desktopUpdate("0.3.0"))
        assertFalse(latest.desktopUpdate("0.3.1"))
        assertFalse(latest.desktopUpdate(""))
        assertFalse(latest.copy(desktop = false).desktopUpdate("0.2.0"))
        assertTrue(latest.phoneUpdate("0.3.0"))
        assertFalse(latest.copy(apkHash = null).phoneUpdate("0.3.0"))
    }

    @Test fun releaseVersionsAndMetadataAreStrict() {
        assertTrue(newer("0.10.0", "0.9.0"))
        assertTrue(newer("0.3.0", "0.3.0-dev"))
        assertFalse(newer("0.2.0", "0.3.0-dev"))
        assertFalse(newer("0.2.0", "0.2.0"))
        assertFalse(newer("test", "0.2.0"))
        val asset = obj("name" to "Courier-Android-v0.3.0.apk", "digest" to "sha256:" + "a".repeat(64))
        val data = obj("tag_name" to "v0.3.0", "assets" to JSONArray().put(asset))
        assertEquals("a".repeat(64), readRelease(data).apkHash)
        assertNull(readRelease(data.put("assets", JSONArray().put(asset).put(asset))).apkHash)
        assertThrows(IllegalStateException::class.java) { readRelease(data.put("prerelease", true)) }
    }

    @Test fun computersAndNotificationDestinationsAreIndependent() {
        val other = pc.copy(endpoint = endpoint.copy(pin = "b".repeat(64), name = "办公室"))
        val ordered = AppSettings(pcOrder = listOf(other.endpoint.pin, endpoint.pin)).ordered(listOf(pc, other))
        assertEquals(other, ordered.first())
        val d = Destination(endpoint.pin, target, view.session, task.id)
        assertNotEquals(d.tag, d.copy(pin = other.endpoint.pin).tag)
        assertNotEquals(d.tag, d.copy(session = "other").tag)
        assertEquals(d.tag, d.copy(task = "next").tag)
    }
}
