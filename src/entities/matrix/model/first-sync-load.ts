import type { FirstSyncStore } from "./first-sync-store";

/** What one server may need for the first answer in all, repeated requests included. */
export const FIRST_SYNC_PATIENCE_MS = 600_000;
/** What the device may need to process it. */
export const FIRST_SYNC_PROCESSING_MS = 600_000;
/** Synapse computes on after the phone is gone and keeps the finished answer
 *  this long; asked later, it starts from zero. */
export const SERVER_KEEPS_ANSWER_MS = 120_000;
/** A server that worked this long on the answer is really computing it. */
const LONG_WAIT_MS = 30_000;
/** Some networks let a download start and freeze it after a few KB, every time. */
const MAX_FROZEN_DOWNLOADS = 2;
export const REAL_DOWNLOAD_BYTES = 256 * 1024;
/** Downloads that got further and broke all the same, before another server is worth a try. */
const MAX_LOST_DOWNLOADS = 3;

/**
 * Why a request for the first answer ended without one. cut: the connection
 * broke; silent: nothing came any more; refused: the server said so; switched,
 * asleep: the phone changed networks, or froze the app in the background.
 */
export type RequestEnd = "cut" | "silent" | "refused" | "switched" | "asleep";

/**
 * The first /sync of one SDK client, from its first request until it is through.
 *
 * A big account shows no sync state for minutes meanwhile, and the sync
 * watchdog took that for a dead server: a client on another server starts from
 * zero. `reasonToWait()` tells it what is going on. Every step may only take as
 * long as it can need, so a server that is really gone is still left. Only a
 * download that moves has no limit, however slow it is.
 */
export class FirstSyncLoad {
  /** How often the SDK was given an answer without getting through, see FirstSyncStore. */
  attempts = 0;
  /** The SDK works on an answer saved up to a day ago, until it has caught up. */
  replaying = false;
  /** The request after it covers all that happened since the answer was built:
   *  this one may take the server as long. */
  bigCatchUp = false;
  handedOverAt = 0;

  private step: "idle" | "waiting" | "arriving" | "processing" | "asking" = "idle";
  private stepAt = 0;
  private askedAt = 0;
  private endedAt = 0;
  private bytes = 0;
  /** The server computed for long or was already sending the answer. */
  private serverWorked = false;
  private frozenDownloads = 0;
  private lostDownloads = 0;

  constructor(
    /** null once the answer is no longer needed. */
    public store: FirstSyncStore | null,
    /** The SDK could not save the account itself: the raw answer stays. */
    readonly keepCopy: () => boolean = () => false,
  ) {}

  /** True for a new start: the first request, or one after hours without a
   *  network. The server computes anew, so the wait begins anew. */
  requested(): boolean {
    const now = Date.now();
    const startsOver = now - this.endedAt > SERVER_KEEPS_ANSWER_MS;
    if (startsOver) this.askedAt = now;
    this.enter("waiting", now);
    return startsOver;
  }

  arriving(bytes: number): void {
    if (this.step !== "arriving") {
      this.serverWorked ||= this.waitedLong();
      this.enter("arriving", Date.now());
    }
    this.bytes = bytes;
  }

  /** So much of the answer is here that losing it costs minutes. */
  get wellUnderWay(): boolean { return this.step === "arriving" && this.bytes > REAL_DOWNLOAD_BYTES; }

  /** True: ask the same server again at once. */
  broken(end: RequestEnd): boolean {
    const now = Date.now();
    const wasReal = this.wellUnderWay;
    if (wasReal) {
      this.serverWorked = true;
      if (end === "cut" || end === "silent") this.lostDownloads++;
    } else if (this.step === "arriving") {
      if (end === "cut" || end === "silent") this.frozenDownloads++;
    } else if (this.waitedLong()) {
      this.serverWorked = true;
    } else if (end === "refused") {
      this.serverWorked = false;
    }
    // By now the server may have dropped the answer that was being downloaded.
    if (wasReal) this.askedAt = now;
    this.endedAt = end === "asleep" ? 0 : now;
    this.enter("idle", now);
    return end === "switched" || end === "asleep" || (end === "cut" && wasReal && this.lostDownloads <= MAX_LOST_DOWNLOADS);
  }

  handedOver(replayed: boolean): void {
    const now = Date.now();
    this.replaying = replayed;
    this.bigCatchUp = replayed || this.serverWorked || now - this.askedAt >= LONG_WAIT_MS;
    this.handedOverAt = this.endedAt = now;
    this.enter("processing", now);
  }

  askingUser(): void { this.enter("asking", Date.now()); }

  /** The SDK has processed and stored the answer: it asks for the next one. */
  processed(): void {
    this.attempts = 0;
    this.serverWorked = false;
    this.enter("idle", Date.now());
  }

  caughtUp(): void { this.replaying = this.bigCatchUp = false; }

  /** Why the watchdog should not give this server up now, or null. */
  reasonToWait(): string | null {
    const now = Date.now();
    switch (this.step) {
      case "waiting": return this.patient(now) ? "the server is building the first answer" : null;
      case "arriving": return this.frozenDownloads < MAX_FROZEN_DOWNLOADS || this.wellUnderWay
        ? "the first answer is arriving" : null;
      case "processing": return now - this.stepAt < FIRST_SYNC_PROCESSING_MS ? "the first answer is being processed" : null;
      case "asking": return "the user has to decide";
      case "idle": return null;
    }
  }

  /** Between two requests: another server would start from zero, so this one is
   *  only left when it does not answer any more. */
  get worthKeeping(): boolean {
    return this.step === "idle" && this.serverWorked && this.patient(Date.now())
      && this.frozenDownloads < MAX_FROZEN_DOWNLOADS && this.lostDownloads <= MAX_LOST_DOWNLOADS;
  }

  private patient(now: number): boolean { return now - this.askedAt < FIRST_SYNC_PATIENCE_MS; }

  private waitedLong(): boolean { return this.step === "waiting" && Date.now() - this.stepAt >= LONG_WAIT_MS; }

  private enter(step: FirstSyncLoad["step"], now: number): void {
    this.step = step;
    this.stepAt = now;
  }
}
