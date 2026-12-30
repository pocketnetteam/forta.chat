/** Body of a single text forward: always the original text. What the user typed
 *  goes out as a separate message; it used to replace the forwarded text and
 *  arrived under the original author's name. */
export function resolveForwardTextBody(forwardedContent: string | undefined, previewText: string): string {
  return forwardedContent?.trim() ? forwardedContent : previewText;
}
