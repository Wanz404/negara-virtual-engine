import { DEFAULT_TENANT_ID, TENANTS, tenantFeatures, tenantIgUrl } from '../config/tenants';
import { tenantWorld } from './tenantWorld';
import type { WorldConfig } from './types';

/**
 * Tenant aktif build ini, dipilih oleh VITE_TENANT_ID saat `vite build` (lihat scripts/deploy-tenant.mjs).
 * Semua teks nama tempat, TV, handle IG, KTP & tema dibaca dari sini — tidak ada branding yang di-hardcode.
 */
export const TENANT_ID: string = String(import.meta.env.VITE_TENANT_ID || DEFAULT_TENANT_ID).trim();
export const TENANT = TENANTS[TENANT_ID];
export const WORLD: WorldConfig = tenantWorld(TENANT_ID);
export const IS_KONOHA = TENANT_ID === 'republikkonoha';
/** Saklar Mode Full/Lite tenant aktif (src/config/tenants.ts → mode). */
export const FEATURES = tenantFeatures(TENANT);
export const IS_LITE = TENANT.mode === 'lite';
export const TENANT_IG_URL = tenantIgUrl(TENANT);

export * from './types';
