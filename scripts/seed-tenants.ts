/**
 * Seed tenant BARU di Cloudflare D1 (0 warga, siap menerima pendaftar #0001).
 *
 *   npx tsx scripts/seed-tenants.ts wakandacity            → seed 1 tenant
 *   npx tsx scripts/seed-tenants.ts --all                  → seed semua tenant kecuali republikkonoha
 *   npx tsx scripts/seed-tenants.ts wakandacity --sql-only → hanya tulis d1/seed/<id>.sql
 *   npx tsx scripts/seed-tenants.ts --secret <id> <PIN>    → set PIN admin (#admin) tenant tsb (min. 8 karakter)
 *
 * Idempoten: menjalankan ulang hanya menyegarkan branding/config & katalog; counter warga, saldo, proyek
 * yang sedang berjalan TIDAK direset. Republik Konoha tidak pernah disentuh (datanya hasil migrasi).
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TENANTS, TENANT_IDS } from '../src/config/tenants';
import { tenantWorld } from '../src/configs/tenantWorld';
import { plotPrice } from '../server/game';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DB = 'negara-virtual-d1';
const WRANGLER = 'wrangler@4.170.0';
const PROTECTED = 'republikkonoha';

/** Katalog properti = sama persis dengan Republik Konoha (sistem identik). */
const PROPERTY_TYPES = [
  { id: 'gerobak_lapak', name: 'Gerobak / Lapak RT', emoji: '🛒', price: 80, daily_bonus: 5, sort: 1 },
  { id: 'warung_madura', name: 'Warung Madura Mini', emoji: '🏪', price: 150, daily_bonus: 12, sort: 2 },
  { id: 'rumah_kavling', name: 'Rumah Kavling RT', emoji: '🏠', price: 350, daily_bonus: 30, sort: 3 },
  { id: 'ruko_distrik', name: 'Ruko Distrik Kota', emoji: '🏬', price: 800, daily_bonus: 75, sort: 4 },
  { id: 'mansion_konglo', name: 'Mansion Konglomerat', emoji: '🏰', price: 2000, daily_bonus: 200, sort: 5 },
];

const q = (v: unknown) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

function fail(msg: string): never {
  console.error(`\n✗ ${msg}\n`);
  process.exit(1);
}

function d1File(file: string): void {
  const r = spawnSync('npx', ['-y', WRANGLER, 'd1', 'execute', DB, '--remote', '--yes', '--file', file], {
    cwd: root,
    shell: process.platform === 'win32',
    stdio: 'inherit',
  });
  if (r.status !== 0) fail(`wrangler d1 execute gagal untuk ${file}`);
}

/** Kavling Ring 1 — algoritma identik dengan nv_ensure_plots (server/game.ts ensurePlots). */
function ring1Plots(tenant: string, cfg: ReturnType<typeof tenantWorld>): string[] {
  const out: string[] = [];
  const core = cfg.map.coreRadius;
  const layers = cfg.map.layersPerRing;
  const ring = 1;
  for (let layer = 0; layer < layers; layer++) {
    const d = core + (ring - 1) * layers + layer + 1;
    const cells: Array<[number, number]> = [];
    for (let g = -d; g <= d; g++) cells.push([g, -d]);
    for (let g = -d + 1; g <= d; g++) cells.push([d, g]);
    for (let g = d - 1; g >= -d; g--) cells.push([g, d]);
    for (let g = d - 1; g >= -d + 1; g--) cells.push([-d, g]);
    const price = plotPrice(cfg as unknown as Record<string, unknown>, ring, layer);
    cells.forEach(([gx, gy], i) => {
      const code = `R${ring}-${String.fromCharCode(65 + layer)}${String(i + 1).padStart(3, '0')}`;
      out.push(
        `INSERT OR IGNORE INTO land_plots (id, tenant_id, plot_code, ring_level, grid_x, grid_y, price, building_level) VALUES (${q(crypto.randomUUID())}, ${q(tenant)}, ${q(code)}, ${ring}, ${gx}, ${gy}, ${price}, 0);`,
      );
    });
  }
  return out;
}

function seedSql(id: string): string {
  const t = TENANTS[id];
  const cfg = tenantWorld(id);
  const first = cfg.projects[0];
  const lines = [
    `-- Seed tenant ${t.name} (${t.domain}) — dihasilkan scripts/seed-tenants.ts`,
    `INSERT INTO world_states (tenant_id, display_name, ig_account_handle, config, last_citizen_number, day_number, current_ring_unlocked,
       active_project_id, active_project_goal, active_project_funding, completed_projects, president_announcement)
     VALUES (${q(id)}, ${q(t.name)}, ${q(t.igHandle)}, ${q(JSON.stringify(cfg))}, 0, 1, 1, ${q(first.id)}, ${first.goal}, 0, '[]', '')
     ON CONFLICT (tenant_id) DO UPDATE SET
       display_name = excluded.display_name,
       ig_account_handle = excluded.ig_account_handle,
       config = excluded.config,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now');`,
    ...PROPERTY_TYPES.map(
      (p) =>
        `INSERT INTO property_types (tenant_id, id, name, emoji, price, daily_bonus, sort) VALUES (${q(id)}, ${q(p.id)}, ${q(p.name)}, ${q(p.emoji)}, ${p.price}, ${p.daily_bonus}, ${p.sort})
         ON CONFLICT (tenant_id, id) DO UPDATE SET name = excluded.name, emoji = excluded.emoji, price = excluded.price, daily_bonus = excluded.daily_bonus, sort = excluded.sort;`,
    ),
    ...ring1Plots(id, cfg),
  ];
  return `${lines.join('\n')}\n`;
}

async function pbkdf2(secret: string): Promise<string> {
  const iter = 20000;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256));
  const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');
  return `pbkdf2$${iter}$${b64(salt)}$${b64(bits)}`;
}

async function main() {
  const args = process.argv.slice(2);
  const outDir = join(root, 'd1', 'seed');
  mkdirSync(outDir, { recursive: true });

  if (args[0] === '--secret') {
    const [, id, secret] = args;
    if (!id || !TENANTS[id]) fail(`Tenant "${id}" tidak ada di src/config/tenants.ts`);
    if (!secret || secret.length < 8) fail('PIN admin minimal 8 karakter.');
    const file = join(outDir, `.secret_${id}.sql`);
    writeFileSync(
      file,
      `INSERT INTO world_secrets (tenant_id, admin_secret_hash, failed_attempts, locked_until) VALUES (${q(id)}, ${q(await pbkdf2(secret))}, 0, NULL)
       ON CONFLICT (tenant_id) DO UPDATE SET admin_secret_hash = excluded.admin_secret_hash, failed_attempts = 0, locked_until = NULL;\n`,
    );
    d1File(`d1/seed/.secret_${id}.sql`);
    console.log(`✓ PIN admin ${id} diperbarui (buka https://${TENANTS[id].domain}/#admin).`);
    return;
  }

  const sqlOnly = args.includes('--sql-only');
  const ids = args.includes('--all') ? TENANT_IDS.filter((x) => x !== PROTECTED) : args.filter((a) => !a.startsWith('--'));
  if (!ids.length) fail('Sebutkan tenant_id atau --all.');
  for (const id of ids) {
    if (!TENANTS[id]) fail(`Tenant "${id}" tidak ada di src/config/tenants.ts (${TENANT_IDS.join(', ')})`);
    if (id === PROTECTED) fail('republikkonoha tidak di-seed ulang (datanya hasil migrasi Supabase).');
  }
  for (const id of ids) {
    const file = join(outDir, `${id}.sql`);
    writeFileSync(file, seedSql(id));
    console.log(`→ d1/seed/${id}.sql`);
    if (!sqlOnly) d1File(`d1/seed/${id}.sql`);
  }
  console.log(`\n✓ ${ids.length} tenant siap (0 warga).`);
}

void main();
