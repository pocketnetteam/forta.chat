/** The camera sees one code many times a second, and still sees it when a screen about
 *  it is closed again. It counts once more only after it was out of view this long. */
const GONE_AFTER_MS = 1_500;

export function createSightings() {
  let last: string | null = null;
  let goneSince: number | null = null;

  return {
    /** One look of the camera: the key of the code in view, or null. True for a code
     *  that was not there just before. Time without looks does not count. */
    isNew(key: string | null, now = Date.now()): boolean {
      if (key === null) {
        goneSince ??= now;
        return false;
      }
      const isNew = key !== last || (goneSince !== null && now - goneSince >= GONE_AFTER_MS);
      last = key;
      goneSince = null;
      return isNew;
    },
  };
}
