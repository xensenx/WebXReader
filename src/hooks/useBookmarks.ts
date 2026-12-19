/**
 * Custom hook for managing bookmarks for a specific book.
 */

import { useState, useEffect, useCallback } from 'react';
import type { Bookmark } from '../types/book';
import { ordinaryReaderData, type ReaderData } from '../features/reader/reader-data';
import { generateId } from '../utils';

interface UseBookmarksResult {
  bookmarks: Bookmark[];
  loading: boolean;
  addBookmark: (data: Omit<Bookmark, 'id' | 'bookId' | 'createdAt'>) => Promise<Bookmark>;
  removeBookmark: (id: string) => Promise<void>;
  updateBookmark: (id: string, partial: Partial<Pick<Bookmark, 'label' | 'selectedText'>>) => Promise<void>;
}

export function useBookmarks(bookId: string, source: ReaderData = ordinaryReaderData): UseBookmarksResult {
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const [loading, setLoading] = useState(true);

  // Load bookmarks on mount
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setBookmarks([]);

    async function load() {
      try {
        const saved = await source.listBookmarks(bookId);
        if (!cancelled) {
          setBookmarks(saved.sort((a, b) => a.createdAt - b.createdAt));
        }
      } catch (err) {
        if (source.kind === 'library') console.error('Failed to load bookmarks:', err);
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

  const addBookmark = useCallback(
    async (data: Omit<Bookmark, 'id' | 'bookId' | 'createdAt'>): Promise<Bookmark> => {
      const bookmark: Bookmark = {
        ...data,
        id: generateId(),
        bookId,
        createdAt: Date.now(),
      };
      await source.saveBookmark(bookmark);
      setBookmarks((prev) => [...prev, bookmark].sort((a, b) => a.createdAt - b.createdAt));
      return bookmark;
    },
    [bookId, source]
  );

  const removeBookmark = useCallback(async (id: string) => {
    await source.deleteBookmark(id);
    setBookmarks((prev) => prev.filter((b) => b.id !== id));
  }, [source]);

  const updateBookmark = useCallback(
    async (id: string, partial: Partial<Pick<Bookmark, 'label' | 'selectedText'>>) => {
      setBookmarks((prev) => {
        const updated = prev.map((b) => {
          if (b.id === id) {
            const newBookmark = { ...b, ...partial };
            // Persist asynchronously
            source.saveBookmark(newBookmark).catch((err) => {
              if (source.kind === 'library') console.error('Failed to update bookmark:', err);
            });
            return newBookmark;
          }
          return b;
        });
        return updated;
      });
    },
    [source]
  );

  return { bookmarks, loading, addBookmark, removeBookmark, updateBookmark };
}
