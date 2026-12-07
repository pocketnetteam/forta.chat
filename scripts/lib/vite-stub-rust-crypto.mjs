/**
 * Vite build plugin: keep the SDK's Rust crypto (and its ~8.5 MB base64 WASM,
 * `@matrix-org/matrix-sdk-crypto-wasm`) out of the build.
 *
 * Forta's E2E is Bastyon's Pcrypto; MatrixClient.initRustCrypto() is never
 * called. The SDK reaches Rust crypto only through `import("./rust-crypto")`
 * in `lib/client.js`, so that one import resolves to a stub whose
 * initRustCrypto() throws. The SDK itself is untouched (the fork is shared
 * with bastyon-chat). Stubbing the WASM package directly would not work:
 * `rust-crypto/*` import named exports from it.
 *
 * As a guard, the build fails if any emitted chunk still contains the WASM
 * package — e.g. a new SDK import path into Rust crypto.
 *
 * Build only: the dev server pre-bundles deps with esbuild and serves the real
 * (lazy, never loaded) chunk, which is fine.
 */

export const RUST_CRYPTO_STUB_ID = "\0forta:rust-crypto-stub";

export const RUST_CRYPTO_STUB_CODE = `export async function initRustCrypto() {
  throw new Error("[matrix] Rust crypto is not bundled in Forta Chat: E2E uses Pcrypto");
}
`;

const SDK_CLIENT = /[\\/]matrix-js-sdk-bastyon[\\/]lib[\\/]client\.js$/;
const RUST_CRYPTO_SPECIFIERS = new Set(["./rust-crypto", "./rust-crypto/index", "./rust-crypto/index.js"]);
const WASM_PACKAGE = /[\\/]@matrix-org[\\/]matrix-sdk-crypto-wasm[\\/]/;

/** @returns {import("vite").Plugin} */
export function stubRustCrypto() {
  return {
    name: "forta-stub-rust-crypto",
    enforce: "pre",
    apply: "build",
    resolveId(source, importer) {
      if (!importer || !RUST_CRYPTO_SPECIFIERS.has(source)) return null;
      return SDK_CLIENT.test(importer.split("?")[0]) ? RUST_CRYPTO_STUB_ID : null;
    },
    load(id) {
      return id === RUST_CRYPTO_STUB_ID ? RUST_CRYPTO_STUB_CODE : null;
    },
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type !== "chunk") continue;
        const leaked = Object.keys(output.modules).find((id) => WASM_PACKAGE.test(id));
        if (leaked) {
          this.error(
            `[forta-stub-rust-crypto] ${output.fileName} bundles ${leaked}: ` +
              "a new import path reaches the SDK's Rust crypto WASM. Stub it here.",
          );
        }
      }
    },
  };
}
