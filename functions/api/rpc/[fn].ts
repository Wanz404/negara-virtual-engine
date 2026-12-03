/**
 * POST /api/rpc/<nama_fungsi> — semua aksi game (port 1:1 RPC Supabase lama) di atas Cloudflare D1.
 * Tenant ditentukan server (env TENANT_ID / hostname), BUKAN dari body → mustahil membaca tenant lain.
 */
import { ApiErr, type PagesContext, errorResponse, readBody } from '../../../server/core';
import { run } from '../../../server/http';
import { HANDLERS } from '../../../server/rpc';
import { ECONOMY_LEADERBOARD_TABS, RPC_FEATURE, blockIfDisabled } from '../../../server/features';

export async function onRequestPost(c: PagesContext): Promise<Response> {
  const name = String(c.params.fn ?? '');
  const handler = Object.prototype.hasOwnProperty.call(HANDLERS, name) ? HANDLERS[name] : null;
  if (!handler) return errorResponse(new ApiErr('Fungsi tidak dikenal.', 404));
  // Mode Lite: fitur mati → 403 sebelum menyentuh D1.
  const feature = RPC_FEATURE[name];
  if (feature) {
    const blocked = blockIfDisabled(c.request, c.env, feature);
    if (blocked) return blocked;
  }
  let body;
  try {
    body = await readBody(c.request);
  } catch (e) {
    return errorResponse(e);
  }
  if (name === 'get_leaderboard' && ECONOMY_LEADERBOARD_TABS.has(String(body.p_tab ?? ''))) {
    const blocked = blockIfDisabled(c.request, c.env, 'economy');
    if (blocked) return blocked;
  }
  return run(c, (ctx) => handler(ctx, body));
}
