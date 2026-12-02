/**
 * Inti server Pages Functions (Cloudflare D1): tipe minimal, deteksi tenant, helper DB & respons.
 *
 * ATURAN: setiap query D1 WAJIB memfilter `tenant_id = ?` (kecuali lookup PK `id` yang SELALU
 * disertai `AND tenant_id = ?`). Tidak ada satu pun query lintas tenant.
 */
import { DEFAULT_TENANT_ID, isTenantId, tenantFromHostname } from '../src/config/tenants';

// ---------------------------------------------------------------------------
// Tipe minimal Cloudflare (tanpa dependensi @cloudflare/workers-types)
// ---------------------------------------------------------------------------
export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: { changes: number; last_row_id: number; rows_read?: number; rows_written?: number };
}
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(col?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}
export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(stmts: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}
export interface Env {
  DB: D1Database;
  /** Diset per proyek Pages (scripts/deploy-tenant.mjs). Fallback: hostname. */
  TENANT_ID?: string;
  /** Opsional: secret Cloudflare Turnstile (dipisah koma bila >1 widget). Kosong = Turnstile tidak dicek server. */
  TURNSTILE_SECRET_KEY?: string;
  IP_HASH_SALT?: string;
}
export interface PagesContext {
  request: Request;
  env: Env;
  params: Record<string, string | string[]>;
  waitUntil(p: Promise<unknown>): void;
}

export type Row = Record<string, any>;

// ---------------------------------------------------------------------------
// Tenant
// ---------------------------------------------------------------------------
/** env.TENANT_ID (dicek terhadap daftar tenant) → hostname → localhost dev = default. Asing = null. */
export function resolveTenant(request: Request, env: Env): string | null {
  const fromEnv = String(env.TENANT_ID ?? '').trim();
  if (fromEnv) return isTenantId(fromEnv) ? fromEnv : null;
  const host = new URL(request.url).hostname;
  const t = tenantFromHostname(host);
  if (t) return t;
  if (host === 'localhost' || host === '127.0.0.1') return DEFAULT_TENANT_ID;
  return null;
}

// ---------------------------------------------------------------------------
// Error & respons
// ---------------------------------------------------------------------------
/** Pesan untuk pengguna (setara RAISE EXCEPTION di RPC Supabase lama). */
export class ApiErr extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

export const BUSY = 'Server sedang padat. Coba lagi sebentar lagi — sesimu tetap aman.';

export function json(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(init.headers ?? {}) },
  });
}

export function errorResponse(e: unknown): Response {
  if (e instanceof ApiErr) return json({ error: e.message }, { status: e.status });
  const msg = e instanceof Error ? e.message : String(e);
  // Guard batch gagal = data berubah di tengah jalan (klik ganda / balapan) → aman diulang.
  if (/malformed JSON/i.test(msg)) return json({ error: 'Data baru saja berubah. Coba lagi.' }, { status: 409 });
  if (/UNIQUE constraint failed/i.test(msg)) return json({ error: 'Data bentrok dengan permintaan lain. Coba lagi.' }, { status: 409 });
  console.error('api error', msg);
  return json({ error: BUSY }, { status: 503 });
}

// ---------------------------------------------------------------------------
// Waktu (ISO-8601 UTC, urut leksikografis = urut waktu)
// ---------------------------------------------------------------------------
export const iso = (ms: number = Date.now()): string => new Date(ms).toISOString();
export const ms = (v: string | null | undefined): number | null => (v ? Date.parse(v) : null);

/** Tanggal WIB "YYYY-MM-DD" (setara (now() AT TIME ZONE 'Asia/Jakarta')::date). */
export function wibDate(t: number = Date.now()): string {
  return new Date(t + 7 * 3600_000).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Konteks request
// ---------------------------------------------------------------------------
export interface Ctx {
  db: D1Database;
  tenant: string;
  env: Env;
  request: Request;
  now: number;
  nowIso: string;
  /** Kerjakan di latar belakang tanpa menunda respons (error ditelan). */
  waitUntilSafe(p: Promise<unknown>): void;
}

export function makeCtx(c: PagesContext): Ctx {
  if (!c.env.DB) throw new ApiErr('Binding D1 "DB" belum dipasang di proyek Pages ini.', 500);
  const tenant = resolveTenant(c.request, c.env);
  if (!tenant) throw new ApiErr('Tenant tidak dikenal.', 404);
  const now = Date.now();
  return {
    db: c.env.DB,
    tenant,
    env: c.env,
    request: c.request,
    now,
    nowIso: iso(now),
    waitUntilSafe: (p) => c.waitUntil(p.catch((e) => console.error('bg', e instanceof Error ? e.message : e))),
  };
}

/**
 * Statement penjaga untuk db.batch(): bila `cond` salah, json(tenant_id) gagal ("malformed JSON")
 * → SELURUH batch di-rollback (D1 batch = 1 transaksi). Pengganti SELECT ... FOR UPDATE di Postgres.
 * Selalu memakai baris world_states tenant sendiri (pasti ada) sehingga ekspresi tidak di-hoist.
 */
export function guard(ctx: Ctx, cond: string, ...binds: unknown[]): D1PreparedStatement {
  return ctx.db
    .prepare(`SELECT CASE WHEN (${cond}) THEN 1 ELSE json(g.tenant_id) END AS ok FROM world_states g WHERE g.tenant_id = ?`)
    .bind(...binds, ctx.tenant);
}

export async function readBody(request: Request): Promise<Row> {
  if (request.method === 'GET') return {};
  const text = await request.text();
  if (!text) return {};
  if (text.length > 64_000) throw new ApiErr('Permintaan terlalu besar.', 413);
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    throw new ApiErr('Body harus JSON.');
  }
}

export function parseJson<T>(v: unknown, fallback: T): T {
  if (v === null || v === undefined || v === '') return fallback;
  if (typeof v !== 'string') return v as T;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}

export const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
export const optStr = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
export const int = (v: unknown, d = 0): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : d;
};
