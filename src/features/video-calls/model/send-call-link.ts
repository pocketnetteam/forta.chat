import { getChatDb, isChatDbReady, type CallProvider } from "@/shared/lib/local-db";
import { useAuthStore } from "@/entities/auth";
import { MessageType, type CallLinkInfo } from "@/entities/chat/model/types";
import { buildCallLinkBody, callLinkPreview } from "@/shared/lib/call-link";
import { openExternalUrl } from "@/shared/lib/open-external-url";
import { tRaw } from "@/shared/lib/i18n";
import { useToast } from "@/shared/lib/use-toast";
import { useCallProviderSettings } from "./use-call-provider-settings";

/**
 * Send an external call-link message into a room (WEE-57).
 *
 * Same local-first path as a text: the card and its `send_message` op are saved
 * together, and the op waits for the connection. Its body is the call-link JSON
 * envelope (so it rides inside the E2E encryption envelope); the receiver
 * reconstructs the rich card via `parseCallLinkBody`. The caller (meeting host)
 * also has the link opened in their browser immediately.
 *
 * Returns false, with a message to the user, when the link could not be saved.
 */
export async function sendCallLink(roomId: string, provider: CallProvider): Promise<boolean> {
  if (!roomId) return false;

  const authStore = useAuthStore();
  const info: CallLinkInfo = { url: provider.urlTemplate, label: provider.label };

  // The caller is the meeting host — open the link for them right away,
  // unless they turned the "auto-open after send" sub-setting off. Done
  // synchronously w.r.t. the tap (before any awaits) so web browsers don't
  // treat it as a blocked pop-up; on Android this goes through the Capacitor
  // Browser custom-tab. Fire-and-forget: joining must not depend on send.
  if (useCallProviderSettings().autoOpenAfterSend.value) {
    void openExternalUrl(info.url);
  }

  try {
    if (!isChatDbReady()) throw new Error("Local database is not ready");
    const { db, messages, syncEngine } = getChatDb();
    await db.transaction("rw", [db.messages, db.rooms, db.pendingOps], async () => {
      const card = await messages.createLocal({
        roomId,
        senderId: authStore.address ?? "",
        content: callLinkPreview(info),
        type: MessageType.callLink,
        callLinkInfo: info,
      });
      await syncEngine.enqueue("send_message", roomId, { content: buildCallLinkBody(info) }, card.clientId);
    });
    return true;
  } catch (e) {
    console.error("[sendCallLink] Could not save the call link:", e);
    useToast().toast(tRaw("errors.send.dbNotReady"), "error");
    return false;
  }
}
