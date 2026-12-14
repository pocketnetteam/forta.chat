/**
 * 1×1 black GIF for `<video poster>` when there is no real preview.
 *
 * Android WebView draws its own grey "play" placeholder on a `<video>` without
 * a poster until the first frame is decoded, and it flashes on every mount.
 * A black pixel matches the black frame behind the video instead.
 *
 * Callers MUST size the `<video>` explicitly (`h-full w-full` / fixed box).
 * WebView treats this poster as the element's intrinsic size, so `max-h-full
 * max-w-full` alone collapses the player to 1×1 px (black empty preview).
 */
export const BLANK_VIDEO_POSTER = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAAAAACwAAAAAAQABAAACAkQBADs=";
