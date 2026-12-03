import type { DatabaseStatistics } from '../types/schema';

/**
 * Validate+clamp topTablesLimit coming from user settings. Never returns
 * less than 1 (the UI can't render zero rows meaningfully) or more than 500
 * (upper guardrail that matches the driver clamp).
 */
export function clampTopTablesLimit(raw: unknown, fallback = 50): number {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : fallback;
  return Math.max(1, Math.min(value, 500));
}

/**
 * Validate+clamp autoRefreshSeconds. `0` means disabled. Any negative / non-finite
 * value is treated as disabled. Cap at 3600 (one hour) to avoid absurd schedules.
 */
export function clampAutoRefreshSeconds(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(Math.floor(raw), 3600);
}

/**
 * Shape check + guard for a DatabaseStatistics payload. Returns true iff the
 * object has the three expected buckets as arrays.
 */
export function isValidDatabaseStatistics(value: unknown): value is DatabaseStatistics {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<DatabaseStatistics>;
  return Array.isArray(candidate.overview)
    && Array.isArray(candidate.topTables)
    && Array.isArray(candidate.connectionLevel);
}
