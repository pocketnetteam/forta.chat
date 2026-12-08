package com.forta.chat.plugins.webrtc

internal data class MicrophoneState(val callId: String, val peerId: String, val muted: Boolean)

/** One shared libwebrtc AudioTrack. The UI/focus thread never waits for camera or PC teardown. */
internal class CallMicrophone(private val refresh: (String) -> Unit = {}) {
    private class Track(val enabled: () -> Boolean, val setEnabled: (Boolean) -> Boolean) {
        fun apply(enabled: Boolean) {
            if (this.enabled() != enabled) check(setEnabled(enabled)) { "Microphone change rejected" }
            check(this.enabled() == enabled) { "Microphone change not confirmed" }
        }
    }

    private val peers = mutableMapOf<String, String?>()
    private val senders = mutableSetOf<String>()
    private val attaching = mutableSetOf<String>()
    private var track: Track? = null
    private var activeCall: String? = null
    private var userMuted = false
    private var focusMuted = false
    private var pendingPolicy = false

    @Synchronized fun open(callId: String) {
        if (callId.isBlank() || callId == activeCall) return
        activeCall = callId
        userMuted = false
        focusMuted = false
        pendingPolicy = true
        reconcile()
    }

    @Synchronized fun end(callId: String) {
        if (activeCall == callId) activeCall = null
    }

    @Synchronized fun addPeer(peerId: String) {
        check(peerId !in peers) { "Duplicate microphone peer" }
        peers[peerId] = null
    }

    @Synchronized fun bind(callId: String, peerId: String) {
        check(callId.isNotBlank() && peerId in peers) { "Unknown microphone peer" }
        check(peers[peerId] == null || peers[peerId] == callId) { "Microphone peer already bound" }
        peers[peerId] = callId
        reconcile()
    }

    @Synchronized fun prepareAttach(peerId: String) { attaching += peerId }

    @Synchronized fun cancelAttach(peerId: String) { attaching -= peerId }

    @Synchronized fun attach(peerId: String) {
        attaching -= peerId
        senders += peerId
        reconcile()
    }

    @Synchronized fun retirePeer(peerId: String) { peers.remove(peerId) }

    @Synchronized fun removePeer(peerId: String) {
        attaching -= peerId
        senders -= peerId
        peers.remove(peerId)
        reconcile()
    }

    @Synchronized fun install(enabled: () -> Boolean, setEnabled: (Boolean) -> Boolean) {
        val fresh = Track(enabled, setEnabled)
        fresh.apply(activeCall == null || (!userMuted && !focusMuted))
        track = fresh
    }

    @Synchronized fun removeTrack() {
        track = null
        senders.clear()
        attaching.clear()
        activeCall?.let(refresh)
    }

    @Synchronized fun focus(callId: String, muted: Boolean) {
        if (activeCall != callId) return
        focusMuted = muted
        pendingPolicy = true
        // A genuine interruption must silence shared capture even during PC turnover.
        if (muted) track?.apply(false)
        reconcile()
    }

    private fun reconcile() {
        // A lifecycle callback cannot confirm a failed native write. Leave it pending so the
        // next explicit read retries and reports the failure to its caller.
        try { applyPending() } catch (_: RuntimeException) { }
        activeCall?.let(refresh)
    }

    private fun applyPending() {
        if (!pendingPolicy || attaching.isNotEmpty()) return
        val owner = activeCall ?: return
        val sender = senders.singleOrNull() ?: return
        if (peers[sender] != owner) return
        val current = track ?: return
        current.apply(!userMuted && !focusMuted)
        pendingPolicy = false
    }

    private fun ownSender(callId: String, peerId: String?): String {
        val sender = senders.singleOrNull()
        check(attaching.isEmpty() && callId == activeCall && sender != null && peers[sender] == callId &&
            (peerId == null || peerId == sender)) { "No exclusive microphone sender for this call" }
        return sender
    }

    @Synchronized fun read(callId: String, peerId: String? = null): MicrophoneState {
        val sender = ownSender(callId, peerId)
        applyPending()
        val enabled = checkNotNull(track) { "Microphone unavailable" }.enabled()
        check(!focusMuted || !enabled) { "Focus mute not confirmed" }
        return MicrophoneState(callId, sender, if (focusMuted) userMuted else !enabled)
    }

    @Synchronized fun set(callId: String, peerId: String, muted: Boolean): MicrophoneState {
        val sender = ownSender(callId, peerId)
        checkNotNull(track).apply(!muted && !focusMuted)
        userMuted = muted
        pendingPolicy = false
        return MicrophoneState(callId, sender, muted)
    }

    @Synchronized fun toggle(callId: String): MicrophoneState {
        val current = read(callId)
        return set(callId, current.peerId, !current.muted)
    }
}
