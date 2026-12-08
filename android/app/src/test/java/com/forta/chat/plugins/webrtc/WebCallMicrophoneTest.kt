package com.forta.chat.plugins.webrtc

import org.junit.Assert.*
import org.junit.Test

class WebCallMicrophoneTest {
    private var now = 0L
    private val web = WebCallMicrophone { now }

    private fun openMuted() {
        web.open("A")
        web.bind("A", true)
    }

    @Test fun reopeningDuringUnmuteDoesNotAdvertisePrivacyBeforeTheBrowserConfirmsIt() {
        openMuted()
        val unmute = requireNotNull(web.request("A"))
        assertFalse(unmute.muted)
        web.open("A")
        assertTrue(web.owns("A"))
        assertNull(web.read("A"))
        assertTrue(web.start("A", unmute.requestId))
        assertFalse(web.start("A", unmute.requestId))
        now += WebCallMicrophone.TIMEOUT_MS
        assertTrue(web.timeout("A", unmute.requestId))
        web.open("A")
        assertNull(web.read("A"))
        assertTrue(web.confirm("A", unmute.requestId, false))
        web.open("A")
        assertEquals(false, web.read("A"))
    }

    @Test fun delayedDeliveryCannotStartAnExpiredUnmuteEvenIfTheUiTimerWasSuspended() {
        openMuted()
        val expired = requireNotNull(web.request("A"))
        now += WebCallMicrophone.TIMEOUT_MS
        assertFalse(web.start("A", expired.requestId))
        assertFalse(web.confirm("A", expired.requestId, false))
        val retry = requireNotNull(web.request("A"))
        assertTrue(retry.muted)
        assertFalse(web.timeout("A", expired.requestId))
        assertTrue(web.start("A", retry.requestId))
        assertTrue(web.confirm("A", retry.requestId, true))
        assertEquals(true, web.read("A"))
    }

    @Test fun newMuteAfterTimeoutRejectsOldUnmuteAndObsoleteWebViewProjections() {
        openMuted()
        val old = requireNotNull(web.request("A"))
        assertTrue(web.start("A", old.requestId))
        now += WebCallMicrophone.TIMEOUT_MS
        val mute = requireNotNull(web.request("A"))
        assertTrue(mute.muted)
        assertFalse(web.confirm("A", old.requestId, false))
        assertNull(web.read("A"))
        assertTrue(web.start("A", mute.requestId))
        assertTrue(web.confirm("A", mute.requestId, true))
        assertFalse(web.confirm("A", 0, false, old.requestId))
        assertFalse(web.confirm("A", 0, false))
        assertEquals(true, web.read("A"))
        assertTrue(web.confirm("A", 0, false, mute.requestId))
        assertEquals(false, web.read("A"))
    }

    @Test fun unreadableSenderStaysUnknownAndItsNextButtonCanOnlyMute() {
        openMuted()
        val change = requireNotNull(web.request("A"))
        assertTrue(web.start("A", change.requestId))
        assertTrue(web.confirm("A", change.requestId, null))
        assertNull(web.read("A"))
        assertTrue(requireNotNull(web.request("A")).muted)
    }

    @Test fun requiresExplicitWebOwnerAndWaitsForItsMatchingAcknowledgement() {
        web.open("A")
        assertNull(web.request("A"))
        web.bind("A", false)
        val mute = requireNotNull(web.request("A"))
        assertNull(web.request("A"))
        assertFalse(web.confirm("A", mute.requestId, true))
        assertFalse(web.start("B", mute.requestId))
        assertTrue(web.start("A", mute.requestId))
        assertFalse(web.confirm("A", mute.requestId + 1, true))
        assertTrue(web.confirm("A", mute.requestId, false))
        assertEquals(false, web.read("A"))
    }

    @Test fun bindsBeforeLaunchAndKeepsNewCallSafeFromPreviousReplies() {
        web.bind("A", true)
        web.open("A")
        val stale = requireNotNull(web.request("A"))
        assertTrue(web.start("A", stale.requestId))
        web.bind("B", false)
        web.open("B")
        web.end("A")
        assertFalse(web.confirm("A", stale.requestId, false))
        assertNull(web.request("A"))
        assertTrue(web.confirm("B", 0, true))
        assertFalse(requireNotNull(web.request("B")).muted)
    }
}
