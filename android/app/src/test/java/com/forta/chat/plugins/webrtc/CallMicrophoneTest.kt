package com.forta.chat.plugins.webrtc

import org.junit.Assert.*
import org.junit.Test

class CallMicrophoneTest {
    private class Fixture {
        val retries = ArrayDeque<Runnable>()
        val focusRequests = mutableListOf<String>()
        val mic = CallMicrophone(
            scheduleRetry = { retries.addLast(it) },
            requestFocus = { focusRequests += it },
        )
        var enabled = true
        var refuse = false
        var lie = false
        val writes = mutableListOf<Boolean>()
        fun track() = mic.install({ enabled }, { wanted ->
            writes += wanted
            if (!refuse && !lie) enabled = wanted
            !refuse
        })
        fun attach(call: String, peer: String) {
            mic.addPeer(peer)
            // createPeerConnection attaches existing media before JS can bind the peer.
            mic.prepareAttach(peer)
            mic.attach(peer)
            mic.bind(call, peer)
        }
        init {
            mic.open("A")
            track()
            attach("A", "one")
        }
    }

    @Test fun physicalTrackAndNativeButtonShareConfirmedUserState() {
        val f = Fixture()
        assertTrue(f.mic.set("A", "one", true).muted)
        assertFalse(f.enabled)
        assertTrue(f.mic.read("A").muted)
        assertFalse(f.mic.toggle("A").muted)
        assertTrue(f.enabled)
        assertFalse(f.mic.read("A", "one").muted)
    }

    @Test fun userChoiceSurvivesFocusLossGainAndCaptureReplacement() {
        val f = Fixture()
        f.mic.focus("A", true)
        assertFalse(f.enabled)
        assertFalse(f.mic.read("A").muted)
        assertTrue(f.mic.set("A", "one", true).muted)
        f.mic.focus("A", false)
        assertFalse(f.enabled)
        f.mic.removeTrack()
        f.enabled = true
        f.track()
        f.mic.attach("one")
        assertFalse(f.enabled)
        assertTrue(f.mic.read("A").muted)
    }

    @Test fun explicitUnmuteRequestsMissingFocusButWaitsForConfirmation() {
        val f = Fixture()
        f.mic.focus("A", true)
        f.mic.toggle("A")
        assertTrue(f.focusRequests.isEmpty())
        f.mic.toggle("A")
        assertEquals(listOf("A"), f.focusRequests)
        assertTrue(f.mic.needsFocus("A"))
        assertFalse(f.mic.needsFocus("B"))
        assertFalse(f.enabled)
        f.mic.set("A", "one", true)
        assertFalse(f.mic.needsFocus("A"))
        f.mic.set("A", "one", false)
        assertEquals(listOf("A", "A"), f.focusRequests)
        assertFalse(f.enabled)
        f.mic.focus("A", false)
        assertTrue(f.enabled)
        assertFalse(f.mic.needsFocus("A"))
    }

    @Test fun focusImmediatelySilencesSharedCaptureAndRestoresOnlyAfterTheOldSenderIsClosed() {
        val f = Fixture()
        f.attach("B", "two")
        f.mic.focus("A", true)
        assertFalse(f.enabled)
        f.mic.open("B")
        f.mic.focus("A", false)
        f.mic.focus("B", true)
        f.mic.focus("B", false)
        assertFalse(f.enabled)
        f.mic.retirePeer("one")
        assertFalse(f.enabled)
        f.mic.removePeer("one")
        assertTrue(f.enabled)
    }

    @Test fun unknownAmbiguousAndRetiredOwnersCannotOperateTheTrack() {
        val f = Fixture()
        f.attach("B", "two")
        val before = f.writes.toList()
        assertThrows(IllegalStateException::class.java) { f.mic.set("A", "one", true) }
        f.mic.open("B")
        assertThrows(IllegalStateException::class.java) { f.mic.set("A", "one", false) }
        assertThrows(IllegalStateException::class.java) { f.mic.bind("B", "one") }
        f.mic.focus("A", false)
        assertEquals(before, f.writes)
        f.mic.removePeer("one")
        assertTrue(f.mic.set("B", "two", true).muted)
        f.mic.end("A")
        assertTrue(f.mic.read("B").muted)
        f.mic.end("B")
        assertThrows(IllegalStateException::class.java) { f.mic.toggle("B") }
    }

    @Test fun cancelledAttach_restoresFocusWithoutWaitingForAnotherRead() {
        val f = Fixture()
        f.mic.focus("A", true)
        f.mic.addPeer("two")
        f.mic.prepareAttach("two")
        f.mic.focus("A", false)
        assertFalse(f.enabled)
        f.mic.cancelAttach("two")
        assertTrue(f.enabled)
        assertTrue(f.retries.isEmpty())
    }

    @Test fun rejectedFocusRestore_retriesOneWriteAtATimeWithoutAButtonOrResume() {
        val f = Fixture()
        f.mic.focus("A", true)
        f.refuse = true
        f.mic.focus("A", false)
        f.mic.focus("A", false)
        assertEquals(1, f.retries.size)
        f.retries.removeFirst().run()
        assertFalse(f.enabled)
        assertEquals(1, f.retries.size)
        f.refuse = false
        f.retries.removeFirst().run()
        assertTrue(f.enabled)
        assertTrue(f.retries.isEmpty())
    }

    @Test fun pendingRestore_respectsANewerMuteOrLossOfOwnership() {
        for (change in listOf("mute", "focus", "end", "replace", "overlap")) {
            val f = Fixture()
            f.mic.focus("A", true)
            f.lie = true
            f.mic.focus("A", false)
            f.lie = false
            when (change) {
                "mute" -> f.mic.set("A", "one", true)
                "focus" -> f.mic.focus("A", true)
                "end" -> f.mic.end("A")
                "replace" -> f.mic.open("B")
                "overlap" -> f.attach("B", "two")
            }
            f.retries.removeFirst().run()
            assertFalse(change, f.enabled)
            assertTrue(change, f.retries.isEmpty())
        }
    }

    @Test fun focusLossRetriesSilencingEvenDuringPeerTurnover() {
        val f = Fixture()
        f.attach("B", "two")
        f.refuse = true
        f.mic.focus("A", true)
        f.refuse = false
        f.retries.removeFirst().run()
        assertFalse(f.enabled)
        f.mic.focus("A", false)
        assertFalse(f.enabled)
    }

    @Test fun uncertainClose_neverReopensTheSharedTrackButAllowsAFreshCapture() {
        val f = Fixture()
        f.attach("B", "two")
        f.mic.open("B")
        f.mic.retirePeer("one")
        f.mic.removePeer("one", released = false)
        assertFalse(f.enabled)
        assertThrows(IllegalStateException::class.java) { f.mic.set("B", "two", false) }
        f.mic.removeTrack()
        f.track()
        f.mic.attach("two")
        assertTrue(f.enabled)
        assertFalse(f.mic.read("B").muted)
    }

    @Test fun nativeRefusalWrongReadbackAndMissingSenderNeverAcknowledgeMute() {
        val f = Fixture()
        f.refuse = true
        assertThrows(IllegalStateException::class.java) { f.mic.set("A", "one", true) }
        f.refuse = false
        f.lie = true
        assertThrows(IllegalStateException::class.java) { f.mic.set("A", "one", true) }
        assertFalse(f.mic.read("A").muted)
        f.mic.removeTrack()
        assertThrows(IllegalStateException::class.java) { f.mic.read("A") }
    }

    @Test fun muteWhileReplacingRetiredTrackCannotBeLost() {
        val f = Fixture()
        f.attach("A", "other")
        f.mic.removePeer("other", released = false)
        assertTrue(f.mic.toggle("A").muted)
        assertFalse(f.enabled)
        var fresh = true
        f.mic.replaceRetired({ fresh }, { fresh = it; true }) { true }
        assertFalse(fresh)
    }

    @Test fun replacementIsSilentUntilOwnedAndNeverRevivesTheOldTrack() {
        for (mode in listOf("active", "muted", "focus", "ended", "lateMute")) {
            val f = Fixture()
            if (mode == "muted") f.mic.set("A", "one", true)
            if (mode == "focus") f.mic.focus("A", true)
            f.attach("B", "other")
            f.mic.removePeer("other", released = false)
            var fresh = true
            f.mic.replaceRetired({ fresh }, { fresh = it; true }) { peer ->
                assertEquals("one", peer)
                assertFalse(f.enabled)
                assertFalse(fresh)
                if (mode == "ended") f.mic.end("A")
                if (mode == "lateMute") f.mic.set("A", "one", true)
                true
            }
            assertEquals(mode, mode == "active", fresh)
            f.mic.focus("A", false)
            assertEquals(mode, mode == "active" || mode == "focus", fresh)
            assertFalse(f.enabled)
            assertFalse(f.mic.isRetired())
        }
    }

    @Test fun failedHandoffNeverEnablesAFreshOrUnconfirmedSender() {
        for (failure in listOf("old", "new", "sender")) {
            val f = Fixture()
            f.attach("B", "other")
            f.refuse = failure == "old"
            f.mic.removePeer("other", released = false)
            var fresh = true
            var attempted = false
            assertThrows(IllegalStateException::class.java) {
                f.mic.replaceRetired({ fresh }, { fresh = it; failure != "new" }) {
                    attempted = true
                    false
                }
            }
            assertEquals(failure == "sender", attempted)
            assertTrue(f.mic.isRetired())
            f.refuse = false
            f.mic.replaceRetired({ fresh }, { fresh = it; true }) { true }
            assertTrue(fresh)
            assertFalse(f.enabled)
        }
    }

    @Test fun samePeerIdReplacementWaitsForBindingAndKeepsManualMute() {
        for (muted in listOf(false, true)) {
            val f = Fixture()
            f.mic.set("A", "one", muted)
            f.mic.removePeer("one", released = false)
            var fresh = true
            f.mic.replaceRetired({ fresh }, { fresh = it; true }) { error("no surviving sender") }
            assertFalse(fresh)
            f.mic.addPeer("one")
            f.mic.attach("one")
            assertFalse(fresh)
            f.mic.bind("A", "one")
            assertEquals(!muted, fresh)
            assertFalse(f.enabled)
        }
    }

    @Test fun interruptedCallCanRetryFocusWhileTheRetiredSenderIsBeingReplaced() {
        val f = Fixture()
        f.mic.focus("A", true)
        f.attach("B", "other")
        f.mic.removePeer("other", released = false)
        assertTrue(f.mic.needsFocus("A"))
        assertFalse(f.mic.needsFocus("B"))
        f.mic.focus("A", false)
        assertFalse(f.enabled)
        var fresh = true
        f.mic.replaceRetired({ fresh }, { fresh = it; true }) { true }
        assertTrue(fresh)
    }
}
