import { normalizeLibraryName } from '../../features/library/library-name';
import { isShelfId } from '../../features/library/shelf-path';
import {
  APP_THEME_OPTIONS,
  DEFAULT_SETTINGS,
  type BookFormat,
  type ComicFitMode,
  type ComicReadingDirection,
  type FormatSettings,
  type LibraryLayout,
  type ReaderSheetColor,
  type ReadingMode,
  type SortDirection,
  type SortField,
  type UserSettings,
} from '../../types/book';
import { normalizeReaderTypography } from '../security/reader-typography';
import { BACKUP_LIMITS } from './backup-limits';
import { isBookFormat, isNonNegativeFinite, isPlainObject, readOwn } from './record-validation';
import { normalizeStorageLimit } from './storage-limits';

export const READING_MODES = new Set<ReadingMode>(['scroll', 'paginated', 'vertical', 'horizontal']);
export const SHEET_COLORS = new Set<ReaderSheetColor>(['paper', 'archive', 'dark']);
const LIBRARY_LAYOUTS = new Set<LibraryLayout>(['grid', 'list']);
const SORT_FIELDS = new Set<SortField>(['custom', 'title', 'author', 'importedAt', 'lastOpenedAt', 'progress']);
const SORT_DIRECTIONS = new Set<SortDirection>(['asc', 'desc']);
export const COMIC_DIRECTIONS = new Set<ComicReadingDirection>(['ltr', 'rtl']);
export const COMIC_FIT_MODES = new Set<ComicFitMode>(['contain', 'width', 'height']);
const APP_THEMES = new Set<string>(APP_THEME_OPTIONS.map(({ value }) => value));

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
  const rawMixedOrder = readOwn(raw, 'customLibraryOrder');
  const mixedOrder = new Set<string>();
  if (Array.isArray(rawMixedOrder)) {
    for (const key of rawMixedOrder) {
      if (typeof key !== 'string') continue;
      if ((key.startsWith('book:') && key.length > 5 && key.length <= BACKUP_LIMITS.maxIdLength + 5) ||
          (key.startsWith('shelf:') && isShelfId(key.slice(6)))) mixedOrder.add(key);
      if (mixedOrder.size >= BACKUP_LIMITS.maxBooks + BACKUP_LIMITS.maxShelves) break;
    }
  }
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
    ...(mixedOrder.size ? { customLibraryOrder: [...mixedOrder] } : {}),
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
