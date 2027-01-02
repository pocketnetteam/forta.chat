// @vitest-environment happy-dom
/** A Bastywin pairing code ends where the text is decrypted: neither the result,
 *  which every list, preview, quote and search takes, nor the plaintext cache on
 *  the disk has it. Real Pcrypto on both sides. */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { FakeRoomState, installBitcoinEcc, makeParticipant, makeUser, roomOf } from "./pcrypto-harness";

vi.mock("@/shared/lib/crypto-worker/bridge", () => ({
  isCryptoWorkerSupported: () => false, isWorkerInfraError: () => false,
  workerDecrypt: vi.fn(), workerEncrypt: vi.fn(), workerDecryptFile: vi.fn(), terminateCryptoWorker: vi.fn(),
}));
const stores: Array<Map<string, unknown>> = [];
vi.mock("@/shared/lib/matrix/chat-storage", async () => {
  const { createMemoryChatStorage } = await import("./memory-chat-storage");
  return { createChatStorage: async () => { const s = createMemoryChatStorage(); stores.push(s.store); return s; } };
});

const CODE = "Ab3_-fGh1jKlMnOpQrStUw";
beforeAll(() => installBitcoinEcc());

describe("a pairing code in the encrypted chat", () => {
  it("reaches the computer encrypted and is gone from what Forta reads back", async () => {
    const phone = makeUser("aaaa01", 10);
    const computer = makeUser("bbbb02", 20);
    const state = new FakeRoomState();
    state.join(phone.id, 1000);
    state.join(computer.id, 1001);
    const everyone = [phone, computer];
    const p = await roomOf(await makeParticipant({ user: phone, everyone, state, tetatet: true }));
    const c = await roomOf(await makeParticipant({ user: computer, everyone, state, tetatet: true }));

    const content = await p.encryptEvent(`bastywin-pair:v1:${CODE}`);
    expect(JSON.stringify(content)).not.toContain(CODE);
    expect(content.msgtype).toBe("m.encrypted");
    const event = { event_id: "$1", sender: `@${phone.id}:server`, origin_server_ts: 2000, content };

    for (const room of [c, p]) expect(await room.decryptEvent(event)).toEqual({ body: "bastywin-pair:v1:", msgtype: "m.text" });
    // The second read comes from the cache.
    expect((await p.decryptEvent(event)).body).toBe("bastywin-pair:v1:");
    const cached = JSON.stringify(stores.map((s) => [...s.entries()]));
    expect(cached).toContain("bastywin-pair:v1:");
    expect(cached).not.toContain(CODE);
  });

  it("leaves ordinary texts as they are", async () => {
    const [a, b] = [makeUser("aaaa01", 10), makeUser("bbbb02", 20)];
    const state = new FakeRoomState();
    state.join(a.id, 1000);
    state.join(b.id, 1001);
    const room = await roomOf(await makeParticipant({ user: a, everyone: [a, b], state, tetatet: true }));
    const content = await room.encryptEvent("Привет, bastywin-pair is a word");
    expect((await room.decryptEvent({ event_id: "$2", sender: `@${a.id}:server`, origin_server_ts: 2000, content })).body)
      .toBe("Привет, bastywin-pair is a word");
  });
});
