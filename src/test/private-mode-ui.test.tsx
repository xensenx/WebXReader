import { webcrypto } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { IDBFactory } from 'fake-indexeddb';
import JSZip from 'jszip';
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WorkspaceRoutes from '../app/WorkspaceRoutes';
import App from '../App';
import { TERMS_VERSION } from '../app/legal';
import { PRIVATE_RETENTION_OPTIONS } from '../core/private-storage/retention';
import { SettingsProvider } from '../app/providers/SettingsContext';
import { openIndexedDbVault, PRIVATE_VAULT_DB_NAME } from '../core/private-storage/indexeddb-vault';
import { VaultSession } from '../core/private-storage/vault-session';
import { RECOVERY_QUESTIONS } from '../features/private-mode/credentials';
import { bookMetadata } from '../features/private-mode/private-library';
import { transferLibraryBook } from '../features/private-mode/private-import';
import * as privateReaderData from '../features/private-mode/private-reader-data';
import * as epubParser from '../core/parsing/epub-parser';
import { openReaderEpub } from '../formats/engines/epub-document-policy';
import { DEFAULT_SETTINGS, type Book } from '../types/book';
import { clearDatabase, createShelf, getBook, getBookContent, listBooks, listShelves, saveBookBundle, saveSettings, saveTermsAcceptance } from '../core/storage/database';
import { configurePrivateMode, readPrivateConfiguration, setPrivateRetention, unlockPrivateMode } from '../features/private-mode/vault-access';
import * as vaultAccess from '../features/private-mode/vault-access';
import { CredentialWorker } from './private-vault-test-worker';
import { GROUPING_HOVER_DELAY_MS } from '../components/library/drag-grouping';

const PASSWORD = 'Ab 123';
const NEW_PASSWORD = 'Longer password! 47';
const ANSWERS = [
  { questionId: 1, answer: 'Café' },
  { questionId: 3, answer: 'My  first book!' },
  { questionId: 5, answer: 'Straße' },
] as const;

class TestWorker extends CredentialWorker {
  constructor() {
    // The jsdom runner gives Vite's worker URL an HTTP origin. Run the same
    // production worker entry directly in the Node worker bridge.
    super(pathToFileURL(resolve('src/core/crypto/argon2id.worker.ts')));
  }
}

function HistoryControls() {
  const navigate = useNavigate();
  return <>
    <button onClick={() => navigate(-1)}>Test history back</button>
    <button onClick={() => navigate(1)}>Test history forward</button>
  </>;
}

function app(path = '/private-mode', history = false) {
  const router = createMemoryRouter([{ path: '*', element: <>
    <SettingsProvider><WorkspaceRoutes /></SettingsProvider>
    {history && <HistoryControls />}
  </> }], { initialEntries: [path] });
  return { ...render(<RouterProvider router={router} />), router };
}

const signal = () => new AbortController().signal;
const setupButton = () => screen.getByRole('button', { name: 'Configure Private Mode' });
const acknowledgement = () => screen.getByRole('checkbox', { name: /^I understand the risks/ });
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label, { exact: true }), { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const field = (name: string) => screen.getByLabelText(name, { exact: true });
const waitPrompt = () => screen.findByRole('button', { name: 'Forgot password?' });
const exitDialog = () => screen.getByRole('dialog', { name: 'Do you want to exit and lock Private Mode?' });
const navigateLink = (name: string) => fireEvent.click(within(screen.getByRole('navigation', { name: 'Main navigation' })).getByRole('link', { name }));

async function storeOrdinaryEpub(missingNavigation = false) {
  // JSZip and fake IndexedDB use host buffers, matching the existing Uint8Array worker bridge.
  vi.stubGlobal('ArrayBuffer', Object.getPrototypeOf(Buffer.alloc(0).buffer).constructor);
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip');
  zip.file('META-INF/container.xml', '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
    '<rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  zip.file('OPS/book.opf', '<package version="3.0" unique-identifier="id" xmlns="http://www.idpf.org/2007/opf">' +
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">fixture</dc:identifier><dc:title>Ordinary EPUB</dc:title></metadata>' +
    '<manifest><item id="one" href="chapter.xhtml" media-type="application/xhtml+xml"/>' +
    (missingNavigation ? '<item id="nav" href="absent.xhtml" media-type="application/xhtml+xml" properties="nav"/>' : '') +
    '</manifest><spine><itemref idref="one"/></spine></package>');
  zip.file('OPS/chapter.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>First</title></head>' +
    '<body><p>EPUB chapter bytes.</p></body></html>');
  const originalFile = await zip.generateAsync({ type: 'arraybuffer' });
  const book: Book = {
    id: 'ordinary-epub', title: 'Ordinary EPUB', author: 'Author', description: '', language: '',
    publisher: '', publicationDate: '', identifiers: {}, sourceFormat: 'epub', originalFilename: 'ordinary.epub',
    fileSize: originalFile.byteLength, contentHash: 'epub-fixture', importedAt: 1, updatedAt: 1, userTags: [], userRating: null,
    favorite: false, archived: false, readingStatus: 'unread', lastOpenedAt: null, totalChapters: 1,
    tableOfContents: [{ id: 'keep-chapter-id', title: 'First', href: 'chapter.xhtml', level: 0, order: 0 }],
  };
  await saveBookBundle(book, { bookId: book.id, format: 'epub', originalFile });
  return book;
}

async function unlockFromPrompt() {
  await waitPrompt();
  fill('Password', PASSWORD);
  click('Unlock');
  return screen.findByRole('main', { name: 'Private Library' });
}

async function beginSetup() {
  const configure = await screen.findByRole('button', { name: 'Configure' });
  fireEvent.click(configure);
  fill('Password', PASSWORD);
  fill('Confirm password', PASSWORD);
  click('Continue');
  for (const { questionId, answer } of ANSWERS) {
    fireEvent.click(screen.getByRole('checkbox', { name: RECOVERY_QUESTIONS[questionId] }));
    fill(`Answer for ${RECOVERY_QUESTIONS[questionId]}`, answer);
  }
  click('Continue');
}

async function seed(title?: string, sourceFormat: 'txt' | 'png' = 'txt') {
  const connection = await configurePrivateMode(PASSWORD, ANSWERS, signal());
  try {
    const bytes = sourceFormat === 'png' ? Uint8Array.from(Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'))
      : new TextEncoder().encode('encrypted document');
    return title ? await connection.session.createDocument({
      size: bytes.length, read: async (offset, length) => bytes.slice(offset, offset + length),
    }, bookMetadata({
      title, author: 'Private author', description: '', language: '', publisher: '', publicationDate: '', identifiers: {},
      sourceFormat, originalFilename: `secret.${sourceFormat}`, fileSize: bytes.length, importedAt: 1, updatedAt: 1,
      userTags: [], userRating: null, favorite: false, archived: false, readingStatus: 'unread', lastOpenedAt: null,
      totalChapters: 1,
    }, bytes.length, 'file')) : undefined;
  } finally {
    connection.dispose();
  }
}

async function readHeader() {
  const storage = await openIndexedDbVault();
  try {
    return await storage.readHeader();
  } finally {
    storage.close();
  }
}

function enterRecoveryAnswers(wrong = false) {
  fill(RECOVERY_QUESTIONS[1], wrong ? 'Wrong answer' : ' CAFE\u0301 ');
  fill(RECOVERY_QUESTIONS[3], 'my  FIRST BOOK!');
  fill(RECOVERY_QUESTIONS[5], 'STRASSE');
}

describe('Private Mode routes and settings', () => {
  let locksDescriptor: PropertyDescriptor | undefined;
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('crypto', webcrypto);
    vi.stubGlobal('Worker', TestWorker);
    // Node's worker structured clone and fake IndexedDB share the host typed
    // array realm, just as these results share the document realm in a browser.
    vi.stubGlobal('Uint8Array', Object.getPrototypeOf(Buffer.prototype).constructor);
    const matchMedia = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...matchMedia(query), matches: query === '(prefers-reduced-motion: reduce)',
    }));
    locksDescriptor = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: { request: async (_name: string, options: { signal: AbortSignal }, operation: () => Promise<unknown>) => {
        options.signal.throwIfAborted();
        return operation();
      } },
    });
  });

  afterEach(() => {
    cleanup();
    if (locksDescriptor) Object.defineProperty(navigator, 'locks', locksDescriptor);
    else Reflect.deleteProperty(navigator, 'locks');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows the unconfigured route, validates both password fields and supports long or six-character passwords', async () => {
    app();
    expect(await screen.findByRole('heading', { name: 'Private Mode' })).toBeInTheDocument();
    expect(await screen.findByText(/separate, encrypted library/i)).toBeInTheDocument();
    expect(screen.getByRole('main').querySelector('img')).toHaveAttribute('src', '/webxreader-lock.svg');
    click('Configure');
    expect(field('Password')).toHaveFocus();
    expect(field('Password')).toHaveAttribute('autocomplete', 'new-password');
    fill('Password', 'abcde');
    fill('Confirm password', 'abcde');
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    fill('Password', PASSWORD);
    fill('Confirm password', 'ab 123');
    expect(screen.getByText('Passwords do not match.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    click('Show password');
    expect(field('Password')).toHaveAttribute('type', 'text');
    click('Hide password');
    expect(field('Password')).toHaveAttribute('type', 'password');
    fill('Password', 'Longer passphrase '.repeat(16));
    fill('Confirm password', 'Longer passphrase '.repeat(16));
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
    fill('Password', 'abcdef');
    fill('Confirm password', 'abcdef');
    click('Continue');
    expect(screen.getByText('0 of 3 questions selected')).toBeInTheDocument();
    expect(screen.getAllByRole('checkbox').map((checkbox) => checkbox.parentElement?.textContent)).toEqual(Object.values(RECOVERY_QUESTIONS));
    const question = (id: keyof typeof RECOVERY_QUESTIONS) => screen.getByRole('checkbox', { name: RECOVERY_QUESTIONS[id] });
    for (const id of [1, 3, 5] as const) fireEvent.click(question(id));
    expect(screen.getByText('3 of 3 questions selected')).toBeInTheDocument();
    expect(question(2)).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    const name = `Answer for ${RECOVERY_QUESTIONS[1]}`;
    fill(name, 'temporary answer');
    expect(field(name)).toHaveAttribute('autocomplete', 'off');
    fireEvent.click(question(1));
    expect(question(2)).toBeEnabled();
    expect(screen.queryByLabelText(name, { exact: true })).not.toBeInTheDocument();
    fireEvent.click(question(1));
    expect(field(name)).toHaveValue('');
  });

  it('configures once, opens the empty private library, and unlocks a subsequent visit by Enter', async () => {
    const first = app();
    await beginSetup();
    expect(screen.getByText(/clearing browser storage/i)).toBeInTheDocument();
    expect(setupButton()).toBeDisabled();
    expect(acknowledgement()).not.toBeChecked();
    fireEvent.submit(setupButton().closest('form')!);
    expect(await readHeader()).toBeUndefined();
    fireEvent.click(acknowledgement());
    click('Configure Private Mode');
    const library = await screen.findByRole('main', { name: 'Private Library' });
    expect(library).not.toHaveFocus();
    expect(library).toHaveAttribute('tabindex', '0');
    expect(screen.getByText('Your private library is empty')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import Book' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Import from Library' })).toBeEnabled();
    expect(await readHeader()).toMatchObject({ revision: 1, recovery: { questionIds: [1, 3, 5] } });
    first.unmount();

    app();
    await waitPrompt();
    expect(screen.queryByText(/separate, encrypted library/i)).not.toBeInTheDocument();
    expect(field('Password')).toHaveAttribute('autocomplete', 'current-password');
    expect(field('Password')).toHaveValue('');
    fill('Password', 'incorrect');
    click('Unlock');
    expect(await screen.findByRole('alert')).toHaveTextContent('Incorrect password');
    expect(field('Password')).toHaveValue('');
    const user = userEvent.setup();
    fill('Password', PASSWORD);
    await user.type(field('Password'), '{Enter}');
    expect(await screen.findByRole('main', { name: 'Private Library' })).toBeInTheDocument();
  }, 15000);

  it('keeps the vault unconfigured on failure, prevents duplicate submissions and cancels in-flight setup', async () => {
    app();
    await beginSetup();
    fireEvent.click(acknowledgement());
    const initialize = vi.spyOn(VaultSession, 'initialize');
    initialize.mockRejectedValueOnce(new DOMException('simulated', 'QuotaExceededError'));
    click('Configure Private Mode');
    expect(await screen.findByRole('alert')).toHaveTextContent('Browser storage is full.');
    expect(await readHeader()).toBeUndefined();

    const post = vi.spyOn(TestWorker.prototype, 'postMessage').mockImplementationOnce(() => {});
    const terminated = CredentialWorker.terminated;
    const form = setupButton().closest('form')!;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(initialize).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    click('Cancel');
    expect(await screen.findByRole('button', { name: 'Configure' })).toBeInTheDocument();
    expect(CredentialWorker.terminated).toBe(terminated + 1);
    expect(await readHeader()).toBeUndefined();
    click('Configure');
    expect(field('Password')).toHaveValue('');
    expect(field('Confirm password')).toHaveValue('');
  });

  it('preserves passwords, selected questions and answers on Back and discards them on Cancel', async () => {
    app();
    await beginSetup();
    expect(screen.getByText('Step 3 of 3')).toBeInTheDocument();
    expect(screen.getByText(/no developer override or universal recovery password/i)).toBeInTheDocument();
    expect(screen.getByText(/independent backups/i)).toBeInTheDocument();
    fireEvent.click(acknowledgement());
    click('Back');
    expect(screen.getByText('Step 2 of 3')).toBeInTheDocument();
    for (const { questionId, answer } of ANSWERS) {
      expect(screen.getByRole('checkbox', { name: RECOVERY_QUESTIONS[questionId] })).toBeChecked();
      expect(field(`Answer for ${RECOVERY_QUESTIONS[questionId]}`)).toHaveValue(answer);
    }
    click('Back');
    expect(screen.getByText('Step 1 of 3')).toBeInTheDocument();
    expect(field('Password')).toHaveValue(PASSWORD);
    expect(field('Confirm password')).toHaveValue(PASSWORD);
    click('Continue');
    expect(screen.getByText('3 of 3 questions selected')).toBeInTheDocument();
    click('Continue');
    expect(acknowledgement()).not.toBeChecked();
    expect(setupButton()).toBeDisabled();
    click('Cancel');
    expect(await screen.findByRole('button', { name: 'Configure' })).toBeInTheDocument();
    expect(await readHeader()).toBeUndefined();
    click('Configure');
    expect(field('Password')).toHaveValue('');
    fill('Password', PASSWORD);
    fill('Confirm password', PASSWORD);
    click('Continue');
    expect(screen.getByText('0 of 3 questions selected')).toBeInTheDocument();
  });

  it('locks a cancelled or failed entry and ignores late initialization results', async () => {
    await seed('hidden title while opening');
    const lock = vi.spyOn(VaultSession.prototype, 'lock');
    let initialize!: () => void;
    const check = vi.spyOn(VaultSession.prototype, 'checkAccess').mockImplementationOnce(() =>
      new Promise((resolve) => { initialize = resolve; }));
    app();
    await waitPrompt();
    fill('Password', PASSWORD);
    click('Unlock');
    const overlay = await screen.findByRole('dialog', { name: 'Opening Private Mode' });
    expect(screen.queryByText('hidden title while opening')).not.toBeInTheDocument();
    expect(screen.queryByRole('main', { name: 'Private Library' })).not.toBeInTheDocument();
    fireEvent.click(within(overlay).getByRole('button', { name: 'Cancel' }));
    await waitPrompt();
    await act(async () => { initialize(); });
    expect(lock).toHaveBeenCalled();
    expect(screen.queryByRole('main', { name: 'Private Library' })).not.toBeInTheDocument();

    check.mockRejectedValueOnce(new Error('Simulated initialization failure'));
    fill('Password', PASSWORD);
    click('Unlock');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not open Private Mode');
    expect(screen.queryByRole('dialog', { name: 'Opening Private Mode' })).not.toBeInTheDocument();
    expect(field('Password')).toHaveValue('');
    fill('Password', PASSWORD);
    click('Unlock');
    expect(await screen.findByRole('main', { name: 'Private Library' })).toBeInTheDocument();
    expect(screen.getByText('hidden title while opening')).toBeInTheDocument();
    expect(screen.queryByText('Your private library is empty')).not.toBeInTheDocument();
    click('Open tools');
    click('List view');
    await waitFor(() => expect(screen.getByRole('button', { name: 'List view' })).toHaveAttribute('aria-pressed', 'true'));
    fireEvent.click(screen.getByText('Reading status'));
    const status = screen.getByRole('checkbox', { name: 'Reading' });
    fireEvent.click(status);
    expect(screen.queryByText('hidden title while opening')).not.toBeInTheDocument();
    fireEvent.click(status);
    expect(screen.getByText('hidden title while opening')).toBeInTheDocument();
    const search = screen.getByRole('textbox', { name: 'Search by title, author, or tags' });
    fireEvent.change(search, { target: { value: 'a private query with no match' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(await screen.findByText('No Results Found')).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Main navigation' })).getByRole('link', { name: 'Library' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Lock and exit' }));
    expect(await screen.findByRole('button', { name: 'Import Book' })).toBeInTheDocument();
    expect(screen.queryByText('hidden title while opening')).not.toBeInTheDocument();
    expect(JSON.stringify(sessionStorage)).not.toContain('a private query');
    expect(JSON.stringify(localStorage)).not.toContain('a private query');
  }, 15000);

  it('retains the ordinary theme on authentication, applies the private theme on entry, and restores it immediately', async () => {
    await saveSettings({ ...DEFAULT_SETTINGS, theme: 'sepia' });
    await seed();
    const preference = localStorage.getItem('webxreader.preferences.v1');
    app('/private-mode/');
    const heading = await screen.findByRole('heading', { name: 'Private Mode' });
    expect(heading.closest('.theme')).toBeNull();
    const theme = document.documentElement.dataset.theme;
    expect(theme).toBe('sepia');
    const header = screen.getByRole('banner');
    expect(header.closest('.theme')).toBeNull();
    expect(within(header).getByText('WebXReader')).toBeInTheDocument();
    expect(within(header).getByRole('button', { name: 'Beta' })).toBeInTheDocument();
    expect(header.querySelector('img')).toHaveAttribute('src', '/webxreader.svg');
    expect(document.title).toBe('WebXReader');
    await waitPrompt();
    fill('Password', PASSWORD);
    click('Unlock');
    expect((await screen.findByRole('main', { name: 'Private Library' })).closest('.theme')).not.toBeNull();
    const navigation = screen.getByRole('navigation', { name: 'Main navigation' });
    fireEvent.click(within(navigation).getByRole('link', { name: 'Library' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Lock and exit' }));
    expect(await screen.findByRole('button', { name: 'Import Book' })).not.toHaveClass('theme');
    expect(screen.getByRole('banner').closest('.theme')).toBeNull();
    expect(document.documentElement.dataset.theme).toBe(theme);
    expect(localStorage.getItem('webxreader.preferences.v1')).toBe(preference);
  }, 15000);

  it('opens private text in the shared reader and double-Escape conceals it without putting the book in history', async () => {
    await seed('Protected reader title');
    const lock = vi.spyOn(VaultSession.prototype, 'lock');
    const read = vi.spyOn(VaultSession.prototype, 'readDocument');
    app('/', true);
    fireEvent.click(within(await screen.findByRole('navigation', { name: 'Main navigation' })).getByRole('link', { name: 'Private mode' }));
    await waitPrompt();
    fill('Password', PASSWORD);
    click('Unlock');
    const card = await screen.findByRole('button', { name: /protected reader title by/i });
    expect(read).not.toHaveBeenCalled();
    fireEvent.click(card);
    expect(await screen.findByText('encrypted document')).toBeInTheDocument();
    expect(document.title).toBe('WebXReader');
    expect(read).toHaveBeenCalledTimes(1);
    const title = screen.getByText('Protected reader title');
    expect(title.closest('.theme')).not.toBeNull();
    // Document search inside the private reader applies browser input privacy attributes and remains functional.
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const searchField = screen.getByRole('textbox', { name: 'Search this book…' });
    expect(searchField).toHaveAttribute('autocomplete', 'off');
    expect(searchField).toHaveAttribute('autocorrect', 'off');
    expect(searchField).toHaveAttribute('autocapitalize', 'off');
    expect(searchField).toHaveAttribute('spellcheck', 'false');
    fireEvent.change(searchField, { target: { value: 'encrypted' } });
    fireEvent.keyDown(searchField, { key: 'Enter' });
    expect(await screen.findByText('Found 1 result')).toBeInTheDocument();
    click('Close search');
    expect(screen.queryByRole('dialog', { name: 'Search in Book' })).not.toBeInTheDocument();

    const selection = document.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(screen.getByText('encrypted document'));
    selection.removeAllRanges();
    selection.addRange(range);
    click('Highlights and notes');
    const noteField = field('Note');
    expect(noteField).toHaveAttribute('autocomplete', 'off');
    expect(noteField).toHaveAttribute('autocorrect', 'off');
    expect(noteField).toHaveAttribute('autocapitalize', 'off');
    expect(noteField).toHaveAttribute('spellcheck', 'false');
    fill('Note', 'Private note from the reader');
    click('Save highlight');
    expect(await screen.findByText('Private note from the reader')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getAllByText('encrypted document').length).toBeGreaterThan(0);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByText('encrypted document')).not.toBeInTheDocument();
    expect(screen.queryByText('Private note from the reader')).not.toBeInTheDocument();
    expect(lock).toHaveBeenCalled();
    expect(screen.getByRole('banner').closest('.theme')).toBeNull();
    click('Test history back');
    click('Test history forward');
    expect(screen.queryByText('Protected reader title')).not.toBeInTheDocument();
  }, 15000);

  it('revokes a private image URL when history leaves the reader and requires authentication when returning', async () => {
    await seed('Private image title', 'png');
    const create = vi.fn(() => 'blob:private-test-image');
    const revoke = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = create;
      static revokeObjectURL = revoke;
    });
    app('/', true);
    fireEvent.click(within(await screen.findByRole('navigation', { name: 'Main navigation' })).getByRole('link', { name: 'Private mode' }));
    await waitPrompt();
    fill('Password', PASSWORD);
    click('Unlock');
    fireEvent.click(await screen.findByRole('button', { name: /private image title by/i }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    click('Test history back');
    fireEvent.click(await screen.findByRole('button', { name: 'Lock and exit' }));
    await waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:private-test-image'));
    click('Test history forward');
    await waitPrompt();
    expect(screen.queryByText('Private image title')).not.toBeInTheDocument();
  }, 15000);

  it('does not resolve a private document through an ordinary or invented reader URL', async () => {
    const id = await seed('Private route sentinel');
    const reads = vi.spyOn(VaultSession.prototype, 'readDocument');
    const ordinary = app(`/read/${id}`);
    expect(await screen.findByText('Unable to Open Novel')).toBeInTheDocument();
    expect(screen.queryByText('Private route sentinel')).not.toBeInTheDocument();
    ordinary.unmount();
    app('/private-mode/read/unknown');
    expect(await screen.findByRole('button', { name: 'Import Book' })).toBeInTheDocument();
    expect(reads).not.toHaveBeenCalled();
  }, 15000);

  it('shows successful direct imports after a partial batch failure without adding ordinary books', async () => {
    await seed();
    await clearDatabase();
    app();
    await waitPrompt();
    fill('Password', PASSWORD);
    click('Unlock');
    expect(await screen.findByText('Your private library is empty')).toBeInTheDocument();
    fireEvent.change(field('Private files'), { target: { files: [
      new File(['The private text body'], 'secret-fiction.txt'), new File(['not supported'], 'invalid.unrecognized'),
    ] } });
    expect(await screen.findByText('secret fiction')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Unsupported file type');
    expect(screen.getByText('1 imported, 1 failed.')).toBeInTheDocument();
    expect(await listBooks()).toEqual([]);
  }, 15000);

  it('requires confirmation for Move and keeps a multi-selection when returning to Copy', async () => {
    await seed();
    await clearDatabase();
    const ordinary: Book = {
      id: 'one', title: 'Ordinary book one', author: 'Author', description: '', language: '', publisher: '', publicationDate: '',
      identifiers: {}, sourceFormat: 'txt', originalFilename: 'one.txt', fileSize: 4, contentHash: 'one', importedAt: 1,
      updatedAt: 1, userTags: [], userRating: null, favorite: false, archived: false, readingStatus: 'unread',
      lastOpenedAt: null, tableOfContents: [], totalChapters: 1,
    };
    await saveBookBundle(ordinary, { bookId: 'one', format: 'txt', rawText: 'one body' });
    await saveBookBundle({ ...ordinary, id: 'two', title: 'Ordinary book two', contentHash: 'two' },
      { bookId: 'two', format: 'txt', rawText: 'two body' });
    app();
    await waitPrompt();
    fill('Password', PASSWORD);
    click('Unlock');
    fireEvent.click(await screen.findByRole('button', { name: 'Import from Library' }));
    const picker = screen.getByRole('dialog', { name: 'Import from Library' });
    expect(picker).toHaveClass('theme');
    fireEvent.click(await within(picker).findByRole('checkbox', { name: /Ordinary book one/ }));
    fireEvent.click(within(picker).getByRole('checkbox', { name: /Ordinary book two/ }));
    fireEvent.click(within(picker).getByRole('button', { name: 'Move to Private Mode' }));
    const confirmation = screen.getByRole('dialog', { name: 'Move books to Private Mode?' });
    expect(await getBook('one')).toBeDefined();
    fireEvent.click(within(confirmation).getByRole('button', { name: 'Back' }));
    expect(within(picker).getByText('2 selected')).toBeInTheDocument();
    fireEvent.click(within(picker).getByRole('button', { name: 'Copy to Private Mode' }));
    expect(await screen.findByText('2 copied.')).toBeInTheDocument();
    expect(screen.getByText('Ordinary book one')).toBeInTheDocument();
    expect(screen.getByText('Ordinary book two')).toBeInTheDocument();
    expect(await listBooks()).toHaveLength(2);
    await clearDatabase();
  }, 15000);

  it('verifies an EPUB with a retained TOC and opens the moved original through the shared EPUB loader', async () => {
    await clearDatabase();
    const source = await storeOrdinaryEpub();
    const ordinary = await getBookContent(source.id);
    expect(await epubParser.parseEpub(ordinary!.originalFile!)).toMatchObject({ metadata: { title: source.title } });
    const connection = await configurePrivateMode(PASSWORD, ANSWERS, signal());
    try {
      expect(await transferLibraryBook(connection.session, source.id, 'move', signal(), () => {})).toBe('moved');
      expect(await getBook(source.id)).toBeUndefined();
      const [id] = await connection.session.listDocumentIds();
      const reader = await privateReaderData.openPrivateReader(connection.session, id, signal());
      try {
        const loaded = await reader.data.load(id, signal());
        expect(loaded.book?.tableOfContents).toEqual(source.tableOfContents);
        const { book } = openReaderEpub(loaded.content!.originalFile!);
        try {
          await book.ready;
          expect(await book.spine.first().render(book.load.bind(book))).toContain('EPUB chapter bytes.');
        } finally { book.destroy(); }
      } finally { reader.release(); }
    } finally { connection.dispose(); }
  }, 15000);

  it('reports dependency initialization failure in the Copy results without showing a private destination', async () => {
    await seed();
    await clearDatabase();
    const source = await storeOrdinaryEpub();
    vi.spyOn(epubParser, 'prepareEpubReader').mockRejectedValueOnce(new SyntaxError('Private dependency detail'));
    app();
    await unlockFromPrompt();
    fireEvent.click(await screen.findByRole('button', { name: 'Import from Library' }));
    const picker = screen.getByRole('dialog', { name: 'Import from Library' });
    fireEvent.click(await within(picker).findByRole('checkbox', { name: /Ordinary EPUB/ }));
    fireEvent.click(within(picker).getByRole('button', { name: 'Copy to Private Mode' }));
    expect(await screen.findByText('0 copied, 1 failed.')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not verify the private copy. The original was kept.');
    expect(screen.queryByText(source.title)).toBeNull();
    expect(screen.queryByText('Private dependency detail')).toBeNull();
    expect(await getBook(source.id)).toEqual(source);
  }, 15000);

  it('rejects an EPUB with a missing navigation resource before publishing the Move destination', async () => {
    await clearDatabase();
    const source = await storeOrdinaryEpub(true);
    const connection = await configurePrivateMode(PASSWORD, ANSWERS, signal());
    try {
      expect(await transferLibraryBook(connection.session, source.id, 'move', signal(), () => {})).toBe('verification-failed');
      expect(await getBook(source.id)).toEqual(source);
      expect(await connection.session.listDocumentIds()).toEqual([]);
    } finally { connection.dispose(); }
  }, 15000);

  it('contains a rejected lazy EPUB module and disposes the decrypted private reader input', async () => {
    await clearDatabase();
    const source = await storeOrdinaryEpub();
    const connection = await configurePrivateMode(PASSWORD, ANSWERS, signal());
    try {
      expect(await transferLibraryBook(connection.session, source.id, 'copy', signal(), () => {})).toBe('copied');
    } finally { connection.dispose(); }
    const open = privateReaderData.openPrivateReader;
    const released = vi.fn();
    const openSpy = vi.spyOn(privateReaderData, 'openPrivateReader').mockImplementation(async (...args) => {
      const reader = await open(...args);
      return { ...reader, release() { reader.release(); released(); } };
    });
    vi.doMock('../formats/engines/EpubReader', () => { throw new SyntaxError('Private module-loading detail'); });
    try {
      app();
      await unlockFromPrompt();
      fireEvent.click(await screen.findByText(source.title));
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the EPUB reader.');
      expect(openSpy).toHaveBeenCalledOnce();
      expect(released).toHaveBeenCalledOnce();
      expect(screen.queryByText('Private module-loading detail')).toBeNull();
      expect(screen.queryByText('Unexpected Application Error!')).toBeNull();
      click('Back to Private Library');
      expect(await screen.findByText(source.title)).toBeInTheDocument();
    } finally { vi.doUnmock('../formats/engines/EpubReader'); }
  }, 15000);

  it('shows only selected recovery questions and revokes temporary authorization on cancellation', async () => {
    await seed();
    const lock = vi.spyOn(VaultSession.prototype, 'lock');
    app();
    await waitPrompt();
    click('Forgot password?');
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(RECOVERY_QUESTIONS[2], { exact: true })).not.toBeInTheDocument();
    expect(field(RECOVERY_QUESTIONS[1])).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    enterRecoveryAnswers(true);
    click('Continue');
    expect(await screen.findByRole('alert')).toHaveTextContent('The answers did not match');
    expect(field(RECOVERY_QUESTIONS[1])).toHaveValue('');
    expect((await readHeader())?.revision).toBe(1);

    enterRecoveryAnswers();
    click('Continue');
    expect(await screen.findByLabelText('New password', { exact: true })).toHaveFocus();
    fill('New password', 'unsaved password');
    click('Cancel');
    await waitPrompt();
    expect(lock).toHaveBeenCalled();
    expect((await readHeader())?.revision).toBe(1);
    expect(field('Password')).toHaveValue('');
    expect(screen.queryByDisplayValue('unsaved password')).not.toBeInTheDocument();
  }, 15000);

  it('replaces the password after recovery while preserving ciphertext and hiding metadata while locked', async () => {
    const title = 'sensitive metadata that must never be rendered';
    const id = (await seed(title))!;
    const storage = await openIndexedDbVault();
    try {
      const before = (await storage.readHeader())!;
      const record = await storage.readDocument(before, id, signal());
      app();
      await waitPrompt();
      expect(screen.queryByText(title)).not.toBeInTheDocument();
      click('Forgot password?');
      enterRecoveryAnswers();
      click('Continue');
      await screen.findByLabelText('New password', { exact: true });
      fill('New password', NEW_PASSWORD);
      fill('Confirm password', NEW_PASSWORD);
      click('Save password');
      await waitPrompt();
      expect(screen.getByRole('status')).toHaveTextContent('Password updated.');
      const updated = (await storage.readHeader())!;
      expect(updated.revision).toBe(2);
      expect(updated.recovery).toEqual(before.recovery);
      expect(updated.password).not.toEqual(before.password);
      expect(await storage.readDocument(updated, id, signal())).toEqual(record);
      await expect(unlockPrivateMode({ kind: 'password', password: PASSWORD }, signal())).rejects.toThrow();
      const verified = await unlockPrivateMode({ kind: 'password', password: NEW_PASSWORD }, signal());
      try {
        expect(await verified.session.getDocumentInfo(id)).toMatchObject({ metadata: { book: { title } } });
      } finally {
        verified.dispose();
      }
      expect(screen.queryByText(title)).not.toBeInTheDocument();
    } finally {
      storage.close();
    }
  }, 15000);

  it('reports configuration status in Settings and offers the existing route for setup', async () => {
    app('/settings?section=private-mode');
    expect(await screen.findByText('Private Mode is not configured.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Configure Private Mode' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Change password' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear Private Mode' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remain unlocked after exiting' })).toBeDisabled();
    expect(screen.getByRole('region', { name: 'Private Mode' }).querySelector('img')).toBeNull();
    click('Configure Private Mode');
    expect(await screen.findByRole('button', { name: 'Configure' })).toBeInTheDocument();
  });

  it('shares selection, shelf creation, context menus, editing and navigation while keeping private organization isolated', async () => {
    await clearDatabase();
    const ordinary = await createShelf('Ordinary shelf sentinel');
    await seed('Private first sentinel');
    const view = app();
    await unlockFromPrompt();
    expect(screen.queryByText('Ordinary shelf sentinel')).not.toBeInTheDocument();
    fireEvent.change(field('Private files'), { target: { files: [new File(['Second private body'], 'second-private-sentinel.txt')] } });
    await screen.findByRole('button', { name: /second private sentinel by/i });
    fireEvent.contextMenu(screen.getByRole('main', { name: 'Private Library' }), { button: 2 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Select books' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Private first sentinel by Private author' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /second private sentinel by/i }));
    expect(screen.getByRole('toolbar', { name: 'Selected book actions' })).toHaveTextContent('2 books selected');
    expect(screen.queryByRole('button', { name: 'Add to series' })).not.toBeInTheDocument();
    click('Create shelf');
    const create = screen.getByRole('dialog', { name: 'Create new shelf' });
    expect(create.closest('.theme')).not.toBeNull();
    fill('Shelf name', 'Private shelf sentinel');
    fireEvent.click(within(create).getByRole('button', { name: 'Create shelf' }));
    const shelf = await screen.findByRole('button', { name: 'Open shelf Private shelf sentinel, 2 books' });
    fireEvent.click(shelf);
    expect(view.router.state.location.pathname).toBe('/private-mode');
    const card = await screen.findByRole('button', { name: 'Private first sentinel by Private author' });
    expect(screen.getByRole('main', { name: 'Private Library' })).not.toHaveFocus();
    fireEvent.contextMenu(card, { button: 2 });
    expect(screen.queryByRole('menuitem', { name: 'Export File' })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Add to series' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Favorite' }));
    await waitFor(() => expect(within(card).getByTitle('Favorite')).toBeInTheDocument());
    fireEvent.contextMenu(card, { button: 2 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit Details' }));
    const editor = screen.getByRole('dialog', { name: 'Edit Details' });
    expect(within(editor).queryByPlaceholderText('Paste a direct image URL')).not.toBeInTheDocument();
    fireEvent.change(within(editor).getByLabelText('Title'), { target: { value: 'Private edited sentinel' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Save Changes' }));
    await screen.findByRole('button', { name: 'Private edited sentinel by Private author' });
    fireEvent.change(field('Private files'), { target: { files: [new File(['Shelf import body'], 'third-private-sentinel.txt')] } });
    await screen.findByRole('button', { name: /third private sentinel by/i });
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Library location' })).getByRole('button', { name: 'Library' }));
    await screen.findByRole('button', { name: 'Open shelf Private shelf sentinel, 3 books' });
    navigateLink('Library');
    fireEvent.click(within(exitDialog()).getByRole('button', { name: 'Exit' }));
    expect(await screen.findByRole('button', { name: 'Open shelf Ordinary shelf sentinel, 0 books' })).toBeInTheDocument();
    expect(screen.queryByText('Private shelf sentinel')).not.toBeInTheDocument();
    expect(await listShelves()).toEqual([ordinary]);
    expect(await listBooks()).toEqual([]);
    expect(JSON.stringify(sessionStorage)).not.toContain('Private shelf sentinel');
    expect(JSON.stringify(localStorage)).not.toContain('Private edited sentinel');
    navigateLink('Private mode');
    fireEvent.click(await screen.findByRole('button', { name: 'Open shelf Private shelf sentinel, 3 books' }));
    expect(await screen.findByRole('button', { name: 'Private edited sentinel by Private author' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByText('Private shelf sentinel')).not.toBeInTheDocument();
    await clearDatabase();
  }, 20000);

  it('uses the ordinary sustained-hover drag handler to create an encrypted private shelf', async () => {
    await seed('Private drag first');
    app();
    await unlockFromPrompt();
    fireEvent.change(field('Private files'), { target: { files: [new File(['Drag target body'], 'private-drag-second.txt')] } });
    await screen.findByRole('button', { name: /private drag second by/i });
    click('Open tools');
    click('List view');
    await waitFor(() => expect(screen.getByRole('button', { name: 'List view' })).toHaveAttribute('aria-pressed', 'true'));
    click('Close tools');
    const first = screen.getByRole('button', { name: /private drag first by/i });
    const second = screen.getByRole('button', { name: /private drag second by/i });
    const feed = screen.getByRole('feed', { name: 'Book library' });
    vi.spyOn(feed, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1200, 1000));
    vi.spyOn(first, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 600, 120));
    vi.spyOn(second, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 150, 600, 120));
    for (const card of [first, second]) Object.assign(card, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn(), hasPointerCapture: () => false });
    const pointer = (clientX: number, clientY: number) => ({ pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, clientX, clientY });
    vi.useFakeTimers();
    try {
      fireEvent.pointerDown(first, pointer(200, 80));
      fireEvent.pointerMove(first, pointer(200, 210));
      act(() => vi.advanceTimersByTime(GROUPING_HOVER_DELAY_MS));
      expect(second).toHaveAttribute('data-grouping-target', 'true');
    } finally { vi.useRealTimers(); }
    fireEvent.pointerUp(first, pointer(200, 210));
    expect(await screen.findByRole('button', { name: 'Open shelf Untitled-0, 2 books' })).toBeInTheDocument();
    expect((await listShelves()).some(({ name }) => name === 'Untitled-0')).toBe(false);
  }, 15000);

  it('warms one read-only configuration lookup and reuses it across ordinary navigation', async () => {
    const read = vi.spyOn(vaultAccess, 'readPrivateConfiguration');
    const open = vi.spyOn(indexedDB, 'open');
    const worker = vi.spyOn(TestWorker.prototype, 'postMessage');
    const view = app('/');
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    await waitFor(async () => expect((await indexedDB.databases()).some((db) => db.name === PRIVATE_VAULT_DB_NAME)).toBe(false));
    await act(async () => { await view.router.navigate('/settings?section=private-mode'); });
    await screen.findByText('Private Mode is not configured.');
    click('Configure Private Mode');
    expect(screen.getByRole('button', { name: 'Configure' })).toBeInTheDocument();
    await act(async () => { await view.router.navigate('/settings?section=private-mode'); });
    expect(screen.getByText('Private Mode is not configured.')).toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(1);
    expect(open.mock.calls.filter(([name]) => name === PRIVATE_VAULT_DB_NAME)).toEqual([[PRIVATE_VAULT_DB_NAME]]);
    expect(worker).not.toHaveBeenCalled();
  });

  it('keeps configuration controls hidden while the shared lookup is unresolved and rejects stale results', async () => {
    let resolveOld!: (value: vaultAccess.PrivateConfiguration | null) => void;
    const old = new Promise<vaultAccess.PrivateConfiguration | null>((resolve) => { resolveOld = resolve; });
    const read = vi.spyOn(vaultAccess, 'readPrivateConfiguration').mockReturnValueOnce(old);
    const view = app();
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('main', { name: 'Private Mode' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByRole('button', { name: 'Configure' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Unlock' })).not.toBeInTheDocument();
    expect(screen.queryByText(/checking private mode|opening private mode/i)).not.toBeInTheDocument();
    await act(async () => { await view.router.navigate('/settings?section=private-mode'); });
    expect(screen.getByRole('region', { name: 'Private Mode' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByText(/checking configuration|opening private mode settings/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Configure Private Mode' })).not.toBeInTheDocument();
    const sender = new BroadcastChannel('webxreader-private-vault-events');
    const storage = await openIndexedDbVault();
    let created: VaultSession | undefined;
    try {
      created = await VaultSession.initialize(storage, PASSWORD, ANSWERS);
      sender.postMessage('configured');
      expect(await screen.findByText('Private Mode is configured on this device.')).toBeInTheDocument();
      await act(async () => resolveOld(null));
      expect(screen.getByText('Private Mode is configured on this device.')).toBeInTheDocument();
      expect(read).toHaveBeenCalledTimes(2);
      navigateLink('Private mode');
      expect(screen.getByRole('button', { name: 'Unlock' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Configure' })).not.toBeInTheDocument();
      click('Forgot password?');
      expect(field(RECOVERY_QUESTIONS[1])).toBeInTheDocument();
      fill(RECOVERY_QUESTIONS[1], 'old draft');
      await created.replaceCredential(1, { kind: 'password', password: PASSWORD }, {
        kind: 'recovery', answers: [
          { questionId: 2, answer: 'New answer 2' }, { questionId: 4, answer: 'New answer 4' }, { questionId: 6, answer: 'New answer 6' },
        ],
      });
      sender.postMessage('configuration');
      expect(await screen.findByLabelText(RECOVERY_QUESTIONS[2], { exact: true })).toHaveValue('');
      expect(screen.queryByLabelText(RECOVERY_QUESTIONS[1], { exact: true })).not.toBeInTheDocument();
    } finally { created?.lock(); sender.close(); storage.close(); }
  }, 15000);

  it('cancels an exit, retains a session for the requested destination, and reenters without authentication', async () => {
    await seed('Retained private book');
    const unlock = vi.spyOn(VaultSession, 'unlock');
    const view = app();
    const library = await unlockFromPrompt();
    expect(screen.queryByRole('heading', { name: 'Private Library' })).not.toBeInTheDocument();
    await act(async () => { await view.router.navigate('/private-mode'); });
    expect(library).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Do you want to exit and lock Private Mode?' })).not.toBeInTheDocument();
    navigateLink('Settings');
    expect(exitDialog()).toBeInTheDocument();
    fireEvent.click(within(exitDialog()).getByRole('button', { name: 'Cancel' }));
    expect(library).toBeInTheDocument();
    expect(view.router.state.location.pathname).toBe('/private-mode');
    await act(async () => { void view.router.navigate('/settings?section=private-mode', { state: { testDestination: 'requested' } }); });
    await act(async () => { void view.router.navigate('/about'); });
    fireEvent.click(within(exitDialog()).getByRole('button', { name: 'Exit' }));
    await screen.findByText('Private Mode is configured on this device.');
    expect(view.router.state.location).toMatchObject({ pathname: '/settings', search: '?section=private-mode', state: { testDestination: 'requested' } });
    expect(screen.queryByText('Retained private book')).not.toBeInTheDocument();
    expect(screen.getByRole('banner').closest('.theme')).toBeNull();
    navigateLink('Private mode');
    expect((await screen.findByRole('main', { name: 'Private Library' })).closest('.theme')).not.toBeNull();
    expect(screen.getByRole('main', { name: 'Private Library' })).not.toHaveFocus();
    expect(screen.getByText('Retained private book')).toBeInTheDocument();
    expect(unlock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: 'Opening Private Mode' })).not.toBeInTheDocument();
    navigateLink('Library');
    expect(view.router.state.location.pathname).toBe('/');
    expect(screen.queryByRole('dialog', { name: 'Do you want to exit and lock Private Mode?' })).not.toBeInTheDocument();
    navigateLink('Private mode');
    await screen.findByRole('main', { name: 'Private Library' });
    const lockButton = screen.getByRole('button', { name: 'Lock and exit Private Mode' });
    fireEvent.focus(lockButton);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Lock and exit — Press Esc twice to lock and exit Private Mode.');
    fireEvent.click(lockButton);
    expect(view.router.state.location.pathname).toBe('/');
    expect(screen.queryByText('Retained private book')).not.toBeInTheDocument();
    navigateLink('Private mode');
    await waitPrompt();
  }, 15000);

  it.each(PRIVATE_RETENTION_OPTIONS)('retains authentication across production hash-router routes in Strict Mode (%s)', async (policy) => {
    await seed('Hash route retention sentinel');
    const config = (await readPrivateConfiguration(signal()))!;
    await setPrivateRetention(config.vaultId, policy);
    await saveTermsAcceptance({ accepted: true, termsVersion: TERMS_VERSION, acceptedAt: Date.now() });
    window.history.replaceState(null, '', '/#/private-mode');
    const view = render(<StrictMode><App /></StrictMode>);
    const unlock = vi.spyOn(VaultSession, 'unlock');
    const nativeNavigate = (name: string) => within(screen.getByRole('navigation', { name: 'Main navigation' })).getByRole('link', { name }).click();
    const waitNative = async (condition: () => boolean) => {
      for (let attempt = 0; attempt < 150 && !condition(); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(condition()).toBe(true);
    };
    const inPrivate = () => !!screen.queryByRole('main', { name: 'Private Library' });
    const ordinaryAt = (name: string) => !inPrivate() && within(screen.getByRole('navigation', { name: 'Main navigation' })).getByRole('link', { name }).getAttribute('aria-current') === 'page';
    let time: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await unlockFromPrompt();
      navigateLink('Settings');
      const expected = policy === 'manual' ? 'until you manually lock it, refresh, or close this page'
        : policy === 60 ? '1 hour' : policy === 1 ? '1 minute' : `${policy} minutes`;
      expect(exitDialog()).toHaveTextContent(expected);
      const now = Date.now();
      time = vi.spyOn(Date, 'now').mockReturnValue(now);
      fireEvent.click(within(exitDialog()).getByRole('button', { name: 'Exit' }));
      await screen.findByText('Application Theme');
      // Real route clicks are concurrent React updates, not Testing Library's synchronous act flush.
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
      nativeNavigate('Private mode');
      await waitNative(inPrivate);
      expect(screen.getByText('Hash route retention sentinel')).toBeInTheDocument();
      const destinations = policy === 'manual' ? ['Series', 'Stats', 'About', 'Privacy Policy', 'Terms of Use', 'Settings'] : ['Library'];
      for (const name of destinations) {
        nativeNavigate(name);
        await waitNative(() => ordinaryAt(name));
        expect(screen.queryByRole('dialog', { name: 'Do you want to exit and lock Private Mode?' })).not.toBeInTheDocument();
        nativeNavigate('Private mode');
        await waitNative(inPrivate);
      }
      time.mockReturnValue(now + (policy === 'manual' ? 24 * 60 * 60_000 : policy * 60_000 - 1_000));
      nativeNavigate('Library');
      await waitNative(() => ordinaryAt('Library'));
      if (policy !== 'manual') time.mockReturnValue(now + policy * 60_000 + 1);
      nativeNavigate('Private mode');
      await waitNative(policy === 'manual' ? inPrivate : () => !!screen.queryByRole('button', { name: 'Forgot password?' }));
      expect(unlock).toHaveBeenCalledTimes(1);
    } finally {
      time?.mockRestore();
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      view.unmount();
      window.history.replaceState(null, '', '/');
    }
  }, 15000);

  it('requires confirmation for the next departure when the authorization expires inside Private Mode', async () => {
    await seed('Active authorization sentinel');
    const config = (await readPrivateConfiguration(signal()))!;
    await setPrivateRetention(config.vaultId, 1);
    const view = app();
    await unlockFromPrompt();
    const now = Date.now();
    const time = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      navigateLink('Library');
      fireEvent.click(within(exitDialog()).getByRole('button', { name: 'Exit' }));
      navigateLink('Private mode');
      await screen.findByRole('main', { name: 'Private Library' });
      time.mockReturnValue(now + 60_001);
      expect(screen.getByText('Active authorization sentinel')).toBeInTheDocument();
      navigateLink('Settings');
      expect(exitDialog()).toBeInTheDocument();
      expect(view.router.state.location.pathname).toBe('/private-mode');
      fireEvent.click(within(exitDialog()).getByRole('button', { name: 'Exit' }));
      expect(view.router.state.location.pathname).toBe('/settings');
      navigateLink('Private mode');
      await screen.findByRole('main', { name: 'Private Library' });
      navigateLink('Library');
      expect(view.router.state.location.pathname).toBe('/');
      expect(screen.queryByRole('dialog', { name: 'Do you want to exit and lock Private Mode?' })).not.toBeInTheDocument();
    } finally { time.mockRestore(); }
  }, 15000);

  it('honors the persisted duration even if an expired timer has not yet been delivered', async () => {
    await seed();
    app('/settings?section=private-mode');
    const duration = await screen.findByRole('button', { name: 'Remain unlocked after exiting' });
    await waitFor(() => expect(duration).toBeEnabled());
    expect(duration).toHaveTextContent('5 minutes');
    fireEvent.click(duration);
    const options = within(screen.getByRole('listbox', { name: 'Remain unlocked after exiting' })).getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual(['1 minute', '5 minutes', '10 minutes', '15 minutes', '30 minutes', '1 hour', 'Until manually locked']);
    expect(screen.getByRole('option', { name: '5 minutes' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('option', { name: '1 minute' }));
    await waitFor(async () => expect((await readPrivateConfiguration(signal()))?.retention).toBe(1));
    await waitFor(() => expect(duration).toHaveTextContent('1 minute'));
    navigateLink('Private mode');
    await unlockFromPrompt();
    const now = Date.now();
    const time = vi.spyOn(Date, 'now').mockReturnValue(now);
    navigateLink('Library');
    fireEvent.click(within(exitDialog()).getByRole('button', { name: 'Exit' }));
    // Deliberately advance the actual deadline without executing the scheduled timer.
    time.mockReturnValue(now + 60_001);
    navigateLink('Private mode');
    await waitPrompt();
    expect(screen.queryByRole('main', { name: 'Private Library' })).not.toBeInTheDocument();
    time.mockRestore();
  }, 15000);

  it('locks a suspended session on pagehide even when its duration is manual', async () => {
    await seed();
    const config = (await readPrivateConfiguration(signal()))!;
    await setPrivateRetention(config.vaultId, 'manual');
    app();
    await unlockFromPrompt();
    navigateLink('Library');
    fireEvent.click(within(exitDialog()).getByRole('button', { name: 'Exit' }));
    fireEvent(window, new Event('pagehide'));
    navigateLink('Private mode');
    await waitPrompt();
  }, 15000);

  it('revokes a retained session with the emergency shortcut while on an ordinary page', async () => {
    await seed();
    const view = app();
    await unlockFromPrompt();
    navigateLink('Settings');
    fireEvent.click(within(exitDialog()).getByRole('button', { name: 'Exit' }));
    expect(view.router.state.location.pathname).toBe('/settings');
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(view.router.state.location.pathname).toBe('/');
    navigateLink('Private mode');
    await waitPrompt();
  }, 15000);

  it('locks without confirmation on double Escape while the exit dialog is open', async () => {
    await seed('Emergency sentinel');
    const view = app();
    await unlockFromPrompt();
    navigateLink('Settings');
    expect(exitDialog()).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(view.router.state.location.pathname).toBe('/');
    expect(screen.queryByText('Emergency sentinel')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Do you want to exit and lock Private Mode?' })).not.toBeInTheDocument();
    navigateLink('Private mode');
    await waitPrompt();
  }, 15000);

  it('requires the current password for reset even with a retained session and preserves ordinary data', async () => {
    const documentId = (await seed('Reset private sentinel'))!;
    await clearDatabase();
    const ordinary: Book = {
      id: 'reset-ordinary', title: 'Ordinary sentinel', author: 'Author', description: '', language: '', publisher: '', publicationDate: '',
      identifiers: {}, sourceFormat: 'txt', originalFilename: 'ordinary.txt', fileSize: 12, contentHash: 'ordinary', importedAt: 1,
      updatedAt: 1, userTags: [], userRating: null, favorite: false, archived: false, readingStatus: 'unread',
      lastOpenedAt: null, tableOfContents: [], totalChapters: 1,
    };
    await saveBookBundle(ordinary, { bookId: ordinary.id, format: 'txt', rawText: 'ordinary text' });
    const receiver = new BroadcastChannel('webxreader-private-vault-events');
    const notices = vi.fn();
    receiver.onmessage = (event) => notices(event.data);
    const other = await unlockPrivateMode({ kind: 'password', password: PASSWORD }, signal());
    try {
      const settingsBefore = localStorage.getItem('webxreader.preferences.v1');
      const view = app();
      await unlockFromPrompt();
      await act(async () => { void view.router.navigate('/settings?section=private-mode'); });
      fireEvent.click(within(exitDialog()).getByRole('button', { name: 'Exit' }));
      await screen.findByText('Private Mode is configured on this device.');
      fireEvent.click(screen.getByRole('button', { name: 'Clear Private Mode' }));
      const modal = screen.getByRole('dialog', { name: 'Clear Private Mode?' });
      const resetButton = within(modal).getByRole('button', { name: 'Clear Private Mode' });
      fill('Password', 'incorrect');
      expect(resetButton).toBeDisabled();
      fireEvent.click(within(modal).getByRole('checkbox'));
      fireEvent.click(resetButton);
      expect(await within(modal).findByRole('alert')).toHaveTextContent('Incorrect password');
      expect(other.session.signal.aborted).toBe(false);
      expect((await other.session.getDocumentInfo(documentId))?.metadata).toBeDefined();
      expect(notices).not.toHaveBeenCalled();

      fill('Password', PASSWORD);
      fireEvent.click(resetButton);
      expect(await screen.findByText('Private Mode cleared.')).toBeInTheDocument();
      await screen.findByText('Private Mode is not configured.');
      expect(other.session.signal.aborted).toBe(true);
      expect(await readHeader()).toBeUndefined();
      expect(await getBook(ordinary.id)).toEqual(ordinary);
      expect(localStorage.getItem('webxreader.preferences.v1')).toBe(settingsBefore);
      await waitFor(() => expect(notices).toHaveBeenCalledWith('reset'));
      navigateLink('Private mode');
      expect(await screen.findByRole('button', { name: 'Configure' })).toBeInTheDocument();
      expect(screen.queryByText('Reset private sentinel')).not.toBeInTheDocument();
    } finally {
      receiver.close();
      other.dispose();
      await clearDatabase();
    }
  }, 15000);

  it.each(['active', 'suspended'] as const)('revokes a %s private session when a reset is confirmed in another tab', async (mode) => {
    await seed('Remote reset sentinel');
    const view = app();
    await unlockFromPrompt();
    if (mode === 'suspended') {
      await act(async () => { void view.router.navigate('/settings?section=private-mode'); });
      fireEvent.click(within(exitDialog()).getByRole('button', { name: 'Exit' }));
      await screen.findByText('Private Mode is configured on this device.');
    }
    const sender = new BroadcastChannel('webxreader-private-vault-events');
    const storage = await openIndexedDbVault();
    try {
      const target = (await storage.readHeader())!;
      await VaultSession.reset(storage, PASSWORD, { expectedVaultId: target.vaultId, onVerified: () => sender.postMessage('revoking') });
      sender.postMessage('reset');
      if (mode === 'suspended') {
        await screen.findByText('Private Mode is not configured.');
        navigateLink('Private mode');
      }
      expect(await screen.findByRole('button', { name: 'Configure' })).toBeInTheDocument();
      expect(screen.queryByText('Remote reset sentinel')).not.toBeInTheDocument();
      expect(screen.getByRole('banner').closest('.theme')).toBeNull();
    } finally { sender.close(); storage.close(); }
  }, 15000);

  it('fails closed without confirmation when navigating to an unauthorized route', async () => {
    await seed('Unauthorized route sentinel');
    const view = app();
    await unlockFromPrompt();
    await act(async () => { await view.router.navigate('/private-mode/read/unknown'); });
    await waitFor(() => expect(view.router.state.location.pathname).toBe('/'));
    expect(screen.queryByText('Unauthorized route sentinel')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Do you want to exit and lock Private Mode?' })).not.toBeInTheDocument();
    navigateLink('Private mode');
    await waitPrompt();
  }, 15000);

  it('releases private reader resources on suspended history navigation and restores the library on return', async () => {
    await seed('Suspended image', 'png');
    const revoke = vi.fn();
    const create = vi.fn(() => 'blob:suspended-image');
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = create;
      static revokeObjectURL = revoke;
    });
    const unlock = vi.spyOn(VaultSession, 'unlock');
    app('/', true);
    navigateLink('Private mode');
    await unlockFromPrompt();
    fireEvent.click(screen.getByRole('button', { name: /suspended image by/i }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    click('Test history back');
    fireEvent.click(within(exitDialog()).getByRole('button', { name: 'Exit' }));
    await waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:suspended-image'));
    expect(screen.queryByText('Suspended image')).not.toBeInTheDocument();
    click('Test history forward');
    expect(await screen.findByRole('main', { name: 'Private Library' })).toBeInTheDocument();
    expect(screen.getByText('Suspended image')).toBeInTheDocument();
    expect(unlock).toHaveBeenCalledTimes(1);
  }, 15000);

  it('changes passwords and recovery questions in ordinary Settings through authenticated dialogs', async () => {
    await seed('hidden private title');
    app('/settings?section=private-mode');
    expect(await screen.findByText('Private Mode is configured on this device.')).toBeInTheDocument();
    expect(screen.queryByText('hidden private title')).not.toBeInTheDocument();
    click('Change password');
    expect(within(screen.getByRole('dialog')).getByLabelText('Password', { exact: true })).toBeInTheDocument();
    fill('Password', PASSWORD);
    click('Unlock');
    await screen.findByLabelText('New password', { exact: true });
    fill('New password', NEW_PASSWORD);
    fill('Confirm password', NEW_PASSWORD);
    click('Save password');
    expect(await screen.findByText('Private Mode password updated.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    click('Change recovery questions');
    click('Use recovery questions');
    enterRecoveryAnswers();
    click('Continue');
    await screen.findByRole('checkbox', { name: RECOVERY_QUESTIONS[1] });
    fireEvent.click(screen.getByRole('checkbox', { name: RECOVERY_QUESTIONS[1] }));
    fireEvent.click(screen.getByRole('checkbox', { name: RECOVERY_QUESTIONS[2] }));
    fill(`Answer for ${RECOVERY_QUESTIONS[2]}`, 'A different book');
    fill(`Answer for ${RECOVERY_QUESTIONS[3]}`, 'New first book');
    fill(`Answer for ${RECOVERY_QUESTIONS[5]}`, 'New favorite');
    click('Save recovery questions');
    expect(await screen.findByText('Recovery questions updated.')).toBeInTheDocument();
    expect(await readHeader()).toMatchObject({ revision: 3, recovery: { questionIds: [2, 3, 5] } });
    const authorized = await unlockPrivateMode({ kind: 'recovery', answers: [
      { questionId: 2, answer: 'A DIFFERENT BOOK' }, { questionId: 3, answer: 'new first book' }, { questionId: 5, answer: 'new favorite' },
    ] }, signal());
    authorized.dispose();
    expect(screen.queryByText('hidden private title')).not.toBeInTheDocument();
  }, 15000);

  it('dismisses a stale reset confirmation and leaves a replacement vault with the same password untouched', async () => {
    const docA = (await seed('Vault A sentinel'))!;
    app('/settings?section=private-mode');
    expect(await screen.findByText('Private Mode is configured on this device.')).toBeInTheDocument();
    click('Clear Private Mode');
    const modal = screen.getByRole('dialog', { name: 'Clear Private Mode?' });
    fill('Password', PASSWORD);
    fireEvent.click(within(modal).getByRole('checkbox'));

    // Replace vault A with vault B using the exact same password before the UI refreshes.
    const sender = new BroadcastChannel('webxreader-private-vault-events');
    const storage = await openIndexedDbVault();
    try {
      const vaultA = (await storage.readHeader())!;
      await VaultSession.reset(storage, PASSWORD, { expectedVaultId: vaultA.vaultId });
      const vaultBSession = await VaultSession.initialize(storage, PASSWORD, ANSWERS);
      const docB = await vaultBSession.createDocument(
        { size: 4, read: async () => new Uint8Array([1, 2, 3, 4]) },
        bookMetadata({
          title: 'Vault B sentinel', author: 'Author', description: '', language: '', publisher: '', publicationDate: '',
          identifiers: {}, sourceFormat: 'txt', originalFilename: 'b.txt', fileSize: 4, importedAt: 1, updatedAt: 1,
          userTags: [], userRating: null, favorite: false, archived: false, readingStatus: 'unread', lastOpenedAt: null, totalChapters: 1,
        }, 4, 'file'),
      );
      const vaultB = (await storage.readHeader())!;
      expect(vaultB.vaultId).not.toBe(vaultA.vaultId);
      expect(docB).not.toBe(docA);

      // Submitting the stale dialog must reject against vault B without clearing or revoking vault B.
      const clearSpy = vi.spyOn(vaultAccess, 'clearPrivateMode');
      fireEvent.click(within(modal).getByRole('button', { name: 'Clear Private Mode' }));
      await waitFor(() => expect(clearSpy).toHaveBeenCalledTimes(1));
      expect(await screen.findByRole('alert')).toHaveTextContent('Private Mode changed in another tab.');
      expect(screen.queryByRole('dialog', { name: 'Clear Private Mode?' })).not.toBeInTheDocument();
      expect(vaultBSession.signal.aborted).toBe(false);
      expect((await storage.readHeader())?.vaultId).toBe(vaultB.vaultId);
      expect(await vaultBSession.listDocumentIds()).toEqual([docB]);

      // Opening a fresh confirmation against vault B and receiving a remote configured event dismisses it.
      click('Clear Private Mode');
      const secondModal = screen.getByRole('dialog', { name: 'Clear Private Mode?' });
      expect(within(secondModal).getByLabelText('Password', { exact: true })).toHaveValue('');
      fill('Password', PASSWORD);
      await act(async () => { sender.postMessage('configured'); });
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Clear Private Mode?' })).not.toBeInTheDocument());
      click('Clear Private Mode');
      expect(within(screen.getByRole('dialog', { name: 'Clear Private Mode?' })).getByLabelText('Password', { exact: true })).toHaveValue('');
      vaultBSession.lock();
    } finally {
      sender.close();
      storage.close();
    }
  }, 15000);

  it('enforces single-use, pagehide, and revision invalidation on temporary credential-change authorization', async () => {
    await seed('hidden credential sentinel');
    const change = await vaultAccess.authorizeCredentialChange({ kind: 'password', password: PASSWORD }, signal());
    const replacing = change.replace({ kind: 'password', password: NEW_PASSWORD }, signal());
    await expect(change.replace({ kind: 'password', password: PASSWORD }, signal())).rejects.toThrow('already in progress');
    await replacing;
    expect(change.signal.aborted).toBe(true);
    await expect(change.replace({ kind: 'password', password: PASSWORD }, signal())).rejects.toMatchObject({ name: 'AbortError' });

    const onPageHide = await vaultAccess.authorizeCredentialChange({ kind: 'password', password: NEW_PASSWORD }, signal());
    expect(onPageHide.signal.aborted).toBe(false);
    fireEvent(window, new Event('pagehide'));
    expect(onPageHide.signal.aborted).toBe(true);
    await expect(onPageHide.replace({ kind: 'password', password: PASSWORD }, signal())).rejects.toMatchObject({ name: 'AbortError' });

    app('/settings?section=private-mode');
    expect(await screen.findByText('Private Mode is configured on this device.')).toBeInTheDocument();
    click('Change password');
    fill('Password', NEW_PASSWORD);
    click('Unlock');
    await screen.findByLabelText('New password', { exact: true });

    // Another tab changes the password (same vaultId and questionIds, new revision) while on the replace step.
    const sender = new BroadcastChannel('webxreader-private-vault-events');
    const storage = await openIndexedDbVault();
    try {
      const other = await VaultSession.unlock(storage, { kind: 'password', password: NEW_PASSWORD });
      await other.replaceCredential(other.credentialRevision, { kind: 'password', password: NEW_PASSWORD }, { kind: 'password', password: PASSWORD });
      other.lock();
      await act(async () => { sender.postMessage('configuration'); });
      expect(await screen.findByRole('alert')).toHaveTextContent('Private Mode changed in another tab. Authenticate again to continue.');
      expect(screen.getByLabelText('Password', { exact: true })).toHaveValue('');
      expect(screen.queryByLabelText('New password', { exact: true })).not.toBeInTheDocument();
    } finally {
      sender.close();
      storage.close();
    }
  }, 15000);

  it('invalidates pending and active credential-change authorization on pagehide, abort, and failed auth', async () => {
    await seed('pagehide auth sentinel');
    const lockSpy = vi.spyOn(VaultSession.prototype, 'lock');

    // 1. Pagehide while authentication is pending must abort and never issue a usable capability.
    let releaseAuth!: () => void;
    const authGate = new Promise<void>((resolve) => { releaseAuth = resolve; });
    let authEntered!: () => void;
    const authStarted = new Promise<void>((resolve) => { authEntered = resolve; });
    const origPost = TestWorker.prototype.postMessage;
    const authWorkerSpy = vi.spyOn(TestWorker.prototype, 'postMessage').mockImplementationOnce(function (this: TestWorker, ...args: Parameters<TestWorker['postMessage']>) {
      authEntered();
      void authGate.then(() => origPost.apply(this, args));
    });
    const pendingAuth = vaultAccess.authorizeCredentialChange({ kind: 'password', password: PASSWORD }, signal());
    const authRejected = expect(pendingAuth).rejects.toMatchObject({ name: 'AbortError' });
    await authStarted;
    fireEvent(window, new Event('pagehide'));
    releaseAuth();
    await authRejected;
    authWorkerSpy.mockRestore();
    expect((await readHeader())?.revision).toBe(1);

    // 2. Request cancellation during pending authentication cleans up without issuing a capability.
    const reqAbort = new AbortController();
    let releaseCancel!: () => void;
    const cancelGate = new Promise<void>((resolve) => { releaseCancel = resolve; });
    let cancelEntered!: () => void;
    const cancelStarted = new Promise<void>((resolve) => { cancelEntered = resolve; });
    const cancelWorkerSpy = vi.spyOn(TestWorker.prototype, 'postMessage').mockImplementationOnce(function (this: TestWorker, ...args: Parameters<TestWorker['postMessage']>) {
      cancelEntered();
      void cancelGate.then(() => origPost.apply(this, args));
    });
    const cancelledAuth = vaultAccess.authorizeCredentialChange({ kind: 'password', password: PASSWORD }, reqAbort.signal);
    const cancelledRejected = expect(cancelledAuth).rejects.toMatchObject({ name: 'AbortError' });
    await cancelStarted;
    reqAbort.abort();
    releaseCancel();
    await cancelledRejected;
    cancelWorkerSpy.mockRestore();

    // 3. Failed auth cleans up listeners and allows a subsequent valid auth + replacement.
    await expect(vaultAccess.authorizeCredentialChange({ kind: 'password', password: 'wrong password' }, signal())).rejects.toThrow();

    // 4. Pagehide during credential replacement cancels replacement and preserves header revision.
    const midReplace = await vaultAccess.authorizeCredentialChange({ kind: 'password', password: PASSWORD }, signal());
    let releaseReplace!: () => void;
    const replaceGate = new Promise<void>((resolve) => { releaseReplace = resolve; });
    let replaceEntered!: () => void;
    const replaceStarted = new Promise<void>((resolve) => { replaceEntered = resolve; });
    const replaceWorkerSpy = vi.spyOn(TestWorker.prototype, 'postMessage').mockImplementationOnce(function (this: TestWorker, ...args: Parameters<TestWorker['postMessage']>) {
      replaceEntered();
      void replaceGate.then(() => origPost.apply(this, args));
    });
    const replacing = midReplace.replace({ kind: 'password', password: NEW_PASSWORD }, signal());
    const replaceRejected = expect(replacing).rejects.toMatchObject({ name: 'AbortError' });
    await replaceStarted;
    fireEvent(window, new Event('pagehide'));
    releaseReplace();
    await replaceRejected;
    replaceWorkerSpy.mockRestore();
    expect(midReplace.signal.aborted).toBe(true);
    expect((await readHeader())?.revision).toBe(1);
    expect(lockSpy).toHaveBeenCalled();

    // 5. Normal auth + replacement still succeeds.
    const valid = await vaultAccess.authorizeCredentialChange({ kind: 'password', password: PASSWORD }, signal());
    await valid.replace({ kind: 'password', password: NEW_PASSWORD }, signal());
    expect(valid.signal.aborted).toBe(true);
    expect((await readHeader())?.revision).toBe(2);
  }, 15000);

  it('completes Back and adjacent-book navigation when a write stalls and locks immediately on double Escape', async () => {
    await seed('First stalled book');
    const open = privateReaderData.openPrivateReader;
    let releaseStall!: () => void;
    const stallGate = new Promise<void>((resolve) => { releaseStall = resolve; });
    const openSpy = vi.spyOn(privateReaderData, 'openPrivateReader').mockImplementation(async (...args) => {
      const handle = await open(...args);
      return {
        ...handle,
        hasPendingWrites: () => true,
        close: () => handle.close(30),
      };
    });
    const updateSpy = vi.spyOn(VaultSession.prototype, 'updateReaderState').mockImplementation(async () => {
      await stallGate;
    });
    try {
      app();
      await unlockFromPrompt();
      fireEvent.change(field('Private files'), { target: { files: [new File(['Second body'], 'second-stalled.txt')] } });
      await screen.findByRole('button', { name: /second stalled by/i });
      fireEvent.click(screen.getByRole('button', { name: /first stalled book by/i }));
      await screen.findByText('encrypted document');

      // Adjacent navigation completes cleanly after the bounded grace period even with a stalled write and repeated clicks.
      const prevBtn = screen.getByRole('button', { name: 'Previous private book' });
      fireEvent.click(prevBtn);
      fireEvent.click(prevBtn);
      expect(await screen.findByText('Second body')).toBeInTheDocument();

      // Back navigation also completes after grace period expiry.
      const backBtn = screen.getByRole('button', { name: 'Return to Private Library' });
      fireEvent.click(backBtn);
      fireEvent.click(backBtn);
      expect(await screen.findByRole('main', { name: 'Private Library' })).toBeInTheDocument();

      // Emergency double-Escape during closing conceals immediately without waiting for the grace period.
      fireEvent.click(screen.getByRole('button', { name: /first stalled book by/i }));
      await screen.findByText('encrypted document');
      fireEvent.click(screen.getByRole('button', { name: 'Return to Private Library' }));
      fireEvent.keyDown(window, { key: 'Escape' });
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByText('encrypted document')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Import Book' })).toBeInTheDocument();
    } finally {
      releaseStall();
      updateSpy.mockRestore();
      openSpy.mockRestore();
    }
  }, 15000);
});
