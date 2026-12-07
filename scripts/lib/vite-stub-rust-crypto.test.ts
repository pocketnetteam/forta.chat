import { describe, it, expect, vi } from "vitest";
import {
  stubRustCrypto,
  RUST_CRYPTO_STUB_ID,
  RUST_CRYPTO_STUB_CODE,
} from "./vite-stub-rust-crypto.mjs";

// The plugin keeps the SDK's never-used Rust crypto WASM (~8.5 MB) out of
// the build: the SDK's one lazy import of it resolves to a throwing stub, and
// the build fails if the WASM package reaches a chunk some other way.

const CLIENT_POSIX = "/repo/node_modules/matrix-js-sdk-bastyon/lib/client.js";
const CLIENT_WIN = "C:\\repo\\node_modules\\matrix-js-sdk-bastyon\\lib\\client.js";

type Hook = (...args: unknown[]) => unknown;
const plugin = stubRustCrypto() as unknown as {
  name: string;
  apply: string;
  enforce: string;
  resolveId: Hook;
  load: Hook;
  generateBundle: Hook;
};

describe("stubRustCrypto", () => {
  it("runs before other resolvers and only in builds", () => {
    expect(plugin.enforce).toBe("pre");
    expect(plugin.apply).toBe("build");
  });

  it("redirects the SDK client's rust-crypto import to the stub", () => {
    for (const source of ["./rust-crypto", "./rust-crypto/index.js"]) {
      expect(plugin.resolveId(source, CLIENT_POSIX)).toBe(RUST_CRYPTO_STUB_ID);
      expect(plugin.resolveId(source, CLIENT_WIN)).toBe(RUST_CRYPTO_STUB_ID);
      expect(plugin.resolveId(source, `${CLIENT_POSIX}?v=1`)).toBe(RUST_CRYPTO_STUB_ID);
    }
  });

  it("leaves every other import alone", () => {
    // constants are a static import the client needs for real
    expect(plugin.resolveId("./rust-crypto/constants", CLIENT_POSIX)).toBeNull();
    // same specifier from another file or package
    expect(plugin.resolveId("./rust-crypto", "/repo/src/foo.ts")).toBeNull();
    expect(
      plugin.resolveId("./rust-crypto", "/repo/node_modules/other-sdk/lib/client.js"),
    ).toBeNull();
    expect(plugin.resolveId("./rust-crypto", undefined)).toBeNull();
  });

  it("serves the stub module only for its own id", () => {
    expect(plugin.load(RUST_CRYPTO_STUB_ID)).toBe(RUST_CRYPTO_STUB_CODE);
    expect(plugin.load("/repo/src/main.ts")).toBeNull();
  });

  it("the stub exports initRustCrypto that rejects", async () => {
    const url = `data:text/javascript,${encodeURIComponent(RUST_CRYPTO_STUB_CODE)}`;
    const mod = (await import(/* @vite-ignore */ url)) as { initRustCrypto: () => Promise<unknown> };
    await expect(mod.initRustCrypto()).rejects.toThrow(/not bundled/);
  });

  it("fails the build when a chunk still bundles the WASM package", () => {
    const error = vi.fn((msg: string) => {
      throw new Error(msg);
    });
    const bundle = {
      "assets/index.js": {
        type: "chunk",
        fileName: "assets/index.js",
        modules: {
          "/repo/node_modules/@matrix-org/matrix-sdk-crypto-wasm/index.mjs": {},
        },
      },
    };
    expect(() => plugin.generateBundle.call({ error }, {}, bundle)).toThrow(/matrix-sdk-crypto-wasm/);
  });

  it("passes a bundle without the WASM package (Windows paths too)", () => {
    const error = vi.fn();
    const bundle = {
      "assets/matrix.js": {
        type: "chunk",
        fileName: "assets/matrix.js",
        modules: { "C:\\repo\\node_modules\\matrix-js-sdk-bastyon\\lib\\client.js": {} },
      },
      "assets/app.css": { type: "asset", fileName: "assets/app.css" },
    };
    plugin.generateBundle.call({ error }, {}, bundle);
    expect(error).not.toHaveBeenCalled();
  });
});
