import { useEffect, useState } from 'react';
import { hasBookContent } from '../core/storage/database';
import type { LibraryBook } from './useBooks';

export function useResumeBook(books: readonly LibraryBook[], enabled: boolean) {
  const [resolvedBookId, setResolvedBookId] = useState<string>();

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const candidates = books.filter((book) => !book.archived &&
      (book.readingStatus === 'reading' || (book.lastOpenedAt ?? 0) > 0))
      .sort((a, b) => (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0));

    async function resolve() {
      for (const book of candidates) {
        const available = await hasBookContent(book.id);
        if (!active) return;
        if (available) {
          setResolvedBookId(book.id);
          return;
        }
      }
      if (active) setResolvedBookId(undefined);
    }

    void resolve().catch(() => { if (active) setResolvedBookId(undefined); });
    return () => { active = false; };
  }, [books, enabled]);

  return enabled && resolvedBookId !== undefined
    ? books.find((book) => book.id === resolvedBookId && !book.archived)
    : undefined;
}
