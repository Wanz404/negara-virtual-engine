/**
 * Kunci backend "Mode Lite": fitur yang dimatikan untuk tenant (lihat TenantMode di src/config/tenants.ts)
 * ditolak HTTP 403 SEBELUM menyentuh env.DB — tenant di-resolve dari env/hostname saja (tanpa query).
 */
import { TENANTS, type TenantFeatures, tenantFeatures } from '../src/config/tenants';
import { type Env, json, resolveTenant } from './core';

export type FeatureKey = keyof TenantFeatures;

/** RPC (/api/rpc/<fn>) → fitur yang dibutuhkan. RPC yang tidak tercantum = fitur inti (selalu aktif). */
export const RPC_FEATURE: Record<string, FeatureKey> = {
  // Global Chat
  get_global_chat: 'globalChat',
  send_global_chat: 'globalChat',
  // Bubble status di atas karakter peta (emote sendiri lokal, tanpa request)
  post_status: 'mapEmotes',
  // Ekonomi: Kerja, Gaji, Quest, Beli Warung/Kavling/Item, Iuran/Patungan
  claim_work_reward: 'economy',
  claim_daily_salary: 'economy',
  do_quick_work: 'economy',
  claim_mission: 'economy',
  buy_land_plot: 'economy',
  build_or_upgrade_property: 'economy',
  rename_property: 'economy',
  claim_property_income: 'economy',
  buy_property: 'economy',
  donate_to_project: 'economy',
  get_property_catalog: 'economy',
  get_my_properties: 'economy',
  get_property_owners: 'economy',
  get_project_top_donors: 'economy',
  get_project_donor_board: 'economy',
  get_plots: 'economy',
  get_owned_plots: 'economy',
};

/** Tab leaderboard yang murni ekonomi (Terkaya / Tuan Tanah). */
export const ECONOMY_LEADERBOARD_TABS = new Set(['richest', 'landlords']);

export function featureEnabled(request: Request, env: Env, feature: FeatureKey): boolean {
  const tenant = resolveTenant(request, env);
  // Tenant tak dikenal → biarkan makeCtx() yang menolak (404) seperti biasa.
  if (!tenant) return true;
  return tenantFeatures(tenant)[feature];
}

export function featureDisabledResponse(feature: FeatureKey): Response {
  return json({ ok: false, error: 'FEATURE_DISABLED_IN_LITE_MODE', feature }, { status: 403 });
}

/** null = boleh lanjut; Response 403 = fitur mati untuk tenant ini. */
export function blockIfDisabled(request: Request, env: Env, feature: FeatureKey): Response | null {
  return featureEnabled(request, env, feature) ? null : featureDisabledResponse(feature);
}

export function isLiteTenant(request: Request, env: Env): boolean {
  const tenant = resolveTenant(request, env);
  return !!tenant && TENANTS[tenant]?.mode === 'lite';
}
