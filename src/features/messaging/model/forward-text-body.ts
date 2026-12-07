/** Body of a single text forward: what the user typed replaces the forwarded
 *  text, but only when it has visible characters. A whitespace-only input
 *  (a stray "\n" left in the textarea) used to win over the forwarded text,
 *  `sendForward` trimmed it to "" and returned false, and Send silently did
 *  nothing while the forward preview stayed open. */
export function resolveForwardTextBody(
  typedText: string,
  forwardedContent: string | undefined,
  previewText: string,
): string {
  if (typedText.trim()) return typedText;
  if (forwardedContent?.trim()) return forwardedContent;
  return previewText;
}
