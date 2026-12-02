/**
 * POST /api/auth/login — Masuk Cepat: { p_username, p_pin }. Username = username IG (atau nama tampilan unik).
 * Jalur sukses: 1 index lookup, 0 UPDATE (kecuali PIN pertama kali dibuat / hash lama di-upgrade 1x).
 */
import { type PagesContext, errorResponse, readBody } from '../../../server/core';
import { run } from '../../../server/http';
import { quickLogin } from '../../../server/rpc';

export async function onRequestPost(c: PagesContext): Promise<Response> {
  let body;
  try {
    body = await readBody(c.request);
  } catch (e) {
    return errorResponse(e);
  }
  return run(c, (ctx) => quickLogin(ctx, body));
}
