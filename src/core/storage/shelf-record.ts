import { isShelfId } from '../../features/library/shelf-path';
import { LIBRARY_SORT_OPTIONS } from '../../features/library/library-sort-options';
import type { BookShelf } from '../../types/book';
import { BACKUP_LIMITS } from './backup-limits';
import { isNonNegativeFinite, isPlainObject, readOwn } from './record-validation';

export const MAX_SHELF_NAME_LENGTH = 120;

export function normalizeShelfName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > MAX_SHELF_NAME_LENGTH) throw new Error('Enter a valid shelf name.');
  return name;
}

export function validateShelfRecord(value: unknown, maxMembers = Infinity): BookShelf | undefined {
  if (!isPlainObject(value)) return undefined;
  const id = readOwn(value, 'id');
  const name = readOwn(value, 'name');
  const createdAt = readOwn(value, 'createdAt');
  const members = readOwn(value, 'bookIds');
  if (!isShelfId(id) || !isNonNegativeFinite(createdAt) || !Array.isArray(members) || members.length > maxMembers ||
      typeof name !== 'string' || !name.trim() || name.trim().length > MAX_SHELF_NAME_LENGTH) return undefined;

  const bookIds = [...new Set(members.filter((id): id is string => typeof id === 'string' && Boolean(id) && id.length <= BACKUP_LIMITS.maxIdLength))];
  const field = readOwn(value, 'sortField');
  return {
    id, name: name.trim(), createdAt, bookIds,
    sortField: LIBRARY_SORT_OPTIONS.find(({ value }) => value === field)?.value ?? 'custom',
    sortDirection: readOwn(value, 'sortDirection') === 'desc' ? 'desc' : 'asc',
  };
}
