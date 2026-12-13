import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { BookPicker } from '../components/common/BookPicker';
import { ShelfBreadcrumb } from '../components/library/ShelfBreadcrumb';
import breadcrumbStyles from '../components/library/ShelfBreadcrumb.module.css';
import type { LibraryBook } from '../hooks/useBooks';

function makeBook(id: string, title: string, overrides: Partial<LibraryBook> = {}): LibraryBook {
  return {
    id,
    title,
    author: 'Writer',
    description: '',
    language: '',
    publisher: '',
    publicationDate: '',
    identifiers: {},
    sourceFormat: 'txt',
    originalFilename: `${id}.txt`,
    fileSize: 100,
    contentHash: id,
    importedAt: 1,
    updatedAt: 1,
    userTags: [],
    userRating: null,
    favorite: false,
    archived: false,
    readingStatus: 'unread',
    lastOpenedAt: null,
    readingProgress: 0,
    totalChapters: 1,
    tableOfContents: [],
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

describe('BookPicker shared component', () => {
  it('supports search, grid/list layout switching, ordered selection, and generic badges/labels', async () => {
    const books = [
      makeBook('a', 'Alpha'),
      makeBook('b', 'Beta'),
    ];
    const onApply = vi.fn();
    const onCancel = vi.fn();

    render(
      <BookPicker
        books={books}
        selectedIds={[]}
        initialLayout="grid"
        requireSelection
        onApply={onApply}
        onCancel={onCancel}
        getBadgeLabel={(book) => (book.id === 'b' ? 'Volume 2' : undefined)}
        itemLabels={new Map([['a', 'Shelf: Classics']])}
        applyLabel="Confirm pick"
      />,
    );

    const confirm = screen.getByRole('button', { name: 'Confirm pick' });
    expect(confirm).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('0 selected');

    fireEvent.click(screen.getByRole('checkbox', { name: /Beta/ }));
    expect(confirm).toBeEnabled();
    expect(screen.getByText('Volume 2')).toBeInTheDocument();
    expect(screen.getByText('Shelf: Classics')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'List view' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Search title or filename' }), { target: { value: 'Alpha' } });
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: /Beta/ })).toBeNull());

    const alpha = screen.getByRole('checkbox', { name: /Alpha/ });
    fireEvent.click(alpha);
    expect(alpha).toHaveAttribute('aria-description', 'Selection position 2');
    expect(screen.getByRole('status')).toHaveTextContent('2 selected');

    fireEvent.click(confirm);
    expect(onApply).toHaveBeenCalledWith(['b', 'a']);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('allows empty submission when requireSelection is false', () => {
    const onApply = vi.fn();
    render(
      <BookPicker
        books={[makeBook('a', 'Alpha')]}
        selectedIds={[]}
        initialLayout="grid"
        requireSelection={false}
        onApply={onApply}
        onCancel={vi.fn()}
        applyLabel="Create"
      />,
    );

    const create = screen.getByRole('button', { name: 'Create' });
    expect(create).toBeEnabled();
    fireEvent.click(create);
    expect(onApply).toHaveBeenCalledWith([]);
  });
});

describe('ShelfBreadcrumb component', () => {
  it('renders a button-styled Library link, chevron separator, and matching-weight Shelf heading without !important', () => {
    const onNavigateRoot = vi.fn();
    const longName = 'A Very Long Shelf Name That Should Truncate Gracefully On Narrow Viewports';

    render(
      <MemoryRouter>
        <ShelfBreadcrumb shelfName={longName} onNavigateRoot={onNavigateRoot} />
      </MemoryRouter>,
    );

    const nav = screen.getByRole('navigation', { name: 'Library location' });
    const link = within(nav).getByRole('link', { name: 'Library' });
    const heading = within(nav).getByRole('heading', { name: longName, level: 1 });
    const chevron = nav.querySelector('svg');

    expect(link).toHaveAttribute('href', '/');
    expect(link).toHaveClass(breadcrumbStyles.rootLink);
    expect(chevron).toBeInTheDocument();
    expect(chevron).toHaveAttribute('aria-hidden', 'true');
    expect(nav).not.toHaveTextContent('/');
    expect(heading).toHaveAttribute('aria-current', 'page');
    expect(heading).toHaveAttribute('title', longName);
    expect(heading).toHaveClass(breadcrumbStyles.current);

    fireEvent.click(link);
    expect(onNavigateRoot).toHaveBeenCalledTimes(1);

    const css = readFileSync(resolve(process.cwd(), 'src/components/library/ShelfBreadcrumb.module.css'), 'utf8');
    expect(css).not.toContain('!important');
    expect(css).toContain('font-size: var(--text-md);');
    expect(css).toContain('font-weight: 500;');
  });
});
