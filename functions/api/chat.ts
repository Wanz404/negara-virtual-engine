/**
 * GET  /api/chat — 50 pesan Global Chat terbaru tenant ini (edge cache 6 dtk per domain).
 * Mode Lite (globalChat=false): GET & POST → 403 FEATURE_DISABLED_IN_LITE_MODE tanpa query D1.
 * POST /api/chat — kirim pesan { p_citizen_id, p_token, p_message, p_emote_key } (cooldown 4 dtk).
 */
import { type PagesContext, errorResponse, readBody } from '../../server/core';
import { edgeCached, invalidateMem, run } from '../../server/http';
import { globalChat, sendChat } from '../../server/rpc';
import { blockIfDisabled } from '../../server/features';

export async function onRequestGet(c: PagesContext): Promise<Response> {
  const blocked = blockIfDisabled(c.request, c.env, 'globalChat'); // Mode Lite: tolak sebelum D1
  if (blocked) return blocked;
  return edgeCached(c, 'chat', 6, (ctx) => globalChat(ctx, 50));
}

export async function onRequestPost(c: PagesContext): Promise<Response> {
  const blocked = blockIfDisabled(c.request, c.env, 'globalChat'); // Mode Lite: tolak sebelum D1
  if (blocked) return blocked;
  let body;
  try {
    body = await readBody(c.request);
  } catch (e) {
    return errorResponse(e);
  }
  return run(c, async (ctx) => {
    const m = await sendChat(ctx, body);
    invalidateMem(ctx.tenant, new URL(c.request.url).host, 'chat');
    return m;
  });
}
