// @vitest-environment node
import { IDBFactory } from 'fake-indexeddb';
import JSZip from 'jszip';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TINK_SEGMENT_SIZE } from '../core/crypto/tink-streaming';
import { openIndexedDbVault, PRIVATE_VAULT_DB_NAME, type IndexedDbVaultStorage } from '../core/private-storage/indexeddb-vault';
import { VaultSession } from '../core/private-storage/vault-session';
import type { StoredDocument, VaultExclusiveLock } from '../core/private-storage/vault-storage';
import {
  addBook, clearDatabase, getBook, getBookContent, getBookSettings, getCover, getProgress, listAnnotations, listBookmarks, listBooks,
  saveAnnotation, saveBookContent, saveBookSettings, saveBookmark, saveCover, saveProgress, saveSeries, updateBook, updateBookAndCover,
} from '../core/storage/database';
import { importPrivateFile, transferLibraryBook } from '../features/private-mode/private-import';
import { bookMetadata, loadPrivateCatalog } from '../features/private-mode/private-library';
import { openPrivateReader } from '../features/private-mode/private-reader-data';
import { ordinaryReaderData } from '../features/reader/reader-data';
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
  const gate = vi.spyOn(session, 'withVerifiedDocument').mockImplementation((document, commit, signal) =>
    verify(document, async (changed, active) => {
      expect(await getBook(BOOK.id)).toEqual(saved);
      expect(await session.listDocumentIds()).toEqual([document.documentId]);
      return commit(changed, active);
    }, signal));
  expect(await transferLibraryBook(session, BOOK.id, 'move', request(), report)).toBe('moved');
  expect(gate).toHaveBeenCalledOnce();
  expect(await getBook(BOOK.id)).toBeUndefined();
  expect(await getBookSettings(BOOK.id)).toBeUndefined();
  expect(await listBookmarks(BOOK.id)).toEqual([]);
  expect(await listAnnotations(BOOK.id)).toEqual([]);
});

it('moves a TXT title edited to 2,049 characters and opens it with its saved reading data', async () => {
  await seedOrdinary();
  const title = 'T'.repeat(2049);
  const chapterId = 'chapter-0';
  await updateBook({ ...BOOK, tableOfContents: [{ ...BOOK.tableOfContents[0], id: chapterId }] });
  await updateBookAndCover({ ...BOOK, title }, COVER);
  await saveProgress({ ...(await getProgress(BOOK.id))!, chapterId });
  expect(await transferLibraryBook(session, BOOK.id, 'move', request(), report)).toBe('moved');
  expect(await getBook(BOOK.id)).toBeUndefined();
  const [id] = await session.listDocumentIds();
  const reader = await openPrivateReader(session, id, request());
  try {
    const { book, content } = await reader.data.load(id, request());
    expect(book).toMatchObject({ title, author: BOOK.author, userTags: BOOK.userTags, coverImage: COVER });
    expect(content?.chapters?.[0]).toMatchObject({ id: chapterId, content: expect.stringContaining('Ordinary parsed full text') });
    expect(await reader.data.getProgress(id)).toMatchObject({ bookId: id, chapterId, overallProgress: 0.6, pageIndex: 0 });
    expect(await reader.data.listBookmarks(id)).toEqual([expect.objectContaining({ bookId: id, label: 'Saved ordinary bookmark' })]);
    expect(reader.data.annotations?.initial).toEqual([expect.objectContaining({ bookId: id, note: 'Ordinary annotation' })]);
    expect(await reader.data.getBookSettings(id)).toMatchObject({ bookId: id, fontSize: 21 });
  } finally { reader.release(); }
});

it('copies a large valid TOC and chapter tree without limiting long reader locators or labels to backup field sizes', async () => {
  await seedOrdinary();
  const locator = 'section-'.repeat(170);
  const cfi = `epubcfi(/6/2[${'x'.repeat(1200)}]!/4/2/1:0)`;
  const title = 'C'.repeat(2049);
  const label = 'L'.repeat(2049);
  const chapters = Array.from({ length: 5001 }, (_, order) => ({
    id: order === 0 ? locator : `chapter-${order}`,
    title: order === 0 ? title : `Chapter ${order}`, level: 0, order, content: '<p>Text.</p>',
  }));
  const tableOfContents = chapters.map(({ content: _html, ...item }) => item);
  await updateBook({ ...BOOK, tableOfContents, totalChapters: chapters.length });
  await saveBookContent({ bookId: BOOK.id, format: 'txt', chapters });
  const progress = (await getProgress(BOOK.id))!;
  await saveProgress({ ...progress, chapterId: locator, epubCfi: cfi, pageIndex: 11.25 });
  const [bookmark] = await listBookmarks(BOOK.id);
  await saveBookmark({ ...bookmark, chapterId: locator, epubCfi: cfi, label });
  expect(await transferLibraryBook(session, BOOK.id, 'copy', request(), report)).toBe('copied');
  const [id] = await session.listDocumentIds();
  const reader = await openPrivateReader(session, id, request());
  try {
    const { book, content } = await reader.data.load(id, request());
    expect(book?.tableOfContents).toEqual(tableOfContents);
    expect(content?.chapters).toHaveLength(5001);
    expect(content?.chapters?.[0]).toMatchObject({ title, id: locator });
    expect(await reader.data.getProgress(id)).toMatchObject({ bookId: id, chapterId: locator, epubCfi: cfi, pageIndex: 11.25 });
    expect(await reader.data.listBookmarks(id)).toEqual([{ ...bookmark, bookId: id, chapterId: locator, epubCfi: cfi, label }]);
    expect(await getBook(BOOK.id)).toBeDefined();
  } finally { reader.release(); }
});

it.each(['copy', 'move'] as const)('retains the ordinary source when %s reaches a format that requires missing original bytes', async (operation) => {
  const book = { ...BOOK, sourceFormat: 'pdf' as const, originalFilename: 'unavailable.pdf' };
  await addBook(book);
  await saveBookContent({ bookId: book.id, format: 'pdf', rawText: 'A legacy raw text record' });
  expect(await transferLibraryBook(session, book.id, operation, request(), report)).toBe('verification-failed');
  expect(await session.listDocumentIds()).toEqual([]);
  expect(await raw('staging', (store) => store.count())).toBe(0);
  expect(await raw('chunks', (store) => store.count())).toBe(0);
  expect(await getBook(book.id)).toEqual(book);
  expect(await getBookContent(book.id)).toMatchObject({ rawText: 'A legacy raw text record' });
});

it('keeps the source when original image bytes fail the destination format validation', async () => {
  const book = { ...BOOK, sourceFormat: 'png' as const, originalFilename: 'damaged.png' };
  const originalFile = new TextEncoder().encode('This is not a PNG').buffer;
  await addBook(book);
  await saveBookContent({ bookId: book.id, format: 'png', originalFile });
  expect(await transferLibraryBook(session, book.id, 'move', request(), report)).toBe('verification-failed');
  expect(await loadPrivateCatalog(session, request())).toEqual({ books: [], unavailable: 0 });
  expect(await getBook(book.id)).toEqual(book);
  expect((await getBookContent(book.id))?.originalFile).toEqual(originalFile);
});

it.each([true, false])('validates bounded comic page bytes before publishing a Copy (readable: %s)', async (readable) => {
  const book = { ...BOOK, sourceFormat: 'cbz' as const, originalFilename: 'comic.cbz' };
  const archive = new JSZip();
  archive.file('page-1.png', readable ? Buffer.from(COVER.split(',')[1], 'base64') : 'Unreadable page bytes');
  const originalFile = await archive.generateAsync({ type: 'arraybuffer' });
  await addBook(book);
  await saveBookContent({ bookId: book.id, format: 'cbz', originalFile });
  expect(await transferLibraryBook(session, book.id, 'copy', request(), report)).toBe(readable ? 'copied' : 'verification-failed');
  expect(await getBook(book.id)).toEqual(book);
  const ids = await session.listDocumentIds();
  expect(ids).toHaveLength(readable ? 1 : 0);
  if (readable) {
    const reader = await openPrivateReader(session, ids[0], request());
    try {
      expect((await reader.data.load(ids[0], request())).content?.originalFile).toEqual(originalFile);
    } finally { reader.release(); }
  }
});

it('rejects destructive transfer when a saved locator cannot pass the private reader safety boundary', async () => {
  const saved = await seedOrdinary();
  const [bookmark] = await listBookmarks(BOOK.id);
  await saveBookmark({ ...bookmark, epubCfi: 'epubcfi(<invalid>)' });
  expect(await transferLibraryBook(session, BOOK.id, 'move', request(), report)).toBe('verification-failed');
  expect(await session.listDocumentIds()).toEqual([]);
  expect(await getBook(BOOK.id)).toEqual(saved);
  expect(await listBookmarks(BOOK.id)).toEqual([{ ...bookmark, epubCfi: 'epubcfi(<invalid>)' }]);
});

it('keeps the source when the private publication transaction fails', async () => {
  const saved = await seedOrdinary();
  vi.spyOn(storage, 'publishStage').mockRejectedValueOnce(new DOMException('Could not commit', 'QuotaExceededError'));
  await expect(transferLibraryBook(session, BOOK.id, 'move', request(), report)).rejects.toMatchObject({ name: 'QuotaExceededError' });
  expect(await getBook(BOOK.id)).toEqual(saved);
  expect(await getBookContent(BOOK.id)).toBeDefined();
  expect(await session.listDocumentIds()).toEqual([]);
});

it('keeps a failed generation out of the catalog and discards only its unpublished chunks', async () => {
  const saved = await seedOrdinary();
  const existing = await importPrivateFile(session, new File(['Existing private book'], 'existing.txt'), request(), report);
  const existingChunkCount = await raw('chunks', (store) => store.count());
  const create = session.createVerifiedDocument.bind(session);
  vi.spyOn(session, 'createVerifiedDocument').mockImplementation((source, metadata, verify, signal) =>
    create(source, metadata, async (readback) => {
      expect(await session.listDocumentIds()).toEqual([existing]);
      await session.updateReaderState(existing, () => ({ libraryBook: { title: 'Other-tab edit' } }));
      const [stageId] = await raw('staging', (store) => store.getAllKeys());
      const chunkKey = [stageId, 0];
      const chunk = await raw('chunks', (store) => store.get(chunkKey));
      chunk[0] ^= 1;
      await raw('chunks', (store) => store.put(chunk, chunkKey));
      await verify(readback);
    }, signal));
  expect(await transferLibraryBook(session, BOOK.id, 'move', request(), report)).toBe('verification-failed');
  expect(await getBook(BOOK.id)).toEqual(saved);
  expect(await raw('staging', (store) => store.count())).toBe(0);
  expect(await raw('chunks', (store) => store.count())).toBe(existingChunkCount);
  expect((await loadPrivateCatalog(session, request())).books).toMatchObject([{ id: existing, title: 'Other-tab edit' }]);
});

it('reports pending cleanup if an exact-stage discard fails and recovers only unpublished data on the next import', async () => {
  const saved = await seedOrdinary();
  const existing = await importPrivateFile(session, new File(['Existing private book'], 'existing.txt'), request(), report);
  const [bookmark] = await listBookmarks(BOOK.id);
  await saveBookmark({ ...bookmark, epubCfi: 'epubcfi(<invalid>)' });
  vi.spyOn(storage, 'discardStage').mockRejectedValueOnce(new Error('Storage connection closed.'));
  expect(await transferLibraryBook(session, BOOK.id, 'move', request(), report)).toBe('staging-cleanup-pending');
  expect(await session.listDocumentIds()).toEqual([existing]);
  expect(await raw('staging', (store) => store.count())).toBe(1);
  expect(await getBook(BOOK.id)).toEqual(saved);
  const imported = await importPrivateFile(session, new File(['Next private book'], 'next.txt'), request(), report);
  expect(await raw('staging', (store) => store.count())).toBe(0);
  expect(await session.listDocumentIds()).toEqual([existing, imported].sort());
  expect((await fullBody(existing)).toString()).toBe('Existing private book');
});

it.each(['cancel', 'lock'])('does not publish a destination when %s interrupts the staged reader verification', async (operation) => {
  const saved = await seedOrdinary();
  const controller = new AbortController();
  const create = session.createVerifiedDocument.bind(session);
  vi.spyOn(session, 'createVerifiedDocument').mockImplementation((source, metadata, verify, signal) =>
    create(source, metadata, async (readback) => {
      expect(await raw('staging', (store) => store.count())).toBe(1);
      expect(await raw('documents', (store) => store.count())).toBe(0);
      if (operation === 'lock') session.lock();
      else controller.abort();
      await verify(readback);
    }, signal));
  expect(await transferLibraryBook(session, BOOK.id, 'move', controller.signal, report)).toBe('cancelled');
  expect(await raw('staging', (store) => store.count())).toBe(0);
  expect(await raw('documents', (store) => store.count())).toBe(0);
  expect(await getBook(BOOK.id)).toEqual(saved);
});

it('retains a verified destination when cancellation races the committed publication receipt', async () => {
  const saved = await seedOrdinary();
  const controller = new AbortController();
  const publish = storage.publishStage.bind(storage);
  vi.spyOn(storage, 'publishStage').mockImplementation(async (...args) => {
    await publish(...args);
    controller.abort();
  });
  expect(await transferLibraryBook(session, BOOK.id, 'move', controller.signal, report)).toBe('cancelled-with-copy');
  expect(await getBook(BOOK.id)).toEqual(saved);
  const [id] = await session.listDocumentIds();
  const reader = await openPrivateReader(session, id, request());
  reader.release();
});

it('retains both books if another reader edits the verified destination before source deletion', async () => {
  const saved = await seedOrdinary();
  const result = await transferLibraryBook(session, BOOK.id, 'move', request(), report, (id) =>
    session.updateReaderState(id, () => ({ libraryBook: { title: 'Edited private copy' } })));
  expect(result).toBe('original-kept');
  expect(await getBook(BOOK.id)).toEqual(saved);
  expect((await loadPrivateCatalog(session, request())).books).toMatchObject([{ title: 'Edited private copy' }]);
});

it('keeps a verified copy available if its requested shelf placement fails', async () => {
  const saved = await seedOrdinary();
  const result = await transferLibraryBook(session, BOOK.id, 'move', request(), report, async () => {
    throw new Error('Private shelf removed concurrently.');
  });
  expect(result).toBe('shelf-placement-failed');
  expect(await getBook(BOOK.id)).toEqual(saved);
  const [id] = await session.listDocumentIds();
  const reader = await openPrivateReader(session, id, request());
  reader.release();
});

it('retains the source when another authenticated tab changes the vault credentials after publication', async () => {
  const saved = await seedOrdinary();
  const credential = { kind: 'password', password } as const;
  const other = await VaultSession.unlock(storage, credential, { exclusiveLock });
  try {
    await expect(transferLibraryBook(session, BOOK.id, 'move', request(), report, async () => {
      await other.replaceCredential(other.credentialRevision, credential, { kind: 'password', password: 'replacement test password' });
    })).rejects.toMatchObject({ name: 'VaultConflictError' });
    expect(await getBook(BOOK.id)).toEqual(saved);
    const [id] = await other.listDocumentIds();
    const reader = await openPrivateReader(other, id, request());
    reader.release();
  } finally { other.lock(); }
}, 15000);

it('preserves the source when the vault locks immediately after private publication', async () => {
  const saved = await seedOrdinary();
  expect(await transferLibraryBook(session, BOOK.id, 'move', request(), report, async () => {
    session.lock();
  })).toBe('cancelled-with-copy');
  expect(await getBook(BOOK.id)).toEqual(saved);
  const fresh = await VaultSession.unlock(storage, { kind: 'password', password }, { exclusiveLock });
  try {
    const [id] = await fresh.listDocumentIds();
    const reader = await openPrivateReader(fresh, id, request());
    reader.release();
  } finally { fresh.lock(); }
});

it('keeps the ordinary source when committed reader-state ciphertext fails authentication', async () => {
  const saved = await seedOrdinary();
  expect(await transferLibraryBook(session, BOOK.id, 'move', request(), report, async (id) => {
    await session.updateReaderState(id, () => ({ libraryBook: { lastOpenedAt: 10 } }));
    const [key] = await raw('readerState', (store) => store.getAllKeys());
    const ciphertext = await raw('readerState', (store) => store.get(key));
    ciphertext[ciphertext.length - 1] ^= 1;
    await raw('readerState', (store) => store.put(ciphertext, key));
  })).toBe('destination-needs-review');
  expect(await session.listDocumentIds()).toHaveLength(1);
  expect(await getBook(BOOK.id)).toEqual(saved);
  expect(await listBookmarks(BOOK.id)).toHaveLength(1);
});

it('does not recreate ordinary records when a stale reader and other writers persist after a completed Move', async () => {
  await seedOrdinary();
  const { book, content } = await ordinaryReaderData.load(BOOK.id, request());
  const progress = (await getProgress(BOOK.id))!;
  const [bookmark] = await listBookmarks(BOOK.id);
  const [annotation] = await listAnnotations(BOOK.id);
  expect(await transferLibraryBook(session, BOOK.id, 'move', request(), report)).toBe('moved');
  await Promise.all([
    updateBook({ ...book!, title: 'Late title' }),
    saveBookContent({ ...content!, rawText: 'Late content' }),
    saveCover(BOOK.id, COVER),
    ordinaryReaderData.saveBookmark({ ...bookmark, label: 'Late bookmark' }),
    saveAnnotation({ ...annotation, note: 'Late note' }),
    ordinaryReaderData.saveBookSettings({ bookId: BOOK.id, updatedAt: 40, lineHeight: 1.9 }),
    ordinaryReaderData.saveProgress({ ...progress, lastUpdatedAt: 41 }),
  ]);
  expect(await getBook(BOOK.id)).toBeUndefined();
  expect(await getBookContent(BOOK.id)).toBeUndefined();
  expect(await getCover(BOOK.id)).toBeUndefined();
  expect(await getBookSettings(BOOK.id)).toBeUndefined();
  expect(await getProgress(BOOK.id)).toBeUndefined();
  expect(await listBookmarks(BOOK.id)).toEqual([]);
  expect(await listAnnotations(BOOK.id)).toEqual([]);
});

it('keeps the ordinary original if committed ciphertext fails authentication', async () => {
  const saved = await seedOrdinary();
  const verify = session.withVerifiedDocument.bind(session);
  vi.spyOn(session, 'withVerifiedDocument').mockImplementation(async (document, commit, signal) => {
    const [key] = await raw('chunks', (store) => store.getAllKeys());
    const chunk = await raw('chunks', (store) => store.get(key));
    chunk[0] ^= 1;
    await raw('chunks', (store) => store.put(chunk, key));
    return verify(document, commit, signal);
  });
  expect(await transferLibraryBook(session, BOOK.id, 'move', request(), report)).toBe('destination-needs-review');
  expect(await session.listDocumentIds()).toHaveLength(1);
  expect(await getBook(BOOK.id)).toEqual(saved);
  expect(await listAnnotations(BOOK.id)).toHaveLength(1);
});

it('reports a replaced destination as requiring review without deleting it or another private book', async () => {
  const saved = await seedOrdinary();
  const existing = await importPrivateFile(session, new File(['Existing private book'], 'existing.txt'), request(), report);
  let replacedId = '';
  let replacement: StoredDocument | undefined;
  expect(await transferLibraryBook(session, BOOK.id, 'move', request(), report, async (id) => {
    replacedId = id;
    const published = await raw('documents', (store) => store.get(id)) as StoredDocument;
    replacement = { ...published, generationId: 'b'.repeat(32) };
    await raw('documents', (store) => store.put(replacement, id));
  })).toBe('destination-needs-review');
  expect(await getBook(BOOK.id)).toEqual(saved);
  expect(await raw('documents', (store) => store.get(replacedId))).toEqual(replacement);
  expect((await fullBody(existing)).toString()).toBe('Existing private book');
});

it('keeps an original whose associated records changed during verification', async () => {
  await seedOrdinary();
  const verify = session.withVerifiedDocument.bind(session);
  vi.spyOn(session, 'withVerifiedDocument').mockImplementation(async (document, commit, signal) => {
    await saveBookSettings({ bookId: BOOK.id, fontSize: 27, updatedAt: 12 });
    return verify(document, commit, signal);
  });
  expect(await transferLibraryBook(session, BOOK.id, 'move', request(), report)).toBe('original-kept');
  expect(await getBookSettings(BOOK.id)).toMatchObject({ fontSize: 27 });
  expect(await session.listDocumentIds()).toHaveLength(1);
});

it('reports that a competing Move removed the original without counting this transfer as a Move', async () => {
  await seedOrdinary();
  expect(await transferLibraryBook(session, BOOK.id, 'move', request(), report, async () => {
    expect(await transferLibraryBook(session, BOOK.id, 'move', request(), report)).toBe('moved');
  })).toBe('original-missing');
  expect(await getBook(BOOK.id)).toBeUndefined();
  const ids = await session.listDocumentIds();
  expect(ids).toHaveLength(2);
  for (const id of ids) {
    const reader = await openPrivateReader(session, id, request());
    reader.release();
  }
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
  vi.spyOn(session, 'withVerifiedDocument').mockImplementation((document, commit, signal) =>
    verify(document, (changed, active) => {
      controller.abort();
      return commit(changed, active);
    }, signal));
  expect(await transferLibraryBook(session, BOOK.id, 'move', controller.signal, report)).toBe('cancelled-with-copy');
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

it('revokes an individual reader capability idempotently without affecting sibling readers or the parent session', async () => {
  await seedOrdinary();
  await transferLibraryBook(session, BOOK.id, 'copy', request(), report);
  const [id] = await session.listDocumentIds();
  const onWriteFailure = vi.fn();
  const first = await openPrivateReader(session, id, request(), onWriteFailure);
  const second = await openPrivateReader(session, id, request());
  const progress = (await first.data.getProgress(id))!;
  const bookmark = (await first.data.listBookmarks(id))[0];
  const annotation = first.data.annotations!.initial[0];

  first.release();
  first.release();
  expect(session.signal.aborted).toBe(false);

  const loadAbort = new AbortController();
  await expect(first.data.load(id, loadAbort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  await expect(first.data.getProgress(id)).rejects.toMatchObject({ name: 'AbortError' });
  await expect(first.data.saveProgress({ ...progress, overallProgress: 0.9, lastUpdatedAt: 100 })).rejects.toMatchObject({ name: 'AbortError' });
  await expect(first.data.listBookmarks(id)).rejects.toMatchObject({ name: 'AbortError' });
  await expect(first.data.saveBookmark({ ...bookmark, id: 'revoked-bm' })).rejects.toMatchObject({ name: 'AbortError' });
  await expect(first.data.deleteBookmark(bookmark.id)).rejects.toMatchObject({ name: 'AbortError' });
  await expect(first.data.getSettings()).rejects.toMatchObject({ name: 'AbortError' });
  await expect(first.data.saveSettings({} as never)).rejects.toMatchObject({ name: 'AbortError' });
  await expect(first.data.getBookSettings(id)).rejects.toMatchObject({ name: 'AbortError' });
  await expect(first.data.saveBookSettings({ bookId: id, updatedAt: 100, fontSize: 30 })).rejects.toMatchObject({ name: 'AbortError' });
  await expect(first.data.annotations!.save({ ...annotation, note: 'revoked note' })).rejects.toMatchObject({ name: 'AbortError' });
  await expect(first.data.annotations!.remove(annotation.id)).rejects.toMatchObject({ name: 'AbortError' });
  expect(onWriteFailure).not.toHaveBeenCalled();

  // Sibling reader for the same document remains usable, and closing/reopening does not revive the first.
  await second.data.saveProgress({ ...progress, overallProgress: 0.75, lastUpdatedAt: 50 });
  expect((await second.data.getProgress(id))?.overallProgress).toBe(0.6);
  const reopened = await openPrivateReader(session, id, request());
  expect((await reopened.data.getProgress(id))?.overallProgress).toBe(0.75);
  await expect(first.data.getProgress(id)).rejects.toMatchObject({ name: 'AbortError' });

  // Parent session revocation still invalidates all remaining capabilities.
  session.lock();
  await expect(second.data.getProgress(id)).rejects.toMatchObject({ name: 'AbortError' });
  await expect(reopened.data.getProgress(id)).rejects.toMatchObject({ name: 'AbortError' });
  reopened.release();
  second.release();
});

it('cancels pending asynchronous reader writes and untracked lastOpenedAt updates on reader revocation', async () => {
  await seedOrdinary();
  await transferLibraryBook(session, BOOK.id, 'copy', request(), report);
  const [id] = await session.listDocumentIds();
  const onWriteFailure = vi.fn();
  const reader = await openPrivateReader(session, id, request(), onWriteFailure);
  const progress = (await reader.data.getProgress(id))!;

  let enteredWrite!: () => void;
  const writeStarted = new Promise<void>((resolve) => { enteredWrite = resolve; });
  let releaseWrite!: () => void;
  const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
  const originalWrite = storage.writeReaderState.bind(storage);
  const readState = session.readReaderState.bind(session);
  const readSpy = vi.spyOn(storage, 'readReaderState').mockImplementationOnce(async () => {
    enteredWrite();
    await writeGate;
    return undefined;
  });
  const pendingSave = reader.data.saveProgress({ ...progress, overallProgress: 0.99, lastUpdatedAt: 200 });
  const rejected = expect(pendingSave).rejects.toMatchObject({ name: 'AbortError' });
  await writeStarted;
  expect(reader.hasPendingWrites()).toBe(true);
  reader.release();
  releaseWrite();
  await rejected;
  readSpy.mockRestore();
  expect(onWriteFailure).not.toHaveBeenCalled();
  expect(await readState(id)).toEqual({});

  // Aborting load's signal cancels the untracked lastOpenedAt update too.
  const second = await openPrivateReader(session, id, request());
  let enteredLoad!: () => void;
  const loadStarted = new Promise<void>((resolve) => { enteredLoad = resolve; });
  let releaseLoad!: () => void;
  const loadGate = new Promise<void>((resolve) => { releaseLoad = resolve; });
  const writeSpy = vi.spyOn(storage, 'writeReaderState').mockImplementation(originalWrite);
  const loadReadSpy = vi.spyOn(storage, 'readReaderState').mockImplementationOnce(async () => {
    enteredLoad();
    await loadGate;
    return undefined;
  });
  const loadController = new AbortController();
  await second.data.load(id, loadController.signal);
  await loadStarted;
  loadController.abort();
  releaseLoad();
  expect(await second.close()).toBe('clean');
  loadReadSpy.mockRestore();
  writeSpy.mockRestore();
  expect(await readState(id)).toEqual({});
  second.release();
});

it('bounds reader closing on stalled writes, blocks new mutations, supports abort, and preserves siblings', async () => {
  await seedOrdinary();
  await transferLibraryBook(session, BOOK.id, 'copy', request(), report);
  const [id] = await session.listDocumentIds();
  const onWriteFailure = vi.fn();
  const reader = await openPrivateReader(session, id, request(), onWriteFailure);
  const sibling = await openPrivateReader(session, id, request());
  const progress = (await reader.data.getProgress(id))!;
  const bookmark = (await reader.data.listBookmarks(id))[0];
  const annotation = reader.data.annotations!.initial[0];

  // 1. Clean close waits for an in-flight final progress write and then revokes the handle.
  const finalSave = reader.data.saveProgress({ ...progress, overallProgress: 0.72, lastUpdatedAt: 100 });
  const closingClean = reader.close(200);
  expect(await closingClean).toBe('clean');
  await finalSave;
  expect(await session.readReaderState(id)).toMatchObject({ progress: { overallProgress: 0.72 } });
  await expect(reader.data.getProgress(id)).rejects.toMatchObject({ name: 'AbortError' });

  // 2. Stalled write times out, blocks mutations and duplicate closes, cancels uncommitted write, and keeps sibling valid.
  const stalled = await openPrivateReader(session, id, request(), onWriteFailure);
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const readSpy = vi.spyOn(storage, 'readReaderState').mockImplementationOnce(async () => {
    entered();
    await gate;
    return undefined;
  });
  const pendingWrite = stalled.data.saveProgress({ ...progress, overallProgress: 0.99, lastUpdatedAt: 200 });
  const pendingRejected = expect(pendingWrite).rejects.toMatchObject({ name: 'AbortError' });
  await started;

  const firstClose = stalled.close(30);
  const duplicateClose = stalled.close(5_000);
  expect(duplicateClose).toBe(firstClose);

  // Additional mutations and loads cannot extend closing.
  const loadAbort = new AbortController();
  await expect(stalled.data.load(id, loadAbort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  await expect(stalled.data.saveProgress({ ...progress, overallProgress: 0.8, lastUpdatedAt: 210 })).rejects.toMatchObject({ name: 'AbortError' });
  await expect(stalled.data.saveBookmark({ ...bookmark, id: 'closing-bm' })).rejects.toMatchObject({ name: 'AbortError' });
  await expect(stalled.data.deleteBookmark(bookmark.id)).rejects.toMatchObject({ name: 'AbortError' });
  await expect(stalled.data.saveBookSettings({ bookId: id, updatedAt: 210, fontSize: 28 })).rejects.toMatchObject({ name: 'AbortError' });
  await expect(stalled.data.annotations!.save({ ...annotation, note: 'closing note' })).rejects.toMatchObject({ name: 'AbortError' });
  await expect(stalled.data.annotations!.remove(annotation.id)).rejects.toMatchObject({ name: 'AbortError' });

  expect(await firstClose).toBe('timed-out');
  releaseGate();
  await pendingRejected;
  readSpy.mockRestore();
  expect(onWriteFailure).not.toHaveBeenCalled();
  // Previously committed state is preserved and the sibling reader remains usable.
  expect(await session.readReaderState(id)).toMatchObject({ progress: { overallProgress: 0.72 } });
  expect(session.signal.aborted).toBe(false);
  expect((await sibling.data.getProgress(id))?.overallProgress).toBe(0.6);
  await sibling.data.saveProgress({ ...progress, overallProgress: 0.78, lastUpdatedAt: 250 });
  expect(await session.readReaderState(id)).toMatchObject({ progress: { overallProgress: 0.78 } });
  sibling.release();

  // 3. External abort (emergency lock / unmount) ends close immediately with 'aborted'.
  const abortController = new AbortController();
  const abortable = await openPrivateReader(session, id, abortController.signal);
  let enteredAbort!: () => void;
  const startedAbort = new Promise<void>((resolve) => { enteredAbort = resolve; });
  let releaseAbortGate!: () => void;
  const abortGate = new Promise<void>((resolve) => { releaseAbortGate = resolve; });
  const abortReadSpy = vi.spyOn(storage, 'readReaderState').mockImplementationOnce(async () => {
    enteredAbort();
    await abortGate;
    return undefined;
  });
  const abortWrite = abortable.data.saveProgress({ ...progress, overallProgress: 0.95, lastUpdatedAt: 300 });
  const abortWriteRejected = expect(abortWrite).rejects.toMatchObject({ name: 'AbortError' });
  await startedAbort;
  const abortClose = abortable.close(5_000);
  abortController.abort();
  expect(await abortClose).toBe('aborted');
  releaseAbortGate();
  await abortWriteRejected;
  abortReadSpy.mockRestore();
  expect(await session.readReaderState(id)).toMatchObject({ progress: { overallProgress: 0.78 } });
});
