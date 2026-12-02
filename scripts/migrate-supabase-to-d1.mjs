#!/usr/bin/env node
/**
 * Migrasi Republik Konoha: Supabase (read-only) → backup lokal → Cloudflare D1 (tenant_id = 'republikkonoha').
 *
 *   node scripts/migrate-supabase-to-d1.mjs backup     → ekspor semua tabel ke backup_supabase_migration/ + counts.json
 *   node scripts/migrate-supabase-to-d1.mjs sql        → bangun d1/import/*.sql dari backup terakhir
 *   node scripts/migrate-supabase-to-d1.mjs import     → jalankan schema + import ke D1 remote
 *   node scripts/migrate-supabase-to-d1.mjs verify     → bandingkan COUNT(*) Supabase (backup) vs D1
 *   node scripts/migrate-supabase-to-d1.mjs all        → backup + sql + import + verify
 *   node scripts/migrate-supabase-to-d1.mjs delta      → (setelah cutover) salin perubahan Supabase sejak backup
 *                                                        terakhir yang belum tersentuh di D1 (lihat buildDelta)
 *
 * Supabase TIDAK diubah sama sekali (semua query `--read-only`). Butuh `npx supabase` ter-link & `npx wrangler` login.
 * Folder backup berisi PIN hash & token → sudah di .gitignore, JANGAN di-commit.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BACKUP = join(root, 'backup_supabase_migration');
const IMPORT_DIR = join(root, 'd1', 'import');
const TMP = join(BACKUP, '.tmp');
const SRC_WORLD = 'republik-konoha';
const TENANT = 'republikkonoha';
const DB = 'negara-virtual-d1';
const WRANGLER = 'wrangler@4.170.0';
const PAGE = 1500;

/** Tabel → query sumber (semua dibatasi dunia Konoha) + urutan stabil untuk paginasi. */
const TABLES = {
  world_states: { from: `world_states WHERE world_id = '${SRC_WORLD}'`, order: 'world_id', target: 'world_states' },
  world_secrets: { from: `world_secrets WHERE world_id = '${SRC_WORLD}'`, order: 'world_id', target: 'world_secrets' },
  citizens: { from: `citizens WHERE world_id = '${SRC_WORLD}'`, order: 'citizen_number', target: 'citizens' },
  land_plots: { from: `land_plots WHERE world_id = '${SRC_WORLD}'`, order: 'plot_code', target: 'land_plots' },
  news_feed: { from: `news_feed WHERE world_id = '${SRC_WORLD}'`, order: 'id', target: 'news_feed' },
  global_chat_messages: { from: `global_chat_messages WHERE world_id = '${SRC_WORLD}'`, order: 'id', target: 'global_chat' },
  polls: { from: `polls WHERE world_id = '${SRC_WORLD}'`, order: 'id', target: 'polls' },
  poll_votes: {
    from: `poll_votes WHERE poll_id IN (SELECT id FROM polls WHERE world_id = '${SRC_WORLD}')`,
    order: 'poll_id, citizen_id',
    target: 'poll_votes',
  },
  project_donations: { from: `project_donations WHERE world_id = '${SRC_WORLD}'`, order: 'project_id, citizen_id', target: 'project_donations' },
  property_types: { from: `property_types WHERE world_id = '${SRC_WORLD}'`, order: 'id', target: 'property_types' },
  citizen_properties: { from: `citizen_properties WHERE world_id = '${SRC_WORLD}'`, order: 'id', target: 'citizen_properties' },
  profanity_words: { from: 'profanity_words', order: 'word', target: null },
};

/** Kolom tanggal (bukan timestamp) — jangan diubah ke ISO datetime. */
const DATE_ONLY = new Set(['quick_work_date']);
const JSON_COLS = new Set(['config', 'avatar_style', 'claimed_missions', 'options', 'completed_projects']);

function fail(msg) {
  console.error(`\n✗ ${msg}\n`);
  process.exit(1);
}

function sh(cmd, args, { capture = true } = {}) {
  const res = spawnSync(cmd, args, {
    cwd: root,
    shell: process.platform === 'win32',
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 512,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  return { code: res.status ?? 1, out: res.stdout ?? '', err: res.stderr ?? '' };
}

function sbQuery(sql) {
  mkdirSync(TMP, { recursive: true });
  const f = join(TMP, 'q.sql');
  writeFileSync(f, sql);
  const r = sh('npx', ['supabase', 'db', 'query', '--remote', '--read-only', '--file', 'backup_supabase_migration/.tmp/q.sql']);
  const i = r.out.indexOf('{');
  if (r.code !== 0 || i < 0) fail(`supabase db query gagal:\n${r.err || r.out}`.slice(0, 2000));
  const j = JSON.parse(r.out.slice(i));
  return j.rows ?? [];
}

function d1Exec(args) {
  const r = sh('npx', ['-y', WRANGLER, 'd1', 'execute', DB, '--remote', ...args]);
  if (r.code !== 0) fail(`wrangler d1 execute gagal:\n${r.err}\n${r.out}`.slice(0, 4000));
  return r.out;
}

function d1Json(sql) {
  const out = d1Exec(['--json', '--command', JSON.stringify(sql)]);
  const i = out.indexOf('[');
  return JSON.parse(out.slice(i))[0].results;
}

// ---------------------------------------------------------------------------
// 1) BACKUP
// ---------------------------------------------------------------------------
function backup() {
  mkdirSync(BACKUP, { recursive: true });
  const startedAt = new Date().toISOString();
  const counts = {};
  for (const [name, t] of Object.entries(TABLES)) {
    // Situs lama masih hidup: baris bisa bertambah/bergeser saat paging. Baca sampai halaman terakhir,
    // buang duplikat (kunci = kolom ORDER BY, unik per tabel). Baris yang masuk SETELAH backup ditangkap `delta`.
    const total = Number(sbQuery(`SELECT count(*)::int AS n FROM ${t.from}`)[0].n);
    const seen = new Map();
    for (let off = 0; ; off += PAGE) {
      const page = sbQuery(`SELECT row_to_json(x) AS r FROM (SELECT * FROM ${t.from} ORDER BY ${t.order} LIMIT ${PAGE} OFFSET ${off}) x`);
      for (const p of page) seen.set(t.order.split(",").map((c) => p.r[c.trim()]).join("|"), p.r);
      if (page.length < PAGE) break;
    }
    const rows = [...seen.values()];
    if (rows.length < total) fail(`${name}: terbaca ${rows.length} dari ${total} baris — ulangi backup.`);
    writeFileSync(join(BACKUP, `${name}.json`), JSON.stringify(rows));
    counts[name] = rows.length;
    console.log(`  ✓ ${name.padEnd(22)} ${String(total).padStart(6)} baris`);
  }
  writeFileSync(join(BACKUP, 'counts.json'), JSON.stringify({ startedAt, finishedAt: new Date().toISOString(), world: SRC_WORLD, counts }, null, 2));
  console.log(`\nBackup selesai → ${BACKUP}`);
}

// ---------------------------------------------------------------------------
// 2) SQL
// ---------------------------------------------------------------------------
const q = (v) => `'${String(v).replace(/'/g, "''")}'`;

function val(col, v) {
  if (v === null || v === undefined) return 'NULL';
  if (JSON_COLS.has(col)) return q(typeof v === 'string' ? v : JSON.stringify(v));
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'object') return q(JSON.stringify(v));
  if (!DATE_ONLY.has(col) && /(_at|_until)$/.test(col)) {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) fail(`timestamp tidak valid di ${col}: ${v}`);
    return q(d.toISOString());
  }
  return q(v);
}

function transform(name, row) {
  const r = { ...row };
  if ('world_id' in r) {
    delete r.world_id;
    r.tenant_id = TENANT;
  }
  if (name === 'poll_votes') r.tenant_id = TENANT;
  return r;
}

function insertSql(table, rows, mode = 'INSERT') {
  return rows.map((r) => {
    const cols = Object.keys(r);
    return `${mode} INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((c) => val(c, r[c])).join(', ')});`;
  });
}

function buildSql() {
  if (!existsSync(join(BACKUP, 'counts.json'))) fail('Belum ada backup. Jalankan `backup` dulu.');
  rmSync(IMPORT_DIR, { recursive: true, force: true });
  mkdirSync(IMPORT_DIR, { recursive: true });
  const wipe = Object.values(TABLES)
    .filter((t) => t.target)
    .map((t) => `DELETE FROM ${t.target} WHERE tenant_id = '${TENANT}';`);
  writeFileSync(join(IMPORT_DIR, '00_wipe_konoha.sql'), `${wipe.join('\n')}\n`);
  let n = 1;
  for (const [name, t] of Object.entries(TABLES)) {
    if (!t.target) continue;
    const rows = JSON.parse(readFileSync(join(BACKUP, `${name}.json`), 'utf8')).map((r) => transform(name, r));
    // File ≤ ~4.000 baris agar tiap unggahan D1 kecil & mudah diulang.
    for (let i = 0, part = 0; i < rows.length || (i === 0 && part === 0); i += 4000, part++) {
      const chunk = rows.slice(i, i + 4000);
      if (!chunk.length) break;
      const file = `${String(n++).padStart(2, '0')}_${t.target}_${part}.sql`;
      writeFileSync(join(IMPORT_DIR, file), `${insertSql(t.target, chunk).join('\n')}\n`);
    }
  }
  // Kata kasar → modul server (0 read D1 per request).
  const words = JSON.parse(readFileSync(join(BACKUP, 'profanity_words.json'), 'utf8')).map((r) => r.word).sort();
  writeFileSync(
    join(root, 'server', 'profanityWords.ts'),
    `// Dihasilkan scripts/migrate-supabase-to-d1.mjs dari tabel Supabase profanity_words (${words.length} kata). Edit bebas.\nexport const PROFANITY_WORDS: string[] = ${JSON.stringify(words, null, 2)};\n`,
  );
  console.log(`SQL import → ${IMPORT_DIR} (${readdirSync(IMPORT_DIR).length} file) + server/profanityWords.ts`);
}

// ---------------------------------------------------------------------------
// 3) IMPORT
// ---------------------------------------------------------------------------
function importD1() {
  if (!existsSync(IMPORT_DIR)) fail('Belum ada d1/import. Jalankan `sql` dulu.');
  console.log('→ schema');
  d1Exec(['--yes', '--file', 'd1/schema.sql']);
  for (const f of readdirSync(IMPORT_DIR).filter((x) => x.endsWith('.sql')).sort()) {
    console.log(`→ ${f}`);
    d1Exec(['--yes', '--file', `d1/import/${f}`]);
  }
}

// ---------------------------------------------------------------------------
// 4) VERIFY
// ---------------------------------------------------------------------------
function verify() {
  const { counts } = JSON.parse(readFileSync(join(BACKUP, 'counts.json'), 'utf8'));
  let ok = true;
  const lines = [];
  for (const [name, t] of Object.entries(TABLES)) {
    if (!t.target) continue;
    const d1 = Number(d1Json(`SELECT count(*) AS n FROM ${t.target} WHERE tenant_id = '${TENANT}'`)[0].n);
    const same = d1 === counts[name];
    ok &&= same;
    lines.push(`${same ? '✓' : '✗'} ${name.padEnd(22)} Supabase ${String(counts[name]).padStart(6)}  D1 ${String(d1).padStart(6)}`);
  }
  console.log(lines.join('\n'));
  const seats = d1Json(
    `SELECT citizen_number, username, ig_username, tier_id, role_title, follow_status, (recovery_pin_hash IS NOT NULL) AS pin FROM citizens WHERE tenant_id = '${TENANT}' AND citizen_number IN (1, 2, 2552, 5572) ORDER BY citizen_number`,
  );
  console.log('\nKursi kunci:');
  for (const s of seats) console.log(`  #${String(s.citizen_number).padStart(4, '0')} ${s.username} @${s.ig_username} — ${s.role_title} [${s.tier_id}] ${s.follow_status} pin=${s.pin}`);
  const pioneers = d1Json(`SELECT count(*) AS n, min(citizen_number) AS lo, max(citizen_number) AS hi FROM citizens WHERE tenant_id = '${TENANT}' AND citizen_number BETWEEN 1 AND 1000`)[0];
  console.log(`  Perintis #0001–#1000: ${pioneers.n} warga (#${pioneers.lo}–#${pioneers.hi})`);
  const w = d1Json(`SELECT last_citizen_number, current_ring_unlocked, active_project_id, active_project_funding FROM world_states WHERE tenant_id = '${TENANT}'`)[0];
  console.log(`  world_states: last #${w.last_citizen_number}, ring ${w.current_ring_unlocked}, proyek ${w.active_project_id} ${w.active_project_funding}`);
  writeFileSync(join(BACKUP, 'verify.txt'), `${new Date().toISOString()}\n${lines.join('\n')}\n`);
  if (!ok) fail('COUNT tidak sama — JANGAN deploy. Periksa log di atas.');
  console.log('\n✓ Semua COUNT(*) Supabase = D1.');
}

// ---------------------------------------------------------------------------
// 5) DELTA (setelah cutover): baris baru + warga yang berubah di Supabase tapi belum disentuh di D1.
// ---------------------------------------------------------------------------
function delta() {
  const meta = JSON.parse(readFileSync(join(BACKUP, 'counts.json'), 'utf8'));
  const since = meta.startedAt;
  const W = `world_id = '${SRC_WORLD}'`;
  const stmts = [];
  const pull = (sql) => sbQuery(`SELECT row_to_json(x) AS r FROM (${sql}) x`).map((p) => p.r);

  // Warga yang DAFTAR di situs lama selama jeda cutover: nomor kursinya bisa sudah dipakai pendaftar D1.
  // Bentrok nomor → kursi baru di ujung antrean (KTP ikut); bentrok username IG → dilewati (orang yang sama daftar ulang).
  const d1New = d1Json(`SELECT id, citizen_number, lower(ig_username) AS ig FROM citizens WHERE tenant_id = '${TENANT}' AND created_at >= '${new Date(since).toISOString()}'`);
  const d1Ids = new Set(d1New.map((x) => x.id));
  const usedNum = new Set(d1New.map((x) => Number(x.citizen_number)));
  const usedIg = new Map(d1New.map((x) => [x.ig, x.id]));
  let maxNum = Number(d1Json(`SELECT coalesce(max(citizen_number), 0) AS n FROM citizens WHERE tenant_id = '${TENANT}'`)[0].n);
  const renumbered = [];
  const skipped = [];

  // Warga baru / berubah. ON CONFLICT(id): data yang lebih baru (last_active_at) yang menang; PIN D1 tidak ditimpa.
  const cits = pull(`SELECT * FROM citizens WHERE ${W} AND (created_at >= '${since}' OR last_active_at >= '${since}' OR recovery_pin_hash IS NOT NULL)`).sort(
    (a, b) => a.citizen_number - b.citizen_number,
  );
  for (const r0 of cits) {
    const r = transform('citizens', r0);
    if (!d1Ids.has(r.id) && new Date(r0.created_at) >= new Date(since)) {
      const ig = String(r.ig_username).toLowerCase();
      if (usedIg.has(ig) && usedIg.get(ig) !== r.id) {
        skipped.push(`#${r.citizen_number} @${r.ig_username}`);
        continue;
      }
      if (usedNum.has(Number(r.citizen_number))) {
        const old = r.citizen_number;
        r.citizen_number = ++maxNum;
        r.ktp_code = `${String(r.ktp_code).split('-')[0]}-${String(r.citizen_number).padStart(4, '0')}`;
        renumbered.push(`#${old} → #${r.citizen_number} @${r.ig_username}`);
      }
      usedNum.add(Number(r.citizen_number));
      usedIg.set(ig, r.id);
      maxNum = Math.max(maxNum, Number(r.citizen_number));
    }
    const cols = Object.keys(r);
    stmts.push(
      `INSERT INTO citizens (${cols.join(', ')}) VALUES (${cols.map((c) => val(c, r[c])).join(', ')}) ` +
        `ON CONFLICT(id) DO UPDATE SET ${cols
          .filter((c) => !['id', 'recovery_pin_hash', 'citizen_number', 'ktp_code'].includes(c))
          .map((c) => `${c} = excluded.${c}`)
          .join(', ')}, recovery_pin_hash = coalesce(citizens.recovery_pin_hash, excluded.recovery_pin_hash) ` +
        `WHERE coalesce(excluded.last_active_at, '') > coalesce(citizens.last_active_at, '');`,
    );
    if (r.recovery_pin_hash) stmts.push(`UPDATE citizens SET recovery_pin_hash = ${val('recovery_pin_hash', r.recovery_pin_hash)} WHERE id = ${val('id', r.id)} AND recovery_pin_hash IS NULL;`);
  }
  stmts.push(`UPDATE world_states SET last_citizen_number = max(last_citizen_number, ${maxNum}) WHERE tenant_id = '${TENANT}';`);
  if (renumbered.length) console.log(`Kursi dipindah (bentrok nomor): ${renumbered.join(', ')}`);
  if (skipped.length) console.log(`Dilewati (username IG sudah terdaftar di D1): ${skipped.join(', ')}`);
  for (const [name, table, key] of [
    ['news_feed', 'news_feed', 'created_at'],
    ['global_chat_messages', 'global_chat', 'created_at'],
    ['citizen_properties', 'citizen_properties', 'purchased_at'],
  ]) {
    for (const r of pull(`SELECT * FROM ${name} WHERE ${W} AND ${key} >= '${since}'`)) stmts.push(...insertSql(table, [transform(name, r)], 'INSERT OR IGNORE'));
  }
  const fileOut = join(IMPORT_DIR, `delta_${Date.now()}.sql`);
  mkdirSync(IMPORT_DIR, { recursive: true });
  writeFileSync(fileOut, `${stmts.join('\n')}\n`);
  console.log(`delta: ${cits.length} warga dicek, ${stmts.length} statement → ${fileOut}`);
  if (stmts.length) d1Exec(['--yes', '--file', fileOut.slice(root.length + 1).replace(/\\/g, '/')]);
}

const cmd = process.argv[2] ?? 'all';
const steps = { backup, sql: buildSql, import: importD1, verify, delta };
if (cmd === 'all') {
  backup();
  buildSql();
  importD1();
  verify();
} else if (steps[cmd]) steps[cmd]();
else fail(`Perintah tidak dikenal: ${cmd}. Pakai: backup | sql | import | verify | all | delta`);
