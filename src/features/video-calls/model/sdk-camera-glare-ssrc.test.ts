import { afterEach, describe, expect, it, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk-bastyon/lib/client";
import { MatrixEvent } from "matrix-js-sdk-bastyon/lib/models/event";
import { CallDirection, CallState, MatrixCall } from "matrix-js-sdk-bastyon/lib/webrtc/call";

const audio = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\na=sendrecv\r\na=ssrc:10 cname:audio\r\n";
const roomId = "!call:local";
const peerId = "@peer:local";
const ios = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_3_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";

function video(primary: number, track = "camera") {
  return [
    "m=video 9 UDP/TLS/RTP/SAVPF 100 101", "a=mid:1", "a=sendrecv", `a=msid:stream ${track}`,
    "a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid", "a=rtpmap:100 VP8/90000", "a=rtpmap:101 rtx/90000",
    "a=fmtp:101 apt=100", `a=ssrc-group:FID ${primary} ${primary + 1}`, `a=ssrc:${primary} cname:video`,
    `a=ssrc:${primary + 1} cname:video`, "",
  ].join("\r\n");
}

function event(call: MatrixCall, type: RTCSdpType, sdp: string, sender = peerId) {
  return new MatrixEvent({ type: "m.call.negotiate", room_id: roomId, sender, content: {
    call_id: call.callId, party_id: "device-a", version: "1", description: { type, sdp },
    "org.matrix.msc3077.sdp_stream_metadata": {},
  } });
}

function fixture(userAgent = ios, existingRemote = audio) {
  vi.stubGlobal("navigator", { userAgent });
  const client = { deviceId: "local", isFallbackICEServerAllowed: () => false, getRoom: () => ({ getMember: () => null }) };
  const call = new MatrixCall({ client: client as unknown as MatrixClient, roomId });
  Object.assign(call, { state: CallState.Connected, direction: CallDirection.Outbound });
  const localOffer = { type: "offer", sdp: audio + video(20) };
  const peer = {
    signalingState: "have-local-offer", pendingLocalDescription: localOffer,
    currentRemoteDescription: { type: "answer", sdp: existingRemote }, getTransceivers: () => [],
    setRemoteDescription: vi.fn(async (_description: RTCSessionDescriptionInit) => { peer.signalingState = "stable"; }),
  };
  call.peerConn = peer as unknown as RTCPeerConnection;
  (call as unknown as { chooseOpponent(e: MatrixEvent): void }).chooseOpponent(event(call, "answer", audio));
  return { call, peer };
}

afterEach(() => vi.unstubAllGlobals());

describe("first camera upgrade after colliding Matrix offers", () => {
  it("can apply the first camera answer when the legacy iOS receiver has already learned the new SSRC", async () => {
    const { call, peer } = fixture();
    const original = audio + video(40);
    peer.setRemoteDescription.mockImplementation(async description => {
      if (description.sdp?.includes("a=ssrc:40 ")) throw new DOMException("Failed to add remote stream ssrc: 40 to {mid: 1, media_type: video}", "InvalidAccessError");
      peer.signalingState = "stable";
    });
    await call.onNegotiateReceived(event(call, "offer", audio + video(30)));
    const answer = event(call, "answer", original);
    await call.onNegotiateReceived(answer);
    expect(peer.signalingState).toBe("stable");
    expect(peer.setRemoteDescription).toHaveBeenCalledTimes(1);
    const unannounced = video(40).split("\r\n").filter(line => !line.startsWith("a=ssrc")).join("\r\n");
    expect(peer.setRemoteDescription).toHaveBeenCalledWith({ type: "answer", sdp: audio + unannounced });
    expect(answer.getContent().description.sdp).toBe(original);
  });

  it.each([
    ["without glare", ios, audio, "", video(40)],
    ["on newer WebKit", ios.replace("OS 17_3_1", "OS 18_1"), audio, video(30), video(40)],
    ["on Android", "Mozilla/5.0 (Linux; Android) AppleWebKit/537.36 Chrome/130", audio, video(30), video(40)],
    ["with established video", ios, audio + video(30), video(30), video(40)],
    ["with unchanged SSRCs", ios, audio, video(40), video(40)],
    ["with a different track", ios, audio, video(30), video(40, "screen")],
    ["with partially overlapping SSRCs", ios, audio, video(30), video(31)],
    ["with a third media section", ios, audio, video(30), video(40) + "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"],
    ["with a second FID group", ios, audio, video(30), video(40) + "a=ssrc-group:FID 42 43\r\n"],
    ["with an unrecognized source attribute", ios, audio, video(30), video(40) + "a=ssrc:40 unknown:value\r\n"],
    ["with conflicting source-level MSID", ios, audio, video(30), video(40) + "a=ssrc:40 msid:stream other\r\n"],
    ["without retransmission codecs", ios, audio, video(30), video(40).replace("a=rtpmap:101 rtx/90000\r\n", "")],
    ["when the video section is rejected", ios, audio, video(30), video(40).replace("m=video 9 ", "m=video 0 ")],
    ["with an SSRC already used for bundled audio", ios, audio, video(30), video(10)],
    ["without MID demultiplexing", ios, audio, video(30), video(40).replace("a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid\r\n", "")],
    ["with simulcast", ios, audio, video(30), video(40) + "a=rid:top send\r\na=simulcast:send top\r\n"],
  ])("passes through the original answer %s", async (_label, ua, currentRemote, ignored, finalVideo) => {
    const { call, peer } = fixture(ua, currentRemote);
    if (ignored) await call.onNegotiateReceived(event(call, "offer", audio + ignored));
    const sdp = audio + finalVideo;
    await call.onNegotiateReceived(event(call, "answer", sdp));
    expect(peer.setRemoteDescription).toHaveBeenCalledExactlyOnceWith({ type: "answer", sdp });
  });

  it("validates malformed descriptions before inspecting a colliding offer", async () => {
    const { call, peer } = fixture();
    for (const description of [{ type: "offer", sdp: {} }, { type: "rollback", sdp: "x" }]) {
      const malformed = new MatrixEvent({ room_id: roomId, sender: peerId, content: {
        call_id: call.callId, party_id: "device-a", version: "1", description,
      } });
      await expect(call.onNegotiateReceived(malformed)).resolves.toBeUndefined();
    }
    expect(peer.setRemoteDescription).not.toHaveBeenCalled();
  });

  it("keeps a room conference answer out of the selected direct call", async () => {
    const { call, peer } = fixture();
    await call.onNegotiateReceived(event(call, "offer", audio + video(30)));
    const sdp = audio + video(40);
    const answer = event(call, "answer", sdp);
    const conference = new MatrixEvent({ room_id: roomId, sender: peerId, content: {
      ...answer.getContent(), conf_id: "conference",
    } });
    await call.onNegotiateReceived(conference);
    expect(peer.setRemoteDescription).not.toHaveBeenCalled();
    await call.onNegotiateReceived(answer);
    expect(peer.setRemoteDescription).toHaveBeenCalledTimes(1);
    expect(peer.setRemoteDescription.mock.calls[0][0].sdp).not.toContain("a=ssrc:40 ");
  });

  it("consumes the ignored offer only for its next answer", async () => {
    const { call, peer } = fixture();
    await call.onNegotiateReceived(event(call, "offer", audio + video(30)));
    await call.onNegotiateReceived(event(call, "answer", audio + video(40)));
    peer.signalingState = "have-local-offer";
    const later = audio + video(70);
    await call.onNegotiateReceived(event(call, "answer", later));
    expect(peer.setRemoteDescription).toHaveBeenLastCalledWith({ type: "answer", sdp: later });
  });

  it("ignores a colliding offer from a different sender before processing the selected peer's answer", async () => {
    const { call, peer } = fixture();
    await call.onNegotiateReceived(event(call, "offer", audio + video(30), "@another:local"));
    const sdp = audio + video(40);
    await call.onNegotiateReceived(event(call, "answer", sdp));
    expect(peer.setRemoteDescription).toHaveBeenCalledExactlyOnceWith({ type: "answer", sdp });
  });
});

const peerAudio = audio.replace("a=ssrc:10", "a=msid:stream microphone\r\na=ssrc:10");
const receiveOnly = video(40).split("\r\n").filter(line => !line.startsWith("a=ssrc") && !line.startsWith("a=msid:"))
  .join("\r\n").replace("a=sendrecv", "a=recvonly");

async function sequential(previousVideo = receiveOnly, ua = ios) {
  vi.stubGlobal("RTCRtpReceiver", {});
  vi.stubGlobal("RTCRtpSender", {});
  const { call, peer } = fixture(ua, peerAudio);
  const localCamera = { mid: "1", direction: "sendrecv", currentDirection: "sendonly", sender: {
    track: { kind: "video", readyState: "live", enabled: true },
  } };
  const firstOffer = peer.pendingLocalDescription;
  const audioXcvr = { mid: "0", direction: "sendrecv", currentDirection: "sendrecv", sender: { track: { kind: "audio" } } };
  const answerSent = vi.fn(async () => {});
  Object.assign(call, { transceivers: new Map([["m.usermedia:video", localCamera]]), sendVoipEvent: answerSent,
    createAnswer: async () => ({ type: "answer", sdp: firstOffer.sdp }), getLocalSDPStreamMetadata: () => ({}),
  });
  Object.assign(peer, { getTransceivers: () => [audioXcvr, localCamera], pendingRemoteDescription: null,
    setLocalDescription: async () => { peer.signalingState = "stable"; },
    localDescription: { toJSON: () => ({ type: "answer", sdp: firstOffer.sdp }) },
  });
  await call.onNegotiateReceived(event(call, "answer", peerAudio + previousVideo));
  Object.assign(peer, { currentLocalDescription: firstOffer, currentRemoteDescription: { type: "answer", sdp: peerAudio + previousVideo },
    pendingLocalDescription: null, signalingState: "stable",
  });
  peer.setRemoteDescription.mockClear();
  return { call, peer, localCamera, answerSent };
}

function peerCameraOffer(call: MatrixCall, sdp: string, purpose = "m.usermedia") {
  return new MatrixEvent({ room_id: roomId, sender: peerId, content: { ...event(call, "offer", sdp).getContent(),
    "org.matrix.msc3077.sdp_stream_metadata": { stream: { purpose, audio_muted: false, video_muted: false } },
  } });
}

describe("second participant starts sending their first camera on a negotiated video MID", () => {
  it("creates and sends the answer even when early RTX already registered a receiver", async () => {
    const { call, peer, answerSent } = await sequential();
    const original = peerAudio + video(40);
    peer.setRemoteDescription.mockImplementation(async description => {
      if (description.sdp?.includes("a=ssrc:40 ")) throw new DOMException("Failed to add remote stream ssrc: 40", "InvalidAccessError");
      peer.signalingState = "have-remote-offer";
    });
    const offer = peerCameraOffer(call, original);
    await call.onNegotiateReceived(offer);
    expect(answerSent).toHaveBeenCalledOnce();
    const wireVideo = video(40).split("\r\n").filter(line => !line.startsWith("a=ssrc")).join("\r\n");
    expect(peer.setRemoteDescription).toHaveBeenCalledExactlyOnceWith({ type: "offer", sdp: peerAudio + wireVideo });
    expect(offer.getContent().description.sdp).toBe(original);
    expect(peer.signalingState).toBe("stable");
  });

  it("receives the first remote camera while the local capture stays stopped", async () => {
    const { call, peer, localCamera } = await sequential();
    const sdp = peerAudio + video(40);
    Object.assign(localCamera.sender.track, { enabled: false, readyState: "ended" });
    await call.onNegotiateReceived(peerCameraOffer(call, sdp));
    expect(peer.setRemoteDescription.mock.calls[0][0].sdp).not.toContain("a=ssrc:40 ");
    expect(localCamera.sender.track).toMatchObject({ enabled: false, readyState: "ended" });
    await call.onNegotiateReceived(peerCameraOffer(call, sdp));
    expect(peer.setRemoteDescription).toHaveBeenLastCalledWith({ type: "offer", sdp });
  });

  it.each(["active", "ended", "stopped", "replaced"])("revalidates %s ownership after same-batch native SRD", async state => {
    const { call, peer, localCamera } = await sequential();
    const previous = peerAudio + receiveOnly;
    const currentOffer = { type: "offer", sdp: audio + video(20) };
    Object.assign(peer, { signalingState: "have-local-offer", currentRemoteDescription: { type: "answer", sdp: peerAudio },
      currentLocalDescription: { type: "offer", sdp: audio }, pendingLocalDescription: currentOffer,
    });
    const native = Promise.withResolvers<void>();
    peer.setRemoteDescription.mockImplementationOnce(async () => {
      await native.promise;
      Object.assign(peer, { signalingState: "stable", currentLocalDescription: currentOffer,
        currentRemoteDescription: { type: "answer", sdp: previous }, pendingLocalDescription: null });
    });
    peer.setRemoteDescription.mockClear();
    const client = (call as unknown as { client: { callEventHandler?: { calls: Map<string, MatrixCall> } } }).client;
    client.callEventHandler = { calls: new Map([[call.callId, call]]) };
    const first = call.onNegotiateReceived(event(call, "answer", previous));
    const next = call.onNegotiateReceived(peerCameraOffer(call, peerAudio + video(40)));
    expect(peer.setRemoteDescription).toHaveBeenCalledTimes(1);
    if (state === "ended") Object.assign(call, { state: CallState.Ended });
    if (state === "stopped") client.callEventHandler = undefined;
    if (state === "replaced") client.callEventHandler = { calls: new Map([[call.callId, call]]) };
    native.resolve();
    await Promise.all([first, next]);
    expect(peer.setRemoteDescription).toHaveBeenCalledTimes(state === "active" ? 2 : 1);
    if (state === "active") expect(peer.setRemoteDescription.mock.calls[1][0].sdp).not.toContain("a=ssrc:40 ");
    expect(localCamera.direction).toBe("sendrecv");
  });

  it("requires the same active audio source and a successfully negotiated first camera", async () => {
    for (const previous of [peerAudio + video(55), peerAudio.replace("stream microphone", "old microphone") + receiveOnly]) {
      const { call, peer } = await sequential();
      peer.currentRemoteDescription.sdp = previous;
      const sdp = peerAudio + video(40);
      await call.onNegotiateReceived(peerCameraOffer(call, sdp));
      expect(peer.setRemoteDescription).toHaveBeenCalledExactlyOnceWith({ type: "offer", sdp });
    }
  });

  it.each([
    ["a remote hold", receiveOnly.replace("a=recvonly", "a=inactive"), ios, "m.usermedia", "sendonly", video(40)],
    ["a rejected MID", receiveOnly.replace("m=video 9 ", "m=video 0 "), ios, "m.usermedia", "sendonly", video(40)],
    ["a known remote source", receiveOnly + "a=ssrc:40 cname:previous\r\n", ios, "m.usermedia", "sendonly", video(40)],
    ["a different engine", receiveOnly, "Chromium", "m.usermedia", "sendonly", video(40)],
    ["screenshare", receiveOnly, ios, "m.screenshare", "sendonly", video(40)],
    ["an already receiving transceiver", receiveOnly, ios, "m.usermedia", "sendrecv", video(40)],
    ["a different remote stream", receiveOnly, ios, "m.usermedia", "sendonly", video(40).replace("msid:stream ", "msid:other ")],
    ["a different MID", receiveOnly, ios, "m.usermedia", "sendonly", video(40).replace("a=mid:1", "a=mid:2")],
  ])("passes through %s", async (_label, previous, ua, purpose, direction, next) => {
    const { call, peer, localCamera } = await sequential(previous, ua);
    localCamera.currentDirection = direction;
    const sdp = peerAudio + next;
    await call.onNegotiateReceived(peerCameraOffer(call, sdp, purpose));
    expect(peer.setRemoteDescription).toHaveBeenCalledExactlyOnceWith({ type: "offer", sdp });
  });
});
