# LAME 3.100 (WebAssembly)

`lame-3.100.wasm` encodes outgoing voice messages, see `../voice-to-mp3.ts`.

- Origin: `wasm/mp3.wasm` of the npm package `wasm-media-encoders` 0.7.0, unmodified.
  SHA-256 `85e81719250b9a667b1258143f689dda70e3e57a7e7c29ab0b4cef65c8f6eb9a`.
- Only this file is taken: the JavaScript of the package carries two encoders inside
  (780 KB), and `lame-encoder.ts` needs six functions.
- It uses no instruction newer than the first version of WebAssembly, so every WebView
  that has WebAssembly at all (Chrome 57, iOS 11) can run it.
- License: LAME is under the LGPL. It must stay a file of its own that a user can replace,
  and `public/licenses/lame/` must stay in every build.
