import type { Book, BookShelf, SortDirection, SortField } from '../../types/book';
import { shelfEntryId } from './shelf-path';

export interface ShelfEntry {
  id: string;
  kind: 'shelf';
  shelf: BookShelf;
  count: number;
  covers: Book[];
}

export type LibraryEntry<T extends Book> = { id: string; kind: 'book'; book: T } | ShelfEntry;
export type ShelfEntriesById = ReadonlyMap<string, ShelfEntry>;

export function indexShelves<T extends Book>(books: readonly T[], shelves: readonly BookShelf[]) {
  const booksById = new Map(books.map((book) => [book.id, book]));
  const byBook = new Map<string, BookShelf>();
  const byId = new Map<string, ShelfEntry>();
  for (const shelf of shelves) {
    const entry: ShelfEntry = { id: shelfEntryId(shelf.id), kind: 'shelf', shelf, count: 0, covers: [] };
    for (const id of shelf.bookIds) {
      const book = booksById.get(id);
      if (!book || byBook.has(id)) continue;
      byBook.set(id, shelf);
      entry.count++;
      if (!book.archived && entry.covers.length < 4) entry.covers.push(book);
    }
    byId.set(shelf.id, entry);
  }
  return { booksById, byBook, byId };
}

export function sortLibraryEntries<T extends Book>(entries: LibraryEntry<T>[], field: SortField, direction: SortDirection, order: readonly string[]) {
  const ranks = field === 'custom' ? new Map(order.map((id, index) => [id, index])) : new Map<string, number>();
  const date = (entry: LibraryEntry<T>) => entry.kind === 'book' ? entry.book.importedAt : entry.shelf.createdAt;
  const title = (entry: LibraryEntry<T>) => entry.kind === 'book' ? entry.book.title : entry.shelf.name;
  const author = (entry: LibraryEntry<T>) => entry.kind === 'book' ? entry.book.author || '' : '';
  return entries.sort((left, right) => {
    let delta: number;
    switch (field) {
      case 'custom':
        delta = (ranks.get(left.id) ?? ranks.size) - (ranks.get(right.id) ?? ranks.size) || date(right) - date(left);
        break;
      case 'title': delta = title(left).localeCompare(title(right)); break;
      case 'author': delta = author(left).localeCompare(author(right)) || title(left).localeCompare(title(right)); break;
      default: delta = date(left) - date(right);
    }
    return delta ? (direction === 'asc' ? delta : -delta) : left.id.localeCompare(right.id);
  });
}

export function mergeLibraryOrder(previous: readonly string[], shown: readonly string[]) {
  const visible = new Set(shown);
  const order = visible.values();
  return [...new Set([...previous, ...shown])].map((id) => visible.has(id) ? order.next().value! : id);
}

export function groupRootOrder(
  previousOrder: readonly string[],
  visibleOrder: readonly string[],
  sortField: SortField,
  targetEntryId: string,
  draggedEntryId: string,
  newShelfId: string,
): string[] {
  const base = sortField === 'custom'
    ? mergeLibraryOrder(previousOrder, visibleOrder)
    : [...new Set([...previousOrder, ...visibleOrder])];
  const shelfId = shelfEntryId(newShelfId);
  const next: string[] = [];
  let inserted = false;
  for (const id of base) {
    if (id === draggedEntryId) continue;
    if (id === targetEntryId) {
      next.push(shelfId);
      inserted = true;
    } else {
      next.push(id);
    }
  }
  if (!inserted) next.push(shelfId);
  return next;
}

export function removeFromRootOrder(previousOrder: readonly string[], draggedEntryId: string): string[] {
  return previousOrder.filter((id) => id !== draggedEntryId);
}
