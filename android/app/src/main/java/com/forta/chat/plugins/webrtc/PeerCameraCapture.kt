package com.forta.chat.plugins.webrtc

/** Called under the manager's media lock, including when peers close or inherit local tracks. */
internal class PeerCameraCapture {
    private var owner: String? = null

    fun start(peerId: String, livePeers: Set<String>, acquire: () -> Unit): Boolean {
        if (peerId !in livePeers || !canAttach(peerId)) return false
        owner = peerId
        acquire()
        return true
    }

    fun canAttach(peerId: String): Boolean = owner == null || owner == peerId

    fun ownerGone(livePeers: Set<String>): Boolean = owner?.let { it !in livePeers } == true

    fun clear() { owner = null }
}
