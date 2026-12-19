import { normalizeReaderTypography } from '../../core/security/reader-typography';
import { documentLink } from '../../core/security/url-policy';
import { READING_MODES, SHEET_COLORS, COMIC_DIRECTIONS, COMIC_FIT_MODES } from '../../core/storage/preferences-validation';
import { DANGEROUS_OBJECT_KEYS, isNonNegativeFinite, isPlainObject } from '../../core/storage/record-validation';
import type { Annotation, BookSettings, Bookmark, Chapter, HighlightColor, ReadingProgress } from '../../types/book';

const HIGHLIGHT_COLORS = new Set<HighlightColor>(['yellow', 'green', 'blue', 'pink', 'orange']);
const MAX_CHAPTER_DEPTH = 32;
const MAX_CHAPTER_NODES = 100_000;
const BOOK_SETTING_FIELDS = [
  'bookId', 'updatedAt', 'isCustomOverride', 'readingMode', 'fontFamily', 'fontSize', 'lineHeight',
  'paragraphSpacing', 'letterSpacing', 'textAlign', 'textIndent', 'maxContentWidth', 'contentMargin',
  'readerSheetColor', 'expandContent', 'comicReadingDirection', 'comicFitMode', 'rtfPreserveAlignment', 'invertColors',
] as const satisfies readonly (keyof BookSettings)[];

/** Reader tree bounds protect recursive navigation and rendering of an individual document. */
export function readChapterTree(value: unknown, sanitize: (html: string) => string): Chapter[] {
  let count = 0;
  function readList(items: unknown, depth: number): Chapter[] {
    if (!Array.isArray(items) || depth > MAX_CHAPTER_DEPTH || (count += items.length) > MAX_CHAPTER_NODES) {
      throw new Error('Private reader chapter tree exceeds its limits or is malformed.');
    }
    return items.map((item: unknown) => {
      if (!isPlainObject(item) || typeof item.id !== 'string' || typeof item.title !== 'string'
        || !isNonNegativeFinite(item.level) || !isNonNegativeFinite(item.order)) {
        throw new Error('Malformed private reader chapter.');
      }
      const chapter: Chapter = { id: item.id, title: item.title, level: item.level, order: item.order };
      if (item.content !== undefined) {
        if (typeof item.content !== 'string') throw new Error('Malformed private reader chapter content.');
        chapter.content = sanitize(item.content);
      }
      if (item.href !== undefined) {
        if (typeof item.href !== 'string') throw new Error('Malformed private reader chapter link.');
        const link = documentLink(item.href);
        if (link?.kind === 'internal') chapter.href = link.href;
      }
      if (item.children !== undefined) chapter.children = readList(item.children, depth + 1);
      return chapter;
    });
  }
  return readList(value, 0);
}

function hasLocation(value: Record<string, unknown>) {
  const cfi = value.epubCfi;
  // Keep the existing character safety boundary for references passed to EPUB engines.
  // oxlint-disable-next-line no-control-regex
  return typeof value.chapterId === 'string' && (cfi === undefined || (typeof cfi === 'string' && !/[\x00-\x1f\x7f<>]/.test(cfi)));
}

function isBookRecord(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value) && typeof value.bookId === 'string' && !!value.bookId;
}

function hasEntityId(value: Record<string, unknown>) {
  return typeof value.id === 'string' && !!value.id && !DANGEROUS_OBJECT_KEYS.has(value.id);
}

/** Ordinary reader records are already device-local. Preserve locators and user text verbatim. */
export function readProgress(value: unknown): ReadingProgress | null {
  if (!isBookRecord(value) || !hasLocation(value) || !READING_MODES.has(value.readingMode as ReadingProgress['readingMode'])
    || !isNonNegativeFinite(value.chapterProgress) || value.chapterProgress > 1
    || !isNonNegativeFinite(value.overallProgress) || value.overallProgress > 1
    || !isNonNegativeFinite(value.scrollPosition) || !isNonNegativeFinite(value.pageIndex)
    || !isNonNegativeFinite(value.lastUpdatedAt)) return null;
  return value as unknown as ReadingProgress;
}

export function readBookmark(value: unknown): Bookmark | null {
  if (!isBookRecord(value) || !hasEntityId(value) || !hasLocation(value) || !isNonNegativeFinite(value.position)
    || typeof value.label !== 'string' || typeof value.selectedText !== 'string' || !isNonNegativeFinite(value.createdAt)) return null;
  return value as unknown as Bookmark;
}

export function readAnnotation(value: unknown): Annotation | null {
  if (!isBookRecord(value) || !hasEntityId(value) || !hasLocation(value)
    || !isNonNegativeFinite(value.startOffset) || !isNonNegativeFinite(value.endOffset) || value.endOffset < value.startOffset
    || typeof value.selectedText !== 'string' || typeof value.note !== 'string'
    || typeof value.contextBefore !== 'string' || typeof value.contextAfter !== 'string'
    || !HIGHLIGHT_COLORS.has(value.highlightColor as HighlightColor)
    || !isNonNegativeFinite(value.createdAt) || !isNonNegativeFinite(value.updatedAt)) return null;
  return value as unknown as Annotation;
}

export function readBookSettings(value: unknown): BookSettings | null {
  if (!isBookRecord(value) || !isNonNegativeFinite(value.updatedAt)) return null;
  const { readingMode, readerSheetColor, comicReadingDirection, comicFitMode } = value as unknown as BookSettings;
  if ((readingMode !== undefined && !READING_MODES.has(readingMode))
    || (readerSheetColor !== undefined && !SHEET_COLORS.has(readerSheetColor))
    || (comicReadingDirection !== undefined && !COMIC_DIRECTIONS.has(comicReadingDirection))
    || (comicFitMode !== undefined && !COMIC_FIT_MODES.has(comicFitMode))
    || ['isCustomOverride', 'expandContent', 'rtfPreserveAlignment', 'invertColors']
      .some((key) => value[key] !== undefined && typeof value[key] !== 'boolean')) return null;
  const source = Object.fromEntries(BOOK_SETTING_FIELDS.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]]));
  const settings = normalizeReaderTypography(source as unknown as BookSettings);
  if (BOOK_SETTING_FIELDS.some((key) => settings[key] !== source[key])) return null;
  return settings;
}
