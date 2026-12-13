/**
 * Library View State Persistence
 *
 * Preserves the user's scroll position, active search query, filter,
 * and last-opened book across navigation, page refreshes, and all book formats.
 */

import { DEFAULT_LIBRARY_FILTERS, restoreLibraryFilters, type LibraryFilters } from './library-filters';

const STORAGE_KEY = 'webxreader_library_view_state';

export interface LibraryViewState {
  scrollY: number;
  lastOpenedBookId?: string | null;
  searchQuery: string;
  filters: LibraryFilters;
  filtersOpen: boolean;
  timestamp: number;
}

// In-memory cache for synchronous access during React component lifecycles
const inMemoryStates = new Map<string, LibraryViewState>();
const scopeKey = (shelfId?: string) => shelfId ? `${STORAGE_KEY}.${shelfId}` : STORAGE_KEY;

/**
 * Returns the current library view state from memory or sessionStorage.
 */
export function getLibraryViewState(shelfId?: string): LibraryViewState {
  const key = scopeKey(shelfId);
  const inMemoryState = inMemoryStates.get(key);
  if (inMemoryState) {
    return { ...inMemoryState };
  }

  try {
    const raw = typeof window !== 'undefined' ? window.sessionStorage?.getItem(key) : null;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const state: LibraryViewState = {
          scrollY: typeof parsed.scrollY === 'number' ? Math.max(0, parsed.scrollY) : 0,
          lastOpenedBookId: typeof parsed.lastOpenedBookId === 'string' ? parsed.lastOpenedBookId : null,
          searchQuery: typeof parsed.searchQuery === 'string' ? parsed.searchQuery : '',
          filters: restoreLibraryFilters(parsed.filters, parsed.filter),
          filtersOpen: parsed.filtersOpen === true,
          timestamp: typeof parsed.timestamp === 'number' ? parsed.timestamp : Date.now(),
        };
        inMemoryStates.set(key, state);
        return { ...state };
      }
    }
  } catch {
    // Ignore storage parse or quota errors
  }

  const state: LibraryViewState = {
    scrollY: 0,
    lastOpenedBookId: null,
    searchQuery: '',
    filters: DEFAULT_LIBRARY_FILTERS,
    filtersOpen: false,
    timestamp: Date.now(),
  };

  inMemoryStates.set(key, state);
  return { ...state };
}

/**
 * Saves updates to the library view state in both memory and sessionStorage.
 */
export function saveLibraryViewState(partial: Partial<LibraryViewState>, shelfId?: string): void {
  const key = scopeKey(shelfId);
  const current = getLibraryViewState(shelfId);
  const next: LibraryViewState = {
    ...current,
    ...partial,
    timestamp: Date.now(),
  };
  inMemoryStates.set(key, next);

  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.setItem(key, JSON.stringify(next));
    }
  } catch {
    // Ignore storage quota or access errors
  }
}

/**
 * Updates the recorded library scroll position.
 */
export function updateLibraryScroll(scrollY: number, shelfId?: string): void {
  const safeScroll = Math.max(0, Math.round(scrollY));
  saveLibraryViewState({ scrollY: safeScroll }, shelfId);
}

/**
 * Clears the persisted library view state (useful for tests or full resets).
 */
export function clearLibraryViewState(): void {
  inMemoryStates.clear();
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    const storage = window.sessionStorage;
    for (let i = storage.length - 1; i >= 0; i--) {
      const key = storage.key(i);
      if (key === STORAGE_KEY || key?.startsWith(`${STORAGE_KEY}.`)) storage.removeItem(key);
    }
  } catch {
    // Ignore
  }
}
