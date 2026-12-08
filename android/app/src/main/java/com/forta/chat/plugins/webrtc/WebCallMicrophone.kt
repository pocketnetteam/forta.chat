package com.forta.chat.plugins.webrtc

import java.util.concurrent.atomic.AtomicInteger

internal data class WebMicrophoneRequest(val callId: String, val requestId: Int, val muted: Boolean)

/** Only the browser's readback can attest to the state of its outgoing track. */
internal class WebCallMicrophone(private val now: () -> Long) {
    private data class Owner(val id: String, val muted: Boolean?)
    private data class Pending(val id: Int, val deadline: Long, val started: Boolean = false)

    private var screen: String? = null
    private var owner: Owner? = null
    private var beforeLaunch: Owner? = null
    private var latestRequest = 0
    private var pending: Pending? = null

    @Synchronized fun open(callId: String) {
        if (screen == callId) return
        screen = callId
        owner = beforeLaunch?.takeIf { it.id == callId }
        if (owner != null) beforeLaunch = null
        latestRequest = 0
        pending = null
    }

    @Synchronized fun bind(callId: String, muted: Boolean) {
        val browser = Owner(callId, muted)
        if (callId != screen) beforeLaunch = browser
        else if (latestRequest == 0) owner = browser
    }

    @Synchronized fun end(callId: String) {
        if (beforeLaunch?.id == callId) beforeLaunch = null
        if (screen != callId) return
        screen = null
        owner = null
        pending = null
    }

    @Synchronized fun owns(callId: String) = owner?.id == callId

    @Synchronized fun read(callId: String): Boolean? = owner?.takeIf { it.id == callId }?.muted

    @Synchronized fun request(callId: String): WebMicrophoneRequest? {
        val browser = owner?.takeIf { it.id == callId } ?: return null
        val time = now()
        if (pending?.let { time < it.deadline } == true) return null
        latestRequest = sequence.incrementAndGet()
        pending = Pending(latestRequest, time + TIMEOUT_MS)
        owner = browser.copy(muted = null)
        // If a timed-out SDK operation might have opened the microphone, only offer mute.
        return WebMicrophoneRequest(callId, latestRequest, browser.muted != true)
    }

    @Synchronized fun start(callId: String, requestId: Int): Boolean {
        val work = pending ?: return false
        if (!owns(callId) || work.id != requestId || work.started || now() >= work.deadline) return false
        pending = work.copy(started = true)
        return true
    }

    @Synchronized fun timeout(callId: String, requestId: Int): Boolean {
        val work = pending ?: return false
        if (!owns(callId) || work.id != requestId || now() < work.deadline) return false
        // Started work can still change its sender. Its matching readback remains valid until superseded.
        if (!work.started) pending = null
        return true
    }

    @Synchronized fun confirm(callId: String, requestId: Int, muted: Boolean?, afterRequestId: Int = 0): Boolean {
        val browser = owner?.takeIf { it.id == callId } ?: return false
        if (requestId == 0) {
            if (pending != null || latestRequest != afterRequestId) return false
        } else {
            val work = pending ?: return false
            if (work.id != requestId || !work.started) return false
            pending = null
        }
        owner = browser.copy(muted = muted)
        return true
    }

    companion object {
        const val TIMEOUT_MS = 5000L
        private val sequence = AtomicInteger()
    }
}
