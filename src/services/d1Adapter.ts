import type { WorldConfig } from '../configs/types';
import { mapChat, mapCitizen, mapDonor, mapDonorBoard, mapLeaderboard, mapMyCitizen, mapNews, mapPlot, mapPoll, mapPropertyOwner, mapPropertyType, mapWorld } from './mappers';
import { ApiError, BUSY_MESSAGE, type EmoteChannel, type NationApi, type RegisterInput, type Session, normalizeLoginUsername } from './types';

/**
 * Adapter production: Cloudflare Pages Functions (`/api/*`) + Cloudflare D1.
 * Tenant ditentukan SERVER dari domain (env TENANT_ID / hostname), klien tidak pernah mengirim tenant_id.
 *
 * Perisai trafik (sama seperti sebelumnya):
 *   - /api/snapshot (edge cache 60 dtk per domain) melayani world + peta + berita + kavling dalam 1 request.
 *   - Tidak ada retry storm: request gagal → 1x coba ulang dengan jeda acak, lalu pakai salinan lama.
 *   - Realtime Presence & Broadcast MATI (hemat kuota). Global Chat = polling /api/chat (edge cache 6 dtk).
 */

interface PublicSnapshot {
  v: 1;
  generatedAt: string;
  world: Record<string, unknown> & { world_id: string };
  citizens: any[];
  news: any[];
  plots: any[];
  plotRings: number[];
}

const SNAPSHOT_REUSE_MS = 30_000;
const SNAPSHOT_RETRY_MS = 20_000;
const LAST_GOOD_MAX_MS = 15 * 60_000;
const REQUEST_TIMEOUT_MS = 12_000;

function friendly(message: string): string {
  return /abort|timeout|timed out|failed to fetch|networkerror|load failed|connection|upstream|HTTP 5\d\d/i.test(message) ? BUSY_MESSAGE : message;
}

export function createD1Adapter(config: WorldConfig): NationApi {
  const W = config.worldId;

  async function call<T = any>(path: string, init: RequestInit = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetch(path, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers ?? {}) },
      });
    } catch (e) {
      throw new ApiError(friendly(e instanceof Error ? `${e.name}: ${e.message}` : String(e)));
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = body && typeof body === 'object' && 'error' in body ? String((body as { error: unknown }).error) : `HTTP ${res.status}`;
      throw new ApiError(res.status >= 500 && !(body as any)?.error ? BUSY_MESSAGE : friendly(msg));
    }
    if (body && typeof body === 'object' && (body as { ok?: boolean }).ok === false) throw new ApiError(String((body as { error?: string }).error ?? 'Ditolak.'));
    return body as T;
  }

  /** Aksi tulis (ber-token / admin) → baca berikutnya dari perangkat ini melewati snapshot agar hasilnya langsung terlihat. */
  function rpc<T = any>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
    if (!fn.startsWith('get_') && ('p_token' in args || 'p_admin_secret' in args)) markWrite();
    return call<T>(`/api/rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) });
  }

  const auth = (s: Session) => ({ p_citizen_id: s.citizenId, p_token: s.token });

  // --- Snapshot edge ---
  let snap: { data: PublicSnapshot; at: number } | null = null;
  let lastGood: { data: PublicSnapshot; at: number } | null = null;
  let snapInflight: Promise<PublicSnapshot | null> | null = null;
  let snapDownUntil = 0;
  let bypassUntil = 0;
  function markWrite(): void {
    snap = null;
    bypassUntil = Date.now() + SNAPSHOT_REUSE_MS;
  }
  const usableLastGood = () => (lastGood && Date.now() - lastGood.at < LAST_GOOD_MAX_MS ? lastGood.data : null);

  async function fetchSnapshot(): Promise<PublicSnapshot> {
    const body = await call<PublicSnapshot>('/api/snapshot');
    if (body?.v !== 1 || body.world?.world_id !== W || !Array.isArray(body.citizens)) throw new Error('snapshot tidak valid');
    return body;
  }

  function snapshot(): Promise<PublicSnapshot | null> {
    if (Date.now() < bypassUntil) return Promise.resolve(null);
    if (Date.now() < snapDownUntil) return Promise.resolve(usableLastGood());
    if (snap && Date.now() - snap.at < SNAPSHOT_REUSE_MS) return Promise.resolve(snap.data);
    if (snapInflight) return snapInflight;
    snapInflight = fetchSnapshot()
      .catch(() => new Promise<void>((r) => setTimeout(r, 2_000 + Math.random() * 3_000)).then(fetchSnapshot))
      .then((body) => {
        snap = lastGood = { data: body, at: Date.now() };
        return body as PublicSnapshot | null;
      })
      .catch(() => {
        snapDownUntil = Date.now() + SNAPSHOT_RETRY_MS;
        return usableLastGood();
      })
      .finally(() => {
        snapInflight = null;
      });
    return snapInflight;
  }

  const api: NationApi = {
    mode: 'd1',

    async getWorldState() {
      const cached = await snapshot();
      if (cached) return mapWorld(cached.world);
      return mapWorld(await rpc('get_world_state'));
    },

    async getNews(limit = 30) {
      const cached = limit <= 30 ? await snapshot() : null;
      if (cached) return cached.news.slice(0, limit).map(mapNews);
      return ((await rpc<any[]>('get_news', { p_limit: limit })) ?? []).map(mapNews);
    },

    async getMapCitizens(meId = null, limit = 120) {
      const cached = limit <= 120 ? await snapshot() : null;
      if (cached) return cached.citizens.slice(0, limit).map(mapCitizen);
      return ((await rpc<any[]>('get_map_citizens', { p_me: meId, p_limit: limit })) ?? []).map(mapCitizen);
    },

    async getPlots(rings) {
      if (rings.length === 0) return [];
      return ((await rpc<any[]>('get_plots', { p_rings: rings })) ?? []).map(mapPlot);
    },

    async getOwnedPlots(rings) {
      if (rings.length === 0) return [];
      const cached = await snapshot();
      if (cached && rings.every((r) => cached.plotRings.includes(r))) return cached.plots.filter((p) => rings.includes(Number(p.ring_level))).map(mapPlot);
      return ((await rpc<any[]>('get_owned_plots', { p_rings: rings })) ?? []).map(mapPlot);
    },

    async getLeaderboard(tab, offset, limit, search) {
      const data = await rpc<any[]>('get_leaderboard', { p_tab: tab, p_offset: offset, p_limit: limit, p_search: search?.trim() || null });
      return (data ?? []).map(mapLeaderboard);
    },

    async getMyRanks(citizenId) {
      const r = await rpc('get_my_ranks', { p_citizen_id: citizenId });
      return { citizenNumber: r.citizen_number, wealthRank: r.wealth_rank, landlordRank: r.landlord_rank ?? null };
    },

    async getProjectTopDonors(projectId, limit = 10) {
      return ((await rpc<any[]>('get_project_top_donors', { p_project_id: projectId, p_limit: limit })) ?? []).map(mapDonor);
    },

    async getTierMembers(tierId, limit = 50) {
      return ((await rpc<any[]>('get_tier_members', { p_tier_id: tierId, p_limit: limit })) ?? []).map(mapCitizen);
    },

    async getActivePolls(session) {
      const data = await rpc<any[]>('get_active_polls', { p_citizen_id: session?.citizenId ?? null, p_token: session?.token ?? null });
      return (data ?? []).map(mapPoll);
    },

    async register(input: RegisterInput) {
      markWrite();
      const body = await call<{ citizen: any }>('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          username: input.username,
          igUsername: input.igUsername,
          avatarColor: input.avatarColor,
          avatarStyle: input.avatarStyle,
          turnstileToken: input.turnstileToken ?? '',
        }),
      });
      const raw = body.citizen;
      return { citizen: mapMyCitizen(raw), session: { citizenId: raw.id, token: raw.secret_token } };
    },

    async getMe(session) {
      try {
        return mapMyCitizen(await call('/api/me', { headers: { 'X-NV-Session': `${session.citizenId}:${session.token}` } }));
      } catch (e) {
        if (e instanceof ApiError && e.message.includes('Sesi warga tidak valid')) return null;
        throw e;
      }
    },

    async recoverSession(ktpCode, pin) {
      const r = await rpc('recover_session', { p_ktp_code: ktpCode, p_pin: pin });
      return { citizenId: r.citizen_id, token: r.secret_token, citizen: r.citizen ? mapMyCitizen(r.citizen) : null };
    },

    async quickLoginCheck(username) {
      const r = await rpc('quick_login_check', { p_username: normalizeLoginUsername(username) });
      return { status: r.status, citizenNumber: r.citizen_number ?? undefined, username: r.username ?? undefined, lockedMinutes: r.locked_minutes ?? null };
    },

    async quickLogin(username, pin) {
      const r = await call('/api/auth/login', { method: 'POST', body: JSON.stringify({ p_username: normalizeLoginUsername(username), p_pin: pin }) });
      return { session: { citizenId: r.citizen_id, token: r.secret_token }, pinCreated: Boolean(r.pin_created), citizen: r.citizen ? mapMyCitizen(r.citizen) : null };
    },

    async setRecoveryPin(session, pin) {
      await rpc('set_recovery_pin', { ...auth(session), p_pin: pin });
    },

    async updateInstagram(session, igUsername) {
      return mapMyCitizen(await rpc('update_citizen_instagram', { ...auth(session), p_new_ig_username: igUsername }));
    },

    async requestFollowRecheck(session) {
      return mapMyCitizen(await rpc('request_follow_recheck', auth(session)));
    },

    async claimWork(session) {
      const r = await rpc('claim_work_reward', auth(session));
      return { reward: Number(r.reward), coins: Number(r.coins), label: r.label, lastWorkAt: r.last_work_at };
    },

    async postStatus(session, text) {
      return mapMyCitizen(await rpc('post_status', { ...auth(session), p_text: text }));
    },

    async buyPlot(session, plotCode) {
      const r = await rpc('buy_land_plot', { ...auth(session), p_plot_code: plotCode });
      return { plot: mapPlot(r.plot), coins: Number(r.coins) };
    },

    async buildOrUpgrade(session, plotCode, buildingType = null, buildingName = null) {
      const r = await rpc('build_or_upgrade_property', { ...auth(session), p_plot_code: plotCode, p_building_type: buildingType, p_building_name: buildingName });
      return { plot: mapPlot(r.plot), coins: Number(r.coins), cost: Number(r.cost) };
    },

    async renameProperty(session, plotCode, buildingName) {
      return mapPlot(await rpc('rename_property', { ...auth(session), p_plot_code: plotCode, p_building_name: buildingName }));
    },

    async claimPropertyIncome(session, plotCode = null) {
      const r = await rpc('claim_property_income', { ...auth(session), p_plot_code: plotCode });
      return { total: Number(r.total), coins: Number(r.coins) };
    },

    async donateToProject(session, amount) {
      const r = await rpc('donate_to_project', { ...auth(session), p_amount: amount });
      return { coins: Number(r.coins), world: mapWorld(r.world), completedProjectId: r.completed_project_id ?? null };
    },

    async castVote(session, pollId, optionId) {
      return mapPoll(await rpc('cast_poll_vote', { ...auth(session), p_poll_id: pollId, p_option_id: optionId }));
    },

    async postAnnouncement(session, text) {
      return mapWorld(await rpc('post_announcement', { ...auth(session), p_text: text }));
    },

    async proposePoll(session, question, options) {
      return mapPoll(await rpc('propose_poll', { ...auth(session), p_question: question, p_options: options }));
    },

    // --- Admin ---
    async adminLogin(secret) {
      try {
        await rpc('admin_login', { p_admin_secret: secret });
        return true;
      } catch {
        return false;
      }
    },

    async adminUpdateWorld(secret, patch) {
      const r = await rpc('admin_update_world', {
        p_admin_secret: secret,
        p_day_number: patch.dayNumber ?? null,
        p_follower_count: patch.igFollowerCount ?? null,
        p_allow_direct_registration: patch.allowDirectRegistration ?? null,
      });
      return mapWorld(r.world);
    },

    async adminGetFollowQueue(secret) {
      const r = await rpc('admin_get_follow_queue', { p_admin_secret: secret });
      return { snapshotAt: r.snapshot_at, usernames: r.usernames ?? [] };
    },

    async adminBatchVerify(secret, followerUsernames, totalFollowers, snapshotAt, markUnfollowers = false) {
      const r = await rpc('batch_verify_followers', {
        p_admin_secret: secret,
        p_follower_usernames: followerUsernames,
        p_total_ig_followers: totalFollowers,
        p_snapshot_at: snapshotAt,
        p_mark_unfollowers: markUnfollowers,
      });
      return { verified: r.verified, notFollowing: r.not_following, unfollowed: r.unfollowed, syncedAt: r.synced_at };
    },

    async adminReportFollowChecks(secret, followers, notFollowers, totalFollowers) {
      const r = await rpc('report_follow_checks', { p_admin_secret: secret, p_followers: followers, p_not_followers: notFollowers, p_total_ig_followers: totalFollowers });
      return { verified: r.verified, notFollowing: r.not_following };
    },

    async adminImpeach(secret) {
      const r = await rpc('impeach_unverified_elites', { p_admin_secret: secret });
      return { impeached: (r.impeached ?? []).map((x: any) => ({ citizenId: x.citizen_id, tag: x.tag, roleTitle: x.role_title })) };
    },

    async adminRestoreCitizen(secret, citizenId) {
      await rpc('admin_restore_citizen', { p_admin_secret: secret, p_citizen_id: citizenId });
    },

    async adminSetLeader(secret, tierId, citizenNumber) {
      await rpc('admin_set_leader', { p_admin_secret: secret, p_tier_id: tierId, p_citizen_number: citizenNumber });
    },

    async adminCreatePoll(secret, question, options, kind) {
      const r = await rpc('admin_create_poll', { p_admin_secret: secret, p_question: question, p_options: options, p_kind: kind });
      return mapPoll(r.poll);
    },

    async adminListPendingPolls(secret) {
      const r = await rpc('admin_list_pending_polls', { p_admin_secret: secret });
      return (r.polls ?? []).map(mapPoll);
    },

    async adminModeratePoll(secret, pollId, action) {
      await rpc('admin_moderate_poll', { p_admin_secret: secret, p_poll_id: pollId, p_action: action });
    },

    async adminModerateContent(secret, target, id) {
      await rpc('admin_moderate_content', { p_admin_secret: secret, p_target: target, p_id: id });
    },

    async adminSetActiveProject(secret, projectId, resetFunding) {
      const r = await rpc('admin_set_active_project', { p_admin_secret: secret, p_project_id: projectId, p_reset_funding: resetFunding });
      return mapWorld(r.world);
    },

    // --- Realtime Presence: MATI (hemat kuota) ---
    joinPresence(_me, onSync) {
      onSync([]);
      return () => undefined;
    },

    // --- Profil & Global Chat ---
    async updateProfile(session, patch) {
      return mapMyCitizen(
        await rpc('update_citizen_profile', {
          ...auth(session),
          p_display_name: patch.displayName ?? null,
          p_avatar_color: patch.avatarColor ?? null,
          p_accessory: patch.accessory ?? null,
        }),
      );
    },

    async getGlobalChat(limit = 50) {
      const rows = await call<any[]>('/api/chat');
      return (rows ?? []).slice(0, Math.min(50, Math.max(1, limit))).map(mapChat).reverse();
    },

    async sendGlobalChat(session, message, emoteKey = null) {
      return mapChat(await call('/api/chat', { method: 'POST', body: JSON.stringify({ ...auth(session), p_message: message, p_emote_key: emoteKey }) }));
    },

    /** Tanpa Realtime: langsung lapor 'down' → GlobalChat memakai polling /api/chat (edge cache 6 dtk). */
    subscribeGlobalChat({ onStatus }) {
      queueMicrotask(() => onStatus?.('down'));
      return () => undefined;
    },

    /** Broadcast emote MATI (0 beban): emote tetap tampil lokal untuk pengirim. */
    joinEmotes(): EmoteChannel {
      return { send: () => undefined, leave: () => undefined };
    },

    // --- Ekonomi v3 ---
    async claimDailySalary(session) {
      const r = await rpc('claim_daily_salary', auth(session));
      return { reward: Number(r.reward), base: Number(r.base), rankBonus: Number(r.rank_bonus), propertyBonus: Number(r.property_bonus), citizen: mapMyCitizen(r.citizen) };
    },

    async doQuickWork(session) {
      const r = await rpc('do_quick_work', auth(session));
      return { reward: Number(r.reward), label: String(r.label), remaining: Number(r.remaining), citizen: mapMyCitizen(r.citizen) };
    },

    async claimMission(session, mission) {
      const r = await rpc('claim_mission', { ...auth(session), p_mission: mission });
      return { reward: Number(r.reward), citizen: mapMyCitizen(r.citizen) };
    },

    async getPropertyCatalog() {
      try {
        return ((await rpc<any[]>('get_property_catalog')) ?? []).map(mapPropertyType);
      } catch {
        return [];
      }
    },

    async getMyProperties(citizenId) {
      try {
        return (await rpc<string[]>('get_my_properties', { p_citizen_id: citizenId })) ?? [];
      } catch {
        return [];
      }
    },

    async buyProperty(session, propertyType) {
      const r = await rpc('buy_property', { ...auth(session), p_property_type: propertyType });
      return { citizen: mapMyCitizen(r.citizen) };
    },

    async getPropertyOwners(limit = 20) {
      try {
        return ((await rpc<any[]>('get_property_owners', { p_limit: limit })) ?? []).map(mapPropertyOwner);
      } catch {
        return [];
      }
    },

    async getDonorBoard(projectId, limit = 10) {
      try {
        return ((await rpc<any[]>('get_project_donor_board', { p_project_id: projectId, p_limit: limit })) ?? []).map(mapDonorBoard);
      } catch {
        return [];
      }
    },
  };

  return api;
}
