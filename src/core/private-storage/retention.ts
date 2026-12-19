export const PRIVATE_RETENTION_OPTIONS = [1, 5, 10, 15, 30, 60, 'manual'] as const;
export type PrivateRetention = typeof PRIVATE_RETENTION_OPTIONS[number];
export const DEFAULT_PRIVATE_RETENTION: PrivateRetention = 5;

export function normalizePrivateRetention(value: unknown): PrivateRetention {
  return PRIVATE_RETENTION_OPTIONS.find((option) => option === value) ?? DEFAULT_PRIVATE_RETENTION;
}

export function formatPrivateRetention(value: PrivateRetention): string {
  if (value === 'manual') return 'Until manually locked';
  if (value === 60) return '1 hour';
  return value === 1 ? '1 minute' : `${value} minutes`;
}
