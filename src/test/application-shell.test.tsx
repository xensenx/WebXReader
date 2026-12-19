import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import WorkspaceRoutes from '../app/WorkspaceRoutes';
import { SettingsProvider } from '../app/providers/SettingsContext';
import {
  addBook,
  clearDatabase,
  clearSettings,
  deleteVerifiedLibraryOriginal,
  getLibraryTransferSnapshot,
  getSettings,
  saveBookContent,
  saveProgress,
  saveSeries,
  saveSettings,
} from '../core/storage/database';
import { clearLibraryViewState, getLibraryViewState } from '../features/library/library-state';
import { clearSeriesBrowserState } from '../features/series/series-browser';
import { invalidateBooksCache } from '../hooks/useBooks';
import { useResumeBook } from '../hooks/useResumeBook';
import { DEFAULT_SETTINGS, type Book } from '../types/book';

const searchLabel = 'Search by title, author, or tags';
const navigation = () => within(screen.getByRole('navigation', { name: 'Main navigation' }));
const strip = () => screen.getByRole('contentinfo', { name: 'Continue Reading' });

function renderWorkspace(path = '/') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <SettingsProvider>
        <WorkspaceRoutes />
      </SettingsProvider>
    </MemoryRouter>,
  );
}

function book(id: string, title: string, attributes: Partial<Book> = {}): Book {
  return {
    id, title, author: 'Example Author', description: '', language: '', publisher: '', publicationDate: '',
    identifiers: {}, sourceFormat: 'txt', originalFilename: `${id}.txt`, fileSize: 300, contentHash: id,
    importedAt: 1, updatedAt: 1, userTags: [], userRating: null, favorite: false, archived: false,
    readingStatus: 'unread', lastOpenedAt: null, tableOfContents: [], totalChapters: 1, ...attributes,
  };
}

beforeEach(async () => {
  await clearDatabase();
  await clearSettings();
  clearLibraryViewState();
  clearSeriesBrowserState();
  invalidateBooksCache();
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('keeps library search in the header and narrows results by author or tag', async () => {
  await addBook(book('a', 'Selected title', { author: 'Verne', userTags: ['Adventure'] }));
  await addBook(book('b', 'Other title'));
  const user = userEvent.setup();
  renderWorkspace();

  const header = within(screen.getByRole('banner'));
  const search = header.getByRole('textbox', { name: searchLabel });
  await user.type(search, 'Verne');
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Other title by Example Author' })).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: 'Selected title by Verne' })).toBeInTheDocument();
  await user.clear(search);
  await user.type(search, 'Adventure');
  await waitFor(() => expect(getLibraryViewState().searchQuery).toBe('Adventure'));

  await user.click(navigation().getByRole('link', { name: 'Series' }));
  expect(screen.getByRole('banner')).toBe(header.getByText('WebXReader').closest('header'));
  expect(screen.queryByRole('textbox', { name: searchLabel })).not.toBeInTheDocument();
  expect(header.getByRole('textbox', { name: 'Search series' })).toBeInTheDocument();
  await user.click(navigation().getByRole('link', { name: 'Library' }));
  expect(header.getByRole('textbox', { name: searchLabel })).toHaveValue('Adventure');
});

it('keeps selection active while expanding the sidebar and saves the preferred state', async () => {
  await addBook(book('a', 'Selected title'));
  renderWorkspace();
  await screen.findByRole('button', { name: 'Selected title by Example Author' });
  fireEvent.click(screen.getByRole('button', { name: 'Open tools' }));
  fireEvent.click(screen.getByRole('button', { name: 'Select' }));
  const selected = screen.getByRole('checkbox', { name: 'Selected title by Example Author' });
  fireEvent.click(selected);
  fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }));

  expect(screen.getByRole('button', { name: 'Collapse sidebar' })).toHaveAttribute('aria-expanded', 'true');
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(screen.getByRole('checkbox', { name: 'Selected title by Example Author' })).toBe(selected);
  expect(selected).toBeChecked();
  await waitFor(async () => expect((await getSettings())?.sidebarExpanded).toBe(true));
});

it('shows route-specific actions and hides search, import, and tools on non-tool pages', async () => {
  await saveSeries({ id: 's1', title: 'Sample Series', bookIds: [] });
  renderWorkspace('/');

  const header = within(screen.getByRole('banner'));
  fireEvent.click(header.getByRole('button', { name: 'Import Book' }));
  expect(await screen.findByRole('dialog', { name: /import book/i })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }));

  fireEvent.click(navigation().getByRole('link', { name: 'Series' }));
  expect(header.queryByRole('button', { name: 'Import Book' })).toBeNull();
  expect(header.getByRole('button', { name: 'Create series' })).toBeInTheDocument();
  expect(header.getByRole('button', { name: 'Open tools' })).toBeInTheDocument();

  fireEvent.click(await screen.findByRole('link', { name: /Sample Series/ }));
  expect(header.queryByRole('button', { name: 'Create series' })).toBeNull();
  expect(header.queryByRole('button', { name: /tools/i })).toBeNull();
  expect(header.queryByRole('searchbox')).toBeNull();

  for (const [linkName, expectedTitle] of [
    ['Settings', 'Settings & Library Data'],
    ['Privacy Policy', 'Privacy Policy'],
    ['Terms of Use', 'Terms of Use'],
    ['About', 'About WebXReader'],
    ['Stats', 'Stats'],
    ['Private mode', null],
  ] as const) {
    fireEvent.click(navigation().getByRole('link', { name: linkName }));
    if (expectedTitle) {
      expect(header.getByRole('heading', { level: 1, name: expectedTitle })).toBeInTheDocument();
      expect(header.queryByText('WebXReader')).toBeNull();
      expect(header.queryByRole('button', { name: 'Beta' })).toBeNull();
    } else {
      expect(await screen.findByRole('heading', { level: 1, name: 'Private Mode' })).toBeInTheDocument();
      expect(header.queryByRole('heading')).toBeNull();
      expect(header.getByText('WebXReader')).toBeInTheDocument();
      expect(header.getByRole('button', { name: 'Beta' })).toBeInTheDocument();
    }
    expect(header.queryByRole('button', { name: 'Import Book' })).toBeNull();
    expect(header.queryByRole('button', { name: /tools/i })).toBeNull();
    expect(header.queryByRole('search')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Back to/ })).toBeNull();
  }
});

it('resumes the latest available book across views and hides private and reader controls', async () => {
  await addBook(book('a', 'Readable title'));
  await saveBookContent({ bookId: 'a', format: 'txt', rawText: 'A book with a saved reading position.' });
  await saveProgress({
    bookId: 'a', chapterId: '', chapterProgress: 0.5, overallProgress: 0.5, pageIndex: 0,
    scrollPosition: 0, readingMode: 'scroll', lastUpdatedAt: Date.now(),
  });
  await addBook(book('missing', 'Unavailable title', { lastOpenedAt: Date.now() + 1000 }));

  const user = userEvent.setup();
  renderWorkspace();

  expect(await screen.findByRole('contentinfo', { name: 'Continue Reading' })).toHaveTextContent('Readable title');
  expect(strip()).toHaveTextContent('50%');
  await user.click(navigation().getByRole('link', { name: 'Private mode' }));
  expect(screen.queryByRole('contentinfo', { name: 'Continue Reading' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Import Book' })).not.toBeInTheDocument();
  await user.click(navigation().getByRole('link', { name: 'Stats' }));
  const resume = within(await screen.findByRole('contentinfo', { name: 'Continue Reading' })).getByRole('button', { name: 'Resume reading' });
  await user.click(resume);
  const back = await screen.findByRole('button', { name: 'Return to Stats' });
  expect(screen.queryByRole('contentinfo', { name: 'Continue Reading' })).not.toBeInTheDocument();
  expect(screen.queryByRole('navigation', { name: 'Main navigation' })).not.toBeInTheDocument();
  await user.click(back);
  expect(await screen.findByRole('heading', { name: 'Stats is coming in a future update' })).toBeInTheDocument();
});

it('closes an ordinary reader after its source deletion commits', async () => {
  await addBook(book('a', 'An ordinary book'));
  await saveBookContent({ bookId: 'a', format: 'txt', chapters: [{
    id: 'first', title: 'First chapter', level: 0, order: 0, content: '<p>Ordinary reader content.</p>',
  }] });
  renderWorkspace('/read/a');
  expect(await screen.findByText('Ordinary reader content.')).toBeInTheDocument();
  const signal = new AbortController().signal;
  await act(async () => {
    const snapshot = await getLibraryTransferSnapshot('a', true, signal);
    expect(await deleteVerifiedLibraryOriginal(snapshot, signal)).toBe('deleted');
  });
  expect(await screen.findByText('This book is no longer in the Library.')).toBeInTheDocument();
  expect(screen.queryByText('Ordinary reader content.')).not.toBeInTheDocument();
});

it('retracts Continue Reading into the sidebar with temporary tint and restores without repeating highlight', async () => {
  await addBook(book('a', 'Readable title', { author: 'Author One' }));
  await saveBookContent({ bookId: 'a', format: 'txt', rawText: 'A book with a saved reading position.' });
  await saveProgress({
    bookId: 'a', chapterId: '', chapterProgress: 0.42, overallProgress: 0.42, pageIndex: 0,
    scrollPosition: 0, readingMode: 'scroll', lastUpdatedAt: Date.now(),
  });

  renderWorkspace();

  const bottomBar = await screen.findByRole('contentinfo', { name: 'Continue Reading' });
  expect(bottomBar).toHaveTextContent('Readable title');
  expect(bottomBar).toHaveTextContent('42%');
  expect(within(bottomBar).getByRole('button', { name: 'Resume reading' })).toBeInTheDocument();

  vi.useFakeTimers();
  fireEvent.click(within(bottomBar).getByRole('button', { name: 'Hide Continue Reading bar' }));
  expect(screen.queryByRole('contentinfo', { name: 'Continue Reading' })).not.toBeInTheDocument();

  // Collapsed sidebar exposes the reading icon with temporary destination tint (~1s).
  const collapsedRestore = navigation().getByRole('button', { name: /Show Continue Reading bar: Readable title/ });
  expect(collapsedRestore).toHaveAttribute('data-highlight', 'true');
  act(() => vi.advanceTimersByTime(1200));
  expect(collapsedRestore).not.toHaveAttribute('data-highlight');

  // Expanding the sidebar reveals the Continue Reading card with separate Restore and Resume controls.
  fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }));
  const sidebarCard = navigation().getByRole('region', { name: 'Continue Reading' });
  expect(sidebarCard).toHaveTextContent('Readable title');
  expect(sidebarCard).toHaveTextContent('Author One');

  fireEvent.click(within(sidebarCard).getByRole('button', { name: 'Restore bottom Continue Reading bar' }));
  expect(screen.getByRole('contentinfo', { name: 'Continue Reading' })).toHaveTextContent('Readable title');
  expect(navigation().queryByRole('region', { name: 'Continue Reading' })).not.toBeInTheDocument();

  // Rapid retract and restore cancels pending highlight immediately.
  fireEvent.click(within(strip()).getByRole('button', { name: 'Hide Continue Reading bar' }));
  const cardDuringRetract = navigation().getByRole('region', { name: 'Continue Reading' });
  expect(cardDuringRetract).toHaveAttribute('data-highlight', 'true');
  fireEvent.click(within(cardDuringRetract).getByRole('button', { name: 'Restore bottom Continue Reading bar' }));
  expect(screen.getByRole('contentinfo', { name: 'Continue Reading' })).toBeInTheDocument();
  expect(navigation().queryByRole('region', { name: 'Continue Reading' })).not.toBeInTheDocument();

  // Retract again and resume directly from the expanded sidebar card.
  fireEvent.click(within(strip()).getByRole('button', { name: 'Hide Continue Reading bar' }));
  vi.useRealTimers();
  await waitFor(async () => expect((await getSettings())?.continueReadingRetracted).toBe(true));
  const card = navigation().getByRole('region', { name: 'Continue Reading' });
  fireEvent.click(within(card).getByRole('button', { name: 'Resume' }));
  expect(await screen.findByRole('button', { name: 'Return to Library' })).toBeInTheDocument();
});

it('lets the retraction finish while Continue Reading is hidden in private mode', async () => {
  await addBook(book('a', 'Readable title', { readingStatus: 'reading' }));
  await saveBookContent({ bookId: 'a', format: 'txt', rawText: 'A book in progress.' });
  renderWorkspace();
  await screen.findByRole('contentinfo', { name: 'Continue Reading' });

  vi.useFakeTimers();
  fireEvent.click(within(strip()).getByRole('button', { name: 'Hide Continue Reading bar' }));
  fireEvent.click(navigation().getByRole('link', { name: 'Private mode' }));
  act(() => vi.advanceTimersByTime(1200));
  vi.useRealTimers();

  fireEvent.click(navigation().getByRole('link', { name: 'Stats' }));
  const restore = await navigation().findByRole('button', { name: /Show Continue Reading bar: Readable title/ });
  expect(restore).not.toHaveAttribute('data-highlight');
  expect(screen.queryByRole('contentinfo', { name: 'Continue Reading', hidden: true })).not.toBeInTheDocument();
});

it('returns current book data while rechecking a refreshed library', async () => {
  const original = { ...book('a', 'Original title', { readingStatus: 'reading' }), readingProgress: 0.1 };
  await addBook(original);
  await saveBookContent({ bookId: 'a', format: 'txt', rawText: 'A book in progress.' });
  const { result, rerender } = renderHook(({ books, enabled }) => useResumeBook(books, enabled), {
    initialProps: { books: [original], enabled: true },
  });
  await waitFor(() => expect(result.current).toBe(original));

  const updated = { ...original, title: 'Updated title', readingProgress: 0.5 };
  rerender({ books: [updated], enabled: true });
  expect(result.current).toBe(updated);
  rerender({ books: [updated], enabled: false });
  expect(result.current).toBeUndefined();
  rerender({ books: [{ ...updated, archived: true }], enabled: true });
  expect(result.current).toBeUndefined();
  rerender({ books: [], enabled: true });
  expect(result.current).toBeUndefined();
});

it('keeps library and series filters isolated across routes and uses the library grid class only for the library', async () => {
  await addBook(book('a', 'Alpha Book', { readingStatus: 'unread' }));
  await addBook(book('b', 'Beta Book', { readingStatus: 'completed' }));
  await saveSeries({ id: 's1', title: 'Series One', bookIds: ['a', 'b'] });
  renderWorkspace('/');

  await screen.findByRole('button', { name: 'Alpha Book by Example Author' });
  const libraryFeed = screen.getByRole('feed', { name: 'Book library' });
  expect(libraryFeed).toHaveClass('libraryBookGrid');

  fireEvent.click(screen.getByRole('button', { name: 'Open tools' }));
  fireEvent.click(screen.getByText('Reading status'));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Completed' }));
  expect(screen.queryByRole('button', { name: 'Alpha Book by Example Author' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Beta Book by Example Author' })).toBeInTheDocument();

  fireEvent.click(navigation().getByRole('link', { name: 'Series' }));
  expect(await screen.findByRole('link', { name: /Series One/ })).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Series tools' })).toHaveTextContent('1 series found');

  fireEvent.click(screen.getByRole('link', { name: /Series One/ }));
  const seriesVolumes = await screen.findByRole('feed', { name: 'Series volumes' });
  expect(seriesVolumes).not.toHaveClass('libraryBookGrid');
});

it('opens the tools drawer as a right-side drawer on narrower viewports', async () => {
  const matchMedia = window.matchMedia;
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
    ...matchMedia(query),
    matches: query === '(width < 960px)',
  }));

  await addBook(book('a', 'Drawer Book'));
  const user = userEvent.setup();
  renderWorkspace('/');

  await screen.findByRole('button', { name: 'Drawer Book by Example Author' });
  const toggle = screen.getByRole('button', { name: 'Open tools' });
  await user.click(toggle);

  const dialog = await screen.findByRole('dialog', { name: 'Library tools' });
  expect(within(dialog).getByRole('button', { name: 'Grid view' })).toBeInTheDocument();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog', { name: 'Library tools' })).not.toBeInTheDocument();
  await waitFor(() => expect(toggle).toHaveFocus());
});

it('manages bulk selection actions inside the utility drawer across grid/list views and drawer toggles', async () => {
  await addBook(book('a', 'Alpha Book', { readingStatus: 'unread' }));
  await addBook(book('b', 'Beta Book', { readingStatus: 'unread' }));
  renderWorkspace('/');

  await screen.findByRole('button', { name: 'Alpha Book by Example Author' });
  const main = screen.getByRole('main', { name: 'Library' });
  expect(within(main).queryByRole('toolbar', { name: 'Selected book actions' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Open tools' }));
  const drawer = screen.getByRole('region', { name: 'Library tools' });
  expect(within(drawer).queryByRole('toolbar', { name: 'Selected book actions' })).toBeNull();

  fireEvent.click(within(drawer).getByRole('button', { name: 'Select' }));
  expect(within(main).queryByRole('toolbar', { name: 'Selected book actions' })).toBeNull();
  const selectionBar = within(drawer).getByRole('toolbar', { name: 'Selected book actions' });
  expect(selectionBar).toHaveTextContent('0 books selected');

  fireEvent.click(screen.getByRole('checkbox', { name: 'Alpha Book by Example Author' }));
  expect(selectionBar).toHaveTextContent('1 book selected');

  // Closing and reopening the utility drawer preserves selection mode and selected items.
  fireEvent.click(screen.getByRole('button', { name: 'Close tools' }));
  expect(screen.getByRole('checkbox', { name: 'Alpha Book by Example Author' })).toBeChecked();

  fireEvent.click(screen.getByRole('button', { name: 'Open tools' }));
  const reopenedDrawer = screen.getByRole('region', { name: 'Library tools' });
  const reopenedBar = within(reopenedDrawer).getByRole('toolbar', { name: 'Selected book actions' });
  expect(reopenedBar).toHaveTextContent('1 book selected');

  // Bulk mark completed works in grid view and keeps selection in list view.
  fireEvent.click(within(reopenedBar).getByRole('button', { name: 'Mark completed' }));
  await waitFor(() => expect(within(reopenedBar).getByRole('button', { name: 'Mark completed' })).toBeDisabled());
  fireEvent.click(within(reopenedDrawer).getByRole('button', { name: 'List view' }));
  expect(screen.getByRole('checkbox', { name: /Alpha Book/ })).toBeChecked();

  fireEvent.click(within(reopenedBar).getByRole('button', { name: 'Select visible' }));
  expect(reopenedBar).toHaveTextContent('2 books selected');

  fireEvent.click(within(reopenedDrawer).getByRole('button', { name: 'Done' }));
  expect(within(reopenedDrawer).queryByRole('toolbar', { name: 'Selected book actions' })).toBeNull();
});

it('displays the custom library name only inside Library as plain text and omits empty headings', async () => {
  await saveSettings({ ...DEFAULT_SETTINGS, libraryName: '' });
  const emptyView = renderWorkspace('/');
  await screen.findByText('Your Library is Empty');
  const emptyMain = screen.getByRole('main', { name: 'Library' });
  expect(within(emptyMain).queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
  emptyView.unmount();

  const customName = '<script>alert(1)</script> Reading Room — Quiet Collection Shelf';
  await saveSettings({ ...DEFAULT_SETTINGS, libraryName: customName });
  renderWorkspace('/');
  await screen.findByText('Your Library is Empty');

  const header = screen.getByRole('banner');
  expect(within(header).queryByText(customName)).not.toBeInTheDocument();
  expect(within(header).getByText('WebXReader')).toBeInTheDocument();

  const main = screen.getByRole('main', { name: 'Library' });
  const heading = within(main).getByRole('heading', { level: 1, name: customName });
  expect(heading).toBeInTheDocument();
  expect(heading.querySelector('script')).toBeNull();

  // Not displayed outside Library workspace
  fireEvent.click(navigation().getByRole('link', { name: 'Series' }));
  expect(screen.queryByRole('heading', { level: 1, name: customName })).not.toBeInTheDocument();
  expect((await getSettings())?.libraryName).toBe(customName);
});

it('applies configured Books per row density independently of sidebar, utility panel, selection, and Continue Reading state', async () => {
  await addBook(book('a', 'Alpha Book', { readingStatus: 'reading' }));
  await saveBookContent({ bookId: 'a', format: 'txt', rawText: 'Sample content' });
  await saveSettings({ ...DEFAULT_SETTINGS, libraryGridColumns: 6 });

  renderWorkspace('/');
  const grid = await screen.findByRole('feed', { name: 'Book library' });
  expect(grid).toHaveAttribute('data-columns', '6');
  expect(grid.style.getPropertyValue('--library-columns')).toBe('6');
  expect(await screen.findByRole('contentinfo', { name: 'Continue Reading' })).toBeInTheDocument();

  // Toggle left sidebar, open utility panel, enter selection mode, and retract Continue Reading
  fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }));
  fireEvent.click(screen.getByRole('button', { name: 'Open tools' }));
  fireEvent.click(within(screen.getByRole('region', { name: 'Library tools' })).getByRole('button', { name: 'Select' }));
  fireEvent.click(screen.getByRole('button', { name: 'Hide Continue Reading bar' }));

  expect(grid).toHaveAttribute('data-columns', '6');
  expect(grid.style.getPropertyValue('--library-columns')).toBe('6');

  // Switch to list view -> grid density does not break list layout
  fireEvent.click(within(screen.getByRole('region', { name: 'Library tools' })).getByRole('button', { name: 'List view' }));
  expect(screen.getByRole('feed', { name: 'Book library' })).not.toHaveAttribute('data-columns');
});

it('keeps right panel state across rapid toggling and records session-only search history up to 4 entries', async () => {
  await addBook(book('a', 'Tolkien Atlas', { author: 'J.R.R.' }));
  await addBook(book('b', 'Python Guide', { author: 'Ada' }));
  const user = userEvent.setup();
  const view = renderWorkspace('/');
  await screen.findByText('Tolkien Atlas');

  // Rapid open -> close -> immediate reopen preserves open panel and filter state
  fireEvent.click(screen.getByRole('button', { name: 'Open tools' }));
  const tools = screen.getByRole('region', { name: 'Library tools' });
  fireEvent.click(within(tools).getByText('Formats'));
  fireEvent.click(screen.getByRole('button', { name: 'Close tools' }));
  fireEvent.click(screen.getByRole('button', { name: 'Open tools' }));
  expect(screen.getByRole('region', { name: 'Library tools' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Close tools' }));

  // Focusing empty search input with no history does NOT render an empty dropdown
  const search = within(screen.getByRole('banner')).getByRole('textbox', { name: searchLabel });
  await user.click(search);
  expect(screen.queryByRole('listbox', { name: 'Recent searches' })).not.toBeInTheDocument();

  // Search 4 queries explicitly (plus whitespace ignored)
  for (const q of ['   ', 'Sherlock Holmes', 'Computer Vision', 'EPUB', 'Tolkien']) {
    await user.clear(search);
    await user.type(search, `${q}{enter}`);
  }
  await user.click(screen.getByRole('button', { name: 'Clear search' }));
  await user.click(search);

  let options = within(screen.getByRole('listbox', { name: 'Recent searches' })).getAllByRole('option');
  expect(options.map((el) => el.textContent)).toEqual(['Tolkien', 'EPUB', 'Computer Vision', 'Sherlock Holmes']);

  // Evicts oldest when adding 5th distinct query
  await user.type(search, 'Python{enter}');
  await user.click(screen.getByRole('button', { name: 'Clear search' }));
  await user.click(search);
  options = within(screen.getByRole('listbox', { name: 'Recent searches' })).getAllByRole('option');
  expect(options.map((el) => el.textContent)).toEqual(['Python', 'Tolkien', 'EPUB', 'Computer Vision']);

  // Repeating existing query via keyboard moves it to the top and executes search
  await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
  expect(search).toHaveValue('Tolkien');
  await waitFor(() => expect(screen.getByText('Tolkien Atlas')).toBeInTheDocument());

  await user.click(screen.getByRole('button', { name: 'Clear search' }));
  await user.click(search);
  options = within(screen.getByRole('listbox', { name: 'Recent searches' })).getAllByRole('option');
  expect(options[0]).toHaveTextContent('Tolkien');

  // Escape dismisses dropdown
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('listbox', { name: 'Recent searches' })).not.toBeInTheDocument();

  // History is exclusively in-memory: reload clears it and storage has no history
  expect(JSON.stringify(localStorage)).not.toContain('Tolkien');
  expect(JSON.stringify(sessionStorage)).not.toContain('Tolkien');
  clearLibraryViewState();
  view.unmount();

  renderWorkspace('/');
  await screen.findByText('Tolkien Atlas');
  const reloadedSearch = within(screen.getByRole('banner')).getByRole('textbox', { name: searchLabel });
  await user.click(reloadedSearch);
  expect(screen.queryByRole('listbox', { name: 'Recent searches' })).not.toBeInTheDocument();
});

it('traps Tab and Shift+Tab inside the narrow tools drawer modal including portalled controls', async () => {
  const originalMatchMedia = window.matchMedia;
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
    ...originalMatchMedia(query),
    matches: query === '(width < 960px)',
  }));
  await addBook(book('alpha', 'Alpha Book'));
  const user = userEvent.setup();

  renderWorkspace('/');
  await screen.findByText('Alpha Book');

  await user.click(screen.getByRole('button', { name: 'Open tools' }));
  const dialog = screen.getByRole('dialog', { name: 'Library tools' });
  const closeButton = within(dialog).getByRole('button', { name: 'Close tools panel' });
  await waitFor(() => expect(closeButton).toHaveFocus());

  // Expand the last filter category ("Rating") so a radio control sits at the end of the portalled list
  await user.click(within(dialog).getByText('Rating'));
  const expandButton = within(dialog).getByRole('button', { name: 'Expand all filters' });
  expect(expandButton).toBeInTheDocument();

  // Shift+Tab from the modal close button wraps into the portalled Rating control instead of leaving the dialog
  closeButton.focus();
  await user.tab({ shift: true });
  expect(dialog.contains(document.activeElement)).toBe(true);
  expect(document.activeElement).not.toBe(closeButton);

  // Tab from that last portalled control wraps back to the modal close button
  await user.tab();
  expect(closeButton).toHaveFocus();
});
