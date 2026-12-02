/**
 * POST /api/auth/register — daftar warga baru: { username, igUsername, avatarColor, avatarStyle, turnstileToken }.
 * Turnstile dicek bila env TURNSTILE_SECRET_KEY diset di proyek Pages. IP disimpan sebagai hash (rate-limit 24 jam).
 * Nomor kursi dibuat berurutan PER tenant (#0001 pertama di setiap kloningan).
 */
import { ApiErr, type PagesContext, errorResponse, readBody } from '../../../server/core';
import { run } from '../../../server/http';
import { registerCitizen } from '../../../server/rpc';

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function turnstileOk(secrets: string[], token: string, ip: string | null): Promise<boolean> {
  for (const secret of secrets) {
    const form = new FormData();
    form.append('secret', secret);
    form.append('response', token);
    if (ip) form.append('remoteip', ip);
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
    const data = (await res.json().catch(() => ({}))) as { success?: boolean };
    if (res.ok && data.success === true) return true;
  }
  return false;
}

export async function onRequestPost(c: PagesContext): Promise<Response> {
  let body;
  try {
    body = await readBody(c.request);
  } catch (e) {
    return errorResponse(e);
  }
  const ip = c.request.headers.get('cf-connecting-ip');
  const secrets = String(c.env.TURNSTILE_SECRET_KEY ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (secrets.length) {
    const token = String(body.turnstileToken ?? '');
    if (!token) return errorResponse(new ApiErr('Verifikasi anti-bot belum selesai. Coba lagi.'));
    if (!(await turnstileOk(secrets, token, ip))) return errorResponse(new ApiErr('Verifikasi anti-bot gagal. Coba lagi.', 403));
  }
  return run(c, async (ctx) => {
    const ipHash = ip ? await sha256Hex(`${ip}:${ctx.tenant}:${c.env.IP_HASH_SALT ?? 'negara-virtual'}`) : null;
    return {
      citizen: await registerCitizen(
        ctx,
        { p_username: body.username, p_ig_username: body.igUsername, p_avatar_color: body.avatarColor, p_avatar_style: body.avatarStyle },
        ipHash,
      ),
    };
  });
}
