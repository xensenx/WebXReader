/**
 * Schema, resource-budget, and sanitization boundary for untrusted JSON backups
 * and persisted user/book preference records.
 */

import { getStoredBookCover } from '../../assets/covers/default-book-cover';
import { normalizeLibraryName } from '../../features/library/library-name';
import { getFormat } from '../../formats/registry';
import {
  APP_THEME_OPTIONS,
  DEFAULT_SETTINGS,
  type Annotation,
  type BackupBookContent,
  type BackupData,
  type Book,
  type BookContent,
  type BookFormat,
  type BookSettings,
  type Bookmark,
  type Chapter,
  type ComicFitMode,
  type ComicReadingDirection,
  type FormatSettings,
  type HighlightColor,
  type LibraryLayout,
  type ReaderSheetColor,
  type ReadingMode,
  type ReadingProgress,
  type ReadingStatus,
  type SortDirection,
  type SortField,
  type UserSettings,
} from '../../types/book';
import { COVER_LIMITS } from '../parsing/embedded-raster';
import { normalizeReaderTypography } from '../security/reader-typography';
import { documentLink, rasterDataUrl } from '../security/url-policy';
import { MAX_JSON_BACKUP_BYTES, normalizeStorageLimit } from './storage-limits';

export const BACKUP_LIMITS = {
  maxJsonBytes: MAX_JSON_BACKUP_BYTES,
  maxDecodedBytes: MAX_JSON_BACKUP_BYTES,
  maxBooks: 10_000,
  maxContents: 10_000,
  maxProgress: 10_000,
  maxBookSettings: 10_000,
  maxSeries: 10_000,
  maxBookmarks: 100_000,
  maxAnnotations: 100_000,
  maxTocDepth: 32,
  maxTocNodesPerBook: 5_000,
  maxChaptersPerBook: 5_000,
  maxTotalChapters: 100_000,
  maxAppVersionLength: 64,
  maxIdLength: 256,
  maxTitleLength: 2048,
  maxShortFieldLength: 1024,
  maxDescriptionLength: 100_000,
  maxNoteLength: 100_000,
  maxTagLength: 128,
  maxTagsPerBook: 100,
  maxIdentifiersPerBook: 50,
  maxCoverBytes: COVER_LIMITS.maxUploadBytes,
} as const;

/** The JSON file ceiling applies to UTF-8 bytes, including base64 and escaping. */
export function assertBackupJsonSize(json: string, maxBytes = BACKUP_LIMITS.maxJsonBytes): void {
  let bytes = 0;
  for (let index = 0; index < json.length; index++) {
    const code = json.charCodeAt(index);
    if (code < 0x80) bytes++;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < json.length &&
      json.charCodeAt(index + 1) >= 0xdc00 && json.charCodeAt(index + 1) <= 0xdfff) {
      bytes += 4;
      index++;
    } else bytes += 3;
    if (bytes > maxBytes) throw new Error('Backup exceeds the 100 MB JSON limit. Export books individually.');
  }
}

export function assertBackupRecordCounts(backup: BackupData): void {
  validateBackupEnvelope(backup);
}

/** Preflight exported content without decoding the original document again. */
export function validateExportContentStructure(
  candidate: unknown,
  chapterCountState: { count: number; maxTotal: number },
): void {
  if (!isPlainObject(candidate)) throw new Error('Invalid content payload in backup');
  const bookId = readOwn(candidate, 'bookId');
  const format = readOwn(candidate, 'format');
  const rawText = readOwn(candidate, 'rawText');
  const chapters = readOwn(candidate, 'chapters');
  const base64 = readOwn(candidate, 'originalFileBase64');
  if (typeof bookId !== 'string' || !bookId || bookId.length > BACKUP_LIMITS.maxIdLength ||
    !isBookFormat(format) || (rawText !== undefined && typeof rawText !== 'string') ||
    (base64 !== undefined && (typeof base64 !== 'string' || base64.length % 4 !== 0 || !/^[a-z\d+/]*={0,2}$/i.test(base64)))) {
    throw new Error('Invalid content payload in backup');
  }
  if (chapters !== undefined) {
    const checked = validateChapterTree(chapters, {
      format, maxNodes: BACKUP_LIMITS.maxChaptersPerBook, countState: chapterCountState,
    });
    if (checked.status === 'malformed') throw new Error('Invalid content payload in backup');
    if (checked.status === 'limit-exceeded') throw new Error(checked.reason);
  }
}

export const DANGEROUS_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const READING_STATUSES = new Set<ReadingStatus>(['unread', 'reading', 'completed']);
const READING_MODES = new Set<ReadingMode>(['scroll', 'paginated', 'vertical', 'horizontal']);
const SHEET_COLORS = new Set<ReaderSheetColor>(['paper', 'archive', 'dark']);
const LIBRARY_LAYOUTS = new Set<LibraryLayout>(['grid', 'list']);
const SORT_FIELDS = new Set<SortField>(['custom', 'title', 'author', 'importedAt', 'lastOpenedAt', 'progress']);
const SORT_DIRECTIONS = new Set<SortDirection>(['asc', 'desc']);
const HIGHLIGHT_COLORS = new Set<HighlightColor>(['yellow', 'green', 'blue', 'pink', 'orange']);
const COMIC_DIRECTIONS = new Set<ComicReadingDirection>(['ltr', 'rtl']);
const COMIC_FIT_MODES = new Set<ComicFitMode>(['contain', 'width', 'height']);
const APP_THEMES = new Set<string>(APP_THEME_OPTIONS.map(({ value }) => value));

type SanitizeBookChapter = typeof import('../parsing/sanitize-reader-html').sanitizeBookChapter;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function readOwn<T = unknown>(obj: Record<string, unknown>, key: string): T | undefined {
  if (DANGEROUS_OBJECT_KEYS.has(key) || !Object.hasOwn(obj, key)) return undefined;
  return obj[key] as T;
}

export function isBookFormat(value: unknown): value is BookFormat {
  return typeof value === 'string' && !DANGEROUS_OBJECT_KEYS.has(value) && Boolean(getFormat(value as BookFormat));
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function normalizeStringField(value: unknown, maxLength: number, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

function normalizeOptionalSafeRef(value: unknown, maxLength = BACKUP_LIMITS.maxShortFieldLength): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  // Reject control characters or angle brackets in persisted location identifiers such as epubCfi.
  // oxlint-disable-next-line no-control-regex
  if (!trimmed || trimmed.length > maxLength || /[\x00-\x1f\x7f<>]/.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizeChapterHref(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > BACKUP_LIMITS.maxShortFieldLength) return undefined;
  const link = documentLink(value);
  return link?.kind === 'internal' ? link.href : undefined;
}

export function sanitizeRestoredCover(cover: unknown): string | undefined {
  if (typeof cover !== 'string') return undefined;
  const trimmed = cover.trim();
  if (!trimmed || trimmed.length > BACKUP_LIMITS.maxCoverBytes * 2) return undefined;

  // Enforce strict local-only persisted resource boundary: reject external http(s), blob:, file:, javascript:, etc.
  if (!trimmed.startsWith('data:')) return undefined;

  const stored = getStoredBookCover(trimmed);
  if (!stored) return undefined;

  if (stored.startsWith('data:image/svg+xml;base64,')) {
    // getStoredBookCover already ran sanitizeSvgMarkup and verified sanitized === decoded markup.
    return BufferSizeWithinLimit(stored.length - 'data:image/svg+xml;base64,'.length, BACKUP_LIMITS.maxCoverBytes)
      ? stored
      : undefined;
  }

  return rasterDataUrl(stored, {
    maxBytes: BACKUP_LIMITS.maxCoverBytes,
    maxDimension: COVER_LIMITS.maxDimension,
    maxPixels: COVER_LIMITS.maxPixels,
  });
}

function BufferSizeWithinLimit(base64Length: number, maxBytes: number): boolean {
  return Math.floor((base64Length * 3) / 4) <= maxBytes;
}

export function fromBase64Validated(value: string): ArrayBuffer {
  if (!value) return new ArrayBuffer(0);
  if (
    value.length % 4 !== 0 ||
    !/^[a-z\d+/]+={0,2}$/i.test(value)
  ) {
    throw new Error('Invalid base64 payload in backup.');
  }
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes.buffer;
}

function normalizeIdentifiers(raw: unknown): Record<string, string> {
  if (!isPlainObject(raw)) return {};
  const result: Record<string, string> = {};
  let count = 0;
  for (const key of Object.keys(raw)) {
    if (DANGEROUS_OBJECT_KEYS.has(key) || !key || key.length > BACKUP_LIMITS.maxShortFieldLength) continue;
    const val = raw[key];
    if (typeof val !== 'string') continue;
    result[key] = normalizeStringField(val, BACKUP_LIMITS.maxShortFieldLength);
    count++;
    if (count >= BACKUP_LIMITS.maxIdentifiersPerBook) break;
  }
  return result;
}

function normalizeUserTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, BACKUP_LIMITS.maxTagLength);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    tags.push(trimmed);
    if (tags.length >= BACKUP_LIMITS.maxTagsPerBook) break;
  }
  return tags;
}

interface ChapterTreeValidationOptions {
  format: BookFormat;
  sanitizeChapter?: SanitizeBookChapter;
  maxNodes: number;
  countState: { count: number; maxTotal: number };
}

type ChapterTreeResult =
  | { status: 'ok'; chapters: Chapter[]; count: number }
  | { status: 'malformed' }
  | { status: 'limit-exceeded'; reason: string };

function validateChapterTree(
  list: unknown,
  options: ChapterTreeValidationOptions,
): ChapterTreeResult {
  if (!Array.isArray(list)) return { status: 'malformed' };

  let localCount = 0;
  const walk = (items: unknown[], depth: number): Chapter[] | 'malformed' | { limitError: string } => {
    if (depth > BACKUP_LIMITS.maxTocDepth) {
      return { limitError: `Backup table of contents exceeds maximum nesting depth (${BACKUP_LIMITS.maxTocDepth}).` };
    }
    const output: Chapter[] = [];
    for (const item of items) {
      if (!isPlainObject(item)) return 'malformed';
      localCount++;
      options.countState.count++;
      if (localCount > options.maxNodes || options.countState.count > options.countState.maxTotal) {
        return { limitError: 'Backup contains too many chapters or TOC entries.' };
      }

      const id = readOwn(item, 'id');
      const title = readOwn(item, 'title');
      const level = readOwn(item, 'level');
      const order = readOwn(item, 'order');
      const rawContent = readOwn(item, 'content');
      const rawHref = readOwn(item, 'href');
      const rawChildren = readOwn(item, 'children');

      if (
        typeof id !== 'string' ||
        id.length > BACKUP_LIMITS.maxIdLength ||
        typeof title !== 'string' ||
        title.length > BACKUP_LIMITS.maxTitleLength ||
        typeof level !== 'number' ||
        !Number.isFinite(level) ||
        level < 0 ||
        level > BACKUP_LIMITS.maxTocDepth * 4 ||
        typeof order !== 'number' ||
        !Number.isFinite(order) ||
        order < 0
      ) {
        return 'malformed';
      }
      if (rawContent !== undefined && typeof rawContent !== 'string') return 'malformed';
      if (rawHref !== undefined && typeof rawHref !== 'string') return 'malformed';
      if (rawChildren !== undefined && !Array.isArray(rawChildren)) return 'malformed';

      let children: Chapter[] | undefined;
      if (rawChildren) {
        const parsedChildren = walk(rawChildren, depth + 1);
        if (parsedChildren === 'malformed' || !Array.isArray(parsedChildren)) return parsedChildren;
        children = parsedChildren;
      }

      const href = rawHref === undefined ? undefined : sanitizeChapterHref(rawHref);
      const chapter: Chapter = {
        id,
        title,
        level: Math.trunc(level),
        order: Math.trunc(order),
      };
      if (rawContent !== undefined) {
        chapter.content = options.sanitizeChapter
          ? options.sanitizeChapter(rawContent, options.format)
          : rawContent;
      }
      if (href !== undefined) chapter.href = href;
      if (children !== undefined) chapter.children = children;
      output.push(chapter);
    }
    return output;
  };

  const walked = walk(list, 0);
  if (walked === 'malformed') return { status: 'malformed' };
  if (!Array.isArray(walked)) return { status: 'limit-exceeded', reason: walked.limitError };
  return { status: 'ok', chapters: walked, count: localCount };
}

function normalizeFormatSettings(raw: unknown): Partial<Record<BookFormat, FormatSettings>> {
  if (!isPlainObject(raw)) return {};
  const result: Partial<Record<BookFormat, FormatSettings>> = {};
  for (const formatKey of Object.keys(raw)) {
    if (!isBookFormat(formatKey)) continue;
    const rawPrefs = raw[formatKey];
    if (!isPlainObject(rawPrefs)) continue;

    const picked: FormatSettings = {};
    const fontFamily = readOwn(rawPrefs, 'fontFamily');
    const fontSize = readOwn(rawPrefs, 'fontSize');
    const lineHeight = readOwn(rawPrefs, 'lineHeight');
    const paragraphSpacing = readOwn(rawPrefs, 'paragraphSpacing');
    const letterSpacing = readOwn(rawPrefs, 'letterSpacing');
    const textAlign = readOwn(rawPrefs, 'textAlign');
    const textIndent = readOwn(rawPrefs, 'textIndent');
    const maxContentWidth = readOwn(rawPrefs, 'maxContentWidth');
    const contentMargin = readOwn(rawPrefs, 'contentMargin');
    const readingMode = readOwn(rawPrefs, 'readingMode');
    const comicDirection = readOwn(rawPrefs, 'comicReadingDirection');
    const comicFit = readOwn(rawPrefs, 'comicFitMode');
    const rtfPreserveAlignment = readOwn(rawPrefs, 'rtfPreserveAlignment');
    const sheetColor = readOwn(rawPrefs, 'readerSheetColor');
    const expandContent = readOwn(rawPrefs, 'expandContent');
    const invertColors = readOwn(rawPrefs, 'invertColors');

    if (fontFamily !== undefined) picked.fontFamily = fontFamily as string;
    if (fontSize !== undefined) picked.fontSize = fontSize as number;
    if (lineHeight !== undefined) picked.lineHeight = lineHeight as number;
    if (paragraphSpacing !== undefined) picked.paragraphSpacing = paragraphSpacing as number;
    if (letterSpacing !== undefined) picked.letterSpacing = letterSpacing as number;
    if (textAlign !== undefined) picked.textAlign = textAlign as FormatSettings['textAlign'];
    if (textIndent !== undefined) picked.textIndent = textIndent as number;
    if (maxContentWidth !== undefined) picked.maxContentWidth = maxContentWidth as number;
    if (contentMargin !== undefined) picked.contentMargin = contentMargin as number;
    if (typeof readingMode === 'string' && READING_MODES.has(readingMode as ReadingMode)) {
      picked.readingMode = readingMode as ReadingMode;
    }
    if (typeof comicDirection === 'string' && COMIC_DIRECTIONS.has(comicDirection as ComicReadingDirection)) {
      picked.comicReadingDirection = comicDirection as ComicReadingDirection;
    }
    if (typeof comicFit === 'string' && COMIC_FIT_MODES.has(comicFit as ComicFitMode)) {
      picked.comicFitMode = comicFit as ComicFitMode;
    }
    if (typeof rtfPreserveAlignment === 'boolean') picked.rtfPreserveAlignment = rtfPreserveAlignment;
    if (typeof sheetColor === 'string' && SHEET_COLORS.has(sheetColor as ReaderSheetColor)) {
      picked.readerSheetColor = sheetColor as ReaderSheetColor;
    }
    if (typeof expandContent === 'boolean') picked.expandContent = expandContent;
    if (typeof invertColors === 'boolean') picked.invertColors = invertColors;

    result[formatKey] = normalizeReaderTypography(picked);
  }
  return result;
}

export function normalizeSafeUserSettings(input: unknown): UserSettings {
  const raw = isPlainObject(input) ? input : {};
  const rawTheme = readOwn(raw, 'theme');
  const mappedTheme = rawTheme === 'light' ? 'dark' : rawTheme;
  const theme = typeof mappedTheme === 'string' && APP_THEMES.has(mappedTheme)
    ? (mappedTheme as UserSettings['theme'])
    : DEFAULT_SETTINGS.theme;

  const typography = normalizeReaderTypography(
    {
      fontFamily: readOwn(raw, 'fontFamily') as string | undefined,
      fontSize: readOwn(raw, 'fontSize') as number | undefined,
      lineHeight: readOwn(raw, 'lineHeight') as number | undefined,
      paragraphSpacing: readOwn(raw, 'paragraphSpacing') as number | undefined,
      letterSpacing: readOwn(raw, 'letterSpacing') as number | undefined,
      wordSpacing: readOwn(raw, 'wordSpacing') as number | undefined,
      textAlign: readOwn(raw, 'textAlign') as UserSettings['textAlign'] | undefined,
      textIndent: readOwn(raw, 'textIndent') as number | undefined,
      maxContentWidth: readOwn(raw, 'maxContentWidth') as number | undefined,
      contentMargin: readOwn(raw, 'contentMargin') as number | undefined,
    },
    true,
  );

  const rawGridCols = readOwn(raw, 'libraryGridColumns');
  const libraryGridColumns: UserSettings['libraryGridColumns'] =
    rawGridCols === 5 || rawGridCols === 6 ? rawGridCols : 4;

  const rawMode = readOwn(raw, 'defaultReadingMode');
  const defaultReadingMode =
    typeof rawMode === 'string' && READING_MODES.has(rawMode as ReadingMode)
      ? (rawMode as ReadingMode)
      : DEFAULT_SETTINGS.defaultReadingMode;

  const rawSheet = readOwn(raw, 'readerSheetColor');
  const readerSheetColor =
    typeof rawSheet === 'string' && SHEET_COLORS.has(rawSheet as ReaderSheetColor)
      ? (rawSheet as ReaderSheetColor)
      : DEFAULT_SETTINGS.readerSheetColor;

  const rawLayout = readOwn(raw, 'libraryLayout');
  const libraryLayout =
    typeof rawLayout === 'string' && LIBRARY_LAYOUTS.has(rawLayout as LibraryLayout)
      ? (rawLayout as LibraryLayout)
      : DEFAULT_SETTINGS.libraryLayout;

  const rawSortField = readOwn(raw, 'librarySortField');
  const librarySortField =
    typeof rawSortField === 'string' && SORT_FIELDS.has(rawSortField as SortField)
      ? (rawSortField as SortField)
      : DEFAULT_SETTINGS.librarySortField;

  const rawSortDir = readOwn(raw, 'librarySortDirection');
  const librarySortDirection =
    typeof rawSortDir === 'string' && SORT_DIRECTIONS.has(rawSortDir as SortDirection)
      ? (rawSortDir as SortDirection)
      : DEFAULT_SETTINGS.librarySortDirection;

  const rawCustomOrder = readOwn(raw, 'customBookOrder');
  const customBookOrder: string[] = [];
  if (Array.isArray(rawCustomOrder)) {
    const seenOrderIds = new Set<string>();
    for (const id of rawCustomOrder) {
      if (typeof id !== 'string' || !id || id.length > BACKUP_LIMITS.maxIdLength || seenOrderIds.has(id)) continue;
      seenOrderIds.add(id);
      customBookOrder.push(id);
      if (customBookOrder.length >= BACKUP_LIMITS.maxBooks) break;
    }
  }

  const rawWarningMb = readOwn(raw, 'importSizeWarningMB');
  const importSizeWarningMB =
    typeof rawWarningMb === 'number' && Number.isFinite(rawWarningMb) && rawWarningMb >= 1 && rawWarningMb <= 10240
      ? rawWarningMb
      : DEFAULT_SETTINGS.importSizeWarningMB;

  const rawUpdatedAt = readOwn(raw, 'updatedAt');
  const updatedAt = isNonNegativeFinite(rawUpdatedAt) ? rawUpdatedAt : Date.now();

  const settings: UserSettings = {
    id: 'global',
    theme,
    defaultReadingMode,
    fontFamily: typography.fontFamily ?? DEFAULT_SETTINGS.fontFamily,
    fontSize: typography.fontSize ?? DEFAULT_SETTINGS.fontSize,
    lineHeight: typography.lineHeight ?? DEFAULT_SETTINGS.lineHeight,
    paragraphSpacing: typography.paragraphSpacing ?? DEFAULT_SETTINGS.paragraphSpacing,
    letterSpacing: typography.letterSpacing ?? DEFAULT_SETTINGS.letterSpacing,
    wordSpacing: typography.wordSpacing ?? DEFAULT_SETTINGS.wordSpacing,
    textAlign: typography.textAlign ?? DEFAULT_SETTINGS.textAlign,
    textIndent: typography.textIndent ?? DEFAULT_SETTINGS.textIndent,
    maxContentWidth: typography.maxContentWidth ?? DEFAULT_SETTINGS.maxContentWidth,
    contentMargin: typography.contentMargin ?? DEFAULT_SETTINGS.contentMargin,
    readerSheetColor,
    expandContent:
      typeof readOwn(raw, 'expandContent') === 'boolean'
        ? Boolean(readOwn(raw, 'expandContent'))
        : DEFAULT_SETTINGS.expandContent,
    formatSettings: normalizeFormatSettings(readOwn(raw, 'formatSettings')),
    libraryName: normalizeLibraryName(readOwn(raw, 'libraryName')),
    libraryLayout,
    libraryGridColumns,
    librarySortField,
    librarySortDirection,
    customBookOrder,
    autoDetectChapters:
      typeof readOwn(raw, 'autoDetectChapters') === 'boolean'
        ? Boolean(readOwn(raw, 'autoDetectChapters'))
        : DEFAULT_SETTINGS.autoDetectChapters,
    autoDetectChaptersRtf:
      typeof readOwn(raw, 'autoDetectChaptersRtf') === 'boolean'
        ? Boolean(readOwn(raw, 'autoDetectChaptersRtf'))
        : DEFAULT_SETTINGS.autoDetectChaptersRtf,
    autoDetectChaptersMobi:
      typeof readOwn(raw, 'autoDetectChaptersMobi') === 'boolean'
        ? Boolean(readOwn(raw, 'autoDetectChaptersMobi'))
        : DEFAULT_SETTINGS.autoDetectChaptersMobi,
    autoDetectChaptersAzw3:
      typeof readOwn(raw, 'autoDetectChaptersAzw3') === 'boolean'
        ? Boolean(readOwn(raw, 'autoDetectChaptersAzw3'))
        : DEFAULT_SETTINGS.autoDetectChaptersAzw3,
    autoDetectChaptersDocx:
      typeof readOwn(raw, 'autoDetectChaptersDocx') === 'boolean'
        ? Boolean(readOwn(raw, 'autoDetectChaptersDocx'))
        : DEFAULT_SETTINGS.autoDetectChaptersDocx,
    autoDetectChaptersDoc:
      typeof readOwn(raw, 'autoDetectChaptersDoc') === 'boolean'
        ? Boolean(readOwn(raw, 'autoDetectChaptersDoc'))
        : DEFAULT_SETTINGS.autoDetectChaptersDoc,
    fb2IncludeNotes:
      typeof readOwn(raw, 'fb2IncludeNotes') === 'boolean'
        ? Boolean(readOwn(raw, 'fb2IncludeNotes'))
        : DEFAULT_SETTINGS.fb2IncludeNotes,
    importSizeWarningMB,
    importFileLimitBytes: normalizeStorageLimit(readOwn(raw, 'importFileLimitBytes')),
    librarySizeLimitBytes: normalizeStorageLimit(readOwn(raw, 'librarySizeLimitBytes')),
    invertColors:
      typeof readOwn(raw, 'invertColors') === 'boolean'
        ? Boolean(readOwn(raw, 'invertColors'))
        : DEFAULT_SETTINGS.invertColors,
    updatedAt,
  };

  const sidebarExpanded = readOwn(raw, 'sidebarExpanded');
  if (typeof sidebarExpanded === 'boolean') settings.sidebarExpanded = sidebarExpanded;
  const continueReadingRetracted = readOwn(raw, 'continueReadingRetracted');
  if (typeof continueReadingRetracted === 'boolean') {
    settings.continueReadingRetracted = continueReadingRetracted;
  }

  return settings;
}

export function validateBackupEnvelope(value: unknown): BackupData {
  if (!isPlainObject(value)) {
    throw new Error('Invalid or unsupported backup format');
  }
  const version = readOwn(value, 'version');
  const contentMode = readOwn(value, 'contentMode');
  const exportedAt = readOwn(value, 'exportedAt');
  const appVersion = readOwn(value, 'appVersion');
  const books = readOwn(value, 'books');
  const progress = readOwn(value, 'progress');
  const bookmarks = readOwn(value, 'bookmarks');
  const annotations = readOwn(value, 'annotations');
  const bookSettings = readOwn(value, 'bookSettings');
  const contents = readOwn(value, 'contents');
  const series = readOwn(value, 'series');
  const settings = readOwn(value, 'settings');

  if (
    (version !== 1 && version !== 2) ||
    (contentMode !== undefined && contentMode !== 'complete' && contentMode !== 'partial' && contentMode !== 'metadata-only') ||
    !isNonNegativeFinite(exportedAt) ||
    (appVersion !== undefined && (typeof appVersion !== 'string' || appVersion.length > BACKUP_LIMITS.maxAppVersionLength)) ||
    !Array.isArray(books) ||
    !Array.isArray(progress) ||
    !Array.isArray(bookmarks) ||
    !Array.isArray(annotations) ||
    !Array.isArray(bookSettings) ||
    (contents !== undefined && !Array.isArray(contents)) ||
    (series !== undefined && !Array.isArray(series)) ||
    (settings !== undefined && settings !== null && !isPlainObject(settings))
  ) {
    throw new Error('Invalid or unsupported backup format');
  }

  if (
    books.length > BACKUP_LIMITS.maxBooks ||
    progress.length > BACKUP_LIMITS.maxProgress ||
    bookmarks.length > BACKUP_LIMITS.maxBookmarks ||
    annotations.length > BACKUP_LIMITS.maxAnnotations ||
    bookSettings.length > BACKUP_LIMITS.maxBookSettings ||
    (contents?.length ?? 0) > BACKUP_LIMITS.maxContents ||
    (series?.length ?? 0) > BACKUP_LIMITS.maxSeries
  ) {
    throw new Error('Backup contains too many records.');
  }

  return {
    version,
    contentMode: contentMode as BackupData['contentMode'],
    exportedAt,
    appVersion: typeof appVersion === 'string' ? appVersion : '1.0.0',
    books: books as Book[],
    progress: progress as ReadingProgress[],
    bookmarks: bookmarks as Bookmark[],
    annotations: annotations as Annotation[],
    settings: settings as unknown as UserSettings,
    bookSettings: bookSettings as BookSettings[],
    contents: contents as BackupBookContent[] | undefined,
    series: series as BackupData['series'],
  };
}

export function validateRestoredBook(
  candidate: unknown,
  tocCountState: { count: number; maxTotal: number },
): Book | null {
  if (!isPlainObject(candidate)) return null;

  const id = readOwn(candidate, 'id');
  const title = readOwn(candidate, 'title');
  const contentHash = readOwn(candidate, 'contentHash');
  const sourceFormat = readOwn(candidate, 'sourceFormat');

  if (
    typeof id !== 'string' ||
    !id ||
    id.length > BACKUP_LIMITS.maxIdLength ||
    typeof title !== 'string' ||
    title.length > BACKUP_LIMITS.maxTitleLength ||
    typeof contentHash !== 'string' ||
    contentHash.length > BACKUP_LIMITS.maxShortFieldLength ||
    !isBookFormat(sourceFormat)
  ) {
    return null;
  }

  const rawToc = readOwn(candidate, 'tableOfContents');
  let tableOfContents: Chapter[] = [];
  let tocNodeCount = 0;
  if (rawToc !== undefined) {
    const tocResult = validateChapterTree(rawToc, {
      format: sourceFormat,
      maxNodes: BACKUP_LIMITS.maxTocNodesPerBook,
      countState: tocCountState,
    });
    if (tocResult.status === 'limit-exceeded') {
      throw new Error(tocResult.reason);
    }
    if (tocResult.status === 'malformed') {
      return null;
    }
    tableOfContents = tocResult.chapters;
    tocNodeCount = tocResult.count;
  }

  const now = Date.now();
  const rawImportedAt = readOwn(candidate, 'importedAt');
  const importedAt = isNonNegativeFinite(rawImportedAt) ? rawImportedAt : now;
  const rawUpdatedAt = readOwn(candidate, 'updatedAt');
  const updatedAt = isNonNegativeFinite(rawUpdatedAt) ? rawUpdatedAt : importedAt;
  const rawLastOpened = readOwn(candidate, 'lastOpenedAt');
  const lastOpenedAt = isNonNegativeFinite(rawLastOpened) ? rawLastOpened : null;

  const rawStatus = readOwn(candidate, 'readingStatus');
  const readingStatus: ReadingStatus =
    typeof rawStatus === 'string' && READING_STATUSES.has(rawStatus as ReadingStatus)
      ? (rawStatus as ReadingStatus)
      : 'unread';

  const rawRating = readOwn(candidate, 'userRating');
  const userRating =
    typeof rawRating === 'number' && Number.isFinite(rawRating) && rawRating >= 0 && rawRating <= 5
      ? rawRating
      : null;

  const rawTotalChapters = readOwn(candidate, 'totalChapters');
  const totalChapters =
    typeof rawTotalChapters === 'number' &&
    Number.isFinite(rawTotalChapters) &&
    rawTotalChapters >= 0 &&
    rawTotalChapters <= BACKUP_LIMITS.maxChaptersPerBook
      ? Math.trunc(rawTotalChapters)
      : tocNodeCount;

  const rawFileSize = readOwn(candidate, 'fileSize');
  const fileSize =
    typeof rawFileSize === 'number' &&
    Number.isFinite(rawFileSize) &&
    rawFileSize >= 0 &&
    rawFileSize <= BACKUP_LIMITS.maxJsonBytes * 10
      ? Math.trunc(rawFileSize)
      : 0;

  const coverImage = sanitizeRestoredCover(readOwn(candidate, 'coverImage'));
  const rawOriginalCover = readOwn(candidate, 'originalCoverImage');
  const originalCoverImage =
    rawOriginalCover === null
      ? null
      : rawOriginalCover === undefined
        ? undefined
        : sanitizeRestoredCover(rawOriginalCover);

  const book: Book = {
    id,
    title,
    author: normalizeStringField(readOwn(candidate, 'author'), BACKUP_LIMITS.maxShortFieldLength),
    description: normalizeStringField(readOwn(candidate, 'description'), BACKUP_LIMITS.maxDescriptionLength),
    language: normalizeStringField(readOwn(candidate, 'language'), BACKUP_LIMITS.maxShortFieldLength),
    publisher: normalizeStringField(readOwn(candidate, 'publisher'), BACKUP_LIMITS.maxShortFieldLength),
    publicationDate: normalizeStringField(readOwn(candidate, 'publicationDate'), BACKUP_LIMITS.maxShortFieldLength),
    identifiers: normalizeIdentifiers(readOwn(candidate, 'identifiers')),
    sourceFormat,
    originalFilename: normalizeStringField(readOwn(candidate, 'originalFilename'), BACKUP_LIMITS.maxShortFieldLength),
    fileSize,
    contentHash,
    importedAt,
    updatedAt,
    userTags: normalizeUserTags(readOwn(candidate, 'userTags')),
    userRating,
    favorite: readOwn(candidate, 'favorite') === true,
    archived: readOwn(candidate, 'archived') === true,
    readingStatus,
    lastOpenedAt,
    tableOfContents,
    totalChapters,
  };

  if (coverImage !== undefined) book.coverImage = coverImage;
  if (originalCoverImage !== undefined) book.originalCoverImage = originalCoverImage;

  return book;
}

export function validateAndSanitizeBookContents(
  contents: unknown[] | undefined,
  sanitizeChapter: SanitizeBookChapter,
  bookFormatsById: Map<string, BookFormat>,
): Map<string, BookContent> {
  const result = new Map<string, BookContent>();
  if (!contents?.length) return result;

  let decodedBytes = 0;
  const chapterCountState = { count: 0, maxTotal: BACKUP_LIMITS.maxTotalChapters };

  for (const item of contents) {
    if (!isPlainObject(item)) {
      throw new Error('Invalid content payload in backup');
    }

    const bookId = readOwn(item, 'bookId');
    const format = readOwn(item, 'format');
    const rawText = readOwn(item, 'rawText');
    const rawChapters = readOwn(item, 'chapters');
    const originalFileBase64 = readOwn(item, 'originalFileBase64');

    if (
      typeof bookId !== 'string' ||
      !bookId ||
      bookId.length > BACKUP_LIMITS.maxIdLength ||
      !isBookFormat(format) ||
      (rawText !== undefined && typeof rawText !== 'string') ||
      (originalFileBase64 !== undefined && typeof originalFileBase64 !== 'string')
    ) {
      throw new Error('Invalid content payload in backup');
    }

    // If a corresponding book record was accepted, its declared format must match.
    const expectedFormat = bookFormatsById.get(bookId);
    if (expectedFormat && expectedFormat !== format) {
      throw new Error('Invalid content payload in backup');
    }

    if (typeof originalFileBase64 === 'string' && originalFileBase64.length > 0) {
      decodedBytes += Math.ceil((originalFileBase64.length * 3) / 4);
    }
    if (typeof rawText === 'string') {
      decodedBytes += rawText.length;
    }
    if (decodedBytes > BACKUP_LIMITS.maxDecodedBytes) {
      throw new Error('Backup content exceeds the 100 MB limit.');
    }

    let sanitizedChapters: Chapter[] | undefined;
    if (rawChapters !== undefined) {
      const checked = validateChapterTree(rawChapters, {
        format,
        sanitizeChapter,
        maxNodes: BACKUP_LIMITS.maxChaptersPerBook,
        countState: chapterCountState,
      });
      if (checked.status === 'malformed') {
        throw new Error('Invalid content payload in backup');
      }
      if (checked.status === 'limit-exceeded') {
        throw new Error(checked.reason);
      }
      for (const chapter of checked.chapters) {
        const stack = [chapter];
        while (stack.length) {
          const cur = stack.pop()!;
          decodedBytes += cur.content?.length ?? 0;
          if (cur.children) stack.push(...cur.children);
        }
      }
      if (decodedBytes > BACKUP_LIMITS.maxDecodedBytes) {
        throw new Error('Backup content exceeds the 100 MB limit.');
      }
      sanitizedChapters = checked.chapters;
    }

    // Keep first validated content record per bookId cleanly; do not overwrite with later duplicates.
    if (result.has(bookId)) continue;

    let originalFile: ArrayBuffer | undefined;
    if (typeof originalFileBase64 === 'string' && originalFileBase64.length > 0) {
      try {
        originalFile = fromBase64Validated(originalFileBase64);
      } catch {
        throw new Error(`Invalid content payload for book "${bookId}"`);
      }
    }

    const contentRecord: BookContent = {
      bookId,
      format,
    };
    if (rawText !== undefined) contentRecord.rawText = rawText;
    if (sanitizedChapters !== undefined) contentRecord.chapters = sanitizedChapters;
    if (originalFile !== undefined && format !== 'mht') contentRecord.originalFile = originalFile;

    result.set(bookId, contentRecord);
  }

  return result;
}

export function validateRestoredProgress(candidate: unknown): ReadingProgress | null {
  if (!isPlainObject(candidate)) return null;
  const bookId = readOwn(candidate, 'bookId');
  const chapterId = readOwn(candidate, 'chapterId');
  const chapterProgress = readOwn(candidate, 'chapterProgress');
  const overallProgress = readOwn(candidate, 'overallProgress');

  if (
    typeof bookId !== 'string' ||
    !bookId ||
    bookId.length > BACKUP_LIMITS.maxIdLength ||
    typeof chapterId !== 'string' ||
    chapterId.length > BACKUP_LIMITS.maxShortFieldLength ||
    typeof chapterProgress !== 'number' ||
    !Number.isFinite(chapterProgress) ||
    typeof overallProgress !== 'number' ||
    !Number.isFinite(overallProgress)
  ) {
    return null;
  }

  const rawScroll = readOwn(candidate, 'scrollPosition');
  const rawPage = readOwn(candidate, 'pageIndex');
  const rawMode = readOwn(candidate, 'readingMode');
  const rawCfi = readOwn(candidate, 'epubCfi');
  const rawUpdated = readOwn(candidate, 'lastUpdatedAt');

  const progress: ReadingProgress = {
    bookId,
    chapterId,
    chapterProgress: Math.min(1, Math.max(0, chapterProgress)),
    overallProgress: Math.min(1, Math.max(0, overallProgress)),
    scrollPosition: isNonNegativeFinite(rawScroll) ? rawScroll : 0,
    pageIndex: isNonNegativeFinite(rawPage) ? Math.trunc(rawPage) : 0,
    readingMode:
      typeof rawMode === 'string' && READING_MODES.has(rawMode as ReadingMode)
        ? (rawMode as ReadingMode)
        : 'scroll',
    lastUpdatedAt: isNonNegativeFinite(rawUpdated) ? rawUpdated : Date.now(),
  };

  const epubCfi = normalizeOptionalSafeRef(rawCfi);
  if (epubCfi !== undefined) progress.epubCfi = epubCfi;

  return progress;
}

export function validateRestoredBookmark(candidate: unknown): Bookmark | null {
  if (!isPlainObject(candidate)) return null;
  const id = readOwn(candidate, 'id');
  const bookId = readOwn(candidate, 'bookId');
  const chapterId = readOwn(candidate, 'chapterId');
  const position = readOwn(candidate, 'position');

  if (
    typeof id !== 'string' ||
    !id ||
    id.length > BACKUP_LIMITS.maxIdLength ||
    typeof bookId !== 'string' ||
    !bookId ||
    bookId.length > BACKUP_LIMITS.maxIdLength ||
    typeof chapterId !== 'string' ||
    chapterId.length > BACKUP_LIMITS.maxShortFieldLength ||
    !isNonNegativeFinite(position)
  ) {
    return null;
  }

  const rawUpdated = readOwn(candidate, 'createdAt');
  const bookmark: Bookmark = {
    id,
    bookId,
    chapterId,
    position,
    selectedText: normalizeStringField(readOwn(candidate, 'selectedText'), BACKUP_LIMITS.maxNoteLength),
    label: normalizeStringField(readOwn(candidate, 'label'), BACKUP_LIMITS.maxShortFieldLength),
    createdAt: isNonNegativeFinite(rawUpdated) ? rawUpdated : Date.now(),
  };

  const epubCfi = normalizeOptionalSafeRef(readOwn(candidate, 'epubCfi'));
  if (epubCfi !== undefined) bookmark.epubCfi = epubCfi;

  return bookmark;
}

export function validateRestoredAnnotation(candidate: unknown): Annotation | null {
  if (!isPlainObject(candidate)) return null;
  const id = readOwn(candidate, 'id');
  const bookId = readOwn(candidate, 'bookId');
  const chapterId = readOwn(candidate, 'chapterId');
  const startOffset = readOwn(candidate, 'startOffset');
  const endOffset = readOwn(candidate, 'endOffset');

  if (
    typeof id !== 'string' ||
    !id ||
    id.length > BACKUP_LIMITS.maxIdLength ||
    typeof bookId !== 'string' ||
    !bookId ||
    bookId.length > BACKUP_LIMITS.maxIdLength ||
    typeof chapterId !== 'string' ||
    chapterId.length > BACKUP_LIMITS.maxShortFieldLength ||
    !isNonNegativeFinite(startOffset) ||
    !isNonNegativeFinite(endOffset) ||
    endOffset < startOffset
  ) {
    return null;
  }

  const now = Date.now();
  const rawCreated = readOwn(candidate, 'createdAt');
  const createdAt = isNonNegativeFinite(rawCreated) ? rawCreated : now;
  const rawUpdated = readOwn(candidate, 'updatedAt');
  const updatedAt = isNonNegativeFinite(rawUpdated) ? rawUpdated : createdAt;

  const rawColor = readOwn(candidate, 'highlightColor');
  const highlightColor: HighlightColor =
    typeof rawColor === 'string' && HIGHLIGHT_COLORS.has(rawColor as HighlightColor)
      ? (rawColor as HighlightColor)
      : 'yellow';

  const annotation: Annotation = {
    id,
    bookId,
    chapterId,
    startOffset: Math.trunc(startOffset),
    endOffset: Math.trunc(endOffset),
    selectedText: normalizeStringField(readOwn(candidate, 'selectedText'), BACKUP_LIMITS.maxNoteLength),
    note: normalizeStringField(readOwn(candidate, 'note'), BACKUP_LIMITS.maxNoteLength),
    highlightColor,
    contextBefore: normalizeStringField(readOwn(candidate, 'contextBefore'), BACKUP_LIMITS.maxNoteLength),
    contextAfter: normalizeStringField(readOwn(candidate, 'contextAfter'), BACKUP_LIMITS.maxNoteLength),
    createdAt,
    updatedAt,
  };

  const epubCfi = normalizeOptionalSafeRef(readOwn(candidate, 'epubCfi'));
  if (epubCfi !== undefined) annotation.epubCfi = epubCfi;

  return annotation;
}

export function validateRestoredBookSettings(candidate: unknown): BookSettings | null {
  if (!isPlainObject(candidate)) return null;
  const bookId = readOwn(candidate, 'bookId');
  if (typeof bookId !== 'string' || !bookId || bookId.length > BACKUP_LIMITS.maxIdLength) {
    return null;
  }

  const picked: BookSettings = {
    bookId,
    updatedAt: isNonNegativeFinite(readOwn(candidate, 'updatedAt'))
      ? (readOwn(candidate, 'updatedAt') as number)
      : Date.now(),
  };

  const isCustomOverride = readOwn(candidate, 'isCustomOverride');
  if (typeof isCustomOverride === 'boolean') picked.isCustomOverride = isCustomOverride;

  const readingMode = readOwn(candidate, 'readingMode');
  if (typeof readingMode === 'string' && READING_MODES.has(readingMode as ReadingMode)) {
    picked.readingMode = readingMode as ReadingMode;
  }

  const fontFamily = readOwn(candidate, 'fontFamily');
  if (fontFamily !== undefined) picked.fontFamily = fontFamily as string;
  const fontSize = readOwn(candidate, 'fontSize');
  if (fontSize !== undefined) picked.fontSize = fontSize as number;
  const lineHeight = readOwn(candidate, 'lineHeight');
  if (lineHeight !== undefined) picked.lineHeight = lineHeight as number;
  const paragraphSpacing = readOwn(candidate, 'paragraphSpacing');
  if (paragraphSpacing !== undefined) picked.paragraphSpacing = paragraphSpacing as number;
  const letterSpacing = readOwn(candidate, 'letterSpacing');
  if (letterSpacing !== undefined) picked.letterSpacing = letterSpacing as number;
  const textAlign = readOwn(candidate, 'textAlign');
  if (textAlign !== undefined) picked.textAlign = textAlign as BookSettings['textAlign'];
  const textIndent = readOwn(candidate, 'textIndent');
  if (textIndent !== undefined) picked.textIndent = textIndent as number;
  const maxContentWidth = readOwn(candidate, 'maxContentWidth');
  if (maxContentWidth !== undefined) picked.maxContentWidth = maxContentWidth as number;
  const contentMargin = readOwn(candidate, 'contentMargin');
  if (contentMargin !== undefined) picked.contentMargin = contentMargin as number;

  const readerSheetColor = readOwn(candidate, 'readerSheetColor');
  if (typeof readerSheetColor === 'string' && SHEET_COLORS.has(readerSheetColor as ReaderSheetColor)) {
    picked.readerSheetColor = readerSheetColor as ReaderSheetColor;
  }

  const expandContent = readOwn(candidate, 'expandContent');
  if (typeof expandContent === 'boolean') picked.expandContent = expandContent;

  const comicReadingDirection = readOwn(candidate, 'comicReadingDirection');
  if (typeof comicReadingDirection === 'string' && COMIC_DIRECTIONS.has(comicReadingDirection as ComicReadingDirection)) {
    picked.comicReadingDirection = comicReadingDirection as ComicReadingDirection;
  }

  const comicFitMode = readOwn(candidate, 'comicFitMode');
  if (typeof comicFitMode === 'string' && COMIC_FIT_MODES.has(comicFitMode as ComicFitMode)) {
    picked.comicFitMode = comicFitMode as ComicFitMode;
  }

  const rtfPreserveAlignment = readOwn(candidate, 'rtfPreserveAlignment');
  if (typeof rtfPreserveAlignment === 'boolean') picked.rtfPreserveAlignment = rtfPreserveAlignment;

  const invertColors = readOwn(candidate, 'invertColors');
  if (typeof invertColors === 'boolean') picked.invertColors = invertColors;

  return normalizeReaderTypography(picked);
}
