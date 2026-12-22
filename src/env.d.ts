/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_BASE_URL: string;
  readonly VITE_DEFAULT_PRIVATEKEY: string;
  readonly VITE_BUG_REPORT_TOKEN: string;
  /** Short git SHA (or timestamp) injected at build — compared to dist/version.json. */
  readonly VITE_BUILD_ID: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
