package com.forta.chat.plugins.webrtc

import org.junit.Assert.*
import org.junit.Test

class CameraReadinessTest {
    @Test fun openingIsNotAFrameAndTimeoutInvalidatesLateFrames() {
        val open = CameraReadiness()
        open.onCameraOpening("emulated")
        assertThrows(IllegalStateException::class.java) { open.awaitFrame(0) }
        open.onFirstFrameAvailable()
        assertTrue(open.failed)
        assertThrows(IllegalStateException::class.java) { open.awaitFrame(0) }
    }

    @Test fun firstFrameCompletesEvenBeforeWaitAndOrdinaryCloseDuringSwitchIsHarmless() {
        val open = CameraReadiness()
        open.onFirstFrameAvailable()
        open.awaitFrame(0)
        open.onCameraClosed()
        open.awaitFrame(0)
        assertFalse(open.failed)
    }

    @Test fun driverFaultInvalidatesPreviouslyLiveCaptureAndNewCaptureIsIndependent() {
        val old = CameraReadiness()
        old.onFirstFrameAvailable()
        old.onCameraDisconnected()
        val fresh = CameraReadiness()
        fresh.onFirstFrameAvailable()
        old.onCameraFreezed("frozen")
        assertThrows(IllegalStateException::class.java) { old.awaitFrame(0) }
        fresh.awaitFrame(0)
    }

    @Test fun faultBeforeFirstFrameRejectsEvenIfALateFrameArrives() {
        val open = CameraReadiness()
        open.onCameraError("Camera2 busy")
        open.onFirstFrameAvailable()
        val error = assertThrows(IllegalStateException::class.java) { open.awaitFrame(0) }
        assertEquals("Camera2 busy", error.message)
    }
}
