package com.forta.chat.plugins.webrtc

import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit.MILLISECONDS

class CameraDeviceSlotTest {
    @Test fun blockedDriverStopLeavesCallThreadFreeAndRejectsFurtherOpensUntilRelease() {
        val worker = Executors.newSingleThreadExecutor()
        val caller = Executors.newSingleThreadExecutor()
        val unblock = CountDownLatch(1)
        val stopping = CountDownLatch(1)
        try {
            val slot = CameraDeviceSlot(worker)
            val old = slot.acquire()!!
            val hangup = caller.submit {
                old.retire { stopping.countDown(); unblock.await(5_000, MILLISECONDS) }
            }
            assertTrue(stopping.await(2_000, MILLISECONDS))
            hangup.get(2_000, MILLISECONDS)
            assertNull(caller.submit<CameraDeviceSlot.Lease?> { slot.acquire() }.get(2_000, MILLISECONDS))
            unblock.countDown()
            old.released.get(2_000, MILLISECONDS)
            val fresh = slot.acquire()!!
            old.retire { fail("old teardown ran twice") }
            assertNull(slot.acquire())
            fresh.retire {}
            fresh.released.get(2_000, MILLISECONDS)
        } finally {
            unblock.countDown()
            worker.shutdownNow()
            caller.shutdownNow()
        }
    }
}
