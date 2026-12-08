package com.forta.chat.plugins.webrtc

import android.app.Activity
import android.content.Intent
import android.media.projection.MediaProjectionManager
import android.util.Log
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.PermissionState
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import org.webrtc.*
import java.util.concurrent.Executors

/**
 * Capacitor plugin bridging JavaScript WebRTC signaling to native WebRTC engine.
 *
 * All methods accept a peerId to route to the correct native PeerConnection.
 * The SDK creates multiple PCs during call setup (glare, renegotiation).
 */
@CapacitorPlugin(
    name = "NativeWebRTC",
    permissions = [
        Permission(
            strings = [android.Manifest.permission.RECORD_AUDIO],
            alias = "microphone"
        )
    ]
)
class WebRTCPlugin : Plugin() {

    companion object {
        private const val TAG = "WebRTCPlugin"
        // Keep the Capacitor thread free for hangup/close while Camera2 opens.
        private val cameraOpenWorker = Executors.newSingleThreadExecutor()

        // Singleton manager — survives across plugin method calls
        @Volatile
        var manager: NativeWebRTCManager? = null
            private set

    }

    /** The manager this plugin instance created, for its own teardown. */
    private var ownManager: NativeWebRTCManager? = null

    override fun load() {
        // WEE-47 (#834): construct the manager but DO NOT call initialize().
        // initialize() builds PeerConnectionFactory + JavaAudioDeviceModule,
        // and the ADM eagerly probes the VOICE_COMMUNICATION mic session on
        // Android 14+ / vivo OS 16 — claiming the input exclusively even
        // before any call exists, so other messengers (WhatsApp/Telegram)
        // cannot record audio after a cold-start of Forta. The factory is
        // not needed until the SDK actually creates the first peer
        // connection or local media stream; [ensureInitialized] guarantees
        // it is set up exactly once on the first call-time entry point.
        manager = NativeWebRTCManager(context).also { ownManager = it }

        ownManager?.onWebMicrophoneRequest = { request ->
            notifyListeners("onWebMicrophoneRequest", JSObject().apply {
                put("callId", request.callId)
                put("requestId", request.requestId)
                put("muted", request.muted)
            })
        }
        ownManager?.onNativeMicrophoneMute = { state ->
            notifyListeners("onNativeMicrophoneMute", JSObject().apply {
                put("callId", state.callId)
                put("peerId", state.peerId)
                put("muted", state.muted)
            })
        }

        // Wire CallActivity native hangup → JS event
        com.forta.chat.plugins.calls.CallActivity.onNativeHangup = {
            notifyListeners("onNativeHangup", JSObject())
        }

        // Wire CallActivity native video toggle → JS event for renegotiation
        com.forta.chat.plugins.calls.CallActivity.onNativeVideoToggle = { callId, requestId, enabled ->
            notifyListeners("onNativeVideoToggle", JSObject().apply {
                put("enabled", enabled)
                put("callId", callId)
                put("requestId", requestId)
            })
        }

        // Wire audio error callback to forward native audio failures to JS
        NativeWebRTCManager.onAudioError = { type, message ->
            Log.e("WebRTCAudio", "Audio error: type=$type, message=$message")
            notifyListeners("onAudioError", JSObject().apply {
                put("type", type)
                put("message", message)
            })
        }

        Log.d(TAG, "WebRTCPlugin loaded (manager constructed, init deferred)")
    }

    /**
     * WEE-47 (#834): lazy factory init.
     *
     * Returns the manager with [NativeWebRTCManager.initialize] guaranteed
     * to have run at least once. Called from the plugin methods that are
     * the first entry points into call setup — `createPeerConnection` and
     * `startLocalMedia`. `initialize()` itself is idempotent, so the cost
     * on the hot path is a single `isInitialized` boolean check.
     *
     * Deferring init keeps `JavaAudioDeviceModule` out of the cold-start
     * critical path; the ADM does not probe the VOICE_COMMUNICATION mic
     * session until the first call actually exists, which is the contract
     * the user expects (other apps' mic remains free on idle).
     */
    private fun ensureInitialized(): NativeWebRTCManager? {
        val mgr = manager ?: return null
        mgr.initialize()
        return mgr
    }

    /**
     * D-07: One-time AudioManager state dump at call start.
     * Logs mode, speaker state, mic mute, voice call volume, and output devices.
     * Filterable via: adb logcat WebRTCAudio:* *:S
     */
    private fun logAudioManagerState() {
        val am = context.getSystemService(android.content.Context.AUDIO_SERVICE) as? android.media.AudioManager ?: return
        val sb = StringBuilder("[WebRTCAudio] AudioManager state: ")
        sb.append("mode=").append(am.mode).append(" ")
        sb.append("speakerOn=").append(am.isSpeakerphoneOn).append(" ")
        sb.append("micMute=").append(am.isMicrophoneMute).append(" ")
        sb.append("voiceVol=").append(am.getStreamVolume(android.media.AudioManager.STREAM_VOICE_CALL))
        sb.append("/").append(am.getStreamMaxVolume(android.media.AudioManager.STREAM_VOICE_CALL))
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.M) {
            val devices = am.getDevices(android.media.AudioManager.GET_DEVICES_OUTPUTS)
            sb.append(" outputDevices=").append(devices.map { it.type })
        }
        Log.d("WebRTCAudio", sb.toString())
    }

    // -----------------------------------------------------------------------
    // Peer Connection Lifecycle
    // -----------------------------------------------------------------------

    @PluginMethod
    fun createPeerConnection(call: PluginCall) {
        // WEE-47: lazily build the PeerConnectionFactory on the first call-time
        // entry point. Pre-load init eagerly grabbed the VOICE_COMMUNICATION
        // mic session on Android 14+ / vivo OS 16, blocking other messengers.
        val mgr = ensureInitialized() ?: run {
            call.reject("Manager not initialized")
            return
        }

        val peerId = call.getString("peerId") ?: run {
            call.reject("Missing peerId")
            return
        }

        try {
            val iceServersArray = call.getArray("iceServers")
            val iceServers = mutableListOf<PeerConnection.IceServer>()

            if (iceServersArray != null) {
                for (i in 0 until iceServersArray.length()) {
                    val server = iceServersArray.getJSONObject(i)
                    val urls = mutableListOf<String>()

                    // Handle both "urls" (array or string) and "url" (string)
                    if (server.has("urls")) {
                        val urlsVal = server.get("urls")
                        if (urlsVal is org.json.JSONArray) {
                            for (j in 0 until urlsVal.length()) {
                                urls.add(urlsVal.getString(j))
                            }
                        } else {
                            urls.add(urlsVal.toString())
                        }
                    } else if (server.has("url")) {
                        urls.add(server.getString("url"))
                    }

                    val builder = PeerConnection.IceServer.builder(urls)
                    if (server.has("username")) {
                        builder.setUsername(server.getString("username"))
                    }
                    if (server.has("credential")) {
                        builder.setPassword(server.getString("credential"))
                    }
                    iceServers.add(builder.createIceServer())
                }
            }

            val iceTransportPolicy = call.getString("iceTransportPolicy") ?: "all"

            mgr.createPeerConnection(peerId, iceServers, iceTransportPolicy, object : NativeWebRTCManager.Listener {
                override fun onIceCandidate(peerId: String, candidate: IceCandidate) {
                    val data = JSObject().apply {
                        put("peerId", peerId)
                        put("candidate", candidate.sdp)
                        put("sdpMid", candidate.sdpMid)
                        put("sdpMLineIndex", candidate.sdpMLineIndex)
                    }
                    notifyListeners("onIceCandidate", data)
                }

                override fun onIceConnectionStateChange(peerId: String, state: PeerConnection.IceConnectionState) {
                    val data = JSObject().apply {
                        put("peerId", peerId)
                        put("state", state.name.lowercase())
                    }
                    notifyListeners("onIceConnectionStateChange", data)

                    // Notify CallActivity when connected
                    if (state == PeerConnection.IceConnectionState.CONNECTED ||
                        state == PeerConnection.IceConnectionState.COMPLETED) {
                        com.forta.chat.plugins.calls.CallActivity.markMediaConnected(true)
                        com.forta.chat.plugins.calls.CallActivity.onCallConnected?.invoke()
                    } else if (state == PeerConnection.IceConnectionState.CLOSED ||
                        state == PeerConnection.IceConnectionState.FAILED ||
                        state == PeerConnection.IceConnectionState.NEW) {
                        com.forta.chat.plugins.calls.CallActivity.markMediaConnected(false)
                    }
                }

                override fun onAddTrack(peerId: String, receiver: RtpReceiver, streams: Array<out MediaStream>) {
                    val track = receiver.track()
                    val streamId = streams.firstOrNull()?.id ?: ""
                    val data = JSObject().apply {
                        put("peerId", peerId)
                        put("kind", track?.kind() ?: "unknown")
                        put("trackId", track?.id() ?: "")
                        put("streamId", streamId)
                    }
                    notifyListeners("onTrack", data)

                    // The manager has already put the track on the call screen's renderer.
                    if (track is VideoTrack) {
                        com.forta.chat.plugins.calls.CallActivity.onRemoteVideo?.invoke()
                    }
                }

                override fun onRemoveTrack(peerId: String, receiver: RtpReceiver) {
                    val data = JSObject().apply {
                        put("peerId", peerId)
                    }
                    notifyListeners("onRemoveTrack", data)
                }

                override fun onRenegotiationNeeded(peerId: String) {
                    val data = JSObject().apply {
                        put("peerId", peerId)
                    }
                    notifyListeners("onRenegotiationNeeded", data)
                }

                override fun onSignalingStateChange(peerId: String, state: PeerConnection.SignalingState) {
                    val data = JSObject().apply {
                        put("peerId", peerId)
                        // W3C RTCSignalingState spelling ("have-local-offer", etc.) —
                        // libwebrtc's enum names use underscores, W3C uses dashes.
                        put("state", state.name.lowercase().replace("_", "-"))
                    }
                    notifyListeners("onSignalingStateChange", data)
                }
            })

            call.resolve()
        } catch (e: Exception) {
            Log.e(TAG, "createPeerConnection failed", e)
            call.reject("Failed to create peer connection: ${e.message}")
        }
    }

    // -----------------------------------------------------------------------
    // SDP Exchange
    // -----------------------------------------------------------------------

    @PluginMethod
    fun createOffer(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run {
            call.reject("Missing peerId")
            return
        }
        manager?.createOffer(peerId) { sdp ->
            if (sdp != null) {
                call.resolve(JSObject().apply {
                    put("sdp", sdp.description)
                    put("type", sdp.type.canonicalForm())
                })
            } else {
                call.reject("createOffer failed")
            }
        } ?: call.reject("Manager not initialized")
    }

    @PluginMethod
    fun createAnswer(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run {
            call.reject("Missing peerId")
            return
        }
        manager?.createAnswer(peerId) { sdp ->
            if (sdp != null) {
                call.resolve(JSObject().apply {
                    put("sdp", sdp.description)
                    put("type", sdp.type.canonicalForm())
                })
            } else {
                call.reject("createAnswer failed")
            }
        } ?: call.reject("Manager not initialized")
    }

    @PluginMethod
    fun setLocalDescription(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run {
            call.reject("Missing peerId")
            return
        }
        val sdpStr = call.getString("sdp") ?: run {
            call.reject("Missing sdp")
            return
        }
        val type = SdpTypes.parse(call.getString("type"), SessionDescription.Type.OFFER)
        val sdp = SessionDescription(type, sdpStr)

        manager?.setLocalDescription(peerId, sdp) { success ->
            if (success) call.resolve() else call.reject("setLocalDescription failed")
        } ?: call.reject("Manager not initialized")
    }

    @PluginMethod
    fun setRemoteDescription(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run {
            call.reject("Missing peerId")
            return
        }
        val sdpStr = call.getString("sdp") ?: run {
            call.reject("Missing sdp")
            return
        }
        val type = SdpTypes.parse(call.getString("type"), SessionDescription.Type.ANSWER)
        val sdp = SessionDescription(type, sdpStr)

        manager?.setRemoteDescription(peerId, sdp) { success ->
            if (success) call.resolve() else call.reject("setRemoteDescription failed")
        } ?: call.reject("Manager not initialized")
    }

    @PluginMethod
    fun addIceCandidate(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run {
            call.reject("Missing peerId")
            return
        }
        val candidateStr = call.getString("candidate") ?: run {
            call.reject("Missing candidate")
            return
        }
        val sdpMid = call.getString("sdpMid") ?: ""
        val sdpMLineIndex = call.getInt("sdpMLineIndex") ?: 0

        val candidate = IceCandidate(sdpMid, sdpMLineIndex, candidateStr)
        val added = manager?.addIceCandidate(peerId, candidate) ?: false

        if (added) call.resolve() else call.reject("addIceCandidate failed")
    }

    // -----------------------------------------------------------------------
    // Media Control
    // -----------------------------------------------------------------------

    @PluginMethod
    fun startLocalMedia(call: PluginCall) {
        // WEE-47: same lazy-init guard as createPeerConnection — covers the
        // path where startLocalMedia races createPeerConnection (the SDK
        // may fire either first depending on glare detection).
        val mgr = ensureInitialized() ?: run {
            call.reject("Manager not initialized")
            return
        }
        // Session 02 — single permission path.
        //
        // RECORD_AUDIO must already be granted via CallPlugin.requestAudioPermission
        // BEFORE we get here. Opening a second system dialog from inside
        // startLocalMedia would land in the middle of the call setup, steal
        // focus from the Activity, pause the WebRTC engine and drop the call
        // after 1-2 seconds. So this path only verifies state and fails fast
        // if the centralized permission gate was bypassed.
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            Log.w(TAG, "[WebRTCAudio] startLocalMedia without mic permission — failing fast")
            // A scoped upgrade reports its refusal to its own Matrix call. An
            // unscoped permission event would also fail a newer call in the slot.
            if (call.getString("peerId") == null) {
                notifyListeners("onAudioError", JSObject().apply {
                    put("type", "permission_denied")
                    put("message", "Microphone permission not granted")
                })
            }
            call.reject("RECORD_AUDIO permission not granted — must be requested before startLocalMedia")
            return
        }
        doStartLocalMedia(call, mgr)
    }

    private fun doStartLocalMedia(call: PluginCall, mgr: NativeWebRTCManager) {
        logAudioManagerState()  // D-07: one-time AudioManager state dump before audio start
        val peerId = call.getString("peerId") ?: ""
        val hasVideo = call.getBoolean("hasVideo", true) ?: true

        if (call.hasOption("peerId")) {
            cameraOpenWorker.execute {
                try {
                    if (mgr.startCallMedia(peerId, hasVideo)) call.resolve()
                    else call.reject("Camera request no longer owns this connection", "stale_peer")
                } catch (e: Exception) {
                    Log.w(TAG, "Camera acquisition failed for peer $peerId", e)
                    call.reject("Could not acquire call media", "capture_failed", e)
                }
            }
            return
        }
        try {
            mgr.startLocalAudio(peerId)
        } catch (e: AudioInitException) {
            // Surfacing AudioSource init failure up to JS. Previously the
            // native side silently continued with no audio track; the peer
            // saw "connected" but heard silence (#169, #432, etc.). We
            // reject the PluginCall with the concrete reason so the proxy
            // can translate it into a DOMException for the Matrix SDK,
            // which will then abort call setup cleanly.
            Log.e(TAG, "[WebRTCAudio] startLocalAudio threw AudioInitException: ${e.reason}", e)
            notifyListeners("onAudioError", JSObject().apply {
                put("type", e.reason)
                put("message", e.message ?: "audio init failed")
            })
            call.reject(e.message ?: "audio init failed", e.reason, e)
            return
        }
        Log.d("WebRTCAudio", "doStartLocalMedia: audio started for peerId=$peerId, hasVideo=$hasVideo")

        if (hasVideo && !mgr.startLocalVideo(peerId)) {
            call.reject("Camera unavailable or still closing", "capture_failed")
            return
        }
        call.resolve()
    }

    @PluginMethod
    fun bindMicrophoneCall(call: PluginCall) = withMicrophone(call) { mic, callId, peerId ->
        mic.bind(callId, peerId)
        call.resolve()
    }

    @PluginMethod
    fun getCallMicrophoneMuted(call: PluginCall) = withMicrophone(call) { mic, callId, peerId ->
        val state = mic.read(callId, peerId)
        call.resolve(JSObject().put("muted", state.muted))
    }

    @PluginMethod
    fun setCallMicrophoneMuted(call: PluginCall) = withMicrophone(call) { mic, callId, peerId ->
        val muted = requireNotNull(call.data.opt("muted") as? Boolean) { "Missing microphone state" }
        val state = mic.set(callId, peerId, muted)
        com.forta.chat.plugins.calls.CallActivity.refreshMicrophone(callId)
        call.resolve(JSObject().put("muted", state.muted))
    }

    @PluginMethod
    fun bindWebMicrophoneCall(call: PluginCall) {
        val own = ownManager
        val callId = call.getString("callId")
        val muted = call.data.opt("muted") as? Boolean
        if (own == null || own !== manager || callId.isNullOrBlank() || muted == null) {
            call.reject("Missing browser microphone owner or state")
            return
        }
        own.webMicrophone.bind(callId, muted)
        com.forta.chat.plugins.calls.CallActivity.refreshMicrophone(callId)
        call.resolve()
    }

    @PluginMethod
    fun startWebMicrophoneRequest(call: PluginCall) {
        val own = ownManager
        val callId = call.getString("callId")
        val requestId = call.getInt("requestId")
        val started = own != null && own === manager && !callId.isNullOrBlank() && requestId != null &&
            own.webMicrophone.start(callId, requestId)
        call.resolve(JSObject().put("started", started))
    }

    @PluginMethod
    fun confirmWebMicrophoneState(call: PluginCall) {
        val own = ownManager
        val callId = call.getString("callId")
        val requestId = call.getInt("requestId")
        val muted = call.data.opt("muted") as? Boolean
        if (own == null || own !== manager || callId.isNullOrBlank() || requestId == null ||
            requestId < 0 || !call.data.has("muted") || (muted == null && !call.data.isNull("muted"))) {
            call.reject("Invalid browser microphone acknowledgement")
            return
        }
        val afterRequestId = call.getInt("afterRequestId") ?: 0
        if (own.webMicrophone.confirm(callId, requestId, muted, afterRequestId)) {
            val failed = call.getBoolean("failed") == true || (requestId > 0 && muted == null)
            com.forta.chat.plugins.calls.CallActivity.refreshMicrophone(callId, failed)
        }
        call.resolve()
    }

    private fun withMicrophone(call: PluginCall, operation: (CallMicrophone, String, String) -> Unit) {
        val own = ownManager
        val callId = call.getString("callId")
        val peerId = call.getString("peerId")
        if (own == null || own !== manager || callId.isNullOrBlank() || peerId.isNullOrBlank()) {
            call.reject("Missing live microphone owner")
            return
        }
        try {
            operation(own.microphone, callId, peerId)
        } catch (e: Exception) {
            call.reject("Microphone operation could not be confirmed", e)
        }
    }

    @PluginMethod
    fun releaseLocalCamera(call: PluginCall) {
        val peerId = call.getString("peerId")
        if (peerId.isNullOrEmpty()) { call.reject("Missing peerId"); return }
        manager?.releaseCallCamera(peerId)
        call.resolve()
    }

    @PluginMethod
    fun setVideoEnabled(call: PluginCall) {
        val enabled = call.getBoolean("enabled", true) ?: true
        manager?.setVideoEnabled(enabled)
        call.resolve()
    }

    @PluginMethod
    fun switchCamera(call: PluginCall) {
        manager?.switchCamera()
        call.resolve()
    }

    // -----------------------------------------------------------------------
    // Screen Sharing
    // -----------------------------------------------------------------------

    private var screenShareCall: PluginCall? = null
    private val SCREEN_CAPTURE_REQUEST = 1001

    @PluginMethod
    fun startScreenShare(call: PluginCall) {
        val mgr = manager ?: run {
            call.reject("Manager not initialized")
            return
        }

        if (mgr.isScreenSharing()) {
            call.resolve(JSObject().apply { put("sharing", true) })
            return
        }

        screenShareCall = call
        val projectionManager = context.getSystemService(
            android.content.Context.MEDIA_PROJECTION_SERVICE
        ) as MediaProjectionManager

        val intent = projectionManager.createScreenCaptureIntent()
        startActivityForResult(call, intent, "handleScreenShareResult")
    }

    @com.getcapacitor.annotation.ActivityCallback
    fun handleScreenShareResult(call: PluginCall, result: ActivityResult) {
        if (result.resultCode == Activity.RESULT_OK && result.data != null) {
            manager?.startScreenCapture(result.resultCode, result.data!!)
            call.resolve(JSObject().apply { put("sharing", true) })
        } else {
            call.resolve(JSObject().apply { put("sharing", false) })
        }
        screenShareCall = null
    }

    @PluginMethod
    fun stopScreenShare(call: PluginCall) {
        manager?.stopScreenCapture()
        call.resolve(JSObject().apply { put("sharing", false) })
    }

    // -----------------------------------------------------------------------
    // Native Call UI
    // -----------------------------------------------------------------------

    @PluginMethod
    fun launchCallUI(call: PluginCall) {
        val callerName = call.getString("callerName") ?: "Unknown"
        val callType = call.getString("callType") ?: "video"
        val callId = call.getString("callId") ?: ""
        val direction = call.getString("direction") ?: "outgoing"

        ownManager?.takeIf { it === manager }?.let {
            it.microphone.open(callId)
            it.webMicrophone.open(callId)
        }
        // Start foreground service to keep call alive in background. Keyed by
        // callId so this call's own stop, however late, cannot end the next one.
        com.forta.chat.plugins.calls.CallForegroundService.start(
            context, callerName, callType, callId
        )

        com.forta.chat.plugins.calls.CallActivity.launch(
            context, callerName, callType, callId, direction
        )
        call.resolve()
    }

    @PluginMethod
    fun dismissCallUI(call: PluginCall) {
        val callId = call.getString("callId")
        callId?.let {
            ownManager?.takeIf { owner -> owner === manager }?.apply {
                microphone.end(it)
                webMicrophone.end(it)
            }
            com.forta.chat.plugins.calls.CallActivity.endCameraRequests(it)
        }
        // The call screen is process-wide like the service: a finalize that
        // reaches native after the next call's launchCallUI must not close that
        // call's screen (`redial5`, 2026-09-18: the conversation went on with
        // MainActivity on top and no call controls).
        if (com.forta.chat.plugins.calls.CallForegroundService.isStartStale(callId)) {
            Log.w(TAG, "dismissCallUI for $callId: screen left up — a newer call started")
        } else {
            com.forta.chat.plugins.calls.CallActivity.onCallEnded?.invoke()
        }
        com.forta.chat.plugins.calls.CallForegroundService.stop(context, callId)
        call.resolve()
    }

    @PluginMethod
    fun updateCallStatus(call: PluginCall) {
        val status = call.getString("status") ?: ""
        val duration = call.getString("duration") ?: ""
        com.forta.chat.plugins.calls.CallForegroundService.updateStatus(
            context, status, duration
        )
        call.resolve()
    }

    @PluginMethod
    fun confirmLocalVideoState(call: PluginCall) {
        val callId = call.getString("callId")
        val requestId = call.getInt("requestId")
        val muted = call.getBoolean("muted")
        if (callId.isNullOrEmpty() || requestId == null || muted == null) {
            call.reject("Missing camera toggle acknowledgement")
            return
        }
        com.forta.chat.plugins.calls.CallActivity.confirmLocalVideoState(callId, requestId, muted)
        call.resolve()
    }

    @PluginMethod
    fun updateRemoteVideoState(call: PluginCall) {
        val muted = call.getBoolean("muted") ?: false
        com.forta.chat.plugins.calls.CallActivity.onRemoteVideoMuted?.invoke(muted)
        call.resolve()
    }

    // -----------------------------------------------------------------------
    // Cleanup
    // -----------------------------------------------------------------------

    @PluginMethod
    fun closePeerConnection(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run {
            call.reject("Missing peerId")
            return
        }
        manager?.closePeerConnection(peerId)
        call.resolve()
    }

    /**
     * Session 23: close every PeerConnection AND dispose local
     * AudioSource/VideoSource. Used during call finalization — closing
     * the PCs alone is not enough; a leaked AudioSource keeps the
     * underlying AudioRecord alive and locks the microphone for the
     * whole device until the OS process exits.
     *
     * Idempotent: calling on an already-cleaned manager is a no-op.
     */
    @PluginMethod
    fun closeAllPeerConnections(call: PluginCall) {
        // The PeerConnections are global. The finalize of an ended call can
        // reach this step after the next call's launchCallUI — a step that
        // blocked past the dial's wait, or an incoming call answered in the
        // window — and would close the new call's connection with the old
        // one's. Named by the finalize, the close is skipped for a call a
        // newer start has replaced; that call's own finalize closes all.
        val callId = call.getString("callId")
        if (com.forta.chat.plugins.calls.CallForegroundService.isStartStale(callId)) {
            Log.w(TAG, "closeAllPeerConnections for $callId skipped — a newer call started")
            call.resolve(JSObject().apply { put("skipped", true) })
            return
        }
        // N1: when the call ended. A connection created after it — the next
        // call's invite — stays up; see ReleaseScopePolicy.
        manager?.closeAllPeerConnections(call.getLong("createdBefore"))
        com.forta.chat.plugins.calls.CallActivity.markMediaConnected(false)
        call.resolve(JSObject().apply { put("skipped", false) })
    }

    @PluginMethod
    fun getConnectionState(call: PluginCall) {
        val peerId = call.getString("peerId") ?: ""
        val state = manager?.getConnectionState(peerId) ?: "UNKNOWN"
        call.resolve(JSObject().apply {
            put("state", state)
        })
    }

    /**
     * Session 02: forward JS pc.restartIce() into native PeerConnection.
     *
     * The JS SDK (matrix-js-sdk-bastyon) calls restartIce() on any network
     * flip (WiFi ↔ cellular), on ICE disconnected, or during glare. With
     * the old JS no-op this never reached native, so the ICE agent stayed
     * wedged in a failed state and the call was dropped after ~1-2 seconds.
     */
    @PluginMethod
    fun restartIce(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run {
            call.reject("Missing peerId")
            return
        }
        val ok = manager?.restartIce(peerId) ?: false
        if (ok) call.resolve() else call.reject("restartIce failed (peer not found)")
    }

    /**
     * Session 02: return real native WebRTC stats so the JS SDK and our
     * diagnostics can confirm media is flowing. Previously we returned an
     * empty Map, which made the SDK believe the peer was silent and made
     * webrtc-diagnostics raise false ZERO_AUDIO_ALERT on every call.
     */
    @PluginMethod
    fun getStats(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run {
            call.reject("Missing peerId")
            return
        }
        val mgr = manager ?: run {
            call.reject("Manager not initialized")
            return
        }
        mgr.getStats(peerId) { report ->
            if (report == null) {
                call.reject("getStats failed (peer not found)")
            } else {
                call.resolve(JSObject().apply { put("report", report) })
            }
        }
    }

    override fun handleOnDestroy() {
        // Only this bridge's manager: an app relaunched while the old activity
        // was still finishing loads the new plugin first, and clearing the
        // shared slot left every later WebRTC call "Manager not initialized".
        val own = ownManager
        ownManager = null
        own?.dispose()
        if (manager === own) manager = null
        super.handleOnDestroy()
    }
}
