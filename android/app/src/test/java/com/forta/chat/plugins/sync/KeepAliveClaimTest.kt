package com.forta.chat.plugins.sync

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class KeepAliveClaimTest {

    private val claim = KeepAliveClaim(quietLimitMs = 1_000)
    private val oldPage = Any()
    private val newPage = Any()
    private var starts = 0

    private fun claim(page: Any, now: Long = 0) = claim.claim(page, now) { starts++ }

    private val refused: () -> Unit = { throw IllegalStateException("app is in background") }

    @Test
    fun nothingToEnd_beforeAnyStart() {
        assertFalse(claim.active)
        assertFalse(claim.release())
    }

    @Test
    fun endsOnce() {
        assertFalse(claim(oldPage))
        assertTrue(claim.active)
        assertTrue(claim.release(oldPage))
        assertFalse(claim.active)
        assertFalse(claim.release(oldPage))
    }

    /** Android would refuse it in the background, where a slow download needs it most. */
    @Test
    fun aSignOfLife_givesMoreTime_withoutAnotherStart() {
        claim(oldPage, now = 0)
        assertEquals(1_000, claim.timeLeftMs(now = 0))
        assertTrue(claim(oldPage, now = 900))
        assertEquals(900, claim.timeLeftMs(now = 1_000))
        assertEquals(0, claim.timeLeftMs(now = 1_900))
        assertEquals(1, starts)
    }

    @Test
    fun startsAgain_onceItHasEnded() {
        claim(oldPage)
        claim.release()
        assertFalse(claim(oldPage))
        assertEquals(2, starts)
    }

    @Test
    fun aPageThatIsGone_doesNotEndTheServiceOfTheNextOne() {
        claim(oldPage)
        assertTrue(claim(newPage))
        assertFalse(claim.release(oldPage))
        assertTrue(claim.active)
    }

    @Test
    fun aReloadedPage_endsWhatThePageBeforeItStarted() {
        claim(oldPage)
        assertTrue(claim.release())
    }

    @Test
    fun aRefusedStart_isReported_andLeavesNothingToEnd() {
        assertThrows(IllegalStateException::class.java) { claim.claim(newPage, 0, refused) }
        assertFalse(claim.active)
    }
}
