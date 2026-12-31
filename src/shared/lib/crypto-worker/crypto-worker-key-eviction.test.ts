// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";

import { makeUser, type TestUser } from "@/entities/matrix/model/__tests__/pcrypto-harness";
import type { FocusRequest, WorkerRequest, WorkerResponse } from "./crypto.worker";

/**
 * Behavioural tests for the crypto worker's derived-key cache, driving the
 * real worker module through `self.onmessage` with real secp256k1 keys.
 *
 * 1. Per-account cache: the cache key used to be `block|userIds` — no myId.
 *    After a logout / account switch in the same tab (no reload), the second
 *    account received the FIRST account's key map ({peer: K} instead of
 *    {us: K}) and failed every decrypt with `emptykey`, forever.
 * 2. Decrypt failures evict the entry (schema v19 aeskeys incident): a wrong
 *    cached key must not fail every retry identically.
 */

/** Omit that distributes over the request union. */
type RequestBody = WorkerRequest extends infer R ? (R extends WorkerRequest ? Omit<R, "id"> : never) : never;

type Handler = (e: MessageEvent<WorkerRequest | FocusRequest>) => Promise<void>;

let handler: Handler;
const posted: WorkerResponse[] = [];
let nextId = 1;

beforeAll(async () => {
  vi.spyOn(self, "postMessage").mockImplementation(((msg: WorkerResponse) => {
    posted.push(msg);
  }) as typeof self.postMessage);
  await import("./crypto.worker");
  handler = self.onmessage as unknown as Handler;
});

beforeEach(() => {
  posted.length = 0;
});

async function call(msg: RequestBody): Promise<WorkerResponse> {
  const id = nextId++;
  await handler({ data: { ...msg, id } as WorkerRequest } as MessageEvent<WorkerRequest>);
  const res = posted.find((p) => p.id === id);
  if (!res) throw new Error("no response for " + id);
  return res;
}

const hex = (u: TestUser) => u.privates.map((p) => p.toString("hex"));
const pub = (u: TestUser) => ({ id: u.id, keys: u.publics });

describe("crypto.worker key cache", () => {
  it("serves each account its own derived keys for the same users + block", async () => {
    const alice = makeUser("aaaa11", 1);
    const bob = makeUser("bbbb22", 2);
    const users = [pub(alice), pub(bob)];
    const block = 777;

    // Account A encrypts to B — this fills the cache for (users, block).
    const enc = await call({
      type: "encrypt", users, myId: alice.id, privateKeys: hex(alice),
      targetUserId: bob.id, text: "hi bob", time: 0, block,
    });
    expect(enc.error).toBeUndefined();

    // Same worker, now account B (logout + login without reload).
    const dec = await call({
      type: "decrypt", room: "!a:s", users, myId: bob.id, privateKeys: hex(bob),
      targetUserId: alice.id, encData: enc.result as { encrypted: string; nonce: string },
      time: 0, block,
    });
    expect(dec.error).toBeUndefined();
    expect(dec.result).toBe("hi bob");
  });

  it("re-derives after a peer re-publishes keys under the same id", async () => {
    const alice = makeUser("aaaa33", 1);
    const bobOld = makeUser("bbbb44", 2);
    const bobNew = makeUser("bbbb44", 2);
    const block = 778;

    const warm = await call({
      type: "encrypt", users: [pub(alice), pub(bobOld)], myId: alice.id, privateKeys: hex(alice),
      targetUserId: bobOld.id, text: "old", time: 0, block,
    });
    expect(warm.error).toBeUndefined();

    const enc = await call({
      type: "encrypt", users: [pub(alice), pub(bobNew)], myId: alice.id, privateKeys: hex(alice),
      targetUserId: bobNew.id, text: "new keys", time: 0, block,
    });
    const dec = await call({
      type: "decrypt", room: "!a:s", users: [pub(alice), pub(bobNew)], myId: bobNew.id, privateKeys: hex(bobNew),
      targetUserId: alice.id, encData: enc.result as { encrypted: string; nonce: string }, time: 0, block,
    });
    expect(dec.result).toBe("new keys");
  });

  it("reports a decrypt failure (and evicts) instead of resolving", async () => {
    const alice = makeUser("aaaa55", 1);
    const bob = makeUser("bbbb66", 2);
    const users = [pub(alice), pub(bob)];

    const res = await call({
      type: "decrypt", room: "!a:s", users, myId: bob.id, privateKeys: hex(bob), targetUserId: alice.id,
      encData: { encrypted: Buffer.alloc(32, 1).toString("base64"), nonce: Buffer.alloc(32, 2).toString("base64") },
      time: 0, block: 779,
    });
    expect(res.error).toMatch(/verification/i);
  });
});

describe("crypto.worker AES-SIV", () => {
  it("stays readable for miscreant's own SIV in both directions, for any text length", async () => {
    // The main-thread fallback and every other client use the library as it is.
    const { SharedKeys } = await import("./shared-keys");
    const miscreant = await import("miscreant");
    const alice = makeUser("aaaa77", 1);
    const bob = makeUser("bbbb88", 2);
    const users = [pub(alice), pub(bob)];
    const block = 781;
    const key = (await new SharedKeys(users, bob.id, hex(bob), block).keyFor(alice.id))!;
    const request = { users, block, time: 0 } as const;
    for (const length of [0, 1, 15, 16, 17, 31, 32, 33, 500]) {
      const text = "я1".repeat(length).slice(0, length);
      const sent = (await call({
        ...request, type: "encrypt", myId: alice.id, privateKeys: hex(alice), targetUserId: bob.id, text,
      })).result as { encrypted: string; nonce: string };
      const siv = await miscreant.SIV.importKey(key, "AES-SIV");
      const opened = await siv.open(
        Uint8Array.from(Buffer.from(sent.encrypted, "base64")),
        Uint8Array.from(Buffer.from(sent.nonce, "base64")) as unknown as Uint8Array[]);
      expect(new TextDecoder().decode(opened)).toBe(text);

      const nonce = crypto.getRandomValues(new Uint8Array(32));
      const sealed = await siv.seal(new TextEncoder().encode(text), nonce as unknown as Uint8Array[]);
      const received = await call({
        ...request, type: "decrypt", room: "!a:s", myId: alice.id, privateKeys: hex(alice), targetUserId: bob.id,
        encData: { encrypted: Buffer.from(sealed).toString("base64"), nonce: Buffer.from(nonce).toString("base64") },
      });
      expect(received.error).toBeUndefined();
      expect(received.result).toBe(text);
    }
  });
});

describe("crypto.worker order of answers", () => {
  type Encryption = Omit<Extract<RequestBody, { type: "encrypt" }>, "type" | "text" | "block">;
  const pageOf = (base: Encryption, blocks: number[], room = "!a:s") =>
    Promise.all(blocks.map(async (block) => ({
      ...base, type: "decrypt" as const, room, block,
      encData: (await call({ ...base, type: "encrypt", text: "m" + block, block })).result as { encrypted: string; nonce: string },
    })));
  const send = (msg: RequestBody, id: number) =>
    handler({ data: { ...msg, id } as WorkerRequest } as MessageEvent<WorkerRequest>);
  const look = (room: string | null) => handler({ data: { type: "focus", room } } as MessageEvent<FocusRequest>);

  it("reads the chat on screen before the other chats, also when it is opened later", async () => {
    const alice = makeUser("aaaa14", 1);
    const bob = makeUser("bbbb15", 2);
    const base = {
      users: [pub(alice), pub(bob)], myId: alice.id, privateKeys: hex(alice), targetUserId: bob.id, time: 0,
    };
    const others = await pageOf(base, [821, 822, 823], "!a:s");
    const opened = await pageOf(base, [824, 825], "!b:s");
    posted.length = 0;

    const answers = [...others, ...opened].map((msg, i) => send(msg, 9201 + i));
    // The first one is under way already.
    void look("!b:s");
    await answers[4];
    expect(posted.map((p) => p.id)).toEqual([9201, 9204, 9205]);
    void look(null);
    await Promise.all(answers);
    expect(posted.map((p) => p.id)).toEqual([9201, 9204, 9205, 9202, 9203]);
    expect(posted.map((p) => p.result)).toEqual(["m821", "m824", "m825", "m822", "m823"]);
  });

  it("answers a page newest first, one by one, and lets a message being sent go ahead", async () => {
    const alice = makeUser("aaaa99", 1);
    const bob = makeUser("bbbb00", 2);
    const users = [pub(alice), pub(bob)];
    const base = { users, myId: alice.id, privateKeys: hex(alice), targetUserId: bob.id, time: 0 };
    const page = await pageOf(base, [801, 802, 803, 804]);
    posted.length = 0;

    const answers = page.map((msg, i) => send(msg, 9001 + i));
    answers.push(send({ ...base, type: "encrypt", text: "new", block: 805 }, 9100));
    await answers[0];
    expect(posted.map((p) => p.id)).toEqual([9001]);
    await Promise.all(answers);
    expect(posted.map((p) => p.id)).toEqual([9001, 9100, 9002, 9003, 9004]);
    expect(posted.filter((p) => p.id !== 9100).map((p) => p.result)).toEqual(["m801", "m802", "m803", "m804"]);
  });

  it("goes on after a request that fails", async () => {
    const alice = makeUser("aaaa12", 1);
    const bob = makeUser("bbbb13", 2);
    const users = [pub(alice), pub(bob)];
    const base = { users, myId: alice.id, privateKeys: hex(alice), time: 0, block: 811 };
    const [bad, good] = await Promise.all([
      call({ ...base, type: "encrypt", targetUserId: "nobody", text: "x" }),
      call({ ...base, type: "encrypt", targetUserId: bob.id, text: "x" }),
    ]);
    expect(bad.error).toBe("emptykey");
    expect(good.error).toBeUndefined();
  });
});

describe("crypto.worker eviction wiring", () => {
  it("evicts with the same (users, myId, block) key it caches under", async () => {
    const { readFileSync } = await import("fs");
    const { resolve } = await import("path");
    const source = readFileSync(resolve(__dirname, "./crypto.worker.ts"), "utf-8");
    expect(source).toMatch(/const cacheKey = cacheKeyFor\(users, myId, block\)/);
    expect(source).toMatch(/keyCache\.delete\(cacheKeyFor\(users, myId, block\)\)/);
    expect(source).toMatch(/catch \(decryptErr\) \{[\s\S]*evictCachedKeys\(msg\.users, msg\.myId, msg\.block\);[\s\S]*throw decryptErr/);
  });
});
