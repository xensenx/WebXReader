import { webcrypto } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { IDBFactory } from 'fake-indexeddb';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WorkspaceRoutes from '../app/WorkspaceRoutes';
import { SettingsProvider } from '../app/providers/SettingsContext';
import { openIndexedDbVault } from '../core/private-storage/indexeddb-vault';
import { VaultSession } from '../core/private-storage/vault-session';
import { RECOVERY_QUESTIONS } from '../features/private-mode/credentials';
import { bookMetadata } from '../features/private-mode/private-library';
import { DEFAULT_SETTINGS, type Book } from '../types/book';
import { clearDatabase, getBook, listBooks, saveBookBundle, saveSettings } from '../core/storage/database';
import { configurePrivateMode, readPrivateConfiguration, setPrivateRetention, unlockPrivateMode } from '../features/private-mode/vault-access';
import { CredentialWorker } from './private-vault-test-worker';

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
    expect(await screen.findByRole('main', { name: 'Private Library' })).toHaveFocus();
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
    click('List view');
    expect(screen.getByRole('button', { name: 'List view' })).toHaveAttribute('aria-pressed', 'true');
    const status = screen.getByRole('combobox', { name: 'Status' });
    fireEvent.change(status, { target: { value: 'reading' } });
    expect(screen.queryByText('hidden title while opening')).not.toBeInTheDocument();
    fireEvent.change(status, { target: { value: '' } });
    expect(screen.getByText('hidden title while opening')).toBeInTheDocument();
    const search = screen.getByRole('textbox', { name: 'Search private books' });
    fireEvent.change(search, { target: { value: 'a private query with no match' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(await screen.findByText(/no private books match/i)).toBeInTheDocument();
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
    const card = await screen.findByRole('button', { name: /protected reader title/i });
    expect(read).not.toHaveBeenCalled();
    fireEvent.click(card);
    expect(await screen.findByText('encrypted document')).toBeInTheDocument();
    expect(document.title).toBe('WebXReader');
    expect(read).toHaveBeenCalledTimes(1);
    const title = screen.getByText('Protected reader title');
    expect(title.closest('.theme')).not.toBeNull();
    const selection = document.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(screen.getByText('encrypted document'));
    selection.removeAllRanges();
    selection.addRange(range);
    click('Highlights and notes');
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
    fireEvent.click(await screen.findByRole('button', { name: /private image title/i }));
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
    expect(screen.getByRole('link', { name: 'Configure Private Mode' })).toHaveAttribute('href', '/private-mode');
    expect(screen.queryByRole('button', { name: 'Change password' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear Private Mode' })).toBeDisabled();
  });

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
    expect(screen.getByText('Retained private book')).toBeInTheDocument();
    expect(unlock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: 'Opening Private Mode' })).not.toBeInTheDocument();
    navigateLink('Library');
    fireEvent.click(within(exitDialog()).getByRole('button', { name: 'Lock and exit' }));
    navigateLink('Private mode');
    await waitPrompt();
  }, 15000);

  it('honors the persisted duration even if an expired timer has not yet been delivered', async () => {
    await seed();
    app('/settings?section=private-mode');
    const duration = await screen.findByLabelText('Remain unlocked after exiting');
    await waitFor(() => expect(duration).toBeEnabled());
    expect(duration).toHaveValue('5');
    fireEvent.change(duration, { target: { value: '1' } });
    await waitFor(async () => expect((await readPrivateConfiguration(signal()))?.retention).toBe(1));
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
      await VaultSession.reset(storage, PASSWORD, { onVerified: () => sender.postMessage('revoking') });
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
    fireEvent.click(screen.getByRole('button', { name: /suspended image/i }));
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
});
