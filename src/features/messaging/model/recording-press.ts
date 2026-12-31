/** Opening the microphone takes longer than this only behind a permission dialog. */
const PERMISSION_DIALOG_MS = 500;

interface Press {
  isCancelled: boolean;
  isReleased: boolean;
  isLocked: boolean;
}

/** The press of the record button while the microphone or the camera is still being
 *  opened. The finger may be gone, or the chat left, before the device is ready: a
 *  recording that starts then has no button that would stop it. */
export function createRecordingPress() {
  let press: Press | null = null;

  return {
    /** Resolves to null, with the device off, if nobody waits for it any more. */
    async open(getStream: () => Promise<MediaStream>): Promise<{ stream: MediaStream; isHandsFree: boolean } | null> {
      if (press) press.isCancelled = true;
      const current: Press = { isCancelled: false, isReleased: false, isLocked: false };
      press = current;
      const openedAt = Date.now();
      try {
        const stream = await getStream();
        // A permission dialog breaks the touch-hold gesture: go on hands-free, with
        // visible send and cancel buttons.
        const isHandsFree = current.isLocked || Date.now() - openedAt > PERMISSION_DIALOG_MS;
        if (current.isCancelled || (current.isReleased && !isHandsFree)) {
          stream.getTracks().forEach((track) => track.stop());
          return null;
        }
        return { stream, isHandsFree };
      } finally {
        if (press === current) press = null;
      }
    },
    isOpening: () => press !== null,
    release: () => { if (press) press.isReleased = true; },
    lock: () => { if (press) press.isLocked = true; },
    cancel: () => { if (press) press.isCancelled = true; },
  };
}
