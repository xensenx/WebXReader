/**
 * Custom hook for managing per-book reader settings merged with global defaults.
 */

import { useState, useEffect, useCallback, useMemo } from 'react';
import type {
  UserSettings,
  BookSettings,
  ReadingMode,
  TextAlignment,
  ComicReadingDirection,
  ComicFitMode,
  ReaderSheetColor,
  BookFormat,
  FormatSettings,
} from '../types/book';
import { DEFAULT_SETTINGS } from '../types/book';
import { normalizeReaderTypography } from '../core/security/reader-typography';
import { ordinaryReaderData, type ReaderData } from '../features/reader/reader-data';

/** The effective reader settings after merging global + per-book overrides */
export interface EffectiveReaderSettings {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  paragraphSpacing: number;
  letterSpacing: number;
  wordSpacing: number;
  textAlign: TextAlignment;
  textIndent: number;
  maxContentWidth: number;
  contentMargin: number;
  readingMode: ReadingMode;
  theme: UserSettings['theme'];
  comicReadingDirection?: ComicReadingDirection;
  comicFitMode?: ComicFitMode;
  rtfPreserveAlignment?: boolean;
  readerSheetColor: ReaderSheetColor;
  expandContent: boolean;
  invertColors?: boolean;
}

/** Fields that can be overridden per-book */
export type ReaderSettingsUpdate = Partial<Omit<EffectiveReaderSettings, 'theme' | 'wordSpacing'>>;

export interface UseReaderSettingsResult {
  settings: EffectiveReaderSettings;
  globalSettings: UserSettings;
  bookOverrides: BookSettings | null;
  loading: boolean;
  isCustomBook: boolean;
  setIsCustomBook: (custom: boolean) => Promise<void>;
  updateReaderSettings: (partial: ReaderSettingsUpdate) => Promise<void>;
  resetBookSettings: () => Promise<void>;
}

function hasCustomOverride(bookOverrides: BookSettings | null, format?: BookFormat): boolean {
  if (!bookOverrides) return false;
  if (bookOverrides.isCustomOverride !== undefined) {
    return bookOverrides.isCustomOverride;
  }
  // When no format is passed (legacy hook usage), any present override is honored.
  return !format;
}

function mergeSettings(
  global: UserSettings,
  bookOverrides: BookSettings | null,
  format?: BookFormat
): EffectiveReaderSettings {
  const hasCustom = hasCustomOverride(bookOverrides, format);
  const fmt = (format && global.formatSettings?.[format]) || undefined;

  return normalizeReaderTypography({
    fontFamily:
      (hasCustom && bookOverrides?.fontFamily !== undefined)
        ? bookOverrides.fontFamily
        : (fmt?.fontFamily ?? global.fontFamily),
    fontSize:
      (hasCustom && bookOverrides?.fontSize !== undefined)
        ? bookOverrides.fontSize
        : (fmt?.fontSize ?? global.fontSize),
    lineHeight:
      (hasCustom && bookOverrides?.lineHeight !== undefined)
        ? bookOverrides.lineHeight
        : (fmt?.lineHeight ?? global.lineHeight),
    paragraphSpacing:
      (hasCustom && bookOverrides?.paragraphSpacing !== undefined)
        ? bookOverrides.paragraphSpacing
        : (fmt?.paragraphSpacing ?? global.paragraphSpacing),
    letterSpacing:
      (hasCustom && bookOverrides?.letterSpacing !== undefined)
        ? bookOverrides.letterSpacing
        : (fmt?.letterSpacing ?? global.letterSpacing),
    wordSpacing: global.wordSpacing,
    textAlign:
      (hasCustom && bookOverrides?.textAlign !== undefined)
        ? bookOverrides.textAlign
        : (fmt?.textAlign ?? global.textAlign),
    textIndent:
      (hasCustom && bookOverrides?.textIndent !== undefined)
        ? bookOverrides.textIndent
        : (fmt?.textIndent ?? global.textIndent),
    maxContentWidth:
      (hasCustom && bookOverrides?.maxContentWidth !== undefined)
        ? bookOverrides.maxContentWidth
        : (fmt?.maxContentWidth ?? global.maxContentWidth),
    contentMargin:
      (hasCustom && bookOverrides?.contentMargin !== undefined)
        ? bookOverrides.contentMargin
        : (fmt?.contentMargin ?? global.contentMargin),
    readingMode:
      (hasCustom && bookOverrides?.readingMode !== undefined)
        ? bookOverrides.readingMode
        : (fmt?.readingMode ?? global.defaultReadingMode),
    theme: global.theme,
    comicReadingDirection:
      (hasCustom && bookOverrides?.comicReadingDirection !== undefined)
        ? bookOverrides.comicReadingDirection
        : (fmt?.comicReadingDirection ?? bookOverrides?.comicReadingDirection),
    comicFitMode:
      (hasCustom && bookOverrides?.comicFitMode !== undefined)
        ? bookOverrides.comicFitMode
        : (fmt?.comicFitMode ?? bookOverrides?.comicFitMode),
    rtfPreserveAlignment:
      (hasCustom && bookOverrides?.rtfPreserveAlignment !== undefined)
        ? bookOverrides.rtfPreserveAlignment
        : (fmt?.rtfPreserveAlignment ?? bookOverrides?.rtfPreserveAlignment ?? true),
    readerSheetColor:
      (hasCustom && bookOverrides?.readerSheetColor !== undefined)
        ? bookOverrides.readerSheetColor
        : (fmt?.readerSheetColor ?? global.readerSheetColor ?? 'paper'),
    expandContent:
      (hasCustom && bookOverrides?.expandContent !== undefined)
        ? bookOverrides.expandContent
        : (fmt?.expandContent ?? global.expandContent ?? false),
    invertColors:
      (hasCustom && bookOverrides?.invertColors !== undefined)
        ? Boolean(bookOverrides.invertColors)
        : Boolean(fmt?.invertColors ?? global.invertColors ?? false),
  }, true);
}

export function useReaderSettings(bookId: string, format?: BookFormat, source: ReaderData = ordinaryReaderData): UseReaderSettingsResult {
  const [globalSettings, setGlobalSettings] = useState<UserSettings>(DEFAULT_SETTINGS);
  const [bookOverrides, setBookOverrides] = useState<BookSettings | null>(null);
  const [loading, setLoading] = useState(true);

  // Load settings on mount
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setBookOverrides(null);

    async function load() {
      try {
        const [global, bookSetting] = await Promise.all([
          source.getSettings(),
          source.getBookSettings(bookId),
        ]);

        if (!cancelled) {
          setGlobalSettings(global ? { ...DEFAULT_SETTINGS, ...global } : DEFAULT_SETTINGS);
          setBookOverrides(bookSetting ?? null);
        }
      } catch (err) {
        if (source.kind === 'library') console.error('Failed to load reader settings:', err);
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    load();

    return () => {
      cancelled = true;
    };
  }, [bookId, source]);

  const settings = useMemo(
    () => mergeSettings(globalSettings, source.kind === 'private' && bookOverrides?.isCustomOverride !== false && bookOverrides
      ? { ...bookOverrides, isCustomOverride: true } : bookOverrides, format),
    [globalSettings, bookOverrides, format, source]
  );

  const isCustomBook = source.kind === 'private' || !format || Boolean(bookOverrides?.isCustomOverride);

  const updateReaderSettings = useCallback(
    async (partial: ReaderSettingsUpdate) => {
      partial = normalizeReaderTypography(partial);
      if (format && !isCustomBook) {
        // Universal format setting for this format
        const currentFmt = globalSettings.formatSettings?.[format] ?? {};
        const updatedFmt: FormatSettings = { ...currentFmt, ...partial };
        const updatedGlobal: UserSettings = {
          ...globalSettings,
          formatSettings: {
            ...(globalSettings.formatSettings ?? {}),
            [format]: updatedFmt,
          },
          updatedAt: Date.now(),
        };

        setGlobalSettings(updatedGlobal);

        try {
          await source.saveSettings(updatedGlobal);
        } catch (err) {
          if (source.kind === 'library') console.error('Failed to save format settings:', err);
        }
      } else {
        // Book-specific override
        const newOverrides: BookSettings = {
          ...(bookOverrides ?? { bookId, updatedAt: Date.now() }),
          bookId,
          ...(format ? { isCustomOverride: true } : {}),
          ...partial,
          updatedAt: Date.now(),
        };

        if (source.kind === 'private') {
          setBookOverrides((current) => ({ ...current, ...partial, bookId,
            updatedAt: newOverrides.updatedAt, isCustomOverride: true }));
        } else setBookOverrides(newOverrides);

        try {
          await source.saveBookSettings(source.kind === 'private'
            ? { ...partial, bookId, updatedAt: newOverrides.updatedAt } : newOverrides);
        } catch (err) {
          if (source.kind === 'library') console.error('Failed to save book settings:', err);
        }
      }
    },
    [bookId, bookOverrides, isCustomBook, format, globalSettings, source]
  );

  const setIsCustomBook = useCallback(
    async (custom: boolean) => {
      if (source.kind === 'private') return;
      if (custom) {
        const snapshot: BookSettings = {
          bookId,
          isCustomOverride: true,
          fontFamily: settings.fontFamily,
          fontSize: settings.fontSize,
          lineHeight: settings.lineHeight,
          paragraphSpacing: settings.paragraphSpacing,
          letterSpacing: settings.letterSpacing,
          textAlign: settings.textAlign,
          textIndent: settings.textIndent,
          maxContentWidth: settings.maxContentWidth,
          contentMargin: settings.contentMargin,
          readingMode: settings.readingMode,
          comicReadingDirection: settings.comicReadingDirection,
          comicFitMode: settings.comicFitMode,
          rtfPreserveAlignment: settings.rtfPreserveAlignment,
          readerSheetColor: settings.readerSheetColor,
          expandContent: settings.expandContent,
          updatedAt: Date.now(),
        };

        setBookOverrides(snapshot);

        try {
          await source.saveBookSettings(snapshot);
        } catch (err) {
          if (source.kind === 'library') console.error('Failed to enable custom book settings:', err);
        }
      } else {
        const reset: BookSettings = {
          bookId,
          isCustomOverride: false,
          updatedAt: Date.now(),
        };

        setBookOverrides(null);

        try {
          await source.saveBookSettings(reset);
        } catch (err) {
          if (source.kind === 'library') console.error('Failed to disable custom book settings:', err);
        }
      }
    },
    [bookId, settings, source]
  );

  const resetBookSettings = useCallback(async () => {
    if (format && !isCustomBook) {
      const nextFormatSettings = { ...(globalSettings.formatSettings || {}) };
      delete nextFormatSettings[format];
      const updatedGlobal: UserSettings = {
        ...globalSettings,
        formatSettings: nextFormatSettings,
        updatedAt: Date.now(),
      };
      setGlobalSettings(updatedGlobal);
      try {
        await source.saveSettings(updatedGlobal);
      } catch (err) {
        if (source.kind === 'library') console.error('Failed to reset format settings:', err);
      }
      return;
    }

    const empty: BookSettings = {
      bookId,
      isCustomOverride: false,
      updatedAt: Date.now(),
    };

    setBookOverrides(null);

    try {
      await source.saveBookSettings(empty, true);
    } catch (err) {
      if (source.kind === 'library') console.error('Failed to reset book settings:', err);
    }
  }, [bookId, format, isCustomBook, globalSettings, source]);

  return {
    settings,
    globalSettings,
    bookOverrides,
    loading,
    isCustomBook,
    setIsCustomBook,
    updateReaderSettings,
    resetBookSettings,
  };
}
