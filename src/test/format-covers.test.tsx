import { describe, it, expect, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, render, screen, fireEvent, renderHook, waitFor } from '@testing-library/react';
import { getBookCoverSources, getDefaultBookCover, withValidatedStoredBookCover } from '../assets/covers/default-book-cover';
import { getAllFormats } from '../formats/registry';
import { readFileSync } from 'node:fs';
import { BookCoverImage } from '../components/library/BookCoverImage';
import { BookCard } from '../components/library/BookCard';
import { BookList } from '../components/library/BookList';
import { BookDetailsDialog } from '../components/library/BookDetailsDialog';
import { invalidateBooksCache, useBooks } from '../hooks/useBooks';
import { addBook, clearDatabase, getBook, getCover, markBookOpened, saveCover, updateBookAndCover } from '../core/storage/database';
import type { Book } from '../types/book';

describe('Format fallback covers', () => {
  const dummyTxtBook: Book = {
    id: 'test-txt-book-1',
    title: 'War of the Worlds',
    author: 'H. G. Wells',
    description: 'A science fiction novel.',
    language: 'en',
    publisher: 'Heinemann',
    publicationDate: '1898',
    identifiers: {},
    sourceFormat: 'txt',
    originalFilename: 'war_of_the_worlds.txt',
    fileSize: 10240,
    contentHash: 'hash123',
    importedAt: Date.now(),
    updatedAt: Date.now(),
    userTags: [],
    userRating: null,
    favorite: false,
    archived: false,
    readingStatus: 'reading',
    lastOpenedAt: Date.now(),
    tableOfContents: [],
    totalChapters: 5,
  };

  const txtCover = getDefaultBookCover('txt');
  const pngCover = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  it('reuses a hydrated cover for display but validates a fresh persisted copy', () => {
    const decode = vi.spyOn(globalThis, 'atob');
    try {
      const persisted = { ...dummyTxtBook, coverImage: ` ${pngCover} ` };
      const hydrated = withValidatedStoredBookCover(persisted);
      expect(hydrated.coverImage).toBe(pngCover);
      expect(getBookCoverSources(hydrated)).toEqual([pngCover, txtCover]);
      expect(getBookCoverSources(hydrated)).toEqual([pngCover, txtCover]);
      expect(decode).toHaveBeenCalledTimes(1);

      const reloaded = withValidatedStoredBookCover({ ...persisted });
      expect(getBookCoverSources(reloaded)).toEqual([pngCover, txtCover]);
      expect(decode).toHaveBeenCalledTimes(2);
    } finally {
      decode.mockRestore();
    }
  });

  it('revalidates replaced covers and rejects a changed original with a mismatched MIME', () => {
    const book: Book = { ...dummyTxtBook, coverImage: 'blob:replacement', originalCoverImage: pngCover };
    expect(getBookCoverSources(book)).toEqual(['blob:replacement', pngCover, txtCover]);

    book.originalCoverImage = pngCover.replace('image/png', 'image/jpeg');
    expect(getBookCoverSources(book)).toEqual(['blob:replacement', txtCover]);

    book.coverImage = 'javascript:alert(1)';
    book.originalCoverImage = pngCover;
    expect(getBookCoverSources(book)).toEqual([txtCover]);

    book.coverImage = pngCover;
    book.sourceFormat = 'epub';
    expect(getBookCoverSources(book)).toEqual([pngCover, '/covers/epub-default-cover.svg']);
    book.coverImage = undefined;
    expect(getBookCoverSources(book)).toEqual(['/covers/epub-default-cover.svg']);
  });

  it('maps all 20 registered formats to distinct portrait SVGs', () => {
    const formats = getAllFormats();
    const urls = formats.map(({ id }) => getBookCoverSources({ sourceFormat: id })[0]);
    expect(new Set(urls).size).toBe(20);
    for (const url of urls) {
      expect(url).toMatch(/^\/covers\/[a-z0-9]+-default-cover\.svg$/);
      const svg = readFileSync(`public${url}`, 'utf8');
      expect(svg).toContain('<svg');
      expect(svg).toMatch(/width="1200"[\s\S]*height="1800"|height="1800"[\s\S]*width="1200"/);
    }
  });

  it('tries the custom cover, extracted cover, and format SVG in that order', () => {
    const book = { sourceFormat: 'png' as const, coverImage: 'blob:custom', originalCoverImage: 'blob:original' };
    render(<BookCoverImage book={book} alt="PNG cover" placeholder={<span>Placeholder</span>} />);
    const img = () => screen.getByRole('img', { name: 'PNG cover' });
    expect(img()).toHaveAttribute('src', 'blob:custom');
    fireEvent.error(img());
    expect(img()).toHaveAttribute('src', 'blob:original');
    fireEvent.error(img());
    expect(img()).toHaveAttribute('src', '/covers/png-default-cover.svg');
    fireEvent.error(img());
    expect(screen.getByText('Placeholder')).toBeInTheDocument();
  });

  it('preserves an existing remote cover URL for a TXT book in useBooks', async () => {
    await clearDatabase();
    invalidateBooksCache();
    await addBook({
      ...dummyTxtBook,
      id: 'txt-with-remote-cover',
      coverImage: 'https://example.com/remote-cover.png',
    });

    await saveCover('txt-with-remote-cover', 'data:image/jpeg;base64,c3RhbGU=');

    const { result } = renderHook(() => useBooks());
    await waitFor(() => expect(result.current.loading).toBe(false));

    const loaded = result.current.books.find((b) => b.id === 'txt-with-remote-cover');
    expect(loaded?.coverImage).toBe('https://example.com/remote-cover.png');
  });

  it('validates a legacy-store cover when a persisted book cover is rejected', async () => {
    await clearDatabase();
    invalidateBooksCache();
    await addBook({ ...dummyTxtBook, coverImage: 'data:image/png;base64,bm90IGEgcG5n' });
    await saveCover(dummyTxtBook.id, pngCover);

    const { result } = renderHook(() => useBooks());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(getBookCoverSources(result.current.books[0])).toEqual([pngCover, txtCover]);
  });

  it('keeps a display-rejected stored cover when library flags change', async () => {
    await clearDatabase();
    invalidateBooksCache();
    const storedCover = 'data:image/jpeg;base64,' + pngCover.slice('data:image/png;base64,'.length);
    await addBook({ ...dummyTxtBook, coverImage: storedCover, lastOpenedAt: 1 });

    const { result } = renderHook(() => useBooks());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.books[0].coverImage).toBeUndefined();
    // A later open must not be reverted by a stale library list item.
    await markBookOpened(dummyTxtBook.id);

    await act(async () => { await result.current.toggleFavorite(dummyTxtBook.id); });
    await act(async () => { await result.current.toggleArchive(dummyTxtBook.id); });
    await act(async () => { await result.current.updateReadingStatus(dummyTxtBook.id, 'completed'); });

    const stored = await getBook(dummyTxtBook.id);
    expect(stored).toMatchObject({ coverImage: storedCover, favorite: true, archived: true, readingStatus: 'completed' });
    expect(stored?.lastOpenedAt).toBeGreaterThan(1);
    expect(stored).not.toHaveProperty('readingProgress');
  });

  it('displays a sanitized copy of a legacy SVG cover and keeps the stored original', async () => {
    await clearDatabase();
    invalidateBooksCache();
    // Saved by earlier versions: the archive's raw SVG, which the sanitizer rewrites.
    const legacySvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" onload="alert(1)">' +
      '<script>alert(2)</script><rect width="10" height="10" fill="#123456"/></svg>';
    const storedCover = 'data:image/svg+xml;base64,' + Buffer.from(legacySvg).toString('base64');
    await addBook({ ...dummyTxtBook, sourceFormat: 'epub', coverImage: storedCover });
    await saveCover(dummyTxtBook.id, storedCover);

    const { result } = renderHook(() => useBooks());
    await waitFor(() => expect(result.current.loading).toBe(false));
    const display = result.current.books[0].coverImage!;
    expect(display).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(display).not.toBe(storedCover);
    const markup = Buffer.from(display.slice('data:image/svg+xml;base64,'.length), 'base64').toString();
    expect(markup).toContain('rect');
    expect(markup).not.toMatch(/script|onload/i);
    // The display copy is itself a stable, valid stored cover.
    expect(getBookCoverSources(result.current.books[0])[0]).toBe(display);

    await act(async () => { await result.current.toggleFavorite(dummyTxtBook.id); });
    expect((await getBook(dummyTxtBook.id))?.coverImage).toBe(storedCover);

    // Saving details with the unchanged display copy keeps the stored value.
    const { readingProgress: _progress, ...listed } = result.current.books[0];
    await updateBookAndCover({ ...listed, title: 'Renamed' }, listed.coverImage);
    expect(await getBook(dummyTxtBook.id)).toMatchObject({ title: 'Renamed', coverImage: storedCover });
    expect((await getCover(dummyTxtBook.id))?.data).toBe(storedCover);
  });

  it('renders default TXT thumbnail in BookCard component', () => {
    const { container } = render(
      <BookCard
        book={dummyTxtBook}
        onOpen={vi.fn()}
        selectionMode={false}
        selected={false}
        onToggleSelection={vi.fn()}
      />
    );

    const img = container.querySelector('img');
    expect(img).toBeInTheDocument();
    expect(img).toHaveAttribute('src', txtCover);
    expect(screen.queryByText('W')).not.toBeInTheDocument(); // Does not show fallback initial
  });

  it('renders default TXT thumbnail in BookList component', () => {
    const { container } = render(
      <BookList
        book={dummyTxtBook}
        onOpen={vi.fn()}
        selectionMode={false}
        selected={false}
        onToggleSelection={vi.fn()}
      />
    );

    const img = container.querySelector('img');
    expect(img).toBeInTheDocument();
    expect(img).toHaveAttribute('src', txtCover);
  });

  it('resets a custom cover to the format fallback without saving the built-in SVG', async () => {
    const handleSave = vi.fn();
    const book = { ...dummyTxtBook, coverImage: 'blob:custom', originalCoverImage: null };
    render(<BookDetailsDialog isOpen book={book} onClose={vi.fn()} onSave={handleSave} />);

    expect(screen.getByRole('img', { name: /cover for war of the worlds/i })).toHaveAttribute('src', 'blob:custom');
    fireEvent.click(screen.getByRole('button', { name: 'Reset to default' }));
    expect(screen.getByRole('img', { name: /cover for war of the worlds/i })).toHaveAttribute('src', txtCover);
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(handleSave).toHaveBeenCalledWith(expect.objectContaining({
      coverImage: undefined, originalCoverImage: null,
    })));
  });
});
