/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_TENANT_ID?: string;
  readonly VITE_TURNSTILE_SITE_KEY?: string;
  readonly VITE_REGISTER_VIA?: 'edge' | 'rpc';
  readonly VITE_DEV_MOCK_MODE?: string;
  readonly VITE_ENABLE_SANDBOX_SEED?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

