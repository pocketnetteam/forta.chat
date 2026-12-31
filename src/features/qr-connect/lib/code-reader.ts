import QrScanner from "qr-scanner";

/** Reads QR codes on this device: from the camera's picture and from image files. */

/** Enough for a code that takes up a third of the frame, little enough for an old phone. */
const VIDEO_SIDE = 600;
/** Longest side in pixels, one after the other: most photos are read at the first, a
 *  small code in a big photo needs the second, a noisy one the third. */
const PICTURE_SIDES = [1600, 3200, 800];

interface ScanOptions {
  qrEngine: Awaited<ReturnType<typeof QrScanner.createQrEngine>>;
  canvas: HTMLCanvasElement;
  scanRegion: QrScanner.ScanRegion;
}

async function readFrom(source: HTMLVideoElement | HTMLCanvasElement, options?: ScanOptions): Promise<string | null> {
  try {
    return (await QrScanner.scanImage(source, { ...options, returnDetailedScanResult: true })).data;
  } catch (e) {
    if (e === QrScanner.NO_QR_CODE_FOUND) return null;
    throw e;
  }
}

/** The middle of what `object-fit: cover` leaves of the video, as a square. */
export function visibleSquare({ videoWidth, videoHeight, clientWidth, clientHeight }: HTMLVideoElement): QrScanner.ScanRegion {
  const scale = Math.max(clientWidth / videoWidth, clientHeight / videoHeight);
  const side = Math.floor(Math.min(clientWidth, clientHeight) / scale);
  const readSide = Math.min(side, VIDEO_SIDE);
  return {
    x: Math.floor((videoWidth - side) / 2),
    y: Math.floor((videoHeight - side) / 2),
    width: side,
    height: side,
    downScaledWidth: readSide,
    downScaledHeight: readSide,
  };
}

/** For many looks at one video. `close` it: it can hold a worker, and the last picture. */
export async function createVideoReader(video: HTMLVideoElement) {
  const qrEngine = await QrScanner.createQrEngine();
  const canvas = document.createElement("canvas");
  return {
    async read(): Promise<string | null> {
      if (!video.videoWidth || !video.clientWidth || !video.clientHeight) return null;
      return readFrom(video, { qrEngine, canvas, scanRegion: visibleSquare(video) });
    },
    close(): void {
      if (qrEngine instanceof Worker) qrEngine.terminate();
      canvas.width = 0;
    },
  };
}

async function loadPicture(file: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** The code in a photo or a screenshot. Null without one, throws for what is no picture. */
export async function readPicture(file: Blob): Promise<string | null> {
  const image = await loadPicture(file);
  const longest = Math.max(image.naturalWidth, image.naturalHeight);
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!longest || !context) throw new Error("not a picture");
  try {
    for (const side of new Set(PICTURE_SIDES.map((wanted) => Math.min(wanted, longest)))) {
      canvas.width = Math.max(1, Math.round(image.naturalWidth * side / longest));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * side / longest));
      context.fillStyle = "#fff"; // a code can be dark on nothing
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.imageSmoothingQuality = "high";
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const text = await readFrom(canvas);
      if (text !== null) return text;
    }
    return null;
  } finally {
    canvas.width = 0;
  }
}
