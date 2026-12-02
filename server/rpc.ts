/**
 * Semua aksi game — port 1:1 dari RPC PL/pgSQL Supabase (lihat backup migrasi) ke Cloudflare D1.
 *
 * Konkurensi: D1 menjalankan tiap db.batch() sebagai SATU transaksi dan menserialkan semua tulis.
 * Pengganti `SELECT ... FOR UPDATE`: baca → hitung → batch berisi `guard()` (cek ulang kondisi di
 * dalam transaksi) + UPDATE/INSERT. Bila kondisi berubah, batch di-rollback dan dispatcher mencoba
 * ulang otomatis (maks. 3x). Saldo tidak mungkin minus / klaim ganda.
 *
 * SETIAP query memfilter tenant_id.
 */
import { ApiErr, type Ctx, type Row, guard, int, iso, parseJson, str, wibDate } from './core';
import {
  type Config,
  assertCooldown,
  assertFreeText,
  assertIgUsername,
  authCitizen,
  chatSystemStmts,
  chatTrimStmt,
  cleanIg,
  cleanText,
  containsProfanity,
  econNum,
  ensurePlots,
  findBuilding,
  findTier,
  fmtWait,
  getWorld,
  hasBadChars,
  newsStmt,
  pad,
  plotPrice,
  propertyIncome,
  rankSalaryBonusTier,
  requireVerified,
  resolveTier,
  resolveTitle,
  ringName,
  ringsForPopulation,
  stripInvisible,
  tag,
  tierPerk,
  tierPerkNum,
} from './game';
import { TENANTS } from '../src/config/tenants';
import { hashSecret, verifySecret } from './hash';
import { chatJson, citizenPrivate, citizenPublic, plotJson, pollJson, worldJson } from './serialize';

export type Handler = (ctx: Ctx, a: Row) => Promise<unknown>;

const auth = (ctx: Ctx, a: Row) => authCitizen(ctx, a.p_citizen_id, a.p_token);
const clampInt = (v: unknown, d: number, lo: number, hi: number) => Math.min(Math.max(int(v ?? d, d), lo), hi);
const currency = (c: Config) => String(c?.currency?.code ?? 'koin');

/** Jabatan inti yang di dunia Pemilu (config.electedLeaders) hanya diisi lewat admin_set_leader. */
const LEADER_TIERS = ['head', 'deputy'];
/** Tier rakyat (terakhir) — dipakai untuk kursi #0001/#0002 dunia Pemilu & pejabat yang diganti. */
const citizenTier = (c: Config): Row | null => {
  const tiers: Row[] = Array.isArray(c?.tiers) ? c.tiers : [];
  return tiers[tiers.length - 1] ?? null;
};

async function citizenById(ctx: Ctx, id: string): Promise<Row> {
  const c = await ctx.db.prepare('SELECT * FROM citizens WHERE id = ? AND tenant_id = ?').bind(id, ctx.tenant).first<Row>();
  if (!c) throw new ApiErr('Warga tidak ditemukan.');
  return c;
}

/** Guard: kolom warga masih bernilai sama dengan yang dibaca (NULL-aman). */
function citizenUnchanged(ctx: Ctx, c: Row, col: string) {
  return guard(ctx, `(SELECT coalesce(${col}, '') FROM citizens WHERE id = ? AND tenant_id = ?) = ?`, c.id, ctx.tenant, str(c[col]));
}

function pinOk(pin: unknown): pin is string {
  return typeof pin === 'string' && /^[0-9]{4,6}$/.test(pin);
}

// ===========================================================================
// ADMIN
// ===========================================================================
const DENIED = 'Akses admin ditolak (PIN salah, atau terkunci 15 menit setelah 10x gagal).';

/** nv_admin_ok — ADMIN secret, atau SYNC secret (worker verifikasi follow) bila allowSync. */
async function adminOk(ctx: Ctx, secret: unknown, allowSync = false): Promise<void> {
  const s = await ctx.db.prepare('SELECT * FROM world_secrets WHERE tenant_id = ?').bind(ctx.tenant).first<Row>();
  if (!s) throw new ApiErr(DENIED, 403);
  if (s.locked_until && Date.parse(s.locked_until) > ctx.now) throw new ApiErr(DENIED, 403);
  const p = typeof secret === 'string' ? secret : '';
  let ok = false;
  let upgrade: string | null = null;
  if (p) {
    const a = await verifySecret(p, s.admin_secret_hash);
    if (a.ok) {
      ok = true;
      if (a.legacy) upgrade = 'admin_secret_hash';
    } else if (allowSync) {
      const b = await verifySecret(p, s.sync_secret_hash);
      if (b.ok) {
        ok = true;
        if (b.legacy) upgrade = 'sync_secret_hash';
      }
    }
  }
  if (ok) {
    if (upgrade) {
      await ctx.db.prepare(`UPDATE world_secrets SET ${upgrade} = ?, failed_attempts = 0 WHERE tenant_id = ?`).bind(await hashSecret(p, 'admin'), ctx.tenant).run();
    } else if (int(s.failed_attempts) > 0) {
      await ctx.db.prepare('UPDATE world_secrets SET failed_attempts = 0 WHERE tenant_id = ?').bind(ctx.tenant).run();
    }
    return;
  }
  await ctx.db
    .prepare(
      `UPDATE world_secrets SET
         locked_until = CASE WHEN failed_attempts + 1 >= 10 THEN ? ELSE locked_until END,
         failed_attempts = CASE WHEN failed_attempts + 1 >= 10 THEN 0 ELSE failed_attempts + 1 END
       WHERE tenant_id = ?`,
    )
    .bind(iso(ctx.now + 15 * 60_000), ctx.tenant)
    .run();
  throw new ApiErr(DENIED, 403);
}

function buildPollOptions(options: unknown): string {
  if (!Array.isArray(options) || options.length < 2 || options.length > 4) throw new ApiErr('Voting harus punya 2–4 pilihan.');
  return JSON.stringify(
    options.map((o, i) => {
      const label = cleanText(o);
      assertFreeText(label, 40, 'Pilihan voting');
      return { id: String.fromCharCode(97 + i), label };
    }),
  );
}

const usernameList = (v: unknown): string[] =>
  [...new Set((Array.isArray(v) ? v : []).map((u) => cleanIg(u)).filter((u) => u !== ''))];

// ===========================================================================
// REGISTRASI (nv_register_citizen_core) — nomor kursi berurutan PER tenant, mulai #0001.
// ===========================================================================
export async function registerCitizen(ctx: Ctx, a: Row, ipHash: string | null): Promise<Row> {
  const ig = cleanIg(a.p_ig_username);
  assertIgUsername(ig);
  const { world, config } = await getWorld(ctx);
  if (ig === String(world.ig_account_handle).toLowerCase()) throw new ApiErr('Gunakan akun Instagram pribadimu, bukan akun resmi negara.');

  const nameMax = int(config?.registration?.displayNameMaxLength, 16);
  let name = cleanText(a.p_username);
  if (name === '') name = [...ig].slice(0, nameMax).join('');
  if ([...name].length > nameMax) throw new ApiErr(`Nama tampilan maksimal ${nameMax} karakter.`);
  if (hasBadChars(name)) throw new ApiErr('Nama tampilan mengandung karakter yang tidak diizinkan.');
  if (containsProfanity(name) || containsProfanity(ig)) throw new ApiErr('Nama atau username mengandung kata yang tidak diizinkan.');
  const color = typeof a.p_avatar_color === 'string' ? a.p_avatar_color : '';
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) throw new ApiErr('Warna avatar tidak valid.');
  const style = a.p_avatar_style ?? {};
  if (!style || typeof style !== 'object' || Array.isArray(style) || JSON.stringify(style).length > 400) throw new ApiErr('Gaya avatar tidak valid.');

  const dup = await ctx.db.prepare('SELECT 1 AS x FROM citizens WHERE tenant_id = ? AND ig_username = ?').bind(ctx.tenant, ig).first();
  if (dup) throw new ApiErr(`Username Instagram @${ig} sudah terdaftar. Kalau itu akunmu, pakai "Masuk KTP".`);

  const maxPerIp = int(config?.registration?.maxRegistrationsPerIp24h, 2);
  if (ipHash && maxPerIp > 0) {
    const r = await ctx.db
      .prepare('SELECT count(*) AS n FROM citizens WHERE tenant_id = ? AND ip_hash = ? AND created_at > ?')
      .bind(ctx.tenant, ipHash, iso(ctx.now - 24 * 3600_000))
      .first<{ n: number }>();
    if (int(r?.n) >= maxPerIp) throw new ApiErr(`Batas pendaftaran dari jaringan ini sudah tercapai (maks. ${maxPerIp} per 24 jam).`);
  }

  const n = int(world.last_citizen_number) + 1;
  let tier = resolveTier(config, n);
  if (!tier) throw new ApiErr(`Config kasta dunia "${ctx.tenant}" kosong.`, 500);
  // Dunia Pemilu: kursi #0001/#0002 tetap warga biasa; Presiden/Wapres kosong sampai admin_set_leader.
  // Flag dibaca juga dari src/config/tenants.ts agar aman walau world_states.config belum di-seed ulang.
  const elected = config?.electedLeaders === true || TENANTS[ctx.tenant]?.electedLeaders === true;
  if (elected && LEADER_TIERS.includes(String(tier.id))) tier = citizenTier(config) ?? tier;
  const title = resolveTitle(tier, n);
  const ktp = `${config?.ktpPrefix ?? ctx.tenant.slice(0, 2).toUpperCase()}-${pad(n, 4)}`;
  const rtRw = `RT ${pad((Math.floor((n - 1) / 50) % 10) + 1, 2)} / RW ${pad(Math.floor((n - 1) / 500) + 1, 2)} • Ring ${ringsForPopulation(config, n - 1)}`;
  const id = crypto.randomUUID();
  const token = crypto.randomUUID();

  const stmts = [
    ctx.db
      .prepare('UPDATE world_states SET last_citizen_number = ?, updated_at = ? WHERE tenant_id = ? AND last_citizen_number = ?')
      .bind(n, ctx.nowIso, ctx.tenant, n - 1),
    guard(ctx, 'g.last_citizen_number = ?', n),
    ctx.db
      .prepare(
        `INSERT INTO citizens (id, tenant_id, citizen_number, ktp_code, username, ig_username, follow_status, joined_day, rt_rw_address,
           secret_token, avatar_color, avatar_style, tier_id, role_title, coins, ip_hash, created_at, last_active_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        ctx.tenant,
        n,
        ktp,
        name,
        ig,
        int(world.day_number, 1),
        rtRw,
        token,
        color,
        JSON.stringify(style),
        String(tier.id),
        title,
        int(config?.economy?.startingCoins, 20),
        ipHash,
        ctx.nowIso,
        ctx.nowIso,
      ),
  ];
  const newRings = ringsForPopulation(config, n);
  const expand = newRings > int(world.current_ring_unlocked, 1);
  if (expand) {
    stmts.push(
      ctx.db.prepare('UPDATE world_states SET current_ring_unlocked = ? WHERE tenant_id = ? AND current_ring_unlocked < ?').bind(newRings, ctx.tenant, newRings),
      newsStmt(ctx, null, 'expansion', `EKSPANSI WILAYAH! ${ringName(config, newRings)} (Ring ${newRings}) resmi dibuka — populasi tembus ${n} warga!`),
    );
  }
  stmts.push(newsStmt(ctx, id, 'join', `Selamat datang ${tag(name, n)} — ${title}!`));
  try {
    await ctx.db.batch(stmts);
  } catch (e) {
    if (/ig_username/i.test(String((e as Error)?.message))) throw new ApiErr(`Username Instagram @${ig} sudah terdaftar.`);
    throw e;
  }
  if (expand || n === 1) await ensurePlots(ctx, config, newRings);
  const c = await citizenById(ctx, id);
  return { ...citizenPrivate(c), secret_token: c.secret_token };
}

// ===========================================================================
// LOGIN (0 UPDATE di jalur sukses; hanya hash lama bcrypt di-upgrade 1x seumur akun)
// ===========================================================================
async function upgradeLegacyPin(ctx: Ctx, c: Row, pin: string, legacy: boolean): Promise<void> {
  if (!legacy) return;
  const h = await hashSecret(pin, 'pin');
  // Tidak menunda respons login; gagal pun tidak masalah (hash lama tetap valid).
  ctx.waitUntilSafe(
    ctx.db.prepare('UPDATE citizens SET recovery_pin_hash = ? WHERE id = ? AND tenant_id = ? AND recovery_pin_hash = ?').bind(h, c.id, ctx.tenant, c.recovery_pin_hash).run(),
  );
}

async function pinFailure(ctx: Ctx, c: Row): Promise<never> {
  const r = await ctx.db
    .prepare(
      `UPDATE citizens SET
         recovery_locked_until = CASE WHEN recovery_failed_attempts + 1 >= 5 THEN ? ELSE recovery_locked_until END,
         recovery_failed_attempts = CASE WHEN recovery_failed_attempts + 1 >= 5 THEN 0 ELSE recovery_failed_attempts + 1 END
       WHERE id = ? AND tenant_id = ?
       RETURNING recovery_failed_attempts, recovery_locked_until`,
    )
    .bind(iso(ctx.now + 3600_000), c.id, ctx.tenant)
    .first<Row>();
  const locked = r?.recovery_locked_until && Date.parse(r.recovery_locked_until) > ctx.now;
  const left = locked ? 0 : 5 - int(r?.recovery_failed_attempts);
  throw new ApiErr(left <= 0 ? 'PIN salah. KTP dikunci 1 jam.' : `PIN salah. Sisa ${left} percobaan.`);
}

async function checkPin(ctx: Ctx, c: Row, pin: string): Promise<void> {
  if (c.recovery_locked_until && Date.parse(c.recovery_locked_until) > ctx.now) {
    throw new ApiErr(`Terlalu banyak percobaan. Coba lagi dalam ${fmtWait(Date.parse(c.recovery_locked_until) - ctx.now)}.`);
  }
  const v = await verifySecret(pin, c.recovery_pin_hash);
  if (!v.ok) await pinFailure(ctx, c);
  if (int(c.recovery_failed_attempts) !== 0 || c.recovery_locked_until) {
    await ctx.db.prepare('UPDATE citizens SET recovery_failed_attempts = 0, recovery_locked_until = NULL WHERE id = ? AND tenant_id = ?').bind(c.id, ctx.tenant).run();
  }
  await upgradeLegacyPin(ctx, c, pin, v.legacy);
}

/** nv_quick_resolve: username IG (unik) → nama tampilan (bisa kembar → ambiguous). */
async function quickResolve(ctx: Ctx, raw: unknown): Promise<{ status: 'not_found' | 'ambiguous' | 'found'; c?: Row }> {
  const q = String(raw ?? '')
    .replace(/^[\s@]+/, '')
    .trim()
    .toLowerCase();
  if (q === '' || [...q].length > 40) return { status: 'not_found' };
  const byIg = await ctx.db.prepare('SELECT * FROM citizens WHERE tenant_id = ? AND ig_username = ?').bind(ctx.tenant, q).first<Row>();
  if (byIg) return { status: 'found', c: byIg };
  const r = await ctx.db.prepare('SELECT * FROM citizens WHERE tenant_id = ? AND lower(username) = ? LIMIT 2').bind(ctx.tenant, q).all<Row>();
  if (r.results.length === 0) return { status: 'not_found' };
  if (r.results.length > 1) return { status: 'ambiguous' };
  return { status: 'found', c: r.results[0] };
}

export async function quickLogin(ctx: Ctx, a: Row): Promise<Row> {
  const r = await quickResolve(ctx, a.p_username);
  if (r.status === 'ambiguous') throw new ApiErr('Ada beberapa warga dengan nama itu. Ketik username Instagram-mu.');
  if (r.status !== 'found' || !r.c) throw new ApiErr('Username tidak ditemukan.');
  const pin = a.p_pin;
  if (!pinOk(pin)) throw new ApiErr('PIN harus 4–6 digit angka.');
  const c = r.c;
  if (!c.recovery_pin_hash) {
    if (int(c.citizen_number) <= 10) throw new ApiErr('Akun ini dilindungi pengaman khusus. Gunakan pemulihan akun.');
    const h = await hashSecret(pin, 'pin');
    const u = await ctx.db
      .prepare(
        'UPDATE citizens SET recovery_pin_hash = ?, recovery_failed_attempts = 0, recovery_locked_until = NULL WHERE id = ? AND tenant_id = ? AND recovery_pin_hash IS NULL RETURNING *',
      )
      .bind(h, c.id, ctx.tenant)
      .first<Row>();
    if (!u) throw new ApiErr('PIN akun ini baru saja dibuat. Masukkan PIN tersebut.');
    return { ok: true, citizen_id: u.id, secret_token: u.secret_token, pin_created: true, citizen: citizenPrivate(u) };
  }
  await checkPin(ctx, c, pin);
  return { ok: true, citizen_id: c.id, secret_token: c.secret_token, pin_created: false, citizen: citizenPrivate(c) };
}

export async function getMyCitizen(ctx: Ctx, a: Row): Promise<Row> {
  return citizenPrivate(await auth(ctx, a));
}

// ===========================================================================
// HANDLER
// ===========================================================================
export const HANDLERS: Record<string, Handler> = {
  // ---------------- Publik (baca) ----------------
  async get_world_state(ctx) {
    const { world } = await getWorld(ctx);
    return worldJson(world);
  },

  async get_news(ctx, a) {
    const r = await ctx.db
      .prepare('SELECT id, category, message, citizen_id, created_at FROM news_feed WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?')
      .bind(ctx.tenant, clampInt(a.p_limit, 30, 1, 100))
      .all<Row>();
    return r.results;
  },

  async get_map_citizens(ctx, a) {
    return mapCitizens(ctx, a.p_me ? String(a.p_me) : null, clampInt(a.p_limit, 120, 1, 200));
  },

  async get_plots(ctx, a) {
    const rings = (Array.isArray(a.p_rings) ? a.p_rings : []).map((x: unknown) => int(x)).filter((x: number) => x >= 1 && x <= 60);
    if (!rings.length) return [];
    const r = await ctx.db
      .prepare('SELECT * FROM land_plots WHERE tenant_id = ? AND ring_level IN (SELECT value FROM json_each(?))')
      .bind(ctx.tenant, JSON.stringify(rings))
      .all<Row>();
    return r.results.map(plotJson);
  },

  async get_owned_plots(ctx, a) {
    const rings = (Array.isArray(a.p_rings) ? a.p_rings : []).map((x: unknown) => int(x)).filter((x: number) => x >= 1 && x <= 60);
    if (!rings.length) return [];
    return ownedPlots(ctx, rings);
  },

  async get_leaderboard(ctx, a) {
    const tab = String(a.p_tab ?? '');
    const limit = clampInt(a.p_limit, 50, 1, 100);
    const offset = Math.max(int(a.p_offset, 0), 0);
    const qRaw = String(a.p_search ?? '')
      .trim()
      .replace(/^[@#]+|[@#]+$/g, '')
      .trim()
      .toLowerCase();
    const q = qRaw === '' ? null : qRaw;
    const qNum = q ? q.replace(/^0+/, '') : '';
    const match = `(instr(lower(c.username), ?) > 0 OR instr(c.ig_username, ?) > 0 OR CAST(c.citizen_number AS TEXT) = ? OR instr(lower(c.role_title), ?) > 0)`;
    const mb = q ? [q, q, qNum, q] : [];

    if (tab === 'landlords') {
      const r = await ctx.db
        .prepare(
          `WITH agg AS (
             SELECT owner_citizen_id AS cid, count(*) AS plots, coalesce(sum(building_level), 0) AS levels
             FROM land_plots WHERE tenant_id = ?1 AND owner_citizen_id IS NOT NULL GROUP BY owner_citizen_id
           ), ranked AS (
             SELECT c.*, a.plots AS _plots, a.levels AS _levels,
                    row_number() OVER (ORDER BY a.levels DESC, a.plots DESC, c.citizen_number) AS _rk
             FROM agg a JOIN citizens c ON c.id = a.cid AND c.tenant_id = ?1
           )
           SELECT * FROM ranked c ${q ? `WHERE ${match.replace(/\?/g, () => '?')}` : ''} ORDER BY _rk LIMIT ? OFFSET ?`,
        )
        .bind(ctx.tenant, ...mb, limit, offset)
        .all<Row>();
      return r.results.map(({ _plots, _levels, _rk, ...c }) => ({ rank: _rk, citizen: citizenPublic(c), plots_count: _plots, total_levels: _levels }));
    }

    const range = tab === 'founders' ? 'AND c.citizen_number <= 100' : tab === 'gen1' ? 'AND c.citizen_number BETWEEN 101 AND 1000' : '';
    if (tab === 'richest') {
      if (!q) {
        const r = await ctx.db
          .prepare('SELECT * FROM citizens c WHERE c.tenant_id = ? ORDER BY c.coins DESC, c.citizen_number LIMIT ? OFFSET ?')
          .bind(ctx.tenant, limit, offset)
          .all<Row>();
        return r.results.map((c, i) => ({ rank: offset + i + 1, citizen: citizenPublic(c), plots_count: 0, total_levels: 0 }));
      }
      const r = await ctx.db
        .prepare(
          `SELECT * FROM (SELECT c.*, row_number() OVER (ORDER BY c.coins DESC, c.citizen_number) AS _rk FROM citizens c WHERE c.tenant_id = ?) c
           WHERE ${match} ORDER BY _rk LIMIT ? OFFSET ?`,
        )
        .bind(ctx.tenant, ...mb, limit, offset)
        .all<Row>();
      return r.results.map(({ _rk, ...c }) => ({ rank: _rk, citizen: citizenPublic(c), plots_count: 0, total_levels: 0 }));
    }
    const r = await ctx.db
      .prepare(`SELECT * FROM citizens c WHERE c.tenant_id = ? ${range} ${q ? `AND ${match}` : ''} ORDER BY c.citizen_number LIMIT ? OFFSET ?`)
      .bind(ctx.tenant, ...mb, limit, offset)
      .all<Row>();
    return r.results.map((c) => ({ rank: c.citizen_number, citizen: citizenPublic(c), plots_count: 0, total_levels: 0 }));
  },

  async get_my_ranks(ctx, a) {
    const c = await citizenById(ctx, String(a.p_citizen_id ?? ''));
    const [w, mine] = await ctx.db.batch<Row>([
      ctx.db
        .prepare('SELECT 1 + count(*) AS n FROM citizens WHERE tenant_id = ? AND (coins > ? OR (coins = ? AND citizen_number < ?))')
        .bind(ctx.tenant, c.coins, c.coins, c.citizen_number),
      ctx.db
        .prepare('SELECT count(*) AS plots, coalesce(sum(building_level), 0) AS levels FROM land_plots WHERE tenant_id = ? AND owner_citizen_id = ?')
        .bind(ctx.tenant, c.id),
    ]);
    const plots = int(mine.results[0]?.plots);
    const levels = int(mine.results[0]?.levels);
    let land: number | null = null;
    if (plots > 0) {
      const r = await ctx.db
        .prepare(
          `WITH agg AS (
             SELECT owner_citizen_id AS cid, count(*) AS plots, sum(building_level) AS levels, min(owner_number) AS num
             FROM land_plots WHERE tenant_id = ?1 AND owner_citizen_id IS NOT NULL GROUP BY owner_citizen_id
           ) SELECT 1 + count(*) AS n FROM agg WHERE levels > ?2 OR (levels = ?2 AND plots > ?3) OR (levels = ?2 AND plots = ?3 AND num < ?4)`,
        )
        .bind(ctx.tenant, levels, plots, int(c.citizen_number))
        .first<Row>();
      land = int(r?.n);
    }
    return { citizen_number: c.citizen_number, wealth_rank: int(w.results[0]?.n), landlord_rank: land };
  },

  async get_project_top_donors(ctx, a) {
    const r = await ctx.db
      .prepare(
        `SELECT d.citizen_id, c.username, c.citizen_number, d.amount FROM project_donations d
         JOIN citizens c ON c.id = d.citizen_id AND c.tenant_id = d.tenant_id
         WHERE d.tenant_id = ? AND d.project_id = ? ORDER BY d.amount DESC, c.citizen_number LIMIT ?`,
      )
      .bind(ctx.tenant, str(a.p_project_id), clampInt(a.p_limit, 10, 1, 50))
      .all<Row>();
    return r.results.map((x) => ({ citizen_id: x.citizen_id, tag: tag(x.username, int(x.citizen_number)), amount: x.amount }));
  },

  async get_project_donor_board(ctx, a) {
    const r = await ctx.db
      .prepare(
        `SELECT d.citizen_id, c.citizen_number, c.username, c.role_title, c.tier_id, d.amount FROM project_donations d
         JOIN citizens c ON c.id = d.citizen_id AND c.tenant_id = d.tenant_id
         WHERE d.tenant_id = ? AND d.project_id = ? AND d.amount > 0 ORDER BY d.amount DESC, c.citizen_number LIMIT ?`,
      )
      .bind(ctx.tenant, str(a.p_project_id), clampInt(a.p_limit, 10, 1, 50))
      .all<Row>();
    return r.results.map((x, i) => ({ rank: i + 1, ...x }));
  },

  async get_property_owners(ctx, a) {
    const r = await ctx.db
      .prepare(
        `SELECT cp.citizen_id, c.citizen_number, c.username, c.role_title, cp.property_type, t.name AS property_name, t.emoji, cp.rt_label, cp.purchased_at
         FROM citizen_properties cp
         JOIN citizens c ON c.id = cp.citizen_id AND c.tenant_id = cp.tenant_id
         JOIN property_types t ON t.tenant_id = cp.tenant_id AND t.id = cp.property_type
         WHERE cp.tenant_id = ? ORDER BY cp.purchased_at DESC LIMIT ?`,
      )
      .bind(ctx.tenant, clampInt(a.p_limit, 20, 1, 50))
      .all<Row>();
    return r.results;
  },

  async get_tier_members(ctx, a) {
    const r = await ctx.db
      .prepare('SELECT * FROM citizens WHERE tenant_id = ? AND tier_id = ? ORDER BY citizen_number LIMIT ?')
      .bind(ctx.tenant, str(a.p_tier_id), clampInt(a.p_limit, 50, 1, 100))
      .all<Row>();
    return r.results.map(citizenPublic);
  },

  async get_active_polls(ctx, a) {
    let viewer: string | null = null;
    if (a.p_citizen_id && a.p_token) {
      const v = await ctx.db
        .prepare('SELECT id FROM citizens WHERE id = ? AND tenant_id = ? AND secret_token = ?')
        .bind(String(a.p_citizen_id), ctx.tenant, String(a.p_token))
        .first<Row>();
      viewer = v ? String(v.id) : null;
    }
    const r = await ctx.db
      .prepare("SELECT id FROM polls WHERE tenant_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 10")
      .bind(ctx.tenant)
      .all<Row>();
    const out = [];
    for (const p of r.results) {
      const j = await pollJson(ctx, String(p.id), viewer);
      if (j) out.push(j);
    }
    return out;
  },

  async get_global_chat(ctx, a) {
    return globalChat(ctx, clampInt(a.p_limit, 50, 1, 50));
  },

  async get_property_catalog(ctx) {
    const r = await ctx.db.prepare('SELECT id, name, emoji, price, daily_bonus, sort FROM property_types WHERE tenant_id = ? ORDER BY sort').bind(ctx.tenant).all<Row>();
    return r.results;
  },

  async get_my_properties(ctx, a) {
    const r = await ctx.db
      .prepare('SELECT property_type FROM citizen_properties WHERE tenant_id = ? AND citizen_id = ?')
      .bind(ctx.tenant, str(a.p_citizen_id))
      .all<Row>();
    return r.results.map((x) => x.property_type);
  },

  // ---------------- Sesi ----------------
  get_my_citizen: getMyCitizen,

  async recover_session(ctx, a) {
    const code = String(a.p_ktp_code ?? '')
      .trim()
      .toUpperCase();
    const c = code ? await ctx.db.prepare('SELECT * FROM citizens WHERE tenant_id = ? AND ktp_code = ?').bind(ctx.tenant, code).first<Row>() : null;
    if (!c) throw new ApiErr('Kode KTP tidak ditemukan.');
    if (!c.recovery_pin_hash) throw new ApiErr('KTP ini belum mengaktifkan PIN pemulihan.');
    await checkPin(ctx, c, typeof a.p_pin === 'string' ? a.p_pin : '');
    return { ok: true, citizen_id: c.id, secret_token: c.secret_token, citizen: citizenPrivate(c) };
  },

  async quick_login_check(ctx, a) {
    const r = await quickResolve(ctx, a.p_username);
    if (r.status !== 'found' || !r.c) return { ok: true, status: r.status };
    const c = r.c;
    const lockedMs = c.recovery_locked_until ? Date.parse(c.recovery_locked_until) - ctx.now : 0;
    return {
      ok: true,
      status: c.recovery_pin_hash ? 'has_pin' : int(c.citizen_number) <= 10 ? 'vip_protected' : 'needs_pin_setup',
      citizen_number: c.citizen_number,
      username: c.username,
      locked_minutes: lockedMs > 0 ? Math.ceil(lockedMs / 60_000) : null,
    };
  },

  quick_login: quickLogin,

  async set_recovery_pin(ctx, a) {
    const c = await auth(ctx, a);
    if (!pinOk(a.p_pin)) throw new ApiErr('PIN pemulihan harus 4–6 digit angka.');
    await ctx.db
      .prepare('UPDATE citizens SET recovery_pin_hash = ?, recovery_failed_attempts = 0, recovery_locked_until = NULL WHERE id = ? AND tenant_id = ?')
      .bind(await hashSecret(a.p_pin, 'pin'), c.id, ctx.tenant)
      .run();
    return { ok: true };
  },

  // ---------------- Verifikasi follow ----------------
  async update_citizen_instagram(ctx, a) {
    const { world, config } = await getWorld(ctx);
    const c = await auth(ctx, a);
    const ig = cleanIg(a.p_new_ig_username);
    assertIgUsername(ig);
    if (ig === String(world.ig_account_handle).toLowerCase()) throw new ApiErr('Gunakan akun Instagram pribadimu, bukan akun resmi negara.');
    if (containsProfanity(ig)) throw new ApiErr('Username mengandung kata yang tidak diizinkan.');
    if (ig === c.ig_username) throw new ApiErr('Itu username Instagram yang sama dengan sekarang.');
    assertCooldown(ctx, c.ig_changed_at, econNum(config, 'igChangeCooldownMinutes', 30), 'Username IG baru saja diganti.');
    const taken = await ctx.db.prepare('SELECT 1 AS x FROM citizens WHERE tenant_id = ? AND ig_username = ? AND id <> ?').bind(ctx.tenant, ig, c.id).first();
    if (taken) throw new ApiErr(`Username Instagram @${ig} sudah dipakai warga lain.`);
    try {
      const u = await ctx.db
        .prepare(
          `UPDATE citizens SET ig_username = ?, ig_changed_at = ?,
             follow_status = CASE WHEN follow_status = 'impeached' THEN 'impeached' ELSE 'pending' END,
             follow_checked_at = CASE WHEN follow_status = 'impeached' THEN follow_checked_at ELSE NULL END,
             last_active_at = ?
           WHERE id = ? AND tenant_id = ? RETURNING *`,
        )
        .bind(ig, ctx.nowIso, ctx.nowIso, c.id, ctx.tenant)
        .first<Row>();
      return citizenPrivate(u!);
    } catch (e) {
      if (/UNIQUE/i.test(String((e as Error)?.message))) throw new ApiErr(`Username Instagram @${ig} sudah dipakai warga lain.`);
      throw e;
    }
  },

  async request_follow_recheck(ctx, a) {
    const { config } = await getWorld(ctx);
    const c = await auth(ctx, a);
    if (c.follow_status === 'verified') throw new ApiErr('Akunmu sudah terverifikasi ✓');
    if (c.follow_status === 'impeached') throw new ApiErr('Status dimakzulkan hanya bisa dipulihkan oleh admin.');
    assertCooldown(ctx, c.follow_recheck_requested_at, econNum(config, 'recheckCooldownMinutes', 60), 'Permintaan cek ulang sudah tercatat.');
    const u = await ctx.db
      .prepare("UPDATE citizens SET follow_status = 'recheck_requested', follow_recheck_requested_at = ?, last_active_at = ? WHERE id = ? AND tenant_id = ? RETURNING *")
      .bind(ctx.nowIso, ctx.nowIso, c.id, ctx.tenant)
      .first<Row>();
    return citizenPrivate(u!);
  },

  // ---------------- Aktivitas & ekonomi ----------------
  async claim_work_reward(ctx, a) {
    const { config } = await getWorld(ctx);
    const c = await auth(ctx, a);
    assertCooldown(ctx, c.last_work_at, econNum(config, 'workCooldownMinutes', 120), 'Masih capek habis kerja!');
    const tier = findTier(config, c.tier_id);
    const reward = int(tier?.work?.reward, 10);
    const u = await ctx.db
      .prepare("UPDATE citizens SET coins = coins + ?, last_work_at = ?, last_active_at = ? WHERE id = ? AND tenant_id = ? AND coalesce(last_work_at, '') = ? RETURNING coins")
      .bind(reward, ctx.nowIso, ctx.nowIso, c.id, ctx.tenant, str(c.last_work_at))
      .first<Row>();
    if (!u) throw new ApiErr('Masih capek habis kerja! Coba lagi sebentar.');
    return { reward, coins: u.coins, label: String(tier?.work?.label ?? 'Kerja'), last_work_at: ctx.nowIso };
  },

  async post_status(ctx, a) {
    const { config } = await getWorld(ctx);
    const c = await auth(ctx, a);
    const text = cleanText(a.p_text);
    if (c.follow_status === 'impeached') throw new ApiErr('Warga yang dimakzulkan tidak bisa update status.');
    assertFreeText(text, Math.trunc(econNum(config, 'statusMaxLength', 50)), 'Status');
    assertCooldown(ctx, c.last_status_at, econNum(config, 'statusCooldownMinutes', 10), 'Status baru saja di-update.');
    const [, u] = await ctx.db.batch<Row>([
      citizenUnchanged(ctx, c, 'last_status_at'),
      ctx.db
        .prepare('UPDATE citizens SET status_text = ?, last_status_at = ?, last_active_at = ? WHERE id = ? AND tenant_id = ? RETURNING *')
        .bind(text, ctx.nowIso, ctx.nowIso, c.id, ctx.tenant),
      newsStmt(ctx, c.id, 'status', `${tag(c.username, int(c.citizen_number))}: ${text}`),
    ]);
    return citizenPrivate(u.results[0]);
  },

  async buy_land_plot(ctx, a) {
    const { world, config } = await getWorld(ctx);
    const c = await auth(ctx, a);
    requireVerified(world, config, c, 'buyLand');
    const code = String(a.p_plot_code ?? '')
      .trim()
      .toUpperCase();
    const plot = await ctx.db.prepare('SELECT * FROM land_plots WHERE tenant_id = ? AND plot_code = ?').bind(ctx.tenant, code).first<Row>();
    if (!plot) throw new ApiErr(`Kavling ${a.p_plot_code} tidak ditemukan.`);
    if (int(plot.ring_level) > int(world.current_ring_unlocked)) throw new ApiErr(`Ring ${plot.ring_level} belum dibuka.`);
    if (plot.owner_citizen_id) throw new ApiErr(`Kavling ${plot.plot_code} sudah dimiliki ${plot.owner_tag}.`);
    const max = int(config?.economy?.land?.maxPlotsPerCitizen, 5);
    const owned = await ctx.db.prepare('SELECT count(*) AS n FROM land_plots WHERE tenant_id = ? AND owner_citizen_id = ?').bind(ctx.tenant, c.id).first<Row>();
    if (int(owned?.n) >= max) throw new ApiErr(`Batas kepemilikan tercapai (maks. ${max} kavling per warga).`);
    const price = Math.floor((int(plot.price) * (100 - tierPerkNum(config, c.tier_id, 'landDiscountPct'))) / 100);
    if (int(c.coins) < price) throw new ApiErr(`Saldo kurang! Harga kavling ${plot.plot_code} adalah ${price} ${currency(config)}.`);
    const ownerTag = tag(c.username, int(c.citizen_number));

    const [, , , p] = await ctx.db.batch<Row>([
      guard(
        ctx,
        `(SELECT owner_citizen_id FROM land_plots WHERE id = ? AND tenant_id = ?) IS NULL
         AND (SELECT coins FROM citizens WHERE id = ? AND tenant_id = ?) >= ?
         AND (SELECT count(*) FROM land_plots WHERE tenant_id = ? AND owner_citizen_id = ?) < ?`,
        plot.id,
        ctx.tenant,
        c.id,
        ctx.tenant,
        price,
        ctx.tenant,
        c.id,
        max,
      ),
      ctx.db.prepare('UPDATE citizens SET coins = coins - ?, last_active_at = ? WHERE id = ? AND tenant_id = ?').bind(price, ctx.nowIso, c.id, ctx.tenant),
      newsStmt(ctx, c.id, 'property', `${ownerTag} membeli kavling ${plot.plot_code} (${price} ${currency(config)}).`),
      ctx.db
        .prepare(
          `UPDATE land_plots SET owner_citizen_id = ?, owner_tag = ?, owner_number = ?, purchased_at = ?,
             building_type = NULL, building_name = NULL, building_level = 0, last_income_claim_at = NULL
           WHERE id = ? AND tenant_id = ? RETURNING *`,
        )
        .bind(c.id, ownerTag, c.citizen_number, ctx.nowIso, plot.id, ctx.tenant),
    ]);
    const coins = int(c.coins) - price;

    // Ekspansi saat ring terluar terisi >= occupancyUnlockPct
    if (int(plot.ring_level) === int(world.current_ring_unlocked)) {
      const pct = Number(config?.map?.occupancyUnlockPct ?? 80);
      const occ = await ctx.db
        .prepare('SELECT count(owner_citizen_id) AS owned, count(*) AS total FROM land_plots WHERE tenant_id = ? AND ring_level = ?')
        .bind(ctx.tenant, plot.ring_level)
        .first<Row>();
      if (int(occ?.total) > 0 && int(occ?.owned) * 100 >= int(occ?.total) * pct) {
        const next = int(plot.ring_level) + 1;
        const u = await ctx.db
          .prepare('UPDATE world_states SET current_ring_unlocked = ?, updated_at = ? WHERE tenant_id = ? AND current_ring_unlocked = ?')
          .bind(next, ctx.nowIso, ctx.tenant, plot.ring_level)
          .run();
        if (u.meta.changes > 0) {
          await ensurePlots(ctx, config, next);
          await newsStmt(
            ctx,
            null,
            'expansion',
            `EKSPANSI WILAYAH! Kavling Ring ${plot.ring_level} hampir habis, ${ringName(config, next)} (Ring ${next}) resmi dibuka!`,
          ).run();
        }
      }
    }
    return { plot: plotJson(p.results[0]), coins, price };
  },

  async build_or_upgrade_property(ctx, a) {
    const { world, config } = await getWorld(ctx);
    const c = await auth(ctx, a);
    requireVerified(world, config, c, 'build');
    const code = String(a.p_plot_code ?? '')
      .trim()
      .toUpperCase();
    const plot = await ctx.db.prepare('SELECT * FROM land_plots WHERE tenant_id = ? AND plot_code = ?').bind(ctx.tenant, code).first<Row>();
    if (!plot) throw new ApiErr(`Kavling ${a.p_plot_code} tidak ditemukan.`);
    if (plot.owner_citizen_id !== c.id) throw new ApiErr(`Kamu bukan pemilik kavling ${plot.plot_code}.`);
    const level = int(plot.building_level);
    let b: Row | null;
    let name: string;
    let pending = 0;
    const reqName = typeof a.p_building_name === 'string' ? a.p_building_name : null;
    if (level === 0) {
      b = findBuilding(config, a.p_building_type);
      if (!b) throw new ApiErr('Jenis bangunan tidak dikenal.');
      if (b.requiresPerk && !tierPerk(config, c.tier_id, b.requiresPerk)) throw new ApiErr(`${b.name} hanya boleh dibangun pejabat / pemegang izin pemerintah.`);
      name = [...cleanText(reqName && reqName.trim() !== '' ? reqName.trim() : b.name)].slice(0, 24).join('');
      assertFreeText(name, 24, 'Nama bangunan');
    } else {
      b = findBuilding(config, plot.building_type);
      if (!b) throw new ApiErr('Data bangunan rusak, hubungi admin.');
      const maxLevel = int(b.maxLevel, 5);
      if (level >= maxLevel) throw new ApiErr(`${plot.building_name} sudah level maksimal (${maxLevel}).`);
      name = String(plot.building_name ?? '');
      if (reqName !== null && reqName.trim() !== '') {
        name = cleanText(reqName);
        assertFreeText(name, 24, 'Nama bangunan');
      }
      pending = propertyIncome(config, b, level, plot.last_income_claim_at, tierPerkNum(config, c.tier_id, 'incomeBonusPct'), ctx.now);
    }
    const cost = Math.round(Number(b.baseCost) * Number(b.upgradeMultiplier) ** level);
    if (int(c.coins) + pending < cost) throw new ApiErr(`Saldo kurang! Butuh ${cost} ${currency(config)}.`);
    const newLevel = level + 1;
    const ownerTag = tag(c.username, int(c.citizen_number));
    const [, , p] = await ctx.db.batch<Row>([
      guard(
        ctx,
        `(SELECT owner_citizen_id = ? AND building_level = ? AND coalesce(last_income_claim_at, '') = ? FROM land_plots WHERE id = ? AND tenant_id = ?)
         AND (SELECT coins FROM citizens WHERE id = ? AND tenant_id = ?) + ? >= ?`,
        c.id,
        level,
        str(plot.last_income_claim_at),
        plot.id,
        ctx.tenant,
        c.id,
        ctx.tenant,
        pending,
        cost,
      ),
      ctx.db.prepare('UPDATE citizens SET coins = coins + ? - ?, last_active_at = ? WHERE id = ? AND tenant_id = ?').bind(pending, cost, ctx.nowIso, c.id, ctx.tenant),
      ctx.db
        .prepare('UPDATE land_plots SET building_type = ?, building_name = ?, building_level = ?, last_income_claim_at = ? WHERE id = ? AND tenant_id = ? RETURNING *')
        .bind(String(b.id), name, newLevel, ctx.nowIso, plot.id, ctx.tenant),
      newsStmt(
        ctx,
        c.id,
        'property',
        newLevel === 1 ? `${ownerTag} membangun "${name}" di kavling ${plot.plot_code}!` : `"${name}" milik ${ownerTag} naik ke Level ${newLevel}!`,
      ),
    ]);
    return { plot: plotJson(p.results[0]), coins: int(c.coins) + pending - cost, cost, income_claimed: pending };
  },

  async rename_property(ctx, a) {
    const c = await auth(ctx, a);
    const name = cleanText(a.p_building_name);
    assertFreeText(name, 24, 'Nama bangunan');
    const p = await ctx.db
      .prepare('UPDATE land_plots SET building_name = ? WHERE tenant_id = ? AND plot_code = ? AND owner_citizen_id = ? AND building_level > 0 RETURNING *')
      .bind(
        name,
        ctx.tenant,
        String(a.p_plot_code ?? '')
          .trim()
          .toUpperCase(),
        c.id,
      )
      .first<Row>();
    if (!p) throw new ApiErr('Bangunan tidak ditemukan atau bukan milikmu.');
    return plotJson(p);
  },

  async claim_property_income(ctx, a) {
    const { config } = await getWorld(ctx);
    const c = await auth(ctx, a);
    const bonus = tierPerkNum(config, c.tier_id, 'incomeBonusPct');
    const code = a.p_plot_code ? String(a.p_plot_code).trim().toUpperCase() : null;
    const r = await ctx.db
      .prepare(`SELECT * FROM land_plots WHERE tenant_id = ? AND owner_citizen_id = ? AND building_level > 0 ${code ? 'AND plot_code = ?' : ''}`)
      .bind(...(code ? [ctx.tenant, c.id, code] : [ctx.tenant, c.id]))
      .all<Row>();
    const claimed: Array<{ plot: Row; amount: number }> = [];
    for (const p of r.results) {
      const amount = propertyIncome(config, findBuilding(config, p.building_type), int(p.building_level), p.last_income_claim_at, bonus, ctx.now);
      if (amount >= 1) claimed.push({ plot: p, amount });
    }
    const total = claimed.reduce((s, x) => s + x.amount, 0);
    if (total === 0) throw new ApiErr('Belum ada pendapatan properti yang bisa diklaim.');
    const cond = claimed.map(() => "(SELECT coalesce(last_income_claim_at, '') FROM land_plots WHERE id = ? AND tenant_id = ? AND owner_citizen_id = ?) = ?").join(' AND ');
    const binds = claimed.flatMap((x) => [x.plot.id, ctx.tenant, c.id, str(x.plot.last_income_claim_at)]);
    const res = await ctx.db.batch<Row>([
      guard(ctx, cond, ...binds),
      ...claimed.map((x) => ctx.db.prepare('UPDATE land_plots SET last_income_claim_at = ? WHERE id = ? AND tenant_id = ?').bind(ctx.nowIso, x.plot.id, ctx.tenant)),
      ctx.db.prepare('UPDATE citizens SET coins = coins + ?, last_active_at = ? WHERE id = ? AND tenant_id = ? RETURNING coins').bind(total, ctx.nowIso, c.id, ctx.tenant),
    ]);
    return { total, coins: res[res.length - 1].results[0]?.coins, claimed: claimed.map((x) => ({ plot_code: x.plot.plot_code, amount: x.amount })) };
  },

  async donate_to_project(ctx, a) {
    const { world, config } = await getWorld(ctx);
    const c = await auth(ctx, a);
    requireVerified(world, config, c, 'donate');
    const amount = Number(a.p_amount);
    if (!Number.isInteger(amount) || amount < 1) throw new ApiErr('Jumlah sumbangan minimal 1.');
    if (int(c.coins) < amount) throw new ApiErr('Saldo tidak cukup untuk menyumbang sebanyak itu.');
    if (int(world.active_project_completed) || world.active_project_id === '') throw new ApiErr('Belum ada proyek nasional aktif. Tunggu proyek baru dari Presiden/Admin.');
    const projects: Row[] = Array.isArray(config?.projects) ? config.projects : [];
    const pid = String(world.active_project_id);
    const projectName = projects.find((p) => p.id === pid)?.name ?? null;
    const goal = int(world.active_project_goal);
    const funding = int(world.active_project_funding) + amount;
    const completes = goal > 0 && funding >= goal;

    const stmts = [
      guard(
        ctx,
        `(SELECT coins FROM citizens WHERE id = ? AND tenant_id = ?) >= ?
         AND g.active_project_id = ? AND g.active_project_completed = 0
         AND ${completes ? 'g.active_project_funding = ?' : 'g.active_project_funding + ? < g.active_project_goal'}`,
        c.id,
        ctx.tenant,
        amount,
        pid,
        completes ? int(world.active_project_funding) : amount,
      ),
      ctx.db
        .prepare('UPDATE citizens SET coins = coins - ?, total_donated = total_donated + ?, last_active_at = ? WHERE id = ? AND tenant_id = ?')
        .bind(amount, amount, ctx.nowIso, c.id, ctx.tenant),
      ctx.db
        .prepare(
          `INSERT INTO project_donations (tenant_id, project_id, citizen_id, amount, updated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, project_id, citizen_id) DO UPDATE SET amount = amount + excluded.amount, updated_at = excluded.updated_at`,
        )
        .bind(ctx.tenant, pid, c.id, amount, ctx.nowIso),
    ];
    let done: string | null = null;
    if (completes) {
      done = pid;
      const completed = [...parseJson<string[]>(world.completed_projects, []), done];
      stmts.push(newsStmt(ctx, null, 'project', `PROYEK NASIONAL SELESAI! ${projectName ?? done} resmi beroperasi berkat gotong royong warga!`));
      const next = projects.find((p) => !completed.includes(String(p.id)));
      if (next) {
        stmts.push(
          ctx.db
            .prepare(
              'UPDATE world_states SET completed_projects = ?, active_project_id = ?, active_project_goal = ?, active_project_funding = ?, active_project_completed = 0, updated_at = ? WHERE tenant_id = ?',
            )
            .bind(JSON.stringify(completed), String(next.id), int(next.goal), Math.min(funding - goal, int(next.goal) - 1), ctx.nowIso, ctx.tenant),
          newsStmt(ctx, null, 'project', `Proyek berikutnya dimulai: ${next.emoji} ${next.name}. Ayo patungan!`),
        );
      } else {
        stmts.push(
          ctx.db
            .prepare('UPDATE world_states SET completed_projects = ?, active_project_funding = active_project_goal, active_project_completed = 1, updated_at = ? WHERE tenant_id = ?')
            .bind(JSON.stringify(completed), ctx.nowIso, ctx.tenant),
        );
      }
    } else {
      stmts.push(
        ctx.db.prepare('UPDATE world_states SET active_project_funding = active_project_funding + ?, updated_at = ? WHERE tenant_id = ?').bind(amount, ctx.nowIso, ctx.tenant),
      );
    }
    if (amount >= 50) {
      stmts.push(...chatSystemStmts(ctx, c, `baru saja menyumbang ${amount} ${currency(config)} untuk ${projectName ?? 'Proyek Nasional'}! 🏛️`));
    }
    stmts.push(ctx.db.prepare('SELECT * FROM world_states WHERE tenant_id = ?').bind(ctx.tenant));
    const res = await ctx.db.batch<Row>(stmts);
    return { coins: int(c.coins) - amount, world: worldJson(res[res.length - 1].results[0]), completed_project_id: done };
  },

  // ---------------- Pemerintahan ----------------
  async cast_poll_vote(ctx, a) {
    const { world, config } = await getWorld(ctx);
    const c = await auth(ctx, a);
    requireVerified(world, config, c, 'vote');
    const pollId = String(a.p_poll_id ?? '');
    const poll = await ctx.db.prepare('SELECT * FROM polls WHERE id = ? AND tenant_id = ?').bind(pollId, ctx.tenant).first<Row>();
    if (!poll) throw new ApiErr('Voting tidak ditemukan.');
    if (poll.status !== 'active' || (poll.closes_at && Date.parse(poll.closes_at) < ctx.now)) throw new ApiErr('Sidang warga ini sudah ditutup.');
    const opt = String(a.p_option_id ?? '');
    if (!parseJson<Row[]>(poll.options, []).some((o) => o.id === opt)) throw new ApiErr('Pilihan voting tidak valid.');
    const ins = await ctx.db
      .prepare('INSERT OR IGNORE INTO poll_votes (tenant_id, poll_id, citizen_id, option_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(ctx.tenant, pollId, c.id, opt, ctx.nowIso)
      .run();
    if (ins.meta.changes === 0) throw new ApiErr('Kamu sudah memberikan suara di sidang ini.');
    await ctx.db.prepare('UPDATE citizens SET last_active_at = ? WHERE id = ? AND tenant_id = ?').bind(ctx.nowIso, c.id, ctx.tenant).run();
    return pollJson(ctx, pollId, c.id);
  },

  async post_announcement(ctx, a) {
    const { world, config } = await getWorld(ctx);
    const c = await auth(ctx, a);
    const text = cleanText(a.p_text);
    if (!tierPerk(config, c.tier_id, 'canAnnounce')) throw new ApiErr('Hanya Presiden & Wakil Presiden yang bisa berpidato.');
    requireVerified(world, config, c, 'governance');
    assertFreeText(text, Math.trunc(econNum(config, 'announcementMaxLength', 160)), 'Pidato');
    const [w] = await ctx.db.batch<Row>([
      ctx.db
        .prepare('UPDATE world_states SET president_announcement = ?, announcement_by_citizen_id = ?, announcement_at = ?, updated_at = ? WHERE tenant_id = ? RETURNING *')
        .bind(text, c.id, ctx.nowIso, ctx.nowIso, ctx.tenant),
      newsStmt(ctx, c.id, 'decree', `PIDATO ${String(c.role_title).toUpperCase()} ${tag(c.username, int(c.citizen_number))}: "${text}"`),
    ]);
    return worldJson(w.results[0]);
  },

  async propose_poll(ctx, a) {
    const { world, config } = await getWorld(ctx);
    const c = await auth(ctx, a);
    const direct = tierPerk(config, c.tier_id, 'canCreatePoll');
    if (!direct && !tierPerk(config, c.tier_id, 'canProposePoll')) throw new ApiErr('Hanya Presiden, Wapres, Kabinet, dan DPR yang bisa mengajukan voting.');
    requireVerified(world, config, c, 'governance');
    const question = cleanText(a.p_question);
    assertFreeText(question, 120, 'Pertanyaan voting');
    const last = await ctx.db.prepare('SELECT max(created_at) AS t FROM polls WHERE tenant_id = ? AND created_by_citizen_id = ?').bind(ctx.tenant, c.id).first<Row>();
    assertCooldown(ctx, last?.t ?? null, econNum(config, 'pollProposalCooldownMinutes', 360), 'Kamu baru saja mengajukan voting.');
    const options = buildPollOptions(a.p_options);
    const id = crypto.randomUUID();
    const stmts = [
      ctx.db
        .prepare('INSERT INTO polls (id, tenant_id, question, kind, options, status, created_by_citizen_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, ctx.tenant, question, 'policy', options, direct ? 'active' : 'pending', c.id, ctx.nowIso),
    ];
    if (direct) stmts.push(newsStmt(ctx, c.id, 'poll', `SIDANG WARGA DIBUKA: "${question}" — diajukan ${tag(c.username, int(c.citizen_number))}`));
    await ctx.db.batch(stmts);
    return pollJson(ctx, id, c.id);
  },

  // ---------------- Profil & chat ----------------
  async update_citizen_profile(ctx, a) {
    const { config } = await getWorld(ctx);
    const c = await auth(ctx, a);
    const oldName = String(c.username);
    let name = oldName;
    let nameChanged = false;
    let color = String(c.avatar_color);
    const style = parseJson<Row>(c.avatar_style, {});
    let changed = false;

    if (a.p_display_name !== null && a.p_display_name !== undefined) {
      name = cleanText(stripInvisible(a.p_display_name));
      const len = [...name].length;
      if (len < 2 || len > 24) throw new ApiErr('Nama tampilan harus 2–24 karakter.');
      if (hasBadChars(name)) throw new ApiErr('Nama tampilan mengandung karakter yang tidak diizinkan (tanpa < > { } [ ] \\ | ` ").');
      if (!/[\p{L}\p{N}]/u.test(name)) throw new ApiErr('Nama tampilan harus mengandung huruf atau angka.');
      if (containsProfanity(name)) throw new ApiErr('Nama tampilan mengandung kata yang tidak diizinkan.');
      if (name !== oldName) {
        if (c.name_updated_at) {
          const next = Date.parse(c.name_updated_at) + 24 * 3600_000;
          if (next > ctx.now) throw new ApiErr(`Nama baru saja diganti. Bisa ganti lagi dalam ${fmtWait(next - ctx.now)}.`);
        }
        nameChanged = true;
        changed = true;
      }
    }
    if (a.p_avatar_color !== null && a.p_avatar_color !== undefined && a.p_avatar_color !== c.avatar_color) {
      if (typeof a.p_avatar_color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(a.p_avatar_color)) throw new ApiErr('Warna avatar tidak valid.');
      color = a.p_avatar_color;
      changed = true;
    }
    if (a.p_accessory !== null && a.p_accessory !== undefined && a.p_accessory !== style.accessory) {
      const allowed = config?.registration?.avatarAccessories ?? ['none'];
      if (!Array.isArray(allowed) || !allowed.includes(a.p_accessory)) throw new ApiErr('Aksesori avatar tidak tersedia.');
      style.accessory = a.p_accessory;
      changed = true;
    }
    if (!changed) throw new ApiErr('Tidak ada perubahan untuk disimpan.');

    const stmts = [
      citizenUnchanged(ctx, c, 'name_updated_at'),
      ctx.db
        .prepare(
          `UPDATE citizens SET username = ?, avatar_color = ?, avatar_style = ?,
             name_updated_at = CASE WHEN ? THEN ? ELSE name_updated_at END,
             name_edit_count = name_edit_count + ?, last_active_at = ?
           WHERE id = ? AND tenant_id = ? RETURNING *`,
        )
        .bind(name, color, JSON.stringify(style), nameChanged ? 1 : 0, ctx.nowIso, nameChanged ? 1 : 0, ctx.nowIso, c.id, ctx.tenant),
    ];
    if (nameChanged) {
      stmts.push(
        ctx.db.prepare('UPDATE land_plots SET owner_tag = ? WHERE tenant_id = ? AND owner_citizen_id = ?').bind(tag(name, int(c.citizen_number)), ctx.tenant, c.id),
        ctx.db.prepare('UPDATE global_chat SET display_name = ? WHERE tenant_id = ? AND citizen_id = ?').bind(name, ctx.tenant, c.id),
        newsStmt(ctx, c.id, 'system', `🪪 Warga #${pad(int(c.citizen_number), 4)} ganti nama: ${oldName} → ${name}`),
      );
    }
    const res = await ctx.db.batch<Row>(stmts);
    return citizenPrivate(res[1].results[0]);
  },

  async send_global_chat(ctx, a) {
    return sendChat(ctx, a);
  },

  // ---------------- Ekonomi v3 ----------------
  async claim_daily_salary(ctx, a) {
    const c = await auth(ctx, a);
    if (c.last_salary_at) {
      const next = Date.parse(c.last_salary_at) + 24 * 3600_000;
      if (next > ctx.now) throw new ApiErr(`Gaji hari ini sudah diambil. Tersedia lagi dalam ${fmtWait(next - ctx.now)}.`);
    }
    const rank = rankSalaryBonusTier(String(c.tier_id));
    const pb = await ctx.db
      .prepare(
        `SELECT coalesce(sum(t.daily_bonus), 0) AS b FROM citizen_properties cp
         JOIN property_types t ON t.tenant_id = cp.tenant_id AND t.id = cp.property_type
         WHERE cp.tenant_id = ? AND cp.citizen_id = ?`,
      )
      .bind(ctx.tenant, c.id)
      .first<Row>();
    const prop = int(pb?.b);
    const total = 50 + rank + prop;
    const u = await ctx.db
      .prepare("UPDATE citizens SET coins = coins + ?, last_salary_at = ?, last_active_at = ? WHERE id = ? AND tenant_id = ? AND coalesce(last_salary_at, '') = ? RETURNING *")
      .bind(total, ctx.nowIso, ctx.nowIso, c.id, ctx.tenant, str(c.last_salary_at))
      .first<Row>();
    if (!u) throw new ApiErr('Gaji hari ini sudah diambil.');
    return { reward: total, base: 50, rank_bonus: rank, property_bonus: prop, coins: u.coins, citizen: citizenPrivate(u) };
  },

  async do_quick_work(ctx, a) {
    const c = await auth(ctx, a);
    const today = wibDate(ctx.now);
    const count = c.quick_work_date === today ? int(c.quick_work_count) : 0;
    if (count >= 3) throw new ApiErr('Jatah Kerja Cepat hari ini habis (3/3). Balik lagi besok ya!');
    if (c.quick_work_at) {
      const next = Date.parse(c.quick_work_at) + 2 * 3600_000;
      if (next > ctx.now) throw new ApiErr(`Masih capek habis kerja! Coba lagi dalam ${fmtWait(next - ctx.now)}.`);
    }
    const labels = [
      'Jaga Warung Madura',
      'Narik Ojol Alun-Alun',
      'Rapat Lembur DPR',
      'Bantu Cor Stasiun',
      'Jadi Kang Parkir Minimarket',
      'Antar Paket Kilat',
      'Jualan Cilok Depan Istana',
      'Bikin Konten FYP',
    ];
    const label = labels[Math.floor(Math.random() * labels.length)];
    const u = await ctx.db
      .prepare(
        "UPDATE citizens SET coins = coins + 25, quick_work_at = ?, quick_work_date = ?, quick_work_count = ?, last_active_at = ? WHERE id = ? AND tenant_id = ? AND coalesce(quick_work_at, '') = ? RETURNING *",
      )
      .bind(ctx.nowIso, today, count + 1, ctx.nowIso, c.id, ctx.tenant, str(c.quick_work_at))
      .first<Row>();
    if (!u) throw new ApiErr('Masih capek habis kerja! Coba lagi sebentar.');
    return { reward: 25, label, coins: u.coins, remaining: 3 - (count + 1), citizen: citizenPrivate(u) };
  },

  async claim_mission(ctx, a) {
    const { config } = await getWorld(ctx);
    const c = await auth(ctx, a);
    const mission = String(a.p_mission ?? '');
    let reward: number;
    let done: boolean;
    let hint: string;
    switch (mission) {
      case 'first_salary':
        reward = 30;
        done = !!c.last_salary_at;
        hint = 'Klaim Gaji Harian dulu.';
        break;
      case 'first_chat': {
        reward = 30;
        hint = 'Kirim 1 pesan di Global Chat dulu.';
        done =
          !!c.last_chat_at ||
          !!(await ctx.db.prepare("SELECT 1 AS x FROM global_chat WHERE tenant_id = ? AND citizen_id = ? AND kind = 'chat' LIMIT 1").bind(ctx.tenant, c.id).first());
        break;
      }
      case 'first_emote':
        reward = 20;
        done = true;
        hint = '';
        break;
      case 'first_donation': {
        reward = 40;
        hint = `Patungan minimal 10 ${currency(config)} ke Proyek Nasional dulu.`;
        const s = await ctx.db.prepare('SELECT coalesce(sum(amount), 0) AS s FROM project_donations WHERE tenant_id = ? AND citizen_id = ?').bind(ctx.tenant, c.id).first<Row>();
        done = int(s?.s) >= 10;
        break;
      }
      default:
        throw new ApiErr('Misi tidak dikenal.');
    }
    if (mission in parseJson<Row>(c.claimed_missions, {})) throw new ApiErr('Hadiah misi ini sudah kamu ambil.');
    if (!done) throw new ApiErr(`Misi belum selesai. ${hint}`);
    const u = await ctx.db
      .prepare(
        `UPDATE citizens SET coins = coins + ?, claimed_missions = json_set(coalesce(claimed_missions, '{}'), '$.${mission}', ?), last_active_at = ?
         WHERE id = ? AND tenant_id = ? AND json_extract(coalesce(claimed_missions, '{}'), '$.${mission}') IS NULL RETURNING *`,
      )
      .bind(reward, ctx.nowIso, ctx.nowIso, c.id, ctx.tenant)
      .first<Row>();
    if (!u) throw new ApiErr('Hadiah misi ini sudah kamu ambil.');
    return { reward, mission, coins: u.coins, citizen: citizenPrivate(u) };
  },

  async buy_property(ctx, a) {
    const { world, config } = await getWorld(ctx);
    const c = await auth(ctx, a);
    requireVerified(world, config, c, 'buyLand');
    const t = await ctx.db.prepare('SELECT * FROM property_types WHERE tenant_id = ? AND id = ?').bind(ctx.tenant, str(a.p_property_type)).first<Row>();
    if (!t) throw new ApiErr('Properti tidak ditemukan di katalog.');
    const has = await ctx.db
      .prepare('SELECT 1 AS x FROM citizen_properties WHERE tenant_id = ? AND citizen_id = ? AND property_type = ?')
      .bind(ctx.tenant, c.id, t.id)
      .first();
    if (has) throw new ApiErr(`Kamu sudah punya ${t.name}.`);
    if (int(c.coins) < int(t.price)) throw new ApiErr(`Saldo kurang ${int(t.price) - int(c.coins)} ${currency(config)} untuk membeli ${t.name}.`);
    const rt = String(c.rt_rw_address).split(' • ')[0];
    const res = await ctx.db.batch<Row>([
      guard(ctx, '(SELECT coins FROM citizens WHERE id = ? AND tenant_id = ?) >= ?', c.id, ctx.tenant, t.price),
      ctx.db.prepare('UPDATE citizens SET coins = coins - ?, last_active_at = ? WHERE id = ? AND tenant_id = ?').bind(t.price, ctx.nowIso, c.id, ctx.tenant),
      ctx.db
        .prepare('INSERT INTO citizen_properties (tenant_id, citizen_id, property_type, rt_label, purchased_at) VALUES (?, ?, ?, ?, ?)')
        .bind(ctx.tenant, c.id, t.id, rt, ctx.nowIso),
      ctx.db
        .prepare(
          `UPDATE citizens SET top_property = (
             SELECT t.name FROM citizen_properties cp JOIN property_types t ON t.tenant_id = cp.tenant_id AND t.id = cp.property_type
             WHERE cp.tenant_id = ?1 AND cp.citizen_id = ?2 ORDER BY t.price DESC LIMIT 1)
           WHERE id = ?2 AND tenant_id = ?1 RETURNING *`,
        )
        .bind(ctx.tenant, c.id),
      newsStmt(ctx, c.id, 'property', `${t.emoji} #${pad(int(c.citizen_number), 4)} ${c.username} membeli ${t.name} di ${rt}!`),
    ]);
    const u = res[3].results[0];
    return { coins: u.coins, property_type: t.id, top_property: u.top_property, citizen: citizenPrivate(u) };
  },

  // ---------------- Admin ----------------
  async admin_login(ctx, a) {
    await adminOk(ctx, a.p_admin_secret);
    return { ok: true };
  },

  async admin_update_world(ctx, a) {
    await adminOk(ctx, a.p_admin_secret);
    const day = a.p_day_number === null || a.p_day_number === undefined ? null : int(a.p_day_number);
    const fol = a.p_follower_count === null || a.p_follower_count === undefined ? null : int(a.p_follower_count);
    const allow = a.p_allow_direct_registration === null || a.p_allow_direct_registration === undefined ? null : a.p_allow_direct_registration ? 1 : 0;
    if (day !== null && day < 1) throw new ApiErr('Hari minimal 1.');
    if (fol !== null && fol < 0) throw new ApiErr('Jumlah follower tidak valid.');
    const w = await ctx.db
      .prepare(
        `UPDATE world_states SET day_number = coalesce(?, day_number), ig_follower_count = coalesce(?, ig_follower_count),
           followers_synced_at = CASE WHEN ? IS NOT NULL THEN ? ELSE followers_synced_at END,
           allow_direct_registration = coalesce(?, allow_direct_registration), updated_at = ?
         WHERE tenant_id = ? RETURNING *`,
      )
      .bind(day, fol, fol, ctx.nowIso, allow, ctx.nowIso, ctx.tenant)
      .first<Row>();
    return { ok: true, world: worldJson(w!) };
  },

  async admin_get_follow_queue(ctx, a) {
    await adminOk(ctx, a.p_admin_secret, true);
    const r = await ctx.db
      .prepare(
        `SELECT ig_username FROM citizens WHERE tenant_id = ? AND follow_status IN ('recheck_requested', 'pending', 'not_following')
         ORDER BY CASE follow_status WHEN 'recheck_requested' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
                  max(created_at, coalesce(follow_recheck_requested_at, ''), coalesce(ig_changed_at, ''))`,
      )
      .bind(ctx.tenant)
      .all<Row>();
    return { ok: true, snapshot_at: ctx.nowIso, usernames: r.results.map((x) => x.ig_username) };
  },

  async batch_verify_followers(ctx, a) {
    await adminOk(ctx, a.p_admin_secret, true);
    const list = JSON.stringify(usernameList(a.p_follower_usernames));
    const snap = a.p_snapshot_at ? iso(Date.parse(String(a.p_snapshot_at))) : null;
    const up = await ctx.db
      .prepare(
        `UPDATE citizens SET follow_status = 'verified', follow_checked_at = ?
         WHERE tenant_id = ? AND follow_status IN ('pending', 'recheck_requested', 'not_following') AND ig_username IN (SELECT value FROM json_each(?))
         RETURNING id, username, citizen_number, role_title`,
      )
      .bind(ctx.nowIso, ctx.tenant, list)
      .all<Row>();
    const verified = up.results.length;
    const stmts = up.results
      .filter((u) => int(u.citizen_number) <= 30)
      .map((u) => newsStmt(ctx, u.id, 'verification', `RESMI DILANTIK! ${tag(u.username, int(u.citizen_number))} — ${u.role_title}`));
    const nf = await ctx.db
      .prepare(
        `UPDATE citizens SET follow_status = 'not_following', follow_checked_at = ?
         WHERE tenant_id = ? AND follow_status IN ('pending', 'recheck_requested') AND ig_username NOT IN (SELECT value FROM json_each(?))
           AND (? IS NULL OR max(created_at, coalesce(follow_recheck_requested_at, ''), coalesce(ig_changed_at, '')) <= ?)`,
      )
      .bind(ctx.nowIso, ctx.tenant, list, snap, snap)
      .run();
    let unf = 0;
    if (a.p_mark_unfollowers) {
      const r = await ctx.db
        .prepare(
          `UPDATE citizens SET follow_status = 'not_following', follow_checked_at = ?
           WHERE tenant_id = ? AND follow_status = 'verified' AND ig_username NOT IN (SELECT value FROM json_each(?))`,
        )
        .bind(ctx.nowIso, ctx.tenant, list)
        .run();
      unf = r.meta.changes;
    }
    const total = a.p_total_ig_followers === null || a.p_total_ig_followers === undefined ? null : int(a.p_total_ig_followers);
    const w = await ctx.db
      .prepare(
        'UPDATE world_states SET ig_follower_count = coalesce(?, max(ig_follower_count, ?)), followers_synced_at = ?, updated_at = ? WHERE tenant_id = ? RETURNING ig_account_handle',
      )
      .bind(total, JSON.parse(list).length, ctx.nowIso, ctx.nowIso, ctx.tenant)
      .first<Row>();
    if (verified > 0) stmts.push(newsStmt(ctx, null, 'verification', `PELANTIKAN: ${verified} warga resmi dilantik setelah verifikasi follow @${w?.ig_account_handle}!`));
    if (stmts.length) await ctx.db.batch(stmts);
    return { ok: true, verified, not_following: nf.meta.changes, unfollowed: unf, synced_at: ctx.nowIso };
  },

  async report_follow_checks(ctx, a) {
    await adminOk(ctx, a.p_admin_secret, true);
    const yes = usernameList(a.p_followers);
    const no = usernameList(a.p_not_followers).filter((x) => !yes.includes(x));
    const up = await ctx.db
      .prepare(
        `UPDATE citizens SET follow_status = 'verified', follow_checked_at = ?
         WHERE tenant_id = ? AND follow_status IN ('pending', 'recheck_requested', 'not_following') AND ig_username IN (SELECT value FROM json_each(?))
         RETURNING id, username, citizen_number, role_title`,
      )
      .bind(ctx.nowIso, ctx.tenant, JSON.stringify(yes))
      .all<Row>();
    const verified = up.results.length;
    const stmts = up.results
      .filter((u) => int(u.citizen_number) <= 30)
      .map((u) => newsStmt(ctx, u.id, 'verification', `RESMI DILANTIK! ${tag(u.username, int(u.citizen_number))} — ${u.role_title}`));
    const nf = await ctx.db
      .prepare(
        `UPDATE citizens SET follow_status = 'not_following', follow_checked_at = ?
         WHERE tenant_id = ? AND follow_status IN ('pending', 'recheck_requested') AND ig_username IN (SELECT value FROM json_each(?))`,
      )
      .bind(ctx.nowIso, ctx.tenant, JSON.stringify(no))
      .run();
    const total = a.p_total_ig_followers === null || a.p_total_ig_followers === undefined ? null : int(a.p_total_ig_followers);
    const w = await ctx.db
      .prepare(
        `UPDATE world_states SET ig_follower_count = coalesce(?, ig_follower_count),
           followers_synced_at = CASE WHEN ? IS NOT NULL THEN ? ELSE followers_synced_at END, updated_at = ?
         WHERE tenant_id = ? RETURNING ig_account_handle`,
      )
      .bind(total, total, ctx.nowIso, ctx.nowIso, ctx.tenant)
      .first<Row>();
    if (verified > 0) stmts.push(newsStmt(ctx, null, 'verification', `PELANTIKAN: ${verified} warga resmi dilantik setelah verifikasi follow @${w?.ig_account_handle}!`));
    if (stmts.length) await ctx.db.batch(stmts);
    return { ok: true, verified, not_following: nf.meta.changes, synced_at: ctx.nowIso };
  },

  async impeach_unverified_elites(ctx, a) {
    await adminOk(ctx, a.p_admin_secret);
    const { config } = await getWorld(ctx);
    const max = int(a.p_max_number ?? config?.verification?.impeachMaxNumber, 100);
    const hours = int(a.p_hours ?? config?.verification?.impeachAfterHours, 48);
    const impId = String(config?.impeachedTier?.id ?? 'impeached');
    const up = await ctx.db
      .prepare(
        `UPDATE citizens SET original_tier_id = tier_id, original_role_title = role_title, tier_id = ?, role_title = 'Mantan ' || role_title,
           follow_status = 'impeached', impeached_at = ?
         WHERE tenant_id = ? AND citizen_number <= ? AND follow_status = 'not_following' AND follow_checked_at < ?
         RETURNING id, username, citizen_number, original_role_title`,
      )
      .bind(impId, ctx.nowIso, ctx.tenant, max, iso(ctx.now - hours * 3600_000))
      .all<Row>();
    const rows = [...up.results].sort((x, y) => int(x.citizen_number) - int(y.citizen_number));
    if (rows.length) {
      await ctx.db.batch(
        rows.map((u) =>
          newsStmt(ctx, u.id, 'impeachment', `BREAKING NEWS: ${u.original_role_title} #${pad(int(u.citizen_number), 3)} resmi dimakzulkan karena ketahuan belum follow!`),
        ),
      );
    }
    return { ok: true, impeached: rows.map((u) => ({ citizen_id: u.id, tag: tag(u.username, int(u.citizen_number)), role_title: u.original_role_title })) };
  },

  async admin_restore_citizen(ctx, a) {
    await adminOk(ctx, a.p_admin_secret);
    const c = await ctx.db
      .prepare(
        `UPDATE citizens SET tier_id = coalesce(original_tier_id, tier_id), role_title = coalesce(original_role_title, role_title),
           original_tier_id = NULL, original_role_title = NULL, impeached_at = NULL, follow_status = 'pending', follow_checked_at = NULL
         WHERE id = ? AND tenant_id = ? AND follow_status = 'impeached' RETURNING *`,
      )
      .bind(str(a.p_citizen_id), ctx.tenant)
      .first<Row>();
    if (!c) throw new ApiErr('Warga tidak ditemukan atau tidak berstatus dimakzulkan.');
    await newsStmt(ctx, c.id, 'system', `${tag(c.username, int(c.citizen_number))} dipulihkan sebagai ${c.role_title} (menunggu verifikasi follow ulang).`).run();
    return { ok: true };
  },

  /**
   * Lantik / kosongkan Presiden ('head') atau Wapres ('deputy') — hasil Pemilu. Admin pakai PIN admin
   * (world_secrets), BUKAN akun warga, jadi kursi #0001 tetap milik pendaftar publik pertama.
   * p_citizen_number = 0 → kosongkan jabatan. Pemegang lama turun jadi warga biasa.
   */
  async admin_set_leader(ctx, a) {
    await adminOk(ctx, a.p_admin_secret);
    const { config } = await getWorld(ctx);
    const tierId = str(a.p_tier_id);
    if (!LEADER_TIERS.includes(tierId)) throw new ApiErr('Jabatan harus head (Presiden) atau deputy (Wapres).');
    const tier = (Array.isArray(config?.tiers) ? config.tiers : []).find((t: Row) => t.id === tierId);
    const rakyat = citizenTier(config);
    if (!tier || !rakyat) throw new ApiErr('Config kasta dunia tidak lengkap.', 500);
    const n = clampInt(a.p_citizen_number, 0, 0, 1_000_000);
    const target = n > 0
      ? await ctx.db.prepare('SELECT * FROM citizens WHERE tenant_id = ? AND citizen_number = ?').bind(ctx.tenant, n).first<Row>()
      : null;
    if (n > 0 && !target) throw new ApiErr(`Warga #${pad(n, 4)} tidak ditemukan.`);
    if (target && target.follow_status === 'impeached') throw new ApiErr('Warga yang dimakzulkan tidak bisa dilantik.');
    if (target && LEADER_TIERS.includes(String(target.tier_id)) && target.tier_id !== tierId) throw new ApiErr('Warga ini sedang memegang jabatan inti lain. Kosongkan dulu.');
    const holders = await ctx.db.prepare('SELECT id, citizen_number FROM citizens WHERE tenant_id = ? AND tier_id = ?').bind(ctx.tenant, tierId).all<Row>();
    const title = String(tier.seatTitles?.[0] ?? tier.name);
    const stmts = holders.results
      .filter((h) => h.id !== target?.id)
      .map((h) =>
        ctx.db
          .prepare('UPDATE citizens SET tier_id = ?, role_title = ? WHERE id = ? AND tenant_id = ?')
          .bind(String(rakyat.id), resolveTitle(rakyat, int(h.citizen_number)), h.id, ctx.tenant),
      );
    if (target) {
      stmts.push(ctx.db.prepare('UPDATE citizens SET tier_id = ?, role_title = ? WHERE id = ? AND tenant_id = ?').bind(tierId, title, target.id, ctx.tenant));
      stmts.push(newsStmt(ctx, target.id, 'system', `PELANTIKAN! ${tag(String(target.username), n)} resmi dilantik sebagai ${title}!`));
    } else {
      stmts.push(newsStmt(ctx, null, 'system', `Kursi ${title} kini KOSONG — menunggu hasil Pemilu berikutnya!`));
    }
    await ctx.db.batch(stmts);
    return { ok: true, tier_id: tierId, citizen_number: target ? n : null, replaced: holders.results.filter((h) => h.id !== target?.id).length };
  },

  async admin_create_poll(ctx, a) {
    await adminOk(ctx, a.p_admin_secret);
    const kind = String(a.p_kind ?? 'policy');
    if (kind !== 'policy' && kind !== 'project') throw new ApiErr('Jenis voting tidak valid.');
    const question = cleanText(a.p_question);
    assertFreeText(question, 120, 'Pertanyaan voting');
    const options = buildPollOptions(a.p_options);
    const id = crypto.randomUUID();
    await ctx.db.batch([
      ctx.db
        .prepare("INSERT INTO polls (id, tenant_id, question, kind, options, status, created_at) VALUES (?, ?, ?, ?, ?, 'active', ?)")
        .bind(id, ctx.tenant, question, kind, options, ctx.nowIso),
      newsStmt(ctx, null, 'poll', `SIDANG WARGA DIBUKA: "${question}"`),
    ]);
    return { ok: true, poll: await pollJson(ctx, id, null) };
  },

  async admin_list_pending_polls(ctx, a) {
    await adminOk(ctx, a.p_admin_secret);
    const r = await ctx.db.prepare("SELECT id FROM polls WHERE tenant_id = ? AND status = 'pending' ORDER BY created_at").bind(ctx.tenant).all<Row>();
    const polls = [];
    for (const p of r.results) polls.push(await pollJson(ctx, String(p.id), null));
    return { ok: true, polls };
  },

  async admin_moderate_poll(ctx, a) {
    await adminOk(ctx, a.p_admin_secret);
    const action = String(a.p_action ?? '');
    const status = ({ approve: 'active', reject: 'rejected', close: 'closed' } as Record<string, string>)[action];
    if (!status) throw new ApiErr('Voting tidak ditemukan atau aksi tidak valid.');
    const p = await ctx.db.prepare('UPDATE polls SET status = ? WHERE id = ? AND tenant_id = ? RETURNING *').bind(status, str(a.p_poll_id), ctx.tenant).first<Row>();
    if (!p) throw new ApiErr('Voting tidak ditemukan atau aksi tidak valid.');
    if (action === 'approve') await newsStmt(ctx, p.created_by_citizen_id, 'poll', `SIDANG WARGA DIBUKA: "${p.question}"`).run();
    return { ok: true };
  },

  async admin_moderate_content(ctx, a) {
    await adminOk(ctx, a.p_admin_secret);
    const { config } = await getWorld(ctx);
    const target = String(a.p_target ?? '');
    const id = str(a.p_id);
    let changes = 0;
    if (target === 'status') {
      changes = (await ctx.db.prepare("UPDATE citizens SET status_text = '' WHERE tenant_id = ? AND id = ?").bind(ctx.tenant, id).run()).meta.changes;
    } else if (target === 'building_name') {
      const p = await ctx.db.prepare('SELECT building_type FROM land_plots WHERE tenant_id = ? AND plot_code = ?').bind(ctx.tenant, id.toUpperCase()).first<Row>();
      if (p) {
        const name = [...String(findBuilding(config, p.building_type)?.name ?? 'Bangunan')].slice(0, 24).join('');
        changes = (await ctx.db.prepare('UPDATE land_plots SET building_name = ? WHERE tenant_id = ? AND plot_code = ?').bind(name, ctx.tenant, id.toUpperCase()).run()).meta
          .changes;
      }
    } else if (target === 'news') {
      changes = (await ctx.db.prepare('DELETE FROM news_feed WHERE tenant_id = ? AND id = ?').bind(ctx.tenant, int(id)).run()).meta.changes;
    } else {
      throw new ApiErr('Target moderasi tidak dikenal.');
    }
    if (changes === 0) throw new ApiErr('Konten tidak ditemukan.');
    return { ok: true };
  },

  async admin_set_active_project(ctx, a) {
    await adminOk(ctx, a.p_admin_secret);
    const { config } = await getWorld(ctx);
    const pid = str(a.p_project_id);
    const p = (Array.isArray(config?.projects) ? config.projects : []).find((x: Row) => x.id === pid);
    if (!p) throw new ApiErr(`Proyek ${pid} tidak ada di config dunia.`);
    const reset = a.p_reset_funding !== false;
    const [w] = await ctx.db.batch<Row>([
      ctx.db
        .prepare(
          `UPDATE world_states SET active_project_id = ?, active_project_goal = ?,
             active_project_funding = CASE WHEN ? THEN 0 ELSE min(active_project_funding, ? - 1) END,
             active_project_completed = 0,
             completed_projects = (SELECT coalesce(json_group_array(value), '[]') FROM json_each(world_states.completed_projects) WHERE value <> ?),
             updated_at = ?
           WHERE tenant_id = ? RETURNING *`,
        )
        .bind(pid, int(p.goal), reset ? 1 : 0, int(p.goal), pid, ctx.nowIso, ctx.tenant),
      newsStmt(ctx, null, 'project', `Proyek nasional aktif: ${p.emoji} ${p.name}`),
    ]);
    return { ok: true, world: worldJson(w.results[0]) };
  },
};

// ===========================================================================
// Bersama (dipakai snapshot/chat endpoint)
// ===========================================================================
export async function mapCitizens(ctx: Ctx, me: string | null, limit: number): Promise<Row[]> {
  const t = ctx.tenant;
  const [rMe, rHead, rFirst, rLast, rActive] = await ctx.db.batch<Row>([
    ctx.db.prepare('SELECT * FROM citizens WHERE tenant_id = ? AND id = ?').bind(t, me ?? ''),
    ctx.db.prepare("SELECT * FROM citizens WHERE tenant_id = ? AND tier_id IN ('head', 'deputy') LIMIT 4").bind(t),
    ctx.db.prepare('SELECT * FROM citizens WHERE tenant_id = ? ORDER BY citizen_number LIMIT 25').bind(t),
    ctx.db.prepare('SELECT * FROM citizens WHERE tenant_id = ? ORDER BY citizen_number DESC LIMIT 40').bind(t),
    ctx.db.prepare('SELECT * FROM citizens WHERE tenant_id = ? ORDER BY last_active_at DESC LIMIT 200').bind(t),
  ]);
  const pri = new Map<string, { pri: number; c: Row }>();
  const add = (rows: Row[], p: number) => {
    for (const c of rows) {
      const cur = pri.get(c.id);
      if (!cur || p < cur.pri) pri.set(c.id, { pri: p, c });
    }
  };
  add(rMe.results, 0);
  add(rHead.results, 0);
  add(rFirst.results, 1);
  add(rLast.results, 2);
  add(rActive.results, 3);
  const chosen = [...pri.values()]
    .sort((a, b) => a.pri - b.pri || str(b.c.last_active_at).localeCompare(str(a.c.last_active_at)))
    .slice(0, limit)
    .sort((a, b) => a.pri - b.pri || int(a.c.citizen_number) - int(b.c.citizen_number));
  return chosen.map((x) => citizenPublic(x.c));
}

export async function ownedPlots(ctx: Ctx, rings: number[]): Promise<Row[]> {
  const r = await ctx.db
    .prepare('SELECT * FROM land_plots WHERE tenant_id = ? AND owner_citizen_id IS NOT NULL AND ring_level IN (SELECT value FROM json_each(?))')
    .bind(ctx.tenant, JSON.stringify(rings))
    .all<Row>();
  return r.results.map(plotJson);
}

export async function globalChat(ctx: Ctx, limit: number): Promise<Row[]> {
  const r = await ctx.db.prepare('SELECT * FROM global_chat WHERE tenant_id = ? ORDER BY id DESC LIMIT ?').bind(ctx.tenant, limit).all<Row>();
  return r.results.map(chatJson);
}

/** send_global_chat — cooldown 4 dtk (anti-spam) + pangkas 150 pesan terbaru per tenant. */
export async function sendChat(ctx: Ctx, a: Row): Promise<Row> {
  const c = await auth(ctx, a);
  if (c.follow_status === 'impeached') throw new ApiErr('Warga yang dimakzulkan tidak bisa mengirim chat.');
  if (c.last_chat_at && Date.parse(c.last_chat_at) > ctx.now - 4000) {
    throw new ApiErr(`Pelan-pelan, tunggu ${Math.max(Math.ceil((Date.parse(c.last_chat_at) + 4000 - ctx.now) / 1000), 1)} detik lagi.`);
  }
  const msg = cleanText(stripInvisible(a.p_message));
  const emote = String(a.p_emote_key ?? '')
    .trim()
    .toLowerCase() || null;
  if (emote && !['laugh', 'cry', 'salute', 'fire', 'coin', 'angry'].includes(emote)) throw new ApiErr('Emote tidak dikenal.');
  if (msg === '' && !emote) throw new ApiErr('Pesan tidak boleh kosong.');
  if ([...msg].length > 140) throw new ApiErr('Pesan maksimal 140 karakter.');
  if (/[\x00-\x1f\x7f<>]/.test(msg)) throw new ApiErr('Pesan mengandung karakter yang tidak diizinkan.');
  if (msg !== '' && containsProfanity(msg)) throw new ApiErr('Pesan mengandung kata yang tidak diizinkan.');
  const res = await ctx.db.batch<Row>([
    citizenUnchanged(ctx, c, 'last_chat_at'),
    ctx.db
      .prepare(
        'INSERT INTO global_chat (tenant_id, citizen_id, seat_number, display_name, role_title, tier, message, emote_key, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, \'chat\', ?) RETURNING *',
      )
      .bind(ctx.tenant, c.id, c.citizen_number, c.username, c.role_title, c.tier_id, msg, emote, ctx.nowIso),
    ctx.db.prepare('UPDATE citizens SET last_chat_at = ?, last_active_at = ? WHERE id = ? AND tenant_id = ?').bind(ctx.nowIso, ctx.nowIso, c.id, ctx.tenant),
    chatTrimStmt(ctx),
  ]);
  return chatJson(res[1].results[0]);
}

export { plotPrice };
