/**
 * IndexedDB storage abstraction for WebXReader.
 * Provides a typed interface over the library IndexedDB and separate browser-local preferences.
 */

import { normalizeReaderTypography } from '../security/reader-typography';
import type { TermsAcceptance } from '../../app/legal';
import { appendSeriesBooks, BOOK_COMPLETION_THRESHOLD, normalizeSeries, reorderSeriesVolumes } from '../../features/series/series';
import { bookEntryId } from '../../features/library/shelf-path';
import {
  getNextUntitledShelfName,
  normalizeShelfLabel,
  normalizeShelfName,
  validateShelfRecord,
} from './shelf-record';
import type {
  Book,
  BookSeries,
  BookShelf,
  BookContent,
  ReadingProgress,
  Bookmark,
  Annotation,
  UserSettings,
  BookSettings,
  BackupData,
  BackupBookContent,
} from '../../types/book';
import { BACKUP_LIMITS } from './backup-limits';
import { getStoredBookCover } from '../../assets/covers/default-book-cover';
import { normalizeSafeUserSettings } from './preferences-validation';
import { isPlainObject, readOwn } from './record-validation';
import { BROWSER_QUOTA_ERROR, isStorageQuotaError, libraryLimitError, normalizeStorageLimit } from './storage-limits';
import { publishOrdinaryBookDeletion } from './ordinary-book-deletion';

const DB_NAME = 'webxreader';
const DB_VERSION = 4;
const SETTINGS_STORAGE_KEY = 'webxreader.preferences.v1';
const TERMS_ACCEPTANCE_ID = 'terms-acceptance';

function readLocalUserSettings(): UserSettings | undefined {
  try {
    const serialized = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!serialized) return undefined;
    const stored = JSON.parse(serialized) as unknown;
    return stored && typeof stored === 'object' ? normalizeSafeUserSettings(stored) : undefined;
  } catch {
    return undefined;
  }
}

/** Store names */
const STORES = {
  books: 'books',
  bookContent: 'bookContent',
  progress: 'progress',
  bookmarks: 'bookmarks',
  annotations: 'annotations',
  settings: 'settings',
  bookSettings: 'bookSettings',
  covers: 'covers',
  series: 'series',
  shelves: 'shelves',
} as const;

type StoreName = (typeof STORES)[keyof typeof STORES];

/**
 * Opens the IndexedDB database with schema migrations.
 */
function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onerror = () => {
      reject(new Error(`Failed to open database: ${request.error?.message}`));
    };

    request.onblocked = () => {
      console.warn('Database open blocked: waiting for other connections to close');
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
      };
      resolve(db);
    };

    request.onupgradeneeded = (event) => {
      const db = request.result;
      const oldVersion = event.oldVersion;

      if (oldVersion < 1) {
        // Version 1: Initial schema
        const bookStore = db.createObjectStore(STORES.books, { keyPath: 'id' });
        bookStore.createIndex('title', 'title', { unique: false });
        bookStore.createIndex('author', 'author', { unique: false });
        bookStore.createIndex('contentHash', 'contentHash', { unique: false });
        bookStore.createIndex('importedAt', 'importedAt', { unique: false });
        bookStore.createIndex('lastOpenedAt', 'lastOpenedAt', { unique: false });
        bookStore.createIndex('readingStatus', 'readingStatus', { unique: false });
        bookStore.createIndex('favorite', 'favorite', { unique: false });
        bookStore.createIndex('archived', 'archived', { unique: false });

        db.createObjectStore(STORES.bookContent, { keyPath: 'bookId' });

        db.createObjectStore(STORES.progress, { keyPath: 'bookId' });

        const bookmarkStore = db.createObjectStore(STORES.bookmarks, { keyPath: 'id' });
        bookmarkStore.createIndex('bookId', 'bookId', { unique: false });

        const annotationStore = db.createObjectStore(STORES.annotations, { keyPath: 'id' });
        annotationStore.createIndex('bookId', 'bookId', { unique: false });

        db.createObjectStore(STORES.settings, { keyPath: 'id' });

        db.createObjectStore(STORES.bookSettings, { keyPath: 'bookId' });

        db.createObjectStore(STORES.covers, { keyPath: 'bookId' });
      }
      if (oldVersion < 2) {
        db.createObjectStore(STORES.series, { keyPath: 'id' })
          .createIndex('bookId', 'bookIds', { multiEntry: true, unique: true });
      }
      if (oldVersion < 3) {
        request.transaction!.objectStore(STORES.books).createIndex('fileSize', 'fileSize');
      }
      if (oldVersion < 4) {
        db.createObjectStore(STORES.shelves, { keyPath: 'id' })
          .createIndex('bookId', 'bookIds', { multiEntry: true, unique: true });
      }
    };
  });
}

/** Cached database instance */
let dbInstance: IDBDatabase | null = null;
let dbPromise: Promise<IDBDatabase> | null = null;

/**
 * Gets or creates the database instance.
 */
async function getDb(): Promise<IDBDatabase> {
  if (dbInstance) {
    return dbInstance;
  }
  if (!dbPromise) {
    dbPromise = openDatabase()
      .then((db) => {
        dbInstance = db;
        dbInstance.onclose = () => {
          dbInstance = null;
          dbPromise = null;
        };
        return db;
      })
      .catch((err) => {
        dbPromise = null;
        throw err;
      });
  }
  return dbPromise;
}

/**
 * Generic helper to perform a single-store transaction.
 */
async function withTransaction<T>(
  storeName: StoreName,
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await getDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    let result: T;
    const request = operation(store);
    
    request.onsuccess = () => {
      result = request.result;
      if (mode === 'readonly') {
        resolve(result);
      }
    };
    tx.oncomplete = () => {
      if (mode !== 'readonly') {
        resolve(result);
      }
    };
    request.onerror = () => reject(new Error(`Transaction failed: ${request.error?.message}`));
    tx.onerror = () => reject(new Error(`Transaction error: ${tx.error?.message}`));
    tx.onabort = () => reject(new Error(`Transaction aborted: ${tx.error?.message}`));
  });
}

/**
 * Helper to get all records from a store, optionally filtered by index.
 */
async function getAllFromStore<T>(
  storeName: StoreName,
  indexName?: string,
  query?: IDBValidKey | IDBKeyRange
): Promise<T[]> {
  const db = await getDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const target = indexName ? store.index(indexName) : store;
    const request = target.getAll(query);

    request.onsuccess = () => resolve(request.result as T[]);
    request.onerror = () => reject(new Error(`Failed to get records: ${request.error?.message}`));
  });
}

// ============================================================
// Book Operations
// ============================================================

export async function getBook(id: string): Promise<Book | undefined> {
  return withTransaction<Book | undefined>(STORES.books, 'readonly', (store) => store.get(id));
}

export async function listBooks(): Promise<Book[]> {
  return getAllFromStore<Book>(STORES.books);
}

/** Read index keys so calculating usage never loads book metadata, covers or contents. */
function sumLibraryFileSizes(store: IDBObjectStore, onTotal: (bytes: number) => void) {
  const request = store.index('fileSize').openKeyCursor();
  let total = 0;
  request.onsuccess = () => {
    const cursor = request.result;
    if (cursor) {
      total += normalizeStorageLimit(cursor.key) ?? 0;
      cursor.continue();
    } else {
      onTotal(total);
    }
  };
  return request;
}

export async function getLibraryFileSize(): Promise<number> {
  const db = await getDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORES.books, 'readonly');
    const request = sumLibraryFileSizes(tx.objectStore(STORES.books), resolve);
    request.onerror = () => reject(request.error ?? new Error('Could not calculate the library file size.'));
  });
}

/** Check the cap inside the same write transaction so concurrent imports share it. */
function writeWithinLibraryLimit(tx: IDBTransaction, incoming: number, limit: number | null, write: () => void) {
  let failure: unknown;
  const commit = () => {
    try {
      write();
    } catch (error) {
      failure = error;
      tx.abort();
    }
  };
  if (limit === null || incoming === 0) {
    commit();
  } else {
    sumLibraryFileSizes(tx.objectStore(STORES.books), (used) => {
      if (incoming <= limit - used) {
        commit();
      } else {
        failure = libraryLimitError(limit, used, incoming);
        tx.abort();
      }
    });
  }
  return () => failure ?? tx.error ?? new Error('The library write was rolled back.');
}

export async function addBook(book: Book): Promise<void> {
  await withTransaction(STORES.books, 'readwrite', (store) => store.add(book));
}

export async function updateBook(book: Book): Promise<void> {
  await writeForExistingBook(book.id, [], {
    update(current, tx) {
      if (sameBookIdentity(current, book)) tx.objectStore(STORES.books).put(book);
    },
  });
}

function sameBookIdentity(current: Book, expected: Book): boolean {
  return current.contentHash === expected.contentHash && current.importedAt === expected.importedAt
    && current.sourceFormat === expected.sourceFormat;
}

async function writeForExistingBook(bookId: string, stores: Exclude<StoreName, typeof STORES.books>[],
  operation: { write: (tx: IDBTransaction) => void } | { update: (book: Book, tx: IDBTransaction) => void },
): Promise<void> {
  const db = await getDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORES.books, ...stores], 'readwrite');
    const books = tx.objectStore(STORES.books);
    if ('update' in operation) {
      const request = books.get(bookId);
      request.onsuccess = () => {
        const book = request.result as Book | undefined;
        if (book) operation.update(book, tx);
      };
    } else {
      // Child writes only need existence. Avoid cloning a parent's cover and TOC on each save.
      const request = books.getKey(bookId);
      request.onsuccess = () => {
        if (request.result !== undefined) operation.write(tx);
      };
    }
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Could not save library data.'));
  });
}

export type BookFlagChanges = Partial<Pick<Book, 'favorite' | 'archived' | 'readingStatus' | 'updatedAt'>>;

/**
 * Change library flags on the stored record. Library list items carry
 * display-validated covers and derived progress, so they must not be written
 * back wholesale: a cover the display policy hides would be erased.
 */
export async function patchBook(bookId: string, changes: BookFlagChanges): Promise<void> {
  const patch: BookFlagChanges = {};
  for (const key of ['favorite', 'archived', 'readingStatus', 'updatedAt'] as const) {
    if (Object.hasOwn(changes, key)) Object.assign(patch, { [key]: changes[key] });
  }
  await withTransaction<Book | undefined>(STORES.books, 'readwrite', (store) => {
    const request = store.get(bookId);
    request.addEventListener('success', () => {
      const book = request.result as Book | undefined;
      if (book) store.put({ ...book, ...patch });
    }, { once: true });
    return request;
  });
}

/** Record a successful open without creating a reading-progress record. */
export async function markBookOpened(bookId: string): Promise<void> {
  const openedAt = Date.now();
  await withTransaction<Book | undefined>(STORES.books, 'readwrite', (store) => {
    const request = store.get(bookId);
    request.addEventListener('success', () => {
      const book = request.result as Book | undefined;
      if (book && (book.lastOpenedAt ?? 0) < openedAt) store.put({ ...book, lastOpenedAt: openedAt });
    }, { once: true });
    return request;
  });
}

/**
 * The library edits display copies of covers (for example a sanitized copy of
 * an older SVG). When an unchanged display copy is saved, keep the stored value.
 */
function storedOriginal<T extends string | null | undefined>(incoming: T, ...stored: (string | null | undefined)[]): T | string {
  if (typeof incoming !== 'string') return incoming;
  for (const value of stored) {
    if (typeof value === 'string' && value !== incoming && getStoredBookCover(value) === incoming) return value;
  }
  return incoming;
}

/** Persist edited book metadata and its cover together so cleared covers do not reappear. */
export async function updateBookAndCover(book: Book, coverData?: string): Promise<void> {
  const db = await getDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORES.books, STORES.covers], 'readwrite');
    const books = tx.objectStore(STORES.books);
    const covers = tx.objectStore(STORES.covers);
    const request = books.get(book.id);
    const coverRequest = covers.get(book.id);
    coverRequest.onsuccess = () => {
      const latest = request.result as Book | undefined;
      if (!latest) { tx.abort(); return; }
      const storedCover = (coverRequest.result as { data?: string } | undefined)?.data;
      books.put({ ...latest,
        title: book.title, author: book.author, description: book.description,
        coverImage: storedOriginal(book.coverImage, latest.coverImage, storedCover),
        originalCoverImage: storedOriginal(book.originalCoverImage, latest.originalCoverImage),
        userTags: book.userTags, updatedAt: Date.now(),
      });
      const data = storedOriginal(coverData, storedCover, latest.coverImage);
      if (data) {
        covers.put({ bookId: book.id, data });
      } else {
        covers.delete(book.id);
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(new Error(`Failed to save book details: ${tx.error?.message ?? 'transaction failed'}`));
    tx.onabort = () => reject(new Error(`Book details were not saved: ${tx.error?.message ?? 'transaction aborted'}`));
  });
}

/** Record a cover scan for an older EPUB while preserving later edits and legacy cover records. */
export async function saveRecoveredEpubCover(bookId: string, coverImage?: string): Promise<void> {
  const db = await getDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORES.books, STORES.covers], 'readwrite');
    const books = tx.objectStore(STORES.books);
    const covers = tx.objectStore(STORES.covers);
    const bookRequest = books.get(bookId);
    const coverRequest = covers.get(bookId);
    coverRequest.onsuccess = () => {
      const book = bookRequest.result as Book | undefined;
      if (book?.sourceFormat !== 'epub' || book.coverImage || book.originalCoverImage !== undefined || coverRequest.result?.data) return;
      if (coverImage) {
        books.put({ ...book, coverImage });
        covers.put({ bookId, data: coverImage });
      } else {
        books.put({ ...book, originalCoverImage: null });
      }
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Could not save recovered EPUB cover.'));
  });
}

/** Persist a book, its content, and optional cover in one transaction. */
export async function saveBookBundle(
  book: Book,
  content: StoredBookContent,
  coverData?: string,
  libraryLimit: number | null = null,
  shelfId?: string,
): Promise<void> {
  const db = await getDb();
  const storeNames: StoreName[] = coverData
    ? [STORES.books, STORES.bookContent, STORES.covers]
    : [STORES.books, STORES.bookContent];
  if (shelfId) storeNames.push(STORES.shelves);

  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeNames, 'readwrite');
    let missingShelf = false;
    const getError = writeWithinLibraryLimit(tx, book.fileSize, libraryLimit, () => {
      tx.objectStore(STORES.books).add(book);
      tx.objectStore(STORES.bookContent).add(stampContent(content));
      if (coverData) tx.objectStore(STORES.covers).put({ bookId: book.id, data: coverData });
      if (shelfId) {
        const shelves = tx.objectStore(STORES.shelves);
        const request = shelves.get(shelfId);
        request.onsuccess = () => {
          const shelf = request.result as BookShelf | undefined;
          if (!shelf) {
            missingShelf = true;
            tx.abort();
          } else {
            shelves.put({ ...shelf, bookIds: [...shelf.bookIds, book.id] });
          }
        };
      }
    });
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(missingShelf ? new Error('This shelf is no longer available.') : getError());
  });
}

const BOOK_DELETION_STORES = [
  STORES.books, STORES.bookContent, STORES.progress, STORES.bookmarks, STORES.annotations,
  STORES.bookSettings, STORES.covers, STORES.series, STORES.shelves,
];

export interface LibraryTransferSnapshot {
  book?: Book;
  content?: TransferBookContent;
  progress?: ReadingProgress;
  bookmarks: Bookmark[];
  annotations: Annotation[];
  bookSettings?: BookSettings;
  cover?: { bookId: string; data: string };
  organized: boolean;
}

/** Read the same records deletion would affect, without normalizing or writing legacy content. */
function readTransferSnapshot(tx: IDBTransaction, id: string, onReady: (snapshot: LibraryTransferSnapshot) => void) {
  const requests = {
    book: tx.objectStore(STORES.books).get(id),
    content: tx.objectStore(STORES.bookContent).get(id),
    progress: tx.objectStore(STORES.progress).get(id),
    bookmarks: tx.objectStore(STORES.bookmarks).index('bookId').getAll(id),
    annotations: tx.objectStore(STORES.annotations).index('bookId').getAll(id),
    bookSettings: tx.objectStore(STORES.bookSettings).get(id),
    cover: tx.objectStore(STORES.covers).get(id),
  };
  const series = tx.objectStore(STORES.series).getAll() as IDBRequest<BookSeries[]>;
  const shelves = tx.objectStore(STORES.shelves).getAll() as IDBRequest<BookShelf[]>;
  shelves.onsuccess = () => {
    onReady({
      book: requests.book.result,
      content: requests.content.result,
      progress: requests.progress.result,
      bookmarks: requests.bookmarks.result,
      annotations: requests.annotations.result,
      bookSettings: requests.bookSettings.result,
      cover: requests.cover.result,
      organized: series.result.some((entry) => entry.bookIds.includes(id))
        || shelves.result.some((entry) => entry.bookIds.includes(id)),
    });
  };
}

export async function getLibraryTransferSnapshot(bookId: string, forMove: boolean, signal: AbortSignal): Promise<LibraryTransferSnapshot> {
  signal.throwIfAborted();
  const db = await getDb();
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(BOOK_DELETION_STORES, forMove ? 'readwrite' : 'readonly');
    let snapshot: LibraryTransferSnapshot;
    const abort = () => {
      try { tx.abort(); } catch { /* IndexedDB already completed. */ }
    };
    signal.addEventListener('abort', abort, { once: true });
    tx.oncomplete = () => {
      signal.removeEventListener('abort', abort);
      resolve(snapshot);
    };
    tx.onabort = () => {
      signal.removeEventListener('abort', abort);
      reject(signal.aborted ? signal.reason : tx.error ?? new Error('Could not read the ordinary book.'));
    };
    readTransferSnapshot(tx, bookId, (current) => {
      snapshot = current;
      if (forMove && current.book && !current.organized
        && current.content?.originalFile instanceof Blob && !current.content.storageRevision) {
        // Mark a legacy Blob snapshot atomically. Any replacement also replaces or removes this marker.
        snapshot.content = stampContent(current.content);
        tx.objectStore(STORES.bookContent).put(snapshot.content);
      }
    });
  });
}

function equalTransferRecords(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left instanceof ArrayBuffer && right instanceof ArrayBuffer) {
    if (left.byteLength !== right.byteLength) return false;
    const other = new Uint8Array(right);
    return new Uint8Array(left).every((value, index) => value === other[index]);
  }
  if (left instanceof Blob && right instanceof Blob) {
    // The enclosing content records also compare their write revisions.
    return left.size === right.size && left.type === right.type;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => equalTransferRecords(value, right[index]));
  }
  if (!isPlainObject(left) || !isPlainObject(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length
    && keys.every((key) => Object.hasOwn(right, key) && equalTransferRecords(left[key], right[key]));
}

/** Guard deletion and its ordinary referential cleanup with one readwrite transaction. */
export async function deleteVerifiedLibraryOriginal(snapshot: LibraryTransferSnapshot, signal: AbortSignal) {
  if (!snapshot.book || snapshot.organized
    || (snapshot.content?.originalFile instanceof Blob && !snapshot.content.storageRevision)) return 'changed';
  return deleteLibraryBooks([snapshot.book.id], { snapshot, signal });
}

export async function deleteBooks(ids: string[]): Promise<void> {
  await deleteLibraryBooks(ids);
}

async function deleteLibraryBooks(ids: string[], guard?: { snapshot: LibraryTransferSnapshot; signal: AbortSignal }): Promise<'deleted' | 'changed' | 'missing'> {
  if (ids.length === 0) return 'missing';
  guard?.signal.throwIfAborted();
  const db = await getDb();
  guard?.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(BOOK_DELETION_STORES, 'readwrite');
    let result: 'deleted' | 'changed' | 'missing' = 'changed';
    const abort = () => {
      try { tx.abort(); } catch { /* IndexedDB already committed or aborted. */ }
    };
    guard?.signal.addEventListener('abort', abort, { once: true });
    tx.oncomplete = () => {
      guard?.signal.removeEventListener('abort', abort);
      if (result === 'deleted') publishOrdinaryBookDeletion(ids);
      resolve(result);
    };
    tx.onabort = () => {
      guard?.signal.removeEventListener('abort', abort);
      if (guard?.signal.aborted) reject(guard.signal.reason);
      else reject(new Error(`Failed to delete books: ${tx.error?.message ?? 'transaction aborted'}`));
    };
    if (guard) {
      readTransferSnapshot(tx, ids[0], (current) => {
        if (!current.book) result = 'missing';
        else if (!guard.signal.aborted && !current.organized && equalTransferRecords(guard.snapshot, current)) {
          queueBookDeletion(tx, ids);
          result = 'deleted';
        }
      });
    } else {
      queueBookDeletion(tx, ids);
      result = 'deleted';
    }
  });
}

function queueBookDeletion(tx: IDBTransaction, ids: string[]) {
  const bookmarkStore = tx.objectStore(STORES.bookmarks);
  const bookmarkIndex = bookmarkStore.index('bookId');
  const annotationStore = tx.objectStore(STORES.annotations);
  const annotationIndex = annotationStore.index('bookId');
  const deletedIds = new Set(ids);
  const shelfRequest = tx.objectStore(STORES.shelves).openCursor();
  shelfRequest.onsuccess = () => {
    const cursor = shelfRequest.result;
    if (!cursor) return;
    const shelf = cursor.value as BookShelf;
    const bookIds = shelf.bookIds.filter((id) => !deletedIds.has(id));
    if (bookIds.length !== shelf.bookIds.length) cursor.update({ ...shelf, bookIds });
    cursor.continue();
  };
  const seriesRequest = tx.objectStore(STORES.series).openCursor();
  seriesRequest.onsuccess = () => {
    const cursor = seriesRequest.result;
    if (!cursor) return;
    const series = cursor.value as BookSeries;
    const bookIds = series.bookIds.filter((bookId) => !deletedIds.has(bookId));
    if (bookIds.length !== series.bookIds.length) cursor.update(normalizeSeries({ ...series, bookIds }));
    cursor.continue();
  };

  for (const id of ids) {
    tx.objectStore(STORES.books).delete(id);
    tx.objectStore(STORES.bookContent).delete(id);
    tx.objectStore(STORES.progress).delete(id);
    tx.objectStore(STORES.bookSettings).delete(id);
    tx.objectStore(STORES.covers).delete(id);

    // Delete all bookmarks for this book
    const bookmarkCursor = bookmarkIndex.openCursor(IDBKeyRange.only(id));
    bookmarkCursor.onsuccess = (e) => {
      const cursor = (e.target as IDBRequest<IDBCursorWithValue>).result;
      if (cursor) {
        cursor.delete();
        cursor.continue();
      }
    };

    // Delete all annotations for this book
    const annotationCursor = annotationIndex.openCursor(IDBKeyRange.only(id));
    annotationCursor.onsuccess = (e) => {
      const cursor = (e.target as IDBRequest<IDBCursorWithValue>).result;
      if (cursor) {
        cursor.delete();
        cursor.continue();
      }
    };
  }
}

export async function deleteBook(id: string): Promise<void> {
  return deleteBooks([id]);
}

export function listShelves(): Promise<BookShelf[]> {
  return getAllFromStore<BookShelf>(STORES.shelves);
}

type NewShelfTarget = {
  create: (existingShelves: readonly BookShelf[]) => BookShelf;
};

function writeShelfMembership(
  target: NewShelfTarget | string,
  bookIds: readonly string[],
  approvedMoves: ReadonlyMap<string, string>,
  requireAllBooks = false,
) {
  return getDb().then((db) => new Promise<BookShelf>((resolve, reject) => {
    const tx = db.transaction([STORES.books, STORES.shelves], 'readwrite');
    const store = tx.objectStore(STORES.shelves);
    const books = tx.objectStore(STORES.books).getAllKeys();
    const request = store.getAll();
    let saved: BookShelf;
    let reason = '';
    request.onsuccess = () => {
      const shelves = request.result as BookShelf[];
      const destination = typeof target === 'string' ? shelves.find(({ id }) => id === target) : target.create(shelves);
      if (!destination) {
        reason = 'This shelf is no longer available.';
        tx.abort();
        return;
      }
      const available = new Set(books.result);
      if (requireAllBooks && bookIds.some((id) => !available.has(id))) {
        reason = 'One or more selected books are no longer available.';
        tx.abort();
        return;
      }
      const incoming = new Set(bookIds.filter((id) => available.has(id)));
      for (const shelf of shelves) {
        if (shelf.id === destination.id) continue;
        const keep = shelf.bookIds.filter((id) => !incoming.has(id));
        if (keep.length === shelf.bookIds.length) continue;
        if (shelf.bookIds.some((id) => incoming.has(id) && approvedMoves.get(id) !== shelf.id)) {
          reason = 'Shelf membership changed. Close the dialog and review the current locations before moving books.';
          tx.abort();
          return;
        }
        store.put({ ...shelf, bookIds: keep });
      }
      const members = [...new Set([...destination.bookIds, ...incoming])];
      saved = { ...destination, bookIds: members };
      if (typeof target !== 'string') store.add(saved);
      else if (members.length !== destination.bookIds.length) store.put(saved);
    };
    tx.oncomplete = () => resolve(saved);
    tx.onabort = () => reject(new Error(reason || tx.error?.message || 'Could not save shelf membership.'));
  }));
}

export async function createShelf(
  name: string,
  bookIds: readonly string[] = [],
  approvedMoves: ReadonlyMap<string, string> = new Map(),
  label?: string,
) {
  const trimmedName = typeof name === 'string' ? name.trim() : '';
  const explicitName = trimmedName ? normalizeShelfName(trimmedName) : undefined;
  const normalizedLabel = normalizeShelfLabel(label);
  return writeShelfMembership({
    create: (existingShelves) => ({
      id: crypto.randomUUID(),
      name: explicitName ?? getNextUntitledShelfName(existingShelves.map((shelf) => shelf.name)),
      ...(normalizedLabel !== undefined ? { label: normalizedLabel } : {}),
      createdAt: Date.now(),
      bookIds: [],
      sortField: 'custom',
      sortDirection: 'asc',
    }),
  }, bookIds, approvedMoves);
}

export async function groupBooksIntoShelf(targetBookId: string, draggedBookId: string): Promise<BookShelf> {
  if (!targetBookId || !draggedBookId || targetBookId === draggedBookId) {
    throw new Error('Select two different books to group into a shelf.');
  }
  return writeShelfMembership({
    create: (existingShelves) => ({
      id: crypto.randomUUID(),
      name: getNextUntitledShelfName(existingShelves.map((shelf) => shelf.name)),
      createdAt: Date.now(),
      bookIds: [],
      sortField: 'custom',
      sortDirection: 'asc',
    }),
  }, [targetBookId, draggedBookId], new Map(), true);
}

export async function addBookToShelfFromRoot(shelfId: string, bookId: string): Promise<BookShelf> {
  if (!shelfId || !bookId) {
    throw new Error('Select a book and destination shelf.');
  }
  return writeShelfMembership(shelfId, [bookId], new Map(), true);
}

export function moveBooksToShelf(shelfId: string, bookIds: readonly string[], approvedMoves: ReadonlyMap<string, string> = new Map()) {
  return writeShelfMembership(shelfId, bookIds, approvedMoves);
}

async function changeShelf(id: string, change: (shelf: BookShelf) => BookShelf) {
  const db = await getDb();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORES.shelves, 'readwrite');
    const store = tx.objectStore(STORES.shelves);
    const request = store.get(id);
    let failure: unknown;
    request.onsuccess = () => {
      try {
        const shelf = request.result as BookShelf | undefined;
        if (!shelf) throw new Error('This shelf is no longer available.');
        const next = change(shelf);
        if (next !== shelf) store.put(next);
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(failure ?? tx.error ?? new Error('Could not update the shelf.'));
  });
}

export function editShelf(id: string, name: string, label?: string) {
  return changeShelf(id, (shelf) => {
    const trimmedName = typeof name === 'string' ? name.trim() : '';
    if (!trimmedName) throw new Error('Enter a valid shelf name.');
    // Preserve an unchanged existing name even if it predates the 100-character limit.
    const nextName = trimmedName === shelf.name ? shelf.name : normalizeShelfName(trimmedName);
    const nextLabel = normalizeShelfLabel(label);
    if (nextName === shelf.name && nextLabel === shelf.label) return shelf;
    const updated: BookShelf = { ...shelf, name: nextName };
    if (nextLabel !== undefined) updated.label = nextLabel;
    else delete updated.label;
    return updated;
  });
}

export function renameShelf(id: string, name: string) {
  return changeShelf(id, (shelf) => {
    const normalized = normalizeShelfName(name);
    return shelf.name === normalized ? shelf : { ...shelf, name: normalized };
  });
}

export function sortShelf(id: string, field: BookShelf['sortField'], direction: BookShelf['sortDirection']) {
  return changeShelf(id, (shelf) => shelf.sortField === field && shelf.sortDirection === direction
    ? shelf : { ...shelf, sortField: field, sortDirection: direction });
}

export function reorderShelf(id: string, order: readonly string[]) {
  return changeShelf(id, (shelf) => {
    const members = new Set(shelf.bookIds);
    const visible = new Set(order.filter((bookId) => members.has(bookId)));
    const reordered = visible.values();
    const bookIds = shelf.bookIds.map((bookId) => visible.has(bookId) ? reordered.next().value! : bookId);
    return { ...shelf, bookIds, sortField: 'custom' };
  });
}

export function removeBooksFromShelf(id: string, bookIds: readonly string[]) {
  const removed = new Set(bookIds);
  return changeShelf(id, (shelf) => {
    const keep = shelf.bookIds.filter((bookId) => !removed.has(bookId));
    return keep.length === shelf.bookIds.length ? shelf : { ...shelf, bookIds: keep };
  });
}

export async function removeBooksFromShelfIfPresent(id: string, bookIds: readonly string[]): Promise<'reverted' | 'absent'> {
  const removed = new Set(bookIds);
  const db = await getDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORES.shelves, 'readwrite');
    const store = tx.objectStore(STORES.shelves);
    const request = store.get(id);
    let status: 'reverted' | 'absent' = 'absent';
    let failure: unknown;
    request.onsuccess = () => {
      try {
        const shelf = request.result as BookShelf | undefined;
        if (!shelf) {
          status = 'absent';
          return;
        }
        const keep = shelf.bookIds.filter((bookId) => !removed.has(bookId));
        if (keep.length !== shelf.bookIds.length) store.put({ ...shelf, bookIds: keep });
        status = 'reverted';
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
    tx.oncomplete = () => resolve(status);
    tx.onabort = () => reject(failure ?? tx.error ?? new Error('Could not update the shelf.'));
  });
}

export async function revertCreatedShelf(
  created: Pick<BookShelf, 'id' | 'name' | 'label' | 'bookIds'>,
): Promise<'reverted' | 'absent' | 'changed'> {
  const db = await getDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORES.shelves, 'readwrite');
    const store = tx.objectStore(STORES.shelves);
    const request = store.get(created.id);
    let status: 'reverted' | 'absent' | 'changed' = 'absent';
    let failure: unknown;
    request.onsuccess = () => {
      try {
        const shelf = request.result as BookShelf | undefined;
        if (!shelf) {
          status = 'absent';
          return;
        }
        const unchanged = shelf.name === created.name
          && shelf.label === created.label
          && shelf.bookIds.length === created.bookIds.length
          && shelf.bookIds.every((id, index) => id === created.bookIds[index]);
        if (!unchanged) {
          status = 'changed';
          return;
        }
        store.delete(created.id);
        status = 'reverted';
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
    tx.oncomplete = () => resolve(status);
    tx.onabort = () => reject(failure ?? tx.error ?? new Error('Could not undo the shelf.'));
  });
}

export async function dissolveShelf(id: string) {
  await withTransaction(STORES.shelves, 'readwrite', (store) => store.delete(id));
}

export async function findBookByHash(contentHash: string): Promise<Book | undefined> {
  const books = await getAllFromStore<Book>(STORES.books, 'contentHash', contentHash);
  return books[0];
}

// ============================================================
// Book Content Operations
// ============================================================

type StoredBookContent = Omit<BookContent, 'originalFile'> & { originalFile?: Blob | ArrayBuffer };
type TransferBookContent = StoredBookContent & { storageRevision?: string };

function stampContent(content: TransferBookContent): TransferBookContent {
  const { storageRevision: _previousRevision, ...payload } = content;
  return content.originalFile instanceof Blob ? { ...payload, storageRevision: crypto.randomUUID() } : payload;
}

export async function getStoredBookContent(bookId: string): Promise<StoredBookContent | undefined> {
  const content = await withTransaction<TransferBookContent | undefined>(STORES.bookContent, 'readonly', (store) => store.get(bookId));
  if (content && content.originalFile && content.format === 'mht') {
    delete content.originalFile;
    void writeForExistingBook(bookId, [STORES.bookContent], {
      update(book, tx) {
        if (book.sourceFormat !== 'mht') return;
        const store = tx.objectStore(STORES.bookContent);
        const request = store.get(bookId);
        request.onsuccess = () => {
          const current = request.result as TransferBookContent | undefined;
          if (current?.format === 'mht' && current.originalFile) {
            delete current.originalFile;
            store.put(stampContent(current));
          }
        };
      },
    }).catch(() => {});
  }
  if (!content) return undefined;
  const { storageRevision: _revision, ...payload } = content;
  return payload;
}

export async function getBookContent(bookId: string): Promise<BookContent | undefined> {
  const content = await getStoredBookContent(bookId);
  if (!content) return undefined;
  const { originalFile } = content;
  return { ...content, originalFile: originalFile instanceof Blob ? await originalFile.arrayBuffer() : originalFile };
}

export async function hasBookContent(bookId: string): Promise<boolean> {
  const key = await withTransaction<IDBValidKey | undefined>(STORES.bookContent, 'readonly', (store) => store.getKey(bookId));
  return key !== undefined;
}

export async function saveBookContent(content: BookContent): Promise<void> {
  await writeForExistingBook(content.bookId, [STORES.bookContent], {
    update(book, tx) {
      if (book.sourceFormat === content.format) tx.objectStore(STORES.bookContent).put(stampContent(content));
    },
  });
}

/** A delayed reader migration may update only the content and TOC it actually loaded. */
export async function saveMhtmlChapterMigration(
  expectedBook: Book, expectedContent: BookContent, chapters: NonNullable<BookContent['chapters']>,
  tableOfContents: Book['tableOfContents'],
): Promise<void> {
  await writeForExistingBook(expectedBook.id, [STORES.bookContent], {
    update(book, tx) {
      if (!sameBookIdentity(book, expectedBook) || book.sourceFormat !== 'mht'
        || !equalTransferRecords(book.tableOfContents, expectedBook.tableOfContents)) return;
      const store = tx.objectStore(STORES.bookContent);
      const request = store.get(book.id);
      request.onsuccess = () => {
        const current = request.result as TransferBookContent | undefined;
        if (current?.format !== 'mht' || current.rawText !== expectedContent.rawText
          || !equalTransferRecords(current.chapters, expectedContent.chapters)) return;
        const { originalFile: _originalFile, ...content } = current;
        store.put(stampContent({ ...content, chapters }));
        tx.objectStore(STORES.books).put({ ...book, tableOfContents, totalChapters: chapters.length });
      };
    },
  });
}

// ============================================================
// Cover Operations
// ============================================================

export async function getCover(bookId: string): Promise<{ bookId: string; data: string } | undefined> {
  return withTransaction(STORES.covers, 'readonly', (store) => store.get(bookId));
}

export async function saveCover(bookId: string, data: string): Promise<void> {
  await writeForExistingBook(bookId, [STORES.covers], { write: (tx) => tx.objectStore(STORES.covers).put({ bookId, data }) });
}

// ============================================================
// Reading Progress Operations
// ============================================================

export async function getProgress(bookId: string): Promise<ReadingProgress | undefined> {
  return withTransaction<ReadingProgress | undefined>(STORES.progress, 'readonly', (store) => store.get(bookId));
}

export async function saveProgress(progress: ReadingProgress): Promise<void> {
  const db = await getDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORES.books, STORES.progress], 'readwrite');
    const books = tx.objectStore(STORES.books);
    const request = books.get(progress.bookId);
    request.onsuccess = () => {
      const book = request.result as Book | undefined;
      if (!book) return;
      tx.objectStore(STORES.progress).put(progress);
      const readingStatus = progress.overallProgress >= BOOK_COMPLETION_THRESHOLD ? 'completed'
        : progress.overallProgress > 0 ? 'reading' : book.readingStatus;
      const now = Date.now();
      if (readingStatus !== book.readingStatus || now - (book.lastOpenedAt ?? 0) > 30_000) {
        books.put({ ...book, readingStatus, lastOpenedAt: now, updatedAt: now });
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(new Error(`Failed to save progress: ${tx.error?.message ?? 'transaction failed'}`));
    tx.onabort = () => reject(new Error(`Failed to save progress: ${tx.error?.message ?? 'transaction aborted'}`));
  });
}

export async function listProgress(): Promise<ReadingProgress[]> {
  return getAllFromStore<ReadingProgress>(STORES.progress);
}

export async function listSeries(): Promise<BookSeries[]> {
  return getAllFromStore<BookSeries>(STORES.series);
}

export async function getSeriesForBook(bookId: string): Promise<BookSeries | undefined> {
  return withTransaction(STORES.series, 'readonly', (store) => store.index('bookId').get(bookId));
}

export async function saveSeries(input: BookSeries): Promise<BookSeries> {
  return writeSeries({ series: normalizeSeries(input) });
}

export async function addBooksToSeries(seriesId: string, bookIds: readonly string[]): Promise<BookSeries> {
  return writeSeries({ seriesId, bookIds, kind: 'append' });
}

export async function reorderBooksInSeries(seriesId: string, bookIds: readonly string[]): Promise<BookSeries> {
  return writeSeries({ seriesId, bookIds, kind: 'reorder' });
}

async function writeSeries(change: { series: BookSeries } | { seriesId: string; bookIds: readonly string[]; kind: 'append' | 'reorder' }): Promise<BookSeries> {
  const db = await getDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORES.books, STORES.series], 'readwrite');
    const store = tx.objectStore(STORES.series);
    const request = tx.objectStore(STORES.books).getAllKeys();
    let message = 'Could not save the series.';
    let saved: BookSeries;
    const abort = (reason: string) => {
      message = reason;
      tx.abort();
    };
    const write = (series: BookSeries) => {
      saved = series;
      const put = store.put(series);
      put.onerror = () => {
        if (put.error?.name === 'ConstraintError') message = 'A selected book already belongs to another series.';
      };
    };
    request.onsuccess = () => {
      const availableIds = new Set(request.result);
      const bookIds = 'series' in change ? change.series.bookIds : change.bookIds;
      if (bookIds.some((bookId) => !availableIds.has(bookId))) {
        abort('A selected book has been deleted. Refresh the page and try again.');
        return;
      }
      if ('series' in change) {
        write(change.series);
        return;
      }
      // Read and update in one transaction so additions and metadata edits cannot be lost.
      const current = store.get(change.seriesId);
      current.onsuccess = () => {
        if (!current.result) {
          abort('This series has been deleted. Choose another series.');
          return;
        }
        try {
          const update = change.kind === 'reorder' ? reorderSeriesVolumes : appendSeriesBooks;
          write(update(current.result, bookIds));
        } catch (error) {
          abort(error instanceof Error ? error.message : message);
        }
      };
    };
    tx.oncomplete = () => resolve(saved);
    tx.onabort = () => reject(new Error(message));
  });
}

export async function deleteSeries(id: string): Promise<void> {
  await deleteSeriesBatch([id]);
}

export async function deleteSeriesBatch(ids: readonly string[]): Promise<void> {
  const db = await getDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORES.series, 'readwrite');
    const store = tx.objectStore(STORES.series);
    for (const id of ids) store.delete(id);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Could not delete the selected series.'));
  });
}

// ============================================================
// Bookmark Operations
// ============================================================

export async function listBookmarks(bookId: string): Promise<Bookmark[]> {
  return getAllFromStore<Bookmark>(STORES.bookmarks, 'bookId', bookId);
}

export async function saveBookmark(bookmark: Bookmark): Promise<void> {
  await writeForExistingBook(bookmark.bookId, [STORES.bookmarks], { write: (tx) => tx.objectStore(STORES.bookmarks).put(bookmark) });
}

export async function deleteBookmark(id: string): Promise<void> {
  await withTransaction(STORES.bookmarks, 'readwrite', (store) => store.delete(id));
}

// ============================================================
// Annotation Operations
// ============================================================

export async function listAnnotations(bookId: string): Promise<Annotation[]> {
  return getAllFromStore<Annotation>(STORES.annotations, 'bookId', bookId);
}

export async function saveAnnotation(annotation: Annotation): Promise<void> {
  await writeForExistingBook(annotation.bookId, [STORES.annotations], { write: (tx) => tx.objectStore(STORES.annotations).put(annotation) });
}

export async function deleteAnnotation(id: string): Promise<void> {
  await withTransaction(STORES.annotations, 'readwrite', (store) => store.delete(id));
}

// ============================================================
// General preferences (localStorage, with legacy IndexedDB migration/fallback)
// ============================================================

export async function getSettings({ migrateLegacy = true } = {}): Promise<UserSettings | undefined> {
  const localSettings = readLocalUserSettings();
  if (localSettings) return localSettings;

  const legacySettings = await withTransaction<UserSettings | undefined>(
    STORES.settings,
    'readonly',
    (store) => store.get('global')
  );

  // A preference may have been saved while the legacy IndexedDB read was pending.
  const newerLocalSettings = readLocalUserSettings();
  if (newerLocalSettings) return newerLocalSettings;
  if (!legacySettings) return undefined;

  const migratedSettings = normalizeSafeUserSettings(legacySettings);
  if (!migrateLegacy) return migratedSettings;
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(migratedSettings));
    await withTransaction(STORES.settings, 'readwrite', (store) => store.delete('global'));
  } catch {
    // Keep the legacy record if migration cannot be completed.
  }
  return migratedSettings;
}

export async function saveSettings(settings: UserSettings): Promise<void> {
  const preferences = normalizeSafeUserSettings(settings);
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(preferences));
  } catch {
    // Preserve preferences in IndexedDB if localStorage is unavailable.
    await withTransaction(STORES.settings, 'readwrite', (store) => store.put(preferences));
    // An older localStorage value takes precedence over the fallback on reads.
    // Report failure if it remains visible after the fallback write.
    const local = readLocalUserSettings();
    if (local && JSON.stringify(local) !== JSON.stringify(preferences)) {
      throw new Error('Stored preferences could not be replaced.');
    }
  }
}

/** Keep acknowledgment local to this browser, outside settings exports and preference resets. */
export async function getTermsAcceptance(): Promise<TermsAcceptance | undefined> {
  const record = await withTransaction<{ value: TermsAcceptance } | undefined>(
    STORES.settings, 'readonly', (store) => store.get(TERMS_ACCEPTANCE_ID),
  );
  return record?.value;
}

export async function saveTermsAcceptance(value: TermsAcceptance): Promise<void> {
  await withTransaction(STORES.settings, 'readwrite', (store) => store.put({ id: TERMS_ACCEPTANCE_ID, value }));
}

export async function clearSettings(): Promise<void> {
  try {
    localStorage.removeItem(SETTINGS_STORAGE_KEY);
  } catch {
    // ignore
  }
  await withTransaction(STORES.settings, 'readwrite', (store) => store.clear());
}

export async function getBookSettings(bookId: string): Promise<BookSettings | undefined> {
  const settings = await withTransaction<BookSettings | undefined>(STORES.bookSettings, 'readonly', (store) => store.get(bookId));
  return settings && normalizeReaderTypography(settings);
}

export async function saveBookSettings(settings: BookSettings): Promise<void> {
  await writeForExistingBook(settings.bookId, [STORES.bookSettings], {
    write: (tx) => tx.objectStore(STORES.bookSettings).put(normalizeReaderTypography(settings)),
  });
}

// ============================================================
// Backup & Export Operations
// ============================================================

function estimateContentBytes(content: BackupBookContent): number {
  let total = content.originalFileBase64 ? Math.ceil(content.originalFileBase64.length * 3 / 4) : 0;
  total += content.rawText?.length ?? 0;
  const stack = [...(content.chapters ?? [])];
  while (stack.length) {
    const chapter = stack.pop()!;
    total += chapter.content?.length ?? 0;
    if (chapter.children) stack.push(...chapter.children);
    if (!Number.isSafeInteger(total) || total > BACKUP_LIMITS.maxDecodedBytes) break;
  }
  return total;
}

function hasUsableContent(content: {
  originalFileBase64?: string;
  originalFile?: ArrayBuffer | Blob;
  rawText?: string;
  chapters?: BookContent['chapters'];
} | undefined): boolean {
  return Boolean(content && (
    content.originalFileBase64 ||
    (content.originalFile instanceof Blob ? content.originalFile.size > 0 : (content.originalFile?.byteLength ?? 0) > 0) ||
    content.rawText !== undefined || (content.chapters?.length ?? 0) > 0
  ));
}

type BackupValidation = typeof import('./backup-validation');

function validateExportChild(validation: BackupValidation, key: string, value: unknown): void {
  const valid = key === 'progress' ? validation.validateRestoredProgress(value)
    : key === 'bookmarks' ? validation.validateRestoredBookmark(value)
      : key === 'annotations' ? validation.validateRestoredAnnotation(value)
        : key === 'bookSettings' ? validation.validateRestoredBookSettings(value)
          : key === 'shelves' ? validateShelfRecord(value, BACKUP_LIMITS.maxBooks) : true;
  if (!valid) throw new Error('Stored reading data cannot be backed up safely.');
}

function classifyExport(validation: BackupValidation, backup: BackupData): void {
  const tocState = { count: 0, maxTotal: BACKUP_LIMITS.maxTotalChapters };
  const omitted: string[] = [];
  backup.books = backup.books.map((stored) => {
    const { book, omitted: tocOmitted } = validation.fitExportTableOfContents(stored, tocState);
    if (!validation.validateRestoredBook(book, tocState)) throw new Error('Stored book metadata cannot be backed up safely.');
    if (tocOmitted) omitted.push(stored.id);
    return book as Book;
  });
  if (omitted.length) backup.omittedTableOfContents = omitted;
  for (const shelf of backup.shelves ?? []) validateExportChild(validation, 'shelves', shelf);
  const chapterState = { count: 0, maxTotal: BACKUP_LIMITS.maxTotalChapters };
  for (const content of backup.contents ?? []) validation.validateExportContentStructure(content, chapterState);
  for (const [key, records] of [
    ['progress', backup.progress], ['bookmarks', backup.bookmarks],
    ['annotations', backup.annotations], ['bookSettings', backup.bookSettings],
  ] as const) for (const record of records) validateExportChild(validation, key, record);
  const contents = new Map(backup.contents?.map((content) => [content.bookId, content]));
  backup.contentMode = backup.books.some(({ id }) => !hasUsableContent(contents.get(id))) ? 'partial' : 'complete';
  const decoded = backup.contents?.reduce((sum, content) => sum + estimateContentBytes(content), 0) ?? 0;
  if (!Number.isSafeInteger(decoded) || decoded > BACKUP_LIMITS.maxDecodedBytes) {
    throw new Error('Backup content exceeds the 100 MB limit.');
  }
}

async function listUsableContentIds(db: IDBDatabase): Promise<Set<string>> {
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORES.bookContent, 'readonly').objectStore(STORES.bookContent).openCursor();
    const ids = new Set<string>();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) { resolve(ids); return; }
      if (hasUsableContent(cursor.value as StoredBookContent)) ids.add((cursor.value as StoredBookContent).bookId);
      cursor.continue();
    };
    request.onerror = () => reject(request.error);
  });
}

export async function backupExportMissingContentCount(): Promise<number> {
  const [db, books] = await Promise.all([getDb(), listBooks()]);
  const usable = await listUsableContentIds(db);
  return books.filter(({ id }) => !usable.has(id)).length;
}

export async function exportBackup(): Promise<BackupData> {
  const [db, settings, validation] = await Promise.all([getDb(), getSettings(), import('./backup-validation')]);
  const books = await listBooks();
  if (books.length > BACKUP_LIMITS.maxBooks) throw new Error('Backup contains too many books.');
  
  return new Promise((resolve, reject) => {
    const tx = db.transaction(
      [STORES.books, STORES.bookContent, STORES.progress, STORES.bookmarks, STORES.annotations, STORES.bookSettings, STORES.series, STORES.shelves],
      'readonly'
    );

    const results: Partial<BackupData> = {
      version: 2,
      exportedAt: Date.now(),
      appVersion: '1.0.0',
      settings,
    };

    const requests = [
      { store: STORES.books, key: 'books' as const },
      { store: STORES.progress, key: 'progress' as const },
      { store: STORES.bookmarks, key: 'bookmarks' as const },
      { store: STORES.annotations, key: 'annotations' as const },
      { store: STORES.bookSettings, key: 'bookSettings' as const },
      { store: STORES.series, key: 'series' as const },
      { store: STORES.shelves, key: 'shelves' as const },
    ];

    let completed = 0;
    const total = requests.length + 1; // content
    const complete = () => {
      completed++;
      if (completed === total) {
        try {
          const backup = results as BackupData;
          validation.assertBackupRecordCounts(backup);
          classifyExport(validation, backup);
          validation.assertBackupJsonSize(JSON.stringify(backup));
          resolve(backup);
        } catch (error) { reject(error); }
      }
    };

    for (const { store, key } of requests) {
      const request = tx.objectStore(store).getAll();
      request.onsuccess = () => {
        (results as Record<string, unknown>)[key] = request.result;
        complete();
      };
      request.onerror = () => reject(new Error(`Backup export failed: ${request.error?.message ?? 'read failed'}`));
    }

    const contentReq = tx.objectStore(STORES.bookContent).getAll();
    contentReq.onsuccess = () => {
      try {
        results.contents = (contentReq.result as StoredBookContent[]).map(serializeBookContent);
        complete();
      } catch (error) {
        reject(error);
      }
    }
    contentReq.onerror = () => reject(new Error(`Backup export failed: ${contentReq.error?.message ?? 'content read failed'}`));

    tx.onerror = () => reject(new Error(`Backup export failed: ${tx.error?.message ?? 'transaction failed'}`));
  });
}

/** Serialize one IndexedDB record at a time, preserving the version 2 JSON format. */
export interface BackupExportReport {
  /** Books exported without their table of contents because it exceeded backup limits. */
  omittedTableOfContents: string[];
}

export async function exportBackupStream(
  mode: 'full' | 'metadata-only' = 'full',
  report: BackupExportReport = { omittedTableOfContents: [] },
): Promise<ReadableStream<Uint8Array>> {
  const [db, settings, books, validation] = await Promise.all([
    getDb(), getSettings(), listBooks(), import('./backup-validation'),
  ]);
  if (books.length > BACKUP_LIMITS.maxBooks) throw new Error('Backup contains too many books.');
  const contentIds = mode === 'full' ? await listUsableContentIds(db) : new Set<string>();
  const contentMode = mode === 'metadata-only' ? 'metadata-only'
    : books.some(({ id }) => !contentIds.has(id)) ? 'partial' : 'complete';
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const stores = [
        [STORES.books, 'books'], [STORES.progress, 'progress'],
        [STORES.bookmarks, 'bookmarks'], [STORES.annotations, 'annotations'],
        [STORES.bookSettings, 'bookSettings'], [STORES.bookContent, 'contents'], [STORES.series, 'series'], [STORES.shelves, 'shelves'],
      ] as const;
      const tx = db.transaction(stores.map(([name]) => name), 'readonly');
      let emittedBytes = 0;
      let decodedBytes = 0;
      const tocState = { count: 0, maxTotal: BACKUP_LIMITS.maxTotalChapters };
      const chapterState = { count: 0, maxTotal: BACKUP_LIMITS.maxTotalChapters };
      const counts: Record<string, number> = {};
      const countLimits: Record<string, number> = {
        books: BACKUP_LIMITS.maxBooks, progress: BACKUP_LIMITS.maxProgress,
        bookmarks: BACKUP_LIMITS.maxBookmarks, annotations: BACKUP_LIMITS.maxAnnotations,
        bookSettings: BACKUP_LIMITS.maxBookSettings, contents: BACKUP_LIMITS.maxContents,
        series: BACKUP_LIMITS.maxSeries,
        shelves: BACKUP_LIMITS.maxShelves,
      };
      let failed = false;
      const emit = (value: string) => {
        const bytes = encoder.encode(value);
        emittedBytes += bytes.byteLength;
        if (emittedBytes > BACKUP_LIMITS.maxJsonBytes) throw new Error('Backup exceeds the 100 MB JSON limit. Export books individually.');
        controller.enqueue(bytes);
      };
      try {
        emit(`{"version":2,"contentMode":"${contentMode}","exportedAt":${Date.now()},"appVersion":"1.0.0","settings":${JSON.stringify(settings ?? null)},`);
      } catch (error) {
        controller.error(error);
        tx.abort();
        return;
      }
      const fail = (error: unknown) => {
        if (failed) return;
        failed = true;
        controller.error(error);
      };
      const readStore = (index: number) => {
        if (index === stores.length) {
          // Reported in the file too, so a restore can be checked against it.
          emit(`,"omittedTableOfContents":${JSON.stringify(report.omittedTableOfContents)}}`);
          return;
        }
        const [storeName, key] = stores[index];
        if (key === 'contents' && mode === 'metadata-only') {
          emit(`${index ? ',' : ''}"contents":[]`);
          readStore(index + 1);
          return;
        }
        emit(`${index ? ',' : ''}"${key}":[`);
        let first = true;
        const request = tx.objectStore(storeName).openCursor();
        request.onsuccess = () => {
          try {
            const cursor = request.result;
            if (!cursor) {
              emit(']');
              readStore(index + 1);
              return;
            }
            let value = key === 'contents' ? serializeBookContent(cursor.value as StoredBookContent) : cursor.value;
            if (key === 'books') {
              const fitted = validation.fitExportTableOfContents(value, tocState);
              value = fitted.book;
              if (!validation.validateRestoredBook(value, tocState)) {
                throw new Error('Stored book metadata cannot be backed up safely.');
              }
              if (fitted.omitted) report.omittedTableOfContents.push((cursor.value as Book).id);
            }
            validateExportChild(validation, key, value);
            counts[key] = (counts[key] ?? 0) + 1;
            if (counts[key] > countLimits[key]) throw new Error('Backup contains too many records.');
            if (key === 'contents') {
              validation.validateExportContentStructure(value, chapterState);
              decodedBytes += estimateContentBytes(value as BackupBookContent);
              if (decodedBytes > BACKUP_LIMITS.maxDecodedBytes) throw new Error('Backup content exceeds the 100 MB limit.');
            }
            emit(`${first ? '' : ','}${JSON.stringify(value)}`);
            first = false;
            cursor.continue();
          } catch (error) {
            fail(error);
            tx.abort();
          }
        };
        request.onerror = () => fail(request.error ?? new Error('Backup read failed.'));
      };
      readStore(0);
      tx.oncomplete = () => { if (!failed) controller.close(); };
      tx.onerror = () => fail(tx.error ?? new Error('Backup export failed.'));
      tx.onabort = () => fail(tx.error ?? new Error('Backup export was cancelled.'));
    },
  });
}

function toBase64(data: ArrayBuffer): string {
  const bytes = new Uint8Array(data);
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function serializeBookContent(content: StoredBookContent): BackupBookContent {
  if (content.originalFile instanceof Blob) {
    throw new Error('Library exceeds the 100 MB JSON backup limit. Export books individually.');
  }
  // Base64 alone needs four encoded bytes per three source bytes. Reject before
  // creating the binary string and base64 representation.
  if (content.originalFile && Math.ceil(content.originalFile.byteLength / 3) * 4 > BACKUP_LIMITS.maxJsonBytes) {
    throw new Error('Document cannot fit in a 100 MB JSON backup. Export it individually.');
  }
  return {
    bookId: content.bookId,
    format: content.format,
    rawText: content.rawText,
    chapters: content.chapters,
    originalFileBase64: content.originalFile ? toBase64(content.originalFile) : undefined,
  };
}

export interface BackupRestoreResult {
  booksRestored: number;
  bookmarksRestored: number;
  annotationsRestored: number;
  seriesRestored: number;
  shelvesRestored: number;
  duplicateBooks: number;
  missingContent: number;
  metadataOnlyBooks: number;
  duplicateRecords: number;
  conflictingRecords: number;
  orphanedRecords: number;
  invalidRecords: number;
  invalidOptionalMetadata: number;
  preferencesRestored: boolean;
  preferencesFailed: boolean;
  errors: string[];
}

export async function restoreBackup(backup: BackupData): Promise<BackupRestoreResult> {
  const {
    assertBackupJsonSize, validateAndSanitizeBookContents, validateBackupEnvelope,
    validateRestoredAnnotation, validateRestoredBook, validateRestoredBookSettings, validateRestoredBookmark,
    validateRestoredProgress,
  } = await import('./backup-validation');
  assertBackupJsonSize(JSON.stringify(backup));
  const validBackup = validateBackupEnvelope(backup);
  const normalizedSettings = validBackup.settings ? normalizeSafeUserSettings(validBackup.settings) : undefined;

  const errors: string[] = [];
  const result: BackupRestoreResult = {
    booksRestored: 0, bookmarksRestored: 0, annotationsRestored: 0, seriesRestored: 0, shelvesRestored: 0,
    duplicateBooks: 0, missingContent: 0, metadataOnlyBooks: 0, duplicateRecords: 0, conflictingRecords: 0, orphanedRecords: 0,
    invalidRecords: 0, invalidOptionalMetadata: 0,
    preferencesRestored: false, preferencesFailed: false, errors,
  };
  const existingBooks = await listBooks();
  const existingIds = new Set(existingBooks.map((book) => book.id));
  const existingHashes = new Map(
    existingBooks
      .filter((book) => Boolean(book.contentHash))
      .map((book) => [book.contentHash, book.id]),
  );
  const bookIdRemap = new Map<string, string>();
  const booksToRestore: Book[] = [];
  const bookFormatsById = new Map<string, Book['sourceFormat']>();
  const tocCountState = { count: 0, maxTotal: BACKUP_LIMITS.maxTotalChapters };

  for (const candidate of validBackup.books) {
    const normalized = validateRestoredBook(candidate, tocCountState);
    if (!normalized) {
      result.invalidRecords++;
      errors.push('Skipped an invalid book record');
      continue;
    }
    if (isPlainObject(candidate) && (
      (readOwn(candidate, 'coverImage') && !normalized.coverImage) ||
      (readOwn(candidate, 'originalCoverImage') && !normalized.originalCoverImage)
    )) result.invalidOptionalMetadata++;
    if (existingIds.has(normalized.id)) {
      result.duplicateBooks++;
      errors.push(`Book "${normalized.title}" already exists, skipped`);
      continue;
    }
    const matchingId = normalized.contentHash ? existingHashes.get(normalized.contentHash) : undefined;
    if (matchingId) {
      result.duplicateBooks++;
      bookIdRemap.set(normalized.id, matchingId);
      errors.push(`Book "${normalized.title}" has matching content already in the library, skipped`);
      continue;
    }
    booksToRestore.push(normalized);
    existingIds.add(normalized.id);
    if (normalized.contentHash) existingHashes.set(normalized.contentHash, normalized.id);
    bookFormatsById.set(normalized.id, normalized.sourceFormat);
  }

  const restorableIds = new Set(booksToRestore.map((book) => book.id));
  const { sanitizeBookChapter } = await import('../parsing/sanitize-reader-html');
  const contentRecords = validateAndSanitizeBookContents(
    validBackup.contents,
    sanitizeBookChapter,
    bookFormatsById,
  );

  for (const book of booksToRestore) {
    const content = contentRecords.get(book.id);
    if (!hasUsableContent(content)) {
      if (validBackup.contentMode === 'metadata-only') result.metadataOnlyBooks++;
      else {
        result.missingContent++;
        errors.push(`Backup does not contain content for "${book.title}"`);
      }
    }
  }

  let incoming = 0;
  for (const book of booksToRestore) {
    const content = contentRecords.get(book.id);
    // Reading-data-only restores do not consume the source document's bytes.
    // Keep the original size in the backup file, but do not charge absent bytes
    // against this device's library storage limit.
    book.fileSize = validBackup.contentMode === 'metadata-only' && !hasUsableContent(content)
      ? 0
      : Math.max(normalizeStorageLimit(book.fileSize) ?? 0, content?.originalFile?.byteLength ?? 0);
    incoming += book.fileSize;
  }

  const progressRecords: ReadingProgress[] = [];
  const seenProgressBookIds = new Set<string>();
  for (const candidate of validBackup.progress) {
    const progress = validateRestoredProgress(candidate);
    if (!progress) {
      result.invalidRecords++;
      errors.push('Skipped an invalid progress record');
      continue;
    }
    if (!restorableIds.has(progress.bookId) || seenProgressBookIds.has(progress.bookId)) { result.orphanedRecords++; continue; }
    seenProgressBookIds.add(progress.bookId);
    progressRecords.push(progress);
  }

  const bookmarkRecords: Bookmark[] = [];
  const seenBookmarkIds = new Map<string, Bookmark>();
  for (const candidate of validBackup.bookmarks) {
    const bookmark = validateRestoredBookmark(candidate);
    if (!bookmark) {
      result.invalidRecords++;
      errors.push('Skipped an invalid bookmark record');
      continue;
    }
    if (!restorableIds.has(bookmark.bookId)) { result.orphanedRecords++; continue; }
    const priorBookmark = seenBookmarkIds.get(bookmark.id);
    if (priorBookmark) {
      if (JSON.stringify(priorBookmark) === JSON.stringify(bookmark)) result.duplicateRecords++;
      else result.conflictingRecords++;
      continue;
    }
    seenBookmarkIds.set(bookmark.id, bookmark);
    bookmarkRecords.push(bookmark);
  }

  const annotationRecords: Annotation[] = [];
  const seenAnnotationIds = new Map<string, Annotation>();
  for (const candidate of validBackup.annotations) {
    const annotation = validateRestoredAnnotation(candidate);
    if (!annotation) {
      result.invalidRecords++;
      errors.push('Skipped an invalid annotation record');
      continue;
    }
    if (!restorableIds.has(annotation.bookId)) { result.orphanedRecords++; continue; }
    const priorAnnotation = seenAnnotationIds.get(annotation.id);
    if (priorAnnotation) {
      if (JSON.stringify(priorAnnotation) === JSON.stringify(annotation)) result.duplicateRecords++;
      else result.conflictingRecords++;
      continue;
    }
    seenAnnotationIds.set(annotation.id, annotation);
    annotationRecords.push(annotation);
  }

  const bookSettingsRecords: BookSettings[] = [];
  const seenBookSettingsIds = new Set<string>();
  for (const candidate of validBackup.bookSettings) {
    const bookSetting = validateRestoredBookSettings(candidate);
    if (!bookSetting) {
      result.invalidRecords++;
      errors.push('Skipped an invalid book settings record');
      continue;
    }
    if (!restorableIds.has(bookSetting.bookId) || seenBookSettingsIds.has(bookSetting.bookId)) { result.orphanedRecords++; continue; }
    seenBookSettingsIds.add(bookSetting.bookId);
    bookSettingsRecords.push(bookSetting);
  }

  const [db, currentSettings] = await Promise.all([getDb(), getSettings()]);

  return new Promise((resolve, reject) => {
    const tx = db.transaction(
      [
        STORES.books,
        STORES.bookContent,
        STORES.progress,
        STORES.bookmarks,
        STORES.annotations,
        STORES.bookSettings,
        STORES.series,
        STORES.shelves,
      ],
      'readwrite',
    );

    const limit = normalizeStorageLimit(currentSettings?.librarySizeLimitBytes);
    const getError = writeWithinLibraryLimit(tx, incoming, limit, () => {
      for (const book of booksToRestore) {
        tx.objectStore(STORES.books).add(book);
        const content = contentRecords.get(book.id);
        if (content) {
          tx.objectStore(STORES.bookContent).put(stampContent(content));
        }
      }

      for (const progress of progressRecords) {
        tx.objectStore(STORES.progress).put(progress);
      }
      for (const bookmark of bookmarkRecords) {
        addNonConflictingRecord(tx.objectStore(STORES.bookmarks), bookmark, result, 'bookmark');
      }
      for (const annotation of annotationRecords) {
        addNonConflictingRecord(tx.objectStore(STORES.annotations), annotation, result, 'annotation');
      }
      for (const bookSetting of bookSettingsRecords) {
        tx.objectStore(STORES.bookSettings).put(bookSetting);
      }
      if (validBackup.series?.length) restoreSeriesRecords(tx, validBackup.series, bookIdRemap, result);
      if (validBackup.shelves?.length) restoreShelfRecords(tx, validBackup.shelves, bookIdRemap, result);
    });
    tx.oncomplete = () => {
      result.booksRestored = booksToRestore.length;
      if (normalizedSettings) {
        if (normalizedSettings.customBookOrder) {
          normalizedSettings.customBookOrder = [...new Set(normalizedSettings.customBookOrder.map((id) => bookIdRemap.get(id) ?? id))];
        }
        if (normalizedSettings.customLibraryOrder) {
          normalizedSettings.customLibraryOrder = [...new Set(normalizedSettings.customLibraryOrder.map((key) => {
            const remapped = key.startsWith('book:') && bookIdRemap.get(key.slice(5));
            return remapped ? bookEntryId(remapped) : key;
          }))];
        }
        saveSettings(normalizedSettings)
          .then(() => { result.preferencesRestored = true; resolve(result); })
          .catch(() => {
            result.preferencesFailed = true;
            errors.push('Library restored, but preferences could not be saved.');
            resolve(result);
          });
        return;
      }
      resolve(result);
    };
    tx.onabort = () => {
      const error = getError();
      reject(isStorageQuotaError(error) ? new Error(BROWSER_QUOTA_ERROR) : error);
    };
  });
}

function addNonConflictingRecord(
  store: IDBObjectStore,
  record: Bookmark | Annotation,
  result: BackupRestoreResult,
  kind: 'bookmark' | 'annotation',
): void {
  const request = store.get(record.id);
  request.onsuccess = () => {
    if (request.result !== undefined) {
      // Existing records always win. Even an identical record needs no write.
      if (JSON.stringify(request.result) !== JSON.stringify(record)) {
        result.conflictingRecords++;
        result.errors.push(`Skipped conflicting ${kind} identifier.`);
      } else result.duplicateRecords++;
      return;
    }
    store.add(record);
    if (kind === 'bookmark') result.bookmarksRestored++;
    else result.annotationsRestored++;
  };
}

function restoreShelfRecords(tx: IDBTransaction, candidates: BookShelf[], remap: Map<string, string>, result: BackupRestoreResult) {
  const store = tx.objectStore(STORES.shelves);
  const books = tx.objectStore(STORES.books).getAllKeys();
  const request = store.getAll();
  request.onsuccess = () => {
    const existing = request.result as BookShelf[];
    const ids = new Set(existing.map(({ id }) => id));
    const occupied = new Set(existing.flatMap(({ bookIds }) => bookIds));
    const available = new Set(books.result);
    for (const candidate of candidates) {
      const shelf = validateShelfRecord(candidate, BACKUP_LIMITS.maxBooks);
      if (!shelf) {
        result.invalidRecords++;
        result.errors.push('Skipped an invalid shelf record.');
        continue;
      }
      if (ids.has(shelf.id)) {
        result.conflictingRecords++;
        result.errors.push('Skipped a conflicting shelf identifier.');
        continue;
      }
      const bookIds: string[] = [];
      for (const originalId of shelf.bookIds) {
        const bookId = remap.get(originalId) ?? originalId;
        if (!available.has(bookId)) result.orphanedRecords++;
        else if (occupied.has(bookId)) result.conflictingRecords++;
        else {
          bookIds.push(bookId);
          occupied.add(bookId);
        }
      }
      store.add({ ...shelf, bookIds });
      ids.add(shelf.id);
      result.shelvesRestored++;
    }
  };
}

function restoreSeriesRecords(tx: IDBTransaction, candidates: BookSeries[], remap: Map<string, string>, result: BackupRestoreResult) {
  const store = tx.objectStore(STORES.series);
  const books = tx.objectStore(STORES.books).getAllKeys();
  const request = store.getAll();
  request.onsuccess = () => {
    const existing = request.result as BookSeries[];
    const ids = new Set(existing.map(({ id }) => id));
    const occupied = new Set(existing.flatMap(({ bookIds }) => bookIds));
    const available = new Set(books.result);
    for (const candidate of candidates) {
      let series: BookSeries;
      try {
        if (candidate?.bookIds?.length > BACKUP_LIMITS.maxBooks) throw new Error('Too many books.');
        series = normalizeSeries(candidate);
      } catch {
        result.invalidRecords++;
        result.errors.push('Skipped an invalid series record');
        continue;
      }
      if (ids.has(series.id)) { result.conflictingRecords++; result.errors.push('Skipped conflicting series identifier.'); continue; }
      const members = new Map<string, number | undefined>();
      for (const originalId of series.bookIds) {
        const bookId = remap.get(originalId) ?? originalId;
        if (available.has(bookId) && !occupied.has(bookId) && !members.has(bookId)) {
          members.set(bookId, series.volumeNumbers?.[originalId]);
        }
      }
      if (members.size !== series.bookIds.length) result.errors.push(`Skipped unavailable books in series "${series.title}"`);
      if (!members.size && series.bookIds.length) continue;
      const bookIds = [...members.keys()];
      const volumeNumbers = series.volumeNumbers
        ? Object.fromEntries([...members].filter(([, number]) => number !== undefined))
        : undefined;
      store.add({ ...series, bookIds, volumeNumbers });
      result.seriesRestored++;
      ids.add(series.id);
      for (const bookId of bookIds) occupied.add(bookId);
    }
  };
}

/**
 * Gets an estimate of storage usage.
 */
export async function getStorageEstimate(): Promise<{ usage: number; quota: number } | null> {
  try {
    const estimate = await navigator.storage?.estimate?.();
    const { usage, quota } = estimate ?? {};
    if (typeof usage === 'number' && Number.isFinite(usage) && usage >= 0 &&
        typeof quota === 'number' && Number.isFinite(quota) && quota > 0) return { usage, quota };
  } catch {
    // An estimate may be unavailable in private or restricted browser contexts.
  }
  return null;
}

export async function getStoragePersistence(): Promise<boolean | null> {
  try {
    return await navigator.storage?.persisted?.() ?? null;
  } catch {
    return null;
  }
}

/**
 * Requests persistent storage.
 */
export async function requestPersistentStorage(): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
    return navigator.storage.persist();
  }
  return false;
}

/** Clears library and reading data while preserving general site preferences. */
export async function clearDatabase(): Promise<void> {
  const db = await getDb();
  return new Promise((resolve, reject) => {
    const storeNames: StoreName[] = [
      STORES.books,
      STORES.bookContent,
      STORES.progress,
      STORES.bookmarks,
      STORES.annotations,
      STORES.bookSettings,
      STORES.covers,
      STORES.series,
      STORES.shelves,
    ].filter((name) => db.objectStoreNames.contains(name));
    const tx = db.transaction(storeNames, 'readwrite');
    for (const name of storeNames) {
      tx.objectStore(name).clear();
    }
    tx.oncomplete = () => {
      publishOrdinaryBookDeletion(null);
      resolve();
    };
    tx.onerror = () => reject(new Error(`Failed to clear database: ${tx.error?.message}`));
  });
}
