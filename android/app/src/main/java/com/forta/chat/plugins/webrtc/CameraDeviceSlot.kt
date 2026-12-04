package com.forta.chat.plugins.webrtc

import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicBoolean

/** One physical camera can be opening, live or closing, including across plugin recreation. */
internal class CameraDeviceSlot(private val releaseWorker: Executor) {
    private val occupied = AtomicBoolean()

    fun acquire(): Lease? = if (occupied.compareAndSet(false, true)) Lease() else null

    fun acquireForCamera(names: Array<String>, front: Boolean, isFront: (String) -> Boolean): Pair<String, Lease> {
        val name = names.firstOrNull { isFront(it) == front } ?: names.firstOrNull() ?: error("No camera found")
        return name to checkNotNull(acquire()) { "Camera is busy or still closing" }
    }

    inner class Lease internal constructor() {
        private val retiring = AtomicBoolean()
        val released = CompletableFuture<Unit>()

        fun retire(cleanup: () -> Unit) {
            if (!retiring.compareAndSet(false, true)) return
            releaseWorker.execute {
                try {
                    cleanup()
                } finally {
                    occupied.set(false)
                    released.complete(Unit)
                }
            }
        }
    }
}
