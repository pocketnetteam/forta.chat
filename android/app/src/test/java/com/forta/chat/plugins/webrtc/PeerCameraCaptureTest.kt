package com.forta.chat.plugins.webrtc

import org.junit.Assert.*
import org.junit.Test

class PeerCameraCaptureTest {
    @Test fun expiredUpgradeCannotAcquireFromTheNewPeer() {
        val capture = PeerCameraCapture()
        var opens = 0
        assertFalse(capture.start("old", setOf("new")) { opens++ })
        assertEquals(0, opens)
    }

    @Test fun upgradedCameraDoesNotAttachToTheNextIncomingPeer() {
        val capture = PeerCameraCapture()
        assertTrue(capture.start("live", setOf("live", "waiting")) {})
        assertTrue(capture.canAttach("live"))
        assertFalse(capture.canAttach("waiting"))
        assertFalse(capture.start("waiting", setOf("live", "waiting")) { fail("camera is already owned") })
        assertFalse(capture.ownerGone(setOf("live", "waiting")))
        assertTrue(capture.ownerGone(setOf("waiting")))
        capture.clear()
        assertTrue(capture.canAttach("waiting"))
        assertTrue(capture.start("waiting", setOf("waiting")) {})
    }
}
