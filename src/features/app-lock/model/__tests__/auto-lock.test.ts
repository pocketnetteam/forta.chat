// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({
  minutes: 1,
  /** What Android says; null: a browser, which knows nothing. */
  away: null as null | number,
  uncovered: 0,
  isNative: false,
  isAndroid: false,
}));

vi.mock("@/shared/lib/app-lock/lock-platform", () => ({
  lockPlatform: { away: async () => h.away, uncover: async () => { h.uncovered++; } },
}));
vi.mock("@/shared/lib/app-lock/lock-settings", () => ({
  readLockSettings: () => ({ autoLockMinutes: h.minutes, lockedNotifications: "hidden" }),
}));
vi.mock("@/shared/lib/platform", () => ({
  get isNative() { return h.isNative; },
  get isAndroid() { return h.isAndroid; },
}));
vi.mock("@capacitor/app", () => ({ App: { addListener: async () => ({ remove: async () => undefined }) } }));

import { startAutoLock } from "../auto-lock";

const MINUTE = 60_000;
let locked: boolean;
let busy: boolean;
let locks: number;
let absences: number[];
let stop: () => void;

const setHidden = async (hidden: boolean): Promise<void> => {
  Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
};
const isCovered = (): boolean => document.documentElement.classList.contains("app-covered");
const begin = (): void => {
  stop = startAutoLock({
    lock: () => { locked = true; locks++; },
    isLocked: () => locked,
    onAbsence: (ms) => { absences.push(ms); },
    isBusy: () => busy,
  });
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  vi.stubGlobal("requestAnimationFrame", (draw: () => void) => setTimeout(draw, 16));
  Object.assign(h, { minutes: 1, away: null, uncovered: 0, isNative: false, isAndroid: false });
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
  [locked, busy, locks, absences] = [false, false, 0, []];
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("locking after leaving the app", () => {
  it("does nothing on a short trip, and locks once the chosen time is over, also when nobody comes back", async () => {
    begin();
    await setHidden(true);
    expect(isCovered()).toBe(true);
    await vi.advanceTimersByTimeAsync(59_000);
    await setHidden(false);
    expect([locked, isCovered()]).toEqual([false, false]);

    await setHidden(true);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(locked).toBe(true);
    await setHidden(false);
    expect([locks, isCovered()]).toEqual([1, false]);
  });

  it("locks on the way back when the timers were asleep", async () => {
    begin();
    await setHidden(true);
    vi.setSystemTime(Date.now() + 5 * MINUTE); // the phone slept, no timer ran
    await setHidden(false);
    expect(locked).toBe(true);
  });

  it("locks at once when that is chosen", async () => {
    h.minutes = 0;
    begin();
    expect(locked).toBe(false);
    await setHidden(true);
    expect(locked).toBe(true);
  });

  it("says how long nobody was there when that is not enough to lock", async () => {
    h.minutes = 60;
    begin();
    await setHidden(true);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    absences = [];
    await setHidden(false);
    expect([locked, absences]).toEqual([false, [3 * MINUTE]]);
  });

  it("means the present absence by that, where Android names the longest since the last unlock", async () => {
    Object.assign(h, { minutes: 60, isNative: true, isAndroid: true, away: 0 });
    begin();
    h.away = 3 * MINUTE;
    await setHidden(true);
    await vi.advanceTimersByTimeAsync(5_000);
    absences = [];
    await setHidden(false);
    expect(absences).toEqual([5_000]);
    // Its own camera: no absence, however long the page was out of sight.
    h.away = 0;
    absences = [];
    await setHidden(true);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await setHidden(false);
    expect(absences).toEqual([]);
  });

  it("goes by the clock of the phone, not by the one that can be set", async () => {
    h.away = 0;
    begin();
    await setHidden(true);
    vi.setSystemTime(Date.now() - 60 * MINUTE);
    h.away = 3 * MINUTE;
    await setHidden(false);
    expect(locked).toBe(true);
  });

  it("does not take the camera of its own or the screen of a call for leaving", async () => {
    Object.assign(h, { minutes: 0, away: 0 });
    begin();
    await setHidden(true);
    await vi.advanceTimersByTimeAsync(40_000);
    await setHidden(false);
    expect(locked).toBe(false);
    // Home was pressed from there and the app stayed away.
    await setHidden(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(locked).toBe(false);
    h.away = 121_000;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(locked).toBe(true);
  });

  it("asks Android also when the page has not heard that it was left", async () => {
    Object.assign(h, { isNative: true, isAndroid: true, away: 0 });
    begin();
    h.away = 2 * MINUTE; // the page was frozen before it was told
    await setHidden(false);
    expect(locked).toBe(true);
  });

  it("gives the message field the focus back after a short trip, not behind the lock", async () => {
    document.body.innerHTML = "<textarea></textarea>";
    const field = document.querySelector("textarea")!;
    begin();
    for (const [minutes, hasFocus] of [[0.5, true], [2, false]] as const) {
      field.focus();
      await setHidden(true);
      field.blur(); // as a browser does with what has become invisible
      await vi.advanceTimersByTimeAsync(minutes * MINUTE);
      await setHidden(false);
      expect(document.activeElement === field).toBe(hasFocus);
    }
  });

  it("leaves covering to the native view on Android", async () => {
    Object.assign(h, { isNative: true, isAndroid: true });
    begin();
    await setHidden(true);
    expect(isCovered()).toBe(false);
  });

  it("takes the native cover off only after it has decided", async () => {
    begin();
    await vi.advanceTimersByTimeAsync(50);
    const before = h.uncovered;
    await setHidden(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(h.uncovered).toBe(before);
    h.away = 2 * MINUTE;
    await setHidden(false);
    // Locked, but the page as it looks now is not on the screen yet.
    expect([locked, h.uncovered]).toEqual([true, before]);
    await vi.advanceTimersByTimeAsync(32);
    expect(h.uncovered).toBe(before + 1);
  });
});

describe("locking a computer nobody touches", () => {
  it("waits at least five minutes, and for as long as somebody moves the mouse", async () => {
    begin();
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    window.dispatchEvent(new Event("pointermove"));
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(locked).toBe(false);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(locked).toBe(true);
  });

  it("follows a longer choice, and never interrupts a call or a video", async () => {
    h.minutes = 60;
    begin();
    await vi.advanceTimersByTimeAsync(59 * MINUTE);
    expect(locked).toBe(false);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(locked).toBe(true);

    locked = false;
    h.minutes = 1;
    busy = true;
    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    expect(locked).toBe(false);
  });

  it("leaves phones alone: their screen goes off by itself", async () => {
    h.isNative = true;
    begin();
    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    expect(locked).toBe(false);
  });

  it("stops with the PIN", async () => {
    begin();
    stop();
    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    await setHidden(true);
    await setHidden(false);
    expect([locked, isCovered()]).toEqual([false, false]);
  });
});
