/**
 * Bentuk JSON respons = sama persis dengan RPC Supabase lama (snake_case, `world_id`), sehingga
 * src/services/mappers.ts dipakai tanpa perubahan. `world_id` di respons = tenant_id.
 */
import type { Ctx, Row } from './core';
import { parseJson } from './core';
import { tag } from './game';

const SECRET_COLS = ['secret_token', 'ip_hash', 'recovery_pin_hash', 'recovery_failed_attempts', 'recovery_locked_until'];
const PUBLIC_HIDDEN = [...SECRET_COLS, 'follow_recheck_requested_at', 'ig_changed_at', 'original_tier_id'];

function base(row: Row): Row {
  const { tenant_id, ...rest } = row;
  return { world_id: tenant_id, ...rest };
}

function citizenBase(row: Row, hide: string[]): Row {
  const out = base(row);
  for (const k of hide) delete out[k];
  out.avatar_style = parseJson(row.avatar_style, {});
  out.claimed_missions = parseJson(row.claimed_missions, {});
  return out;
}

/** nv_citizen_public */
export const citizenPublic = (row: Row): Row => citizenBase(row, PUBLIC_HIDDEN);

/** nv_citizen_private */
export function citizenPrivate(row: Row): Row {
  const out = citizenBase(row, SECRET_COLS);
  out.has_recovery_pin = row.recovery_pin_hash !== null && row.recovery_pin_hash !== undefined;
  return out;
}

/** nv_world_json (tanpa config) */
export function worldJson(row: Row): Row {
  const { config: _config, announcement_by_citizen_id, allow_direct_registration, display_name, ...rest } = base(row);
  void _config;
  return {
    ...rest,
    display_name,
    announcement_by_citizen_id,
    allow_direct_registration: Boolean(allow_direct_registration),
    active_project_completed: Boolean(row.active_project_completed),
    completed_projects: parseJson<string[]>(row.completed_projects, []),
  };
}

export const plotJson = (row: Row): Row => base(row);
export const chatJson = (row: Row): Row => base(row);

/** nv_poll_json */
export async function pollJson(ctx: Ctx, pollId: string, viewer: string | null): Promise<Row | null> {
  const [p, votes, mine] = await ctx.db.batch<Row>([
    ctx.db
      .prepare(
        'SELECT p.*, c.username AS c_username, c.citizen_number AS c_num FROM polls p LEFT JOIN citizens c ON c.id = p.created_by_citizen_id AND c.tenant_id = p.tenant_id WHERE p.id = ? AND p.tenant_id = ?',
      )
      .bind(pollId, ctx.tenant),
    ctx.db.prepare('SELECT option_id, count(*) AS n FROM poll_votes WHERE tenant_id = ? AND poll_id = ? GROUP BY option_id').bind(ctx.tenant, pollId),
    ctx.db.prepare('SELECT option_id FROM poll_votes WHERE tenant_id = ? AND poll_id = ? AND citizen_id = ?').bind(ctx.tenant, pollId, viewer ?? ''),
  ]);
  const poll = p.results[0];
  if (!poll) return null;
  const counts = new Map(votes.results.map((v) => [String(v.option_id), Number(v.n)]));
  const options = parseJson<Array<{ id: string; label: string }>>(poll.options, []);
  return {
    id: poll.id,
    question: poll.question,
    kind: poll.kind,
    status: poll.status,
    created_at: poll.created_at,
    created_by_citizen_id: poll.created_by_citizen_id,
    created_by_tag: poll.c_username !== null && poll.c_username !== undefined ? tag(poll.c_username, Number(poll.c_num)) : null,
    options: options.map((o) => ({ id: o.id, label: o.label, votes: counts.get(o.id) ?? 0 })),
    total_votes: [...counts.values()].reduce((a, b) => a + b, 0),
    my_vote: viewer ? (mine.results[0]?.option_id ?? null) : null,
  };
}
