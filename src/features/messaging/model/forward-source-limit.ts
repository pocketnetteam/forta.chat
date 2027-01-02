/** How long the originals of a forward (or the files shared from another app) may
 *  keep their chat waiting. Its next messages leave after them, in the order of the
 *  taps, so a dead network has to end the wait at some point. What has not arrived
 *  by then stays in the composer for another tap. */
export const FORWARD_SOURCE_LIMIT_MS = 5 * 60 * 1000;

/** Time to read an original that is on this device, once the others have used it up. */
const LOCAL_SOURCE_LIMIT_MS = 5_000;

/** One limit for everything a tap on Send has to fetch, not one per file. An
 *  original that arrives proves that the network works: the rest gets the full
 *  time again. */
export function createSourceLimit() {
  let endsAt = Date.now() + FORWARD_SOURCE_LIMIT_MS;
  return {
    /** For the next original. */
    remainingMs: (): number => Math.max(endsAt - Date.now(), LOCAL_SOURCE_LIMIT_MS),
    renew: (): void => { endsAt = Date.now() + FORWARD_SOURCE_LIMIT_MS; },
  };
}
