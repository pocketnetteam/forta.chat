import { canEncodeVoice, voiceToMp3, VOICE_MIME, type VoiceMp3 } from "@/shared/lib/voice-mp3";
import { createSemaphore } from "@/shared/lib/semaphore";
import type { ChatDatabase, LocalAttachment, PendingOperation } from "./schema";

/** Opus in WebM is what MediaRecorder gives on most devices, and not every
 *  phone can play or decode it. MP4 (AAC) of older iPhones plays everywhere. */
const NOT_FOR_EVERYONE = /^audio\/(webm|ogg)\b/i;

/** Longer recordings leave as they are: the decoded sound takes 26 MB a minute. */
const MAX_SECONDS = 15 * 60;
/** Of a file that does not say how long it plays: quiet speech at 16 kbit/s. */
const MIN_BYTES_PER_SECOND = 2_000;

/** A start that never came to an end means that the app was closed, or that the
 *  conversion itself brings it down. */
const MAX_STARTS = 2;

/** 25 s for one minute of sound. An old phone should need about 4 s. */
const timeLimitMs = (bytes: number) => 15_000 + bytes / 100;

/** Forwarding to several chats must not decode the recording several times at once. */
const oneAtATime = createSemaphore(1);

interface OutgoingVoice {
  payload: PendingOperation["payload"];
  attachment: LocalAttachment;
}

/**
 * Turns the recording of a voice message into MP3 right before it is uploaded,
 * and changes the file, the message and the queued event in one step, so that
 * they always say the same. Returns what to send now, or null to send the
 * recording as it is: when it needs no conversion, and whenever that fails.
 *
 * It works from the stored recording, so closing the app in the middle costs
 * nothing: the next start begins again.
 */
export async function convertOutgoingVoice(
  db: ChatDatabase,
  op: PendingOperation,
  attachment: LocalAttachment,
  signal: AbortSignal,
): Promise<OutgoingVoice | null> {
  const recording = attachment.localBlob;
  if (op.payload.msgtype !== "m.audio" || !NOT_FOR_EVERYONE.test(String(op.payload.mimeType))) return null;
  if (!recording || !canEncodeVoice()) return null;

  const starts = attachment.mp3Starts ?? 0;
  const { duration } = (op.payload.eventInfo ?? {}) as { duration?: number };
  const seconds = duration ? duration / 1000 : recording.size / MIN_BYTES_PER_SECOND;
  if (starts >= MAX_STARTS || seconds > MAX_SECONDS) {
    console.info(`[outgoing-voice] op=${op.id} leaves as recorded: ${kb(recording)}, starts=${starts}`);
    return null;
  }

  await oneAtATime.acquire();
  try {
    if (signal.aborted) return null;
    await db.attachments.update(attachment.id!, { mp3Starts: starts + 1 });
    const voice = await voiceToMp3(recording, timeLimitMs(recording.size), signal);
    const converted = await replaceRecording(db, op, attachment, voice);
    console.info(
      `[outgoing-voice] op=${op.id} ${kb(recording)} -> MP3 ${kb(voice.mp3)}, ${voice.seconds.toFixed(1)} s:`
      + ` decode=${voice.decodeMs}ms encode=${voice.encodeMs}ms`,
    );
    return converted;
  } catch (e) {
    if (signal.aborted) return null;
    if (!await db.pendingOps.get(op.id!)) throw e; // taken back: there is nothing to send
    console.warn(`[outgoing-voice] op=${op.id} leaves as recorded: ${kb(recording)},`, e);
    // The upload may need several attempts: do not try this again each time.
    await db.attachments.update(attachment.id!, { mp3Starts: MAX_STARTS }).catch(() => {});
    return null;
  } finally {
    oneAtATime.release();
  }
}

function replaceRecording(
  db: ChatDatabase,
  op: PendingOperation,
  attachment: LocalAttachment,
  { mp3, seconds }: VoiceMp3,
): Promise<OutgoingVoice> {
  return db.transaction("rw", [db.pendingOps, db.attachments, db.messages], async () => {
    const queued = await db.pendingOps.get(op.id!);
    if (!queued) throw new Error("Taken back before it was sent");
    const fileName = `${String(queued.payload.fileName).replace(/\.[^.]*$/, "")}.mp3`;
    const file = { fileName, mimeType: VOICE_MIME, size: mp3.size, localBlob: mp3 };
    const payload = {
      ...queued.payload,
      fileName,
      mimeType: VOICE_MIME,
      eventInfo: {
        ...(queued.payload.eventInfo as object | undefined),
        mimetype: VOICE_MIME,
        size: mp3.size,
        duration: Math.round(seconds * 1000),
      },
    };
    await db.attachments.update(attachment.id!, file);
    await db.messages.where("clientId").equals(op.clientId).modify((msg) => {
      if (!msg.fileInfo) return;
      msg.fileInfo = {
        ...msg.fileInfo, name: fileName, type: VOICE_MIME, size: mp3.size, duration: Math.round(seconds),
      };
    });
    // The claim starts anew: the conversion took its share of the lease.
    await db.pendingOps.update(op.id!, { payload, lastAttemptAt: Date.now() });
    return { payload, attachment: { ...attachment, ...file } };
  });
}

const kb = (file: Blob) => `${Math.round(file.size / 1024)} KB`;
