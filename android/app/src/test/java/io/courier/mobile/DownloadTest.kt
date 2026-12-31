package io.courier.mobile

import kotlinx.coroutines.*
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import java.io.File
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.util.Base64

class DownloadTest {
    @Test fun offlineCancellationRetriesOnlyItsOwnTransferUntilAcknowledgedOrExpired() {
        var now = 0L
        val stored = mutableMapOf<String, String>()
        fun reopen() = FileCancellations(stored::get, { pin, data ->
            if (data == null) stored.remove(pin) else stored[pin] = data
        }) { now }
        val first = reopen()
        first.remember("one", "a")
        first.remember("one", "a")
        first.remember("two", "a")
        val pending = reopen()
        assertEquals(listOf("a"), pending.pending("one"))
        pending.confirmed("two", "a")
        assertEquals(listOf("a"), pending.pending("one"))
        pending.confirmed("one", "a")
        assertTrue(stored.isEmpty())
        pending.remember("two", "b")
        now += 1_800_001
        assertTrue(pending.pending("two").isEmpty())
        assertTrue(stored.isEmpty())
    }

    @Test fun backgroundTransfersBlockRepairOnlyForTheirOwnComputer() {
        val item = TransferProgress("pc1", "download", Job())
        val active = listOf(item)
        assertTrue(active.activeOn("pc1"))
        assertFalse(active.activeOn("pc2"))
        item.paused = true
        assertTrue(active.activeOn("pc1"))
        assertFalse(active.activeOn("pc2"))
    }

    @Test fun explicitPauseRenewsTheSlotWithoutChangingNetworkRetryTimeout() {
        val legacy = TransferWindow(0)
        assertEquals(0L, legacy.remaining(240_000))
        val held = TransferWindow(0)
        held.renew(1000)
        assertTrue(held.remaining(900_000) > 0)
        held.renew(900_000)
        held.resume(2_100_000)
        assertEquals(240_000L, held.remaining(2_100_000))
        assertEquals(0L, held.remaining(2_340_000))
        held.renew(3_000_000)
        held.resume(4_799_000)
        assertEquals(1000L, held.remaining(4_799_000))
    }

    @Test fun inlineProgressMatchesComputerAndFileVersionOnly() {
        val upload = TransferProgress("pc1", "上传文件", Job())
        val apk = TransferProgress("pc1", "app.apk", Job(), "v1")
        val newer = TransferProgress("pc1", "app.apk", Job(), "v2")
        val other = TransferProgress("pc2", "app.apk", Job(), "v1")
        val transfers = listOf(upload, apk, newer, other)
        assertSame(apk, transfers.downloadFor("pc1", "v1"))
        assertSame(newer, transfers.downloadFor("pc1", "v2"))
        assertSame(other, transfers.downloadFor("pc2", "v1"))
        assertNull(transfers.downloadFor("pc2", "v2"))
        assertNull(transfers.downloadFor("pc1", "app.apk"))
    }

    private fun block(text: String, offset: Long, done: Boolean, full: String? = null) =
        obj("data" to Base64.getEncoder().encodeToString(text.toByteArray()), "offset" to offset, "done" to done)
            .apply { if (full != null) put("checksum", MessageDigest.getInstance("SHA-256").apply { update(full.toByteArray()) }.hexDigest()) }

    @Test fun verifiedDownloadUsesByteOffsets() = runBlocking {
        val result = ByteArrayOutputStream()
        val progress = mutableListOf<Long>()
        receiveDownload(result, 5, true, { offset ->
            when (offset) {
                0L -> block("测", 3, false)
                3L -> block("ok", 5, true, "测ok")
                else -> error("unexpected offset")
            }
        }) { progress.add(it) }
        assertEquals("测ok", result.toString("UTF-8"))
        assertEquals(listOf(3L, 5L), progress)
    }

    @Test fun emptyFileAndLegacyPc() = runBlocking {
        val result = ByteArrayOutputStream()
        receiveDownload(result, 0, true, { block("", 0, true, "") }) {}
        receiveDownload(result, 3, false, { block("abc", 3, true) }) {}
        assertEquals("abc", result.toString("UTF-8"))
    }

    @Test fun corruptOrStalledBlocksCannotFinish() = runBlocking {
        for (bad in listOf(block("", 0, false), block("abc", 2, true), block("abc", 3, true, "xyz"),
                block("a", 1, true, "a"), block("abcd", 4, true, "abcd"))) {
            val result = ByteArrayOutputStream()
            var requested = false
            val error = runCatching {
                receiveDownload(result, 3, true, {
                    if (requested) fail("retried an invalid block")
                    requested = true
                    bad
                }) { fail("reported success on invalid data") }
            }.exceptionOrNull()
            assertTrue(error is IllegalStateException)
            assertEquals(0, result.size())
        }
    }

    @Test fun appUpdateReportsProgressAndHashesTheFile() = runBlocking {
        val bytes = ByteArray(150000) { it.toByte() }
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(200).message("OK")
                .body(bytes.toResponseBody()).build()
        }.build()
        val call = client.newCall(Request.Builder().url("https://localhost/update").build())
        val temp = File.createTempFile("courier-test", ".apk")
        try {
            val updates = mutableListOf<String>()
            val digest = MessageDigest.getInstance("SHA-256")
            receiveUpdate(call, temp, digest) { updates.add(it) }
            assertTrue(updates.first().startsWith("已下载 "))
            assertArrayEquals(bytes, temp.readBytes())
            assertArrayEquals(MessageDigest.getInstance("SHA-256").digest(bytes), digest.digest())
        } finally { temp.delete() }
    }

    @Test fun apkResumesFromExactRangeAndRestartsIfServerIgnoresRange() = runBlocking {
        for (code in listOf(206, 200)) {
            val client = OkHttpClient.Builder().addInterceptor { chain ->
                Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(code).message("OK")
                    .header("Content-Range", "bytes 3-5/6")
                    .body((if (code == 206) "def" else "abcdef").toByteArray().toResponseBody()).build()
            }.build()
            val temp = File.createTempFile("courier-apk", ".part")
            try {
                temp.writeText("abc")
                fun call() = client.newCall(Request.Builder().url("https://localhost/update").header("Range", "bytes=3-").build())
                val digest = MessageDigest.getInstance("SHA-256")
                receiveUpdate(call(), temp, digest) {}
                assertEquals("abcdef", temp.readText())
                temp.verifyApkHash(digest.hexDigest())
                if (code == 206) {
                    temp.writeText("wrong")
                    assertTrue(runCatching { receiveUpdate(call(), temp, MessageDigest.getInstance("SHA-256")) {} }.isFailure)
                    assertEquals("wrong", temp.readText())
                }
            } finally { temp.delete() }
        }
    }

    @Test fun cancellingUpdateInterruptsAStalledCall() = runBlocking {
        val started = CompletableDeferred<Unit>()
        val release = CountDownLatch(1)
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            started.complete(Unit)
            while (!chain.call().isCanceled() && !release.await(10, TimeUnit.MILLISECONDS)) { /* delayed response */ }
            throw IOException("cancelled")
        }.build()
        val call = client.newCall(Request.Builder().url("https://localhost/update").build())
        val temp = File.createTempFile("courier-test", ".apk")
        try {
            val work = launch { receiveUpdate(call, temp, MessageDigest.getInstance("SHA-256")) {} }
            withTimeout(3000) { started.await(); work.cancelAndJoin() }
            assertTrue(call.isCanceled())
        } finally {
            release.countDown()
            temp.delete()
        }
    }

    @Test fun downloadedVersionUsesTheExactUriAndComputer() {
        val first = DownloadLink("pc1", "v1", "content://downloads/12", picked = false)
        val other = first.copy(pin = "pc2", uri = "content://downloads/13")
        val next = first.copy(key = "v2", uri = "content://downloads/14")
        val list = listOf(first).withDownload(other).withDownload(next)
        assertEquals(listOf(next, other, first), list)
        val picked = first.copy(uri = "content://documents/123", picked = true)
        assertEquals(listOf(picked, next, other), list.withDownload(picked))
        val replaced = next.copy(uri = picked.uri)
        assertEquals(listOf(replaced, other), list.withDownload(picked).withDownload(replaced))
        val many = (1..150).fold(emptyList<DownloadLink>()) { links, i ->
            links.withDownload(first.copy(uri = "content://downloads/$i", key = i.toString()))
        }
        assertEquals(128, many.size)
        assertEquals("150", many.first().key)
    }

    @Test fun recentDownloadsSurviveRestartAndAChangedPcFileKey() {
        val original = DownloadLink("pc1", "v1", "content://downloads/11", false,
            name = "Courier.apk", savedAt = 1234)
        val updated = original.copy(key = "v2", uri = "content://downloads/12",
            name = "Courier (1).apk", savedAt = 5678)
        val otherPc = original.copy(pin = "pc2", uri = "content://downloads/13")
        val temporary = original.copy(key = "temporary", uri = "content://picker/14", picked = true, retained = false)
        val links = listOf(original).withDownload(otherPc).withDownload(updated).withDownload(temporary)
        val restored = readDownloads(links.persistedDownloads())
        assertEquals(listOf(updated, otherPc, original), restored)
        assertEquals(3, restored.map { it.tag }.distinct().size)
        assertEquals(updated.tag, restored.first().tag)
        assertNotEquals(original.tag, original.copy(savedAt = 9999).tag)
        assertEquals("安装", downloadAction(updated.name))
        assertEquals("安装", downloadAction("APP.APK"))
        assertEquals("打开", downloadAction("example.apk.txt"))
    }

    @Test fun olderRecordsAreUsableWithoutANameAndInvalidSchemesStayExcluded() {
        val previous = """[{"pin":"pc","key":"file","uri":"content://downloads/23","picked":false}]"""
        assertEquals(DownloadLink("pc", "file", "content://downloads/23", false), readDownloads(previous).single())
        assertTrue(readDownloads(previous.replace("content://", "file://")).isEmpty())
        assertTrue(readDownloads("broken").isEmpty())
    }

    @Test fun nativeViewerUsesTheFileTypeWhenThePickerReturnsAGenericType() {
        assertEquals("application/vnd.android.package-archive", downloadMime("build.APK", "application/octet-stream"))
        assertEquals("image/png", downloadMime("sample.PNG", "application/octet-stream") { if (it == "png") "image/png" else null })
        assertEquals("application/pdf", downloadMime("guide", "application/pdf"))
        assertEquals("text/plain", downloadMime("README.md"))
        assertEquals("application/octet-stream", downloadMime("binary.unknown") { null })
    }

    @Test fun defaultUsesDownloadsFolderOnSupportedPhones() {
        assertFalse(AppSettings().chooseDownloadLocation)
    }
}
