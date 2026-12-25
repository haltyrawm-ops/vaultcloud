export type ServiceRole = 'hot' | 'warm' | 'cold';

export interface ServiceProfile {
  throttle_ms: number;
  cooldown_sec: number;
  max_retries: number;
  timeout_sec: number;
  max_chunk_mb: number;
  role?: ServiceRole;
  write_weight?: number;
  read_priority?: number;
  only_fallback?: boolean;
  daily_quota_mb?: number;
}

export interface NodeOverrides {
  throttle_ms?: number;
  cooldown_sec?: number;
  max_retries?: number;
  timeout_sec?: number;
  max_chunk_mb?: number;
  role?: ServiceRole;
  write_weight?: number;
  read_priority?: number;
  only_fallback?: boolean;
  daily_quota_mb?: number;
}

export type BuiltinServiceKey = 'tg' | 'st' | 'mx' | 'vk';
export type ServiceProfilesMap = Record<BuiltinServiceKey, ServiceProfile>;

export function defaultBalancerForSlug(slug: string): Required<Pick<ServiceProfile, 'role' | 'write_weight' | 'read_priority' | 'only_fallback' | 'daily_quota_mb'>> {
  const s = String(slug || '').toLowerCase();
  if (s === 'tg' || s === 'telegram') {
    return { role: 'cold', write_weight: 5, read_priority: 5, only_fallback: true, daily_quota_mb: 0 };
  }
  if (s === 'taverns') {
    return { role: 'cold', write_weight: 20, read_priority: 25, only_fallback: false, daily_quota_mb: 0 };
  }
  if (s === 'st' || s === 'stoat') {
    return { role: 'hot', write_weight: 100, read_priority: 95, only_fallback: false, daily_quota_mb: 0 };
  }
  if (s === 'mx' || s === 'matrix' || s === 'wbc') {
    return { role: 'hot', write_weight: 90, read_priority: 85, only_fallback: false, daily_quota_mb: 0 };
  }
  if (s === 'gitlab') {
    return { role: 'hot', write_weight: 80, read_priority: 75, only_fallback: false, daily_quota_mb: 0 };
  }
  if (s === 'discord') {
    return { role: 'warm', write_weight: 70, read_priority: 65, only_fallback: false, daily_quota_mb: 0 };
  }
  if (s === 'vk') {
    return { role: 'warm', write_weight: 60, read_priority: 55, only_fallback: false, daily_quota_mb: 0 };
  }
  return { role: 'warm', write_weight: 70, read_priority: 60, only_fallback: false, daily_quota_mb: 0 };
}

export const DEFAULT_SERVICE_PROFILES: ServiceProfilesMap = {
  tg: { throttle_ms: 250, cooldown_sec: 5, max_retries: 4, timeout_sec: 120, max_chunk_mb: 190, ...defaultBalancerForSlug('tg') },
  st: { throttle_ms: 1050, cooldown_sec: 5, max_retries: 4, timeout_sec: 120, max_chunk_mb: 18, ...defaultBalancerForSlug('st') },
  mx: { throttle_ms: 250, cooldown_sec: 5, max_retries: 4, timeout_sec: 120, max_chunk_mb: 16, ...defaultBalancerForSlug('mx') },
  vk: { throttle_ms: 90, cooldown_sec: 4, max_retries: 4, timeout_sec: 120, max_chunk_mb: 16, ...defaultBalancerForSlug('vk') },
};

const NUMERIC_KEYS: Array<'throttle_ms' | 'cooldown_sec' | 'max_retries' | 'timeout_sec' | 'max_chunk_mb' | 'write_weight' | 'read_priority' | 'daily_quota_mb'> = [
  'throttle_ms',
  'cooldown_sec',
  'max_retries',
  'timeout_sec',
  'max_chunk_mb',
  'write_weight',
  'read_priority',
  'daily_quota_mb',
];

export function cleanOverrides(raw: any): NodeOverrides {
  const out: NodeOverrides = {};
  if (!raw || typeof raw !== 'object') return out;

  for (const key of NUMERIC_KEYS) {
    const v = raw[key];
    if (v === '' || v === null || v === undefined) continue;
    const num = Number(v);
    if (!Number.isFinite(num) || num < 0) continue;
    if (key === 'max_retries') out[key] = Math.max(1, Math.min(20, Math.round(num)));
    else if (key === 'timeout_sec') out[key] = Math.max(10, Math.min(900, Math.round(num)));
    else if (key === 'max_chunk_mb') out[key] = Math.max(1, Math.min(2000, Math.round(num)));
    else if (key === 'cooldown_sec') out[key] = Math.max(1, Math.min(600, Math.round(num)));
    else if (key === 'write_weight' || key === 'read_priority') out[key] = Math.max(0, Math.min(100, Math.round(num)));
    else if (key === 'daily_quota_mb') out[key] = Math.max(0, Math.min(1000000, Math.round(num)));
    else out[key] = Math.max(0, Math.min(60000, Math.round(num)));
  }

  if (raw.role === 'hot' || raw.role === 'warm' || raw.role === 'cold') {
    out.role = raw.role;
  }
  if (typeof raw.only_fallback === 'boolean') {
    out.only_fallback = raw.only_fallback;
  }
  return out;
}

export function cleanProfile(raw: any, fallback: ServiceProfile): ServiceProfile {
  return { ...fallback, ...cleanOverrides(raw) };
}

export function resolveEffectiveProfile(base: ServiceProfile, overrides?: NodeOverrides | null): ServiceProfile {
  if (!overrides) return base;
  return { ...base, ...cleanOverrides(overrides) };
}