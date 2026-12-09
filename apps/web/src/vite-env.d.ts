/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_HOSTED?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** Build-time sentinel from vite.config: which behaviour this bundle carries. */
declare const __DCAT_BUILD_KIND__: 'hosted' | 'local';
