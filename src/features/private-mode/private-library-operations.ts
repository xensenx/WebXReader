import type { VaultSession } from '../../core/private-storage/vault-session';
import type { PrivateMetadata } from '../../core/private-storage/document-manifest';
import { getNextUntitledShelfName, normalizeShelfLabel, normalizeShelfName, validateShelfRecord } from '../../core/storage/shelf-record';
import { normalizeSafeUserSettings } from '../../core/storage/preferences-validation';
import { isPlainObject } from '../../core/storage/record-validation';
import type { Book, BookShelf, UserSettings } from '../../types/book';
import type { LibraryOperations, LibraryViewStateAccess } from '../library/library-environment';
import { DEFAULT_LIBRARY_FILTERS } from '../library/library-filters';
import type { LibraryViewState } from '../library/library-state';
import { catalogCover, editableBookKeys } from './private-library';

export type PrivateOrganization = { shelves: BookShelf[]; settings: Partial<UserSettings> };
type Organization = PrivateOrganization;
const settingKeys = ['libraryLayout', 'libraryGridColumns', 'librarySortField', 'librarySortDirection',
  'customLibraryOrder', 'customBookOrder', 'sidebarExpanded', 'continueReadingRetracted'] as const;

function librarySettings(settings: Partial<UserSettings>): Partial<UserSettings> {
  return Object.fromEntries(settingKeys.filter((key) => Object.hasOwn(settings, key)).map((key) => [key, settings[key]]));
}

function organization(raw: PrivateMetadata, ids: readonly string[]): Organization {
  const available = new Set(ids);
  const assigned = new Set<string>();
  const shelves = (Array.isArray(raw.shelves) ? raw.shelves : []).map((value) => {
    const shelf = validateShelfRecord(value);
    if (!shelf) throw new Error('Invalid private shelf record.');
    shelf.bookIds = shelf.bookIds.filter((id) => {
      if (!available.has(id) || assigned.has(id)) return false;
      assigned.add(id);
      return true;
    });
    return shelf;
  });
  return { shelves, settings: librarySettings(normalizeSafeUserSettings(raw.settings)) };
}

export async function readPrivateOrganization(session: VaultSession, signal = session.signal) {
  const [raw, ids] = await Promise.all([session.readLibraryState(signal), session.listDocumentIds(signal)]);
  signal.throwIfAborted();
  return organization(raw, ids);
}

function metadata(value: object): PrivateMetadata {
  return JSON.parse(JSON.stringify(value)) as PrivateMetadata;
}

function changeOrganization<T>(session: VaultSession, change: (state: Organization, ids: readonly string[]) => T | Promise<T>) {
  return session.updateLibraryState(async (raw, ids) => {
    const state = organization(raw, ids);
    const result = await change(state, ids);
    return { data: metadata(state), result };
  });
}

export function updatePrivateLibrarySettings(session: VaultSession, partial: Partial<UserSettings>) {
  return changeOrganization(session, (state) => { Object.assign(state.settings, librarySettings(partial)); });
}

export function patchPrivateBook(session: VaultSession, id: string, patch: Omit<Partial<Book>, 'coverImage'> & { coverImage?: string | null }) {
  const changes = Object.fromEntries(editableBookKeys.filter((key) => Object.hasOwn(patch, key)).map((key) => [key, patch[key]]));
  return session.updateReaderState(id, (state) => ({ ...state, libraryBook: metadata({
    ...(isPlainObject(state.libraryBook) ? state.libraryBook : {}), ...changes,
  }) }));
}

export function createPrivateLibraryOperations(session: VaultSession): LibraryOperations {
  function changeShelf<T>(id: string, change: (shelf: BookShelf, state: Organization) => T) {
    return changeOrganization(session, (state) => {
      const shelf = state.shelves.find((item) => item.id === id);
      if (!shelf) throw new Error('This shelf is no longer available.');
      return change(shelf, state);
    });
  }

  function membership(target: string | { name: string; label?: string }, books: readonly string[], moves: ReadonlyMap<string, string> = new Map()) {
    return changeOrganization(session, (state, ids) => {
      if (books.some((id) => !ids.includes(id))) throw new Error('One or more selected books are no longer available.');
      let shelf = typeof target === 'string' ? state.shelves.find(({ id }) => id === target) : undefined;
      if (typeof target !== 'string') {
        const name = target.name.trim() ? normalizeShelfName(target.name) : getNextUntitledShelfName(state.shelves.map((item) => item.name));
        shelf = { id: crypto.randomUUID(), name, label: normalizeShelfLabel(target.label), createdAt: Date.now(), bookIds: [], sortField: 'custom', sortDirection: 'asc' };
        state.shelves.push(shelf);
      }
      if (!shelf) throw new Error('This shelf is no longer available.');
      const incoming = new Set(books);
      for (const other of state.shelves) {
        if (other.id === shelf.id) continue;
        if (other.bookIds.some((id) => incoming.has(id) && moves.get(id) !== other.id)) throw new Error('Shelf membership changed. Review current locations before moving books.');
        other.bookIds = other.bookIds.filter((id) => !incoming.has(id));
      }
      shelf.bookIds = [...new Set([...shelf.bookIds, ...books])];
      return shelf;
    });
  }

  return {
    createShelf: (name, ids = [], moves, label) => membership({ name, label }, ids, moves),
    groupBooksIntoShelf: (first, second) => {
      if (first === second) return Promise.reject(new Error('Select two different books.'));
      return membership({ name: '' }, [first, second]);
    },
    addBookToShelfFromRoot: (id, bookId) => membership(id, [bookId]),
    moveBooksToShelf: membership,
    editShelf: (id, name, label) => changeShelf(id, (shelf) => {
      shelf.name = normalizeShelfName(name);
      shelf.label = normalizeShelfLabel(label);
    }),
    sortShelf: (id, field, direction) => changeShelf(id, (shelf) => { shelf.sortField = field; shelf.sortDirection = direction; }),
    reorderShelf: (id, order) => changeShelf(id, (shelf) => {
      const visible = new Set(order.filter((bookId) => shelf.bookIds.includes(bookId)));
      const reordered = visible.values();
      shelf.bookIds = shelf.bookIds.map((bookId) => visible.has(bookId) ? reordered.next().value! : bookId);
      shelf.sortField = 'custom';
    }),
    removeBooksFromShelf: (id, ids) => changeShelf(id, (shelf) => { shelf.bookIds = shelf.bookIds.filter((bookId) => !ids.includes(bookId)); }),
    removeBooksFromShelfIfPresent: (id, ids) => changeOrganization(session, (state) => {
      const shelf = state.shelves.find((item) => item.id === id);
      if (!shelf) return 'absent';
      shelf.bookIds = shelf.bookIds.filter((bookId) => !ids.includes(bookId));
      return 'reverted';
    }),
    revertCreatedShelf: (created) => changeOrganization(session, (state) => {
      const shelf = state.shelves.find((item) => item.id === created.id);
      if (!shelf) return 'absent';
      if (shelf.name !== created.name || shelf.label !== created.label || JSON.stringify(shelf.bookIds) !== JSON.stringify(created.bookIds)) return 'changed';
      state.shelves = state.shelves.filter(({ id }) => id !== created.id);
      return 'reverted';
    }),
    dissolveShelf: (id) => changeOrganization(session, (state) => { state.shelves = state.shelves.filter((shelf) => shelf.id !== id); }),
    patchBook: (id, changes) => patchPrivateBook(session, id, changes),
    updateBookAndCover: async (book, cover) => patchPrivateBook(session, book.id, {
      title: book.title, author: book.author, description: book.description, userTags: book.userTags,
      updatedAt: book.updatedAt, coverImage: await catalogCover(cover) ?? null,
      originalCoverImage: await catalogCover(book.originalCoverImage) ?? null,
    }),
  };
}

export async function deletePrivateBooks(session: VaultSession, ids: string[]) {
  await changeOrganization(session, async (state) => {
    for (const id of ids) await session.deleteDocument(id);
    for (const shelf of state.shelves) shelf.bookIds = shelf.bookIds.filter((id) => !ids.includes(id));
    state.settings.customBookOrder = state.settings.customBookOrder?.filter((id) => !ids.includes(id));
    state.settings.customLibraryOrder = state.settings.customLibraryOrder?.filter((id) => !ids.some((bookId) => id === `book:${bookId}`));
  });
}

export function createPrivateViewState(signal: AbortSignal): LibraryViewStateAccess & { clear: () => void } {
  const states = new Map<string, LibraryViewState>();
  const getLibraryViewState = (shelfId = '') => states.get(shelfId) ?? {
    scrollY: 0, searchQuery: '', filters: DEFAULT_LIBRARY_FILTERS, filtersOpen: false, timestamp: Date.now(),
  };
  const saveLibraryViewState = (partial: Partial<LibraryViewState>, shelfId = '') => {
    if (!signal.aborted) states.set(shelfId, { ...getLibraryViewState(shelfId), ...partial, timestamp: Date.now() });
  };
  return { getLibraryViewState, saveLibraryViewState,
    updateLibraryScroll: (scrollY, shelfId) => saveLibraryViewState({ scrollY }, shelfId), clear: () => states.clear() };
}
