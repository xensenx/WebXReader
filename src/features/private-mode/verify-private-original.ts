import { COMIC_ARCHIVE_TOTAL_BYTES } from '../../core/parsing/archive-size-limits';
import { validateReaderImage } from '../../core/parsing/embedded-raster';
import type { BookFormat } from '../../types/book';

/** Use the existing reader loaders and resource limits without building a viewer or extracting import metadata. */
export async function verifyPrivateOriginal(format: BookFormat, bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal) {
  signal.throwIfAborted();
  switch (format) {
    case 'pdf': {
      const { verifyPdfReaderInput } = await import('../../core/parsing/pdf-parser');
      await verifyPdfReaderInput(bytes, signal);
      break;
    }
    case 'djvu': {
      const { verifyDjvuReaderInput } = await import('../../core/parsing/djvu-parser');
      await verifyDjvuReaderInput(bytes);
      break;
    }
    case 'png':
    case 'jpeg':
      if (!validateReaderImage(bytes)) throw new Error('Invalid reader image.');
      break;
    case 'cbz': {
      const { openBudgetedZip, readZipEntryLimited } = await import('../../core/parsing/zip-budget');
      const { isImageFileName, naturalCompare, shouldIgnoreEntry, validateComicPage } = await import('../../core/parsing/comic-archive');
      const zip = await openBudgetedZip(bytes, COMIC_ARCHIVE_TOTAL_BYTES);
      const pages = Object.values(zip.files).filter((entry) => !entry.dir && isImageFileName(entry.name) && !shouldIgnoreEntry(entry.name));
      pages.sort((a, b) => naturalCompare(a.name, b.name));
      if (!pages.length) throw new Error('The comic contains no readable pages.');
      const page = await readZipEntryLimited(pages[0]);
      try {
        if (!validateComicPage(page)) throw new Error('The first comic page is unreadable.');
      } finally { page.fill(0); }
      break;
    }
    case 'cbr':
    case 'cb7': {
      const { openComicArchiveSession } = await import('../../core/parsing/sevenzip-extractor');
      const { validateComicPage } = await import('../../core/parsing/comic-archive');
      const session = await openComicArchiveSession(bytes.buffer, format, undefined, true);
      try {
        const page = await session.getPageData(0);
        try {
          if (!page || !validateComicPage(page)) throw new Error('The first comic page is unreadable.');
        } finally { page?.fill(0); }
      } finally { session.close(); }
      break;
    }
    case 'zip': {
      const { openBudgetedZip } = await import('../../core/parsing/zip-budget');
      const { indexValidatedZip } = await import('../../core/parsing/zip-parser');
      await indexValidatedZip(await openBudgetedZip(bytes), undefined, false);
      break;
    }
    case 'rar': {
      const { openRarArchiveSession } = await import('../../core/parsing/rar-parser');
      const session = await openRarArchiveSession(bytes, { quiet: true });
      try {
        if (!session.entries.length) throw new Error('The archive contains no readable entries.');
      } finally { session.close(); }
      break;
    }
    default: throw new Error('This format has no original-file verification path.');
  }
  signal.throwIfAborted();
}
