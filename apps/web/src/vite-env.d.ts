/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_AHUB_EVAL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare const __AHUB_WEB_VERSION__: string;
