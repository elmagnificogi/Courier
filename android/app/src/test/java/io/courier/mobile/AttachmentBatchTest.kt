package io.courier.mobile

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class AttachmentBatchTest {
    @Test fun manyImagesAndFilesBecomeOneOrderedDraft() = runBlocking {
        val batch = AttachmentBatch("pc", listOf("b.png", "a.jpg", "b.png", "notes.txt"))
        val ids = mutableSetOf<String>()
        val result = batch.collect({ error("Unexpected cancel") }) { file, id ->
            assertTrue(ids.add(id))
            UploadedAttachment("inbox/$file", !file.endsWith(".txt"))
        }
        assertEquals(3, batch.completed)
        assertEquals(3, ids.size)
        val original = Draft("  比较这两张图片")
        assertEquals("  比较这两张图片\n请分析图片「inbox/b.png」、「inbox/a.jpg」，请查看文件「inbox/notes.txt」",
            original.appendAttachments(result))
        assertNull(original.copy(ticket = "sending").appendAttachments(result))
        assertNull(original.copy(text = "x".repeat(15999)).appendAttachments(result))
    }

    @Test fun failureRetriesOnlyTheRemainingFilesAndCancelsOnlyTheFailedTransfer() = runBlocking {
        val batch = AttachmentBatch("pc", listOf(1, 2, 3))
        val calls = mutableListOf<Pair<Int, String>>()
        val canceled = mutableListOf<String>()
        suspend fun collect() = batch.collect({ canceled.add(it) }) { n, id ->
            calls.add(n to id)
            if (calls.size == 2) error("disconnect")
            UploadedAttachment("$n.jpg", true)
        }
        assertTrue(runCatching { collect() }.isFailure)
        assertEquals(1, batch.completed)
        assertEquals(listOf(calls[1].second), canceled)
        assertEquals("请分析图片「1.jpg」、「2.jpg」、「3.jpg」", collect())
        assertEquals(listOf(1, 2, 2, 3), calls.map { it.first })
        assertEquals(4, calls.map { it.second }.distinct().size)
    }

    @Test fun cancelStopsTheBatchAndShareCanStillBeTextOnly() = runBlocking {
        val batch = AttachmentBatch("pc", listOf(1, 2))
        var canceled = 0
        val err = runCatching {
            batch.collect({ canceled++ }) { n, _ ->
                assertEquals(1, n)
                throw CancellationException()
            }
        }.exceptionOrNull()
        assertTrue(err is CancellationException)
        assertEquals(1, canceled)
        assertEquals(0, batch.completed)
        val empty = AttachmentBatch<String>("pc", emptyList()).collect({}, { _, _ -> error("should not upload") })
        assertEquals("原文\n分享", Draft("原文").appendAttachments("分享", empty))
    }

    @Test fun fullSelectionIsAllowedButOversizedSelectionIsNeverTruncated() {
        assertEquals(8, AttachmentBatch("pc", (1..8).toList()).size)
        assertThrows(IllegalArgumentException::class.java) { AttachmentBatch("pc", (1..9).toList()) }
    }
}
