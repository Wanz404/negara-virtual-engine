/**
 * GET /api/snapshot — data publik utama dalam 1 JSON (world + warga peta + berita + kavling ber-pemilik),
 * di-cache di edge 60 dtk PER DOMAIN (kunci cache = host tenant). Tidak pernah SELECT * semua warga:
 * hanya ±270 baris kandidat peta (index tenant_id) + 30 berita + kavling ber-pemilik ring terbuka.
 */
import type { PagesContext } from '../../server/core';
import { getWorld } from '../../server/game';
import { edgeCached } from '../../server/http';
import { mapCitizens, ownedPlots } from '../../server/rpc';
import { worldJson } from '../../server/serialize';
import { isLiteTenant } from '../../server/features';

export function onRequestGet(c: PagesContext): Promise<Response> {
  // Mode Lite: cache edge 90 dtk + SWR 180 dtk, dan kavling (ekonomi, tidak dirender) tidak di-query.
  const lite = isLiteTenant(c.request, c.env);
  return edgeCached(c, 'snapshot', lite ? 90 : 60, async (ctx) => {
    const { world } = await getWorld(ctx);
    const plotRings = Array.from({ length: Math.max(1, Number(world.current_ring_unlocked) || 1) }, (_, i) => i + 1);
    const [citizens, news, plots] = await Promise.all([
      mapCitizens(ctx, null, 120),
      ctx.db
        .prepare('SELECT id, category, message, citizen_id, created_at FROM news_feed WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 30')
        .bind(ctx.tenant)
        .all()
        .then((r) => r.results),
      lite ? Promise.resolve([]) : ownedPlots(ctx, plotRings),
    ]);
    return { v: 1, generatedAt: ctx.nowIso, world: worldJson(world), citizens, news, plots, plotRings, lite };
  }, lite ? { swrSec: 180 } : {});
}
