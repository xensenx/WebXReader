import { getFormat } from '../../formats/registry';
import type { BookFormat } from '../../types/book';

export const DANGEROUS_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function readOwn<T = unknown>(obj: Record<string, unknown>, key: string): T | undefined {
  if (DANGEROUS_OBJECT_KEYS.has(key) || !Object.hasOwn(obj, key)) return undefined;
  return obj[key] as T;
}

export function isBookFormat(value: unknown): value is BookFormat {
  return typeof value === 'string' && !DANGEROUS_OBJECT_KEYS.has(value) && Boolean(getFormat(value as BookFormat));
}

export function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
