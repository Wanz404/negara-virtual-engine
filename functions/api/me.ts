/**
 * GET /api/me — KTP warga yang sedang login. Header: `X-NV-Session: <citizen_id>:<token>`.
 * 1 baris lewat Primary Key (id + tenant_id + token), 0 UPDATE.
 */
import { ApiErr, type PagesContext, errorResponse } from '../../server/core';
import { run } from '../../server/http';
import { getMyCitizen } from '../../server/rpc';

export async function onRequestGet(c: PagesContext): Promise<Response> {
  const raw = c.request.headers.get('X-NV-Session') ?? '';
  const i = raw.indexOf(':');
  if (i < 1) return errorResponse(new ApiErr('Sesi warga tidak valid. Masuk ulang lewat "Masuk KTP" dengan Kode Pemulihan.', 401));
  return run(c, (ctx) => getMyCitizen(ctx, { p_citizen_id: raw.slice(0, i), p_token: raw.slice(i + 1) }));
}
