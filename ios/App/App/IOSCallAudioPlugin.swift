import Capacitor
import Foundation
import AVFoundation
import CallKit
import WebKit

/// AVAudioSession lifecycle for VoIP calls. Owns the
/// `.playAndRecord / .voiceChat (or .videoChat)` category that keeps
/// audio alive when the app is backgrounded mid-call — without this the
/// WKWebView WebRTC stack drops microphone capture within ~1s of
/// backgrounding (confirmed on iPhone 12 / iOS 17 during Step 5 smoke
/// test).
///
/// CallKit + AVAudioSession integration:
///
///   * The CallKit ringer (in @capgo/capacitor-incoming-call-kit) calls
///     `CXProvider.reportNewIncomingCall(...)`. When the user accepts,
///     CXAnswerCallAction fires; the JS adapter unwraps that as
///     `callAccepted` → `call-service.answerCall()` → SDK answer →
///     `nativeCallBridge.startAudioRouting({callType})` → us.
///   * On hangup / timeout: `nativeCallBridge.stopAudioRouting()` →
///     `IOSCallAudio.stop()` → `setActive(false, [.notifyOthersOnDeactivation])`.
///   * `forceStop()` (Android-watchdog parity) is the same as `stop()` on
///     iOS — there is no equivalent of Android's stuck-MODE_IN_COMMUNICATION
///     situation here, but we expose the method so the watchdog can call it.
///
/// Modes:
///   - voice → AVAudioSession.Mode.voiceChat   (mono, narrowband-friendly,
///                                              forces voice processing —
///                                              echo cancellation + noise
///                                              suppression on by default)
///   - video → AVAudioSession.Mode.videoChat   (stereo-friendly, looser
///                                              voice processing tuning,
///                                              still .playAndRecord)
///
/// Options:
///   - .allowBluetooth + .allowBluetoothA2DP — accept BT headsets as
///     input/output. Without these the user has no way to switch to AirPods.
///   - .defaultToSpeaker — voice calls without a headset go to the loud
///     speaker instead of the earpiece, matching Android's defaults.
///   - .mixWithOthers — keeps this session from interrupting the WebKit GPU
///     process's own session, which does the microphone capture: see
///     `callOptions` below.
///
/// Step 6 Task 6 will add AVAudioSession interruption handling
/// (`AVAudioSession.interruptionNotification`) on top of this plugin.
@objc(IOSCallAudioPlugin)
public class IOSCallAudioPlugin: CAPPlugin, CXCallObserverDelegate {

    private let systemCalls = CXCallObserver()

    private final class OutgoingRoute {
        let generation: Int
        let isVideo: Bool
        let callId: String
        var placed = false
        var activated = false
        var notified = false
        var interrupted = false
        let camera = OutgoingCameraHandoff()
        var lastCameraState: WKMediaCaptureState?
        var cameraObservation: NSKeyValueObservation?
        var micObservation: NSKeyValueObservation?
        var lossCheck: DispatchWorkItem?
        var start: CAPPluginCall?
        init(_ generation: Int, _ callId: String, _ callType: String?) {
            self.callId = callId
            self.generation = generation
            self.isVideo = callType == "video"
        }
    }
    // Access from the main queue only. This never stores a system call or its identifier.
    private var outgoing: OutgoingRoute?

    // MARK: - Lifecycle

    /// Subscribe to AVAudioSession interruption events. iOS posts these
    /// when the OS takes the audio session away from us — most commonly
    /// when a real cellular phone call comes in mid-VoIP-call. We
    /// surface them to JS via `audioInterruptionBegan` /
    /// `audioInterruptionEnded` so the JS watchdog (audio-watchdog.ts)
    /// can hang up our call and let CallKit + the system phone UI take
    /// over cleanly.
    ///
    /// Other triggers iOS routes through this notification:
    ///   - Siri activated mid-call (rare but real)
    ///   - Music app force-takeover (with `.notifyOthersOnDeactivation`
    ///     options, normally we cooperate; this is the catch-all)
    ///   - System alarm / timer firing in the foreground
    public override func load() {
        systemCalls.setDelegate(self, queue: .main)
        for name in [UIApplication.didEnterBackgroundNotification, UIApplication.didBecomeActiveNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(routeLifeCycleChanged(_:)),
                                                   name: name, object: nil)
        }
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleAudioSessionInterruption(_:)),
            name: AVAudioSession.interruptionNotification,
            object: nil
        )
        // CallKit activates this process's session on the Answer tap, before
        // JS reaches `start()`. Whatever category it finds then is what gets
        // activated — with the default (SoloAmbient, non-mixable) that
        // activation interrupted the WebKit GPU process's session, which
        // does the microphone capture, and it stayed inactive for the whole
        // call (iPhone XR, iOS 17.3, `audiomxd` log 2026-09-23). Preset the
        // call category so the activation is a mixable PlayAndRecord instead.
        do {
            try AVAudioSession.sharedInstance().setCategory(
                .playAndRecord, mode: .voiceChat, options: Self.callOptions)
        } catch {
            CAPLog.print("[IOSCallAudio] preset category failed: \(error.localizedDescription)")
        }
    }

    /// Category options for a call. `.mixWithOthers` is load-bearing, not a
    /// nicety: WKWebView records the microphone in the WebKit GPU process,
    /// which has an audio session of its own. A non-mixable PlayAndRecord
    /// activation from this process (ours in `start()`, or CallKit's on
    /// answer) interrupts that session for the rest of the call. Mixable
    /// sessions coexist (verified in the device log: WebKit's session is no
    /// longer interrupted). Note that on the XR the microphone still sent
    /// nothing afterwards — WebKit mutes the capture 0.4 s after it starts
    /// for a reason not yet found; see the iPhone section of
    /// docs/plans/2026-09-18-calls-handoff.md.
    private static let callOptions: AVAudioSession.CategoryOptions = [
        .allowBluetooth,
        .allowBluetoothA2DP,
        .defaultToSpeaker,
        .mixWithOthers,
    ]

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    // On iOS 17.3 activating WebKit's first microphone can interrupt this
    // process while WebKit continues recording. A system call or an inactive
    // app always takes precedence. Outgoing Forta calls have no CallKit record.
    private var mayBeCaptureHandoff: Bool {
        let version = ProcessInfo.processInfo.operatingSystemVersion
        return version.majorVersion == 17 && version.minorVersion == 3
            && UIApplication.shared.applicationState == .active
            && !hasExternalCall
    }

    @objc func checkMicrophoneHandoff(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let eligible = self.mayBeCaptureHandoff
            let active = eligible && self.bridge?.webView?.microphoneCaptureState == .active
            call.resolve(["active": active])
        }
    }

    @objc private func handleAudioSessionInterruption(_ notification: Notification) {
        guard
            let info = notification.userInfo,
            let typeValue = info[AVAudioSessionInterruptionTypeKey] as? UInt,
            let type = AVAudioSession.InterruptionType(rawValue: typeValue)
        else { return }

        switch type {
        case .began:
            let reason = info[AVAudioSessionInterruptionReasonKey]
            let defaultReason = reason == nil || (reason as? UInt) == AVAudioSession.InterruptionReason.default.rawValue
            let unsuspended = (info[AVAudioSessionInterruptionWasSuspendedKey] as? NSNumber)?.boolValue != true
            let timestamp = ProcessInfo.processInfo.systemUptime
            DispatchQueue.main.async {
                let eligible = defaultReason && unsuspended && self.mayBeCaptureHandoff
                var data: [String: Any] = ["mayBeCaptureHandoff": eligible]
                if let route = self.outgoing, route.activated {
                    if let receipt = route.camera.began(at: timestamp, eligible: eligible && self.capturesActive) {
                        data["cameraGeneration"] = route.generation
                        data["cameraReceipt"] = receipt
                    }
                }
                self.notifyListeners("audioInterruptionBegan", data: data)
            }
        case .ended:
            // The .ended payload includes the interruption options,
            // most importantly `.shouldResume`. Forward it so JS can
            // decide whether to attempt a re-activate or stay silent.
            let shouldResume = (info[AVAudioSessionInterruptionOptionKey] as? UInt).map {
                AVAudioSession.InterruptionOptions(rawValue: $0).contains(.shouldResume)
            }
            DispatchQueue.main.async {
                let data: [String: Any] = shouldResume.map { ["shouldResume": $0] } ?? [:]
                self.notifyListeners("audioInterruptionEnded", data: data)
            }
        @unknown default:
            break
        }
    }

    // MARK: - Permissions

    /// Wraps `AVAudioSession.requestRecordPermission` so the JS layer
    /// can drive the iOS mic prompt with the same `{granted: boolean}`
    /// shape Android emits from `NativeCall.requestAudioPermission`.
    @objc func requestRecordPermission(_ call: CAPPluginCall) {
        AVAudioSession.sharedInstance().requestRecordPermission { granted in
            call.resolve(["granted": granted])
        }
    }

    /// Lightweight equivalent of Android's `probeAudioAvailability`.
    /// iOS does not have the equivalent OEM mic-locking landmines
    /// (MIUI privacy shield, Xiaomi/Huawei ghost permissions, etc.),
    /// so we just check `recordPermission` and report `available: true`
    /// when granted. The bridge already has an optimistic fallback when
    /// the underlying plugin throws — this method is intentionally never
    /// the gate that blocks call setup; that responsibility lives in
    /// the SDK's getUserMedia path.
    @objc func probeAvailability(_ call: CAPPluginCall) {
        let session = AVAudioSession.sharedInstance()
        let granted = session.recordPermission == .granted
        call.resolve([
            "available": granted,
            "hasInput": granted,
            "canInit": granted,
            "conflicting": [String](),
        ])
    }

    // MARK: - Audio session lifecycle

    private static let requiresPlayoutHandoff: Bool = {
        let version = ProcessInfo.processInfo.operatingSystemVersion
        return version.majorVersion == 17 && version.minorVersion == 3
    }()

    @objc func beginOutgoingRouting(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard Self.requiresPlayoutHandoff, let generation = call.getInt("generation"),
                  let callId = call.getString("callId") else {
                call.resolve(["deferred": false])
                return
            }
            if self.outgoing?.generation != generation {
                self.clearOutgoingRoute()
                self.outgoing = OutgoingRoute(generation, callId, call.getString("callType"))
            }
            if call.getBool("placed") == true { self.outgoing?.placed = true }
            self.evaluateOutgoingRoute()
            call.resolve(["deferred": self.outgoing?.activated != true])
        }
    }

    @objc func cancelOutgoingRouting(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let generation = call.getInt("generation"), self.outgoing?.generation == generation {
                self.clearOutgoingRoute()
            }
            call.resolve()
        }
    }

    private var capturesActive: Bool {
        bridge?.webView?.cameraCaptureState == .active && bridge?.webView?.microphoneCaptureState == .active
    }

    @objc func confirmCameraHandoff(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let route = self.outgoing, route.generation == call.getInt("generation"),
                  let receipt = call.getInt("receipt") else { call.resolve(["active": false]); return }
            let healthy = self.mayBeCaptureHandoff && self.capturesActive && !route.interrupted
            let confirmed = route.camera.confirm(receipt: receipt, at: ProcessInfo.processInfo.systemUptime, healthy: healthy)
            call.resolve(["active": confirmed])
        }
    }

    private func observeCapture(_ route: OutgoingRoute) {
        guard let view = bridge?.webView else { return }
        route.lastCameraState = view.cameraCaptureState
        route.cameraObservation = view.observe(\.cameraCaptureState) { [weak self, weak route] view, _ in
            // WK's enum KVO oldValue/newValue are nil on iOS 17. Read the actual
            // property on main. An off-main transition cannot prove its ordering.
            guard Thread.isMainThread else {
                DispatchQueue.main.async {
                    guard let self, let route, self.outgoing === route else { return }
                    route.lastCameraState = self.bridge?.webView?.cameraCaptureState
                    route.camera.changed(fromNone: false, active: false, at: ProcessInfo.processInfo.systemUptime)
                }
                return
            }
            guard let route, self?.outgoing === route else { return }
            let state = view.cameraCaptureState
            guard state != route.lastCameraState else { return }
            let fromNone = route.lastCameraState == WKMediaCaptureState.none
            route.lastCameraState = state
            route.camera.changed(fromNone: fromNone, active: state == .active, at: ProcessInfo.processInfo.systemUptime)
            if state == .muted { self?.checkMicrophoneLoss(route) }
        }
        route.micObservation = view.observe(\.microphoneCaptureState, options: [.new]) { [weak self, weak route] _, _ in
            DispatchQueue.main.async {
                guard let self, let route, self.outgoing === route else { return }
                self.checkMicrophoneLoss(route)
            }
        }
    }

    private func checkMicrophoneLoss(_ route: OutgoingRoute) {
        route.lossCheck?.cancel()
        guard route.camera.observesLoss, !route.interrupted, bridge?.webView?.microphoneCaptureState != .active else { return }
        let check = DispatchWorkItem { [weak self, weak route] in
            guard let self, let route, self.outgoing === route, !route.interrupted,
                  self.bridge?.webView?.microphoneCaptureState != .active else { return }
            self.notifyListeners("audioInterruptionBegan", data: ["outgoingGeneration": route.generation])
        }
        route.lossCheck = check
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(250), execute: check)
    }

    @objc func confirmOutgoingInterruption(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let route = self.outgoing, route.generation == call.getInt("generation"),
                  !route.activated || route.camera.observesLoss else { call.resolve(["active": false]); return }
            if !self.hasExternalCall {
                let lost = route.camera.observesLoss && self.bridge?.webView?.microphoneCaptureState != .active
                // JS checks whether the user muted/held the call. Keep observing future CX events.
                let mutedCamera = self.bridge?.webView?.cameraCaptureState == .muted && UIApplication.shared.applicationState != .background
                call.resolve(["active": lost, "microphoneLost": lost, "cameraMuted": mutedCamera]); return
            }
            route.interrupted = true
            route.start?.resolve(["cancelled": true])
            route.start = nil
            call.resolve(["active": true])
        }
    }

    private func clearOutgoingRoute() {
        let route = outgoing
        outgoing = nil
        route?.lossCheck?.cancel()
        route?.start?.resolve(["cancelled": true])
    }

    private var hasExternalCall: Bool {
        FortaCallKitOwnership.hasExternalActiveCall(in: systemCalls.calls)
    }

    public func callObserver(_ callObserver: CXCallObserver, callChanged call: CXCall) {
        // Registered on main. Read the current snapshot, not an earlier callback's call.
        evaluateOutgoingRoute()
    }

    @objc private func routeLifeCycleChanged(_ notification: Notification) {
        evaluateOutgoingRoute()
    }

    private func evaluateOutgoingRoute() {
        guard let route = outgoing, !route.interrupted, !route.activated || route.camera.observesLoss else { return }
        if hasExternalCall {
            if !route.notified {
                route.notified = true
                notifyListeners("audioInterruptionBegan", data: ["outgoingGeneration": route.generation])
            }
            return
        }
        route.notified = false
        guard !route.activated else { return }
        let state = UIApplication.shared.applicationState
        guard OutgoingAudioActivation.permits(
            placed: route.placed, playoutConfirmed: route.start != nil,
            foreground: state == .active, background: state == .background
        ) else { return }
        do {
            try activate(isVideo: route.isVideo)
            route.activated = true
            observeCapture(route)
            route.start?.resolve()
        } catch {
            route.start?.reject("AVAudioSession.start failed: \(error.localizedDescription)", nil, error)
        }
        route.start = nil
    }

    private func activate(isVideo: Bool) throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: isVideo ? .videoChat : .voiceChat, options: Self.callOptions)
        try session.setActive(true)
    }

    @objc func start(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if Self.requiresPlayoutHandoff, let generation = call.getInt("outgoingGeneration") {
                guard let route = self.outgoing, route.generation == generation, !route.interrupted else {
                    call.resolve(["cancelled": true]); return
                }
                if route.activated { call.resolve(); return }
                route.start = call
                self.evaluateOutgoingRoute()
                return
            }
            do {
                try self.activate(isVideo: call.getString("callType") == "video")
                call.resolve()
            } catch {
                call.reject("AVAudioSession.start failed: \(error.localizedDescription)", nil, error)
            }
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let expected = call.getString("callId"), let current = self.outgoing, current.callId != expected {
                call.resolve()
                return
            }
            self.clearOutgoingRoute()
            self.deactivate(reason: "stop")
            call.resolve()
        }
    }

    /// Brute-force teardown. Same implementation as `stop()` on iOS:
    /// AVAudioSession does not have a "stuck VoIP mode" failure analogue
    /// the way Android does (the OEM-specific MODE_IN_COMMUNICATION
    /// reset). The method exists for cross-platform parity so the
    /// audio-watchdog can call `nativeCallBridge.forceStopAudio()`
    /// without an `if (isAndroid)` branch.
    @objc func forceStop(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.clearOutgoingRoute()
            self.deactivate(reason: "forceStop")
            call.resolve()
        }
    }

    private func deactivate(reason: String) {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setActive(false, options: [.notifyOthersOnDeactivation])
        } catch {
            // Best-effort. Errors here are common and harmless (e.g. the
            // session was never activated, the OS already tore it down
            // when the app went background). Log so a flood is visible
            // but do not surface as a plugin error.
            print("[IOSCallAudio] setActive(false) [\(reason)] failed: \(error.localizedDescription)")
        }
    }

    // MARK: - Status

    @objc func getStatus(_ call: CAPPluginCall) {
        let session = AVAudioSession.sharedInstance()
        let outputs = session.currentRoute.outputs.map { $0.portType.rawValue }
        let inputs = session.currentRoute.inputs.map { $0.portType.rawValue }

        let isSpeakerOn = outputs.contains(AVAudioSession.Port.builtInSpeaker.rawValue)
        let isBtScoOn = outputs.contains(AVAudioSession.Port.bluetoothHFP.rawValue)
            || inputs.contains(AVAudioSession.Port.bluetoothHFP.rawValue)

        // Translate to Android-shaped mode strings so the JS-side
        // audio-watchdog and bug-reporter don't need a per-platform
        // branch to read the value.
        let isInComm = (session.category == .playAndRecord)
        let mode = isInComm ? "MODE_IN_COMMUNICATION" : "MODE_NORMAL"

        call.resolve([
            "mode": mode,
            "isSpeakerOn": isSpeakerOn,
            "isBtScoOn": isBtScoOn,
        ])
    }

    /// Override the output port (speaker vs earpiece). v1 only honors
    /// `"speaker"` and `"earpiece"`/`"default"` — wire-headset and
    /// Bluetooth routing are owned by iOS's own route picker (Control
    /// Center "AirPlay" sheet) since CallKit cannot grant us programmatic
    /// access to specific BT devices.
    @objc func setOutput(_ call: CAPPluginCall) {
        guard let target = call.getString("device") else {
            call.reject("device required")
            return
        }
        let session = AVAudioSession.sharedInstance()
        do {
            switch target {
            case "speaker":
                try session.overrideOutputAudioPort(.speaker)
            case "earpiece", "default":
                try session.overrideOutputAudioPort(.none)
            default:
                // Unknown target — no-op. Don't reject; UI may surface
                // route options that the platform doesn't honor (e.g.
                // "bluetooth"), and we'd rather silently ignore than
                // tear down the call.
                break
            }
            call.resolve()
        } catch {
            call.reject("overrideOutputAudioPort failed: \(error.localizedDescription)", nil, error)
        }
    }
}
