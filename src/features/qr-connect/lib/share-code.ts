import { isNative } from "@/shared/lib/platform";
import { writeShareFiles } from "@/shared/lib/share-files";

const PICTURE = { name: "forta-chat-qr.png", mimeType: "image/png" };

export const canShare = (): boolean => isNative || typeof navigator.share === "function";

/** The code as a picture with the link in its caption: whoever gets it can tap the
 *  link, or let others scan the picture. Rejects also when the person cancels. */
export async function shareCode(picture: Blob, caption: string): Promise<void> {
  if (isNative) {
    const { Share } = await import("@capacitor/share");
    const files = await writeShareFiles([{ blob: picture, ...PICTURE }]);
    await Share.share({ text: caption, files });
    return;
  }
  const file = new File([picture], PICTURE.name, { type: PICTURE.mimeType });
  const whole: ShareData = { text: caption, files: [file] };
  await navigator.share(navigator.canShare?.(whole) ? whole : { text: caption });
}
