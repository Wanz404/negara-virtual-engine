/**
 * Hash PIN & admin secret.
 *
 * - Hash BARU: PBKDF2-SHA256 (WebCrypto native, cepat di Workers) → "pbkdf2$<iter>$<salt>$<hash>".
 *   PIN cuma 4–6 digit: keamanannya dari kunci 1 jam setelah 5x salah, bukan dari biaya hash.
 * - Hash LAMA dari Supabase ($2a$ bcrypt / pgcrypto crypt()) tetap bisa diverifikasi (bcryptjs).
 *   Setelah sekali berhasil, pemanggil boleh menulis ulang ke PBKDF2 (1x seumur akun) agar login
 *   berikutnya hemat CPU Worker.
 */
import { compareSync } from 'bcryptjs';

const PIN_ITER = 4000;
const ADMIN_ITER = 20000;

const b64 = (u: Uint8Array): string => btoa(String.fromCharCode(...u));
const unb64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function derive(secret: string, salt: Uint8Array, iter: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations: iter }, key, 256);
  return new Uint8Array(bits);
}

export async function hashSecret(secret: string, kind: 'pin' | 'admin' = 'pin'): Promise<string> {
  const iter = kind === 'admin' ? ADMIN_ITER : PIN_ITER;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${iter}$${b64(salt)}$${b64(await derive(secret, salt, iter))}`;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

/** { ok, legacy } — legacy = true bila hash lama (bcrypt) dan sebaiknya di-upgrade. */
export async function verifySecret(secret: string, stored: string | null | undefined): Promise<{ ok: boolean; legacy: boolean }> {
  if (!stored || !secret) return { ok: false, legacy: false };
  if (stored.startsWith('pbkdf2$')) {
    const [, iterS, saltS, hashS] = stored.split('$');
    const iter = Number(iterS);
    if (!Number.isFinite(iter) || iter < 1 || iter > 200_000) return { ok: false, legacy: false };
    return { ok: timingSafeEqual(await derive(secret, unb64(saltS), iter), unb64(hashS)), legacy: false };
  }
  if (/^\$2[abxy]\$/.test(stored)) {
    try {
      return { ok: compareSync(secret, stored), legacy: true };
    } catch {
      return { ok: false, legacy: true };
    }
  }
  return { ok: false, legacy: false };
}
