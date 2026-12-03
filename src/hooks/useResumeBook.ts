import { useEffect, useState } from 'react';
import { hasBookContent } from '../core/storage/database';
import type { LibraryBook } from './useBooks';

export function useResumeBook(books: readonly LibraryBook[], enabled: boolean) {
  const [resolved, setResolved] = useState<{ books: readonly LibraryBook[]; book: LibraryBook }>();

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
          setResolved({ books, book });
          return;
        }
      }
      if (active) setResolved(undefined);
    }

    void resolve().catch(() => { if (active) setResolved(undefined); });
    return () => { active = false; };
  }, [books, enabled]);

  return enabled && resolved?.books === books ? resolved.book : undefined;
}
