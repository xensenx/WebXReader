import type { PrivateMetadata } from '../../core/private-storage/document-manifest';
import type { VaultSession } from '../../core/private-storage/vault-session';
import { BACKUP_LIMITS } from '../../core/storage/backup-limits';
import { isPlainObject } from '../../core/storage/record-validation';
import { getFormat, type FormatParsedData } from '../../formats';
import { getFormatImportLimit } from '../../formats/import-limits';
import { DEFAULT_SETTINGS, type Annotation, type BookContent, type Bookmark, type Chapter } from '../../types/book';
import { releaseImportBuffer, reuseImportBuffer } from '../../utils';
import type { ReaderData } from '../reader/reader-data';
import { applyPrivateBookState, toPrivateLibraryBook } from './private-library';
import { BOOK_COMPLETION_THRESHOLD } from '../series/series';

export class PrivateReaderOpenError extends Error {}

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

function mergedEntities<T extends { id: string; bookId: string }>(bookId: string, original: unknown,
  edits: unknown, validate: (value: unknown) => T | null): T[] {
  const result = new Map<string, T>();
  if (Array.isArray(original)) {
    for (const row of original) {
      const value = validate(row);
      if (value) result.set(value.id, { ...value, bookId });
    }
  }
  if (isPlainObject(edits)) {
    for (const [id, row] of Object.entries(edits)) {
      if (row === null) result.delete(id);
      else {
        const value = validate(row);
        if (value?.id === id) result.set(id, { ...value, bookId });
      }
    }
  }
  return [...result.values()];
}

/** Open just one committed book. The reader receives nothing until the complete stream authenticates. */
export async function openPrivateReader(session: VaultSession, bookId: string, request: AbortSignal,
  onWriteFailure?: (error: unknown) => void): Promise<{
  data: ReaderData;
  release: () => void;
}> {
  const signal = AbortSignal.any([session.signal, request]);
  const info = await session.getDocumentInfo(bookId, signal);
  if (!info) throw new PrivateReaderOpenError('This book is no longer in the private library.');
  const book = toPrivateLibraryBook(info);
  const format = getFormat(book.sourceFormat);
  if (!format) throw new PrivateReaderOpenError('This book uses an unsupported format.');
  const originalSize = info.metadata.originalBytes as number;
  const sidecarSize = info.size - originalSize;
  // The transfer payload can carry both decoded text and parsed HTML plus associated records.
  if (originalSize > getFormatImportLimit(format.id) || sidecarSize > BACKUP_LIMITS.maxDecodedBytes * 3) {
    throw new PrivateReaderOpenError('This book exceeds the reader’s size limits.');
  }
  const bytes = new Uint8Array(originalSize);
  const release = () => { if (bytes.byteLength) bytes.fill(0); };
  let retainBytes = false;
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const pieces: string[] = [];
    let offset = 0;
    await session.readDocument(bookId, (chunk) => {
      signal.throwIfAborted();
      const prefix = Math.min(Math.max(0, originalSize - offset), chunk.byteLength);
      if (prefix) bytes.set(chunk.subarray(0, prefix), offset);
      if (prefix < chunk.byteLength) pieces.push(decoder.decode(chunk.subarray(prefix), { stream: true }));
      offset += chunk.byteLength;
    }, signal);
    signal.throwIfAborted();
    if (offset !== info.size) throw new Error('Unexpected private book length.');

    const validation = await import('../../core/storage/backup-validation');
    signal.throwIfAborted();
    let transferred: Record<string, unknown> = {};
    const content: BookContent = { bookId, format: format.id };
    if (info.metadata.representation === 'library-record') {
      pieces.push(decoder.decode());
      const raw: unknown = JSON.parse(pieces.join(''));
      pieces.length = 0;
      if (!isPlainObject(raw) || raw.version !== 1 || !isPlainObject(raw.content) || raw.content.format !== format.id) {
        throw new Error('Unsupported private reader sidecar.');
      }
      const original = validation.validateRestoredBook(raw.book, { count: 0, maxTotal: BACKUP_LIMITS.maxTocNodesPerBook });
      if (!original || original.sourceFormat !== format.id || raw.content.bookId !== original.id) {
        throw new Error('Invalid private reader sidecar.');
      }
      book.tableOfContents = original.tableOfContents;
      if (Array.isArray(raw.content.chapters) && raw.content.chapters.length) {
        const { sanitizeBookChapter } = await import('../../core/parsing/sanitize-reader-html');
        signal.throwIfAborted();
        content.chapters = validation.validateAndSanitizeBookContents([
          { bookId, format: format.id, chapters: raw.content.chapters },
        ], sanitizeBookChapter, new Map([[bookId, format.id]])).get(bookId)?.chapters;
      } else if (!originalSize && typeof raw.content.rawText === 'string') {
        const { parseTxt } = await import('../../core/parsing/txt-parser');
        content.chapters = stableChapters({ metadata: {}, tableOfContents: [], ...parseTxt(raw.content.rawText) }).chapters;
      }
      transferred = { progress: raw.progress, bookmarks: raw.bookmarks, annotations: raw.annotations, settings: raw.bookSettings };
    }

    if (originalSize && ((!format.requiresOriginalFile && !content.chapters?.length) ||
      (format.id === 'epub' && !book.tableOfContents.length))) {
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
      if (!originalSize) throw new PrivateReaderOpenError('The original file needed by this reader is missing.');
      content.originalFile = bytes.buffer;
    } else if (!content.chapters?.length) {
      throw new PrivateReaderOpenError('This book has no readable chapters.');
    }

    const state = await session.readReaderState(bookId, signal);
    signal.throwIfAborted();
    Object.assign(book, applyPrivateBookState(book, state));
    const progress = validation.validateRestoredProgress(state.progress ?? transferred.progress);
    const bookmarks = mergedEntities<Bookmark>(bookId, transferred.bookmarks, state.bookmarks, validation.validateRestoredBookmark);
    const annotations = mergedEntities<Annotation>(bookId, transferred.annotations, state.annotations, validation.validateRestoredAnnotation);
    const baselineSettings = validation.validateRestoredBookSettings(transferred.settings);
    const settings = validation.validateRestoredBookSettings(Object.hasOwn(state, 'settings') ? state.settings : transferred.settings);
    const ensureBook = (id: string) => {
      session.signal.throwIfAborted();
      if (id !== bookId) throw new Error('Reader operation is outside the active book.');
    };
    const update = async (callback: (current: PrivateMetadata) => PrivateMetadata) => {
      try { await session.updateReaderState(bookId, callback); }
      catch (error) { onWriteFailure?.(error); throw error; }
    };
    const editEntity = (key: 'bookmarks' | 'annotations', id: string, value: Bookmark | Annotation | null) => update((current) => ({
      ...current, [key]: { ...(isPlainObject(current[key]) ? current[key] : {}), [id]: value && { ...value } },
    }));
    retainBytes = Boolean(content.originalFile);
    return {
      release,
      data: {
        kind: 'private',
        async load(id, active) {
          ensureBook(id);
          active.throwIfAborted();
          void update((current) => ({ ...current, libraryBook: {
            ...(isPlainObject(current.libraryBook) ? current.libraryBook : {}), lastOpenedAt: Date.now(),
          } })).catch(() => {});
          return { book, content };
        },
        async getProgress(id) { ensureBook(id); return progress ? { ...progress, bookId } : undefined; },
        async saveProgress(value) {
          ensureBook(value.bookId);
          await update((current) => {
            const previous = validation.validateRestoredProgress(current.progress);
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
        deleteBookmark: (id) => editEntity('bookmarks', id, null),
        async getSettings() { ensureBook(bookId); return { ...DEFAULT_SETTINGS, theme: 'midnight' }; },
        async saveSettings() { throw new Error('Private reading settings belong to the active book.'); },
        async getBookSettings(id) { ensureBook(id); return settings ? { ...settings, bookId } : undefined; },
        async saveBookSettings(value, replace) {
          ensureBook(value.bookId);
          await update((current) => {
            const previous = Object.hasOwn(current, 'settings') ? validation.validateRestoredBookSettings(current.settings) : baselineSettings;
            return { ...current, settings: replace ? null : { ...previous, ...value, isCustomOverride: true } };
          });
        },
        annotations: {
          initial: annotations,
          async save(value) { ensureBook(value.bookId); await editEntity('annotations', value.id, value); },
          remove: (id) => editEntity('annotations', id, null),
        },
      },
    };
  } finally {
    if (!retainBytes) release();
  }
}
