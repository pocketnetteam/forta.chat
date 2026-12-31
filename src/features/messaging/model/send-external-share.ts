import type { FileInfo } from "@/entities/chat/model/types";
import { withDeadline } from "@/shared/lib/with-timeout";
import { createSourceLimit } from "./forward-source-limit";

export interface ExternalShareSendDeps {
  readBlob: (uri: string, mimeType: string) => Promise<Blob>;
  sendImage: (file: File, options?: { caption?: string }) => Promise<boolean>;
  sendFile: (file: File) => Promise<boolean>;
  sendText: (text: string) => Promise<boolean>;
}

export interface ExternalShareSendResult {
  sent: number;
  /** Files that didn't go out — kept on the share so Send can retry just them. */
  failedFiles: FileInfo[];
  /** The typed caption did not go out: it belongs back in the field. */
  captionUnsent?: true;
}

/** Upload the files of an external share into a room.
 *
 *  Files go one at a time — keeps their order and avoids N parallel
 *  reads/encrypts on low-RAM devices. A single image carries the typed
 *  caption inline like a normal photo send; otherwise the caption follows
 *  the files as its own message (only if at least one file went out).
 *  A file from a cloud drive is downloaded while it is read, hence the limit. */
export async function sendExternalShareFiles(
  files: FileInfo[],
  caption: string,
  deps: ExternalShareSendDeps,
  signal?: AbortSignal,
): Promise<ExternalShareSendResult> {
  const trimmed = caption.trim();
  const isImage = (f: FileInfo): boolean => f.type.startsWith("image/");
  const inlineCaption = files.length === 1 && isImage(files[0]) ? trimmed : "";

  let sent = 0;
  const failedFiles: FileInfo[] = [];
  const sourceLimit = createSourceLimit();
  for (const info of files) {
    if (signal?.aborted) break;
    try {
      const mime = info.type || "application/octet-stream";
      const blob = await withDeadline(() => deps.readBlob(info.url, mime), sourceLimit.remainingMs(), "Shared file", signal);
      sourceLimit.renew();
      const file = new File([blob], info.name || "shared_file", { type: mime });
      const ok = isImage(info)
        ? await deps.sendImage(file, inlineCaption ? { caption: inlineCaption } : {})
        : await deps.sendFile(file);
      if (ok) sent++;
      else failedFiles.push(info);
    } catch (e) {
      console.error("[external-share] failed to send shared file:", e);
      failedFiles.push(info);
    }
  }

  const isCaptionSent = !trimmed
    || (sent > 0 && (!!inlineCaption || (!signal?.aborted && await deps.sendText(trimmed))));
  return { sent, failedFiles, ...(isCaptionSent ? {} : { captionUnsent: true as const }) };
}
