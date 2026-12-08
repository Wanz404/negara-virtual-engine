#!/usr/bin/env node
/**
 * Deploy 1 / beberapa / semua tenant ke Cloudflare Pages (1 codebase → <tenant_id>.pages.dev, 1 D1 bersama).
 *
 *   npm run deploy:tenant wakandacity          → 1 tenant
 *   npm run deploy:tenant kota62 negeriwano      → beberapa tenant
 *   npm run deploy:all                         → semua tenant berurutan (update fitur global)
 *   npm run deploy:tenant wakandacity -- --branch=uji → deploy preview (uji.<id>.pages.dev), production tak tersentuh
 *
 * Per tenant:
 *   1. Validasi tenant_id ada di src/config/tenants.ts
 *   2. `npm run build` dengan VITE_TENANT_ID=<id> (judul, meta, tema, nama tempat, IG, TV disuntik saat build)
 *   3. Buat proyek Pages <id> bila belum ada (Pages klasik, --force)
 *   4. Tulis wrangler.toml sementara → binding D1 "DB" (negara-virtual-d1) + env TENANT_ID=<id> ikut terpasang
 *      otomatis di deployment (tidak perlu klik Dashboard), lalu `wrangler pages deploy`
 *   5. Hapus wrangler.toml sementara
 *
 * Turnstile: widget hanya disuntik bila tenant tercantum di env TURNSTILE_TENANTS (dipisah koma) DAN
 * VITE_TURNSTILE_SITE_KEY terisi. Pastikan juga secret-nya diset: `npx wrangler pages secret put TURNSTILE_SECRET_KEY --project-name <id>`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER = 'wrangler@4.170.0';
const D1_NAME = 'negara-virtual-d1';
const D1_ID = '71ad4b05-10ad-4d1e-ab2b-6314e6e74e95';
const TOML = join(root, 'wrangler.toml');

function fail(msg) {
  if (existsSync(TOML) && readFileSync(TOML, 'utf8').includes('# deploy-tenant.mjs')) rmSync(TOML);
  console.error(`\n✗ ${msg}\n`);
  process.exit(1);
}

function run(cmd, args, env = {}, capture = false) {
  const res = spawnSync(cmd, args, {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: capture ? ['inherit', 'pipe', 'pipe'] : 'inherit',
    shell: process.platform === 'win32',
    encoding: 'utf8',
  });
  if (capture) {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
  }
  return { code: res.status ?? 1, out: `${res.stdout ?? ''}\n${res.stderr ?? ''}` };
}

function loadEnvFile(file) {
  const out = {};
  if (!existsSync(file)) return out;
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const i = line.indexOf('=');
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

/** Ambil daftar tenant dari src/config/tenants.ts (tanpa perlu menjalankan TypeScript). */
function tenantIds() {
  const src = readFileSync(join(root, 'src', 'config', 'tenants.ts'), 'utf8');
  const block = src.slice(src.indexOf('export const TENANTS'));
  return [...block.matchAll(/^ {2}([a-z0-9]+): \{$/gm)].map((m) => m[1]);
}

/** tenant_id → nama proyek Pages (= subdomain dari `domain:`; beda bila nama <id>.pages.dev bentrok global). */
function projectOf(id) {
  const src = readFileSync(join(root, 'src', 'config', 'tenants.ts'), 'utf8');
  const block = src.slice(src.indexOf(`\n  ${id}: {`));
  const m = block.match(/domain: '([a-z0-9-]+)\.pages\.dev'/);
  return m ? m[1] : id;
}

/** Wrangler versi baru kadang menulis wrangler.jsonc / mengubah vite.config.ts. Hentikan bila itu terjadi. */
function assertUntouched() {
  const touched = ['wrangler.jsonc', 'wrangler.json'].filter((f) => existsSync(join(root, f)));
  const vite = readFileSync(join(root, 'vite.config.ts'), 'utf8');
  if (touched.length || vite.includes('@cloudflare/vite-plugin')) fail(`Wrangler mengubah file proyek (${touched.join(', ') || 'vite.config.ts'}). Kembalikan dengan git lalu ulangi.`);
}

const all = tenantIds();
const args = process.argv.slice(2);
const ids = args.includes('--all') ? all : args.filter((a) => !a.startsWith('-'));
if (!ids.length) fail(`Sebutkan tenant_id, mis. \`npm run deploy:tenant wakandacity\`, atau \`npm run deploy:all\`. Pilihan: ${all.join(', ')}`);
const unknown = ids.filter((x) => !all.includes(x));
if (unknown.length) fail(`tenant_id tidak dikenal: ${unknown.join(', ')}. Tambahkan dulu di src/config/tenants.ts. Pilihan: ${all.join(', ')}`);
if (existsSync(TOML) && !readFileSync(TOML, 'utf8').includes('# deploy-tenant.mjs')) fail('wrangler.toml milikmu sendiri sudah ada — pindahkan dulu (skrip ini menulis wrangler.toml sementara).');

const fileEnv = loadEnvFile(join(root, '.env.production.local'));
const siteKey = process.env.VITE_TURNSTILE_SITE_KEY ?? fileEnv.VITE_TURNSTILE_SITE_KEY ?? '';
const turnstileTenants = String(process.env.TURNSTILE_TENANTS ?? fileEnv.TURNSTILE_TENANTS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const branchArg = args.find((a) => a.startsWith('--branch='));
const BRANCH = branchArg ? branchArg.slice(9) : 'main';
if (!/^[a-z0-9-]+$/.test(BRANCH)) fail(`--branch tidak valid: ${BRANCH}`);

const results = [];
for (const id of ids) {
  const project = projectOf(id);
  console.log(`\n━━━ ${id} → Cloudflare Pages "${project}" (D1 ${D1_NAME}, TENANT_ID=${id}) ━━━`);

  // 1) Build
  const b = run('npm', ['run', 'build'], {
    VITE_TENANT_ID: id,
    VITE_TURNSTILE_SITE_KEY: turnstileTenants.includes(id) ? siteKey : '',
    VITE_DEV_MOCK_MODE: 'false',
    VITE_ENABLE_SANDBOX_SEED: 'false',
  });
  if (b.code !== 0) fail(`Build ${id} gagal.`);
  const html = readFileSync(join(root, 'dist', 'index.html'), 'utf8');
  if (!html.includes(`https://${project}.pages.dev/`)) fail(`dist/index.html bukan build tenant ${id}. Deploy dibatalkan.`);

  // 2) Proyek Pages
  const c = run('npx', ['-y', WRANGLER, 'pages', 'project', 'create', project, '--production-branch=main', '--force'], {}, true);
  assertUntouched();
  if (c.code !== 0 && !/already exists|8000002/i.test(c.out)) {
    if (/not logged in|authentication|login|CLOUDFLARE_API_TOKEN/i.test(c.out)) fail('Wrangler belum login. Jalankan `npx wrangler login`.');
    fail(`Gagal membuat proyek Pages "${project}".`);
  }

  // 3) Binding D1 + TENANT_ID via wrangler.toml sementara
  writeFileSync(
    TOML,
    [
      '# deploy-tenant.mjs — file sementara, dihapus otomatis setelah deploy',
      `name = "${project}"`,
      'pages_build_output_dir = "./dist"',
      'compatibility_date = "2025-11-01"',
      '',
      '[vars]',
      `TENANT_ID = "${id}"`,
      '',
      '[[d1_databases]]',
      'binding = "DB"',
      `database_name = "${D1_NAME}"`,
      `database_id = "${D1_ID}"`,
      '',
    ].join('\n'),
  );
  const d = run('npx', ['-y', WRANGLER, 'pages', 'deploy', '--project-name', project, '--branch', BRANCH, '--commit-dirty=true'], {}, true);
  rmSync(TOML, { force: true });
  assertUntouched();
  if (d.code !== 0) fail(`Deploy ${id} gagal.`);
  const urls = [...new Set(d.out.match(/https:\/\/[a-z0-9.-]+\.pages\.dev/gi) ?? [])];
  results.push({ id, project, urls });
}

console.log('\n✅ Selesai');
for (const r of results) console.log(`  • ${r.id}: https://${r.project}.pages.dev  (deployment: ${r.urls.join(', ') || '-'})`);
console.log('\nCek: https://<id>.pages.dev/api/snapshot → "world_id" harus = <id>.');
