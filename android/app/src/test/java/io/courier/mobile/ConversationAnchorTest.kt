package io.courier.mobile

import org.junit.Assert.assertEquals
import org.junit.Test

class ConversationAnchorTest {
    private val anchor = ConversationAnchor()

    @Test fun firstMeasureUsesTheInitialEndPosition() {
        assertEquals(0, anchor.adjustment(Int.MAX_VALUE, 850, 850, follow = true))
        assertEquals(0, anchor.adjustment(Int.MAX_VALUE, 0, 0, follow = false))
    }

    @Test fun firstPageKeepsTheLatestMessageVisibleEvenWithFollowOff() {
        anchor.onPrepend()
        assertEquals(720, anchor.adjustment(0, 720, 0, follow = false))
        assertEquals(0, anchor.adjustment(720, 850, 720, follow = false))
    }

    @Test fun loadingOlderRowsPreservesReadingOffsetExactlyOnce() {
        anchor.onPrepend()
        assertEquals(540, anchor.adjustment(820, 1360, 135, follow = false))
        assertEquals(0, anchor.adjustment(1360, 1360, 675, follow = false))
        assertEquals(0, anchor.adjustment(1360, 1420, 675, follow = false))
    }

    @Test fun streamingFollowsOnlyAtTheEnd() {
        assertEquals(80, anchor.adjustment(400, 480, 400, follow = true))
        assertEquals(0, anchor.adjustment(480, 620, 170, follow = false))
        assertEquals(0, anchor.adjustment(620, 540, 540, follow = true))
    }
}
