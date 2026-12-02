-- =============================================================================
-- Negara Virtual — Cloudflare D1 (SQLite) multi-tenant schema
-- Database: negara-virtual-d1  (binding = "DB")
--
-- SETIAP tabel data punya kolom tenant_id; SETIAP query di server/ wajib memfilter tenant_id.
-- Semua index berawalan tenant_id → 0 full-table scan lintas tenant.
-- Timestamp disimpan sebagai TEXT ISO-8601 UTC (2026-12-02T10:00:00.000Z) → urut leksikografis = urut waktu.
-- JSON (config, avatar_style, claimed_missions, options, completed_projects) disimpan sebagai TEXT.
--
-- Idempoten: aman dijalankan ulang (CREATE ... IF NOT EXISTS).
--   npx wrangler d1 execute negara-virtual-d1 --remote --file d1/schema.sql
-- =============================================================================

CREATE TABLE IF NOT EXISTS world_states (
  tenant_id                 TEXT PRIMARY KEY NOT NULL DEFAULT 'republikkonoha',
  display_name              TEXT NOT NULL DEFAULT '',
  ig_account_handle         TEXT NOT NULL DEFAULT '',
  config                    TEXT NOT NULL DEFAULT '{}',
  last_citizen_number       INTEGER NOT NULL DEFAULT 0,
  day_number                INTEGER NOT NULL DEFAULT 1,
  ig_follower_count         INTEGER NOT NULL DEFAULT 0,
  followers_synced_at       TEXT,
  current_ring_unlocked     INTEGER NOT NULL DEFAULT 1,
  active_project_id         TEXT NOT NULL DEFAULT '',
  active_project_funding    INTEGER NOT NULL DEFAULT 0,
  active_project_goal       INTEGER NOT NULL DEFAULT 0,
  active_project_completed  INTEGER NOT NULL DEFAULT 0,
  completed_projects        TEXT NOT NULL DEFAULT '[]',
  president_announcement    TEXT NOT NULL DEFAULT '',
  announcement_by_citizen_id TEXT,
  announcement_at           TEXT,
  allow_direct_registration INTEGER NOT NULL DEFAULT 0,
  created_at                TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at                TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS world_secrets (
  tenant_id         TEXT PRIMARY KEY NOT NULL DEFAULT 'republikkonoha',
  admin_secret_hash TEXT,
  sync_secret_hash  TEXT,
  failed_attempts   INTEGER NOT NULL DEFAULT 0,
  locked_until      TEXT,
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS citizens (
  id                          TEXT PRIMARY KEY NOT NULL,
  tenant_id                   TEXT NOT NULL DEFAULT 'republikkonoha',
  citizen_number              INTEGER NOT NULL,
  ktp_code                    TEXT NOT NULL,
  username                    TEXT NOT NULL,
  ig_username                 TEXT NOT NULL,
  follow_status               TEXT NOT NULL DEFAULT 'pending',
  follow_checked_at           TEXT,
  follow_recheck_requested_at TEXT,
  ig_changed_at               TEXT,
  joined_day                  INTEGER NOT NULL DEFAULT 1,
  rt_rw_address               TEXT NOT NULL DEFAULT '',
  secret_token                TEXT NOT NULL,
  recovery_pin_hash           TEXT,
  recovery_failed_attempts    INTEGER NOT NULL DEFAULT 0,
  recovery_locked_until       TEXT,
  avatar_color                TEXT NOT NULL DEFAULT '#ef4444',
  avatar_style                TEXT NOT NULL DEFAULT '{}',
  tier_id                     TEXT NOT NULL,
  role_title                  TEXT NOT NULL,
  original_tier_id            TEXT,
  original_role_title         TEXT,
  impeached_at                TEXT,
  coins                       INTEGER NOT NULL DEFAULT 0,
  total_donated               INTEGER NOT NULL DEFAULT 0,
  status_text                 TEXT NOT NULL DEFAULT '',
  last_work_at                TEXT,
  last_status_at              TEXT,
  last_active_at              TEXT,
  ip_hash                     TEXT,
  created_at                  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  name_updated_at             TEXT,
  name_edit_count             INTEGER NOT NULL DEFAULT 0,
  last_chat_at                TEXT,
  last_salary_at              TEXT,
  quick_work_at               TEXT,
  quick_work_date             TEXT,
  quick_work_count            INTEGER NOT NULL DEFAULT 0,
  claimed_missions            TEXT NOT NULL DEFAULT '{}',
  top_property                TEXT
);
-- Nomor kursi #0001.. berurutan & unik PER tenant.
CREATE UNIQUE INDEX IF NOT EXISTS idx_citizens_tenant_num   ON citizens(tenant_id, citizen_number);
-- Login username = username Instagram (unik per tenant). Nama tampilan (username) boleh kembar → index biasa.
CREATE UNIQUE INDEX IF NOT EXISTS idx_citizens_tenant_ig    ON citizens(tenant_id, ig_username);
CREATE INDEX        IF NOT EXISTS idx_citizens_tenant_user  ON citizens(tenant_id, lower(username));
CREATE UNIQUE INDEX IF NOT EXISTS idx_citizens_tenant_ktp   ON citizens(tenant_id, ktp_code);
CREATE INDEX        IF NOT EXISTS idx_citizens_tenant_token ON citizens(tenant_id, secret_token);
CREATE INDEX        IF NOT EXISTS idx_citizens_tenant_role  ON citizens(tenant_id, role_title);
CREATE INDEX        IF NOT EXISTS idx_citizens_tenant_tier  ON citizens(tenant_id, tier_id, citizen_number);
CREATE INDEX        IF NOT EXISTS idx_citizens_tenant_coins ON citizens(tenant_id, coins DESC, citizen_number);
CREATE INDEX        IF NOT EXISTS idx_citizens_tenant_active ON citizens(tenant_id, last_active_at DESC);
CREATE INDEX        IF NOT EXISTS idx_citizens_tenant_iphash ON citizens(tenant_id, ip_hash, created_at);
CREATE INDEX        IF NOT EXISTS idx_citizens_tenant_follow ON citizens(tenant_id, follow_status);

CREATE TABLE IF NOT EXISTS global_chat (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL DEFAULT 'republikkonoha',
  citizen_id   TEXT NOT NULL,
  seat_number  INTEGER NOT NULL,
  display_name TEXT NOT NULL,
  role_title   TEXT NOT NULL DEFAULT '',
  tier         TEXT NOT NULL DEFAULT '',
  message      TEXT NOT NULL DEFAULT '',
  emote_key    TEXT,
  kind         TEXT NOT NULL DEFAULT 'chat',
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_tenant_time    ON global_chat(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_tenant_id      ON global_chat(tenant_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_chat_tenant_citizen ON global_chat(tenant_id, citizen_id);

CREATE TABLE IF NOT EXISTS land_plots (
  id                   TEXT PRIMARY KEY NOT NULL,
  tenant_id            TEXT NOT NULL DEFAULT 'republikkonoha',
  plot_code            TEXT NOT NULL,
  ring_level           INTEGER NOT NULL,
  grid_x               INTEGER NOT NULL,
  grid_y               INTEGER NOT NULL,
  price                INTEGER NOT NULL,
  owner_citizen_id     TEXT,
  owner_tag            TEXT,
  owner_number         INTEGER,
  building_type        TEXT,
  building_name        TEXT,
  building_level       INTEGER NOT NULL DEFAULT 0,
  last_income_claim_at TEXT,
  purchased_at         TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_plots_tenant_code  ON land_plots(tenant_id, plot_code);
CREATE UNIQUE INDEX IF NOT EXISTS idx_plots_tenant_grid  ON land_plots(tenant_id, grid_x, grid_y);
CREATE INDEX        IF NOT EXISTS idx_plots_tenant_ring  ON land_plots(tenant_id, ring_level);
CREATE INDEX        IF NOT EXISTS idx_plots_tenant_owner ON land_plots(tenant_id, owner_citizen_id);

CREATE TABLE IF NOT EXISTS news_feed (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  TEXT NOT NULL DEFAULT 'republikkonoha',
  citizen_id TEXT,
  category   TEXT NOT NULL,
  message    TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_news_tenant_time ON news_feed(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS polls (
  id                    TEXT PRIMARY KEY NOT NULL,
  tenant_id             TEXT NOT NULL DEFAULT 'republikkonoha',
  question              TEXT NOT NULL,
  kind                  TEXT NOT NULL DEFAULT 'policy',
  options               TEXT NOT NULL DEFAULT '[]',
  status                TEXT NOT NULL DEFAULT 'pending',
  created_by_citizen_id TEXT,
  closes_at             TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_polls_tenant_status  ON polls(tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_polls_tenant_creator ON polls(tenant_id, created_by_citizen_id, created_at);

CREATE TABLE IF NOT EXISTS poll_votes (
  tenant_id  TEXT NOT NULL DEFAULT 'republikkonoha',
  poll_id    TEXT NOT NULL,
  citizen_id TEXT NOT NULL,
  option_id  TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (tenant_id, poll_id, citizen_id)
);
CREATE INDEX IF NOT EXISTS idx_poll_votes_tenant_option ON poll_votes(tenant_id, poll_id, option_id);

CREATE TABLE IF NOT EXISTS project_donations (
  tenant_id  TEXT NOT NULL DEFAULT 'republikkonoha',
  project_id TEXT NOT NULL,
  citizen_id TEXT NOT NULL,
  amount     INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (tenant_id, project_id, citizen_id)
);
CREATE INDEX IF NOT EXISTS idx_donations_tenant_rank    ON project_donations(tenant_id, project_id, amount DESC);
CREATE INDEX IF NOT EXISTS idx_donations_tenant_citizen ON project_donations(tenant_id, citizen_id);

CREATE TABLE IF NOT EXISTS property_types (
  tenant_id   TEXT NOT NULL DEFAULT 'republikkonoha',
  id          TEXT NOT NULL,
  name        TEXT NOT NULL,
  emoji       TEXT NOT NULL DEFAULT '',
  price       INTEGER NOT NULL,
  daily_bonus INTEGER NOT NULL DEFAULT 0,
  sort        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS citizen_properties (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     TEXT NOT NULL DEFAULT 'republikkonoha',
  citizen_id    TEXT NOT NULL,
  property_type TEXT NOT NULL,
  rt_label      TEXT NOT NULL DEFAULT '',
  purchased_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cprops_tenant_citizen_type ON citizen_properties(tenant_id, citizen_id, property_type);
CREATE INDEX        IF NOT EXISTS idx_cprops_tenant_recent       ON citizen_properties(tenant_id, purchased_at DESC);
