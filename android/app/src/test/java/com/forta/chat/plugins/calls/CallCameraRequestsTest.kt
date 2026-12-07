package com.forta.chat.plugins.calls

import org.junit.Assert.*
import org.junit.Test

class CallCameraRequestsTest {
    @Test fun firstGrantResumesTheRequestExactlyOnce() {
        val permission = CallCameraPermission()
        assertTrue(permission.request("a"))
        assertFalse(permission.request("a"))
        assertTrue(permission.consume("a", true))
        assertFalse(permission.consume("a", true))
    }

    @Test fun denialAllowsRetryAndLateGrantCannotEnableAnotherCall() {
        val permission = CallCameraPermission()
        assertTrue(permission.request("a"))
        assertFalse(permission.consume("a", false))
        assertTrue(permission.request("a"))
        assertFalse(permission.consume("b", true))
        assertFalse(permission.consume("a", true))
        assertTrue(permission.request("b"))
    }

    @Test fun onlyTheOwningLiveScreenMayResumeASavedPermission() {
        assertFalse(CallCameraPermission("a").consume(null, true))
        assertTrue(CallCameraPermission("a").consume("a", true))
        assertFalse(CallCameraPermission("a").consume("b", true))
    }

    @Test fun secondTapCancelsPendingEnableAndFailedMuteKeepsHardwareOff() {
        val clicks = CallCameraRequests()
        clicks.open("a", false)
        assertTrue(clicks.nextEnabled())
        val enable = clicks.request("a", true)!!
        assertFalse(clicks.nextEnabled())
        val cancel = clicks.request("a", false)!!
        assertNull(clicks.confirm("a", enable, muted = false))
        assertEquals(false, clicks.confirm("a", cancel, muted = false))
        assertTrue(clicks.nextEnabled())
    }

    @Test fun pendingAndConfirmedStateSurviveReopeningTheSameCallScreen() {
        val clicks = CallCameraRequests()
        clicks.open("a", false)
        val enable = clicks.request("a", true)!!
        assertFalse(clicks.open("a", false))
        assertFalse(clicks.nextEnabled())
        assertEquals(true, clicks.confirm("a", enable, false))
        assertTrue(clicks.open("a", false))
        assertNull(clicks.confirm("a", enable, false))
    }

    @Test fun endedCallAndReplacedCallCannotChangeTheNextCapture() {
        val clicks = CallCameraRequests()
        clicks.open("a", true)
        val old = clicks.request("a", false)!!
        clicks.end("a")
        assertFalse(clicks.owns("a"))
        assertNull(clicks.confirm("a", old, true))
        clicks.open("b", false)
        val next = clicks.request("b", true)!!
        assertNull(clicks.confirm("a", next, false))
        assertNull(clicks.confirm("b", old, false))
        assertEquals(false, clicks.confirm("b", next, true))
        assertTrue(clicks.nextEnabled())
    }
}
