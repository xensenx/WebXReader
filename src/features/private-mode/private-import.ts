import { blobByteSource, type ByteSource } from '../../core/crypto/tink-streaming';
import type { PrivateMetadata } from '../../core/private-storage/document-manifest';
import type { VaultSession } from '../../core/private-storage/vault-session';
import { VaultConflictError } from '../../core/private-storage/vault-storage';
import { deleteVerifiedLibraryOriginal, getLibraryTransferSnapshot, getSettings } from '../../core/storage/database';
import { BROWSER_QUOTA_ERROR, isStorageQuotaError } from '../../core/storage/storage-limits';
import { isBookFormat } from '../../core/storage/record-validation';
import { configuredFileLimitError, titleFromFilename, validateImportFile } from '../import/import-file-validation';
import { bookMetadata, catalogCover, toPrivateLibraryBook, transferByteSource } from './private-library';

type ReportProgress = (phase: 'preparing' | 'encrypting' | 'verifying', fraction?: number) => void;

export class PrivateImportError extends Error {}

export function privateImportMessage(error: unknown): string {
  if (error instanceof PrivateImportError) return error.message;
  if (isStorageQuotaError(error)) return BROWSER_QUOTA_ERROR;
  return 'Could not save this book in Private Mode.';
}

async function publishBook(session: VaultSession, source: ByteSource, metadata: PrivateMetadata,
  signal: AbortSignal, report: ReportProgress) {
  report('encrypting', 0);
  const id = await session.createDocument({
    size: source.size,
    async read(offset, length, readSignal) {
      const bytes = await source.read(offset, length, readSignal);
      if (readSignal?.aborted) {
        bytes.fill(0);
        readSignal.throwIfAborted();
      }
      const fraction = (offset + length) / source.size;
      if (fraction === 1) report('verifying');
      else report('encrypting', fraction);
      return bytes;
    },
  }, metadata, signal);
  return id;
}

export async function importPrivateFile(session: VaultSession, file: File, request: AbortSignal, report: ReportProgress) {
  const signal = AbortSignal.any([session.signal, request]);
  await session.checkAccess(signal);
  report('preparing');
  let format;
  try {
    format = await validateImportFile(file);
  } catch (error) {
    // Validation messages are displayed only in the unlocked workspace.
    throw new PrivateImportError(error instanceof Error ? error.message : 'Could not validate this file.');
  }
  const limitError = configuredFileLimitError(file.size, (await getSettings({ migrateLegacy: false }))?.importFileLimitBytes);
  if (limitError) throw new PrivateImportError(limitError);
  signal.throwIfAborted();
  const metadata = await (async () => {
    // Keep the parser's chapters and potentially full-file buffers out of the encryption phase.
    const parsed = await format.parse(file, { autoDetectChapters: true, privateImport: true });
    signal.throwIfAborted();
    const fields = parsed.metadata;
    const detectedFormat = fields.identifiers?.format;
    const now = Date.now();
    return bookMetadata({
      title: fields.title || titleFromFilename(file.name), author: fields.author || 'Unknown Author',
      sourceFormat: isBookFormat(detectedFormat) ? detectedFormat : format.id,
      originalFilename: file.name, fileSize: file.size, importedAt: now, updatedAt: now,
      description: fields.description || '', language: fields.language || '', publisher: fields.publisher || '',
      publicationDate: fields.publicationDate || fields.publishDate || '', identifiers: fields.identifiers || {},
      coverImage: await catalogCover(parsed.coverImage), userTags: [], userRating: null, favorite: false, archived: false,
      readingStatus: 'unread', lastOpenedAt: null, totalChapters: parsed.tableOfContents.length || 1,
    }, file.size, 'file');
  })();
  return publishBook(session, blobByteSource(file), metadata, signal, report);
}

export async function transferLibraryBook(session: VaultSession, bookId: string, operation: 'copy' | 'move',
  request: AbortSignal, report: ReportProgress, onCommitted?: (id: string) => Promise<void>): Promise<'copied' | 'moved' | 'original-kept'> {
  const signal = AbortSignal.any([session.signal, request]);
  await session.checkAccess(signal);
  report('preparing');
  const snapshot = await getLibraryTransferSnapshot(bookId, operation === 'move', signal);
  signal.throwIfAborted();
  const { book, content } = snapshot;
  if (!book || !content || (!content.originalFile && !content.chapters?.length && !content.rawText)) {
    throw new PrivateImportError('This book has no locally stored content to transfer.');
  }
  if (operation === 'move' && snapshot.organized) {
    throw new PrivateImportError('Books in Shelves or Series can be copied. Remove their memberships before moving them.');
  }

  const { originalFile, storageRevision: _revision, ...retainedContent } = content;
  const { id: _id, contentHash: _hash, tableOfContents: _toc, ...display } = book;
  const catalog = {
    ...display, importedAt: Date.now(), coverImage: await catalogCover(snapshot.cover?.data) ?? await catalogCover(book.coverImage),
    originalCoverImage: await catalogCover(book.originalCoverImage),
  };
  signal.throwIfAborted();
  const originalBytes = originalFile instanceof Blob ? originalFile.size : originalFile?.byteLength ?? 0;
  // The separately encrypted sidecar retains the original identifiers and all per-book reader state.
  const sidecar = new Blob([JSON.stringify({
    version: 1, book, content: retainedContent, cover: snapshot.cover,
    progress: snapshot.progress, bookmarks: snapshot.bookmarks, annotations: snapshot.annotations,
    bookSettings: snapshot.bookSettings,
  })], { type: 'application/json' });
  const metadata = bookMetadata(catalog, originalBytes, 'library-record', snapshot.progress?.overallProgress);
  const source = transferByteSource(originalFile, sidecar);
  const id = await publishBook(session, source, metadata, signal, report);
  await onCommitted?.(id);
  if (operation === 'copy') return 'copied';

  // Move authenticates the committed representation again before opening any ordinary write transaction.
  let verified = false;
  try {
    return await session.withVerifiedDocument(id, async (info, deleteSignal) => {
      if (info.size !== source.size || JSON.stringify(info.metadata) !== JSON.stringify(metadata)) {
        throw new Error('The committed metadata does not match.');
      }
      toPrivateLibraryBook(info);
      verified = true;
      return await deleteVerifiedLibraryOriginal(snapshot, deleteSignal) ? 'moved' : 'original-kept';
    }, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof VaultConflictError) throw error;
    throw new PrivateImportError(verified
      ? 'Could not remove the ordinary original. The verified private copy was kept.'
      : 'Could not verify the private copy. The original was kept.');
  }
}
