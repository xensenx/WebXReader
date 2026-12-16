/**
 * 7-Zip WebAssembly archive extraction manager for CBR (.cbr, .rar) and CB7 (.cb7, .7z).
 */

import { createSevenZipInstance } from './sevenzip-init';
import {
  isImageFileName,
  shouldIgnoreEntry,
  naturalCompare,
  getImageMimeType,
  parseComicInfoXml,
  buildTableOfContents,
  extractCoverDataUrl,
  type ComicParseResult,
} from './comic-archive';
import { removeDirRecursive } from './sevenzip-common';
import {
  extractSevenZipWithBudget,
  inspectSevenZipArchive,
  type SevenZipBudgetOptions,
} from './sevenzip-budget';
import { ZIP_LIMITS } from './zip-budget';
import { COMIC_ARCHIVE_TOTAL_BYTES } from './archive-size-limits';

export interface ComicArchiveSession {
  pageNames: string[];
  getPageData: (pageIndex: number) => Promise<Uint8Array | undefined>;
  getPageBlob: (pageIndex: number) => Promise<Blob | undefined>;
  close: () => void;
}

let sessionCounter = 0;

/**
 * Read the archive listing and extract only the metadata and cover needed for import.
 */
export async function parseSevenZipComic(
  arrayBuffer: ArrayBuffer,
  fileExtension: 'cbr' | 'cb7',
  budgetOptions?: SevenZipBudgetOptions,
  quiet = false,
): Promise<ComicParseResult> {
  const listing: string[] = [];
  const sevenZip = await createSevenZipInstance((line) => listing.push(line), quiet);
  const FS = sevenZip.FS;

  const sessionId = `parse_${Date.now()}_${++sessionCounter}`;
  const baseDir = `/${sessionId}`;
  const outDir = `${baseDir}/out`;
  const inputFile = `${baseDir}/input.${fileExtension}`;
  const inspectOptions: SevenZipBudgetOptions = {
    ...budgetOptions,
    totalBytes: budgetOptions?.totalBytes ?? COMIC_ARCHIVE_TOTAL_BYTES,
    format: budgetOptions?.format ?? fileExtension.toUpperCase(),
  };

  FS.mkdir(baseDir);
  FS.mkdir(outDir);

  try {
    FS.writeFile(inputFile, new Uint8Array(arrayBuffer));
    const entries = inspectSevenZipArchive(sevenZip, inputFile, listing, inspectOptions)
      .filter(({ path, isDirectory }) => !isDirectory && !shouldIgnoreEntry(path.replace(/\\/g, '/')));
    const images = entries.filter(({ path }) => isImageFileName(path)).sort((a, b) => naturalCompare(a.path, b.path));
    if (images.length === 0) {
      throw new Error(`No readable image files found in the .${fileExtension} archive.`);
    }

    function extractEntry(entry: (typeof entries)[number], maxBytes = entry.size): Uint8Array {
      const outputFile = `${outDir}/${entry.path.replace(/\\/g, '/')}`;
      extractSevenZipWithBudget(
        sevenZip,
        outDir,
        ['x', inputFile, `-o${outDir}`, '-y', '-p-', '-spd', `-i!${entry.path}`],
        {
          totalBytes: maxBytes,
          budget: budgetOptions?.budget,
          format: inspectOptions.format,
        },
      );
      const bytes = FS.readFile(outputFile) as Uint8Array;
      FS.unlink(outputFile);
      return bytes;
    }

    const info = entries.find(({ path }) => /(?:^|[\\/])ComicInfo\.xml$/i.test(path));
    const { metadata, readingDirection, coverImageIndex, bookmarks } =
      info && info.size <= 1024 * 1024
        ? parseComicInfoXml(new TextDecoder().decode(extractEntry(info, 1024 * 1024)), quiet)
        : { metadata: {}, bookmarks: [] };

    const preferredCover = coverImageIndex !== undefined ? images[coverImageIndex] : undefined;
    const coverCandidates = preferredCover
      ? [preferredCover, ...images.filter((candidate) => candidate !== preferredCover)]
      : images;
    let coverImage: string | undefined;
    for (const candidate of coverCandidates.slice(0, 8)) {
      if (candidate.size > ZIP_LIMITS.coverBytes) continue;
      try {
        coverImage = await extractCoverDataUrl(
          extractEntry(candidate, ZIP_LIMITS.coverBytes),
          getImageMimeType(candidate.path),
          quiet,
        );
        if (coverImage) break;
      } catch (error) {
        if (!quiet) console.warn('Could not extract comic cover:', error);
      }
    }
    const imagePaths = images.map(({ path }) => path.replace(/\\/g, '/'));
    return {
      metadata,
      tableOfContents: buildTableOfContents(imagePaths, bookmarks),
      coverImage,
      totalPages: imagePaths.length,
      readingDirection,
      pageFileNames: imagePaths,
    };
  } finally {
    removeDirRecursive(FS, baseDir);
  }
}

/**
 * Opens an active comic archive session for interactive reading.
 * Images remain in MEMFS and are read into Blobs on demand.
 */
export async function openComicArchiveSession(
  arrayBuffer: ArrayBuffer,
  fileExtension: string = '7z',
  budgetOptions?: SevenZipBudgetOptions,
  quiet = false,
): Promise<ComicArchiveSession> {
  const listing: string[] = [];
  const sevenZip = await createSevenZipInstance((line) => listing.push(line), quiet);
  const FS = sevenZip.FS;

  const sessionId = `session_${Date.now()}_${++sessionCounter}`;
  const baseDir = `/${sessionId}`;
  const outDir = `${baseDir}/out`;
  const inputFile = `${baseDir}/input.${fileExtension}`;
  const extractOptions: SevenZipBudgetOptions = {
    ...budgetOptions,
    totalBytes: budgetOptions?.totalBytes ?? COMIC_ARCHIVE_TOTAL_BYTES,
    format: budgetOptions?.format ?? fileExtension.toUpperCase(),
  };

  FS.mkdir(baseDir);
  FS.mkdir(outDir);

  let entries;
  try {
    const bytes = new Uint8Array(arrayBuffer);
    FS.writeFile(inputFile, bytes);
    entries = inspectSevenZipArchive(sevenZip, inputFile, listing, extractOptions);
  } catch (error) {
    removeDirRecursive(FS, baseDir);
    throw error;
  }

  const images = entries.filter((entry) => !entry.isDirectory &&
    isImageFileName(entry.path) && !shouldIgnoreEntry(entry.path))
    .sort((a, b) => naturalCompare(a.path, b.path));
  const imagePaths = images.map((entry) => entry.path);

  if (imagePaths.length === 0) {
    removeDirRecursive(FS, baseDir);
    throw new Error(`No readable image files found in the .${fileExtension} archive.`);
  }

  imagePaths.sort(naturalCompare);

  let isClosed = false;
  const extractedPaths = new Set<string>();

  const readPage = (pageIndex: number): Uint8Array | undefined => {
    if (isClosed || pageIndex < 0 || pageIndex >= images.length) return undefined;
    const entry = images[pageIndex];
    const relPath = entry.path.replace(/\\/g, '/');
    try {
      extractSevenZipWithBudget(
        sevenZip,
        outDir,
        ['x', inputFile, `-o${outDir}`, '-y', '-p-', '-spd', `-i!${entry.path}`],
        {
          ...extractOptions,
          totalBytes: Math.min(extractOptions.totalBytes!, entry.size),
          maxEntryBytes: Math.min(extractOptions.maxEntryBytes ?? ZIP_LIMITS.entryBytes, entry.size),
          // A reread performs bounded work, but the same page contributes
          // decoded output to its parent archive only once.
          budget: extractedPaths.has(entry.path) ? undefined : extractOptions.budget,
        },
      );
      const data = FS.readFile(`${outDir}/${relPath}`) as Uint8Array;
      extractedPaths.add(entry.path);
      return data;
    } finally {
      removeDirRecursive(FS, outDir);
      if (!isClosed) FS.mkdir(outDir);
    }
  };

  return {
    pageNames: imagePaths,
    getPageData: async (pageIndex: number): Promise<Uint8Array | undefined> => {
      return readPage(pageIndex);
    },
    getPageBlob: async (pageIndex: number): Promise<Blob | undefined> => {
      const data = readPage(pageIndex);
      return data ? new Blob([data as BlobPart], { type: getImageMimeType(imagePaths[pageIndex]) }) : undefined;
    },
    close: () => {
      if (!isClosed) {
        isClosed = true;
        removeDirRecursive(FS, baseDir);
      }
    },
  };
}
