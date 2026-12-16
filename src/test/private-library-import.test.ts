// @vitest-environment node
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TINK_SEGMENT_SIZE } from '../core/crypto/tink-streaming';
import { openIndexedDbVault, PRIVATE_VAULT_DB_NAME, type IndexedDbVaultStorage } from '../core/private-storage/indexeddb-vault';
import { VaultSession } from '../core/private-storage/vault-session';
import type { StoredDocument, VaultExclusiveLock } from '../core/private-storage/vault-storage';
import {
  addBook, clearDatabase, getBook, getBookSettings, getProgress, listAnnotations, listBookmarks, listBooks,
  saveAnnotation, saveBookContent, saveBookSettings, saveBookmark, saveCover, saveProgress, saveSeries,
} from '../core/storage/database';
import { importPrivateFile, transferLibraryBook } from '../features/private-mode/private-import';
import { bookMetadata, loadPrivateCatalog } from '../features/private-mode/private-library';
import { openPrivateReader } from '../features/private-mode/private-reader-data';
import { getRequiredFormat } from '../formats';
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
const locks = new Map<string, Promise<unknown>>();
const exclusiveLock: VaultExclusiveLock = async (name, signal, run) => {
  const ready = locks.get(name) ?? Promise.resolve();
  const next = ready.catch(() => {}).then(() => { signal.throwIfAborted(); return run(); });
  locks.set(name, next);
  try { return await next; }
  finally { if (locks.get(name) === next) locks.delete(name); }
};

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

function raw<T>(store: 'control' | 'staging' | 'chunks' | 'documents' | 'readerState', operation: (records: IDBObjectStore) => IDBRequest<T>): Promise<T> {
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

it('loads one book on demand and gives imported text stable chapter IDs across openings', async () => {
  const title = 'Only this private text';
  const id = await importPrivateFile(session, new File([title], 'one.txt'), request(), report);
  await importPrivateFile(session, new File(['another document'], 'two.txt'), request(), report);
  const reads = vi.spyOn(session, 'readDocument');
  await loadPrivateCatalog(session, request());
  expect(reads).not.toHaveBeenCalled();
  const first = await openPrivateReader(session, id, request());
  const chapter = (await first.data.load(id, request())).content?.chapters?.[0];
  expect(chapter?.content).toContain(title);
  expect(reads).toHaveBeenCalledExactlyOnceWith(id, expect.any(Function), expect.any(AbortSignal));
  await expect(first.data.load('ordinary-id', request())).rejects.toThrow(/outside the active book/);
  first.release();
  const reloaded = await openPrivateReader(session, id, request());
  expect((await reloaded.data.load(id, request())).content?.chapters?.[0].id).toBe(chapter?.id);
  reloaded.release();
  expect(await listBooks()).toEqual([]);
});

it('releases authenticated fixed-layout bytes when the reader closes and rejects a corrupt body', async () => {
  const bytes = new TextEncoder().encode('%PDF-1.7 fixture for byte handoff');
  const id = await session.createDocument({ size: bytes.length, read: async (offset, length) => bytes.slice(offset, offset + length) },
    bookMetadata({ ...BOOK, sourceFormat: 'pdf', originalFilename: 'private.pdf' }, bytes.length, 'file'));
  const opened = await openPrivateReader(session, id, request());
  const content = (await opened.data.load(id, request())).content;
  expect(content?.format).toBe('pdf');
  expect(new Uint8Array(content!.originalFile!)).toEqual(bytes);
  opened.release();
  expect(new Uint8Array(content!.originalFile!).every((value) => value === 0)).toBe(true);
  const [key] = await raw('chunks', (store) => store.getAllKeys());
  const chunk = await raw('chunks', (store) => store.get(key));
  chunk[chunk.length - 1] ^= 1;
  await raw('chunks', (store) => store.put(chunk, key));
  await expect(openPrivateReader(session, id, request())).rejects.toThrow();
});

it('reopens transferred reading data and serializes independent encrypted updates without rewriting the book', async () => {
  await seedOrdinary();
  await transferLibraryBook(session, BOOK.id, 'copy', request(), report);
  const [id] = await session.listDocumentIds();
  const before = await raw('chunks', (store) => store.getAll());
  const copy = await openPrivateReader(session, id, request());
  const firstProgress = (await copy.data.getProgress(id))!;
  expect(firstProgress).toMatchObject({ bookId: id, chapterId: 'chapter', overallProgress: 0.6 });
  expect(await copy.data.listBookmarks(id)).toMatchObject([{ bookId: id, label: 'Saved ordinary bookmark' }]);
  expect(copy.data.annotations?.initial).toMatchObject([{ bookId: id, note: 'Ordinary annotation' }]);
  expect(await copy.data.getBookSettings(id)).toMatchObject({ bookId: id, fontSize: 21 });
  const second = await VaultSession.unlock(storage, { kind: 'password', password }, { exclusiveLock });
  try {
    const other = await openPrivateReader(second, id, request());
    const bookmark = (await copy.data.listBookmarks(id))[0];
    const annotation = copy.data.annotations!.initial[0];
    await Promise.all([
      other.data.saveBookSettings({ bookId: id, updatedAt: 20, lineHeight: 1.8 }),
      copy.data.saveBookSettings({ bookId: id, updatedAt: 21, fontSize: 27 }),
      copy.data.saveBookmark({ ...bookmark, id: 'private-bookmark', label: 'Private bookmark only' }),
      other.data.annotations!.save({ ...annotation, note: 'Private annotation only', updatedAt: 22 }),
      copy.data.saveProgress({ ...firstProgress, overallProgress: 0.8, lastUpdatedAt: 23 }),
    ]);
    await other.data.saveProgress({ ...firstProgress, overallProgress: 0.3, lastUpdatedAt: 12 });
    const reopened = await openPrivateReader(second, id, request());
    expect(await reopened.data.getBookSettings(id)).toMatchObject({ fontSize: 27, lineHeight: 1.8 });
    expect(await reopened.data.getProgress(id)).toMatchObject({ overallProgress: 0.8 });
    expect(await reopened.data.listBookmarks(id)).toHaveLength(2);
    expect(reopened.data.annotations?.initial[0].note).toBe('Private annotation only');
    expect(await getProgress(BOOK.id)).toMatchObject({ overallProgress: 0.6 });
    expect(await getBookSettings(BOOK.id)).toMatchObject({ fontSize: 21 });
    expect(await listBookmarks(BOOK.id)).toHaveLength(1);
    expect(await listAnnotations(BOOK.id)).toMatchObject([{ note: 'Ordinary annotation' }]);
    expect(await raw('chunks', (store) => store.getAll())).toEqual(before);
    const [ciphertext] = await raw('readerState', (store) => store.getAll());
    expect(Buffer.from(ciphertext).includes('Private annotation only')).toBe(false);
    const [stateKey] = await raw('readerState', (store) => store.getAllKeys());
    ciphertext[0] ^= 1;
    await raw('readerState', (store) => store.put(ciphertext, stateKey));
    await expect(openPrivateReader(second, id, request())).rejects.toThrow();
    reopened.release();
    other.release();
  } finally { second.lock(); copy.release(); }
});

it('invalidates document parsing results after revocation and never loads reader state afterward', async () => {
  const id = await importPrivateFile(session, new File(['private parse'], 'late.txt'), request(), report);
  let complete!: () => void;
  const parsing = new Promise<void>((resolve) => { complete = resolve; });
  const parser = getRequiredFormat('txt');
  const originalParse = parser.parse;
  const parse = vi.spyOn(parser, 'parse').mockImplementation(async (file, context) => {
    await parsing;
    return originalParse(file, context);
  });
  const state = vi.spyOn(session, 'readReaderState');
  const opening = openPrivateReader(session, id, request());
  const result = expect(opening).rejects.toThrow();
  await vi.waitFor(() => expect(parse).toHaveBeenCalledTimes(1));
  session.lock();
  complete();
  await result;
  expect(state).not.toHaveBeenCalled();
});

it('upgrades an existing version-one vault without rewriting its header, manifest, or body', async () => {
  const id = await importPrivateFile(session, new File(['data before reader persistence'], 'legacy.txt'), request(), report);
  const stores = ['control', 'documents', 'staging', 'chunks'] as const;
  const snapshot = await Promise.all(stores.map(async (name) => ({ name,
    keys: await raw(name, (store) => store.getAllKeys()), values: await raw(name, (store) => store.getAll()),
  })));
  const legacy = new IDBFactory();
  await new Promise<void>((resolve, reject) => {
    const open = legacy.open(PRIVATE_VAULT_DB_NAME, 1);
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => {
      for (const name of stores) {
        const store = open.result.createObjectStore(name);
        if (name === 'documents') store.createIndex('generation', 'generationId', { unique: true });
      }
    };
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction([...stores], 'readwrite');
      for (const { name, keys, values } of snapshot) values.forEach((value, index) => tx.objectStore(name).put(value, keys[index]));
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
  const updated = await openIndexedDbVault(legacy);
  const reopened = await VaultSession.unlock(updated, { kind: 'password', password }, { exclusiveLock });
  try {
    expect(await updated.readHeader()).toEqual(await storage.readHeader());
    const opened = await openPrivateReader(reopened, id, request());
    expect((await opened.data.load(id, request())).content?.chapters?.[0].content).toContain('data before reader persistence');
    await opened.data.saveBookSettings({ bookId: id, fontSize: 26, updatedAt: 30 });
    expect(await reopened.readReaderState(id)).toMatchObject({ settings: { fontSize: 26 } });
    opened.release();
  } finally { reopened.lock(); updated.close(); }
});

it('does not make a document available when the requested decryption is cancelled', async () => {
  const id = await importPrivateFile(session, new File(['private bytes'], 'abort.txt'), request(), report);
  const controller = new AbortController();
  let unblock!: () => void;
  const pending = new Promise<void>((resolve) => { unblock = resolve; });
  const read = storage.readChunk.bind(storage);
  const chunk = vi.spyOn(storage, 'readChunk').mockImplementationOnce(async (...args) => {
    await pending;
    return read(...args);
  });
  const result = expect(openPrivateReader(session, id, controller.signal)).rejects.toThrow();
  await vi.waitFor(() => expect(chunk).toHaveBeenCalled());
  controller.abort();
  unblock();
  await result;
  expect(await session.listDocumentIds()).toEqual([id]);
});
