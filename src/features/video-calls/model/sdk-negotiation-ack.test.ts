import { afterEach, describe, expect, it, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk-bastyon/lib/client";
import { MatrixEvent } from "matrix-js-sdk-bastyon/lib/models/event";
import { CallDirection, CallEvent, CallState, MatrixCall } from "matrix-js-sdk-bastyon/lib/webrtc/call";

afterEach(() => vi.unstubAllGlobals());

const roomId = "!room:local";
const sender = "@peer:local";

function envelope(call: MatrixCall, type: string, change: { room?: string; sender?: string; party?: string; version?: number; roomless?: boolean; content?: Record<string, unknown> } = {}) {
  return new MatrixEvent({
    room_id: change.roomless ? undefined : (change.room ?? roomId), sender: change.sender ?? sender,
    content: { call_id: call.callId, version: change.version ?? 1, party_id: change.party ?? "device-a",
      description: { type, sdp: "v=0\r\n" }, ...change.content },
  });
}

function setup(state: CallState, options: { version?: number; device?: string; session?: string } = {}) {
  vi.stubGlobal("RTCRtpReceiver", {});
  vi.stubGlobal("RTCRtpSender", {});
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<void>();
  const client = {
    deviceId: "test",
    isFallbackICEServerAllowed: () => false,
    getRoom: () => ({ getMember: () => null }),
    callEventHandler: { calls: new Map() },
    sendEvent: vi.fn().mockImplementationOnce(() => { started.resolve(); return response.promise; })
      .mockResolvedValue({ event_id: "$event" }),
  } as unknown as MatrixClient;
  const call = new MatrixCall({ client, roomId, opponentDeviceId: options.device, opponentSessionId: options.session, groupCallId: options.device ? "group" : undefined });
  const errors: string[] = [];
  call.on(CallEvent.Error, error => errors.push(error.code));
  const offer = { type: "offer", sdp: "v=0\r\n" };
  const peer = {
    signalingState: "stable", localDescription: { toJSON: () => offer }, iceGatheringState: "complete",
    createOffer: async () => ({ ...offer }),
    createAnswer: async () => ({ type: "answer", sdp: "v=0\r\n" }),
    setLocalDescription: async (sdp: { type: string; sdp: string }) => {
      peer.localDescription = { toJSON: () => sdp };
      peer.signalingState = sdp.type === "offer" ? "have-local-offer" : "stable";
    },
    setRemoteDescription: vi.fn(async (sdp: { type: string }) => { peer.signalingState = sdp.type === "offer" ? "have-remote-offer" : "stable"; }),
    getTransceivers: () => [], getStats: async () => new Map(), close: vi.fn(),
  };
  call.peerConn = peer as unknown as RTCPeerConnection;
  const negotiation = call as unknown as { state: CallState; chooseOpponent(event: MatrixEvent): void; wrappedGotLocalOffer(): Promise<void> };
  negotiation.state = state;
  negotiation.chooseOpponent(envelope(call, "answer", { version: options.version }));
  return { client, call, negotiation, started: started.promise, response, peer, errors };
}

describe("MatrixCall room offer delivery acknowledgement", () => {
  it("keeps an established call when the peer applied its offer before the HTTP request failed", async () => {
    const { call, negotiation, started, response, peer, errors } = setup(CallState.Connected);
    const sending = negotiation.wrappedGotLocalOffer();
    await started;
    await call.onNegotiateReceived(envelope(call, "answer"));
    expect(peer.signalingState).toBe("stable");
    response.reject(new Error("response lost"));
    await sending;
    expect(call.state).toBe(CallState.Connected);
    expect(errors).toEqual([]);
    expect(peer.close).not.toHaveBeenCalled();
  });

  it("accepts a second peer offer after its answer while the first PUT still awaits its receipt", async () => {
    const { call, negotiation, started, response, peer, errors } = setup(CallState.Connected);
    const sending = negotiation.wrappedGotLocalOffer();
    await started;
    for (const type of ["answer", "offer"]) {
      await call.onNegotiateReceived(envelope(call, type));
    }
    response.resolve();
    await sending;
    expect(peer.setRemoteDescription).toHaveBeenCalledTimes(2);
    expect(errors).toEqual([]);
  });

  it.each([{ sender: "@other:local" }, { room: "!other:local" }, { party: "other-device" }, { roomless: true }])(
    "requires the selected peer, party and room before accepting SDP", async change => {
      const { call, negotiation, started, response, peer, errors } = setup(CallState.Connected);
      const sending = negotiation.wrappedGotLocalOffer();
      await started;
      await call.onNegotiateReceived(envelope(call, "answer", change));
      expect(peer.setRemoteDescription).not.toHaveBeenCalled();
      response.reject(new Error("not delivered"));
      await sending;
      expect(errors).toEqual(["signalling_timeout"]);
    },
  );

  it("accepts a legacy peer without a party id", async () => {
    const { call, negotiation, started, response, errors } = setup(CallState.Connected, { version: 0 });
    const sending = negotiation.wrappedGotLocalOffer();
    await started;
    await call.onNegotiateReceived(envelope(call, "answer", { version: 0, content: { party_id: undefined } }));
    response.reject(new Error("lost receipt"));
    await sending;
    expect(errors).toEqual([]);
  });

  it.each([
    ["dev", "session-a", 1], ["another-device", "session-a", 0], ["dev", "another-session", 0],
  ] as const)("checks the addressed device and session for a roomless group event", async (device, session, expected) => {
    const { call, peer } = setup(CallState.Connected, { device: "dev", session: "session-a" });
    await call.onNegotiateReceived(envelope(call, "answer", {
      roomless: true, content: { device_id: device, sender_session_id: session, conf_id: "group" },
    }));
    expect(peer.setRemoteDescription).toHaveBeenCalledTimes(expected);
  });

  it("does not reuse acknowledgement of an earlier local negotiation", async () => {
    const { call, client, negotiation, started, response, errors } = setup(CallState.Connected);
    const first = negotiation.wrappedGotLocalOffer();
    await started;
    await call.onNegotiateReceived(envelope(call, "answer"));
    response.resolve();
    await first;
    vi.mocked(client.sendEvent).mockRejectedValueOnce(new Error("second offer not delivered"));
    await negotiation.wrappedGotLocalOffer();
    expect(call.state).toBe(CallState.Ended);
    expect(errors).toEqual(["signalling_timeout"]);
  });

  it.each([true, false])("follows the delivery result of the polite peer's glare answer (%s)", async delivered => {
    const { call, client, negotiation, started, response, peer, errors } = setup(CallState.Connected);
    call.direction = CallDirection.Inbound;
    const sending = negotiation.wrappedGotLocalOffer();
    await started;
    const reply = Promise.withResolvers<{ event_id: string }>();
    vi.mocked(client.sendEvent).mockImplementationOnce(() => reply.promise);
    const answering = call.onNegotiateReceived(envelope(call, "offer"));
    await vi.waitFor(() => expect(client.sendEvent).toHaveBeenCalledTimes(2));
    expect(peer.localDescription.toJSON().type).toBe("answer");
    response.reject(new Error("superseded offer"));
    if (delivered) reply.resolve({ event_id: "$answer" });
    else reply.reject(new Error("answer not delivered"));
    await Promise.all([answering, sending]);
    expect(call.state).toBe(delivered ? CallState.Connected : CallState.Ended);
    expect(errors).toEqual(delivered ? [] : ["signalling_timeout"]);
  });

  it("ignores an answer and the pending PUT rejection after hangup", async () => {
    const { call, negotiation, started, response, peer, errors } = setup(CallState.Connected);
    const sending = negotiation.wrappedGotLocalOffer();
    await started;
    negotiation.state = CallState.Ended;
    await call.onNegotiateReceived(envelope(call, "answer"));
    response.reject(new Error("closed"));
    await sending;
    expect(peer.setRemoteDescription).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  });

  it.each([CallState.Connected, CallState.CreateOffer])("reports an undelivered offer in %s", async state => {
    const { call, negotiation, started, response, errors } = setup(state);
    const sending = negotiation.wrappedGotLocalOffer();
    await started;
    response.reject(new Error("could not send"));
    await sending;
    expect(call.state).toBe(CallState.Ended);
    expect(errors).toEqual([state === CallState.CreateOffer ? "send_invite" : "signalling_timeout"]);
  });
});
