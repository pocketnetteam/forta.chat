/**
 * Client-side upload size cap. Matches the homeserver/nginx media limit
 * (25 MB) so oversized videos never enter the send queue or burn a 413.
 */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export function isOverUploadLimit(sizeBytes: number): boolean {
  return sizeBytes > MAX_UPLOAD_BYTES;
}
