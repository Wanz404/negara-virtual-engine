/**
 * DAFTAR TENANT — satu-satunya tempat identitas/branding tiap akun.
 *
 * 1 codebase → 16 domain `<id>.pages.dev`, 1 database Cloudflare D1 (`negara-virtual-d1`), data dipisah
 * per kolom `tenant_id`. Sistem permainan (kasta, kursi, jabatan, ekonomi, proyek, peta, pelantikan)
 * 100% SAMA dengan Republik Konoha; yang berbeda di sini HANYA branding.
 *
 * File ini murni data (tanpa import) agar bisa dipakai bersama oleh:
 *   - frontend (src/configs) → nama tempat, tema, judul HTML, E-KTP, ticker TV
 *   - Pages Functions (server/) → deteksi tenant dari hostname / env TENANT_ID
 *   - skrip (scripts/deploy-tenant.mjs, scripts/seed-tenants) → validasi id & seed D1
 *
 * Menambah akun baru: tambahkan 1 entri di TENANTS lalu `npm run tenant:new <id>` (lihat DEPLOY_D1.md).
 */

export interface TenantTheme {
  primary: string;
  accent: string;
  background: string;
  surface: string;
  text: string;
  muted: string;
  ground: string;
  road: string;
}

/**
 * Saklar fitur per tenant (hemat kuota D1 gratis 100rb write/hari).
 *   full = semua fitur (Global Chat, Emote/Bubble peta, Ekonomi: Kerja/Beli/Iuran/Quest).
 *   lite = fitur inti saja (Daftar/Login, E-KTP & kursi, Peta publik, Papan Pejabat, TV ticker);
 *          Global Chat diganti CTA ke komentar IG resmi. Fitur yang mati diblokir di UI DAN di /api/*.
 * Menyalakan kembali cukup ganti `mode: 'lite'` → `'full'` lalu deploy ulang tenant tsb.
 */
export type TenantMode = 'full' | 'lite';

export interface TenantFeatures {
  globalChat: boolean;
  /** Tombol emote & ubah teks bubble status di atas karakter peta. */
  mapEmotes: boolean;
  /** Kerja, Gaji, Beli Warung/Kavling/Item, Iuran/Patungan Proyek, Quest/Misi. */
  economy: boolean;
}

export interface TenantConfig {
  /** = tenant_id di D1. Nama proyek Cloudflare Pages = subdomain dari `domain` (biasanya sama; lihat pagesProject). */
  id: string;
  /** Nama lengkap, cth. "Republik Konoha". */
  name: string;
  /** Nama pendek pengganti kata "Konoha" di jabatan/landmark/proyek, cth. "Wakanda". */
  short: string;
  domain: string;
  /** Nama stasiun TV di ticker berita. */
  tvName: string;
  /** Handle IG resmi TANPA "@". */
  igHandle: string;
  /** Awalan kode KTP (cth. RK-0001). */
  ktpPrefix: string;
  currency: { code: string; name: string };
  tagline: string;
  description: string;
  theme: TenantTheme;
  /**
   * Kursi #1..N dianggap resmi dilantik (akses Iuran/Beli/Voting) walau belum terverifikasi follow.
   * Konoha: 8684 (Perintis + Gelombang 2 + 3). Kloningan baru: Angkatan Perintis #0001–#1000.
   */
  inauguratedUpto: number;
  /**
   * true = kursi Presiden & Wapres TIDAK otomatis jatuh ke pendaftar #0001/#0002: keduanya kosong sampai
   * dilantik admin (hasil Pemilu) lewat RPC admin_set_leader. Pendaftar #0001 tetap dapat KTP #0001 sebagai warga.
   * Republik Konoha: false (jabatan existing dipertahankan).
   */
  electedLeaders?: boolean;
  /** Lihat TenantMode. Republik Konoha = 'full'. */
  mode: TenantMode;
}

const BASE_TAGLINE = '1 Follower = 1 Warga. Klaim KTP-mu sebelum kursi pejabat habis!';
const desc = (name: string) =>
  `${name} — negara virtual dari followers Instagram. Klaim E-KTP-mu, dapatkan nomor kursi & jabatan: Presiden, Wapres, Menteri, sampai rakyat jelata.`;

function theme(primary: string, accent: string, background: string, ground = '#bbf7d0', text = '#1f2937'): TenantTheme {
  return { primary, accent, background, surface: '#ffffff', text, muted: '#6b7280', ground, road: '#94a3b8' };
}

export const DEFAULT_TENANT_ID = 'republikkonoha';

export const TENANTS: Record<string, TenantConfig> = {
  republikkonoha: {
    id: 'republikkonoha',
    name: 'Republik Konoha',
    short: 'Konoha',
    domain: 'republikkonoha.pages.dev',
    tvName: 'KONOHA TV',
    igHandle: 'republikkonoha.ofc',
    ktpPrefix: 'RK',
    currency: { code: 'RpK', name: 'Rupiah Konoha' },
    tagline: BASE_TAGLINE,
    description: desc('Republik Konoha'),
    // Warna & branding existing dipertahankan 100%.
    theme: theme('#dc2626', '#facc15', '#fef7ec'),
    inauguratedUpto: 8684,
    mode: 'full',
  },
  wakandacity: {
    id: 'wakandacity',
    name: 'Wakanda City',
    short: 'Wakanda',
    domain: 'wakandacity.pages.dev',
    tvName: 'WAKANDA TV',
    igHandle: 'wakandacity.ofc',
    ktpPrefix: 'WC',
    currency: { code: 'RpW', name: 'Rupiah Wakanda' },
    tagline: BASE_TAGLINE,
    description: desc('Wakanda City'),
    theme: theme('#7c3aed', '#eab308', '#f5f3ff', '#ddd6fe'),
    inauguratedUpto: 1000,
    electedLeaders: true,
    mode: 'lite',
  },
  kota62: {
    id: 'kota62',
    name: 'Kota +62',
    short: '+62',
    domain: 'kota62.pages.dev',
    tvName: 'TV +62',
    igHandle: 'kota62.ofc',
    ktpPrefix: 'K62',
    currency: { code: 'Rp62', name: 'Rupiah +62' },
    tagline: BASE_TAGLINE,
    description: desc('Kota +62'),
    theme: theme('#dc2626', '#fee2e2', '#ffffff', '#fecaca'),
    inauguratedUpto: 1000,
    electedLeaders: true,
    mode: 'lite',
  },
  negeriwano: {
    id: 'negeriwano',
    name: 'Negeri Wano',
    short: 'Wano',
    domain: 'negeriwano.pages.dev',
    tvName: 'WANO TV',
    igHandle: 'negeriwano.ofc',
    ktpPrefix: 'NW',
    currency: { code: 'RpWN', name: 'Rupiah Wano' },
    tagline: BASE_TAGLINE,
    description: desc('Negeri Wano'),
    theme: theme('#b91c1c', '#d4a017', '#fff7ed', '#fecaca'),
    inauguratedUpto: 1000,
    electedLeaders: true,
    mode: 'lite',
  },
  kotaparadis: {
    id: 'kotaparadis',
    name: 'Kota Paradis',
    short: 'Paradis',
    domain: 'kotaparadis.pages.dev',
    tvName: 'PARADIS TV',
    igHandle: 'kotaparadis.ofc',
    ktpPrefix: 'KP',
    currency: { code: 'RpP', name: 'Rupiah Paradis' },
    tagline: BASE_TAGLINE,
    description: desc('Kota Paradis'),
    theme: theme('#047857', '#64748b', '#ecfdf5', '#a7f3d0'),
    inauguratedUpto: 1000,
    electedLeaders: true,
    mode: 'lite',
  },
  negeriastina: {
    id: 'negeriastina',
    name: 'Negeri Astina',
    short: 'Astina',
    domain: 'negeriastina.pages.dev',
    tvName: 'ASTINA TV',
    igHandle: 'negeriastina.ofc',
    ktpPrefix: 'NA',
    currency: { code: 'RpA', name: 'Rupiah Astina' },
    tagline: BASE_TAGLINE,
    description: desc('Negeri Astina'),
    theme: theme('#b8860b', '#5c3317', '#fefce8', '#fde68a'),
    inauguratedUpto: 1000,
    electedLeaders: true,
    mode: 'lite',
  },
  negeriatlantis: {
    id: 'negeriatlantis',
    name: 'Negeri Atlantis',
    short: 'Atlantis',
    domain: 'negeriatlantis.pages.dev',
    tvName: 'ATLANTIS TV',
    igHandle: 'negeriatlantis.ofc',
    ktpPrefix: 'AT',
    currency: { code: 'RpAT', name: 'Rupiah Atlantis' },
    tagline: BASE_TAGLINE,
    description: desc('Negeri Atlantis'),
    theme: theme('#0c4a6e', '#14b8a6', '#f0fdfa', '#99f6e4'),
    inauguratedUpto: 1000,
    electedLeaders: true,
    mode: 'lite',
  },
  kotasultan: {
    id: 'kotasultan',
    name: 'Kota Sultan',
    short: 'Sultan',
    domain: 'kotasultan.pages.dev',
    tvName: 'SULTAN TV',
    igHandle: 'kotasultan.ofc',
    ktpPrefix: 'KS',
    currency: { code: 'RpS', name: 'Rupiah Sultan' },
    tagline: BASE_TAGLINE,
    description: desc('Kota Sultan'),
    theme: theme('#171717', '#d4af37', '#fefce8', '#fde68a'),
    inauguratedUpto: 1000,
    electedLeaders: true,
    mode: 'lite',
  },
  neocity: {
    id: 'neocity',
    name: 'Neo City',
    short: 'Neo',
    domain: 'neocity-ofc.pages.dev', // neocity.pages.dev sudah dipakai orang lain di Cloudflare
    tvName: 'NEO TV',
    igHandle: 'neocity.ofc',
    ktpPrefix: 'NC',
    currency: { code: 'RpNeo', name: 'Rupiah Neo' },
    tagline: BASE_TAGLINE,
    description: desc('Neo City'),
    theme: theme('#1d4ed8', '#06b6d4', '#ecfeff', '#a5f3fc'),
    inauguratedUpto: 1000,
    electedLeaders: true,
    mode: 'lite',
  },
  sigmacity: {
    id: 'sigmacity',
    name: 'Sigma City',
    short: 'Sigma',
    domain: 'sigmacity-ofc.pages.dev', // sigmacity.pages.dev sudah dipakai orang lain di Cloudflare
    tvName: 'SIGMA TV',
    igHandle: 'sigmacity.ofc',
    ktpPrefix: 'SC',
    currency: { code: 'RpSg', name: 'Rupiah Sigma' },
    tagline: BASE_TAGLINE,
    description: desc('Sigma City'),
    theme: theme('#4338ca', '#a855f7', '#eef2ff', '#c7d2fe'),
    inauguratedUpto: 1000,
    electedLeaders: true,
    mode: 'lite',
  },
  negerielit: {
    id: 'negerielit',
    name: 'Negeri Elit',
    short: 'Elit',
    domain: 'negerielit.pages.dev',
    tvName: 'ELIT TV',
    igHandle: 'negerielit.ofc',
    ktpPrefix: 'NE',
    currency: { code: 'RpE', name: 'Rupiah Elit' },
    tagline: BASE_TAGLINE,
    description: desc('Negeri Elit'),
    theme: theme('#7f1d1d', '#d4a017', '#fef2f2', '#fecaca'),
    inauguratedUpto: 1000,
    electedLeaders: true,
    mode: 'lite',
  },
  kotagotham: {
    id: 'kotagotham',
    name: 'Kota Gotham',
    short: 'Gotham',
    domain: 'kotagotham.pages.dev',
    tvName: 'GOTHAM TV',
    igHandle: 'kotagotham.ofc',
    ktpPrefix: 'KG',
    currency: { code: 'RpG', name: 'Rupiah Gotham' },
    tagline: BASE_TAGLINE,
    description: desc('Kota Gotham'),
    // Hitam kelam – kuning neon
    theme: theme('#18181b', '#facc15', '#fefce8', '#d9f99d'),
    inauguratedUpto: 1000,
    electedLeaders: true,
    mode: 'lite',
  },
  negeriasgard: {
    id: 'negeriasgard',
    name: 'Negeri Asgard',
    short: 'Asgard',
    domain: 'negeriasgard.pages.dev',
    tvName: 'ASGARD TV',
    igHandle: 'negeriasgard.ofc',
    ktpPrefix: 'AS',
    currency: { code: 'RpAs', name: 'Rupiah Asgard' },
    tagline: BASE_TAGLINE,
    description: desc('Negeri Asgard'),
    // Emas petir – biru langit
    theme: theme('#ca8a04', '#0ea5e9', '#f0f9ff', '#bae6fd'),
    inauguratedUpto: 1000,
    electedLeaders: true,
    mode: 'lite',
  },
  negerialengka: {
    id: 'negerialengka',
    name: 'Negeri Alengka',
    short: 'Alengka',
    domain: 'negerialengka.pages.dev',
    tvName: 'ALENGKA TV',
    igHandle: 'negerialengka.ofc',
    ktpPrefix: 'AL',
    currency: { code: 'RpAl', name: 'Rupiah Alengka' },
    tagline: BASE_TAGLINE,
    description: desc('Negeri Alengka'),
    // Merah bara – emas gelap
    theme: theme('#c2410c', '#a16207', '#fff7ed', '#fed7aa'),
    inauguratedUpto: 1000,
    electedLeaders: true,
    mode: 'lite',
  },
  cybercity: {
    id: 'cybercity',
    name: 'Cyber City',
    short: 'Cyber',
    domain: 'cybercity-ofc.pages.dev', // cybercity.pages.dev sudah dipakai orang lain di Cloudflare
    tvName: 'CYBER TV',
    igHandle: 'cybercity.ofc',
    ktpPrefix: 'CC',
    currency: { code: 'RpC', name: 'Rupiah Cyber' },
    tagline: BASE_TAGLINE,
    description: desc('Cyber City'),
    // Magenta neon – ungu gelap
    theme: theme('#d946ef', '#581c87', '#fdf4ff', '#f5d0fe'),
    inauguratedUpto: 1000,
    electedLeaders: true,
    mode: 'lite',
  },
  kotamonopoli: {
    id: 'kotamonopoli',
    name: 'Kota Monopoli',
    short: 'Monopoli',
    domain: 'kotamonopoli.pages.dev',
    tvName: 'MONOPOLI TV',
    igHandle: 'kotamonopoli.ofc',
    ktpPrefix: 'KM',
    currency: { code: 'RpM', name: 'Rupiah Monopoli' },
    tagline: BASE_TAGLINE,
    description: desc('Kota Monopoli'),
    // Hijau dolar – merah klasik
    theme: theme('#15803d', '#dc2626', '#f0fdf4', '#bbf7d0'),
    inauguratedUpto: 1000,
    electedLeaders: true,
    mode: 'lite',
  },
};

export const TENANT_IDS = Object.keys(TENANTS);

/** Nama proyek Cloudflare Pages = bagian depan domain (cth. neocity-ofc bila neocity.pages.dev bentrok global). */
export function pagesProject(t: TenantConfig): string {
  return t.domain.replace(/\.pages\.dev$/, '');
}

export function isTenantId(v: string): boolean {
  return Object.prototype.hasOwnProperty.call(TENANTS, v);
}

/**
 * Hostname → tenant_id.
 *   wakandacity.pages.dev             → wakandacity
 *   abc123.wakandacity.pages.dev      → wakandacity   (preview deployment)
 *   republikkonoha.pages.dev          → republikkonoha
 * null bila tidak dikenali (localhost, domain asing).
 */
export function tenantFromHostname(hostname: string): string | null {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  const m = host.match(/(?:^|\.)([a-z0-9-]+)\.pages\.dev$/);
  if (m && isTenantId(m[1])) return m[1];
  if (m) for (const t of Object.values(TENANTS)) if (pagesProject(t) === m[1]) return t.id;
  for (const t of Object.values(TENANTS)) if (t.domain === host) return t.id;
  return null;
}

/** Fitur aktif diturunkan dari mode (satu-satunya sumber kebenaran, dipakai frontend & Pages Functions). */
export function tenantFeatures(t: TenantConfig | string | null | undefined): TenantFeatures {
  const cfg = typeof t === 'string' ? TENANTS[t] : t;
  const full = (cfg?.mode ?? 'full') === 'full';
  return { globalChat: full, mapEmotes: full, economy: full };
}

/** URL profil Instagram resmi tenant (dari igHandle, tanpa "@"). */
export function tenantIgUrl(t: TenantConfig): string {
  return `https://instagram.com/${t.igHandle.replace(/^@/, '')}`;
}
