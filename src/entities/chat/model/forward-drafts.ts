import { ref, shallowReactive, shallowRef } from "vue";
import type { ExternalShareData } from "@/shared/lib/share-target";
import { buildExternalShareForward } from "../lib/external-share-forward";
import { MessageType, POST_SHARE_ROOM_ID, type ForwardingMessage, type Message } from "./types";

/** What goes to one chat: a single message (also a share from another app or a
 *  post link), or several selected messages. */
export interface ForwardDraft {
  readonly single: ForwardingMessage | null;
  readonly batch: readonly Message[];
  /** Name the original author. */
  readonly withSenderInfo: boolean;
}

/** One tap on Send, until everything is in the outbox. */
export interface ForwardRun {
  readonly roomId: string;
  readonly draft: ForwardDraft;
  /** Aborted when the user cancels the forward or signs out. */
  readonly signal: AbortSignal;
  /** Signed out since the tap: nothing of it may reach the next account. */
  readonly isSignedOut: () => boolean;
}

/** For the log: which forward, never what is in it. */
const describe = ({ single, batch }: ForwardDraft): string => {
  if (!single) return `messages=${batch.length}`;
  return `type=${single.type} id=${single.id}${single.externalFiles ? ` files=${single.externalFiles.length}` : ""}`;
};

/** Forwards between the tap on "Forward" and the outbox.
 *
 *  While the picker is open, a forward has no chat yet. From the pick on it
 *  belongs to the chosen chat alone and waits in its composer, whatever chat the
 *  user opens meanwhile, until it is sent, cancelled or moved. There is one copy
 *  of it, so it can neither go out twice nor turn up in a second chat. */
export function createForwardDrafts(getDisplayName: (address: string) => string) {
  /** What the picker is open for: a single message, or several. */
  const forwardingMessage = shallowRef<ForwardingMessage | null>(null);
  const forwardingMessages = shallowRef<Message[]>([]);
  /** Tells the chat window to open the picker. */
  const forwardPickerRequested = ref(false);
  /** Set while the picker looks for another chat for the forward of this one. */
  let movedFrom: string | null = null;
  /** Changes with every sign-out. */
  let session = 0;

  const waiting = shallowReactive(new Map<string, ForwardDraft>());
  const running = shallowReactive(new Map<string, { run: ForwardRun; controller: AbortController; startedAt: number }>());

  const openPicker = (single: ForwardingMessage | null, batch: readonly Message[], from: string | null = null) => {
    forwardingMessage.value = single;
    forwardingMessages.value = [...batch];
    movedFrom = from;
    forwardPickerRequested.value = true;
  };

  const initForward = (message: Message) => {
    const authorId = message.forwardedFrom?.senderId ?? message.senderId;
    openPicker({
      id: message.id,
      roomId: message.roomId,
      senderId: authorId,
      senderName: message.forwardedFrom?.senderName ?? getDisplayName(authorId),
      sourceSenderId: message.senderId,
      content: message.content,
      type: message.type,
      fileInfo: message.fileInfo,
      forwardedFrom: message.forwardedFrom,
      withSenderInfo: true,
      sourceTimestamp: message.timestamp,
      pollInfo: message.pollInfo,
      transferInfo: message.transferInfo,
      callLinkInfo: message.callLinkInfo,
    }, []);
  };

  const initBulkForward = (messages: Message[]) => {
    if (messages.length > 0) openPicker(null, messages);
  };

  /** Content that another app handed over (system Share Sheet). */
  const initExternalShare = (data: ExternalShareData) => openPicker(buildExternalShareForward(data), []);

  /** A link to a channel post. */
  const initPostForward = (postLink: string, channelName?: string) => openPicker({
    id: `__post_share_${Date.now()}`,
    roomId: POST_SHARE_ROOM_ID,
    senderId: "",
    senderName: channelName,
    content: postLink,
    type: MessageType.text,
    withSenderInfo: false,
  }, []);

  /** The picker was closed. A forward that already waits in a chat stays there,
   *  unless it went to another app instead. */
  const cancelForward = ({ isShared = false } = {}) => {
    if (isShared && movedFrom) waiting.delete(movedFrom);
    forwardingMessage.value = null;
    forwardingMessages.value = [];
    movedFrom = null;
  };

  /** A chat was picked. */
  const saveForwardDraft = (roomId: string) => {
    const single = forwardingMessage.value;
    const batch = forwardingMessages.value;
    const moved = movedFrom ? waiting.get(movedFrom) : undefined;
    if (movedFrom) waiting.delete(movedFrom);
    cancelForward();
    if (moved) waiting.set(roomId, moved);
    else if (single || batch.length > 0) {
      waiting.set(roomId, { single, batch, withSenderInfo: single?.withSenderInfo ?? true });
    }
  };

  /** "Forward to another chat": open the picker for what waits in this one. */
  const moveForwardDraft = (roomId: string) => {
    const draft = waiting.get(roomId);
    if (draft) openPicker(draft.single, draft.batch, roomId);
  };

  /** What the composer of a chat shows: the forward being sent, else the one that waits. */
  const getForwardDraft = (roomId: string): ForwardDraft | null =>
    running.get(roomId)?.run.draft ?? waiting.get(roomId) ?? null;

  const isForwardRunning = (roomId: string): boolean => running.has(roomId);

  const toggleForwardSender = (roomId: string) => {
    const draft = waiting.get(roomId);
    if (draft) waiting.set(roomId, { ...draft, withSenderInfo: !draft.withSenderInfo });
  };

  /** Send was tapped. Null when nothing waits in the chat, or its last forward is still being sent. */
  const startForward = (roomId: string): ForwardRun | null => {
    const draft = waiting.get(roomId);
    if (!draft || running.has(roomId)) return null;
    const controller = new AbortController();
    const startedIn = session;
    const run: ForwardRun = { roomId, draft, signal: controller.signal, isSignedOut: () => session !== startedIn };
    running.set(roomId, { run, controller, startedAt: Date.now() });
    waiting.delete(roomId);
    console.info(`[forward] taken: room=${roomId} ${describe(draft)}`);
    return run;
  };

  /** Everything that could be sent is in the outbox. `rest` is what could not:
   *  it waits in its chat again, for another tap. */
  const finishForward = (run: ForwardRun, rest: ForwardDraft | null) => {
    const current = running.get(run.roomId);
    if (current?.run !== run) return; // cancelled, or the account is gone
    running.delete(run.roomId);
    const took = Date.now() - current.startedAt;
    if (!rest) {
      console.info(`[forward] queued: room=${run.roomId} took=${took}ms`);
      return;
    }
    // Unless the user has already prepared another forward for this chat.
    const isReplaced = waiting.has(run.roomId);
    if (!isReplaced) waiting.set(run.roomId, rest);
    console.info(`[forward] ${isReplaced ? "failed, replaced by a newer one" : "returned"}: room=${run.roomId} ${describe(rest)} took=${took}ms`);
  };

  /** The user cancels the forward the composer shows. */
  const dropForwardDraft = (roomId: string) => {
    const current = running.get(roomId);
    if (!current) {
      waiting.delete(roomId);
      return;
    }
    running.delete(roomId);
    current.controller.abort();
    console.info(`[forward] cancelled: room=${roomId} took=${Date.now() - current.startedAt}ms`);
  };

  /** Sign-out: nothing of this account may be shown to the next one or sent by it. */
  const clearForwards = () => {
    session++;
    for (const { controller, run } of running.values()) {
      controller.abort();
      console.info(`[forward] stopped by sign-out: room=${run.roomId}`);
    }
    running.clear();
    waiting.clear();
    cancelForward();
    forwardPickerRequested.value = false;
  };

  return {
    forwardingMessage,
    forwardingMessages,
    forwardPickerRequested,
    initForward,
    initBulkForward,
    initExternalShare,
    initPostForward,
    cancelForward,
    saveForwardDraft,
    moveForwardDraft,
    getForwardDraft,
    isForwardRunning,
    toggleForwardSender,
    startForward,
    finishForward,
    dropForwardDraft,
    clearForwards,
  };
}
