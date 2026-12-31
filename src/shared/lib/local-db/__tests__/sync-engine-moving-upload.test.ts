/** An upload whose bytes still move is never stopped by the stall detection,
 *  whatever its transport reports. Real SyncEngine and real uploadMediaViaTorFile;
 *  only the uplink and the native plugin are simulated. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import { MessageType } from "@/entities/chat/model/types";
import type { LocalAttachment } from "../schema";
import {
  createOutboundHarness, DEFAULT_ROOM_ID, DEFAULT_SENDER, disposeSyncEngineHarness, networkFault, seedRoom,
  type OutboundHarness,
} from "./sync-engine-test-helpers";

type Progress = (p: { loaded: number; total: number }) => void;
const matrix = {
  isReady: vi.fn(() => true),
  sendEncryptedText: vi.fn(async (_room: string, _content: Record<string, unknown>, id: string) => "$" + id),
  uploadContent: vi.fn<(blob: Blob, progress: Progress, signal: AbortSignal) => Promise<string>>(),
};
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));

const native = vi.hoisted(() => ({
  upload: vi.fn<(o: { onProgress?: (percent: number) => void }) => Promise<string>>(),
}));
vi.mock("@/shared/lib/file-transfer/file-transfer-service", () => ({ fileTransferService: native }));
vi.mock("@/shared/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/lib/platform")>()), isAndroid: true, isNative: true,
}));
vi.mock("@/shared/lib/tor/tor-service", () => ({
  torService: {
    mode: { value: "auto" }, isReady: { value: true }, initFailed: { value: false },
    matrixBaseUrl: "http://127.0.0.1:8181",
  },
}));
vi.mock("@capacitor/filesystem", () => ({
  Directory: { Cache: "CACHE" },
  Filesystem: {
    writeFile: vi.fn(async () => undefined),
    getUri: vi.fn(async () => ({ uri: "file://cache/upload.bin" })),
    deleteFile: vi.fn(async () => undefined),
  },
}));

const KB = 1024;
const MB = 1024 * KB;

describe("SyncEngine — an upload that keeps moving", () => {
  let h: OutboundHarness;
  let log: string[];

  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal("FileReader", class {
      result = "data:;base64,AAAA";
      onloadend: (() => void) | null = null;
      readAsDataURL() { queueMicrotask(() => this.onloadend?.()); }
    });
    matrix.sendEncryptedText.mockClear();
    matrix.uploadContent.mockReset();
    native.upload.mockReset();
    log = [];
    h = createOutboundHarness({ cryptoPreset: "publicPlaintext" });
    await h.db.open();
    await seedRoom(h.db);
    // Keep setImmediate real for fake-indexeddb.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await disposeSyncEngineHarness(h);
  });

  /** One POST that moves `rate` bytes every second and can lose its socket at `dropAt`. */
  function transfer(size: number, rate: number, opts: {
    signal?: AbortSignal; onBytes?: (sent: number) => void; dropAt?: number;
  } = {}): Promise<void> {
    const { signal, onBytes, dropAt = Infinity } = opts;
    return new Promise((resolve, reject) => {
      let sent = 0;
      const end = (line: string) => {
        clearInterval(timer);
        signal?.removeEventListener("abort", onAbort);
        log.push(line);
      };
      const onAbort = () => {
        end(`stopped by the app at ${Math.round((sent / size) * 100)} %`);
        reject(new DOMException("aborted", "AbortError"));
      };
      const timer = setInterval(() => {
        sent = Math.min(size, sent + rate);
        onBytes?.(sent);
        if (sent >= dropAt) { end("connection lost"); reject(networkFault("connection")); }
        else if (sent >= size) { end("complete"); resolve(); }
      }, 1000);
      signal?.addEventListener("abort", onAbort);
    });
  }

  async function deliver(size: number, mimeType: string, msgtype: string, type: MessageType) {
    const msg = await h.messages.createLocal({
      roomId: DEFAULT_ROOM_ID, senderId: DEFAULT_SENDER, content: "file", type,
      localBlobUrl: "blob:x", fileInfo: { url: "blob:x", name: "file", type: mimeType, size },
    });
    const attachmentId = await h.db.attachments.add({
      messageLocalId: msg.localId, status: "local", size, localBlob: new Blob(["x"]),
    });
    // A blob that only claims its size: storing 25 MB in every test run is not needed.
    const blob = new Blob(["x"], { type: mimeType });
    Object.defineProperty(blob, "size", { value: size });
    const stored = await h.db.attachments.get(attachmentId) as LocalAttachment;
    vi.spyOn(h.db.attachments, "get").mockResolvedValue({ ...stored, localBlob: blob });
    await h.engine.enqueue("send_file", DEFAULT_ROOM_ID, { fileName: "file", mimeType, msgtype, attachmentId }, msg.clientId);
    for (let second = 0; second < 1800; second++) {
      await vi.advanceTimersByTimeAsync(1000);
      const status = (await h.messages.getByClientId(msg.clientId))?.status;
      if (status === "synced" || status === "failed") return status;
    }
    return "waiting";
  }

  it("is left alone after a lost connection made it start over", async () => {
    const size = 25 * MB;
    let posts = 0;
    matrix.uploadContent.mockImplementation(async (_blob, progress, signal) => {
      posts++;
      await transfer(size, 200 * KB, {
        signal, onBytes: loaded => progress({ loaded, total: size }), dropAt: posts === 1 ? size * 0.8 : Infinity,
      });
      return "mxc://server/video";
    });

    expect(await deliver(size, "video/mp4", "m.file", MessageType.video)).toBe("synced");
    expect(log).toEqual(["connection lost", "complete"]);
  }, 60_000);

  it("is delivered through the native Tor upload, whose progress is an estimate", async () => {
    const { shouldUseNativeTorUpload, uploadMediaViaTorFile } = await import("@/shared/lib/file-transfer/tor-media-transfer");
    const size = 10 * MB + 13;
    expect(shouldUseNativeTorUpload(size)).toBe(true);
    // The proxy on the phone takes the whole file at once; there is no cancel call.
    native.upload.mockImplementation(async ({ onProgress }) => {
      onProgress?.(100);
      await transfer(size, 50 * KB);
      return '{"content_uri":"mxc://server/video"}';
    });
    matrix.uploadContent.mockImplementation((blob, onProgress, signal) => uploadMediaViaTorFile({
      blob, mimeType: "video/mp4", getUploadEndpoint: () => ({ url: "https://server/upload", authorization: "x" }),
      onProgress, signal,
    }));

    expect(await deliver(size, "video/mp4", "m.file", MessageType.video)).toBe("synced");
    expect(log).toEqual(["complete"]);
  }, 60_000);

  it("is delivered through the service worker and Tor, which report no progress", async () => {
    matrix.uploadContent.mockImplementation(async (_blob, _progress, signal) => {
      await transfer(MB, 15 * KB, { signal });
      return "mxc://server/photo";
    });

    expect(await deliver(MB, "image/jpeg", "m.image", MessageType.image)).toBe("synced");
    expect(log).toEqual(["complete"]);
  }, 60_000);
});
