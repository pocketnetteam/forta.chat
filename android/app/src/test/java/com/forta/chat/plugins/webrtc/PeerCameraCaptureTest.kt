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
    @Test fun onlyTheSamePeerCanReleaseOrReopenAnUpgradedCamera() {
        val camera = PeerCameraCapture()
        val peers = setOf("caller", "other")
        val retired = mutableListOf<String>()
        assertTrue(camera.start("caller", peers) {})
        assertFalse(camera.pause("other", peers) { retired += "other" })
        assertFalse(camera.pause("caller", setOf("other")) { retired += "ended" })
        assertTrue(camera.pause("caller", peers) { retired += "caller" })
        assertEquals(listOf("caller"), retired)
        assertFalse(camera.start("other", peers) { fail("foreign peer resumed the capture") })
        assertTrue(camera.start("caller", peers) {})
    }

    @Test fun anInitialVideoCallGetsAnUnambiguousOwnerBeforeItCanReleaseTheInput() {
        val camera = PeerCameraCapture()
        var stops = 0
        assertFalse(camera.pause("caller", setOf("caller", "other")) { stops++ })
        assertTrue(camera.pause("caller", setOf("caller")) { stops++ })
        assertEquals(1, stops)
        assertFalse(camera.canAttach("other"))
    }

}
