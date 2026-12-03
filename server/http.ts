/**
 * Pembungkus endpoint: konteks tenant, retry otomatis saat guard batch bentrok, edge cache per domain.
 */
import { type Ctx, type PagesContext, errorResponse, json, makeCtx } from './core';

const RETRYABLE = /malformed JSON|UNIQUE constraint failed: citizens\.tenant_id, citizens\.citizen_number/i;

/** Jalankan fn dengan konteks tenant; ulangi maks. 3x bila transaksi bentrok (tidak ada tulis parsial). */
export async function run(c: PagesContext, fn: (ctx: Ctx) => Promise<unknown>): Promise<Response> {
  try {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      const ctx = makeCtx(c);
      try {
        return json(await fn(ctx));
      } catch (e) {
        lastErr = e;
        if (!RETRYABLE.test(e instanceof Error ? e.message : String(e))) break;
        await new Promise((r) => setTimeout(r, 30 + Math.random() * 120));
      }
    }
    throw lastErr;
  } catch (e) {
    return errorResponse(e);
  }
}

// ---------------------------------------------------------------------------
// Edge cache (Cache API, kunci = URL di domain tenant → otomatis terpisah per domain)
// + cache memori per isolate + penggabungan request paralel (anti stampede).
// ---------------------------------------------------------------------------
const mem = new Map<string, { body: string; exp: number }>();
const inflight = new Map<string, Promise<string>>();

function cacheApi(): Cache | null {
  try {
    return (caches as unknown as { default: Cache }).default ?? null;
  } catch {
    return null;
  }
}

export async function edgeCached(
  c: PagesContext,
  name: string,
  ttlSec: number,
  build: (ctx: Ctx) => Promise<unknown>,
  opts: { swrSec?: number } = {},
): Promise<Response> {
  let ctx: Ctx;
  try {
    ctx = makeCtx(c);
  } catch (e) {
    return errorResponse(e);
  }
  const url = new URL(c.request.url);
  const key = `${ctx.tenant}:${url.host}:${name}`;
  const headers = (state: string) => ({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': `public, max-age=${Math.min(ttlSec, 10)}, s-maxage=${ttlSec}${opts.swrSec ? `, stale-while-revalidate=${opts.swrSec}` : ''}`,
    'X-NV-Cache': state,
    'X-NV-Tenant': ctx.tenant,
  });

  const m = mem.get(key);
  if (m && m.exp > Date.now()) return new Response(m.body, { headers: headers('MEM') });

  const cache = cacheApi();
  const cacheKey = new Request(`${url.origin}/__nv_cache/${encodeURIComponent(ctx.tenant)}/${encodeURIComponent(name)}`);
  if (cache) {
    const hit = await cache.match(cacheKey).catch(() => undefined);
    if (hit) {
      const body = await hit.text();
      mem.set(key, { body, exp: Date.now() + Math.min(ttlSec, 15) * 1000 });
      return new Response(body, { headers: headers('HIT') });
    }
  }

  let job = inflight.get(key);
  if (!job) {
    job = (async () => {
      const body = JSON.stringify(await build(ctx));
      mem.set(key, { body, exp: Date.now() + ttlSec * 1000 });
      if (cache) {
        c.waitUntil(
          cache
            .put(cacheKey, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttlSec}` } }))
            .catch(() => undefined),
        );
      }
      return body;
    })().finally(() => inflight.delete(key));
    inflight.set(key, job);
  }
  try {
    return new Response(await job, { headers: headers('MISS') });
  } catch (e) {
    // D1 sedang sibuk: sajikan salinan lama (≤10 menit) bila ada, daripada error.
    if (m && m.exp > Date.now() - 600_000) return new Response(m.body, { headers: headers('STALE') });
    return errorResponse(e);
  }
}

/** Buang cache memori isolate ini untuk satu nama (mis. setelah kirim chat → pengirim langsung lihat pesannya). */
export function invalidateMem(tenant: string, host: string, name: string): void {
  mem.delete(`${tenant}:${host}:${name}`);
}
