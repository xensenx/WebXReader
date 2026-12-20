/**
 * Custom hook for managing reading progress with debounced persistence.
 */

import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import type { ReadingProgress } from '../types/book';
import { ordinaryReaderData, type ReaderData } from '../features/reader/reader-data';
import { debounce } from '../utils';
import { BOOK_COMPLETION_THRESHOLD } from '../features/series/series';

interface UseReadingProgressResult {
  progress: ReadingProgress | null;
  loading: boolean;
  updateProgress: (partial: Partial<ReadingProgress>) => void;
  flush: () => void;
  getCurrentProgress: () => ReadingProgress | null;
}

export function useReadingProgress(bookId: string, data: ReaderData = ordinaryReaderData): UseReadingProgressResult {
  const [progress, setProgress] = useState<ReadingProgress | null>(null);
  const [loading, setLoading] = useState(true);
  const progressRef = useRef<ReadingProgress | null>(null);
  const hasPublishedRef = useRef(false);

  // Persist progress to IndexedDB
  const persistProgress = useCallback(async (p: ReadingProgress) => {
    try {
      await data.saveProgress(p);
    } catch (err) {
      if (data.kind === 'library') console.error('Failed to persist reading progress:', err);
    }
  }, [data]);

  // Debounced save (2 second delay)
  const debouncedSave = useMemo(
    () => debounce((...args: unknown[]) => {
      const p = args[0] as ReadingProgress;
      persistProgress(p);
    }, 2000),
    [persistProgress]
  );

  // Load progress on mount
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setProgress(null);
    progressRef.current = null;
    hasPublishedRef.current = false;

    async function load() {
      try {
        const saved = await data.getProgress(bookId);
        if (!cancelled) {
          progressRef.current = saved ?? null;
          setProgress(saved ?? null);
        }
      } catch (err) {
        if (data.kind === 'library') console.error('Failed to load reading progress:', err);
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    load();

    return () => {
      cancelled = true;
      debouncedSave.flush();
      debouncedSave.cancel();
    };
  }, [bookId, data, debouncedSave]);

  const updateProgressFn = useCallback(
    (partial: Partial<ReadingProgress>) => {
      const base: ReadingProgress = progressRef.current ?? {
        bookId,
        chapterId: '',
        chapterProgress: 0,
        overallProgress: 0,
        scrollPosition: 0,
        pageIndex: 0,
        readingMode: 'scroll',
        lastUpdatedAt: Date.now(),
      };
      if (hasPublishedRef.current && progressRef.current?.bookId === bookId &&
          (Object.keys(partial) as (keyof ReadingProgress)[]).every((key) =>
            key === 'lastUpdatedAt' || partial[key] === base[key])) return;
      const updated: ReadingProgress = {
        ...base,
        ...partial,
        bookId,
        lastUpdatedAt: Date.now(),
      };
      hasPublishedRef.current = true;
      progressRef.current = updated;

      // Publish completion even when it falls inside the same rounded percent.
      const prevPercent = Math.round((base.overallProgress || 0) * 100);
      const newPercent = Math.round((updated.overallProgress || 0) * 100);
      const chapterChanged = base.chapterId !== updated.chapterId;
      const pageChanged = base.pageIndex !== updated.pageIndex;
      const completionChanged = (base.overallProgress >= BOOK_COMPLETION_THRESHOLD) !==
        (updated.overallProgress >= BOOK_COMPLETION_THRESHOLD);

      if (prevPercent !== newPercent || chapterChanged || pageChanged || completionChanged) {
        setProgress(updated);
      }

      debouncedSave(updated);
    },
    [bookId, debouncedSave]
  );

  const flush = useCallback(() => {
    debouncedSave.flush();
  }, [debouncedSave]);

  const getCurrentProgress = useCallback(() => progressRef.current, []);

  return { progress, loading, updateProgress: updateProgressFn, flush, getCurrentProgress };
}
