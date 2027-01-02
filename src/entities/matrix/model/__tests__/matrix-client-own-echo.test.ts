import { beforeEach, describe, expect, it, vi } from "vitest";
import { MatrixClientService } from "../matrix-client";

/** The SDK merges the server's copy of an event sent from here with its own, and tells so only by "event". */
describe("matrix-client onOwnEcho", () => {
  const ME = "@me:test.invalid";
  const onOwnEcho = vi.fn();
  /** What the timeline has under the ID of the event. */
  let inTimeline: unknown;
  let emit: (event: unknown) => void;
  const service = () => {
    const created = new MatrixClientService("test.invalid");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (created as any).client = {
      credentials: { userId: ME },
      on: (name: string, listener: typeof emit) => { if (name === "event") emit = listener; },
      getRoom: () => ({ findEventById: () => inTimeline }),
    };
    created.setHandlers({ onOwnEcho });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (created as any).initEvents();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (created as any).chatsReady = true;
    return created;
  };
  const event = (extra: Record<string, unknown> = {}) => ({ event: { event_id: "$sent", room_id: "!r:s", sender: ME, ...extra } });

  beforeEach(() => {
    onOwnEcho.mockReset();
    inTimeline = { status: "sent" };
  });

  it("gets the server's copy of an event sent from here", () => {
    service();
    const copy = event();
    emit(copy);
    expect(onOwnEcho).toHaveBeenCalledExactlyOnceWith(copy, "!r:s");
  });

  it.each<[string, Record<string, unknown>]>([
    ["somebody else's event", { sender: "@peer:test.invalid" }],
    ["a state event", { state_key: "" }],
    ["account data, which has no room", { room_id: undefined }],
  ])("does not get %s", (_name, extra) => {
    service();
    emit(event(extra));
    expect(onOwnEcho).not.toHaveBeenCalled();
  });

  it("does not get an event that comes with the timeline, or before the chats are there", () => {
    const client = service();
    emit(inTimeline = event());
    inTimeline = undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (client as any).chatsReady = false;
    emit(event());
    expect(onOwnEcho).not.toHaveBeenCalled();
  });
});
