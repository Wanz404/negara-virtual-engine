# Deploy Multi-Tenant (Cloudflare Pages + D1, Rp 0)

1 codebase → 16+ situs `<tenant_id>.pages.dev`, 1 database D1 bersama `negara-virtual-d1`
(id `71ad4b05-10ad-4d1e-ab2b-6314e6e74e95`). Setiap query memfilter `tenant_id`.
Supabase lama **tidak dihapus** — utuh sebagai backup.

## Perintah

| Perintah | Fungsi |
|---|---|
| `npm run deploy:tenant <id>` | Build + deploy 1 tenant (bisa beberapa id sekaligus) |
| `npm run deploy:all` | Deploy ulang semua tenant (16) (update fitur global) |
| `npm run deploy:tenant <id> -- --branch=uji` | Deploy preview `uji.<id>.pages.dev`, production tidak tersentuh |
| `npm run tenant:seed <id>` / `-- --all` | Isi world_states, katalog properti & kavling Ring 1 (0 warga). Republik Konoha dilindungi |
| `npm run tenant:secret <id> <PIN>` | Set PIN admin (`/#admin`) tenant, min. 8 karakter |
| `npm run db:migrate -- backup\|sql\|import\|verify\|delta` | Migrasi Konoha dari Supabase (lihat skrip) |
| `npm run dev:api` | API lokal (wrangler pages dev, port 8788); `npm run dev` mem-proxy `/api` ke sana |

## Binding D1 + TENANT_ID (otomatis)

`deploy-tenant.mjs` menulis `wrangler.toml` sementara sebelum `wrangler pages deploy`:

```toml
name = "<id>"
pages_build_output_dir = "./dist"
[vars]
TENANT_ID = "<id>"
[[d1_databases]]
binding = "DB"
database_name = "negara-virtual-d1"
database_id = "71ad4b05-10ad-4d1e-ab2b-6314e6e74e95"
```

Konfigurasi ini ikut setiap deployment, jadi **tidak perlu klik Dashboard**. Proyek Pages dibuat otomatis
bila belum ada. Bila `TENANT_ID` hilang, server menebak tenant dari hostname (`<id>.pages.dev`).

## Menambah tenant baru (satu baris setelah mengisi `src/config/tenants.ts`)

1. Tambahkan entri baru di `TENANTS` (`src/config/tenants.ts`): id, nama, TV, IG, prefix KTP, mata uang, warna.
2. Jalankan:

```bash
npm run tenant:seed <id> && npm run deploy:tenant <id>
```

Opsional: `npm run tenant:secret <id> <PIN-admin>`.

## Nama proyek Pages ≠ tenant_id

Bila `<id>.pages.dev` sudah dipakai orang lain secara global, Cloudflare memberi suffix acak. Pakai suffix
`-ofc` lewat field `domain` di `src/config/tenants.ts` (cth. `neocity` → `neocity-ofc.pages.dev`,
`sigmacity` → `sigmacity-ofc.pages.dev`, `cybercity` → `cybercity-ofc.pages.dev`). `tenant_id` di D1 tetap `neocity`; `deploy-tenant.mjs` memakai
subdomain dari `domain` sebagai nama proyek.

## Presiden & Wapres dipilih lewat Pemilu (kloningan)

Tenant dengan `electedLeaders: true` (semua kecuali Republik Konoha): pendaftar publik pertama mendapat
KTP **#0001 sebagai warga biasa**; kursi Presiden & Wapres **kosong** di Istana/Peta/TV. Admin melantik
pemenang Pemilu dari `/#admin` → "Pelantikan Hasil Pemilu" (RPC `admin_set_leader`, pakai PIN admin
`npm run tenant:secret <id> <PIN>` — tidak memakai akun/kursi warga).

## Batas kuota D1 gratis

- Snapshot `/api/snapshot` di-cache edge 60 dtk per domain; chat `/api/chat` LIMIT 50, cache 6 dtk, cooldown POST.
- Realtime Presence & SANDBOX mati. Login & baca KTP = 0 UPDATE (kecuali upgrade hash bcrypt lama → PBKDF2, 1x per akun).
- Semua index komposit diawali `tenant_id` (`d1/schema.sql`).
- Header `X-NV-Cache` (MISS/HIT/MEM/STALE) & `X-NV-Tenant` untuk cek cache & isolasi.
