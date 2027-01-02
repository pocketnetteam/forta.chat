import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/** The module keeps who has the line: a new one for each test. */
const fresh = async () => {
  vi.resetModules();
  return import("../open-chat-line");
};

const A = "!a:s";
const B = "!b:s";

describe("the line belongs to the open chat", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("media of the chat before stops when the open one asks for messages or media", async () => {
    const { claimLineForMedia, loadMessagesFirst } = await fresh();
    const first = claimLineForMedia(A);
    expect(claimLineForMedia(A)).toBe(first);
    void loadMessagesFirst(A, Promise.resolve());
    expect(first.aborted).toBe(false);

    const second = claimLineForMedia(B);
    expect(first.aborted).toBe(true);
    expect(second.aborted).toBe(false);
    void loadMessagesFirst(A, Promise.resolve());
    expect(second.aborted).toBe(true);
    expect(claimLineForMedia(A).aborted).toBe(false); // opened again: loads again
  });

  it("media waits for the messages, whether they come or fail", async () => {
    const { afterMessages, loadMessagesFirst } = await fresh();
    await afterMessages(); // nothing to wait for
    for (const settle of ["resolve", "reject"] as const) {
      const page = Promise.withResolvers<string>();
      const request = loadMessagesFirst(A, page.promise);
      request.catch(() => {});
      const turn = vi.fn();
      void afterMessages().then(turn);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(turn).not.toHaveBeenCalled();
      page[settle]("page");
      await vi.advanceTimersByTimeAsync(0);
      expect(turn).toHaveBeenCalledOnce();
    }
  });

  it("media waits for the page asked for last, and not for ever", async () => {
    const { afterMessages, loadMessagesFirst, MESSAGES_FIRST_MS } = await fresh();
    void loadMessagesFirst(A, new Promise(() => {}));
    const turn = vi.fn();
    void afterMessages().then(turn);
    await vi.advanceTimersByTimeAsync(MESSAGES_FIRST_MS - 1_000);
    void loadMessagesFirst(B, new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(turn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MESSAGES_FIRST_MS);
    expect(turn).toHaveBeenCalledOnce();
  });
});
