import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createLoginQrPayload, parseLoginQrPayload } from "./login-qr";
import { createKeyPair } from "@/entities/auth/model/key-pair";
import { create as createQr } from "qrcode";

// Exercise the exact Bitcoin library shipped to Web/Capacitor, including its WIF network.
const context = { window: {} as { bitcoin: BitcoinLib }, Uint8Array, ArrayBuffer };
const bundleRequire = runInNewContext(
  readFileSync("public/js/lib/pocketnet/btc17.js", "utf8"), context,
) as (id: number) => { Buffer: typeof Buffer };
const BitcoinBuffer = bundleRequire(47).Buffer;
const PRIVATE_HEX = "01".padStart(64, "0"); // Public test fixture; never use as a real account.
const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

beforeAll(() => {
  vi.stubGlobal("bitcoin", context.window.bitcoin);
  vi.stubGlobal("Buffer", BitcoinBuffer);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterAll(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("private-key login QR contract", () => {
  it("round-trips the actual encoded QR pixels through the shipped scanner fallback", async () => {
    const payload = createLoginQrPayload(PRIVATE_HEX);
    const qr = createQr(payload, { errorCorrectionLevel: "M" });
    const scale = 6;
    const size = (qr.modules.size + 8) * scale;
    const pixels = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const row = Math.floor(y / scale) - 4;
        const col = Math.floor(x / scale) - 4;
        const isDark = row >= 0 && col >= 0 && row < qr.modules.size && col < qr.modules.size && qr.modules.get(row, col);
        const offset = (y * size + x) * 4;
        pixels[offset] = pixels[offset + 1] = pixels[offset + 2] = isDark ? 0 : 255;
        pixels[offset + 3] = 255;
      }
    }
    // Capture the browser worker's Blob and execute its real decoder in Node.
    let workerCode = "";
    runInNewContext(readFileSync("node_modules/qr-scanner/qr-scanner-worker.min.js", "utf8")
      .replace("export const", "const") + "\ncreateWorker();", {
      Blob: class { constructor(chunks: string[]) { workerCode = chunks.join(""); } },
      URL: { createObjectURL: () => "blob:test" }, Worker: class {},
    });
    const postMessage = vi.fn();
    const self = { postMessage, onmessage: (_event: unknown) => {} };
    runInNewContext(workerCode, { self, Uint8ClampedArray, Uint8Array });
    self.onmessage({ data: { id: 1, type: "decode", data: { data: pixels, width: size, height: size } } });
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "qrResult", data: payload }));
    await expect(parseLoginQrPayload(postMessage.mock.calls[0][0].data)).resolves.toBe(payload.slice(8));
  });

  it("exports the stored hex as WIF and preserves the exact key and public identity", async () => {
    const payload = createLoginQrPayload(PRIVATE_HEX);
    expect(payload).toMatch(/^private:[1-9A-HJ-NP-Za-km-z]{51,52}$/);
    const credential = await parseLoginQrPayload(payload);
    expect(createKeyPair(credential).privateKey.toString("hex")).toBe(PRIVATE_HEX);
    expect(createKeyPair(credential).publicKey.toString("hex"))
      .toBe(createKeyPair(PRIVATE_HEX).publicKey.toString("hex"));
  });

  it("accepts hex and mnemonic formats already supported by login", async () => {
    await expect(parseLoginQrPayload(`private: ${PRIVATE_HEX}\n`)).resolves.toBe(PRIVATE_HEX);
    await expect(parseLoginQrPayload(`private:${MNEMONIC}`)).resolves.toBe(MNEMONIC);
  });

  it.each([
    "", "private:", "private: ", PRIVATE_HEX, `PRIVATE:${PRIVATE_HEX}`,
    `https://forta.chat/?private:${PRIVATE_HEX}`, ` private:${PRIVATE_HEX}`,
    `private:${PRIVATE_HEX}trailing-garbage`, `private:${"0".repeat(64)}`,
    `private:${"f".repeat(64)}`, "private:not a real mnemonic",
    `private:${"a".repeat(513)}`,
  ])("rejects malformed or unrelated payload %s", async (payload) => {
    await expect(parseLoginQrPayload(payload)).rejects.toThrow("Invalid login QR");
  });

  it("checks WIF checksum and does not expose a failed credential in errors", async () => {
    const payload = createLoginQrPayload(PRIVATE_HEX);
    const badPayload = payload.slice(0, -1) + (payload.endsWith("1") ? "2" : "1");
    await expect(parseLoginQrPayload(badPayload)).rejects.toThrow(/^Invalid login QR$/);
  });
});
