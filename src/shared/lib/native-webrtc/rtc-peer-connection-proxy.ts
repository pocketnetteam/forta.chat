/**
 * RTCPeerConnection proxy for native WebRTC.
 *
 * Replaces `window.RTCPeerConnection` so that matrix-js-sdk-bastyon
 * transparently uses the native Android/iOS WebRTC engine instead of the
 * browser's.
 *
 * Key design:
 * 1. Each instance gets a unique peerId so multiple PeerConnections
 *    can coexist (SDK creates several during call setup / glare).
 * 2. The native peer connection is created asynchronously via the
 *    Capacitor bridge — all async methods await `_ready` first.
 * 3. Native events include peerId — each proxy filters for its own.
 */

import { NativeWebRTC } from "./native-webrtc-bridge";
import { addLocalCandidatesToSdp } from "./sdp-local-candidates";
import { createSilentAudioTrack } from "./silent-audio-track";
import type { PluginListenerHandle } from "@capacitor/core";

// Save original for fallback / non-call usage
const OriginalRTCPeerConnection = window.RTCPeerConnection;

let peerIdCounter = 0;

// ICE connection state mapping: native string → RTCIceConnectionState
const ICE_STATE_MAP: Record<string, RTCIceConnectionState> = {
  new: "new",
  checking: "checking",
  connected: "connected",
  completed: "completed",
  failed: "failed",
  disconnected: "disconnected",
  closed: "closed",
};

// Signaling state mapping: native (libwebrtc, forwarded by WebRTCPlugin.kt's
// onSignalingChange) → RTCSignalingState. The native side already sends the
// W3C spelling (see WebRTCPlugin.kt's onSignalingStateChange), this map is a
// validating passthrough so an unrecognised value can't corrupt state.
const SIGNALING_STATE_MAP: Record<string, RTCSignalingState> = {
  stable: "stable",
  "have-local-offer": "have-local-offer",
  "have-local-pranswer": "have-local-pranswer",
  "have-remote-offer": "have-remote-offer",
  "have-remote-pranswer": "have-remote-pranswer",
  closed: "closed",
};

/**
 * W3C signalingState transition for a description that was just committed
 * (https://w3c.github.io/webrtc-pc/#state-definitions). Used to update
 * `signalingState` synchronously the instant setLocalDescription/
 * setRemoteDescription resolves — matching real RTCPeerConnection
 * semantics, where the promise resolution and the state update are not
 * separated by an event round-trip. Callers relying on `pc.signalingState`
 * right after `await pc.setLocalDescription(...)` (e.g. call-service.ts's
 * network-change restart guard) would otherwise read a stale value during
 * the async gap before the native onSignalingStateChange event lands.
 * The native event (see _handleSignalingStateChange) still runs afterwards
 * as the authoritative correction for anything this local computation
 * can't foresee.
 */
function nextSignalingState(isLocal: boolean, type: RTCSdpType): RTCSignalingState {
  if (type === "rollback") return "stable";
  if (isLocal) {
    if (type === "pranswer") return "have-local-pranswer";
    if (type === "answer") return "stable";
    return "have-local-offer";
  }
  if (type === "pranswer") return "have-remote-pranswer";
  if (type === "answer") return "stable";
  return "have-remote-offer";
}

/**
 * A silent stand-in for a remote track. The media itself renders natively; the
 * SDK only needs a track of the right kind in the stream it builds a feed from.
 * Audio comes from the shared silent source, video from a 1x1 canvas; where Web
 * Audio is unavailable the audio slot falls back to a canvas track.
 */
function createPlaceholderTrack(kind: string, frameRate = 0): MediaStreamTrack | undefined {
  if (kind !== "video") {
    const track = createSilentAudioTrack();
    if (track) return track;
  }
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  return canvas.captureStream(frameRate).getVideoTracks()[0];
}

class NativeRTCPeerConnection extends EventTarget {
  // Manual event listener tracking — EventTarget.dispatchEvent may not
  // work correctly in Capacitor WebView for custom classes
  private _eventHandlers: Map<string, Set<EventListenerOrEventListenerObject>> = new Map();

  addEventListener(type: string, callback: EventListenerOrEventListenerObject | null, _options?: boolean | AddEventListenerOptions): void {
    if (!callback) return;
    if (!this._eventHandlers.has(type)) {
      this._eventHandlers.set(type, new Set());
    }
    this._eventHandlers.get(type)!.add(callback);
    super.addEventListener(type, callback, _options);
  }

  removeEventListener(type: string, callback: EventListenerOrEventListenerObject | null, _options?: boolean | EventListenerOptions): void {
    if (!callback) return;
    this._eventHandlers.get(type)?.delete(callback);
    super.removeEventListener(type, callback, _options);
  }

  private _fireEvent(event: Event): void {
    const handlers = this._eventHandlers.get(event.type);
    if (handlers) {
      for (const handler of handlers) {
        try {
          if (typeof handler === "function") {
            handler(event);
          } else {
            handler.handleEvent(event);
          }
        } catch (e) {
          console.error("[NativeRTCProxy] event handler error:", e);
        }
      }
    }
  }

  // Unique ID for this peer connection instance
  private _peerId: string;

  // Readiness gate — all async methods await this before calling native
  private _ready: Promise<void>;
  private _resolveReady!: () => void;
  private _initError: Error | null = null;

  // State
  private _iceGatheringState: RTCIceGatheringState = "new";
  private _iceConnectionState: RTCIceConnectionState = "new";
  private _connectionState: RTCPeerConnectionState = "new";
  private _signalingState: RTCSignalingState = "stable";
  private _localDescription: RTCSessionDescription | null = null;
  // Local candidates gathered so far. The native SDP carries none, and the SDK drops its queued
  // candidates when it sends an offer or answer, expecting them in localDescription as in a browser.
  private _localCandidates: RTCIceCandidateInit[] = [];
  // The local description of the last completed exchange, put back when our offer is rolled back.
  private _stableLocalDescription: RTCSessionDescription | null = null;
  // A setLocalDescription on its way to native, so a peer's offer sees the state it leaves behind.
  private _applyingLocal: Promise<void> | null = null;
  // A peer's offer being applied: a second one waits for it before deciding whether to roll back.
  private _applyingRemoteOffer: Promise<void> | null = null;
  // Set from rolling our offer back until the peer's offer is applied: a restart offer must not go out in between.
  private _holdRestartOffer = false;
  private _remoteDescription: RTCSessionDescription | null = null;

  // Callback-style event handlers (SDK uses these)
  onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null;
  oniceconnectionstatechange: ((ev: Event) => void) | null = null;
  onconnectionstatechange: ((ev: Event) => void) | null = null;
  ontrack: ((ev: RTCTrackEvent) => void) | null = null;
  onnegotiationneeded: ((ev: Event) => void) | null = null;
  onsignalingstatechange: ((ev: Event) => void) | null = null;
  onicegatheringstatechange: ((ev: Event) => void) | null = null;
  ondatachannel: ((ev: RTCDataChannelEvent) => void) | null = null;

  private listeners: PluginListenerHandle[] = [];
  private _closed = false;
  private _microphoneCallId?: string;
  private _microphoneBinding?: Promise<void>;
  private _cameraRelease?: Promise<void>;
  private _iceGatheringTimer: ReturnType<typeof setTimeout> | null = null;

  // Session 03 — ICE watchdog timers.
  // `_disconnectTimer` waits 10s after a "disconnected" before forcing
  // restartIce — sometimes ICE recovers on its own (transient packet loss),
  // so we don't want to thrash the connection.
  // `_deadConnectionTimer` is armed when we hit "failed": we trigger an
  // immediate restartIce and give the negotiation 20s to land us back in
  // "connected"/"completed". If it doesn't, the call is unrecoverable and
  // we dispatch "connectiondead" so call-service can hang up cleanly
  // instead of leaving the user staring at a frozen UI.
  private _disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private _deadConnectionTimer: ReturnType<typeof setTimeout> | null = null;
  // Timestamp of the last restartIce attempt — used to debounce. Multiple
  // sources can trigger restartIce concurrently (the watchdog on a `failed`
  // transition, the call-service network-change handler, and the SDK's own
  // glare resolution). Two back-to-back native restarts while signaling is
  // mid-offer reliably wedge libwebrtc on Android — we must collapse them.
  private _lastRestartIceAt = 0;
  // A finished native restart whose offer has not been asked for yet (see
  // _requestIceRestartOffer).
  private _iceRestartOfferPending = false;
  private _iceEverConnected = false;
  // Set while a pending restart offer waits for the device to come back online.
  private _onlineListener: (() => void) | null = null;
  private static readonly DISCONNECT_RESTART_DELAY_MS = 10_000;
  private static readonly DEAD_CONNECTION_TIMEOUT_MS = 20_000;
  private static readonly RESTART_ICE_DEBOUNCE_MS = 3_000;

  constructor(config?: RTCConfiguration) {
    super();
    this._peerId = `pc_${++peerIdCounter}_${Date.now()}`;
    this._ready = new Promise<void>((resolve) => {
      this._resolveReady = resolve;
    });
    this._initNative(config);
  }

  private async _initNative(config?: RTCConfiguration) {
    try {
      const iceServers = (config?.iceServers ?? []).map((s) => ({
        urls: s.urls as string | string[],
        username: s.username,
        credential: s.credential as string | undefined,
      }));

      // Session 02 (v2) — guarantee at least one reachable STUN.
      //
      // matrix-js-sdk-bastyon reads only `turnServers` at client level,
      // so any `iceServers` we passed to createClient are ignored. When
      // the homeserver's /turnServer returns empty and its fallback
      // (stun:turn.matrix.org) is unreachable (rate-limited or blocked
      // in restricted regions), the SDK ends up creating an
      // RTCPeerConnection with no iceServers at all — ICE gathering
      // produces only host candidates and the call drops within 1-2s.
      //
      // Since THIS proxy is the single choke point for every
      // RTCPeerConnection creation, we inject a Google STUN fallback
      // whenever the caller didn't give us one. That guarantees srflx
      // candidates for NAT'd peers without interfering with the SDK's
      // own TURN server logic — if the SDK has credentials to pass, we
      // preserve them verbatim.
      const hasStunOrTurn = iceServers.some((s) => {
        const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
        return urls.some((u) => /^(stun|turn):/i.test(u));
      });
      if (!hasStunOrTurn) {
        iceServers.push(
          { urls: "stun:stun.l.google.com:19302", username: undefined, credential: undefined },
          { urls: "stun:stun1.l.google.com:19302", username: undefined, credential: undefined },
        );
      }

      await NativeWebRTC.createPeerConnection({
        peerId: this._peerId,
        iceServers,
        iceTransportPolicy: config?.iceTransportPolicy ?? "all",
      });

      // Wire native events BEFORE resolving ready
      // Each handler filters by peerId so events from other PCs are ignored
      this.listeners.push(
        await NativeWebRTC.addListener("onIceCandidate", (data) => {
          if (this._closed || data.peerId !== this._peerId) return;

          // Track ICE gathering state
          if (this._iceGatheringState !== "gathering") {
            this._iceGatheringState = "gathering";
            this.onicegatheringstatechange?.(new Event("icegatheringstatechange"));
            this._fireEvent(new Event("icegatheringstatechange"));
          }

          const init: RTCIceCandidateInit = {
            candidate: data.candidate,
            sdpMid: data.sdpMid,
            sdpMLineIndex: data.sdpMLineIndex,
          };
          this._localCandidates.push(init);
          const candidate = new RTCIceCandidate(init);
          const event = new RTCPeerConnectionIceEvent("icecandidate", {
            candidate,
          });
          this.onicecandidate?.(event);
          this._fireEvent(event);

          // Schedule end-of-candidates after last candidate (reset on each new one)
          if (this._iceGatheringTimer) clearTimeout(this._iceGatheringTimer);
          this._iceGatheringTimer = setTimeout(() => {
            if (this._closed) return;
            this._iceGatheringState = "complete";
            // null candidate signals end-of-candidates
            const endEvent = new RTCPeerConnectionIceEvent("icecandidate", { candidate: null });
            this.onicecandidate?.(endEvent);
            this._fireEvent(endEvent);
            this.onicegatheringstatechange?.(new Event("icegatheringstatechange"));
            this._fireEvent(new Event("icegatheringstatechange"));
          }, 500);
        })
      );

      this.listeners.push(
        await NativeWebRTC.addListener(
          "onIceConnectionStateChange",
          (data) => {
            if (this._closed || data.peerId !== this._peerId) return;
            this._handleIceConnectionStateChange(data.state);
          }
        )
      );

      this.listeners.push(
        await NativeWebRTC.addListener(
          "onSignalingStateChange",
          (data) => {
            if (this._closed || data.peerId !== this._peerId) return;
            this._handleSignalingStateChange(data.state);
          }
        )
      );

      this.listeners.push(
        await NativeWebRTC.addListener("onTrack", (data) => {
          if (this._closed || data.peerId !== this._peerId) return;
          console.log("[NativeRTCProxy] onTrack received:", data.kind,
            "streamId:", data.streamId, "trackId:", data.trackId);

          // Create a MediaStream with the correct stream ID from the SDP.
          // The SDK looks up remoteSDPStreamMetadata[stream.id] so the
          // id MUST match the msid from the remote SDP.
          let stream: MediaStream;
          let track: MediaStreamTrack | undefined;

          try {
            // One placeholder per native track: a repeated onTrack for the
            // same track must not grow the stream.
            track = this._remoteTracks.get(data.trackId) ?? createPlaceholderTrack(data.kind);
            if (track && data.trackId) this._remoteTracks.set(data.trackId, track);

            const known = data.streamId ? this._remoteStreams.get(data.streamId) : undefined;
            if (known) {
              stream = known;
              if (track && !stream.getTracks().includes(track)) {
                stream.addTrack(track);
                // Chrome fires no addtrack for a script's own addTrack, and the
                // SDK's CallFeed re-reads its tracks on that event.
                const added = new Event("addtrack") as Event & { track?: MediaStreamTrack };
                added.track = track;
                stream.dispatchEvent(added);
              }
            } else {
              // Create stream with the remote SDP's stream ID
              // MediaStream constructor with existing tracks
              stream = new MediaStream(track ? [track] : []);

              // Override the stream id to match remote SDP's msid.
              // The SDK does: this.remoteSDPStreamMetadata![stream.id].purpose.
              // writable/configurable:true so the id can be updated on
              // renegotiation (video upgrade, glare) without silently failing.
              if (data.streamId) {
                Object.defineProperty(stream, "id", {
                  value: data.streamId,
                  writable: true,
                  configurable: true,
                });
                this._remoteStreams.set(data.streamId, stream);
              }
            }
          } catch (err) {
            console.error("[NativeRTCProxy] onTrack: failed to create track:", err);
            stream = new MediaStream();
          }

          console.log("[NativeRTCProxy] onTrack: stream.id:", stream.id,
            "tracks:", stream.getTracks().length);

          const trackObj = track ?? ({ kind: data.kind, id: data.trackId } as any);
          const trackEvent = new Event("track") as any;
          trackEvent.track = trackObj;
          trackEvent.streams = [stream];
          trackEvent.receiver = { track: trackObj };
          trackEvent.transceiver = { receiver: trackEvent.receiver };
          this.ontrack?.(trackEvent);
          this._fireEvent(trackEvent);
        })
      );

      this.listeners.push(
        await NativeWebRTC.addListener("onRenegotiationNeeded", (data) => {
          if (this._closed || data.peerId !== this._peerId) return;
          const event = new Event("negotiationneeded");
          this.onnegotiationneeded?.(event);
          this._fireEvent(event);
        })
      );

      console.log("[NativeRTCProxy] Native PeerConnection ready, peerId:", this._peerId);
      this._resolveReady();
    } catch (e) {
      console.error("[NativeRTCProxy] Failed to initialize:", e);
      this._initError = e as Error;
      this._resolveReady(); // resolve anyway so methods don't hang forever
    } finally {
      // close() during init already emptied the list: whatever was added
      // after it would stay on the plugin for the rest of the process.
      if (this._closed) this._removeListeners();
    }
  }

  /** Wait for native PC to be ready. Throws if init failed. */
  private async _waitReady(): Promise<void> {
    await this._ready;
    if (this._initError) {
      throw this._initError;
    }
  }

  async bindMicrophoneCall(callId: string): Promise<void> {
    if (!callId || this._closed || (this._microphoneCallId && this._microphoneCallId !== callId)) {
      throw new Error("Microphone peer does not own this call");
    }
    this._microphoneCallId = callId;
    this._microphoneBinding ??= this._waitReady().then(async () => {
      if (this._closed) throw new Error("Microphone peer has closed");
      await NativeWebRTC.bindMicrophoneCall({ peerId: this._peerId, callId });
    }).catch(error => {
      this._microphoneBinding = undefined;
      throw error;
    });
    await this._microphoneBinding;
  }

  getMicrophoneMutedForCall(callId: string): Promise<boolean> {
    return this._callMicrophone(callId);
  }

  setMicrophoneMutedForCall(callId: string, muted: boolean): Promise<boolean> {
    return this._callMicrophone(callId, muted);
  }

  private async _callMicrophone(callId: string, muted?: boolean): Promise<boolean> {
    if (this._microphoneCallId !== callId) throw new Error("Unbound microphone peer");
    await this.bindMicrophoneCall(callId);
    if (this._closed) throw new Error("Microphone peer has closed");
    const owner = { callId, peerId: this._peerId };
    const result = muted === undefined
      ? await NativeWebRTC.getCallMicrophoneMuted(owner)
      : await NativeWebRTC.setCallMicrophoneMuted({ ...owner, muted });
    if (this._closed || typeof result?.muted !== "boolean") {
      throw new Error("Missing live microphone acknowledgement");
    }
    return result.muted;
  }

  /** Release physical capture for this connection after the SDK removes its video stand-in. */
  releaseCameraForCall(): void {
    if (this._closed) return;
    this._cameraRelease = NativeWebRTC.releaseLocalCamera({ peerId: this._peerId }).catch(() => {
      console.warn("[NativeRTCProxy] Could not release the call camera");
    });
  }

  /** Used by the Matrix media handler for an existing call, after its capture queue advances. */
  async getUserMediaForCall(constraints: MediaStreamConstraints): Promise<MediaStream> {
    await this._waitReady();
    if (this._cameraRelease) await this._cameraRelease;
    if (this._closed) throw new DOMException("Peer connection has closed", "InvalidStateError");
    return nativeGetUserMedia(constraints, this._peerId);
  }

  // -----------------------------------------------------------------------
  // Properties
  // -----------------------------------------------------------------------

  get iceGatheringState(): RTCIceGatheringState {
    return this._iceGatheringState;
  }
  get iceConnectionState(): RTCIceConnectionState {
    return this._iceConnectionState;
  }
  get connectionState(): RTCPeerConnectionState {
    return this._connectionState;
  }
  get signalingState(): RTCSignalingState {
    return this._signalingState;
  }
  get localDescription(): RTCSessionDescription | null {
    return this._describeLocal();
  }
  get remoteDescription(): RTCSessionDescription | null {
    return this._remoteDescription;
  }
  get currentLocalDescription(): RTCSessionDescription | null {
    return this._describeLocal();
  }

  private _describeLocal(): RTCSessionDescription | null {
    const desc = this._localDescription;
    if (!desc || this._localCandidates.length === 0) return desc;
    return new RTCSessionDescription({ type: desc.type, sdp: addLocalCandidatesToSdp(desc.sdp, this._localCandidates) });
  }
  get currentRemoteDescription(): RTCSessionDescription | null {
    return this._remoteDescription;
  }

  // -----------------------------------------------------------------------
  // SDP — all await _waitReady() before calling native
  // -----------------------------------------------------------------------

  async createOffer(
    _options?: RTCOfferOptions
  ): Promise<RTCSessionDescriptionInit> {
    await this._waitReady();
    console.log("[NativeRTCProxy] createOffer, peerId:", this._peerId);
    const result = await NativeWebRTC.createOffer({ peerId: this._peerId });
    // Sync local dummy stream IDs to match native SDP msid so that
    // the SDK's sdp_stream_metadata keys match the SDP. We do NOT
    // rewrite the SDP — native must receive its own unmodified SDP.
    this._syncLocalStreamIds(result.sdp);
    console.log("[NativeRTCProxy] createOffer result:", result.type, result.sdp?.substring(0, 80));
    return { sdp: result.sdp, type: result.type as RTCSdpType };
  }

  async createAnswer(
    _options?: RTCAnswerOptions
  ): Promise<RTCSessionDescriptionInit> {
    await this._waitReady();
    console.log("[NativeRTCProxy] createAnswer, peerId:", this._peerId);
    const result = await NativeWebRTC.createAnswer({ peerId: this._peerId });
    this._syncLocalStreamIds(result.sdp);
    console.log("[NativeRTCProxy] createAnswer result:", result.type, result.sdp?.substring(0, 80));
    return { sdp: result.sdp, type: result.type as RTCSdpType };
  }

  async setLocalDescription(
    desc: RTCSessionDescriptionInit
  ): Promise<void> {
    await this._waitReady();
    const applying = (async () => {
      console.log("[NativeRTCProxy] setLocalDescription:", desc.type, "peerId:", this._peerId);
      await NativeWebRTC.setLocalDescription({
        peerId: this._peerId,
        sdp: desc.sdp ?? "",
        type: desc.type ?? "offer",
      });
      this._localDescription = new RTCSessionDescription(desc);
      if (desc.type === "answer") this._stableLocalDescription = this._localDescription;
      this._applySignalingState(nextSignalingState(true, (desc.type ?? "offer") as RTCSdpType));
    })();
    this._applyingLocal = applying;
    try {
      await applying;
    } finally {
      if (this._applyingLocal === applying) this._applyingLocal = null;
    }
  }

  async setRemoteDescription(
    desc: RTCSessionDescriptionInit
  ): Promise<void> {
    await this._waitReady();
    if (desc.type !== "offer") {
      await this._applyRemoteDescription(desc);
      return;
    }
    if (this._applyingLocal) await this._applyingLocal.catch(() => {});
    while (this._applyingRemoteOffer) await this._applyingRemoteOffer.catch(() => {});
    const applying = (async () => {
      const rollBack = this._signalingState === "have-local-offer";
      if (rollBack) this._holdRestartOffer = true;
      try {
        if (rollBack) await this._rollbackLocalOffer();
        await this._applyRemoteDescription(desc);
      } finally {
        if (rollBack) {
          this._holdRestartOffer = false;
          // Answering the offer brings stable again; if applying it failed we are stable already.
          if (this._iceRestartOfferPending) queueMicrotask(() => this._requestIceRestartOffer());
        }
      }
    })();
    this._applyingRemoteOffer = applying;
    try {
      await applying;
    } finally {
      if (this._applyingRemoteOffer === applying) this._applyingRemoteOffer = null;
    }
  }

  private async _applyRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    console.log("[NativeRTCProxy] setRemoteDescription:", desc.type, "peerId:", this._peerId);
    await NativeWebRTC.setRemoteDescription({
      peerId: this._peerId,
      sdp: desc.sdp ?? "",
      type: desc.type ?? "answer",
    });
    this._remoteDescription = new RTCSessionDescription(desc);
    if (desc.type === "answer") this._stableLocalDescription = this._localDescription;
    this._applySignalingState(nextSignalingState(false, (desc.type ?? "answer") as RTCSdpType));
  }

  /**
   * A browser rolls its own offer back when the peer's offer arrives (the polite side of a glare). libwebrtc's
   * native API does not: the offer failed with "Called in wrong state: have-local-offer", the impolite peer had
   * already ignored ours, and both ends stayed in have-local-offer, so neither ICE restart ever completed.
   */
  private async _rollbackLocalOffer(): Promise<void> {
    console.log("[NativeRTCProxy] setRemoteDescription: rolling back our offer for the peer's offer");
    await NativeWebRTC.setLocalDescription({ peerId: this._peerId, sdp: "", type: "rollback" });
    this._localDescription = this._stableLocalDescription;
    this._applySignalingState("stable");
  }

  async addIceCandidate(
    candidate?: RTCIceCandidateInit | RTCIceCandidate
  ): Promise<void> {
    if (!candidate || !candidate.candidate) return;
    await this._waitReady();
    await NativeWebRTC.addIceCandidate({
      peerId: this._peerId,
      candidate: candidate.candidate,
      sdpMid: candidate.sdpMid ?? "",
      sdpMLineIndex: candidate.sdpMLineIndex ?? 0,
    });
  }

  // -----------------------------------------------------------------------
  // Tracks — return stub senders so the SDK doesn't crash.
  // Native side manages real media tracks independently.
  // -----------------------------------------------------------------------

  private _senders: RTCRtpSender[] = [];
  private _localStreams: MediaStream[] = [];

  /**
   * Remote streams by msid, and the placeholder standing in for each native
   * track. libwebrtc raises one onTrack per track; a browser hands every track
   * of one msid the same MediaStream, and the SDK depends on that — it builds
   * the feed from the first stream and ignores a later one with the same id.
   * A fresh stream per event left a video call's feed with its audio track
   * only, so the feed read "video muted" and the native call screen covered
   * the remote picture with the avatar for the whole call.
   */
  private _remoteStreams = new Map<string, MediaStream>();
  private _remoteTracks = new Map<string, MediaStreamTrack>();
  // An addTrack negotiationneeded is waiting for its microtask.
  private _negotiationNeededQueued = false;

  addTrack(track: MediaStreamTrack, ..._streams: MediaStream[]): RTCRtpSender {
    // Save reference to local streams for SDP msid rewriting
    for (const s of _streams) {
      if (!this._localStreams.find((ls) => ls.id === s.id)) {
        this._localStreams.push(s);
      }
    }

    const sender = {
      track,
      dtmf: null,
      transport: null,
      replaceTrack: async () => {},
      getParameters: () => ({
        codecs: [],
        headerExtensions: [],
        rtcp: { cname: "", reducedSize: false },
        transactionId: "",
        encodings: [],
        degradationPreference: undefined,
      }),
      setParameters: async (p: RTCRtpSendParameters) => p,
      getStats: async () => new Map() as any,
      setStreams: () => {},
    } as unknown as RTCRtpSender;
    this._senders.push(sender);

    // Fire negotiationneeded for:
    // 1. Outgoing calls (no remote description yet) — initial setup
    // 2. Mid-call track additions (ICE already connected) — e.g. voice→video upgrade
    // Skip ONLY during incoming call setup (remote description set but ICE not yet connected)
    // to avoid unwanted renegotiation that breaks ICE establishment.
    // One event per batch of addTrack calls, as a browser fires it: the SDK
    // adds a video call's audio and video tracks in one loop, and an event per
    // track made it send a second offer (m.call.negotiate) before the callee
    // answered — the callee's answer then failed against the connection that
    // early offer had already made stable.
    if (this._negotiationNeededQueued) return sender;
    this._negotiationNeededQueued = true;
    queueMicrotask(() => {
      this._negotiationNeededQueued = false;
      if (this._closed) return;
      const iceConnected = this._iceConnectionState === "connected" || this._iceConnectionState === "completed";
      if (this._remoteDescription && !iceConnected) {
        console.log("[NativeRTCProxy] addTrack: skipping negotiationneeded (answering, ICE not yet connected)");
        return;
      }
      console.log(`[NativeRTCProxy] addTrack: firing negotiationneeded (iceState=${this._iceConnectionState})`);
      const event = new Event("negotiationneeded");
      this.onnegotiationneeded?.(event);
      this._fireEvent(event);
    });

    return sender;
  }

  removeTrack(_sender: RTCRtpSender): void {
    this._senders = this._senders.filter((s) => s !== _sender);
  }

  getSenders(): RTCRtpSender[] {
    return this._senders;
  }

  getReceivers(): RTCRtpReceiver[] {
    return [];
  }

  getTransceivers(): RTCRtpTransceiver[] {
    return [];
  }

  addTransceiver(): RTCRtpTransceiver {
    return {} as RTCRtpTransceiver;
  }

  restartIce(): void {
    // Forward the restart to the native PeerConnection. The SDK invokes
    // this on network flips (WiFi ↔ cellular), on ICE failure, or during
    // glare. Without this hop calls drop permanently on any jitter.
    // The RTCPeerConnection.restartIce() spec signature is void-returning,
    // so we can't propagate the async failure — log it and move on. Guard
    // against close() racing with init so we don't call native on a
    // torn-down peer.
    if (this._closed) return;
    // A finished native restart already waits for its offer (offline or mid-exchange). Restarting again
    // would fire a second offer when that native call completes, right after the waiting one went out.
    if (this._iceRestartOfferPending) {
      this._requestIceRestartOffer();
      return;
    }
    const now = Date.now();
    const sinceLast = now - this._lastRestartIceAt;
    if (sinceLast < NativeRTCPeerConnection.RESTART_ICE_DEBOUNCE_MS) {
      console.log(
        "[NativeRTCProxy] restartIce debounced (last call",
        sinceLast,
        "ms ago)",
      );
      return;
    }
    this._lastRestartIceAt = now;
    this._waitReady()
      .then(async () => {
        if (this._closed) return;
        await NativeWebRTC.restartIce({ peerId: this._peerId });
        this._iceRestartOfferPending = true;
        this._requestIceRestartOffer();
      })
      .catch((e) => console.error("[NativeRTCProxy] restartIce failed:", e));
  }

  /**
   * Native restartIce only marks the connection: libwebrtc then reports
   * renegotiation-needed, and NativeWebRTCManager suppresses that event (it
   * also fires for our own track management). Without negotiationneeded the
   * SDK never sends the restart offer and the restart does nothing, so the
   * proxy fires it — as a browser does, only once signaling is stable.
   *
   * Not before ICE has ever connected: an offer in the middle of call setup
   * is what addTrack's guard avoids, and there the restart stays a no-op as it
   * always was.
   *
   * Not while the device is offline: the WebView rejects the request at once
   * and the SDK ends the call when the offer can't be sent. The SDK asks for a
   * restart 2 s after ICE goes disconnected, so a short Wi-Fi drop would end
   * every call; the offer goes out when the network is back.
   */
  private _requestIceRestartOffer(): void {
    if (!this._iceRestartOfferPending || this._closed || this._signalingState !== "stable" || this._holdRestartOffer) return;
    if (!this._iceEverConnected) {
      this._iceRestartOfferPending = false;
      console.log("[NativeRTCProxy] restartIce: no restart offer, ICE has not connected yet");
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      this._waitForOnline();
      return;
    }
    this._iceRestartOfferPending = false;
    // The offer is the restart: a restartIce from the same reconnect (the
    // network-change handler, a watchdog) is debounced instead of restarting again.
    this._lastRestartIceAt = Date.now();
    console.log("[NativeRTCProxy] restartIce: firing negotiationneeded for the restart offer");
    const event = new Event("negotiationneeded");
    this.onnegotiationneeded?.(event);
    this._fireEvent(event);
  }

  private _waitForOnline(): void {
    if (this._onlineListener || typeof window === "undefined") return;
    console.log("[NativeRTCProxy] restartIce: offline, the restart offer waits for the network");
    this._onlineListener = () => {
      this._stopWaitingForOnline();
      this._requestIceRestartOffer();
    };
    window.addEventListener("online", this._onlineListener);
  }

  private _stopWaitingForOnline(): void {
    if (!this._onlineListener) return;
    window.removeEventListener("online", this._onlineListener);
    this._onlineListener = null;
  }

  // -----------------------------------------------------------------------
  // Data channels
  // -----------------------------------------------------------------------

  createDataChannel(
    _label: string,
    _options?: RTCDataChannelInit
  ): RTCDataChannel {
    return {} as RTCDataChannel;
  }

  // -----------------------------------------------------------------------
  // Stats
  // -----------------------------------------------------------------------

  async getStats(): Promise<RTCStatsReport> {
    try {
      await this._waitReady();
      const result = await NativeWebRTC.getStats({ peerId: this._peerId });
      const map = new Map<string, unknown>();
      const report = result?.report ?? {};
      for (const [k, v] of Object.entries(report)) {
        map.set(k, v);
      }
      return map as unknown as RTCStatsReport;
    } catch (e) {
      console.error("[NativeRTCProxy] getStats failed:", e);
      return new Map() as unknown as RTCStatsReport;
    }
  }

  // -----------------------------------------------------------------------
  // Close
  // -----------------------------------------------------------------------

  private _removeListeners(): void {
    for (const handle of this.listeners) {
      handle.remove();
    }
    this.listeners = [];
  }

  close(): void {
    if (this._closed) return;
    this._closed = true;
    this._stopWaitingForOnline();
    this._iceConnectionState = "closed";
    this._connectionState = "closed";
    this._signalingState = "closed";
    if (this._iceGatheringTimer) clearTimeout(this._iceGatheringTimer);
    // Drop watchdog timers so a disconnect/failed scheduled before close()
    // can't trigger restartIce or fire connectiondead on a torn-down peer.
    if (this._disconnectTimer) {
      clearTimeout(this._disconnectTimer);
      this._disconnectTimer = null;
    }
    if (this._deadConnectionTimer) {
      clearTimeout(this._deadConnectionTimer);
      this._deadConnectionTimer = null;
    }

    console.log("[NativeRTCProxy] close, peerId:", this._peerId);
    NativeWebRTC.closePeerConnection({ peerId: this._peerId }).catch(() => {});

    this._removeListeners();
    this._remoteStreams.clear();
    this._remoteTracks.clear();
  }

  // -----------------------------------------------------------------------
  // Signaling state (native-sourced, with an optimistic local pre-update)
  // -----------------------------------------------------------------------

  /**
   * Apply a new signalingState and fire the SDK's change event, but only
   * if it actually changed — both callers below (the optimistic local
   * transition and the authoritative native event) may compute/report a
   * state that matches what's already set.
   */
  private _applySignalingState(state: RTCSignalingState): void {
    if (state === this._signalingState) return;
    this._signalingState = state;
    this.onsignalingstatechange?.(new Event("signalingstatechange"));
    this._fireEvent(new Event("signalingstatechange"));
    // Outside the SDK's own signalingstatechange handling, which may still be
    // finishing the exchange that just became stable.
    if (state === "stable" && this._iceRestartOfferPending && !this._holdRestartOffer) {
      queueMicrotask(() => this._requestIceRestartOffer());
    }
  }

  /**
   * Handle a native signalingState transition. libwebrtc is the single
   * source of truth here — it drives the same state machine the SDK's
   * perfect-negotiation code (matrix-js-sdk-bastyon call.ts) assumes it is
   * reading from a spec-compliant RTCPeerConnection. This is the final
   * word on the state; it corrects whatever the optimistic local
   * transition in setLocalDescription/setRemoteDescription computed.
   */
  private _handleSignalingStateChange(state: string): void {
    const mapped = SIGNALING_STATE_MAP[state];
    if (!mapped) return;
    this._applySignalingState(mapped);
  }

  // -----------------------------------------------------------------------
  // ICE connection state + Session 03 watchdog
  // -----------------------------------------------------------------------

  /**
   * Handle a native ICE state transition: update state, fire SDK events,
   * and drive the resilience watchdog (auto-restart on disconnected/failed,
   * dead-connection escalation).
   */
  private _handleIceConnectionStateChange(state: string): void {
    this._iceConnectionState = ICE_STATE_MAP[state] ?? "new";
    if (state === "connected" || state === "completed") {
      this._connectionState = "connected";
      this._iceEverConnected = true;
    } else if (state === "failed") {
      this._connectionState = "failed";
    } else if (state === "disconnected") {
      this._connectionState = "disconnected";
    } else if (state === "closed") {
      this._connectionState = "closed";
    }

    const event = new Event("iceconnectionstatechange");
    this.oniceconnectionstatechange?.(event);
    this._fireEvent(event);
    const connEvent = new Event("connectionstatechange");
    this.onconnectionstatechange?.(connEvent);
    this._fireEvent(connEvent);

    this._driveWatchdog(state);
  }

  /**
   * Session 03: ICE resilience watchdog.
   *
   * Why: Android WebView does not always fire `online/offline` on
   * WiFi↔cellular handover, and even when it does the SDK's restartIce
   * call needs a healthy ICE agent on both sides. Without these timers
   * a momentary packet loss or network swap leaves ICE wedged in
   * "disconnected"/"failed" forever; the user sees the call freeze, then
   * eventually drop with no useful feedback. We:
   *
   *  - Wait 10s on "disconnected" before forcing restartIce — short
   *    transients self-heal and we don't want to thrash the connection.
   *    Once the timer is armed, repeated "disconnected" events do NOT
   *    re-arm it: the goal is to escalate after sustained instability,
   *    not to extend the patience window every time the state retoggles.
   *  - On "failed" we hit restartIce immediately. Both paths arm the
   *    same 20s dead-connection timer (idempotent — once armed, repeated
   *    failed↔disconnected oscillation will NOT push out the deadline,
   *    otherwise a flapping peer could postpone connectiondead forever).
   *    If ICE has not reached connected/completed when the timer fires,
   *    the call is unrecoverable and we dispatch "connectiondead" so
   *    call-service can hang up cleanly with a user-visible message.
   *  - Successful recovery (connected/completed) clears both timers.
   */
  private _driveWatchdog(state: string): void {
    if (this._closed) return;

    if (state === "connected" || state === "completed") {
      if (this._disconnectTimer) {
        clearTimeout(this._disconnectTimer);
        this._disconnectTimer = null;
      }
      if (this._deadConnectionTimer) {
        clearTimeout(this._deadConnectionTimer);
        this._deadConnectionTimer = null;
      }
      return;
    }

    if (state === "disconnected") {
      // Once-armed, do not extend the window if disconnected fires again
      // — we want a strict 10s ceiling on instability before forcing a
      // restart, not a sliding window that a flapping peer can exploit.
      if (this._disconnectTimer) return;
      this._disconnectTimer = setTimeout(() => {
        this._disconnectTimer = null;
        if (this._closed) return;
        if (this._iceConnectionState !== "disconnected") return;
        console.warn(
          "[NativeRTCProxy] ICE stuck disconnected for",
          NativeRTCPeerConnection.DISCONNECT_RESTART_DELAY_MS,
          "ms → restartIce",
        );
        this.restartIce();
        // After the recovery attempt, give it 20s to land on
        // connected/completed before declaring the call dead.
        this._armDeadConnectionTimer();
      }, NativeRTCPeerConnection.DISCONNECT_RESTART_DELAY_MS);
      return;
    }

    if (state === "failed") {
      console.warn("[NativeRTCProxy] ICE failed → immediate restartIce");
      this.restartIce();
      this._armDeadConnectionTimer();
      return;
    }
  }

  /**
   * Arm the dead-connection timer iff one isn't already running. Idempotent
   * on purpose: failed↔disconnected oscillation must not keep pushing the
   * deadline outwards. Once we decide "we're trying to recover", we give
   * a single 20s budget regardless of how the broken state cycles.
   */
  private _armDeadConnectionTimer(): void {
    if (this._closed) return;
    if (this._deadConnectionTimer) return;
    this._deadConnectionTimer = setTimeout(() => {
      this._deadConnectionTimer = null;
      if (this._closed) return;
      const stuck =
        this._iceConnectionState === "failed" ||
        this._iceConnectionState === "disconnected";
      if (!stuck) return;
      console.error(
        "[NativeRTCProxy] ICE dead",
        NativeRTCPeerConnection.DEAD_CONNECTION_TIMEOUT_MS,
        "ms — emitting connectiondead",
      );
      this._fireEvent(new Event("connectiondead"));
    }, NativeRTCPeerConnection.DEAD_CONNECTION_TIMEOUT_MS);
  }

  // -----------------------------------------------------------------------
  // Internals
  // -----------------------------------------------------------------------

  /**
   * Override local dummy MediaStream IDs to match the native SDP's msid.
   * Instead of rewriting the SDP (which breaks native setLocalDescription),
   * we change the dummy stream IDs so the SDK's sdp_stream_metadata keys
   * match what's in the SDP. The remote peer's browser will create streams
   * with IDs from the SDP msid, and the metadata keys will match.
   */
  private _syncLocalStreamIds(sdp: string): void {
    if (!sdp || this._localStreams.length === 0) return;

    // Extract native stream IDs from a=msid:<streamId> <trackId>
    const msidLineRegex = /a=msid:(\S+)\s+\S+/g;
    const nativeStreamIds: string[] = [];
    let match;
    while ((match = msidLineRegex.exec(sdp)) !== null) {
      if (!nativeStreamIds.includes(match[1])) {
        nativeStreamIds.push(match[1]);
      }
    }

    if (nativeStreamIds.length === 0) return;

    // Override each dummy stream's ID to match the native stream ID
    for (let i = 0; i < nativeStreamIds.length && i < this._localStreams.length; i++) {
      const dummyStream = this._localStreams[i];
      const nativeId = nativeStreamIds[i];
      if (dummyStream.id !== nativeId) {
        console.log(`[NativeRTCProxy] syncing local stream ID: ${dummyStream.id} → ${nativeId}`);
        Object.defineProperty(dummyStream, "id", {
          value: nativeId,
          writable: true,
          configurable: true,
        });
      }
    }
  }

}

// ---------------------------------------------------------------------------
// getUserMedia proxy — returns a dummy stream on native; real media is native
// ---------------------------------------------------------------------------

// Captured lazily inside installNativeWebRTCProxy() when mediaDevices is confirmed present.
// Module-level capture is unreliable on Android WebView (mediaDevices may not exist yet).
let originalGetUserMedia: typeof navigator.mediaDevices.getUserMedia | undefined =
  navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices);

/**
 * Returns the real browser getUserMedia, bypassing the native WebRTC proxy.
 * Use this in voice/video recorders that need actual media streams,
 * not the dummy streams returned by the proxy (which are for WebRTC calls only).
 *
 * Platform behavior:
 * - Android: `installNativeWebRTCProxy()` runs at call-service module load
 *   and replaces `navigator.mediaDevices.getUserMedia` with a dummy stream
 *   factory wired into NativeWebRTCManager. `originalGetUserMedia` captures
 *   the pre-swap reference at module evaluation time, so voice/video
 *   recorders that call `getRealGetUserMedia()` still get a real audio/
 *   video track — bypassing the call-only proxy.
 * - iOS (Plan A — WKWebView built-in WebRTC, see
 *   docs/plans/ios/2026-05-12-ios-webrtc-decision.md): the call-service
 *   gate is `if (isAndroid)`, so `installNativeWebRTCProxy()` is NEVER
 *   invoked. `navigator.mediaDevices.getUserMedia` stays the WKWebView
 *   built-in throughout the app's lifetime, and this helper returns
 *   exactly that — same object, no extra hop. Callers do not need to
 *   branch by platform; this function is the single safe entry point.
 * - Web / Electron: same as iOS — the proxy never installs, so the
 *   returned reference is the browser's `navigator.mediaDevices.getUserMedia`.
 *
 * Returns `undefined` only if the runtime has no `navigator.mediaDevices`
 * at module load (very old WebView with WebRTC disabled, server-side
 * rendering). Callers must null-check.
 */
export function getRealGetUserMedia(): typeof navigator.mediaDevices.getUserMedia | undefined {
  return originalGetUserMedia;
}

async function nativeGetUserMedia(
  constraints?: MediaStreamConstraints,
  peerId?: string,
): Promise<MediaStream> {
  // Standalone camera consumers need a real WebView stream without call audio.
  if (!peerId && constraints?.video && !constraints.audio) {
    if (!originalGetUserMedia) throw new DOMException("Camera unavailable", "NotSupportedError");
    return originalGetUserMedia(constraints);
  }
  const hasVideo = !!constraints?.video;
  console.log("[NativeRTCProxy] getUserMedia, video:", hasVideo);

  // The SDK uses this stream to confirm that the camera switched on. An old
  // WebView without canvas capture must reject before native attaches real video.
  const prepared = peerId ? createLocalPlaceholderStream(hasVideo, true) : undefined;
  try {
    await NativeWebRTC.startLocalMedia(peerId ? { hasVideo, peerId } : { hasVideo });
  } catch (e: unknown) {
    if (prepared) {
      for (const track of [...prepared.getAudioTracks(), ...prepared.getVideoTracks()]) track.stop();
    }
    // Session 01 / H0: the native side rejects `startLocalMedia` with code
    // `audio_source_failed` when libwebrtc's createAudioSource/Track returns
    // null (OEM audio deadlock, mic held by another app, AudioRecord refused
    // by firmware). Previously we swallowed this and returned a stream with
    // only the dummy oscillator track — the Matrix SDK saw tracks present,
    // kept the call going, and peers heard silence. Turn the reject into a
    // real DOMException so the SDK's getUserMediaClone → placeCall / answer
    // bails out and our call-service catch block fails the call visibly.
    const err = e as { code?: string; errorMessage?: string; message?: string } | undefined;
    const code = err?.code ?? "audio_source_failed";
    const message = err?.errorMessage ?? err?.message ?? "Native audio init failed";
    console.error(
      "[NativeRTCProxy] startLocalMedia rejected:",
      code,
      message,
    );
    // NotFoundError is what the Matrix SDK / callers treat as
    // "device missing / cannot acquire" — see Calls.js `_createGetUserMedia`
    // upstream. Using it keeps the existing failure-handling path correct
    // without introducing new error codes.
    throw new DOMException(
      `Native audio unavailable: ${message}`,
      "NotFoundError",
    );
  }

  return prepared ?? createLocalPlaceholderStream(hasVideo, false);
}

function createLocalPlaceholderStream(hasVideo: boolean, requireVideo: boolean): MediaStream {
  const tracks: MediaStreamTrack[] = [];
  try {
    if (hasVideo) {
      let video: MediaStreamTrack | undefined;
      try {
        video = createPlaceholderTrack("video", 1);
      } catch {
        // Initial calls retain the legacy voice-only fallback.
      }
      if (video) {
        tracks.push(video);
        video.enabled = false;
      } else if (requireVideo) {
        throw new DOMException("This WebView cannot create a camera track", "NotSupportedError");
      }
    }
    const audio = createSilentAudioTrack();
    if (audio) tracks.unshift(audio);
    return new MediaStream(tracks);
  } catch (error) {
    for (const track of tracks) track.stop();
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Install / Uninstall
// ---------------------------------------------------------------------------

let installed = false;

export function installNativeWebRTCProxy(): void {
  if (installed) return;

  (window as any).RTCPeerConnection = NativeRTCPeerConnection as any;
  (window as any).webkitRTCPeerConnection = NativeRTCPeerConnection as any;

  if (navigator.mediaDevices) {
    // Capture real getUserMedia before replacing (in case module-level capture missed it)
    if (!originalGetUserMedia) {
      originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    }
    navigator.mediaDevices.getUserMedia = nativeGetUserMedia;
  }

  installed = true;
  console.log("[NativeRTCProxy] Installed — WebRTC routed to native");
}

export function uninstallNativeWebRTCProxy(): void {
  if (!installed) return;

  (window as any).RTCPeerConnection = OriginalRTCPeerConnection;
  (window as any).webkitRTCPeerConnection = OriginalRTCPeerConnection;

  if (navigator.mediaDevices && originalGetUserMedia) {
    navigator.mediaDevices.getUserMedia = originalGetUserMedia;
  }

  installed = false;
  console.log("[NativeRTCProxy] Uninstalled — WebRTC restored to browser");
}

export function isNativeWebRTCInstalled(): boolean {
  return installed;
}
