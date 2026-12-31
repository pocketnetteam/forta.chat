/**
 * Who has the line while a chat is open.
 *
 * On a slow line everything that loads at the same time gets a part of it. A
 * chat opened after one with photos got its messages at a third of the speed,
 * because those photos went on loading.
 *
 * Now the messages that fill the screen of the open chat come first, then its
 * own media. Media of another chat stops when the open one needs the line, and
 * loads again when its chat is opened. This is only for media that loads by
 * itself; what the user asked for with a tap is never stopped or held back.
 */

/** Media waits for the messages this long at most. */
export const MESSAGES_FIRST_MS = 6_000;

/** One abort handle for the media of each chat. */
const mediaOf = new Map<string, AbortController>();
/** Settles when the messages the open chat waits for are there. */
let messages: Promise<void> | null = null;

function stopMediaOfOtherChats(roomId: string): void {
  for (const [id, controller] of mediaOf) {
    if (id === roomId) continue;
    mediaOf.delete(id);
    controller.abort();
  }
}

/** The page of messages without which the screen of the open chat stays half empty. */
export function loadMessagesFirst<T>(roomId: string, page: Promise<T>): Promise<T> {
  stopMediaOfOtherChats(roomId);
  let timer: ReturnType<typeof setTimeout>;
  const enough = new Promise<void>((resolve) => { timer = setTimeout(resolve, MESSAGES_FIRST_MS); });
  const done = Promise.race([page.then(() => {}, () => {}), enough]).then(() => {
    clearTimeout(timer);
    if (messages === done) messages = null;
  });
  messages = done;
  return page;
}

/** For media of a chat that loads by itself: aborted when another chat needs the line. */
export function claimLineForMedia(roomId: string): AbortSignal {
  stopMediaOfOtherChats(roomId);
  let controller = mediaOf.get(roomId);
  if (!controller) mediaOf.set(roomId, (controller = new AbortController()));
  return controller.signal;
}

/** Resolves when media may use the line. */
export async function afterMessages(): Promise<void> {
  while (messages) await messages;
}
