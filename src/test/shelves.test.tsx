import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import WorkspaceRoutes from '../app/WorkspaceRoutes';
import { SettingsProvider } from '../app/providers/SettingsContext';
import {
  addBook, clearDatabase, clearSettings, createShelf, deleteBook, dissolveShelf, editShelf, exportBackup, exportBackupStream,
  getBook, getProgress, getSettings, listBookmarks, listShelves, listSeries, moveBooksToShelf, removeBooksFromShelf,
  renameShelf, reorderShelf, restoreBackup, saveBookBundle, saveBookmark, saveProgress, saveSeries, saveSettings, sortShelf,
} from '../core/storage/database';
import { clearLibraryViewState, getLibraryViewState, saveLibraryViewState } from '../features/library/library-state';
import { indexShelves } from '../features/library/shelf-entries';
import { bookEntryId, getShelfPath, shelfEntryId } from '../features/library/shelf-path';
import { invalidateBooksCache } from '../hooks/useBooks';
import { DEFAULT_SETTINGS, type BackupData, type Book } from '../types/book';

function book(id: string, title: string, options: Partial<Book> = {}): Book {
  return {
    id, title, author: 'Writer', description: '', language: '', publisher: '', publicationDate: '', identifiers: {},
    sourceFormat: 'txt', originalFilename: `${id}.txt`, fileSize: 0, contentHash: id, importedAt: 1, updatedAt: 1,
    userTags: [], userRating: null, favorite: false, archived: false, readingStatus: 'unread', lastOpenedAt: null,
    totalChapters: 1, tableOfContents: [], ...options,
  };
}

function HistoryBack() {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate(-1)}>History back</button>;
}

function renderLibrary(path = '/') {
  return render(<MemoryRouter initialEntries={[path]}><SettingsProvider><WorkspaceRoutes /><HistoryBack /></SettingsProvider></MemoryRouter>);
}

const canvas = () => screen.getByRole('main', { name: 'Library' });
const context = (label: string, target = canvas()) => {
  fireEvent.contextMenu(target, { button: 2 });
  fireEvent.click(screen.getByRole('menuitem', { name: label }));
};
const shelfCard = (name: string, count: number) => screen.findByRole('button', { name: `Open shelf ${name}, ${count} ${count === 1 ? 'book' : 'books'}` });
const search = () => screen.getByRole('textbox', { name: 'Search by title, author, or tags' });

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

describe('Shelf storage', () => {
  it('creates, renames, moves exclusively, removes and dissolves while retaining book data', async () => {
    const original = book('a', 'Alpha', { favorite: true });
    await addBook(original);
    await saveSeries({ id: 'series', title: 'Series', bookIds: ['a'] });
    await saveProgress({ bookId: 'a', chapterId: 'chapter', chapterProgress: 0.5, overallProgress: 0.5,
      scrollPosition: 0, pageIndex: 0, readingMode: 'scroll', lastUpdatedAt: 1 });
    await saveBookmark({ id: 'bookmark', bookId: 'a', chapterId: 'chapter', position: 0.5, label: 'Kept', selectedText: '', createdAt: 1 });
    const storedBook = await getBook('a');
    const first = await createShelf('  First  ', ['a', 'a', 'missing']);
    const second = await createShelf('Second');
    expect(first).toMatchObject({ name: 'First', bookIds: ['a'] });
    expect(second.bookIds).toEqual([]);
    await expect(moveBooksToShelf(second.id, ['a'])).rejects.toThrow(/review the current locations/);
    expect(await listShelves()).toEqual(expect.arrayContaining([first, second]));
    await moveBooksToShelf(second.id, ['a'], new Map([['a', first.id]]));
    expect(await listShelves()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first.id, bookIds: [] }), expect.objectContaining({ id: second.id, bookIds: ['a'] }),
    ]));
    await renameShelf(second.id, 'Renamed');
    await removeBooksFromShelf(second.id, ['a']);
    expect(await listShelves()).toContainEqual(expect.objectContaining({ id: second.id, name: 'Renamed', bookIds: [] }));
    await moveBooksToShelf(second.id, ['a']);
    await dissolveShelf(second.id);
    expect(await listShelves()).toHaveLength(1);
    expect(await getBook('a')).toEqual(storedBook);
    expect(await getProgress('a')).toMatchObject({ overallProgress: 0.5 });
    expect(await listBookmarks('a')).toHaveLength(1);
    expect(await listSeries()).toContainEqual(expect.objectContaining({ bookIds: ['a'] }));
  });

  it('preserves a large shelf with a bounded cover preview and prunes deleted books', async () => {
    const books = Array.from({ length: 128 }, (_, index) => book(`large-${index}`, `Title ${index}`));
    await Promise.all(books.map(addBook));
    const shelf = await createShelf('Large', books.map(({ id }) => id));
    expect(shelf.bookIds).toHaveLength(128);
    const entry = indexShelves(books, [shelf]).byId.get(shelf.id);
    expect(entry).toMatchObject({ count: 128 });
    expect(entry?.covers.map(({ id }) => id)).toEqual(books.slice(0, 4).map(({ id }) => id));
    await deleteBook(books[0].id);
    expect((await listShelves())[0].bookIds).toEqual(books.slice(1).map(({ id }) => id));
  });

  it('does not duplicate membership when two moves race', async () => {
    await addBook(book('a', 'Alpha'));
    const [first, second] = await Promise.all([createShelf('First'), createShelf('Second')]);
    const outcomes = await Promise.allSettled([moveBooksToShelf(first.id, ['a']), moveBooksToShelf(second.id, ['a'])]);
    expect(outcomes.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await listShelves()).flatMap(({ bookIds }) => bookIds)).toEqual(['a']);
  });

  it('assigns collision-free automatic names, enforces limits, and edits labels without touching membership', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    await createShelf('Untitled-0');
    await createShelf('Untitled-2');

    const auto1 = await createShelf('   ', ['a'], new Map(), "  Sen's shelf  ");
    expect(auto1).toMatchObject({ name: 'Untitled-1', label: "Sen's shelf", bookIds: ['a'] });
    const [auto3, auto4] = await Promise.all([createShelf(''), createShelf('  ', [], new Map(), '   ')]);
    expect([auto3.name, auto4.name].sort()).toEqual(['Untitled-3', 'Untitled-4']);
    expect(auto4.label).toBeUndefined();

    await expect(createShelf('x'.repeat(101))).rejects.toThrow(/valid shelf name/i);
    await expect(createShelf('Valid', [], new Map(), 'y'.repeat(41))).rejects.toThrow(/40 characters/i);

    await reorderShelf(auto1.id, ['a']);
    await sortShelf(auto1.id, 'title', 'desc');
    await editShelf(auto1.id, '  Sherlock Holmes  ', '  Volumes 1–26  ');
    expect((await listShelves()).find(({ id }) => id === auto1.id)).toMatchObject({
      name: 'Sherlock Holmes',
      label: 'Volumes 1–26',
      bookIds: ['a'],
      sortField: 'title',
      sortDirection: 'desc',
    });

    await editShelf(auto1.id, 'Sherlock Holmes', '   ');
    const cleared = (await listShelves()).find(({ id }) => id === auto1.id);
    expect(cleared?.label).toBeUndefined();
    expect(cleared?.bookIds).toEqual(['a']);

    // Existing >100-character names remain intact during label edits and backup round-trips.
    const legacyLongName = 'L'.repeat(115);
    const backup = await exportBackup();
    await clearDatabase();
    await restoreBackup({
      ...backup,
      shelves: [{
        id: 'legacy-long',
        name: legacyLongName,
        createdAt: 1,
        bookIds: [],
        sortField: 'custom',
        sortDirection: 'asc',
      }],
    });
    await editShelf('legacy-long', legacyLongName, 'Kept long name');
    expect((await listShelves()).find(({ id }) => id === 'legacy-long')).toMatchObject({
      name: legacyLongName,
      label: 'Kept long name',
    });
  });

  it('round-trips shelf data, labels and mixed ordering in both backup paths, and rejects invalid labels', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    await addBook(book('c', 'Charlie'));
    const shelf = await createShelf('My shelf', ['a', 'b'], new Map(), 'Computer Vision');
    const empty = await createShelf('Empty shelf');
    await reorderShelf(shelf.id, ['b', 'a']);
    await sortShelf(shelf.id, 'title', 'desc');
    const order = [shelfEntryId(shelf.id), bookEntryId('c'), shelfEntryId(empty.id)];
    await saveSettings({ ...DEFAULT_SETTINGS, librarySortField: 'custom', customLibraryOrder: order });
    const direct = await exportBackup();
    const reader = (await exportBackupStream('metadata-only')).getReader();
    const decoder = new TextDecoder();
    let json = '';
    for (let next = await reader.read(); !next.done; next = await reader.read()) json += decoder.decode(next.value, { stream: true });
    const streamed = JSON.parse(json + decoder.decode()) as BackupData;
    expect(streamed.shelves).toEqual(direct.shelves);
    await clearDatabase();
    expect((await restoreBackup(streamed)).shelvesRestored).toBe(2);
    expect(await listShelves()).toContainEqual(expect.objectContaining({
      id: shelf.id, label: 'Computer Vision', bookIds: ['b', 'a'], sortField: 'title', sortDirection: 'desc',
    }));
    expect((await getSettings())?.customLibraryOrder).toEqual(order);

    // Reject oversized or non-string shelf labels in untrusted backups while accepting legacy shelves without labels.
    await clearDatabase();
    const result = await restoreBackup({
      ...direct,
      shelves: [
        { id: 'legacy', name: 'Legacy', createdAt: 1, bookIds: [], sortField: 'custom', sortDirection: 'asc' },
        { id: 'too-long-label', name: 'Bad', label: 'z'.repeat(41), createdAt: 1, bookIds: [], sortField: 'custom', sortDirection: 'asc' },
        { id: 'bad-type-label', name: 'Bad2', label: 123 as unknown as string, createdAt: 1, bookIds: [], sortField: 'custom', sortDirection: 'asc' },
      ],
    });
    expect(result).toMatchObject({ shelvesRestored: 1, invalidRecords: 2 });
    expect(await listShelves()).toEqual([expect.objectContaining({ id: 'legacy', name: 'Legacy' })]);

    await clearDatabase();
    const { shelves: _shelves, ...legacy } = direct;
    expect((await restoreBackup({ ...legacy, version: 1 })).booksRestored).toBe(3);
    expect(await listShelves()).toEqual([]);
  });

  it('skips malformed, missing and conflicting restored shelf references', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    const backup = await exportBackup();
    const existing = await createShelf('Existing', ['a']);
    const shelf = { id: 'restored', name: 'Restored', bookIds: ['a', 'b', 'missing'], sortField: 'custom', sortDirection: 'asc', createdAt: 1 } as const;
    const result = await restoreBackup({ ...backup, shelves: [
      { ...shelf, bookIds: [...shelf.bookIds] }, { ...shelf, id: 'second', bookIds: ['b'] },
      { ...shelf, id: '../invalid', bookIds: [] },
    ] });
    expect(result).toMatchObject({ shelvesRestored: 2, conflictingRecords: 2, orphanedRecords: 1, invalidRecords: 1 });
    expect(await listShelves()).toEqual(expect.arrayContaining([
      existing, expect.objectContaining({ id: 'restored', bookIds: ['b'] }), expect.objectContaining({ id: 'second', bookIds: [] }),
    ]));
  });

  it('commits an imported bundle and its shelf membership atomically', async () => {
    const target = await createShelf('Imports');
    await saveBookBundle(book('a', 'Alpha'), { bookId: 'a', format: 'txt' }, undefined, null, target.id);
    expect(await listShelves()).toContainEqual(expect.objectContaining({ id: target.id, bookIds: ['a'] }));
    await dissolveShelf(target.id);
    await expect(saveBookBundle(book('b', 'Beta'), { bookId: 'b', format: 'txt' }, undefined, null, target.id)).rejects.toThrow(/no longer available/);
    expect(await getBook('b')).toBeUndefined();
  });

  it('deduplicates remapped customLibraryOrder and customBookOrder entries when restoring duplicate books', async () => {
    await addBook(book('dup-id', 'Alpha', { contentHash: 'hash-a' }));
    await addBook(book('second', 'Beta', { contentHash: 'hash-b' }));
    const shelf = await createShelf('Grouped', ['second']);
    await saveSettings({
      ...DEFAULT_SETTINGS,
      librarySortField: 'custom',
      customBookOrder: ['dup-id', 'second'],
      customLibraryOrder: [bookEntryId('dup-id'), shelfEntryId(shelf.id)],
    });
    const backup = await exportBackup();

    await clearDatabase();
    await addBook(book('existing-a', 'Alpha', { contentHash: 'hash-a' }));
    const restored = await restoreBackup({
      ...backup,
      settings: {
        ...DEFAULT_SETTINGS,
        librarySortField: 'custom',
        customBookOrder: ['dup-id', 'existing-a', 'second'],
        customLibraryOrder: [bookEntryId('dup-id'), bookEntryId('existing-a'), shelfEntryId(shelf.id)],
      },
    });
    expect(restored.duplicateBooks).toBe(1);
    expect(restored.shelvesRestored).toBe(1);
    const settings = await getSettings();
    expect(settings?.customBookOrder).toEqual(['existing-a', 'second']);
    expect(settings?.customLibraryOrder).toEqual([bookEntryId('existing-a'), shelfEntryId(shelf.id)]);
  });

  it('clears a previous mixed order when restoring legacy preferences', async () => {
    await addBook(book('a', 'Alpha'));
    await saveSettings({ ...DEFAULT_SETTINGS, customLibraryOrder: [bookEntryId('a')] });
    const backup = await exportBackup();
    const restored = await restoreBackup({ ...backup, settings: { ...DEFAULT_SETTINGS, customBookOrder: ['a'] } });
    expect(restored.preferencesRestored).toBe(true);
    const preferences = await getSettings();
    expect(Object.prototype.hasOwnProperty.call(preferences, 'customLibraryOrder')).toBe(true);
    expect({ ...DEFAULT_SETTINGS, customLibraryOrder: [bookEntryId('a')], ...preferences }.customLibraryOrder).toBeUndefined();
    expect(preferences?.customLibraryOrder).toBeUndefined();
    expect(preferences?.customBookOrder).toEqual(['a']);
  });
});

describe('Shelves in the library', () => {
  it('creates an empty shelf from the canvas, shares shelf actions and dissolves with confirmation', async () => {
    renderLibrary();
    await screen.findByText('Your Library is Empty');
    context('Create new shelf');
    const create = screen.getByRole('dialog', { name: 'Create new shelf' });
    fireEvent.change(within(create).getByRole('textbox', { name: 'Shelf name' }), { target: { value: 'Weekend' } });
    fireEvent.click(within(create).getByRole('button', { name: 'Create shelf' }));
    const card = await shelfCard('Weekend', 0);
    expect(within(card).getByText('Default Shelf')).toBeInTheDocument();
    fireEvent.contextMenu(card, { button: 2 });
    const labels = screen.getAllByRole('menuitem').map((item) => item.textContent);
    expect(labels).toEqual(['Open shelf', 'Edit shelf', 'Add books', 'Shelf details', 'Dissolve shelf']);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    fireEvent.click(within(card).getByRole('button', { name: 'Actions for shelf Weekend' }));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(labels);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit shelf' }));
    const edit = screen.getByRole('dialog', { name: 'Edit shelf' });
    expect(within(edit).getByRole('textbox', { name: 'Shelf name' })).toHaveValue('Weekend');
    expect(within(edit).getByRole('textbox', { name: 'Shelf label' })).toHaveValue('');
    expect(within(edit).getByRole('textbox', { name: 'Shelf label' })).toHaveAttribute('placeholder', 'Default Shelf');
    fireEvent.change(within(edit).getByRole('textbox', { name: 'Shelf name' }), { target: { value: 'Later' } });
    fireEvent.change(within(edit).getByRole('textbox', { name: 'Shelf label' }), { target: { value: '  Weekend reading  ' } });
    fireEvent.click(within(edit).getByRole('button', { name: 'Save changes' }));
    const renamed = await shelfCard('Later', 0);
    expect(within(renamed).getByText('Weekend reading')).toBeInTheDocument();
    context('Dissolve shelf', renamed);
    const dissolve = screen.getByRole('dialog', { name: 'Dissolve shelf' });
    expect(dissolve).toHaveTextContent('return to the library root');
    expect(dissolve).toHaveTextContent('Files and reading data are preserved');
    fireEvent.click(within(dissolve).getByRole('button', { name: 'Dissolve shelf' }));
    await screen.findByText('Your Library is Empty');
  });

  it('disables pointer and keyboard selection during a shelf save and restores them on failure', async () => {
    await addBook(book('a', 'Alpha'));
    renderLibrary();
    await screen.findByRole('button', { name: 'Alpha by Writer' });
    context('Create new shelf');
    const dialog = screen.getByRole('dialog', { name: 'Create new shelf' });
    const alpha = within(dialog).getByRole('checkbox', { name: /^Alpha by Writer/ });
    vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementationOnce(() => {
      throw new DOMException('Shelf write failed', 'QuotaExceededError');
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create shelf' }));
    expect(alpha).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(alpha);
    fireEvent.keyDown(alpha, { key: ' ' });
    expect(alpha).not.toBeChecked();
    await within(dialog).findByRole('alert');
    expect(alpha).not.toHaveAttribute('aria-disabled');
    fireEvent.keyDown(alpha, { key: 'Enter' });
    expect(alpha).toBeChecked();
  });

  it('restores shelf action focus after the Add books search takes focus', async () => {
    await addBook(book('a', 'Alpha'));
    await createShelf('Weekend');
    renderLibrary();
    const trigger = within(await shelfCard('Weekend', 0)).getByRole('button', { name: 'Actions for shelf Weekend' });
    fireEvent.click(trigger);
    expect(screen.getByRole('menuitem', { name: 'Open shelf' })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(screen.getByRole('menuitem', { name: 'Dissolve shelf' })).toHaveFocus();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add books' }));
    const picker = screen.getByRole('dialog', { name: 'Add books' });
    expect(within(picker).getByRole('textbox')).toHaveFocus();
    fireEvent.click(within(picker).getByRole('button', { name: 'Cancel' }));
    expect(trigger).toHaveFocus();
  });

  it('opens a shelf from a mixed-case route prefix and uses the matched shelf identity in the shell', async () => {
    await addBook(book('a', 'Alpha'));
    const shelf = await createShelf('Weekend', ['a']);
    saveLibraryViewState({ searchQuery: 'Alpha' }, shelf.id);
    renderLibrary('/Shelves/' + shelf.id);
    expect(await screen.findByRole('heading', { name: 'Weekend' })).toBeInTheDocument();
    expect(search()).toHaveValue('Alpha');
  });

  it('creates a shelf with bulk-selected books and requires approval when adding a shelved book', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    const source = await createShelf('Source', ['b']);
    renderLibrary();
    fireEvent.click(await screen.findByRole('button', { name: 'Alpha by Writer' }), { ctrlKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Open tools' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create shelf' }));
    const create = screen.getByRole('dialog', { name: 'Create new shelf' });
    expect(within(create).getByRole('checkbox', { name: /^Alpha by Writer/ })).toBeChecked();
    fireEvent.change(within(create).getByRole('textbox', { name: 'Shelf name' }), { target: { value: 'Destination' } });
    fireEvent.click(within(create).getByRole('button', { name: 'Create shelf' }));
    fireEvent.click(await shelfCard('Destination', 1));
    await screen.findByRole('heading', { name: 'Destination' });
    context('Add books');
    const picker = screen.getByRole('dialog', { name: 'Add books' });
    fireEvent.click(within(picker).getByRole('checkbox', { name: /Beta.*Shelf: Source/ }));
    fireEvent.click(within(picker).getByRole('button', { name: 'Add selected books' }));
    const confirm = screen.getByRole('dialog', { name: 'Confirm move to shelf' });
    expect(confirm).toHaveTextContent('out of Source and into Destination');
    expect((await listShelves()).find(({ id }) => id === source.id)?.bookIds).toEqual(['b']);
    fireEvent.click(within(confirm).getByRole('button', { name: 'Move books' }));
    const beta = await screen.findByRole('button', { name: 'Beta by Writer' });
    context('Remove from shelf', beta);
    const remove = screen.getByRole('dialog', { name: 'Remove from shelf' });
    fireEvent.click(within(remove).getByRole('button', { name: 'Remove from shelf' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Beta by Writer' })).toBeNull());
    expect(await getBook('b')).toBeDefined();
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Library location' })).getByRole('link', { name: 'Library' }));
    const ungrouped = await screen.findByRole('button', { name: 'Beta by Writer' });
    context('Move to shelf', ungrouped);
    const move = screen.getByRole('dialog', { name: 'Move to shelf' });
    fireEvent.change(within(move).getByRole('combobox', { name: 'Destination shelf' }), { target: { value: source.id } });
    fireEvent.click(within(move).getByRole('button', { name: 'Move books' }));
    await shelfCard('Source', 1);
  });

  it('finds shelved books through root search and filters, and scopes interior search and sort', async () => {
    await addBook(book('a', 'Alpha', { readingStatus: 'completed' }));
    await addBook(book('b', 'Beta'));
    await addBook(book('hidden', 'Archived volume', { archived: true }));
    const shelf = await createShelf('Collection', ['a', 'hidden']);
    renderLibrary();
    await shelfCard('Collection', 2);
    expect(screen.queryByRole('button', { name: 'Alpha by Writer' })).toBeNull();
    fireEvent.change(search(), { target: { value: 'Alpha' } });
    await screen.findByRole('button', { name: 'Alpha by Writer, Shelf: Collection' });
    fireEvent.change(search(), { target: { value: '' } });
    await shelfCard('Collection', 2);
    fireEvent.click(screen.getByRole('button', { name: 'Open tools' }));
    fireEvent.click(screen.getByText('Reading status'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Completed' }));
    expect(await screen.findByRole('button', { name: 'Alpha by Writer, Shelf: Collection' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    fireEvent.click(await shelfCard('Collection', 2));
    expect(await screen.findByRole('button', { name: 'Alpha by Writer' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Archived volume by Writer' })).toBeNull();
    fireEvent.change(search(), { target: { value: 'Beta' } });
    await screen.findByText('No Results Found');
    fireEvent.contextMenu(canvas(), { button: 2 });
    expect(screen.queryByRole('menuitem', { name: 'Create new shelf' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Edit shelf' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sort by' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Author' }));
    await waitFor(async () => expect((await listShelves()).find(({ id }) => id === shelf.id)?.sortField).toBe('author'));
    expect((await getSettings())?.librarySortField).not.toBe('author');
  });

  it('restores scoped scroll and clears selection through Shelf and reader navigation', async () => {
    await saveBookBundle(book('a', 'Alpha'), { bookId: 'a', format: 'txt', rawText: 'Alpha' });
    const shelf = await createShelf('Collection', ['a']);
    saveLibraryViewState({ scrollY: 110 }, shelf.id);
    const scroll = vi.mocked(window.scrollTo);
    const y = vi.spyOn(window, 'scrollY', 'get').mockReturnValue(0);
    vi.spyOn(document.documentElement, 'scrollHeight', 'get').mockReturnValue(5000);
    renderLibrary();
    const card = await shelfCard('Collection', 1);
    y.mockReturnValue(220);
    fireEvent.click(card);
    const alpha = await screen.findByRole('button', { name: 'Alpha by Writer' });
    expect(getLibraryViewState().scrollY).toBe(220);
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 110 }));
    fireEvent.click(alpha, { ctrlKey: true });
    expect(screen.getByRole('checkbox', { name: 'Alpha by Writer' })).toBeChecked();
    const breadcrumb = screen.getByRole('navigation', { name: 'Library location' });
    y.mockReturnValue(170);
    fireEvent.click(within(breadcrumb).getByRole('link', { name: 'Library' }));
    await shelfCard('Collection', 1);
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 220 }));
    fireEvent.click(screen.getByRole('button', { name: 'History back' }));
    const restored = await screen.findByRole('button', { name: 'Alpha by Writer' });
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 170 }));
    y.mockReturnValue(195);
    fireEvent.click(restored);
    const back = await screen.findByRole('button', { name: 'Return to shelf' });
    fireEvent.click(back);
    expect(await screen.findByRole('heading', { name: 'Collection' })).toBeInTheDocument();
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 195 }));
  });

  it('reorders a shelf card alongside books in list view, and a missing Shelf has a return action', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    const shelf = await createShelf('Collection');
    const order = [bookEntryId('a'), shelfEntryId(shelf.id), bookEntryId('b')];
    await saveSettings({ ...DEFAULT_SETTINGS, libraryLayout: 'list', librarySortField: 'custom', librarySortDirection: 'asc', customLibraryOrder: order });
    const view = renderLibrary();
    const card = await shelfCard('Collection', 0);
    const feed = screen.getByRole('feed');
    expect([...feed.children].map((entry) => (entry as HTMLElement).dataset.reorderId)).toEqual(order);
    vi.spyOn(feed, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 100, 400, 330));
    [...feed.children].forEach((entry, index) => vi.spyOn(entry, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 110 + index * 100, 400, 90)));
    Object.assign(card, { setPointerCapture: vi.fn(), hasPointerCapture: () => false });
    const matchMedia = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((media) => ({ ...matchMedia(media), matches: media.includes('reduced-motion') }));
    const pointer = { pointerId: 1, pointerType: 'mouse', clientX: 100 };
    fireEvent.pointerDown(card, { ...pointer, button: 0, clientY: 250 });
    fireEvent.pointerMove(card, { ...pointer, clientY: 386 });
    fireEvent.pointerUp(card, { ...pointer, clientY: 386 });
    await waitFor(async () => expect((await getSettings())?.customLibraryOrder).toEqual([order[0], order[2], order[1]]));
    await dissolveShelf(shelf.id);
    view.unmount();
    renderLibrary(getShelfPath(shelf.id));
    expect(await screen.findByText('Shelf unavailable')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to Library' }));
    expect(await screen.findByRole('button', { name: 'Alpha by Writer' })).toBeInTheDocument();
  });

  it('supports automatic creation naming, info tooltip, optional labels in grid/list views, and interior editing', async () => {
    await addBook(book('a', 'Alpha'));
    await createShelf('Untitled-0');
    const view = renderLibrary();
    await shelfCard('Untitled-0', 0);

    context('Create new shelf');
    const create = screen.getByRole('dialog', { name: 'Create new shelf' });
    const nameInput = within(create).getByRole('textbox', { name: 'Shelf name' });
    const labelInput = within(create).getByRole('textbox', { name: 'Shelf label' });
    expect(nameInput).toHaveAttribute('placeholder', 'Untitled-1');
    expect(nameInput).toHaveAttribute('maxlength', '100');
    expect(labelInput).toHaveAttribute('placeholder', 'Default Shelf');
    expect(labelInput).toHaveAttribute('maxlength', '40');

    const info = within(create).getByRole('button', { name: 'About shelves' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.mouseEnter(info);
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      'Shelves help organize your library into separate groups. A book can belong to only one shelf at a time. Removing a book from a shelf or dissolving a shelf does not delete its contents.',
    );
    fireEvent.mouseLeave(info);
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.focus(info);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.keyDown(info, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(create).toBeInTheDocument();

    // Intentionally leave Shelf name empty/whitespace to verify automatic naming without validation error.
    fireEvent.change(nameInput, { target: { value: '   ' } });
    fireEvent.change(labelInput, { target: { value: '  <script>alert(1)</script>  ' } });
    fireEvent.click(within(create).getByRole('button', { name: 'Create shelf' }));

    const createdCard = await shelfCard('Untitled-1', 0);
    expect(within(createdCard).getByText('<script>alert(1)</script>')).toBeInTheDocument();
    expect(screen.queryByText('Enter a shelf name.')).toBeNull();

    // Switch to list view and verify fallback Default Shelf and custom label render cleanly.
    context('View');
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'List' }));
    expect(within(await shelfCard('Untitled-0', 0)).getByText('Default Shelf')).toBeInTheDocument();
    expect(within(await shelfCard('Untitled-1', 0)).getByText('<script>alert(1)</script>')).toBeInTheDocument();

    // Edit from interior context menu and verify compact breadcrumb + cleared label fallback.
    fireEvent.click(await shelfCard('Untitled-1', 0));
    const breadcrumb = await screen.findByRole('navigation', { name: 'Library location' });
    expect(within(breadcrumb).getByRole('link', { name: 'Library' })).toBeInTheDocument();
    expect(within(breadcrumb).getByRole('heading', { name: 'Untitled-1' })).toHaveAttribute('aria-current', 'page');
    expect(breadcrumb).not.toHaveTextContent('/');

    context('Edit shelf');
    const edit = screen.getByRole('dialog', { name: 'Edit shelf' });
    fireEvent.change(within(edit).getByRole('textbox', { name: 'Shelf name' }), { target: { value: '   ' } });
    fireEvent.click(within(edit).getByRole('button', { name: 'Save changes' }));
    expect(within(edit).getByRole('alert')).toHaveTextContent('Enter a shelf name.');

    fireEvent.change(within(edit).getByRole('textbox', { name: 'Shelf name' }), { target: { value: 'Research Papers' } });
    fireEvent.change(within(edit).getByRole('textbox', { name: 'Shelf label' }), { target: { value: '   ' } });
    fireEvent.click(within(edit).getByRole('button', { name: 'Save changes' }));
    await within(screen.getByRole('navigation', { name: 'Library location' })).findByRole('heading', { name: 'Research Papers' });

    fireEvent.click(within(screen.getByRole('navigation', { name: 'Library location' })).getByRole('link', { name: 'Library' }));
    expect(within(await shelfCard('Research Papers', 0)).getByText('Default Shelf')).toBeInTheDocument();

    view.unmount();
    renderLibrary();
    expect(within(await shelfCard('Research Papers', 0)).getByText('Default Shelf')).toBeInTheDocument();
  });

  it('excludes shelf cards from Select all and scopes Select all / Deselect all at root and inside shelves', async () => {
    await addBook(book('a', 'Alpha'));
    await addBook(book('b', 'Beta'));
    const shelf = await createShelf('Collection', ['a', 'b']);
    const view = renderLibrary();
    await shelfCard('Collection', 2);

    // Root with only a shelf (0 standalone books): Select all is disabled.
    fireEvent.contextMenu(canvas(), { button: 2 });
    expect(screen.getByRole('menuitem', { name: 'Select all' })).toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });

    // Root with a standalone book and a shelf: Select all selects only the standalone book.
    await addBook(book('c', 'Charlie'));
    invalidateBooksCache();
    view.unmount();
    renderLibrary();
    await screen.findByRole('button', { name: 'Charlie by Writer' });
    context('Select all');
    expect(screen.getByRole('checkbox', { name: 'Charlie by Writer' })).toBeChecked();
    expect(screen.getByRole('toolbar', { name: 'Selected book actions' })).toHaveTextContent('1 book selected');
    context('Deselect all');
    expect(screen.getByRole('button', { name: 'Charlie by Writer' })).toBeInTheDocument();

    fireEvent.click(await shelfCard('Collection', 2));
    await screen.findByRole('button', { name: 'Alpha by Writer' });

    // Inside shelf: Select all selects shelf books; Deselect all clears selection and exits selection mode.
    context('Select all');
    expect(screen.getByRole('checkbox', { name: 'Alpha by Writer' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Beta by Writer' })).toBeChecked();
    fireEvent.contextMenu(canvas(), { button: 2 });
    expect(screen.getByRole('menuitem', { name: 'Deselect all' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Deselect all' }));
    expect(screen.getByRole('button', { name: 'Alpha by Writer' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close tools' })).toBeInTheDocument();

    // Filtered interior scope: Select all selects only matching visible book and switches to Deselect all.
    fireEvent.change(search(), { target: { value: 'Alpha' } });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Beta by Writer' })).toBeNull());
    context('Select all');
    expect(screen.getByRole('checkbox', { name: 'Alpha by Writer' })).toBeChecked();
    fireEvent.contextMenu(canvas(), { button: 2 });
    expect(screen.getByRole('menuitem', { name: 'Deselect all' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Deselect all' }));
    expect(screen.getByRole('button', { name: 'Alpha by Writer' })).toBeInTheDocument();
    expect(shelf.id).toBeTruthy();
  });

  it('preserves shelf return context when navigating to the next volume in a series', async () => {
    await saveBookBundle(book('a', 'Volume 1', { readingStatus: 'completed' }), { bookId: 'a', format: 'txt', rawText: 'One' });
    await saveBookBundle(book('b', 'Volume 2'), { bookId: 'b', format: 'txt', rawText: 'Two' });
    await saveProgress({ bookId: 'a', chapterId: 'chapter', chapterProgress: 0.98, overallProgress: 0.98,
      scrollPosition: 0, pageIndex: 0, readingMode: 'scroll', lastUpdatedAt: 1 });
    await saveSeries({
      id: 'series-1',
      title: 'Chronicles',
      bookIds: ['a', 'b'],
      createdAt: 1,
    });
    const shelf = await createShelf('Reading Shelf', ['a']);

    renderLibrary(getShelfPath(shelf.id));
    fireEvent.click(await screen.findByRole('button', { name: 'Volume 1 by Writer' }));
    const openNext = await screen.findByRole('link', { name: /Open next/i });
    fireEvent.click(openNext);

    const returnBtn = await screen.findByRole('button', { name: 'Return to shelf' });
    fireEvent.click(returnBtn);
    expect(await screen.findByRole('heading', { name: 'Reading Shelf' })).toBeInTheDocument();
  });
});
