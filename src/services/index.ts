import { TENANT_ID, WORLD } from '../configs';
import { createD1Adapter } from './d1Adapter';
import { createSandboxAdapter, type SandboxApi } from './sandboxAdapter';
import type { MyCitizen, NationApi, Session } from './types';

const env = import.meta.env;
const forceMock = String(env.VITE_DEV_MOCK_MODE ?? '').toLowerCase() === 'true';

/**
 * Production = Cloudflare Pages Functions + D1 (`/api/*`). Mode Sandbox (localStorage) hanya bila
 * VITE_DEV_MOCK_MODE=true (demo lokal tanpa server).
 */
export const api: NationApi = forceMock ? createSandboxAdapter(WORLD) : createD1Adapter(WORLD);

export const isSandbox = api.mode === 'sandbox';
export const sandboxApi: SandboxApi | null = isSandbox ? (api as SandboxApi) : null;

/** Dev tools (seed demo, simulasi worker) hanya di mode sandbox + `npm run dev`. */
export const devToolsEnabled = isSandbox && String(env.VITE_ENABLE_SANDBOX_SEED ?? 'true').toLowerCase() !== 'false';

export const turnstileSiteKey = String(env.VITE_TURNSTILE_SITE_KEY ?? '').trim();
export const turnstileRequired = !isSandbox && turnstileSiteKey !== '';

// ---------------------------------------------------------------------------
// Penyimpanan lokal — SEMUA kunci diprefix tenant_id, sehingga warga yang main di 2–3 negara
// berbeda di browser/HP yang sama tidak bentrok login/KTP (domain berbeda pun tetap aman).
// ---------------------------------------------------------------------------
const SUFFIX = isSandbox ? '_sandbox' : '';
const SESSION_KEY = `nv_session_${TENANT_ID}${SUFFIX}`;
// v2 (28-11-2026): serah terima Wapres + Gelombang 3 → abaikan KTP cache lama. Sesi login TIDAK disentuh.
const ME_CACHE_KEY = `nv_ktp_${TENANT_ID}${SUFFIX}_v2`;

/** Migrasi 1x dari kunci lama (sebelum D1) agar ±9.000 warga Konoha tetap login tanpa memasukkan PIN lagi. */
function migrateLegacyKeys(): void {
  if (isSandbox || TENANT_ID !== 'republikkonoha') return;
  try {
    const OLD = 'nv:republik-konoha:supabase';
    const oldSession = localStorage.getItem(`${OLD}:session`);
    if (oldSession && !localStorage.getItem(SESSION_KEY)) localStorage.setItem(SESSION_KEY, oldSession);
    const oldMe = localStorage.getItem(`${OLD}:me:v2`);
    if (oldMe && !localStorage.getItem(ME_CACHE_KEY)) {
      // world_id KTP cache lama = 'republik-konoha' → samakan dengan tenant baru.
      const c = JSON.parse(oldMe);
      if (c?.me) c.me.worldId = TENANT_ID;
      localStorage.setItem(ME_CACHE_KEY, JSON.stringify(c));
    }
    for (const k of [`${OLD}:session`, `${OLD}:me`, `${OLD}:me:v2`]) localStorage.removeItem(k);
  } catch {
    // storage diblokir
  }
}
migrateLegacyKeys();

export function loadSession(): Session | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as Session;
    return s && typeof s.citizenId === 'string' && typeof s.token === 'string' ? s : null;
  } catch {
    return null;
  }
}

export function saveSession(session: Session | null): void {
  try {
    if (session) localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    else localStorage.removeItem(SESSION_KEY);
  } catch {
    // storage diblokir (mode privat IG in-app browser) → sesi hanya bertahan selama tab terbuka
  }
}

// ---------------------------------------------------------------------------
// Cache KTP lokal (stale-while-revalidate): KTP tampil instan saat buka/refresh,
// data server disegarkan diam-diam di latar belakang.
// ---------------------------------------------------------------------------

export interface CachedMe {
  me: MyCitizen;
  /** Kapan data ini terakhir dikonfirmasi server (ms epoch). */
  at: number;
}

export function loadCachedMe(citizenId: string | null | undefined): CachedMe | null {
  if (!citizenId) return null;
  try {
    const raw = localStorage.getItem(ME_CACHE_KEY);
    if (!raw) return null;
    const c = JSON.parse(raw) as CachedMe;
    // Hanya milik sesi yang sedang login (ganti akun di perangkat yang sama → cache lama diabaikan).
    return c && c.me && c.me.id === citizenId && typeof c.at === 'number' ? c : null;
  } catch {
    return null;
  }
}

export function saveCachedMe(me: MyCitizen | null, at = Date.now()): void {
  try {
    if (me) localStorage.setItem(ME_CACHE_KEY, JSON.stringify({ me, at } satisfies CachedMe));
    else localStorage.removeItem(ME_CACHE_KEY);
  } catch {
    // storage diblokir → KTP tetap jalan, hanya tanpa cache instan
  }
}

/** Tag Tamu acak 3–4 karakter, stabil selama tab terbuka. */
export function guestTag(): string {
  const KEY = `nv_guest_${TENANT_ID}`;
  try {
    const existing = sessionStorage.getItem(KEY);
    if (existing) return existing;
  } catch {
    // abaikan
  }
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const len = 3 + Math.floor(Math.random() * 2);
  const tag = Array.from({ length: len }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  try {
    sessionStorage.setItem(KEY, tag);
  } catch {
    // abaikan
  }
  return tag;
}

export * from './types';
