package com.forta.chat.plugins.webrtc

import org.junit.Assert.*
import org.junit.Test

class CallMicrophoneTest {
    private class Fixture {
        val mic = CallMicrophone()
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
            mic.bind(call, peer)
            mic.attach(peer)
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
}
