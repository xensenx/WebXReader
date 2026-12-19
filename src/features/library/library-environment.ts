import { addBookToShelfFromRoot, createShelf, dissolveShelf, editShelf, groupBooksIntoShelf,
  moveBooksToShelf, patchBook, removeBooksFromShelf, removeBooksFromShelfIfPresent, reorderShelf,
  revertCreatedShelf, sortShelf, updateBookAndCover } from '../../core/storage/database';
import { getLibraryViewState, saveLibraryViewState, updateLibraryScroll } from './library-state';
import type { useBooks } from '../../hooks/useBooks';
import type { useShelves } from '../../hooks/useShelves';
import type { UserSettings } from '../../types/book';

export const ordinaryLibraryOperations = {
  addBookToShelfFromRoot, createShelf, dissolveShelf, editShelf, groupBooksIntoShelf,
  moveBooksToShelf, patchBook, removeBooksFromShelf, removeBooksFromShelfIfPresent, reorderShelf,
  revertCreatedShelf, sortShelf, updateBookAndCover,
};
export const ordinaryLibraryViewState = { getLibraryViewState, saveLibraryViewState, updateLibraryScroll };
export type LibraryOperations = typeof ordinaryLibraryOperations;
export type LibraryViewStateAccess = typeof ordinaryLibraryViewState;

export interface PrivateLibraryEnvironment extends ReturnType<typeof useShelves> {
  library: ReturnType<typeof useBooks>;
  operations: LibraryOperations;
  settings: UserSettings;
  updateSettings: (partial: Partial<UserSettings>) => Promise<void>;
  viewState: LibraryViewStateAccess;
  shelfId?: string;
  openShelf: (id?: string) => void;
  librarySearch: string;
  setLibrarySearch: (query: string) => void;
  openBook: (id: string, orderedIds: string[]) => void;
  openImport: () => void;
  importFromLibrary: () => void;
  dropFiles: (files: File[]) => void;
  importBusy: boolean;
  onLockAndExit: () => void;
  signal: AbortSignal;
}
