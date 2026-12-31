import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_PAUSE_MS, afterOpenChat, openChatFirst } from "./open-chat-first";

describe("an opened chat goes before the work that can wait", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** Whether the work that can wait may go on. */
  const waiting = () => {
    const state = { over: false };
    void afterOpenChat().then(() => { state.over = true; });
    return state;
  };
  const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

  it("nothing waits while no chat is opening", async () => {
    const pause = waiting();
    await pass();
    expect(pause.over).toBe(true);
  });

  it("the pause lasts until all work of the chat is done, also what was added meanwhile", async () => {
    let finishReading!: () => void;
    let finishStoring!: () => void;
    openChatFirst(new Promise<void>((resolve) => { finishReading = resolve; }));
    const pause = waiting();
    openChatFirst(new Promise<void>((resolve) => { finishStoring = resolve; }));
    finishReading();
    await pass();
    expect(pause.over).toBe(false);
    finishStoring();
    await pass();
    expect(pause.over).toBe(true);
  });

  it("ends when the work fails", async () => {
    openChatFirst(Promise.reject(new Error("no connection")));
    const pause = waiting();
    await pass();
    expect(pause.over).toBe(true);
  });

  it("has an end even if the work has none", async () => {
    openChatFirst(new Promise(() => {}));
    const pause = waiting();
    await pass(MAX_PAUSE_MS - 1);
    expect(pause.over).toBe(false);
    await pass(1);
    expect(pause.over).toBe(true);
  });
});
