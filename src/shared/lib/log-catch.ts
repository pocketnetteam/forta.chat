/**
 * Rejection handler for fire-and-forget work whose failure the caller may
 * ignore but must not hide: `promise.catch(logCatch("[Module] what"))`.
 *
 * Logs a module-prefixed warning (`[Module] what failed: <error>`) and
 * resolves the chain to `undefined`, exactly like `.catch(() => {})` — only
 * the log is new. A bare `.catch(() => {})` once hid a SchemaError that kept
 * the boot-time upload recovery from ever running.
 *
 * Where silence is intended (a best-effort cache write on a hot path, a call
 * that never throws), keep `.catch(() => { /* why *\/ })` with the reason.
 */
export function logCatch(context: string): (error: unknown) => void {
  return (error: unknown) => {
    console.warn(`${context} failed:`, error);
  };
}
