import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import WorkspaceRoutes from '../app/WorkspaceRoutes';
import { SettingsProvider } from '../app/providers/SettingsContext';
import {
  getEdgeInsertionAfterTarget,
  GROUPING_HOVER_DELAY_MS,
  isPointInGroupingZone,
  isPointInsideRect,
} from '../components/library/drag-grouping';
import {
  DEFAULT_DRAG_THRESHOLDS,
  GAP_INSERTION_DELAY_MS,
  GROUPING_BUBBLE_DELAY_MS,
} from '../components/library/drag-thresholds';
import {
  addBook,
  addBookToShelfFromRoot,
  clearDatabase,
  clearSettings,
  createShelf,
  dissolveShelf,
  getBook,
  getProgress,
  getSettings,
  groupBooksIntoShelf,
  listBookmarks,
  listShelves,
  moveBooksToShelf,
  saveBookmark,
  saveProgress,
  saveSettings,
} from '../core/storage/database';
import { clearLibraryViewState } from '../features/library/library-state';
import { groupRootOrder, removeFromRootOrder } from '../features/library/shelf-entries';
import { bookEntryId, getShelfPath, shelfEntryId } from '../features/library/shelf-path';
import { invalidateBooksCache } from '../hooks/useBooks';
import { DEFAULT_SETTINGS, type Book } from '../types/book';

function book(id: string, title: string, overrides: Partial<Book> = {}): Book {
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
    totalChapters: 1,
    tableOfContents: [],
    ...overrides,
  };
}

function renderLibrary(path = '/') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <SettingsProvider>
        <WorkspaceRoutes />
      </SettingsProvider>
    </MemoryRouter>,
  );
}

const pointer = (clientX: number, clientY: number, extra: PointerEventInit = {}): PointerEventInit => ({
  pointerId: 1,
  pointerType: 'mouse',
  isPrimary: true,
  button: 0,
  clientX,
  clientY,
  ...extra,
});

const originalMatchMedia = window.matchMedia;

function mockLayoutBoxes(
  feed: HTMLElement,
  rects: Record<string, DOMRect>,
  gridColumns = '',
) {
  vi.spyOn(feed, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1200, 1000));
  if (gridColumns) {
    feed.style.gridTemplateColumns = gridColumns;
  }
  vi.spyOn(window, 'matchMedia').mockImplementation((media) => ({
    ...originalMatchMedia(media),
    matches: media.includes('reduced-motion'),
  }));

  for (const [reorderId, rect] of Object.entries(rects)) {
    const element = feed.querySelector<HTMLElement>(`[data-reorder-id="${reorderId}"]`);
    if (!element) throw new Error(`Missing element ${reorderId}`);
    vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(rect);
    Object.assign(element, {
      setPointerCapture: vi.fn(),
      releasePointerCapture: vi.fn(),
      hasPointerCapture: () => false,
    });
  }
}

beforeEach(async () => {
  await clearDatabase();
  await clearSettings();
  clearLibraryViewState();
  invalidateBooksCache();
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
});

describe('drag-grouping geometry and root ordering helpers', () => {
  it('separates central grouping overlap from outer insertion edges across grid and list layouts', () => {
    const gridRect = { left: 100, top: 100, right: 300, bottom: 400, width: 200, height: 300 };
    expect(isPointInGroupingZone(gridRect, 200, 250, 4)).toBe(true);
    expect(isPointInGroupingZone(gridRect, 110, 250, 4)).toBe(false);
    expect(isPointInGroupingZone(gridRect, 290, 250, 4)).toBe(false);
    expect(isPointInGroupingZone(gridRect, 200, 110, 4)).toBe(false);
    expect(isPointInGroupingZone(gridRect, 200, 390, 4)).toBe(false);
    // Approaching upward from below stays 'after' so the target card is not pushed sideways.
    expect(isPointInsideRect(gridRect, 175, 405)).toBe(false);
    expect(getEdgeInsertionAfterTarget(gridRect, 175, 405, 4)).toBe(true);
    expect(getEdgeInsertionAfterTarget(gridRect, 175, 390, 4)).toBe(true);
    // Corner edges resolve symmetrically by normalized axis dominance.
    expect(getEdgeInsertionAfterTarget(gridRect, 112, 392, 4)).toBe(true);
    expect(getEdgeInsertionAfterTarget(gridRect, 288, 108, 4)).toBe(false);
    expect(getEdgeInsertionAfterTarget(gridRect, 175, 110, 4)).toBe(false);
    expect(getEdgeInsertionAfterTarget(gridRect, 110, 250, 4)).toBe(false);
    expect(getEdgeInsertionAfterTarget(gridRect, 290, 250, 4)).toBe(true);

    const listRect = { left: 20, top: 100, right: 820, bottom: 260, width: 800, height: 160 };
    expect(isPointInGroupingZone(listRect, 400, 180, 1)).toBe(true);
    expect(isPointInGroupingZone(listRect, 400, 110, 1)).toBe(false);
    expect(isPointInGroupingZone(listRect, 400, 250, 1)).toBe(false);
    expect(getEdgeInsertionAfterTarget(listRect, 400, 110, 1)).toBe(false);
    expect(getEdgeInsertionAfterTarget(listRect, 400, 250, 1)).toBe(true);
  });

  it('places the created shelf at the target slot and preserves unaffected root items', () => {
    const previous = [bookEntryId('archived'), bookEntryId('a'), shelfEntryId('s0'), bookEntryId('b'), bookEntryId('c')];
    const visible = [bookEntryId('a'), shelfEntryId('s0'), bookEntryId('b'), bookEntryId('c')];

    const grouped = groupRootOrder(previous, visible, 'custom', bookEntryId('a'), bookEntryId('c'), 's1');
    expect(grouped).toEqual([bookEntryId('archived'), shelfEntryId('s1'), shelfEntryId('s0'), bookEntryId('b')]);

    // Non-custom sort preserves existing custom positions rather than overwriting with sorted visible order.
    const titleSortedVisible = [bookEntryId('c'), bookEntryId('b'), bookEntryId('a')];
    const groupedTitle = groupRootOrder(previous, titleSortedVisible, 'title', bookEntryId('b'), bookEntryId('a'), 's2');
    expect(groupedTitle).toEqual([bookEntryId('archived'), shelfEntryId('s0'), shelfEntryId('s2'), bookEntryId('c')]);

    expect(removeFromRootOrder(previous, bookEntryId('c'))).toEqual([
      bookEntryId('archived'), bookEntryId('a'), shelfEntryId('s0'), bookEntryId('b'),
    ]);
  });
});

describe('drag-grouping storage operations', () => {
  it('atomically creates Untitled-N with target first and dragged second, and rejects invalid targets', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    await addBook(book('c', 'Charlie'));
    await saveProgress({
      bookId: 'b', chapterId: 'ch1', chapterProgress: 0.4, overallProgress: 0.4,
      scrollPosition: 10, pageIndex: 0, readingMode: 'scroll', lastUpdatedAt: 1,
    });
    await saveBookmark({ id: 'bm1', bookId: 'b', chapterId: 'ch1', position: 0.4, label: 'Mark', selectedText: '', createdAt: 1 });
    await createShelf('Untitled-0');

    await expect(groupBooksIntoShelf('a', 'a')).rejects.toThrow(/two different books/i);
    await expect(groupBooksIntoShelf('a', 'missing')).rejects.toThrow(/no longer available/i);
    expect(await listShelves()).toHaveLength(1);

    const created = await groupBooksIntoShelf('a', 'b');
    expect(created).toMatchObject({ name: 'Untitled-1', bookIds: ['a', 'b'] });
    expect(created.label).toBeUndefined();
    expect(await getProgress('b')).toMatchObject({ overallProgress: 0.4 });
    expect(await listBookmarks('b')).toHaveLength(1);

    // Exclusive membership: already-shelved book cannot be grouped or moved silently.
    await expect(groupBooksIntoShelf('c', 'b')).rejects.toThrow(/review the current locations/i);
    await expect(addBookToShelfFromRoot(created.id, 'missing')).rejects.toThrow(/no longer available/i);

    const updated = await addBookToShelfFromRoot(created.id, 'c');
    expect(updated.bookIds).toEqual(['a', 'b', 'c']);
    expect(await getBook('c')).toBeDefined();
  });
});

describe('Drag-to-group and Shelf placement in LibraryView', () => {
  it('groups two books in grid view after sustained hover when dragging upward, and preserves reorder before threshold', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    await addBook(book('c', 'Charlie'));
    await addBook(book('d', 'Delta'));
    const initialOrder = [bookEntryId('a'), bookEntryId('b'), bookEntryId('c'), bookEntryId('d')];
    await saveSettings({
      ...DEFAULT_SETTINGS,
      libraryLayout: 'grid',
      libraryGridColumns: 4,
      librarySortField: 'custom',
      librarySortDirection: 'asc',
      customLibraryOrder: initialOrder,
    });

    renderLibrary();
    await screen.findByRole('button', { name: 'Delta by Writer' });
    const feed = screen.getByRole('feed');
    // 2x2 grid: row 1 [a, b], row 2 [c, d]. Drag d upward onto b.
    mockLayoutBoxes(feed, {
      [bookEntryId('a')]: new DOMRect(20, 20, 200, 300),
      [bookEntryId('b')]: new DOMRect(240, 20, 200, 300),
      [bookEntryId('c')]: new DOMRect(20, 340, 200, 300),
      [bookEntryId('d')]: new DOMRect(240, 340, 200, 300),
    }, '200px 200px');

    const delta = screen.getByRole('button', { name: 'Delta by Writer' });
    const beta = screen.getByRole('button', { name: 'Beta by Writer' });

    vi.useFakeTimers();
    // Releasing before 600ms retains ordinary reorder behavior after settling 200ms in the gap below b.
    fireEvent.pointerDown(delta, pointer(340, 490));
    fireEvent.pointerMove(delta, pointer(320, 330)); // visible gap below scaled b
    expect(feed).toHaveAttribute('data-drag-active', 'true');
    expect(feed.style.getPropertyValue('--drag-surrounding-scale')).toBe(
      String(DEFAULT_DRAG_THRESHOLDS.surroundingItemScale),
    );
    expect([...feed.children].map((el) => (el as HTMLElement).dataset.reorderId)).toEqual(initialOrder);
    act(() => { vi.advanceTimersByTime(GAP_INSERTION_DELAY_MS); });
    expect([...feed.children].map((el) => (el as HTMLElement).dataset.reorderId)).toEqual([
      bookEntryId('a'), bookEntryId('b'), bookEntryId('d'), bookEntryId('c'),
    ]);
    fireEvent.pointerMove(delta, pointer(320, 170)); // center of b hides bubble briefly before 110ms delay
    expect(beta).not.toHaveAttribute('data-grouping-candidate');
    expect(beta).not.toHaveAttribute('data-grouping-target');
    act(() => { vi.advanceTimersByTime(GROUPING_BUBBLE_DELAY_MS); });
    expect(beta).toHaveAttribute('data-grouping-candidate', 'true');
    expect(beta).not.toHaveAttribute('data-grouping-target');
    act(() => { vi.advanceTimersByTime(GROUPING_HOVER_DELAY_MS - GROUPING_BUBBLE_DELAY_MS - 30); });
    expect(beta).toHaveAttribute('data-grouping-candidate', 'true');
    expect(beta).not.toHaveAttribute('data-grouping-target');
    fireEvent.pointerUp(delta, pointer(320, 170));
    expect(feed).not.toHaveAttribute('data-drag-active');
    vi.useRealTimers();

    expect(await listShelves()).toEqual([]);
    await waitFor(async () => expect((await getSettings())?.customLibraryOrder).toEqual([
      bookEntryId('a'), bookEntryId('b'), bookEntryId('d'), bookEntryId('c'),
    ]));

    // Now drag Charlie upward onto Alpha and hold >= 600ms to group.
    const charlie = screen.getByRole('button', { name: 'Charlie by Writer' });
    const alpha = screen.getByRole('button', { name: 'Alpha by Writer' });
    vi.useFakeTimers();
    fireEvent.pointerDown(charlie, pointer(120, 490));
    fireEvent.pointerMove(charlie, pointer(120, 170));
    act(() => { vi.advanceTimersByTime(GROUPING_HOVER_DELAY_MS); });
    expect(alpha).toHaveAttribute('data-grouping-target', 'true');
    // Still no DB write before release.
    vi.useRealTimers();
    expect(await listShelves()).toEqual([]);

    fireEvent.pointerUp(charlie, pointer(120, 170));
    // Accidental click right after drop must not open the newly created shelf.
    const newCard = await screen.findByRole('button', { name: 'Open shelf Untitled-0, 2 books' });
    fireEvent.click(newCard);
    expect(screen.queryByRole('navigation', { name: 'Library location' })).toBeNull();
    expect(within(newCard).getByText('Default Shelf')).toBeInTheDocument();

    const shelves = await listShelves();
    expect(shelves).toHaveLength(1);
    expect(shelves[0]).toMatchObject({ name: 'Untitled-0', bookIds: ['a', 'c'] });
    expect((await getSettings())?.customLibraryOrder).toEqual([
      shelfEntryId(shelves[0].id), bookEntryId('b'), bookEntryId('d'),
    ]);
  });

  it('tracks target identity across moves, cancels on move-away or pointerCancel, and drags into an existing Shelf in list view', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    await addBook(book('c', 'Charlie'));
    const shelf = await createShelf('Collection', ['c']);
    const initialOrder = [bookEntryId('a'), shelfEntryId(shelf.id), bookEntryId('b')];
    await saveSettings({
      ...DEFAULT_SETTINGS,
      libraryLayout: 'list',
      librarySortField: 'custom',
      librarySortDirection: 'asc',
      customLibraryOrder: initialOrder,
    });

    renderLibrary();
    await screen.findByRole('button', { name: 'Beta by Writer' });
    const feed = screen.getByRole('feed');
    mockLayoutBoxes(feed, {
      [bookEntryId('a')]: new DOMRect(20, 20, 600, 120),
      [shelfEntryId(shelf.id)]: new DOMRect(20, 150, 600, 120),
      [bookEntryId('b')]: new DOMRect(20, 280, 600, 120),
    });

    const alpha = screen.getByRole('button', { name: 'Alpha by Writer' });
    const beta = screen.getByRole('button', { name: 'Beta by Writer' });
    const shelfCard = screen.getByRole('button', { name: 'Open shelf Collection, 1 book' });

    // Non-cumulative bubble delay (110ms) -> grouping activation (200ms), target identity reset, and cancellation.
    vi.useFakeTimers();
    fireEvent.pointerDown(alpha, pointer(200, 80));
    fireEvent.pointerMove(alpha, pointer(200, 210)); // inside shelf middle (no bubble before 110ms)
    expect(shelfCard).not.toHaveAttribute('data-grouping-candidate');
    expect(shelfCard).not.toHaveAttribute('data-grouping-target');
    act(() => { vi.advanceTimersByTime(GROUPING_BUBBLE_DELAY_MS); });
    expect(shelfCard).toHaveAttribute('data-grouping-candidate', 'true');
    expect(shelfCard).not.toHaveAttribute('data-grouping-target');
    fireEvent.pointerMove(alpha, pointer(200, 340)); // inside beta middle (resets 110ms / 200ms cycle)
    expect(shelfCard).not.toHaveAttribute('data-grouping-candidate');
    expect(beta).not.toHaveAttribute('data-grouping-candidate');
    act(() => { vi.advanceTimersByTime(GROUPING_BUBBLE_DELAY_MS); });
    expect(beta).toHaveAttribute('data-grouping-candidate', 'true');
    expect(beta).not.toHaveAttribute('data-grouping-target');
    // Minor movement within beta preserves elapsed dwell and activates cleanly at 200ms total (+90ms).
    fireEvent.pointerMove(alpha, pointer(212, 345));
    act(() => { vi.advanceTimersByTime(GROUPING_HOVER_DELAY_MS - GROUPING_BUBBLE_DELAY_MS); });
    expect(beta).toHaveAttribute('data-grouping-target', 'true');

    // Moving away into the bottom visible gap (outside scaled b [286..394]) cancels grouping cleanly.
    fireEvent.pointerMove(alpha, pointer(200, 396));
    expect(beta).not.toHaveAttribute('data-grouping-candidate');
    expect(beta).not.toHaveAttribute('data-grouping-target');
    // pointerCancel cleans up without grouping or committing and restores normal card scale.
    fireEvent.pointerCancel(alpha, pointer(200, 396));
    expect(feed).not.toHaveAttribute('data-drag-active');
    vi.useRealTimers();
    expect((await listShelves())[0].bookIds).toEqual(['c']);

    // Drag Alpha onto Collection shelf, hold 600ms, and release to add Alpha to Collection.
    vi.useFakeTimers();
    fireEvent.pointerDown(alpha, pointer(200, 80));
    fireEvent.pointerMove(alpha, pointer(200, 210));
    act(() => { vi.advanceTimersByTime(GROUPING_HOVER_DELAY_MS); });
    expect(shelfCard).toHaveAttribute('data-grouping-target', 'true');
    vi.useRealTimers();
    fireEvent.pointerUp(alpha, pointer(200, 210));

    await screen.findByRole('button', { name: 'Open shelf Collection, 2 books' });
    expect(screen.queryByRole('button', { name: 'Alpha by Writer' })).toBeNull();
    expect((await listShelves())[0].bookIds).toEqual(['c', 'a']);
    expect((await getSettings())?.customLibraryOrder).toEqual([shelfEntryId(shelf.id), bookEntryId('b')]);
  });

  it('prevents grouping when dragging a Shelf card, inside a Shelf interior, or during root search', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    await addBook(book('c', 'Charlie'));
    const shelf = await createShelf('Collection', ['a', 'b']);
    await saveSettings({
      ...DEFAULT_SETTINGS,
      libraryLayout: 'list',
      librarySortField: 'custom',
      librarySortDirection: 'asc',
      customLibraryOrder: [shelfEntryId(shelf.id), bookEntryId('c')],
    });

    const view = renderLibrary();
    const shelfCard = await screen.findByRole('button', { name: 'Open shelf Collection, 2 books' });
    const charlie = screen.getByRole('button', { name: 'Charlie by Writer' });
    let feed = screen.getByRole('feed');
    mockLayoutBoxes(feed, {
      [shelfEntryId(shelf.id)]: new DOMRect(20, 20, 600, 120),
      [bookEntryId('c')]: new DOMRect(20, 150, 600, 120),
    });

    // Shelf card dragged over book: never groups.
    vi.useFakeTimers();
    fireEvent.pointerDown(shelfCard, pointer(200, 80));
    fireEvent.pointerMove(shelfCard, pointer(200, 210));
    act(() => { vi.advanceTimersByTime(GROUPING_HOVER_DELAY_MS + 100); });
    expect(charlie).not.toHaveAttribute('data-grouping-target');
    fireEvent.pointerUp(shelfCard, pointer(200, 210));
    vi.useRealTimers();
    expect(await listShelves()).toHaveLength(1);

    // Root search showing a shelved book: dragging shelved book over ungrouped book never groups.
    const search = screen.getByRole('textbox', { name: 'Search by title, author, or tags' });
    fireEvent.change(search, { target: { value: 'a' } });
    const alphaRoot = await screen.findByRole('button', { name: 'Alpha by Writer, Shelf: Collection' });
    const charlieRoot = screen.getByRole('button', { name: 'Charlie by Writer' });
    feed = screen.getByRole('feed');
    mockLayoutBoxes(feed, {
      [bookEntryId('a')]: new DOMRect(20, 20, 600, 120),
      [bookEntryId('c')]: new DOMRect(20, 150, 600, 120),
    });
    vi.useFakeTimers();
    fireEvent.pointerDown(alphaRoot, pointer(200, 80));
    fireEvent.pointerMove(alphaRoot, pointer(200, 210));
    act(() => { vi.advanceTimersByTime(GROUPING_HOVER_DELAY_MS + 100); });
    expect(charlieRoot).not.toHaveAttribute('data-grouping-target');
    fireEvent.pointerUp(alphaRoot, pointer(200, 210));
    vi.useRealTimers();
    expect(await listShelves()).toHaveLength(1);

    // Inside a Shelf interior: dragging book onto book reorders inside the Shelf and never creates a nested Shelf.
    view.unmount();
    renderLibrary(getShelfPath(shelf.id));
    const alphaInside = await screen.findByRole('button', { name: 'Alpha by Writer' });
    const betaInside = screen.getByRole('button', { name: 'Beta by Writer' });
    feed = screen.getByRole('feed');
    mockLayoutBoxes(feed, {
      [bookEntryId('a')]: new DOMRect(20, 20, 600, 120),
      [bookEntryId('b')]: new DOMRect(20, 150, 600, 120),
    });
    vi.useFakeTimers();
    fireEvent.pointerDown(alphaInside, pointer(200, 80));
    fireEvent.pointerMove(alphaInside, pointer(200, 210));
    act(() => { vi.advanceTimersByTime(GROUPING_HOVER_DELAY_MS + 100); });
    expect(betaInside).not.toHaveAttribute('data-grouping-target');
    fireEvent.pointerMove(alphaInside, pointer(200, 260));
    vi.useRealTimers();
    fireEvent.pointerUp(alphaInside, pointer(200, 260));
    await waitFor(async () => expect((await listShelves())[0].bookIds).toEqual(['b', 'a']));
    expect(await listShelves()).toHaveLength(1);
  });

  it.each([true, false])('checks live layout before dropping without a pointer move (resize event: %s)', async (resize) => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    await saveSettings({ ...DEFAULT_SETTINGS, libraryLayout: 'grid' });
    renderLibrary();
    const alpha = await screen.findByRole('button', { name: 'Alpha by Writer' });
    const beta = screen.getByRole('button', { name: 'Beta by Writer' });
    const feed = screen.getByRole('feed');
    mockLayoutBoxes(feed, {
      [bookEntryId('a')]: new DOMRect(20, 20, 200, 300),
      [bookEntryId('b')]: new DOMRect(240, 20, 200, 300),
    }, '200px 200px');
    vi.useFakeTimers();
    fireEvent.pointerDown(alpha, pointer(120, 170));
    fireEvent.pointerMove(alpha, pointer(340, 170));
    act(() => vi.advanceTimersByTime(GROUPING_HOVER_DELAY_MS));
    expect(beta).toHaveAttribute('data-grouping-target', 'true');
    fireEvent.keyDown(alpha, { key: 'F10', shiftKey: true });
    expect(screen.queryByRole('menu')).toBeNull();

    vi.mocked(beta.getBoundingClientRect).mockReturnValue(new DOMRect(20, 340, 200, 300));
    feed.style.gridTemplateColumns = '200px';
    if (resize) {
      fireEvent.resize(window);
      expect(beta).not.toHaveAttribute('data-grouping-target');
    }
    fireEvent.pointerUp(alpha, pointer(340, 170));
    vi.useRealTimers();
    expect(await listShelves()).toEqual([]);
  });

  it.each([false, true])('rolls back shelf creation after settings fail (retry needed: %s)', async (retry) => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    await saveSettings({
      ...DEFAULT_SETTINGS,
      libraryLayout: 'list',
      librarySortField: 'custom',
      librarySortDirection: 'asc',
      customLibraryOrder: [bookEntryId('a'), bookEntryId('b')],
    });

    renderLibrary();
    const alpha = await screen.findByRole('button', { name: 'Alpha by Writer' });
    const beta = screen.getByRole('button', { name: 'Beta by Writer' });
    const feed = screen.getByRole('feed');
    mockLayoutBoxes(feed, {
      [bookEntryId('a')]: new DOMRect(20, 20, 600, 120),
      [bookEntryId('b')]: new DOMRect(20, 150, 600, 120),
    });

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('Quota exceeded');
    });

    const dissolve = retry ? vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementationOnce(() => {
      throw new Error('Shelf write failed');
    }) : undefined;

    vi.useFakeTimers();
    fireEvent.pointerDown(alpha, pointer(200, 80));
    fireEvent.pointerMove(alpha, pointer(200, 210));
    act(() => { vi.advanceTimersByTime(GROUPING_HOVER_DELAY_MS); });
    expect(beta).toHaveAttribute('data-grouping-target', 'true');
    vi.useRealTimers();
    fireEvent.pointerUp(alpha, pointer(200, 210));

    expect(await screen.findByText(/preferences could not be replaced/i)).toBeInTheDocument();
    if (retry) {
      expect(await listShelves()).toHaveLength(1);
      expect(screen.getByText(/book membership may still be changed/i)).toBeInTheDocument();
      dissolve?.mockRestore();
      fireEvent.click(screen.getByRole('button', { name: 'Retry undoing shelf change' }));
      await waitFor(() => expect(screen.queryByText(/book membership may still be changed/i)).toBeNull());
    }
    expect(await listShelves()).toEqual([]);
    expect((await getSettings())?.customLibraryOrder).toEqual([bookEntryId('a'), bookEntryId('b')]);
  });

  it('preserves later membership changes and clears recovery if a pending shelf is dissolved before Retry', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    await addBook(book('c', 'Charlie'));
    await saveSettings({
      ...DEFAULT_SETTINGS,
      libraryLayout: 'list',
      librarySortField: 'custom',
      librarySortDirection: 'asc',
      customLibraryOrder: [bookEntryId('a'), bookEntryId('b'), bookEntryId('c')],
    });

    renderLibrary();
    const alpha = await screen.findByRole('button', { name: 'Alpha by Writer' });
    const beta = screen.getByRole('button', { name: 'Beta by Writer' });
    const feed = screen.getByRole('feed');
    mockLayoutBoxes(feed, {
      [bookEntryId('a')]: new DOMRect(20, 20, 600, 120),
      [bookEntryId('b')]: new DOMRect(20, 150, 600, 120),
      [bookEntryId('c')]: new DOMRect(20, 280, 600, 120),
    });

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('Quota exceeded');
    });
    const failedDelete = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementationOnce(() => {
      throw new Error('Shelf write failed');
    });

    vi.useFakeTimers();
    fireEvent.pointerDown(alpha, pointer(200, 80));
    fireEvent.pointerMove(alpha, pointer(200, 210));
    act(() => { vi.advanceTimersByTime(GROUPING_HOVER_DELAY_MS); });
    expect(beta).toHaveAttribute('data-grouping-target', 'true');
    vi.useRealTimers();
    fireEvent.pointerUp(alpha, pointer(200, 210));

    expect(await screen.findByText(/book membership may still be changed/i)).toBeInTheDocument();
    failedDelete.mockRestore();

    const [created] = await listShelves();
    await moveBooksToShelf(created.id, ['c']);

    fireEvent.click(screen.getByRole('button', { name: 'Retry undoing shelf change' }));
    await waitFor(() => expect(screen.queryByText(/book membership may still be changed/i)).toBeNull());
    expect(await listShelves()).toContainEqual(expect.objectContaining({
      id: created.id,
      bookIds: ['b', 'a', 'c'],
    }));
  });

  it('clears add-to-shelf recovery when the destination shelf was already dissolved', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    const target = await createShelf('Reading', ['b']);
    await saveSettings({
      ...DEFAULT_SETTINGS,
      libraryLayout: 'list',
      librarySortField: 'custom',
      librarySortDirection: 'asc',
      customLibraryOrder: [bookEntryId('a'), shelfEntryId(target.id)],
    });

    renderLibrary();
    const alpha = await screen.findByRole('button', { name: 'Alpha by Writer' });
    const shelfBtn = await screen.findByRole('button', { name: 'Open shelf Reading, 1 book' });
    const feed = screen.getByRole('feed');
    mockLayoutBoxes(feed, {
      [bookEntryId('a')]: new DOMRect(20, 20, 600, 120),
      [shelfEntryId(target.id)]: new DOMRect(20, 150, 600, 120),
    });

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('Quota exceeded');
    });
    let shelfPuts = 0;
    const realPut = IDBObjectStore.prototype.put;
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === 'shelves' && ++shelfPuts === 2) throw new Error('Rollback write failed');
      return realPut.apply(this, args);
    });

    vi.useFakeTimers();
    fireEvent.pointerDown(alpha, pointer(200, 80));
    fireEvent.pointerMove(alpha, pointer(200, 210));
    act(() => { vi.advanceTimersByTime(GROUPING_HOVER_DELAY_MS); });
    expect(shelfBtn).toHaveAttribute('data-grouping-target', 'true');
    vi.useRealTimers();
    fireEvent.pointerUp(alpha, pointer(200, 210));

    expect(await screen.findByText(/book membership may still be changed/i)).toBeInTheDocument();
    putSpy.mockRestore();

    await dissolveShelf(target.id);
    fireEvent.click(screen.getByRole('button', { name: 'Retry undoing shelf change' }));
    await waitFor(() => expect(screen.queryByText(/book membership may still be changed/i)).toBeNull());
    expect(await listShelves()).toEqual([]);
  });

  it('holds targets stationary during diagonal, upward, and downward entry, while preserving edge dwell and flick reorders', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    await addBook(book('c', 'Charlie'));
    await addBook(book('d', 'Delta'));
    const shelf = await createShelf('ShelfTarget');
    const initialOrder = [
      bookEntryId('a'), bookEntryId('b'), bookEntryId('c'), bookEntryId('d'), shelfEntryId(shelf.id),
    ];
    await saveSettings({
      ...DEFAULT_SETTINGS,
      libraryLayout: 'grid',
      libraryGridColumns: 4,
      librarySortField: 'custom',
      librarySortDirection: 'asc',
      customLibraryOrder: initialOrder,
    });

    const view = renderLibrary();
    await screen.findByRole('button', { name: 'Open shelf ShelfTarget, 0 books' });
    let feed = screen.getByRole('feed');
    // 2-row grid: Row 1 [a, b, c, d], Row 2 [shelf] (test downward/upward/diagonal).
    const gridRects = {
      [bookEntryId('a')]: new DOMRect(20, 20, 200, 300),
      [bookEntryId('b')]: new DOMRect(240, 20, 200, 300),
      [bookEntryId('c')]: new DOMRect(460, 20, 200, 300),
      [bookEntryId('d')]: new DOMRect(680, 20, 200, 300),
      [shelfEntryId(shelf.id)]: new DOMRect(20, 340, 200, 300),
    };
    mockLayoutBoxes(feed, gridRects, '200px 200px 200px 200px');

    const delta = screen.getByRole('button', { name: 'Delta by Writer' });
    const beta = screen.getByRole('button', { name: 'Beta by Writer' });

    // 1. Intentional hover (200ms) inside visible gap before scaled Beta (235, 170) reorders Delta before Beta.
    vi.useFakeTimers();
    fireEvent.pointerDown(delta, pointer(780, 170));
    fireEvent.pointerMove(delta, pointer(235, 170));
    expect(beta).not.toHaveAttribute('data-grouping-target');
    expect([...feed.children].map((el) => (el as HTMLElement).dataset.reorderId)).toEqual(initialOrder);
    act(() => { vi.advanceTimersByTime(GAP_INSERTION_DELAY_MS); });
    expect([...feed.children].map((el) => (el as HTMLElement).dataset.reorderId)).toEqual([
      bookEntryId('a'), bookEntryId('d'), bookEntryId('b'), bookEntryId('c'), shelfEntryId(shelf.id),
    ]);
    fireEvent.pointerCancel(delta, pointer(235, 170));
    vi.useRealTimers();

    // 2. Quick flick-drop into the visible gap before Beta without dwelling 200ms still flushes reorder on pointerUp.
    vi.useFakeTimers();
    fireEvent.pointerDown(delta, pointer(780, 170));
    fireEvent.pointerMove(delta, pointer(235, 170));
    vi.useRealTimers();
    fireEvent.pointerUp(delta, pointer(235, 170));
    await waitFor(async () => expect((await getSettings())?.customLibraryOrder).toEqual([
      bookEntryId('a'), bookEntryId('d'), bookEntryId('b'), bookEntryId('c'), shelfEntryId(shelf.id),
    ]));

    // 3. Re-arrange with Row 2 [c, d] and Row 1 [a, shelf, b] to test diagonal upward entry onto Beta and Shelf.
    view.unmount();
    const crossRowOrder = [
      bookEntryId('a'), shelfEntryId(shelf.id), bookEntryId('b'), bookEntryId('c'), bookEntryId('d'),
    ];
    await saveSettings({
      ...DEFAULT_SETTINGS,
      libraryLayout: 'grid',
      libraryGridColumns: 4,
      librarySortField: 'custom',
      librarySortDirection: 'asc',
      customLibraryOrder: crossRowOrder,
    });
    renderLibrary();
    await screen.findByRole('button', { name: 'Delta by Writer' });
    feed = screen.getByRole('feed');
    mockLayoutBoxes(feed, {
      [bookEntryId('a')]: new DOMRect(20, 20, 200, 300),
      [shelfEntryId(shelf.id)]: new DOMRect(240, 20, 200, 300),
      [bookEntryId('b')]: new DOMRect(460, 20, 200, 300),
      [bookEntryId('c')]: new DOMRect(20, 340, 200, 300),
      [bookEntryId('d')]: new DOMRect(240, 340, 200, 300),
    }, '200px 200px 200px 200px');

    const charlie = screen.getByRole('button', { name: 'Charlie by Writer' });
    const betaUp = screen.getByRole('button', { name: 'Beta by Writer' });
    const shelfUp = screen.getByRole('button', { name: 'Open shelf ShelfTarget, 0 books' });

    // Diagonal upward approach from Row 2 Col 0 (Charlie) across Beta's bottom-left rim (470, 310) into Beta's center (560, 170).
    vi.useFakeTimers();
    fireEvent.pointerDown(charlie, pointer(120, 490));
    fireEvent.pointerMove(charlie, pointer(470, 310)); // inside Beta's outer rim (would have displaced Beta without edge dwell)
    expect([...feed.children].map((el) => (el as HTMLElement).dataset.reorderId)).toEqual(crossRowOrder);
    fireEvent.pointerMove(charlie, pointer(560, 170)); // enters Beta's grouping zone before 140ms
    act(() => { vi.advanceTimersByTime(GROUPING_HOVER_DELAY_MS); });
    expect(betaUp).toHaveAttribute('data-grouping-target', 'true');
    // Leaving Beta's grouping zone toward Beta's top edge cancels pending grouping immediately.
    fireEvent.pointerMove(charlie, pointer(560, 25));
    expect(betaUp).not.toHaveAttribute('data-grouping-target');
    fireEvent.pointerCancel(charlie, pointer(560, 25));
    vi.useRealTimers();

    // Upward entry from Row 2 Col 1 (Delta) across ShelfTarget's bottom-left rim (250, 310) into center (340, 170).
    const deltaUp = screen.getByRole('button', { name: 'Delta by Writer' });
    vi.useFakeTimers();
    fireEvent.pointerDown(deltaUp, pointer(340, 490));
    fireEvent.pointerMove(deltaUp, pointer(250, 310));
    fireEvent.pointerMove(deltaUp, pointer(340, 170));
    act(() => { vi.advanceTimersByTime(GROUPING_HOVER_DELAY_MS); });
    expect(shelfUp).toHaveAttribute('data-grouping-target', 'true');
    vi.useRealTimers();
    fireEvent.pointerUp(deltaUp, pointer(340, 170));

    await screen.findByRole('button', { name: 'Open shelf ShelfTarget, 1 book' });
    expect((await listShelves())[0].bookIds).toEqual(['d']);
  });

  it('prevents cross-row target chasing during diagonal transit, supports quick-drop boundaries, preview offsets, and cancels stale timers on scroll/drop', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    await addBook(book('c', 'Charlie'));
    await addBook(book('d', 'Delta'));
    await addBook(book('e', 'Echo'));
    const initialOrder = [
      bookEntryId('a'), bookEntryId('b'), bookEntryId('c'), bookEntryId('d'), bookEntryId('e'),
    ];
    await saveSettings({
      ...DEFAULT_SETTINGS,
      libraryLayout: 'grid',
      libraryGridColumns: 4,
      librarySortField: 'custom',
      librarySortDirection: 'asc',
      customLibraryOrder: initialOrder,
    });

    const view = renderLibrary();
    await screen.findByRole('button', { name: 'Echo by Writer' });
    let feed = screen.getByRole('feed');
    const twoRowRects = {
      [bookEntryId('a')]: new DOMRect(20, 20, 200, 300),
      [bookEntryId('b')]: new DOMRect(240, 20, 200, 300),
      [bookEntryId('c')]: new DOMRect(460, 20, 200, 300),
      [bookEntryId('d')]: new DOMRect(680, 20, 200, 300),
      [bookEntryId('e')]: new DOMRect(20, 340, 200, 300),
    };
    mockLayoutBoxes(feed, twoRowRects, '200px 200px 200px 200px');

    const echo = screen.getByRole('button', { name: 'Echo by Writer' });
    const beta = screen.getByRole('button', { name: 'Beta by Writer' });

    // 1. Diagonal upward transit from Row 2 Col 0 ('e') across 'a' bottom gap (180, 330) into 'b' center (340, 170).
    // Row 1 must stay stationary while crossing (< 45ms) so 'b' is never pushed out of Col 1 before grouping engages.
    vi.useFakeTimers();
    fireEvent.pointerDown(echo, pointer(120, 490));
    act(() => { vi.advanceTimersByTime(25); });
    fireEvent.pointerMove(echo, pointer(180, 330)); // crossing gap below 'a'
    expect([...feed.children].map((el) => (el as HTMLElement).dataset.reorderId)).toEqual(initialOrder);
    act(() => { vi.advanceTimersByTime(25); });
    fireEvent.pointerMove(echo, pointer(340, 170)); // lands on 'b' center before 45ms gap dwell expires
    expect([...feed.children].map((el) => (el as HTMLElement).dataset.reorderId)).toEqual(initialOrder);
    act(() => { vi.advanceTimersByTime(GROUPING_HOVER_DELAY_MS); });
    expect(beta).toHaveAttribute('data-grouping-target', 'true');

    // Window scroll shifts target out from under pointer -> stale timer/visual cleared immediately.
    vi.spyOn(beta, 'getBoundingClientRect').mockReturnValue(new DOMRect(240, -400, 200, 300));
    act(() => { window.dispatchEvent(new Event('scroll')); });
    expect(beta).not.toHaveAttribute('data-grouping-target');
    fireEvent.pointerCancel(echo, pointer(340, 170));
    vi.useRealTimers();
    expect(await listShelves()).toEqual([]);

    // Restore Beta rect and test hover -> release after bubble appears (120ms) but before 200ms (no stale timer fires later).
    mockLayoutBoxes(feed, twoRowRects, '200px 200px 200px 200px');
    vi.useFakeTimers();
    fireEvent.pointerDown(echo, pointer(120, 490));
    fireEvent.pointerMove(echo, pointer(340, 170));
    act(() => { vi.advanceTimersByTime(GROUPING_BUBBLE_DELAY_MS + 10); });
    expect(beta).toHaveAttribute('data-grouping-candidate', 'true');
    expect(beta).not.toHaveAttribute('data-grouping-target');
    fireEvent.pointerUp(echo, pointer(340, 170));
    expect(beta).not.toHaveAttribute('data-grouping-candidate');
    act(() => { vi.advanceTimersByTime(GROUPING_HOVER_DELAY_MS + 50); });
    expect(beta).not.toHaveAttribute('data-grouping-target');
    vi.useRealTimers();
    expect(await listShelves()).toEqual([]);

    // 2. Quick-drop above first row (boundary before Alpha) and into cross-row gap without waiting 200ms.
    vi.useFakeTimers();
    fireEvent.pointerDown(echo, pointer(120, 490));
    fireEvent.pointerMove(echo, pointer(120, 10)); // above Row 1 stays stationary briefly, commits on release
    expect([...feed.children].map((el) => (el as HTMLElement).dataset.reorderId)).toEqual(initialOrder);
    vi.useRealTimers();
    fireEvent.pointerUp(echo, pointer(120, 10));
    await waitFor(async () => expect((await getSettings())?.customLibraryOrder).toEqual([
      bookEntryId('e'), bookEntryId('a'), bookEntryId('b'), bookEntryId('c'), bookEntryId('d'),
    ]));

    // Quick-drop Echo into interior gap below Beta (340, 330) without waiting 260ms.
    mockLayoutBoxes(feed, {
      [bookEntryId('e')]: new DOMRect(20, 20, 200, 300),
      [bookEntryId('a')]: new DOMRect(240, 20, 200, 300),
      [bookEntryId('b')]: new DOMRect(460, 20, 200, 300),
      [bookEntryId('c')]: new DOMRect(680, 20, 200, 300),
      [bookEntryId('d')]: new DOMRect(20, 340, 200, 300),
    }, '200px 200px 200px 200px');
    const alphaQuick = screen.getByRole('button', { name: 'Alpha by Writer' });
    const deltaQuick = screen.getByRole('button', { name: 'Delta by Writer' });
    vi.useFakeTimers();
    fireEvent.pointerDown(deltaQuick, pointer(120, 490));
    fireEvent.pointerMove(deltaQuick, pointer(340, 330)); // gap below 'a' (live layout stays stationary)
    expect([...feed.children].map((el) => (el as HTMLElement).dataset.reorderId)).toEqual([
      bookEntryId('e'), bookEntryId('a'), bookEntryId('b'), bookEntryId('c'), bookEntryId('d'),
    ]);
    vi.useRealTimers();
    fireEvent.pointerUp(deltaQuick, pointer(340, 330));
    await waitFor(async () => expect((await getSettings())?.customLibraryOrder).toEqual([
      bookEntryId('e'), bookEntryId('a'), bookEntryId('d'), bookEntryId('b'), bookEntryId('c'),
    ]));

    // Quick-drop Alpha below the last row (y = 655 > 640) -> places Alpha at end.
    mockLayoutBoxes(feed, {
      [bookEntryId('e')]: new DOMRect(20, 20, 200, 300),
      [bookEntryId('a')]: new DOMRect(240, 20, 200, 300),
      [bookEntryId('d')]: new DOMRect(460, 20, 200, 300),
      [bookEntryId('b')]: new DOMRect(680, 20, 200, 300),
      [bookEntryId('c')]: new DOMRect(20, 340, 200, 300),
    }, '200px 200px 200px 200px');
    vi.useFakeTimers();
    fireEvent.pointerDown(alphaQuick, pointer(340, 170));
    fireEvent.pointerMove(alphaQuick, pointer(120, 655));
    vi.useRealTimers();
    fireEvent.pointerUp(alphaQuick, pointer(120, 655));
    await waitFor(async () => expect((await getSettings())?.customLibraryOrder).toEqual([
      bookEntryId('e'), bookEntryId('d'), bookEntryId('b'), bookEntryId('c'), bookEntryId('a'),
    ]));

    // 3. The rendered preview stays centered on the pointer, even at the edge of a target.
    mockLayoutBoxes(feed, {
      [bookEntryId('e')]: new DOMRect(20, 20, 200, 300),
      [bookEntryId('d')]: new DOMRect(240, 20, 200, 300),
      [bookEntryId('b')]: new DOMRect(460, 20, 200, 300),
      [bookEntryId('c')]: new DOMRect(680, 20, 200, 300),
      [bookEntryId('a')]: new DOMRect(20, 340, 200, 300),
    }, '200px 200px 200px 200px');
    const alphaGrab = screen.getByRole('button', { name: 'Alpha by Writer' });
    const deltaTarget = screen.getByRole('button', { name: 'Delta by Writer' });
    vi.useFakeTimers();
    fireEvent.pointerDown(alphaGrab, pointer(120, 490));
    fireEvent.pointerMove(alphaGrab, pointer(120, 470)); // activate floating preview element in DOM
    const floatingPreview = document.body.querySelector<HTMLElement>('div[aria-hidden="true"][style*="translate3d"]');
    expect(floatingPreview).not.toBeNull();
    expect(floatingPreview!.closest('[data-drag-active="true"]')).toBeNull();
    const renderedBounds = () => {
      const offset = floatingPreview!.style.transform.slice('translate3d('.length).split(',').map(parseFloat);
      return new DOMRect(offset[0], offset[1], parseFloat(floatingPreview!.style.width), parseFloat(floatingPreview!.style.height));
    };
    vi.spyOn(floatingPreview!, 'getBoundingClientRect').mockImplementation(renderedBounds);
    fireEvent.pointerMove(alphaGrab, pointer(340, 312));
    expect(renderedBounds()).toEqual(new DOMRect(240, 162, 200, 300));
    act(() => { vi.advanceTimersByTime(GROUPING_HOVER_DELAY_MS); });
    expect(deltaTarget).not.toHaveAttribute('data-grouping-target');

    fireEvent.pointerMove(alphaGrab, pointer(340, 170));
    expect(renderedBounds()).toEqual(new DOMRect(240, 20, 200, 300));
    act(() => { vi.advanceTimersByTime(30); });
    expect(deltaTarget).not.toHaveAttribute('data-grouping-target');
    act(() => { vi.advanceTimersByTime(GROUPING_HOVER_DELAY_MS - 30); });
    expect(deltaTarget).toHaveAttribute('data-grouping-target', 'true');
    fireEvent.pointerUp(alphaGrab, pointer(340, 170));
    vi.useRealTimers();

    const groupedShelf = await screen.findByRole('button', { name: 'Open shelf Untitled-0, 2 books' });
    expect(groupedShelf).toBeInTheDocument();
    expect((await listShelves())[0]).toMatchObject({ name: 'Untitled-0', bookIds: ['d', 'a'] });

    // 4. Inside-Shelf multi-row drag preserves immediate reordering with no grouping delay.
    view.unmount();
    const shelf = await createShelf('MultiRowShelf', ['b', 'c', 'e']);
    renderLibrary(getShelfPath(shelf.id));
    const betaShelf = await screen.findByRole('button', { name: 'Beta by Writer' });
    feed = screen.getByRole('feed');
    mockLayoutBoxes(feed, {
      [bookEntryId('b')]: new DOMRect(20, 20, 200, 300),
      [bookEntryId('c')]: new DOMRect(240, 20, 200, 300),
      [bookEntryId('e')]: new DOMRect(20, 340, 200, 300),
    }, '200px 200px');

    fireEvent.pointerDown(betaShelf, pointer(120, 170));
    fireEvent.pointerMove(betaShelf, pointer(380, 170)); // right of Charlie center -> immediate 0ms reorder
    expect([...feed.children].map((el) => (el as HTMLElement).dataset.reorderId)).toEqual([
      bookEntryId('c'), bookEntryId('b'), bookEntryId('e'),
    ]);
    fireEvent.pointerUp(betaShelf, pointer(380, 170));
    await waitFor(async () => expect((await listShelves()).find((item) => item.id === shelf.id)?.bookIds).toEqual(['c', 'b', 'e']));
  });

  it('preserves 80ms gap dwell continuity across gap midpoints and remains unblocked during active FLIP animations', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    await addBook(book('c', 'Charlie'));
    await addBook(book('d', 'Delta'));
    const initialOrder = [bookEntryId('a'), bookEntryId('b'), bookEntryId('c'), bookEntryId('d')];
    await saveSettings({
      ...DEFAULT_SETTINGS,
      libraryLayout: 'grid',
      libraryGridColumns: 4,
      librarySortField: 'custom',
      librarySortDirection: 'asc',
      customLibraryOrder: initialOrder,
    });

    renderLibrary();
    const delta = await screen.findByRole('button', { name: 'Delta by Writer' });
    const feed = screen.getByRole('feed');
    const rects = {
      [bookEntryId('a')]: new DOMRect(20, 20, 200, 300),
      [bookEntryId('b')]: new DOMRect(240, 20, 200, 300),
      [bookEntryId('c')]: new DOMRect(460, 20, 200, 300),
      [bookEntryId('d')]: new DOMRect(680, 20, 200, 300),
    };
    mockLayoutBoxes(feed, rects, '200px 200px 200px 200px');

    // Enable non-reduced-motion FLIP animations with mock WAAPI Animation handles.
    vi.spyOn(window, 'matchMedia').mockImplementation((media) => ({
      ...originalMatchMedia(media),
      matches: false,
    }));
    const cancelSpy = vi.fn();
    const animateSpy = vi.fn(() => ({ cancel: cancelSpy }) as unknown as Animation);
    // Assign dynamic slot positions based on each child's live DOM index in the feed
    // so React DOM reorders produce real non-zero FLIP deltas.
    for (const child of feed.children) {
      const el = child as HTMLElement;
      Object.assign(el, {
        animate: animateSpy,
        setPointerCapture: vi.fn(),
        releasePointerCapture: vi.fn(),
        hasPointerCapture: () => false,
      });
      vi.spyOn(el, 'getBoundingClientRect').mockImplementation(() => {
        const index = [...feed.children].indexOf(el);
        return new DOMRect(20 + index * 220, 20, 200, 300);
      });
    }

    vi.useFakeTimers();
    fireEvent.pointerDown(delta, pointer(780, 170));
    // Move to left side of b/c gap midpoint (445, 170 => after b, index 2).
    fireEvent.pointerMove(delta, pointer(445, 170));
    act(() => { vi.advanceTimersByTime(GAP_INSERTION_DELAY_MS - 30); });
    // Wobble across midpoint to right side of gap (455, 170 => before c, still index 2): timer must NOT reset.
    fireEvent.pointerMove(delta, pointer(455, 170));
    act(() => { vi.advanceTimersByTime(30); });
    expect([...feed.children].map((el) => (el as HTMLElement).dataset.reorderId)).toEqual([
      bookEntryId('a'), bookEntryId('b'), bookEntryId('d'), bookEntryId('c'),
    ]);
    expect(animateSpy).toHaveBeenCalled();

    // Drag into Beta's shallow left edge / partial-overlap zone (265, 170) while FLIP is in flight:
    // partial overlap between Alpha and Beta must prioritize 45ms reorder rather than stealing grouping.
    const betaEl = screen.getByRole('button', { name: 'Beta by Writer' });
    fireEvent.pointerMove(delta, pointer(265, 170));
    expect(betaEl).not.toHaveAttribute('data-grouping-candidate');
    act(() => { vi.advanceTimersByTime(GAP_INSERTION_DELAY_MS); });
    expect(betaEl).not.toHaveAttribute('data-grouping-candidate');
    expect([...feed.children].map((el) => (el as HTMLElement).dataset.reorderId)).toEqual([
      bookEntryId('a'), bookEntryId('d'), bookEntryId('b'), bookEntryId('c'),
    ]);
    expect(cancelSpy).toHaveBeenCalled();

    fireEvent.pointerUp(delta, pointer(265, 170));
    vi.useRealTimers();
    await waitFor(async () => expect((await getSettings())?.customLibraryOrder).toEqual([
      bookEntryId('a'), bookEntryId('d'), bookEntryId('b'), bookEntryId('c'),
    ]));
  });
});
