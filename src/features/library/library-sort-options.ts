import type { SortDirection, SortField } from '../../types/book';

export const LIBRARY_SORT_OPTIONS = [
  { value: 'custom', label: 'Custom Order' },
  { value: 'importedAt', label: 'Recently Added' },
  { value: 'title', label: 'Title' },
  { value: 'author', label: 'Author' },
] satisfies { value: SortField; label: string }[];

export function getLibrarySortField(field: SortField) {
  switch (field) {
    case 'lastOpenedAt': return 'custom';
    case 'progress': return 'importedAt';
    default: return field;
  }
}

export function getSortDirectionLabel(field: SortField, direction: SortDirection) {
  return field === 'custom'
    ? direction === 'asc' ? 'Reverse Custom Order' : 'Use Custom Order'
    : `Sort ${direction === 'asc' ? 'Descending' : 'Ascending'}`;
}
