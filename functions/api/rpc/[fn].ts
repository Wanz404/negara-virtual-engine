/**
 * POST /api/rpc/<nama_fungsi> — semua aksi game (port 1:1 RPC Supabase lama) di atas Cloudflare D1.
 * Tenant ditentukan server (env TENANT_ID / hostname), BUKAN dari body → mustahil membaca tenant lain.
 */
import { ApiErr, type PagesContext, errorResponse, readBody } from '../../../server/core';
import { run } from '../../../server/http';
import { HANDLERS } from '../../../server/rpc';

export async function onRequestPost(c: PagesContext): Promise<Response> {
  const name = String(c.params.fn ?? '');
  const handler = Object.prototype.hasOwnProperty.call(HANDLERS, name) ? HANDLERS[name] : null;
  if (!handler) return errorResponse(new ApiErr('Fungsi tidak dikenal.', 404));
  let body;
  try {
    body = await readBody(c.request);
  } catch (e) {
    return errorResponse(e);
  }
  return run(c, (ctx) => handler(ctx, body));
}
