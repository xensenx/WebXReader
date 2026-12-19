import type { PrivateMetadata } from '../../core/private-storage/document-manifest';
import type { PrivateDocumentReadback, VaultSession } from '../../core/private-storage/vault-session';
import { DANGEROUS_OBJECT_KEYS, isPlainObject } from '../../core/storage/record-validation';
import { MEGABYTE } from '../../core/storage/storage-limits';
import { getFormat, type FormatParsedData } from '../../formats';
import { getFormatImportLimit } from '../../formats/import-limits';
import { DEFAULT_SETTINGS, type Annotation, type BookContent, type Bookmark, type Chapter } from '../../types/book';
import { releaseImportBuffer, reuseImportBuffer } from '../../utils';
import type { ReaderData } from '../reader/reader-data';
import { applyPrivateBookState, toPrivateLibraryBook } from './private-library';
import { BOOK_COMPLETION_THRESHOLD } from '../series/series';
import { readAnnotation, readBookmark, readBookSettings, readChapterTree, readProgress } from './private-reader-records';
import { verifyPrivateOriginal } from './verify-private-original';

export class PrivateReaderOpenError extends Error {}
const MAX_SIDECAR_BYTES = 300 * MEGABYTE;

/** Parser-generated IDs normally change on each import. Originals in the vault are immutable. */
function stableChapters(parsed: FormatParsedData) {
  const ids = new Map<string, string>();
  function remap(items: Chapter[], prefix: string): Chapter[] {
    return items.map((chapter, index) => {
      const id = ids.get(chapter.id) ?? `${prefix}${index}`;
      ids.set(chapter.id, id);
      return { ...chapter, id, children: chapter.children && remap(chapter.children, `${id}.`) };
    });
  }
  return {
    chapters: parsed.chapters && remap(parsed.chapters, 'chapter-'),
    tableOfContents: remap(parsed.tableOfContents, 'toc-'),
  };
}

function readRecord<T extends { bookId: string }>(value: unknown, bookId: string, strict: boolean,
  validate: (value: unknown) => T | null, legacy: (value: unknown) => T | null): T | null {
  if (value === undefined) return null;
  const record = validate(value) ?? (strict ? null : legacy(value));
  if (record?.bookId === bookId) return record;
  if (strict) throw new PrivateReaderOpenError('The book has invalid saved reading data.');
  return null;
}

function mergedEntities<T extends { id: string; bookId: string }>(bookId: string, original: unknown, originalBookId: string,
  edits: unknown, strict: boolean, validate: (value: unknown) => T | null, legacy: (value: unknown) => T | null): T[] {
  const result = new Map<string, T>();
  if (Array.isArray(original)) {
    for (const row of original) {
      const value = readRecord(row, originalBookId, strict, validate, legacy);
      if (!value) continue;
      if (strict && result.has(value.id)) throw new PrivateReaderOpenError('The book has duplicate saved reading records.');
      result.set(value.id, { ...value, bookId });
    }
  } else if (strict && original !== undefined) throw new PrivateReaderOpenError('The book has invalid saved reading data.');
  if (isPlainObject(edits)) {
    for (const [id, row] of Object.entries(edits)) {
      if (DANGEROUS_OBJECT_KEYS.has(id)) {
        if (strict) throw new PrivateReaderOpenError('The book has an invalid reading record identifier.');
        continue;
      }
      if (row === null) result.delete(id);
      else {
        const value = readRecord(row, bookId, strict, validate, legacy);
        if (value?.id === id) result.set(id, { ...value, bookId });
        else if (strict) throw new PrivateReaderOpenError('The book has an invalid reading record identifier.');
      }
    }
  } else if (strict && edits !== undefined) throw new PrivateReaderOpenError('The book has invalid saved reading data.');
  return [...result.values()];
}

/** The same authenticated payload preparation is used before transfer completion and on reader entry. */
async function preparePrivateReader({ info, signal, read, readState }: PrivateDocumentReadback, verifyTransfer: boolean) {
  const bookId = info.id;
  const book = toPrivateLibraryBook(info);
  const format = getFormat(book.sourceFormat);
  if (!format) throw new PrivateReaderOpenError('This book uses an unsupported format.');
  const originalSize = info.metadata.originalBytes as number;
  const sidecarSize = info.size - originalSize;
  // The transfer payload can carry both decoded text and parsed HTML plus associated records.
  if (originalSize > getFormatImportLimit(format.id) || sidecarSize > MAX_SIDECAR_BYTES) {
    throw new PrivateReaderOpenError('This book exceeds the reader’s size limits.');
  }
  const bytes = new Uint8Array(originalSize);
  const release = () => { if (bytes.byteLength) bytes.fill(0); };
  let retainBytes = false;
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const pieces: string[] = [];
    let offset = 0;
    await read((chunk) => {
      signal.throwIfAborted();
      const prefix = Math.min(Math.max(0, originalSize - offset), chunk.byteLength);
      if (prefix) bytes.set(chunk.subarray(0, prefix), offset);
      if (prefix < chunk.byteLength) pieces.push(decoder.decode(chunk.subarray(prefix), { stream: true }));
      offset += chunk.byteLength;
    });
    signal.throwIfAborted();
    if (offset !== info.size) throw new Error('Unexpected private book length.');

    const validation = await import('../../core/storage/backup-validation');
    signal.throwIfAborted();
    let transferred: Record<string, unknown> = {};
    let originalBookId = bookId;
    const content: BookContent = { bookId, format: format.id };
    if (info.metadata.representation === 'library-record') {
      pieces.push(decoder.decode());
      const raw: unknown = JSON.parse(pieces.join(''));
      pieces.length = 0;
      if (!isPlainObject(raw) || raw.version !== 1 || !isPlainObject(raw.content) || raw.content.format !== format.id) {
        throw new Error('Unsupported private reader sidecar.');
      }
      const original = raw.book;
      if (!isPlainObject(original) || typeof original.id !== 'string' || !original.id
        || typeof original.title !== 'string' || original.sourceFormat !== format.id || raw.content.bookId !== original.id
        || (raw.content.rawText !== undefined && typeof raw.content.rawText !== 'string')) {
        throw new Error('Invalid private reader sidecar.');
      }
      originalBookId = original.id;
      const { sanitizeBookChapter } = await import('../../core/parsing/sanitize-reader-html');
      signal.throwIfAborted();
      const sanitize = (html: string) => sanitizeBookChapter(html, format.id);
      book.tableOfContents = readChapterTree(original.tableOfContents ?? [], sanitize);
      if (raw.content.chapters !== undefined) content.chapters = readChapterTree(raw.content.chapters, sanitize);
      if (!content.chapters?.length && !originalSize && typeof raw.content.rawText === 'string') {
        const { parseTxt } = await import('../../core/parsing/txt-parser');
        content.chapters = stableChapters({ metadata: {}, tableOfContents: [], ...parseTxt(raw.content.rawText) }).chapters;
      }
      transferred = { progress: raw.progress, bookmarks: raw.bookmarks, annotations: raw.annotations, settings: raw.bookSettings };
    }

    if (format.requiresOriginalFile && !originalSize) {
      throw new PrivateReaderOpenError('The original file needed by this reader is missing.');
    }
    if (format.id === 'epub' && (verifyTransfer || !book.tableOfContents.length)) {
      const { prepareEpubReader } = await import('../../core/parsing/epub-parser');
      signal.throwIfAborted();
      const needsNavigation = !book.tableOfContents.length;
      const tableOfContents = await prepareEpubReader(bytes.buffer, { needsNavigation, verifySpine: verifyTransfer });
      signal.throwIfAborted();
      if (needsNavigation) book.tableOfContents = stableChapters({ metadata: {}, tableOfContents }).tableOfContents;
    } else if (verifyTransfer && format.requiresOriginalFile) {
      await verifyPrivateOriginal(format.id, bytes, signal);
    } else if (originalSize && !format.requiresOriginalFile && !content.chapters?.length) {
      // The format parsers read through the existing buffer interface, so no Blob-sized copy is needed.
      const file = new File([], typeof book.originalFilename === 'string' ? book.originalFilename : 'book');
      reuseImportBuffer(file, bytes.buffer);
      try {
        const parsed = await format.parse(file, { autoDetectChapters: true, privateImport: true });
        signal.throwIfAborted();
        const stable = stableChapters(parsed);
        content.chapters = stable.chapters;
        book.tableOfContents = stable.tableOfContents;
      } finally { releaseImportBuffer(file); }
    }
    if (format.requiresOriginalFile) {
      content.originalFile = bytes.buffer;
    } else if (!content.chapters?.length) {
      throw new PrivateReaderOpenError('This book has no readable chapters.');
    }

    const state = await readState();
    signal.throwIfAborted();
    if (state.libraryBook !== undefined) Object.assign(book, applyPrivateBookState(book, state));
    const baselineProgress = readRecord(transferred.progress, originalBookId, verifyTransfer, readProgress, validation.validateRestoredProgress);
    const progress = readRecord(state.progress, bookId, verifyTransfer, readProgress, validation.validateRestoredProgress) ?? baselineProgress;
    const bookmarks = mergedEntities<Bookmark>(bookId, transferred.bookmarks, originalBookId, state.bookmarks,
      verifyTransfer, readBookmark, validation.validateRestoredBookmark);
    const annotations = mergedEntities<Annotation>(bookId, transferred.annotations, originalBookId, state.annotations,
      verifyTransfer, readAnnotation, validation.validateRestoredAnnotation);
    const baselineSettings = readRecord(transferred.settings, originalBookId, verifyTransfer, readBookSettings, validation.validateRestoredBookSettings);
    const settings = Object.hasOwn(state, 'settings')
      ? readRecord(state.settings ?? undefined, bookId, verifyTransfer, readBookSettings, validation.validateRestoredBookSettings)
      : baselineSettings;
    retainBytes = !verifyTransfer && Boolean(content.originalFile);
    return { book, content, progress, bookmarks, annotations, baselineSettings, settings, release, validation };
  } finally {
    if (!retainBytes) release();
  }
}

export async function verifyPrivateReaderTransfer(readback: PrivateDocumentReadback): Promise<void> {
  await preparePrivateReader(readback, true);
}

/**
 * Maximum grace period allowed for already-queued readerState writes to commit
 * during intentional Back / adjacent-book navigation.
 *
 * A single readerState read-modify-write performs one small AES-GCM encryption
 * and one strict-durability IndexedDB transaction (typically <100 ms locally,
 * occasionally a few hundred ms under mobile I/O pressure). 1,500 ms lets normal
 * final progress flushes commit without allowing a contended document Web Lock
 * to stall navigation indefinitely.
 */
export const PRIVATE_READER_CLOSE_GRACE_MS = 1_500;
export type PrivateReaderCloseResult = 'clean' | 'timed-out' | 'aborted';

export interface PrivateReaderHandle {
  data: ReaderData;
  release(): void;
  hasPendingWrites(): boolean;
  close(graceMs?: number): Promise<PrivateReaderCloseResult>;
}

/** Open just one committed book. The reader receives nothing until the complete stream authenticates. */
export async function openPrivateReader(session: VaultSession, bookId: string, request: AbortSignal,
  onWriteFailure?: (error: unknown) => void): Promise<PrivateReaderHandle> {
  const lifetime = new AbortController();
  const signal = AbortSignal.any([session.signal, request, lifetime.signal]);
  const info = await session.getDocumentInfo(bookId, signal);
  if (!info) throw new PrivateReaderOpenError('This book is no longer in the private library.');
  const { book, content, progress, bookmarks, annotations, baselineSettings, settings, release: releaseBytes, validation }
    = await preparePrivateReader({
      info, signal,
      read: (consume) => session.readDocument(bookId, consume, signal),
      readState: () => session.readReaderState(bookId, signal),
    }, false);
  let released = false;
  let closing = false;
  let closePromise: Promise<PrivateReaderCloseResult> | undefined;
  const release = () => {
    if (released) return;
    released = true;
    closing = true;
    lifetime.abort(new DOMException('The private reader is closed.', 'AbortError'));
    bookmarks.length = 0;
    releaseBytes();
  };
  if (signal.aborted) {
    release();
    signal.throwIfAborted();
  }
  const pendingWrites = new Set<Promise<unknown>>();
  const ensureBook = (id: string, operationSignal: AbortSignal = signal) => {
    operationSignal.throwIfAborted();
    if (id !== bookId) throw new Error('Reader operation is outside the active book.');
  };
  const ensureWritable = (operationSignal: AbortSignal = signal) => {
    operationSignal.throwIfAborted();
    if (closing) throw new DOMException('The private reader is closing.', 'AbortError');
  };
  const update = (callback: (current: PrivateMetadata) => PrivateMetadata, operationSignal: AbortSignal = signal): Promise<void> => {
    ensureWritable(operationSignal);
    const task = session.updateReaderState(bookId, (current) => {
      operationSignal.throwIfAborted();
      return callback(current);
    }, operationSignal).catch((error) => {
      if (!operationSignal.aborted) onWriteFailure?.(error);
      throw error;
    });
    pendingWrites.add(task);
    void task.finally(() => pendingWrites.delete(task)).catch(() => {});
    return task;
  };
  const editEntity = (key: 'bookmarks' | 'annotations', id: string, value: Bookmark | Annotation | null) => update((current) => ({
    ...current, [key]: { ...(isPlainObject(current[key]) ? current[key] : {}), [id]: value && { ...value } },
  }));
  const close = (graceMs = PRIVATE_READER_CLOSE_GRACE_MS): Promise<PrivateReaderCloseResult> => {
    if (closePromise) return closePromise;
    closing = true;
    if (signal.aborted) {
      release();
      closePromise = Promise.resolve('aborted');
      return closePromise;
    }
    const snapshot = [...pendingWrites];
    if (!snapshot.length) {
      release();
      closePromise = Promise.resolve('clean');
      return closePromise;
    }
    const waitMs = Math.max(0, graceMs);
    closePromise = new Promise<PrivateReaderCloseResult>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (outcome: PrivateReaderCloseResult) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        release();
        resolve(outcome);
      };
      const onAbort = () => finish('aborted');
      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => finish('timed-out'), waitMs);
      void Promise.allSettled(snapshot).then(() => finish(signal.aborted ? 'aborted' : 'clean'));
    });
    return closePromise;
  };
  return {
    release,
    hasPendingWrites: () => pendingWrites.size > 0,
    close,
    data: {
      kind: 'private',
      async load(id, active) {
        const loadSignal = AbortSignal.any([signal, active]);
        ensureBook(id, loadSignal);
        ensureWritable(loadSignal);
        void update((current) => ({ ...current, libraryBook: {
          ...(isPlainObject(current.libraryBook) ? current.libraryBook : {}), lastOpenedAt: Date.now(),
        } }), loadSignal).catch(() => {});
        return { book, content };
      },
      async getProgress(id) { ensureBook(id); return progress ? { ...progress, bookId } : undefined; },
      async saveProgress(value) {
        ensureBook(value.bookId);
        await update((current) => {
          const previous = readProgress(current.progress) ?? validation.validateRestoredProgress(current.progress);
          if (previous && previous.lastUpdatedAt > value.lastUpdatedAt) return current;
          const readingStatus = value.overallProgress >= BOOK_COMPLETION_THRESHOLD ? 'completed'
            : value.overallProgress > 0 ? 'reading' : applyPrivateBookState(book, current).readingStatus;
          return { ...current, progress: { ...value }, libraryBook: {
            ...(isPlainObject(current.libraryBook) ? current.libraryBook : {}), readingStatus, lastOpenedAt: Date.now(), updatedAt: Date.now(),
          } };
        });
      },
      async listBookmarks(id) { ensureBook(id); return [...bookmarks]; },
      async saveBookmark(value) { ensureBook(value.bookId); await editEntity('bookmarks', value.id, value); },
      async deleteBookmark(id) { ensureBook(bookId); await editEntity('bookmarks', id, null); },
      async getSettings() { ensureBook(bookId); return { ...DEFAULT_SETTINGS, theme: 'midnight' }; },
      async saveSettings() { signal.throwIfAborted(); throw new Error('Private reading settings belong to the active book.'); },
      async getBookSettings(id) { ensureBook(id); return settings ? { ...settings, bookId } : undefined; },
      async saveBookSettings(value, replace) {
        ensureBook(value.bookId);
        await update((current) => {
          const previous = Object.hasOwn(current, 'settings')
            ? (readBookSettings(current.settings) ?? validation.validateRestoredBookSettings(current.settings)) : baselineSettings;
          return { ...current, settings: replace ? null : { ...previous, ...value, isCustomOverride: true } };
        });
      },
      annotations: {
        initial: annotations,
        async save(value) { ensureBook(value.bookId); await editEntity('annotations', value.id, value); },
        async remove(id) { ensureBook(bookId); await editEntity('annotations', id, null); },
      },
    },
  };
}
