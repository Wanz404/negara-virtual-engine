/**
 * Aturan permainan — port 1:1 dari fungsi PL/pgSQL Supabase (nv_*). Semua aturan dibaca dari
 * world_states.config (JSON) milik tenant, persis seperti sebelumnya. Jangan ubah perilaku di sini
 * tanpa alasan: semua tenant memakai sistem yang SAMA.
 */
import { ApiErr, type Ctx, type D1PreparedStatement, type Row, int, parseJson } from './core';
import { PROFANITY_WORDS } from './profanityWords';

export type Config = Record<string, any>;

// ---------------------------------------------------------------------------
// Teks
// ---------------------------------------------------------------------------
/** nv_clean_text: rapikan spasi (PG \s = [ \t\n\r\f\v]) lalu btrim spasi. */
export const cleanText = (t: unknown): string =>
  String(t ?? '')
    .replace(/[ \t\n\r\f\v]+/g, ' ')
    .replace(/^ +| +$/g, '');

/** gchat_strip_invisible */
export const stripInvisible = (t: unknown): string => String(t ?? '').replace(/[​-‏‪-‮⁠-⁯﻿]/g, '');

/** nv_has_bad_chars: [[:cntrl:]<>{}|`"[]\] */
export const hasBadChars = (t: string): boolean => /[\x00-\x1f\x7f<>{}|`"[\]\\]/.test(t);

const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '@': 'a', $: 's', '!': 'i' };
/** nv_normalize_filter */
export function normalizeFilter(t: string): string {
  return t
    .toLowerCase()
    .replace(/[0134578@$!]/g, (c) => LEET[c] ?? c)
    .replace(/[^a-z]/g, '')
    .replace(/(.)\1+/g, '$1');
}

/** nv_contains_profanity */
export function containsProfanity(t: string): boolean {
  const n = normalizeFilter(t);
  return PROFANITY_WORDS.some((w) => w && n.includes(w));
}

/** nv_assert_free_text */
export function assertFreeText(t: string, max: number, label: string): void {
  if (!t) throw new ApiErr(`${label} tidak boleh kosong.`);
  if ([...t].length > max) throw new ApiErr(`${label} maksimal ${max} karakter.`);
  if (hasBadChars(t)) throw new ApiErr(`${label} mengandung karakter yang tidak diizinkan.`);
  if (containsProfanity(t)) throw new ApiErr(`${label} mengandung kata yang tidak diizinkan.`);
}

/** nv_assert_ig_username */
export function assertIgUsername(ig: string): void {
  if (!ig) throw new ApiErr('Username Instagram wajib diisi.');
  if (!/^[a-z0-9._]{1,30}$/.test(ig)) throw new ApiErr('Username Instagram hanya boleh huruf, angka, titik, dan garis bawah (maks. 30).');
  if (ig.startsWith('.') || ig.endsWith('.')) throw new ApiErr('Username Instagram tidak boleh diawali/diakhiri titik.');
  if (ig.includes('..')) throw new ApiErr('Username Instagram tidak boleh berisi dua titik berturut-turut.');
}

/** lower(btrim(btrim(x), '@')) */
export const cleanIg = (v: unknown): string =>
  String(v ?? '')
    .replace(/^ +| +$/g, '')
    .replace(/^@+|@+$/g, '')
    .toLowerCase();

/** nv_fmt_wait (input: milidetik) */
export function fmtWait(waitMs: number): string {
  const s = Math.max(0, Math.ceil(waitMs / 1000));
  if (s < 60) return `${s} detik`;
  const m = Math.ceil(s / 60);
  if (m < 60) return `${m} menit`;
  return `${Math.floor(m / 60)} jam${m % 60 > 0 ? ` ${m % 60} menit` : ''}`;
}

/** nv_pad */
export const pad = (n: number, w: number): string => String(n).padStart(w, '0');
/** nv_tag: "Nama | 007" / "Nama | 2552" */
export const tag = (name: string, n: number): string => `${name} | ${n < 1000 ? pad(n, 3) : String(n)}`;

/** nv_assert_cooldown */
export function assertCooldown(ctx: Ctx, last: string | null | undefined, minutes: number, message: string): void {
  if (!last || minutes <= 0) return;
  const next = Date.parse(last) + minutes * 60_000;
  if (next > ctx.now) throw new ApiErr(`${message} Coba lagi dalam ${fmtWait(next - ctx.now)}.`);
}

// ---------------------------------------------------------------------------
// Config dunia
// ---------------------------------------------------------------------------
export const econNum = (c: Config, key: string, d: number): number => {
  const v = c?.economy?.[key];
  return v === null || v === undefined || v === '' ? d : Number(v);
};

/** nv_find_tier: tier dengan id tsb → impeachedTier → tier terakhir. */
export function findTier(c: Config, tierId: string): Row | null {
  const tiers: Row[] = Array.isArray(c?.tiers) ? c.tiers : [];
  return tiers.find((t) => t.id === tierId) ?? (c?.impeachedTier?.id === tierId ? c.impeachedTier : null) ?? tiers[tiers.length - 1] ?? null;
}

export function tierPerk(c: Config, tierId: string, perk: string): boolean {
  const v = findTier(c, tierId)?.perks?.[perk];
  return v === true || v === 'true';
}

export function tierPerkNum(c: Config, tierId: string, perk: string): number {
  const v = Number(findTier(c, tierId)?.perks?.[perk]);
  return Number.isFinite(v) ? v : 0;
}

export function findBuilding(c: Config, type: string | null | undefined): Row | null {
  if (!type) return null;
  return (Array.isArray(c?.buildings) ? c.buildings : []).find((b: Row) => b.id === type) ?? null;
}

/** nv_resolve_tier */
export function resolveTier(c: Config, n: number): Row | null {
  const tiers: Row[] = Array.isArray(c?.tiers) ? c.tiers : [];
  return (
    tiers
      .filter((t) => int(t.min) <= n && (t.max === null || t.max === undefined || int(t.max) >= n))
      .sort((a, b) => int(b.min) - int(a.min))[0] ?? null
  );
}

/** nv_number_hash: (n * 2654435761) % 2^32 */
const numberHash = (n: number): number => Number((BigInt(n) * 2654435761n) % 4294967296n);

/** nv_resolve_title */
export function resolveTitle(tier: Row, n: number): string {
  const offset = n - int(tier.min);
  const seats: string[] = Array.isArray(tier.seatTitles) ? tier.seatTitles : [];
  const pool: string[] = Array.isArray(tier.titlePool) ? tier.titlePool : [];
  if (offset >= 0 && offset < seats.length) return seats[offset];
  if (pool.length > 0) return pool[numberHash(n) % pool.length];
  return String(tier.name);
}

/** nv_milestone */
function milestone(c: Config, i: number): number {
  const arr: number[] = Array.isArray(c?.map?.ringMilestones) ? c.map.ringMilestones.map(Number) : [0, 100, 500];
  if (i < arr.length) return arr[i];
  const last = Math.max(arr[arr.length - 1], 1);
  return Math.trunc(last * 2 ** (i - arr.length + 1));
}

/** nv_rings_for_population */
export function ringsForPopulation(c: Config, pop: number): number {
  let r = 1;
  while (r < 60 && milestone(c, r) <= pop) r++;
  return r;
}

/** nv_ring_name */
export function ringName(c: Config, ring: number): string {
  const names = c?.map?.ringNames;
  if (Array.isArray(names) && names[ring] !== undefined && names[ring] !== null) return String(names[ring]);
  return String(c?.map?.ringNameFallback ?? 'Ring {n}').replace('{n}', String(ring));
}

/** nv_plot_price */
export function plotPrice(c: Config, ring: number, layer: number): number {
  const land = c?.economy?.land ?? {};
  const base = Number(land.basePrice ?? 200);
  const decay = Number(land.ringDecayPct ?? 25);
  const min = Number(land.minPrice ?? 50);
  const inner = Number(land.innerLayerBonusPct ?? 20);
  let price = Math.max(min, base * (1 - decay / 100) ** (ring - 1));
  if (layer === 0) price *= 1 + inner / 100;
  return Math.round(price / 5) * 5;
}

/** nv_property_income */
export function propertyIncome(c: Config, building: Row | null, level: number, last: string | null, bonusPct: number, now: number): number {
  if (!last || level <= 0 || !building) return 0;
  const maxH = Number(c?.economy?.income?.maxAccrualHours ?? 24);
  const hours = Math.max(0, (now - Date.parse(last)) / 3_600_000);
  return Math.floor(((Number(building.incomePerLevelPerDay) * level * Math.min(maxH, hours)) / 24) * (1 + (bonusPct || 0) / 100));
}

/** nv_rank_salary_bonus_tier */
export function rankSalaryBonusTier(tierId: string): number {
  if (tierId === 'head' || tierId === 'deputy') return 40;
  if (tierId === 'cabinet') return 25;
  if (tierId === 'council' || tierId === 'elite') return 15;
  return 0;
}

/** nv_require_verified (pelantikan massal: kursi ≤ economy.inauguratedUpto dianggap sah). */
export function requireVerified(world: Row, c: Config, cit: Row, action: string): void {
  const upto = int(c?.economy?.inauguratedUpto, 0);
  const req = c?.economy?.requireVerified?.[action];
  if (req === false || req === 'false') return;
  if (cit.follow_status === 'verified') return;
  if (cit.follow_status === 'impeached') throw new ApiErr('Akses terkunci: kamu sudah dimakzulkan. Hubungi admin untuk pemulihan status.');
  if (int(cit.citizen_number) <= upto) return;
  if (cit.follow_status === 'not_following') {
    throw new ApiErr(`Akun @${cit.ig_username} belum terdeteksi follow @${world.ig_account_handle}. Follow dulu lalu klik Cek Ulang atau Ganti Instagram.`);
  }
  throw new ApiErr(
    `Kursi #${pad(int(cit.citizen_number), 4)} masih antre pelantikan gelombang berikutnya. Fitur ini terbuka setelah resmi dilantik (atau verifikasi follow @${world.ig_account_handle} otomatis maks. 1x24 jam).`,
  );
}

// ---------------------------------------------------------------------------
// DB: world, auth, news, chat, kavling
// ---------------------------------------------------------------------------
/** Cache config per isolate (config jarang berubah; di-refresh tiap 60 dtk). Baris world SELALU dibaca segar. */
export async function getWorld(ctx: Ctx): Promise<{ world: Row; config: Config }> {
  const world = await ctx.db.prepare('SELECT * FROM world_states WHERE tenant_id = ?').bind(ctx.tenant).first<Row>();
  if (!world) throw new ApiErr(`Dunia "${ctx.tenant}" belum di-seed di D1.`, 500);
  return { world, config: parseJson<Config>(world.config, {}) };
}

/** nv_auth_citizen: PK (id) + tenant + token. */
export async function authCitizen(ctx: Ctx, citizenId: unknown, token: unknown): Promise<Row> {
  const id = String(citizenId ?? '');
  const tok = String(token ?? '');
  const c = id && tok
    ? await ctx.db.prepare('SELECT * FROM citizens WHERE id = ? AND tenant_id = ? AND secret_token = ?').bind(id, ctx.tenant, tok).first<Row>()
    : null;
  if (!c) throw new ApiErr('Sesi warga tidak valid. Masuk ulang lewat "Masuk KTP" dengan Kode Pemulihan.');
  return c;
}

/** nv_news (statement, untuk dimasukkan ke batch) */
export function newsStmt(ctx: Ctx, citizenId: string | null, category: string, message: string) {
  return ctx.db
    .prepare('INSERT INTO news_feed (tenant_id, citizen_id, category, message, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(ctx.tenant, citizenId, category, [...message].slice(0, 280).join(''), ctx.nowIso);
}

/** Simpan 150 pesan chat terbaru per tenant (setara pemangkasan di send_global_chat). */
export function chatTrimStmt(ctx: Ctx) {
  return ctx.db
    .prepare(
      'DELETE FROM global_chat WHERE tenant_id = ?1 AND id < (SELECT id FROM global_chat WHERE tenant_id = ?1 ORDER BY id DESC LIMIT 1 OFFSET 149)',
    )
    .bind(ctx.tenant);
}

/** nv_chat_system: pengumuman (mis. donasi besar) atas nama warga. */
export function chatSystemStmts(ctx: Ctx, c: Row, message: string) {
  return [
    ctx.db
      .prepare(
        "INSERT INTO global_chat (tenant_id, citizen_id, seat_number, display_name, role_title, tier, message, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'system', ?)",
      )
      .bind(ctx.tenant, c.id, c.citizen_number, c.username, c.role_title, c.tier_id, [...message].slice(0, 140).join(''), ctx.nowIso),
    chatTrimStmt(ctx),
  ];
}

/** nv_ensure_plots: generate kavling ring 1..upto yang belum ada (perimeter persegi per lapis). */
export async function ensurePlots(ctx: Ctx, c: Config, uptoRing: number): Promise<number> {
  const core = int(c?.map?.coreRadius, 3);
  const layers = int(c?.map?.layersPerRing, 2);
  const existing = await ctx.db
    .prepare('SELECT DISTINCT ring_level AS r FROM land_plots WHERE tenant_id = ? AND ring_level <= ?')
    .bind(ctx.tenant, Math.max(uptoRing, 1))
    .all<{ r: number }>();
  const have = new Set(existing.results.map((x) => Number(x.r)));
  const stmts: D1PreparedStatement[] = [];
  for (let ring = 1; ring <= Math.max(uptoRing, 1); ring++) {
    if (have.has(ring)) continue;
    for (let layer = 0; layer < layers; layer++) {
      const d = core + (ring - 1) * layers + layer + 1;
      const cells: Array<[number, number]> = [];
      for (let g = -d; g <= d; g++) cells.push([g, -d]); // seg 1
      for (let g = -d + 1; g <= d; g++) cells.push([d, g]); // seg 2
      for (let g = d - 1; g >= -d; g--) cells.push([g, d]); // seg 3 (ord = -g)
      for (let g = d - 1; g >= -d + 1; g--) cells.push([-d, g]); // seg 4 (ord = -g)
      const price = plotPrice(c, ring, layer);
      cells.forEach(([gx, gy], i) => {
        stmts.push(
          ctx.db
            .prepare('INSERT OR IGNORE INTO land_plots (id, tenant_id, plot_code, ring_level, grid_x, grid_y, price, building_level) VALUES (?, ?, ?, ?, ?, ?, ?, 0)')
            .bind(crypto.randomUUID(), ctx.tenant, `R${ring}-${String.fromCharCode(65 + layer)}${pad(i + 1, 3)}`, ring, gx, gy, price),
        );
      });
    }
  }
  for (let i = 0; i < stmts.length; i += 200) await ctx.db.batch(stmts.slice(i, i + 200));
  return stmts.length;
}
