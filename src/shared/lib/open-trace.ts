/**
 * Times of one chat opening, for the "[open] …" lines of a user's log: from
 * the tap to readable messages, and what the app waited for on the way.
 * Ids and times only — never names, texts or addresses.
 *
 * One opening is followed at a time; steps of other rooms (background
 * backfill, list previews) are ignored. In the lines, `peek 120` is a moment
 * and `page 830+411` a wait: started 830 ms after the tap, took 411 ms
 * (`page 830+?`: had not ended when the line was written).
 */

/** Work after the messages are on screen (older page, keys) gets a second line. */
export const OPEN_TRACE_TAIL_MS = 5_000;
/** A tap older than this is not what opened the room. */
const TAP_MAX_AGE_MS = 60_000;

type Detail = string | number | undefined;

interface OpenTrace {
  roomId: string;
  /** performance.now() of the tap; the moment of the call without one. */
  tapAt: number;
  head: string;
  parts: string[];
  /** Waits that have not ended. */
  running: Set<string>;
  /** When the last step was done, in ms after the tap. */
  lastAt: number;
  shown: boolean;
  tail?: ReturnType<typeof setTimeout>;
}

let current: OpenTrace | null = null;

/** When the finger went up, by the clock of performance.now(). The click may
 *  have waited behind a busy page; only the event itself knows for how long. */
function tapTime(now: number): number {
  const event = typeof window === "undefined" ? undefined : window.event;
  const at = event?.type === "click" ? event.timeStamp : undefined;
  return at !== undefined && at > 0 && at <= now && now - at < TAP_MAX_AGE_MS ? at : now;
}

const since = (trace: OpenTrace): number => Math.round(performance.now() - trace.tapAt);
const suffix = (detail: Detail): string => (detail === undefined ? "" : `=${detail}`);

function note(trace: OpenTrace, part: string): void {
  trace.parts.push(part);
  trace.lastAt = since(trace);
}

function flush(trace: OpenTrace, what: string): void {
  console.info(`[open] ${trace.roomId} ${[what, ...trace.parts, ...trace.running].join(" | ")}`);
  trace.parts = [];
}

/** The second line: the work since the messages were shown, if there was any. */
function flushTail(trace: OpenTrace, what: string): void {
  if (trace.parts.length > 0 || trace.running.size > 0) flush(trace, what);
}

/** The user leaves the room: write what is known instead of waiting. */
function finish(): void {
  const trace = current;
  current = null;
  if (!trace) return;
  if (trace.tail) clearTimeout(trace.tail);
  if (!trace.shown) flush(trace, `left after ${since(trace)} ms, no messages shown; ${trace.head}`);
  else flushTail(trace, "left");
}

/** A room is being opened (null: the chat is closed). `info` describes it in
 *  numbers: chats in the list, events in memory, members. */
export function beginOpenTrace(roomId: string | null, info: Record<string, Detail> = {}): void {
  finish();
  if (!roomId) return;
  const now = performance.now();
  const tapAt = tapTime(now);
  const head = Object.entries({ tapWait: Math.round(now - tapAt), ...info })
    .map(([key, value]) => `${key}=${value ?? "none"}`).join(" ");
  current = { roomId, tapAt, head, parts: [], running: new Set(), lastAt: 0, shown: false };
}

/** A moment of the opening, e.g. the room's rows were found in the database. */
export function openStep(roomId: string, step: string, detail?: Detail): void {
  if (current?.roomId === roomId) note(current, `${step}${suffix(detail)} ${since(current)}`);
}

/** A wait of the opening. Returns `work` unchanged, errors included. */
export async function openSpan<T>(
  roomId: string, step: string, work: Promise<T>, detail?: (result: T) => Detail,
): Promise<T> {
  const trace = current?.roomId === roomId ? current : null;
  if (!trace) return work;
  const from = since(trace);
  const started = `${step} ${from}+?`;
  trace.running.add(started);
  const end = (result: Detail) => {
    trace.running.delete(started);
    if (current === trace) note(trace, `${step}${suffix(result)} ${from}+${since(trace) - from}`);
  };
  try {
    const result = await work;
    end(detail?.(result));
    return result;
  } catch (e) {
    end("failed");
    throw e;
  }
}

/** The messages are on screen (or the empty / retry state is). */
export function openShown(roomId: string, countMessages: () => number): void {
  const trace = current;
  if (trace?.roomId !== roomId || trace.shown) return;
  trace.shown = true;
  flush(trace, `shown after ${since(trace)} ms, ${countMessages()} messages; ${trace.head}`);
  trace.tail = setTimeout(() => {
    trace.tail = undefined;
    if (current === trace) flushTail(trace, `last step done after ${trace.lastAt} ms, ${countMessages()} messages`);
  }, OPEN_TRACE_TAIL_MS);
}
