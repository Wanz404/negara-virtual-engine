/**
 * Pelantikan bergelombang (sama untuk semua tenant; isi gelombang 2–3 & Wapres #2552 khusus Konoha).
 *   Kloningan baru: Angkatan Perintis #0001–#1000 langsung sah dilantik (economy.inauguratedUpto = 1000),
 *   kursi #1001+ antre Gelombang 2.
 *   Gelombang 1 · Perintis 1K : warga #0001–#1000 (stempel emas PERINTIS 1K)
 *   Gelombang 2               : warga #1001–#5535 (5.531 warga pertama; nomor #3347, #4185, #4335, #4347 kosong) — migrasi 005
 *   Gelombang 3               : warga #5536–#INAUGURATED_UPTO (= MAX(citizen_number) saat pelantikan 28-11-2026) — migrasi 008
 *   Di atas INAUGURATED_UPTO  : antrean pelantikan Gelombang 4
 *
 * Satu sumber kebenaran untuk hak akses ekonomi (Iuran/Patungan, Beli tanah/usaha, Bangun, Voting, Pemerintahan):
 * `isInaugurated()` di sini, dicerminkan 1:1 oleh `nv_require_verified` di Supabase
 * (world_states.config->'economy'->>'inauguratedUpto'). Server tetap otoritas.
 * Semua status dihitung dari data warga yang sudah ada di state frontend — 0 query tambahan.
 */
import { IS_KONOHA, WORLD } from '../configs';

export const INAUGURATION_ENABLED = true;

/** Nomor kursi terakhir Perintis 1K. */
export const PIONEER_UPTO = 1000;
/** Nomor kursi terakhir Gelombang 2 (warga ke-5.531). */
export const WAVE2_UPTO = IS_KONOHA ? 5535 : PIONEER_UPTO;
/** Nomor kursi terakhir yang sudah resmi dilantik (akhir Gelombang 3). */
export const INAUGURATED_UPTO = WORLD.economy.inauguratedUpto ?? 0;
/** Jumlah warga yang resmi dilantik (Perintis + Gelombang 2 + Gelombang 3) — hasil hitung DB saat migrasi 008. */
export const INAUGURATED_COUNT = IS_KONOHA ? 8680 : PIONEER_UPTO;

const fmt = (n: number) => n.toLocaleString('id-ID');
const seat = (n: number) => `#${String(n).padStart(4, '0')}`;
/** "8.680+" — angka yang tampil di ticker, Alun-Alun & E-KTP. */
export const INAUGURATED_LABEL = IS_KONOHA ? `${fmt(INAUGURATED_COUNT)}+` : fmt(INAUGURATED_COUNT);
/** Spanduk Alun-Alun di peta. */
export const INAUGURATION_BANNER = IS_KONOHA ? `${INAUGURATED_LABEL} WARGA RESMI DILANTIK` : `PERINTIS #0001–#1000 SAH DILANTIK`;

export type InaugurationTier = 'pioneer' | 'wave2' | 'wave3' | 'queue';

export interface InaugurationBadge {
  tier: InaugurationTier;
  title: string;
  subtitle: string;
}

interface GateCitizen {
  citizenNumber: number;
  followStatus?: string;
}

/**
 * true = warga resmi dilantik → akses penuh Iuran & Beli-beli.
 * Terverifikasi follow ATAU nomor kursi masuk gelombang yang sudah dilantik. Dimakzulkan selalu terkunci.
 */
export function isInaugurated(c: GateCitizen | null | undefined): boolean {
  if (!c || c.followStatus === 'impeached') return false;
  if (c.followStatus === 'verified') return true;
  return INAUGURATION_ENABLED && Number.isFinite(c.citizenNumber) && c.citizenNumber >= 1 && c.citizenNumber <= INAUGURATED_UPTO;
}

/** Warga yang dimakzulkan tidak mendapat badge (stempel "SAH DILANTIK" akan bertentangan dengan status di kartu). */
export function inaugurationBadge(citizenNumber: number, followStatus?: string): InaugurationBadge | null {
  if (!INAUGURATION_ENABLED || followStatus === 'impeached' || !Number.isFinite(citizenNumber) || citizenNumber < 1) return null;
  if (citizenNumber <= PIONEER_UPTO)
    return { tier: 'pioneer', title: 'SAH DILANTIK · PERINTIS 1K', subtitle: `Gelombang 1 · Pendiri ${WORLD.copy.nationName}` };
  if (citizenNumber <= WAVE2_UPTO)
    return { tier: 'wave2', title: 'SAH DILANTIK · GELOMBANG 2', subtitle: 'Resmi Dilantik · Akses penuh Iuran & Beli' };
  if (citizenNumber <= INAUGURATED_UPTO)
    return { tier: 'wave3', title: 'SAH DILANTIK · GELOMBANG 3', subtitle: 'Resmi Dilantik · Akses penuh Iuran & Beli' };
  return { tier: 'queue', title: 'ANTREAN PELANTIKAN', subtitle: `Menunggu pelantikan Gelombang ${IS_KONOHA ? 4 : 2}` };
}

/** Wapres baru (serah terima #0002 → #2552, migrasi 008). */
export const NEW_DEPUTY = { seat: 2552, name: 'Adias', ig: 'adprji_' } as const;

const KONOHA_TICKER =
  `BREAKING: ${seat(NEW_DEPUTY.seat)} ${NEW_DEPUTY.name} (@${NEW_DEPUTY.ig}) RESMI DILANTIK SEBAGAI WAKIL PRESIDEN KONOHA usai menang Pemilu Komentar Cawapres!` +
  `     •     PELANTIKAN GELOMBANG 3: ${INAUGURATED_LABEL} Warga Resmi Dilantik! Warga #5536–${seat(INAUGURATED_UPTO)} kini bebas Iuran Proyek & Beli Warung, Kavling RT & Item. ` +
  `Warga ${seat(INAUGURATED_UPTO + 1)} ke atas masuk antrean Gelombang 4.`;

/** Kartu pengumuman resmi yang dipin di paling atas panel Berita (statis, tidak ada insert DB). */
const KONOHA_PINNED_NEWS = {
  title: `Wapres Baru ${NEW_DEPUTY.name} ${seat(NEW_DEPUTY.seat)} & Pelantikan Gelombang 3`,
  body:
    `${NEW_DEPUTY.name} (${seat(NEW_DEPUTY.seat)}, @${NEW_DEPUTY.ig}) resmi dilantik sebagai Wakil Presiden ${WORLD.copy.nationName} setelah memenangkan Pemilu Komentar Cawapres, ` +
    'menggantikan Wanz #0002 yang mengundurkan diri (tetap tercatat sebagai Angkatan Perintis). ' +
    `Bersamaan dengan itu Gelombang 3 #5536–${seat(INAUGURATED_UPTO)} resmi dilantik — total ${INAUGURATED_LABEL} warga sah: ` +
    'Perintis #0001–#1000, Gelombang 2 #1001–#5535 dan Gelombang 3. Seluruhnya berhak ikut Iuran/Patungan proyek nasional, beli warung, kavling RT & item, serta voting. ' +
    `Warga ${seat(INAUGURATED_UPTO + 1)} ke atas masuk antrean Gelombang 4.`,
};

const seatList = `${seat(1)}–${seat(PIONEER_UPTO)}`;
// Dunia Pemilu (electedLeaders): Presiden & Wapres KOSONG, dipilih lewat Pemilu — bukan kursi #0001/#0002.
const LEADERS_TICKER = WORLD.electedLeaders
  ? 'Kursi PRESIDEN & WAPRES masih KOSONG — siap diperebutkan lewat PEMILU! Menteri & 9 Naga juga menunggu pemiliknya.'
  : 'Klaim kursimu sekarang — Presiden, Wapres, Menteri & 9 Naga masih menunggu pemiliknya.';
const LEADERS_NEWS = WORLD.electedLeaders
  ? 'Kursi Presiden & Wakil Presiden KOSONG dan akan diisi pemenang Pemilu; #0003–#0030 = Kabinet Menteri.'
  : 'Kursi #0001 = Presiden, #0002 = Wakil Presiden, #0003–#0030 = Kabinet Menteri.';
export const INAUGURATION_TICKER = IS_KONOHA
  ? KONOHA_TICKER
  : `ANGKATAN PERINTIS ${seatList} LANGSUNG SAH DILANTIK! ${LEADERS_TICKER}     •     ` +
    `Perintis bebas Iuran Proyek & Beli Warung, Kavling RT & Item. Warga ${seat(PIONEER_UPTO + 1)} ke atas masuk antrean Gelombang 2.`;

export const INAUGURATION_PINNED_NEWS = IS_KONOHA
  ? KONOHA_PINNED_NEWS
  : {
      title: `Pendaftaran ${WORLD.copy.nationName} Dibuka — Angkatan Perintis ${seatList}`,
      body:
        `${WORLD.copy.nationName} resmi berdiri! 1.000 pendaftar pertama (${seatList}) tercatat sebagai Angkatan Perintis dan langsung SAH DILANTIK: ` +
        'berhak ikut Iuran/Patungan proyek nasional, beli warung, kavling RT & item, serta voting. ' +
        `${LEADERS_NEWS} Warga ${seat(PIONEER_UPTO + 1)} ke atas masuk antrean Gelombang 2.`,
    };

// Kunci lama Konoha dipertahankan agar confetti tidak tampil ulang untuk warga lama.
const CONFETTI_KEY = IS_KONOHA ? 'nv:republik-konoha:inauguration-w2-confetti' : `nv_confetti_${WORLD.worldId}`;

/** true sekali saja per perangkat (flag localStorage). Storage diblokir → anggap sudah tampil, jangan spam. */
export function takeConfettiTicket(): boolean {
  try {
    if (localStorage.getItem(CONFETTI_KEY)) return false;
    localStorage.setItem(CONFETTI_KEY, String(Date.now()));
    return true;
  } catch {
    return false;
  }
}
