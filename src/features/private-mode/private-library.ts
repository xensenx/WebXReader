import { getStoredBookCover } from '../../assets/covers/default-book-cover';
import { blobByteSource, type ByteSource } from '../../core/crypto/tink-streaming';
import { base64ToBytes } from '../../core/parsing/base64';
import type { PrivateMetadata } from '../../core/private-storage/document-manifest';
import type { PrivateDocumentInfo, VaultSession } from '../../core/private-storage/vault-session';
import { isBookFormat, isPlainObject } from '../../core/storage/record-validation';
import type { Book } from '../../types/book';

type CatalogBook = Pick<Book, 'title' | 'author' | 'description' | 'language' | 'publisher' | 'publicationDate' |
  'identifiers' | 'sourceFormat' | 'originalFilename' | 'fileSize' | 'importedAt' | 'updatedAt' |
  'coverImage' | 'originalCoverImage' | 'userTags' | 'userRating' | 'favorite' | 'archived' |
  'readingStatus' | 'lastOpenedAt' | 'totalChapters'>;

export type PrivateLibraryBook = Book & { readingProgress?: number };
export interface PrivateCatalog {
  books: PrivateLibraryBook[];
  unavailable: number;
}

export const editableBookKeys = ['title', 'author', 'description', 'language', 'publisher', 'publicationDate', 'identifiers',
  'userTags', 'userRating', 'favorite', 'archived', 'readingStatus', 'updatedAt', 'lastOpenedAt', 'coverImage', 'originalCoverImage'] as const;

export function applyPrivateBookState(book: Book, state: PrivateMetadata): Book {
  const patch = isPlainObject(state.libraryBook) ? state.libraryBook : {};
  const changed = Object.fromEntries(editableBookKeys.filter((key) => Object.hasOwn(patch, key)).map((key) => [key, patch[key]]));
  const next = { ...book, ...changed };
  next.coverImage = privateCover(next.coverImage);
  next.originalCoverImage = privateCover(next.originalCoverImage);
  return next;
}

export function privateCover(value: string | null | undefined): string | undefined {
  // Private covers are self-contained. Never fetch a URL supplied by a book or a legacy record.
  return value?.startsWith('data:image/') ? getStoredBookCover(value) : undefined;
}

export async function catalogCover(value: string | null | undefined): Promise<string | undefined> {
  const cover = privateCover(value);
  const limit = 3 * 1024 * 1024;
  if (!cover || cover.length <= limit) return cover;
  // Keep inline presentation assets within the manifest budget. The transfer sidecar retains originals.
  const raster = /^data:(image\/(?!svg)[\w+.-]+);base64,/i.exec(cover);
  if (!raster) return undefined;
  const { extractCoverDataUrl } = await import('../../core/parsing/comic-archive');
  const bytes = base64ToBytes(cover.slice(raster[0].length));
  try {
    const thumbnail = await extractCoverDataUrl(bytes, raster[1], true);
    return thumbnail && thumbnail.length <= limit ? thumbnail : undefined;
  } finally {
    bytes.fill(0);
  }
}

export function bookMetadata(book: CatalogBook, originalBytes: number, representation: 'file' | 'library-record', progress?: number): PrivateMetadata {
  return {
    kind: 'webxreader-private-book', version: 1, representation, originalBytes, progress: progress ?? null,
    book: { ...book, coverImage: book.coverImage ?? null, originalCoverImage: book.originalCoverImage ?? null },
  };
}

export function toPrivateLibraryBook({ id, size, metadata }: PrivateDocumentInfo): PrivateLibraryBook {
  const { book, progress, originalBytes, representation } = metadata;
  if (metadata.kind !== 'webxreader-private-book' || metadata.version !== 1
    || (typeof originalBytes !== 'number' || !Number.isSafeInteger(originalBytes) || originalBytes < 0 || originalBytes > size)
    || (representation !== 'library-record' && (representation !== 'file' || originalBytes !== size))
    || !isPlainObject(book) || !isBookFormat(book.sourceFormat) || typeof book.title !== 'string'
    || typeof book.author !== 'string' || typeof book.originalFilename !== 'string'
    || typeof book.importedAt !== 'number' || !Array.isArray(book.userTags)
    || !book.userTags.every((tag) => typeof tag === 'string')
    || !['unread', 'reading', 'completed'].includes(String(book.readingStatus))) {
    throw new Error('Unsupported private book metadata.');
  }
  const catalog = book as unknown as CatalogBook;
  return {
    ...catalog, id, contentHash: '', tableOfContents: [],
    coverImage: privateCover(catalog.coverImage), originalCoverImage: privateCover(catalog.originalCoverImage),
    readingProgress: typeof progress === 'number' && Number.isFinite(progress) ? progress : undefined,
  };
}

export async function loadPrivateCatalog(session: VaultSession, signal: AbortSignal): Promise<PrivateCatalog> {
  const ids = await session.listDocumentIds(signal);
  const catalog: PrivateCatalog = { books: [], unavailable: 0 };
  for (const id of ids) {
    signal.throwIfAborted();
    try {
      const info = await session.getDocumentInfo(id, signal);
      if (info) {
        const book = toPrivateLibraryBook(info);
        const state = await session.readReaderState(id, signal);
        const updated = applyPrivateBookState(book, state);
        const progress = isPlainObject(state.progress) && typeof state.progress.overallProgress === 'number' && Number.isFinite(state.progress.overallProgress)
          ? Math.max(0, Math.min(1, state.progress.overallProgress)) : book.readingProgress;
        catalog.books.push({ ...updated, readingProgress: updated.readingStatus === 'completed' ? 1 : progress });
      }
    } catch {
      await session.checkAccess(signal);
      catalog.unavailable++;
    }
  }
  return catalog;
}

/** Join the original and reader sidecar without concatenating their full byte sequences. */
export function transferByteSource(original: Blob | ArrayBuffer | undefined, sidecar: Blob): ByteSource {
  const file = original instanceof Blob ? blobByteSource(original) : undefined;
  const originalSize = original instanceof ArrayBuffer ? original.byteLength : file?.size ?? 0;
  const tail = blobByteSource(sidecar);
  return {
    size: originalSize + tail.size,
    async read(offset, length, signal) {
      const prefix = Math.min(length, Math.max(0, originalSize - offset));
      if (!prefix) return tail.read(offset - originalSize, length, signal);
      const head = original instanceof ArrayBuffer
        ? new Uint8Array(original.slice(offset, offset + prefix))
        : await file!.read(offset, prefix, signal);
      if (prefix === length) return head;
      const chunk = new Uint8Array(length);
      try {
        chunk.set(head);
        const suffix = await tail.read(0, length - prefix, signal);
        chunk.set(suffix, prefix);
        suffix.fill(0);
        return chunk;
      } catch (error) {
        chunk.fill(0);
        throw error;
      } finally {
        head.fill(0);
      }
    },
  };
}
