import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginOpenTrace, openShown, openSpan, openStep, OPEN_TRACE_TAIL_MS } from "./open-trace";

const ROOM = "!a:s";

describe("[open] lines", () => {
  let lines: string[];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    vi.advanceTimersByTime(10_000);
    lines = [];
    vi.spyOn(console, "info").mockImplementation((line: string) => { lines.push(line); });
  });
  afterEach(() => {
    beginOpenTrace(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const wait = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

  it("tells what a cold opening waited for, each with its start and length", async () => {
    beginOpenTrace(ROOM, { sdkEvents: 4, members: 2 });
    vi.advanceTimersByTime(120);
    openStep(ROOM, "branch", "network");
    const page = openSpan(ROOM, "page", wait(400, [1, 2, 3]), (events) => events.length);
    await vi.advanceTimersByTimeAsync(400);
    expect(await page).toEqual([1, 2, 3]);
    vi.advanceTimersByTime(80);
    openShown(ROOM, () => 3);

    expect(lines).toEqual([
      "[open] !a:s shown after 600 ms, 3 messages; tapWait=0 sdkEvents=4 members=2 | branch=network 120 | page=3 120+400",
    ]);
  });

  it("counts from the tap, not from the moment a busy page got to it", () => {
    vi.stubGlobal("window", { event: { type: "click", timeStamp: performance.now() - 350 } });
    beginOpenTrace(ROOM);
    openShown(ROOM, () => 50);
    expect(lines[0]).toBe("[open] !a:s shown after 350 ms, 50 messages; tapWait=350");
  });

  it.each([
    ["another kind of event", { type: "message", timeStamp: 9_000 }],
    ["an event of long ago", { type: "click", timeStamp: 1 }],
  ])("does not take %s for the tap", (_name, event) => {
    vi.advanceTimersByTime(60_000);
    vi.stubGlobal("window", { event });
    beginOpenTrace(ROOM);
    openShown(ROOM, () => 0);
    expect(lines[0]).toContain("tapWait=0");
  });

  it("writes the work after the messages were shown as a second line", async () => {
    beginOpenTrace(ROOM);
    openShown(ROOM, () => 4);
    const store = openSpan(ROOM, "store", wait(90, undefined));
    await vi.advanceTimersByTimeAsync(90);
    await store;
    vi.advanceTimersByTime(OPEN_TRACE_TAIL_MS);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe("[open] !a:s last step done after 90 ms, 4 messages | store 0+90");
  });

  it("names a wait that has not ended when the second line is written", async () => {
    beginOpenTrace(ROOM);
    openShown(ROOM, () => 4);
    void openSpan(ROOM, "page", wait(20_000, undefined));
    vi.advanceTimersByTime(OPEN_TRACE_TAIL_MS);
    expect(lines[1]).toBe("[open] !a:s last step done after 0 ms, 4 messages | page 0+?");
  });

  it("leaves other rooms out, and a wait that ends after the user moved on", async () => {
    beginOpenTrace(ROOM);
    openStep("!b:s", "peek");
    void openSpan("!b:s", "keys", wait(10, undefined));
    const old = openSpan(ROOM, "page", wait(500, undefined));
    beginOpenTrace("!c:s");
    await vi.advanceTimersByTimeAsync(500);
    await old;
    openShown("!c:s", () => 1);
    expect(lines).toEqual([
      "[open] !a:s left after 0 ms, no messages shown; tapWait=0 | page 0+?",
      "[open] !c:s shown after 500 ms, 1 messages; tapWait=0",
    ]);
  });

  it("hands an error on and notes it", async () => {
    beginOpenTrace(ROOM);
    await expect(openSpan(ROOM, "page", Promise.reject(new Error("offline")))).rejects.toThrow("offline");
    openShown(ROOM, () => 0);
    expect(lines[0]).toContain("| page=failed 0+0");
  });
});
