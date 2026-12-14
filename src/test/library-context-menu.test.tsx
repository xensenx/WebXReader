import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import WorkspaceRoutes from '../app/WorkspaceRoutes';
import { SettingsProvider } from '../app/providers/SettingsContext';
import { addBook, clearDatabase, clearSettings, getSettings, saveSettings } from '../core/storage/database';
import { clearLibraryViewState } from '../features/library/library-state';
import { invalidateBooksCache } from '../hooks/useBooks';
import { DEFAULT_SETTINGS, type Book } from '../types/book';
import * as bookCovers from '../assets/covers/default-book-cover';
import cardStyles from '../components/library/BookCard.module.css';
import headerStyles from '../components/common/MainPageHeader.module.css';

function book(id: string, title: string, overrides: Partial<Book> = {}): Book {
  return {
    id, title, author: 'Reader', description: '', language: '', publisher: '', publicationDate: '',
    identifiers: {}, sourceFormat: 'txt', originalFilename: `${id}.txt`, fileSize: 300, contentHash: id,
    importedAt: 1, updatedAt: 1, userTags: [], userRating: null, favorite: false, archived: false,
    readingStatus: 'unread', lastOpenedAt: null, tableOfContents: [], totalChapters: 1, ...overrides,
  };
}

function renderWorkspace(path = '/') {
  return render(<MemoryRouter initialEntries={[path]}><SettingsProvider><WorkspaceRoutes /></SettingsProvider></MemoryRouter>);
}

const canvas = () => screen.getByRole('main', { name: 'Library' });
const card = (title = 'Alpha') => screen.getByRole('button', { name: `${title} by Reader` });
const item = (name: string) => screen.getByRole('menuitem', { name });
const option = (name: string) => screen.getByRole('menuitemradio', { name });
const openCanvas = () => fireEvent.contextMenu(canvas(), { button: 2, clientX: 40, clientY: 80 });
const openSubmenu = (name: string) => fireEvent.click(item(name), { detail: 1 });

beforeEach(async () => {
  await clearDatabase();
  await clearSettings();
  clearLibraryViewState();
  invalidateBooksCache();
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Library context menus', () => {
  it.each(['grid', 'list'] as const)('distinguishes the canvas and book actions in %s view', async (libraryLayout) => {
    await saveSettings({ ...DEFAULT_SETTINGS, libraryLayout });
    await addBook(book('a', 'Alpha', { favorite: true, readingStatus: 'completed' }));
    renderWorkspace();
    const alpha = await screen.findByRole('button', { name: 'Alpha by Reader' });
    const actions = screen.getByRole('button', { name: 'Actions for Alpha' });
    expect(openCanvas()).toBe(false);
    expect(item('Create new shelf')).not.toHaveAttribute('aria-disabled');

    expect(fireEvent.contextMenu(within(alpha).getByText('Alpha'), { button: 2 })).toBe(false);
    expect(screen.getAllByRole('menu')).toHaveLength(1);
    expect(screen.getByRole('menu', { name: 'Actions for Alpha' })).toHaveFocus();
    const labels = screen.getAllByRole('menuitem').map((entry) => entry.textContent);
    expect(labels).toEqual(['Add to series', 'Move to shelf', 'Edit Details', 'Remove Favorite', 'Mark as Unread', 'Archive', 'Export File', 'Delete']);
    expect(actions).toHaveAttribute('aria-expanded', 'false');
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(alpha).not.toHaveFocus();

    fireEvent.click(actions);
    expect(actions).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByRole('menuitem').map((entry) => entry.textContent)).toEqual(labels);
    expect(item('Add to series')).toHaveFocus();
    const user = userEvent.setup();
    await user.tab();
    expect(item('Move to shelf')).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(item('Edit Details')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(actions).toHaveFocus();
    fireEvent.click(actions);
    fireEvent.click(actions);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(actions);
    fireEvent.contextMenu(alpha, { button: 2 });
    expect(actions).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getAllByRole('menu')).toHaveLength(1);
    fireEvent.click(item('Delete'));
    expect(await screen.findByRole('dialog', { name: 'Delete Book' })).toHaveTextContent('Alpha');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('updates the shared view, sort and persisted density preferences', async () => {
    await saveSettings({ ...DEFAULT_SETTINGS, librarySortDirection: 'asc' });
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Zulu'));
    renderWorkspace();
    await screen.findByRole('button', { name: 'Alpha by Reader' });

    openCanvas();
    openSubmenu('Books per row');
    expect(option('4 — Default')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(option('6'));
    expect(screen.getByRole('feed')).toHaveAttribute('data-columns', '6');
    await waitFor(async () => expect((await getSettings())?.libraryGridColumns).toBe(6));

    openCanvas();
    openSubmenu('View');
    expect(option('Grid')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(option('List'));
    expect(screen.getByRole('feed')).not.toHaveAttribute('data-columns');
    openCanvas();
    expect(item('Books per row')).toHaveAttribute('aria-disabled', 'true');
    openSubmenu('Sort by');
    expect(screen.getAllByRole('menuitemradio').map((entry) => entry.textContent)).toEqual(['Custom Order', 'Recently Added', 'Title', 'Author']);
    fireEvent.click(option('Title'));
    openCanvas();
    openSubmenu('Sort by');
    expect(option('Title')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(item('Sort Descending'));
    expect(screen.getByRole('feed').firstElementChild).toBe(card('Zulu'));
    await waitFor(async () => expect(await getSettings()).toMatchObject({ libraryLayout: 'list', librarySortField: 'title', librarySortDirection: 'desc' }));

    fireEvent.click(screen.getByRole('link', { name: 'Settings' }));
    expect(await screen.findByRole('radio', { name: '6' })).toBeChecked();
    cleanup();
    renderWorkspace('/settings');
    await waitFor(() => expect(screen.getByRole('radio', { name: '6' })).toBeChecked());
  });

  it.each([
    ['lastOpenedAt', 'Custom Order'],
    ['progress', 'Recently Added'],
  ] as const)('shows the effective sort option for the saved %s preference', async (librarySortField, label) => {
    await saveSettings({ ...DEFAULT_SETTINGS, librarySortField });
    await addBook(book('a', 'Alpha'));
    renderWorkspace();
    await screen.findByRole('button', { name: 'Alpha by Reader' });
    openCanvas();
    openSubmenu('Sort by');
    expect(option(label)).toHaveAttribute('aria-checked', 'true');
    expect((await getSettings())?.librarySortField).toBe(librarySortField);
  });

  it('opens the tools, starts selection, and replaces earlier selections with only the filtered results', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    await addBook(book('c', 'Alpha archived', { archived: true }));
    renderWorkspace();
    await screen.findByRole('button', { name: 'Beta by Reader' });
    openCanvas();
    fireEvent.click(item('Library tools'));
    expect(screen.getByRole('button', { name: 'Close tools' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close tools' }));
    openCanvas();
    fireEvent.click(item('Select books'));
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Beta by Reader' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Search by title, author, or tags' }), { target: { value: 'Alpha' } });
    await waitFor(() => expect(screen.getAllByRole('checkbox', { name: /by Reader/ })).toHaveLength(1));
    openCanvas();
    fireEvent.click(item('Select all'));
    const alpha = screen.getByRole('checkbox', { name: 'Alpha by Reader' });
    expect(alpha).toBeChecked();
    expect(screen.getByRole('toolbar', { name: 'Selected book actions' })).toHaveTextContent('1 book selected');
    fireEvent.contextMenu(alpha, { button: 2 });
    expect(alpha).toBeChecked();
    expect(item('Favorite')).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    fireEvent.change(screen.getByRole('textbox', { name: 'Search by title, author, or tags' }), { target: { value: 'missing' } });
    await screen.findByText('No Results Found');
    openCanvas();
    expect(item('Select books')).toHaveAttribute('aria-disabled', 'true');
    expect(item('Select all')).toHaveAttribute('aria-disabled', 'true');
  });

  it('switches dynamically between Select all and Deselect all by visible ID membership and preserves tools state', async () => {
    await addBook(book('a', 'Alpha', { readingStatus: 'completed' }));
    await addBook(book('b', 'Beta'));
    renderWorkspace();
    await screen.findByRole('button', { name: 'Beta by Reader' });

    const toggle = () => screen.getByRole('button', { name: /^Open tools|^Close tools/ });
    const dots = () => toggle().getElementsByClassName(headerStyles.toolsBadgeDot);

    // Partial selection keeps Select all.
    fireEvent.click(card('Alpha'), { ctrlKey: true });
    expect(dots()).toHaveLength(1);
    openCanvas();
    expect(item('Select all')).toBeInTheDocument();
    fireEvent.click(item('Select all'));
    expect(checkbox('Alpha')).toBeChecked();
    expect(checkbox('Beta')).toBeChecked();

    // Every visible book selected switches menu to Deselect all; unchecking one returns to Select all.
    openCanvas();
    expect(screen.queryByRole('menuitem', { name: 'Select all' })).toBeNull();
    expect(item('Deselect all')).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    fireEvent.click(checkbox('Beta'));
    openCanvas();
    expect(item('Select all')).toBeInTheDocument();
    fireEvent.click(item('Select all'));

    // Deselect all with tools closed preserves closed state and clears the selection indicator.
    fireEvent.click(screen.getByRole('button', { name: 'Close tools' }));
    expect(dots()).toHaveLength(1);
    openCanvas();
    fireEvent.click(item('Deselect all'));
    expect(screen.getByRole('button', { name: 'Open tools' })).toBeInTheDocument();
    expect(dots()).toHaveLength(0);
    expect(card('Alpha')).toBeInTheDocument();

    // Filtered scope: non-visible selected book ID does not count as selecting the visible filtered book.
    fireEvent.click(card('Beta'), { ctrlKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Open tools' }));
    fireEvent.click(screen.getByText('Reading status'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Completed' }));
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'Beta by Reader' })).toBeNull());
    openCanvas();
    expect(item('Select all')).toBeInTheDocument();
    fireEvent.click(item('Select all'));
    expect(checkbox('Alpha')).toBeChecked();

    // Closing tools shows dot for both filters and selection; Deselect all preserves open/closed state and active filter indicator.
    fireEvent.click(screen.getByRole('button', { name: 'Close tools' }));
    expect(toggle()).toHaveAccessibleName('Open tools (filters active)');
    expect(toggle()).toHaveAttribute('aria-description', 'Books selected');
    expect(dots()).toHaveLength(1);

    openCanvas();
    fireEvent.click(item('Deselect all'));
    expect(toggle()).toHaveAccessibleName('Open tools (filters active)');
    expect(toggle()).not.toHaveAttribute('aria-description');
    expect(dots()).toHaveLength(1);
    expect(card('Alpha')).toBeInTheDocument();
  });

  it('supports keyboard navigation, safe outside dismissal, resize and route changes', async () => {
    await addBook(book('a', 'Alpha'));
    renderWorkspace();
    await screen.findByRole('button', { name: 'Alpha by Reader' });
    const user = userEvent.setup();
    canvas().focus();
    await user.keyboard('{Shift>}{F10}{/Shift}');
    expect(item('Create new shelf')).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(item('View')).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(option('Grid')).toHaveFocus();
    await user.keyboard('{End}');
    expect(option('List')).toHaveFocus();
    await user.keyboard('{ArrowLeft}');
    expect(item('View')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(canvas()).toHaveFocus();

    card().focus();
    await user.keyboard('{ContextMenu}');
    expect(item('Add to series')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(card()).toHaveFocus();
    await user.keyboard('{ContextMenu}');
    await user.click(card());
    expect(screen.queryByRole('menu')).toBeNull();
    expect(card()).not.toHaveFocus();
    openCanvas();
    fireEvent.resize(window);
    expect(screen.queryByRole('menu')).toBeNull();

    openCanvas();
    fireEvent.focusIn(screen.getByRole('link', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('link', { name: 'Settings' }));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('keeps ordinary canvas clicks and pointer menu exits from leaving focus on the canvas', async () => {
    await addBook(book('a', 'Alpha'));
    renderWorkspace();
    await screen.findByRole('button', { name: 'Alpha by Reader' });
    const user = userEvent.setup();
    const main = canvas();
    expect(main).toHaveAttribute('tabindex', '0');
    main.focus();
    await user.click(main);
    expect(main).not.toHaveFocus();

    main.focus();
    openCanvas();
    const menu = screen.getByRole('menu', { name: 'Library context menu' });
    expect(menu).toHaveFocus();
    expect(menu).toHaveAttribute('data-pointer-focus');
    expect(item('View')).not.toHaveFocus();
    await user.keyboard('{Escape}');
    expect(menu).not.toBeInTheDocument();
    expect(main).not.toHaveFocus();

    openCanvas();
    await user.click(main);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(main).not.toHaveFocus();

    main.focus();
    await user.keyboard('{Shift>}{F10}{/Shift}');
    openSubmenu('View');
    const submenu = screen.getByRole('menu', { name: 'View' });
    expect(submenu).toHaveFocus();
    await user.click(option('Grid'));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(main).not.toHaveFocus();
  });

  it('opens hovered submenus without focusing items and supports switching to the keyboard', async () => {
    renderWorkspace();
    await screen.findByText('Your Library is Empty');
    const user = userEvent.setup();
    openCanvas();
    const menu = screen.getByRole('menu', { name: 'Library context menu' });
    vi.useFakeTimers();
    fireEvent.pointerOver(item('View'), { pointerType: 'mouse' });
    act(() => vi.advanceTimersByTime(160));
    vi.useRealTimers();
    expect(screen.getByRole('menu', { name: 'View' })).toBeInTheDocument();
    expect(menu).toHaveFocus();
    expect(item('View')).not.toHaveFocus();
    expect(option('Grid')).not.toHaveFocus();

    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowRight}');
    expect(option('Grid')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(item('View')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(canvas()).toHaveFocus();
  });

  it('keeps hovering submenus open across the gap, then closes or switches them after pointer leave', async () => {
    renderWorkspace();
    await screen.findByText('Your Library is Empty');
    openCanvas();
    const root = screen.getByRole('menu', { name: 'Library context menu' });
    const view = item('View');
    const density = item('Books per row');
    vi.useFakeTimers();
    const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));

    fireEvent.pointerOver(view);
    advance(160);
    const submenu = screen.getByRole('menu', { name: 'View' });
    fireEvent.pointerOut(view, { relatedTarget: document.body });
    advance(120);
    expect(submenu).toBeInTheDocument();
    fireEvent.pointerOver(submenu, { relatedTarget: document.body });
    advance(250);
    expect(submenu).toBeInTheDocument();
    fireEvent.pointerOut(submenu, { relatedTarget: view });
    advance(250);
    expect(submenu).toBeInTheDocument();

    fireEvent.pointerOut(view, { relatedTarget: density });
    advance(160);
    expect(submenu).not.toBeInTheDocument();
    const densityMenu = screen.getByRole('menu', { name: 'Books per row' });
    fireEvent.pointerOut(density, { relatedTarget: root });
    advance(199);
    expect(densityMenu).toBeInTheDocument();
    advance(1);
    expect(densityMenu).not.toBeInTheDocument();
    expect(root).toHaveFocus();
    expect(density).toHaveAttribute('aria-expanded', 'false');
  });

  it('clamps corner invocations and flips or stacks the submenu within the available width', () => {
    const viewportWidth = vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(520);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'menu') {
        return new DOMRect(parseFloat(this.style.left) || 0, parseFloat(this.style.top) || 0, 180, 210);
      }
      return new DOMRect(330, 175, 180, 24);
    });
    renderWorkspace();
    fireEvent.contextMenu(canvas(), { clientX: 519, clientY: 299, button: 2 });
    const rootMenu = screen.getByRole('menu', { name: 'Library context menu' });
    expect(rootMenu.style.left).toBe('336px');
    expect(rootMenu.style.top).toBe('86px');
    openSubmenu('View');
    expect(screen.getByRole('menu', { name: 'View' }).style.left).toBe('156px');
    expect(screen.getByRole('menu', { name: 'View' }).style.top).toBe('86px');
    fireEvent.resize(window);

    viewportWidth.mockReturnValue(280);
    openCanvas();
    const narrowRoot = screen.getByRole('menu', { name: 'Library context menu' });
    openSubmenu('View');
    expect(narrowRoot).toHaveAttribute('data-covered');
    const narrowSubmenu = screen.getByRole('menu', { name: 'View' });
    expect(narrowSubmenu).toHaveFocus();
    expect(narrowSubmenu).toHaveAttribute('data-pointer-focus');
    fireEvent.click(item('Back'), { detail: 1 });
    expect(narrowRoot).toHaveFocus();
  });

  it('preserves the native menu on library controls, links, editable content and other routes', async () => {
    renderWorkspace();
    const importButton = screen.getByRole('button', { name: 'Import Book' });
    const search = screen.getByRole('textbox', { name: 'Search by title, author, or tags' });
    const settings = screen.getByRole('link', { name: 'Settings' });
    for (const element of [importButton, search, settings]) expect(fireEvent.contextMenu(element, { button: 2 })).toBe(true);

    const editable = document.createElement('div');
    editable.contentEditable = 'true';
    editable.setAttribute('contenteditable', 'true');
    const link = document.createElement('a');
    link.href = '/settings';
    canvas().append(editable, link);
    expect(fireEvent.contextMenu(editable, { button: 2 })).toBe(true);
    expect(fireEvent.contextMenu(link, { button: 2 })).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(settings);
    expect(fireEvent.contextMenu(await screen.findByText('Application Theme'), { button: 2 })).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('preserves list reordering and external file drops alongside menu invocation', async () => {
    await saveSettings({ ...DEFAULT_SETTINGS, libraryLayout: 'list', librarySortField: 'title', librarySortDirection: 'asc' });
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    renderWorkspace();
    const alpha = await screen.findByRole('button', { name: 'Alpha by Reader' });
    const beta = card('Beta');
    const feed = screen.getByRole('feed');
    vi.spyOn(feed, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 500, 220));
    vi.spyOn(alpha, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 500, 100));
    vi.spyOn(beta, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 130, 500, 100));
    Object.assign(alpha, { setPointerCapture: vi.fn(), hasPointerCapture: () => false });
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({ matches: true, media: query }) as MediaQueryList);
    const pointer = { pointerId: 1, pointerType: 'mouse', clientX: 100 };

    fireEvent.pointerDown(alpha, { ...pointer, button: 2, clientY: 40 });
    fireEvent.contextMenu(alpha, { button: 2 });
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(alpha.setPointerCapture).not.toHaveBeenCalled();
    fireEvent.pointerDown(alpha, { ...pointer, button: 0, clientY: 40 });
    fireEvent.pointerMove(alpha, { ...pointer, clientY: 213 });
    fireEvent.pointerUp(alpha, { ...pointer, clientY: 213 });
    expect(feed.firstElementChild).toBe(beta);
    await waitFor(async () => expect((await getSettings())?.customBookOrder).toEqual(['b', 'a']));

    openCanvas();
    fireEvent.click(item('Import books'));
    expect(await screen.findByRole('dialog', { name: /import book/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    openCanvas();
    const dataTransfer = { types: ['Files'], files: [new File(['Chapter 1\nA dropped book.'], 'Dropped book.txt', { type: 'text/plain' })] };
    fireEvent.dragEnter(feed, { dataTransfer });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(fireEvent.dragOver(feed, { dataTransfer })).toBe(false);
    expect(fireEvent.drop(feed, { dataTransfer })).toBe(false);
    const dialog = await screen.findByRole('dialog', { name: /import book/i });
    expect(await within(dialog).findByText('Dropped book')).toBeInTheDocument();
  });
});

const pointer = (clientX: number, clientY: number, modifiers: PointerEventInit = {}): PointerEventInit => ({
  pointerType: 'mouse', pointerId: 1, isPrimary: true, clientX, clientY, button: 0, ...modifiers,
});

const checkbox = (title: string) => screen.getByRole('checkbox', { name: `${title} by Reader` });

function mockMarqueeLayout(positions: Record<string, [number, number]>) {
  const main = canvas();
  const surface = main.parentElement!;
  const feed = screen.getByRole('feed');
  const scroller = document.scrollingElement ?? document.documentElement;
  scroller.scrollTop = 0;
  const capture = vi.fn();
  const release = vi.fn();
  Object.assign(surface, { setPointerCapture: capture, releasePointerCapture: release, hasPointerCapture: () => capture.mock.calls.length > release.mock.calls.length });
  vi.spyOn(surface, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, -scroller.scrollTop, 600, 1200));
  vi.spyOn(feed, 'getBoundingClientRect').mockImplementation(() => new DOMRect(50, 60 - scroller.scrollTop, 500, 1100));
  const measurements = Object.entries(positions).map(([title, [x, y]]) => vi.spyOn(card(title), 'getBoundingClientRect')
    .mockImplementation(() => new DOMRect(x, y - scroller.scrollTop, 80, 55)));

  const frames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 0;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++nextFrameId, callback);
    return nextFrameId;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => { frames.delete(id); });
  function frame() {
    act(() => {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback(0));
    });
  }
  return { main, surface, feed, frame, scroller, capture, release, measurements, frames };
}

describe('Library marquee and modifier selection', () => {
  it.each(['grid', 'list'] as const)('toggles Ctrl/Cmd clicks and selects ranges in the sorted %s view', async (libraryLayout) => {
    await saveSettings({ ...DEFAULT_SETTINGS, libraryLayout, librarySortField: 'title', librarySortDirection: 'desc' });
    for (const title of ['Beta', 'Delta', 'Alpha', 'Charlie']) await addBook(book(title, title));
    await addBook(book('hidden', 'Cedar', { archived: true }));
    renderWorkspace();
    const beta = await screen.findByRole('button', { name: 'Beta by Reader' });
    const setPointerCapture = vi.fn();
    Object.assign(beta, { setPointerCapture });
    fireEvent.pointerDown(beta, pointer(80, 100, { ctrlKey: true }));
    expect(setPointerCapture).not.toHaveBeenCalled();
    fireEvent.click(beta, { ctrlKey: true, detail: 1 });
    expect(checkbox('Beta')).toBeChecked();
    fireEvent.click(checkbox('Delta'), { shiftKey: true, detail: 1 });
    expect(checkbox('Delta')).toBeChecked();
    expect(checkbox('Charlie')).toBeChecked();
    expect(checkbox('Beta')).toBeChecked();
    expect(checkbox('Alpha')).not.toBeChecked();
    expect(screen.queryByRole('checkbox', { name: 'Cedar by Reader' })).toBeNull();
    fireEvent.click(checkbox('Charlie'), { metaKey: true, detail: 1 });
    expect(checkbox('Charlie')).not.toBeChecked();
    fireEvent.click(checkbox('Alpha'));
    expect(checkbox('Alpha')).toBeChecked();
  });

  it('grows and contracts from the grid gap, then opens the tools only on release', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    await addBook(book('c', 'Charlie'));
    renderWorkspace();
    await screen.findByRole('button', { name: 'Charlie by Reader' });
    const { feed, surface, frame, capture, release, measurements } = mockMarqueeLayout({ Alpha: [100, 100], Beta: [200, 100], Charlie: [100, 200] });
    const coverSources = vi.spyOn(bookCovers, 'getBookCoverSources');
    fireEvent.pointerDown(feed, pointer(190, 95));
    fireEvent.pointerMove(window, pointer(192, 97));
    frame();
    expect(capture).not.toHaveBeenCalled();
    expect(surface).not.toHaveAttribute('data-marquee-active');

    fireEvent.pointerMove(window, pointer(105, 210));
    frame();
    expect(surface).toHaveAttribute('data-marquee-active');
    expect(capture).toHaveBeenCalledWith(1);
    expect(card('Alpha')).toHaveClass(cardStyles.cardSelected);
    expect(card('Charlie')).toHaveClass(cardStyles.cardSelected);
    expect(card('Beta')).not.toHaveClass(cardStyles.cardSelected);
    expect(screen.getByRole('button', { name: 'Open tools' })).toBeInTheDocument();

    fireEvent.pointerMove(window, pointer(110, 140));
    frame();
    expect(card('Charlie')).not.toHaveClass(cardStyles.cardSelected);
    for (const measure of measurements) expect(measure).toHaveBeenCalledTimes(1);
    expect(coverSources).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }));
    coverSources.mockClear();
    fireEvent.pointerMove(window, pointer(115, 140));
    frame();
    expect(coverSources).not.toHaveBeenCalled();
    fireEvent.pointerUp(window, pointer(110, 140));
    expect(release).toHaveBeenCalledWith(1);
    expect(surface).not.toHaveAttribute('data-marquee-active');
    expect(screen.getByRole('button', { name: 'Close tools' })).toBeInTheDocument();
    expect(checkbox('Alpha')).toBeChecked();
    expect(checkbox('Charlie')).not.toBeChecked();
    fireEvent.click(checkbox('Beta'), { detail: 1 });
    expect(checkbox('Beta')).not.toBeChecked();
  });

  it('exits selection for a short empty-space click and preserves it on menu and control interactions', async () => {
    await addBook(book('a', 'Alpha'));
    renderWorkspace();
    await screen.findByRole('button', { name: 'Alpha by Reader' });
    const { main, feed, capture } = mockMarqueeLayout({ Alpha: [100, 100] });
    fireEvent.click(card(), { ctrlKey: true });

    openCanvas();
    fireEvent.pointerDown(feed, pointer(70, 85));
    fireEvent.pointerUp(feed, pointer(70, 85));
    fireEvent.click(feed, { detail: 1 });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(checkbox('Alpha')).toBeChecked();

    const toggle = screen.getByRole('button', { name: 'Open tools' });
    fireEvent.click(toggle);
    expect(checkbox('Alpha')).toBeChecked();
    const input = document.createElement('input');
    main.append(input);
    fireEvent.pointerDown(input, pointer(40, 80));
    fireEvent.pointerUp(main, pointer(40, 80));
    fireEvent.click(main, { detail: 1 });
    expect(checkbox('Alpha')).toBeChecked();

    fireEvent.pointerDown(feed, pointer(70, 85));
    fireEvent.pointerMove(window, pointer(72, 87));
    fireEvent.pointerUp(feed, pointer(72, 87));
    fireEvent.click(feed, { detail: 1 });
    expect(capture).not.toHaveBeenCalled();
    expect(card()).not.toHaveClass(cardStyles.cardSelected);
    expect(screen.getByRole('button', { name: 'Select' })).toBeInTheDocument();
    expect(toggle).toHaveAccessibleName('Close tools');
  });

  it('clears selection from empty canvas even when a filter hides every selected book', async () => {
    await addBook(book('a', 'Alpha'));
    const user = userEvent.setup();
    renderWorkspace();
    await screen.findByRole('button', { name: 'Alpha by Reader' });
    fireEvent.click(card(), { ctrlKey: true });
    fireEvent.change(screen.getByRole('textbox', { name: 'Search by title, author, or tags' }), { target: { value: 'missing' } });
    await screen.findByText('No Results Found');
    expect(screen.queryByRole('feed')).toBeNull();
    expect(screen.getByRole('button', { name: 'Open tools' })).toHaveAttribute('aria-description', 'Books selected');
    await user.click(canvas());
    expect(screen.getByRole('button', { name: 'Open tools' })).not.toHaveAttribute('aria-description');
  });

  it('toggles from each gesture snapshot, including shrinking and repeated drags', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    await addBook(book('c', 'Charlie'));
    renderWorkspace();
    await screen.findByRole('button', { name: 'Charlie by Reader' });
    const { main, frame } = mockMarqueeLayout({ Alpha: [100, 100], Beta: [200, 100], Charlie: [300, 100] });
    fireEvent.click(card(), { ctrlKey: true });
    fireEvent.click(checkbox('Charlie'), { ctrlKey: true });

    fireEvent.pointerDown(main, pointer(90, 90));
    expect(checkbox('Alpha')).toBeChecked();
    expect(checkbox('Charlie')).toBeChecked();
    fireEvent.pointerMove(window, pointer(270, 150));
    frame();
    expect(checkbox('Alpha')).not.toBeChecked();
    expect(checkbox('Beta')).toBeChecked();
    expect(checkbox('Charlie')).toBeChecked();

    fireEvent.pointerMove(window, pointer(95, 145));
    frame();
    expect(checkbox('Alpha')).toBeChecked();
    expect(checkbox('Beta')).not.toBeChecked();
    expect(checkbox('Charlie')).toBeChecked();

    fireEvent.pointerMove(window, pointer(270, 150));
    frame();
    fireEvent.pointerUp(window, pointer(270, 150));
    fireEvent.click(main, { detail: 1 });
    expect(checkbox('Alpha')).not.toBeChecked();
    expect(checkbox('Beta')).toBeChecked();
    expect(checkbox('Charlie')).toBeChecked();

    fireEvent.pointerDown(main, pointer(190, 90));
    expect(checkbox('Beta')).toBeChecked();
    fireEvent.pointerMove(window, pointer(270, 150));
    frame();
    fireEvent.pointerUp(window, pointer(270, 150));
    expect(checkbox('Alpha')).not.toBeChecked();
    expect(checkbox('Beta')).not.toBeChecked();
    expect(checkbox('Charlie')).toBeChecked();

    const toggle = screen.getByRole('button', { name: 'Close tools' });
    fireEvent.click(toggle);
    fireEvent.pointerDown(main, pointer(290, 90));
    fireEvent.pointerMove(window, pointer(370, 150));
    frame();
    fireEvent.pointerUp(window, pointer(370, 150));
    expect(checkbox('Charlie')).not.toBeChecked();
    expect(toggle).toHaveAccessibleName('Open tools');
  });

  it('reuses the tools dot for selection, filters, or both while the panel is closed', async () => {
    await addBook(book('a', 'Alpha', { readingStatus: 'completed' }));
    renderWorkspace();
    await screen.findByRole('button', { name: 'Alpha by Reader' });
    const toggle = screen.getByRole('button', { name: 'Open tools' });
    const dots = () => toggle.getElementsByClassName(headerStyles.toolsBadgeDot);
    expect(dots()).toHaveLength(0);

    fireEvent.click(card(), { ctrlKey: true });
    expect(dots()).toHaveLength(1);
    expect(toggle).toHaveAttribute('aria-description', 'Books selected');
    fireEvent.click(toggle);
    expect(dots()).toHaveLength(0);
    expect(screen.getByRole('toolbar', { name: 'Selected book actions' })).toHaveTextContent('1 book selected');

    fireEvent.click(screen.getByText('Reading status'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Completed' }));
    fireEvent.click(toggle);
    expect(toggle).toHaveAccessibleName('Open tools (filters active)');
    expect(toggle).toHaveAttribute('aria-description', 'Books selected');
    expect(dots()).toHaveLength(1);
    expect(checkbox('Alpha')).toBeChecked();
    fireEvent.keyDown(canvas(), { key: 'Escape' });
    expect(checkbox('Alpha')).not.toBeChecked();
    expect(toggle).toHaveAccessibleName('Open tools (filters active)');
    expect(toggle).not.toHaveAttribute('aria-description');
    expect(dots()).toHaveLength(1);

    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    fireEvent.click(toggle);
    expect(toggle).toHaveAccessibleName('Open tools');
    expect(dots()).toHaveLength(0);
  });

  it.each(['Escape', 'pointer cancellation', 'lost capture', 'viewport resize'])('restores the preceding selection on %s', async (reason) => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    renderWorkspace();
    await screen.findByRole('button', { name: 'Beta by Reader' });
    const { main, surface, frame, frames } = mockMarqueeLayout({ Alpha: [100, 100], Beta: [200, 100] });
    fireEvent.click(card(), { ctrlKey: true });
    fireEvent.pointerDown(main, pointer(90, 90));
    fireEvent.pointerMove(window, pointer(270, 150));
    frame();
    expect(checkbox('Alpha')).not.toBeChecked();
    expect(checkbox('Beta')).toBeChecked();
    if (reason === 'Escape') fireEvent.keyDown(main, { key: 'Escape' });
    else if (reason === 'pointer cancellation') fireEvent.pointerCancel(window, pointer(270, 150));
    else if (reason === 'lost capture') fireEvent.lostPointerCapture(surface, pointer(270, 150));
    else fireEvent.resize(window);
    expect(checkbox('Alpha')).toBeChecked();
    expect(checkbox('Beta')).not.toBeChecked();
    expect(surface).not.toHaveAttribute('data-marquee-active');
    expect(frames.size).toBe(0);
    expect(screen.getByRole('button', { name: 'Open tools' })).toBeInTheDocument();
  });

  it('defers Escape to an open menu or dialog before clearing selection', async () => {
    await addBook(book('a', 'Alpha'));
    renderWorkspace();
    await screen.findByRole('button', { name: 'Alpha by Reader' });
    fireEvent.click(card(), { ctrlKey: true });
    openCanvas();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(checkbox('Alpha')).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: 'Import Book' }));
    const dialog = await screen.findByRole('dialog', { name: /import book/i });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(dialog).not.toBeInTheDocument();
    expect(checkbox('Alpha')).toBeChecked();
    fireEvent.keyDown(canvas(), { key: 'Escape' });
    expect(checkbox('Alpha')).not.toBeChecked();
  });

  it('cancels an active marquee before the focused tools panel handles Escape', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    renderWorkspace();
    await screen.findByRole('button', { name: 'Beta by Reader' });
    const { main, surface, frame } = mockMarqueeLayout({ Alpha: [100, 100], Beta: [200, 100] });
    fireEvent.click(screen.getByRole('button', { name: 'Open tools' }));
    fireEvent.click(card(), { ctrlKey: true });
    const done = screen.getByRole('button', { name: 'Done' });
    done.focus();
    fireEvent.pointerDown(main, pointer(90, 90));
    fireEvent.pointerMove(window, pointer(270, 150));
    frame();
    expect(checkbox('Beta')).toBeChecked();
    expect(checkbox('Alpha')).not.toBeChecked();
    fireEvent.keyDown(done, { key: 'Escape' });
    expect(surface).not.toHaveAttribute('data-marquee-active');
    expect(checkbox('Alpha')).toBeChecked();
    expect(checkbox('Beta')).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Close tools' })).toBeInTheDocument();
  });

  it('allows marquee and Escape once the sort dropdown closes, and discards an active gesture on Done', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    renderWorkspace();
    await screen.findByRole('button', { name: 'Beta by Reader' });
    const { main, surface, frame } = mockMarqueeLayout({ Alpha: [100, 100], Beta: [200, 100] });
    fireEvent.click(screen.getByRole('button', { name: 'Open tools' }));
    fireEvent.click(card(), { ctrlKey: true });
    const sort = screen.getByRole('button', { name: 'Sort books by' });
    fireEvent.click(sort);
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    fireEvent.pointerDown(main, pointer(90, 90));
    fireEvent.pointerMove(window, pointer(270, 150));
    frame();
    expect(surface).not.toHaveAttribute('data-marquee-active');
    fireEvent.keyDown(sort, { key: 'Escape' });
    expect(checkbox('Alpha')).toBeChecked();
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.keyDown(main, { key: 'Escape' });
    expect(checkbox('Alpha')).not.toBeChecked();
    fireEvent.click(checkbox('Alpha'));

    fireEvent.pointerDown(main, pointer(90, 90));
    fireEvent.pointerMove(window, pointer(270, 150));
    frame();
    expect(checkbox('Beta')).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    fireEvent.pointerUp(window, pointer(270, 150));
    frame();
    expect(surface).not.toHaveAttribute('data-marquee-active');
    expect(card('Alpha')).not.toHaveClass(cardStyles.cardSelected);
    expect(card('Beta')).not.toHaveClass(cardStyles.cardSelected);
  });

  it('adds Cmd-drag results, auto-scrolls through more rows, and defers scroll writes', async () => {
    await saveSettings({ ...DEFAULT_SETTINGS, libraryLayout: 'list' });
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    await addBook(book('c', 'Charlie'));
    renderWorkspace();
    await screen.findByRole('button', { name: 'Charlie by Reader' });
    const { main, frame, scroller, measurements } = mockMarqueeLayout({ Alpha: [100, 100], Beta: [100, 300], Charlie: [100, 430] });
    vi.spyOn(scroller, 'clientHeight', 'get').mockReturnValue(400);
    vi.spyOn(scroller, 'scrollHeight', 'get').mockReturnValue(1400);
    fireEvent.click(card(), { metaKey: true });
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    try {
      fireEvent.pointerDown(main, pointer(90, 245, { metaKey: true }));
      fireEvent.pointerMove(window, pointer(180, 399));
      frame();
      expect(checkbox('Alpha')).toBeChecked();
      expect(checkbox('Beta')).toBeChecked();
      expect(checkbox('Charlie')).not.toBeChecked();
      frame();
      frame();
      fireEvent.scroll(window);
      expect(scroller.scrollTop).toBeGreaterThan(35);
      expect(checkbox('Charlie')).toBeChecked();
      expect(setItem).not.toHaveBeenCalled();
      for (const measure of measurements) expect(measure).toHaveBeenCalledTimes(1);
      fireEvent.pointerUp(window, pointer(180, 399));
      expect(checkbox('Alpha')).toBeChecked();
      expect(checkbox('Charlie')).toBeChecked();
      expect(setItem).toHaveBeenCalledTimes(1);
    } finally {
      scroller.scrollTop = 0;
    }
  });

  it('ignores right and touch drags, text, cards, and interactive descendants as marquee starts', async () => {
    await addBook(book('a', 'Alpha'));
    renderWorkspace();
    await screen.findByRole('button', { name: 'Alpha by Reader' });
    const { main, feed, surface, frame, capture } = mockMarqueeLayout({ Alpha: [100, 100] });
    const action = screen.getByRole('button', { name: 'Actions for Alpha' });
    const editable = document.createElement('input');
    main.append(editable);
    const attempts: [Element, PointerEventInit][] = [
      [main, { button: 2 }], [feed, { pointerType: 'touch' }], [card(), { ctrlKey: true }],
      [within(card()).getByText('Alpha'), { ctrlKey: true }], [action, {}], [editable, {}],
    ];
    for (const [target, extra] of attempts) {
      fireEvent.pointerDown(target, pointer(30, 40, extra));
      fireEvent.pointerMove(window, pointer(135, 125));
      frame();
      fireEvent.pointerUp(window, pointer(135, 125));
    }
    expect(surface).not.toHaveAttribute('data-marquee-active');
    expect(capture).not.toHaveBeenCalled();
    expect(card()).not.toHaveClass(cardStyles.cardSelected);
    fireEvent.click(action);
    expect(item('Edit Details')).toBeInTheDocument();
    expect(screen.getByRole('menu', { name: 'Actions for Alpha' }).contains(document.activeElement)).toBe(true);
    act(() => { main.focus(); });
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(action);
    expect(item('Edit Details')).toBeInTheDocument();
    expect(fireEvent.pointerDown(main, pointer(30, 40))).toBe(true);
    fireEvent.mouseDown(main);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.pointerMove(window, pointer(135, 125));
    frame();
    fireEvent.pointerUp(window, pointer(135, 125));
    expect(capture).not.toHaveBeenCalled();
  });

  it('restores selection when the layout changes and releases an in-flight gesture on navigation', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    renderWorkspace();
    await screen.findByRole('button', { name: 'Beta by Reader' });
    const { main, surface, frame, capture, release, frames } = mockMarqueeLayout({ Alpha: [100, 100], Beta: [200, 100] });
    fireEvent.click(screen.getByRole('button', { name: 'Open tools' }));
    fireEvent.click(card(), { ctrlKey: true });
    fireEvent.pointerDown(main, pointer(90, 90));
    fireEvent.pointerMove(window, pointer(270, 150));
    frame();
    expect(checkbox('Beta')).toBeChecked();
    expect(checkbox('Alpha')).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'List view' }));
    expect(screen.getByRole('feed')).not.toHaveAttribute('data-columns');
    expect(checkbox('Alpha')).toBeChecked();
    expect(checkbox('Beta')).not.toBeChecked();
    expect(surface).not.toHaveAttribute('data-marquee-active');

    fireEvent.pointerDown(main, pointer(190, 90));
    fireEvent.pointerMove(window, pointer(270, 150));
    expect(capture).toHaveBeenCalledTimes(2);
    expect(frames.size).toBe(1);
    fireEvent.click(screen.getByRole('link', { name: 'Settings' }));
    expect(await screen.findByRole('tab', { name: 'Appearance' })).toBeInTheDocument();
    expect(release).toHaveBeenCalledTimes(2);
    expect(frames.size).toBe(0);
    expect(surface).not.toBeInTheDocument();
  });
});
