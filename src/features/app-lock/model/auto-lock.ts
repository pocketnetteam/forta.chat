/**
 * When the app locks by itself: some time after it was left, and on a computer
 * also when nobody has touched it for a while.
 */
import { lockPlatform } from "@/shared/lib/app-lock/lock-platform";
import { readLockSettings } from "@/shared/lib/app-lock/lock-settings";
import { isAndroid, isNative } from "@/shared/lib/platform";

const MINUTE = 60_000;
/** Reading a long chat without touching anything is not being away. */
const MIN_IDLE_MS = 5 * MINUTE;
const IDLE_CHECK_MS = 15_000;
const MIN_RECHECK_MS = 1_000;
/** Out of sight from leaving until it is known whether to lock, so that neither
 *  the overview of recent apps nor the first moment after coming back shows
 *  anything. Android puts a view of its own over the page instead. */
const COVERED_CLASS = "app-covered";

export interface AutoLockHost {
  lock(): void;
  isLocked(): boolean;
  /** Nobody was there for this long, which is not long enough to lock. */
  onAbsence(ms: number): void;
  /** A call or a video is going on in front of somebody who touches nothing. */
  isBusy(): boolean;
}

interface Moment { wall: number; page: number }
const moment = (): Moment => ({ wall: Date.now(), page: performance.now() });
/** The wall clock can be set back, the clock of the page may stop in standby. */
const since = (then: Moment): number => Math.max(Date.now() - then.wall, performance.now() - then.page);

/** Once what the page looks like now is on the screen: the picture from before
 *  must not show for a moment when the native view goes. */
const afterPaint = (then: () => void): void => void requestAnimationFrame(() => requestAnimationFrame(then));

export function startAutoLock(host: AutoLockHost): () => void {
  let left: Moment | null = null;
  let touched = moment();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let focused: Element | null = null;
  const limit = (): number => readLockSettings().autoLockMinutes * MINUTE;

  /** 0 is no absence: the screen of a call, or the camera that the app has opened.
   *  Android names the longest one since the last unlock, `thisTime` the present one. */
  const lockIfAwayFor = (ms: number, thisTime = ms): void => {
    if (stopped || host.isLocked() || ms <= 0) return;
    if (ms >= limit()) host.lock();
    else host.onAbsence(Math.min(ms, thisTime));
  };

  /** Android has a clock that nobody can set and that goes on while the page is frozen. */
  const awayFor = async (then: Moment): Promise<number> =>
    (await lockPlatform.away().catch(() => null)) ?? Math.max(1, since(then));

  const cover = (): void => {
    if (isAndroid) return;
    focused = document.activeElement;
    document.documentElement.classList.add(COVERED_CLASS);
  };

  const uncover = (): void => {
    afterPaint(() => void lockPlatform.uncover().catch(() => undefined));
    document.documentElement.classList.remove(COVERED_CLASS);
    // What is hidden loses the focus: the message goes on where it was left.
    if (!host.isLocked() && focused instanceof HTMLElement && focused.isConnected && focused !== document.activeElement) {
      focused.focus({ preventScroll: true });
    }
    focused = null;
  };

  /** Lock also if nobody comes back. Asked again after a while: Android may
   *  notice only after the page that the app was left. */
  const checkWhileAway = async (): Promise<void> => {
    const leaving = left;
    if (!leaving) return;
    const ms = await awayFor(leaving);
    if (stopped || left !== leaving) return;
    lockIfAwayFor(ms, since(leaving));
    if (!host.isLocked()) timer = setTimeout(() => void checkWhileAway(), Math.max(MIN_RECHECK_MS, limit() - ms));
  };

  const onLeave = (): void => {
    if (left) return;
    left = moment();
    cover();
    void checkWhileAway();
  };

  const onReturn = async (): Promise<void> => {
    clearTimeout(timer);
    const gone = left;
    left = null;
    touched = moment();
    // On Android also if the page has not heard that it was left.
    if (gone || isAndroid) lockIfAwayFor(await awayFor(gone ?? touched), gone ? since(gone) : 0);
    if (!left) uncover(); // not gone again meanwhile
  };

  const onVisibility = (): void => void (document.hidden ? onLeave() : onReturn());
  const onTouch = (): void => { touched = moment(); };
  const idleCheck = isNative ? undefined : setInterval(() => {
    if (document.hidden) return;
    if (host.isBusy()) touched = moment();
    else if (since(touched) >= MIN_IDLE_MS) lockIfAwayFor(since(touched));
  }, IDLE_CHECK_MS);

  const touches = ["pointerdown", "pointermove", "keydown", "wheel"] as const;
  document.addEventListener("visibilitychange", onVisibility);
  for (const type of touches) window.addEventListener(type, onTouch, { passive: true, capture: true });
  onVisibility();

  // Some phones keep the page "visible" when the app goes to the background.
  let nativeListener: { remove(): Promise<void> } | undefined;
  if (isNative) {
    void import("@capacitor/app")
      .then(({ App }) => App.addListener("appStateChange", ({ isActive }) => void (isActive ? onReturn() : onLeave())))
      .then((listener) => {
        if (stopped) void listener.remove();
        else nativeListener = listener;
      })
      .catch(() => console.warn("[app-lock] no app state events"));
  }

  return () => {
    stopped = true;
    clearTimeout(timer);
    clearInterval(idleCheck);
    document.removeEventListener("visibilitychange", onVisibility);
    for (const type of touches) window.removeEventListener(type, onTouch, { capture: true });
    void nativeListener?.remove();
    document.documentElement.classList.remove(COVERED_CLASS);
  };
}
