import { afterEach, beforeEach, expect, describe, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import WorkspaceRoutes from '../app/WorkspaceRoutes';
import { SettingsProvider } from '../app/providers/SettingsContext';
import { addBook, clearDatabase, clearSettings } from '../core/storage/database';
import { DEFAULT_LIBRARY_FILTERS, filterLibraryBooks } from '../features/library/library-filters';
import { clearLibraryViewState } from '../features/library/library-state';
import { invalidateBooksCache } from '../hooks/useBooks';
import type { Book } from '../types/book';

function book(overrides: Partial<Book>): Book {
  return {
    id: 'book', title: 'Archive guide', sourceFormat: 'epub', readingStatus: 'unread',
    userTags: ['Guide'], favorite: false, archived: false, userRating: null,
    author: 'A. Writer', language: 'en', publisher: 'Test Press', description: '',
    publicationDate: '', identifiers: {}, originalFilename: 'guide.epub', fileSize: 0,
    contentHash: '', importedAt: 0, updatedAt: 0, lastOpenedAt: null, tableOfContents: [],
    totalChapters: 0,
    ...overrides,
  };
}

const books = [
  book({ id: 'a', title: '\u00c9tude', userTags: [' Fiction '], favorite: true }),
  book({ id: 'b', title: 'Echo', sourceFormat: 'pdf', userTags: ['notes'] }),
  book({ id: 'c', title: 'Evening', sourceFormat: 'html', userTags: ['fiction'], archived: true }),
  book({ id: 'd', title: '1984', sourceFormat: 'pdf', userTags: [], readingStatus: 'completed' }),
];

describe('Library filters', () => {
  beforeEach(async () => {
    await clearDatabase();
    await clearSettings();
    clearLibraryViewState();
    invalidateBooksCache();
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('combines groups with search and allows alternatives within formats and tags', () => {
    expect(filterLibraryBooks(books, {
      ...DEFAULT_LIBRARY_FILTERS,
      statuses: ['unread'],
      formats: ['epub', 'pdf'],
      tags: ['fiction', 'notes'],
      initial: 'E',
      author: 'a. writer',
    }, 'writer').map(({ id }) => id)).toEqual(['a', 'b']);

    expect(filterLibraryBooks(books, {
      ...DEFAULT_LIBRARY_FILTERS,
      archive: 'archived',
      tags: ['fiction'],
    }, '').map(({ id }) => id)).toEqual(['c']);

    expect(filterLibraryBooks(books, {
      ...DEFAULT_LIBRARY_FILTERS,
      initial: '#',
      rating: 'unrated',
    }, '').map(({ id }) => id)).toEqual(['d']);
  });

  it('opens the utility drawer with collapsed filter summaries, expands categories, indicates active filters, and restores focus on Escape', async () => {
    await Promise.all(books.map(addBook));
    render(
      <MemoryRouter>
        <SettingsProvider>
          <WorkspaceRoutes />
        </SettingsProvider>
      </MemoryRouter>,
    );

    await screen.findByRole('button', { name: /Étude by A. Writer/ });
    const trigger = screen.getByRole('button', { name: 'Open tools' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(trigger);

    const panel = screen.getByRole('region', { name: 'Library tools' });
    expect(within(panel).getByTitle('All books')).toBeInTheDocument();
    expect(within(panel).getByText('Formats')).toBeInTheDocument();

    fireEvent.click(within(panel).getByText('Formats'));
    const formats = within(panel).getByRole('group', { name: 'Formats' });
    expect(within(formats).getAllByRole('checkbox')).toHaveLength(20);
    fireEvent.click(within(formats).getByRole('checkbox', { name: 'PDF' }));
    expect(within(panel).getByTitle('PDF')).toBeInTheDocument();
    fireEvent.click(within(formats).getByRole('checkbox', { name: 'EPUB' }));
    expect(within(panel).getByTitle('2 selected')).toBeInTheDocument();
    fireEvent.click(within(formats).getByRole('checkbox', { name: 'EPUB' }));

    fireEvent.click(within(panel).getByText('Reading status'));
    fireEvent.click(within(panel).getByRole('checkbox', { name: 'Unread' }));
    expect(within(panel).getByRole('status')).toHaveTextContent('1 book');

    fireEvent.click(within(panel).getByText('Author'));
    const author = within(panel).getByRole('button', { name: 'Author' });
    fireEvent.keyDown(author, { key: 'ArrowDown' });
    const authorOption = within(screen.getByRole('listbox', { name: 'Author' })).getByRole('option', { selected: true });
    expect(authorOption).toHaveFocus();
    fireEvent.keyDown(authorOption, { key: 'Escape' });
    expect(screen.queryByRole('listbox', { name: 'Author' })).not.toBeInTheDocument();
    expect(author).toHaveFocus();
    expect(panel).toBeInTheDocument();

    fireEvent.click(within(panel).getByText('Rating'));
    const rating = within(panel).getByRole('button', { name: 'Rating' });
    fireEvent.click(rating);
    expect(rating).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(rating, { key: 'Escape' });
    expect(rating).toHaveAttribute('aria-expanded', 'false');
    expect(rating).toHaveFocus();
    expect(panel).toBeInTheDocument();

    fireEvent.keyDown(within(formats).getByRole('checkbox', { name: 'PDF' }), { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'Library tools' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    await waitFor(() => expect(panel).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveAccessibleName('Open tools (filters active)'));

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(within(screen.getByRole('region', { name: 'Library tools' })).getByRole('status')).toHaveTextContent('3 books');
  });

  it('expands and collapses all filter categories globally while tracking manual overrides and preserving active filters', async () => {
    await Promise.all(books.map(addBook));
    render(
      <MemoryRouter>
        <SettingsProvider>
          <WorkspaceRoutes />
        </SettingsProvider>
      </MemoryRouter>,
    );

    await screen.findByRole('button', { name: /Étude by A. Writer/ });
    fireEvent.click(screen.getByRole('button', { name: 'Open tools' }));
    const panel = screen.getByRole('region', { name: 'Library tools' });

    const toggleAll = within(panel).getByRole('button', { name: 'Expand all filters' });
    fireEvent.click(toggleAll);
    expect(within(panel).getByRole('button', { name: 'Collapse all filters' })).toBeInTheDocument();
    expect(within(panel).getByRole('group', { name: 'Formats' })).toBeVisible();
    expect(within(panel).getByRole('group', { name: 'Tags' })).toBeVisible();

    // Activate a filter, then collapse/expand all and verify the filter stays active.
    fireEvent.click(within(panel).getByRole('checkbox', { name: 'PDF' }));
    expect(within(panel).getByRole('status')).toHaveTextContent('2 books');

    // Manually collapsing one category flips global action back to "Expand all filters".
    fireEvent.click(within(panel).getByText('Formats'));
    expect(within(panel).getByRole('button', { name: 'Expand all filters' })).toBeInTheDocument();
    expect(within(panel).getByRole('status')).toHaveTextContent('2 books');

    // Re-expanding that single category restores "Collapse all filters".
    fireEvent.click(within(panel).getByText('Formats'));
    const collapseAll = within(panel).getByRole('button', { name: 'Collapse all filters' });
    fireEvent.click(collapseAll);
    expect(within(panel).getByRole('button', { name: 'Expand all filters' })).toBeInTheDocument();
    expect(within(panel).getByTitle('PDF')).toBeInTheDocument();
    expect(within(panel).getByRole('status')).toHaveTextContent('2 books');
  });
});
