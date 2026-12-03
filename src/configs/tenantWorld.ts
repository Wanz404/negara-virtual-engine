import { TENANTS, type TenantConfig, tenantFeatures } from '../config/tenants';
import konohaBase from './worlds/republik-konoha';
import type { WorldConfig } from './types';

/**
 * Config dunia lengkap untuk 1 tenant = aturan main Republik Konoha (kasta, kursi, jabatan, ekonomi,
 * proyek, peta, pelantikan) + branding tenant. Teks "Republik Konoha"/"Konoha" di jabatan, proyek,
 * landmark & copy diganti nama tenant; id proyek/bangunan/kasta TIDAK berubah (sistem identik).
 *
 * Dipakai frontend (WORLD aktif) dan skrip seed D1 (kolom world_states.config tenant baru).
 */
export function buildTenantWorld(t: TenantConfig): WorldConfig {
  const swap = (s: string): string =>
    s
      .replace(/Republik Konoha/g, t.name)
      .replace(/KONOHA/g, t.short.toUpperCase())
      .replace(/Konoha/g, t.short);
  const deep = <T>(v: T): T => {
    if (typeof v === 'string') return swap(v) as T;
    if (Array.isArray(v)) return v.map(deep) as T;
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) as T;
    return v;
  };
  const base = deep(konohaBase);
  return {
    ...base,
    worldId: t.id,
    igAccountHandle: t.igHandle,
    domain: t.domain,
    ktpPrefix: t.ktpPrefix,
    currency: { ...t.currency },
    theme: { ...t.theme },
    copy: { ...base.copy, nationName: t.name, nationShort: t.short, tvName: t.tvName, tagline: t.tagline },
    economy: { ...base.economy, inauguratedUpto: t.inauguratedUpto },
    electedLeaders: t.electedLeaders === true,
    economyEnabled: tenantFeatures(t).economy,
  };
}

export function tenantWorld(id: string): WorldConfig {
  const t = TENANTS[id];
  if (!t) throw new Error(`Tenant "${id}" tidak ada di src/config/tenants.ts`);
  return buildTenantWorld(t);
}
