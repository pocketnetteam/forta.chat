import { describe, it, expect } from "vitest";
import { ROOMS_PER_PART, ReplyJoiner, splitReply, type StoreMessage } from "./sync-store-parts";

const saved = (join: number, invite: number) => {
  const rooms = (kind: string, count: number) => {
    const byId: Record<string, unknown> = {};
    for (let i = 0; i < count; i++) byId[`!${kind}${i}:s`] = { timeline: { events: [{ event_id: `$${kind}${i}` }] } };
    return byId;
  };
  return {
    command: "cmd_success", seq: 3,
    result: { nextBatch: "s1", accountData: [{ type: "m.direct" }], roomsData: { join: rooms("j", join), invite: rooms("i", invite), leave: {} } },
  };
};

/** What the page receives: structured clones, in the order they were sent. */
const receive = (messages: StoreMessage[]) => {
  const joiner = new ReplyJoiner();
  return messages.map((m) => structuredClone(m)).filter((m) => joiner.take(m));
};

describe("the saved account in parts", () => {
  it("arrives as the one reply it was, chats in the same order", () => {
    const reply = saved(2 * ROOMS_PER_PART, ROOMS_PER_PART / 2 + 1);
    const messages = splitReply(reply);
    expect(messages.map((m) => m.rooms?.length)).toEqual([ROOMS_PER_PART, ROOMS_PER_PART, ROOMS_PER_PART / 2 + 1, undefined]);

    const received = receive(messages);
    expect(received).toEqual([reply]);
    expect(Object.keys((received[0] as typeof reply).result.roomsData.join)).toEqual(Object.keys(reply.result.roomsData.join));
  });

  it("leaves the store's own copy as it is", () => {
    const reply = saved(ROOMS_PER_PART + 1, 0);
    splitReply(reply);
    expect(reply).toEqual(saved(ROOMS_PER_PART + 1, 0));
  });

  it.each<[string, StoreMessage]>([
    ["a small account", saved(3, 2)],
    ["no saved account", { command: "cmd_success", seq: 1, result: null }],
    ["a command without a result", { command: "cmd_success", seq: 2 }],
    ["an error", { command: "cmd_fail", seq: 4, result: undefined }],
  ])("sends %s as it is", (_what, reply) => {
    expect(splitReply(reply)).toEqual([reply]);
    expect(splitReply(reply)[0]).toBe(reply);
    expect(receive([reply])).toEqual([reply]);
  });

  it("does not mix one reply with the next", () => {
    const [first, second] = [saved(ROOMS_PER_PART + 1, 0), saved(ROOMS_PER_PART + 2, 1)];
    expect(receive([...splitReply(first), ...splitReply(second)])).toEqual([first, second]);
  });
});
