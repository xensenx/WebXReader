import { isShelfId } from '../../features/library/shelf-path';
import { LIBRARY_SORT_OPTIONS } from '../../features/library/library-sort-options';
import type { BookShelf } from '../../types/book';
import { BACKUP_LIMITS } from './backup-limits';
import { isNonNegativeFinite, isPlainObject, readOwn } from './record-validation';

export const MAX_SHELF_NAME_LENGTH = 100;
export const MAX_SHELF_LABEL_LENGTH = 40;
export const DEFAULT_SHELF_LABEL = 'Default Shelf';

export function getNextUntitledShelfName(existingNames: Iterable<string>): string {
  const used = new Set<string>();
  for (const name of existingNames) {
    const trimmed = name.trim();
    if (trimmed) used.add(trimmed);
  }
  let index = 0;
  while (used.has(`Untitled-${index}`)) index++;
  return `Untitled-${index}`;
}

export function normalizeShelfName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > MAX_SHELF_NAME_LENGTH) throw new Error('Enter a valid shelf name.');
  return name;
}

export function normalizeShelfLabel(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error('Enter a valid shelf label.');
  const label = value.replace(/[\r\n]+/g, ' ').trim();
  if (!label) return undefined;
  if (label.length > MAX_SHELF_LABEL_LENGTH) {
    throw new Error(`Shelf label must be ${MAX_SHELF_LABEL_LENGTH} characters or fewer.`);
  }
  return label;
}

export function getShelfLabel(shelf?: Pick<BookShelf, 'label'>): string {
  const label = typeof shelf?.label === 'string' ? shelf.label.trim() : '';
  return label || DEFAULT_SHELF_LABEL;
}

export function validateShelfRecord(value: unknown, maxMembers = Infinity): BookShelf | undefined {
  if (!isPlainObject(value)) return undefined;
  const id = readOwn(value, 'id');
  const name = readOwn(value, 'name');
  const createdAt = readOwn(value, 'createdAt');
  const members = readOwn(value, 'bookIds');
  if (!isShelfId(id) || !isNonNegativeFinite(createdAt) || !Array.isArray(members) || members.length > maxMembers ||
      typeof name !== 'string' || !name.trim() || name.trim().length > BACKUP_LIMITS.maxShortFieldLength) return undefined;

  const rawLabel = readOwn(value, 'label');
  let label: string | undefined;
  if (rawLabel !== undefined) {
    if (typeof rawLabel !== 'string') return undefined;
    const normalizedLabel = rawLabel.replace(/[\r\n]+/g, ' ').trim();
    if (normalizedLabel.length > MAX_SHELF_LABEL_LENGTH) return undefined;
    if (normalizedLabel) label = normalizedLabel;
  }

  const bookIds = [...new Set(members.filter((id): id is string => typeof id === 'string' && Boolean(id) && id.length <= BACKUP_LIMITS.maxIdLength))];
  const field = readOwn(value, 'sortField');
  return {
    id, name: name.trim(), ...(label !== undefined ? { label } : {}), createdAt, bookIds,
    sortField: LIBRARY_SORT_OPTIONS.find(({ value }) => value === field)?.value ?? 'custom',
    sortDirection: readOwn(value, 'sortDirection') === 'desc' ? 'desc' : 'asc',
  };
}
