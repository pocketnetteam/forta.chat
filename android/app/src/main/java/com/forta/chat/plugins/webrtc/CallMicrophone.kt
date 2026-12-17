package com.forta.chat.plugins.webrtc

internal data class MicrophoneState(val callId: String, val peerId: String, val muted: Boolean)

/** One shared libwebrtc AudioTrack. The UI/focus thread never waits for camera or PC teardown. */
internal class CallMicrophone(
    private val scheduleRetry: (Runnable) -> Unit = {},
    private val requestFocus: (String) -> Unit = {},
    private val refresh: (String) -> Unit = {},
) {
    private class Track(val enabled: () -> Boolean, val setEnabled: (Boolean) -> Boolean) {
        var retired = false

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
    private var retry: Runnable? = null

    @Synchronized fun open(callId: String) {
        if (callId.isBlank() || callId == activeCall) return
        retry = null
        activeCall = callId
        userMuted = false
        focusMuted = false
        pendingPolicy = true
        reconcile()
    }

    @Synchronized fun end(callId: String) {
        if (activeCall != callId) return
        activeCall = null
        retry = null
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

    @Synchronized fun cancelAttach(peerId: String) {
        attaching -= peerId
        reconcile()
    }

    @Synchronized fun attach(peerId: String) {
        attaching -= peerId
        senders += peerId
        reconcile()
    }

    @Synchronized fun retirePeer(peerId: String) { peers.remove(peerId) }

    @Synchronized fun removePeer(peerId: String, released: Boolean = true) {
        attaching -= peerId
        peers.remove(peerId)
        if (senders.remove(peerId) && !released) {
            // Neither close nor sender detachment was confirmed. Never reopen
            // this shared track for a peer that may still be transmitting.
            track?.retired = true
            pendingPolicy = true
        }
        reconcile()
    }

    @Synchronized fun install(enabled: () -> Boolean, setEnabled: (Boolean) -> Boolean) {
        val fresh = Track(enabled, setEnabled)
        fresh.apply(activeCall == null || (!userMuted && !focusMuted))
        track = fresh
    }

    @Synchronized fun isRetired() = track?.retired == true

    // mediaLock serializes topology changes. Do not hold the UI lock
    // across WebRTC sender operations: a concurrent mute must still win.
    fun replaceRetired(enabled: () -> Boolean, setEnabled: (Boolean) -> Boolean, swap: (String) -> Boolean) {
        val fresh = Track(enabled, setEnabled)
        fresh.apply(false)
        val (old, targets) = synchronized(this) {
            val old = checkNotNull(track)
            check(old.retired && attaching.isEmpty())
            old.apply(false)
            old to senders.toSet()
        }
        for (peer in targets) check(swap(peer)) { "Microphone replacement rejected" }
        synchronized(this) {
            check(track === old && targets == senders)
            track = fresh
            retry = null
            pendingPolicy = true
            reconcile()
        }
    }

    @Synchronized fun removeTrack() {
        retry = null
        track = null
        senders.clear()
        attaching.clear()
        activeCall?.let(refresh)
    }

    @Synchronized fun focus(callId: String, muted: Boolean) {
        if (activeCall != callId) return
        focusMuted = muted
        pendingPolicy = true
        reconcile()
    }

    @Synchronized fun needsFocus(callId: String) =
        // Focus belongs to the call. A gain during replacement still leaves
        // the retired track silent; only its successor can apply the gain.
        focusMuted && !userMuted && track != null && exclusiveSender(callId) != null

    private inner class Retry : Runnable {
        override fun run() = synchronized(this@CallMicrophone) {
            if (retry !== this) return@synchronized
            retry = null
            if (pendingPolicy) reconcile()
        }
    }

    private fun reconcile() {
        // A failed native write can outlive the last ICE or focus event.
        // Only retry failed writes, never poll a healthy or unowned sender.
        try {
            applyPending()
        } catch (_: RuntimeException) {
            if (retry == null) {
                val task = Retry()
                retry = task
                scheduleRetry(task)
            }
        }
        activeCall?.let(refresh)
    }

    private fun applyPending() {
        if (!pendingPolicy) return
        val current = track ?: return
        if (current.retired) {
            current.apply(false)
            pendingPolicy = false
            return
        }
        val owner = activeCall ?: return
        // An interruption must silence shared capture even during PC turnover.
        // Restoring it always requires a single, fully attached owner.
        if (!focusMuted && exclusiveSender(owner) == null) return
        current.apply(!userMuted && !focusMuted)
        pendingPolicy = false
    }

    private fun exclusiveSender(callId: String): String? {
        if (callId != activeCall || attaching.isNotEmpty()) return null
        return senders.singleOrNull()?.takeIf { peers[it] == callId }
    }

    private fun ownSender(callId: String, peerId: String?): String {
        check(track?.retired != true) { "Microphone track still shared with a retired connection" }
        val sender = exclusiveSender(callId)
        check(sender != null && (peerId == null || peerId == sender)) { "No exclusive microphone sender for this call" }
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
        if (muted && isRetired() && exclusiveSender(callId) == peerId) {
            userMuted = true
            checkNotNull(track).apply(false)
            return MicrophoneState(callId, peerId, true)
        }
        val sender = ownSender(callId, peerId)
        checkNotNull(track).apply(!muted && !focusMuted)
        userMuted = muted
        pendingPolicy = false
        // A missing GAIN must not strand an explicit unmute on either screen.
        // The track stays silent until the service confirms focus.
        if (needsFocus(callId)) requestFocus(callId)
        return MicrophoneState(callId, sender, muted)
    }

    @Synchronized fun toggle(callId: String): MicrophoneState {
        if (isRetired()) return set(callId, checkNotNull(exclusiveSender(callId)), true)
        val current = read(callId)
        return set(callId, current.peerId, !current.muted)
    }
}
