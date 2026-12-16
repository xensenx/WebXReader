// @vitest-environment node
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TINK_SEGMENT_SIZE } from '../core/crypto/tink-streaming';
import { openIndexedDbVault, PRIVATE_VAULT_DB_NAME, type IndexedDbVaultStorage } from '../core/private-storage/indexeddb-vault';
import { VaultSession } from '../core/private-storage/vault-session';
import type { StoredDocument, VaultExclusiveLock } from '../core/private-storage/vault-storage';
import {
  addBook, clearDatabase, getBook, getBookSettings, listAnnotations, listBookmarks, listBooks,
  saveAnnotation, saveBookContent, saveBookSettings, saveBookmark, saveCover, saveProgress, saveSeries,
} from '../core/storage/database';
import { importPrivateFile, transferLibraryBook } from '../features/private-mode/private-import';
import { loadPrivateCatalog } from '../features/private-mode/private-library';
import type { Book } from '../types/book';
import { CredentialWorker } from './private-vault-test-worker';

const BOOK: Book = {
  id: 'ordinary-id', title: 'Confidential ordinary title', author: 'Transferred author', description: '', language: 'en',
  publisher: '', publicationDate: '', identifiers: {}, sourceFormat: 'txt', originalFilename: 'ordinary-source.txt',
  fileSize: 4, contentHash: 'ordinary-digest', importedAt: 1, updatedAt: 1, userTags: ['my ordinary tags'],
  userRating: null, favorite: false, archived: false, readingStatus: 'reading', lastOpenedAt: 2,
  tableOfContents: [{ id: 'chapter', title: 'Per-book chapter', level: 0, order: 0 }], totalChapters: 1,
};
const COVER = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const ANSWERS = [{ questionId: 1, answer: 'one' }, { questionId: 3, answer: 'two' }, { questionId: 6, answer: 'three' }] as const;
const password = 'Private test password';
const request = () => new AbortController().signal;
const report = () => {};
const exclusiveLock: VaultExclusiveLock = async (_name, signal, run) => { signal.throwIfAborted(); return run(); };

let factory: IDBFactory;
let storage: IndexedDbVaultStorage;
let session: VaultSession;

beforeEach(async () => {
  await clearDatabase();
  // Browser FileReader bridge for the ordinary TXT parser in this Node suite.
  vi.stubGlobal('FileReader', class {
    result: ArrayBuffer | null = null;
    onload?: () => void;
    readAsArrayBuffer(file: Blob) {
      void file.arrayBuffer().then((buffer) => { this.result = buffer; this.onload?.(); });
    }
  });
  vi.stubGlobal('Worker', CredentialWorker);
  factory = new IDBFactory();
  storage = await openIndexedDbVault(factory);
  session = await VaultSession.initialize(storage, password, ANSWERS, { exclusiveLock });
}, 15000);

afterEach(() => {
  session?.lock();
  storage?.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function raw<T>(store: 'staging' | 'chunks' | 'documents', operation: (records: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = factory.open(PRIVATE_VAULT_DB_NAME);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(store, 'readwrite');
      const result = operation(tx.objectStore(store));
      tx.oncomplete = () => { db.close(); resolve(result.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

async function fullBody(id: string) {
  const bytes: Buffer[] = [];
  await session.readDocument(id, (chunk) => { bytes.push(Buffer.from(chunk)); });
  return Buffer.concat(bytes);
}

async function seedOrdinary(originalFile?: ArrayBuffer) {
  await addBook(BOOK);
  await saveBookContent({ bookId: BOOK.id, format: 'txt', rawText: 'Ordinary parsed full text', originalFile });
  await saveCover(BOOK.id, COVER);
  await saveProgress({ bookId: BOOK.id, chapterId: 'chapter', chapterProgress: 0.6, overallProgress: 0.6,
    scrollPosition: 12, pageIndex: 0, readingMode: 'scroll', lastUpdatedAt: 4 });
  await saveBookmark({ id: 'bookmark', bookId: BOOK.id, chapterId: 'chapter', position: 0.3,
    selectedText: 'bookmark excerpt', label: 'Saved ordinary bookmark', createdAt: 6 });
  await saveAnnotation({ id: 'annotation', bookId: BOOK.id, chapterId: 'chapter', startOffset: 2, endOffset: 4,
    selectedText: 'note excerpt', note: 'Ordinary annotation', highlightColor: 'pink', contextBefore: '', contextAfter: '',
    createdAt: 8, updatedAt: 8 });
  await saveBookSettings({ bookId: BOOK.id, isCustomOverride: true, fontSize: 21, updatedAt: 9 });
  return getBook(BOOK.id);
}

it('streams a direct import into the private vault and persists neither a plaintext catalog nor an ordinary book', async () => {
  const text = 'A private file body.\n'.repeat(Math.ceil(TINK_SEGMENT_SIZE / 20) + 2);
  const progress = vi.fn();
  const id = await importPrivateFile(session, new File([text], 'encrypted-sentinel.txt'), request(), progress);
  expect(progress).toHaveBeenCalledWith('verifying');
  expect(await fullBody(id)).toEqual(Buffer.from(text));
  expect(await listBooks()).toEqual([]);
  expect(await loadPrivateCatalog(session, request())).toMatchObject({ unavailable: 0,
    books: [{ id, originalFilename: 'encrypted-sentinel.txt', title: 'encrypted sentinel' }] });
  const rows = await raw('documents', (store) => store.getAll()) as StoredDocument[];
  expect(Object.keys(rows[0]).sort()).toEqual(['generationId', 'manifest']);
  expect(Buffer.from(rows[0].manifest).includes('encrypted-sentinel')).toBe(false);
  expect((await raw('chunks', (store) => store.getAll())).every((chunk) => !Buffer.from(chunk).includes('A private file body.'))).toBe(true);
  const reopened = await VaultSession.unlock(storage, { kind: 'password', password }, { exclusiveLock });
  try { expect((await loadPrivateCatalog(reopened, request())).books[0].id).toBe(id); }
  finally { reopened.lock(); }
});

it('copies the saved reader state, cover and both content representations while keeping the ordinary original', async () => {
  const original = new TextEncoder().encode('exact ordinary original');
  const saved = await seedOrdinary(original.buffer);
  expect(await transferLibraryBook(session, BOOK.id, 'copy', request(), report)).toBe('copied');
  const [id] = await session.listDocumentIds();
  const body = await fullBody(id);
  expect(body.subarray(0, original.length)).toEqual(Buffer.from(original));
  expect(JSON.parse(body.subarray(original.length).toString())).toMatchObject({ version: 1, book: saved,
    content: { rawText: 'Ordinary parsed full text' }, cover: { data: COVER }, progress: { overallProgress: 0.6 },
    bookmarks: [{ label: 'Saved ordinary bookmark' }], annotations: [{ note: 'Ordinary annotation' }], bookSettings: { fontSize: 21 } });
  expect((await loadPrivateCatalog(session, request())).books[0]).toMatchObject({ coverImage: COVER, readingProgress: 0.6 });
  expect(await getBook(BOOK.id)).toEqual(saved);
  expect(await listBookmarks(BOOK.id)).toHaveLength(1);
});

it('deletes only after the committed generation is fully verified and removes the ordinary related records', async () => {
  const saved = await seedOrdinary();
  const verify = session.withVerifiedDocument.bind(session);
  const gate = vi.spyOn(session, 'withVerifiedDocument').mockImplementation((id, commit, signal) =>
    verify(id, async (info, active) => {
      expect(await getBook(BOOK.id)).toEqual(saved);
      expect(await session.listDocumentIds()).toEqual([id]);
      return commit(info, active);
    }, signal));
  expect(await transferLibraryBook(session, BOOK.id, 'move', request(), report)).toBe('moved');
  expect(gate).toHaveBeenCalledOnce();
  expect(await getBook(BOOK.id)).toBeUndefined();
  expect(await getBookSettings(BOOK.id)).toBeUndefined();
  expect(await listBookmarks(BOOK.id)).toEqual([]);
  expect(await listAnnotations(BOOK.id)).toEqual([]);
});

it('keeps the ordinary original if committed ciphertext fails authentication', async () => {
  const saved = await seedOrdinary();
  const verify = session.withVerifiedDocument.bind(session);
  vi.spyOn(session, 'withVerifiedDocument').mockImplementation(async (id, commit, signal) => {
    const [key] = await raw('chunks', (store) => store.getAllKeys());
    const chunk = await raw('chunks', (store) => store.get(key));
    chunk[0] ^= 1;
    await raw('chunks', (store) => store.put(chunk, key));
    return verify(id, commit, signal);
  });
  await expect(transferLibraryBook(session, BOOK.id, 'move', request(), report)).rejects.toThrow('Could not verify');
  expect(await getBook(BOOK.id)).toEqual(saved);
  expect(await listAnnotations(BOOK.id)).toHaveLength(1);
});

it('keeps an original whose associated records changed during verification', async () => {
  await seedOrdinary();
  const verify = session.withVerifiedDocument.bind(session);
  vi.spyOn(session, 'withVerifiedDocument').mockImplementation(async (id, commit, signal) => {
    await saveBookSettings({ bookId: BOOK.id, fontSize: 27, updatedAt: 12 });
    return verify(id, commit, signal);
  });
  expect(await transferLibraryBook(session, BOOK.id, 'move', request(), report)).toBe('original-kept');
  expect(await getBookSettings(BOOK.id)).toMatchObject({ fontSize: 27 });
  expect(await session.listDocumentIds()).toHaveLength(1);
});

it('verifies and moves an older Blob-backed original without materializing it as an ordinary ArrayBuffer', async () => {
  await seedOrdinary();
  const original = 'Legacy disk-backed content';
  await new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('webxreader');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('bookContent', 'readwrite');
      tx.objectStore('bookContent').put({ bookId: BOOK.id, format: 'txt', originalFile: new Blob([original]) });
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
  expect(await transferLibraryBook(session, BOOK.id, 'move', request(), report)).toBe('moved');
  const [id] = await session.listDocumentIds();
  expect((await fullBody(id)).subarray(0, original.length).toString()).toBe(original);
  expect(await getBook(BOOK.id)).toBeUndefined();
});

it('blocks Move of organized books while still allowing Copy', async () => {
  const saved = await seedOrdinary();
  await saveSeries({ id: 'series', title: 'Ordinary organization', bookIds: [BOOK.id] });
  await expect(transferLibraryBook(session, BOOK.id, 'move', request(), report)).rejects.toThrow(/Shelves or Series/);
  expect(await session.listDocumentIds()).toEqual([]);
  expect(await transferLibraryBook(session, BOOK.id, 'copy', request(), report)).toBe('copied');
  expect(await getBook(BOOK.id)).toEqual(saved);
});

it.each(['cancel', 'lock'])('cleans the staging generation after %s interrupts encryption', async (operation) => {
  const controller = new AbortController();
  const file = new File(['another private file body'.repeat(100_000)], 'cancel-me.txt');
  await expect(importPrivateFile(session, file, controller.signal, (phase, fraction) => {
    if (phase === 'encrypting' && fraction && fraction > 0) {
      if (operation === 'lock') session.lock();
      else controller.abort();
    }
  })).rejects.toThrow();
  // The session may reject before the best-effort cleanup completes.
  await vi.waitFor(async () => {
    expect(await raw('staging', (store) => store.count())).toBe(0);
    expect(await raw('chunks', (store) => store.count())).toBe(0);
    expect(await raw('documents', (store) => store.count())).toBe(0);
  });
  expect(await listBooks()).toEqual([]);
});

it('keeps the original if cancellation arrives after private publication but before ordinary deletion', async () => {
  const saved = await seedOrdinary();
  const controller = new AbortController();
  const verify = session.withVerifiedDocument.bind(session);
  vi.spyOn(session, 'withVerifiedDocument').mockImplementation((id, commit, signal) =>
    verify(id, (info, active) => {
      controller.abort();
      return commit(info, active);
    }, signal));
  await expect(transferLibraryBook(session, BOOK.id, 'move', controller.signal, report)).rejects.toThrow();
  expect(await getBook(BOOK.id)).toEqual(saved);
  expect(await session.listDocumentIds()).toHaveLength(1);
});
