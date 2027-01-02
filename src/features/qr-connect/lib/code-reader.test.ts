// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NOTHING = "No QR code found";
const scanImage = vi.fn<(source: HTMLCanvasElement, options: Record<string, unknown>) => Promise<{ data: string }>>();
class FakeWorker { terminate = vi.fn(); }
const createQrEngine = vi.fn<() => Promise<object>>();
vi.mock("qr-scanner", () => ({ default: { NO_QR_CODE_FOUND: NOTHING, scanImage, createQrEngine } }));

const { createVideoReader, readPicture, visibleSquare } = await import("./code-reader");

const videoOf = (videoWidth: number, videoHeight: number, clientWidth: number, clientHeight: number) =>
  ({ videoWidth, videoHeight, clientWidth, clientHeight }) as HTMLVideoElement;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("Worker", FakeWorker);
  createQrEngine.mockResolvedValue({});
  scanImage.mockRejectedValue(NOTHING);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("the part of the camera's picture that is read", () => {
  it.each([
    ["a phone held upright", [720, 1280, 360, 800], { x: 72, y: 352, width: 576, height: 576, downScaledWidth: 576 }],
    ["a phone on its side", [1280, 720, 800, 360], { x: 352, y: 72, width: 576, height: 576, downScaledWidth: 576 }],
    ["a webcam in a narrow card", [1280, 720, 420, 720], { x: 430, y: 150, width: 420, height: 420, downScaledWidth: 420 }],
    ["a sharp camera, made smaller", [1920, 1080, 1080, 1080], { x: 420, y: 0, width: 1080, height: 1080, downScaledWidth: 600 }],
  ] as const)("is the square in the middle of what is seen: %s", (_name, [width, height, shownWidth, shownHeight], square) => {
    expect(visibleSquare(videoOf(width, height, shownWidth, shownHeight))).toMatchObject(square);
  });
});

describe("a look at the video", () => {
  it("finds the text of a code, or nothing", async () => {
    const reader = await createVideoReader(videoOf(720, 1280, 360, 800));
    expect(await reader.read()).toBeNull();
    scanImage.mockResolvedValue({ data: "a code" });
    expect(await reader.read()).toBe("a code");
    expect(scanImage.mock.lastCall![1]).toMatchObject({ scanRegion: { width: 576 }, returnDetailedScanResult: true });
    scanImage.mockRejectedValue(new Error("lost"));
    await expect(reader.read()).rejects.toThrow("lost");
  });

  it("is not taken before there is a picture, or while the screen is hidden", async () => {
    for (const video of [videoOf(0, 0, 360, 800), videoOf(720, 1280, 0, 0)]) {
      expect(await (await createVideoReader(video)).read()).toBeNull();
    }
    expect(scanImage).not.toHaveBeenCalled();
  });

  it("uses one engine for all looks and ends it", async () => {
    const worker = new FakeWorker();
    createQrEngine.mockResolvedValue(worker);
    const reader = await createVideoReader(videoOf(720, 1280, 360, 800));
    await reader.read();
    await reader.read();
    expect(createQrEngine).toHaveBeenCalledTimes(1);
    expect(scanImage.mock.calls.map(([, options]) => options.qrEngine)).toEqual([worker, worker]);
    reader.close();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });
});

describe("a picture from the gallery", () => {
  let sizes: [number, number][];
  const pictureOf = (naturalWidth: number, naturalHeight: number, decode = async () => undefined) => {
    vi.stubGlobal("Image", class { src = ""; naturalWidth = naturalWidth; naturalHeight = naturalHeight; decode = decode; });
    return new Blob(["x"]);
  };

  beforeEach(() => {
    sizes = [];
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
    vi.spyOn(URL, "revokeObjectURL").mockReturnValue(undefined);
    const context = { fillRect: vi.fn(), drawImage: vi.fn() };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D & null);
    scanImage.mockImplementation(async (canvas) => {
      sizes.push([canvas.width, canvas.height]);
      throw NOTHING;
    });
  });

  it("is tried in several sizes, never bigger than it is", async () => {
    expect(await readPicture(pictureOf(4000, 3000))).toBeNull();
    expect(sizes).toEqual([[1600, 1200], [3200, 2400], [800, 600]]);
    sizes = [];
    await readPicture(pictureOf(500, 1000));
    expect(sizes).toEqual([[500, 1000], [400, 800]]);
    sizes = [];
    await readPicture(pictureOf(300, 300));
    expect(sizes).toEqual([[300, 300]]);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(3);
  });

  it("is done with the first code", async () => {
    scanImage.mockRejectedValueOnce(NOTHING).mockResolvedValueOnce({ data: "a code" });
    expect(await readPicture(pictureOf(4000, 3000))).toBe("a code");
    expect(scanImage).toHaveBeenCalledTimes(2);
  });

  it("throws for a file that is no picture", async () => {
    await expect(readPicture(pictureOf(0, 0, async () => { throw new Error("no picture"); }))).rejects.toThrow();
    await expect(readPicture(pictureOf(0, 0))).rejects.toThrow();
    expect(scanImage).not.toHaveBeenCalled();
  });
});
