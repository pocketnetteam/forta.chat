/**
 * Android freezes a page it does not show, for hours if need be. Everything the
 * page waits for then ends at the moment it wakes up, and a timer that measured
 * the wait says nothing about the server. Timers of a page that is only hidden
 * come up to a minute late.
 */
const ASLEEP_MS = 90_000;

/** The timer due at `dueAt` could not fire: the app was asleep. */
export const overslept = (dueAt: number): boolean => Date.now() - dueAt > ASLEEP_MS;
