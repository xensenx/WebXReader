import { blobByteSource, type ByteSource } from '../../core/crypto/tink-streaming';
import { UnpublishedStageCleanupError, type VaultSession } from '../../core/private-storage/vault-session';
import { VaultConflictError } from '../../core/private-storage/vault-storage';
import { deleteVerifiedLibraryOriginal, getLibraryTransferSnapshot, getSettings } from '../../core/storage/database';
import { BROWSER_QUOTA_ERROR, isStorageQuotaError } from '../../core/storage/storage-limits';
import { isBookFormat } from '../../core/storage/record-validation';
import { configuredFileLimitError, titleFromFilename, validateImportFile } from '../import/import-file-validation';
import { bookMetadata, catalogCover, transferByteSource } from './private-library';
import { verifyPrivateReaderTransfer } from './private-reader-data';

type ReportProgress = (phase: 'preparing' | 'encrypting' | 'verifying', fraction?: number) => void;
type TransferOperation = 'copy' | 'move';
type TransferPhase = 'preparing' | 'verifying' | 'publishing' | 'shelf' | 'readback' | 'removing';
export type LibraryTransferResult = 'copied' | 'moved' | 'original-kept' | 'original-missing'
  | 'verification-failed' | 'cancelled' | 'cancelled-with-copy' | 'staging-cleanup-pending'
  | 'destination-needs-review' | 'shelf-placement-failed';

export class PrivateImportError extends Error {}

export function privateImportMessage(error: unknown): string {
  if (error instanceof PrivateImportError) return error.message;
  if (isStorageQuotaError(error)) return BROWSER_QUOTA_ERROR;
  return 'Could not save this book in Private Mode.';
}

function reportSource(source: ByteSource, report: ReportProgress): ByteSource {
  report('encrypting', 0);
  return {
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
  };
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
  return session.createDocument(reportSource(blobByteSource(file), report), metadata, signal);
}

async function prepareLibraryTransfer(bookId: string, operation: TransferOperation, signal: AbortSignal) {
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
  return { snapshot, metadata, source: transferByteSource(originalFile, sidecar) };
}

export async function transferLibraryBook(session: VaultSession, bookId: string, operation: TransferOperation,
  request: AbortSignal, report: ReportProgress, addToShelf?: (id: string) => Promise<void>): Promise<LibraryTransferResult> {
  const signal = AbortSignal.any([session.signal, request]);
  const transfer: { phase: TransferPhase } = { phase: 'preparing' };
  let published = false;
  try {
    await session.checkAccess(signal);
    report('preparing');
    const { snapshot, metadata, source } = await prepareLibraryTransfer(bookId, operation, signal);
    const document = await session.createVerifiedDocument(reportSource(source, report), metadata, async (readback) => {
      transfer.phase = 'verifying';
      await verifyPrivateReaderTransfer(readback);
      transfer.phase = 'publishing';
    }, signal);
    published = true;
    signal.throwIfAborted();
    transfer.phase = 'shelf';
    await addToShelf?.(document.documentId);

    transfer.phase = 'readback';
    return await session.withVerifiedDocument(document, async (readerStateChanged, deleteSignal) => {
      if (operation === 'copy') return 'copied';
      if (readerStateChanged) return 'original-kept';
      transfer.phase = 'removing';
      const deletion = await deleteVerifiedLibraryOriginal(snapshot, deleteSignal);
      if (deletion === 'deleted') return 'moved';
      return deletion === 'missing' ? 'original-missing' : 'original-kept';
    }, signal);
  } catch (error) {
    if (error instanceof UnpublishedStageCleanupError) {
      if (error.cause instanceof VaultConflictError) throw error.cause;
      return 'staging-cleanup-pending';
    }
    if (signal.aborted) return published ? 'cancelled-with-copy' : 'cancelled';
    if (error instanceof VaultConflictError) throw error;
    switch (transfer.phase) {
      case 'verifying': return 'verification-failed';
      case 'shelf': return 'shelf-placement-failed';
      case 'readback': return 'destination-needs-review';
      case 'removing': return 'original-kept';
      default: throw error;
    }
  }
}
