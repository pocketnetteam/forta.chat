package com.forta.chat.plugins.calls

import android.media.AudioManager
import com.forta.chat.plugins.webrtc.CallMicrophone
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class FocusRequestRetryTest {
    private val scheduled = ArrayDeque<Runnable>()
    private var needed = true
    private var owner = "first"
    private var attempts = 0
    private val errors = mutableListOf<String>()
    private val retry = FocusRequestRetry(
        schedule = { task, _ -> scheduled.addLast(task) },
        needed = { it == owner && needed },
        exhausted = { errors.add(it) },
    )

    private fun reject() = retry.start(owner) {
        attempts++
        AudioManager.AUDIOFOCUS_REQUEST_FAILED
    }

    @Test fun failedAndThrowingRequestsRecoverWithoutExtraRequests() {
        retry.start(owner) {
            when (++attempts) {
                1 -> AudioManager.AUDIOFOCUS_REQUEST_FAILED
                2 -> throw IllegalStateException()
                else -> AudioManager.AUDIOFOCUS_REQUEST_GRANTED
            }
        }
        repeat(2) { scheduled.removeFirst().run() }
        assertEquals(3, attempts)
        assertTrue(scheduled.isEmpty())
        assertTrue(errors.isEmpty())
    }

    @Test fun repeatedFailureIsBoundedAndReportedExactlyOnce() {
        reject()
        repeat(3) { scheduled.removeFirst().run() }
        assertEquals(4, attempts)
        assertTrue(scheduled.isEmpty())
        assertEquals(listOf(owner), errors)
    }

    @Test fun delayedRequestWaitsForSystemGainAndSupersedesOldRetry() {
        reject()
        retry.start(owner) { AudioManager.AUDIOFOCUS_REQUEST_DELAYED }
        scheduled.removeFirst().run()
        assertTrue(scheduled.isEmpty())
        assertEquals(1, attempts)
    }

    @Test fun gainOrAbandonCancelsPendingRetry() {
        reject()
        retry.cancel()
        scheduled.removeFirst().run()
        assertEquals(1, attempts)
    }

    @Test fun muteOrOwnerChangeWhileWaitingCannotRegainFocus() {
        reject()
        needed = false
        scheduled.removeFirst().run()
        needed = true
        reject()
        owner = "second"
        scheduled.removeFirst().run()
        assertEquals(2, attempts)
        assertTrue(scheduled.isEmpty())
        assertTrue(errors.isEmpty())
    }

    @Test fun noRetryForAnInitialRequestWithoutAnInterruptedMicrophone() {
        needed = false
        reject()
        assertEquals(1, attempts)
        assertTrue(scheduled.isEmpty())
        assertTrue(errors.isEmpty())
    }

    @Test fun explicitMuteDuringRetrySurvivesALateSystemGain() {
        var enabled = true
        val microphone = CallMicrophone()
        microphone.open(owner)
        microphone.install({ enabled }, { enabled = it; true })
        microphone.addPeer("peer")
        microphone.bind(owner, "peer")
        microphone.attach("peer")
        microphone.focus(owner, true)
        val policy = FocusRequestRetry(
            schedule = { task, _ -> scheduled.addLast(task) },
            needed = microphone::needsFocus,
            exhausted = { errors.add(it) },
        )
        policy.start(owner) {
            attempts++
            AudioManager.AUDIOFOCUS_REQUEST_FAILED
        }
        microphone.set(owner, "peer", true)
        scheduled.removeFirst().run()
        microphone.focus(owner, false)
        assertEquals(1, attempts)
        assertTrue(microphone.read(owner).muted)
        assertTrue(!enabled)
    }
}
