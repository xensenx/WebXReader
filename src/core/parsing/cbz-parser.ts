/**
 * CBZ (Comic Book Zip) parser for WebXReader.
 * Uses JSZip to extract images, parse ComicInfo.xml metadata,
 * build table of contents, and extract cover thumbnails.
 */

import JSZip from 'jszip';
import { openBudgetedZip, readZipEntryLimited, ZIP_LIMITS } from './zip-budget';
import { COMIC_ARCHIVE_TOTAL_BYTES } from './archive-size-limits';
import type { BookMetadata } from '../../types/book';
import {
  naturalCompare,
  isImageFileName,
  shouldIgnoreEntry,
  IMAGE_EXTENSIONS,
  getImageMimeType,
  parseComicInfoXml,
  buildTableOfContents,
  extractCoverDataUrl,
  type ComicParseResult,
  type ComicInfoBookmark,
} from './comic-archive';

export { naturalCompare, isImageFileName, shouldIgnoreEntry, IMAGE_EXTENSIONS };
export type { ComicParseResult as CbzParseResult };

/**
 * Parses ComicInfo.xml metadata if present in the zip.
 */
async function parseComicInfo(
  zip: JSZip, quiet: boolean,
): Promise<{
  metadata: Partial<BookMetadata>;
  readingDirection?: 'ltr' | 'rtl';
  coverImageIndex?: number;
  bookmarks: ComicInfoBookmark[];
}> {
  let comicInfoEntry: JSZip.JSZipObject | null = null;
  zip.forEach((path, entry) => {
    if (!entry.dir && path.toLowerCase().endsWith('comicinfo.xml') && !shouldIgnoreEntry(path)) {
      comicInfoEntry = entry;
    }
  });

  if (!comicInfoEntry) {
    return { metadata: {}, bookmarks: [] };
  }

  try {
    const xmlText = new TextDecoder().decode(await readZipEntryLimited(comicInfoEntry as JSZip.JSZipObject, 1024 * 1024));
    return parseComicInfoXml(xmlText, quiet);
  } catch (err) {
    if (!quiet) console.warn('Could not parse ComicInfo.xml:', err);
    return { metadata: {}, bookmarks: [] };
  }
}

/**
 * Parses a CBZ (Comic Book Zip) file from an ArrayBuffer.
 *
 * @param arrayBuffer - The binary CBZ content
 * @returns Metadata, Table of Contents, cover image, and page filenames
 */
export async function parseCbz(arrayBuffer: ArrayBuffer, quiet = false): Promise<ComicParseResult> {
  const zip = await openBudgetedZip(arrayBuffer, COMIC_ARCHIVE_TOTAL_BYTES);

  // 1. Gather all valid image file entries
  const imageEntries: { path: string; entry: JSZip.JSZipObject }[] = [];

  zip.forEach((path, entry) => {
    if (!entry.dir && isImageFileName(path) && !shouldIgnoreEntry(path)) {
      imageEntries.push({ path, entry });
    }
  });

  if (imageEntries.length === 0) {
    throw new Error('No readable image files found in the CBZ archive.');
  }

  // 2. Sort images naturally
  imageEntries.sort((a, b) => naturalCompare(a.path, b.path));
  const pageFileNames = imageEntries.map((e) => e.path);
  const totalPages = pageFileNames.length;

  // 3. Parse ComicInfo.xml metadata
  const { metadata, readingDirection, coverImageIndex, bookmarks } = await parseComicInfo(zip, quiet);

  // 4. Build Table of Contents
  const tableOfContents = buildTableOfContents(pageFileNames, bookmarks);

  // 5. Extract cover image (skip oversized candidates and fall back cleanly)
  const preferredEntry =
    coverImageIndex !== undefined &&
    coverImageIndex >= 0 &&
    coverImageIndex < imageEntries.length
      ? imageEntries[coverImageIndex].entry
      : undefined;
  const coverCandidates = preferredEntry
    ? [preferredEntry, ...imageEntries.filter((item) => item.entry !== preferredEntry).map((item) => item.entry)]
    : imageEntries.map((item) => item.entry);

  let coverImage: string | undefined;
  for (const candidate of coverCandidates.slice(0, 8)) {
    const declaredSize = (candidate as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize;
    if (typeof declaredSize === 'number' && declaredSize > ZIP_LIMITS.coverBytes) {
      continue;
    }
    try {
      const coverBlob = new Blob([await readZipEntryLimited(candidate, ZIP_LIMITS.coverBytes) as BlobPart]);
      coverImage = await extractCoverDataUrl(coverBlob, getImageMimeType(candidate.name), quiet);
      if (coverImage) break;
    } catch (err) {
      if (err instanceof Error && err.name === 'ParserResourceError') {
        throw err;
      }
      if (!quiet) console.warn('Could not extract CBZ cover:', err);
    }
  }

  return {
    metadata,
    tableOfContents,
    coverImage,
    totalPages,
    readingDirection,
    pageFileNames,
  };
}
