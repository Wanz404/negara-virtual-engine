import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { DEFAULT_TENANT_ID, TENANTS, type TenantConfig } from './src/config/tenants';

/** Aset emote mentah (JPG ~1MB/file) hanya bahan scripts/process-emotes.py — jangan ikut ter-deploy. */
function stripRawEmotes(): Plugin {
  let outDir = 'dist';
  return {
    name: 'strip-raw-emotes',
    apply: 'build',
    configResolved(c) {
      outDir = resolve(c.root, c.build.outDir);
    },
    closeBundle() {
      rmSync(resolve(outDir, 'assets/emotes/raw'), { recursive: true, force: true });
    },
  };
}

const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Suntik branding tenant ke index.html saat build: <title>, meta description, theme-color, og:*, CSS variables tema. */
function tenantHtml(t: TenantConfig): Plugin {
  return {
    name: 'tenant-html',
    transformIndexHtml(html) {
      const title = `${t.name} — ${t.tagline}`;
      const vars = Object.entries({
        '--w-primary': t.theme.primary,
        '--w-accent': t.theme.accent,
        '--w-bg': t.theme.background,
        '--w-surface': t.theme.surface,
        '--w-text': t.theme.text,
        '--w-muted': t.theme.muted,
        '--w-ground': t.theme.ground,
        '--w-road': t.theme.road,
      })
        .map(([k, v]) => `${k}:${v}`)
        .join(';');
      return html
        .replace(/<title>[^<]*<\/title>/, `<title>${esc(title)}</title>`)
        .replace(/(<meta name="description" content=")[^"]*(")/, `$1${esc(t.description)}$2`)
        .replace(/(<meta name="theme-color" content=")[^"]*(")/, `$1${t.theme.primary}$2`)
        .replace(
          '</head>',
          `    <meta property="og:title" content="${esc(t.name)}" />
    <meta property="og:description" content="${esc(t.description)}" />
    <meta property="og:url" content="https://${t.domain}/" />
    <meta property="og:site_name" content="${esc(t.name)}" />
    <style>:root{${vars}}</style>
  </head>`,
        );
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const tenantId = (process.env.VITE_TENANT_ID || env.VITE_TENANT_ID || DEFAULT_TENANT_ID).trim();
  const tenant = TENANTS[tenantId];
  if (!tenant) {
    throw new Error(`VITE_TENANT_ID "${tenantId}" tidak ada di src/config/tenants.ts (${Object.keys(TENANTS).join(', ')})`);
  }

  return {
    plugins: [react(), tailwindcss(), stripRawEmotes(), tenantHtml(tenant)],
    define: {
      'import.meta.env.VITE_TENANT_ID': JSON.stringify(tenantId),
    },
    server: {
      port: 5173,
      host: true,
      // `npm run dev` → API D1 lokal dari `npm run dev:api` (wrangler pages dev, port 8788).
      proxy: { '/api': { target: 'http://127.0.0.1:8788', changeOrigin: true } },
    },
    build: {
      target: 'es2020',
      sourcemap: false,
      rollupOptions: {
        output: {
          manualChunks: {
            react: ['react', 'react-dom'],
          },
        },
      },
    },
  };
});
