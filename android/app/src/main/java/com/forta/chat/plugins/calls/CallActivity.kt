package com.forta.chat.plugins.calls

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.AnimatorSet
import android.animation.ObjectAnimator
import android.app.Activity
import android.app.PictureInPictureParams
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import android.util.Rational
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.view.animation.AccelerateDecelerateInterpolator
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import com.forta.chat.R
import com.forta.chat.plugins.locale.LocaleHelper
import com.forta.chat.utils.WindowInsetsHelper
import com.forta.chat.plugins.webrtc.NativeWebRTCManager
import com.forta.chat.plugins.webrtc.WebRTCPlugin
import org.webrtc.RendererCommon
import org.webrtc.SurfaceViewRenderer
import org.webrtc.VideoTrack

/**
 * Full-screen native call Activity with WebRTC video rendering.
 *
 * Features:
 * - SurfaceViewRenderer for remote + local video
 * - Call controls: mute, video toggle, camera flip, speaker, hangup
 * - Proximity sensor for voice calls (screen off when near ear)
 * - Picture-in-Picture support
 * - Auto-hiding controls (show on tap, hide after 5s)
 */
class CallActivity : Activity(), SensorEventListener {

    override fun attachBaseContext(newBase: Context) {
        super.attachBaseContext(LocaleHelper.wrapContext(newBase))
    }

    companion object {
        private const val TAG = "CallActivity"
        private const val CONTROLS_HIDE_DELAY_MS = 5000L
        private const val REQUEST_INITIAL_CAMERA = 1002
        private const val REQUEST_ENABLE_CAMERA = 1003
        private const val CAMERA_PERMISSION_OWNER = "cameraPermissionOwner"

        const val EXTRA_CALLER_NAME = "callerName"
        const val EXTRA_CALL_TYPE = "callType"
        const val EXTRA_CALL_ID = "callId"
        const val EXTRA_DIRECTION = "direction"

        // Static callback for hangup from JS side
        var onCallEnded: (() -> Unit)? = null

        // Static callback for ICE connected state
        var onCallConnected: (() -> Unit)? = null

        /**
         * Whether the current call's media is connected, for a screen created
         * after the fact (reopened from the ongoing-call notification): the
         * onCallConnected callback has already fired by then, and the screen
         * sat on "Connecting…" for the rest of the call.
         */
        @Volatile
        var mediaConnected = false
            private set

        /**
         * When the current call's media first connected (elapsedRealtime), so
         * a screen reopened mid-call shows the call's duration, not the time
         * since the screen opened.
         */
        @Volatile
        var mediaConnectedAtMs = 0L
            private set

        fun markMediaConnected(connected: Boolean) {
            if (connected && !mediaConnected) mediaConnectedAtMs = android.os.SystemClock.elapsedRealtime()
            if (!connected) mediaConnectedAtMs = 0L
            mediaConnected = connected
        }

        // Static callback for native hangup button
        var onNativeHangup: (() -> Unit)? = null

        // Static callback for remote video received
        var onRemoteVideo: (() -> Unit)? = null

        // Static callback for native video toggle (needs JS renegotiation)
        var onNativeVideoToggle: ((String, Int, Boolean) -> Unit)? = null

        fun refreshMicrophone(callId: String, failed: Boolean = false) {
            backstopHandler.post {
                currentInstance?.takeIf { it.shownCallId == callId }?.apply {
                    readMicrophone()
                    if (failed) showMicrophoneError()
                }
            }
        }

        private val cameraRequests = CallCameraRequests()

        fun confirmLocalVideoState(callId: String, requestId: Int, muted: Boolean) {
            backstopHandler.post {
                if (CallForegroundService.isStartStale(callId)) return@post
                val enabled = cameraRequests.confirm(callId, requestId, muted) ?: return@post
                WebRTCPlugin.manager?.setCapturedVideoEnabled(enabled)
                currentInstance?.takeIf { it.liveCameraCallId() == callId }?.showLocalVideo(enabled)
            }
        }

        fun endCameraRequests(callId: String) {
            backstopHandler.post { cameraRequests.end(callId) }
        }

        // Static callback for remote video mute state changes
        var onRemoteVideoMuted: ((Boolean) -> Unit)? = null

        /** The call screen on display, for [scheduleRemoteHangupClose]. */
        @Volatile
        private var currentInstance: CallActivity? = null

        private val backstopHandler by lazy { Handler(Looper.getMainLooper()) }

        /**
         * The peer's hangup push ended [endedCallId]. JS closes this screen when it
         * processes the end; a page Chromium froze behind the screen never does, and
         * the finished call stayed on screen. If that call's screen still shows after
         * [CallScreenBackstopPolicy.GRACE_MS], native closes it.
         */
        fun scheduleRemoteHangupClose(endedCallId: String?) {
            endedCallId?.let(::endCameraRequests)
            backstopHandler.postDelayed({
                val screen = currentInstance ?: return@postDelayed
                if (screen.isFinishing || !CallScreenBackstopPolicy.closes(screen.shownCallId, endedCallId)) {
                    return@postDelayed
                }
                Log.w(TAG, "call screen for $endedCallId still open ${CallScreenBackstopPolicy.GRACE_MS} ms after the hangup push, closing it")
                screen.finish()
            }, CallScreenBackstopPolicy.GRACE_MS)
        }

        fun launch(context: Context, callerName: String, callType: String, callId: String, direction: String) {
            val intent = Intent(context, CallActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
                putExtra(EXTRA_CALLER_NAME, callerName)
                putExtra(EXTRA_CALL_TYPE, callType)
                putExtra(EXTRA_CALL_ID, callId)
                putExtra(EXTRA_DIRECTION, direction)
            }
            context.startActivity(intent)
        }
    }

    // UI
    private lateinit var remoteVideoView: SurfaceViewRenderer
    private lateinit var localVideoView: SurfaceViewRenderer
    private lateinit var callerNameText: TextView
    private lateinit var callStatusText: TextView
    private lateinit var topBar: View
    private lateinit var controlsBar: View

    // Buttons
    private lateinit var btnMute: ImageButton
    private lateinit var btnVideo: ImageButton
    private lateinit var btnFlip: ImageButton
    private lateinit var btnAudioRoute: ImageButton
    private lateinit var btnHangup: ImageButton

    // Voice mode views
    private var voiceBg: View? = null
    private var voiceCenter: View? = null
    private var avatarText: TextView? = null
    private var flipContainer: View? = null
    private var pulseAnimator: AnimatorSet? = null
    private var remoteNoVideo: View? = null
    private var remoteAvatarText: TextView? = null

    // State
    private var isMuted: Boolean? = null
    private var isVideoEnabled = true
    private var callType = "video"
    private var callerName = "Unknown"
    private var callDurationSeconds = 0
    private var isConnected = false
    /** Matrix call id this screen shows, from the launch intent. */
    private var shownCallId = ""
    private lateinit var cameraPermission: CallCameraPermission

    // Shared audio router — obtained via AudioRouter.getSharedInstance in
    // onCreate; lifecycle-wise the Activity only attaches / detaches its UI
    // listener. Actual start() / stop() is driven by the call state machine
    // in JS (`nativeCallBridge.startAudioRouting` / `stopAudioRouting`), so
    // the router keeps running across CallActivity recreation (e.g. after
    // PiP resize) without tearing MODE_IN_COMMUNICATION mid-call.
    private lateinit var audioRouter: AudioRouter
    private val audioRouterUiListener = object : AudioRouter.Listener {
        override fun onAudioDeviceChanged(state: AudioRouter.AudioDeviceState) {
            runOnUiThread { updateAudioRouteUI(state) }
        }
    }

    // Sensors & Power
    private var sensorManager: SensorManager? = null
    private var proximitySensor: Sensor? = null
    private var proximityWakeLock: PowerManager.WakeLock? = null

    // Timer
    private val handler = Handler(Looper.getMainLooper())
    private val timerRunnable = object : Runnable {
        override fun run() {
            callDurationSeconds++
            updateTimerDisplay()
            handler.postDelayed(this, 1000)
        }
    }

    // Auto-hide controls
    private data class RevealTap(val button: View, val x: Float, val y: Float, val upTime: Long)
    private var revealTap: RevealTap? = null
    private var consumeRepeat = false
    private val actionButtons by lazy { listOf(btnMute, btnVideo, btnFlip, btnAudioRoute, btnHangup) }
    private var controlsShown = true
    private val hideControlsRunnable = Runnable {
        if (isConnected && callType == "video") setControlsVisible(false)
    }

    // -----------------------------------------------------------------------
    // Lifecycle
    // -----------------------------------------------------------------------

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Session 31 (#644 Xiaomi 12X / 14T): bind hardware volume keys to
        // STREAM_VOICE_CALL while the in-call surface is on screen. Without
        // this the keys default to STREAM_MUSIC and pressing volume-up/down
        // during a VoIP call is silently ignored — the in-call audio volume
        // can only be changed via the system slider, which most users never
        // discover. setVolumeControlStream is per-Activity and is reset
        // automatically when this Activity is destroyed.
        volumeControlStream = AudioManager.STREAM_VOICE_CALL

        // Keep screen on, show over lock screen
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
            )
        }

        // Translucent window allows SurfaceView surfaces to be visible behind the window
        window.setFormat(android.graphics.PixelFormat.TRANSLUCENT)

        setContentView(R.layout.activity_call)
        bindViews()
        setupListeners()

        // Apply real system bar insets instead of hardcoded 48dp
        WindowInsetsHelper.setupEdgeToEdge(
            activity = this,
            topView = topBar,
            bottomView = controlsBar,
            onInsets = { top, _, _, _ ->
                val lp = localVideoView.layoutParams as FrameLayout.LayoutParams
                lp.topMargin = top + (16 * resources.displayMetrics.density).toInt()
                localVideoView.layoutParams = lp
            }
        )

        // Read extras
        callerName = intent.getStringExtra(EXTRA_CALLER_NAME) ?: "Unknown"
        callType = intent.getStringExtra(EXTRA_CALL_TYPE) ?: "video"
        shownCallId = intent.getStringExtra(EXTRA_CALL_ID).orEmpty()
        isVideoEnabled = cameraRequests.open(shownCallId, callType == "video")
        cameraPermission = CallCameraPermission(savedInstanceState?.getString(CAMERA_PERMISSION_OWNER))

        callerNameText.text = callerName
        callStatusText.text = getString(R.string.call_connecting)

        // Mode setup
        if (!isVideoEnabled && callType == "voice") {
            voiceBg?.visibility = View.VISIBLE
            voiceCenter?.visibility = View.VISIBLE
            remoteVideoView.visibility = View.GONE
            localVideoView.visibility = View.GONE
            flipContainer?.visibility = View.GONE
            avatarText?.text = callerName.take(2).uppercase()
            startPulseAnimation()
        } else {
            // Video call: show voice mode UI until remote video arrives
            voiceBg?.visibility = View.VISIBLE
            voiceCenter?.visibility = View.VISIBLE
            avatarText?.text = callerName.take(2).uppercase()
            remoteVideoView.visibility = View.GONE
            startPulseAnimation()
        }

        // Attach to the shared AudioRouter. DO NOT construct a new one and
        // DO NOT call start() here — the call lifecycle in JS already brought
        // routing up via nativeCallBridge.startAudioRouting right after
        // placeCall/answer. Starting a second time would be a no-op (guarded)
        // but constructing a second router would re-create the earlier
        // "two callbacks racing setCommunicationDevice" bug (#355, #442).
        audioRouter = AudioRouter.getSharedInstance(this)
        audioRouter.setUiListener(audioRouterUiListener)
        // Paint the current state immediately so the speaker/BT icon doesn't
        // flicker into the default pose while we wait for the first
        // onAudioDeviceChanged callback.
        updateAudioRouteUI(audioRouter.getState())

        // Proximity sensor (for voice calls)
        sensorManager = getSystemService(Context.SENSOR_SERVICE) as SensorManager
        proximitySensor = sensorManager?.getDefaultSensor(Sensor.TYPE_PROXIMITY)

        // Proximity wake lock
        val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
        if (powerManager.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) {
            proximityWakeLock = powerManager.newWakeLock(
                PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK,
                "forta:call_proximity"
            )
        }

        // Always init renderers (remote video needed for all call types)
        initVideoRenderers()

        // Request camera permission if needed for video calls
        if (isVideoEnabled && checkSelfPermission(android.Manifest.permission.CAMERA)
            != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestCameraPermission(REQUEST_INITIAL_CAMERA)
        }
        updateButtonStates()

        currentInstance = this
        // Register for call end
        onCallEnded = {
            runOnUiThread {
                cameraRequests.end(shownCallId)
                finish()
            }
        }
        // Register for remote video
        onRemoteVideo = { runOnUiThread { onRemoteVideoReceived() } }
        // Register for remote video mute state
        onRemoteVideoMuted = { muted -> runOnUiThread { onRemoteVideoMuteChanged(muted) } }
        // Register for call connected
        onCallConnected = { runOnUiThread { handleCallConnected() } }
        // A screen reopened mid-call: the mute the previous screen (or JS)
        // applied lives on the native track, not in this new instance.
        readMicrophone()
        if (mediaConnected) handleCallConnected()

        Log.d(TAG, "CallActivity created: $callerName, type=$callType")
    }

    override fun onResume() {
        super.onResume()
        if (callType == "voice") {
            proximitySensor?.let {
                sensorManager?.registerListener(this, it, SensorManager.SENSOR_DELAY_NORMAL)
            }
            proximityWakeLock?.let {
                if (!it.isHeld) it.acquire()
            }
        }

        // D-10 / Session 54: Restore audio context only if the call is
        // really still alive. Previously we keyed off WebRTCPlugin.manager
        // alone, which can outlive the call lifecycle (e.g. when the
        // foreground service was killed by the OEM but the JS-side manager
        // reference was never cleared). In that case onResume was happily
        // re-applying MODE_IN_COMMUNICATION on a corpse call, leaving the
        // device's volume controls stuck on VoIP-only until reboot (#708).
        val hasActiveCall = WebRTCPlugin.manager != null && CallForegroundService.isRunning
        if (hasActiveCall) {
            // Through the router, not a direct AudioManager write: it re-applies
            // the mode only when the OS actually reset it, records the event in
            // the call's audio timeline, and keeps the reset owned by the same
            // watchdog that owns start().
            AudioRouter.getSharedInstance(applicationContext).ensureCommunicationMode("resume")
            Log.d("WebRTCAudio", "onResume: ensured MODE_IN_COMMUNICATION, re-requesting audio focus")
            CallForegroundService.reRequestAudioFocus(this)
        }
    }

    override fun onPause() {
        sensorManager?.unregisterListener(this)
        proximityWakeLock?.let {
            if (it.isHeld) it.release()
        }
        super.onPause()
    }

    override fun onRequestPermissionsResult(
        requestCode: Int, permissions: Array<out String>, grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQUEST_INITIAL_CAMERA && requestCode != REQUEST_ENABLE_CAMERA) return
        val granted = grantResults.firstOrNull() == android.content.pm.PackageManager.PERMISSION_GRANTED
        if (!cameraPermission.consume(liveCameraCallId(), granted)) return
        if (requestCode == REQUEST_ENABLE_CAMERA) {
            requestLocalVideo(true)
        } else if (isVideoEnabled) {
            WebRTCPlugin.manager?.startLocalVideo("", localVideoView)
            localVideoView.visibility = View.VISIBLE
            setupLocalVideoDrag()
        }
    }

    private fun liveCameraCallId(): String? = shownCallId.takeIf {
        it.isNotEmpty() && currentInstance === this && !isFinishing && !isDestroyed &&
            cameraRequests.owns(it) && !CallForegroundService.isStartStale(it)
    }

    private fun requestCameraPermission(requestCode: Int) {
        if (cameraPermission.request(shownCallId)) {
            requestPermissions(arrayOf(android.Manifest.permission.CAMERA), requestCode)
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(CAMERA_PERMISSION_OWNER, cameraPermission.owner)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        // SINGLE_TOP: JS launches the screen again once the call is answered.
        val id = intent.getStringExtra(EXTRA_CALL_ID).orEmpty()
        if (id.isNotEmpty() && id != shownCallId) {
            revealTap = null
            setIntent(intent)
            shownCallId = id
            readMicrophone()
            callType = intent.getStringExtra(EXTRA_CALL_TYPE) ?: "voice"
            showLocalVideo(cameraRequests.open(id, callType == "video"))
        }
    }

    override fun onDestroy() {
        // A finishing screen is destroyed after the next call's screen was
        // created (hang up, redial within a few hundred ms): the callbacks and
        // the router listener are that screen's by then, and clearing them
        // left it unable to close, start its timer or show remote video.
        val isCurrent = currentInstance === this || currentInstance == null
        if (currentInstance === this) currentInstance = null
        handler.removeCallbacks(timerRunnable)
        handler.removeCallbacks(hideControlsRunnable)
        pulseAnimator?.cancel()
        if (isCurrent) {
            onCallEnded = null
            onCallConnected = null
            onRemoteVideo = null
            onRemoteVideoMuted = null
        }
        // Note: onNativeHangup is wired by WebRTCPlugin.load() and stays alive

        try {
            localVideoView.release()
            // Off the remote tracks first, or the next call's track feeds a released view.
            WebRTCPlugin.manager?.detachRemoteRenderer(remoteVideoView)
            remoteVideoView.release()
        } catch (e: Exception) {
            Log.e(TAG, "Error releasing renderers", e)
        }

        // Detach only — do NOT call audioRouter.stop(). Actual routing
        // teardown is owned by the JS call lifecycle (hangup / reject /
        // Ended). Stopping here would prematurely restore MODE_NORMAL while
        // the call might still be rebuilding the Activity after PiP exit
        // or screen-off recreation.
        if (isCurrent) audioRouter.setUiListener(null)

        super.onDestroy()
    }

    // -----------------------------------------------------------------------
    // View setup
    // -----------------------------------------------------------------------

    private fun bindViews() {
        remoteVideoView = findViewById(R.id.remote_video)
        localVideoView = findViewById(R.id.local_video)
        callerNameText = findViewById(R.id.caller_name)
        callStatusText = findViewById(R.id.call_status)
        topBar = findViewById(R.id.top_bar)
        controlsBar = findViewById(R.id.controls_bar)
        btnMute = findViewById(R.id.btn_mute)
        btnVideo = findViewById(R.id.btn_video)
        btnFlip = findViewById(R.id.btn_flip)
        btnAudioRoute = findViewById(R.id.btn_audio_route)
        btnHangup = findViewById(R.id.btn_hangup)
        voiceBg = findViewById(R.id.voice_bg)
        voiceCenter = findViewById(R.id.voice_center)
        avatarText = findViewById(R.id.avatar_text)
        flipContainer = findViewById(R.id.flip_container)
        remoteNoVideo = findViewById(R.id.remote_no_video)
        remoteAvatarText = findViewById(R.id.remote_avatar_text)
    }

    private fun setupListeners() {
        btnMute.setOnClickListener { toggleMute() }
        btnVideo.setOnClickListener { toggleVideo() }
        btnFlip.setOnClickListener { flipCamera() }
        btnAudioRoute.setOnClickListener { showAudioRouteSheet() }
        btnHangup.setOnClickListener { hangup() }

        // The call surface remains available when the peer replaces video with the voice background.
        val surface = findViewById<View>(R.id.call_surface)
        surface.setOnTouchListener { _, event ->
            if (!controlsShown && event.actionMasked == MotionEvent.ACTION_UP) {
                val button = actionButtons.firstOrNull { it.visibility == View.VISIBLE && it.containsTouch(event) }
                revealTap = button?.let { RevealTap(it, event.rawX, event.rawY, event.eventTime) }
            }
            false // Let the surface perform its normal click, including accessibility handling.
        }
        surface.setOnClickListener {
            if (!controlsShown || callType == "video" || isVideoEnabled || remoteVideoView.isShown) {
                setControlsVisible(!controlsShown)
            }
        }
    }

    private var renderersInitialized = false

    private fun initVideoRenderers() {
        val mgr = WebRTCPlugin.manager ?: run {
            Log.w(TAG, "initVideoRenderers: manager is null!")
            return
        }
        val eglBase = mgr.getEglBase() ?: run {
            Log.w(TAG, "initVideoRenderers: eglBase is null!")
            return
        }

        if (!renderersInitialized) {
            Log.d(TAG, "initVideoRenderers: initializing, remoteView visible=${remoteVideoView.visibility == View.VISIBLE}")

            remoteVideoView.init(eglBase.eglBaseContext, null)
            remoteVideoView.setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT)
            remoteVideoView.setEnableHardwareScaler(true)
            remoteVideoView.setMirror(false)

            localVideoView.init(eglBase.eglBaseContext, null)
            localVideoView.setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT)
            localVideoView.setEnableHardwareScaler(true)
            localVideoView.setZOrderMediaOverlay(true)

            // Attach remote renderer (may already have tracks from WebRTC negotiation)
            mgr.attachRemoteRenderer(remoteVideoView)
            renderersInitialized = true

            // Check if remote video tracks already exist — hide placeholder if so
            if (mgr.hasRemoteVideoTracks()) {
                remoteNoVideo?.visibility = View.GONE
                remoteVideoView.visibility = View.VISIBLE
            }
            Log.d(TAG, "initVideoRenderers: renderers initialized, remote renderer attached")
        }

        // Bind the self-view only; the camera itself is opened by the plugin
        // thread's startLocalMedia for every video call. Opening it here as
        // well raced that path on outgoing calls (launchCallUI precedes
        // placeVideoCall) and left the far side with a black picture.
        if (isVideoEnabled && checkSelfPermission(android.Manifest.permission.CAMERA)
            == android.content.pm.PackageManager.PERMISSION_GRANTED) {
            mgr.attachLocalRenderer(localVideoView)
            setupLocalVideoDrag()
        } else if (!isVideoEnabled) {
            localVideoView.visibility = View.GONE
        }
    }

    private fun setupLocalVideoDrag() {
        var dX = 0f
        var dY = 0f
        localVideoView.setOnTouchListener { view, event ->
            when (event.action) {
                MotionEvent.ACTION_DOWN -> {
                    dX = view.x - event.rawX
                    dY = view.y - event.rawY
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    view.x = event.rawX + dX
                    view.y = event.rawY + dY
                    true
                }
                else -> false
            }
        }
    }

    private fun startPulseAnimation() {
        val outerRing = findViewById<View>(R.id.pulse_ring_outer) ?: return
        val innerRing = findViewById<View>(R.id.pulse_ring_inner) ?: return
        val outerScaleX = ObjectAnimator.ofFloat(outerRing, "scaleX", 1f, 1.3f, 1f)
        val outerScaleY = ObjectAnimator.ofFloat(outerRing, "scaleY", 1f, 1.3f, 1f)
        val outerAlpha = ObjectAnimator.ofFloat(outerRing, "alpha", 0.15f, 0.0f, 0.15f)
        val innerScaleX = ObjectAnimator.ofFloat(innerRing, "scaleX", 1f, 1.15f, 1f)
        val innerScaleY = ObjectAnimator.ofFloat(innerRing, "scaleY", 1f, 1.15f, 1f)
        val innerAlpha = ObjectAnimator.ofFloat(innerRing, "alpha", 0.25f, 0.1f, 0.25f)
        pulseAnimator = AnimatorSet().apply {
            playTogether(outerScaleX, outerScaleY, outerAlpha, innerScaleX, innerScaleY, innerAlpha)
            duration = 2000
            interpolator = AccelerateDecelerateInterpolator()
            addListener(object : AnimatorListenerAdapter() {
                override fun onAnimationEnd(animation: Animator) {
                    if (!isFinishing) animation.start()
                }
            })
            start()
        }
    }

    // -----------------------------------------------------------------------
    // Call state updates (called from WebRTCPlugin / bridge)
    // -----------------------------------------------------------------------

    fun handleCallConnected() {
        runOnUiThread {
            // WebRTCPlugin calls this on every ICE CONNECTED/COMPLETED, and a
            // reconnect after a network drop sends another: each run posted one
            // more self-rescheduling timer chain and reset the label to 00:00.
            if (isConnected) return@runOnUiThread
            isConnected = true
            val since = mediaConnectedAtMs
            if (since > 0L) {
                callDurationSeconds = ((android.os.SystemClock.elapsedRealtime() - since) / 1000L).toInt()
            }
            callStatusText.text = "00:00"
            handler.post(timerRunnable)
            scheduleHideControls()
        }
    }

    fun onRemoteVideoReceived() {
        runOnUiThread {
            remoteNoVideo?.visibility = View.GONE
            remoteVideoView.visibility = View.VISIBLE
            // Hide voice mode UI when remote video arrives
            voiceBg?.visibility = View.GONE
            voiceCenter?.visibility = View.GONE
            pulseAnimator?.cancel()
        }
    }

    private fun onRemoteVideoMuteChanged(muted: Boolean) {
        if (muted) {
            // Show voice mode UI (same as voice call)
            remoteNoVideo?.visibility = View.GONE
            remoteVideoView.visibility = View.GONE
            voiceBg?.visibility = View.VISIBLE
            voiceCenter?.visibility = View.VISIBLE
            avatarText?.text = callerName.take(2).uppercase()
            startPulseAnimation()
        } else {
            // Show remote video
            remoteNoVideo?.visibility = View.GONE
            remoteVideoView.visibility = View.VISIBLE
            voiceBg?.visibility = View.GONE
            voiceCenter?.visibility = View.GONE
            pulseAnimator?.cancel()
        }
    }

    // -----------------------------------------------------------------------
    // Controls
    // -----------------------------------------------------------------------

    private fun toggleMute() {
        val owner = WebRTCPlugin.manager ?: return
        if (owner.webMicrophone.owns(shownCallId)) {
            val request = owner.webMicrophone.request(shownCallId) ?: return
            readMicrophone()
            owner.onWebMicrophoneRequest?.invoke(request)
            // A suspended WebView may never answer. Its last confirmed mute is already unknown.
            backstopHandler.postDelayed({
                if (owner.webMicrophone.timeout(request.callId, request.requestId)) {
                    refreshMicrophone(request.callId, failed = true)
                }
            }, com.forta.chat.plugins.webrtc.WebCallMicrophone.TIMEOUT_MS)
            return
        }
        val state = runCatching { owner.microphone.toggle(shownCallId) }
            .onFailure {
                Log.w(TAG, "Microphone change not confirmed", it)
                readMicrophone()
                showMicrophoneError()
            }.getOrNull() ?: return
        isMuted = state.muted
        updateButtonStates()
        owner.onNativeMicrophoneMute?.invoke(state)
    }

    private fun readMicrophone() {
        val owner = WebRTCPlugin.manager
        isMuted = if (owner?.webMicrophone?.owns(shownCallId) == true) owner.webMicrophone.read(shownCallId)
            else runCatching { owner?.microphone?.read(shownCallId)?.muted }.getOrNull()
        updateButtonStates()
    }

    private fun showMicrophoneError() {
        android.widget.Toast.makeText(this, R.string.call_microphone_control_failed, android.widget.Toast.LENGTH_SHORT).show()
    }

    private fun toggleVideo() {
        val enabled = cameraRequests.nextEnabled()
        if (enabled && checkSelfPermission(android.Manifest.permission.CAMERA)
            != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestCameraPermission(REQUEST_ENABLE_CAMERA)
            return
        }
        requestLocalVideo(enabled)
    }

    private fun requestLocalVideo(enabled: Boolean) {
        val callId = liveCameraCallId() ?: return
        val notify = onNativeVideoToggle ?: return
        val requestId = cameraRequests.request(callId, enabled) ?: return
        // Mute immediately. The SDK acquires the camera and confirms an upgrade
        // before we enable capture or present the new state as successful.
        if (!enabled) {
            WebRTCPlugin.manager?.setCapturedVideoEnabled(false)
            showLocalVideo(false)
        }
        notify(callId, requestId, enabled)
    }

    private fun showLocalVideo(enabled: Boolean) {
        isVideoEnabled = enabled
        if (isVideoEnabled) {
            // Switch from voice to video mode
            voiceBg?.visibility = View.GONE
            voiceCenter?.visibility = View.GONE
            pulseAnimator?.cancel()
            remoteVideoView.visibility = View.VISIBLE
            localVideoView.visibility = View.VISIBLE
            flipContainer?.visibility = View.VISIBLE

            // Ensure renderers are initialized
            initVideoRenderers()
        } else {
            // Switch from video to voice mode
            localVideoView.visibility = View.GONE
            flipContainer?.visibility = View.GONE
        }
        updateButtonStates()
    }

    private fun flipCamera() {
        WebRTCPlugin.manager?.switchCamera()
    }

    private fun showAudioRouteSheet() {
        val state = audioRouter.getState()
        val sheetView = layoutInflater.inflate(R.layout.bottom_sheet_audio_route, null)
        val container = sheetView.findViewById<LinearLayout>(R.id.audio_devices_container)

        val popup = android.widget.PopupWindow(
            sheetView,
            android.view.ViewGroup.LayoutParams.MATCH_PARENT,
            android.view.ViewGroup.LayoutParams.WRAP_CONTENT,
            true
        ).apply {
            animationStyle = android.R.style.Animation_InputMethod
            setBackgroundDrawable(android.graphics.drawable.ColorDrawable(android.graphics.Color.TRANSPARENT))
            elevation = 16f
        }

        for (device in state.available) {
            val row = layoutInflater.inflate(R.layout.item_audio_device, container, false)
            val icon = row.findViewById<android.widget.ImageView>(R.id.device_icon)
            val name = row.findViewById<TextView>(R.id.device_name)
            val check = row.findViewById<android.widget.ImageView>(R.id.device_check)

            icon.setImageResource(when (device) {
                AudioRouter.Device.EARPIECE -> R.drawable.ic_hearing
                AudioRouter.Device.SPEAKER -> R.drawable.ic_volume_up
                AudioRouter.Device.BLUETOOTH -> R.drawable.ic_bluetooth
                AudioRouter.Device.WIRED_HEADSET -> R.drawable.ic_hearing
            })
            name.text = when (device) {
                AudioRouter.Device.BLUETOOTH -> audioRouter.getBluetoothDeviceName() ?: getString(R.string.call_bluetooth)
                AudioRouter.Device.EARPIECE -> getString(R.string.call_earpiece)
                AudioRouter.Device.SPEAKER -> getString(R.string.call_speaker)
                AudioRouter.Device.WIRED_HEADSET -> getString(R.string.call_wired_headset)
            }
            check.visibility = if (device == state.active) View.VISIBLE else View.GONE

            row.setOnClickListener {
                // The router refuses while it is not running — between the
                // answer and the first audio frame, and again after teardown.
                // Dismissing regardless left the pick looking applied while
                // the old route stayed live (O08); the JS control has said so
                // since F29, this sheet is the surface actually on screen
                // during a call.
                if (!audioRouter.setDevice(device)) {
                    Toast.makeText(this, R.string.call_route_unavailable, Toast.LENGTH_SHORT).show()
                }
                popup.dismiss()
            }
            container.addView(row)
        }

        popup.showAtLocation(controlsBar, android.view.Gravity.BOTTOM, 0, 0)
    }

    private fun updateAudioRouteUI(state: AudioRouter.AudioDeviceState) {
        val iconRes = when (state.active) {
            AudioRouter.Device.EARPIECE -> R.drawable.ic_hearing
            AudioRouter.Device.SPEAKER -> R.drawable.ic_volume_up
            AudioRouter.Device.BLUETOOTH -> R.drawable.ic_bluetooth
            AudioRouter.Device.WIRED_HEADSET -> R.drawable.ic_hearing
        }
        btnAudioRoute.setImageResource(iconRes)

        val isNonDefault = state.active != AudioRouter.Device.EARPIECE
        btnAudioRoute.setBackgroundResource(
            if (isNonDefault) R.drawable.btn_call_control_active else R.drawable.btn_call_control
        )
        val tint = if (isNonDefault) android.graphics.Color.parseColor("#1A1A2E") else android.graphics.Color.WHITE
        btnAudioRoute.setColorFilter(tint)

        val label = when (state.active) {
            AudioRouter.Device.BLUETOOTH -> audioRouter.getBluetoothDeviceName() ?: getString(R.string.call_bluetooth_short)
            AudioRouter.Device.EARPIECE -> getString(R.string.call_earpiece)
            AudioRouter.Device.SPEAKER -> getString(R.string.call_speaker)
            AudioRouter.Device.WIRED_HEADSET -> getString(R.string.call_wired_headset)
        }
        findViewById<TextView>(R.id.label_audio_route)?.text = label
    }

    private fun hangup() {
        // Signal JS side to hang up the call properly (sends m.call.hangup)
        cameraRequests.end(shownCallId)
        onNativeHangup?.invoke()
        finish()
    }

    private fun updateButtonStates() {
        btnMute.setImageResource(if (isMuted == true) R.drawable.ic_mic_off else R.drawable.ic_mic)
        btnMute.setBackgroundResource(if (isMuted == true) R.drawable.btn_call_control_active else R.drawable.btn_call_control)
        val muteTint = if (isMuted == true) android.graphics.Color.parseColor("#1A1A2E") else android.graphics.Color.WHITE
        btnMute.setColorFilter(muteTint)
        val microphoneLabel = getString(when (isMuted) {
            true -> R.string.call_unmute
            false -> R.string.call_mute
            null -> R.string.call_microphone
        })
        btnMute.contentDescription = microphoneLabel
        findViewById<TextView>(R.id.label_mute)?.text = microphoneLabel

        btnVideo.setImageResource(if (isVideoEnabled) R.drawable.ic_videocam else R.drawable.ic_videocam_off)
        btnVideo.setBackgroundResource(if (!isVideoEnabled) R.drawable.btn_call_control_active else R.drawable.btn_call_control)
        val videoTint = if (!isVideoEnabled) android.graphics.Color.parseColor("#1A1A2E") else android.graphics.Color.WHITE
        btnVideo.setColorFilter(videoTint)
        findViewById<TextView>(R.id.label_video)?.text = if (isVideoEnabled) getString(R.string.call_video_off) else getString(R.string.call_video_on)
    }

    // -----------------------------------------------------------------------
    // Controls visibility
    // -----------------------------------------------------------------------

    private fun View.containsTouch(event: MotionEvent): Boolean {
        val origin = IntArray(2)
        getLocationOnScreen(origin)
        val x = event.rawX - origin[0]
        val y = event.rawY - origin[1]
        return x >= 0 && x < width && y >= 0 && y < height
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_DOWN) {
            // With animations disabled the old location can already contain a live Hangup button.
            val first = revealTap
            revealTap = null
            consumeRepeat = first != null && controlsShown && first.button.isShown && first.button.containsTouch(event) &&
                event.eventTime - first.upTime in 0..ViewConfiguration.getDoubleTapTimeout().toLong() &&
                isWithinDoubleTapSlop(event.rawX - first.x, event.rawY - first.y)
        }
        if (!consumeRepeat) return super.dispatchTouchEvent(event)
        if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) consumeRepeat = false
        return true
    }

    private fun isWithinDoubleTapSlop(dx: Float, dy: Float): Boolean {
        val slop = ViewConfiguration.get(this).scaledDoubleTapSlop.toFloat()
        return dx * dx + dy * dy <= slop * slop
    }

    private fun setControlsVisible(visible: Boolean) {
        if (controlsShown == visible) return
        controlsShown = visible
        handler.removeCallbacks(hideControlsRunnable)
        actionButtons.forEach { it.isEnabled = false }
        for (bar in listOf(topBar, controlsBar)) {
            bar.animate().cancel()
            if (visible) bar.visibility = View.VISIBLE
            bar.animate().alpha(if (visible) 1f else 0f).setDuration(300).withEndAction {
                // A transparent button still receives taps, including the hangup button.
                if (!visible && bar.visibility == View.VISIBLE) bar.visibility = View.INVISIBLE
                if (visible && controlsShown && bar === controlsBar) {
                    actionButtons.forEach { it.isEnabled = true }
                }
            }.start()
        }
        if (visible) scheduleHideControls()
    }

    private fun scheduleHideControls() {
        handler.removeCallbacks(hideControlsRunnable)
        handler.postDelayed(hideControlsRunnable, CONTROLS_HIDE_DELAY_MS)
    }

    // -----------------------------------------------------------------------
    // Timer
    // -----------------------------------------------------------------------

    private fun updateTimerDisplay() {
        val minutes = callDurationSeconds / 60
        val seconds = callDurationSeconds % 60
        callStatusText.text = String.format("%02d:%02d", minutes, seconds)
    }

    // -----------------------------------------------------------------------
    // Proximity sensor
    // -----------------------------------------------------------------------

    override fun onSensorChanged(event: SensorEvent) {
        if (event.sensor.type != Sensor.TYPE_PROXIMITY) return
        val near = event.values[0] < (proximitySensor?.maximumRange ?: 5f)
        if (near) {
            if (proximityWakeLock?.isHeld == false) {
                proximityWakeLock?.acquire()
            }
        } else {
            if (proximityWakeLock?.isHeld == true) {
                proximityWakeLock?.release()
            }
        }
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}

    // -----------------------------------------------------------------------
    // Picture-in-Picture
    // -----------------------------------------------------------------------

    override fun onUserLeaveHint() {
        if (isConnected && callType == "video" && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            enterPipMode()
        }
    }

    private fun enterPipMode() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val params = PictureInPictureParams.Builder()
                .setAspectRatio(Rational(9, 16))
                .build()
            enterPictureInPictureMode(params)
        }
    }

    override fun onPictureInPictureModeChanged(
        isInPictureInPictureMode: Boolean,
        newConfig: Configuration
    ) {
        if (isInPictureInPictureMode) {
            // Hide controls in PiP
            topBar.visibility = View.GONE
            controlsBar.visibility = View.GONE
            localVideoView.visibility = View.GONE
        } else {
            val visibility = if (controlsShown) View.VISIBLE else View.INVISIBLE
            topBar.visibility = visibility
            controlsBar.visibility = visibility
            if (isVideoEnabled) {
                localVideoView.visibility = View.VISIBLE
            }
        }
    }
}
