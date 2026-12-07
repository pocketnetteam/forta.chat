package com.forta.chat.plugins.calls

/** The OS delivers a permission result to the Activity that requested it. */
internal class CallCameraPermission(restoredOwner: String? = null) {
    var owner: String? = restoredOwner
        private set

    fun request(callId: String): Boolean {
        if (owner != null || callId.isEmpty()) return false
        owner = callId
        return true
    }

    fun consume(callId: String?, granted: Boolean): Boolean {
        val pending = owner ?: return false
        owner = null
        return granted && pending == callId
    }
}

/** Main-thread control state outlives the screen, just like the native media. */
internal class CallCameraRequests {
    private var owner: String? = null
    private var requestId = 0
    private var requested: Boolean? = null
    private var confirmed = false

    fun open(callId: String, initiallyEnabled: Boolean): Boolean {
        if (owner != callId) {
            owner = callId
            confirmed = initiallyEnabled
            requested = null
        }
        return confirmed
    }

    fun end(callId: String) {
        if (owner == callId) owner = null
    }

    fun owns(callId: String) = owner == callId

    fun nextEnabled() = !(requested ?: confirmed)

    fun request(callId: String, enabled: Boolean): Int? {
        if (owner != callId) return null
        requested = enabled
        if (!enabled) confirmed = false
        return ++requestId
    }

    fun confirm(callId: String, id: Int, muted: Boolean): Boolean? {
        val desired = requested ?: return null
        if (owner != callId || requestId != id) return null
        requested = null
        // A failed mute can report the SDK's old unmuted state. Only an
        // explicit enable may re-enable the native sender.
        confirmed = desired && !muted
        return confirmed
    }
}
