package com.forta.chat.plugins.webrtc

import org.webrtc.CameraVideoCapturer
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** One instance per capturer. Camera thread callbacks only record state and wake the worker. */
internal class CameraReadiness : CameraVideoCapturer.CameraEventsHandler {
    private val frameOrFailure = CountDownLatch(1)
    private val failure = AtomicReference<String?>()
    val failed: Boolean get() = failure.get() != null

    fun awaitFrame(timeoutMs: Long = 8_000) {
        if (!frameOrFailure.await(timeoutMs, TimeUnit.MILLISECONDS)) {
            onCameraError("Timed out waiting for the first camera frame")
        }
        failure.get()?.let { throw IllegalStateException(it) }
    }

    override fun onFirstFrameAvailable() = frameOrFailure.countDown()
    override fun onCameraError(error: String) {
        failure.compareAndSet(null, error)
        frameOrFailure.countDown()
    }

    override fun onCameraDisconnected() = onCameraError("Camera disconnected")
    override fun onCameraFreezed(error: String) = onCameraError(error)
    override fun onCameraOpening(cameraName: String) {}
    // An ordinary close is also reported while switching a healthy camera.
    override fun onCameraClosed() {}
}
