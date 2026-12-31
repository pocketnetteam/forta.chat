import { MessageType, useChatStore, type ForwardDraft, type ForwardRun, type ForwardingMessage } from "@/entities/chat";
import { narrowExternalShareForward } from "@/entities/chat/lib/external-share-forward";
import { useI18n } from "@/shared/lib/i18n";
import { readShareUriAsBlob } from "@/shared/lib/share-target";
import { useToast } from "@/shared/lib/use-toast";
import { resolveForwardTextBody } from "./forward-text-body";
import { sendExternalShareFiles } from "./send-external-share";
import type { useMessages } from "./use-messages";

type Senders = Pick<
  ReturnType<typeof useMessages>,
  "sendMessage" | "sendImage" | "sendFile" | "sendForward" | "forwardMessages"
>;

/** What the user typed next to the forward. */
interface ForwardComment {
  text: string;
  /** The user closed the link preview. */
  noPreview: boolean;
}

/** Sends the forward that waits in the composer of a chat.
 *
 *  Its originals have to be downloaded first, which can take minutes. Meanwhile
 *  the user may open another chat, leave the composer or change the account: the
 *  chat and the forward are fixed at the tap, and what could not be sent goes
 *  back to the composer of that chat, never to the one that is open now. */
export function useChatForward(senders: Senders) {
  const chatStore = useChatStore();
  const { t } = useI18n();
  const { toast } = useToast();

  const sendShare = async ({ roomId, draft, signal }: ForwardRun, share: ForwardingMessage, comment: ForwardComment) => {
    const files = share.externalFiles?.length ? share.externalFiles : share.fileInfo ? [share.fileInfo] : [];
    const { failedFiles, captionUnsent } = await sendExternalShareFiles(files, comment.text, {
      // Reads native paths and content:// URIs that a WebView fetch() cannot open (#650).
      readBlob: readShareUriAsBlob,
      sendImage: (file, options) => senders.sendImage(file, { ...options, roomId, signal }),
      sendFile: (file) => senders.sendFile(file, { roomId, signal }),
      sendText: (text) => senders.sendMessage(text, comment.noPreview, roomId),
    }, signal);
    // Without a visible toast the user just sees the Send tap "do nothing" (#710 #706).
    if (failedFiles.length > 0 && !signal.aborted) toast(t("share.sendFailed"), "error");
    // The next tap retries only what failed.
    const rest = failedFiles.length > 0 ? { ...draft, single: narrowExternalShareForward(share, failedFiles) } : null;
    return { rest, isCommentSent: !captionUnsent };
  };

  const sendSingle = async ({ roomId, draft, signal }: ForwardRun, fwd: ForwardingMessage, previewText: string) => {
    const author = draft.withSenderInfo ? { senderId: fwd.senderId, senderName: fwd.senderName } : undefined;
    const isMedia = fwd.type !== MessageType.text && !!fwd.fileInfo;
    const isQueued = await senders.sendForward(
      isMedia ? "" : resolveForwardTextBody(fwd.content, previewText),
      author,
      fwd.fileInfo && {
        type: fwd.type,
        fileInfo: fwd.fileInfo,
        sourceMessageId: fwd.id,
        roomId: fwd.roomId,
        sourceSenderId: fwd.sourceSenderId ?? fwd.senderId,
        sourceTimestamp: fwd.sourceTimestamp ?? Date.now(),
      },
      roomId,
      { signal },
    );
    if (isQueued) return null;
    // Say it: the original may be gone, its keys missing or the network blocked.
    if (!signal.aborted) toast(t(isMedia ? "forward.mediaFailed" : "forward.sendFailed"), "error", 5000);
    return draft;
  };

  const sendBatch = async ({ roomId, draft, signal }: ForwardRun) => {
    const queued = new Set<string>();
    const { succeeded, failed } = await senders.forwardMessages(draft.batch.map((m) => m.id), roomId, {
      withSenderInfo: draft.withSenderInfo,
      sources: [...draft.batch],
      signal,
      onQueued: (id) => queued.add(id),
    });
    if (failed === 0) return null;
    if (!signal.aborted) {
      toast(succeeded === 0
        ? t("forward.sendFailed")
        : t("forward.resultSummary", { succeeded, total: draft.batch.length }), "error");
    }
    return { ...draft, batch: draft.batch.filter((m) => !queued.has(m.id)) };
  };

  /** Resolves when everything is in the outbox or has failed. Returns false when
   *  the comment did not go out: it belongs back in the text field. */
  const sendChatForward = async (roomId: string, comment: ForwardComment, previewText: string): Promise<boolean> => {
    const run = chatStore.startForward(roomId);
    if (!run) return false;
    const { single } = run.draft;
    let rest: ForwardDraft | null = run.draft;
    let isCommentSent = !comment.text.trim();
    try {
      if (single?.isExternalShare && single.fileInfo?.url) {
        ({ rest, isCommentSent } = await sendShare(run, single, comment));
      } else {
        // The comment is a message of its own and goes first. It must never
        // appear under the name of the original author.
        isCommentSent ||= await senders.sendMessage(comment.text, comment.noPreview, roomId);
        if (!isCommentSent) toast(t("forward.sendFailed"), "error");
        else rest = single ? await sendSingle(run, single, previewText) : await sendBatch(run);
      }
    } catch (e) {
      console.error("[forward] Unexpected error:", e);
      if (!run.signal.aborted) toast(t("forward.sendFailed"), "error");
    } finally {
      chatStore.finishForward(run, rest);
    }
    return isCommentSent || run.isSignedOut();
  };

  return { sendChatForward };
}
